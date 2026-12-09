import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adapt, ADAPT_PROMOTES, GONE_CONTRADICTS, habitNote, mayPromote, PATTERN_KEYED_MAX, patternCases, patternCasesAt, patternFeatureWords, patternHabit, patternState, patternWindow,
  type AdaptGuards, type AdaptInput, type PatternCase,
} from '../src/adapt.ts';
import { emptyState, foldAll, type FoldState } from '../src/folds/index.ts';
import { markActionsOf } from '../src/folds/measures.ts';
import type { Hex256 } from '../src/hash.ts';
import { idem } from '../src/idempotency.ts';
import { rulingId } from '../src/ids.ts';
import type { EventRecord } from '../src/record.ts';
import { ADAPT_KINDS } from '../src/wire.ts';
import { ACCEPTED, at, cardOf, chain, contentOf, ev, GONE, head, INVITE_ACCEPT, INVITE_IGNORE, itemOf, ridOf, shown } from './p5-fixtures.ts';

/** D4 (12/5): the time a window is read at, and when the fixtures' items were received (a day before). */
const NOW = '2026-12-08T09:00:00Z';
const RECEIVED = '2026-12-07T09:01:00Z';
const senderOf = (i: number) => String(i + 1).padStart(64, '0');

/**
 * The review of 12/3 on T4 P5 piece F (PR #11487), the parts that are core's: M2 (an item
 * ever held is in no window), M4 (one case per item and observation), L4 (a mark cannot
 * contradict a `gone`), M5's cap, and the table M1's decision will be made in
 * (`ADAPT_PROMOTES`). Every guard here was broken on purpose in the source and its test
 * seen to fail (the PR lists them).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const casesOf = (recs: readonly EventRecord[]) => patternCases(fold(recs), markActionsOf(recs));
const keyed = (evidenceAction: string) => ({ patternKey: `${evidenceAction}-n0-m1`, evidenceAction, shownAction: evidenceAction, shapedBy: 'evidence' });
const KEY = 'ignore-n0-m1';

/** A second ruling of item n's first observation, under another tuple: its own ruling id. */
const TH2 = h('a second tuple');
const rid2 = (n: number) => rulingId(itemOf(n), 1, contentOf(n), TH2);
const withRid2 = (n: number, r: EventRecord, key: string): EventRecord => ({ ...r, idempotency_key: key, payload: { ...r.payload, rulingId: rid2(n) } });
const ruling2 = (n: number, decisionType: string, t = at(4)): EventRecord => {
  const r = ev.ruling(n, decisionType, { tupleHash: TH2 }, t);
  return withRid2(n, r, idem.ruling(itemOf(n), 1, contentOf(n), TH2));
};
const verdict2 = (n: number, over: Record<string, unknown>, t = at(4)): EventRecord => withRid2(n, ev.verdict(n, over, t), idem.verdict(rid2(n) as never));
const outcome2 = (n: number, name: string, actions: string[], t: string, over: Record<string, unknown>): EventRecord =>
  withRid2(n, ev.outcome(n, name, 'connections', actions, t, over), idem.outcome(rid2(n), name, 'connections'));

describe('M4: one decision is one case (one case per item and observation: the latest keyed ruling)', () => {
  /** Item n ruled `ignore` twice, under two tuples, both verdicts keyed; the card names the second; the person accepts once. */
  const twice = (n: number, second = INVITE_IGNORE): EventRecord[] => {
    const k2 = keyed(second.split('.')[2]!);
    return [
      ev.item(n, 'invite'), ev.ruling(n, INVITE_IGNORE), ev.verdict(n, keyed('ignore')),
      ruling2(n, second), verdict2(n, k2),
      ev.cardOpened(n, 'invite', { rulingId: rid2(n) }, at(5)),
      // ONE act of the person, observed once, posted for both rulings.
      ev.outcome(n, 'accepted', 'connections', ACCEPTED, at(90 + n), { patternKey: KEY }),
      outcome2(n, 'accepted', ACCEPTED, at(90 + n), { patternKey: k2.patternKey }),
    ];
  };

  it('GUARD: 4 invites, each ruled under a second tuple, with one outcome posted for both rulings, are 4 cases: they cannot fill a window of 8', () => {
    const recs = [...head(), ...[1, 2, 3, 4].flatMap((n) => twice(n))];
    const cases = casesOf(recs);
    expect(cases).toHaveLength(4);
    // The case is the LATEST keyed ruling's; the earlier ruling contributes nothing.
    expect(cases.map((c) => c.rulingId).sort()).toEqual([1, 2, 3, 4].map(rid2).sort());
    expect(cases.map((c) => [c.itemId, c.observation])).toEqual([1, 2, 3, 4].map((n) => [itemOf(n), 1]));
    const at8 = { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 10_000, now: NOW };
    expect(patternWindow(cases, at8)).toHaveLength(4);
    expect(patternState(cases, at8)).toBe('evidence');
    expect(habitNote({ ...at8, evidenceAction: 'ignore', cases, keyedRulings: 8, guards: NO_GUARDS })).toBeNull();
  });

  it('the earlier ruling contributes nothing under ANY key: re-ruled with another action, the first key has no case of the item', () => {
    const recs = [...head(), ...twice(1, INVITE_ACCEPT)];
    const cases = casesOf(recs);
    expect(cases).toMatchObject([{ rulingId: rid2(1), patternKey: 'accept-n0-m1', evidenceAction: 'accept', decidedAction: 'accept' }]);
    expect(cases.filter((c) => c.patternKey === KEY)).toEqual([]);
  });

  it('GUARD (A5, 12/5): a second ruling on the same observation does NOT erase a decided case: the case is the latest ruling that IS decided (prefixes)', () => {
    const recs = [...head(), ...shown(1, INVITE_IGNORE, keyed('ignore')), ev.acted(1, 'accepted', 'accept', false, at(3)),
      ruling2(1, INVITE_IGNORE), verdict2(1, keyed('ignore'))];
    const events = chain(recs);
    const second = events.length;
    expect(patternCasesAt(events, second)).toMatchObject([{ rulingId: ridOf(1), decidedBy: 'mark', decidedAction: 'accept' }]);
    // Before 12/5 the case was gone here: re-posting a ruling under another tuple took a decided case out of every window.
    expect(patternCasesAt(events, second + 1)).toMatchObject([{ rulingId: ridOf(1), decidedBy: 'mark', decidedAction: 'accept' }]);
    // Once the LATER ruling is decided too, the case is the later ruling's: still one case for the item and observation.
    const both = chain([...recs, outcome2(1, 'accepted', ACCEPTED, at(95), { patternKey: KEY })]);
    expect(patternCasesAt(both, both.length + 1)).toMatchObject([{ rulingId: rid2(1), decidedBy: 'outcome', decidedAction: 'accept' }]);
  });

  it('a ruling of another observation, and a ruling with no key, replace nothing', () => {
    const escalated = [...head(), ...shown(1, INVITE_IGNORE, keyed('ignore')), ev.acted(1, 'accepted', 'accept', false, at(3)),
      withRid2(1, ev.ruling(1, INVITE_IGNORE, { tupleHash: TH2, answer: 'needs-you' }, at(4)), idem.ruling(itemOf(1), 1, contentOf(1), TH2)), verdict2(1, { reason: 'answer' })];
    expect(casesOf(escalated)).toMatchObject([{ rulingId: ridOf(1) }]);
  });
});

describe('M2: an item that was EVER held is in no window', () => {
  const marked = (n: number): EventRecord[] => [...shown(n, INVITE_IGNORE, keyed('ignore')), ev.acted(n, 'accepted', 'accept', false, at(10 + n))];

  it('GUARD: a hold raised after the case was decided takes it out, from that event on; a released hold still does', () => {
    const recs = [...head(), ...marked(1), ...marked(2), ev.hold(1, at(30))];
    const events = chain(recs);
    expect(patternCasesAt(events, events.length).map((c) => c.rulingId).sort()).toEqual([ridOf(1), ridOf(2)].sort());
    expect(patternCasesAt(events, events.length + 1).map((c) => c.rulingId)).toEqual([ridOf(2)]);
    // Released: the hold fold keeps the row, closed. The item stays out.
    const state = foldAll(events);
    const released: FoldState = { ...state, holds: { [itemOf(1)]: { ...state.holds[itemOf(1)]!, open: false, releasedSeq: 99 } } };
    expect(patternCases(released, markActionsOf(recs)).map((c) => c.rulingId)).toEqual([ridOf(2)]);
  });

  it('GUARD: a mark made on a card of an item held BEFORE its ruling decides no case either', () => {
    const state = fold([...head(), ...marked(1)]);
    const held: FoldState = { ...state, holds: { [itemOf(1)]: { holdId: 'x', itemId: itemOf(1), n: 1, reason: 'trigger', raisedBy: 's', open: false, releasedSeq: 3, raisedSeq: 2, lastSeq: 3 } } };
    expect(patternCases(state, { [cardOf(1)]: 'accept' })).toHaveLength(1);
    expect(patternCases(held, { [cardOf(1)]: 'accept' })).toEqual([]);
  });
});

describe('L4: a mark cannot contradict a `gone`', () => {
  const NONE: string[] = [];
  /** Manifest 0.4.0: `gone` names no action, so it is recorded and never scored. */
  const goneUnscored = (n: number) => ev.outcome(n, 'gone', 'connections', NONE, at(90), { patternKey: KEY });

  it('GUARD: with a `gone` that names no action, a mark that says "accept" decides nothing; a mark that says "ignore" decides the case as before', () => {
    expect([...GONE_CONTRADICTS]).toEqual(['accept']);
    const base = [...head(), ...shown(1, INVITE_IGNORE, keyed('ignore')), goneUnscored(1)];
    expect(fold(base).outcomes[ridOf(1)]).toMatchObject({ scored: null, seen: ['gone:connections'] });
    expect(casesOf([...base, ev.acted(1, 'accepted', 'accept', false, at(95))])).toEqual([]);
    expect(casesOf([...base, ev.acted(1, 'ignored', 'ignore', true, at(95))])).toMatchObject([{ decidedAction: 'ignore', decidedBy: 'mark' }]);
    // The same in the other order: marked "accepted" first, then seen to be gone.
    const first = [...head(), ...shown(1, INVITE_IGNORE, keyed('ignore')), ev.acted(1, 'accepted', 'accept', false, at(60))];
    expect(casesOf(first)).toMatchObject([{ decidedAction: 'accept' }]);
    expect(casesOf([...first, goneUnscored(1)])).toEqual([]);
    // Without a `gone`, the mark decides it.
    expect(casesOf([...head(), ...shown(1, INVITE_IGNORE, keyed('ignore')), ev.acted(1, 'accepted', 'accept', false, at(95))])).toHaveLength(1);
  });

  it('a `gone` recorded under ANOTHER ruling of the item counts: the item is what left the list', () => {
    const recs = [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE), ev.verdict(1, { reason: 'shadow' }), goneUnscoredNoKey(1),
      ruling2(1, INVITE_IGNORE), verdict2(1, keyed('ignore')), ev.cardOpened(1, 'invite', { rulingId: rid2(1) }, at(100)),
      withRid2(1, ev.acted(1, 'accepted', 'accept', false, at(101)), idem.cardActed(cardOf(1)))];
    expect(casesOf(recs)).toEqual([]);
    // The same where that `gone` names its own actions (ignore): a mark on the later ruling's card must be one of them.
    const named = (markId: string, action: string) => [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE), ev.verdict(1, { reason: 'shadow' }),
      ev.outcome(1, 'gone', 'connections', GONE, at(90)),
      ruling2(1, INVITE_ACCEPT), verdict2(1, keyed('accept')), ev.cardOpened(1, 'invite', { rulingId: rid2(1) }, at(100)),
      withRid2(1, ev.acted(1, markId, action, action === 'accept', at(101)), idem.cardActed(cardOf(1)))];
    expect(casesOf(named('left', 'leave'))).toEqual([]);
    expect(casesOf(named('ignored', 'ignore'))).toMatchObject([{ rulingId: rid2(1), decidedAction: 'ignore', decidedBy: 'mark' }]);
  });

  it('with a `gone` that names its actions (a later manifest), the mark must be one of them, as before', () => {
    const gone = ev.outcome(1, 'gone', 'connections', GONE, at(90), { patternKey: KEY });
    const base = [...head(), ...shown(1, INVITE_IGNORE, keyed('ignore')), gone];
    expect(casesOf([...base, ev.acted(1, 'accepted', 'accept', false, at(95))])).toEqual([]);
    expect(casesOf([...base, ev.acted(1, 'ignored', 'ignore', true, at(95))])).toMatchObject([{ decidedAction: 'ignore', decidedBy: 'outcome' }]);
  });
});
const goneUnscoredNoKey = (n: number) => ev.outcome(n, 'gone', 'connections', [], at(90));

describe('item-local: the cases of a state cut down to some items are those items\' cases in the whole state', () => {
  it('for a log with marks, outcomes, a held item, a re-ruled item and a contradicted mark', () => {
    const recs = [...head(),
      ...shown(1, INVITE_IGNORE, keyed('ignore')), ev.acted(1, 'accepted', 'accept', false, at(11)),
      ...shown(2, INVITE_IGNORE, keyed('ignore')), ev.acted(2, 'ignored', 'ignore', true, at(12)), ev.hold(2, at(30)),
      ...shown(3, INVITE_IGNORE, keyed('ignore')), ev.outcome(3, 'accepted', 'connections', ACCEPTED, at(90), { patternKey: KEY }),
      ...shown(4, INVITE_IGNORE, keyed('ignore')), ev.outcome(4, 'gone', 'connections', [], at(90), { patternKey: KEY }), ev.acted(4, 'accepted', 'accept', false, at(95)),
      ...shown(5, INVITE_IGNORE, keyed('ignore')), ev.acted(5, 'accepted', 'accept', false, at(13)), ruling2(5, INVITE_ACCEPT, at(14)), verdict2(5, keyed('accept'), at(14)),
    ];
    const state = fold(recs);
    const marks = markActionsOf(recs);
    const whole = patternCases(state, marks);
    // Item 5 was marked under its first ruling and then ruled again, undecided: its case stays the first ruling's (A5, 12/5).
    expect(whole.map((c) => c.itemId)).toEqual([itemOf(1), itemOf(5), itemOf(3)]);
    const cut = (items: readonly string[]): FoldState => {
      const s = emptyState();
      const rids = Object.values(state.rulings).filter((r) => items.includes(r.itemId)).map((r) => r.rulingId);
      for (const id of items) { if (state.items[id]) s.items[id] = state.items[id]!; if (state.holds[id]) s.holds[id] = state.holds[id]!; }
      for (const rid of rids) for (const f of ['rulings', 'verdicts', 'outcomes', 'silentChecks'] as const) if (state[f][rid]) (s[f] as Record<string, unknown>)[rid] = state[f][rid];
      for (const c of Object.values(state.cards)) if (c.rulingId !== null && rids.includes(c.rulingId)) s.cards[c.cardId] = c;
      return s;
    };
    for (const items of [[1], [2], [3], [4], [5], [1, 4], [2, 3, 5], [1, 2, 3, 4, 5]]) {
      const ids = items.map(itemOf) as string[];
      expect(patternCases(cut(ids), marks), String(items)).toEqual(whole.filter((c) => ids.includes(c.itemId)));
    }
  });
});

// ── adapt: the cap, the table and the history note ────────────────────────────────────────

const NO_GUARDS: AdaptGuards = { held: false, instruction: false, trigger: false, doNotEngage: false, validationFailed: false, escalated: false };
const A_KEY = 'accept-n0-m1';
/** Decided cases of one invite key, oldest first: what the evidence said (`evidenceAction`) and what the person did each time. */
const casesOfKind = (did: readonly string[], evidenceAction: string, key: string, kind = 'invite'): PatternCase[] => did.map((d, i) => ({
  rulingId: ridOf(i + 1), itemId: itemOf(i + 1), observation: 1, channel: 'linkedin', kind, patternKey: key, evidenceAction,
  decidedAction: d, decidedBy: 'mark' as const, decidedSeq: 10 + i, sender: senderOf(i), observedAt: RECEIVED, shownAction: 'accept', shapedBy: 'evidence' as const, exception: false, slip: false,
}));
const n = (count: number, action: string) => Array.from({ length: count }, () => action);
/** Evidence said accept; the person ignored `ignored` of the last 8 (the contrary ones first). The direction that may flip. */
const towardIgnore = (ignored: number, more: readonly string[] = []) => casesOfKind([...n(ignored, 'ignore'), ...n(8 - ignored, 'accept'), ...more], 'accept', A_KEY);
/** Evidence said ignore; the person accepted `accepted` of the last 8. The direction that never flips. */
const towardAccept = (accepted: number, more: readonly string[] = []) => casesOfKind([...n(accepted, 'accept'), ...n(8 - accepted, 'ignore'), ...more], 'ignore', KEY);
const input = (cases: PatternCase[], over: Partial<AdaptInput> = {}): AdaptInput => ({
  channel: 'linkedin', kind: 'invite', patternKey: cases[0]?.patternKey ?? KEY, evidenceAction: cases[0]?.evidenceAction ?? 'ignore', cases, beforeSeq: 1000, now: NOW, keyedRulings: 8,
  guards: NO_GUARDS, ...over,
});
const SAYS_IGNORE = { shownAction: 'ignore', shapedBy: 'evidence' };
const SAYS_ACCEPT = { shownAction: 'accept', shapedBy: 'evidence' };
const FLIPPED_TO_IGNORE = { shownAction: 'ignore', shapedBy: 'choices' };

describe('M5: a key over its cap no longer adapts', () => {
  it('GUARD: at the cap it adapts; one more keyed verdict and it is the evidence, whatever the window says; and no note either', () => {
    expect(PATTERN_KEYED_MAX).toBe(5000);
    expect(adapt(input(towardIgnore(8), { keyedRulings: PATTERN_KEYED_MAX }))).toEqual(FLIPPED_TO_IGNORE);
    expect(adapt(input(towardIgnore(8), { keyedRulings: PATTERN_KEYED_MAX + 1 }))).toEqual(SAYS_ACCEPT);
    expect(habitNote(input(towardAccept(8), { keyedRulings: PATTERN_KEYED_MAX }))).not.toBeNull();
    expect(habitNote(input(towardAccept(8), { keyedRulings: PATTERN_KEYED_MAX + 1 }))).toBeNull();
  });

  it('GUARD (fails closed): a count that is missing or is not a whole number from 0 keeps the evidence', () => {
    for (const bad of [undefined, null, Number.NaN, -1, 7.5, '8', Number.POSITIVE_INFINITY]) {
      expect(adapt(input(towardIgnore(8), { keyedRulings: bad as never })), String(bad)).toEqual(SAYS_ACCEPT);
    }
    const { keyedRulings: _k, ...without } = input(towardIgnore(8));
    expect(adapt(without as AdaptInput)).toEqual(SAYS_ACCEPT);
  });
});

describe('ADAPT_PROMOTES (M1; the founder, 12/3: option B): a card flips only toward the kind\'s non-engaging action', () => {
  it('the table: an invite toward ignore, a follower toward skip, and nothing else', () => {
    expect(ADAPT_PROMOTES).toEqual({ invite: ['ignore'], follower: ['skip'] });
    expect(Object.keys(ADAPT_PROMOTES).sort()).toEqual([...ADAPT_KINDS].sort());
    expect([mayPromote('invite', 'ignore'), mayPromote('follower', 'skip')]).toEqual([true, true]);
    for (const [kind, action] of [['invite', 'accept'], ['invite', 'leave'], ['invite', 'skip'], ['follower', 'follow-back'], ['follower', 'follow'], ['follower', 'ignore']] as const) {
      expect(mayPromote(kind, action), `${kind} ${action}`).toBe(false);
    }
  });

  it('GUARD: a habit toward ACCEPT never flips the card: 5, 6 and 8 of the last 8 all show the evidence (ignore) first', () => {
    for (const accepted of [5, 6, 7, 8]) {
      const cases = towardAccept(accepted);
      expect(adapt(input(cases)), `${accepted} of 8`).toEqual(SAYS_IGNORE);
      // The cases are untouched: still in the window, still contrary, the key's state still `choices`.
      const where = { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 1000, now: NOW };
      expect(patternWindow(cases, where).filter((c) => c.decidedAction === 'accept')).toHaveLength(accepted);
      expect(patternState(cases, where)).toBe('choices');
    }
    // A follower the same: a habit of following back never flips a `skip`.
    const follower = casesOfKind(n(8, 'follow-back'), 'skip', 'skip', 'follower');
    expect(adapt(input(follower, { kind: 'follower' }))).toEqual({ shownAction: 'skip', shapedBy: 'evidence' });
  });

  it('GUARD: toward IGNORE it still flips at 5 of 8, holds at 4 and reverts at 3; a follower flips toward skip', () => {
    expect(adapt(input(towardIgnore(4)))).toEqual(SAYS_ACCEPT);
    expect(adapt(input(towardIgnore(5)))).toEqual(FLIPPED_TO_IGNORE);
    expect(adapt(input(towardIgnore(8)))).toEqual(FLIPPED_TO_IGNORE);
    // 8 ignored, then the person follows the evidence: the window goes to 4 contrary (holds) and 3 (reverts).
    expect(adapt(input(towardIgnore(8, n(4, 'accept'))))).toEqual(FLIPPED_TO_IGNORE);
    expect(adapt(input(towardIgnore(8, n(5, 'accept'))))).toEqual(SAYS_ACCEPT);
    const follower = casesOfKind(n(8, 'skip'), 'follow-back', 'follow-back', 'follower');
    expect(adapt(input(follower, { kind: 'follower' }))).toEqual({ shownAction: 'skip', shapedBy: 'choices' });
  });

  it('no second-best action is promoted in place of a refused one; an invite\'s `leave` is not promoted either', () => {
    // Evidence accept; 5 leaves and 3 ignores: the habit is `leave`, which the table does not allow. Not flipped to `ignore`.
    const cases = casesOfKind([...n(5, 'leave'), ...n(3, 'ignore')], 'accept', A_KEY);
    expect(patternHabit(input(cases))).toMatchObject({ action: 'leave', count: 5, window: 8 });
    expect(adapt(input(cases))).toEqual(SAYS_ACCEPT);
  });

  it('GUARD (fails closed): a kind that is not in the table promotes nothing; an empty list promotes nothing; a prototype key is not a kind', () => {
    expect(adapt(input(towardIgnore(8)), { follower: ['skip'] })).toEqual(SAYS_ACCEPT);
    expect(adapt(input(towardIgnore(8)), { invite: [] })).toEqual(SAYS_ACCEPT);
    expect(adapt(input(towardIgnore(8)), { invite: 'ALL' as never })).toEqual(SAYS_ACCEPT);
    for (const kind of ['constructor', 'toString', '__proto__', 'dm']) expect(mayPromote(kind, 'ignore')).toBe(false);
    expect(mayPromote('invite', 'ignore', {})).toBe(false);
    // The table is what decides: with `'all'` (the first build) the same habit toward accept would flip.
    expect(adapt(input(towardAccept(8)), { invite: 'all' })).toEqual({ shownAction: 'accept', shapedBy: 'choices' });
  });
});

describe('habitNote: the person\'s history toward an engaging action is a fact beside the evidence, never a recommendation', () => {
  it('GUARD: the note carries the action, how many of the window went to it, and the window; `adapt` still returns the evidence', () => {
    for (const accepted of [5, 6, 8]) {
      const i = input(towardAccept(accepted));
      expect(habitNote(i), `${accepted} of 8`).toMatchObject({ action: 'accept', count: accepted, window: 8 });
      expect(adapt(i)).toEqual(SAYS_IGNORE);
    }
    expect(habitNote(input(casesOfKind(n(8, 'follow-back'), 'skip', 'skip', 'follower'), { kind: 'follower' }))).toMatchObject({ action: 'follow-back', count: 8, window: 8 });
    // The count is of the habit's action alone: 5 accepts and 2 leaves against "ignore" is "accepted 5 of the last 8".
    expect(habitNote(input(casesOfKind([...n(5, 'accept'), ...n(2, 'leave'), 'ignore'], 'ignore', KEY)))).toMatchObject({ action: 'accept', count: 5, window: 8 });
  });

  it('no note below the threshold, with fewer than 8 decided cases, or once the window is back at 3', () => {
    expect(habitNote(input(towardAccept(4)))).toBeNull();
    expect(habitNote(input(casesOfKind(n(7, 'accept'), 'ignore', KEY)))).toBeNull();
    expect(habitNote(input(towardAccept(8, n(4, 'ignore'))))).toMatchObject({ action: 'accept', count: 4, window: 8 });
    expect(habitNote(input(towardAccept(8, n(5, 'ignore'))))).toBeNull();
  });

  it('NOTHING ENTRENCHES (the sticky default): with no flip toward accept, the person tapping the evidence default only moves the window back', () => {
    // 8 accepts against "ignore": a note, and the card still shows "ignore" first. The person then takes the default
    // (ignore) five times. Each is a case that AGREES with the evidence; nothing was shown first because of the habit,
    // so there is no adapted default to confirm itself. At 3 of 8 the note is gone, and at no point was the card flipped.
    for (let taps = 0; taps <= 8; taps++) {
      const i = input(towardAccept(8, n(taps, 'ignore')));
      expect(adapt(i), `${taps} taps`).toEqual(SAYS_IGNORE);
      expect(habitNote(i) === null, `${taps} taps`).toBe(taps >= 5);
    }
  });

  it('GUARD: no note when the habit\'s action may be promoted (the card is flipped and says so itself)', () => {
    expect(habitNote(input(towardIgnore(8)))).toBeNull();
    expect(patternHabit(input(towardIgnore(6)))).toMatchObject({ action: 'ignore', count: 6, window: 8 });
    // The table decides it, one way each: under a table that promotes accept there is a flip and no note.
    expect(habitNote(input(towardAccept(8)), { invite: 'all' })).toBeNull();
  });

  it.each(Object.keys(NO_GUARDS) as (keyof AdaptGuards)[])('GUARD: the guard `%s` alone removes the note', (g) => {
    expect(habitNote(input(towardAccept(8)))).not.toBeNull();
    expect(habitNote(input(towardAccept(8), { guards: { ...NO_GUARDS, [g]: true } }))).toBeNull();
    expect(habitNote(input(towardAccept(8), { guards: { ...NO_GUARDS, [g]: undefined } as never }))).toBeNull();
  });

  it('GUARD: no note for another kind, without a key, or from cases decided after the verdict', () => {
    expect(habitNote(input(casesOfKind(n(8, 'accept'), 'ignore', KEY, 'dm'), { kind: 'dm' }))).toBeNull();
    expect(habitNote(input(towardAccept(8), { patternKey: null }))).toBeNull();
    expect(habitNote(input(towardAccept(8), { guards: undefined as never }))).toBeNull();
    // As of the verdict: `beforeSeq` cuts the cases, so the note of a verdict is the same whenever it is read.
    expect(habitNote(input(towardAccept(8), { beforeSeq: 17, now: NOW }))).toBeNull();
    expect(habitNote(input(towardAccept(8), { beforeSeq: 18, now: NOW }))).toMatchObject({ action: 'accept', count: 8, window: 8 });
  });
});

describe('patternFeatureWords: a key\'s features in words, so a page never parses a key', () => {
  it('an invite key gives the note and the mutual line; a follower key and anything else give none', () => {
    expect(patternFeatureWords('invite', 'ignore-n1-m0')).toEqual(['a note', 'no mutual connection']);
    expect(patternFeatureWords('invite', 'accept-n0-m1')).toEqual(['no note', 'a mutual connection']);
    expect(patternFeatureWords('invite', 'follow-back-n1-m1')).toEqual(['a note', 'a mutual connection']);
    for (const [kind, key] of [['follower', 'skip'], ['follower', 'skip-n1-m1'], ['invite', 'ignore'], ['invite', 'ignore-n2-m0'], ['invite', 'ignore-n1-m1-x'], ['dm', 'reply-n1-m1'], ['invite', '']] as const) {
      expect(patternFeatureWords(kind, key), `${kind} ${key}`).toEqual([]);
    }
    // Words about the invite's own page, never about its sender.
    expect(patternFeatureWords('invite', 'ignore-n1-m1').join(' ')).not.toMatch(/people|person|like this|usually/i);
  });
});
