import { LIGHTLY_EDITED_MAX, EDITED_MAX, tsMicros } from '../outcome.ts';
import { canScore, drawU, isDrawn, NOT_OBSERVED_DAYS } from '../sampler.ts';
import { kindOutcomeSpec, OUTCOME_NO_REPLY, OUTCOME_REPLIED, type PackManifest } from '../wire.ts';
import { NOISE_FLOOR_MAX_AGE_MS, NOISE_FLOOR_SOURCE, REPLAY_FUTURE_SLACK_MS, REPLAY_ITEMS_MIN, replayArithmeticProblem, replayKey } from '../replay.ts';
import {
  actionOf, cardIsOpen, firstReceiptSeq, oneTapBar, rulingIsShown, rulingIsSilent,
  type CardRow, type FoldState, type OutcomeRow, type SilentCheckRow,
} from './index.ts';

/**
 * T4 P5: the measures (spec `2026-12-03-t4-p5-outcomes-spec.md`, sections 5 and 6), as pure
 * functions over the folds. The plane's measures page and the verifier call the same code,
 * so the counts a person sees are the counts a verifier prints.
 *
 * The rule the whole file keeps (A1, R2): a CHECK count is made of silently ruled items
 * only. What a person did on a card that showed the proposal is an APPROVAL: it is counted
 * in its own block and is never added to a check count or turned into a rate.
 */

/** Where one silent check stands. Only `match` and `miss` enter a rate. */
export type SilentStatus =
  /** No confirmed outcome yet, inside the 30 days. */
  | 'open'
  /** No confirmed outcome 30 days after the draw: revealed, and left out of every count. */
  | 'not-observed'
  /** The item was held after the draw: its card was shown, so the check is left out. Also a mismatch whose item was held after it was scored, before any answer (`oneTapBar`). */
  | 'left-out-held'
  /** The ruling was voided before the check was scored (M2): a later reply was written with the successor in view. Left out. Also a mismatch whose ruling was voided before any answer (`oneTapBar`). */
  | 'left-out-voided'
  /** An outcome arrived at or past the 30-day point (M1): the ruling had been revealed. Left out. */
  | 'left-out-late'
  /** The check's epoch was abandoned (review of 12/3): its draw can never be redone. Left out, scored or not. */
  | 'left-out-abandoned'
  | 'match'
  /** A mismatch whose one-tap card is not answered yet (or not opened yet). */
  | 'awaiting-answer'
  /** A mismatch whose one-tap card closed without an answer, or whose turn never came within `ONE_TAP_TURN_DAYS` of the draw: left out, never a miss (A5). */
  | 'unanswered'
  /** A mismatch the person confirmed: "this is how I decide", or "an exception". */
  | 'miss'
  /** A mismatch answered "that was a slip": the agent was right. Left out of the rate, counted beside it (F9). */
  | 'agent-right';

const DAY_MICROS = 24 * 60 * 60 * 1000 * 1000;

/** Where a silent check stands at `now` (a timestamp; this function reads no clock). */
export function silentStatus(state: Pick<FoldState, 'holds' | 'cards' | 'rulings'>, k: SilentCheckRow, now: string): SilentStatus {
  if (k.result === 'left-out') {
    return k.leftOut === 'voided' ? 'left-out-voided' : k.leftOut === 'late-outcome' ? 'left-out-late'
      : k.leftOut === 'epoch-abandoned' ? 'left-out-abandoned' : 'left-out-held';
  }
  if (k.result === 'match') return 'match';
  if (k.result === 'open') {
    const h = state.holds[k.itemId];
    if (h && h.raisedSeq > k.drawnSeq) return 'left-out-held';
    // M2: an open check of a voided ruling can no longer be scored (the reducer leaves it out at its outcome).
    if (state.rulings[k.rulingId]?.voided === true) return 'left-out-voided';
    return tsMicros(now) >= tsMicros(k.drawnAt) + NOT_OBSERVED_DAYS * DAY_MICROS ? 'not-observed' : 'open';
  }
  if (k.pick === 'label-wrong') return 'agent-right';
  if (k.pick !== null) return 'miss';
  const card = k.askCardId === null ? undefined : state.cards[k.askCardId];
  // Its one-tap card closed without an answer: it was asked, and that stands whatever happens later.
  if (card && !cardIsOpen(card)) return 'unanswered';
  // Review of 12/3: a mismatch that can no longer be asked about is left out, so it cannot
  // stay "awaiting an answer" (and hidden) for ever. A function of the log and `now` (`oneTapBar`).
  const bar = oneTapBar(state, k, now);
  if (bar === 'voided') return 'left-out-voided';
  if (bar === 'held') return 'left-out-held';
  if (bar === 'turn-passed') return 'unanswered';
  return 'awaiting-answer';
}

/**
 * Whether a silent check is still HIDDEN from the person at `now` (review of 12/3): open
 * inside its 30 days, or a mismatch whose one-tap card has not opened yet (the card is what
 * reveals it) and that can still get one (`oneTapBar`: its ruling stands, its item was not
 * held since, and its turn has not passed). A check that is scored a match, left out for any
 * reason, past its 30 days, or on its one-tap card is REVEALED. While a check is hidden, nothing of its ruling is on any
 * person-facing surface, and no card names any ruling of its item and observation (a held
 * card excepted): the ledger holds such a card back until the reveal, and the verifier's
 * check 9 recomputes it with this function.
 */
export function silentCheckHidden(state: Pick<FoldState, 'holds' | 'cards' | 'rulings'>, k: SilentCheckRow, now: string): boolean {
  const status = silentStatus(state, k, now);
  // S-9 (review of F6): a check that was a revealed MATCH and became a difference on a later reply (D3) stays revealed: only its one-tap card waits.
  return status === 'open' || (status === 'awaiting-answer' && k.askCardId === null && k.flipped !== true);
}

/** How a person's mark compares with what was observed (spec 3.5). No row of this table asks the person anything. */
export type MarkAgainstOutcome = 'agree' | 'differ' | 'mark-only' | 'outcome-only' | 'none';

/**
 * Compare a mark's action with the outcome row. `markAction` is the action the mark means
 * (`card.acted.answerAction`): undefined when the card was not marked, null for a mark that
 * names no action. The outcome read is the first confirmed one, else the latest. `differ`
 * covers "marked replied, no reply seen by the due date" and "marked not replying, a reply
 * was seen"; a mark with no outcome is `mark-only` ("not observed"). Both are kept: nothing
 * here changes a row.
 */
export function markAgainstOutcome(markAction: string | null | undefined, o: OutcomeRow | undefined): MarkAgainstOutcome {
  if (!o) return markAction === undefined ? 'none' : 'mark-only';
  if (markAction === undefined || markAction === null) return 'outcome-only';
  return (o.scored ?? o.latest).actions.includes(markAction) ? 'agree' : 'differ';
}

/**
 * The action each done card's mark means, by card id, read from the `card.acted` events
 * (`answerAction`). The card fold keeps the mark's id, not its action, and its rows cannot
 * change shape without breaking earlier exports; so the functions that need the action take
 * this map. Pure over the events given.
 */
export function markActionsOf(events: readonly { readonly type: string; readonly payload: Record<string, unknown> }[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const ev of events) {
    if (ev.type !== 'card.acted') continue;
    const { cardId, answerAction } = ev.payload;
    if (typeof cardId === 'string') out[cardId] = typeof answerAction === 'string' ? answerAction : null;
  }
  return out;
}

export interface DraftClassCounts { asWritten: number; edited: number; rewritten: number }

export interface SilentMeasures {
  /** Open checks, as one number for the kind: never split by decision type or action, which would give a ruling away. */
  open: number;
  notObserved: number;
  leftOutHeld: number;
  /** M2: voided before it was scored. Shown beside every rate, in neither side of it. */
  leftOutVoided: number;
  /** M1: an outcome arrived only after the 30-day point. */
  leftOutLate: number;
  /**
   * The checks DRAWN in an epoch that was then abandoned (the fold leaves each out with
   * `epoch-abandoned`, whatever its outcome was or would have been). They are not in
   * `matches` or `misses`, in no `byAction` row and in no draft measure (no class is known),
   * but since the last round of 12/4 they are IN THE RATE, each as a MISS, for good
   * (`rateCounts`): "counted as missed: its week was abandoned". Before, they were left out
   * of the rate, and a ledger that abandoned a week whose checks went badly was shown a
   * flattering rate from its other weeks. The name is the one the count had when it was
   * left out; the report and the page print it as "abandoned, counted as missed".
   */
  leftOutAbandoned: number;
  awaitingAnswer: number;
  unanswered: number;
  /** F9: counted beside the rate, in neither its numerator nor its denominator. */
  agentRight: number;
  /**
   * 12/4 (V1): checks whose status is a match or a miss and whose epoch does not count yet
   * (`epochCounts` is false: the epoch is still open, or its row is missing or malformed).
   * The seed of such an epoch is not revealed, so nobody can redo its draws: the check is in
   * neither `matches` nor `misses`, in no `byAction` row and in no rate. One number for
   * matches and misses together, so it does not say how many of them matched. A check of an
   * ABANDONED epoch is never here: the fold leaves it out (`leftOutAbandoned`). The draft
   * measure of a waiting check is not here either, and in no other count: `drafts` holds
   * only checks whose epoch counts.
   */
  waitingForEpoch: number;
  /**
   * 12/4, third round (R1): checks whose status is a match or a miss and whose epoch is NOT
   * VOUCHED FOR (`epochTaint`, or `leftOutEpochKinds`). They are in neither `matches` nor
   * `misses`, in no `byAction` row, no draft measure and no rate, for good. One number for
   * both, so it does not say how many matched. (A check of an ABANDONED epoch is not here:
   * the fold left it out, `leftOutAbandoned`.)
   */
  leftOutEpoch: number;
  /**
   * The edge as witness (12/5, the founder's decision 4; its own count since the review of
   * piece 1). In a log that holds a receipt: the drawn checks of closed epochs that are
   * otherwise vouched for, whatever became of them (every status but `open`), that were
   * DRAWN BEFORE THE LOG'S FIRST RECEIPT (`drawnBeforeWitness`). Each is in neither
   * `matches` nor `misses`, in no `byAction` row, no draft measure and no headline rate, for
   * good; and each IS in the rate's LOWER BOUND, as a miss, and counts as never scored
   * (`rateCounts`). One number, so it does not say how many matched. Without this a ledger
   * could write its first receipt after a bad stretch and have every earlier miss dropped
   * for nothing. (A check of an epoch that is not vouched for stays in `leftOutEpoch`.)
   * OPTIONAL, and present only when it is above 0: the counts of a log with no receipt are,
   * key for key, what they were.
   */
  drawnBeforeReceipt?: number;
  /**
   * 12/5 (G2). Rulings the seed DRAWS that were never drawn because the ruling is dated more
   * than 24 hours after its item, or its item does not say its manifest is listed (both are
   * the ledger's own word), or (S-2, after the review of F6) the same seat had posted another
   * ruling on the same observation inside the 24 hours before, which was not drawn. Each
   * counts as a MISS in the rate. They are not checks (no `check.drawn` exists for them), so
   * they are in no other count. ONE miss each and nothing else: for a day (F6) a week that
   * lost more than a tenth of its draws had EVERY drawn check counted as a miss; that rule
   * read the number of would-be draws, which a page that hides open checks counts lower than
   * the verifier, so the two disagreed (and the page's number moved with a hidden check).
   */
  lostToTiming: number;
  /**
   * 12/5 (D2, G4). The drawn checks of closed, vouched epochs, whatever became of them
   * (`drawnVouched`: every status but `open`), and
   * those of them that were never scored because they were left out (held, voided, late),
   * not observed in 30 days, or unanswered on their quick check (`unscoredVouched`). The
   * rate's LOWER BOUND is made from the first (`rateCounts`), and no headline rate is shown
   * when the second is more than a third of the first.
   */
  drawnVouched: number;
  unscoredVouched: number;
  /** S-5: the checks of closed, vouched epochs that are still OPEN (inside their 30 days): in no number above; the verifier prints the bound with them counted as misses too. */
  openVouched: number;
  /** S-3: drawn checks of an ABANDONED epoch that were already left out for another reason (voided, held, late) when it was abandoned: misses in the rate like `leftOutAbandoned`. */
  abandonedOther: number;
  /** 12/5 (S4). Of `leftOutVoided`: checks for which an outcome DID arrive after the ruling was voided (the fold's own `leftOut: 'voided'`). */
  voidedThenOutcome: number;
  /** 12/5 (D3). Checks first scored a MATCH on a `no-reply` and then turned into a mismatch by a reply read on the thread inside the 30 days. Counted in whatever they are now (a quick check, a miss, a slip). */
  repliedAfterNoReply: number;
  /**
   * The edge as witness, piece 5b (the verifier's pricing input, `MeasuresInput.witness`). Each of the three is ABSENT
   * unless that input was given and counted something, so every reading without the input is key for key what it was.
   *   `witnessMisses`     what the person's edge sent and the ledger did not take, where the epoch's seed draws it: one
   *                       miss and one drawn check each (`rateCounts`), like `lostToTiming`. Never in `misses`.
   *   `unvouchedMatches`  checks that would be a match and rest on something no receipts file vouches for: in no match
   *                       and no headline rate; each stays in the lower bound as a miss and weighs in the one-third rule.
   *   `withheldMisses`    checks whose differing outcome the edge sent and the ledger did not take: counted in `misses`
   *                       (and so in the rate), whatever the log itself shows of the check (open, not observed, a match).
   */
  witnessMisses?: number;
  /** Of `witnessMisses`: rulings the ledger DID record, in a later week than the edge first sent them (`WitnessMiss.reason: 'draw-dodged'`). Present only above 0. */
  dodgedMisses?: number;
  /** Of `witnessMisses` (piece 5c): what a restore of the ledger lost, drawn again by the verifier with the seed of the week it was first sent in, or counted because that seed cannot be had (`WitnessMiss.reason` begins `lost-`). Present only above 0. */
  restoreMisses?: number;
  unvouchedMatches?: number;
  withheldMisses?: number;
  /**
   * Piece 5d. Each ABSENT unless the verifier's input was given and counted something.
   *   `witnessUnscored`    rulings that were never drawn because of something no receipts file vouches for (a hold raised
   *                        by a seat no file knows, standing before the ruling), that the week's seed draws
   *                        (`WitnessPricing.extraUnscored`). There is no check for one, so it is in no match, miss or
   *                        headline rate; each is ONE drawn check that was never scored (`rateCounts`): a miss in the
   *                        lower bound, and it weighs in the one-third rule.
   *   `lateOutcomeMisses`  checks the log left out as late (the outcome's event is dated 30 days or more after the draw)
   *                        whose DIFFERING outcome the edge first sent inside the 30 days by its own clock
   *                        (`WitnessPricing.lateDifferences`): counted in `misses`, and so in the rate.
   */
  witnessUnscored?: number;
  lateOutcomeMisses?: number;
  /** Of `witnessMisses` (piece 5d): rulings recorded in a week the ledger turned late (left open past its Monday) or early (opened before it) by the edge's clock, that the seed of the week they belong to draws (`WitnessMiss.reason` begins `turn-`). Present only above 0. */
  turnMisses?: number;
  /**
   * Of `witnessMisses` (the copy guard's hold rule, verifier 0.17.0): rulings drawn as if not held, because the only hold
   * on their item stands in the stretch a `gap` row excuses, with no silent check (`WitnessMiss.reason: 'gap-hold-drawn'`).
   * Present only above 0.
   */
  gapHoldMisses?: number;
  /** M and X of spec 6.1. Only checks drawn in a CLOSED epoch (its seed revealed) that is vouched for. */
  matches: number;
  misses: number;
  /** M and X split by the ruling's own action (the spam screen's two sides; invites by action). Scored checks only. */
  byAction: Record<string, { matches: number; misses: number }>;
  /** The one blind measure of the drafter: silent rulings whose reply was read on the thread before any card showed the draft. */
  drafts: DraftClassCounts & { medianDistancePct: number | null };
}

/** Approvals: what happened on cards that SHOWED the proposal. Counts only; never a rate, never added to a check count. */
export interface ShownMeasures {
  /** Shown rulings of the kind. */
  rulings: number;
  /** Shown would-be settles with a confirmed, scorable outcome: did it match the proposal. */
  proposals: { same: number; different: number };
  drafts: { asWritten: number; lightlyEdited: number; edited: number; rewritten: number; replyTextNotRead: number; noReply: number };
  /** Done cards per mark id. */
  marks: Record<string, number>;
  /** Cards with a mark and no outcome at all: "not observed". */
  markedNotObserved: number;
  /** Cards whose mark and observed outcome differ (spec 3.5). Recorded; asks nothing. */
  marksThatDiffer: number;
}

export interface KindMeasures {
  channel: string;
  kind: string;
  tupleHash: string;
  silent: SilentMeasures;
  shown: ShownMeasures;
}

export interface MeasuresInput {
  /** The time the counts are read at (a timestamp). */
  readonly now: string;
  /** `markActionsOf(events)`. Without it, marks are counted but not compared with outcomes. */
  readonly markActions?: Readonly<Record<string, string | null>>;
  /**
   * S2-2 (second review of F6). The hashes of the manifests the READER does not accept. A
   * settling ruling the seed draws that was never drawn under one of them is a miss
   * (`lostToTiming`), whatever that manifest says can be scored. ONLY THE VERIFIER passes
   * it: the list is the verifier's own (the published packs), and the ledger's page cannot
   * know it. So on a log that holds such rulings the page and the verifier differ, by
   * exactly these misses; the verifier is PARTIAL on check 3 for the same items
   * (`UNLISTED_MANIFEST_IN_DRAWING_EPOCH`), and both READMEs say so.
   */
  readonly unacceptedManifests?: ReadonlySet<string>;
  /**
   * 12/5 (G2). The pack manifests, by hash: whether a kind's outcome can score a ruling's
   * action (a ruling that could never be drawn is not "lost"). A ruling whose manifest is
   * not given counts as lost (fail closed). The verifier passes the file's; the ledger its
   * registered ones.
   */
  readonly manifests?: ReadonlyMap<string, PackManifest>;
  /**
   * The edge as witness, piece 5b: what the VERIFIER's check 7 found against the person's own receipts file(s), as
   * counts to price. ONLY THE VERIFIER passes it, as with `unacceptedManifests`: the ledger's page never holds a
   * receipts file. Absent (or with nothing in it) the result is key for key what it was.
   */
  readonly witness?: WitnessPricing;
}

/** One thing the edge sent that the ledger did not take and the epoch's seed draws: a miss of its own kind and tuple. `reason` is a closed word. */
export interface WitnessMiss { readonly channel: string; readonly kind: string; readonly tupleHash: string; readonly reason: string }

/**
 * `MeasuresInput.witness` (design of piece 5, section 0).
 *   `extraMisses`          each is ONE miss and ONE drawn check of its kind and tuple (`witnessMisses`), like `lostToTiming`.
 *   `unvouchedMatches`     ruling ids. A check on one that would count as a MATCH is not a match: it stays drawn, and is
 *                          unscored (`unvouchedMatches`), like a check drawn before the first receipt. A miss stays a miss.
 *   `chargedElsewhere`     ruling ids. The fold's own charge for such a ruling (`samplingLosses`: late, unanchored,
 *                          unlisted, in view, unaccepted) is skipped: the verifier charged it itself (`extraMisses`), so it
 *                          counts once.
 *   `withheldDifferences`  ruling ids (the founder's decision 1 of 12/8, option B). The edge sent an outcome that DIFFERS
 *                          from the ruling's action and the ledger did not take it. A check on such a ruling that the log
 *                          never scored (open, not observed, or read as left out because its ruling is voided or its
 *                          item held since the draw: both the ledger's own events) or scored a match is a MISS
 *                          (`withheldMisses`). The verifier leaves a ruling out of the set when a void or a hold that
 *                          someone vouches for stands behind it. A check left out at an outcome that did arrive or with
 *                          its abandoned week, awaiting an answer, answered or already a miss is as it was.
 */
export interface WitnessPricing {
  readonly extraMisses?: readonly WitnessMiss[];
  readonly unvouchedMatches?: ReadonlySet<string>;
  readonly chargedElsewhere?: ReadonlySet<string>;
  readonly withheldDifferences?: ReadonlySet<string>;
  /**
   * Piece 5d. Each is ONE drawn check that was never scored, of its kind and tuple (`witnessUnscored`): a ruling the week's
   * seed draws that was never drawn because of something no receipts file vouches for. A miss in the lower bound only.
   */
  readonly extraUnscored?: readonly WitnessMiss[];
  /**
   * Piece 5d (the edge's clock against the log's). Ruling ids. A check on such a ruling that the log LEFT OUT AS LATE
   * (`late-outcome`: the outcome's event is dated 30 days or more after the draw) is a MISS (`lateOutcomeMisses`): the
   * edge first sent that outcome inside the 30 days by its own clock, and it differs from the ruling's action. Any other
   * reading of the check is as it was.
   */
  readonly lateDifferences?: ReadonlySet<string>;
  /**
   * The copy guard's outcome rule (verifier 0.17.0). Ruling ids, each with how the VERIFIER scored its check: the outcome
   * the log scored it on stands in the stretch a `gap` row excuses, so it scores nothing by itself, and the first outcome a
   * receipts file sent after that stretch scores it instead (`match`, `miss`; or left out: `late`, `held`, `voided`). It
   * RE-SCORES the existing check and never adds one: the check stays drawn, in its own kind and tuple. A ruling not here is
   * read as the log has it.
   */
  readonly gapScored?: ReadonlyMap<string, GapScore>;
}

/** How the verifier scored a check whose outcome stood in a gap (`WitnessPricing.gapScored`). */
export type GapScore = 'match' | 'miss' | 'late' | 'held' | 'voided';

/** The key of one epoch and kind in `MeasuresInput.leftOutEpochKinds`. */
export const epochKindKey = (epoch: number, channel: string, kind: string): string => `${epoch}\n${channel}\n${kind}`;

const emptyKind = (channel: string, kind: string, tupleHash: string): KindMeasures => ({
  channel, kind, tupleHash,
  silent: {
    open: 0, notObserved: 0, leftOutHeld: 0, leftOutVoided: 0, leftOutLate: 0, leftOutAbandoned: 0, awaitingAnswer: 0, unanswered: 0, agentRight: 0, waitingForEpoch: 0, leftOutEpoch: 0,
    lostToTiming: 0, drawnVouched: 0, unscoredVouched: 0, openVouched: 0, abandonedOther: 0, voidedThenOutcome: 0, repliedAfterNoReply: 0, matches: 0, misses: 0, byAction: {},
    drafts: { asWritten: 0, edited: 0, rewritten: 0, medianDistancePct: null },
  },
  shown: {
    rulings: 0, proposals: { same: 0, different: 0 },
    drafts: { asWritten: 0, lightlyEdited: 0, edited: 0, rewritten: 0, replyTextNotRead: 0, noReply: 0 },
    marks: {}, markedNotObserved: 0, marksThatDiffer: 0,
  },
});

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Whether a silent check's epoch COUNTS yet (second look of 12/4, V1): it closed, with its
 * seed revealed, so every draw in it can be redone. An open epoch does not (a ledger could
 * leave it open for ever and its "checks" would be whatever it chose to draw); an abandoned
 * one never does (the fold leaves its checks out); an epoch row that is missing or malformed
 * does not (fail closed).
 */
export function epochCounts(state: Pick<FoldState, 'epochs'>, k: Pick<SilentCheckRow, 'epoch'>): boolean {
  const table = state.epochs;
  if (table === null || typeof table !== 'object') return false;
  const e = Object.hasOwn(table, String(k.epoch)) ? table[String(k.epoch)] : undefined;
  return e !== undefined && e !== null && e.open === false && typeof e.seed === 'string' && e.abandoned === undefined;
}

/**
 * Why an epoch is NOT VOUCHED FOR, or null (12/4, third round, R1). Read from the epochs
 * fold alone, so the ledger's page and the verifier agree by construction.
 *
 * A verifier can stand behind an epoch's draws only when its seed was committed, in the log,
 * by an epoch before it that then CLOSED NORMALLY (its own seed revealed), and at the same
 * rate. Every other epoch is left out of every match, miss and rate, for good:
 *   `first-epoch`        epoch 1: nothing before it committed its seed. Whoever opens it
 *                        chooses the moment, and can know rulings that will be written after it.
 *   `after-abandonment`  the epoch before it was abandoned: its seed is the first of a chain
 *                        again (the committed one, or a new one after a reseed).
 *   `rate-changed`       it opened at another rate than the epoch before it. That epoch
 *                        only: the next one at the same rate is clean.
 *   `abandoned`          it was abandoned: its seed is never revealed. (The fold also leaves
 *                        each of its checks out by itself.)
 * A row that is missing or malformed is not vouched for (fail closed).
 * What is left out is one or two weeks of checks, never a kind's whole rate: an operator
 * who changes the rate once, or reseeds after a lost seed, loses that week and the next.
 */
export type EpochTaint = 'first-epoch' | 'after-abandonment' | 'rate-changed' | 'abandoned';
export function epochTaint(state: Pick<FoldState, 'epochs'>, epoch: number): EpochTaint | null {
  const table = state.epochs;
  const row = (n: number) => (table !== null && typeof table === 'object' && Object.hasOwn(table, String(n)) ? table[String(n)] : undefined);
  const e = row(epoch);
  if (e === undefined || e === null) return 'first-epoch';
  if (e.abandoned !== undefined) return 'abandoned';
  const before = epoch <= 1 ? undefined : row(epoch - 1);
  if (before === undefined || before === null) return 'first-epoch';
  // Vouched for only when the epoch before it CLOSED NORMALLY (its seed is revealed: an abandoned epoch never has one) and
  // had committed this epoch's hash. An abandoned predecessor, and a row that says anything else, are one case.
  if (typeof before.seed !== 'string' || before.nextSeedHash !== e.seedHash) return 'after-abandonment';
  if (before.silentPerMille !== e.silentPerMille) return 'rate-changed';
  return null;
}

/** R2 of 12/4, now core's (12/5, G1, G2): an epoch is OVER THE THRESHOLD for a kind when more than this share of the seed's would-be draws were lost, and at least `LOST_DRAWS_MIN`. It decides the verifier's PARTIAL and nothing in the rate (S-1). */
export const LOST_DRAWS_MAX_SHARE_PCT = 10;
export const LOST_DRAWS_MIN = 2;

/** One closed epoch and one kind: what the seed would have drawn, and what was kept out of the sample on the ledger's own word. */
export interface EpochKindLoss {
  readonly epoch: number;
  readonly channel: string;
  readonly kind: string;
  /** Rulings of the kind recorded in the epoch that its seed draws. */
  would: number;
  /** Those of them lost (the ruling row's `lost`: `late`, `unlisted` or `in-view`), for a ruling an outcome could have scored. */
  lost: number;
  /** Rulings of the kind recorded in the epoch on an item that did not say its manifest is listed, whatever the seed says of them. */
  unlisted: number;
  /** More than a tenth (and at least 2) of the would-be draws were lost: the verifier's `DRAWS_LOST_TO_TIMING` (PARTIAL). Read by the VERIFIER only, from the full log: a page that hides open checks sees fewer would-be draws. */
  overThreshold: boolean;
}

/** A ruling the seed draws that was never drawn because of `late`, `unlisted` or `in-view` (G2, S-2): a miss in its group's rate. */
export interface LostRuling { readonly rulingId: string; readonly epoch: number; readonly channel: string; readonly kind: string; readonly tupleHash: string; readonly reason: 'late' | 'unanchored' | 'unlisted' | 'in-view' | 'unaccepted' }

/**
 * What was kept out of the sample on the ledger's own word (12/5, G1, G2, G5): per CLOSED
 * epoch and kind, and ruling by ruling. Moved here from the verifier's walk, so the ledger's
 * page and the verifier count the same thing from the same folds.
 *
 * Read from the ruling rows the fold writes from a log's first epoch on (`epoch`: the epoch
 * open when it was recorded; `lost`: `late` when the ruling settles, has no failed edge
 * check, is on an item that is not held and is dated more than 24 hours after its item, or
 * before it; else `unlisted` when its item does not say its manifest is listed; `unlisted`:
 * the item did not say so, whatever else) and the epoch's revealed seed (`isDrawn`).
 *
 * IN VIEW (S-2, after the review of F6). A ruling on an observation that already has a
 * ruling is never drawn. An edge could post a throwaway ruling under a scratch tuple first
 * and keep the real one out of the sample for free. So the fold marks such a ruling
 * `lost: 'in-view'` when the observation's FIRST ruling was posted by the same seat inside
 * the 24 hours before and no ruling of the observation was drawn; it then counts here like
 * a late one. Its cost, plainly: an honest edge that re-rules an observation under a new
 * tuple inside a day (after a change of rules) pays a miss for each such ruling the seed
 * draws. Otherwise a second ruling is in view as before and costs nothing; the verifier's
 * check 3 prints how many the seed drew that were in view.
 *
 * WHAT IT DOES NOT WEIGH, and so over-counts: whether the item was on an OPEN CARD at the
 * ruling. A late-dated ruling on an item already on a card would not have been drawn either
 * way, and is counted as lost here. An honest edge posts a ruling in the sweep that posts
 * its item.
 *
 * UNANCHORED (the edge as witness, 12/5). From a log's first receipt on, a ruling whose
 * observation was not sent after a receipt that covers its epoch's seed is never drawn. The
 * ledger writes which receipt an item was sent after, so it could leave that out to keep a
 * ruling out of the sample. The fold marks such a ruling `lost: 'unanchored'` and it counts
 * here like a late one. Its cost, plainly: an item posted before a log's first receipt and
 * ruled after it pays a miss when the seed draws the ruling. (Turn witnessing on before the
 * sampler and there is none.)
 *
 * `manifests`: a ruling whose kind has no outcome that can score its action could never be
 * drawn, and is not lost; without its manifest that cannot be told, and it counts.
 * An epoch that is open, abandoned or without a seed is not here. Never throws.
 */
export function samplingLosses(
  state: Pick<FoldState, 'rulings' | 'items' | 'epochs'> & Partial<Pick<FoldState, 'silentChecks'>>, manifests?: ReadonlyMap<string, PackManifest>,
  unaccepted?: ReadonlySet<string>,
): { byEpochKind: Map<string, EpochKindLoss>; lost: LostRuling[] } {
  const byEpochKind = new Map<string, EpochKindLoss>();
  const lost: LostRuling[] = [];
  try {
    const epochs = state.epochs;
    for (const r of Object.values(state.rulings)) {
      if (r === null || typeof r !== 'object' || typeof r.epoch !== 'number') continue;
      const e = Object.hasOwn(epochs, String(r.epoch)) ? epochs[String(r.epoch)] : undefined;
      if (!e || e.open !== false || typeof e.seed !== 'string' || e.abandoned !== undefined) continue;
      const item = Object.hasOwn(state.items, r.itemId) ? state.items[r.itemId] : undefined;
      if (!item) continue;
      const manifest = typeof r.manifestHash === 'string' ? manifests?.get(r.manifestHash) : undefined;
      const action = actionOf(r.decisionType);
      // Could an outcome of the kind score this ruling's action, or any action? Unknown without the manifest: it counts.
      const spec = manifest ? kindOutcomeSpec(manifest, item.kind) : null;
      const scorable = spec === null || spec.some((o) => canScore(o, action));
      const drawable = spec === null || spec.some((o) => o.actions.some((a) => canScore(o, a)));
      const key = epochKindKey(e.epoch, item.channel, item.kind);
      let row = byEpochKind.get(key);
      if (!row) { row = { epoch: e.epoch, channel: item.channel, kind: item.kind, would: 0, lost: 0, unlisted: 0, overThreshold: false }; byEpochKind.set(key, row); }
      if (r.unlisted === true && drawable) row.unlisted++;
      if (!isDrawn(drawU(e.seed, r.rulingId), e.silentPerMille)) continue;
      row.would++;
      if ((r.lost === 'late' || r.lost === 'unlisted' || r.lost === 'unanchored' || r.lost === 'in-view') && scorable) {
        row.lost++;
        lost.push({ rulingId: r.rulingId, epoch: e.epoch, channel: item.channel, kind: item.kind, tupleHash: r.tupleHash, reason: r.lost });
      } else if (r.lost === undefined && typeof r.manifestHash === 'string' && unaccepted?.has(r.manifestHash) === true && r.answer === 'settle'
        && !(state.silentChecks !== undefined && Object.hasOwn(state.silentChecks, r.rulingId))) {
        // S2-2 (second review of F6): a settling ruling the seed draws, never drawn, under a manifest the READER does not accept
        // (the verifier's list). What that manifest says can be scored is the ledger's own word, so `scorable` is not asked: a
        // ledger could register a manifest under which "skip" is never scored and park its skip rulings there.
        row.lost++;
        lost.push({ rulingId: r.rulingId, epoch: e.epoch, channel: item.channel, kind: item.kind, tupleHash: r.tupleHash, reason: 'unaccepted' });
      }
    }
    for (const row of byEpochKind.values()) row.overThreshold = row.lost >= LOST_DRAWS_MIN && row.lost * 100 > row.would * LOST_DRAWS_MAX_SHARE_PCT;
  } catch {
    return { byEpochKind: new Map(), lost: [] };
  }
  return { byEpochKind, lost };
}

/**
 * Whether a silent check was DRAWN BEFORE ITS LOG'S FIRST RECEIPT (the edge as witness, 12/5,
 * the founder's decision 4). `firstReceipt` is `firstReceiptSeq(state)`. Such a check is left
 * out of every match, miss and headline rate, for good. It has its own count
 * (`SilentMeasures.drawnBeforeReceipt`) and stays in the rate's LOWER BOUND as a miss. NOT the same thing as an UNANCHORED ruling
 * (`RulingRow.lost: 'unanchored'`): that one was recorded AFTER the first receipt, was never
 * drawn, and is a MISS when the seed draws it (`samplingLosses`). Its draw's inputs were fixed with nobody outside the ledger
 * holding a hash of the log. False for every check of a log with no receipt, so such a log
 * counts as it did. (After the first receipt the fold refuses the draw of a ruling that is
 * not anchored, so these are all the unanchored checks a log can hold.)
 */
export function drawnBeforeWitness(firstReceipt: number | null, k: Pick<SilentCheckRow, 'drawnSeq'>): boolean {
  return firstReceipt !== null && !(k.drawnSeq > firstReceipt);
}

/**
 * The counts of spec 6.1, per channel, kind and tuple, sorted by those three. A pure
 * function of the folds, the time and the mark actions.
 *
 *   silent: read from the `silentChecks` fold ONLY, and only for rulings whose verdict is
 *     `silent` and not shown. Nothing a shown card did can reach these numbers. A check that
 *     would be a match or a miss counts as one only when its epoch has CLOSED (`epochCounts`;
 *     12/4, V1); until then it is in `waitingForEpoch`, and its draft measure is in no count.
 *   shown: read from rulings whose verdict shows the ruling. Approvals, as counts.
 *
 * No rate is computed here; `checkRate` decides whether one may be shown (R2).
 */
export function measures(state: FoldState, input: MeasuresInput): KindMeasures[] {
  const groups = new Map<string, KindMeasures>();
  const distances = new Map<string, number[]>();
  const groupOf = (rid: string): { g: KindMeasures; key: string } | null => {
    const r = state.rulings[rid];
    const item = r ? state.items[r.itemId] : undefined;
    if (!r || !item) return null;
    const key = `${item.channel}\n${item.kind}\n${r.tupleHash}`;
    let g = groups.get(key);
    if (!g) { g = emptyKind(item.channel, item.kind, r.tupleHash); groups.set(key, g); }
    return { g, key };
  };

  // G1, G2 (12/5): what was kept out of the sample on the ledger's own word, from the folds alone.
  const losses = samplingLosses(state, input.manifests, input.unacceptedManifests);
  // The edge as witness (12/5): null for a log with no receipt, and then nothing below changes.
  const firstReceipt = firstReceiptSeq(state);

  // Checks: silently ruled items only (A1).
  for (const k of Object.values(state.silentChecks)) {
    if (!rulingIsSilent(state, k.rulingId) || rulingIsShown(state, k.rulingId)) continue;
    const at = groupOf(k.rulingId);
    if (!at) continue;
    const s = at.g.silent;
    // The copy guard's outcome rule: the verifier re-scored this check from what a receipts file sent after a gap.
    const gap = input.witness?.gapScored?.get(k.rulingId);
    const logStatus = gap === undefined ? silentStatus(state, k, input.now)
      : gap === 'match' ? 'match' : gap === 'miss' ? 'miss' : gap === 'late' ? 'left-out-late' : gap === 'held' ? 'left-out-held' : 'left-out-voided';
    // The edge as witness, piece 5b: a differing outcome the edge sent and the ledger did not take. What the log shows of
    // the check then rests on that outcome's absence (open, not observed, or a match on an earlier one): it is a miss.
    // (A check the log never scored, `result: 'open'`, reads as left out when its ruling is voided or its item held since the
    // draw. Both are the ledger's own events, so they do not shield it here: the VERIFIER leaves a ruling out of the set when
    // a void or a hold that someone vouches for stands behind it.)
    const withheld = input.witness?.withheldDifferences?.has(k.rulingId) === true && (k.result === 'open' || logStatus === 'match');
    // Piece 5d: the log left the check out as late, and the edge had first sent the differing outcome inside the 30 days.
    const datedLate = !withheld && gap === undefined && logStatus === 'left-out-late' && input.witness?.lateDifferences?.has(k.rulingId) === true;
    const status = withheld || datedLate ? 'miss' : logStatus;
    const action = actionOf(k.decisionType);
    // V1 (12/4): only a check of a closed epoch is a match or a miss. Until its epoch closes it waits, as one count.
    const counts = epochCounts(state, k);
    // R1 (12/4, third round): a check of an epoch that is not vouched for is left out, for good, as one count.
    const vouchedEpoch = epochTaint(state, k.epoch) === null;
    // Decision 4 of the edge as witness: a check drawn before the log's first receipt is in no match, miss or headline rate
    // either. It is not "epoch not vouched for": it has its own count, and it stays in the lower bound as a miss.
    const beforeReceipt = drawnBeforeWitness(firstReceipt, k);
    const vouched = vouchedEpoch && !beforeReceipt;
    if (counts && vouchedEpoch && beforeReceipt && status !== 'open') s.drawnBeforeReceipt = (s.drawnBeforeReceipt ?? 0) + 1;
    // D3: counted wherever the check stands now.
    if (k.flipped === true) s.repliedAfterNoReply++;
    // S4: an outcome did arrive after the void.
    if (k.result === 'left-out' && k.leftOut === 'voided') s.voidedThenOutcome++;
    // S-3 (review of F6): a check of an ABANDONED epoch that was already left out for another reason (voided, held, late) before
    // the abandonment is a drawn check of a week whose draw was stopped, like the rest: a miss in the rate. (It was in neither number.)
    const epochRow = Object.hasOwn(state.epochs, String(k.epoch)) ? state.epochs[String(k.epoch)] : undefined;
    if (epochRow?.abandoned !== undefined && status !== 'left-out-abandoned') s.abandonedOther++;
    // S-5: still open in a closed, vouched epoch.
    if (counts && vouched && status === 'open') s.openVouched++;
    // D2, G4: every drawn check of a closed, vouched epoch but one still open; and those of them that were never scored.
    if (counts && vouched && status !== 'open') {
      s.drawnVouched++;
      if (status === 'not-observed' || status === 'left-out-held' || status === 'left-out-voided' || status === 'left-out-late' || status === 'unanswered') s.unscoredVouched++;
    }
    const scored = (which: 'matches' | 'misses') => {
      if (!vouchedEpoch) { s.leftOutEpoch++; return; }
      if (!counts) { s.waitingForEpoch++; return; }
      // Drawn before the first receipt, in a closed and otherwise vouched epoch: counted above (`drawnBeforeReceipt`), and nowhere here.
      if (beforeReceipt) return;
      // Piece 5b: a match that rests on something no receipts file vouches for is not a match. It is already in
      // `drawnVouched` (above); `rateCounts` adds it to the unscored, so it is a miss in the lower bound only.
      if (which === 'matches' && input.witness?.unvouchedMatches?.has(k.rulingId) === true) { s.unvouchedMatches = (s.unvouchedMatches ?? 0) + 1; return; }
      if (which === 'misses' && withheld) s.withheldMisses = (s.withheldMisses ?? 0) + 1;
      if (which === 'misses' && datedLate) s.lateOutcomeMisses = (s.lateOutcomeMisses ?? 0) + 1;
      s[which]++;
      (s.byAction[action] ??= { matches: 0, misses: 0 })[which]++;
    };
    switch (status) {
      case 'open': s.open++; break;
      case 'not-observed': s.notObserved++; break;
      case 'left-out-held': s.leftOutHeld++; break;
      case 'left-out-voided': s.leftOutVoided++; break;
      case 'left-out-late': s.leftOutLate++; break;
      case 'left-out-abandoned': s.leftOutAbandoned++; break;
      case 'awaiting-answer': s.awaitingAnswer++; break;
      case 'unanswered': s.unanswered++; break;
      case 'agent-right': s.agentRight++; break;
      case 'match': scored('matches'); break;
      case 'miss': scored('misses'); break;
    }
    // The blind draft measure: a distance, not a match. Blind only while no card had shown the
    // draft: never for a check that is left out (held: the card was shown; voided: the successor
    // was; late: the ruling was revealed at 30 days).
    const o = state.outcomes[k.rulingId];
    const ask = k.askCardId === null ? undefined : state.cards[k.askCardId];
    const leftOut = status === 'left-out-held' || status === 'left-out-voided' || status === 'left-out-late' || status === 'left-out-abandoned';
    if (counts && vouched && !leftOut && o && o.draftClass !== null && o.distancePct !== null && o.classSeq !== null && (!ask || o.classSeq < ask.openedSeq)) {
      s.drafts[o.draftClass === 'as-written' ? 'asWritten' : o.draftClass]++;
      const ds = distances.get(at.key) ?? [];
      ds.push(o.distancePct);
      distances.set(at.key, ds);
    }
  }
  for (const [key, ds] of distances) groups.get(key)!.silent.drafts.medianDistancePct = median(ds);
  // G2, S-2: each ruling the seed draws that was lost (`late`, `unlisted`, `in-view`), in a vouched epoch, is ONE miss of its own kind and tuple.
  for (const l of losses.lost) {
    if (epochTaint(state, l.epoch) !== null) continue;
    // Piece 5b: the verifier charged this ruling itself (`extraMisses`): once, not twice.
    if (input.witness?.chargedElsewhere?.has(l.rulingId) === true) continue;
    const at = groupOf(l.rulingId);
    if (at) at.g.silent.lostToTiming++;
  }
  // Piece 5b: what the edge sent, the ledger did not take and the seed draws. One miss each, in its own kind and tuple
  // (a group of its own when the log holds no ruling of that kind and tuple: the ledger took none of them).
  for (const m of input.witness?.extraMisses ?? []) {
    const key = `${m.channel}\n${m.kind}\n${m.tupleHash}`;
    let g = groups.get(key);
    if (!g) { g = emptyKind(m.channel, m.kind, m.tupleHash); groups.set(key, g); }
    g.silent.witnessMisses = (g.silent.witnessMisses ?? 0) + 1;
    // Said in its own words by a report: such a ruling WAS taken, a week late.
    if (m.reason === 'draw-dodged') g.silent.dodgedMisses = (g.silent.dodgedMisses ?? 0) + 1;
    // Piece 5c: lost when the ledger was put back from a backup. Said in its own words too: the ledger HAD taken it.
    if (m.reason.startsWith('lost-')) g.silent.restoreMisses = (g.silent.restoreMisses ?? 0) + 1;
    // Piece 5d: recorded in a week turned late or early. Said in its own words too: the ledger DID take it.
    if (m.reason.startsWith('turn-')) g.silent.turnMisses = (g.silent.turnMisses ?? 0) + 1;
    // The copy guard's hold rule: drawn as if not held. Said in its own words too: the ledger DID take it, on a held item.
    if (m.reason === 'gap-hold-drawn') g.silent.gapHoldMisses = (g.silent.gapHoldMisses ?? 0) + 1;
  }
  // Piece 5d: a ruling the seed draws that was never drawn because of something no receipts file vouches for. One drawn
  // check that was never scored, in its own kind and tuple: the lower bound only.
  for (const m of input.witness?.extraUnscored ?? []) {
    const key = `${m.channel}\n${m.kind}\n${m.tupleHash}`;
    let g = groups.get(key);
    if (!g) { g = emptyKind(m.channel, m.kind, m.tupleHash); groups.set(key, g); }
    g.silent.witnessUnscored = (g.silent.witnessUnscored ?? 0) + 1;
  }

  // Approvals: rulings shown on their card. Never a check.
  const doneCardOf = new Map<string, CardRow>();
  for (const c of Object.values(state.cards)) {
    if (c.rulingId === null || c.state !== 'done' || c.ask !== undefined) continue;
    const prev = doneCardOf.get(c.rulingId);
    if (!prev || c.openedSeq > prev.openedSeq) doneCardOf.set(c.rulingId, c);
  }
  for (const v of Object.values(state.verdicts)) {
    if (!v.showsRuling) continue;
    const at = groupOf(v.rulingId);
    if (!at) continue;
    const r = state.rulings[v.rulingId]!;
    const s = at.g.shown;
    s.rulings++;
    const o = state.outcomes[v.rulingId];
    if (o) {
      if (r.answer === 'settle' && o.scored && o.scored.actions.length > 0) {
        s.proposals[o.scored.actions.includes(actionOf(r.decisionType)) ? 'same' : 'different']++;
      }
      if (o.distancePct !== null) {
        const d = o.distancePct;
        s.drafts[d === 0 ? 'asWritten' : d <= LIGHTLY_EDITED_MAX ? 'lightlyEdited' : d <= EDITED_MAX ? 'edited' : 'rewritten']++;
      } else if ([o.first, o.latest, o.scored].some((x) => x?.outcome === OUTCOME_REPLIED)) s.drafts.replyTextNotRead++;
      else if (o.scored?.outcome === OUTCOME_NO_REPLY) s.drafts.noReply++;
    }
    const card = doneCardOf.get(v.rulingId);
    if (card && card.action !== null) {
      s.marks[card.action] = (s.marks[card.action] ?? 0) + 1;
      if (!o) s.markedNotObserved++;
      else if (input.markActions && markAgainstOutcome(input.markActions[card.cardId], o) === 'differ') s.marksThatDiffer++;
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.channel.localeCompare(b.channel, 'en') || a.kind.localeCompare(b.kind, 'en') || a.tupleHash.localeCompare(b.tupleHash, 'en'));
}

/** R2 (spec 6.2): the fewest scored silent checks (M + X) before a rate may be shown. */
export const MIN_SCORED_CHECKS = 20;
/** The fewest items an agent-against-agent run needs to be a noise floor. */
export const NOISE_FLOOR_MIN_ITEMS = REPLAY_ITEMS_MIN;
/** The least margin, in points, a rate must differ from the floor by before it is called above or below it (D1, 12/5). */
export const NOISE_MARGIN_MIN_POINTS = 5;
/** How many standard errors of the difference the margin is: a one-sided test at about one in twenty (review of F5, 12/5). */
export const NOISE_MARGIN_Z = 1.645;

/**
 * The agent-against-agent agreement `checkRate` takes: the COUNT (`agreeAB` of `items`),
 * because every percentage is printed beside the counts it is made of and the margin needs
 * the sample. `runs` (review of F5, 12/5): how many runs the counts are pooled over; absent
 * is one.
 */
export interface NoiseFloor {
  readonly items: number; readonly agreeAB: number; readonly agreementPct: number; readonly runs?: number;
  /**
   * The turns of the LARGEST single run in the pool (second review of F5, 12/5): what the
   * margin counts the floor as. Absent: `items` (one run). The edge replays the newest
   * resolved turn of each conversation in every run, so 13 weekly runs of 26 turns are mostly
   * the same 26 turns, not 338 independent ones. The ledger cannot see which turns a run
   * held, so the honest bound is one run's worth.
   */
  readonly largestRun?: number;
}

/**
 * A noise floor as `noiseFloorOf` reads it from the log (as changed 12/5 after the review of
 * F5): POOLED over every run the ledger recorded in the 90 days, so `items` and `agreeAB`
 * are sums and `agreementPct` is `100 * agreeAB / items` of the sums. `runs` is how many
 * runs were pooled, `runsUnderCurrentManifest` how many of them ran under the group's
 * current manifest (at least 1, or there is no floor). `recordedAt` is the ledger's time of
 * the NEWEST pooled run's event (the 90 days count on that clock); `at` that run's own edge
 * clock. `source` is a constant: the figure is the edge's own report, and the ledger checked
 * only that its counts are possible.
 */
export interface ReportedNoiseFloor extends NoiseFloor {
  readonly at: string;
  readonly recordedAt: string;
  readonly source: typeof NOISE_FLOOR_SOURCE;
  readonly runs: number;
  /** The turns of the largest pooled run: the sample the margin counts the floor as (`NoiseFloor.largestRun`). */
  readonly largestRun: number;
  readonly runsUnderCurrentManifest: number;
  /** Each pooled run, oldest first: the ledger's time of its event and its own counts (the verifier prints them). */
  readonly pooled: ReadonlyArray<{ readonly recordedAt: string; readonly items: number; readonly agreeAB: number }>;
}

/** A group of `measures()`, and optionally the manifest a floor must have been made under. */
export interface NoiseFloorGroup {
  readonly channel: string;
  readonly kind: string;
  readonly tupleHash: string;
  /** The current manifest of the group. Absent: `groupManifestOf(state, group)`. */
  readonly manifestHash?: string;
}

/**
 * The manifest a group's rulings are made under NOW: the manifest of the group's most
 * recently recorded ruling. Since 12/5 that is the manifest the item named AT THE RULING
 * (`RulingRow.manifestHash`, written from a log's first epoch on); for a ruling row without
 * it, the manifest of the ruling's item as it is now (an item row names the manifest of its
 * latest observation). So an item re-observed under a new manifest no longer changes a
 * group's manifest, and with it a rate, before a ruling is made under it.
 * Null when the folds hold no ruling of the group. Never throws.
 */
export function groupManifestOf(state: Partial<Pick<FoldState, 'rulings' | 'items'>>, group: Pick<NoiseFloorGroup, 'channel' | 'kind' | 'tupleHash'>): string | null {
  try {
    const rulings = state.rulings;
    const items = state.items;
    if (rulings === null || typeof rulings !== 'object' || items === null || typeof items !== 'object') return null;
    let best: { seq: number; manifestHash: string } | null = null;
    for (const r of Object.values(rulings)) {
      if (r === null || typeof r !== 'object' || r.tupleHash !== group.tupleHash || typeof r.recordedSeq !== 'number') continue;
      const item = Object.hasOwn(items, r.itemId) ? items[r.itemId] : undefined;
      if (!item || item.channel !== group.channel || item.kind !== group.kind || typeof item.manifestHash !== 'string') continue;
      // 12/5: the manifest the item named AT THE RULING, when the row says it (from a log's first epoch on). An item observed
      // again under another manifest then changes nothing until a ruling is made under it.
      const manifestHash = typeof r.manifestHash === 'string' ? r.manifestHash : item.manifestHash;
      if (best === null || r.recordedSeq > best.seq) best = { seq: r.recordedSeq, manifestHash };
    }
    return best === null ? null : best.manifestHash;
  } catch {
    return null;
  }
}

/**
 * Why a group has no noise floor at `now` (12/5, R2 and R10), so a page can say which:
 *   `no-run`                         the log holds no run of the group;
 *   `expired`                        it holds runs, and the ledger recorded none in the last 90 days;
 *   `no-run-under-current-manifest`  runs exist in the 90 days, and none ran under the manifest
 *                                    the group's rulings are made under now (fails closed);
 *   `now-before-a-run`               a run is dated after `now` (V12): this reading cannot see every run;
 *   `unreadable`                     the row, a run of it, or `now` is not what it should be.
 */
export type NoFloorReason = 'no-run' | 'expired' | 'no-run-under-current-manifest' | 'now-before-a-run' | 'unreadable';
/** The fixed words of each reason, for the ledger's page and the verifier's report alike. */
export const NO_FLOOR_WORDS: Record<NoFloorReason, string> = {
  'no-run': 'no replay run yet',
  expired: 'the last replay run is more than 90 days old',
  'no-run-under-current-manifest': 'no floor under the current manifest',
  'now-before-a-run': 'a replay run is dated after the time the counts are read at',
  unreadable: 'the replay record cannot be read',
};
export type NoiseFloorReading = { readonly floor: ReportedNoiseFloor; readonly why: null } | { readonly floor: null; readonly why: NoFloorReason };

/**
 * The noise floor of one channel, kind and tuple at `now`, or why there is none (T4 P5,
 * piece I; spec 6.2, R2; as changed 12/5 after the second look, R2 and R8, and after the
 * review of F5).
 *
 * POOLED: the sum of `agreeAB` over the sum of `items` of ALL of the group's runs the ledger
 * RECORDED in the 90 days before `now`, WHATEVER manifest each ran under. For a day (12/5)
 * it was the LOWEST of those runs. With a margin that is the flattering choice: the lowest
 * of many honest runs is well under the agent's true self-agreement, and a low floor makes
 * "above the floor" easy (15 honest weekly runs printed it more than half the time from
 * nothing). A pooled figure gets MORE exact with every run, and one low run moves it by its
 * share only. A new manifest retires nothing; only time (90 days) or a new tuple does.
 *
 * And, separately, at least ONE of those runs must have been made under the group's CURRENT
 * manifest (`group.manifestHash`, or `groupManifestOf`): a floor measured only under other
 * manifests says nothing about this one. Otherwise there is no floor, and the reason is
 * `no-run-under-current-manifest`: it fails closed, and a page says exactly that.
 *
 * THE WINDOW IS THE LEDGER'S TIME (R8): a run is pooled by `recordedAt`, the time of its
 * event, not by `at`, the edge's own clock (which an edge may set up to 30 days back).
 *
 * `why: 'now-before-a-run'` (V12, R1): ANY run of the group dated after `now` (its `at` past
 * the slack, or its `recordedAt`). A `now` set before the log's last report would otherwise
 * read a floor without the later run. It never throws: anything unexpected is `unreadable`
 * (a run of fewer than 20 turns included: the door has refused those since 12/5).
 */
export function noiseFloorReading(
  state: Pick<FoldState, 'replays'> & Partial<Pick<FoldState, 'rulings' | 'items'>>, group: NoiseFloorGroup, now: string,
): NoiseFloorReading {
  const none = (why: NoFloorReason): NoiseFloorReading => ({ floor: null, why });
  try {
    if (state === null || typeof state !== 'object' || group === null || typeof group !== 'object') return none('unreadable');
    const table = state.replays;
    if (table === null || typeof table !== 'object') return none('unreadable');
    if (typeof now !== 'string') return none('unreadable');
    const nowMicros = tsMicros(now);
    const key = replayKey(group.channel, group.kind, group.tupleHash);
    if (!Object.hasOwn(table, key)) return none('no-run');
    const row = table[key];
    if (row === null || typeof row !== 'object') return none('unreadable');
    if (row.channel !== group.channel || row.kind !== group.kind || row.tupleHash !== group.tupleHash || !Array.isArray(row.runs)) return none('unreadable');
    const manifest = typeof group.manifestHash === 'string' ? group.manifestHash : groupManifestOf(state, group);
    let items = 0;
    let agreeAB = 0;
    let newest: { at: string; recordedAt: string; micros: number } | null = null;
    let weighed = 0;
    let underCurrent = 0;
    const pooled: Array<{ recordedAt: string; items: number; agreeAB: number }> = [];
    for (const run of row.runs) {
      // One run that is not a run: the whole row is not trusted.
      if (run === null || typeof run !== 'object' || typeof run.manifestHash !== 'string' || typeof run.at !== 'string' || typeof run.recordedAt !== 'string' || replayArithmeticProblem(run) !== null) return none('unreadable');
      const recorded = tsMicros(run.recordedAt);
      // V12 (12/4): a run dated after `now` (whatever its manifest) means `now` is before the log's end for this group: no floor.
      if (tsMicros(run.at) > nowMicros + REPLAY_FUTURE_SLACK_MS * 1000 || recorded > nowMicros) return none('now-before-a-run');
      // R8 (12/5): the 90 days are counted on the ledger's time of the run's event.
      if (recorded < nowMicros - NOISE_FLOOR_MAX_AGE_MS * 1000) continue;
      weighed++;
      // R2 (12/5): EVERY run in the window is pooled, whatever its manifest. The current manifest is only counted.
      if (manifest !== null && run.manifestHash === manifest) underCurrent++;
      // Review of F5 (12/5): pooled, not the lowest. The sums are the floor.
      items += run.items;
      agreeAB += run.agreeAB;
      pooled.push({ recordedAt: run.recordedAt, items: run.items, agreeAB: run.agreeAB });
      if (newest === null || recorded >= newest.micros) newest = { at: run.at, recordedAt: run.recordedAt, micros: recorded };
    }
    if (newest === null) return none(row.runs.length === 0 ? 'no-run' : 'expired');
    // R2: no run in the window under the manifest the group's rulings are made under now (or no ruling at all): no floor.
    if (underCurrent < 1) return none('no-run-under-current-manifest');
    if (!Number.isSafeInteger(items) || !Number.isSafeInteger(agreeAB) || items < NOISE_FLOOR_MIN_ITEMS || agreeAB > items) return none('unreadable');
    return { floor: { items, agreeAB, agreementPct: (100 * agreeAB) / items, at: newest.at, recordedAt: newest.recordedAt, source: NOISE_FLOOR_SOURCE, runs: weighed, largestRun: Math.max(...pooled.map((r) => r.items)), runsUnderCurrentManifest: underCurrent, pooled }, why: null };
  } catch {
    return none('unreadable');
  }
}

/**
 * The floor of `noiseFloorReading`, or null. This is the ONE thing to pass as `checkRate`'s
 * second argument, for the ledger's measures page and the verifier alike:
 * `checkRate(rateCounts(k.silent), noiseFloorOf(state, k, now))` with `k` a row of
 * `measures()` and `now` the time the counts are read at.
 */
export function noiseFloorOf(
  state: Pick<FoldState, 'replays'> & Partial<Pick<FoldState, 'rulings' | 'items'>>, group: NoiseFloorGroup, now: string,
): ReportedNoiseFloor | null {
  return noiseFloorReading(state, group, now).floor;
}

/**
 * A percentage as text, with one decimal (D1, 12/5): "70.0". It says "100.0" only when
 * every one of `of` is counted and "0.0" only when none is: 1,999 of 2,000 prints as "99.9",
 * never "100.0". Counts that are not counts, or `of` 0, print as "0.0".
 */
export function pctText(n: number, of: number): string {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(of) || of <= 0 || n <= 0) return '0.0';
  if (n >= of) return '100.0';
  return Math.min(99.9, Math.max(0.1, Math.round((1000 * n) / of) / 10)).toFixed(1);
}

/**
 * THE way a rate or a floor is printed, everywhere (D1, 12/5: the page, its JSON and the
 * verifier's report): the raw counts first, the percentage beside them: "14 of 20 (70.0%)".
 * A percentage is never printed without the counts it is made of.
 */
export function countPct(n: number, of: number): string {
  const c = (x: number) => (Number.isSafeInteger(x) && x >= 0 ? String(x) : '0');
  return `${c(n)} of ${c(of)} (${pctText(n, of)}%)`;
}

/**
 * How far, in points, a rate must be from the floor before it may be called above or below
 * it (D1, the founder, 12/5; as changed after the two reviews of F5):
 *
 *   margin = max(5, 1.645 * 100 * sqrt(c(1 - c) * (1 / n + 1 / k)))     c = (x + y' + 1) / (n + k + 2)
 *
 * with x of n the checks that matched, k the turns of ONE run (`marginItems`: the largest
 * run in the pool; for a single run, its turns), and y' the pooled proportion of agreeing
 * turns scaled to k: y' = (agreeAB / items) * k, NOT rounded (it is a quantity in a formula,
 * never printed). In plain words: it is the usual test for whether two proportions differ,
 * one-sided at about one in twenty; the margin is 1.645 standard errors of the difference,
 * computed as if the two shared one true rate (`c`; the +1 and +2 keep it from collapsing to
 * 0 when every check matched and every turn agreed).
 *
 * WHY ONE RUN'S WORTH (second review of F5). The printed floor is pooled over every run of
 * the 90 days. But the edge replays the newest resolved turn of each conversation in every
 * run, so 13 weekly runs of 26 turns are mostly the SAME 26 turns measured 13 times: the
 * pool's 338 turns are not 338 independent ones. A margin that counted them all called
 * noise "above" or "below" 10% to 16% of the time each on such a log. The ledger cannot see
 * which turns a run held, so the margin counts the floor as one run's worth of turns: the
 * honest bound until the edge reports distinct turns (F7). Its cost: more runs sharpen the
 * printed figure and not the margin.
 *
 * So when the rate and the agent's own self-agreement are truly the same, "above the floor"
 * is printed about one time in twenty and "below the floor" about one time in twenty, at
 * one comparison. It grows as either sample shrinks and is never under 5 points. The
 * printed percentages stay x/n and y/k. NaN for anything that is not a pair of counts.
 *
 * Measured (`t4-f5-margin.test.ts` holds each): see the README for the grids and the worst
 * figures.
 */
export function floorMarginPoints(
  rate: { readonly matches: number; readonly scored: number }, floor: { readonly agreeAB: number; readonly items: number }, marginItems: number = floor?.items,
): number {
  const ok = (n: unknown, of: unknown) => typeof n === 'number' && typeof of === 'number' && Number.isSafeInteger(n) && Number.isSafeInteger(of) && of > 0 && n >= 0 && n <= of;
  if (rate === null || typeof rate !== 'object' || floor === null || typeof floor !== 'object') return Number.NaN;
  if (!ok(rate.matches, rate.scored) || !ok(floor.agreeAB, floor.items)) return Number.NaN;
  if (typeof marginItems !== 'number' || !Number.isSafeInteger(marginItems) || marginItems < 1 || marginItems > floor.items) return Number.NaN;
  // The pooled proportion, as that many agreeing turns of one run (not rounded).
  const y = (floor.agreeAB / floor.items) * marginItems;
  const c = (rate.matches + y + 1) / (rate.scored + marginItems + 2);
  return Math.max(NOISE_MARGIN_MIN_POINTS, NOISE_MARGIN_Z * 100 * Math.sqrt(c * (1 - c) * (1 / rate.scored + 1 / marginItems)));
}

/**
 * Where a printed rate stands against the floor (D1; symmetric since the review of F5). The
 * rate and its counts are printed in all three, so a low rate is never hidden:
 *   `above-floor`           above the floor by MORE than the margin;
 *   `not-distinguishable`   within the margin on either side: "not distinguishable from the
 *                           agent's own noise at this sample size", with the side the raw
 *                           figure fell on;
 *   `below-floor`           below the floor by MORE than the margin.
 * (For a day "below" was said for any rate under the floor, by however little: the same
 * indistinguishable case stated as a fact, about half the time with no real difference.)
 */
export type RateStanding = 'above-floor' | 'not-distinguishable' | 'below-floor';

/** The fixed words of each standing: the page and the verifier print these and no others. */
export const RATE_STANDING_WORDS: Record<RateStanding, string> = {
  'above-floor': 'above the floor',
  'not-distinguishable': 'not distinguishable from the agent\'s own noise at this sample size',
  'below-floor': 'below the floor',
};

export type CheckRate =
  | {
    readonly shown: true;
    readonly ratePct: number; readonly noisePct: number;
    /** The counts both percentages are made of: printed beside them, always. */
    readonly matches: number; readonly scored: number; readonly floorAgreeAB: number; readonly floorItems: number;
    /** How many runs the floor is pooled over, and the turns of the largest of them (what the margin counts the floor as). */
    readonly floorRuns: number; readonly floorLargestRun: number;
    readonly marginPoints: number; readonly standing: RateStanding;
    /**
     * D2, G4 (12/5). The LOWER BOUND, from the same counts: `matches` of `drawn`, with every
     * drawn check that was left out, voided, held, not observed, unanswered or lost to timing
     * counted as a miss (and a difference still waiting for its answer, or answered "a
     * slip"). With its own standing against the floor, on its own sample.
     */
    readonly lowerBound: { readonly matches: number; readonly drawn: number; readonly pct: number; readonly marginPoints: number; readonly standing: RateStanding };
    /** Of `drawn`: never scored (left out, not observed, unanswered). */
    readonly unscored: number;
    /** False when `unscored` is more than a third of `drawn`: then only the lower bound may be printed, with the reason. */
    readonly headline: boolean;
  }
  | { readonly shown: false; readonly reason: 'no-noise-floor' | 'too-few-checks'; readonly scored: number; readonly needed: number };

/** "8 runs", "1 run". */
const runsText = (n: number): string => `${n} ${n === 1 ? 'run' : 'runs'}`;

/**
 * Which side of the floor the raw figure fell on, for a rate inside the margin: "5.0 points
 * below", "3.3 points above", "level with the floor". Made from the counts, to one decimal.
 */
export function sideText(r: { readonly matches: number; readonly scored: number; readonly floorAgreeAB: number; readonly floorItems: number }): string {
  // Compared as whole numbers (x * k against y * n), so two equal fractions are never apart by a rounding.
  const lhs = r.matches * r.floorItems;
  const rhs = r.floorAgreeAB * r.scored;
  if (lhs === rhs) return 'level with the floor';
  const points = Math.abs((100 * r.matches) / r.scored - (100 * r.floorAgreeAB) / r.floorItems);
  return `${points.toFixed(1)} points ${lhs > rhs ? 'above' : 'below'}`;
}

/**
 * THE sentence of a shown rate, the same on the ledger's page and in the verifier's report
 * (D1; one function since the review of F5, so the two cannot drift):
 *   "matched 20 of 20 (100.0%); agent against agent 131 of 160 (81.9%) over 8 runs; above the floor (margin 16.3 points, counting the floor as one run of 20 turns)"
 *   "matched 14 of 20 (70.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 10.0 points below (margin 22.9 points)"
 * The margin is printed in every case; with more than one run pooled it says what it counts
 * the floor as (`floorMarginPoints`: one run's worth of turns, because runs may replay the
 * same turns).
 */
export function rateLine(r: Extract<CheckRate, { shown: true }>): string {
  const floor = `agent against agent ${countPct(r.floorAgreeAB, r.floorItems)} over ${runsText(r.floorRuns)}`;
  const stands = (standing: RateStanding, of: number) => (standing === 'not-distinguishable' ? `${RATE_STANDING_WORDS[standing]}, ${sideText({ ...r, scored: of })}` : RATE_STANDING_WORDS[standing]);
  // Second review of F5: with more than one run pooled, each margin says what it counts the floor as.
  const oneRun = r.floorRuns > 1 ? `, counting the floor as one run of ${r.floorLargestRun} turns` : '';
  const bound = `lower bound ${countPct(r.lowerBound.matches, r.lowerBound.drawn)} with ${LOWER_BOUND_COUNTS}: ${stands(r.lowerBound.standing, r.lowerBound.drawn)} (margin ${r.lowerBound.marginPoints.toFixed(1)} points${oneRun})`;
  // D2: with more than a third of the drawn checks never scored there is no headline rate, only the bound and the reason.
  if (!r.headline) return `no headline rate: ${r.unscored} of ${r.lowerBound.drawn} drawn checks were never scored (more than a third); ${floor}; ${bound}; ${SELECTIVE_SILENCE_LIMIT}`;
  return `matched ${countPct(r.matches, r.scored)}; ${floor}; ${stands(r.standing, r.scored)} (margin ${r.marginPoints.toFixed(1)} points${oneRun}); ${bound}; ${SELECTIVE_SILENCE_LIMIT}`;
}

/**
 * `rateLine` from the COUNTS alone, or null when they give no rate: for a page that holds a
 * view (counts) and must print the sentence the verifier prints. It runs `checkRate` itself,
 * so the sentence can say nothing the counts do not. Never throws.
 */
export function rateSentence(counts: RateCounts, floor: { readonly items: number; readonly agreeAB: number; readonly runs?: number; readonly largestRun?: number } | null): string | null {
  try {
    if (floor === null || typeof floor !== 'object') return null;
    const r = checkRate(counts, { items: floor.items, agreeAB: floor.agreeAB, agreementPct: (100 * floor.agreeAB) / floor.items, ...(floor.runs !== undefined ? { runs: floor.runs } : {}), ...(floor.largestRun !== undefined ? { largestRun: floor.largestRun } : {}) });
    return r.shown ? rateLine(r) : null;
  } catch {
    return null;
  }
}

/** What `checkRate` takes: the rate's two numbers, and what its lower bound and the one-third rule are made of (D2). */
export interface RateCounts { readonly matches: number; readonly misses: number; readonly drawn: number; readonly unscored: number }

/**
 * The numbers a kind's rate is made of (12/5: G1, G2, D2, G4). The ONE place they are made:
 * the ledger's page and the verifier both make their rate from this, so they agree.
 *
 *   matches   the checks scored a match.
 *   misses    the checks scored a miss, AND each of these, counted as a miss:
 *             every check drawn in an abandoned epoch (`leftOutAbandoned`, and S-3: `abandonedOther`);
 *             every ruling the seed draws that was lost (`lostToTiming`, G2, S-2).
 *   drawn     everything the sampler drew, or should have, in weeks that count: `drawnVouched`
 *             (every drawn check of a closed, vouched epoch but one still open) plus
 *             the abandoned ones plus `lostToTiming`. The LOWER BOUND is `matches / drawn`:
 *             everything in `drawn` that is not a match counts as a miss.
 *   unscored  of `drawn`: left out (held, voided, late), not observed, or unanswered. When it
 *             is more than a third of `drawn`, no headline rate is shown (`checkRate`).
 *
 * The edge as witness (12/5): `drawnBeforeReceipt` (the checks drawn before the log's first
 * receipt) is in `drawn` and in `unscored`, and in neither `matches` nor `misses`. So each
 * is a miss in the lower bound, weighs in the one-third rule, and is in no headline rate.
 * Absent (every log with no receipt) it adds nothing. A value that is not a count makes
 * `drawn` not a count, and `checkRate` then shows no rate (fail closed).
 *
 * Piece 5b (the verifier's pricing input; each absent without it, and then nothing changes):
 * `witnessMisses` is in `misses` and in `drawn`, like `lostToTiming`. `unvouchedMatches` is
 * already in `drawnVouched` and is added to `unscored`: a miss in the lower bound, in no
 * headline rate, and it weighs in the one-third rule. (`withheldMisses` is part of `misses`
 * already and adds nothing here.)
 *
 * Piece 5d: `witnessUnscored` (a ruling the seed draws, never drawn because of something no
 * receipts file vouches for) is added to `drawn` and to `unscored`, like a check drawn before
 * the first receipt. (`lateOutcomeMisses` is part of `misses` already.)
 */
export function rateCounts(
  silent: Pick<KindMeasures['silent'], 'matches' | 'misses' | 'leftOutAbandoned' | 'abandonedOther' | 'lostToTiming' | 'drawnVouched' | 'unscoredVouched' | 'drawnBeforeReceipt' | 'witnessMisses' | 'unvouchedMatches' | 'witnessUnscored'>,
): RateCounts {
  const before = silent.drawnBeforeReceipt === undefined ? 0 : silent.drawnBeforeReceipt;
  const sentNotTaken = silent.witnessMisses === undefined ? 0 : silent.witnessMisses;
  const unvouched = silent.unvouchedMatches === undefined ? 0 : silent.unvouchedMatches;
  const neverDrawn = silent.witnessUnscored === undefined ? 0 : silent.witnessUnscored;
  return {
    matches: silent.matches,
    misses: silent.misses + silent.leftOutAbandoned + silent.abandonedOther + silent.lostToTiming + sentNotTaken,
    drawn: silent.drawnVouched + silent.leftOutAbandoned + silent.abandonedOther + silent.lostToTiming + before + sentNotTaken + neverDrawn,
    unscored: silent.unscoredVouched + before + unvouched + neverDrawn,
  };
}

/** D2: no headline rate when more than one drawn check in this many was never scored. */
export const UNSCORED_ONE_IN = 3;
/** D2: what neither number can show, in fixed words: the page and the verifier's report print it beside every rate. */
export const SELECTIVE_SILENCE_LIMIT = 'an edge that reports only agreeing outcomes raises the first number, not the second';
/** D2: what the lower bound counts as a miss, in fixed words. */
export const LOWER_BOUND_COUNTS = 'every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss';

/**
 * Whether a rate may be shown for M matches and X misses, the rate, and where it stands
 * against the floor (spec 6.2, R2: the noise floor comes before any number; D1, 12/5).
 * A rate is returned only when a noise floor exists (a run over at least 20 items) and M + X
 * is at least 20. Otherwise: the reason, and no number. It takes counts of silent checks;
 * there is no argument an approval could be passed in.
 *
 * D1 (the founder, 12/5; as changed after the review of F5). A rate that may be shown is
 * always returned with the counts it and the floor are made of, and with its `standing`:
 * "above the floor" only when it is above by more than `floorMarginPoints`, "below the
 * floor" only when it is below by more than it, and "not distinguishable" in between.
 *
 * D2, G4 (the founder, 12/5). A rate that may be shown comes with its LOWER BOUND from the
 * same counts (`matches` of `drawn`: every drawn check that was left out, voided, held, not
 * observed, unanswered or lost to timing counts as a miss), and `headline` is false when
 * more than a third of the drawn checks were never scored: then only the bound is printed,
 * with the reason. What neither number can show is `SELECTIVE_SILENCE_LIMIT`: an edge that
 * reports only agreeing outcomes raises the first number, not the second. Worked examples
 * (floor 16 of 20): 20 matched, 0 missed, 8 voided before their outcome: 20 of 20 (100.0%)
 * and a lower bound of 20 of 28 (71.4%); 8 × 3 = 24 is not more than 28, so the headline
 * stands. With 11 voided: 11 × 3 = 33 is more than 31: no headline, lower bound 20 of 31
 * (64.5%). 20 matched and 40 never observed: no headline, lower bound 20 of 60 (33.3%).
 *
 * It fails closed on numbers that are not counts (review of 12/3, L3). A noise floor counts
 * only when `items` and `agreeAB` are non-negative safe integers, `agreeAB` is at most
 * `items`, and `agreementPct` is exactly `100 * agreeAB / items`; anything else (NaN, a
 * string, a missing field, 140, a percentage that is not the counts') is "no noise floor".
 * The counts must be non-negative safe integers; anything else is "too few checks" with
 * `scored` 0. No comparison with NaN or `undefined` can fall through to a rate.
 */
export function checkRate(counts: RateCounts, floor: NoiseFloor | null): CheckRate {
  const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  // D2: `drawn` and `unscored` are counts too, `drawn` holds every scored check, and `unscored` is part of `drawn`. Anything else is not counts.
  const countsOk = counts !== null && typeof counts === 'object' && count(counts.matches) && count(counts.misses) && count(counts.matches + counts.misses)
    && count(counts.drawn) && count(counts.unscored) && counts.drawn >= counts.matches + counts.misses && counts.unscored <= counts.drawn - counts.matches;
  const scored = countsOk ? counts.matches + counts.misses : 0;
  const no = (reason: 'no-noise-floor' | 'too-few-checks'): CheckRate => ({ shown: false, reason, scored, needed: MIN_SCORED_CHECKS });
  const floorOk = floor !== null && typeof floor === 'object' && count(floor.items) && floor.items >= NOISE_FLOOR_MIN_ITEMS
    && count(floor.agreeAB) && floor.agreeAB <= floor.items
    && typeof floor.agreementPct === 'number' && floor.agreementPct === (100 * floor.agreeAB) / floor.items // NaN fails the comparison
    && (floor.runs === undefined || (count(floor.runs) && floor.runs >= 1 && floor.runs * NOISE_FLOOR_MIN_ITEMS <= floor.items))
    // The largest run: at least 20 turns, no more than the pool, and no smaller than the pool's mean run (it is the LARGEST). With
    // no run count it is one run: the pool itself.
    && (floor.largestRun === undefined || (count(floor.largestRun) && floor.largestRun >= NOISE_FLOOR_MIN_ITEMS && floor.largestRun <= floor.items
      && floor.largestRun * (floor.runs ?? 1) >= floor.items && floor.largestRun <= floor.items - NOISE_FLOOR_MIN_ITEMS * ((floor.runs ?? 1) - 1)))
    // More than one run and no word of the largest: the margin cannot be made. Fail closed.
    && ((floor.runs ?? 1) === 1 || floor.largestRun !== undefined);
  if (!floorOk) return no('no-noise-floor');
  // Counts that are not counts were scored as 0 above.
  if (scored < MIN_SCORED_CHECKS) return no('too-few-checks');
  const ratePct = (100 * counts.matches) / scored;
  const largestRun = floor.largestRun ?? floor.items;
  const marginPoints = floorMarginPoints({ matches: counts.matches, scored }, floor, largestRun);
  if (!(marginPoints >= NOISE_MARGIN_MIN_POINTS)) return no('no-noise-floor'); // NaN: fail closed
  // D1, symmetric (review of F5): "above" and "below" only past the margin; the rest is inside the noise.
  const stands = (pct: number, margin: number): RateStanding => (pct - floor.agreementPct > margin ? 'above-floor' : floor.agreementPct - pct > margin ? 'below-floor' : 'not-distinguishable');
  // D2, G4: the lower bound, on its own (larger) sample: everything drawn that is not a match is a miss.
  const boundPct = (100 * counts.matches) / counts.drawn;
  const boundMargin = floorMarginPoints({ matches: counts.matches, scored: counts.drawn }, floor, largestRun);
  if (!(boundMargin >= NOISE_MARGIN_MIN_POINTS)) return no('no-noise-floor');
  return {
    shown: true, ratePct, noisePct: floor.agreementPct, matches: counts.matches, scored, floorAgreeAB: floor.agreeAB, floorItems: floor.items, floorRuns: floor.runs ?? 1, floorLargestRun: largestRun, marginPoints,
    standing: stands(ratePct, marginPoints),
    lowerBound: { matches: counts.matches, drawn: counts.drawn, pct: boundPct, marginPoints: boundMargin, standing: stands(boundPct, boundMargin) },
    unscored: counts.unscored,
    // D2: more than a third of the drawn checks never scored: no headline rate.
    headline: !(counts.unscored * UNSCORED_ONE_IN > counts.drawn),
  };
}
