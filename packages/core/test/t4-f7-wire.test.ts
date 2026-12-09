import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ADAPT_KINDS, CAPS, HoldsPost, HoldsPostUnwitnessed, ItemDigest, ItemDigestUnwitnessed, itemPatternFields, ItemsPost, ItemsPostUnwitnessed, OutcomesPost, OutcomesPostUnwitnessed,
  PackPost, ReceiptsPost, RulingsPost, RulingsPostUnwitnessed, Witness,
} from '../src/wire.ts';
import { ReplaysPost, ReplaysPostUnwitnessed, ReplaysPreflightPost } from '../src/replay.ts';
import { EVENTS } from '../src/events.ts';
import { CONTENT_1, ITEM, MANIFEST, MANIFEST_HASH, TUPLE } from './fixtures.ts';

// The edge as witness, piece 2: the wire. The optional `witness` object on the five request
// bodies that write under the person's lock, `nonce` and `after` on the item digest, the
// hello's body, the `Unwitnessed` schemas a ledger that issues no receipts parses with, and
// the one filter for an item's pattern facts. Every id and hash here is made up. Every test
// marked GUARD was run with its guard taken out and seen to fail.

const h = (s: string) => createHash('sha256').update(s).digest('hex');
const POST = 'e0000000-0000-4000-8000-000000000001';
const witness = (over: Record<string, unknown> = {}) => ({ post: POST, after: h('the receipt the seat holds'), edgeAt: '2026-12-05T10:00:00Z', ...over });
const span = { text: 'x'.repeat(10), start: 0, end: 10 };
const digest = (over: Record<string, unknown> = {}) => ({
  channel: 'linkedin', kind: 'invite', manifestHash: MANIFEST_HASH, externalRef: 'urn:li:invitation:7001',
  deepLink: 'https://www.linkedin.com/mynetwork/invitation-manager/', contentHash: CONTENT_1, party: {}, receivedAt: '2026-12-01T08:55:00Z',
  triggerHits: [], firstOfKind: false, personWritten: false, spans: [span], ...over,
});
const ruling = () => ({
  itemId: ITEM, contentHash: CONTENT_1, decisionType: 'linkedin.invite.ignore', answer: 'settle', wouldBe: 'ignore',
  basis: { kind: 'quote', span }, reason: 'recruiter spam', confidence: 0.9, tuple: TUPLE, edgeChecks: [],
});
const report = () => ({
  runId: 'e0000000-0000-4000-8000-000000000009', channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tuple: TUPLE,
  items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: '2026-12-05T09:59:00Z',
});

/** The five bodies that write under the person's lock: the schema that takes a witness, the one from before it, and a body both take. */
const FIVE: Array<[string, z.ZodType, z.ZodType, Record<string, unknown>]> = [
  ['items', ItemsPost, ItemsPostUnwitnessed, { items: [digest()] }],
  ['rulings', RulingsPost, RulingsPostUnwitnessed, { rulings: [ruling()] }],
  ['holds', HoldsPost, HoldsPostUnwitnessed, { holds: [{ itemId: ITEM, reason: 'instruction', span }] }],
  ['outcomes', OutcomesPost, OutcomesPostUnwitnessed, { outcomes: [{ itemId: ITEM, rulingId: h('r'), outcome: 'accepted', basis: 'connections', observedAt: '2026-12-05T10:00:00Z' }] }],
  ['replays', ReplaysPost, ReplaysPostUnwitnessed, { replay: report() }],
];
/** What a failed parse says, as a ledger's door reads it: the issue codes and their paths. */
const issues = (schema: z.ZodType, body: unknown) => {
  const p = schema.safeParse(body);
  return p.success ? 'ok' : JSON.stringify(p.error.issues.map((i) => [i.code, i.path, (i as { keys?: string[] }).keys?.length ?? 0]));
};

describe('`witness`: a post id, the receipt the seat holds, and its clock', () => {
  it('GUARD: exactly three keys; `after` is a receipt or null, never left out; nothing else rides along', () => {
    expect(Witness.safeParse(witness()).success).toBe(true);
    expect(Witness.safeParse(witness({ after: null })).success).toBe(true);
    for (const bad of [{ seq: 7 }, { count: 3 }, { head: h('x') }, { receipt: h('x') }]) expect(Witness.safeParse(witness(bad)).success, JSON.stringify(bad)).toBe(false);
    for (const bad of [{ post: 'not-a-uuid' }, { after: 'abc' }, { after: undefined }, { after: h('x').toUpperCase() }, { edgeAt: 'yesterday' }, { edgeAt: undefined }, { post: undefined }]) {
      expect(Witness.safeParse(witness(bad)).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('is optional on each of the five bodies: a body without it parses to what it always did, and with it the witness is kept', () => {
    for (const [name, withWitness, , body] of FIVE) {
      expect(withWitness.parse(body), name).toEqual(body);
      expect(withWitness.parse({ ...body, witness: witness() }), name).toEqual({ ...body, witness: witness() });
      expect(withWitness.safeParse({ ...body, witness: { ...witness(), extra: 1 } }).success, name).toBe(false);
      expect(withWitness.safeParse({ ...body, witness: null }).success, name).toBe(false);
      expect(withWitness.safeParse({ ...body, zzz: 1 }).success, name).toBe(false);
    }
  });

  it('GUARD: the hello is a witness and nothing else', () => {
    expect(ReceiptsPost.safeParse({ witness: witness({ after: null }) }).success).toBe(true);
    expect(ReceiptsPost.safeParse({}).success).toBe(false);
    expect(ReceiptsPost.safeParse({ witness: witness(), items: [] }).success).toBe(false);
  });

  it('GUARD: the two requests that take no lock take no witness: a pack registration and a replay preflight', () => {
    expect(PackPost.safeParse({ manifest: MANIFEST }).success).toBe(true);
    expect(PackPost.safeParse({ manifest: MANIFEST, witness: witness() }).success).toBe(false);
    const ask = { channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tuple: TUPLE };
    expect(ReplaysPreflightPost.safeParse({ replay: ask }).success).toBe(true);
    expect(ReplaysPreflightPost.safeParse({ replay: ask, witness: witness() }).success).toBe(false);
  });
});

describe('`nonce` and `after` on the item digest', () => {
  it('are optional, each 32 bytes of lowercase hex; a digest without them is the digest it was', () => {
    expect(ItemDigest.parse(digest())).toEqual(digest());
    expect(ItemDigest.parse(digest({ nonce: h('n'), after: h('a') }))).toMatchObject({ nonce: h('n'), after: h('a') });
    for (const bad of [{ nonce: 'abc' }, { nonce: null }, { after: '' }, { after: 0 }, { after: h('a').slice(0, 62) }, { nonce: h('n').toUpperCase() }]) expect(ItemDigest.safeParse(digest(bad)).success, JSON.stringify(bad)).toBe(false);
  });

  it('GUARD: `after: null` is its own form ("no receipt"), kept as null by the parse and never read as absent; the event\'s payload has no such form', () => {
    const parsed = ItemDigest.parse(digest({ nonce: h('n'), after: null }));
    expect(Object.hasOwn(parsed, 'after')).toBe(true);
    expect(parsed.after).toBeNull();
    expect(Object.hasOwn(ItemDigest.parse(digest({ nonce: h('n') })), 'after')).toBe(false);
    expect(ItemsPost.parse({ items: [digest({ after: null })], witness: witness() }).items[0]!.after).toBeNull();
    // A ledger that issues no receipts refuses the key in every form, as the unknown key it is.
    expect(issues(ItemsPostUnwitnessed, { items: [digest({ after: null })] })).toBe(JSON.stringify([['unrecognized_keys', ['items', 0], 1]]));
    // What is written to the log is a receipt or nothing: `item.observed.after` is never null.
    const base = { itemId: ITEM, channel: 'linkedin', kind: 'invite', contentHash: CONTENT_1, receivedAt: '2026-12-01T08:55:00Z', firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: 'e0000000-0000-4000-8000-000000000002', manifestHash: MANIFEST_HASH };
    expect(EVENTS['item.observed'].payload.safeParse({ ...base, after: h('a') }).success).toBe(true);
    expect(EVENTS['item.observed'].payload.safeParse({ ...base, after: null }).success).toBe(false);
  });
});

describe('the `Unwitnessed` schemas: the bodies as they were before the witness fields', () => {
  it('GUARD: `witness`, `nonce` and `after` are refused EXACTLY as any unknown key is: the same issue at the same path', () => {
    for (const [name, , before, body] of FIVE) {
      expect(before.parse(body), name).toEqual(body);
      const refused = issues(before, { ...body, witness: witness() });
      expect(refused, name).not.toBe('ok');
      expect(refused, name).toBe(issues(before, { ...body, zzz: witness() }));
      expect(refused, name).toBe(JSON.stringify([['unrecognized_keys', [], 1]]));
    }
    for (const key of ['nonce', 'after']) {
      const refused = issues(ItemsPostUnwitnessed, { items: [digest({ [key]: h('x') })] });
      expect(refused, key).toBe(issues(ItemsPostUnwitnessed, { items: [digest({ zzz: h('x') })] }));
      expect(refused, key).toBe(JSON.stringify([['unrecognized_keys', ['items', 0], 1]]));
    }
  });

  it('GUARD: each is the witnessed schema minus those keys and nothing else: the same keys, the same caps, the same refusals', () => {
    expect(Object.keys(ItemDigestUnwitnessed.shape)).toEqual(Object.keys(ItemDigest.shape).filter((k) => k !== 'nonce' && k !== 'after'));
    expect(Object.keys(ItemDigest.shape).slice(-2)).toEqual(['nonce', 'after']);
    const shapes: Array<[z.ZodObject, z.ZodObject]> = [[ItemsPost, ItemsPostUnwitnessed], [RulingsPost, RulingsPostUnwitnessed], [HoldsPost, HoldsPostUnwitnessed], [OutcomesPost, OutcomesPostUnwitnessed], [ReplaysPost, ReplaysPostUnwitnessed]];
    for (const [w, u] of shapes) expect(Object.keys(u.shape)).toEqual(Object.keys(w.shape).filter((k) => k !== 'witness'));
    // The caps of a post are the same on both (a list one over the cap, an empty list).
    const over = { items: Array.from({ length: CAPS.itemsPerPost + 1 }, () => digest()) };
    const full = { items: Array.from({ length: CAPS.itemsPerPost }, () => digest()) };
    for (const s of [ItemsPost, ItemsPostUnwitnessed]) {
      expect(s.safeParse(full).success).toBe(true);
      expect(s.safeParse(over).success).toBe(false);
      expect(s.safeParse({ items: [] }).success).toBe(false);
    }
    // What either refuses of a body with no witness field, the other refuses the same way.
    for (const [name, withWitness, before, body] of FIVE) {
      const key = Object.keys(body)[0]!;
      for (const bad of [{ ...body, [key]: 'words' }, { [key]: undefined }, { ...body, zzz: 1 }, {}]) expect(issues(before, bad), name).toBe(issues(withWitness, bad));
    }
    expect(issues(ItemsPostUnwitnessed, { items: [digest({ contentHash: 'abc', spans: 'none' })] })).toBe(issues(ItemsPost, { items: [digest({ contentHash: 'abc', spans: 'none' })] }));
  });
});

describe('itemPatternFields: which pattern facts of a digest are kept, in one place', () => {
  it('GUARD: facts only for a kind that may adapt; `mutuals` only for an invite; `sender` only as a bucket; never an empty object', () => {
    expect(ADAPT_KINDS).toEqual(['invite', 'follower']);
    expect(itemPatternFields({ kind: 'invite', patternFields: { mutuals: 'yes', sender: 'ab' } })).toEqual({ patternFields: { mutuals: 'yes', sender: 'ab' } });
    expect(itemPatternFields({ kind: 'invite', patternFields: { mutuals: 'no' } })).toEqual({ patternFields: { mutuals: 'no' } });
    // A follower has a sender and no mutual line.
    expect(itemPatternFields({ kind: 'follower', patternFields: { mutuals: 'yes', sender: 'ab' } })).toEqual({ patternFields: { sender: 'ab' } });
    expect(itemPatternFields({ kind: 'follower', patternFields: { mutuals: 'yes' } })).toEqual({});
    // Any other kind: nothing, whatever the pack sent.
    for (const kind of ['dm', 'comment', 'message', '']) expect(itemPatternFields({ kind, patternFields: { mutuals: 'yes', sender: 'ab' } }), kind).toEqual({});
    // A value outside the closed lists is dropped, not passed on.
    expect(itemPatternFields({ kind: 'invite', patternFields: { mutuals: 'maybe', sender: 'AB' } })).toEqual({});
    expect(itemPatternFields({ kind: 'invite', patternFields: { mutuals: 'yes', sender: 'abc' } })).toEqual({ patternFields: { mutuals: 'yes' } });
    expect(itemPatternFields({ kind: 'invite', patternFields: { sender: 7 } })).toEqual({});
    expect(itemPatternFields({ kind: 'invite' })).toEqual({});
    expect(itemPatternFields({ kind: 'invite', patternFields: {} })).toEqual({});
  });

  it('what it returns is always a `patternFields` the event\'s own schema takes', () => {
    const payload = EVENTS['item.observed'].payload;
    const base = { itemId: ITEM, channel: 'linkedin', kind: 'invite', contentHash: CONTENT_1, receivedAt: '2026-12-01T08:55:00Z', firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: 'e0000000-0000-4000-8000-000000000002', manifestHash: MANIFEST_HASH };
    for (const facts of [{ mutuals: 'yes', sender: 'ab' }, { sender: 'ff' }, { mutuals: 'no' }, {}, { mutuals: 'maybe' }]) {
      expect(payload.safeParse({ ...base, ...itemPatternFields({ kind: 'invite', patternFields: facts }) }).success, JSON.stringify(facts)).toBe(true);
    }
  });
});
