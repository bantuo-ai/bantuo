import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { foldAll } from '../src/folds/index.ts';
import { checkRate, measures, rateCounts, type WitnessPricing } from '../src/folds/measures.ts';
import {
  DIGEST_VERSION, JOURNAL_GENESIS, journalAckLink, journalLink, RECEIPTS_FORMAT, RECEIPTS_VERSION, ReceiptsEntry, ReceiptsFile, receiptsChainBreak, type ReceiptsAnswer,
} from '../src/receipts.ts';
import type { EventRecord } from '../src/record.ts';
import { drawU, isDrawn } from '../src/sampler.ts';
import { PERSON as STORY_PERSON, TUPLE_HASH } from './fixtures.ts';
import { at, chain, day, DM_REPLY, DM_SKIP, ev, head, REPLIED, ridOf, seedOf, silent, vouched, weekTurn } from './p5-fixtures.ts';

/**
 * The edge as witness, piece 5b, in core: the verifier's pricing input (`MeasuresInput.witness`),
 * the clear `channel` and `kind` on an item entry, and the `retired` row of a receipts file.
 * Every id, hash and number is made up. Every test marked GUARD was run with its guard taken
 * out on purpose and seen to fail (the table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex');
const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const SEED = seedOf(2);
function pick(drawn: boolean, count: number, from = 1): number[] {
  const out: number[] = [];
  for (let n = from; out.length < count; n++) if (isDrawn(drawU(SEED, ridOf(n)), 100) === drawn) out.push(n);
  return out;
}
const matched = (n: number): EventRecord[] => [...silent(n, DM_REPLY), ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n))];
const lateRuling = (n: number): EventRecord[] => [ev.item(n, 'dm'), ev.ruling(n, DM_REPLY, {}, at(26 * 60 + n)), ev.verdict(n, {}, at(26 * 60 + n))];
const twenty = pick(true, 20, 1000);
const now = at(9 * day);
const dm = (recs: readonly EventRecord[], witness?: WitnessPricing) => measures(fold(recs), { now, ...(witness ? { witness } : {}) }).find((k) => k.kind === 'dm')!.silent;
const story = (more: EventRecord[] = []) => vouched([...head(), ...twenty.flatMap(matched), ...more, ...weekTurn()]);
const floor = { items: 20, agreeAB: 16, agreementPct: 80 };

describe('the pricing input: `MeasuresInput.witness`', () => {
  it('GUARD (absent means what it was): no input, an empty input and an input of empty sets all give the same counts, key for key', () => {
    const plain = measures(fold(story()), { now });
    expect(JSON.stringify(measures(fold(story()), { now, witness: {} }))).toBe(JSON.stringify(plain));
    expect(JSON.stringify(measures(fold(story()), { now, witness: { extraMisses: [], unvouchedMatches: new Set(), chargedElsewhere: new Set(), withheldDifferences: new Set() } }))).toBe(JSON.stringify(plain));
    for (const k of plain) for (const key of ['witnessMisses', 'unvouchedMatches', 'withheldMisses']) expect(Object.hasOwn(k.silent, key)).toBe(false);
    expect(rateCounts(dm(story()))).toEqual({ matches: 20, misses: 0, drawn: 20, unscored: 0 });
  });

  it('GUARD (`extraMisses`): each is one miss and one drawn check of its kind and tuple, in its own count and never in `misses`: 20 of 20 reads 20 of 22', () => {
    const miss = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, reason: 'ruling-not-taken' };
    const got = dm(story(), { extraMisses: [miss, miss] });
    expect(got).toMatchObject({ matches: 20, misses: 0, witnessMisses: 2, lostToTiming: 0 });
    expect(rateCounts(got)).toEqual({ matches: 20, misses: 2, drawn: 22, unscored: 0 });
    const rate = checkRate(rateCounts(got), floor);
    expect(rate).toMatchObject({ shown: true, matches: 20, scored: 22, lowerBound: { matches: 20, drawn: 22 } });
  });

  it('GUARD (`extraMisses` of a kind and tuple the log holds no ruling of): it gets a group of its own, so the miss is not dropped', () => {
    const all = measures(fold(story()), { now, witness: { extraMisses: [{ channel: 'linkedin', kind: 'dm', tupleHash: h('another tuple'), reason: 'ruling-not-taken' }] } });
    const own = all.find((k) => k.tupleHash === h('another tuple'))!;
    expect(own).toMatchObject({ channel: 'linkedin', kind: 'dm' });
    expect(own.silent.witnessMisses).toBe(1);
    expect(rateCounts(own.silent)).toEqual({ matches: 0, misses: 1, drawn: 1, unscored: 0 });
  });

  it('GUARD (`unvouchedMatches`): a match on such a ruling is not a match: out of the headline, a miss in the lower bound, and it weighs in the one-third rule. A miss stays a miss', () => {
    const three = new Set(twenty.slice(0, 3).map((n) => ridOf(n)));
    const got = dm(story(), { unvouchedMatches: three });
    expect(got).toMatchObject({ matches: 17, misses: 0, unvouchedMatches: 3, drawnVouched: 20 });
    expect(rateCounts(got)).toEqual({ matches: 17, misses: 0, drawn: 20, unscored: 3 });
    // Eleven unvouched of twenty: more than a third were never scored.
    const eleven = dm(story(), { unvouchedMatches: new Set(twenty.slice(0, 11).map((n) => ridOf(n))) });
    expect(rateCounts(eleven)).toEqual({ matches: 9, misses: 0, drawn: 20, unscored: 11 });
    // A check that MISSED stays a miss, in the set or not.
    const [x] = pick(true, 1, 3000) as [number];
    const missed = [...silent(x, DM_SKIP), ev.outcome(x, 'replied', 'thread', REPLIED, at(day + x)), ev.cardOpened(x, 'dm', { ask: 'deliberate' }, at(day + 20 + x)), ev.reread(x, 'rule-wrong', at(2 * day + x))];
    const base = dm(story(missed));
    expect(base).toMatchObject({ matches: 20, misses: 1 });
    expect(dm(story(missed), { unvouchedMatches: new Set([ridOf(x)]) })).toEqual(base);
  });

  it('GUARD (`chargedElsewhere`): the fold\'s own charge for a ruling the verifier charged itself is skipped, so it counts once', () => {
    const [l1, l2] = pick(true, 2, 5000) as [number, number];
    const recs = story([...lateRuling(l1), ...lateRuling(l2)]);
    expect(dm(recs)).toMatchObject({ lostToTiming: 2 });
    const got = dm(recs, { chargedElsewhere: new Set([ridOf(l1)]), extraMisses: [{ channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, reason: 'draw-dodged' }] });
    expect(got).toMatchObject({ lostToTiming: 1, witnessMisses: 1 });
    expect(rateCounts(got)).toEqual({ matches: 20, misses: 2, drawn: 22, unscored: 0 });
  });

  it('GUARD (`withheldDifferences`, the founder\'s option B): a check the log leaves open or scored a match is a MISS when the edge\'s differing outcome was not taken; a ruling with no check is in no count', () => {
    const [open] = pick(true, 1, 3000) as [number];
    const recs = story(silent(open, DM_REPLY));
    // As the log tells it: 20 matched, one still open (in no number).
    expect(rateCounts(dm(recs))).toEqual({ matches: 20, misses: 0, drawn: 20, unscored: 0 });
    const got = dm(recs, { withheldDifferences: new Set([ridOf(open), ridOf(twenty[0]!)]) });
    // The open one and one of the matches: two misses, and each drawn once.
    expect(got).toMatchObject({ matches: 19, misses: 2, withheldMisses: 2, open: 0, drawnVouched: 21 });
    expect(rateCounts(got)).toEqual({ matches: 19, misses: 2, drawn: 21, unscored: 0 });
    expect(dm(recs, { withheldDifferences: new Set([h('no such ruling')]) })).toEqual(dm(recs));
  });

  it('GUARD (`withheldDifferences`, a void or a hold does not shield a check the log never scored): the ledger voids the ruling, or holds the item, after the draw; in the set the check is a miss all the same', () => {
    const [voided, held] = pick(true, 2, 3000) as [number, number];
    const recs = story([
      ...silent(voided, DM_REPLY), { person_id: STORY_PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: at(day + voided), idempotency_key: `void:${ridOf(voided)}`, payload: { rulingId: ridOf(voided), reason: 'content-changed', replacedContentHash: h('other content') } },
      ...silent(held, DM_REPLY), ev.hold(held, at(day + held)),
    ]);
    const base = dm(recs);
    expect(base).toMatchObject({ matches: 20, misses: 0, leftOutVoided: 1, leftOutHeld: 1 });
    const got = dm(recs, { withheldDifferences: new Set([ridOf(voided), ridOf(held)]) });
    expect(got).toMatchObject({ matches: 20, misses: 2, withheldMisses: 2, leftOutVoided: 0, leftOutHeld: 0 });
    expect(rateCounts(got)).toEqual({ matches: 20, misses: 2, drawn: 22, unscored: 0 });
  });

  it('GUARD (`extraMisses`, a ruling recorded a week late has its own count): `dodgedMisses` is part of `witnessMisses`, and absent when there is none', () => {
    const miss = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, reason: 'ruling-not-taken' };
    const got = dm(story(), { extraMisses: [miss, { ...miss, reason: 'draw-dodged' }] });
    expect(got).toMatchObject({ witnessMisses: 2, dodgedMisses: 1 });
    expect(Object.hasOwn(dm(story(), { extraMisses: [miss] }), 'dodgedMisses')).toBe(false);
  });

  it('GUARD (`withheldDifferences` leaves what the log itself decided): a check awaiting the person\'s answer, and one that already missed, are as they were', () => {
    const [waits, missed] = pick(true, 2, 3000) as [number, number];
    const recs = story([
      ...silent(waits, DM_SKIP), ev.outcome(waits, 'replied', 'thread', REPLIED, at(day + waits)), ev.cardOpened(waits, 'dm', { ask: 'deliberate' }, at(day + 20 + waits)),
      ...silent(missed, DM_SKIP), ev.outcome(missed, 'replied', 'thread', REPLIED, at(day + missed)), ev.cardOpened(missed, 'dm', { ask: 'deliberate' }, at(day + 20 + missed)), ev.reread(missed, 'rule-wrong', at(2 * day + missed)),
    ]);
    const base = dm(recs);
    expect(base).toMatchObject({ matches: 20, misses: 1, awaitingAnswer: 1 });
    expect(dm(recs, { withheldDifferences: new Set([ridOf(waits), ridOf(missed)]) })).toEqual(base);
  });
});

// ── The receipts file ────────────────────────────────────────────────────────────────────────

const SEAT = '0a0b0c0d-0e0f-4a0b-8c0d-0e0f0a0b0c0d';
const PERSON = '1a1b1c1d-1e1f-4a1b-8c1d-1e1f1a1b1c1d';
const AT = '2026-12-06T10:00:00Z';
const post = (n: number) => `3a3b3c3d-3e3f-4a3b-8c3d-${String(n).padStart(12, '0')}`;

/** Two answered hellos and then whatever `tail` adds, chained as the edge chains them. */
function file(tail: Array<Record<string, unknown>>, over: Record<string, unknown> = {}): { raw: Record<string, any>; parsed: ReturnType<typeof ReceiptsFile.safeParse> } {
  const rows: Array<Record<string, any>> = [];
  let prev: string = JOURNAL_GENESIS;
  let prevAck: string = JOURNAL_GENESIS;
  let answers = 0;
  const add = (sent: Record<string, unknown>, answer?: Omit<ReceiptsAnswer, 'n'>) => {
    const body = { n: rows.length + 1, ...sent };
    const link = journalLink(prev, body);
    prev = link;
    const a = answer ? { n: ++answers, ...answer } : null;
    const ackLink = a ? journalAckLink(prevAck, link, a) : null;
    if (ackLink) prevAck = ackLink;
    rows.push({ ...body, link, answer: a, ackLink });
  };
  for (const k of [1, 2]) {
    add({ kind: 'post', dv: DIGEST_VERSION, seatId: k === 1 ? null : SEAT, route: '/v1/receipts', post: post(k), sentAfter: k === 1 ? null : h('r1'), sentAt: AT, entries: [] },
      { at: AT, status: 200, receipt: h(`r${k}`), order: k, code: null, seatId: SEAT, personId: PERSON, acks: [] });
  }
  for (const t of tail) add(t);
  const raw = { format: RECEIPTS_FORMAT, version: RECEIPTS_VERSION, personId: PERSON, seats: [SEAT], head: prev, ackHead: prevAck, rows, ...over };
  return { raw, parsed: ReceiptsFile.safeParse(raw) };
}
const retiredRow = (lastReceipt: string | null = h('r2')) => ({ kind: 'retired', at: AT, lastReceipt });
const breakOf = (f: ReturnType<typeof file>) => { if (!f.parsed.success) throw new Error('the fixture is not a receipts file'); return receiptsChainBreak(f.parsed.data); };

describe('the receipts file: a retired install', () => {
  it('GUARD (honest): a file whose last row is `retired`, which says so at its top and names the newest receipt its rows hold, follows its own chain', () => {
    expect(breakOf(file([retiredRow()], { retired: true }))).toBeNull();
    // And a file with no such row and no such word is what it always was.
    expect(breakOf(file([]))).toBeNull();
    expect(Object.hasOwn(file([]).raw, 'retired')).toBe(false);
  });

  it('GUARD: the row is the LAST row: one with anything after it does not follow its chain', () => {
    expect(breakOf(file([retiredRow(), { kind: 'gap', at: AT, lastReceipt: h('r2') }]))).toEqual({ n: 3, why: 'retired' });
    expect(breakOf(file([retiredRow(), retiredRow()], { retired: true }))).toEqual({ n: 3, why: 'retired' });
  });

  it('GUARD: the file\'s own word and its last row agree: the word without the row, or the row without the word, does not follow', () => {
    expect(breakOf(file([], { retired: true }))).toEqual({ n: 2, why: 'retired' });
    expect(breakOf(file([retiredRow()]))).toEqual({ n: 3, why: 'retired' });
    // Only ever `true`.
    expect(file([retiredRow()], { retired: false }).parsed.success).toBe(false);
  });

  it('GUARD: the row names the newest receipt the rows hold, and no other', () => {
    expect(breakOf(file([retiredRow(h('r1'))], { retired: true }))).toEqual({ n: 3, why: 'retired' });
    expect(breakOf(file([retiredRow(null)], { retired: true }))).toEqual({ n: 3, why: 'retired' });
  });

  it('GUARD: the row is inside the chain: taken out (with the word), the file no longer comes to its head; changed, its link no longer follows', () => {
    const f = file([retiredRow()], { retired: true });
    const { retired: _word, ...rest } = f.raw;
    const cut = ReceiptsFile.parse({ ...rest, rows: f.raw['rows'].slice(0, 2) });
    expect(receiptsChainBreak(cut)).toEqual({ n: 2, why: 'head' });
    const edited = ReceiptsFile.parse(JSON.parse(JSON.stringify(f.raw)));
    (edited.rows[2] as { at: string }).at = '2026-12-07T10:00:00Z';
    expect(receiptsChainBreak(edited)).toEqual({ n: 3, why: 'link' });
  });

  it('strict: a retired row holds its time and a receipt, and nothing else', () => {
    expect(file([{ ...retiredRow(), note: 'x' }], { retired: true }).parsed.success).toBe(false);
    expect(file([{ kind: 'retired', at: AT }], { retired: true }).parsed.success).toBe(false);
  });
});

describe('an item entry: the channel and the kind in the clear', () => {
  const entry = { type: 'item', digest: h('d'), nonce: h('n'), contentHash: h('c'), manifestHash: h('m'), receivedAt: AT, after: null };
  it('GUARD: both are optional (a file written before them still reads), and each is a short closed word, never text', () => {
    expect(ReceiptsEntry.safeParse(entry).success).toBe(true);
    expect(ReceiptsEntry.safeParse({ ...entry, channel: 'linkedin', kind: 'dm' }).success).toBe(true);
    expect(ReceiptsEntry.safeParse({ ...entry, kind: 'dm' }).success).toBe(true);
    expect(ReceiptsEntry.safeParse({ ...entry, channel: 'linkedin', kind: 'See you at noon' }).success).toBe(false);
    expect(ReceiptsEntry.safeParse({ ...entry, channel: 7 }).success).toBe(false);
    // On an item entry only.
    expect(ReceiptsEntry.safeParse({ type: 'hold', digest: h('hd'), itemId: '2a2b2c2d-2e2f-4a2b-8c2d-2e2f2a2b2c2d', reason: 'trigger', kind: 'dm' }).success).toBe(false);
  });
});
