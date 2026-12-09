import { describe, expect, it } from 'vitest';
import { foldAll } from '../src/folds/index.ts';
import {
  checkRate, countPct, floorMarginPoints, noiseFloorOf, noiseFloorReading, NOISE_MARGIN_MIN_POINTS, NOISE_MARGIN_Z, pctText, rateLine, rateSentence, RATE_STANDING_WORDS, sideText,
} from '../src/folds/measures.ts';
import { idem } from '../src/idempotency.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { REPLAY_DROPPED_ONE_IN, REPLAY_ITEMS_MIN, REPLAY_STARTED_MAX, ReplayReport, replayArithmeticProblem, replayKey, replayRefusal, type ReplayCounts } from '../src/replay.ts';
import { MANIFEST, MANIFEST_HASH, PERSON, SEAT, TUPLE, TUPLE_HASH } from './fixtures.ts';
import { at, chain, day, head } from './p5-fixtures.ts';

/** A rate's counts with nothing left unscored (D2, 12/5): `drawn` is the scored checks. */
const rc = (matches: number, misses: number) => ({ matches, misses, drawn: matches + misses, unscored: 0 });

// Batch F5 (12/5, after the second look of 12/4): the replay floor. R2 (the floor is the lowest
// over ALL runs whatever their manifest; one run under the current manifest is required), R3
// (a one-sided turn is a disagreement; `started` and the dropped counts; the quarter rule), R8
// (the 90 days are counted on the ledger's time) and D1 (counts beside every percentage; the
// margin that grows as the sample shrinks). Every id, hash and number here is made up.

const OTHER_MANIFEST = 'cd'.repeat(32);
const THIRD_MANIFEST = 'ef'.repeat(32);
const GROUP = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, manifestHash: MANIFEST_HASH };
const WEEK = 6 * day + 1;
const runId = (n: number) => `9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c${String(n).padStart(2, '0')}`;
const counts = (over: Partial<ReplayCounts> = {}): ReplayCounts => {
  const c = { items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, incomplete: 0, flagged: 0, oneSided: 0, ...over };
  return { ...c, started: over.started ?? c.items + c.incomplete + c.flagged };
};
/** Run `n` of the group: recorded by the ledger at `recorded` minutes, dated by the edge one minute earlier unless `edgeAt` says otherwise. */
const run = (n: number, recorded: number, over: Partial<ReplayCounts> & { manifestHash?: string; edgeAt?: number } = {}): EventRecord => {
  const { manifestHash = MANIFEST_HASH, edgeAt = recorded - 1, ...c } = over;
  return {
    person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'replay.run', at: at(recorded), idempotency_key: idem.replay(runId(n)),
    payload: { runId: runId(n), channel: 'linkedin', kind: 'dm', manifestHash, tupleHash: TUPLE_HASH, ...counts(c), at: at(edgeAt), seatId: SEAT },
  };
};
const fold = (recs: EventRecord[]) => foldAll(chain(recs));

describe('R2: the floor is POOLED over ALL of the group\'s runs in the 90 days, whatever their manifest', () => {
  it('GUARD (the forgery of 12/4): a 70% run under the old manifest is NOT retired by a 100% run under a new one; it stays in the pool (34 of 40)', () => {
    const s = fold([...head(), run(1, 31, { agreeAB: 14 }), run(2, 31 + WEEK, { agreeAB: 20, agreePersonA: 13, agreePersonB: 13, manifestHash: OTHER_MANIFEST })]);
    const now = at(3 * WEEK);
    // The group's rulings are now made under the new manifest: before 12/5 the floor read 100%.
    expect(noiseFloorOf(s, { ...GROUP, manifestHash: OTHER_MANIFEST }, now)).toMatchObject({ agreementPct: 85, agreeAB: 34, items: 40, runs: 2, runsUnderCurrentManifest: 1 });
    // And still under the old one.
    expect(noiseFloorOf(s, GROUP, now)).toMatchObject({ agreementPct: 85, runs: 2, runsUnderCurrentManifest: 1 });
  });

  it('GUARD (review of F5, 12/5): the floor is the SUM of agreed turns over the SUM of turns of every run in the window: not the lowest run (the flattering choice once there is a margin), not the newest', () => {
    // Eight weekly runs: 131 of 160 in all. The lowest is 12 of 20 (60%), the newest 19 of 20.
    const agreed = [17, 16, 12, 18, 17, 16, 16, 19];
    const s = fold([...head(), ...agreed.map((a, i) => run(i + 1, 31 + i * WEEK, { agreeAB: a, agreePersonA: 12, agreePersonB: 12 }))]);
    const now = at(31 + 8 * WEEK);
    const floor = noiseFloorOf(s, GROUP, now)!;
    expect(floor).toMatchObject({ agreeAB: 131, items: 160, agreementPct: (100 * 131) / 160, runs: 8, largestRun: 20, runsUnderCurrentManifest: 8, recordedAt: at(31 + 7 * WEEK), at: at(31 + 7 * WEEK - 1) });
    const r = checkRate(rc(20, 0), floor);
    // The margin counts the floor as ONE run of 20 turns (second review of F5: the runs may replay the same turns): 16.3 points, not the 14.5 of 160 independent turns.
    expect(r.shown && rateLine(r)).toContain('matched 20 of 20 (100.0%); agent against agent 131 of 160 (81.9%) over 8 runs; above the floor (margin 16.3 points, counting the floor as one run of 20 turns); lower bound 20 of 20 (100.0%) ');
    // A run that left the 90 days leaves the pool.
    const later = noiseFloorOf(s, GROUP, at(31 + 90 * day + 1))!;
    expect(later).toMatchObject({ agreeAB: 114, items: 140, runs: 7, largestRun: 20 });
  });

  it('GUARD (follow-up to F5): the margin\'s run size is the largest run INSIDE the 90 days. An expired 40-turn run beside 20-turn runs in the window gives largestRun 20 and the 20-turn margin', () => {
    // Run 1 has 40 turns and is just outside the window at `now`; runs 2 to 4 (20 turns each) are inside. The row still holds all four
    // (a run leaves the row only when a later run is written more than 90 days after it), so the reading itself must leave run 1 out.
    const s = fold([...head(), run(1, 31, { items: 40, agreeAB: 30, agreePersonA: 24, agreePersonB: 25, personReplied: 30 }), ...[15, 16, 17].map((a, i) => run(i + 2, 31 + (i + 1) * WEEK, { agreeAB: a }))]);
    expect(s.replays[Object.keys(s.replays)[0]!]!.runs.map((r) => r.items)).toEqual([40, 20, 20, 20]);
    const now = at(31 + 90 * day + 1);
    const floor = noiseFloorOf(s, GROUP, now)!;
    expect(floor).toMatchObject({ agreeAB: 48, items: 60, runs: 3, largestRun: 20 });
    expect(floor.pooled.map((r) => r.items)).toEqual([20, 20, 20]);
    const r = checkRate(rc(20, 0), floor);
    const m20 = floorMarginPoints({ matches: 20, scored: 20 }, floor, 20);
    const m40 = floorMarginPoints({ matches: 20, scored: 20 }, floor, 40);
    expect(m20 - m40).toBeGreaterThan(0.9); // the two margins are told apart (16.8 against 15.9 points): 20 turns give the wider one
    expect(r).toMatchObject({ shown: true, floorRuns: 3, floorLargestRun: 20, marginPoints: m20 });
    expect(r.shown && rateLine(r)).toContain(`(margin ${m20.toFixed(1)} points, counting the floor as one run of 20 turns)`);
    // One minute earlier run 1 is still inside: it is pooled and it IS the largest run.
    expect(noiseFloorOf(s, GROUP, at(31 + 90 * day))).toMatchObject({ agreeAB: 78, items: 100, runs: 4, largestRun: 40 });
  });

  it('PINNED RULE (follow-up to F5): a run under ANOTHER manifest inside the 90 days is in the pool like any other (R2), so it counts for the run size too: a 40-turn run under the old manifest gives largestRun 40', () => {
    // The rule: `largestRun` is the largest of exactly the runs that are pooled, and every run in the window is pooled whatever its
    // manifest. The current manifest is only required to have one run there. The margin is then the narrower one of 40 turns: the
    // pool holds a 40-turn run, and the margin never counts the floor as fewer turns than one of its own runs.
    const s = fold([...head(), run(1, 31, { items: 40, agreeAB: 30, agreePersonA: 24, agreePersonB: 25, personReplied: 30, manifestHash: OTHER_MANIFEST }), ...[15, 16, 17].map((a, i) => run(i + 2, 31 + (i + 1) * WEEK, { agreeAB: a }))]);
    const now = at(31 + 4 * WEEK);
    const floor = noiseFloorOf(s, GROUP, now)!;
    expect(floor).toMatchObject({ agreeAB: 78, items: 100, runs: 4, largestRun: 40, runsUnderCurrentManifest: 3 });
    const r = checkRate(rc(20, 0), floor);
    expect(r).toMatchObject({ shown: true, floorLargestRun: 40, marginPoints: floorMarginPoints({ matches: 20, scored: 20 }, floor, 40) });
    expect(r.shown && rateLine(r)).toContain('counting the floor as one run of 40 turns)');
    // Read under the old manifest (its own run is the 40-turn one): the same pool, the same run size.
    expect(noiseFloorOf(s, { ...GROUP, manifestHash: OTHER_MANIFEST }, now)).toMatchObject({ items: 100, largestRun: 40, runsUnderCurrentManifest: 1 });
    // And once that run has left the window, the run size is 20 again.
    expect(noiseFloorOf(s, GROUP, at(31 + 90 * day + 1))).toMatchObject({ items: 60, runs: 3, largestRun: 20 });
  });

  it('GUARD: with no run under the current manifest there is NO floor, and the reason says so (it fails closed)', () => {
    const s = fold([...head(), run(1, 31), run(2, 31 + WEEK, { manifestHash: OTHER_MANIFEST })]);
    expect(noiseFloorReading(s, { ...GROUP, manifestHash: THIRD_MANIFEST }, at(3 * WEEK))).toEqual({ floor: null, why: 'no-run-under-current-manifest' });
    expect(noiseFloorOf(s, { ...GROUP, manifestHash: THIRD_MANIFEST }, at(3 * WEEK))).toBeNull();
    // No ruling of the group in the folds and no manifest given: the same reason.
    const { manifestHash: _m, ...bare } = GROUP;
    expect(noiseFloorReading(s, bare, at(3 * WEEK))).toEqual({ floor: null, why: 'no-run-under-current-manifest' });
    // The run under the current manifest must itself be inside the 90 days.
    const old = fold([...head(), run(1, 31), run(2, 31 + 80 * day, { manifestHash: OTHER_MANIFEST })]);
    expect(noiseFloorReading(old, GROUP, at(31 + 90 * day))).toMatchObject({ floor: { runs: 2 }, why: null });
    expect(noiseFloorReading(old, GROUP, at(31 + 90 * day + 1))).toEqual({ floor: null, why: 'no-run-under-current-manifest' });
  });

  it('every reason a group has no floor is named: no run, expired, a run after `now`, a row that cannot be read', () => {
    const s = fold([...head(), run(1, 31)]);
    expect(noiseFloorReading(fold(head()), GROUP, at(40)).why).toBe('no-run');
    expect(noiseFloorReading(s, GROUP, at(31 + 90 * day + 1)).why).toBe('expired');
    expect(noiseFloorReading(s, GROUP, at(30)).why).toBe('now-before-a-run');
    expect(noiseFloorReading(s, GROUP, 'never').why).toBe('unreadable');
    expect(noiseFloorReading({ replays: { [replayKey('linkedin', 'dm', TUPLE_HASH)]: null } } as never, GROUP, at(40)).why).toBe('unreadable');
    expect(noiseFloorReading(s, GROUP, at(40))).toMatchObject({ why: null, floor: { agreementPct: 70 } });
  });
});

describe('R8: the 90 days are counted on the ledger\'s time of the run (`recordedAt`), not the edge\'s `at`', () => {
  it('GUARD: a run the edge dated 29 days back is weighed for 90 days from when the LEDGER recorded it', () => {
    const recorded = 40 * day;
    const s = fold([...head(), run(1, recorded, { edgeAt: recorded - 29 * day })]);
    // By the edge's `at` it would expire 29 days early.
    expect(noiseFloorOf(s, GROUP, at(recorded + 61 * day + 1))).toMatchObject({ agreementPct: 70, recordedAt: at(recorded), at: at(recorded - 29 * day) });
    expect(noiseFloorOf(s, GROUP, at(recorded + 90 * day))).toMatchObject({ agreementPct: 70 });
    expect(noiseFloorReading(s, GROUP, at(recorded + 90 * day + 1)).why).toBe('expired');
  });

  it('GUARD: the fold keeps a run by the ledger\'s time too: a back-dated low run is still in the row 89 days after it was recorded', () => {
    const s = fold([...head(), run(1, 40 * day, { edgeAt: 11 * day, agreeAB: 10, agreePersonA: 12, agreePersonB: 12 }), run(2, 129 * day, { agreeAB: 20, agreePersonA: 13, agreePersonB: 13 })]);
    const row = s.replays[replayKey('linkedin', 'dm', TUPLE_HASH)]!;
    expect(row.runs.map((r) => r.runId)).toEqual([runId(1), runId(2)]);
    expect(noiseFloorOf(s, GROUP, at(129 * day))).toMatchObject({ agreeAB: 30, items: 40, agreementPct: 75, runs: 2 });
  });
});

describe('R3: a one-sided turn is a disagreement; a run says how many turns it started and dropped; the quarter rule', () => {
  // The worked examples of `replayArithmeticProblem` (also in the README).
  const table: Array<[string, Partial<ReplayCounts>, ReturnType<typeof replayArithmeticProblem>]> = [
    ['20 started, 20 ruled by both', {}, null],
    ['the forgery of 12/4: 36 started, 10 of them one-sided, posted as "26 of 26"', { items: 26, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, started: 36 }, 'started'],
    ['the same run told truthfully: 36 in items, 10 one-sided: more than a quarter', { items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, oneSided: 10 }, 'too-many-dropped'],
    ['40 started, 2 incomplete, 2 flagged, 6 one-sided: exactly a quarter, accepted', { items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, incomplete: 2, flagged: 2, oneSided: 6 }, null],
    ['40 started, 2 incomplete, 2 flagged, 7 one-sided: over a quarter', { items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, incomplete: 2, flagged: 2, oneSided: 7 }, 'too-many-dropped'],
    ['flagged turns count toward the quarter: 28 started, 8 flagged', { items: 20, flagged: 8 }, 'too-many-dropped'],
    ['28 started, 7 flagged: exactly a quarter', { items: 21, agreeAB: 14, flagged: 7 }, null],
    ['one-sided turns cannot be agreements: 20 items, 18 agreed, 3 one-sided', { agreeAB: 18, agreePersonA: 12, agreePersonB: 12, oneSided: 3 }, 'one-sided'],
    ['run B matched nobody on a one-sided turn: 20 items, 4 one-sided, B matched 17', { agreeAB: 14, agreePersonA: 15, agreePersonB: 17, oneSided: 4 }, 'one-sided'],
    ['started is not items plus the dropped', { started: 25 }, 'started'],
    ['more started than a run may start', { items: 40, agreeAB: 30, incomplete: 11, started: 51 }, 'started'],
    ['a count that is not a count', { oneSided: 1.5 }, 'not-counts'],
  ];
  it.each(table)('%s', (_name, over, want) => {
    expect(replayArithmeticProblem(counts(over))).toBe(want);
  });
  it('a report without the new counts is not counts', () => {
    const { started: _s, ...old } = counts();
    expect(replayArithmeticProblem(old as never)).toBe('not-counts');
    expect(REPLAY_DROPPED_ONE_IN).toBe(4);
    expect(REPLAY_STARTED_MAX).toBe(50);
  });

  it('GUARD: the event\'s schema, the ledger\'s door and the fold all refuse what the arithmetic refuses; the row keeps the four counts', () => {
    const bad = { items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, oneSided: 10 };
    expect(() => validateEvent(run(1, 31, bad))).toThrow(/replay\.run/);
    const { seatId: _s, tupleHash: _t, ...wire } = run(1, 31, bad).payload;
    const ctx = { now: at(31), manifestListed: true, manifest: MANIFEST, tupleRuledRecently: true, lastAcceptedAt: null, knownItems: 40 };
    expect(replayRefusal(ReplayReport.parse({ ...wire, tuple: TUPLE }), ctx)).toBe('REPLAY_COUNTS_DO_NOT_ADD_UP');
    const good = { items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, incomplete: 2, flagged: 2, oneSided: 6 };
    const { seatId: _s2, tupleHash: _t2, ...okWire } = run(1, 31, good).payload;
    expect(replayRefusal(ReplayReport.parse({ ...okWire, tuple: TUPLE }), ctx)).toBeNull();
    const row = fold([...head(), run(1, 31, good)]).replays[replayKey('linkedin', 'dm', TUPLE_HASH)]!.runs[0]!;
    expect(row).toMatchObject({ started: 40, incomplete: 2, flagged: 2, oneSided: 6, items: 36, agreeAB: 26 });
    // The floor of that run counts the one-sided turns in its denominator: 26 of 36, not 26 of 30.
    expect(noiseFloorOf(fold([...head(), run(1, 31, good)]), GROUP, at(40))).toMatchObject({ agreeAB: 26, items: 36 });
    // A wire report without the new counts is not a report.
    const { started: _x, ...oldWire } = okWire;
    expect(ReplayReport.safeParse({ ...oldWire, tuple: TUPLE }).success).toBe(false);
  });
});

describe('review of F5 (12/5): a run of fewer than 20 turns is no measurement', () => {
  it('GUARD: `replayArithmeticProblem` refuses it (`too-few-items`), so the door, the event\'s schema and the verifier do; 20 is taken', () => {
    expect(REPLAY_ITEMS_MIN).toBe(20);
    expect(replayArithmeticProblem(counts({ items: 19, agreeAB: 13 }))).toBe('too-few-items');
    expect(replayArithmeticProblem(counts({ items: 1, agreeAB: 0, agreePersonA: 0, agreePersonB: 0, personReplied: 0 }))).toBe('too-few-items');
    expect(replayArithmeticProblem(counts())).toBeNull();
    expect(() => validateEvent(run(1, 31, { items: 19, agreeAB: 13 }))).toThrow(/BAD_PAYLOAD/);
    expect(() => validateEvent(run(1, 31))).not.toThrow();
  });
});

describe('D1: raw counts beside every percentage, and a margin that grows as the sample shrinks', () => {
  it('pctText: one decimal; "100.0" only for every one, "0.0" only for none', () => {
    expect(pctText(14, 20)).toBe('70.0');
    expect(pctText(2, 3)).toBe('66.7');
    expect(pctText(20, 20)).toBe('100.0');
    expect(pctText(1999, 2000)).toBe('99.9');
    expect(pctText(1, 5000)).toBe('0.1');
    expect(pctText(0, 20)).toBe('0.0');
    for (const [n, of] of [[1, 0], [NaN, 20], [3, -1], [1.5, 2]] as const) expect(pctText(n, of)).toBe('0.0');
    expect(countPct(14, 20)).toBe('14 of 20 (70.0%)');
    expect(countPct(NaN, 20)).toBe('0 of 20 (0.0%)');
  });

  // The worked examples (also in the README): [matches, scored, floor agreeAB, floor items, margin to one decimal, standing].
  const table: Array<[number, number, number, number, string, 'above-floor' | 'not-distinguishable' | 'below-floor']> = [
    // The reviewer's three.
    [20, 20, 20, 20, '7.9', 'not-distinguishable'], // both 100%: the +1/+2 keeps the margin from collapsing to the minimum
    [40, 40, 37, 40, '7.9', 'not-distinguishable'], // 100.0 against 92.5: 7.5 points, inside 7.9
    [20, 20, 14, 20, '19.4', 'above-floor'], // 100.0 against 70.0
    [14, 20, 16, 20, '22.9', 'not-distinguishable'], // 70.0 against 80.0: 10 points BELOW, inside the margin (for a day this printed "below the floor")
    [18, 20, 16, 20, '19.4', 'not-distinguishable'], // 90.0 against 80.0
    [19, 20, 14, 20, '20.4', 'above-floor'], // 95.0 against 70.0: 25 points
    [16, 20, 14, 20, '22.9', 'not-distinguishable'], // 80.0 against 70.0: under the first rule this was a rate "outside the noise"
    [15, 20, 15, 20, '22.9', 'not-distinguishable'], // equal
    [8, 20, 16, 20, '25.5', 'below-floor'], // 40.0 against 80.0: 40 points below
    [180, 200, 32, 40, '9.3', 'above-floor'], // 90.0 against 80.0: the same 10 points as row 5, on larger samples
    [170, 200, 32, 40, '10.5', 'not-distinguishable'], // 85.0 against 80.0
    [149, 200, 30, 40, '12.4', 'not-distinguishable'], // 74.5 against 75.0: half a point under is NOT "below"
    // Against a pooled floor of 8 runs (131 of 160, 81.9%).
  ];
  // Against a pooled floor of 8 runs of 20 turns (131 of 160, 81.9%): the margin counts it as ONE run of 20 turns.
  const pooled: Array<[number, number, string, 'above-floor' | 'not-distinguishable' | 'below-floor']> = [
    [20, 20, '16.3', 'above-floor'],
    [85, 100, '14.8', 'not-distinguishable'],
    [95, 100, '10.9', 'above-floor'],
    [60, 100, '19.4', 'below-floor'],
  ];
  it.each(pooled)('%i of %i against 131 of 160 over 8 runs of 20 turns: margin %s points, %s', (m, n, margin, standing) => {
    const floor = { items: 160, agreeAB: 131, agreementPct: (100 * 131) / 160, runs: 8, largestRun: 20 };
    expect(floorMarginPoints({ matches: m, scored: n }, floor, 20).toFixed(1)).toBe(margin);
    expect(checkRate(rc(m, n - m), floor)).toMatchObject({ shown: true, standing, floorRuns: 8, floorLargestRun: 20 });
  });
  it('GUARD (second review of F5): the margin of a pooled floor is the margin of ONE run of its largest size at the pooled proportion, whatever the number of runs', () => {
    const one = floorMarginPoints({ matches: 85, scored: 100 }, { agreeAB: 131, items: 160 }, 20);
    // The pooled proportion (81.875%) as 16.375 agreeing turns of 20: not rounded.
    const c = (85 + 16.375 + 1) / (100 + 20 + 2);
    expect(one).toBeCloseTo(164.5 * Math.sqrt(c * (1 - c) * (1 / 100 + 1 / 20)), 10);
    // With every pooled turn counted (the margin of one review) it was 7.9 points: too narrow when the runs replay the same turns.
    expect(floorMarginPoints({ matches: 85, scored: 100 }, { agreeAB: 131, items: 160 }).toFixed(1)).toBe('7.9');
    // Twice the runs at the same proportion: the same margin.
    expect(floorMarginPoints({ matches: 85, scored: 100 }, { agreeAB: 262, items: 320 }, 20)).toBeCloseTo(one, 10);
    for (const bad of [0, 161, 20.5, NaN, -1]) expect(Number.isNaN(floorMarginPoints({ matches: 85, scored: 100 }, { agreeAB: 131, items: 160 }, bad))).toBe(true);
  });

  it.each(table)('%i of %i against a floor of %i of %i: margin %s points, %s', (m, n, a, k, margin, standing) => {
    const floor = { items: k, agreeAB: a, agreementPct: (100 * a) / k };
    expect(floorMarginPoints({ matches: m, scored: n }, floor).toFixed(1)).toBe(margin);
    const r = checkRate(rc(m, n - m), floor);
    expect(r).toMatchObject({ shown: true, matches: m, scored: n, floorAgreeAB: a, floorItems: k, standing });
  });

  it('the margin is the formula: max(5, 1.645 * 100 * sqrt(c(1-c)(1/n + 1/k))) with c = (x+y+1)/(n+k+2), and it grows as either sample shrinks', () => {
    const m = (matches: number, scored: number, agreeAB: number, items: number) => floorMarginPoints({ matches, scored }, { agreeAB, items });
    const c = 31 / 42;
    expect(m(14, 20, 16, 20)).toBeCloseTo(164.5 * Math.sqrt(c * (1 - c) * (1 / 20 + 1 / 20)), 10);
    expect(NOISE_MARGIN_MIN_POINTS).toBe(5);
    expect(NOISE_MARGIN_Z).toBe(1.645);
    expect(m(14000, 20000, 16000, 20000)).toBe(5);
    expect(m(14, 20, 16, 20)).toBeGreaterThan(m(28, 40, 16, 20));
    expect(m(28, 40, 16, 20)).toBeGreaterThan(m(28, 40, 32, 40));
    // It does not collapse when both figures are perfect (it was 5.0 under the first formula).
    expect(m(20, 20, 20, 20)).toBeGreaterThan(7.9);
    for (const [a, b, c2, d] of [[21, 20, 16, 20], [14, 0, 16, 20], [14, 20, 21, 20], [14, 20, 16, 0], [NaN, 20, 16, 20]] as const) expect(Number.isNaN(m(a, b, c2, d))).toBe(true);
  });

  it('GUARD: "above the floor" only past the margin. A LOW floor no longer unlocks a rate (R5): 80% against 70% at 20 and 20 is "not distinguishable"', () => {
    const floor = { items: 20, agreeAB: 14, agreementPct: 70 };
    expect(checkRate(rc(16, 4), floor)).toMatchObject({ shown: true, standing: 'not-distinguishable' });
    // 90% (20 points, margin 21.4) is still inside; 95% (25 points, margin 20.4) is the first rate above this floor at 20 checks.
    expect(checkRate(rc(18, 2), floor)).toMatchObject({ standing: 'not-distinguishable' });
    expect(checkRate(rc(19, 1), floor)).toMatchObject({ standing: 'above-floor' });
  });

  it('GUARD (review of F5): SYMMETRIC. A rate under the floor inside the margin is "not distinguishable", with the side it fell on; "below the floor" only past the margin; the rate and its counts are shown in every case', () => {
    const floor = { items: 40, agreeAB: 30, agreementPct: 75 };
    const standings = [149, 140, 130, 125, 120, 100, 0].map((matches) => {
      const r = checkRate(rc(matches, 200 - matches), floor);
      expect(r).toMatchObject({ shown: true, matches, scored: 200 });
      return r.shown ? r.standing : null;
    });
    // 74.5, 70.0, 65.0 and 62.5 are inside the margin (12.4 to 13.2 points); 60.0 (15 points under, margin 13.4) and lower are below.
    expect(standings).toEqual(['not-distinguishable', 'not-distinguishable', 'not-distinguishable', 'not-distinguishable', 'below-floor', 'below-floor', 'below-floor']);
    // The mirror: the same distances above.
    const above = [151, 160, 170, 175, 180, 200].map((matches) => { const r = checkRate(rc(matches, 200 - matches), floor); return r.shown ? r.standing : null; });
    expect(above).toEqual(['not-distinguishable', 'not-distinguishable', 'not-distinguishable', 'above-floor', 'above-floor', 'above-floor']);
  });

  it('GUARD: `runs` and `largestRun`, when a floor says them, are counts its turns can hold; more than one run with no word of the largest is no floor (the margin could not be made)', () => {
    const c = rc(19, 1);
    const pool = { items: 160, agreeAB: 131, agreementPct: (100 * 131) / 160 };
    expect(checkRate(c, { ...pool, runs: 8, largestRun: 20 })).toMatchObject({ shown: true, floorRuns: 8, floorLargestRun: 20 });
    expect(checkRate(c, { items: 20, agreeAB: 14, agreementPct: 70 })).toMatchObject({ shown: true, floorRuns: 1, floorLargestRun: 20 });
    // Three runs of 40, 40 and 20 turns: the largest is 40.
    expect(checkRate(c, { items: 100, agreeAB: 80, agreementPct: 80, runs: 3, largestRun: 40 })).toMatchObject({ shown: true, floorLargestRun: 40 });
    const none = { shown: false, reason: 'no-noise-floor', scored: 20, needed: 20 };
    for (const runs of [0, -1, 1.5, NaN, 9, '8']) expect(checkRate(c, { ...pool, runs, largestRun: 20 } as never), String(runs)).toEqual(none);
    // The largest run: at least 20 turns, at least the pool's mean run, and it leaves 20 turns for each other run.
    for (const largestRun of [19, 0, 20.5, NaN, '20', 21, 160]) expect(checkRate(c, { ...pool, runs: 8, largestRun } as never), String(largestRun)).toEqual(none);
    expect(checkRate(c, { ...pool, runs: 8 })).toEqual(none);
    expect(checkRate(c, { items: 100, agreeAB: 80, agreementPct: 80, runs: 3, largestRun: 33 })).toEqual(none); // three runs of 33 are 99 turns, not 100
    expect(checkRate(c, { items: 40, agreeAB: 30, agreementPct: 75, largestRun: 20 })).toEqual(none); // one run IS the pool
  });

  it('GUARD: a floor whose percentage is not its counts\', or with no count, is no floor (the counts are printed, so they must be the figure)', () => {
    const c = rc(19, 1);
    expect(checkRate(c, { items: 20, agreeAB: 14, agreementPct: 70 })).toMatchObject({ shown: true });
    for (const floor of [{ items: 20, agreeAB: 14, agreementPct: 60 }, { items: 20, agreementPct: 70 }, { items: 20, agreeAB: 21, agreementPct: 105 }, { items: 20, agreeAB: -1, agreementPct: -5 }, { items: 20, agreeAB: 14.5, agreementPct: 72.5 }, { items: 20, agreeAB: 14, agreementPct: NaN }]) {
      expect(checkRate(c, floor as never), JSON.stringify(floor)).toEqual({ shown: false, reason: 'no-noise-floor', scored: 20, needed: 20 });
    }
  });

  it('the ONE sentence a rate is printed as (the page and the verifier call this function): both counts, the runs pooled, the standing, the side when inside the margin, and the margin in every case', () => {
    const line = (m: number, n: number, a: number, k: number, runs?: number) => rateSentence(rc(m, n - m), { items: k, agreeAB: a, ...(runs === undefined ? {} : { runs, largestRun: k / runs }) });
    expect(line(8, 20, 16, 20)).toContain('matched 8 of 20 (40.0%); agent against agent 16 of 20 (80.0%) over 1 run; below the floor (margin 25.5 points); lower bound ');
    expect(line(14, 20, 16, 20)).toContain('matched 14 of 20 (70.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 10.0 points below (margin 22.9 points); lower bound ');
    expect(line(18, 20, 16, 20)).toContain('matched 18 of 20 (90.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 10.0 points above (margin 19.4 points); lower bound ');
    expect(line(15, 20, 30, 40, 2)).toContain('matched 15 of 20 (75.0%); agent against agent 30 of 40 (75.0%) over 2 runs; not distinguishable from the agent\'s own noise at this sample size, level with the floor (margin 22.9 points, counting the floor as one run of 20 turns); lower bound ');
    expect(line(180, 200, 32, 40, 2)).toContain('matched 180 of 200 (90.0%); agent against agent 32 of 40 (80.0%) over 2 runs; not distinguishable from the agent\'s own noise at this sample size, 10.0 points above (margin 12.2 points, counting the floor as one run of 20 turns); lower bound ');
    expect(line(20, 20, 131, 160, 8)).toContain('matched 20 of 20 (100.0%); agent against agent 131 of 160 (81.9%) over 8 runs; above the floor (margin 16.3 points, counting the floor as one run of 20 turns); lower bound ');
    expect(Object.keys(RATE_STANDING_WORDS).sort()).toEqual(['above-floor', 'below-floor', 'not-distinguishable']);
    // `rateSentence` is `checkRate` then `rateLine`: counts that give no rate give no sentence, and it never throws.
    expect(line(14, 19, 16, 20)).toBeNull();
    expect(line(14, 20, 16, 19)).toBeNull();
    expect(line(14, 20, 21, 20)).toBeNull();
    expect(rateSentence(rc(14, 6), null)).toBeNull();
    expect(rateSentence(null as never, { items: 20, agreeAB: 16 })).toBeNull();
    expect(sideText({ matches: 1, scored: 3, floorAgreeAB: 2, floorItems: 6 })).toBe('level with the floor');
  });
});
