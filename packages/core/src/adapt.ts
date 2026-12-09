import { SEGMENT } from './ids.ts';
import { tsMicros } from './outcome.ts';
import type { ChainedEvent } from './record.ts';
import { ADAPT_KINDS, OUTCOME_GONE, type ShapedBy } from './wire.ts';
import { foldAll, type CardRow, type FoldState, type ItemRow } from './folds/index.ts';
import { markActionsOf } from './folds/measures.ts';

/**
 * T4 P5: the adapting recommendation (C7; spec `2026-12-03-t4-p5-outcomes-spec.md`,
 * section 7). Pure functions only.
 *
 * What adapts is ONE thing: which action an invite or follower card shows first. It is a
 * field on a verdict. It is never the ruling (its answer, decision type, basis or reason),
 * never a verdict, never the evidence, and never anything on a `dm` or `comment`. A hold,
 * the instruction screen, a trigger hit, a do-not-engage flag and a failed validation are
 * code and are never adapted: with any of them set, `adapt` returns the evidence.
 */

/** The window: a pattern's most recent decided cases (spec 7.2). */
export const PATTERN_WINDOW = 8;
/** Adapt when at least this many of the window are contrary. */
export const ADAPT_AT = 5;
/** Revert when this many or fewer are. Between the two the last state holds. */
export const REVERT_AT = 3;
/** D4 (the founder, 12/5): a case leaves every window this long after the ledger wrote the observation its ruling was made on (A-5). */
export const PATTERN_CASE_MAX_AGE_DAYS = 90;
/**
 * The version of the window's rule (A6, 12/5). 1: the last 8 decided cases of a key. 2 (D4):
 * a card shown adapted counts only when the person went against it; one case per sender;
 * no case older than 90 days. 3 (after the review of F6): one case per sender BUCKET; a case
 * is aged from the observation its ruling was made on; a pattern that lapsed through ageing
 * alone adapts again only on 8 cases newer than the lapse. A stored habit made under another
 * version is not read, and the log's `adapt.started` names the version in force (A-10).
 */
export const ADAPT_RULE_VERSION = 3;

/** What an invite's pattern is made from (F11): closed page facts, read by code. No name, no free text, no embedding. */
export interface InviteFeatures {
  /** The invite card has a note. */
  readonly note: boolean;
  /** The card's mutual-connections line is present. */
  readonly mutuals: boolean;
}

/**
 * A pattern's key (spec 7.1): for an invite, the evidence-based action with `note` and
 * `mutuals` (`ignore-n0-m1`: 8 keys for two actions); for a follower, the action alone.
 * Null for every other kind, and for a key that would not be a segment (an action too long
 * to carry the suffix): no key means never adapted.
 */
export function patternKey(kind: string, evidenceAction: string, features: InviteFeatures | null): string | null {
  if (!ADAPT_KINDS.includes(kind) || !SEGMENT.test(evidenceAction)) return null;
  if (kind === 'follower') return evidenceAction;
  if (features === null) return null;
  const key = `${evidenceAction}-${features.note ? 'n1' : 'n0'}-${features.mutuals ? 'm1' : 'm0'}`;
  return SEGMENT.test(key) ? key : null;
}

/**
 * An item's pattern key, from the item's OWN row (piece F): what the ledger writes on a
 * verdict and what the verifier's check 10 recomputes, so the two cannot disagree.
 *
 *   - a follower: the evidence action alone;
 *   - an invite: the action, `n1` exactly when the item is `personWritten` (the invite card
 *     has a note), and `m1` exactly when its `patternFields.mutuals` is `yes`. An invite
 *     whose row has NO `mutuals` fact has no key: a missing fact is never read as "no
 *     mutual line", and no key means never adapted and in no window.
 *
 * Null for every other kind.
 */
export function itemPatternKey(item: Pick<ItemRow, 'kind' | 'personWritten' | 'patternFields'>, evidenceAction: string): string | null {
  if (item.kind === 'follower') return patternKey(item.kind, evidenceAction, null);
  const mutuals = item.patternFields?.mutuals;
  if (mutuals !== 'yes' && mutuals !== 'no') return null;
  return patternKey(item.kind, evidenceAction, { note: item.personWritten === true, mutuals: mutuals === 'yes' });
}

/** One past ruling of a pattern, and what the person decided on it, if anything is known. */
export interface PatternCase {
  readonly rulingId: string;
  /** The item the ruling is on, and which observation of it (review of 12/3, M4: one case per item and observation). */
  readonly itemId: string;
  readonly observation: number;
  /** The item's channel (L7): a window is of one channel, kind and key. */
  readonly channel: string;
  readonly kind: string;
  readonly patternKey: string;
  /** The ruling's own action. Contrary is ALWAYS measured against it, including while adapted. */
  readonly evidenceAction: string;
  /** What the person did: from a confirmed outcome, or, where none was observed, from their mark. */
  readonly decidedAction: string;
  readonly decidedBy: 'outcome' | 'mark';
  /** The seq of the event that decided it: the window is ordered by it. */
  readonly decidedSeq: number;
  /**
   * D4 (12/5). The sender of the item (`item.observed.patternFields.sender`: the edge's keyed
   * hash of the other party), or null when the item states none. A window holds at most ONE
   * case per sender (the latest); a case with no sender is in no window.
   */
  readonly sender: string | null;
  /**
   * D4. When the LEDGER wrote the item's latest observation (the item row's `observedAt`: its
   * event's own time, never the edge's `receivedAt`, which the edge chooses): a case's age is
   * counted from it. Null for an item whose row has none: such a case is in no window.
   */
  readonly observedAt: string | null;
  /**
   * D4. What the case's OWN verdict showed first, and what shaped it. A case whose card was
   * shown adapted (`choices`) is in a window only when the person decided AGAINST the action
   * shown first: following an adapted card is no new evidence of a choice.
   */
  readonly shownAction: string;
  readonly shapedBy: ShapedBy;
  /** Answered "an exception" on the one-tap card: left out of every window. */
  readonly exception: boolean;
  /**
   * Answered "a slip" on the one-tap card (button 3, `label-wrong`: "not what I meant to do"):
   * left out of every window, like an exception (review of 12/3, M4). A slip is not a choice.
   */
  readonly slip: boolean;
}

/**
 * What a `gone` cannot agree with (review of 12/3, L4): an invite that left the list and is in
 * no connections row was not accepted. Read only where the `gone` observation names no action
 * of its own (manifest 0.4.0); where it names some, a mark must be one of them.
 */
export const GONE_CONTRADICTS: readonly string[] = ['accept'];

/** Whether a mark's action can stand beside a `gone` observed for the item (L4). */
function markAgreesWithGone(mark: string, goneActions: readonly string[]): boolean {
  return goneActions.length > 0 ? goneActions.includes(mark) : !GONE_CONTRADICTS.includes(mark);
}

/**
 * The decided cases the folds hold. Sorted by `decidedSeq`.
 *
 * WHICH RULINGS CAN BE A CASE (changed 12/3 after review):
 *
 * - M4: ONE case per item and observation. Two rulings of one invite under two tuples are
 *   one decision of the person, and one outcome posted for both is one outcome. Changed 12/5
 *   (A5): of the rulings of one item and observation whose verdict carries a pattern key,
 *   the case is the LATEST ONE THAT IS DECIDED (the highest `recordedSeq` among those the
 *   steps below decide). Before, only the latest ruling could be a case, decided or not, so
 *   a second ruling on an observation (a re-post under another tuple) ERASED a decided case.
 * - S2, A4 (12/5): NO case on an item and observation with a silent check that is still OPEN,
 *   or a MISMATCH with no one-tap card and no answer yet. Such a check is hidden from the
 *   person; a case made from it (or from another ruling of the same observation, whose card
 *   is held back) would let a hidden outcome move a shown-first action or a habit line. The
 *   case comes back when the check is a match, is answered, is left out, or gets its card.
 *   (A silent check that stays open for good, with nothing observed, keeps its observation
 *   out for good.)
 * - M2: NO case on an item that was EVER held (a `hold.raised` on it, for the instruction
 *   screen or a trigger; released or not: the hold fold keeps the item's row for good). What
 *   the person did with a card that code stopped says nothing about the pattern, and a hold
 *   raised later takes the item's case out of every window from then on.
 *
 * A remaining ruling's case is decided, in this order:
 *
 * 1. By its scored outcome (`OutcomeRow.scored`: the first confirmed scorable one), when
 *    that outcome is the person's own act (`accepted`).
 * 2. `gone` is NOT by itself the person's act (review of 12/3, M4: the invite left the list
 *    and is not in connections; its sender may have withdrawn it, so the other party could
 *    move the recommendation). A `gone` case is decided, as the outcome's action, only when
 *    the person confirms it: their own mark on the card names one of the outcome's actions,
 *    or they answered the one-tap card "this is how I decide" or "an exception". It is then
 *    decided at the later of the two events. Otherwise the case is NOT decided and is in no
 *    window, whatever else is known.
 * 3. With no scored outcome: by the mark on its done card, when the mark names an action
 *    (`markActions` is `markActionsOf(events)`). A one-tap card's "done" is not a mark of the
 *    ruling's card and decides nothing (L6, as in `measures`).
 *    L4 (changed 12/3 after review): when a `gone` was OBSERVED for the item (under any
 *    ruling of it, scored or not: a `gone` that matches no action under manifest 0.4.0 is
 *    recorded and never scored), a mark that contradicts it decides nothing: the case is
 *    undecided and outside every window. The mark must be one of the `gone` observation's
 *    own actions, or, where it names none, must not be in `GONE_CONTRADICTS` (`accept`). A
 *    mark that says "ignore" decides the case as before.
 * 4. Otherwise it is not decided and is not returned.
 *
 * ITEM-LOCAL. An item's cases are a function of that item's rows alone: its rulings, their
 * verdicts, outcomes and silent checks, the cards that name them, its hold row, and those
 * cards' marks. So the cases of a state cut down to some items' rows are exactly those
 * items' cases in the whole state. The ledger and the verifier both rely on it: each reads
 * whole items, never single rulings.
 *
 * THE VERIFIER MUST FOLD PREFIXES. This reads ONE state. The cases a verdict at seq `n` saw
 * are `patternCases` of the fold of the events BEFORE `n` (`patternCasesAt`), not the final
 * state's cases filtered by `decidedSeq < n`: a case can be decided twice (by a mark, then
 * by an outcome that arrives later), and the final state keeps only the later decision, with
 * the later seq and possibly another action; and a case can stop being one (a later hold, a
 * later ruling of the same item and observation). Filtering the final state drops or changes
 * that case in every window between the two events.
 */
export function patternCases(state: FoldState, markActions: Readonly<Record<string, string | null>>): PatternCase[] {
  const doneCardOf = new Map<string, CardRow>();
  for (const c of Object.values(state.cards)) {
    if (c.rulingId === null || c.state !== 'done' || c.ask !== undefined) continue;
    const prev = doneCardOf.get(c.rulingId);
    if (!prev || c.openedSeq > prev.openedSeq) doneCardOf.set(c.rulingId, c);
  }
  const obsOf = (itemId: string, observation: number) => `${itemId}\n${observation}`;
  // S2, A4: the observations with a silent check that is hidden from the person as far as the folds say (open, or a mismatch not yet on its one-tap card).
  const hiddenObs = new Set<string>();
  for (const k of Object.values(state.silentChecks)) {
    // (S-9: a check that was a revealed match and became a difference on a later reply stays revealed.)
    if (!(k.result === 'open' || (k.result === 'mismatch' && k.askCardId === null && k.pick === null && k.flipped !== true))) continue;
    const r = state.rulings[k.rulingId];
    if (r) hiddenObs.add(obsOf(r.itemId, r.observation));
  }
  // L4: the `gone` observations recorded for each item, under any of its rulings, and the actions they name.
  const goneOf = new Map<string, string[]>();
  for (const o of Object.values(state.outcomes)) {
    if (!o.seen.some((tag) => tag.startsWith(`${OUTCOME_GONE}:`))) continue;
    const actions = goneOf.get(o.itemId) ?? [];
    for (const obs of [o.first, o.latest, o.scored]) {
      if (obs && obs.outcome === OUTCOME_GONE) for (const a of obs.actions) if (!actions.includes(a)) actions.push(a);
    }
    goneOf.set(o.itemId, actions);
  }
  // M4, A5: per item and observation, the decided case of the latest keyed ruling that IS decided.
  const best = new Map<string, { c: PatternCase; recordedSeq: number }>();
  for (const v of Object.values(state.verdicts)) {
    if (v.patternKey === undefined || v.evidenceAction === undefined) continue;
    const r = state.rulings[v.rulingId];
    const item = state.items[r?.itemId ?? ''];
    if (!r || !item) continue;
    // M2: an item ever held is in no window. The hold fold never drops an item's row.
    if (state.holds[item.itemId] !== undefined) continue;
    const obs = obsOf(r.itemId, r.observation);
    // S2, A4: nothing of an observation whose silent check is still hidden.
    if (hiddenObs.has(obs)) continue;
    const k = state.silentChecks[v.rulingId];
    const sender = item.patternFields?.sender;
    const base = {
      rulingId: v.rulingId, itemId: r.itemId, observation: r.observation, channel: item.channel, kind: item.kind,
      patternKey: v.patternKey, evidenceAction: v.evidenceAction,
      // A-5: aged from the observation THIS ruling was made on (the ruling row's own copy), not the item's latest observation.
      sender: typeof sender === 'string' ? sender : null, observedAt: typeof r.observedAt === 'string' ? r.observedAt : null,
      shownAction: v.shownAction ?? v.evidenceAction, shapedBy: v.shapedBy ?? 'evidence',
      exception: k?.pick === 'exception', slip: k?.pick === 'label-wrong',
    };
    const card = doneCardOf.get(v.rulingId);
    const mark = card ? markActions[card.cardId] : undefined;
    const scored = state.outcomes[v.rulingId]?.scored;
    let decided: PatternCase | null = null;
    if (scored && scored.actions.length > 0) {
      const decidedAction = scored.actions.includes(v.evidenceAction) ? v.evidenceAction : scored.actions[0]!;
      let decidedSeq: number | null = scored.seq;
      if (scored.outcome === OUTCOME_GONE) {
        const byTap = k !== undefined && (k.pick === 'rule-wrong' || k.pick === 'exception') ? k.lastSeq : null;
        const byMark = card && typeof mark === 'string' && scored.actions.includes(mark) ? card.lastSeq : null;
        const confirmedSeq = byTap ?? byMark;
        decidedSeq = confirmedSeq === null ? null : Math.max(scored.seq, confirmedSeq);
      }
      if (decidedSeq !== null) decided = { ...base, decidedAction, decidedBy: 'outcome', decidedSeq };
    } else if (card && typeof mark === 'string') {
      // L4: a mark that contradicts a `gone` observed for the item decides nothing.
      const gone = goneOf.get(item.itemId);
      if (gone === undefined || markAgreesWithGone(mark, gone)) decided = { ...base, decidedAction: mark, decidedBy: 'mark', decidedSeq: card.lastSeq };
    }
    if (decided === null) continue;
    const prev = best.get(obs);
    if (!prev || r.recordedSeq > prev.recordedSeq) best.set(obs, { c: decided, recordedSeq: r.recordedSeq });
  }
  const out = [...best.values()].map((x) => x.c);
  return out.sort((a, b) => a.decidedSeq - b.decidedSeq || a.rulingId.localeCompare(b.rulingId, 'en'));
}

/**
 * The decided cases as a verdict at `beforeSeq` saw them (L8): the cases of the fold of the
 * events with a lower seq, with the marks of those events. This is what the plane's window
 * query must equal and what the verifier's check 10 recomputes, one prefix per verdict that
 * carries a pattern key. Linear in the prefix.
 */
export function patternCasesAt(events: readonly ChainedEvent[], beforeSeq: number): PatternCase[] {
  const prefix = events.filter((e) => e.seq < beforeSeq);
  return patternCases(foldAll(prefix), markActionsOf(prefix));
}

/** Which window: one channel, one kind, one key, before one seq, read at one time. */
export interface PatternAt {
  readonly channel: string;
  readonly kind: string;
  readonly patternKey: string;
  readonly beforeSeq: number;
  /** D4: the time the window is read at: the `at` of the verdict being issued. A case older than 90 days before it is out. Required: without a time there is no window. */
  readonly now: string;
}

const DAY_MICROS = 24 * 60 * 60 * 1000 * 1000;

/**
 * Whether a case may be in a window read at `now` at all (D4, the founder, 12/5), apart from
 * the one-per-sender rule and the lapse rule:
 *   - A1: its own card was not shown adapted, OR the person decided against the action that
 *     card showed first. A case that FOLLOWED an adapted card is out: as first built it
 *     counted as one more contrary case, so an adapted pattern confirmed itself for ever;
 *   - A3: its item states a sender bucket (a case with none is in no window: without it one
 *     sender could be eight);
 *   - A3, A-5: the ledger wrote the observation its ruling was made on at most 90 days
 *     before `now` (and not after `now`). A ruling row with no such time, or one that cannot
 *     be read, is out.
 */
export function caseInEvidence(c: PatternCase, now: string): boolean {
  if (!caseCounts(c)) return false;
  try {
    const age = tsMicros(now) - tsMicros(c.observedAt!);
    return age >= 0 && age <= MAX_AGE_MICROS;
  } catch {
    return false;
  }
}
const MAX_AGE_MICROS = PATTERN_CASE_MAX_AGE_DAYS * DAY_MICROS;
/** The parts of `caseInEvidence` that do not depend on the time it is read at. */
function caseCounts(c: PatternCase): boolean {
  if (c.shapedBy === 'choices' && c.decidedAction === c.shownAction) return false;
  if (typeof c.sender !== 'string' || c.sender === '') return false;
  return typeof c.observedAt === 'string';
}

/**
 * Other readings of a window, for the VERIFIER's check 10 only (A-1, A-2, A-4, after the
 * review of F6). The pattern facts a window is made from (a sender bucket, the mutual
 * line) are written by the ledger and bound to nothing the edge holds (that needs F7). So
 * check 10 asks of every adapted verdict whether it would still be adapted had those facts
 * been otherwise:
 *   `keepRepeatSenders`  the one-per-sender rule is NOT applied: every case counts. (A
 *                        ledger that rewrote five accepting senders to one bucket removes
 *                        four agreeing cases from a window.)
 *   `extraAgreeing`      more cases, each counted as one that AGREED with the evidence,
 *                        each a sender of its own: the items that stated no fact while
 *                        adaptation was on, and so were in no window. (A ledger that drops
 *                        the fact of an accepted invite removes an agreeing case.)
 * The ledger never passes one: `adapt` without a variant is the rule.
 */
export interface WindowVariant {
  readonly keepRepeatSenders?: boolean;
  readonly extraAgreeing?: ReadonlyArray<{ readonly observedAt: string; readonly seq: number }>;
}

interface Cand { readonly c: PatternCase | null; readonly time: number; readonly seq: number; readonly id: string; readonly sender: string; readonly contrary: boolean }

/** Every case of the key that could ever be in its window before `beforeSeq`, with its time (the observation its ruling was made on), by `decidedSeq`. */
function candidates(cases: readonly PatternCase[], at: PatternAt, variant: WindowVariant | undefined, nowMicros: number): Cand[] {
  const out: Cand[] = [];
  for (const c of cases) {
    if (c.channel !== at.channel || c.kind !== at.kind || c.patternKey !== at.patternKey || c.exception || c.slip || !(c.decidedSeq < at.beforeSeq) || !caseCounts(c)) continue;
    let time: number;
    try { time = tsMicros(c.observedAt!); } catch { continue; }
    if (!(time <= nowMicros)) continue;
    out.push({ c, time, seq: c.decidedSeq, id: c.rulingId, sender: c.sender!, contrary: c.decidedAction !== c.evidenceAction });
  }
  let n = 0;
  for (const x of variant?.extraAgreeing ?? []) {
    let time: number;
    try { time = tsMicros(x.observedAt); } catch { continue; }
    if (!(time <= nowMicros) || !(x.seq < at.beforeSeq)) continue;
    n++;
    out.push({ c: null, time, seq: x.seq, id: `extra:${n}`, sender: `extra:${n}`, contrary: false });
  }
  return out.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id, 'en'));
}

/** Whether `a` comes after `b` in the order cases are gone through: by `decidedSeq`, then by id. */
const later = (a: Cand, b: Cand): boolean => a.seq > b.seq || (a.seq === b.seq && a.id.localeCompare(b.id, 'en') > 0);
const bySeq = (a: Cand, b: Cand): number => a.seq - b.seq || a.id.localeCompare(b.id, 'en');

/** The state reached by going through cases in order: after each one from the 8th, the 8 most recent: at least 5 contrary adapts, 3 or fewer reverts, 4 keeps. `since`: the index of the case that last turned it to `choices`. */
function replay(list: readonly Cand[]): { state: ShapedBy; since: number | null } {
  let state: ShapedBy = 'evidence';
  let since: number | null = null;
  for (let end = PATTERN_WINDOW; end <= list.length; end++) {
    let n = 0;
    for (let i = end - PATTERN_WINDOW; i < end; i++) if (list[i]!.contrary) n++;
    if (n >= ADAPT_AT) { if (state !== 'choices') since = end - 1; state = 'choices'; } else if (n <= REVERT_AT) { state = 'evidence'; since = null; }
  }
  return { state, since };
}

/**
 * A key's cases that count as evidence at `at` (D4; A-5, A-6), in the order they are gone
 * through, with the candidates behind them: decided before `beforeSeq`, not an exception or
 * a slip, `caseInEvidence` (at most 90 days old; a case exactly 90 days old is still in),
 * newer than the key's last LAPSE, and at most one per sender bucket (the latest by
 * `decidedSeq`).
 *
 * NO FLAPPING (A-6, after the review of F6). A lapse is a moment at which a case turned 90
 * days old and the key's state went from `choices` to `evidence` by that alone. From a
 * lapse on, only cases NEWER than it count: the pattern adapts again only on a full window
 * of 8 cases all newer than the lapse, never on a few new cases added to the old ones that
 * are left. (Without it, a pattern whose old cases age out one or two a day could go off
 * and on again from day to day with no new decision.) A case counts from the time of the
 * observation its ruling was made on.
 *
 * ONE SWEEP (A2-4, second review of F6). A function of the cases and `now` alone, so the
 * ledger and check 10 agree. It goes through the cases once in time order, keeping what is
 * in evidence as it goes (per sender bucket, the latest case: a sliding maximum), and at
 * each moment a case turns 90 days old compares the state just before with the state just
 * after. Each comparison goes through at most one case per bucket (256), so the work is
 * linear in the number of cases: about 5,000 x 2 x 256 case visits at the key's cap. (As
 * first built every such moment filtered and replayed ALL the key's cases: quadratic, 481
 * ms at the cap, under the person's lock.) `work`, when given, counts those visits.
 */
function evidence(cases: readonly PatternCase[], at: PatternAt, variant?: WindowVariant, work?: { visits: number }): Cand[] {
  let nowMicros: number;
  try { nowMicros = tsMicros(at.now); } catch { return []; }
  const cands = candidates(cases, at, variant, nowMicros);
  const byTime = [...cands].sort((a, b) => a.time - b.time || bySeq(a, b));
  const keepAll = variant?.keepRepeatSenders === true;
  // What is in evidence as the sweep goes: every present case in time order (`present`, from `head`), and per sender a queue whose
  // FIRST element is its latest case by `decidedSeq` (later-arriving cases with a lower seq wait behind it: a sliding maximum).
  const present: Cand[] = [];
  let head = 0;
  const latestOf = new Map<string, Cand[]>();
  const add = (x: Cand): void => {
    present.push(x);
    if (keepAll) return;
    let d = latestOf.get(x.sender);
    if (!d) { d = []; latestOf.set(x.sender, d); }
    while (d.length > 0 && !later(d[d.length - 1]!, x)) d.pop();
    d.push(x);
  };
  /** Drop the present cases whose time is before `limit`, or at it when `inclusive`. */
  const dropUpTo = (limit: number, inclusive: boolean): void => {
    while (head < present.length && (inclusive ? present[head]!.time <= limit : present[head]!.time < limit)) {
      const x = present[head++]!;
      if (keepAll) continue;
      const d = latestOf.get(x.sender)!;
      if (d[0] === x) d.shift();
      if (d.length === 0) latestOf.delete(x.sender);
    }
  };
  /** The evidence as it stands, in order; with `after`, without the cases whose time is at or before it (the moment just after they turn 90 days old). */
  const current = (after?: number): Cand[] => {
    const list: Cand[] = [];
    if (keepAll) {
      for (let k = head; k < present.length; k++) if (after === undefined || present[k]!.time > after) list.push(present[k]!);
    } else {
      for (const d of latestOf.values()) {
        // The queue is in time order with falling seq: the first element newer than `after` is the sender's latest among those.
        const x = after === undefined ? d[0] : d.find((y) => y.time > after);
        if (x !== undefined) list.push(x);
      }
    }
    if (work) work.visits += list.length;
    return list.sort(bySeq);
  };

  let floor = Number.NEGATIVE_INFINITY;
  let next = 0;
  const arrive = (upTo: number): void => {
    for (; next < byTime.length && byTime[next]!.time <= upTo; next++) if (byTime[next]!.time > floor) add(byTime[next]!);
  };
  // The moments, before `now`, at which a case of the key turns 90 days old, oldest first.
  let last = Number.NaN;
  for (const x of byTime) {
    const e = x.time + MAX_AGE_MICROS;
    if (!(e < nowMicros)) break;
    if (e === last) continue;
    last = e;
    arrive(e);
    const cut = e - MAX_AGE_MICROS;
    dropUpTo(cut, false);
    // The case that turns 90 days old here is already behind a lapse: nothing changes.
    if (cut <= floor) continue;
    if (replay(current()).state === 'choices' && replay(current(cut)).state === 'evidence') {
      // A lapse. Everything present is at or before it, and only newer cases count from here on.
      floor = e;
      head = present.length;
      latestOf.clear();
    }
    // (Otherwise the cases that turned 90 days old here leave at the next moment's `dropUpTo`, or at the end.)
  }
  arrive(nowMicros);
  dropUpTo(nowMicros - MAX_AGE_MICROS, false);
  return current();
}

/**
 * How many case visits `adapt` makes for a key at `at` (A2-4): for a test that holds the
 * sweep to linear work. Not for a caller.
 */
export function patternWork(cases: readonly PatternCase[], at: PatternAt, variant?: WindowVariant): number {
  const work = { visits: 0 };
  evidence(cases, at, variant, work);
  return work.visits;
}
const ofPattern = (cases: readonly PatternCase[], at: PatternAt, variant?: WindowVariant): PatternCase[] =>
  evidence(cases, at, variant).filter((x) => x.c !== null).map((x) => x.c!);

/**
 * The window of a key (spec 7.2, as changed 12/5 by D4): its 8 most recent cases that count
 * as evidence before `beforeSeq` (the seq of the verdict being issued) at `now` (its time),
 * oldest first, on ONE channel (L7: a pattern on LinkedIn says nothing of the same key on
 * another channel). Shown and silent cases both count; a case answered "an exception" or
 * "a slip" is left out; a case that followed a card shown adapted is left out; one sender
 * bucket gives one case (the latest); a case older than 90 days is left out, and so is one
 * from before the key's last lapse. Fewer than 8 are returned when fewer exist.
 *
 * Worked examples (the tests hold each):
 *   - 8 invitations from 8 sender buckets, each ignored against an "accept" ruling: 8 cases,
 *     8 contrary: adapted. From ONE bucket: 1 case: not adapted.
 *   - Adapted, then 12 more cards shown "ignore" first and ignored: none of the 12 is a
 *     case. The window is still the first 8, until they are 90 days old; then it is empty
 *     and the card shows the evidence again (a lapse).
 *   - Adapted, then 5 cards shown "ignore" first that the person ACCEPTS: 5 cases against
 *     the shown action, each agreeing with the evidence. The last 8 hold 3 contrary: reverted.
 *   - Lapsed, then 5 new contrary cases beside 3 old ones still inside 90 days: NOT adapted
 *     (5 cases newer than the lapse are not a window). With 8 new ones: adapted.
 */
export function patternWindow(cases: readonly PatternCase[], at: PatternAt, variant?: WindowVariant): PatternCase[] {
  return ofPattern(cases, at, variant).slice(-PATTERN_WINDOW);
}

const contrary = (c: PatternCase) => c.decidedAction !== c.evidenceAction;

/**
 * The state of a key before `beforeSeq`: `choices` or `evidence`. It is the state reached by
 * going through the key's cases that count as evidence, in order, and looking, after each
 * one from the 8th, at the 8 most recent: at least 5 contrary adapts, 3 or fewer reverts, 4
 * keeps the state. So "the last state" needs no stored state: it is a function of the cases
 * and the time. Fewer than 8 such cases: `evidence`.
 */
export function patternState(cases: readonly PatternCase[], at: PatternAt, variant?: WindowVariant): ShapedBy {
  return replay(evidence(cases, at, variant)).state;
}

/**
 * Since when a key has been adapted, as a verdict at `at` saw it: the ledger's time of the
 * observation behind the case that last turned its state to `choices` (A-6: the card says
 * it). Null when the key is not adapted.
 */
export function patternSince(cases: readonly PatternCase[], at: PatternAt): string | null {
  const list = evidence(cases, at);
  const r = replay(list);
  return r.state === 'choices' && r.since !== null ? list[r.since]!.c?.observedAt ?? null : null;
}

/**
 * What code decided about the item, each of which wins over any pattern. Every field is
 * required, so a caller cannot leave a guard out by forgetting it; and each must be exactly
 * `false` for the pattern to count, so an `undefined` from an untyped caller keeps the evidence.
 */
export interface AdaptGuards {
  /** The item's hold is open (the verdict is `held`). */
  readonly held: boolean;
  /** The extractor's instruction screen flagged the item. */
  readonly instruction: boolean;
  /** A trigger (a code check) fired on the item. */
  readonly trigger: boolean;
  /** The party is flagged do-not-engage, or the item is flagged as spam. */
  readonly doNotEngage: boolean;
  /** An edge check failed on the ruling. */
  readonly validationFailed: boolean;
  /** The ruling's answer is not `settle` (`needs-you`, `your-call`, `null`): there is no recommendation to adapt. */
  readonly escalated: boolean;
}

export const ADAPT_GUARD_NAMES = ['held', 'instruction', 'trigger', 'doNotEngage', 'validationFailed', 'escalated'] as const satisfies readonly (keyof AdaptGuards)[];

export interface AdaptInput {
  /** The item's channel (the first segment of the ruling's decision type). */
  readonly channel: string;
  readonly kind: string;
  /** `patternKey(...)`; null means no pattern, so never adapted. */
  readonly patternKey: string | null;
  /** The ruling's own action. */
  readonly evidenceAction: string;
  /**
   * The decided cases AS OF the verdict: `patternCases` of the state the verdict is issued
   * on (the plane), or `patternCasesAt(events, verdictSeq)` (the verifier). Never the cases
   * of a later state filtered by seq: see `patternCases`. Only this channel's, kind's and
   * key's cases before `beforeSeq` are read.
   */
  readonly cases: readonly PatternCase[];
  /** The seq the verdict will have. */
  readonly beforeSeq: number;
  /** D4: the time the verdict is issued at (its event's `at`): the window is read at it. Required; a missing or unreadable time keeps the evidence. */
  readonly now: string;
  /**
   * How many of the person's verdicts BEFORE this one carry this pattern key (any channel or
   * kind: the count is by the key's text, which the ledger counts from an index and the
   * verifier counts as it walks). Above `PATTERN_KEYED_MAX` the key stops adapting. Required;
   * anything but a whole number from 0 keeps the evidence.
   */
  readonly keyedRulings: number;
  readonly guards: AdaptGuards;
  /** The VERIFIER's check 10 only (`WindowVariant`): the same verdict under other pattern facts. The ledger never sets it. */
  readonly variant?: WindowVariant;
}

/**
 * The hard cap of a key (review of 12/3, M5). A key's state depends on its whole history (a
 * case can be decided again later, or stop being one), so the ledger reads every case of the
 * key for each verdict. That read is bounded here: a key with more than this many keyed
 * verdicts no longer adapts (`evidence`, always), on the ledger and in check 10 alike, and
 * the ledger then reads no case at all. At a few invites a week no person reaches it.
 */
export const PATTERN_KEYED_MAX = 5000;

/**
 * Which actions adaptation may PROMOTE to shown-first, per kind (review of 12/3, M1; the
 * founder's decision of 12/3, option B): only the kind's NON-ENGAGING action. An invite may
 * be flipped toward `ignore`, a follower toward `skip`; toward an engaging action (`accept`,
 * `follow-back`) a card is never flipped.
 *
 * Why: the other party can choose every feature a key is made of (a note, a mutual
 * connection), so a sender could pick the key under which the person usually accepts and
 * have a correctly ruled "ignore" shown as "accept". A flip toward doing nothing costs a
 * sender nothing to arrange and gains them nothing. Toward an engaging action the person's
 * history is only NOTED (`habitNote`), as a fact beside the evidence, never as what is
 * shown first.
 *
 * `'all'` would allow every action of a kind (what the first build did); a list allows
 * those actions; a kind that is not in the table promotes nothing.
 *
 * It restricts what is SHOWN FIRST, never what is recorded: a case whose decided action may
 * not be promoted is still a case, still in its window, and still counts as contrary. When
 * the action the window would promote is not allowed, the evidence stands (no second-best
 * action is promoted in its place).
 *
 * `adapt` reads it, so the ledger and check 10 read it too: a verdict that says `choices`
 * toward `accept` fails check 10.
 */
export type AdaptPromotes = Readonly<Record<string, readonly string[] | 'all'>>;
export const ADAPT_PROMOTES: AdaptPromotes = { invite: ['ignore'], follower: ['skip'] };

/** Whether adaptation may show `action` first on a card of `kind`. Anything not plainly allowed is refused. */
export function mayPromote(kind: string, action: string, table: AdaptPromotes = ADAPT_PROMOTES): boolean {
  const allowed = Object.hasOwn(table, kind) ? table[kind] : undefined;
  if (allowed === 'all') return true;
  return Array.isArray(allowed) && allowed.includes(action);
}

/** What the person most often did against the evidence in a key's window: the action, how many of the window's cases went to it, the window's size, and (A-6) since when the key has been adapted (`patternSince`). */
export interface PatternHabit { readonly action: string; readonly count: number; readonly window: number; readonly since: string | null }

/**
 * The person's habit under a key, as a verdict at `beforeSeq` saw it, or null. Null unless
 * ALL of these hold: the kind is `invite` or `follower`; there is a pattern key; every guard
 * is exactly `false`; the key is under its cap (`keyedRulings` is a whole number no greater
 * than `PATTERN_KEYED_MAX`); and the key's state is `choices` (5 of the last 8 contrary,
 * until 3 or fewer are). Then `action` is what the person most often did in the contrary
 * cases of the window (on a tie, the action of the most recent contrary case), `count` how
 * many of the window's cases went to it, `window` how many cases the window holds (8).
 *
 * It says nothing of whether the action may be shown first: `adapt` and `habitNote` decide
 * that from `ADAPT_PROMOTES`, one each way.
 */
export function patternHabit(i: AdaptInput): PatternHabit | null {
  if (!ADAPT_KINDS.includes(i.kind) || i.patternKey === null) return null;
  const g = i.guards;
  // Fail closed: a guard that is anything but exactly `false` (true, undefined, a missing object) keeps the evidence.
  if (g === null || typeof g !== 'object') return null;
  for (const name of ADAPT_GUARD_NAMES) if (g[name] !== false) return null;
  // M5: a key over its cap no longer adapts. A count that is not a whole number from 0 is not "under the cap".
  if (!Number.isInteger(i.keyedRulings) || i.keyedRulings < 0 || i.keyedRulings > PATTERN_KEYED_MAX) return null;
  // D4: no time, no window (fail closed: every case is then out).
  if (typeof i.now !== 'string') return null;
  const at: PatternAt = { channel: i.channel, kind: i.kind, patternKey: i.patternKey, beforeSeq: i.beforeSeq, now: i.now };
  if (patternState(i.cases, at, i.variant) !== 'choices') return null;
  const window = patternWindow(i.cases, at, i.variant);
  const tally = new Map<string, { n: number; last: number }>();
  for (const c of window) {
    if (!contrary(c) || c.evidenceAction !== i.evidenceAction) continue;
    const t = tally.get(c.decidedAction) ?? { n: 0, last: 0 };
    tally.set(c.decidedAction, { n: t.n + 1, last: c.decidedSeq });
  }
  let best: string | null = null;
  for (const [action, t] of tally) {
    const b = best === null ? null : tally.get(best)!;
    if (b === null || t.n > b.n || (t.n === b.n && t.last > b.last)) best = action;
  }
  // `best` is never the evidence action: only contrary cases of this evidence action are tallied.
  // It is null when the window's contrary cases were all recorded under another evidence action
  // (a key that does not start with its action, which the fold refuses): then there is no habit.
  return best === null ? null : { action: best, count: tally.get(best)!.n, window: window.length, since: patternSince(i.cases, at) };
}

/**
 * Which action the card shows first, and which of the two shaped it (spec 7.2, 7.3).
 * Returns the evidence (`shownAction` = `evidenceAction`, `shapedBy: 'evidence'`) unless the
 * person has a habit under the key (`patternHabit`: the kind, the key, every guard, the cap
 * and the window) AND the habit's action may be promoted for the kind (`ADAPT_PROMOTES`:
 * the non-engaging action only). A habit toward an engaging action never flips the card:
 * the evidence is returned, and the case stays in its window.
 *
 * It returns two fields and takes no ruling: it cannot change an answer, a decision type, a
 * basis or a verdict. `verdictFor` and `silentResult` never see `shownAction`.
 *
 * `promotes` is `ADAPT_PROMOTES` for every caller but a test.
 */
export function adapt(i: AdaptInput, promotes: AdaptPromotes = ADAPT_PROMOTES): { shownAction: string; shapedBy: ShapedBy } {
  const habit = patternHabit(i);
  // M1: an action the table does not allow for the kind is never shown first. Its cases stay in the window.
  if (habit === null || !mayPromote(i.kind, habit.action, promotes)) return { shownAction: i.evidenceAction, shapedBy: 'evidence' };
  return { shownAction: habit.action, shapedBy: 'choices' };
}

/**
 * The history note (the founder's decision of 12/3, option B): the person's habit under the
 * key when it is toward an action that may NOT be promoted (an invite's `accept`, a
 * follower's `follow-back`). A FACT for the card ("you accepted 6 of the last 8"), never a
 * recommendation: it is in no event, it never changes `shownAction` (which stays the
 * evidence), and `adapt` is the only thing a verdict's fields come from.
 *
 * Null whenever `patternHabit` is null (any guard, another kind, no key, the cap, fewer
 * than 8 decided cases, the key's state `evidence`), and whenever the habit's action MAY be
 * promoted (then `adapt` flips the card and the card says why itself).
 *
 * Pure over the same input as `adapt`: computed from the cases as of the verdict
 * (`patternCasesAt(events, verdictSeq)`), it is the same for a verdict whenever it is read.
 */
export function habitNote(i: AdaptInput, promotes: AdaptPromotes = ADAPT_PROMOTES): PatternHabit | null {
  const habit = patternHabit(i);
  return habit !== null && !mayPromote(i.kind, habit.action, promotes) ? habit : null;
}

/**
 * A pattern key's features in words, for a card's line ("... invitations with a note and no
 * mutual connection"), so a page never parses a key: for an invite key, two phrases, the
 * note first; for a follower key (the action alone) and for anything that is not a key of
 * the kind, none. Words about the invite's own page facts, never about its sender.
 */
export function patternFeatureWords(kind: string, patternKey: string): string[] {
  if (kind !== 'invite') return [];
  const m = /-n([01])-m([01])$/.exec(patternKey);
  if (!m) return [];
  return [m[1] === '1' ? 'a note' : 'no note', m[2] === '1' ? 'a mutual connection' : 'no mutual connection'];
}
