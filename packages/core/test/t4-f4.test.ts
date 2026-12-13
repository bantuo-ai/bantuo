import { describe, expect, it } from 'vitest';
import { EVENT_TIME_SLACK_MS, OLD_LOG_BACK_STEP_MAX_MS, timeGoesBack, verifyChain } from '../src/chain.ts';
import { EVENTS, EVENT_TYPES } from '../src/events.ts';
import { applyEvent, emptyState, eventOrderProblem, FIRST_EPOCH_KEY, foldAll, seatProblem, SEAT_EVENT_SCOPE, touchedKeys, viewOf, type FoldState } from '../src/folds/index.ts';
import { checkRate, epochCounts, epochKindKey, epochTaint, measures, noiseFloorOf, rateCounts } from '../src/folds/measures.ts';
import { itemIdOf, UUID } from '../src/ids.ts';
import { idem } from '../src/idempotency.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { EPOCHS_MAX, epochMayCloseAt, epochOverdueAt, seedHash } from '../src/sampler.ts';
import { replayKey } from '../src/replay.ts';
import { MANIFEST_HASH, PERSON, SEAT, TUPLE_HASH } from './fixtures.ts';
import {
  at, chain, chainAsGiven, day, DM_REPLY, DM_SKIP, ev, head, itemOf, NO_REPLY, REPLIED, ridOf, SEED, SEED_2, seedOf, shown, silent, vouched, weekTurn,
} from './p5-fixtures.ts';

/**
 * The second look of 12/4, batch F4 ("the verifier must not take the ledger's word"): what
 * core gained. Every test marked GUARD was run with its guard taken out on purpose and seen
 * to fail (the list is in the PR).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
/** Every event applied in the order given, on the whole state: what the reducer says of one event, whatever `foldAll` says of the log. */
const applyAll = (recs: readonly EventRecord[]): FoldState => {
  let s = emptyState();
  for (const e of chainAsGiven(recs)) s = applyEvent(s, e);
  return s;
};

describe('V3: an event is never dated before the event before it', () => {
  it('the slack is 0: one microsecond back is back; the same time is not', () => {
    expect(EVENT_TIME_SLACK_MS).toBe(0);
    expect(timeGoesBack('2026-12-07T09:00:00Z', '2026-12-07T09:00:00Z')).toBe(false);
    expect(timeGoesBack('2026-12-07T09:00:00Z', '2026-12-07T09:00:00.000000Z')).toBe(false);
    expect(timeGoesBack('2026-12-07T09:00:00.000001Z', '2026-12-07T09:00:00Z')).toBe(true);
    expect(timeGoesBack('2026-12-07T09:00:00Z', '2026-12-07T09:00:00.001Z')).toBe(false);
    // Fail closed: a time that is not a timestamp goes back.
    expect(timeGoesBack('2026-12-07T09:00:00Z', 'tomorrow')).toBe(true);
    expect(timeGoesBack('yesterday', '2026-12-07T09:00:00Z')).toBe(true);
  });

  it('GUARD: foldAll refuses a log whose times go back, at the event, though every reducer would take it', () => {
    // An outcome back-dated to before the events around it: each reducer accepts it (the reducers see one event at a time).
    const recs = [...head(), ...shown(1, DM_REPLY), ev.acted(1, 'replied', 'reply', true, at(61)), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
    expect(() => applyAll(recs)).not.toThrow();
    let err: unknown;
    try { foldAll(chainAsGiven(recs)); } catch (e) { err = e; }
    expect(String(err)).toMatch(/seq \d+: the event's time .* is before the time of the event before it/);
    expect((err as { seq: number }).seq).toBe(recs.length);
    // In order, it folds.
    expect(() => fold(recs)).not.toThrow();
  });

  it('GUARD: verifyChain fails the same log at the same event with `time-goes-back`, though every hash is right', () => {
    const recs = [...head(), ...shown(1, DM_REPLY), ev.acted(1, 'replied', 'reply', true, at(61)), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
    const events = chainAsGiven(recs);
    expect(verifyChain(PERSON, events)).toEqual({ ok: false, seq: events.at(-1)!.seq, reason: 'time-goes-back' });
    expect(verifyChain(PERSON, chain(recs))).toMatchObject({ ok: true, count: recs.length });
    // Events of one time are in order.
    expect(verifyChain(PERSON, chainAsGiven([ev.seat(), ev.epochOpened()]))).toMatchObject({ ok: true });
  });

  it('eventOrderProblem: null for the first event and for an event at or after the last', () => {
    const a = { type: 'seat.created', at: at(1), payload: {} };
    expect(eventOrderProblem(null, a)).toBeNull();
    expect(eventOrderProblem(a, { ...a, at: at(1) })).toBeNull();
    expect(eventOrderProblem(a, { ...a, at: at(2) })).toBeNull();
    expect(eventOrderProblem(a, { ...a, at: at(0) })).toBe('time-goes-back');
  });
});

describe('A7: the time rule holds from the log\'s first epoch on; before it a back-step is counted, not refused', () => {
  const back = (ms: number) => new Date(Date.parse(at(1)) - ms).toISOString();
  // A log from before the sampler: the second item is dated 3 ms before the first.
  const old = [ev.seat(), ev.type(DM_REPLY), ev.item(1, 'dm', at(1)), ev.item(2, 'dm', back(3)), ev.item(3, 'dm', at(1)), ev.item(4, 'dm', back(1))];

  it('GUARD: `foldAll` folds it, and `verifyChain` passes it and says how many back-steps and the largest', () => {
    const log = chainAsGiven(old);
    expect(() => foldAll(log)).not.toThrow();
    // Two steps, of 3 ms and 1 ms: the largest is said.
    expect(verifyChain(PERSON, log)).toMatchObject({ ok: true, backSteps: 2, largestBackStepMicros: 3000 });
    expect(verifyChain(PERSON, chainAsGiven(old.slice(0, 4)))).toMatchObject({ ok: true, backSteps: 1, largestBackStepMicros: 3000 });
  });

  it('R4 GUARD: before the first epoch a step of up to 5 seconds is a note; a larger one FAILS at that event (no honest out-of-order write explains it)', () => {
    expect(OLD_LOG_BACK_STEP_MAX_MS).toBe(5000);
    const stepped = (ms: number) => chainAsGiven([...old.slice(0, 3), ev.item(2, 'dm', back(ms))]);
    expect(verifyChain(PERSON, stepped(5000))).toMatchObject({ ok: true, backSteps: 1, largestBackStepMicros: 5_000_000 });
    expect(verifyChain(PERSON, stepped(5001))).toEqual({ ok: false, seq: 4, reason: 'time-goes-back' });
    // Items dated a day ahead before the sampler starts, and then the true time: refused.
    expect(verifyChain(PERSON, chainAsGiven([ev.seat(), ev.type(DM_REPLY), ev.item(1, 'dm', at(day)), ev.item(2, 'dm', at(1))]))).toEqual({ ok: false, seq: 4, reason: 'time-goes-back' });
    // A time that is not a time is not a small step.
    const bad = chainAsGiven(old.slice(0, 3)).concat(chainAsGiven([...old.slice(0, 3), { ...ev.item(2, 'dm'), at: 'soon' }]).slice(3));
    expect(verifyChain(PERSON, bad)).toMatchObject({ ok: false, seq: 4 });
  });

  it('GUARD: from the first `epoch.opened` on the same step is refused, by both, and the opening itself may not be dated back', () => {
    const after = chainAsGiven([...old.slice(0, 3), ev.epochOpened(1, SEED, 100, at(1)), ev.item(2, 'dm', back(3))]);
    expect(() => foldAll(after)).toThrow(/before the time of the event before it/);
    expect(verifyChain(PERSON, after)).toEqual({ ok: false, seq: 5, reason: 'time-goes-back' });
    const opening = chainAsGiven([...old.slice(0, 3), ev.epochOpened(1, SEED, 100, back(3))]);
    expect(() => foldAll(opening)).toThrow(/before the time of the event before it/);
    expect(verifyChain(PERSON, opening)).toEqual({ ok: false, seq: 4, reason: 'time-goes-back' });
    // A back-step before the epoch and none after: still a pass, still counted.
    const mixed = chainAsGiven([...old.slice(0, 4), ev.epochOpened(1, SEED, 100, at(1)), ev.item(3, 'dm', at(2))]);
    expect(() => foldAll(mixed)).not.toThrow();
    expect(verifyChain(PERSON, mixed)).toMatchObject({ ok: true, backSteps: 1 });
  });
});

describe('A2: an outcome for a check of an ABANDONED epoch never scores', () => {
  const abandon = (t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:sampler', content_hash: null, type: 'epoch.abandoned', at: t,
    idempotency_key: idem.epochAbandoned(1), payload: { epoch: 1, reason: 'seed-lost' } });
  const base = [ev.seat(), ev.type(DM_REPLY), ev.epochOpened(), ...silent(1, DM_REPLY)];

  it('GUARD: withheld, then written after the abandonment: the check stays left out (`epoch-abandoned`), and the outcome row scores nothing', () => {
    const s = fold([...base, abandon(at(day)), ev.outcome(1, 'replied', 'thread', REPLIED, at(day + 5))]);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'epoch-abandoned', scoredSeq: null });
    expect(s.outcomes[ridOf(1)]!.scored).toBeNull();
    const m = measures(s, { now: at(8 * day) });
    expect(m[0]!.silent).toMatchObject({ matches: 0, misses: 0, waitingForEpoch: 0, leftOutAbandoned: 1 });
    // The same outcome with no abandonment is a match once the epoch has closed: the abandonment is what took it away.
    const kept = fold(vouched([...base, ev.outcome(1, 'replied', 'thread', REPLIED, at(day + 5)), ev.epochClosed(), ev.epochOpened(2, SEED_2, 100, at(7 * day))]));
    expect(measures(kept, { now: at(8 * day) })[0]!.silent).toMatchObject({ matches: 1, leftOutAbandoned: 0 });
  });

  it('GUARD (last round): a check DRAWN in an abandoned epoch is a MISS in the rate, whatever its outcome was; it is in no match, miss, per-action row or draft measure', () => {
    // One that had already MATCHED (with a draft class), one with no outcome at all: both drawn in the epoch that is then abandoned.
    const s = fold([...base, ev.outcome(1, 'replied', 'thread', REPLIED, at(60), { draftClass: 'as-written', distancePct: 0 }), ...silent(2, DM_REPLY), abandon(at(day))]);
    const got = measures(s, { now: at(8 * day) })[0]!.silent;
    expect(got).toMatchObject({ matches: 0, misses: 0, leftOutAbandoned: 2, leftOutEpoch: 0, byAction: {} });
    expect(got.drafts).toEqual({ asWritten: 0, edited: 0, rewritten: 0, medianDistancePct: null });
    // D2 (12/5): the abandoned checks are drawn checks too: in the lower bound's denominator, and scored (as misses), not unscored.
    expect(rateCounts(got)).toEqual({ matches: 0, misses: 2, drawn: 2, unscored: 0 });
    // In a rate: 18 matches elsewhere and these 2 make 90%, not 100%.
    const floor = { items: 20, agreeAB: 14, agreementPct: 70 };
    expect(checkRate(rateCounts({ matches: 18, misses: 0, leftOutAbandoned: 2, abandonedOther: 0, lostToTiming: 0, drawnVouched: 18, unscoredVouched: 0 }), floor)).toMatchObject({ shown: true, ratePct: 90 });
    expect(checkRate(rateCounts({ matches: 18, misses: 0, leftOutAbandoned: 0, abandonedOther: 0, lostToTiming: 0, drawnVouched: 18, unscoredVouched: 0 }), floor)).toMatchObject({ shown: false, reason: 'too-few-checks' });
    // An abandoned epoch with no drawn check adds nothing.
    const none = fold([ev.seat(), ev.type(DM_REPLY), ev.epochOpened(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1), abandon(at(day))]);
    expect(measures(none, { now: at(8 * day) }).every((k) => k.silent.leftOutAbandoned === 0)).toBe(true);
  });
});

describe('V4: a seed is committed one epoch ahead, an epoch lasts to the end of its week, and the next opens at once', () => {
  const start = [ev.seat()];

  it('`epoch.opened` carries the hash of the NEXT epoch\'s seed; without it the event is refused; the row keeps it', () => {
    expect(ev.epochOpened().payload['nextSeedHash']).toBe(seedHash(SEED_2, PERSON, 2));
    const { nextSeedHash: _n, ...without } = ev.epochOpened().payload;
    expect(() => validateEvent({ ...ev.epochOpened(), payload: without })).toThrow(/BAD_PAYLOAD.*nextSeedHash/);
    expect(fold([...start, ev.epochOpened()]).epochs['1']).toMatchObject({ seedHash: seedHash(SEED, PERSON, 1), nextSeedHash: seedHash(SEED_2, PERSON, 2) });
  });

  it('GUARD: after a CLOSED epoch, epoch N + 1 opens only with the seed hash epoch N committed to; after an ABANDONED one a new chain may start (B4)', () => {
    const other = seedOf(99);
    const open2 = (seed: typeof SEED) => ev.epochOpened(2, seed, 100, at(7 * day));
    expect(() => fold([...start, ev.epochOpened(), ev.epochClosed(), open2(SEED_2)])).not.toThrow();
    expect(() => fold([...start, ev.epochOpened(), ev.epochClosed(), open2(other)])).toThrow(/epoch 2: its seed hash is not the one epoch 1 committed to/);
    const abandoned: EventRecord = { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:sampler', content_hash: null, type: 'epoch.abandoned', at: at(day),
      idempotency_key: idem.epochAbandoned(1), payload: { epoch: 1, reason: 'seed-lost' } };
    expect(() => fold([...start, ev.epochOpened(), abandoned, ev.epochOpened(2, SEED_2, 100, at(day))])).not.toThrow();
    // Second round (B4): after an abandonment a NEW seed chain may open (the operator's reseed after a lost seed). The
    // verifier reports it as PARTIAL; the fold takes it. A hash an epoch already used or promised is still refused.
    expect(() => fold([...start, ev.epochOpened(), abandoned, ev.epochOpened(2, other, 100, at(day))])).not.toThrow();
    const reopened = ev.epochOpened(2, other, 100, at(day));
    expect(() => fold([...start, ev.epochOpened(), abandoned, { ...reopened, payload: { ...reopened.payload, seedHash: seedHash(SEED, PERSON, 1) } }])).toThrow(/its seed hash is epoch 1's/);
    // A ledger that makes a fresh seed for each epoch as it opens (to try seeds) cannot: epoch 2's hash was fixed when epoch 1 opened.
    expect(() => fold([...start, ev.epochOpened(1, SEED, 100, at(0), other), ev.epochClosed(), open2(SEED_2)])).toThrow(/not the one epoch 1 committed to/);
  });

  it('GUARD: an epoch closes only in a later Monday-week (UTC) than the one it opened in', () => {
    // The story's clock starts on Monday 2026-12-07 09:00 UTC.
    expect(epochMayCloseAt(at(0), at(0))).toBe(false);
    expect(epochMayCloseAt(at(0), at(6 * day))).toBe(false); // Sunday 09:00
    expect(epochMayCloseAt(at(0), '2026-12-13T23:59:59.999999Z')).toBe(false);
    expect(epochMayCloseAt(at(0), '2026-12-14T00:00:00Z')).toBe(true);
    expect(epochMayCloseAt('2026-12-13T23:59:59Z', '2026-12-14T00:00:00Z')).toBe(true);
    for (const t of [at(0), at(10), at(6 * day)]) {
      expect(() => fold([...start, ev.epochOpened(), ev.epochClosed(1, SEED, t)]), t).toThrow(/epoch 1 closes in the week it opened in/);
    }
    expect(() => fold([...start, ev.epochOpened(), ev.epochClosed(1, SEED, '2026-12-14T00:00:00Z')])).not.toThrow();
  });

  it('GUARD: ten epochs in ten minutes do not fold: the first close is refused', () => {
    const recs: EventRecord[] = [...start];
    for (let n = 1; n <= 10; n++) recs.push(ev.epochOpened(n, seedOf(n), 100, at(n)), ev.epochClosed(n, seedOf(n), at(n)));
    expect(() => foldAll(chainAsGiven(recs))).toThrow(/seq 3: epoch 1 closes in the week it opened in/);
  });

  it('GUARD: the event after an `epoch.closed` is the `epoch.opened` of the next epoch: a ruling between two epochs does not fold', () => {
    const between = [...head(), ev.epochClosed(), ev.item(1, 'dm', at(7 * day)), ev.ruling(1, DM_REPLY, {}, at(7 * day)), ev.verdict(1, {}, at(7 * day)), ev.epochOpened(2, SEED_2, 100, at(7 * day))];
    expect(() => foldAll(chainAsGiven(between))).toThrow(/an epoch closed just before this event, and this is not the opening of the next epoch/);
    // The reducers take every one of those events (none can see what stands before it): the rule is the log's order.
    expect(() => applyAll(between)).not.toThrow();
    const closed = { type: 'epoch.closed', at: at(7 * day), payload: { epoch: 1, seed: SEED } };
    expect(eventOrderProblem(closed, { type: 'epoch.opened', at: at(7 * day), payload: { epoch: 2 } })).toBeNull();
    expect(eventOrderProblem(closed, { type: 'epoch.opened', at: at(7 * day), payload: { epoch: 3 } })).toBe('epoch-open-not-adjacent');
    expect(eventOrderProblem(closed, { type: 'ruling.recorded', at: at(7 * day), payload: {} })).toBe('epoch-open-not-adjacent');
    // After an ABANDONED epoch the next opening need not be adjacent (the seed for it may be lost).
    expect(eventOrderProblem({ type: 'epoch.abandoned', at: at(1), payload: { epoch: 1, reason: 'seed-lost' } }, { type: 'ruling.recorded', at: at(1), payload: {} })).toBeNull();
    // A log that ENDS with a close folds (nothing follows it yet).
    expect(() => fold([...head(), ev.epochClosed()])).not.toThrow();
  });

  it('when an open epoch is overdue: the second Monday 00:00 UTC after it opened', () => {
    expect(epochOverdueAt('2026-12-07T09:00:00Z')).toBe('2026-12-21T00:00:00Z');
    expect(epochOverdueAt('2026-12-07T00:00:00Z')).toBe('2026-12-21T00:00:00Z');
    expect(epochOverdueAt('2026-12-13T23:59:59Z')).toBe('2026-12-21T00:00:00Z');
    expect(epochOverdueAt('2026-12-14T00:00:00Z')).toBe('2026-12-28T00:00:00Z');
  });
});

describe('V1: a check counts as a match or a miss only once its epoch has closed', () => {
  const now = at(10 * day);
  const dm = (recs: readonly EventRecord[]) => measures(fold(recs), { now }).find((g) => g.kind === 'dm')!.silent;
  /** Two silent matches and one silent miss (answered "this is how I decide") of epoch 1. */
  const scored = (): EventRecord[] => [...head(),
    ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(60), { draftClass: 'as-written', distancePct: 0 }),
    ...silent(2, DM_SKIP), ev.outcome(2, 'no-reply', 'thread', NO_REPLY, at(3 * day)),
    ...silent(3, DM_REPLY), ev.outcome(3, 'no-reply', 'thread', NO_REPLY, at(3 * day)),
    ev.cardOpened(3, 'dm', { ask: 'deliberate' }, at(3 * day + 5)), ev.reread(3, 'rule-wrong', at(3 * day + 6))];

  it('GUARD: while the epoch is open they are in ONE count, `waitingForEpoch`, and in no match, miss, per-action row or draft measure', () => {
    const open = dm(vouched(scored()));
    expect(open).toMatchObject({ matches: 0, misses: 0, waitingForEpoch: 3, leftOutEpoch: 0, byAction: {} });
    expect(open.drafts).toEqual({ asWritten: 0, edited: 0, rewritten: 0, medianDistancePct: null });
    // One number for all three: it does not say how many matched.
    expect(Object.keys(open).filter((k) => /^waiting/.test(k))).toEqual(['waitingForEpoch']);
  });

  it('once the week has turned and the epoch has closed with its seed, the same checks count', () => {
    const closed = dm(vouched([...scored(), ...weekTurn()]));
    expect(closed).toMatchObject({ matches: 2, misses: 1, waitingForEpoch: 0, leftOutEpoch: 0, byAction: { reply: { matches: 1, misses: 1 }, skip: { matches: 1, misses: 0 } } });
    expect(closed.drafts).toMatchObject({ asWritten: 1, medianDistancePct: 0 });
  });

  it('a check that is neither a match nor a miss is counted where it was (open, left out, awaiting): only what would enter a rate waits', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ...silent(2, DM_REPLY), ev.outcome(2, 'no-reply', 'thread', NO_REPLY, at(3 * day)), ...silent(3, DM_REPLY), ev.hold(3)];
    expect(dm(recs)).toMatchObject({ open: 1, awaitingAnswer: 1, leftOutHeld: 1, waitingForEpoch: 0, matches: 0, misses: 0 });
  });

  it('GUARD: `epochCounts` fails closed: an open epoch, an abandoned one, a missing row and a row that is not a row do not count', () => {
    const closed = fold([...head(), ...weekTurn()]);
    expect(epochCounts(closed, { epoch: 1 })).toBe(true);
    expect(epochCounts(closed, { epoch: 2 })).toBe(false); // open
    expect(epochCounts(closed, { epoch: 3 })).toBe(false); // no such epoch
    expect(epochCounts({ epochs: { '1': { ...closed.epochs['1']!, seed: null } } }, { epoch: 1 })).toBe(false);
    expect(epochCounts({ epochs: { '1': { ...closed.epochs['1']!, abandoned: 'seed-lost' } } }, { epoch: 1 })).toBe(false);
    expect(epochCounts({ epochs: { '1': { ...closed.epochs['1']!, open: true } } }, { epoch: 1 })).toBe(false);
    for (const epochs of [null, undefined, 7, { '1': null }]) expect(epochCounts({ epochs } as never, { epoch: 1 })).toBe(false);
    // An inherited name is never a row.
    expect(epochCounts(closed, { epoch: 'toString' as never })).toBe(false);
  });
});

describe('R1: only an epoch whose seed was committed by an epoch that then closed normally, at the same rate, is vouched for', () => {
  const now = at(40 * day);
  const dmOf = (recs: readonly EventRecord[], input: Partial<Parameters<typeof measures>[1]> = {}) => measures(fold(recs), { now, ...input }).find((g) => g.kind === 'dm')!.silent;
  const abandon = (epoch: number, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:sampler', content_hash: null, type: 'epoch.abandoned', at: t,
    idempotency_key: idem.epochAbandoned(epoch), payload: { epoch, reason: 'seed-lost' } });
  const week = (n: number) => at(n * 7 * day);
  /** Epochs 1..n, each a week, each at its rate; `ends[i]` says how epoch i + 1 ended (the last stays open unless told). */
  const epochs = (rates: number[], ends: Array<'closed' | 'abandoned' | 'open'> = []): EventRecord[] => {
    const out: EventRecord[] = [ev.seat()];
    rates.forEach((rate, i) => {
      const n = i + 1;
      out.push(ev.epochOpened(n, seedOf(n), rate, week(i)));
      const end = ends[i] ?? (n === rates.length ? 'open' : 'closed');
      if (end === 'closed') out.push(ev.epochClosed(n, seedOf(n), week(n)));
      if (end === 'abandoned') out.push(abandon(n, week(n)));
    });
    return out;
  };
  const taints = (recs: EventRecord[]) => { const s = fold(recs); return Object.keys(s.epochs).map((k) => epochTaint(s, Number(k))); };

  it('GUARD: epoch 1 is never vouched for; every epoch after a normal close at the same rate is', () => {
    expect(taints(epochs([100, 100, 100, 100]))).toEqual(['first-epoch', null, null, null]);
  });

  it('GUARD: a changed rate leaves out THAT epoch only; the next at the same rate is vouched for again (turned on at 0, raised, lowered)', () => {
    expect(taints(epochs([100, 100, 50, 50, 50]))).toEqual(['first-epoch', null, 'rate-changed', null, null]);
    expect(taints(epochs([0, 0, 100, 100]))).toEqual(['first-epoch', null, 'rate-changed', null]);
  });

  it('GUARD: an abandoned epoch, and the epoch after it (the committed seed or a new chain alike), are not vouched for; the one after that closed normally is', () => {
    expect(taints(epochs([100, 100, 100, 100, 100], ['closed', 'abandoned', 'closed', 'closed']))).toEqual(['first-epoch', 'abandoned', 'after-abandonment', null, null]);
    // The hop: two abandonments in a row, then epochs that close. Only the epoch after a NORMAL close is clean.
    expect(taints(epochs([100, 100, 100, 100], ['abandoned', 'abandoned', 'closed']))).toEqual(['abandoned', 'abandoned', 'after-abandonment', null]);
    // A new chain after the abandonment (another seed than the committed one): the same.
    const s = fold([ev.seat(), ev.epochOpened(), abandon(1, at(day)), ev.epochOpened(2, seedOf(77), 100, at(day)), ev.epochClosed(2, seedOf(77), week(1)), ev.epochOpened(3, seedOf(3), 100, week(1))]);
    expect([1, 2, 3].map((n) => epochTaint(s, n))).toEqual(['abandoned', 'after-abandonment', null]);
  });

  it('GUARD: fails closed: a missing row, a row that is not a row, a predecessor that is missing, has no seed, or committed another hash', () => {
    const s = fold(epochs([100, 100, 100]));
    expect(epochTaint(s, 9)).toBe('first-epoch');
    for (const table of [null, undefined, 7, { '2': null }]) expect(epochTaint({ epochs: table } as never, 2)).toBe('first-epoch');
    expect(epochTaint({ epochs: { '2': s.epochs['2']! } }, 2)).toBe('first-epoch');
    expect(epochTaint({ epochs: { '1': { ...s.epochs['1']!, seed: null }, '2': s.epochs['2']! } }, 2)).toBe('after-abandonment');
    expect(epochTaint({ epochs: { '1': { ...s.epochs['1']!, nextSeedHash: 'f'.repeat(64) }, '2': s.epochs['2']! } }, 2)).toBe('after-abandonment');
    expect(epochTaint(s, 2)).toBeNull();
  });

  /** A silent match in the epoch open at week `w` (items 1.., one per call). */
  const match = (n: number, epoch: number, w: number): EventRecord[] => [
    ev.item(n, 'dm', week(w)), ev.ruling(n, DM_REPLY, {}, week(w)), ev.drawn(n, DM_REPLY, { epoch, dueAt: at(w * 7 * day + 3 * day) }, week(w)), { ...ev.silentVerdict(n), at: week(w) },
    ev.outcome(n, 'replied', 'thread', REPLIED, at(w * 7 * day + 60), { draftClass: 'as-written', distancePct: 0 })];

  it('GUARD: a check of an epoch that is not vouched for is in ONE count, `leftOutEpoch`, for good: no match, no miss, no per-action row, no draft measure', () => {
    const log = [...epochs([100, 100, 100]), ev.type(DM_REPLY), ...match(1, 1, 0), ...match(2, 2, 1)];
    const got = dmOf(log);
    // Epoch 1's match is left out though the epoch closed long ago; epoch 2's counts.
    expect(got).toMatchObject({ matches: 1, misses: 0, leftOutEpoch: 1, waitingForEpoch: 0, byAction: { reply: { matches: 1, misses: 0 } } });
    expect(got.drafts).toMatchObject({ asWritten: 1 });
    // While epoch 1 is still open its check is already left out, not "waiting": it will never count.
    expect(dmOf([ev.seat(), ev.epochOpened(), ev.type(DM_REPLY), ...match(1, 1, 0)])).toMatchObject({ matches: 0, leftOutEpoch: 1, waitingForEpoch: 0 });
  });

  it('GUARD (S-3, after the review of F6): a check of an abandoned epoch that was ALREADY left out (its ruling voided, with an outcome) is a miss in the rate too; it was in neither number', () => {
    // Drawn, then the item grows (the ruling is voided), then an outcome arrives for the voided ruling (left out: voided), then the epoch is abandoned.
    const voidedThenOutcome: EventRecord[] = [ev.seat(), ev.type(DM_REPLY), ev.epochOpened(), ...silent(1, DM_REPLY),
      { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: at(30), idempotency_key: idem.rulingVoided(ridOf(1) as never), payload: { rulingId: ridOf(1), reason: 'content-changed', replacedContentHash: ridOf(77) } },
      ev.outcome(1, 'replied', 'thread', REPLIED, at(60)), abandon(1, at(day))];
    const s = fold(voidedThenOutcome);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'voided' });
    const got = measures(s, { now: at(8 * day) })[0]!.silent;
    expect(got).toMatchObject({ leftOutVoided: 1, leftOutAbandoned: 0, abandonedOther: 1 });
    expect(rateCounts(got)).toEqual({ matches: 0, misses: 1, drawn: 1, unscored: 0 });
    // The same check in an epoch that is NOT abandoned is a drawn check that was never scored, as before.
    const kept = measures(fold(voidedThenOutcome.slice(0, -1)), { now: at(8 * day) })[0]!.silent;
    expect(kept.abandonedOther).toBe(0);
  });
});

describe('V10: the item id is derived from the first observation\'s key', () => {
  const key = idem.item('linkedin', ridOf(1));

  it('a UUID, the same for the same person and key, another for another person or key', () => {
    const id = itemIdOf(PERSON, key);
    expect(id).toMatch(UUID);
    expect(id[14]).toBe('8'); // version 8: a hash-made id
    expect('89ab').toContain(id[19]); // the RFC 9562 variant
    expect(itemIdOf(PERSON, key)).toBe(id);
    expect(itemIdOf('7f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d', key)).not.toBe(id);
    expect(itemIdOf(PERSON, idem.item('linkedin', ridOf(2)))).not.toBe(id);
    expect(itemIdOf(PERSON, idem.item('email', ridOf(1)))).not.toBe(id);
  });

  it('pinned: the derivation is part of the public contract (a verifier in another language must reproduce it)', () => {
    // SHA-256 of the canonical JSON of ["bantuo/item/v1", person, key]; the first 16 bytes; version 8, variant 10.
    expect(itemIdOf('6f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d', 'item:linkedin:' + '00'.repeat(32))).toBe(PINNED_ITEM_ID);
  });

  it('refuses a person that is not a UUID and an empty key', () => {
    expect(() => itemIdOf('someone', key)).toThrow();
    expect(() => itemIdOf(PERSON, '')).toThrow();
    expect(() => itemIdOf(PERSON, undefined as never)).toThrow();
  });
});
const PINNED_ITEM_ID = '87478b48-7dba-8449-a154-fe8b86bec531';

describe('V11: a seat\'s event counts only from a seat the log created, unrevoked, unexpired, holding the scope', () => {
  const OTHER = 'aaaaaaaa-0000-4000-8000-000000000001';
  const seatOf = (seatId: string, scopes: string[], expiresAt = '2027-06-01T09:00:00Z'): EventRecord => ({ ...ev.seat(), idempotency_key: `seat:${seatId}`, payload: { seatId, scopes, expiresAt } });
  const revoked = (seatId: string, t = at(0)): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:exchange', content_hash: null, type: 'seat.revoked', at: t,
    idempotency_key: `seat-revoked:${seatId}`, payload: { seatId, reason: 'replaced' } });
  const types = [ev.type(DM_REPLY)];
  /** One event of each type a seat writes, each valid on its own after `prefix`. */
  const cases: Array<{ type: string; before: EventRecord[]; event: EventRecord }> = [
    { type: 'item.observed', before: [], event: ev.item(1, 'dm') },
    { type: 'item.duplicate', before: [ev.item(1, 'dm')], event: { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'item.duplicate', at: at(1),
      idempotency_key: 'dup:1', payload: { itemId: itemOf(1), seatId: SEAT, contentHash: ev.item(1, 'dm').payload['contentHash'] } } },
    { type: 'ruling.recorded', before: [ev.item(1, 'dm')], event: ev.ruling(1, DM_REPLY) },
    { type: 'hold.raised', before: [ev.item(1, 'dm')], event: ev.hold(1) },
    { type: 'outcome.observed', before: [ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1)], event: ev.outcome(1, 'replied', 'thread', REPLIED, at(60)) },
    { type: 'replay.run', before: [], event: { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'replay.run', at: at(31), idempotency_key: idem.replay('9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c01'),
      payload: { runId: '9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c01', channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TUPLE_HASH, items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(30), seatId: SEAT } } },
    // Vocabulary version 7 (12/12, cutover gap C6): a re-draft, under the rulings scope, answering the person's request.
    { type: 'draft.redrafted', before: [ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1), ev.cardOpened(1, 'dm'), ev.redraftAsk(1)], event: ev.redrafted(1) },
    // Vocabulary version 5 (12/10): the queue skip line's report, under the hello's scope.
    { type: 'skips.reported', before: [], event: { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'skips.reported', at: at(31), idempotency_key: idem.skips('9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c02'),
      payload: { runId: '9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c02', at: at(30), read: ['invitations', 'messaging'], notRead: [], skips: [{ section: 'messaging', code: 'item_shape', count: 1 }], seatId: SEAT } } },
  ];
  const ALL = ['items:write', 'rulings:write', 'holds:write', 'outcomes:write'];

  it('every event type a seat may write has its scope, and no other type does', () => {
    const seatTypes = EVENT_TYPES.filter((t) => EVENTS[t].payload !== null && (EVENTS[t].actors as readonly string[]).includes('seat'));
    expect(Object.keys(SEAT_EVENT_SCOPE).sort()).toEqual([...seatTypes].sort());
    expect(cases.map((c) => c.type).sort()).toEqual([...seatTypes].sort());
  });

  it.each(cases)('GUARD $type: taken from the log\'s seat; refused from a seat the log never created, a revoked one, an expired one, and one without the scope', ({ type, before, event }) => {
    // A7: the rule holds from the log's first epoch on, so every log here has one (it opens at the same minute as the seat, after it).
    const log = (seat: EventRecord[], e = event) => [...seat, ...types, ev.epochOpened(), ...before, e];
    expect(() => fold(log([seatOf(SEAT, ALL)]))).not.toThrow();
    // Never created: a log with no `seat.created` is refused at its first seat event; and this event alone, on a state
    // that holds everything it needs but the seat's row, is refused by name.
    expect(() => fold(log([]))).toThrow(new RegExp(`written by seat ${SEAT}, which the log never created`));
    const whole = chainAsGiven(log([seatOf(SEAT, ALL)]));
    let ready = emptyState();
    for (const e of whole.slice(0, -1)) ready = applyEvent(ready, e);
    expect(() => applyEvent({ ...ready, seats: {} }, whole.at(-1)!)).toThrow(new RegExp(`${type} written by seat ${SEAT}, which the log never created`));
    expect(() => applyEvent(ready, whole.at(-1)!)).not.toThrow();
    // Revoked before the event.
    if (before.length === 0) expect(() => fold(log([seatOf(SEAT, ALL), revoked(SEAT)]))).toThrow(/after it was revoked/);
    else expect(() => applyAll([seatOf(SEAT, ALL), ...types, ev.epochOpened(), ...before, revoked(SEAT, event.at), event])).toThrow(/after it was revoked/);
    // Expired at the event's own time (at the instant of expiry it is expired).
    expect(() => applyAll(log([seatOf(SEAT, ALL, event.at)]))).toThrow(/after it expired/);
    // Without the scope the event needs (it holds every other).
    const needed = SEAT_EVENT_SCOPE[type]!;
    const lacking = seatOf(OTHER, ALL.filter((s) => s !== needed));
    const fromOther = { ...event, actor_id: OTHER };
    expect(() => applyAll([seatOf(SEAT, ALL), lacking, ...types, ev.epochOpened(), ...before, fromOther])).toThrow(/does not hold the scope for it/);
  });

  it.each(cases)('A7 GUARD $type: BEFORE the log\'s first epoch the same four are not refused (a log from before the sampler); `seatProblem` still names each', ({ type, before, event }) => {
    const old = (seat: EventRecord[], e = event) => [...seat, ...types, ...before, e];
    // Never created, revoked, expired, without the scope: each folds while the log has no epoch...
    expect(() => applyAll(old([]))).not.toThrow();
    expect(() => applyAll([seatOf(SEAT, ALL), ...types, ...before, revoked(SEAT, event.at), event])).not.toThrow();
    expect(() => applyAll(old([seatOf(SEAT, ALL, event.at)]))).not.toThrow();
    const needed = SEAT_EVENT_SCOPE[type]!;
    const lacking = seatOf(SEAT, ALL.filter((s) => s !== needed));
    expect(() => applyAll(old([lacking]))).not.toThrow();
    // ...and `seatProblem`, which the verifier counts them with, says what each is.
    const stateOf = (recs: EventRecord[]) => applyAll(recs);
    expect(seatProblem(stateOf([]), event)).toBe('never-created');
    expect(seatProblem(stateOf([seatOf(SEAT, ALL), revoked(SEAT)]), event)).toBe('revoked');
    expect(seatProblem(stateOf([seatOf(SEAT, ALL, event.at)]), event)).toBe('expired');
    expect(seatProblem(stateOf([lacking]), event)).toBe('scope');
    expect(seatProblem(stateOf([seatOf(SEAT, ALL)]), event)).toBeNull();
    expect(seatProblem(stateOf([]), ev.seat())).toBeNull(); // not a seat's event
    // The rule starts WITH the first epoch: the same dead seat's event right after an `epoch.opened` is refused.
    expect(() => applyAll([seatOf(SEAT, ALL), ...types, ...before, revoked(SEAT, event.at), { ...ev.epochOpened(), at: event.at }, event])).toThrow(/after it was revoked/);
  });

  it('A7 GUARD: a seat\'s event names epoch 1\'s row (`FIRST_EPOCH_KEY`), so a ledger that loads only the named rows still applies the rule', () => {
    expect(FIRST_EPOCH_KEY).toBe('1');
    expect(touchedKeys(ev.hold(1).payload, ev.hold(1)).epochs).toContain('1');
    expect(touchedKeys(ev.hold(1).payload).epochs).toEqual([]);
    // Through `viewOf` (what `foldAll` and the ledger's append hand the reducer): the dead seat is refused in a log with an epoch.
    expect(() => fold([seatOf(SEAT, ALL), ...types, ev.epochOpened(), revoked(SEAT), ev.item(1, 'dm')])).toThrow(/after it was revoked/);
  });

  it('the seat\'s row is loaded by the event\'s ACTOR: `touchedKeys` and `viewOf` name it, also when the payload names no seat', () => {
    const hold = ev.hold(1);
    expect(hold.payload['seatId']).toBeUndefined();
    expect(touchedKeys(hold.payload).seats).toEqual([]);
    expect(touchedKeys(hold.payload, hold).seats).toEqual([SEAT]);
    expect(touchedKeys(ev.item(1, 'dm').payload, ev.item(1, 'dm')).seats).toEqual([SEAT]); // named once
    expect(touchedKeys({ seatId: SEAT }, { actor_kind: 'plane', actor_id: 'plane:exchange' }).seats).toEqual([SEAT]);
    const s = fold([seatOf(SEAT, ALL), ev.item(1, 'dm')]);
    expect(Object.keys(viewOf(s, chain([ev.seat(), ev.item(1, 'dm'), hold]).at(-1)!).seats)).toEqual([SEAT]);
  });
});

describe('V12: no noise floor at a time before one of the group\'s runs', () => {
  const GROUP = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH, manifestHash: MANIFEST_HASH };
  const run = (runId: string, agreeAB: number, minutes: number): EventRecord => ({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'replay.run', at: at(minutes + 1),
    idempotency_key: idem.replay(runId), payload: { runId, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TUPLE_HASH, items: 20, agreeAB, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(minutes), seatId: SEAT } });
  const s = fold([...head(), run('9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c01', 18, 30), run('9a9b9c9d-1e2f-4a3b-8c4d-5e6f7a8b9c02', 14, 30 + 7 * day)]);

  it('GUARD: read before the later, lower run was recorded there is NO floor (not the earlier run\'s 90%); read at or after it, the floor holds both runs (32 of 40)', () => {
    expect(noiseFloorOf(s, GROUP, at(40))).toBeNull();
    expect(noiseFloorOf(s, GROUP, at(30 + 7 * day))).toBeNull(); // the run's own time, a minute before the ledger recorded it
    expect(noiseFloorOf(s, GROUP, at(31 + 7 * day))).toMatchObject({ agreementPct: 80, agreeAB: 32, items: 40, runs: 2 });
    expect(noiseFloorOf(s, GROUP, at(60 * day))).toMatchObject({ agreementPct: 80, runs: 2 });
    expect(replayKey('linkedin', 'dm', TUPLE_HASH) in s.replays).toBe(true);
  });

  it('a later run under ANOTHER manifest is still a run dated after `now`: no floor before it', () => {
    const row = s.replays[replayKey('linkedin', 'dm', TUPLE_HASH)]!;
    const other = { replays: { [row.key]: { ...row, runs: [row.runs[0]!, { ...row.runs[1]!, manifestHash: 'cd'.repeat(32) }] } } };
    expect(noiseFloorOf(other, GROUP, at(40))).toBeNull();
    // 12/5 (R2): and once it is recorded it IS pooled, whatever its manifest: 32 of 40, not the earlier run's 90%.
    expect(noiseFloorOf(other, GROUP, at(31 + 7 * day))).toMatchObject({ agreementPct: 80, runs: 2, runsUnderCurrentManifest: 1 });
  });
});

describe('V13: a log holds at most 1,000 epochs, and an epoch event names no more rows than that', () => {
  it('GUARD: the schema refuses epoch 1,001 in every epoch event and in a draw', () => {
    expect(EPOCHS_MAX).toBe(1000);
    const over = EPOCHS_MAX + 1;
    expect(() => validateEvent(ev.epochOpened(EPOCHS_MAX, seedOf(EPOCHS_MAX)))).not.toThrow();
    expect(() => validateEvent(ev.epochOpened(over, seedOf(over)))).toThrow(/BAD_PAYLOAD.*epoch/);
    expect(() => validateEvent(ev.epochClosed(over, seedOf(over)))).toThrow(/BAD_PAYLOAD.*epoch/);
    expect(() => validateEvent({ ...ev.epochClosed(over), type: 'epoch.abandoned', payload: { epoch: over, reason: 'seed-lost' } })).toThrow(/BAD_PAYLOAD.*epoch/);
    expect(() => validateEvent(ev.drawn(1, DM_REPLY, { epoch: over }))).toThrow(/BAD_PAYLOAD.*epoch/);
  });

  it('GUARD: an opening or a close names at most 1,000 epoch rows, whatever number it carries', () => {
    expect(touchedKeys(ev.epochOpened(3).payload).epochs).toEqual(['3', '2', '1']);
    expect(touchedKeys({ epoch: 5_000_000, seedHash: 'x' }).epochs).toHaveLength(EPOCHS_MAX);
    expect(touchedKeys({ epoch: 5_000_000, seed: 'x' }).epochs).toHaveLength(EPOCHS_MAX);
  });

  it('1,000 epochs fold in well under a second each way (it was quadratic over a ceiling of a million)', () => {
    const recs: EventRecord[] = [ev.seat()];
    const monday = Date.parse('2026-12-14T00:00:00Z');
    const week = (n: number) => new Date(monday + n * 7 * 86_400_000).toISOString().replace('.000Z', 'Z');
    for (let n = 1; n <= EPOCHS_MAX; n++) {
      recs.push(ev.epochOpened(n, seedOf(n), 100, week(n - 1)));
      if (n < EPOCHS_MAX) recs.push(ev.epochClosed(n, seedOf(n), week(n)));
    }
    const t0 = performance.now();
    const s = foldAll(chainAsGiven(recs));
    expect(Object.keys(s.epochs)).toHaveLength(EPOCHS_MAX);
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});
