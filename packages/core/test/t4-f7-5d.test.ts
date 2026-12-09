import { describe, expect, it } from 'vitest';
import { foldAll } from '../src/folds/index.ts';
import { checkRate, measures, rateCounts, type WitnessPricing } from '../src/folds/measures.ts';
import type { EventRecord } from '../src/record.ts';
import { drawU, isDrawn } from '../src/sampler.ts';
import { TUPLE_HASH } from './fixtures.ts';
import { at, chain, day, DM_REPLY, DM_SKIP, ev, head, REPLIED, ridOf, seedOf, silent, vouched, weekTurn } from './p5-fixtures.ts';

/**
 * The edge as witness, piece 5d, in core: the two fields the verifier's pricing input
 * (`MeasuresInput.witness`) gains. `extraUnscored`: a ruling the seed draws that was never
 * drawn because of something no receipts file vouches for (one drawn check that was never
 * scored: the lower bound only). `lateDifferences`: a check the log left out as late whose
 * differing outcome the edge first sent inside the 30 days (a miss). Every id and number is
 * made up. Every test marked GUARD was run with its guard taken out on purpose and seen to fail.
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const SEED = seedOf(2);
function pick(drawn: boolean, count: number, from = 1): number[] {
  const out: number[] = [];
  for (let n = from; out.length < count; n++) if (isDrawn(drawU(SEED, ridOf(n)), 100) === drawn) out.push(n);
  return out;
}
const matched = (n: number): EventRecord[] => [...silent(n, DM_REPLY), ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n))];
const twenty = pick(true, 20, 1000);
const now = at(60 * day);
const dm = (recs: readonly EventRecord[], witness?: WitnessPricing) => measures(fold(recs), { now, ...(witness ? { witness } : {}) }).find((k) => k.kind === 'dm')!.silent;
const story = (more: EventRecord[] = [], after: EventRecord[] = []) => vouched([...head(), ...twenty.flatMap(matched), ...more, ...weekTurn(), ...after]);
const floor = { items: 20, agreeAB: 16, agreementPct: 80 };
const one = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, reason: 'held-by-unwitnessed' };

describe('piece 5d: `extraUnscored` and `lateDifferences`', () => {
  it('GUARD (absent means what it was): an input with the two new fields empty gives the same counts, key for key, and neither count is a key', () => {
    const plain = measures(fold(story()), { now });
    expect(JSON.stringify(measures(fold(story()), { now, witness: { extraUnscored: [], lateDifferences: new Set() } }))).toBe(JSON.stringify(plain));
    for (const k of plain) for (const key of ['witnessUnscored', 'lateOutcomeMisses']) expect(Object.hasOwn(k.silent, key)).toBe(false);
  });

  it('GUARD (`extraUnscored`): each is one drawn check that was never scored: in no match, no miss and no headline figure; a miss in the lower bound; and it weighs in the one-third rule', () => {
    const got = dm(story(), { extraUnscored: [one, one] });
    expect(got).toMatchObject({ matches: 20, misses: 0, witnessUnscored: 2 });
    expect(Object.hasOwn(got, 'witnessMisses')).toBe(false);
    expect(rateCounts(got)).toEqual({ matches: 20, misses: 0, drawn: 22, unscored: 2 });
    expect(checkRate(rateCounts(got), floor)).toMatchObject({ shown: true, headline: true, matches: 20, scored: 20, lowerBound: { matches: 20, drawn: 22 } });
    // Eleven of them: 11 x 3 = 33 is more than 31 drawn, so no headline figure is shown.
    const many = dm(story(), { extraUnscored: new Array(11).fill(one) });
    expect(rateCounts(many)).toEqual({ matches: 20, misses: 0, drawn: 31, unscored: 11 });
    expect(checkRate(rateCounts(many), floor)).toMatchObject({ shown: true, headline: false });
  });

  it('GUARD (`lateDifferences`): a check the log left out as late is a MISS when its ruling is in the set, and is left out as it was when it is not; no other reading of a check changes', () => {
    const [late] = pick(true, 1, 5000) as [number];
    // Drawn in week 2; the outcome's event is dated 31 days after the draw: the fold leaves the check out as late.
    const recs = story(silent(late, DM_SKIP), [ev.outcome(late, 'replied', 'thread', REPLIED, at(32 * day))]);
    const plain = dm(recs);
    expect(plain).toMatchObject({ matches: 20, misses: 0, leftOutLate: 1 });
    expect(rateCounts(plain)).toEqual({ matches: 20, misses: 0, drawn: 21, unscored: 1 });
    const priced = dm(recs, { lateDifferences: new Set([ridOf(late)]) });
    expect(priced).toMatchObject({ matches: 20, misses: 1, lateOutcomeMisses: 1, leftOutLate: 0 });
    expect(rateCounts(priced)).toEqual({ matches: 20, misses: 1, drawn: 21, unscored: 0 });
    // A matched check in the set stays a match: only "left out as late" is read again.
    const other = dm(recs, { lateDifferences: new Set([ridOf(twenty[0]!)]) });
    expect(other).toMatchObject({ matches: 20, misses: 0, leftOutLate: 1 });
    expect(Object.hasOwn(other, 'lateOutcomeMisses')).toBe(false);
  });
});
