import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { genesisHash, link } from '../src/chain.ts';
import { EVENTS, EVENT_TYPES_SINCE, VOCABULARY_VERSION, VOCABULARY_VERSIONS, vocabularyVersionOf } from '../src/events.ts';
import {
  applyEvent, emptyState, firstReceiptSeq, foldAll, FOLD_NAMES, hasReceipt, NEWEST_EPOCH_EVENTS, seedAnchored, touchedKeys, viewOf, WITNESS_EVENTS, WITNESS_FOLD_NAMES,
  type EpochRow, type FoldState,
} from '../src/folds/index.ts';
import { checkRate, drawnBeforeWitness, measures, rateCounts, rateLine, samplingLosses } from '../src/folds/measures.ts';
import type { Hex256 } from '../src/hash.ts';
import { idem } from '../src/idempotency.ts';
import { itemIdOf, itemIdOf2, UUID } from '../src/ids.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type ChainedEvent, type EventRecord } from '../src/record.ts';
import { drawU, eligible, isDrawn, NEVER_SILENT, type EligibilityInput } from '../src/sampler.ts';
import { PERSON, SEAT } from './fixtures.ts';
import {
  at, chain, contentOf, day, DM_REPLY, ev, FOLLOWER_FOLLOW, head, INVITE_ACCEPT, INVITE_IGNORE, DM_SKIP, itemOf, REPLIED, ridOf, seedOf, shown, silent,
} from './p5-fixtures.ts';

// The edge as witness, piece 1: core only. The `receipt.issued` and `log.restored` events
// (vocabulary version 4), the `receipts` and `restores` folds, `itemIdOf2`, `nonce` and `after` on `item.observed`, and `anchored` in
// `eligible`. Nothing writes any of these yet: a log with no receipt folds, counts and
// verifies exactly as it did. Every id, hash and number here is made up. Every test marked
// GUARD was run with its guard taken out and seen to fail.

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const SEAT_B = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const postOf = (n: number) => `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;

/** The receipt that ends request `n` of a seat. The nonce is the ledger's: 32 bytes nobody else knows. */
const receipt = (n: number, t: string, seatId = SEAT): EventRecord => ({
  ...plane, type: 'receipt.issued', actor_id: 'plane:receipts', at: t, idempotency_key: idem.receiptIssued(seatId, postOf(n)),
  payload: { seatId, post: postOf(n), nonce: h(`the ledger's nonce ${n}`) },
});
const seatB = (): EventRecord => ({ ...ev.seat(), idempotency_key: idem.seatCreated('jti-b'), payload: { ...ev.seat().payload, seatId: SEAT_B } });
const withPayload = (r: EventRecord, over: Record<string, unknown>): EventRecord => ({ ...r, payload: { ...r.payload, ...over } });

type Step = EventRecord | ((log: readonly ChainedEvent[]) => EventRecord);
/** Chain the steps in the order given. A step may read the log so far (an item names the hash of a receipt before it). */
function log(steps: readonly Step[]): ChainedEvent[] {
  const out: ChainedEvent[] = [];
  let prev = genesisHash(PERSON);
  for (const s of steps) {
    const e = link(prev, typeof s === 'function' ? s(out) : s, out.length + 1);
    prev = e.hash;
    out.push(e);
  }
  return out;
}
/** The hash of the newest receipt in the log so far: what the seat holds. */
const held = (l: readonly ChainedEvent[]) => l.filter((e) => e.type === 'receipt.issued').at(-1)!.hash;
/** Item `n`, a `dm`, sent after the newest receipt (or with `over`). */
const itemAfter = (n: number, t: string, over?: Record<string, unknown>): Step => (l) => withPayload(ev.item(n, 'dm', t), over ?? { after: held(l) });
const TYPES = [DM_REPLY, DM_SKIP, INVITE_ACCEPT, INVITE_IGNORE, FOLLOWER_FOLLOW].map(ev.type);
const rulingRow = (s: FoldState, n: number) => s.rulings[ridOf(n)]!;

// ── The vocabulary ────────────────────────────────────────────────────────────────────────

describe('vocabulary version 4: `receipt.issued` (and `log.restored`, below)', () => {
  it('is version 4, and the version before it was 3 (F6 took 3 for adapt.started and adapt.stopped)', () => {
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect(VOCABULARY_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(EVENT_TYPES_SINCE[4]).toEqual(['receipt.issued', 'log.restored']);
    expect(EVENTS['receipt.issued']).toMatchObject({ group: 'witness', actors: ['plane'], content: 'none' });
    expect(lintPayloadSchema(EVENTS['receipt.issued'].payload)).toEqual([]);
  });

  it('GUARD: a log says 4 only when it holds a receipt; every other log says what it said', () => {
    expect(vocabularyVersionOf(['item.observed', 'receipt.issued'])).toBe(4);
    expect(vocabularyVersionOf(['receipt.issued', 'adapt.started', 'epoch.abandoned'])).toBe(4);
    expect(vocabularyVersionOf(['adapt.started', 'epoch.abandoned'])).toBe(3);
    expect(vocabularyVersionOf(['epoch.abandoned', 'adapt.stopped'])).toBe(3);
    expect(vocabularyVersionOf(['epoch.abandoned', 'item.observed'])).toBe(2);
    expect(vocabularyVersionOf(head().map((r) => r.type))).toBe(1);
    // `nonce` and `after` are optional fields, not names: an item that carries them moves no version.
    expect(vocabularyVersionOf([withPayload(ev.item(1, 'dm'), { nonce: h('n'), after: h('a') }).type])).toBe(1);
  });

  it('GUARD: the payload is a seat, a post and 32 bytes (and at most `unknownAfter`): no sequence number, no count, no time', () => {
    const good = receipt(1, at(1));
    expect(() => validateEvent(good)).not.toThrow();
    expect(Object.keys(good.payload).sort()).toEqual(['nonce', 'post', 'seatId']);
    for (const extra of [{ seq: 7 }, { count: 3 }, { at: at(1) }, { head: h('x') }]) {
      expect(() => validateEvent(withPayload(good, extra)), JSON.stringify(extra)).toThrow(/unrecognised key/);
    }
    for (const nonce of ['', 'abc', h('x').slice(0, 62), h('x').toUpperCase(), 7]) expect(() => validateEvent(withPayload(good, { nonce })), String(nonce)).toThrow();
    expect(() => validateEvent(withPayload(good, { post: 'not-a-uuid' }))).toThrow();
    // Only the ledger writes one, and it carries no content.
    expect(() => validateEvent({ ...good, actor_kind: 'seat', actor_id: SEAT })).toThrow();
    expect(() => validateEvent({ ...good, content_hash: h('content') })).toThrow(/CONTENT_NOT_ALLOWED/);
  });

  it('the key names the seat and the post, never a sequence number', () => {
    expect(idem.receiptIssued(SEAT, postOf(1))).toBe(`receipt:${SEAT}:${postOf(1)}`);
    expect(idem.receiptIssued(SEAT, postOf(1))).not.toBe(idem.receiptIssued(SEAT, postOf(2)));
    expect(idem.receiptIssued(SEAT, postOf(1))).not.toBe(idem.receiptIssued(SEAT_B, postOf(1)));
  });
});

// ── The receipts fold ─────────────────────────────────────────────────────────────────────

describe('the receipts fold', () => {
  it('is one more fold, after `replays`; a row is keyed by the HASH of its event and holds the seat and where it stands', () => {
    expect(WITNESS_FOLD_NAMES).toEqual(['receipts', 'restores']);
    // GAP-193(e): the kill-switch fold follows them.
    expect(FOLD_NAMES.slice(-3)).toEqual(['receipts', 'restores', 'killSwitches']);
    expect(emptyState().receipts).toEqual({});
    const l = log([ev.seat(), receipt(1, at(1)), receipt(2, at(2))]);
    const s = foldAll(l);
    expect(Object.keys(s.receipts).sort()).toEqual([l[1]!.hash, l[2]!.hash].sort());
    expect(s.receipts[l[1]!.hash]).toEqual({ receipt: l[1]!.hash, seatId: SEAT, seq: 2, epoch: 0, lastSeq: 2 });
    expect(s.receipts[l[2]!.hash]).toEqual({ receipt: l[2]!.hash, seatId: SEAT, seq: 3, epoch: 0, lastSeq: 3 });
    expect(hasReceipt(s)).toBe(true);
    expect(firstReceiptSeq(s)).toBe(2);
  });

  it('the receipt is the hash of an event the seat cannot predict: the same request under another nonce is another receipt', () => {
    const one = log([ev.seat(), receipt(1, at(1))]);
    const other = log([ev.seat(), withPayload(receipt(1, at(1)), { nonce: h('another nonce') })]);
    expect(one[0]!.hash).toBe(other[0]!.hash);
    expect(one[1]!.hash).not.toBe(other[1]!.hash);
    expect(one[1]!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('GUARD: the key must name the receipt\'s own seat and post', () => {
    for (const key of [idem.receiptIssued(SEAT, postOf(2)), idem.receiptIssued(SEAT_B, postOf(1)), idem.receipt(SEAT as never, 2), 'receipt']) {
      expect(() => foldAll(log([ev.seat(), { ...receipt(1, at(1)), idempotency_key: key }])), key).toThrow(/receipt key does not name its seat and its post/);
    }
  });

  it('GUARD: a receipt is given only to a seat the log created', () => {
    expect(() => foldAll(log([ev.seat(), receipt(1, at(1), SEAT_B)]))).toThrow(/which the log never created/);
    expect(() => foldAll(log([receipt(1, at(1))]))).toThrow(/which the log never created/);
    expect(() => foldAll(log([ev.seat(), seatB(), receipt(1, at(1), SEAT_B)]))).not.toThrow();
  });

  it('a log with no receipt has an empty table, no first receipt, and is not witnessed; a state made before the table existed reads the same', () => {
    const s = foldAll(chain([...head(), ...silent(1, DM_REPLY)]));
    expect(s.receipts).toEqual({});
    expect(hasReceipt(s)).toBe(false);
    expect(firstReceiptSeq(s)).toBeNull();
    const { receipts: _r, ...rest } = s;
    const old: Partial<FoldState> = rest;
    expect(hasReceipt(old)).toBe(false);
    expect(firstReceiptSeq(old)).toBeNull();
    expect(firstReceiptSeq({ receipts: { x: { receipt: 'x', seatId: SEAT, seq: Number.NaN, epoch: 0, lastSeq: 1 } } })).toBeNull();
  });
});

// ── itemIdOf2 ─────────────────────────────────────────────────────────────────────────────

describe('itemIdOf2: the item id as a hash of a nonce the edge made', () => {
  const nonce = h('the edge\'s nonce 1');

  it('is a hash-made UUID of the person and the nonce, the same shape as `itemIdOf`, under its own tag', () => {
    const id = itemIdOf2(PERSON, nonce);
    expect(id).toMatch(UUID);
    expect(id[14]).toBe('8');
    expect('89ab').toContain(id[19]);
    expect(itemIdOf2(PERSON, nonce)).toBe(id);
    expect(itemIdOf2(PERSON, h('the edge\'s nonce 2'))).not.toBe(id);
    expect(itemIdOf2(SEAT, nonce)).not.toBe(id);
    // Another function than `itemIdOf`, which is untouched: the nonce as a key gives another id.
    expect(itemIdOf(PERSON, nonce)).not.toBe(id);
    // Pinned: SHA-256 over the canonical JSON of ["bantuo/item/v2", person, nonce], first 16 bytes.
    const hex = createHash('sha256').update(JSON.stringify(['bantuo/item/v2', PERSON, nonce])).digest('hex');
    expect(id.replaceAll('-', '').slice(0, 12)).toBe(hex.slice(0, 12));
    expect(id.replaceAll('-', '').slice(20)).toBe(hex.slice(20, 32));
    expect(itemIdOf(PERSON, 'item:linkedin:k')).toBe(itemIdOf(PERSON, 'item:linkedin:k'));
  });

  it('refuses what is not a person id and 32 bytes of lowercase hex', () => {
    for (const bad of ['', 'abc', nonce.slice(0, 63), nonce.toUpperCase(), `${nonce}00`, 7 as never, undefined as never]) expect(() => itemIdOf2(PERSON, bad), String(bad)).toThrow(/an item nonce is 32 bytes/);
    expect(() => itemIdOf2('nobody', nonce)).toThrow(/personId/);
  });
});

// ── nonce and after on item.observed ──────────────────────────────────────────────────────

describe('item.observed: `nonce` and `after`', () => {
  const nonce = h('the edge\'s nonce 7');
  const made = itemIdOf2(PERSON, nonce);
  const madeItem = (over: Record<string, unknown> = {}): EventRecord => withPayload(ev.item(7, 'dm', at(2)), { itemId: made, nonce, ...over });

  it('both are optional: an item without them validates and folds to the row it always had', () => {
    const plain = foldAll(log([ev.seat(), ev.item(1, 'dm')]));
    expect(Object.keys(plain.items[itemOf(1)]!)).not.toContain('afterEpoch');
    expect(touchedKeys(ev.item(1, 'dm').payload, ev.item(1, 'dm')).receipts).toEqual([]);
    for (const bad of [{ nonce: 'abc' }, { after: 'abc' }, { nonce: null }, { after: null }]) expect(() => validateEvent(withPayload(ev.item(1, 'dm'), bad)), JSON.stringify(bad)).toThrow();
  });

  it('GUARD: an item that carries a nonce has the id that nonce gives', () => {
    expect(foldAll(log([ev.seat(), madeItem()])).items[made]).toMatchObject({ itemId: made, observations: 1 });
    expect(() => foldAll(log([ev.seat(), madeItem({ itemId: itemOf(7) })]))).toThrow(/is not made from its nonce/);
    expect(() => foldAll(log([ev.seat(), madeItem({ nonce: h('a nonce the ledger liked better') })]))).toThrow(/is not made from its nonce/);
  });

  it('GUARD: the nonce is on the FIRST observation only', () => {
    const again = (over: Record<string, unknown>): EventRecord => ({ ...madeItem({ contentHash: contentOf(8), ...over }), at: at(3), idempotency_key: idem.itemChanged(made, 2) });
    const { nonce: _n, ...noNonce } = again({}).payload;
    expect(foldAll(log([ev.seat(), madeItem(), { ...again({}), payload: noNonce }])).items[made]).toMatchObject({ observations: 2 });
    expect(() => foldAll(log([ev.seat(), madeItem(), again({})]))).toThrow(/carries a nonce on a later observation/);
  });

  it('`after` names a receipt of the log: the row keeps the epoch that receipt stands in (never "anchored"), and the event names its row', () => {
    const l = log([ev.seat(), receipt(1, at(1)), itemAfter(1, at(2))]);
    const s = foldAll(l);
    expect(s.items[itemOf(1)]).toMatchObject({ afterEpoch: 0 });
    expect(Object.keys(s.items[itemOf(1)]!)).not.toContain('anchored');
    expect(touchedKeys(l[2]!.payload, l[2]!).receipts).toEqual([l[1]!.hash]);
    expect(viewOf(s, l[2]!).receipts).toEqual({ [l[1]!.hash]: s.receipts[l[1]!.hash] });
  });

  it('GUARD: `after` must name a receipt that is in the log before the item', () => {
    expect(() => foldAll(log([ev.seat(), receipt(1, at(1)), itemAfter(1, at(2), { after: h('a head the ledger never gave') })]))).toThrow(/sent after a receipt that is not in the log before it/);
    // A receipt written AFTER the item is not one the seat could have held.
    const later = log([ev.seat(), receipt(1, at(1)), receipt(2, at(3))])[2]!.hash;
    expect(() => foldAll(log([ev.seat(), receipt(1, at(1)), itemAfter(1, at(2), { after: later }), receipt(2, at(3))]))).toThrow(/not in the log before it/);
    // A name every object has is not a receipt.
    expect(() => applyEvent({ ...emptyState(), seats: foldAll(log([ev.seat()])).seats }, link(genesisHash(PERSON), withPayload(ev.item(1, 'dm'), { after: h('x') }), 2))).toThrow(/not in the log before it/);
  });

  it('GUARD: `after` must name a receipt given to the seat that sent the item', () => {
    const steps: Step[] = [ev.seat(), seatB(), receipt(1, at(1), SEAT_B), itemAfter(1, at(2))];
    expect(() => foldAll(log(steps))).toThrow(/a receipt given to another seat/);
    expect(() => foldAll(log([ev.seat(), seatB(), receipt(1, at(1), SEAT_B), receipt(2, at(1)), itemAfter(1, at(2))]))).not.toThrow();
  });

  it('GUARD: the receipt is the LATEST observation\'s: a later observation without `after` is not anchored by an earlier one\'s', () => {
    const changed = (over: Record<string, unknown> = {}): EventRecord => ({
      ...withPayload(ev.item(1, 'dm', at(4)), { contentHash: contentOf(99), ...over }), idempotency_key: idem.itemChanged(itemOf(1), 2),
    });
    const base: Step[] = [ev.epochOpened(1, seedOf(1), 100, at(0)), ev.seat(), receipt(1, at(1)), itemAfter(1, at(2)), receipt(2, at(3))];
    expect(foldAll(log(base)).items[itemOf(1)]).toMatchObject({ afterEpoch: 1 });
    const without = foldAll(log([...base, changed()])).items[itemOf(1)]!;
    expect(without.observations).toBe(2);
    expect(Object.keys(without)).not.toContain('afterEpoch');
    expect(foldAll(log([...base, (l) => changed({ after: held(l) })])).items[itemOf(1)]).toMatchObject({ afterEpoch: 1, observations: 2 });
  });
});

// ── anchored ──────────────────────────────────────────────────────────────────────────────

describe('seedAnchored: the receipt stands at or after the first event that holds the epoch\'s seed hash', () => {
  const epoch = (n: number, seedHash: string, nextSeedHash: string, over: Partial<EpochRow> = {}): EpochRow => ({
    epoch: n, seedHash, nextSeedHash, silentPerMille: 100, open: true, seed: null, draws: 0, openedAt: at(0), openedSeq: n * 10, closedSeq: null, lastSeq: n * 10, ...over,
  });
  const chainOf = { 1: epoch(1, 'h1', 'h2', { open: false, seed: 's1' }), 2: epoch(2, 'h2', 'h3', { open: false, seed: 's2' }), 3: epoch(3, 'h3', 'h4') };

  it('epoch 1 is committed by its own opening only: a receipt from before any epoch does not anchor', () => {
    const one = { 1: epoch(1, 'h1', 'h2') };
    expect(seedAnchored(1, one, 1)).toBe(true);
    expect(seedAnchored(0, one, 1)).toBe(false);
  });

  it('GUARD: one turn of the week is anchored (the opening before committed this seed); two turns are not', () => {
    expect(seedAnchored(3, chainOf, 3)).toBe(true);
    expect(seedAnchored(2, chainOf, 3)).toBe(true);
    expect(seedAnchored(1, chainOf, 3)).toBe(false);
    expect(seedAnchored(0, chainOf, 3)).toBe(false);
  });

  it('GUARD: after an abandonment and a NEW seed, only a receipt after the epoch\'s own opening anchors', () => {
    const reseeded = { 1: epoch(1, 'h1', 'h2', { open: false, abandoned: 'seed-lost', abandonedSeq: 15 }), 2: epoch(2, 'h2-new', 'h3') };
    expect(seedAnchored(1, reseeded, 2)).toBe(false);
    expect(seedAnchored(2, reseeded, 2)).toBe(true);
    // Abandoned, and the next epoch opened with the hash that was committed: the commitment stands where it was written.
    const same = { 1: epoch(1, 'h1', 'h2', { open: false, abandoned: 'operator-stop', abandonedSeq: 15 }), 2: epoch(2, 'h2', 'h3') };
    expect(seedAnchored(1, same, 2)).toBe(true);
  });

  it('GUARD: fails closed: no receipt, a value that is not an epoch number, a missing epoch row; and without the row before, only the epoch\'s own opening counts', () => {
    for (const bad of [undefined, null, Number.NaN, -1, 1.5, '3', Number.POSITIVE_INFINITY, true]) expect(seedAnchored(bad as never, chainOf, 3), String(bad)).toBe(false);
    expect(seedAnchored(3, {}, 3)).toBe(false);
    expect(seedAnchored(3, null as never, 3)).toBe(false);
    expect(seedAnchored(4, chainOf, 4)).toBe(false);
    expect(seedAnchored(3, chainOf, 0)).toBe(false);
    expect(seedAnchored(2, { 3: chainOf[3] }, 3)).toBe(false);
    expect(seedAnchored(3, { 3: chainOf[3] }, 3)).toBe(true);
  });
});

describe('a ruling is anchored, or its row says it is not', () => {
  /** Epoch 1 opens, a seat, the types. Then the steps. */
  const story = (steps: readonly Step[]) => log([ev.epochOpened(1, seedOf(1), 100, at(0)), ev.seat(), ...TYPES, ...steps]);
  const ruled = (n: number, t: string): EventRecord => ev.ruling(n, DM_REPLY, {}, t);
  const drawn = (n: number, t: string, epoch = 1): EventRecord => ev.drawn(n, DM_REPLY, { epoch, dueAt: at(40 * day) }, t);
  const silentV = (n: number, t: string): EventRecord => ({ ...ev.silentVerdict(n), at: t });
  /** The week turns: epoch `n` closes and epoch `n + 1` opens, at the start of week `n + 1`. */
  const turn = (n: number): EventRecord[] => [ev.epochClosed(n, seedOf(n), at(n * 7 * day)), ev.epochOpened(n + 1, seedOf(n + 1), 100, at(n * 7 * day))];
  const anchoredRow = (s: FoldState, n: number) => { expect(Object.keys(rulingRow(s, n))).not.toContain('unanchored'); expect(rulingRow(s, n).lost).toBeUndefined(); };

  it('GUARD: before a log\'s first receipt nothing is unanchored: no row says so, and a ruling is drawn as it always was', () => {
    const s = foldAll(story([ev.item(1, 'dm', at(1)), ruled(1, at(2)), drawn(1, at(2)), silentV(1, at(2))]));
    anchoredRow(s, 1);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'open' });
    // The receipt comes AFTER the ruling: the ruling was recorded in a log that had none.
    anchoredRow(foldAll(story([ev.item(1, 'dm', at(1)), ruled(1, at(2)), drawn(1, at(2)), silentV(1, at(2)), receipt(1, at(3))])), 1);
  });

  it('a receipt says which epoch it stands in, an item sent after it carries that, and its ruling in that epoch is anchored and drawn', () => {
    const l = story([receipt(1, at(1)), itemAfter(1, at(2)), ruled(1, at(3)), drawn(1, at(3)), silentV(1, at(3))]);
    const s = foldAll(l);
    expect(Object.values(s.receipts)).toEqual([{ receipt: held(l), seatId: SEAT, seq: 8, epoch: 1, lastSeq: 8 }]);
    expect(s.items[itemOf(1)]).toMatchObject({ afterEpoch: 1 });
    anchoredRow(s, 1);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'open', epoch: 1 });
  });

  it('GUARD: from the first receipt on, a ruling on an item with no `after` is unanchored: marked, lost, and never drawn', () => {
    const base: Step[] = [receipt(1, at(1)), ev.item(1, 'dm', at(2)), ruled(1, at(3))];
    expect(rulingRow(foldAll(story(base)), 1)).toMatchObject({ unanchored: true, lost: 'unanchored', epoch: 1 });
    expect(() => foldAll(story([...base, drawn(1, at(3)), silentV(1, at(3))]))).toThrow(/is unanchored.*never silent/);
    // It gets a card, like any ruling that is not drawn.
    expect(() => foldAll(story([...base, ev.verdict(1, {}, at(3)), ev.cardOpened(1, 'dm', {}, at(4))]))).not.toThrow();
  });

  it('GUARD: a receipt from before the log\'s first epoch stands in epoch 0 and anchors nothing', () => {
    const steps: Step[] = [ev.seat(), ...TYPES, receipt(1, at(0)), ev.epochOpened(1, seedOf(1), 100, at(0)), itemAfter(1, at(2)), ev.ruling(1, DM_REPLY, {}, at(3))];
    const s = foldAll(log(steps));
    expect(Object.values(s.receipts)[0]).toMatchObject({ epoch: 0 });
    expect(s.items[itemOf(1)]).toMatchObject({ afterEpoch: 0 });
    expect(rulingRow(s, 1)).toMatchObject({ unanchored: true, lost: 'unanchored' });
    expect(() => foldAll(log([...steps, drawn(1, at(3))]))).toThrow(/is unanchored/);
  });

  it('GUARD (the honest turn): the week turns ONCE between the receipt and the ruling: anchored, and drawn', () => {
    // Sunday night: the seat's hello. Monday: the week turns on some other write. Then the item and its ruling.
    const itemAfterTurn = foldAll(story([receipt(1, at(7 * day - 10)), ...turn(1), itemAfter(1, at(7 * day + 6)), ruled(1, at(7 * day + 7)), drawn(1, at(7 * day + 7), 2), silentV(1, at(7 * day + 7))]));
    expect(itemAfterTurn.items[itemOf(1)]).toMatchObject({ afterEpoch: 1 });
    expect(rulingRow(itemAfterTurn, 1)).toMatchObject({ epoch: 2 });
    anchoredRow(itemAfterTurn, 1);
    expect(itemAfterTurn.silentChecks[ridOf(1)]).toMatchObject({ epoch: 2 });
    // The variant: the turn falls between the item and its ruling.
    const itemBeforeTurn = foldAll(story([receipt(1, at(7 * day - 10)), itemAfter(1, at(7 * day - 5)), ...turn(1), ruled(1, at(7 * day + 7)), drawn(1, at(7 * day + 7), 2), silentV(1, at(7 * day + 7))]));
    anchoredRow(itemBeforeTurn, 1);
  });

  it('GUARD (two turns): the week turns TWICE between the receipt and the ruling: unanchored, a card, and a draw is refused', () => {
    // The item is sent a week and a bit after the receipt it names; its ruling arrives inside the day, in epoch 3.
    const base: Step[] = [receipt(1, at(7 * day - 10)), ...turn(1), ...turn(2), itemAfter(1, at(14 * day + 6)), ruled(1, at(14 * day + 7))];
    const s = foldAll(story(base));
    expect(s.items[itemOf(1)]).toMatchObject({ afterEpoch: 1 });
    expect(rulingRow(s, 1)).toMatchObject({ epoch: 3, unanchored: true, lost: 'unanchored' });
    expect(() => foldAll(story([...base, drawn(1, at(14 * day + 7), 3), silentV(1, at(14 * day + 7))]))).toThrow(/is unanchored/);
    // A fresh receipt in the newest week anchors the same item.
    anchoredRow(foldAll(story([receipt(1, at(7 * day - 10)), ...turn(1), ...turn(2), receipt(2, at(14 * day + 5)), itemAfter(1, at(14 * day + 6)), ruled(1, at(14 * day + 7))])), 1);
  });

  it('GUARD (reseed): epoch 1 is abandoned and epoch 2 opens on a NEW seed between the receipt and the item: unanchored', () => {
    const abandoned: EventRecord = { ...plane, type: 'epoch.abandoned', actor_id: 'plane:sampler', at: at(60), idempotency_key: idem.epochAbandoned(1), payload: { epoch: 1, reason: 'seed-lost' } };
    const tail: Step[] = [itemAfter(1, at(62)), ruled(1, at(63))];
    // The seed of epoch 2 was made after the seat's receipt: the opening before it committed a seed that was thrown away.
    const reseed = foldAll(story([receipt(1, at(30)), abandoned, ev.epochOpened(2, h('a new seed'), 100, at(61)), ...tail]));
    expect(reseed.items[itemOf(1)]).toMatchObject({ afterEpoch: 1 });
    expect(rulingRow(reseed, 1)).toMatchObject({ epoch: 2, unanchored: true, lost: 'unanchored' });
    expect(() => foldAll(story([receipt(1, at(30)), abandoned, ev.epochOpened(2, h('a new seed'), 100, at(61)), ...tail, drawn(1, at(63), 2)]))).toThrow(/is unanchored/);
    // Epoch 2 opening with the seed epoch 1 had committed is the same commitment the receipt covers.
    anchoredRow(foldAll(story([receipt(1, at(30)), abandoned, ev.epochOpened(2, seedOf(2), 100, at(61)), ...tail])), 1);
    // A receipt written while NO epoch was open (after the abandonment) still stands in epoch 1, and anchors nothing on the new chain.
    const between = foldAll(story([abandoned, receipt(1, at(60)), ev.epochOpened(2, h('a new seed'), 100, at(61)), ...tail]));
    expect(Object.values(between.receipts)[0]).toMatchObject({ epoch: 1 });
    expect(rulingRow(between, 1)).toMatchObject({ unanchored: true });
  });

  it('`unanchored` is a fact of the row; `lost` is said only for a ruling that could have been drawn, after `late` and before `unlisted`', () => {
    const row = (steps: Step[]) => rulingRow(foldAll(story([receipt(1, at(1)), ...steps])), 1);
    // Not a settle: never drawn anyway, so not lost.
    const escalated = row([ev.item(1, 'dm', at(2)), ev.ruling(1, DM_REPLY, { answer: 'needs-you' }, at(3))]);
    expect(escalated).toMatchObject({ unanchored: true });
    expect(escalated.lost).toBeUndefined();
    // Late wins; unanchored is said before unlisted.
    expect(row([ev.item(1, 'dm', at(2)), ruled(1, at(2 + 25 * 60))])).toMatchObject({ unanchored: true, lost: 'late' });
    const { manifestListed: _l, ...unlisted } = ev.item(1, 'dm', at(2)).payload;
    expect(row([{ ...ev.item(1, 'dm', at(2)), payload: unlisted }, ruled(1, at(3))])).toMatchObject({ unanchored: true, unlisted: true, lost: 'unanchored' });
    // Anchored and unlisted is `unlisted`, as it always was.
    const anchoredUnlisted = rulingRow(foldAll(story([receipt(1, at(1)), (l) => ({ ...ev.item(1, 'dm', at(2)), payload: { ...unlisted, after: held(l) } }), ruled(1, at(3))])), 1);
    expect(anchoredUnlisted).toMatchObject({ unlisted: true, lost: 'unlisted' });
    expect(Object.keys(anchoredUnlisted)).not.toContain('unanchored');
  });

  it('GUARD: whoever folds a ruling loads one receipt row and the epoch before the newest (`viewOf`, `WITNESS_EVENTS`); in a log with no receipt the view is what it was', () => {
    expect(WITNESS_EVENTS).toEqual(['ruling.recorded']);
    const full = story([...turn(1), receipt(1, at(14 * day - 10)), ...turn(2), itemAfter(1, at(14 * day + 6)), ruled(1, at(14 * day + 7))]);
    const ruling = full.at(-1)!;
    const view = viewOf(foldAll(full.slice(0, -1)), ruling);
    expect(Object.keys(view.receipts)).toHaveLength(1);
    expect(Object.keys(view.epochs).sort()).toEqual(['1', '2', '3']);
    // Folded on the view, the row is the row `foldAll` gives: anchored by the receipt of the week before.
    expect(applyEvent(view, ruling).rulings[ridOf(1)]).toEqual(foldAll(full).rulings[ridOf(1)]);
    anchoredRow(foldAll(full), 1);
    // Without the row of the epoch before, the same ruling reads as unanchored: it fails closed.
    expect(applyEvent({ ...view, epochs: { 1: view.epochs['1']!, 3: view.epochs['3']! } }, ruling).rulings[ridOf(1)]).toMatchObject({ unanchored: true });
    // No receipt in the log: the view names no receipt and no extra epoch.
    const plain = story([...turn(1), ...turn(2), ev.item(1, 'dm', at(14 * day + 6)), ruled(1, at(14 * day + 7))]);
    const plainView = viewOf(foldAll(plain.slice(0, -1)), plain.at(-1)!);
    expect(plainView.receipts).toEqual({});
    expect(Object.keys(plainView.epochs).sort()).toEqual(['1', '3']);
  });

  it('GUARD: a receipt reads the NEWEST epoch (`NEWEST_EPOCH_EVENTS`): folded on its view it says the epoch `foldAll` says', () => {
    expect(NEWEST_EPOCH_EVENTS).toContain('receipt.issued');
    const l = story([...turn(1), receipt(1, at(7 * day + 1))]);
    const before = foldAll(l.slice(0, -1));
    expect(Object.keys(viewOf(before, l.at(-1)!).epochs)).toEqual(['2']);
    expect(Object.values(applyEvent(viewOf(before, l.at(-1)!), l.at(-1)!).receipts)).toEqual(Object.values(foldAll(l).receipts));
    expect(Object.values(foldAll(l).receipts)[0]).toMatchObject({ epoch: 2 });
  });
});

// ── log.restored and unknownAfter ─────────────────────────────────────────────────────────

describe('`log.restored` and `receipt.issued.unknownAfter`: recorded, and read by no rule yet', () => {
  const restored = (n: number, t: string, over: Partial<EventRecord> = {}): EventRecord => ({
    ...plane, type: 'log.restored', actor_id: 'plane:restore', at: t, idempotency_key: idem.logRestored(n), payload: { n }, ...over,
  });

  it('is in vocabulary version 4: a count and nothing else, written by the ledger, with no content', () => {
    expect(EVENTS['log.restored']).toMatchObject({ group: 'witness', actors: ['plane'], content: 'none' });
    expect(lintPayloadSchema(EVENTS['log.restored'].payload)).toEqual([]);
    expect(vocabularyVersionOf(['item.observed', 'log.restored'])).toBe(4);
    expect(idem.logRestored(2)).toBe('log-restored:2');
    for (const bad of [{ n: 0 }, { n: 1.5 }, { n: 1, at: at(1) }, { n: 1, backupAt: at(0) }, {}]) expect(() => validateEvent({ ...restored(1, at(1)), payload: bad }), JSON.stringify(bad)).toThrow();
    expect(() => validateEvent({ ...restored(1, at(1)), actor_kind: 'person', actor_id: PERSON })).toThrow();
  });

  it('the fold records where each restore stands; a log with none has an empty table', () => {
    const s = foldAll(log([ev.seat(), restored(1, at(1)), receipt(1, at(2)), restored(2, at(3))]));
    expect(s.restores).toEqual({ 1: { n: 1, seq: 2, lastSeq: 2 }, 2: { n: 2, seq: 4, lastSeq: 4 } });
    expect(foldAll(log([ev.seat()])).restores).toEqual({});
    expect(emptyState().restores).toEqual({});
    // No rule reads it: the receipt after a restore is a receipt like any other.
    expect(hasReceipt(s)).toBe(true);
  });

  it('GUARD: restores are numbered from 1 with no gap, each once, each under its own key', () => {
    expect(() => foldAll(log([ev.seat(), restored(2, at(1))]))).toThrow(/restore 2 recorded before restore 1/);
    expect(() => foldAll(log([ev.seat(), restored(1, at(1)), restored(3, at(2))]))).toThrow(/restore 3 recorded before restore 2/);
    expect(() => foldAll(log([ev.seat(), restored(1, at(1)), restored(1, at(2))]))).toThrow(/restore 1 is already recorded/);
    expect(() => foldAll(log([ev.seat(), restored(1, at(1), { idempotency_key: idem.logRestored(2) })]))).toThrow(/key does not name restore 1/);
  });

  it('`unknownAfter` is optional and recorded on the receipt\'s row; a receipt without it has the row it had', () => {
    const l = log([ev.seat(), receipt(1, at(1)), withPayload(receipt(2, at(2)), { unknownAfter: h('a receipt this log lost') })]);
    const s = foldAll(l);
    expect(s.receipts[l[2]!.hash]).toEqual({ receipt: l[2]!.hash, seatId: SEAT, seq: 3, epoch: 0, unknownAfter: h('a receipt this log lost'), lastSeq: 3 });
    expect(Object.keys(s.receipts[l[1]!.hash]!)).not.toContain('unknownAfter');
    expect(() => validateEvent(withPayload(receipt(2, at(2)), { unknownAfter: 'abc' }))).toThrow();
  });

  it('GUARD: a receipt the log holds is not unknown', () => {
    const steps: Step[] = [ev.seat(), receipt(1, at(1)), (l) => withPayload(receipt(2, at(2)), { unknownAfter: held(l) })];
    expect(() => foldAll(log(steps))).toThrow(/unknownAfter names a receipt this log holds/);
  });
});

// ── eligible ──────────────────────────────────────────────────────────────────────────────

describe('eligible: `anchored`', () => {
  const ok: EligibilityInput = {
    answer: 'settle', action: 'reply', edgeChecks: 0, held: false, inView: false, killSwitch: false, planted: false, listed: true, anchored: true,
    observedAt: at(1), rulingAt: at(2), outcomes: [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }],
  };

  it('GUARD: must be exactly true: false, a missing field and any other value are `unanchored`', () => {
    expect(eligible(ok)).toEqual({ eligible: true });
    for (const v of [false, undefined, null, 1, 'true', 0]) expect(eligible({ ...ok, anchored: v } as never), String(v)).toEqual({ eligible: false, reason: 'unanchored' });
    const { anchored: _a, ...without } = ok;
    expect(eligible(without as never)).toEqual({ eligible: false, reason: 'unanchored' });
  });

  it('is tried after `late` and before `unlisted`', () => {
    expect(NEVER_SILENT.indexOf('unanchored')).toBe(NEVER_SILENT.indexOf('late') + 1);
    expect(NEVER_SILENT.indexOf('unlisted')).toBe(NEVER_SILENT.indexOf('unanchored') + 1);
    expect(eligible({ ...ok, anchored: false, listed: false })).toEqual({ eligible: false, reason: 'unanchored' });
    expect(eligible({ ...ok, anchored: false, outcomes: [] })).toEqual({ eligible: false, reason: 'unanchored' });
    expect(eligible({ ...ok, anchored: false, rulingAt: at(2 + 25 * 60) })).toEqual({ eligible: false, reason: 'late' });
  });
});

// ── the counts ────────────────────────────────────────────────────────────────────────────

describe('the counts: a check drawn before the log\'s first receipt has its own count and is a miss in the lower bound; an unanchored ruling the seed draws is a miss', () => {
  const SEED = seedOf(2);
  /** Item numbers, from `from`, whose ruling epoch 2's seed draws (or does not). */
  function pick(drawn: boolean, count: number, from = 10): number[] {
    const out: number[] = [];
    for (let n = from; out.length < count; n++) if (isDrawn(drawU(SEED, ridOf(n)), 100) === drawn) out.push(n);
    return out;
  }
  /** Epoch 1 a week early and closed normally, so epoch 2 is vouched for; then the story; then epoch 2 closes. */
  const vouchedLog = (steps: readonly Step[]) => log([
    ev.epochOpened(1, seedOf(1), 100, at(-7 * day)), ev.seat(), ...TYPES, ev.epochClosed(1, seedOf(1), at(0)), ev.epochOpened(2, SEED, 100, at(0)),
    ...steps,
    ev.epochClosed(2, SEED, at(7 * day)), ev.epochOpened(3, seedOf(3), 100, at(7 * day)),
  ]);
  const silentAt = (n: number, t: number, item: Step): Step[] => [
    item, ev.ruling(n, DM_REPLY, {}, at(t + 1)), ev.drawn(n, DM_REPLY, { epoch: 2, dueAt: at(5 * day) }, at(t + 1)), { ...ev.silentVerdict(n), at: at(t + 1) },
  ];
  const replied = (n: number): EventRecord => ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n));
  const dm = (l: ChainedEvent[]) => measures(foldAll(l), { now: at(9 * day) }).find((k) => k.kind === 'dm')!.silent;

  it('GUARD (the founder\'s decision 4): a check drawn before the first receipt is in no match or miss, under its OWN count; one drawn after it counts', () => {
    const witnessed = vouchedLog([...silentAt(1, 1, ev.item(1, 'dm', at(1))), receipt(1, at(3)), ...silentAt(2, 4, itemAfter(2, at(4))), replied(1), replied(2)]);
    expect(dm(witnessed)).toMatchObject({ matches: 1, misses: 0, drawnBeforeReceipt: 1, leftOutEpoch: 0, drawnVouched: 1, unscoredVouched: 0, lostToTiming: 0 });
    // The same log with no receipt: both count, as they always did, and the count is not even there.
    const plain = vouchedLog([...silentAt(1, 1, ev.item(1, 'dm', at(1))), ...silentAt(2, 4, ev.item(2, 'dm', at(4))), replied(1), replied(2)]);
    expect(dm(plain)).toMatchObject({ matches: 2, misses: 0, leftOutEpoch: 0, drawnVouched: 2 });
    expect(Object.keys(dm(plain))).not.toContain('drawnBeforeReceipt');
    // The rule does not look at how the check went: a mismatch drawn before the first receipt is counted the same way.
    const missed = vouchedLog([...silentAt(1, 1, ev.item(1, 'dm', at(1))), receipt(1, at(3)), ev.outcome(1, 'no-reply', 'thread', ['skip', 'archive'], at(6 * day))]);
    expect(dm(missed)).toMatchObject({ matches: 0, misses: 0, drawnBeforeReceipt: 1, drawnVouched: 0, unscoredVouched: 0, awaitingAnswer: 1 });
    // Still open: in no count yet (like `drawnVouched`), so a hidden check moves no number.
    const open = vouchedLog([...silentAt(1, 1, ev.item(1, 'dm', at(1))), receipt(1, at(3))]);
    expect(Object.keys(dm(open))).not.toContain('drawnBeforeReceipt');
    expect(dm(open)).toMatchObject({ open: 1, openVouched: 0 });
  });

  it('GUARD: it is NOT "epoch not vouched for": a check of the first epoch drawn before the first receipt stays in `leftOutEpoch`, and is in no bound, as before', () => {
    const l = log([
      ev.epochOpened(1, seedOf(1), 100, at(0)), ev.seat(), ...TYPES,
      ev.item(1, 'dm', at(1)), ev.ruling(1, DM_REPLY, {}, at(2)), ev.drawn(1, DM_REPLY, { dueAt: at(5 * day) }, at(2)), { ...ev.silentVerdict(1), at: at(2) },
      receipt(1, at(3)), replied(1), ev.epochClosed(1, seedOf(1), at(7 * day)), ev.epochOpened(2, SEED, 100, at(7 * day)),
    ]);
    expect(dm(l)).toMatchObject({ leftOutEpoch: 1, matches: 0, drawnVouched: 0 });
    expect(Object.keys(dm(l))).not.toContain('drawnBeforeReceipt');
  });

  it('GUARD (the reviewer\'s story): 20 matched and 8 differed before the first receipt, then 20 matched after it: the lower bound is 20 of 48 and there is no headline rate', () => {
    const before: Step[] = [];
    for (let n = 1; n <= 28; n++) before.push(...silentAt(n, n, ev.item(n, 'dm', at(n))));
    const after: Step[] = [];
    for (let n = 29; n <= 48; n++) after.push(...silentAt(n, 40 + n, itemAfter(n, at(40 + n))));
    const outcomes: EventRecord[] = [];
    for (let n = 1; n <= 20; n++) outcomes.push(replied(n));
    for (let n = 29; n <= 48; n++) outcomes.push(replied(n));
    for (let n = 21; n <= 28; n++) outcomes.push(ev.outcome(n, 'no-reply', 'thread', ['skip', 'archive'], at(6 * day + n)));
    const withReceipt = dm(vouchedLog([...before, receipt(1, at(30)), ...after, ...outcomes]));
    expect(withReceipt).toMatchObject({ matches: 20, misses: 0, drawnBeforeReceipt: 28, leftOutEpoch: 0, drawnVouched: 20 });
    expect(rateCounts(withReceipt)).toEqual({ matches: 20, misses: 0, drawn: 48, unscored: 28 });
    const rate = checkRate(rateCounts(withReceipt), { items: 20, agreeAB: 16, agreementPct: 80 });
    expect(rate).toMatchObject({ shown: true, headline: false, unscored: 28, lowerBound: { matches: 20, drawn: 48 } });
    expect(rate.shown && rateLine(rate)).toContain('no headline rate: 28 of 48 drawn checks were never scored (more than a third)');
    expect(rate.shown && rateLine(rate)).toContain('lower bound 20 of 48 (41.7%)');
    // A log with no receipt: `rateCounts` is what it was, whatever else the row holds.
    const base = { matches: 20, misses: 8, leftOutAbandoned: 0, abandonedOther: 0, lostToTiming: 0, drawnVouched: 28, unscoredVouched: 0 };
    expect(rateCounts(base)).toEqual({ matches: 20, misses: 8, drawn: 28, unscored: 0 });
    // A value that is not a count gives no rate at all.
    expect(checkRate(rateCounts({ ...base, drawnBeforeReceipt: Number.NaN }), { items: 20, agreeAB: 16, agreementPct: 80 })).toMatchObject({ shown: false });
    expect(checkRate(rateCounts({ ...base, drawnBeforeReceipt: -30 }), { items: 20, agreeAB: 16, agreementPct: 80 })).toMatchObject({ shown: false });
  });

  it('`drawnBeforeWitness`: only in a log with a receipt, and only for a draw that stands before it', () => {
    expect(drawnBeforeWitness(null, { drawnSeq: 5 })).toBe(false);
    expect(drawnBeforeWitness(10, { drawnSeq: 9 })).toBe(true);
    expect(drawnBeforeWitness(10, { drawnSeq: 11 })).toBe(false);
    // A draw is never the receipt's own event; a row that says so is not vouched for.
    expect(drawnBeforeWitness(10, { drawnSeq: 10 })).toBe(true);
    expect(drawnBeforeWitness(10, { drawnSeq: Number.NaN })).toBe(true);
  });

  it('GUARD: an unanchored ruling the seed draws is ONE miss; one the seed does not draw is nothing', () => {
    const [yes] = pick(true, 1) as [number];
    const [no] = pick(false, 1) as [number];
    const shownAt = (n: number, t: number): Step[] => [ev.item(n, 'dm', at(t)), ev.ruling(n, DM_REPLY, {}, at(t + 1)), ev.verdict(n, {}, at(t + 1))];
    const l = vouchedLog([receipt(1, at(3)), ...shownAt(yes, 4), ...shownAt(no, 6)]);
    const s = foldAll(l);
    expect(s.rulings[ridOf(yes)]).toMatchObject({ unanchored: true, lost: 'unanchored', epoch: 2 });
    expect(samplingLosses(s).lost).toEqual([{ rulingId: ridOf(yes), epoch: 2, channel: 'linkedin', kind: 'dm', tupleHash: s.rulings[ridOf(yes)]!.tupleHash, reason: 'unanchored' }]);
    expect(dm(l)).toMatchObject({ lostToTiming: 1, matches: 0, misses: 0 });
    // The same two rulings in a log with no receipt: nothing is lost.
    const plain = vouchedLog([...shownAt(yes, 4), ...shownAt(no, 6)]);
    expect(samplingLosses(foldAll(plain)).lost).toEqual([]);
    expect(dm(plain)).toMatchObject({ lostToTiming: 0 });
  });
});

// ── no behaviour change ───────────────────────────────────────────────────────────────────

describe('a log with no receipt is untouched', () => {
  it('folds to no receipt row, no restore, no `afterEpoch` and no `unanchored`, and states the vocabulary version it always did', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ...shown(2, INVITE_ACCEPT), ev.outcome(1, 'replied', 'thread', REPLIED, at(day + 1))];
    const l = chain(recs);
    const s = foldAll(l);
    expect(s.receipts).toEqual({});
    expect(s.restores).toEqual({});
    for (const row of Object.values(s.items)) expect(Object.keys(row)).not.toContain('afterEpoch');
    for (const row of Object.values(s.rulings)) expect(Object.keys(row)).not.toContain('unanchored');
    expect(vocabularyVersionOf(l.map((e) => e.type))).toBe(1);
    for (const e of l) { expect(touchedKeys(e.payload, e).receipts, e.type).toEqual([]); expect(viewOf(s, e).restores, e.type).toEqual({}); }
  });
});
