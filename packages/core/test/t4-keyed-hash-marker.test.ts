import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '../src/canonical.ts';
import { genesisHash, link } from '../src/chain.ts';
import { EVENTS, VOCABULARY_VERSION, vocabularyVersionOf } from '../src/events.ts';
import { foldAll } from '../src/folds/index.ts';
import type { Hex256 } from '../src/hash.ts';
import { idem } from '../src/idempotency.ts';
import { rulingId } from '../src/ids.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { DIGEST_VERSION, RECEIPTS_VERSION, ReceiptsEntry, witnessItemDigest, witnessItemEntry } from '../src/receipts.ts';
import { validateEvent, type ChainedEvent, type EventRecord } from '../src/record.ts';
import { ItemDigest, ItemDigestUnwitnessed, ItemsPost, ItemsPostUnwitnessed } from '../src/wire.ts';
import { CONTENT_1, MANIFEST_HASH, PERSON, TUPLE_HASH } from './fixtures.ts';
import { at, contentOf, DM_REPLY, ev, itemOf } from './p5-fixtures.ts';

/**
 * The keyed content hash, piece K1: the MARKER only. An optional `contentKeyed: true` on the
 * item digest (both schemas), on `item.observed`, on the item's fold row (the latest
 * observation's) and on a journal item entry and its digest. Nothing writes it yet. The rule
 * every test here turns on: without the marker everything is byte for byte what it was.
 * Every id and hash is made up. Every test marked GUARD was run with its guard taken out on
 * purpose and seen to fail.
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const span = { text: 'x'.repeat(10), start: 0, end: 10 };
const digest = (over: Record<string, unknown> = {}) => ({
  channel: 'linkedin', kind: 'invite', manifestHash: MANIFEST_HASH, externalRef: 'urn:li:invitation:7001',
  deepLink: 'https://www.linkedin.com/mynetwork/invitation-manager/', contentHash: CONTENT_1, party: {}, receivedAt: '2026-12-01T08:55:00Z',
  triggerHits: [], firstOfKind: false, personWritten: false, spans: [span], ...over,
});
const withPayload = (r: EventRecord, over: Record<string, unknown>): EventRecord => ({ ...r, payload: { ...r.payload, ...over } });
function log(recs: readonly EventRecord[]): ChainedEvent[] {
  const out: ChainedEvent[] = [];
  let prev = genesisHash(PERSON);
  for (const r of recs) { const e = link(prev, r, out.length + 1); prev = e.hash; out.push(e); }
  return out;
}
/** Item `n` observed again with other content: its observation `obs`. */
const changed = (n: number, obs: number, over: Record<string, unknown> = {}): EventRecord => {
  const base = ev.item(n, 'dm', at(obs + 1));
  return { ...base, idempotency_key: idem.itemChanged(itemOf(n), obs), payload: { ...base.payload, contentHash: h(`content ${n} v${obs}`), ...over } };
};
const BAD = [false, null, 'true', 1, 0, {}];

describe('the wire: `ItemDigest.contentKeyed`', () => {
  it('GUARD: only ever `true`; anything else is refused, and a digest without it parses to exactly what it did', () => {
    expect(ItemDigest.parse(digest({ contentKeyed: true }))).toMatchObject({ contentKeyed: true });
    for (const bad of BAD) expect(ItemDigest.safeParse(digest({ contentKeyed: bad })).success, JSON.stringify(bad)).toBe(false);
    const plain = ItemDigest.parse(digest());
    expect(Object.hasOwn(plain, 'contentKeyed')).toBe(false);
    expect(plain).toEqual(digest());
  });

  it('GUARD: it is NOT a witness field: the schema of a ledger that issues no receipts takes it, and still refuses `nonce` and `after`', () => {
    expect(ItemDigestUnwitnessed.parse(digest({ contentKeyed: true }))).toMatchObject({ contentKeyed: true });
    expect(ItemsPostUnwitnessed.safeParse({ items: [digest({ contentKeyed: true })] }).success).toBe(true);
    expect(ItemsPost.safeParse({ items: [digest({ contentKeyed: true })] }).success).toBe(true);
    for (const bad of BAD) expect(ItemDigestUnwitnessed.safeParse(digest({ contentKeyed: bad })).success, JSON.stringify(bad)).toBe(false);
    expect(ItemDigestUnwitnessed.safeParse(digest({ contentKeyed: true, nonce: h('n') })).success).toBe(false);
    expect(ItemDigestUnwitnessed.safeParse(digest({ contentKeyed: true, after: null })).success).toBe(false);
    expect(Object.keys(ItemDigestUnwitnessed.shape)).toContain('contentKeyed');
  });
});

describe('the payload: `item.observed.contentKeyed`', () => {
  it('GUARD: optional, only ever `true`, on `item.observed` and on no other event; the vocabulary is still version 4', () => {
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect(lintPayloadSchema(EVENTS['item.observed'].payload)).toEqual([]);
    const marked = withPayload(ev.item(1, 'dm'), { contentKeyed: true });
    expect(validateEvent(marked).payload['contentKeyed']).toBe(true);
    for (const bad of BAD) expect(() => validateEvent(withPayload(ev.item(1, 'dm'), { contentKeyed: bad })), JSON.stringify(bad)).toThrow(/BAD_PAYLOAD|contentKeyed/);
    // A ruling's hash is keyed exactly when its observation's is: the ruling carries no marker, and neither does a duplicate.
    expect(() => validateEvent(withPayload(ev.ruling(1, DM_REPLY), { contentKeyed: true }))).toThrow(/unrecognised key\(s\): contentKeyed/);
    expect(Object.keys((EVENTS['item.duplicate'].payload as unknown as { shape: Record<string, unknown> }).shape)).not.toContain('contentKeyed');
    // A field, not a name: a log that holds a marked item says the version it said.
    expect(vocabularyVersionOf([marked.type])).toBe(1);
  });

  it('GUARD: an unmarked event validates to the payload it had (no key is added), and a marked one hashes differently', () => {
    const plain = validateEvent(ev.item(1, 'dm'));
    expect(Object.hasOwn(plain.payload, 'contentKeyed')).toBe(false);
    expect(plain.payload).toEqual(ev.item(1, 'dm').payload);
    const [a] = log([ev.item(1, 'dm')]);
    const [b] = log([withPayload(ev.item(1, 'dm'), { contentKeyed: true })]);
    expect(a!.hash).not.toBe(b!.hash);
  });
});

describe('the fold: the item row carries the LATEST observation\'s marker', () => {
  const row = (recs: EventRecord[]) => foldAll(log([ev.seat(), ev.type(DM_REPLY), ...recs])).items[itemOf(1)]!;
  const keyed = { contentKeyed: true };

  it('GUARD: a marked first observation is on the row; an unmarked one leaves the row with no such key at all', () => {
    expect(row([withPayload(ev.item(1, 'dm'), keyed)]).contentKeyed).toBe(true);
    expect(Object.hasOwn(row([ev.item(1, 'dm')]), 'contentKeyed')).toBe(false);
  });

  it('GUARD: it is the latest observation\'s alone: unmarked after marked takes it off, marked after unmarked puts it on', () => {
    const off = row([withPayload(ev.item(1, 'dm'), keyed), changed(1, 2)]);
    expect(off.observations).toBe(2);
    expect(Object.hasOwn(off, 'contentKeyed')).toBe(false);
    const on = row([ev.item(1, 'dm'), changed(1, 2, keyed)]);
    expect(on.contentKeyed).toBe(true);
    expect(row([withPayload(ev.item(1, 'dm'), keyed), changed(1, 2, keyed), changed(1, 3)]).contentKeyed).toBeUndefined();
    expect(row([ev.item(1, 'dm'), changed(1, 2), changed(1, 3, keyed)]).contentKeyed).toBe(true);
  });

  it('the marker changes nothing else: the same log with and without it folds to the same rows but for the one key, and a ruling on a marked observation is recorded as any other', () => {
    const ruling = (hash: Hex256): EventRecord => {
      const r = ev.ruling(1, DM_REPLY, {}, at(5));
      return { ...r, idempotency_key: idem.ruling(itemOf(1), 2, hash, TUPLE_HASH), payload: { ...r.payload, observation: 2, contentHash: hash, rulingId: rulingId(itemOf(1), 2, hash, TUPLE_HASH) } };
    };
    const second = h('content 1 v2');
    const story = (over: Record<string, unknown>) => foldAll(log([ev.seat(), ev.type(DM_REPLY), withPayload(ev.item(1, 'dm'), over), ev.ruling(1, DM_REPLY), changed(1, 2, over), ruling(second)]));
    const plain = story({});
    const marked = story(keyed);
    expect(marked.items[itemOf(1)]).toEqual({ ...plain.items[itemOf(1)], contentKeyed: true });
    expect(marked.rulings).toEqual(plain.rulings);
    expect(Object.keys(marked.rulings)).toEqual([rulingId(itemOf(1), 1, contentOf(1), TUPLE_HASH), rulingId(itemOf(1), 2, second, TUPLE_HASH)].sort());
  });
});

describe('the journal: an item entry and its digest', () => {
  const item = {
    channel: 'linkedin' as const, kind: 'invite', contentHash: h('c'), receivedAt: '2026-12-05T10:00:00.000Z', firstOfKind: true, personWritten: false,
    manifestHash: h('m'), triggerHitCount: 1, spanCount: 2, patternFields: { mutuals: 'yes', sender: 'ab' },
  };
  const fields = {
    channel: item.channel, kind: item.kind, contentHash: item.contentHash, receivedAt: item.receivedAt, firstOfKind: true, personWritten: false, triggerHitCount: 1, spanCount: 2,
    manifestHash: item.manifestHash, patternFields: { mutuals: 'yes', sender: 'ab' }, nonce: h('n'), after: h('r'),
  };
  const sha = (o: unknown) => createHash('sha256').update(canonicalize(o)).digest('hex');

  it('GUARD: an unmarked item\'s digest is byte for byte what it was (pinned to the field list from before the marker), and the versions are still 1', () => {
    expect(witnessItemDigest(item, h('n'), h('r'))).toBe(sha(fields));
    // Anything that is not exactly `true` is "unmarked": the digest never holds `contentKeyed: false`.
    for (const not of [undefined, false, null, 'true', 1]) expect(witnessItemDigest({ ...item, contentKeyed: not }, h('n'), h('r')), String(not)).toBe(sha(fields));
    expect(DIGEST_VERSION).toBe(1);
    expect(RECEIPTS_VERSION).toBe(1);
  });

  it('GUARD: a marked item\'s digest covers the marker: it differs from the unmarked one, and is the hash of the same fields with `contentKeyed: true`', () => {
    const marked = witnessItemDigest({ ...item, contentKeyed: true }, h('n'), h('r'));
    expect(marked).not.toBe(witnessItemDigest(item, h('n'), h('r')));
    expect(marked).toBe(sha({ ...fields, contentKeyed: true }));
    // With no receipt: `after` is left out as before, and the marker still counts.
    const { after: _after, ...noAfter } = fields;
    expect(witnessItemDigest({ ...item, contentKeyed: true }, h('n'), null)).toBe(sha({ ...noAfter, contentKeyed: true }));
  });

  it('GUARD: the entry takes a clear `contentKeyed` only as `true`, on an item entry only; an entry without it parses to exactly what it did', () => {
    const entry = { type: 'item', digest: h('d'), nonce: h('n'), contentHash: h('c'), manifestHash: h('m'), receivedAt: '2026-12-05T09:59:00.000Z', after: null };
    expect(ReceiptsEntry.parse(entry)).toEqual(entry);
    expect(ReceiptsEntry.parse({ ...entry, contentKeyed: true })).toEqual({ ...entry, contentKeyed: true });
    for (const bad of BAD) expect(ReceiptsEntry.safeParse({ ...entry, contentKeyed: bad }).success, JSON.stringify(bad)).toBe(false);
    const hold = { type: 'hold', digest: h('hd'), itemId: itemOf(1), reason: 'trigger' };
    expect(ReceiptsEntry.safeParse(hold).success).toBe(true);
    expect(ReceiptsEntry.safeParse({ ...hold, contentKeyed: true }).success).toBe(false);
    const ruling = { type: 'ruling', digest: h('rd'), itemId: itemOf(1), observation: 1, rulingId: h('rid'), contentHash: h('c'), tupleHash: h('t'), decisionType: DM_REPLY, answer: 'settle', edgeChecks: [] };
    expect(ReceiptsEntry.safeParse(ruling).success).toBe(true);
    expect(ReceiptsEntry.safeParse({ ...ruling, contentKeyed: true }).success).toBe(false);
  });
});

describe('`witnessItemEntry`: the entry and its digest are made together, from the one digest object', () => {
  const d = ItemDigest.parse(digest({ kind: 'invite', triggerHits: ['money'], patternFields: { mutuals: 'yes', sender: 'ab' } }));
  const counts = { triggerHitCount: 1, spanCount: 1 };

  it('GUARD: without the marker the entry has no marker: the clear fields (since piece 5b the channel and the kind too) and the digest of the digest object, which is the digest it always was', () => {
    for (const after of [h('r'), null]) {
      const e = witnessItemEntry(d, h('n'), after);
      expect(e).toEqual({
        type: 'item', digest: witnessItemDigest({ ...d, ...counts }, h('n'), after),
        nonce: h('n'), contentHash: d.contentHash, manifestHash: d.manifestHash, receivedAt: d.receivedAt, after, channel: 'linkedin', kind: 'invite',
      });
      expect(Object.keys(e).sort()).toEqual(['after', 'channel', 'contentHash', 'digest', 'kind', 'manifestHash', 'nonce', 'receivedAt', 'type']);
      expect(ReceiptsEntry.parse(e)).toEqual(e);
    }
    // The counts are the digest object's own: its trigger hits and its spans.
    expect(witnessItemEntry({ ...d, triggerHits: [] }, h('n'), null).digest).toBe(witnessItemDigest({ ...d, triggerHitCount: 0, spanCount: 1 }, h('n'), null));
    expect(witnessItemEntry({ ...d, spans: [span, span] }, h('n'), null).digest).toBe(witnessItemDigest({ ...d, triggerHitCount: 1, spanCount: 2 }, h('n'), null));
  });

  it('GUARD: with the marker it is on the entry in the clear AND inside its digest, never one without the other', () => {
    const marked = witnessItemEntry({ ...d, contentKeyed: true }, h('n'), h('r'));
    const plain = witnessItemEntry(d, h('n'), h('r'));
    expect(marked.contentKeyed).toBe(true);
    expect(marked.digest).toBe(witnessItemDigest({ ...d, ...counts, contentKeyed: true }, h('n'), h('r')));
    expect(marked.digest).not.toBe(plain.digest);
    expect(marked).toEqual({ ...plain, digest: marked.digest, contentKeyed: true });
    expect(ReceiptsEntry.parse(marked)).toEqual(marked);
    // The reader's rule, both ways: the digest recomputed with the ENTRY's own marker is the entry's digest.
    for (const e of [marked, plain]) expect(witnessItemDigest({ ...d, ...counts, contentKeyed: e.contentKeyed }, e.nonce, e.after)).toBe(e.digest);
    // Anything that is not exactly `true` is no marker: not on the entry, not in the digest.
    for (const not of [undefined, false, null, 'true', 1]) expect(witnessItemEntry({ ...d, contentKeyed: not as never }, h('n'), h('r')), String(not)).toEqual(plain);
  });
});
