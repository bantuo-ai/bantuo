import { describe, expect, it } from 'vitest';
import { EVENTS, VOCABULARY_VERSION, vocabularyVersionOf } from '../src/events.ts';
import { applyEvent, emptyState, foldAll, FoldError, FOLD_NAMES, touchedKeys, viewOf, type FoldState } from '../src/folds/index.ts';
import { checkRate, groupManifestOf, measures, noiseFloorOf, noiseFloorReading, NOISE_FLOOR_MIN_ITEMS } from '../src/folds/measures.ts';
import { hashCanonical } from '../src/hash.ts';
import { idem } from '../src/idempotency.ts';
import { lintPayloadSchema, lintVocabulary } from '../src/payload-lint.ts';
import { EventRejected, validateEvent, type EventRecord } from '../src/record.ts';
import {
  NOISE_FLOOR_MAX_AGE_MS, NOISE_FLOOR_SOURCE, REPLAY_AT_MAX_AGE_MS, REPLAY_ITEMS_MAX, REPLAY_MIN_INTERVAL_MS, REPLAY_REJECT_CODES, REPLAY_RUNS_KEPT, ReplayPreflight, ReplayReport, ReplaysPost, ReplaysPreflightPost,
  replayAgreementPct, replayArithmeticProblem, replayKey, replayNextAllowedAt, replayPreflightAnswer, replayRefusal, type ReplayCounts,
} from '../src/replay.ts';
import { MANIFEST, MANIFEST_HASH, PERSON, SEAT, t3Story, TUPLE, TUPLE_HASH } from './fixtures.ts';
import { at, chain, day, DM_REPLY, ev, head, NO_REPLY, REPLIED, silent, vouched, weekTurn } from './p5-fixtures.ts';

/** A rate's counts with nothing left unscored (D2, 12/5): `drawn` is the scored checks. */
const rc = (matches: number, misses: number) => ({ matches, misses, drawn: matches + misses, unscored: 0 });

// T4 P5, piece I: the `replay.run` payload, its fold, `noiseFloorOf`, and the R2 invariant:
// `checkRate` CAN return a rate once a floor exists and 20 silent checks are scored, and
// still cannot otherwise. Every id, hash and number here is made up.

const RUN = '9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c01';
const RUN_2 = '9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c02';
const RUN_3 = '9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c03';
const OTHER_TUPLE = 'ab'.repeat(32);
/** A run's counts. 12/5 (R3): `started` is `items + incomplete + flagged` unless a test says otherwise. */
const counts = (over: Partial<ReplayCounts> = {}): ReplayCounts => {
  const c = { items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, incomplete: 0, flagged: 0, oneSided: 0, ...over };
  return { ...c, started: over.started ?? (c.items as number) + (c.incomplete as number) + (c.flagged as number) };
};
const COUNT_KEYS = ['items', 'agreeAB', 'agreePersonA', 'agreePersonB', 'personReplied', 'started', 'incomplete', 'flagged', 'oneSided'] as const;
const payload = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  runId: RUN, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TUPLE_HASH,
  ...counts(Object.fromEntries(COUNT_KEYS.filter((k) => k in over).map((k) => [k, over[k]])) as Partial<ReplayCounts>), at: at(30), seatId: SEAT,
  ...Object.fromEntries(Object.entries(over).filter(([k]) => !(COUNT_KEYS as readonly string[]).includes(k))),
});
const run = (over: Record<string, unknown> = {}, more: Partial<EventRecord> = {}, t = at(31)): EventRecord => {
  const pl = payload(over);
  return { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: t, idempotency_key: idem.replay(String(pl['runId'])), payload: pl, content_hash: null, ...more };
};
const fold = (recs: EventRecord[]) => foldAll(chain(recs));
const GROUP = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, manifestHash: MANIFEST_HASH };
/** The report as the edge posts it: the TUPLE itself, no hash and no seat. */
const report = () => { const { seatId: _s, tupleHash: _t, ...r } = payload(); return { ...r, tuple: TUPLE }; };
/** 6 days and 1 minute, in the fixtures' minutes: the least time after which the next run of a group is taken. */
const WEEK = 6 * day + 1;
const NOW = at(40);

describe('replay.run: a reserved name gets its payload; no name is added', () => {
  it('the vocabulary version stays 2, a log with a replay.run is still a version-1 log, and the payload lints clean (no free string)', () => {
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect(vocabularyVersionOf(['replay.run', 'item.observed'])).toBe(1);
    expect(EVENTS['replay.run']).toMatchObject({ group: 'replays', actors: ['seat'], content: 'none' });
    expect(lintPayloadSchema(EVENTS['replay.run'].payload)).toEqual([]);
    expect(lintVocabulary()).toEqual([]);
  });

  it('validates the payload as written, and refuses: an unknown key, a content part, an actor other than a seat', () => {
    expect(validateEvent(run()).payload).toEqual(payload());
    expect(() => validateEvent(run({ note: 'free text' }))).toThrow(EventRejected);
    expect(() => validateEvent(run({ sample: 'some words of a message' }))).toThrow(/unrecognised key/);
    expect(() => validateEvent(run({}, { content_hash: 'cd'.repeat(32) as never }))).toThrow(EventRejected);
    expect(() => validateEvent(run({}, { actor_kind: 'plane', actor_id: 'plane:x' }))).toThrow(EventRejected);
    expect(() => validateEvent(run({}, { actor_kind: 'person', actor_id: PERSON }))).toThrow(EventRejected);
  });

  it('GUARD: refuses a kind other than dm, more than 40 items, no items, counts that do not add up, a tuple that is not a hash, the old two-hash shape, a time with a fraction', () => {
    for (const over of [
      { kind: 'invite' }, { items: REPLAY_ITEMS_MAX + 1 }, { items: 0, agreeAB: 0, agreePersonA: 0, agreePersonB: 0, personReplied: 0 },
      { agreeAB: 21 }, { agreePersonA: 21 }, { agreePersonB: 21 }, { personReplied: 21 }, { agreeAB: -1 }, { agreeAB: 1.5 },
      // A and B agreed on 19 of 20 turns, so they can differ on the person by at most 1.
      { agreeAB: 19, agreePersonA: 10, agreePersonB: 12 },
      { tupleHash: 'claude-sonnet' }, { tupleHashA: TUPLE_HASH, tupleHashB: TUPLE_HASH }, { tuple: TUPLE }, { at: '2026-12-07T09:30:00.250Z' }, { channel: 'fax' },
    ]) expect(() => validateEvent(run(over)), JSON.stringify(over)).toThrow(EventRejected);
    expect(validateEvent(run({ items: REPLAY_ITEMS_MAX, agreeAB: 40, agreePersonA: 40, agreePersonB: 40, personReplied: 40 })).type).toBe('replay.run');
  });

  it('every event written before it folds as it did: the T3 story folds to nothing in `replays`, and names no replay row', () => {
    expect(fold(t3Story()).replays).toEqual({});
    expect(FOLD_NAMES.at(-4)).toBe('replays'); // then receipts, restores (vocabulary 4) and killSwitches (6)
    for (const rec of t3Story()) expect(touchedKeys(rec.payload).replays).toEqual([]);
  });
});

describe('the arithmetic of a run', () => {
  it('names what does not add up, and passes what does', () => {
    expect(replayArithmeticProblem(counts())).toBeNull();
    expect(replayArithmeticProblem(counts({ items: 0 }))).toBe('no-items');
    expect(replayArithmeticProblem(counts({ agreeAB: 21 }))).toBe('agreeAB');
    expect(replayArithmeticProblem(counts({ agreePersonA: 21 }))).toBe('agreePersonA');
    expect(replayArithmeticProblem(counts({ agreePersonB: 21 }))).toBe('agreePersonB');
    expect(replayArithmeticProblem(counts({ personReplied: 21 }))).toBe('personReplied');
    expect(replayArithmeticProblem(counts({ agreeAB: 20, agreePersonA: 12, agreePersonB: 13 }))).toBe('runs-apart');
    expect(replayArithmeticProblem(counts({ agreeAB: 14, agreePersonA: 6, agreePersonB: 12 }))).toBeNull();
    for (const bad of [NaN, -1, 1.5, '3', null, undefined, Infinity]) expect(replayArithmeticProblem(counts({ agreeAB: bad as never }))).toBe('not-counts');
    expect(replayArithmeticProblem(null as never)).toBe('not-counts');
    expect(replayAgreementPct({ items: 20, agreeAB: 14 })).toBe(70);
  });

  it('the wire report is strict on shape and loose on numbers, so the ledger can name what is wrong', () => {
    expect(ReplayReport.safeParse(report()).success).toBe(true);
    expect(ReplaysPost.safeParse({ replay: report() }).success).toBe(true);
    expect(ReplayReport.safeParse({ ...report(), items: 500, agreeAB: 900 }).success).toBe(true);
    expect(ReplayReport.safeParse({ ...report(), text: 'words' }).success).toBe(false);
    expect(ReplayReport.safeParse({ ...report(), seatId: SEAT }).success).toBe(false);
    expect(ReplayReport.safeParse({ ...report(), at: '2026-12-07T09:30:00.5Z' }).success).toBe(false);
    expect(ReplayReport.safeParse({ ...report(), items: -1 }).success).toBe(false);
    expect(ReplaysPost.safeParse({ replay: report(), items: [] }).success).toBe(false);
  });

  it('the wire report carries the TUPLE itself, strictly: a hash in its place, a second tuple or a tuple with an unknown key is not a report', () => {
    expect(ReplayReport.parse(report()).tuple).toEqual(TUPLE);
    expect(ReplayReport.safeParse({ ...report(), tuple: TUPLE_HASH }).success).toBe(false);
    expect(ReplayReport.safeParse({ ...report(), tupleHashA: TUPLE_HASH, tupleHashB: TUPLE_HASH }).success).toBe(false);
    expect(ReplayReport.safeParse({ ...report(), tupleB: TUPLE }).success).toBe(false);
    expect(ReplayReport.safeParse({ ...report(), tuple: { ...TUPLE, note: 'words' } }).success).toBe(false);
    const { tuple: _t, ...none } = report();
    expect(ReplayReport.safeParse(none).success).toBe(false);
    expect(ReplaysPreflightPost.safeParse({ replay: { channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tuple: TUPLE } }).success).toBe(true);
    expect(ReplayPreflight.safeParse({ channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tuple: TUPLE, items: 20 }).success).toBe(false);
  });

  const ctx = { now: at(31), manifestListed: true, manifest: MANIFEST, tupleRuledRecently: true, lastAcceptedAt: null as string | null, knownItems: 40 };

  it('GUARD: replayRefusal: each refusal by its code, in order; null for a good report', () => {
    const r = (over: Record<string, unknown>, c: Partial<typeof ctx> = {}) => replayRefusal(ReplayReport.parse({ ...report(), ...over }), { ...ctx, ...c });
    expect(r({})).toBeNull();
    expect(r({ kind: 'invite' })).toBe('REPLAY_KIND_NOT_ALLOWED');
    expect(r({}, { manifestListed: false })).toBe('MANIFEST_NOT_LISTED');
    expect(r({}, { manifest: null as never })).toBe('UNKNOWN_MANIFEST');
    expect(r({ channel: 'email' })).toBe('KIND_NOT_IN_MANIFEST');
    expect(r({}, { manifest: { ...MANIFEST, kinds: MANIFEST.kinds.filter((k) => k.kind !== 'dm') } })).toBe('KIND_NOT_IN_MANIFEST');
    // M1: the tuple's extractor is the registered manifest's own.
    expect(r({ tuple: { ...TUPLE, extractorVersion: '9.9.9' } })).toBe('REPLAY_TUPLE_NOT_MANIFESTS');
    expect(r({ items: 41, agreeAB: 41, agreePersonA: 41, agreePersonB: 41, personReplied: 41 })).toBe('REPLAY_ITEMS_OVER_CAP');
    expect(r({ agreeAB: 21 })).toBe('REPLAY_COUNTS_DO_NOT_ADD_UP');
    expect(r({ items: 0, agreeAB: 0, agreePersonA: 0, agreePersonB: 0, personReplied: 0 })).toBe('REPLAY_COUNTS_DO_NOT_ADD_UP');
    // M1: no more turns than the ledger knows items of the kind.
    expect(r({}, { knownItems: 19 })).toBe('REPLAY_ITEMS_OVER_KNOWN');
    expect(r({}, { knownItems: 20 })).toBeNull();
    expect(r({}, { knownItems: NaN })).toBe('REPLAY_ITEMS_OVER_KNOWN');
    expect(r({ at: at(31 + 6) })).toBe('REPLAY_IN_FUTURE');
    expect(r({ at: at(31 + 4) })).toBeNull();
    // M1: not older than 30 days.
    expect(REPLAY_AT_MAX_AGE_MS).toBe(30 * 86_400_000);
    expect(r({ at: at(31 - 30 * day - 1) })).toBe('REPLAY_TOO_OLD');
    expect(r({ at: at(31 - 30 * day) })).toBeNull();
    // M1: a ruling of the kind under this tuple in the last 30 days.
    expect(r({}, { tupleRuledRecently: false })).toBe('REPLAY_TUPLE_NOT_RULED');
    // M1: one run in 6 days, by the ledger's clock.
    expect(REPLAY_MIN_INTERVAL_MS).toBe(6 * 86_400_000);
    expect(r({}, { lastAcceptedAt: at(31 - 6 * day + 1) })).toBe('REPLAY_TOO_SOON');
    expect(r({}, { lastAcceptedAt: at(31 - 6 * day) })).toBeNull();
    expect(r({}, { lastAcceptedAt: 'not a time' })).toBe('REPLAY_TOO_SOON');
    expect([...REPLAY_REJECT_CODES]).not.toContain('REPLAY_TUPLES_DIFFER');
  });

  it('GUARD (M5): the preflight answers what a report would be told, before any count exists, with when the interval ends and how many turns fit', () => {
    const q = { channel: 'linkedin' as const, kind: 'dm', manifestHash: MANIFEST_HASH, tuple: TUPLE };
    const a = (over: Partial<typeof q> = {}, c: Partial<typeof ctx> = {}) => replayPreflightAnswer({ ...q, ...over }, { ...ctx, ...c });
    expect(a()).toEqual({ accepted: true, maxItems: 40 });
    expect(a({}, { knownItems: 23 })).toEqual({ accepted: true, maxItems: 23 });
    expect(a({}, { knownItems: 0 })).toEqual({ accepted: false, reason: 'REPLAY_ITEMS_OVER_KNOWN' });
    expect(a({ kind: 'invite' })).toEqual({ accepted: false, reason: 'REPLAY_KIND_NOT_ALLOWED' });
    expect(a({}, { manifestListed: false })).toEqual({ accepted: false, reason: 'MANIFEST_NOT_LISTED' });
    expect(a({}, { manifest: null as never })).toEqual({ accepted: false, reason: 'UNKNOWN_MANIFEST' });
    expect(a({ tuple: { ...TUPLE, extractorVersion: '9.9.9' } })).toEqual({ accepted: false, reason: 'REPLAY_TUPLE_NOT_MANIFESTS' });
    expect(a({}, { tupleRuledRecently: false })).toEqual({ accepted: false, reason: 'REPLAY_TUPLE_NOT_RULED' });
    const last = at(31 - day);
    expect(a({}, { lastAcceptedAt: last })).toEqual({ accepted: false, reason: 'REPLAY_TOO_SOON', nextAllowedAt: replayNextAllowedAt(last) });
    expect(Date.parse(replayNextAllowedAt(last)!) - Date.parse(last)).toBe(REPLAY_MIN_INTERVAL_MS);
    expect(replayNextAllowedAt('never')).toBeNull();
  });
});

describe('the replays fold', () => {
  const key = replayKey('linkedin', 'dm', TUPLE_HASH);

  const runRow = (over: Record<string, unknown> = {}) => ({
    runId: RUN, manifestHash: MANIFEST_HASH, items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(30), recordedAt: at(31), seatId: SEAT, seq: head().length + 1, ...over,
  });

  it('a run makes its group\'s row; a later run of the group is ADDED to it (every run that can still be a floor is kept); a run of another tuple is another row', () => {
    const one = fold([...head(), run()]);
    expect(one.replays[key]).toEqual({ key, channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, runs: [runRow()], count: 1, lastSeq: head().length + 1 });
    const two = fold([...head(), run(), run({ runId: RUN_2, agreeAB: 18, at: at(30 + WEEK) }, {}, at(31 + WEEK)), run({ runId: RUN_3, tupleHash: OTHER_TUPLE, at: at(30 + WEEK) }, {}, at(31 + WEEK))]);
    expect(two.replays[key]).toMatchObject({ count: 2, runs: [runRow(), runRow({ runId: RUN_2, agreeAB: 18, at: at(30 + WEEK), recordedAt: at(31 + WEEK), seq: head().length + 2 })] });
    expect(Object.keys(two.replays).sort()).toEqual([key, replayKey('linkedin', 'dm', OTHER_TUPLE)].sort());
    // Nothing else moved: no item, ruling, verdict, card, check or outcome comes from a replay.
    const base = fold(head());
    for (const f of FOLD_NAMES) if (f !== 'replays') expect(hashCanonical(two[f]), f).toBe(hashCanonical(base[f]));
  });

  it('a run more than 90 days before a later run\'s event is dropped from the row (it can never be a floor again); the count keeps it', () => {
    const far = 91 * day;
    const s = fold([...head(), run(), run({ runId: RUN_2, at: at(30 + far) }, {}, at(31 + far))]);
    expect(s.replays[key]!.runs.map((r) => r.runId)).toEqual([RUN_2]);
    expect(s.replays[key]!.count).toBe(2);
    expect(NOISE_FLOOR_MAX_AGE_MS).toBe(90 * 86_400_000);
    expect(REPLAY_RUNS_KEPT).toBeGreaterThanOrEqual(Math.ceil(NOISE_FLOOR_MAX_AGE_MS / REPLAY_MIN_INTERVAL_MS) + 1);
  });

  it('GUARD (M1): the reducer refuses a second run of the group inside 6 days of the last one, by the EVENTS\' times; on the 6th day it is taken; another tuple is not held back', () => {
    const second = (minutes: number, over: Record<string, unknown> = {}) => fold([...head(), run(), run({ runId: RUN_2, at: at(30 + minutes), ...over }, {}, at(31 + minutes))]);
    expect(() => second(1)).toThrow(/REPLAY_TOO_SOON/);
    expect(() => second(6 * day - 1)).toThrow(/REPLAY_TOO_SOON/);
    expect(second(6 * day).replays[key]!.count).toBe(2);
    expect(second(1, { tupleHash: OTHER_TUPLE }).replays[key]!.count).toBe(1);
    // The run's own (edge) time does not move the interval: a backdated report is still too soon.
    expect(() => fold([...head(), run(), run({ runId: RUN_2, at: at(30 - 20 * day) }, {}, at(31 + day))])).toThrow(/REPLAY_TOO_SOON/);
  });

  it('touchedKeys and viewOf name exactly the group\'s row, so the ledger loads what the reducer reads', () => {
    expect(touchedKeys(payload()).replays).toEqual([key]);
    const s = fold([...head(), run()]);
    const next = chain([...head(), run(), run({ runId: RUN_2, at: at(30 + WEEK) }, {}, at(31 + WEEK))]).at(-1)!;
    expect(viewOf(s, next).replays).toEqual({ [key]: s.replays[key] });
    expect(applyEvent(viewOf(s, next), next).replays[key]).toMatchObject({ count: 2 });
    // No other payload names a replay row: a ruling carries a tuple hash and no run id.
    expect(touchedKeys({ channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH }).replays).toEqual([]);
  });

  it('GUARD: the reducer refuses a run written by another seat, under a key that does not name it, dated after its own event past the slack, or more than 30 days before it', () => {
    // 12/4 (V11): the state holds the seat that writes the run (a run from a seat the log never created is refused first).
    const withSeat = foldAll(chain([ev.seat()]));
    const apply = (rec: EventRecord) => applyEvent(withSeat, chain([ev.seat(), rec])[1]!);
    expect(apply(run()).replays[key]).toBeDefined();
    expect(() => apply(run({ seatId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c99' }))).toThrow(FoldError);
    expect(() => apply(run({}, { idempotency_key: 'replay:another' }))).toThrow(/does not name its run/);
    expect(() => apply(run({ at: at(31 + 6) }))).toThrow(/REPLAY_IN_FUTURE/);
    expect(apply(run({ at: at(31 + 4) })).replays).not.toEqual({});
    expect(() => apply(run({ at: at(31 - 30 * day - 1) }))).toThrow(/REPLAY_TOO_OLD/);
    expect(apply(run({ at: at(31 - 30 * day) })).replays).not.toEqual({});
  });
});

describe('noiseFloorOf, and the R2 invariant with it', () => {
  /** A log with `m` silent matches and `x` silent misses (each answered "this is how I decide") of kind dm under TUPLE_HASH. */
  const scored = (m: number, x: number): EventRecord[] => {
    const recs: EventRecord[] = [...head()];
    for (let n = 1; n <= m + x; n++) {
      recs.push(...silent(n, DM_REPLY));
      if (n <= m) recs.push(ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n)));
      else recs.push(ev.outcome(n, 'no-reply', 'thread', NO_REPLY, at(4 * day + 3 * n)), ev.cardOpened(n, 'dm', { ask: 'deliberate' }, at(4 * day + 3 * n + 1)), ev.reread(n, 'rule-wrong', at(4 * day + 3 * n + 2)));
    }
    // 12/4 (V1): the week turns, so the checks of epoch 1 count; the rate is read on day 8.
    // Third round (R1): told one epoch later (`vouched`): epoch 1's checks are in no rate.
    return vouched([...recs, ...weekTurn()]);
  };
  const late = (over: Record<string, unknown> = {}) => run({ at: at(5 * day), ...over }, {}, at(5 * day + 1));
  const rateOf = (state: FoldState) => {
    const k = measures(state, { now: at(8 * day) }).find((g) => g.kind === 'dm')!;
    return { k, rate: checkRate(rc(k.silent.matches, k.silent.misses), noiseFloorOf(state, k, at(8 * day))) };
  };
  const FLOOR = { items: 20, agreeAB: 14, agreementPct: 70, at: at(30), recordedAt: at(31), source: NOISE_FLOOR_SOURCE, runs: 1, largestRun: 20, runsUnderCurrentManifest: 1, pooled: [{ recordedAt: at(31), items: 20, agreeAB: 14 }] };
  const three = () => fold([
    ...head(), run({ agreeAB: 18 }),
    run({ runId: RUN_2, items: 30, agreeAB: 18, agreePersonA: 20, agreePersonB: 21, personReplied: 22, at: at(30 + WEEK) }, {}, at(31 + WEEK)),
    run({ runId: RUN_3, agreeAB: 19, at: at(30 + 2 * WEEK) }, {}, at(31 + 2 * WEEK)),
  ]);

  it('null without a run; for exactly that channel, kind and tuple; with what a page must print (the run\'s time, its turns, the constant source)', () => {
    expect(noiseFloorOf(fold(head()), GROUP, NOW)).toBeNull();
    const s = fold([...head(), run()]);
    expect(noiseFloorOf(s, GROUP, NOW)).toEqual(FLOOR);
    expect(NOISE_FLOOR_SOURCE).toBe('edge-reported');
    expect(noiseFloorOf(s, { ...GROUP, tupleHash: OTHER_TUPLE }, NOW)).toBeNull();
    expect(noiseFloorOf(s, { ...GROUP, kind: 'invite' }, NOW)).toBeNull();
    expect(noiseFloorOf(s, { ...GROUP, channel: 'email' }, NOW)).toBeNull();
    expect(noiseFloorOf(s, { ...GROUP, tupleHash: 'toString' }, NOW)).toBeNull();
  });

  it('GUARD (M1; as changed after the review of F5, 12/5): the floor is every run of the 90 days POOLED, not the newest and not the lowest: a later, luckier run moves it by its share only', () => {
    const s = three();
    // 18 of 20, then 18 of 30, then 19 of 20: 55 of 70, dated as the newest run.
    expect(noiseFloorOf(s, GROUP, at(3 * WEEK))).toEqual({ items: 70, agreeAB: 55, agreementPct: (100 * 55) / 70, at: at(30 + 2 * WEEK), recordedAt: at(31 + 2 * WEEK), source: NOISE_FLOOR_SOURCE, runs: 3, largestRun: 30, runsUnderCurrentManifest: 3,
      pooled: [{ recordedAt: at(31), items: 20, agreeAB: 18 }, { recordedAt: at(31 + WEEK), items: 30, agreeAB: 18 }, { recordedAt: at(31 + 2 * WEEK), items: 20, agreeAB: 19 }] });
    const equal = fold([...head(), run(), run({ runId: RUN_2, at: at(30 + WEEK) }, {}, at(31 + WEEK))]);
    expect(noiseFloorOf(equal, GROUP, at(3 * WEEK))).toMatchObject({ agreementPct: 70, agreeAB: 28, items: 40, at: at(30 + WEEK), runs: 2 });
  });

  it('GUARD (M1): a run older than 90 days at `now` is no floor; a run dated after `now` is not weighed either', () => {
    const s = three();
    const ninety = 90 * day;
    // At 90 days after the second run was RECORDED (R8, 12/5: the ledger's time) it still counts (37 of 50, with the third); a minute later it is gone and the floor is the last run's.
    expect(noiseFloorOf(s, GROUP, at(31 + WEEK + ninety))).toMatchObject({ agreeAB: 37, items: 50, agreementPct: 74, runs: 2 });
    expect(noiseFloorOf(s, GROUP, at(31 + WEEK + ninety + 1))).toMatchObject({ agreementPct: 95, runs: 1 });
    expect(noiseFloorOf(s, GROUP, at(31 + 2 * WEEK + ninety + 1))).toBeNull();
    // 12/4 (V12): read at a time BEFORE a later run was made, there is no floor at all. (It used to be the first run's 90%: a `now` set before the log's end hid the lower run.)
    expect(noiseFloorOf(s, GROUP, at(40))).toBeNull();
    expect(noiseFloorOf(s, GROUP, at(31 + 2 * WEEK - 1))).toBeNull();
    expect(noiseFloorOf(s, GROUP, at(31 + 2 * WEEK))).toMatchObject({ agreeAB: 55, items: 70, runs: 3 });
  });

  it('GUARD (R2, 12/5): the floor is pooled over ALL of the group\'s runs whatever their manifest, and only when one of them ran under the current manifest', () => {
    const OTHER_MANIFEST = 'cd'.repeat(32);
    const s = fold([...head(), run(), run({ runId: RUN_2, agreeAB: 4, agreePersonA: 12, agreePersonB: 12, manifestHash: OTHER_MANIFEST, at: at(30 + WEEK) }, {}, at(31 + WEEK))]);
    // 14 of 20 under the current manifest, 4 of 20 under another: 18 of 40 for either manifest (before 12/5: 70% for the first).
    expect(noiseFloorOf(s, GROUP, at(3 * WEEK))).toMatchObject({ agreementPct: 45, agreeAB: 18, items: 40, runs: 2, runsUnderCurrentManifest: 1 });
    expect(noiseFloorOf(s, { ...GROUP, manifestHash: OTHER_MANIFEST }, at(3 * WEEK))).toMatchObject({ agreementPct: 45, runs: 2, runsUnderCurrentManifest: 1 });
    // No run under the current manifest: no floor, and the reason is worded so.
    expect(noiseFloorOf(s, { ...GROUP, manifestHash: 'ef'.repeat(32) }, at(3 * WEEK))).toBeNull();
    expect(noiseFloorReading(s, { ...GROUP, manifestHash: 'ef'.repeat(32) }, at(3 * WEEK))).toEqual({ floor: null, why: 'no-run-under-current-manifest' });
  });

  it('without a manifest given, the group\'s current manifest is the one of its most recent ruling\'s item; no ruling of the group, no floor', () => {
    const { manifestHash: _m, ...bare } = GROUP;
    const ruled = fold([...scored(1, 0), late()]);
    expect(groupManifestOf(ruled, bare)).toBe(MANIFEST_HASH);
    expect(noiseFloorOf(ruled, bare, at(8 * day))).toMatchObject({ agreementPct: 70 });
    const unruled = fold([...head(), run()]);
    expect(groupManifestOf(unruled, bare)).toBeNull();
    expect(noiseFloorOf(unruled, bare, NOW)).toBeNull();
    expect(groupManifestOf(ruled, { ...bare, tupleHash: OTHER_TUPLE })).toBeNull();
    expect(groupManifestOf({}, bare)).toBeNull();
    expect(groupManifestOf({ rulings: null, items: 7 } as never, bare)).toBeNull();
  });

  it('GUARD (L9): never throws and fails closed: a null, malformed or foreign row, a run that is not a run, a `now` that is no time, a state that is no state', () => {
    const s = fold([...head(), run()]);
    const key = replayKey('linkedin', 'dm', TUPLE_HASH);
    const row = s.replays[key]!;
    const bent = (r: unknown) => ({ replays: { [key]: r } }) as never;
    const bentRun = (over: Record<string, unknown>) => bent({ ...row, runs: [{ ...row.runs[0]!, ...over }] });
    expect(noiseFloorOf(bent(row), GROUP, NOW)).toEqual(FLOOR);
    for (const r of [null, undefined, 7, 'row', [], { ...row, runs: null }, { ...row, runs: 'none' }, { ...row, runs: [null] }, { ...row, runs: [7] }, { ...row, tupleHash: OTHER_TUPLE }, { ...row, kind: 'invite' }, { ...row, channel: 'email' }]) {
      expect(() => noiseFloorOf(bent(r), GROUP, NOW), JSON.stringify(r)).not.toThrow();
      expect(noiseFloorOf(bent(r), GROUP, NOW), JSON.stringify(r)).toBeNull();
    }
    for (const over of [{ agreeAB: 25 }, { items: 0 }, { agreeAB: NaN }, { items: '20' }, { at: 'yesterday' }, { at: 7 }, { manifestHash: null }]) expect(noiseFloorOf(bentRun(over), GROUP, NOW), JSON.stringify(over)).toBeNull();
    // One malformed run beside a good one: the whole row is not trusted.
    expect(noiseFloorOf(bent({ ...row, runs: [row.runs[0], { ...row.runs[0]!, agreeAB: 99 }] }), GROUP, NOW)).toBeNull();
    for (const now of ['never', '', undefined, null, 7, '2026-13-45T00:00:00Z']) expect(noiseFloorOf(s, GROUP, now as never), String(now)).toBeNull();
    for (const state of [null, undefined, 7, {}, { replays: undefined }, { replays: null }, { replays: 'x' }]) {
      expect(() => noiseFloorOf(state as never, GROUP, NOW)).not.toThrow();
      expect(noiseFloorOf(state as never, GROUP, NOW)).toBeNull();
    }
    expect(noiseFloorOf(s, null as never, NOW)).toBeNull();
  });

  it('GUARD (R2): with 20 scored silent checks and NO replay.run in the log there is no rate', () => {
    const { k, rate } = rateOf(fold(scored(19, 1)));
    expect([k.silent.matches, k.silent.misses]).toEqual([19, 1]);
    expect(rate).toEqual({ shown: false, reason: 'no-noise-floor', scored: 20, needed: 20 });
    expect(rate).not.toHaveProperty('ratePct');
  });

  it('GUARD (R2): a run of 19 items is not a floor; a run under another tuple is not this tuple\'s floor', () => {
    expect(NOISE_FLOOR_MIN_ITEMS).toBe(20);
    // Review of F5 (12/5): a run of 19 turns is not even an event (`replayArithmeticProblem`: `too-few-items`), so no log holds one.
    expect(() => fold([...scored(19, 1), late({ items: 19, agreeAB: 13, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 19 })])).toThrow(/BAD_PAYLOAD/);
    // And a floor of 19 turns handed to `checkRate` is no floor.
    expect(checkRate(rc(19, 1), { items: 19, agreeAB: 13, agreementPct: (100 * 13) / 19 })).toMatchObject({ shown: false, reason: 'no-noise-floor' });
    const other = rateOf(fold([...scored(19, 1), late({ tupleHash: OTHER_TUPLE })]));
    expect(other.rate).toMatchObject({ shown: false, reason: 'no-noise-floor' });
  });

  it('GUARD (R2): with a floor and only 19 scored checks there is no rate', () => {
    const { rate } = rateOf(fold([...scored(18, 1), late()]));
    expect(rate).toEqual({ shown: false, reason: 'too-few-checks', scored: 19, needed: 20 });
  });

  it('with a floor over 20 items AND 20 scored silent checks, checkRate CAN return a rate, beside the noise figure', () => {
    const { rate } = rateOf(fold([...scored(19, 1), late()]));
    expect(rate).toMatchObject({ shown: true, ratePct: 95, noisePct: 70, matches: 19, scored: 20, floorAgreeAB: 14, floorItems: 20, standing: 'above-floor' });
  });

  it('D1 (12/5): a rate inside the margin is shown with its counts and called "not distinguishable"; it is never called above the floor', () => {
    const { rate } = rateOf(fold([...scored(15, 5), late()]));
    expect(rate).toMatchObject({ shown: true, ratePct: 75, noisePct: 70, standing: 'not-distinguishable' });
  });

  it('a replay changes no count of `measures`: it is not a check and not an approval', () => {
    const without = measures(fold(scored(19, 1)), { now: at(6 * day) });
    const withRun = measures(fold([...scored(19, 1), late()]), { now: at(6 * day) });
    expect(withRun).toEqual(without);
  });
});
