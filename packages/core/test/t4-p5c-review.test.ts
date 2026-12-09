import { describe, expect, it } from 'vitest';
import { foldAll, oneTapBar } from '../src/folds/index.ts';
import { measures, silentCheckHidden, silentStatus } from '../src/folds/measures.ts';
import { idem } from '../src/idempotency.ts';
import { noReplyDueOf, outcomeRefusal, tsMicros, type OutcomeContext } from '../src/outcome.ts';
import type { EventRecord } from '../src/record.ts';
import { NOT_OBSERVED_DAYS, ONE_TAP_DAYS, ONE_TAP_TURN_DAYS } from '../src/sampler.ts';
import { kindNoReplyDays, type Outcome, type PackManifest } from '../src/wire.ts';
import { PERSON } from './fixtures.ts';
import { at, cardOf, chain, day, DM_REPLY, DM_SKIP, ev, head, holdOf, itemOf, NO_REPLY, REPLIED, ridOf, silent } from './p5-fixtures.ts';

/**
 * The review of 12/3 on T4 P5 piece C (PR #11470), core's part: the ruling's own due time
 * (`noReplyDueOf`, `kindNoReplyDays`) and the rule that a mismatch which can no longer be
 * asked about is left out (`oneTapBar`, `silentStatus`, `silentCheckHidden`, and the
 * reducers of `card.opened` with `ask` and of `check.reread`). Every guard here was broken
 * on purpose in the source and its test seen to fail (the PR lists them).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const voided = (n: number, t = at(40)): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t,
  idempotency_key: idem.rulingVoided(ridOf(n) as never), payload: { rulingId: ridOf(n), reason: 'content-changed', replacedContentHash: ridOf(900 + n) } });
const released = (n: number, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null, type: 'hold.released', at: t,
  idempotency_key: idem.holdReleased(holdOf(n)), payload: { holdId: holdOf(n), itemId: itemOf(n), actHash: ridOf(700 + n), assertionHash: ridOf(800 + n) } });

describe('GUARD (finding 1): a ruling\'s `no-reply` is due at its OWN time: the ruling event\'s `at` plus the kind\'s declared `dueDays`', () => {
  it('noReplyDueOf: the ruling\'s time plus whole days, to the precision of the ruling\'s time; null for a kind that declares none', () => {
    expect(noReplyDueOf('2026-12-07T09:00:00Z', 3)).toBe('2026-12-10T09:00:00.000Z');
    expect(noReplyDueOf('2026-12-07T09:00:00.123Z', 14)).toBe('2026-12-21T09:00:00.123Z');
    expect(noReplyDueOf('2026-12-07T09:00:00.123456Z', 1)).toBe('2026-12-08T09:00:00.123456Z');
    expect(noReplyDueOf('2026-12-07T09:00:00.000001Z', 1)).toBe('2026-12-08T09:00:00.000001Z');
    // Exactly the ruling's time plus the days, to the microsecond, across a month's end.
    for (const [t, d] of [['2026-12-30T23:59:59.999999Z', 3], ['2026-02-27T00:00:00Z', 2]] as const) {
      expect(tsMicros(noReplyDueOf(t, d)!) - tsMicros(t)).toBe(d * 86_400_000_000);
    }
    expect(noReplyDueOf('2026-12-07T09:00:00Z', null)).toBeNull();
    for (const bad of [0, -1, 1.5, Number.NaN, '3' as never]) expect(() => noReplyDueOf('2026-12-07T09:00:00Z', bad)).toThrow(/dueDays/);
    expect(() => noReplyDueOf('yesterday', 3)).toThrow(/not a timestamp/);
  });

  it('kindNoReplyDays: the manifest\'s DECLARED days; no default is read in for a kind that declares none, and none for a kind it does not list', () => {
    const m: PackManifest = {
      id: 'linkedin', version: '0.4.0', channel: 'linkedin', extractorVersion: '0.1.0',
      kinds: [
        { kind: 'dm', actions: [{ action: 'reply', class: 'private' }], answers: [{ answer: 'reply', action: 'reply' }, { answer: 'need-more' }], dueDays: 3 },
        { kind: 'invite', actions: [{ action: 'ignore', class: 'never' }] },
      ],
    };
    expect(kindNoReplyDays(m, 'dm')).toBe(3);
    expect(kindNoReplyDays(m, 'invite')).toBeNull();
    expect(kindNoReplyDays(m, 'comment')).toBeNull();
  });

  it('outcomeRefusal: a `no-reply` is refused before that time and taken at it; with no due time (a kind with no `dueDays`) it is never taken', () => {
    const rulingAt = '2026-12-07T09:00:00.250Z';
    const due = noReplyDueOf(rulingAt, 3)!;
    const o = (observedAt: string): Outcome => ({ itemId: itemOf(1), rulingId: ridOf(1), outcome: 'no-reply', basis: 'thread', observedAt });
    const ctx: OutcomeContext = {
      set: [{ outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip'] }], rulingAt, dueAt: due, voided: false, hasDraft: false, now: '2026-12-20T09:00:00Z',
    };
    expect(outcomeRefusal(o('2026-12-10T09:00:00Z'), ctx)).toBe('OUTCOME_BEFORE_DUE');
    expect(outcomeRefusal(o('2026-12-10T09:00:01Z'), ctx)).toBeNull();
    expect(outcomeRefusal(o('2026-12-19T09:00:00Z'), { ...ctx, dueAt: noReplyDueOf(rulingAt, null) })).toBe('OUTCOME_BEFORE_DUE');
  });
});

describe('GUARD (finding 2): a mismatch that can no longer be asked about is LEFT OUT, never stuck "awaiting an answer", never a miss', () => {
  // Item 1: ruled `skip` silently at at(2); a reply read on the thread at at(60) scores a mismatch. No one-tap card yet.
  const mismatch = [...head(), ...silent(1, DM_SKIP), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
  const ask = (t = at(70)) => ev.cardOpened(1, 'dm', { ask: 'deliberate', dueAt: at(60 * day) }, t);
  const turnPassed = at(2 + ONE_TAP_TURN_DAYS * day);
  const statusOf = (recs: readonly EventRecord[], now: string) => {
    const s = fold(recs);
    const k = s.silentChecks[ridOf(1)]!;
    return { status: silentStatus(s, k, now), hidden: silentCheckHidden(s, k, now), bar: oneTapBar(s, k, now), k };
  };

  it('with no bar it waits for its card: awaiting an answer, and hidden until the card opens', () => {
    expect(ONE_TAP_TURN_DAYS).toBe(NOT_OBSERVED_DAYS + ONE_TAP_DAYS);
    expect(statusOf(mismatch, at(61))).toMatchObject({ status: 'awaiting-answer', hidden: true, bar: null, k: { result: 'mismatch', askCardId: null } });
    expect(statusOf([...mismatch, ask()], at(71))).toMatchObject({ status: 'awaiting-answer', hidden: false, bar: null });
  });

  it('its ruling voided before its turn: `left-out-voided`, revealed; the fold refuses a one-tap card for it', () => {
    expect(statusOf([...mismatch, voided(1, at(65))], at(66))).toMatchObject({ status: 'left-out-voided', hidden: false, bar: 'voided' });
    expect(() => fold([...mismatch, voided(1, at(65)), ask()])).toThrow(/voided ruling/);
  });

  it('its ruling voided while its card is open and unanswered: left out, and the card takes no answer; an answer given BEFORE the voiding stands', () => {
    const open = [...mismatch, ask(), voided(1, at(80))];
    expect(statusOf(open, at(81))).toMatchObject({ status: 'left-out-voided', bar: 'voided' });
    expect(() => fold([...open, ev.reread(1, 'rule-wrong', at(90))])).toThrow(/left out \(voided\): it takes no one-tap answer/);
    const answered = [...mismatch, ask(), ev.reread(1, 'rule-wrong', at(75)), voided(1, at(80))];
    expect(statusOf(answered, at(81))).toMatchObject({ status: 'miss', bar: null });
    // Once its card has closed unanswered it is `unanswered`, and a later voiding does not rename that.
    const closed = [...mismatch, ask(), ev.declined(1, at(75)), voided(1, at(80))];
    expect(statusOf(closed, at(81)).status).toBe('unanswered');
  });

  it('its item held AFTER it was scored (the hold kept, or released since): `left-out-held`, revealed; no card, and an open card takes no answer', () => {
    const held = [...mismatch, ev.hold(1, at(65))];
    expect(statusOf(held, at(66))).toMatchObject({ status: 'left-out-held', hidden: false, bar: 'held' });
    const let_go = [...held, released(1, at(67))];
    expect(statusOf(let_go, at(68))).toMatchObject({ status: 'left-out-held', hidden: false, bar: 'held' });
    expect(() => fold([...let_go, ask()])).toThrow(/left out: its item was held after it was scored/);
    // The reviewer's case: a hold raised and released while the one-tap card is open.
    const during = [...mismatch, ask(), ev.hold(1, at(72)), released(1, at(73))];
    expect(statusOf(during, at(74))).toMatchObject({ status: 'left-out-held', bar: 'held' });
    for (const pick of ['rule-wrong', 'exception', 'label-wrong']) {
      expect(() => fold([...during, ev.reread(1, pick, at(75))]), pick).toThrow(/left out \(held\): it takes no one-tap answer/);
    }
    // Never a miss, in no side of a rate.
    const s = fold(during);
    const m = measures(s, { now: at(74) }).find((g) => g.kind === 'dm')!.silent;
    expect([m.leftOutHeld, m.misses, m.matches, m.awaitingAnswer, m.unanswered]).toEqual([1, 0, 0, 0, 0]);
  });

  it('a hold raised and released BEFORE the ruling bars nothing (the row is the item\'s latest hold)', () => {
    const before = [...head(), ev.item(1, 'dm'), ev.hold(1, at(1)), released(1, at(1)), ev.ruling(1, DM_SKIP), ev.drawn(1, DM_SKIP), ev.silentVerdict(1), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
    expect(statusOf(before, at(61))).toMatchObject({ status: 'awaiting-answer', bar: null });
    expect(() => fold([...before, ask(), ev.reread(1, 'exception', at(75))])).not.toThrow();
  });

  it(`its turn never taken: at the draw's time plus ${ONE_TAP_TURN_DAYS} days it is \`unanswered\` and revealed; one minute before, it still waits; the fold refuses a card from then on`, () => {
    const justBefore = at(2 + ONE_TAP_TURN_DAYS * day - 1);
    expect(statusOf(mismatch, justBefore)).toMatchObject({ status: 'awaiting-answer', hidden: true, bar: null });
    expect(statusOf(mismatch, turnPassed)).toMatchObject({ status: 'unanswered', hidden: false, bar: 'turn-passed' });
    expect(() => fold([...mismatch, ask(justBefore)])).not.toThrow();
    expect(() => fold([...mismatch, ask(turnPassed)])).toThrow(/left out: its one-tap turn did not come within 37 days of the draw/);
    // A card that DID open keeps its own 7 days past that point, and its answer counts.
    const late = [...mismatch, ask(justBefore), ev.reread(1, 'rule-wrong', at(2 + ONE_TAP_TURN_DAYS * day + 60))];
    expect(statusOf(late, at(2 + (ONE_TAP_TURN_DAYS + 1) * day))).toMatchObject({ status: 'miss', bar: null });
    const m = measures(fold(mismatch), { now: turnPassed }).find((g) => g.kind === 'dm')!.silent;
    expect([m.unanswered, m.misses, m.awaitingAnswer]).toEqual([1, 0, 0]);
  });

  it('the bar is for an unanswered mismatch only: a match, an open check and an answered one have none', () => {
    const match = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(60)), voided(1, at(65))]);
    expect(oneTapBar(match, match.silentChecks[ridOf(1)]!, turnPassed)).toBeNull();
    const open = fold([...head(), ...silent(1, DM_REPLY), voided(1, at(65))]);
    expect(oneTapBar(open, open.silentChecks[ridOf(1)]!, turnPassed)).toBeNull();
    void NO_REPLY; void cardOf;
  });
});
