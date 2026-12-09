import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { adapt, patternCases, patternCasesAt, patternWindow, type AdaptGuards, type PatternCase } from '../src/adapt.ts';
import { applyEvent, emptyState, foldAll } from '../src/folds/index.ts';
import { checkRate, markActionsOf, measures, silentStatus } from '../src/folds/measures.ts';
import { idem } from '../src/idempotency.ts';
import { outcomeRefusal, REPLY_TOKEN_CAP, replyDistance, toWholeSecond } from '../src/outcome.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { canScore, eligible, isDrawn, PER_MILLE_MAX, seedHash, type EligibilityInput } from '../src/sampler.ts';
import { Outcome } from '../src/wire.ts';
import { PERSON } from './fixtures.ts';
import {
  ACCEPTED, at, cardOf, chain, day, DM_REPLY, DM_SKIP, ev, GONE, head, INVITE_ACCEPT, INVITE_IGNORE, itemOf, NO_REPLY, REPLIED, ridOf, SEED, SEED_2,
  shown, silent, chainAsGiven
} from './p5-fixtures.ts';

/** D4 (12/5): the time a window is read at, and when the fixtures' items were received (a day before). */
const NOW = '2026-12-08T09:00:00Z';
const RECEIVED = '2026-12-07T09:01:00Z';
const senderOf = (i: number) => String(i + 1).padStart(64, '0');

/**
 * The review of 12/3 on T4 P5 piece A (PR #11441): one block per finding. Every guard here
 * was broken on purpose in the source and its test seen to fail (the PR lists them).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const withMarks = (recs: readonly EventRecord[]) => ({ state: fold(recs), markActions: markActionsOf(recs) });
const dmCounts = (recs: readonly EventRecord[], now: string) => {
  const { state, markActions } = withMarks(recs);
  return measures(state, { now, markActions }).find((m) => m.kind === 'dm')!;
};
const voided = (n: number, t = at(40)): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t,
  idempotency_key: idem.rulingVoided(ridOf(n) as never), payload: { rulingId: ridOf(n), reason: 'content-changed', replacedContentHash: ridOf(900 + n) } });
/** The silent check of `silent(n, …)` is drawn at `at(2)`: its 30-day point. */
const notObservedAt = at(2 + 30 * day);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// ── M1 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (M1): an outcome at or past the 30-day "not observed" point is recorded and never scores the silent check', () => {
  it('one minute before the point it scores; at the point the check is left out as `late-outcome`', () => {
    const before = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(1 + 30 * day))]);
    expect(before.silentChecks[ridOf(1)]).toMatchObject({ result: 'match', leftOut: null });
    const late = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, notObservedAt, { draftClass: 'edited', distancePct: 9 })]);
    expect(late.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'late-outcome', outcome: 'replied' });
    // Recorded, with its class; but it is not the observation any count reads.
    expect(late.outcomes[ridOf(1)]).toMatchObject({ count: 1, confirmed: true, scored: null, draftClass: 'edited', distancePct: 9 });
  });

  it('a late `no-reply` is not a mismatch, opens no one-tap card, and is counted as left out, in neither side of a rate', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(31 * day))];
    expect(fold(recs).silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'late-outcome' });
    expect(() => fold([...recs, ev.cardOpened(1, 'dm', { ask: 'deliberate', dueAt: at(40 * day) }, at(31 * day + 5))])).toThrow(/is left-out: only a mismatch asks/);
    expect(dmCounts(recs, at(32 * day)).silent).toMatchObject({ leftOutLate: 1, misses: 0, matches: 0, notObserved: 0, open: 0, awaitingAnswer: 0 });
  });

  it('an unconfirmed late outcome leaves it out too, and a later thread read cannot score it; a check scored in time stays scored', () => {
    const s = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'list', REPLIED, at(31 * day)), ev.outcome(1, 'replied', 'thread', REPLIED, at(32 * day))]);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'late-outcome' });
    expect(s.outcomes[ridOf(1)]).toMatchObject({ count: 2, scored: null });
    const inTime = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(3 * day)), ev.outcome(1, 'replied', 'thread', REPLIED, at(31 * day))]);
    expect(inTime.silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', leftOut: null, outcome: 'no-reply' });
  });

  it('a late reply never enters the blind draft measure (the ruling was revealed at 30 days)', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(31 * day), { draftClass: 'as-written', distancePct: 0 })];
    expect(dmCounts(recs, at(32 * day)).silent.drafts).toEqual({ asWritten: 0, edited: 0, rewritten: 0, medianDistancePct: null });
  });
});

// ── M2 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (M2): a voided silent ruling is never scored', () => {
  const reply = ev.outcome(1, 'replied', 'thread', REPLIED, at(60), { draftClass: 'edited', distancePct: 30 });

  it('the reply is recorded with its class and distance; the check is left out as `voided`', () => {
    const s = fold([...head(), ...silent(1, DM_SKIP), voided(1), reply]);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'voided', outcome: 'replied' });
    expect(s.outcomes[ridOf(1)]).toMatchObject({ count: 1, confirmed: true, scored: null, draftClass: 'edited', distancePct: 30 });
    // Not voided: the same reply is a mismatch.
    expect(fold([...head(), ...silent(1, DM_SKIP), reply]).silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', leftOut: null });
  });

  it('it is counted as voided, in neither side of a rate, and its class is not in the blind table; so is an open check of a voided ruling', () => {
    const recs = [...head(), ...silent(1, DM_SKIP), voided(1), reply, ...silent(2, DM_REPLY), voided(2)];
    const { state } = withMarks(recs);
    expect(silentStatus(state, state.silentChecks[ridOf(1)]!, at(10 * day))).toBe('left-out-voided');
    expect(silentStatus(state, state.silentChecks[ridOf(2)]!, at(10 * day))).toBe('left-out-voided');
    const m = dmCounts(recs, at(10 * day)).silent;
    expect(m).toMatchObject({ leftOutVoided: 2, matches: 0, misses: 0, open: 0, awaitingAnswer: 0, leftOutHeld: 0, byAction: {} });
    expect(m.drafts).toEqual({ asWritten: 0, edited: 0, rewritten: 0, medianDistancePct: null });
  });

  it('a check scored BEFORE the void keeps its score; a shown ruling\'s reply after a void is recorded and is not a proposal count', () => {
    const scoredFirst = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(30)), voided(1)]);
    expect(scoredFirst.silentChecks[ridOf(1)]).toMatchObject({ result: 'match', leftOut: null });
    const recs = [...head(), ...shown(1, DM_REPLY), voided(1), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
    expect(fold(recs).outcomes[ridOf(1)]).toMatchObject({ confirmed: true, scored: null });
    expect(dmCounts(recs, at(10 * day)).shown.proposals).toEqual({ same: 0, different: 0 });
  });
});

// ── M4 ────────────────────────────────────────────────────────────────────────────────────

const key = (evidenceAction: string) => ({ patternKey: `${evidenceAction}-n0-m1`, evidenceAction, shownAction: evidenceAction, shapedBy: 'evidence' });
const silentKeyed = (n: number, decisionType: string, evidenceAction: string): EventRecord[] => [
  ev.item(n, 'invite'), ev.ruling(n, decisionType), ev.drawn(n, decisionType, { dueAt: at(14 * day) }),
  ev.verdict(n, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...key(evidenceAction) }),
];
const casesOf = (recs: readonly EventRecord[]) => { const { state, markActions } = withMarks(recs); return patternCases(state, markActions); };

describe('GUARD (M4a): `gone` does not decide a pattern case by itself (the sender may have withdrawn the invite)', () => {
  const gone = (n: number, evidenceAction: string, t = at(90)) => ev.outcome(n, 'gone', 'connections', GONE, t, { patternKey: `${evidenceAction}-n0-m1` });

  it('a shown invite that is gone, with no mark: not decided, in no window', () => {
    expect(casesOf([...head(), ...shown(1, INVITE_IGNORE, key('ignore')), gone(1, 'ignore')])).toEqual([]);
    // `accepted` is the person's own act: it decides alone.
    expect(casesOf([...head(), ...shown(1, INVITE_IGNORE, key('ignore')), ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(90), { patternKey: 'ignore-n0-m1' })]))
      .toMatchObject([{ decidedAction: 'accept', decidedBy: 'outcome' }]);
  });

  it('the person\'s own mark confirms it: decided as ignore, at the later of the two events', () => {
    const recs = [...head(), ...shown(1, INVITE_IGNORE, key('ignore')), gone(1, 'ignore'), ev.acted(1, 'ignored', 'ignore', true, at(95))];
    const got = casesOf(recs);
    expect(got).toMatchObject([{ decidedAction: 'ignore', decidedBy: 'outcome', exception: false, slip: false }]);
    expect(got[0]!.decidedSeq).toBe(recs.length);
    // Marked first, gone later: still decided at the later event.
    const other = [...head(), ...shown(1, INVITE_IGNORE, key('ignore')), ev.acted(1, 'ignored', 'ignore', true, at(60)), gone(1, 'ignore')];
    expect(casesOf(other)[0]!.decidedSeq).toBe(other.length);
  });

  it('a mark that says something else does not confirm it: not decided', () => {
    expect(casesOf([...head(), ...shown(1, INVITE_IGNORE, key('ignore')), gone(1, 'ignore'), ev.acted(1, 'accepted', 'accept', false, at(95))])).toEqual([]);
  });

  it('a silent mismatch on `gone`: decided only by the one-tap answer "this is how I decide"; before it, and after "I did not ignore it", not decided', () => {
    const base = [...head(), ...silentKeyed(1, INVITE_ACCEPT, 'accept'), gone(1, 'accept', at(2 * day))];
    const ask = ev.cardOpened(1, 'invite', { ask: 'deliberate' }, at(2 * day + 1));
    expect(fold(base).silentChecks[ridOf(1)]!.result).toBe('mismatch');
    expect(casesOf(base)).toEqual([]);
    expect(casesOf([...base, ask])).toEqual([]);
    const tapped = [...base, ask, ev.reread(1, 'rule-wrong', at(2 * day + 2))];
    expect(casesOf(tapped)).toMatchObject([{ decidedAction: 'ignore', evidenceAction: 'accept', decidedBy: 'outcome', decidedSeq: tapped.length }]);
    expect(casesOf([...base, ask, ev.reread(1, 'label-wrong', at(2 * day + 2))])).toEqual([]);
  });

  it('L6: the "done" of a one-tap card is not a mark of the ruling\'s card and confirms nothing', () => {
    const recs = [...head(), ...silentKeyed(1, INVITE_ACCEPT, 'accept'), gone(1, 'accept', at(2 * day)), ev.cardOpened(1, 'invite', { ask: 'deliberate' }, at(2 * day + 1)),
      ev.reread(1, 'label-wrong', at(2 * day + 2)), ev.acted(1, 'ignored', 'ignore', false, at(2 * day + 3))];
    expect(fold(recs).cards[cardOf(1)]).toMatchObject({ state: 'done', ask: 'deliberate' });
    expect(casesOf(recs)).toEqual([]);
  });
});

const NO_GUARDS: AdaptGuards = { held: false, instruction: false, trigger: false, doNotEngage: false, validationFailed: false, escalated: false };
const KEY = 'ignore-n0-m1';
const mk = (i: number, decidedAction: string, over: Partial<PatternCase> = {}): PatternCase => ({
  rulingId: ridOf(i + 1), itemId: itemOf(i + 1), observation: 1, channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'ignore', decidedAction, decidedBy: 'outcome', decidedSeq: 10 + i,
  sender: senderOf(i), observedAt: RECEIVED, shownAction: 'ignore', shapedBy: 'evidence', exception: false, slip: false, ...over,
});
// These tests are of the window's own rules (slips, ties), whichever way the habit points: they run with a table that
// promotes every action. What the shipped table allows (`ADAPT_PROMOTES`, option B) is tested in `t4-p5f-review.test.ts`.
const ALL = { invite: 'all', follower: 'all' } as const;
const adaptOn = (cases: PatternCase[], guards: AdaptGuards = NO_GUARDS) =>
  adapt({ channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'ignore', cases, beforeSeq: 1000, now: NOW, keyedRulings: 8, guards }, ALL);
const EVIDENCE = { shownAction: 'ignore', shapedBy: 'evidence' };

describe('GUARD (M4b): a silent mismatch answered "a slip" (`label-wrong`) is outside every window, like an exception', () => {
  it('the fold\'s case is flagged `slip`, and the window leaves it out', () => {
    const recs = [...head(), ...silentKeyed(1, INVITE_IGNORE, 'ignore'), ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(2 * day), { patternKey: KEY }),
      ev.cardOpened(1, 'invite', { ask: 'deliberate' }, at(2 * day + 1)), ev.reread(1, 'label-wrong', at(2 * day + 2))];
    const got = casesOf(recs);
    expect(got).toMatchObject([{ decidedAction: 'accept', slip: true, exception: false }]);
    expect(patternWindow(got, { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 1000, now: NOW })).toEqual([]);
  });

  it('eight contrary cases, four of them slips: four decided cases are left, so the evidence stands', () => {
    const eight = Array.from({ length: 8 }, (_, i) => mk(i, 'accept'));
    expect(adaptOn(eight)).toEqual({ shownAction: 'accept', shapedBy: 'choices' });
    expect(adaptOn(eight.map((c, i) => (i < 4 ? { ...c, slip: true } : c)))).toEqual(EVIDENCE);
  });
});

// ── M5 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (M5): texts that differ only after the token cap are not `as-written`', () => {
  it('a 2,000-token Han draft sent with one more sentence: edited, distance 1; both ways', () => {
    const draft = '明'.repeat(REPLY_TOKEN_CAP);
    const sent = `${draft}。我们周二见`;
    expect(replyDistance(draft, sent)).toEqual({ draftClass: 'edited', distancePct: 1 });
    expect(replyDistance(sent, draft)).toEqual({ draftClass: 'edited', distancePct: 1 });
    // Exactly at the cap and equal: nothing was cut, so it is as written.
    expect(replyDistance(draft, `${draft}。`)).toEqual({ draftClass: 'as-written', distancePct: 0 });
  });

  it('both texts over the cap and equal up to it: not known to be equal, so never 0', () => {
    const words = Array.from({ length: REPLY_TOKEN_CAP }, (_, i) => `w${i}`).join(' ');
    expect(replyDistance(`${words} see you tuesday`, `${words} see you friday`)).toEqual({ draftClass: 'edited', distancePct: 1 });
    expect(replyDistance(`${words} tail`, `${words} tail`)).toEqual({ draftClass: 'edited', distancePct: 1 });
  });
});

// ── L1 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L1): the outcome reducer checks `observedAt` against the two times the fold has', () => {
  it('OUTCOME_IN_FUTURE: later than the event\'s own time plus five minutes', () => {
    const base = [...head(), ...shown(1, DM_REPLY)];
    const o = (observedAt: string) => ({ ...ev.outcome(1, 'replied', 'thread', REPLIED, observedAt), at: at(60) });
    expect(() => fold([...base, o(at(65))])).not.toThrow();
    expect(() => fold([...base, o(at(66))])).toThrow(/OUTCOME_IN_FUTURE/);
  });

  it('OUTCOME_BEFORE_RULING: a silent ruling\'s outcome observed at or before the time it was recorded', () => {
    const base = [...head(), ...silent(1, DM_REPLY)];
    const o = (observedAt: string) => ({ ...ev.outcome(1, 'replied', 'thread', REPLIED, observedAt), at: at(60) });
    expect(() => fold([...base, o(at(3))])).not.toThrow();
    expect(() => fold([...base, o(at(2))])).toThrow(/OUTCOME_BEFORE_RULING.*not after silent ruling/);
    expect(() => fold([...base, o(at(1))])).toThrow(/OUTCOME_BEFORE_RULING/);
  });

  it('for a SHOWN ruling the fold has no ruling time (the row has none): the door\'s function refuses it', () => {
    const o = { ...ev.outcome(1, 'replied', 'thread', REPLIED, at(1)), at: at(60) };
    expect(() => fold([...head(), ...shown(1, DM_REPLY), o])).not.toThrow();
    const set = [{ outcome: 'replied', bases: ['thread' as const], actions: ['reply'] }];
    expect(outcomeRefusal({ itemId: itemOf(1), rulingId: ridOf(1), outcome: 'replied', basis: 'thread', observedAt: at(1) },
      { set, rulingAt: at(2), dueAt: null, voided: false, hasDraft: false, now: at(60) })).toBe('OUTCOME_BEFORE_RULING');
  });
});

// ── L2 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L2; changed 12/3 after review, M1): a `no-reply` read from the list never scores; one read on the thread does', () => {
  it.each([[DM_REPLY, 'mismatch', 'match'], [DM_SKIP, 'match', 'mismatch']] as const)('%s: after a list reply and a list `no-reply` the check stays open, and a thread read can still score it', (type, alone, byThread) => {
    const listThenNoReply = [...head(), ...silent(1, type), ev.outcome(1, 'replied', 'list', REPLIED, at(60)), ev.outcome(1, 'no-reply', 'list', NO_REPLY, at(3 * day))];
    const s = fold(listThenNoReply);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'open', leftOut: null, scoredSeq: null });
    expect(s.outcomes[ridOf(1)]).toMatchObject({ count: 2, scored: null, confirmed: false });
    // M1: without the list reply the list `no-reply` does not score either (the row cannot tell a repeated message from silence).
    const listOnly = fold([...head(), ...silent(1, type), ev.outcome(1, 'no-reply', 'list', NO_REPLY, at(3 * day))]);
    expect(listOnly.silentChecks[ridOf(1)]).toMatchObject({ result: 'open', scoredSeq: null });
    expect(listOnly.outcomes[ridOf(1)]).toMatchObject({ count: 1, scored: null, confirmed: false });
    // Read on the thread, the same `no-reply` scores: alone, after the list `no-reply`, and after a reply seen in the list.
    expect(fold([...head(), ...silent(1, type), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(3 * day))]).silentChecks[ridOf(1)]!.result).toBe(alone);
    const settled = fold([...listThenNoReply, ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(3 * day + 60))]);
    expect(settled.silentChecks[ridOf(1)]).toMatchObject({ result: alone, outcome: 'no-reply' });
    expect(settled.outcomes[ridOf(1)]!.scored).toMatchObject({ outcome: 'no-reply', basis: 'thread' });
    const confirmed = fold([...listThenNoReply, ev.outcome(1, 'replied', 'thread', REPLIED, at(4 * day))]);
    expect(confirmed.silentChecks[ridOf(1)]).toMatchObject({ result: byThread, outcome: 'replied' });
    expect(confirmed.outcomes[ridOf(1)]!.scored).toMatchObject({ outcome: 'replied', basis: 'thread' });
  });

  it('never confirmed: "not observed" at 30 days, and a thread read after that leaves it out', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'list', REPLIED, at(60)), ev.outcome(1, 'no-reply', 'list', NO_REPLY, at(3 * day))];
    expect(dmCounts(recs, at(29 * day)).silent).toMatchObject({ open: 1, misses: 0, awaitingAnswer: 0 });
    expect(dmCounts(recs, at(31 * day)).silent).toMatchObject({ open: 0, notObserved: 1, misses: 0 });
    expect(fold([...recs, ev.outcome(1, 'replied', 'thread', REPLIED, at(31 * day))]).silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'late-outcome' });
  });
});

// ── L4 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L4): eligible. Scorable means a CONFIRMING basis, and every guard must be exactly false', () => {
  const ok: EligibilityInput = {
    answer: 'settle', action: 'reply', edgeChecks: 0, held: false, inView: false, killSwitch: false, planted: false, listed: true, anchored: true, observedAt: at(1), rulingAt: at(2),
    outcomes: [{ outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] }, { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] }],
  };

  it('an action whose only outcome is read from the list (or the invitations page) can never be scored: unscorable', () => {
    expect(eligible(ok)).toEqual({ eligible: true });
    for (const bases of [['list'], ['invitations'], ['list', 'invitations'], []]) {
      expect(eligible({ ...ok, outcomes: [{ outcome: 'replied', bases, actions: ['reply'] }] }), bases.join()).toEqual({ eligible: false, reason: 'unscorable' });
    }
    // Changed 12/3 after review (M1): `no-reply` scores only when it can be read on the thread. Declared for the list alone, `skip` is unscorable.
    expect(eligible({ ...ok, action: 'skip' })).toEqual({ eligible: true });
    expect(canScore({ outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip'] }, 'skip')).toBe(true);
    expect(canScore({ outcome: 'no-reply', bases: ['list'], actions: ['skip'] }, 'skip')).toBe(false);
    expect(eligible({ ...ok, action: 'skip', outcomes: [{ outcome: 'no-reply', bases: ['list'], actions: ['skip', 'archive'] }] })).toEqual({ eligible: false, reason: 'unscorable' });
    expect(canScore({ outcome: 'accepted', bases: ['connections'], actions: ['accept'] }, 'accept')).toBe(true);
    expect(canScore({ outcome: 'accepted', bases: ['connections'], actions: ['accept'] }, 'ignore')).toBe(false);
  });

  it.each([['planted', 'planted'], ['held', 'held'], ['inView', 'in-view'], ['killSwitch', 'killswitch']] as const)('`%s` left out, null or any value but false: not eligible, reason named', (field, reason) => {
    for (const v of [undefined, null, 0, '', 'false']) {
      expect(eligible({ ...ok, [field]: v } as never), String(v)).toEqual({ eligible: false, reason });
    }
    const { [field]: _, ...without } = ok;
    expect(eligible(without as never)).toEqual({ eligible: false, reason });
  });

  it('the other inputs fail closed too: edge checks, the two times, the action, the outcome set', () => {
    expect(eligible({ ...ok, edgeChecks: undefined } as never)).toEqual({ eligible: false, reason: 'validation' });
    expect(eligible({ ...ok, rulingAt: undefined } as never)).toEqual({ eligible: false, reason: 'late' });
    expect(eligible({ ...ok, observedAt: undefined } as never)).toEqual({ eligible: false, reason: 'late' });
    expect(eligible({ ...ok, action: undefined } as never)).toEqual({ eligible: false, reason: 'unscorable' });
    expect(eligible({ ...ok, outcomes: undefined } as never)).toEqual({ eligible: false, reason: 'unscorable' });
  });

  it('adapt\'s guards are strict as well: a guard left out or undefined keeps the evidence', () => {
    const eight = Array.from({ length: 8 }, (_, i) => mk(i, 'accept'));
    for (const g of Object.keys(NO_GUARDS) as (keyof AdaptGuards)[]) {
      expect(adaptOn(eight, { ...NO_GUARDS, [g]: undefined } as never), g).toEqual(EVIDENCE);
      const { [g]: _, ...without } = NO_GUARDS;
      expect(adaptOn(eight, without as never), g).toEqual(EVIDENCE);
    }
    expect(adaptOn(eight, null as never)).toEqual(EVIDENCE);
  });
});

// ── L5 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L5): epochs and draws', () => {
  const start = [ev.seat()];
  const SEED_3 = createHash('sha256').update('epoch 3 seed').digest('hex') as typeof SEED;

  it('the commitment is bound to the person and the epoch', () => {
    const want = sha(Buffer.concat([Buffer.from(`bantuo/seed/v1\n${PERSON}\n1\n`, 'utf8'), Buffer.from(SEED, 'hex')]));
    expect(seedHash(SEED, PERSON, 1)).toBe(want);
    expect(seedHash(SEED, PERSON, 2)).not.toBe(want);
    expect(seedHash(SEED, '7f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d', 1)).not.toBe(want);
    expect(want).not.toBe(sha(Buffer.from(SEED, 'hex')));
    expect(() => seedHash(SEED, 'someone', 1)).toThrow();
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => seedHash(SEED, PERSON, bad)).toThrow();
    expect(() => seedHash('abc', PERSON, 1)).toThrow();
  });

  it('an epoch closes only with the seed committed for THAT epoch and person: the unbound hash, or another epoch\'s, is refused', () => {
    const open2 = (hash: string): EventRecord => { const e = ev.epochOpened(2, SEED_2, 100, at(7 * day)); return { ...e, payload: { ...e.payload, seedHash: hash } }; };
    const first = [...start, ev.epochOpened(), ev.epochClosed()];
    expect(() => fold([...first, open2(seedHash(SEED_2, PERSON, 2)), ev.epochClosed(2, SEED_2, at(14 * day))])).not.toThrow();
    // 12/4 (V4): epoch 2's hash is the one epoch 1 committed to, so a wrong hash is refused when epoch 2 OPENS, before any close.
    expect(() => fold([...first, open2(sha(Buffer.from(SEED_2, 'hex'))), ev.epochClosed(2, SEED_2, at(14 * day))])).toThrow(/not the one epoch 1 committed to/);
    expect(() => fold([...first, open2(seedHash(SEED_2, PERSON, 1)), ev.epochClosed(2, SEED_2, at(14 * day))])).toThrow(/not the one epoch 1 committed to/);
    // Epoch 1 has no epoch before it: a close with a seed that is not its own is refused at the close, as before.
    expect(() => fold([...start, ev.epochOpened(), ev.epochClosed(1, SEED_2)])).toThrow(/not the one its opening committed to/);
  });

  it('a seed hash already used by an earlier epoch is refused, however far back', () => {
    const two = [...start, ev.epochOpened(), ev.epochClosed(), ev.epochOpened(2, SEED_2, 100, at(7 * day)), ev.epochClosed(2, SEED_2, at(14 * day))];
    const reuse = (hashOf: number, seed: string): EventRecord => { const e = ev.epochOpened(3, SEED_3, 100, at(14 * day)); return { ...e, payload: { ...e.payload, seedHash: seedHash(seed, PERSON, hashOf) } }; };
    expect(() => fold([...two, ev.epochOpened(3, SEED_3, 100, at(14 * day))])).not.toThrow();
    expect(() => fold([...two, reuse(1, SEED)])).toThrow(/its seed hash is epoch 1's/);
    expect(() => fold([...two, reuse(2, SEED_2)])).toThrow(/its seed hash is epoch 2's/);
    // 12/4 (V4): nor may an epoch commit the NEXT one to a hash that was used or promised before, or to its own.
    const promise = (hash: string): EventRecord => { const e = ev.epochOpened(3, SEED_3, 100, at(14 * day)); return { ...e, payload: { ...e.payload, nextSeedHash: hash } }; };
    expect(() => fold([...two, promise(seedHash(SEED, PERSON, 1))])).toThrow(/commits the next epoch to is already epoch 1's/);
    expect(() => fold([...two, promise(seedHash(SEED_3, PERSON, 3))])).toThrow(/commits the next epoch to is already epoch 3's/);
  });

  it('a seed already revealed by an earlier epoch is refused when it is revealed again', () => {
    const recs = [...start, ev.epochOpened(), ev.epochClosed(), ev.epochOpened(2, SEED_2, 100, at(7 * day)), ev.epochClosed(2, SEED_2, at(14 * day)),
      ev.epochOpened(3, SEED, 100, at(14 * day)), ev.epochClosed(3, SEED, at(21 * day))];
    // Epoch 2 commits epoch 3 to epoch 1's seed (under epoch 3's number: another hash), so the opening passes and the close is what shows it.
    recs[3] = ev.epochOpened(2, SEED_2, 100, at(7 * day), SEED);
    expect(() => fold(recs.slice(0, -1))).not.toThrow();
    expect(() => fold(recs)).toThrow(/its seed was epoch 1's/);
  });

  it('a draw whose ruling was recorded before its epoch opened is refused', () => {
    const recs = [...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.epochClosed(1, SEED, at(7 * day)), ev.epochOpened(2, SEED_2, 100, at(7 * day)),
      ev.drawn(1, DM_REPLY, { epoch: 2, dueAt: at(10 * day) }, at(7 * day + 1))];
    expect(() => fold(recs)).toThrow(/before epoch 2 opened/);
    // And after its own epoch closed: the epoch is not open at the draw.
    expect(() => fold([...recs.slice(0, -1), ev.drawn(1, DM_REPLY, { epoch: 1, dueAt: at(10 * day) }, at(7 * day + 1))])).toThrow(/epoch 1, which is not open/);
    // Recorded in epoch 2, drawn in epoch 2: accepted.
    expect(() => fold([...recs.slice(0, -1), ev.item(2, 'dm', at(7 * day + 1)), ev.ruling(2, DM_REPLY, {}, at(7 * day + 2)),
      ev.drawn(2, DM_REPLY, { epoch: 2, dueAt: at(10 * day) }, at(7 * day + 2))])).not.toThrow();
  });

  it('the rate has a core cap of 200 in a thousand: the event, the fold and the draw refuse more', () => {
    expect(PER_MILLE_MAX).toBe(200);
    expect(() => validateEvent(ev.epochOpened(1, SEED, 200))).not.toThrow();
    expect(() => validateEvent(ev.epochOpened(1, SEED, 201))).toThrow(/BAD_PAYLOAD.*silentPerMille/);
    expect(() => fold([...start, ev.epochOpened(1, SEED, 300)])).toThrow(/silentPerMille/);
    expect(() => isDrawn(0, 201)).toThrow();
  });
});

// ── L6 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L6): "scored once" names one observation: the first confirmed SCORABLE one', () => {
  it('a confirmed outcome that matches no action comes first: the check stays open, and `scored` is the later outcome the check was scored on', () => {
    const recs = [...head(), ...silent(1, INVITE_ACCEPT), ev.outcome(1, 'seen', 'connections', [], at(60))];
    const open = fold(recs);
    expect(open.silentChecks[ridOf(1)]).toMatchObject({ result: 'open', scoredSeq: null });
    expect(open.outcomes[ridOf(1)]).toMatchObject({ confirmed: true, scored: null });
    const s = fold([...recs, ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(90))]);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'match', outcome: 'accepted' });
    expect(s.outcomes[ridOf(1)]!.scored).toMatchObject({ outcome: 'accepted', seq: s.silentChecks[ridOf(1)]!.scoredSeq });
  });

  it('a check that is already left out is never given a scored observation, even by an outcome whose event carries an earlier time', () => {
    // 12/4 (V3): a log's times never go back, so such a log no longer folds at all; the reducer is asked event by event.
    const recs = [...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'list', REPLIED, at(31 * day)), ev.outcome(1, 'replied', 'thread', REPLIED, at(4 * day))];
    expect(() => foldAll(chainAsGiven(recs))).toThrow(/is before the time of the event before it/);
    let s = emptyState();
    for (const e of chainAsGiven(recs)) s = applyEvent(s, e);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'late-outcome' });
    expect(s.outcomes[ridOf(1)]).toMatchObject({ count: 2, confirmed: true, scored: null });
  });

  it('for every silent ruling: `scored` is set exactly when the check is a match or a mismatch (held after the draw: neither)', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.hold(1), ev.outcome(1, 'replied', 'thread', REPLIED, at(60)),
      ...silent(2, DM_REPLY), ev.outcome(2, 'replied', 'thread', REPLIED, at(60)), ...silent(3, DM_REPLY), ev.outcome(3, 'replied', 'list', REPLIED, at(60))];
    const s = fold(recs);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', leftOut: 'held' });
    for (const n of [1, 2, 3]) {
      const k = s.silentChecks[ridOf(n)]!;
      expect(s.outcomes[ridOf(n)]!.scored !== null, String(n)).toBe(k.result === 'match' || k.result === 'mismatch');
    }
  });
});

// ── L7 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L7): a pattern window is of one channel, and a pattern key is made from its evidence action', () => {
  it('eight contrary cases of the same kind and key on another channel do not adapt this one', () => {
    const elsewhere = Array.from({ length: 8 }, (_, i) => mk(i, 'accept', { channel: 'email' }));
    expect(adaptOn(elsewhere)).toEqual(EVIDENCE);
    expect(patternWindow(elsewhere, { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 1000, now: NOW })).toEqual([]);
    expect(patternWindow(elsewhere, { channel: 'email', kind: 'invite', patternKey: KEY, beforeSeq: 1000, now: NOW })).toHaveLength(8);
    expect(casesOf([...head(), ...shown(1, INVITE_IGNORE, key('ignore')), ev.acted(1, 'accepted', 'accept', false)])).toMatchObject([{ channel: 'linkedin' }]);
  });

  it('the fold refuses a verdict whose pattern key does not start with its evidence action', () => {
    const v = (patternKey: string) => () => fold([...head(), ...shown(1, INVITE_IGNORE, { patternKey, evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' })]);
    expect(v('ignore-n0-m1')).not.toThrow();
    expect(v('ignore')).not.toThrow();
    expect(v('accept-n0-m1')).toThrow(/is not made from the evidence action ignore/);
    expect(v('ignored')).toThrow(/is not made from the evidence action/);
    expect(v('n0-ignore')).toThrow(/is not made from the evidence action/);
  });
});

// ── L8 ────────────────────────────────────────────────────────────────────────────────────

describe('L8: the cases a verdict saw are the cases of the PREFIX fold, not the final state filtered by seq', () => {
  it('a case decided by a mark, and later by an outcome: between the two events only the prefix fold has it', () => {
    const recs = [...head(), ...shown(1, INVITE_IGNORE, key('ignore')), ev.acted(1, 'ignored', 'ignore', true, at(60)),
      ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(2 * day), { patternKey: KEY })];
    const events = chain(recs);
    const markSeq = recs.length - 1;
    const outcomeSeq = recs.length;
    const final = patternCases(foldAll(events), markActionsOf(recs));
    expect(final).toMatchObject([{ decidedBy: 'outcome', decidedAction: 'accept', decidedSeq: outcomeSeq }]);
    // A verdict issued between the mark and the outcome saw the mark's decision.
    expect(patternCasesAt(events, outcomeSeq)).toMatchObject([{ decidedBy: 'mark', decidedAction: 'ignore', decidedSeq: markSeq }]);
    // Filtering the final state by seq loses the case altogether: this is the mistake.
    expect(final.filter((c) => c.decidedSeq < outcomeSeq)).toEqual([]);
    expect(patternCasesAt(events, outcomeSeq + 1)).toEqual(final);
    expect(patternCasesAt(events, markSeq)).toEqual([]);
  });
});

// ── L9 ────────────────────────────────────────────────────────────────────────────────────

describe('GUARD (L9): an outcome\'s `observedAt` is whole seconds, on the wire and in the log', () => {
  it('a fraction of a second is refused by both validators; `toWholeSecond` is what the edge calls', () => {
    const wire = { itemId: itemOf(1), rulingId: ridOf(1), outcome: 'replied', basis: 'thread', observedAt: at(60) };
    expect(Outcome.safeParse(wire).success).toBe(true);
    for (const frac of ['2026-12-07T10:00:00.5Z', '2026-12-07T10:00:00.000001Z', '2026-12-07T10:00:00.000Z']) {
      expect(Outcome.safeParse({ ...wire, observedAt: frac }).success, frac).toBe(false);
      expect(() => validateEvent(ev.outcome(1, 'replied', 'thread', REPLIED, frac)), frac).toThrow(/BAD_PAYLOAD.*observedAt/);
      expect(toWholeSecond(frac)).toBe('2026-12-07T10:00:00Z');
      expect(Outcome.safeParse({ ...wire, observedAt: toWholeSecond(frac) }).success).toBe(true);
    }
    expect(toWholeSecond(at(60))).toBe(at(60));
    expect(() => toWholeSecond('yesterday')).toThrow();
  });
});

// ── Mutations the first test suite did not catch ──────────────────────────────────────────

describe('GUARD: three mutations that survived the first suite', () => {
  it('a draw on a voided ruling is refused', () => {
    expect(() => fold([...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), voided(1, at(2)), ev.drawn(1, DM_REPLY)])).toThrow(/a voided ruling is never silent/);
  });

  it('adapt\'s tie rule: the action of the most recent contrary case wins; a majority beats recency', () => {
    const win = (pattern: string) => adaptOn([...pattern].map((ch, i) => mk(i, ch === 'a' ? 'accept' : ch === 'l' ? 'leave' : 'ignore'))).shownAction;
    expect(win('aaalllss')).toBe('leave');
    expect(win('lllaaass')).toBe('accept');
    expect(win('alalalss')).toBe('leave');
    expect(win('lalalass')).toBe('accept');
    expect(win('aaaallss')).toBe('accept');
    expect(win('llaaaass')).toBe('accept');
  });

  it('a blind card (its verdict does not show the ruling) stays out of the approvals block', () => {
    const blind = [...head(), ...shown(1, DM_REPLY, { showsRuling: false }), ev.outcome(1, 'replied', 'thread', REPLIED, at(60), { draftClass: 'as-written', distancePct: 0 })];
    // It is in no block at all: not a silent check, not an approval.
    const { state, markActions } = withMarks(blind);
    expect(state.outcomes[ridOf(1)]).toMatchObject({ distancePct: 0 });
    expect(measures(state, { now: at(10 * day), markActions })).toEqual([]);
    // The same log with the ruling shown is one approval.
    const open = [...head(), ...shown(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(60), { draftClass: 'as-written', distancePct: 0 })];
    expect(dmCounts(open, at(10 * day)).shown).toMatchObject({ rulings: 1, proposals: { same: 1, different: 0 } });
  });

  it('adapt: a window whose contrary cases were recorded under another evidence action names no action, so the evidence stands', () => {
    const other = Array.from({ length: 8 }, (_, i) => mk(i, 'ignore', { evidenceAction: 'accept' }));
    expect(adaptOn(other)).toEqual(EVIDENCE);
  });
});
