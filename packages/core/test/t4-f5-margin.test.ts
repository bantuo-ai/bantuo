import { describe, expect, it } from 'vitest';
import { checkRate, floorMarginPoints, type RateStanding } from '../src/folds/measures.ts';

/**
 * The two reviews of F5 (12/5): what the final rule says when there is NOTHING to find, and
 * when there is something. The rule: the printed floor is pooled over the runs; the margin
 * is max(5, 1.645 standard errors of the difference, computed as if the two shared one true
 * rate), with the floor counted as ONE run's worth of turns (its largest run); standings
 * are symmetric.
 *
 * Part 1 and 2 sample nothing. Each probability is EXACT: both binomials are enumerated
 * (every number of matching checks x of n, every number of agreeing floor turns y of k),
 * each pair is put through core's own `checkRate`, and the probability of the pairs that
 * print a standing is summed. Those two parts model the runs as INDEPENDENT turns.
 *
 * Part 3 is the case the second review found: the runs replay the SAME turns. That cannot
 * be enumerated cheaply, so it is a seeded simulation (a fixed generator, 4,000 trials a
 * row: the numbers do not move from run to run). Its dependence model is stated there.
 *
 * If a change to the rule breaks a bound here, the rule is wrong: do not loosen the test.
 */

const LOG_FACT: number[] = [0];
const logFact = (n: number): number => {
  for (let i = LOG_FACT.length; i <= n; i++) LOG_FACT.push(LOG_FACT[i - 1]! + Math.log(i));
  return LOG_FACT[n]!;
};
/** The binomial probabilities of 0..n successes at rate p. */
function pmf(n: number, p: number): number[] {
  return Array.from({ length: n + 1 }, (_, x) => Math.exp(logFact(n) - logFact(x) - logFact(n - x) + x * Math.log(p) + (n - x) * Math.log(1 - p)));
}
/** The exact probability of each standing for a true check rate, a true floor, n checks and `runs` runs of `perRun` independent turns each. */
function standings(trueRate: number, trueFloor: number, n: number, perRun: number, runs: number): Record<RateStanding, number> {
  const k = perRun * runs;
  const checks = pmf(n, trueRate);
  const turns = pmf(k, trueFloor);
  const out: Record<RateStanding, number> = { 'above-floor': 0, 'not-distinguishable': 0, 'below-floor': 0 };
  for (let y = 0; y <= k; y++) {
    if (turns[y]! < 1e-15) continue;
    for (let x = 0; x <= n; x++) {
      if (checks[x]! < 1e-15) continue;
      const r = checkRate({ matches: x, misses: n - x, drawn: n, unscored: 0 }, { items: k, agreeAB: y, agreementPct: (100 * y) / k, runs, largestRun: perRun });
      if (!r.shown) throw new Error(`no rate for ${x} of ${n} against ${y} of ${k}`);
      out[r.standing] += checks[x]! * turns[y]!;
    }
  }
  return out;
}
const pct = (p: number) => Math.round(p * 10_000) / 100;

describe('1. the false-positive rate of the final rule, computed exactly: independent turns, the first grid (review of F5)', () => {
  const RUNS = [1, 5, 15];
  const RATES = [0.7, 0.85, 0.9];
  const CHECKS = [20, 40, 100];
  const WORST: Record<number, [number, number]> = { 20: [6.08, 5.22], 40: [5.29, 6.08] };

  for (const turnsPerRun of [20, 40]) {
    it(`GUARD: true rate = true floor, ${turnsPerRun}-turn runs, 1/5/15 runs x 70/85/90% x 20/40/100 checks: "above" at most 7.0% and "below" at most 7.0% in every one of the 27 rows`, () => {
      const rows: Array<[number, number, number, number, number]> = [];
      for (const runs of RUNS) for (const p of RATES) for (const n of CHECKS) {
        const s = standings(p, p, n, turnsPerRun, runs);
        expect(s['above-floor'] + s['not-distinguishable'] + s['below-floor']).toBeCloseTo(1, 9);
        rows.push([runs, p, n, pct(s['above-floor']), pct(s['below-floor'])]);
      }
      expect(rows).toHaveLength(27);
      for (const [runs, p, n, above, below] of rows) {
        expect(above, `"above" at ${runs} runs, p ${p}, n ${n}`).toBeLessThanOrEqual(7.0);
        expect(below, `"below" at ${runs} runs, p ${p}, n ${n}`).toBeLessThanOrEqual(7.0);
      }
      // The measured worst cases, pinned (the README prints them): a change of rule that moves them is seen here.
      expect([Math.max(...rows.map((r) => r[3])), Math.max(...rows.map((r) => r[4]))]).toEqual(WORST[turnsPerRun]);
    });
  }
});

describe('2. the same, exactly, on a wider grid (second review of F5): rates near 0 and 1, and many checks against one small run', () => {
  it('GUARD: true rate = true floor at 5%, 10%, 90% and 95%; 200, 500, 1,000 and 2,000 checks against one run of 20 or of 40 turns, and 20 checks against one run of 40: "above" and "below" each at most 7.5% in all 36 rows', () => {
    const rows: Array<[number, number, number, number, number]> = [];
    for (const p of [0.05, 0.1, 0.9, 0.95]) {
      for (const n of [200, 500, 1000, 2000]) for (const k of [20, 40]) {
        const s = standings(p, p, n, k, 1);
        rows.push([p, n, k, pct(s['above-floor']), pct(s['below-floor'])]);
      }
      const s = standings(p, p, 20, 40, 1);
      rows.push([p, 20, 40, pct(s['above-floor']), pct(s['below-floor'])]);
    }
    expect(rows).toHaveLength(36);
    for (const [p, n, k, above, below] of rows) {
      expect(above, `"above" at p ${p}, n ${n}, k ${k}`).toBeLessThanOrEqual(7.5);
      expect(below, `"below" at p ${p}, n ${n}, k ${k}`).toBeLessThanOrEqual(7.5);
    }
    // The worst of each, pinned: 2,000 checks against one run of 20 turns at 95% (above) and at 5% (below). A floor of 20 turns
    // moves in steps of 5 points, and at 95% it reads 85% or lower 7.5% of the time.
    expect([Math.max(...rows.map((r) => r[3])), Math.max(...rows.map((r) => r[4]))]).toEqual([7.46, 7.46]);
    expect(rows.filter((r) => r[3] === 7.46).map((r) => r.slice(0, 3))).toEqual([[0.95, 2000, 20]]);
  });
});

describe('what the one-run margin costs: a real difference is called less often (second review of F5)', () => {
  it('a true 15-point edge at 100 checks: "above the floor" 26.5% of the time against a floor of 50% from 20-turn runs, 47.6% at 70%, 60.5% at 75%; with one 40-turn run at 70%, 64.0%, and with five, 70.8%. More runs of 20 turns do not raise it (47.2% with fifteen): they sharpen the printed figure, not the margin', () => {
    const power = ([[0.5, 20, 5], [0.7, 20, 5], [0.75, 20, 5], [0.7, 20, 15], [0.7, 40, 1], [0.7, 40, 5]] as const).map(([floor, perRun, runs]) => pct(standings(floor + 0.15, floor, 100, perRun, runs)['above-floor']));
    // Pinned as measured. (While the margin counted every pooled turn these were 69.5, 82.4, 88.5 and 93.1 for the first four:
    // that margin was too narrow whenever the runs replayed the same turns, part 3.)
    expect(power).toEqual([26.51, 47.62, 60.49, 47.24, 64, 70.79]);
    // The first three are the FIVE-run case (follow-up to F6). One 20-turn run has the same margin and a coarser printed floor.
    expect(([[0.5, 20, 1], [0.7, 20, 1], [0.75, 20, 1]] as const).map(([floor, perRun, runs]) => pct(standings(floor + 0.15, floor, 100, perRun, runs)['above-floor']))).toEqual([35.88, 48.11, 55.47]);
  });
});

/** A fixed generator (mulberry32): the same numbers on every machine and every run. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('3. the runs replay the SAME turns (second review of F5): a seeded simulation', () => {
  /**
   * THE DEPENDENCE MODEL. A person has 26 resolved conversations; every run replays the
   * newest turn of each: the same 26 turns, run after run. Each turn is, independently with
   * probability 0.3, one the agent is unsure of: its two runs agree on a coin flip, afresh
   * in every run. The other turns always agree. So the agent's true self-agreement is 85%
   * (0.7 + 0.3 x 0.5), and THIS person's 26 turns have their own share of unsure turns,
   * fixed for the trial: pooling more runs measures that share ever more exactly, and
   * learns nothing new about the 85%. The checks are n independent draws at the same 85%:
   * there is no real difference. 4,000 trials a row.
   */
  function trial(next: () => number, runs: number, n: number): { x: number; y: number; k: number } {
    const TURNS = 26;
    const unsure = Array.from({ length: TURNS }, () => next() < 0.3);
    let y = 0;
    for (let r = 0; r < runs; r++) for (const u of unsure) if (!u || next() < 0.5) y++;
    let x = 0;
    for (let i = 0; i < n; i++) if (next() < 0.85) x++;
    return { x, y, k: TURNS * runs };
  }
  const TRIALS = 4000;
  const ROWS = [[5, 100], [5, 400], [5, 1000], [13, 100], [13, 400], [13, 1000]] as const;

  it('GUARD: 5 and 13 runs of the same 26 turns against 100, 400 and 1,000 checks: "above" and "below" each at most 7.5% (they were 9% to 17% each while the margin counted every pooled turn)', () => {
    const measured: Array<[number, number, number, number]> = [];
    const allTurns: Array<[number, number]> = [];
    for (const [runs, n] of ROWS) {
      const next = generator(20261205 + runs * 1000 + n);
      let above = 0;
      let below = 0;
      let aboveAll = 0;
      let belowAll = 0;
      for (let t = 0; t < TRIALS; t++) {
        const { x, y, k } = trial(next, runs, n);
        const r = checkRate({ matches: x, misses: n - x, drawn: n, unscored: 0 }, { items: k, agreeAB: y, agreementPct: (100 * y) / k, runs, largestRun: 26 });
        if (!r.shown) throw new Error('no rate');
        if (r.standing === 'above-floor') above++;
        if (r.standing === 'below-floor') below++;
        // The margin as it was for one review: every pooled turn counted as an independent one.
        const diff = (100 * x) / n - (100 * y) / k;
        const wide = floorMarginPoints({ matches: x, scored: n }, { agreeAB: y, items: k });
        if (diff > wide) aboveAll++;
        if (-diff > wide) belowAll++;
      }
      measured.push([runs, n, pct(above / TRIALS), pct(below / TRIALS)]);
      allTurns.push([pct(aboveAll / TRIALS), pct(belowAll / TRIALS)]);
    }
    for (const [runs, n, above, below] of measured) {
      expect(above, `"above" at ${runs} runs, ${n} checks`).toBeLessThanOrEqual(7.5);
      expect(below, `"below" at ${runs} runs, ${n} checks`).toBeLessThanOrEqual(7.5);
    }
    expect(measured).toEqual(MEASURED);
    // And what the one-run margin is for: with every pooled turn counted, each side is called far more often than one time in twenty.
    for (const [above, below] of allTurns) { expect(above).toBeGreaterThan(8); expect(below).toBeGreaterThan(8); }
    expect(allTurns).toEqual(ALL_TURNS);
  });
  const ALL_TURNS: Array<[number, number]> = [[9.75, 11.55], [12.43, 14.8], [14.35, 15.08], [11.43, 15.35], [16.4, 16.58], [16.15, 15.55]];
  const MEASURED: Array<[number, number, number, number]> = [[5, 100, 2.45, 1.25], [5, 400, 1.8, 0.7], [5, 1000, 1.63, 0.4], [13, 100, 1.95, 0.75], [13, 400, 1.45, 0.35], [13, 1000, 1.15, 0.18]];
});
