import { describe, expect, it } from 'vitest';
import { foldAll, idem, NOISE_FLOOR_SOURCE, replayKey, type EventRecord } from '@bantuo/core';
import { checkReplays, noiseFloorOf, replayFinding, replayLogFinding, REPLAY_FINDINGS } from '../src/checks.ts';
import { parseExport } from '../src/export-file.ts';
import { formatReport, VERIFIER_VERSION, verifyText, type VerifyOptions } from '../src/report.ts';
import { exportFile } from './fixture.ts';
import { REPLAY_LIMIT } from '../src/checks.ts';
import { statedRate, at, chain, DAY, DM_REPLY, export3, INVITE_ACCEPT, MANIFEST, MANIFEST_HASH, PERSON, SEAT, SEED_1, statedMeasures, Story, TH } from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * T4 P5, piece I: the verifier reads `replay.run` (the baseline replay's report of counts),
 * as changed after the security review of 12/3 (M1). Check 11 is the report's arithmetic
 * AND what anchors it to the log: its manifest is in the file and declares the kind, a
 * ruling of that kind stands under its tuple in the 30 days before it, and no report of the
 * same kind and tuple stands inside 6 days before it. The noise floor of a kind and tuple
 * is core's: the LOWEST agreement of the group's reports of the last 90 days under the
 * current manifest, read from the folds recomputed from the events. Every test marked GUARD
 * breaks one thing and expects the named failure.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number) => verify(x).checks.find((c) => c.id === id)!;
const now = at(40 * DAY);
const OTHER = 'ab'.repeat(32);
/** The first report is made 10 days into the story (its rulings are from day 0). */
const T1 = 10 * DAY;
let runs = 0;
const runId = () => `9a9b9c9d-1e2f-4a3b-8c4d-${String(++runs).padStart(12, '0')}`;

/** 12/5 (R3): a run's `started` is `items + incomplete + flagged` unless the test says otherwise. */
const startedOf = <T extends Record<string, unknown>>(o: T, over: Record<string, unknown>): T =>
  ('started' in over || typeof o['items'] !== 'number' ? o : { ...o, started: o['items'] + (o['incomplete'] as number) + (o['flagged'] as number) });
const payload = (over: Record<string, unknown> = {}): Record<string, unknown> => startedOf({
  runId: runId(), channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH,
  items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(T1), seatId: SEAT, ...over,
}, over);
/** A report whose event is written one minute after the run's own time (`minutes`, default day 10). */
const run = (over: Record<string, unknown> = {}, minutes = T1): EventRecord => {
  // A key set to `undefined` is a key left out (the old two-hash shape has no `tupleHash`).
  const pl = Object.fromEntries(Object.entries(payload({ at: at(minutes), ...over })).filter(([, v]) => v !== undefined));
  return { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(minutes + 1), idempotency_key: idem.replay(String(pl['runId'])), payload: pl, content_hash: null };
};
/** n silent `dm` rulings that all matched, then these records. */
const matched = (n: number, ...more: EventRecord[]) => {
  // Third round (R1): the checks are drawn in epoch 2 (`warm`): epoch 1's are in no rate.
  const t = new Story().warm().open(SEED_1);
  for (let i = 0; i < n; i++) {
    const k = t.pick(true);
    t.rule(k, DM_REPLY);
    t.outcome(k, 'replied', 'thread', ['reply']);
  }
  // The week turns (12/4, V1): the checks of epoch 1 are matches only once it has closed. The reports come after.
  t.turn();
  return chain([...t.recs, ...more]);
};
/** A log the vocabulary would refuse (a broken report), chained all the same: what a dishonest file could hold. */
const withBroken = (over: Record<string, unknown>, minutes = T1) => matched(20, run(over, minutes));
const parsedOf = (x: unknown) => { const p = parseExport(JSON.stringify(x)); if (!p.ok) throw new Error(p.problem); return p.file; };

describe('a log with a replay report', () => {
  it('verifies: check 2 recomputes the replays table, check 11 passes and says what it did and did not check', () => {
    const x = export3(matched(20, run()));
    const r = verify(x);
    expect(VERIFIER_VERSION).toBe('0.19.0');
    expect(r.ok).toBe(true);
    expect(Object.keys(x.folds)).toContain('replays');
    expect(check(x, 2).detail).toContain('1 replays');
    const c = check(x, 11);
    expect(c).toMatchObject({ id: 11, name: 'replay reports add up', status: 'pass' });
    expect(c.detail).toContain('1 replay report');
    expect(c.detail).toContain('reported by the edge');
    expect(c.detail).toContain('not re-run');
    expect(c.detail).toContain(`linkedin/dm ${TH.slice(0, 8)}: 1 report (20 turns started, 0 dropped, 0 ruled by one run only and counted as disagreements); noise floor 14 of 20 (70.0%), pooled over 1 run recorded in the 90 days before ${x.exportedAt} (1 under the current manifest): `);
    expect(c.detail).toContain(REPLAY_LIMIT);
  });

  it('a log with none keeps every line it had, and check 11 says there is no noise floor', () => {
    const x = export3(matched(20));
    expect(Object.keys(x.folds)).not.toContain('replays');
    expect(check(x, 2).detail).not.toContain('replays');
    expect(check(x, 11)).toMatchObject({ status: 'pass', detail: 'no replay report in this log: no noise floor, so no rate' });
    // Formats 1 and 2 as well: one more line, nothing to check.
    expect(check(exportFile(), 11).status).toBe('pass');
    expect(check(exportFile(), 2).detail).not.toContain('replays');
  });

  it('GUARD: check 2 compares the replays table: a changed row, a row the events never made, and a table left out while the events hold a report all fail', () => {
    const events = matched(20, run());
    const x = export3(events);
    const key = replayKey('linkedin', 'dm', TH);
    const row = (x.folds as unknown as { replays: Record<string, { runs: Array<Record<string, unknown>> }> }).replays[key]!;
    const bent = (replays: unknown) => check({ ...x, folds: { ...x.folds, replays } }, 2);
    expect(bent({ [key]: { ...row, runs: [{ ...row.runs[0]!, agreeAB: 20 }] } })).toMatchObject({ status: 'fail', seq: events.length });
    expect(bent({ [key]: row, [replayKey('linkedin', 'dm', OTHER)]: { ...row, tupleHash: OTHER, key: replayKey('linkedin', 'dm', OTHER) } })).toMatchObject({ status: 'fail' });
    const { replays: _r, ...without } = x.folds as unknown as Record<string, unknown>;
    expect(check({ ...x, folds: without }, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('missing from the export') });
    // A format-2 file has no place for the table at all.
    const p = parseExport(JSON.stringify({ ...exportFile(), folds: { ...exportFile().folds, replays: {} } }));
    expect(p.ok).toBe(false);
  });
});

describe('GUARD: check 11, the arithmetic of a report', () => {
  it('replayFinding names each thing that cannot be, from the raw payload', () => {
    const f = (over: Record<string, unknown>, eventAt = at(T1 + 1)) => replayFinding(payload(over), eventAt);
    expect(f({})).toBeNull();
    expect(f({ kind: 'invite' })).toEqual({ code: 'REPLAY_KIND_NOT_ALLOWED' });
    expect(f({ agreeAB: 21 })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'agreeAB' });
    expect(f({ agreePersonA: 21 })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'agreePersonA' });
    expect(f({ agreePersonB: 21 })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'agreePersonB' });
    expect(f({ personReplied: 21 })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'personReplied' });
    expect(f({ items: 0, agreeAB: 0, agreePersonA: 0, agreePersonB: 0, personReplied: 0 })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'no-items' });
    expect(f({ agreeAB: 20, agreePersonA: 12, agreePersonB: 13 })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'runs-apart' });
    expect(f({ agreeAB: '14' })).toEqual({ code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: 'not-counts' });
    expect(f({ items: 41, agreeAB: 41, agreePersonA: 41, agreePersonB: 41, personReplied: 41 })).toEqual({ code: 'REPLAY_ITEMS_OVER_CAP' });
    // One tuple hash: the old two-hash shape, a missing one and a thing that is no hash are refused.
    expect(f({ tupleHash: undefined, tupleHashA: TH, tupleHashB: TH })).toEqual({ code: 'REPLAY_TUPLE_NOT_A_HASH' });
    expect(f({ tupleHash: 'claude-sonnet-5-5' })).toEqual({ code: 'REPLAY_TUPLE_NOT_A_HASH' });
    expect(f({ at: at(T1 + 7) })).toEqual({ code: 'REPLAY_IN_FUTURE' });
    expect(f({ at: '2026-12-07T09:00:00.500Z' })).toEqual({ code: 'REPLAY_IN_FUTURE' });
    expect(f({ at: at(T1 - 30 * DAY) })).toEqual({ code: 'REPLAY_TOO_OLD' });
    expect(f({ at: at(T1 + 1 - 30 * DAY) })).toBeNull();
    expect(Object.keys(REPLAY_FINDINGS).sort()).toEqual([
      'REPLAY_COUNTS_DO_NOT_ADD_UP', 'REPLAY_IN_FUTURE', 'REPLAY_ITEMS_OVER_CAP', 'REPLAY_KIND_NOT_ALLOWED', 'REPLAY_KIND_NOT_IN_MANIFEST', 'REPLAY_MANIFEST_NOT_IN_FILE',
      'REPLAY_TOO_OLD', 'REPLAY_TOO_SOON', 'REPLAY_TUPLE_NOT_A_HASH', 'REPLAY_TUPLE_NOT_RULED',
    ]);
  });

  it('a report whose counts do not add up fails check 11 at its seq, by code, and the export does not verify', () => {
    for (const [over, code] of [
      [{ agreeAB: 21 }, 'REPLAY_COUNTS_DO_NOT_ADD_UP'], [{ agreeAB: 20, agreePersonA: 12, agreePersonB: 13 }, 'REPLAY_COUNTS_DO_NOT_ADD_UP'],
      [{ items: 41, agreeAB: 41, agreePersonA: 41, agreePersonB: 41, personReplied: 41 }, 'REPLAY_ITEMS_OVER_CAP'],
      [{ kind: 'invite' }, 'REPLAY_KIND_NOT_ALLOWED'], [{ tupleHash: undefined, tupleHashA: TH, tupleHashB: OTHER }, 'REPLAY_TUPLE_NOT_A_HASH'], [{ at: at(T1 + 30) }, 'REPLAY_IN_FUTURE'],
      [{ at: at(T1 - 31 * DAY) }, 'REPLAY_TOO_OLD'],
    ] as const) {
      const events = withBroken(over);
      const x = { ...export3(matched(20)), events };
      const parsed = parseExport(JSON.stringify(x));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(checkReplays(parsed.file), code).toMatchObject({ id: 11, status: 'fail', code, seq: events.length, failureCount: 1 });
      const r = verify(x);
      expect(r.ok).toBe(false);
      // Check 1 passes (the file is chained); core refuses the event too, so check 2 fails with it.
      expect(r.checks.find((c) => c.id === 1)!.status).toBe('pass');
      expect(r.checks.find((c) => c.id === 2)!.status).toBe('fail');
      expect(formatReport(r)).toContain(`check 11  ${'replay reports add up'.padEnd(48)}  FAIL at seq ${events.length}`);
    }
  });

  it('a line of check 11 holds fixed words, codes and numbers only', () => {
    const x = { ...export3(matched(20)), events: withBroken({ agreeAB: 21 }) };
    const c = check(x, 11);
    expect(c.detail).toBe(`REPLAY_COUNTS_DO_NOT_ADD_UP at seq ${x.events.length} [agreeAB]: ${REPLAY_FINDINGS.REPLAY_COUNTS_DO_NOT_ADD_UP}`);
  });
});

describe('GUARD (M1): check 11 anchors a report to the rest of the log', () => {
  const fail11 = (x: unknown, code: string, seq?: number) => {
    const c = check(x, 11);
    expect(c, code).toMatchObject({ status: 'fail', code, ...(seq === undefined ? {} : { seq }) });
    expect(verify(x).ok).toBe(false);
  };

  it('the report\'s manifest must be among the file\'s manifests (or given with --manifests), and declare `dm` on its channel', () => {
    const events = matched(20, run());
    expect(check(export3(events), 11).status).toBe('pass');
    // The file names another manifest only: the replay's is missing.
    const other = { ...MANIFEST, version: '9.9.9' };
    fail11(export3(events, { manifests: [other] }), 'REPLAY_MANIFEST_NOT_IN_FILE', events.length);
    fail11(export3(matched(20, run({ manifestHash: OTHER }))), 'REPLAY_MANIFEST_NOT_IN_FILE');
    // Given on the command line it is found.
    const given = parsedOf(export3(events, { manifests: [other] }));
    expect(checkReplays(given, { manifests: [MANIFEST] }).status).toBe('pass');
    // A manifest that does not declare dm, or is of another channel.
    const noDm = { ...MANIFEST, kinds: MANIFEST.kinds.filter((k) => k.kind !== 'dm') };
    const find = (m: typeof MANIFEST, pl: Record<string, unknown> = {}) => replayLogFinding(payload(pl), at(T1 + 1), {
      manifests: new Map([[MANIFEST_HASH, m]]), rulings: [{ tupleHash: TH, channel: 'linkedin', kind: 'dm', atMs: Date.parse(at(5)) }], lastAt: null,
    });
    expect(find(MANIFEST)).toBeNull();
    expect(find(noDm)).toEqual({ code: 'REPLAY_KIND_NOT_IN_MANIFEST' });
    expect(find(MANIFEST, { channel: 'email' })).toEqual({ code: 'REPLAY_KIND_NOT_IN_MANIFEST' });
  });

  it('the report\'s tuple must be the tuple of a `dm` ruling recorded in the log in the 30 days before it: never ruled under, ruled under for an invite only, ruled under too long ago, or ruled under only AFTER it', () => {
    // A tuple no ruling carries: the one forged request of the finding.
    fail11({ ...export3(matched(20)), events: withBroken({ tupleHash: OTHER, agreeAB: 20, agreePersonA: 20, agreePersonB: 20, personReplied: 20 }) }, 'REPLAY_TUPLE_NOT_RULED');
    // The log's only rulings under the tuple are invites.
    const invites = new Story().open(SEED_1);
    for (let i = 0; i < 3; i++) invites.rule(invites.pick(false), INVITE_ACCEPT);
    const inviteOnly = chain([...invites.recs, run()]);
    fail11({ ...export3(chain(invites.recs)), events: inviteOnly }, 'REPLAY_TUPLE_NOT_RULED', inviteOnly.length);
    // The rulings are from day 0: a report on day 31 is outside the window; on day 29 it is inside.
    fail11({ ...export3(matched(20)), events: withBroken({}, 31 * DAY) }, 'REPLAY_TUPLE_NOT_RULED');
    expect(check(export3(matched(20, run({}, 29 * DAY))), 11).status).toBe('pass');
    // The report stands BEFORE the first ruling under its tuple.
    const late = new Story().open(SEED_1);
    late.push(run({}, 1));
    late.t = 10;
    late.rule(late.pick(false), DM_REPLY);
    fail11({ ...export3(matched(20)), events: late.events() }, 'REPLAY_TUPLE_NOT_RULED');
  });

  it('no second report of the same kind and tuple inside 6 days of the last, by the events\' times; on the 6th day it passes; another tuple is not held back', () => {
    const second = (minutes: number, over: Record<string, unknown> = {}) => matched(20, run(), run(over, T1 + minutes));
    const soon = second(6 * DAY - 1);
    fail11({ ...export3(matched(20, run())), events: soon }, 'REPLAY_TOO_SOON', soon.length);
    // Core's reducer refuses the same log: check 2 fails with it.
    expect(check({ ...export3(matched(20, run())), events: soon }, 2).status).toBe('fail');
    expect(verify(export3(second(6 * DAY))).ok).toBe(true);
    expect(check(export3(second(6 * DAY)), 11).detail).toContain('2 reports (40 turns started, 0 dropped, 0 ruled by one run only and counted as disagreements); noise floor 28 of 40 (70.0%), pooled over 2 runs recorded');
    // A report that this check refused starts no interval for the next one.
    const afterBroken = matched(20, run({ agreeAB: 21 }), run({}, T1 + 60));
    const c = check({ ...export3(matched(20)), events: afterBroken }, 11);
    expect(c).toMatchObject({ status: 'fail', failureCount: 1, code: 'REPLAY_COUNTS_DO_NOT_ADD_UP' });
  });
});

describe('GUARD (R2): the noise floor comes from the reports in the chain, POOLED, and a rate only where checkRate allows it', () => {
  const group = { channel: 'linkedin', kind: 'dm', tupleHash: TH };
  /** The stated rate core gives the counts against a floor of `agreeAB` of `items` (default: the report's 14 of 20); `over` forges a field. */
  const rateOf = (events: ReturnType<typeof matched>, over: Record<string, unknown> = {}, agreeAB = 14, items = 20) => {
    const m = statedMeasures(events, now);
    const k = m.kinds[0]!.silent as { matches: number; misses: number };
    return { m, x: export3(events, { measures: { ...m, rates: [statedRate(TH, k.matches, Math.max(1, k.matches + k.misses), agreeAB, items, over)] } }) };
  };
  const better = (minutes = T1 + 7 * DAY) => run({ items: 30, agreeAB: 27, agreePersonA: 20, agreePersonB: 21, personReplied: 22 }, minutes);

  it('noiseFloorOf: null without a report; core\'s floor for exactly that kind and tuple, with the report\'s time and the constant source; null for a log that cannot be folded', () => {
    expect(noiseFloorOf(parsedOf(export3(matched(20))), group)).toBeNull();
    expect(noiseFloorOf(parsedOf(export3(matched(20, run()))), group)).toEqual({ items: 20, agreeAB: 14, agreementPct: 70, at: at(T1), recordedAt: at(T1 + 1), source: NOISE_FLOOR_SOURCE, runs: 1, largestRun: 20, runsUnderCurrentManifest: 1, pooled: [{ recordedAt: at(T1 + 1), items: 20, agreeAB: 14 }] });
    expect(noiseFloorOf(parsedOf({ ...export3(matched(20)), events: withBroken({ tupleHash: OTHER }) }), group)).toBeNull();
    expect(noiseFloorOf(parsedOf({ ...export3(matched(20)), events: withBroken({ agreeAB: 21 }) }), group)).toBeNull();
  });

  it('GUARD (M1; pooled since the review of F5): the floor is every report of the 90 days added together, not the newest and not the lowest: a rate stated beside the newest (27 of 30), or beside the lowest (14 of 20), fails', () => {
    const two = matched(20, run(), better());
    expect(noiseFloorOf(parsedOf(export3(two)), group)).toMatchObject({ items: 50, agreeAB: 41, agreementPct: 82, at: at(T1 + 7 * DAY), runs: 2 });
    expect(verify(rateOf(two, { floorRuns: 2, floorLargestRun: 30 }, 41, 50).x).ok).toBe(true);
    expect(check(rateOf(two, {}, 27, 30).x, 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    expect(check(rateOf(two, {}, 14, 20).x, 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    // The right counts beside the wrong number of runs fail too.
    expect(check(rateOf(two, { floorRuns: 2, floorLargestRun: 20 }, 41, 50).x, 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    // The other order gives the same sum.
    const lowLater = matched(20, better(T1), run({}, T1 + 7 * DAY));
    expect(noiseFloorOf(parsedOf(export3(lowLater)), group)).toMatchObject({ items: 50, agreeAB: 41, at: at(T1 + 7 * DAY) });
  });

  it('GUARD (M1): a report older than 90 days at the time the counts are read is no floor, and a rate stated then is not allowed', () => {
    const events = matched(20, run());
    const p = parsedOf(export3(events));
    // R8 (12/5): the 90 days count from the ledger's time of the report (a minute after the run's own).
    expect(noiseFloorOf(p, group, undefined, at(T1 + 1 + 90 * DAY))).not.toBeNull();
    expect(noiseFloorOf(p, group, undefined, at(T1 + 1 + 90 * DAY + 1))).toBeNull();
    const lateNow = at(T1 + 91 * DAY);
    const m = statedMeasures(events, lateNow);
    const x = export3(events, { exportedAt: lateNow, measures: { ...m, rates: [statedRate(TH, 20, 20)] } });
    expect(check(x, 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED', detail: expect.stringContaining('no-noise-floor') });
    expect(formatReport(verify(export3(events, { exportedAt: lateNow })))).toContain('no rate: ');
  });

  it('GUARD (R2, 12/5): with no report under the group\'s current manifest there is no floor', () => {
    const p = parsedOf(export3(matched(20, run())));
    expect(noiseFloorOf(p, { ...group, manifestHash: OTHER })).toBeNull();
    expect(noiseFloorOf(p, { ...group, manifestHash: MANIFEST_HASH })).not.toBeNull();
  });

  it('GUARD: the floor is read from the EVENTS: a replays row stated in the file, with no report in the chain, gives no floor and no rate', () => {
    const honest = export3(matched(20, run()));
    const events = matched(20);
    const m = statedMeasures(events, now);
    const forged = { ...export3(events, { measures: { ...m, rates: [statedRate(TH, 20, 20)] } }), folds: { ...export3(events).folds, replays: (honest.folds as unknown as { replays: unknown }).replays } };
    expect(noiseFloorOf(parsedOf(forged), group)).toBeNull();
    const r = verify(forged);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 2)!.status).toBe('fail');
  });

  it('with a floor over 20 turns and 20 scored silent checks a stated rate is allowed, when it is the rate of the counts beside the noise of the report', () => {
    const { x } = rateOf(matched(20, run()));
    const r = verify(x);
    expect(r.ok).toBe(true);
    expect(check(x, 2).detail).toContain('the stated counts recompute');
    expect(formatReport(r)).toContain('rate: matched 20 of 20 (100.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor (margin 19.4 points)');
  });

  it('GUARD: a stated rate or noise figure that is not the one the counts give fails (RATE_DIFFERS)', () => {
    for (const over of [{ ratePct: 95 }, { noisePct: 80 }, { matches: 19 }, { scored: 40 }, { floorAgreeAB: 16 }, { floorItems: 40 }, { standing: 'not-distinguishable' }, { standing: 'below-floor' }]) {
      expect(check(rateOf(matched(20, run()), over).x, 2), JSON.stringify(over)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    }
  });

  it('GUARD: still no rate with 19 scored checks or without a report; a report of 19 turns fails check 11; inside the margin a rate may not be stated as above the floor (D1)', () => {
    expect(check(rateOf(matched(19, run())).x, 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED', detail: expect.stringContaining('too-few-checks') });
    expect(check(rateOf(matched(20)).x, 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED', detail: expect.stringContaining('no-noise-floor') });
    const small = run({ items: 19, agreeAB: 13, agreePersonA: 12, agreePersonB: 13, personReplied: 15 });
    // Review of F5 (12/5): a report of 19 turns is no measurement. Core refuses the event, and check 11 says why from the raw payload.
    const withSmall = { ...export3(matched(20)), events: matched(20, small) };
    expect(check(withSmall, 11)).toMatchObject({ status: 'fail', code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', failures: [{ why: 'too-few-items' }] });
    expect(verify(withSmall).ok).toBe(false);
    const close = run({ agreeAB: 19, agreePersonA: 12, agreePersonB: 13 });
    expect(check(rateOf(matched(20, close), { standing: 'above-floor' }, 19, 20).x, 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    expect(check(rateOf(matched(20, close), {}, 19, 20).x, 2).status).toBe('pass');
    expect(formatReport(verify(export3(matched(20, close))))).toContain('rate: matched 20 of 20 (100.0%); agent against agent 19 of 20 (95.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 5.0 points above (margin 11.1 points)');
    for (const events of [matched(19, run()), matched(20)]) expect(formatReport(verify(export3(events)))).toContain('no rate: ');
  });

  it('the replays fold of the events is what core folds, and nothing of a report reaches a count', () => {
    const withRun = statedMeasures(matched(20, run()), now);
    expect(withRun.kinds).toEqual(statedMeasures(matched(20), now).kinds);
    expect(Object.keys(foldAll(matched(20, run())).replays)).toEqual([replayKey('linkedin', 'dm', TH)]);
  });
});
