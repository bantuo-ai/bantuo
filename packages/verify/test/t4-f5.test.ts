import { afterEach, describe, expect, it } from 'vitest';
import { idem, manifestHash, type EventRecord, type PackManifest } from '@bantuo/core';
import { REPLAY_LIMIT } from '../src/checks.ts';
import { formatReport, verifyText, type VerifyOptions } from '../src/report.ts';
import { ACCEPTED_IN_TESTS } from './accepted.ts';
import { at, chain, DAY, DM_REPLY, DM_SKIP, export3, MANIFEST, MANIFEST_HASH, PERSON, SEAT, SEED_1, statedMeasures, statedRate, Story, TH } from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * Batch F5 (12/5, after the second look of 12/4): the replay floor, in the verifier.
 *   R2  a new manifest does not retire a low floor; with no run under the current manifest
 *       there is no floor, and the report says so in those words;
 *   R3  a report that hides its one-sided turns does not add up; the quarter rule;
 *   R7  check 11's floor line is core's reading at the time the counts are read (the same
 *       floor the rate line prints), not "the lowest report in the log";
 *   R8  the 90 days count from the ledger's time of the report;
 *   D1  counts beside every percentage, "above the floor" only past the margin.
 * Every FORGERY is a file a dishonest ledger or edge could write. Every test marked GUARD
 * was run with its guard taken out on purpose and seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number, opts: VerifyOptions = {}) => verify(x, opts).checks.find((c) => c.id === id)!;
const countsLine = (x: unknown, opts: VerifyOptions = {}) => formatReport(verify(x, opts)).split('\n').find((l) => l.startsWith('counts  linkedin/dm') && l.includes('checked silently'))!;
afterEach(() => { ACCEPTED_IN_TESTS.clear(); ACCEPTED_IN_TESTS.add(MANIFEST_HASH); });

const NEW: PackManifest = { ...MANIFEST, version: '9.9.5' };
const NEW_HASH = manifestHash(NEW);
let runs = 0;
/** A replay report recorded at `minutes` + 1, dated by the edge at `minutes` (or `edgeAt`). */
const run = (minutes: number, over: Record<string, unknown> = {}, edgeAt = minutes): EventRecord => {
  const runId = `9a9b9c9d-1e2f-4a3b-8c4d-${String(++runs).padStart(12, '0')}`;
  const c = { items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, incomplete: 0, flagged: 0, oneSided: 0, ...over } as Record<string, number>;
  return { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(minutes + 1), idempotency_key: idem.replay(runId), content_hash: null,
    payload: { runId, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH, started: c['items']! + c['incomplete']! + c['flagged']!, ...c, ...over, at: at(edgeAt), seatId: SEAT } };
};
/** 20 silent `dm` checks that matched, in a vouched epoch, the week turned. */
const story = () => {
  const s = new Story().warm().open(SEED_1);
  for (let i = 0; i < 20; i++) { const k = s.pick(true); s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); }
  s.turn();
  return s;
};

describe('FORGERY (R2): a manifest flip to retire a low floor', () => {
  /** A 70% run under the manifest; then ONE item and ruling under a new manifest (the group's current manifest is now the new one); then, if `second`, a 100% run under it. */
  const flipped = (second: boolean) => {
    ACCEPTED_IN_TESTS.add(NEW_HASH);
    const s = story();
    s.push(run(10 * DAY));
    s.t = 11 * DAY;
    s.rule(s.pick(false), DM_SKIP, { item: { manifestHash: NEW_HASH } });
    if (second) s.push(run(17 * DAY, { agreeAB: 20, agreePersonA: 13, agreePersonB: 13, manifestHash: NEW_HASH }));
    return export3(chain(s.recs), { exportedAt: at(19 * DAY), manifests: [MANIFEST, NEW] });
  };

  it('GUARD: the 70% run stays in the floor: the rate is printed beside both runs pooled (34 of 40), never beside the new manifest\'s 20 of 20 alone', () => {
    const x = flipped(true);
    expect(check(x, 11).status).toBe('pass');
    expect(check(x, 11).detail).toContain(`noise floor 34 of 40 (85.0%), pooled over 2 runs recorded in the 90 days before ${at(19 * DAY)} (1 under the current manifest): ${at(10 * DAY + 1).slice(0, 10)} 14 of 20 (70.0%), ${at(17 * DAY + 1).slice(0, 10)} 20 of 20 (100.0%)`);
    expect(countsLine(x)).toContain('rate: matched 20 of 20 (100.0%); agent against agent 34 of 40 (85.0%) over 2 runs; not distinguishable from the agent\'s own noise at this sample size, 15.0 points above (margin 15.3 points, counting the floor as one run of 20 turns)');
    expect(formatReport(verify(x))).not.toContain('agent against agent 20 of 20');
    // A file that states the rate beside the flattering floor fails check 2.
    const m = statedMeasures(chain(x.events), x.exportedAt);
    const dm = m.kinds.find((k) => k['kind'] === 'dm')!;
    const stated = (agreeAB: number, items: number, floorRuns: number, floorLargestRun = 20) => ({ ...x, measures: { ...m, rates: [statedRate(dm['tupleHash'] as string, 20, 20, agreeAB, items, { floorRuns, floorLargestRun })] } });
    expect(check(stated(34, 40, 2), 2).status).toBe('pass');
    expect(check(stated(20, 20, 1), 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    // Nor beside the LOWEST run alone (the rule of one day, which flattered a rate once there was a margin).
    expect(check(stated(14, 20, 1), 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    // Second review of F5: nor with the margin made from all 40 pooled turns (that reads "above the floor"; one run of 20 does not).
    expect(check({ ...x, measures: { ...m, rates: [{ ...statedRate(dm['tupleHash'] as string, 20, 20, 34, 40, { floorRuns: 2, floorLargestRun: 20 }), floorLargestRun: 40, standing: 'above-floor' }] } }, 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
  });

  it('GUARD: with no run under the current manifest there is NO floor and no rate, and both lines say "no floor under the current manifest"', () => {
    const x = flipped(false);
    expect(check(x, 11).detail).toContain('1 report (20 turns started, 0 dropped, 0 ruled by one run only and counted as disagreements); no noise floor: no floor under the current manifest');
    expect(countsLine(x)).toContain('no rate: no-noise-floor (20 of 20 scored): no floor under the current manifest');
    expect(formatReport(verify(x))).not.toContain('rate: matched');
    const m = statedMeasures(chain(x.events), x.exportedAt);
    const dm = m.kinds.find((k) => k['kind'] === 'dm')!;
    expect(check({ ...x, measures: { ...m, rates: [statedRate(dm['tupleHash'] as string, 20, 20)] } }, 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED' });
  });
});

describe('FORGERY (R3): a run that drops the turns its two runs disagreed on', () => {
  const file = (over: Record<string, unknown>) => export3(chain([...story().recs, run(10 * DAY, over)]), { exportedAt: at(12 * DAY) });
  /** A file whose report core's vocabulary refuses, chained all the same: what a dishonest file could hold. */
  const broken = (over: Record<string, unknown>) => {
    const pl = Object.fromEntries(Object.entries(run(10 * DAY, over).payload).filter(([, v]) => v !== undefined));
    return { ...export3(chain(story().recs), { exportedAt: at(12 * DAY) }), events: chain([...story().recs, { ...run(10 * DAY), payload: pl, idempotency_key: idem.replay(String(pl['runId'])) }]) };
  };

  it('GUARD: 36 turns started, 10 ruled by one run only, posted as "26 of 26": check 11 fails (the counts do not add up)', () => {
    const c = check(broken({ items: 26, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, started: 36 }), 11);
    expect(c).toMatchObject({ status: 'fail', code: 'REPLAY_COUNTS_DO_NOT_ADD_UP' });
    expect(c.detail).toContain('a replay report whose counts do not add up');
  });

  it('GUARD: the same run told truthfully is over the quarter rule and is refused too; a report in the old shape (no `started`) is refused', () => {
    expect(check(broken({ items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, oneSided: 10 }), 11)).toMatchObject({ status: 'fail', code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', failures: [expect.objectContaining({ why: 'too-many-dropped' })] });
    expect(check(broken({ started: undefined, incomplete: undefined, flagged: undefined, oneSided: undefined }), 11)).toMatchObject({ status: 'fail', code: 'REPLAY_COUNTS_DO_NOT_ADD_UP' });
  });

  it('at exactly a quarter it is taken, and its one-sided turns are in the floor\'s denominator: 26 of 36 (72.2%), not 26 of 30', () => {
    const x = file({ items: 36, agreeAB: 26, agreePersonA: 20, agreePersonB: 20, personReplied: 20, incomplete: 2, flagged: 2, oneSided: 6 });
    expect(verify(x).ok).toBe(true);
    expect(check(x, 11).detail).toContain('1 report (40 turns started, 4 dropped, 6 ruled by one run only and counted as disagreements); noise floor 26 of 36 (72.2%)');
    expect(countsLine(x)).toContain('agent against agent 26 of 36 (72.2%)');
  });
});

describe('R7 and R8: check 11\'s floor line is core\'s reading at the time the counts are read', () => {
  it('GUARD: a report recorded more than 90 days before is no floor in EITHER line (the two used to disagree: a floor of 70% beside "no rate")', () => {
    const recs = [...story().recs, run(10 * DAY)];
    const late = at(10 * DAY + 1 + 90 * DAY + 1);
    const x = export3(chain(recs), { exportedAt: late });
    expect(check(x, 11).detail).toContain('no noise floor: the last replay run is more than 90 days old');
    expect(check(x, 11).detail).not.toContain('noise floor 14 of 20');
    expect(countsLine(x)).toContain('no rate: no-noise-floor (20 of 20 scored): the last replay run is more than 90 days old');
    // One minute earlier it is a floor, in both lines.
    const inTime = export3(chain(recs), { exportedAt: at(10 * DAY + 1 + 90 * DAY) });
    expect(check(inTime, 11).detail).toContain('noise floor 14 of 20 (70.0%), pooled over 1 run');
    expect(countsLine(inTime)).toContain('agent against agent 14 of 20 (70.0%)');
  });

  it('GUARD (R8): the 90 days count from when the LEDGER recorded the report, not from the date the edge gave it', () => {
    // The edge dates the run 29 days back. By its own date it would have expired 29 days early.
    const recorded = 20 * DAY;
    const recs = [...story().recs, run(recorded, {}, recorded - 29 * DAY)];
    const x = export3(chain(recs), { exportedAt: at(recorded + 1 + 61 * DAY + 5) });
    expect(check(x, 11).detail).toContain('noise floor 14 of 20 (70.0%)');
    expect(countsLine(x)).toContain('rate: matched 20 of 20 (100.0%); agent against agent 14 of 20 (70.0%)');
  });

  it('every line of check 11 that has a report says what it cannot see: the edge chooses when to run and which run to post', () => {
    const x = export3(chain([...story().recs, run(10 * DAY)]), { exportedAt: at(12 * DAY) });
    expect(check(x, 11).detail).toContain(REPLAY_LIMIT);
    expect(REPLAY_LIMIT).toBe('the edge chooses when to run and which run to post, so a run that was made and not posted is not seen here');
  });
});

describe('D1 in the report: counts beside every percentage; "above" and "below" only past the margin; inside it, the side the raw figure fell on; the rate is always printed', () => {
  /** `m` matches and `x` confirmed misses among 20 silent checks, and a floor of `agreeAB` of 20. */
  const file = (misses: number, agreeAB: number) => {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < 20; i++) {
      const k = s.pick(true);
      if (i < 20 - misses) { s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); continue; }
      s.rule(k, DM_SKIP);
      s.outcome(k, 'replied', 'thread', ['reply']);
      s.card(k, 'dm', { ask: 'deliberate' }, 2);
      s.reread(k, 'rule-wrong', 2);
    }
    s.turn();
    return export3(chain([...s.recs, run(s.t + DAY, { agreeAB, agreePersonA: 12, agreePersonB: 12 })]), { exportedAt: at(s.t + 3 * DAY) });
  };
  const table: Array<[number, number, string]> = [
    [12, 16, 'rate: matched 8 of 20 (40.0%); agent against agent 16 of 20 (80.0%) over 1 run; below the floor (margin 25.5 points)'],
    [6, 16, 'rate: matched 14 of 20 (70.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 10.0 points below (margin 22.9 points)'],
    [2, 16, 'rate: matched 18 of 20 (90.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 10.0 points above (margin 19.4 points)'],
    [1, 14, 'rate: matched 19 of 20 (95.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor (margin 20.4 points)'],
    [4, 14, 'rate: matched 16 of 20 (80.0%); agent against agent 14 of 20 (70.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 10.0 points above (margin 22.9 points)'],
  ];
  it.each(table)('%i misses of 20 against a floor of %i of 20: "%s"', (misses, agreeAB, line) => {
    const x = file(misses, agreeAB);
    expect(verify(x).ok).toBe(true);
    expect(countsLine(x)).toContain(line);
  });
});
