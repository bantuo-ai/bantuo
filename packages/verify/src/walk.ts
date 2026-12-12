import {
  ADAPT_KINDS, ADAPT_RULE_VERSION, FOLD_NAMES, FoldError, actionOf, adapt, applyEvent, canScore, drawnBeforeWitness, drawU, eligible, firstReceiptSeq, emptyState, epochMayCloseAt, epochOverdueAt, eventOrderProblem, isDrawn,
  itemIdOf, itemIdOf2, itemPatternKey,
  epochKindKey, epochTaint, LOST_DRAWS_MAX_SHARE_PCT, LOST_DRAWS_MIN, samplingLosses,
  kindNoReplyDays, kindOutcomeSpec, kindQueueSpec, markActionsOf, noReplyDueOf, outcomeRefusal, patternCases, rulingInView, seatProblem, seedHash, silentCheckHidden,
  tsMicros, validateEvent, viewOf,
  type ChainedEvent, type EpochAbandonReason, type EpochTaint, type FoldState, type NeverSilent, type Outcome, type PackManifest, type PackOutcome,
  type PatternCase, type PayloadOf,
} from '@bantuo/core';
import { killSwitchReport } from './killswitch.ts';
import { isAcceptedManifest } from './manifest-list.ts';

/**
 * One pass over a person's events for checks 3, 8, 9 and 10 (T4 P5, spec section 9).
 *
 * The walk folds the log one event at a time with core's own reducer (`applyEvent`), so at
 * every event it holds the state the ledger held at that `seq`. Each check looks at an event
 * BEFORE it is applied, against that state, and calls core's pure functions for the answer
 * (`seedHash`, `drawU`, `isDrawn`, `eligible`, `outcomeRefusal`, `patternCases`, `adapt`).
 * Nothing is folded twice: check 10 needs the decided cases as each verdict saw them, and
 * folding one prefix per verdict would be quadratic, so the cases are kept up to date as the
 * walk goes: one ITEM's cases are recomputed, by core's `patternCases` over that item's rows
 * only (core: a case is item-local), whenever an event touches the item, one of its rulings
 * or one of their cards; and every keyed item's when an epoch is abandoned (that event
 * rewrites silent checks and outcomes it does not name).
 *
 * A finding names a check, a code and the `seq` of the event it is about. It never holds a
 * value from a payload other than a number, an id's position (a `seq`) or a closed enum.
 */

export type WalkCheck = 3 | 8 | 9 | 10;

export const FINDING_CODES = [
  // Check 3: the draw.
  'SEED_MISMATCH', 'SEED_REUSED', 'SEED_HASH_REUSED', 'EPOCH_CLOSE_WITHOUT_OPEN',
  'DRAW_MISSING', 'DRAW_NOT_BY_SEED', 'DRAW_NOT_ELIGIBLE', 'DRAW_NOT_ADJACENT', 'DRAW_IN_OTHER_EPOCH',
  'SILENT_VERDICT_MISSING', 'SILENT_WITHOUT_DRAW', 'DRAW_AFTER_ABANDON',
  // Check 3, second look of 12/4: when an epoch opens and closes (V1, V4), what stands outside one (V7),
  // what the ledger says of a manifest (V5), and the item id a draw rests on (V10).
  'EPOCH_OVERDUE', 'EPOCH_CLOSED_EARLY', 'SEED_NOT_COMMITTED', 'EPOCH_OPEN_NOT_ADJACENT', 'EPOCH_NOT_CONSECUTIVE',
  'RULING_OUTSIDE_EPOCH', 'LISTED_FLAG_MISSING', 'ITEM_ID_NOT_DERIVED',
  // Check 3, the edge as witness: an item whose first observation carries an edge's nonce has the id that nonce gives, and a nonce makes one item.
  'ITEM_ID_NOT_FROM_NONCE', 'ITEM_NONCE_REUSED',
  // Check 3, piece 6 (0.15.0), a cut export (format 5) only: the file does not end at a week's edge. Found by `cutEdgeProblem` (`cut.ts`), not by the walk.
  'CUT_NOT_AT_WEEK_EDGE',
  // Check 8: outcomes. The refusal codes are core's (`outcomeRefusal`).
  'OUTCOME_BEFORE_RULING', 'OUTCOME_IN_FUTURE', 'OUTCOME_BEFORE_DUE', 'OUTCOME_NOT_IN_MANIFEST', 'RULING_VOIDED',
  'DRAFT_CLASS_NOT_ALLOWED', 'CLASS_DISTANCE_MISMATCH', 'OUTCOME_ACTIONS_NOT_MANIFEST', 'UNKNOWN_ITEM', 'UNKNOWN_RULING',
  'DRAW_DUE_NOT_RULINGS',
  // Check 8, the walk's rule on voids (0.14.0): a ruling is voided by a change of its item, at once, and by nothing else.
  'VOID_NOT_AT_CHANGE', 'CHANGE_NOT_VOIDED',
  // Check 9: a silent ruling is on no card before its outcome, and no card names any ruling of
  // its item and observation while its check is hidden.
  'SILENT_RULING_ON_CARD', 'ONE_TAP_WITHOUT_MISMATCH', 'CARD_WHILE_CHECK_HIDDEN',
  // Check 10: the adapting recommendation.
  'SHAPED_BY_DIFFERS', 'SHOWN_ACTION_DIFFERS', 'GUARD_ADAPTED', 'PATTERN_KEY_NOT_ITEMS',
  // 12/5: the two events that say when adaptation is on (vocabulary version 3).
  'PATTERN_KEY_WHILE_STOPPED', 'ADAPT_SWITCH_NOT_CONSECUTIVE', 'ADAPT_RULE_VERSION_UNKNOWN',
  // Review of 12/3 (L1): a key on an item whose manifest the ledger did not list; a verdict that is due a key and has none.
  'PATTERN_KEY_UNLISTED', 'PATTERN_KEY_MISSING',
  // Check 3, the plan reads (0.20.0): a plan read of the edge's own journal that the log contradicts.
  'KILL_SWITCH_PLAN_CONTRADICTS_LOG',
  // Any of them.
  'MANIFEST_MISSING', 'FOLD_STOPPED',
] as const;
export type FindingCode = (typeof FINDING_CODES)[number];

export interface Finding {
  check: WalkCheck;
  code: FindingCode;
  /** The event the finding is about. */
  seq: number;
  /** The other events it names (the ruling of a draw, the opening of an epoch), in order. */
  seqs?: number[];
  /** A closed word that narrows the code: why a ruling was not eligible, which guard was set. Never text from the file. */
  why?: string;
}

/** What the walk knows of one ruling, from its own events. */
interface RulingMeta {
  seq: number;
  at: string;
  itemId: string;
  /** The item's channel when the ruling was recorded (a kind is named by its channel and kind). */
  channel: string;
  decisionType: string;
  answer: string;
  edgeChecks: number;
  hasDraft: boolean;
  /** The epoch open when the ruling was recorded: the one its draw belongs to (spec 4.2). */
  epoch: number | null;
  /** The item's hold was open when the ruling was recorded. */
  held: boolean;
  /** The ruling was in view when it was recorded (core's `rulingInView`, from the folds at its sequence). */
  inView: boolean;
  /** The item's row said its manifest is listed (`item.observed.manifestListed`) when the ruling was recorded. */
  listed: boolean;
  /** The edge as witness: the ruling's fold row does not say `unanchored` (always so in a log with no receipt). */
  anchored: boolean;
  /** 0.20.0 (GAP-193(e)): a kill switch covering the ruling's channel was on when it was recorded (its fold row says `killSwitch`). */
  killSwitch: boolean;
  kind: string;
  manifestHash: string;
  /** The `at` of the item observation the ruling rules. */
  itemObservedAt: string | undefined;
  drawSeq: number | null;
  drawEpoch: number | null;
  verdict: string | null;
}

export interface EpochReport {
  epoch: number;
  closed: boolean;
  /** Why the epoch was abandoned, when it was: its seed is never revealed, so nothing in it can be redrawn. */
  abandoned?: EpochAbandonReason;
  silentPerMille: number;
  /** Rulings recorded while it was open. */
  rulings: number;
  /** `check.drawn` events in it. */
  draws: number;
}

/**
 * Something a check could not stand behind, that is not a failure of the log's own rules
 * (second look of 12/4; second and third rounds). It makes its check PARTIAL: neither a pass
 * nor a fail. The ledger holds every seed and key and writes every event, so each of these
 * is a way it could choose what gets checked, and nothing in a file can tell an honest use
 * from that. All but the last are check 3's.
 *   `EPOCH_ABANDONED`              an epoch was abandoned: its seed is never revealed. From
 *       then on check 3 of this log is PARTIAL, for good.
 *   `ABANDONED_WITH_DRAWN_CHECKS`  the abandoned epoch held drawn checks, scored or not. They
 *       are left out of every count, and a ledger could drop a bad week this way, before or
 *       after it knew the outcomes.
 *   `OPENED_AFTER_ABANDONMENT`     an epoch opened right after an abandoned one: its seed is
 *       the first of a chain again. A ledger could abandon epochs until it holds a seed it likes.
 *   `SEED_CHAIN_RESTARTED`         that epoch opened with a seed hash the abandoned one did
 *       not commit to: a new seed chain (the operator's reseed after a lost seed).
 *   `RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH`  a ruling that could be drawn was recorded with
 *       no epoch open, after an abandonment: nothing can ever redraw it.
 *   `RATE_ZERO_AFTER_SAMPLING`     an epoch opened at rate 0 after the log had an epoch that
 *       draws: a week in which nothing is checked.
 *   `DRAWS_LOST_TO_TIMING`         in one epoch, for one kind, more than a tenth (and at least
 *       2) of the rulings the seed draws were not eligible because the ruling is dated more
 *       than 24 hours after its item, or its item does not say its manifest is listed, or
 *       (in a log that holds a receipt) its item was not sent after a receipt that covers
 *       the epoch's seed. All
 *       are the ledger's own word (it dates the events and writes the flag), so it could
 *       keep rulings out of the sample that way (R2).
 *   `UNLISTED_MANIFEST_IN_DRAWING_EPOCH`  an item of a kind that can be drawn was observed
 *       under a manifest that is not on this verifier's list while an epoch that draws was
 *       open: its rulings are never drawn, so items could be moved out of the sample.
 *   `SCORED_UNDER_UNLISTED_MANIFEST` (check 8)  a check was scored under a manifest that is
 *       not on this verifier's list: what counts as a match was the ledger's own word.
 *
 *   `RATE_CHANGED_MORE_THAN_ONCE` (12/5, G3)  the rate changed more than once in the log.
 *       Each change leaves one epoch out; a ledger that changed the rate at the opening of
 *       every week it expected to go badly would leave each of them out, with nothing partial.
 *   `DRAWS_KEPT_IN_VIEW` (check 3; S2-1, second review of F6)  more than a tenth (and at
 *       least 2) of the rulings the seeds draw were not eligible because the item was in
 *       view. A junk first observation that opens a card keeps the real ruling of the next
 *       observation out of the sample, and an honestly growing thread looks the same: so it
 *       is said, and nothing is counted as a miss.
 *   `ADAPTED_ON_UNBOUND_FACTS` (check 10; after the review of F6: A-1, A-4; it replaces the
 *       flat tenth, `PATTERN_FACTS_MISSING`)  a card was shown adapted, and it would have
 *       shown the evidence had the pattern facts been otherwise: with the one-per-sender
 *       rule not applied (senders merged into one bucket remove agreeing cases), or with
 *       every item that stated no fact counted as a case that agreed (a dropped fact removes
 *       one). The facts are the ledger's own words, bound to nothing the edge holds (F7).
 *   `CHECKS_BEFORE_FIRST_RECEIPT` (check 3; the edge as witness, the founder's decision of
 *       12/5)  the log holds a receipt, and checks were drawn before its first one. Those
 *       checks are in no match, miss or headline rate (core's `drawnBeforeWitness`), so a
 *       ledger could write a first receipt after a bad stretch and show a clean headline
 *       beside a much lower bound. Such a log is PARTIAL for good, whatever check 7 says.
 *   `ADAPT_SWITCHED_OFTEN` (check 10; A-2, as changed by A2-1)  a card was shown adapted,
 *       and it would have shown the evidence had the rulings made while the log said
 *       adaptation was STOPPED counted as cases that agreed. (A ruling made while it is
 *       stopped has no key and is in no window, so a ledger could switch around the rulings
 *       it wants out.) The NUMBER of switch events alone is not partial (it was: more than 2,
 *       so one ordinary off-and-on was PARTIAL for good); it is printed.
 *
 * 12/5 (G1, G2, G5; S-1 after the review of F6): `DRAWS_LOST_TO_TIMING` and an unlisted item
 * no longer LEAVE an epoch OUT, and they no longer turn a week's drawn checks into misses
 * either. Core counts, from the folds (`samplingLosses`), each ruling the seed draws that
 * was lost to `late`, `unlisted` or `in-view` as ONE miss, whether or not the threshold was
 * passed. The threshold (more than a tenth, at least 2) only decides whether check 3 is
 * PARTIAL, and it is computed here, from the full log.
 *
 * WHAT IS LEFT OUT (third round, R1): by EPOCH, never by time and never a kind's whole
 * rate. Core's `epochTaint` names the epochs that are not vouched for (the first epoch, an
 * abandoned one, the one after an abandonment, one that opened at a changed rate); their
 * checks are in no match, miss or rate, for good, and are counted in one number per kind.
 * The last three codes above leave out one epoch for ONE kind (`leftOutEpochKinds`), except
 * a check scored under an unlisted manifest, which still takes the kind's rate away.
 * A changed rate and the first epoch are NOT partial: they are said on check 3's line.
 */
export const PARTIAL_CODES = [
  'EPOCH_ABANDONED', 'ABANDONED_WITH_DRAWN_CHECKS', 'OPENED_AFTER_ABANDONMENT', 'SEED_CHAIN_RESTARTED', 'RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH',
  'RATE_ZERO_AFTER_SAMPLING', 'DRAWS_LOST_TO_TIMING', 'DRAWS_KEPT_IN_VIEW', 'UNLISTED_MANIFEST_IN_DRAWING_EPOCH', 'SCORED_UNDER_UNLISTED_MANIFEST',
  // 12/5 (G3): the rate changed more than once in the log. (A-1, A-2, A-4) an adapted card that rests on facts nothing binds; more than 2 switch events.
  'RATE_CHANGED_MORE_THAN_ONCE', 'ADAPTED_ON_UNBOUND_FACTS', 'ADAPT_SWITCHED_OFTEN',
  // The edge as witness (the founder's decision of 12/5): checks were drawn before the log's first receipt.
  'CHECKS_BEFORE_FIRST_RECEIPT',
  // 0.20.0 (GAP-193(e), fix round 1, F1): a seat kept writing on a channel the log says was stopped, past the in-flight grace.
  'KILL_SWITCH_SEAT_WRITES',
  // Fix round 2 (F2): a switch kept more than a tenth of the seeds' draws out; more than one window with seat writes in an epoch.
  'KILL_SWITCH_KEPT_DRAWS', 'KILL_SWITCH_WINDOWS_REPEATED',
  // The plan reads (review of #12257): a stop that kept a drawn ruling out and that no plan read of the edge saw.
  'KILL_SWITCH_WINDOW_UNSEEN',
] as const;
export type PartialCode = (typeof PARTIAL_CODES)[number];
export interface PartialNote {
  check: WalkCheck;
  code: PartialCode;
  seq: number;
  /** How many it is about: checks, rulings, items or epochs, by the code (`PARTIAL_COUNTS` in `checks.ts`). */
  count: number;
}

/** R2: the reasons a seed-drawn ruling was not eligible that rest on the ledger's own word alone (a time it wrote, a flag it wrote). */
export const TIMING_REASONS: readonly NeverSilent[] = ['late', 'unlisted'];

/**
 * Why the verifier gives no rate for a kind, whatever the counts say. One reason is left
 * (third round: every other loss is by epoch): a check of the kind was SCORED under a
 * manifest that is not on the verifier's list, so what counts as a match was the ledger's word.
 */
export type NoRateReason = 'manifest-not-on-list';

/** An epoch the verifier leaves out of every match, miss and rate, and why (core's `epochTaint`). */
export interface LeftOutEpoch { epoch: number; reason: EpochTaint }

/** One manifest the log's items name: what the report prints of it (V5). */
export interface ManifestReport {
  hash: string;
  /** From the manifest itself, when the file (or `--manifests`) carries it; null otherwise. */
  id: string | null;
  version: string | null;
  /** On this verifier's list. */
  accepted: boolean;
  /** How many item observations name it. */
  observations: number;
}

export interface WalkResult {
  findings: Finding[];
  /** What makes a check partial (V8). */
  partials: PartialNote[];
  /** The kinds (`channel` and `kind`) the verifier gives no rate for, and why. Keyed `channel\nkind`. */
  noRate: Map<string, NoRateReason>;
  /** Every manifest an item names, by hash. */
  manifests: ManifestReport[];
  /** Epochs that opened at rate 0: nothing is drawn in them (V7). */
  zeroRateEpochs: number;
  /** The edge as witness: how many `check.drawn` stand before the log's first `receipt.issued` (0 for a log with no receipt). Printed on check 3's line. */
  drawnBeforeFirstReceipt: number;
  /** The edge as witness: how many `receipt.issued` and `log.restored` the log holds (as far as it folds), and the first one's seq. Check 7 reads the events itself (`checkWitness`). */
  witnessEvents: { receipts: number; restores: number; firstSeq: number | null };
  /** The log holds a `receipt.issued` (as far as it folds): the words of a report that name receipts are printed only then. */
  hasReceipt: boolean;
  /** R1: the epochs that are not vouched for (core's `epochTaint`), in order. Their checks are in no match, miss or rate. */
  leftOutEpochs: LeftOutEpoch[];
  /**
   * 12/5 (G1, G5): epochs whose drawn checks count as MISSES for ONE kind each (keys of core's
   * `epochKindKey`), beyond what core finds itself: an item the LEDGER marked as listed
   * under a manifest this verifier does not accept, in an epoch that draws.
   */
  /** 12/5 (A2): while adaptation was on, the verdicts of listed, settled invitations and followers (`due`), and those of them whose item states no `mutuals` (an invite) or no sender. */
  /**
   * Check 10's own counts (A-1, A-2, A-4): the verdicts due a key while adaptation was on and those whose item stated no fact;
   * the switch events; the sender buckets that are on more than one item; the decided cases the one-per-sender rule leaves
   * out; the adapted verdicts that would show the evidence had the facts been otherwise.
   */
  patternFacts: {
    due: number; noMutuals: number; noSender: number; switches: number; repeatSenders: number; casesMerged: number; notRobust: number;
    /** A2-1: adapted verdicts that would show the evidence had the rulings made while adaptation was STOPPED counted as agreeing cases. */
    stoppedNotRobust: number;
    /** A2-2 (c): adapted verdicts in all. Each rests on its contrary cases coming from different sender buckets, which is the ledger's word. */
    adapted: number;
    /** A2-2 (a), (b): the most rulings, for one adapted verdict, of its kind and action made while adaptation was on that are no case of its key (another key, unlisted, or not decided); and the adapted verdicts that would show the evidence had those counted as agreeing. Printed, never partial: an honest log with two active keys trips it routinely. */
    otherKey: number; otherKeyNotRobust: number;
  };
  /** 12/5 (G3): how many epochs opened at another rate than the one before them. */
  rateChanges: number;
  /** 0.20.0 (the plan reads): the rulings the seeds draw that a kill switch kept out of the sample, with their seq and channel. */
  killSwitchKept: Array<{ seq: number; channel: string }>;
  /** R2: over every closed epoch, the rulings the seed draws, and those of them that were not eligible, by reason. */
  seedDraws: number;
  notEligible: Partial<Record<NeverSilent, number>>;
  /**
   * Events before the log's first `epoch.opened` that a seat wrote and core's seat rule would
   * refuse (`seatProblem`: never created, revoked, expired, or without the scope). Allowed
   * there (A7: a log from before the sampler), counted here, and said on check 2's line.
   */
  seatEventsBeforeEpochs: number;
  /** The `seq` at which core refused an event, or null when the whole log folds. */
  stoppedAt: number | null;
  /**
   * The edge as witness, step 7g: what CORE'S FOLD said of each ruling's anchoring when it was recorded, by ruling id.
   * `unanchored`: the ruling's row says so. `afterEpoch`: the item row's (the newest epoch that had opened when the receipt
   * its observation names was written), or null when the row has none. Check 7 works both out again from where the events
   * stand, without the fold, and compares (`ANCHOR_DIFFERS`). Rulings after `stoppedAt` are not here.
   */
  anchoring: Map<string, { unanchored: boolean; afterEpoch: number | null }>;
  /** Step 7i: the rulings that were IN VIEW (core's `rulingInView`) or on a held item when they were recorded: never drawn, whatever the seed says. */
  notBlind: Set<string>;
  epochs: EpochReport[];
  /** Rulings recorded while no epoch was open (before the sampler existed): they have no draw to redo. */
  rulingsOutsideEpochs: number;
  outcomes: number;
  /** Rulings that were drawn. */
  silentRulings: number;
  /** Card events that name a silent ruling. */
  silentCardEvents: number;
  /** Verdicts that carry the four pattern fields. */
  patternVerdicts: number;
  /** The decided cases each pattern verdict saw, by its `seq` (kept only when asked: tests compare them with core's `patternCasesAt`). */
  casesAt?: Map<number, PatternCase[]>;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

export interface WalkOptions {
  manifests: ReadonlyMap<string, PackManifest>;
  /** The export's own time (`exportedAt`): an epoch still open then may be overdue (V1). */
  exportedAt?: string;
  /** Keep the cases each pattern verdict saw (tests only; it costs memory). */
  keepCases?: boolean;
}

export function walk(personId: string, events: readonly ChainedEvent[], opts: WalkOptions): WalkResult {
  const state = emptyState();
  const findings: Finding[] = [];
  const add = (check: WalkCheck, code: FindingCode, seq: number, more: { seqs?: number[]; why?: string } = {}) => {
    findings.push({ check, code, seq, ...more });
  };
  const partials: PartialNote[] = [];
  const noRate = new Map<string, NoRateReason>();
  const kindKey = (channel: string, kind: string) => `${channel}\n${kind}`;
  /** No rate for a kind. The first reason found stands (the walk is in `seq` order, so it is the earliest). */
  const refuse = (channel: string, kind: string, reason: NoRateReason) => { if (!noRate.has(kindKey(channel, kind))) noRate.set(kindKey(channel, kind), reason); };
  /** Epochs whose drawn checks count as misses for one kind, that only this verifier's list can find (G1, G5). */
  /** A2: what the ledger wrote of the pattern facts while adaptation was on. */
  const patternFacts = { due: 0, noMutuals: 0, noSender: 0, switches: 0, repeatSenders: 0, casesMerged: 0, notRobust: 0, stoppedNotRobust: 0, adapted: 0, otherKey: 0, otherKeyNotRobust: 0 };
  /** A2-1, A2-2: every settled invitation or follower ruling (not held; listed or not, keyed or not), and whether the log said adaptation was stopped when its verdict was written. */
  const ruled: Array<{ rulingId: string; channel: string; kind: string; action: string; observedAt: string; seq: number; stopped: boolean; on: boolean }> = [];
  let firstStoppedNotRobust: number | null = null;
  /** A-4: the verdicts whose item stated no pattern fact while adaptation was on: each could have been a case that agreed. */
  const factless: Array<{ channel: string; kind: string; action: string; observedAt: string; seq: number }> = [];
  /** A-1: the items each sender bucket is on. */
  const itemsOfSender = new Map<string, Set<string>>();
  let firstNotRobust: number | null = null;
  /** 12/5: whether adaptation is on, by the log's own `adapt.started` and `adapt.stopped`; null before either (then a keyed verdict says it is on, as before those events existed). */
  let adaptOn = null as boolean | null;
  let lastSwitch = 0;
  /** The `at` of each ruling's draw (O6: an outcome is never dated before it). */
  const drawAt = new Map<string, string>();
  /** An epoch that draws has opened: from then on a week at rate 0 is a week in which nothing is checked. */
  let sampled = false;
  let seatEventsBeforeEpochs = 0;
  /** Each manifest hash an item names, and how often. */
  const manifestUse = new Map<string, number>();

  const rulings = new Map<string, RulingMeta>();
  const anchoring: WalkResult['anchoring'] = new Map();
  const notBlind: WalkResult['notBlind'] = new Set();
  const itemAt = new Map<string, string>();
  /** Sticky (review of 12/3, M3): true once ANY observation of the item counted a trigger hit. An item never observed has no entry. */
  const itemTrigger = new Map<string, boolean>();
  const holdReasons = new Map<string, Set<string>>();
  const cardsByRuling = new Map<string, Set<string>>();
  /** Finding 1 of the 12/3 review: the cards of each item, and the rulings and silent rulings of each item and observation. */
  const cardsByItem = new Map<string, string[]>();
  const rulingsOnObs = new Map<string, number>();
  const silentOnObs = new Map<string, string[]>();
  const obsKey = (itemId: string, observation: number) => `${itemId}\n${observation}`;
  const marks: Record<string, string | null> = {};
  /**
   * THE RULE ON VOIDS (0.14.0; carried from the reviews of pieces 5b and 5c of the edge as witness). A ruling is voided by
   * ONE thing: a change of its item's content. The ledger writes the changed observation and, in the same request, a
   * `ruling.voided` for every ruling of that item that still stands, and nothing in between (true of every build of the
   * ledger). So in the log:
   *   - a `ruling.voided` stands directly after the `item.observed` that changed its item's content, or after another
   *     void of the same change, and names that observation's content (`replacedContentHash`). Anywhere else it is a
   *     void the ledger wrote at a moment of its own choosing (`VOID_NOT_AT_CHANGE`): to refuse an outcome it does not
   *     like, or to take a silent check out of the counts once it has seen how it went;
   *   - a changed observation leaves NO ruling of its item standing: every one that stood is voided before the next
   *     event that is not such a void (`CHANGE_NOT_VOIDED`). Otherwise a match on a ruling whose item really changed
   *     still counts, and the ledger keeps a second moment to void it (the item's next change).
   * `pendingChange`: the change whose voids may still follow: its item, its content, its seq, and the rulings that stood.
   */
  let pendingChange = null as { itemId: string; contentHash: string; seq: number; standing: Set<string> } | null;
  const closeChange = () => {
    if (pendingChange !== null && pendingChange.standing.size > 0) add(8, 'CHANGE_NOT_VOIDED', pendingChange.seq, { why: pendingChange.standing.size === 1 ? 'one-ruling' : 'several-rulings' });
    pendingChange = null;
  };
  /** The decided cases of each item with a keyed verdict (core: a case is item-local), and the same by channel, kind and key. */
  const casesOfItem = new Map<string, PatternCase[]>();
  const groups = new Map<string, Map<string, PatternCase>>();
  const groupKey = (channel: string, kind: string, key: string) => `${channel}\n${kind}\n${key}`;
  const rulingsOfItem = new Map<string, string[]>();
  /** Items with at least one keyed verdict: only their cases are ever computed. */
  const keyedItems = new Set<string>();
  /** How many verdicts so far carry each pattern key, by the key's text (core's `AdaptInput.keyedRulings`). */
  const keyedCount = new Map<string, number>();
  /** The seq of the first verdict that carried a pattern key: from it on, a verdict that is due a key must have one (L1). */
  let firstKeyedSeq: number | null = null;
  const casesAt = opts.keepCases ? new Map<number, PatternCase[]>() : undefined;

  /** Raw epoch facts for check 3, read before core validates anything, so a refused event still gets its own line. */
  const opened = new Map<number, { seq: number; seedHash: string }>();
  /** The epoch that is open by the raw events: its number, its opening, and whether it was reported overdue. */
  let rawOpen = null as { epoch: number; seq: number; overdueMicros: number; at: string; reported: boolean } | null;
  /** The newest epoch number opened, and the hash it committed the next epoch to (V4). */
  let lastOpened = null as { epoch: number; seq: number; next: string | null } | null;
  /** How the newest epoch ended, when it has: only an abandonment explains rulings outside an epoch (V7). */
  let lastEnd = null as 'closed' | 'abandoned' | null;
  /** The edge as witness: every nonce an `item.observed` carried so far. A nonce makes exactly one item. */
  const noncesSeen = new Set<string>();
  /** The seq of the log's first `epoch.opened`: from it on, an item id is derived (V10) and a ruling belongs to an epoch (V7). */
  let firstEpochSeq = null as number | null;
  let zeroRateEpochs = 0;
  const micros = (ts: unknown): number | null => { try { return typeof ts === 'string' ? tsMicros(ts) : null; } catch { return null; } };
  const hashSeen = new Map<string, number>();
  const seedSeen = new Map<string, { epoch: number; seq: number }>();
  let openEpoch: number | null = null;
  let outcomes = 0;
  let silentCardEvents = 0;
  let patternVerdicts = 0;
  let stoppedAt: number | null = null;

  /** A2: a verdict of a listed, settled invitation or follower while adaptation is on: does its item state the facts a key and a window are made from? */
  const noteFacts = (item: { itemId: string; channel: string; kind: string; observedAt?: string; patternFields?: { mutuals?: string; sender?: string } }, action: string, at: number) => {
    if (!ADAPT_KINDS.includes(item.kind) || !(adaptOn ?? firstKeyedSeq !== null)) return;
    patternFacts.due++;
    const noMutuals = item.kind === 'invite' && item.patternFields?.mutuals === undefined;
    const sender = item.patternFields?.sender;
    if (noMutuals) patternFacts.noMutuals++;
    if (sender === undefined) patternFacts.noSender++;
    else {
      let set = itemsOfSender.get(sender);
      if (!set) { set = new Set(); itemsOfSender.set(sender, set); }
      set.add(item.itemId);
    }
    if ((noMutuals || sender === undefined) && typeof item.observedAt === 'string') factless.push({ channel: item.channel, kind: item.kind, action, observedAt: item.observedAt, seq: at });
  };

  const refreshItem = (itemId: string) => {
    for (const old of casesOfItem.get(itemId) ?? []) groups.get(groupKey(old.channel, old.kind, old.patternKey))?.delete(old.rulingId);
    casesOfItem.delete(itemId);
    const item = state.items[itemId];
    if (!item || !keyedItems.has(itemId)) return;
    // The item's own rows and nothing else: every ruling of it, their verdicts, outcomes, silent
    // checks and cards, and its hold row. Core's `patternCases` decides an item's cases from these alone.
    const mini = emptyState();
    mini.items[itemId] = item;
    const h = state.holds[itemId];
    if (h) mini.holds[itemId] = h;
    for (const rid of rulingsOfItem.get(itemId) ?? []) {
      const r = state.rulings[rid];
      if (!r) continue;
      mini.rulings[rid] = r;
      const v = state.verdicts[rid];
      if (v) mini.verdicts[rid] = v;
      const k = state.silentChecks[rid];
      if (k) mini.silentChecks[rid] = k;
      const o = state.outcomes[rid];
      if (o) mini.outcomes[rid] = o;
      for (const cardId of cardsByRuling.get(rid) ?? []) {
        const c = state.cards[cardId];
        if (c) mini.cards[cardId] = c;
      }
    }
    const cases = patternCases(mini, marks);
    if (cases.length === 0) return;
    casesOfItem.set(itemId, cases);
    for (const c of cases) {
      const g = groupKey(c.channel, c.kind, c.patternKey);
      let table = groups.get(g);
      if (!table) { table = new Map(); groups.set(g, table); }
      table.set(c.rulingId, c);
    }
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const seq = ev.seq;
    const raw = ev.payload;

    // V4: nothing stands between an epoch's close and the next opening (core's rule; said here by name).
    if (i > 0 && eventOrderProblem(events[i - 1]!, ev) === 'epoch-open-not-adjacent') add(3, 'EPOCH_OPEN_NOT_ADJACENT', seq, { seqs: [events[i - 1]!.seq] });
    // V1: an epoch may close from the first Monday after it opened. An event at or past the SECOND
    // Monday while it is still open means its draws were never made checkable. (The event that
    // closes or abandons it is the one event that may come that late.)
    const endsOpen = rawOpen !== null && (ev.type === 'epoch.closed' || ev.type === 'epoch.abandoned') && raw['epoch'] === rawOpen.epoch;
    if (rawOpen !== null && !rawOpen.reported && !endsOpen) {
      const t = micros(ev.at);
      if (t === null || t >= rawOpen.overdueMicros) { add(3, 'EPOCH_OVERDUE', seq, { seqs: [rawOpen.seq] }); rawOpen.reported = true; }
    }

    // Check 3, the seed: read from the raw event, so it is reported whatever core then does with it.
    if (ev.type === 'epoch.opened' && typeof raw['epoch'] === 'number') {
      const hash = str(raw['seedHash']);
      firstEpochSeq ??= seq;
      // V4: epochs are numbered 1, 2, 3 with no gap, and each opens with the seed hash the one before it committed to.
      if (raw['epoch'] !== (lastOpened?.epoch ?? 0) + 1) add(3, 'EPOCH_NOT_CONSECUTIVE', seq, lastOpened ? { seqs: [lastOpened.seq] } : {});
      else if (lastOpened !== null && (hash === null || hash !== lastOpened.next)) {
        // After a CLOSED epoch that is a failure. After an ABANDONED one core takes it (a new
        // seed chain, the operator's reseed): not a failure, and never a pass (PARTIAL).
        if (lastEnd === 'abandoned' && hash !== null) partials.push({ check: 3, code: 'SEED_CHAIN_RESTARTED', seq, count: 1 });
        else add(3, 'SEED_NOT_COMMITTED', seq, { seqs: [lastOpened.seq] });
      }
      lastOpened = { epoch: raw['epoch'], seq, next: str(raw['nextSeedHash']) };
      lastEnd = null;
      if (raw['silentPerMille'] === 0) zeroRateEpochs++;
      let overdueMicros = 0;
      try { overdueMicros = tsMicros(epochOverdueAt(ev.at)); } catch { overdueMicros = 0; }
      rawOpen = { epoch: raw['epoch'], seq, overdueMicros, at: ev.at, reported: false };
      if (hash !== null) {
        const before = hashSeen.get(hash);
        if (before !== undefined) add(3, 'SEED_HASH_REUSED', seq, { seqs: [before] });
        else hashSeen.set(hash, seq);
        if (!opened.has(raw['epoch'])) opened.set(raw['epoch'], { seq, seedHash: hash });
      }
    }
    if (ev.type === 'epoch.abandoned' && rawOpen !== null && raw['epoch'] === rawOpen.epoch) { rawOpen = null; lastEnd = 'abandoned'; }
    if (ev.type === 'epoch.closed' && typeof raw['epoch'] === 'number') {
      const seed = str(raw['seed']);
      const o = opened.get(raw['epoch']);
      if (rawOpen !== null && raw['epoch'] === rawOpen.epoch) {
        // V4: an epoch closes only in a later Monday-week than the one it opened in (core's `epochMayCloseAt`).
        let late = false;
        try { late = epochMayCloseAt(rawOpen.at, ev.at); } catch { late = false; }
        if (!late) add(3, 'EPOCH_CLOSED_EARLY', seq, { seqs: [rawOpen.seq] });
        rawOpen = null;
        lastEnd = 'closed';
      }
      if (!o) add(3, 'EPOCH_CLOSE_WITHOUT_OPEN', seq);
      else if (seed !== null) {
        let matches = false;
        try {
          matches = seedHash(seed, personId, raw['epoch']) === o.seedHash;
        } catch {
          matches = false;
        }
        if (!matches) add(3, 'SEED_MISMATCH', seq, { seqs: [o.seq] });
        const before = seedSeen.get(seed);
        if (before !== undefined && before.epoch !== raw['epoch']) add(3, 'SEED_REUSED', seq, { seqs: [before.seq] });
        else if (before === undefined) seedSeen.set(seed, { epoch: raw['epoch'], seq });
      }
    }

    let valid: ReturnType<typeof validateEvent>;
    try {
      valid = validateEvent(ev);
    } catch {
      stoppedAt = seq;
      break;
    }

    const cardId = str(raw['cardId']);
    const cardRulingBefore = cardId !== null ? state.cards[cardId]?.rulingId ?? null : null;

    // The rule on voids: only a void of the pending change may follow it; anything else closes it.
    if (valid.type === 'ruling.voided') {
      const pl = valid.payload as PayloadOf<'ruling.voided'>;
      const r = state.rulings[pl.rulingId];
      // (A void of a ruling the log does not hold, or one already voided, is refused by core's fold below.)
      if (r !== undefined && !r.voided) {
        if (pendingChange === null || r.itemId !== pendingChange.itemId) add(8, 'VOID_NOT_AT_CHANGE', seq, { seqs: [r.recordedSeq], why: 'no-change-before-it' });
        else if (pl.replacedContentHash !== pendingChange.contentHash) add(8, 'VOID_NOT_AT_CHANGE', seq, { seqs: [pendingChange.seq], why: 'names-other-content' });
        else pendingChange.standing.delete(pl.rulingId);
      }
    } else closeChange();

    switch (valid.type) {
      case 'item.observed': {
        const pl = valid.payload as PayloadOf<'item.observed'>;
        {
          // A CHANGE: an observation of an item the log already holds, with other content. Every ruling of the item that stands now must be voided next.
          const had = state.items[pl.itemId];
          if (had !== undefined && had.contentHash !== pl.contentHash) {
            pendingChange = { itemId: pl.itemId, contentHash: pl.contentHash, seq, standing: new Set((rulingsOfItem.get(pl.itemId) ?? []).filter((rid) => state.rulings[rid]?.voided === false)) };
          }
        }
        manifestUse.set(pl.manifestHash, (manifestUse.get(pl.manifestHash) ?? 0) + 1);
        // V10: from the log's first epoch on, a new item's id is derived from its first observation's
        // key (core's `itemIdOf`), so the ledger cannot try ids until a draw falls where it wants.
        // The edge as witness: an item whose FIRST observation carries a nonce was named by its edge, not by the ledger: its id
        // is the hash of the person and that nonce (core's `itemIdOf2`), whether or not the log has an epoch. One nonce makes
        // one item: a nonce that stands on a second `item.observed` (another item's, or a later observation's) is refused.
        // An item with no nonce keeps the rule it had.
        if (pl.nonce !== undefined) {
          if (noncesSeen.has(pl.nonce)) add(3, 'ITEM_NONCE_REUSED', seq);
          noncesSeen.add(pl.nonce);
        }
        if (pl.nonce !== undefined && state.items[pl.itemId] === undefined) {
          let made: string | null = null;
          try { made = itemIdOf2(personId, pl.nonce); } catch { made = null; }
          if (made !== pl.itemId) add(3, 'ITEM_ID_NOT_FROM_NONCE', seq);
        } else if (firstEpochSeq !== null && state.items[pl.itemId] === undefined) {
          let derived: string | null = null;
          try { derived = itemIdOf(personId, ev.idempotency_key); } catch { derived = null; }
          if (derived !== pl.itemId) add(3, 'ITEM_ID_NOT_DERIVED', seq, { seqs: [firstEpochSeq] });
        }
        // V5: while an epoch that draws is open, an item under a manifest this verifier accepts
        // says so (`manifestListed`). Left out, the item's rulings could never be drawn.
        const e = openEpoch === null ? undefined : state.epochs[String(openEpoch)];
        if (e && e.silentPerMille > 0 && pl.manifestListed !== true && isAcceptedManifest(pl.manifestHash)) add(3, 'LISTED_FLAG_MISSING', seq, { seqs: [e.openedSeq] });
        // A6: while an epoch that draws is open, an item of a kind that can be drawn stands under a
        // manifest that is NOT on this verifier's list. Its rulings are never drawn (the ledger
        // lists what it likes), so a ledger could move the items it does not want checked under
        // such a manifest. "Can be drawn": the kind has an outcome that can score some action;
        // without the manifest in the file that cannot be told, and it counts.
        if (e && e.silentPerMille > 0 && !isAcceptedManifest(pl.manifestHash)) {
          const manifest = opts.manifests.get(pl.manifestHash);
          const drawable = manifest === undefined || kindOutcomeSpec(manifest, pl.kind).some((o) => o.actions.some((a) => canScore(o, a)));
          if (drawable) {
            partials.push({ check: 3, code: 'UNLISTED_MANIFEST_IN_DRAWING_EPOCH', seq, count: 1 });
          }
        }
        break;
      }
      case 'epoch.abandoned': {
        // A1: any abandonment. The seed is never revealed, and what the ledger does next (open
        // another epoch, or none) is its own choice, so check 3 is PARTIAL from here on.
        const pl = valid.payload as PayloadOf<'epoch.abandoned'>;
        partials.push({ check: 3, code: 'EPOCH_ABANDONED', seq, count: 1 });
        // A2 (it was V6: scored checks only): the epoch held drawn checks, SCORED OR NOT. A ledger
        // that knows an outcome before it writes it could abandon first and write it after.
        const held = Object.values(state.silentChecks).filter((k) => k.epoch === pl.epoch);
        // Third round: they are left out with their epoch (core's fold and `epochTaint`); the kind keeps the rate of its vouched epochs.
        if (held.length > 0) partials.push({ check: 3, code: 'ABANDONED_WITH_DRAWN_CHECKS', seq, count: held.length });
        break;
      }
      case 'check.drawn': {
        const pl = valid.payload as PayloadOf<'check.drawn'>;
        // Spec 4.3 and section 11 (B): the draw is in the ruling's own transaction, right after `ruling.recorded`.
        const prev = events[i - 1];
        const meta = rulings.get(pl.rulingId);
        if (!prev || prev.type !== 'ruling.recorded' || prev.payload['rulingId'] !== pl.rulingId) {
          add(3, 'DRAW_NOT_ADJACENT', seq, meta ? { seqs: [meta.seq] } : {});
        }
        // A ruling is drawn in the epoch it was recorded in (core refuses the event below; said here by name).
        if (meta && meta.epoch !== pl.epoch) add(3, 'DRAW_IN_OTHER_EPOCH', seq, { seqs: [meta.seq] });
        // No ruling is drawn in an epoch after it was abandoned (core refuses the event below; said here by name).
        const e = state.epochs[String(pl.epoch)];
        if (e?.abandoned !== undefined && e.abandonedSeq !== undefined) add(3, 'DRAW_AFTER_ABANDON', seq, { seqs: [e.abandonedSeq], why: e.abandoned });
        // Check 8 (changed 12/3 after review): the draw's `dueAt` is the RULING's own due time, the
        // `at` of its `ruling.recorded` plus the kind's due days in the manifest the item named at
        // the ruling (`noReplyDueOf`), never a clock read at the draw. Core's fold cannot see it
        // (a ruling row has no time, and no manifest is in the fold), so it is checked here.
        // Without that manifest the draw is reported by check 3 (`MANIFEST_MISSING`).
        const spec = meta ? opts.manifests.get(meta.manifestHash) : undefined;
        const days = spec && meta ? kindQueueSpec(spec, meta.kind)?.dueDays ?? null : null;
        if (meta && days !== null) {
          let same = false;
          try { same = tsMicros(pl.dueAt) === tsMicros(noReplyDueOf(meta.at, days)!); } catch { same = false; }
          if (!same) add(8, 'DRAW_DUE_NOT_RULINGS', seq, { seqs: [meta.seq] });
        }
        break;
      }
      case 'outcome.observed': {
        const pl = valid.payload as PayloadOf<'outcome.observed'>;
        outcomes++;
        const meta = rulings.get(pl.rulingId);
        const r = state.rulings[pl.rulingId];
        // I4, by sequence: the ruling is in the log before its outcome.
        if (!meta || !r || !(meta.seq < seq)) { add(8, 'OUTCOME_BEFORE_RULING', seq); break; }
        const item = state.items[meta.itemId];
        if (!item || meta.itemId !== pl.itemId) { add(8, 'UNKNOWN_ITEM', seq, { seqs: [meta.seq] }); break; }
        // The manifest the item names NOW (the row the ledger's door reads), by its hash in the chain.
        const manifest = opts.manifests.get(item.manifestHash);
        const declared: PackOutcome[] | null = manifest ? kindOutcomeSpec(manifest, item.kind) : null;
        // Without the manifest the times and the class are still checked, against a set that allows this outcome on this basis.
        const set = declared ?? [{ outcome: pl.outcome, bases: [pl.basis], actions: [] }];
        // The due time of a `no-reply` (changed 12/3 after review): the ruling's OWN, for every
        // ruling alike, drawn or not, on a card or not: its event's `at` plus the kind's declared
        // `dueDays` in the manifest the item named AT THE RULING. Never a card's due date. A kind
        // that declares none takes no `no-reply`. Without that manifest the due time cannot be
        // recomputed and the date is not judged. That needs no finding of its own: the manifest
        // at the ruling is the item's manifest now (then `MANIFEST_MISSING` below), unless the
        // item was observed again since, which voided the ruling (then a `no-reply` is `RULING_VOIDED`).
        const atRuling = opts.manifests.get(meta.manifestHash);
        const dueAt = atRuling ? noReplyDueOf(meta.at, kindNoReplyDays(atRuling, meta.kind)) : pl.observedAt;
        const o: Outcome = {
          itemId: pl.itemId, rulingId: pl.rulingId, outcome: pl.outcome, basis: pl.basis, observedAt: pl.observedAt,
          ...(pl.draftClass !== undefined ? { draftClass: pl.draftClass } : {}),
          ...(pl.distancePct !== undefined ? { distancePct: pl.distancePct } : {}),
        };
        // O6 (12/5): the door's margin is core's now, so it is recomputed here: after the ruling's second, rounded up, plus 2 seconds, and never before its draw.
        const code = outcomeRefusal(o, {
          set, rulingAt: meta.at, dueAt, voided: r.voided, hasDraft: meta.hasDraft, now: ev.at, drawnAt: drawAt.get(pl.rulingId) ?? null,
        });
        if (code !== null) add(8, code, seq, { seqs: [meta.seq] });
        else if (declared === null) add(8, 'MANIFEST_MISSING', seq, { seqs: [meta.seq] });
        // The actions an outcome matches are the manifest's, never the ledger's choice: otherwise every check could be made a match.
        else if (!sameSet(declared.find((x) => x.outcome === pl.outcome)!.actions, pl.outcomeActions)) add(8, 'OUTCOME_ACTIONS_NOT_MANIFEST', seq, { seqs: [meta.seq] });
        break;
      }
      case 'card.opened':
      case 'card.updated': {
        const pl = valid.payload as PayloadOf<'card.opened'> | PayloadOf<'card.updated'>;
        // A held card is excepted from both rules: it shows the hold, never a ruling.
        if (pl.rulingId === null || pl.held) {
          if (pl.rulingId !== null && state.silentChecks[pl.rulingId]) silentCardEvents++;
          break;
        }
        // The wider rule (review of 12/3): while a silent check is HIDDEN (core's `silentCheckHidden`
        // at this event's time), no card names ANY ruling of its item and observation: a card for a
        // later ruling under another tuple would show the person a proposal for the very item being
        // checked. The check's own one-tap card is what reveals it, and is judged below.
        const named = state.rulings[pl.rulingId];
        for (const sid of named ? silentOnObs.get(obsKey(named.itemId, named.observation)) ?? [] : []) {
          const other = state.silentChecks[sid];
          if (sid === pl.rulingId || !other || !silentCheckHidden(state, other, ev.at)) continue;
          add(9, 'CARD_WHILE_CHECK_HIDDEN', seq, { seqs: [other.drawnSeq] });
          break;
        }
        const k = state.silentChecks[pl.rulingId];
        if (!k) break;
        silentCardEvents++;
        // A silent ruling is on no card before its outcome. Three cards may name it (core's rule):
        // a held card; the one-tap card its mismatch opened; any card once the item was held after the draw.
        const asks = valid.type === 'card.opened' ? (pl as PayloadOf<'card.opened'>).ask !== undefined : k.askCardId === pl.cardId;
        if (asks) {
          if (k.result !== 'mismatch') add(9, 'ONE_TAP_WITHOUT_MISMATCH', seq, { seqs: [k.drawnSeq] });
          break;
        }
        const h = state.holds[pl.itemId];
        if (!(h && h.raisedSeq > k.drawnSeq)) add(9, 'SILENT_RULING_ON_CARD', seq, { seqs: [k.drawnSeq] });
        break;
      }
      case 'verdict.issued': {
        const pl = valid.payload as PayloadOf<'verdict.issued'>;
        // A ruling is silent exactly when it was drawn (core refuses the event below; said here by name).
        if (pl.verdict === 'silent' && state.silentChecks[pl.rulingId] === undefined) add(3, 'SILENT_WITHOUT_DRAW', seq);
        {
          // A2-1, A2-2 (second review of F6): what could have been a case and is in no window, whatever the reason.
          const m0 = rulings.get(pl.rulingId);
          const it0 = m0 ? state.items[m0.itemId] : undefined;
          if (m0 && it0 && pl.verdict !== 'held' && ADAPT_KINDS.includes(it0.kind) && m0.answer === 'settle') {
            ruled.push({ rulingId: pl.rulingId, channel: it0.channel, kind: it0.kind, action: actionOf(m0.decisionType), observedAt: it0.observedAt ?? m0.at, seq,
              stopped: adaptOn === false, on: adaptOn ?? (firstKeyedSeq !== null || pl.patternKey !== undefined) });
          }
        }
        if (pl.patternKey === undefined || pl.shapedBy === undefined || pl.shownAction === undefined) {
          // L1 (review of 12/3): once a log has a keyed verdict, every later verdict that is DUE a
          // key carries one, so a ledger cannot leave keys out to steer a window (a ruling with no
          // key is in no window). Due, as the ledger decides it: not `held`; a kind that adapts; the
          // item's manifest listed, by the item's own event; a ruling that settles; and an item whose
          // own facts give a key (a follower always; an invite that states its `mutuals`). A ledger
          // whose adaptation was turned off after it was on is reported here: the log cannot tell
          // that from keys left out.
          // 12/5: "adaptation is on" is what the log's own `adapt.started` and `adapt.stopped` say. A log with neither is read
          // as before: on from its first keyed verdict. So adaptation turned off after it was on no longer fails here: the
          // ledger writes `adapt.stopped` first.
          const m = rulings.get(pl.rulingId);
          const it = m ? state.items[m.itemId] : undefined;
          const on = adaptOn ?? firstKeyedSeq !== null;
          if (on && m && it && pl.verdict !== 'held' && ADAPT_KINDS.includes(it.kind) && it.manifestListed === true && m.answer === 'settle') {
            noteFacts(it, actionOf(m.decisionType), seq);
            if (itemPatternKey(it, actionOf(m.decisionType)) !== null) add(10, 'PATTERN_KEY_MISSING', seq, { seqs: [m.seq, ...(firstKeyedSeq !== null ? [firstKeyedSeq] : [])] });
          }
          break;
        }
        patternVerdicts++;
        firstKeyedSeq ??= seq;
        // 12/5: a keyed verdict while the log says adaptation is stopped.
        if (adaptOn === false) add(10, 'PATTERN_KEY_WHILE_STOPPED', seq);
        const meta = rulings.get(pl.rulingId);
        const item = meta ? state.items[meta.itemId] : undefined;
        if (!meta || !item) break; // core refuses the event below
        const evidenceAction = actionOf(meta.decisionType);
        if (pl.verdict !== 'held' && item.manifestListed === true && meta.answer === 'settle') noteFacts(item, evidenceAction, seq);
        const reasons = holdReasons.get(meta.itemId);
        // What code decided about the item, as far as the log says it. A do-not-engage flag is in no event.
        const guards = {
          held: pl.verdict === 'held' || state.holds[meta.itemId]?.open === true,
          instruction: reasons?.has('instruction') === true,
          // M3: ANY observation of the item that counted a hit, not the latest. An item with no
          // observation on record is not "no trigger" (core refuses its ruling; this fails closed anyway).
          trigger: reasons?.has('trigger') === true || itemTrigger.get(meta.itemId) !== false,
          doNotEngage: false,
          validationFailed: meta.edgeChecks !== 0,
          escalated: meta.answer !== 'settle',
        };
        const cases = [...(groups.get(groupKey(item.channel, item.kind, pl.patternKey))?.values() ?? [])];
        casesAt?.set(seq, [...casesOfItem.values()].flat().sort((a, b) => a.decidedSeq - b.decidedSeq || a.rulingId.localeCompare(b.rulingId, 'en')));
        // M5: the verdicts before this one that carry the key. Over core's cap the key no longer adapts.
        const keyedRulings = keyedCount.get(pl.patternKey) ?? 0;
        // Only a card that shows its ruling shows a recommendation at all: a held, silent or blind verdict keeps the evidence.
        const shownCard = pl.verdict === 'card' && pl.showsRuling;
        const input = { channel: item.channel, kind: item.kind, patternKey: pl.patternKey, evidenceAction, cases, beforeSeq: seq, now: ev.at, keyedRulings, guards };
        // D4 (12/5): the window is read at the verdict's own time: a case older than 90 days before it is out.
        const want = shownCard ? adapt(input) : { shownAction: evidenceAction, shapedBy: 'evidence' as const };
        // A-1, A-4 (after the review of F6): an adapted card that would show the evidence had the pattern facts been otherwise.
        // (a) every item of the kind and action that stated no fact before this verdict counted as a case that agreed (core
        // drops those older than 90 days); (b) the one-per-sender rule not applied. Either one: the verdict is not robust.
        if (want.shapedBy === 'choices' && pl.shapedBy === 'choices') {
          const extraAgreeing = factless.filter((f) => f.channel === item.channel && f.kind === item.kind && f.action === evidenceAction && f.seq < seq);
          const robust = adapt({ ...input, variant: { keepRepeatSenders: true } }).shapedBy === 'choices'
            && (extraAgreeing.length === 0 || adapt({ ...input, variant: { extraAgreeing } }).shapedBy === 'choices');
          if (!robust) { patternFacts.notRobust++; firstNotRobust ??= seq; }
          patternFacts.adapted++;
          const sameKindAction = ruled.filter((r) => r.channel === item.channel && r.kind === item.kind && r.action === evidenceAction && r.seq < seq);
          // A2-1: the rulings made while the log said adaptation was stopped (they have no key and are in no window), counted as cases that agreed.
          const whileStopped = sameKindAction.filter((r) => r.stopped);
          if (whileStopped.length > 0 && adapt({ ...input, variant: { extraAgreeing: whileStopped } }).shapedBy !== 'choices') { patternFacts.stoppedNotRobust++; firstStoppedNotRobust ??= seq; }
          // A2-2 (a), (b): the rulings made while adaptation was on that are no case of THIS key (unlisted, another key, or not decided yet), counted the same way. Printed only.
          const own = new Set(cases.map((c) => c.rulingId));
          const elsewhere = sameKindAction.filter((r) => r.on && !own.has(r.rulingId));
          patternFacts.otherKey = Math.max(patternFacts.otherKey, elsewhere.length);
          if (elsewhere.length > 0 && adapt({ ...input, variant: { extraAgreeing: elsewhere } }).shapedBy !== 'choices') patternFacts.otherKeyNotRobust++;
        }
        const guard = (Object.keys(guards) as (keyof typeof guards)[]).find((g) => guards[g]);
        if (want.shapedBy !== pl.shapedBy) {
          if (pl.shapedBy === 'choices' && (guard !== undefined || !shownCard)) add(10, 'GUARD_ADAPTED', seq, { seqs: [meta.seq], why: guard ?? 'not-shown' });
          else add(10, 'SHAPED_BY_DIFFERS', seq, { seqs: [meta.seq], why: `recomputed-${want.shapedBy}` });
        } else if (want.shownAction !== pl.shownAction) add(10, 'SHOWN_ACTION_DIFFERS', seq, { seqs: [meta.seq] });
        // The key is made from the item's own page facts (spec 7.1), read from the item's row as
        // its latest `item.observed` gave them: the action, `n1` exactly when the card has a note
        // (`personWritten`), `m1` exactly when its mutual line is there (`patternFields.mutuals`).
        // Core's `itemPatternKey` is what the ledger calls too. An invite whose item states no
        // `mutuals` has NO key (changed with piece F, verifier 0.7.0: until then either value of
        // `mutuals` was accepted, since no event said it): a verdict that carries one fails.
        if (pl.patternKey !== itemPatternKey(item, evidenceAction)) add(10, 'PATTERN_KEY_NOT_ITEMS', seq, { seqs: [meta.seq] });
        // L1: no pattern key under a manifest the ledger did not list. The item's own event says
        // whether it was (`manifestListed`, written while the sampler or adaptation is on).
        if (item.manifestListed !== true) add(10, 'PATTERN_KEY_UNLISTED', seq, { seqs: [meta.seq] });
        break;
      }
      case 'adapt.started':
      case 'adapt.stopped': {
        // 12/5 (vocabulary version 3): the switches are numbered 1, 2, 3 with no gap (core's fold holds that an odd one starts and an even one stops).
        const pl = valid.payload as { n: number; ruleVersion?: number };
        patternFacts.switches++;
        if (pl.n !== lastSwitch + 1) add(10, 'ADAPT_SWITCH_NOT_CONSECUTIVE', seq);
        // A-10: a start names the version of the window's rule in force. Check 10 recomputes under core's rule, which is one version.
        if (valid.type === 'adapt.started' && pl.ruleVersion !== ADAPT_RULE_VERSION) add(10, 'ADAPT_RULE_VERSION_UNKNOWN', seq);
        lastSwitch = pl.n;
        adaptOn = valid.type === 'adapt.started';
        break;
      }
      default:
        break;
    }

    // A7: before the log's first epoch, core's fold does not hold a seat's event to the seat rule. Counted here.
    if (firstEpochSeq === null && seatProblem(state, valid) !== null) seatEventsBeforeEpochs++;

    // Apply the event with core's reducer. A refusal stops the walk: nothing after it can be checked.
    let next: FoldState;
    try {
      next = applyEvent(viewOf(state, ev), ev);
    } catch (e) {
      if (!(e instanceof FoldError) && !(e instanceof Error)) throw e;
      stoppedAt = seq;
      break;
    }
    for (const fold of FOLD_NAMES) Object.assign(state[fold], next[fold]);

    // V5: a check this outcome SCORED (a match or a mismatch) under a manifest that is not on this
    // verifier's list: the manifest the item named at the ruling (it decided whether the ruling
    // could be drawn) or the one it names now (it gave the outcome's actions).
    if (valid.type === 'outcome.observed') {
      const pl = valid.payload as PayloadOf<'outcome.observed'>;
      const k = state.silentChecks[pl.rulingId];
      const meta = rulings.get(pl.rulingId);
      const item = state.items[pl.itemId];
      if (k && k.scoredSeq === seq && (k.result === 'match' || k.result === 'mismatch') && meta && item
        && !(isAcceptedManifest(meta.manifestHash) && isAcceptedManifest(item.manifestHash))) {
        partials.push({ check: 8, code: 'SCORED_UNDER_UNLISTED_MANIFEST', seq, count: 1 });
        refuse(item.channel, item.kind, 'manifest-not-on-list');
      }
    }

    // What later events are checked against.
    switch (valid.type) {
      case 'item.observed': {
        const pl = valid.payload as PayloadOf<'item.observed'>;
        itemAt.set(pl.itemId, ev.at);
        itemTrigger.set(pl.itemId, itemTrigger.get(pl.itemId) === true || pl.triggerHitCount !== 0);
        break;
      }
      case 'hold.raised': {
        const pl = valid.payload as PayloadOf<'hold.raised'>;
        let set = holdReasons.get(pl.itemId);
        if (!set) { set = new Set(); holdReasons.set(pl.itemId, set); }
        set.add(pl.reason);
        break;
      }
      case 'ruling.recorded': {
        const pl = valid.payload as PayloadOf<'ruling.recorded'>;
        const item = state.items[pl.itemId]!;
        // In view at the ruling's own sequence: the item's cards as the folds hold them now, and
        // the rulings recorded before this one for the same item and observation.
        const key = obsKey(pl.itemId, pl.observation);
        const earlier = rulingsOnObs.get(key) ?? 0;
        rulingsOnObs.set(key, earlier + 1);
        rulingsOfItem.set(pl.itemId, [...(rulingsOfItem.get(pl.itemId) ?? []), pl.rulingId]);
        const itemCards = (cardsByItem.get(pl.itemId) ?? []).map((id) => state.cards[id]!).filter((c) => c !== undefined);
        anchoring.set(pl.rulingId, { unanchored: state.rulings[pl.rulingId]?.unanchored === true, afterEpoch: typeof state.items[pl.itemId]?.afterEpoch === 'number' ? state.items[pl.itemId]!.afterEpoch! : null });
        if (rulingInView(itemCards, earlier) || state.holds[pl.itemId]?.open === true) notBlind.add(pl.rulingId);
        rulings.set(pl.rulingId, {
          seq, at: ev.at, itemId: pl.itemId, channel: item.channel, decisionType: pl.decisionType, answer: pl.answer, edgeChecks: pl.edgeChecks.length,
          hasDraft: pl.hasDraft, epoch: openEpoch, held: state.holds[pl.itemId]?.open === true,
          inView: rulingInView(itemCards, earlier), listed: item.manifestListed === true, anchored: state.rulings[pl.rulingId]?.unanchored !== true,
          killSwitch: state.rulings[pl.rulingId]?.killSwitch === true, kind: item.kind,
          manifestHash: item.manifestHash, itemObservedAt: itemAt.get(pl.itemId), drawSeq: null, drawEpoch: null, verdict: null,
        });
        // V7: once a log has an epoch, a ruling that could be drawn belongs to one. Outside any
        // epoch it is never redrawn, so it fails. "Could be drawn": its kind has an outcome that
        // can score some action; without the manifest that cannot be told, and it counts.
        // A5 (second round): when the newest epoch was ABANDONED and none has opened since, the
        // log says why there is a gap, and it is not a failure. It is not a pass either (it was,
        // for as long as the gap lasted): the check is PARTIAL and the kind has no rate.
        if (openEpoch === null && firstEpochSeq !== null) {
          const manifest = opts.manifests.get(item.manifestHash);
          const drawable = manifest === undefined || kindOutcomeSpec(manifest, item.kind).some((o) => o.actions.some((a) => canScore(o, a)));
          if (drawable && lastEnd === 'abandoned') {
            partials.push({ check: 3, code: 'RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH', seq, count: 1 });
          } else if (drawable) add(3, 'RULING_OUTSIDE_EPOCH', seq, { seqs: [firstEpochSeq], ...(manifest === undefined ? { why: 'manifest-missing' } : {}) });
        }
        break;
      }
      case 'check.drawn': {
        const pl = valid.payload as PayloadOf<'check.drawn'>;
        const meta = rulings.get(pl.rulingId);
        if (meta) { meta.drawSeq = seq; meta.drawEpoch = pl.epoch; }
        drawAt.set(pl.rulingId, ev.at);
        const r = state.rulings[pl.rulingId];
        if (r) {
          const key = obsKey(r.itemId, r.observation);
          silentOnObs.set(key, [...(silentOnObs.get(key) ?? []), pl.rulingId]);
        }
        break;
      }
      case 'verdict.issued': {
        const pl = valid.payload as PayloadOf<'verdict.issued'>;
        const meta = rulings.get(pl.rulingId);
        if (meta) meta.verdict = pl.verdict;
        if (pl.patternKey !== undefined) {
          keyedCount.set(pl.patternKey, (keyedCount.get(pl.patternKey) ?? 0) + 1);
          if (meta) keyedItems.add(meta.itemId);
        }
        break;
      }
      case 'epoch.opened': {
        const pl = valid.payload as PayloadOf<'epoch.opened'>;
        openEpoch = pl.epoch;
        // Once a log has an epoch that draws, a week at rate 0 is a week in which nothing is
        // checked: PARTIAL. (A changed rate that is not 0 leaves that epoch out, by core's
        // `epochTaint`, and is not partial: it is said on the check's line.)
        if (sampled && pl.silentPerMille === 0) partials.push({ check: 3, code: 'RATE_ZERO_AFTER_SAMPLING', seq, count: 1 });
        if (pl.silentPerMille > 0) sampled = true;
        // The epoch before this one was abandoned: this one's seed is the first of a chain again.
        if (state.epochs[String(pl.epoch - 1)]?.abandoned !== undefined) partials.push({ check: 3, code: 'OPENED_AFTER_ABANDONMENT', seq, count: 1 });
        break;
      }
      case 'epoch.closed':
        if (openEpoch === (valid.payload as PayloadOf<'epoch.closed'>).epoch) openEpoch = null;
        break;
      case 'epoch.abandoned':
        if (openEpoch === (valid.payload as PayloadOf<'epoch.abandoned'>).epoch) openEpoch = null;
        break;
      case 'card.opened': {
        const pl = valid.payload as PayloadOf<'card.opened'>;
        cardsByItem.set(pl.itemId, [...(cardsByItem.get(pl.itemId) ?? []), pl.cardId]);
        break;
      }
      case 'card.acted':
        Object.assign(marks, markActionsOf([ev]));
        break;
      default:
        break;
    }
    // The items whose cases this event may have changed: the item it names, the item of the
    // ruling it names, and the items of the rulings a card named before and names now.
    const touched = new Set<string>();
    const itemOfRuling = (id: string | null) => { const it = id === null ? undefined : state.rulings[id]?.itemId; if (it !== undefined) touched.add(it); };
    const rawItem = str(raw['itemId']);
    if (rawItem !== null) touched.add(rawItem);
    itemOfRuling(str(raw['rulingId']));
    if (cardId !== null) {
      const c = state.cards[cardId];
      const now = c?.rulingId ?? null;
      if (cardRulingBefore !== null && cardRulingBefore !== now) {
        cardsByRuling.get(cardRulingBefore)?.delete(cardId);
        itemOfRuling(cardRulingBefore);
      }
      if (c && now !== null) {
        let set = cardsByRuling.get(now);
        if (!set) { set = new Set(); cardsByRuling.set(now, set); }
        set.add(cardId);
        itemOfRuling(now);
      }
    }
    // An abandoned epoch rewrites the silent checks and outcomes of rulings its event does not name.
    if (valid.type === 'epoch.abandoned') for (const id of keyedItems) touched.add(id);
    for (const t of touched) refreshItem(t);
  }

  // The rule on voids, at the end of the log: a change that is the last thing in it still owes its voids. (A walk that
  // core stopped says so itself, `FOLD_STOPPED`: nothing after the refusal was looked at.)
  if (stoppedAt === null) closeChange();

  // Check 3, the draws: every ruling of a closed epoch is redrawn from the revealed seed.
  const reports = new Map<number, EpochReport>();
  for (const e of Object.values(state.epochs)) {
    reports.set(e.epoch, {
      epoch: e.epoch, closed: !e.open && e.seed !== null, ...(e.abandoned !== undefined ? { abandoned: e.abandoned } : {}),
      silentPerMille: e.silentPerMille, rulings: 0, draws: 0,
    });
  }
  let rulingsOutsideEpochs = 0;
  let silentRulings = 0;
  let seedDraws = 0;
  let firstInView: number | null = null;
  /** F2: the first ruling the seeds draw that a kill switch kept out of the sample. */
  let firstKillSwitchKept: number | null = null;
  const killSwitchKept: Array<{ seq: number; channel: string }> = [];
  const notEligible: Partial<Record<NeverSilent, number>> = {};
  for (const [rid, meta] of rulings) {
    const drawn = meta.drawSeq !== null;
    if (drawn) silentRulings++;
    const e = meta.epoch === null ? undefined : state.epochs[String(meta.epoch)];
    const report = meta.epoch === null ? undefined : reports.get(meta.epoch);
    if (!e || !report) {
      // No draw can stand here: core refuses a draw outside an open epoch, and the walk names it at the draw (`DRAW_IN_OTHER_EPOCH`).
      rulingsOutsideEpochs++;
      continue;
    }
    report.rulings++;
    if (drawn) report.draws++;
    // An abandoned epoch's seed is never revealed: its draws can never be redone, and the check
    // says so by name (`scope`). None of its checks may count: core's fold leaves every one of
    // them out at the abandonment, and check 2 fails an export whose rows say otherwise.
    if (e.abandoned !== undefined) continue;
    // An open epoch's seed is not revealed: its draws cannot be redone yet, and are reported as that.
    if (e.open || e.seed === null) continue;
    const bySeed = isDrawn(drawU(e.seed, rid), e.silentPerMille);
    if (drawn && !bySeed) { add(3, 'DRAW_NOT_BY_SEED', meta.drawSeq!, { seqs: [meta.seq] }); continue; }
    if (!bySeed) continue;
    // The seed draws this ruling: it was silent exactly when it was eligible (spec 4.4), recomputed from the log.
    const manifest = opts.manifests.get(meta.manifestHash);
    const el = eligible({
      answer: meta.answer, action: actionOf(meta.decisionType), edgeChecks: meta.edgeChecks, held: meta.held, inView: meta.inView,
      // 0.20.0 (GAP-193(e)): the kill switch is in the log (vocabulary 6): core's fold row says whether one covered the ruling.
      // No event of this vocabulary plants an item (a reserved name core refuses).
      killSwitch: meta.killSwitch, planted: false,
      observedAt: meta.itemObservedAt as string, rulingAt: meta.at,
      // Whether the item's manifest is on the ledger's list is the ledger's word, read from the item's own event.
      listed: meta.listed,
      anchored: meta.anchored,
      outcomes: manifest ? kindOutcomeSpec(manifest, meta.kind) : [],
    });
    const at = drawn ? meta.drawSeq! : meta.seq;
    const seqs = drawn ? { seqs: [meta.seq] } : {};
    // Only the last reason, `unscorable`, reads the manifest's outcome set: any other is decided without it.
    if (!manifest && (el.eligible || el.reason === 'unscorable')) { add(3, 'MANIFEST_MISSING', at, seqs); continue; }
    // R2: what the seed would have drawn, and what was not eligible, by reason.
    seedDraws++;
    if (!el.eligible) notEligible[el.reason] = (notEligible[el.reason] ?? 0) + 1;
    if (!el.eligible && el.reason === 'in-view') firstInView ??= meta.seq;
    if (!el.eligible && el.reason === 'killswitch') { firstKillSwitchKept ??= meta.seq; killSwitchKept.push({ seq: meta.seq, channel: meta.channel }); }
    if (drawn && !el.eligible) add(3, 'DRAW_NOT_ELIGIBLE', at, { ...seqs, why: el.reason satisfies NeverSilent });
    if (!drawn && el.eligible) add(3, 'DRAW_MISSING', at);
    if (drawn && el.eligible && meta.verdict !== 'silent') add(3, 'SILENT_VERDICT_MISSING', at, seqs);
  }

  // G1, G2 (12/5): what was lost to timing is counted by CORE now (`samplingLosses`, from the folds), so the ledger's page counts the
  // same. Every lost ruling is a miss in the rate; the threshold (more than a tenth, at least 2) only decides PARTIAL.
  for (const r of samplingLosses(state, opts.manifests).byEpochKind.values()) {
    if (r.overThreshold) partials.push({ check: 3, code: 'DRAWS_LOST_TO_TIMING', seq: state.epochs[String(r.epoch)]!.openedSeq, count: r.lost });
  }
  // S2-1 (second review of F6): too many of the rulings the seeds draw were in view. PARTIAL, and no miss: an honest thread that grows looks the same.
  const inView = notEligible['in-view'] ?? 0;
  if (firstInView !== null && inView >= LOST_DRAWS_MIN && inView * 100 > seedDraws * LOST_DRAWS_MAX_SHARE_PCT) partials.push({ check: 3, code: 'DRAWS_KEPT_IN_VIEW', seq: firstInView, count: inView });
  // F2 (fix round 2 of #12257): the same tenth for the kill switch. An honest stop keeps one sweep's in-flight rulings out, once.
  const ksKept = notEligible['killswitch'] ?? 0;
  if (firstKillSwitchKept !== null && ksKept >= LOST_DRAWS_MIN && ksKept * 100 > seedDraws * LOST_DRAWS_MAX_SHARE_PCT) partials.push({ check: 3, code: 'KILL_SWITCH_KEPT_DRAWS', seq: firstKillSwitchKept, count: ksKept });
  // R1: the epochs core does not vouch for.
  const leftOutEpochs: LeftOutEpoch[] = [];
  for (const e of Object.values(state.epochs).sort((a, b) => a.epoch - b.epoch)) {
    const reason = epochTaint(state, e.epoch);
    if (reason !== null) leftOutEpochs.push({ epoch: e.epoch, reason });
  }
  // G3 (12/5): one change of rate costs its week and is said on the line. More than one is a way to choose which weeks count.
  const changed = leftOutEpochs.filter((e) => e.reason === 'rate-changed');
  if (changed.length > 1) partials.push({ check: 3, code: 'RATE_CHANGED_MORE_THAN_ONCE', seq: state.epochs[String(changed[1]!.epoch)]!.openedSeq, count: changed.length });
  // A2 (12/5): too many of the items due a key state no pattern fact.
  if (firstNotRobust !== null) partials.push({ check: 10, code: 'ADAPTED_ON_UNBOUND_FACTS', seq: firstNotRobust, count: patternFacts.notRobust });
  // A-2: more than one start and one stop.
  if (firstStoppedNotRobust !== null) partials.push({ check: 10, code: 'ADAPT_SWITCHED_OFTEN', seq: firstStoppedNotRobust, count: patternFacts.stoppedNotRobust });
  // A-1, for the line: the sender buckets on more than one item, and the decided cases the one-per-sender rule leaves out (per key: the cases with a sender, less the senders).
  patternFacts.repeatSenders = [...itemsOfSender.values()].filter((set) => set.size > 1).length;
  for (const g of groups.values()) {
    const senders = [...g.values()].map((c) => c.sender).filter((x): x is string => typeof x === 'string');
    patternFacts.casesMerged += senders.length - new Set(senders).size;
  }

  // V1: the export itself was made at or past the second Monday after an epoch opened, and the epoch is still open.
  if (rawOpen !== null && !rawOpen.reported && opts.exportedAt !== undefined) {
    const t = micros(opts.exportedAt);
    if (t === null || t >= rawOpen.overdueMicros) add(3, 'EPOCH_OVERDUE', rawOpen.seq, { why: 'at-export' });
  }
  const manifests: ManifestReport[] = [...manifestUse.entries()].map(([hash, observations]) => {
    const m = opts.manifests.get(hash);
    return { hash, id: m?.id ?? null, version: m?.version ?? null, accepted: isAcceptedManifest(hash), observations };
  }).sort((a, b) => a.hash.localeCompare(b.hash, 'en'));

  findings.sort((a, b) => a.seq - b.seq);
  // The edge as witness (piece 1): counts only. No rule of this walk reads a receipt.
  const firstReceipt = firstReceiptSeq(state);
  const drawnBeforeFirstReceipt = Object.values(state.silentChecks).filter((k) => drawnBeforeWitness(firstReceipt, k)).length;
  const witnessSeqs = [...Object.values(state.receipts), ...Object.values(state.restores)].map((r) => r.seq);
  const witnessEvents = { receipts: Object.keys(state.receipts).length, restores: Object.keys(state.restores).length, firstSeq: witnessSeqs.length === 0 ? null : Math.min(...witnessSeqs) };
  // The founder's decision of 12/5: a log with checks drawn before its first receipt is PARTIAL for good, whatever check 7 finds.
  // Every such check counts here, whatever its epoch and whatever became of it: nobody outside the ledger held a hash of the
  // log when its draw was fixed. (Core's `silent.drawnBeforeReceipt` counts those of them that would otherwise be in a rate.)
  if (firstReceipt !== null && drawnBeforeFirstReceipt > 0) partials.push({ check: 3, code: 'CHECKS_BEFORE_FIRST_RECEIPT', seq: firstReceipt, count: drawnBeforeFirstReceipt });
  // 0.20.0 (GAP-193(e), F1): a switch the log holds while a seat kept writing on the channels it covers, past the grace an
  // edge's in-flight sweep needs. An honest edge stops at the plan; the ledger may have told it "off" (`killswitch.ts`).
  const ks = killSwitchReport(events);
  if (ks !== null && ks.seatWritesAfterGrace > 0) partials.push({ check: 3, code: 'KILL_SWITCH_SEAT_WRITES', seq: ks.firstAfterGraceSeq!, count: ks.seatWritesAfterGrace });
  // F2: a stop opened and closed around sweeps, again and again, keeps every write inside a grace. More than one window that a
  // seat wrote into in one epoch is said.
  for (const x of ks?.repeated ?? []) partials.push({ check: 3, code: 'KILL_SWITCH_WINDOWS_REPEATED', seq: x.secondOnSeq, count: x.windows });
  return {
    drawnBeforeFirstReceipt, witnessEvents, hasReceipt: firstReceipt !== null,
    findings, partials, noRate, manifests, zeroRateEpochs, leftOutEpochs, patternFacts, rateChanges: changed.length, seedDraws, notEligible, seatEventsBeforeEpochs, stoppedAt, anchoring, notBlind, epochs: [...reports.values()].sort((a, b) => a.epoch - b.epoch), rulingsOutsideEpochs,
    outcomes, silentRulings, silentCardEvents, patternVerdicts, killSwitchKept, ...(casesAt ? { casesAt } : {}),
  };
}
