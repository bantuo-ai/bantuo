import type { PayloadOf } from '../events.ts';
import { validateEvent, type ChainedEvent } from '../record.ts';
import { timeGoesBack } from '../chain.ts';
import { itemIdOf2, parseDecisionType, rulingId, type ItemId } from '../ids.ts';
import type { Hex256 } from '../hash.ts';
import { holdKeyN, idem } from '../idempotency.ts';
import {
  ADAPT_KINDS, CARD_CLOSE_CHANNELS, ONE_TAP_PICKS, OUTCOME_NO_REPLY, OUTCOME_REPLIED,
  type CardCloseReason, type CardState, type CheckOutcome, type DraftClass, type EpochAbandonReason, type OutcomeBasis, type RereadPick, type ShapedBy,
} from '../wire.ts';
import { isConfirming, OUTCOME_FUTURE_SLACK_MS, silentResult, tsMicros } from '../outcome.ts';
import { EPOCHS_MAX, epochMayCloseAt, LATE_RULING_MS, NOT_OBSERVED_DAYS, ONE_TAP_TURN_DAYS, seedHash } from '../sampler.ts';
import { NOISE_FLOOR_MAX_AGE_MS, REPLAY_AT_MAX_AGE_MS, REPLAY_FUTURE_SLACK_MS, REPLAY_MIN_INTERVAL_MS, REPLAY_RUNS_KEPT, replayKey } from '../replay.ts';
import { skipsTimeRefusal } from '../skips.ts';
import { REDRAFTS_PER_CARD_MAX } from '../redraft.ts';
import { EDITS_PER_CARD_MAX } from '../edit.ts';
import { KILL_SWITCH_SCOPES, type KillSwitchScope } from '../killswitch.ts';

const rulingIdOf = (pl: PayloadOf<'ruling.recorded'>) =>
  rulingId(pl.itemId as ItemId, pl.observation, pl.contentHash as Hex256, pl.tupleHash as Hex256);

/**
 * Fold reducers: pure `(state, event) => state` for the folds (seat, decision type,
 * item, ruling, verdict; hold from T2; card and check from T3; outcome, silent check and
 * epoch from T4 P5; receipt from vocabulary version 4). The plane writes these
 * rows in the same transaction as the event; the verifier recomputes them from an export
 * with this same code (check 2).
 * Every row carries the `seq` of the event that last changed it.
 *
 * State is plain JSON (records keyed by id) so two folds can be compared byte for byte
 * through canonical JSON. Reducers never mutate their input.
 */

export interface SeatRow {
  seatId: string;
  scopes: string[];
  expiresAt: string;
  revoked: boolean;
  revokedReason: string | null;
  createdSeq: number;
  lastSeq: number;
}

export interface DecisionTypeRow {
  decisionType: string;
  state: 'shadow';
  createdSeq: number;
  lastSeq: number;
}

export interface ItemRow {
  itemId: string;
  channel: string;
  kind: string;
  contentHash: string;
  receivedAt: string;
  firstOfKind: boolean;
  personWritten: boolean;
  /** The pack manifest of the latest observation (T2): rulings must use its decision types. */
  manifestHash: string;
  /**
   * T4 P5 (review of 12/3): the latest observation said its manifest is on the ledger's
   * accepted list (`item.observed.manifestListed`). Present only then, and only as `true`:
   * every other item row is as it was. Only a ruling on such an item can be drawn.
   */
  manifestListed?: true;
  /**
   * T4 P5 (piece F): the latest observation's pattern facts (`item.observed.patternFields`):
   * an invite's `mutuals`, and since 12/5 (D4) the item's `sender` (the edge's keyed hash of
   * the other party: a window holds one case per sender). Present only when that event
   * carried them; every other item row is as it was. Read for the pattern key and the
   * window only (`itemPatternKey`, `patternCases`); never shown.
   */
  patternFields?: { mutuals?: 'yes' | 'no'; sender?: string };
  /**
   * 12/5 (G2, D4): the `at` of the item's latest `item.observed` event (the ledger's clock).
   * Written from a log's first epoch on, and for any observation that says `manifestListed`
   * or carries pattern facts (what a ledger with the sampler or adaptation on writes); a row
   * of a log from before both is as it was. A ruling dated more than 24 hours after it is
   * `late`; a pattern case is 90 days old by it.
   */
  observedAt?: string;
  /**
   * S-2 (12/5, after the review of F6): the FIRST ruling recorded on the item's current
   * observation: which observation, the ledger's time of the ruling, its seat, and whether
   * ANY ruling of the observation has been drawn since. Written from a log's first epoch on
   * (a row of a log from before the sampler is as it was). A later ruling on the same
   * observation is "in view" and never drawn; the fold reads this to say whether that was a
   * way to keep it out of the sample (`RulingRow.lost: 'in-view'`).
   */
  firstRuling?: { observation: number; at: string; seatId: string; drawn: boolean };
  /**
   * The edge as witness (12/5): the newest epoch that had opened when the receipt was
   * written that the item's LATEST observation was sent after (`item.observed.after`; the
   * receipt row's `epoch`; 0 when no epoch had opened). Present only when that event carried
   * `after`; every other item row is as it was. Whether a ruling on the observation is
   * anchored depends on the RULING's epoch, so it is decided when the ruling is recorded
   * (`seedAnchored`), never here.
   */
  afterEpoch?: number;
  /**
   * The keyed content hash (12/7): the item's LATEST observation said its `contentHash` is
   * keyed by the edge (`item.observed.contentKeyed`). Present only then, and only as `true`:
   * every other item row is as it was. It is about `contentHash` on this row, so it is the
   * latest observation's alone: an unmarked observation after a marked one takes it off. A
   * ruling's hash equals its observation's, so it is keyed exactly when that observation is.
   */
  contentKeyed?: true;
  /** The seat that first observed the item; its ruling on a content version stands. */
  firstSeatId: string;
  observations: number;
  duplicates: number;
  firstSeq: number;
  lastSeq: number;
}

export interface RulingRow {
  rulingId: string;
  itemId: string;
  observation: number;
  decisionType: string;
  answer: string;
  basisKind: string | null;
  contentHash: string;
  tupleHash: string;
  seatId: string;
  voided: boolean;
  /**
   * 12/5. The pack manifest the item named WHEN THE RULING WAS RECORDED. Written from a
   * log's first epoch on, and only then (a row of an earlier log is as it was). Read for a
   * group's current manifest (`groupManifestOf`), so an item observed again under a new
   * manifest changes no rate before a ruling is made under it.
   */
  manifestHash?: string;
  /** 12/5 (G1, G2): the epoch that was OPEN when the ruling was recorded: the one its draw belongs to. Absent when none was. */
  epoch?: number;
  /**
   * 12/5 (G2): why the ruling could not be drawn, when that rests on the ledger's own word
   * alone. `late`: it is dated more than 24 hours after its item's observation (or before
   * it, or the item row has no observation time); `unlisted`: its item does not say its
   * manifest is listed. Only for a ruling that settles, with no failed edge check, on an
   * item whose hold is not open, in an open epoch; absent otherwise. When the epoch's seed
   * draws such a ruling it counts as a MISS in the rate (`samplingLosses`).
   * `in-view` (S-2, after the review of F6): neither of the two, and the observation already
   * had a ruling, posted by the SAME seat (at most 24 hours before, since a later one is
   * `late`), and no ruling of the observation was drawn. (A throwaway ruling posted first would otherwise keep the real
   * one out of the sample for free.) Any other second ruling is in view as before, unmarked.
   * `unanchored` (the edge as witness, 12/5): not `late`, and the row says `unanchored`
   * (tried after `late` and before `unlisted`). Which receipt an item was sent after is
   * written by the ledger, as a date is: an old one, or none, would otherwise keep a ruling
   * out of the sample for free. Counted like `late`: a miss when the seed draws it.
   */
  lost?: 'late' | 'unanchored' | 'unlisted' | 'in-view';
  /**
   * A-5 (12/5, after the review of F6): the ledger's time of the OBSERVATION this ruling was
   * made on (the item row's `observedAt` when the ruling was recorded). A pattern case is 90
   * days old by it: the item row's own time moves on with every later observation.
   */
  observedAt?: string;
  /** 12/5 (G1): the ruling's item did not say its manifest is listed, in an open epoch. Present only as `true`. */
  unlisted?: true;
  /**
   * The edge as witness (12/5): recorded in an open epoch, in a log that already holds a
   * `receipt.issued`, on an observation that was not sent after a receipt covering the
   * commitment of that epoch's seed (`seedAnchored`). Present only as `true`; a row of a log
   * with no receipt is as it was. Such a ruling is never silent: the fold refuses its draw.
   * The fact, whatever the ruling's answer; `lost: 'unanchored'` says it cost a draw.
   * (A DIFFERENT thing from a check drawn before the log's first receipt: that ruling has
   * no flag here, and its check is left out of the counts by `drawnBeforeWitness`.)
   */
  unanchored?: true;
  /**
   * Vocabulary version 6 (GAP-193(e)): a kill switch covering the ruling's channel (the person's, or the channel's own) was
   * on when it was recorded. Present only then, and only as `true`, so every other row is as it was. Such a ruling is never
   * drawn silent (`check.drawn` refuses it) and its verdict is row 3 of the verdict table (`verdict.issued` refuses any
   * other but `held`).
   */
  killSwitch?: true;
  recordedSeq: number;
  lastSeq: number;
}

export interface VerdictRow {
  rulingId: string;
  verdict: string;
  reason: string;
  showsRuling: boolean;
  /**
   * T4 P5 (C7): the adapting recommendation's ledger line, present only when the verdict
   * event carried it. A verdict without it has exactly the row it had before P5.
   */
  patternKey?: string;
  evidenceAction?: string;
  shownAction?: string;
  shapedBy?: ShapedBy;
  lastSeq: number;
}

/**
 * The item's current hold, keyed by item id. Raised by a seat (T2); released only by a
 * person (T3). A released item can be held again: the row then names the new hold, and
 * `n` counts the item's holds (T2's single hold is n = 1).
 */
export interface HoldRow {
  holdId: string;
  itemId: string;
  n: number;
  reason: string;
  raisedBy: string;
  open: boolean;
  releasedSeq: number | null;
  raisedSeq: number;
  lastSeq: number;
}

/** A card (T3, design "Cards"): one per item at a time, updated in place while it is open. */
export interface CardRow {
  cardId: string;
  itemId: string;
  n: number;
  kind: string;
  /** The ruling the card asks about, or null (a hold with no ruling, or a ruling voided by a change). */
  rulingId: string | null;
  held: boolean;
  holdId: string | null;
  state: CardState;
  dueAt: string;
  deferredUntil: string | null;
  laters: number;
  updates: number;
  /** The answer the person acted on, once done. */
  action: string | null;
  /** T4 P5: the one-tap card of a silent mismatch. Present only on that card; every other row is as it was. */
  ask?: 'deliberate';
  /**
   * Vocabulary version 7 (cutover gap C6): the card's re-drafts. Present only once the person asked for one, so every
   * other row is as it was. `version`: the card's draft version now (1: the ruling's own); `pending`: a request on that
   * version waits for the seat's answer; `requests`: how many the card has had (at most `REDRAFTS_PER_CARD_MAX`).
   * Dropped when the card is updated to another ruling: the new ruling's draft is version 1 again.
   */
  redraft?: CardRedraft;
  /**
   * Vocabulary version 7 (cutover gap C7): the card's saved edits. Present only once the person saved one, so every other
   * row is as it was. `version`: the draft version the newest edit was of; `n`: how many edits the card has saved;
   * `kept`: the newest edit holds text (it is not `as-written`, "back to the draft").
   */
  edit?: CardEdit;
  /**
   * Vocabulary version 8: why the PLANE closed the card (`card.closed`; state `closed`). Present only on such a card, so
   * every other row is as it was. Not the person's verdict: `action` stays null.
   */
  closed?: CardCloseReason;
  openedSeq: number;
  lastSeq: number;
}

/** A card's re-draft state (vocabulary version 7). */
export interface CardRedraft { version: number; pending: boolean; requests: number }
/** A card's saved-edit state (vocabulary version 7). */
export interface CardEdit { version: number; n: number; kept: boolean }

/** A blind answer to a card's ruling (T3), keyed by ruling id: one answer per ruling. */
export interface CheckRow {
  rulingId: string;
  cardId: string;
  itemId: string;
  decisionType: string;
  answer: string;
  answerAction: string | null;
  outcome: CheckOutcome;
  pick: RereadPick | null;
  missConfirmed: boolean;
  answeredSeq: number;
  lastSeq: number;
}

/** One observation of an outcome, as the outcome fold keeps it. */
export interface Observation {
  outcome: string;
  basis: OutcomeBasis;
  /** The kind's actions the outcome matches (from the manifest, copied into the event). */
  actions: string[];
  observedAt: string;
  seq: number;
}

/**
 * What the sweeps saw happen after a ruling (T4 P5, spec 3.5), keyed by ruling id.
 *
 * `scored` is the ONE observation every count reads (review of 12/3, L6): the first that is
 * confirmed (a `thread`, `connections` or `followers` basis; changed 12/3: also for a `no-reply`), SCORABLE (it
 * matches at least one action) and allowed to count. A later observation never replaces it.
 * An observation is recorded and does NOT become `scored` when:
 *   - it matches no action (a follower's `connected`);
 *   - it was read from the messaging list (a `replied` or a `no-reply` with basis `list`: an
 *     inference from the row; L2: only a thread read settles it, and a `no-reply` read on the
 *     thread does, also after a reply seen in the list);
 *   - its ruling is voided (M2: the reply was written with the successor in view, and may
 *     be posted for the successor too);
 *   - its ruling is silent and the check cannot be scored by it: the event's time is at or
 *     past the check's 30-day "not observed" point (M1: the ruling was revealed by then), the
 *     item was held after the draw, or the check is already left out.
 * So for a silent ruling `scored` is set exactly when its check is `match` or `mismatch`, and
 * it is the observation the check was scored on (`SilentCheckRow.scoredSeq`).
 *
 * `confirmed` says a confirming observation is held, scorable or not. `seen` lists each
 * `outcome:basis` recorded, so the same one is never recorded twice. The class and the
 * distance are the first a `thread` reply carried, kept whether or not that reply scores; an
 * integer and an enum, never text or a length.
 */
export interface OutcomeRow {
  rulingId: string;
  itemId: string;
  first: Observation;
  latest: Observation;
  confirmed: boolean;
  scored: Observation | null;
  draftClass: DraftClass | null;
  distancePct: number | null;
  /** The seq of the observation that carried the class: a draft measure is blind only if no card showed the draft before it. */
  classSeq: number | null;
  count: number;
  seen: string[];
  lastSeq: number;
}

/**
 * A silently ruled item (T4 P5, the silent tenth), keyed by ruling id: drawn by the sampler,
 * shown nowhere, then compared with the first confirmed scorable outcome. ONLY these rows
 * enter a check count (A1). `result`: `open` until an outcome settles it; then `match` or
 * `mismatch` by `silentResult`, or `left-out`, with the reason in `leftOut`. A check is
 * scored at most once and a left-out check is never scored. A mismatch may get a one-tap
 * card (`askCardId`) and one pick.
 */
export interface SilentCheckRow {
  rulingId: string;
  itemId: string;
  decisionType: string;
  epoch: number;
  dueAt: string;
  /** The `at` of the draw (the plane's clock): the 30 days of "not observed" count from it. */
  drawnAt: string;
  result: 'open' | 'match' | 'mismatch' | 'left-out';
  /**
   * Why the check is left out; null unless `result` is `left-out`. `held`: the item was held
   * after the draw, so its card was shown. `voided`: an outcome arrived for the ruling after
   * it was voided. `late-outcome`: an outcome arrived at or past the 30-day point, when the
   * ruling had been revealed. `epoch-abandoned`: the check's epoch was abandoned
   * (`epoch.abandoned`), so its draw can never be redone: EVERY check of that epoch is left
   * out, one that was already scored included (`result` and `leftOut` change; the rest of
   * the row is kept).
   */
  leftOut: LeftOutReason | null;
  /** The outcome the result was scored on, or the one that left it out. */
  outcome: string | null;
  askCardId: string | null;
  pick: RereadPick | null;
  /**
   * 12/5 (D3). The check was first scored a MATCH on a `no-reply` and then, inside its 30
   * days, a reply was read on the thread: it is a mismatch now, scored on the reply, and
   * gets a one-tap card like any mismatch. Present only then, as `true`.
   */
  flipped?: true;
  drawnSeq: number;
  scoredSeq: number | null;
  lastSeq: number;
}

export const LEFT_OUT_REASONS = ['held', 'voided', 'late-outcome', 'epoch-abandoned'] as const;
export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number];

/**
 * A sampler epoch (T4 P5), keyed by its number as text. The seed is null until the epoch
 * closes. An ABANDONED epoch (review of 12/3) is not open and never has a seed: `abandoned`
 * says why and `abandonedSeq` where. Both are present only on an abandoned epoch, so every
 * other epoch row is as it was.
 */
export interface EpochRow {
  epoch: number;
  seedHash: string;
  /** 12/4 (V4): the hash the NEXT epoch must open with (`epoch.opened.nextSeedHash`). */
  nextSeedHash: string;
  silentPerMille: number;
  open: boolean;
  seed: string | null;
  /** How many rulings were drawn in it. */
  draws: number;
  openedAt: string;
  openedSeq: number;
  closedSeq: number | null;
  abandoned?: EpochAbandonReason;
  abandonedSeq?: number;
  lastSeq: number;
}

/** One baseline replay run, as its group's fold row keeps it: what `replay.run` carried, and the ledger's own time and seq. */
export interface ReplayRun {
  runId: string;
  /** The manifest the run was made under: a run is a floor only for that manifest. */
  manifestHash: string;
  items: number;
  agreeAB: number;
  agreePersonA: number;
  agreePersonB: number;
  personReplied: number;
  /** 12/5 (R3): turns started; dropped in run A (no usable answer; flagged); in `items` with no usable answer from run B. */
  started: number;
  incomplete: number;
  flagged: number;
  oneSided: number;
  /** The edge's clock when the run ended. */
  at: string;
  /** The event's own time (the ledger's clock): the interval rule counts from it. */
  recordedAt: string;
  seatId: string;
  seq: number;
}

/**
 * The baseline replays of one channel, kind and tuple (T4 P5, piece I), keyed by
 * `replayKey(channel, kind, tupleHash)`. `runs` holds the group's runs, oldest first
 * (changed after the review of 12/3: every run that can still be a floor is kept, not only
 * the newest, because the floor is made of ALL of them, pooled: `noiseFloorOf`). A run
 * recorded more than 90 days before a later run's event can never be a floor again and
 * is dropped when that run is written; at most `REPLAY_RUNS_KEPT` are kept. `count` is every
 * run of the group the log holds. Counts only.
 */
export interface ReplayRow {
  key: string;
  channel: string;
  kind: string;
  tupleHash: string;
  runs: ReplayRun[];
  /** How many runs of this group the log holds. */
  count: number;
  lastSeq: number;
}

/**
 * A receipt (the edge as witness, 12/5), keyed by the HASH of its `receipt.issued` event:
 * the 64 hex characters the seat was given. `seq` is where the event stands in the log: a
 * receipt binds every event at or before it. `epoch` is the NEWEST epoch that had opened
 * when it was written, open or not (0 when the log had none): the receipt stands at or
 * after that epoch's opening, and before the next one's. No count and no time is kept.
 * `unknownAfter` is present only when the event carried it.
 */
export interface ReceiptRow {
  receipt: string;
  seatId: string;
  seq: number;
  epoch: number;
  unknownAfter?: string;
  lastSeq: number;
}

/** One `log.restored`, keyed by its number as text: where the restore stands in the log. Recorded only; no rule reads it yet. */
export interface RestoreRow {
  n: number;
  seq: number;
  lastSeq: number;
}

/**
 * Vocabulary version 6 (GAP-193(e)): one kill switch, keyed by its scope (`person`, or a channel). `n` counts its switches
 * (odd: on). `onSeq` is the seq of the switch that turned it on last; `offSeq` of the one that turned it off last.
 */
export interface KillSwitchRow {
  scope: KillSwitchScope;
  on: boolean;
  n: number;
  onSeq: number;
  offSeq: number | null;
  lastSeq: number;
}

export interface FoldState {
  seats: Record<string, SeatRow>;
  decisionTypes: Record<string, DecisionTypeRow>;
  items: Record<string, ItemRow>;
  rulings: Record<string, RulingRow>;
  verdicts: Record<string, VerdictRow>;
  /** Keyed by item id: the item's current hold. */
  holds: Record<string, HoldRow>;
  /** Keyed by card id. */
  cards: Record<string, CardRow>;
  /** Keyed by ruling id. */
  checks: Record<string, CheckRow>;
  /** T4 P5. Keyed by ruling id. */
  outcomes: Record<string, OutcomeRow>;
  /** T4 P5. Keyed by ruling id. */
  silentChecks: Record<string, SilentCheckRow>;
  /** T4 P5. Keyed by the epoch's number as text. */
  epochs: Record<string, EpochRow>;
  /** T4 P5, piece I. Keyed by `replayKey(channel, kind, tupleHash)`. */
  replays: Record<string, ReplayRow>;
  /** The edge as witness. Keyed by the receipt: the hash of its `receipt.issued` event. */
  receipts: Record<string, ReceiptRow>;
  /** Vocabulary version 4. Keyed by the restore's number as text. */
  restores: Record<string, RestoreRow>;
  /** Vocabulary version 6 (GAP-193(e)). Keyed by scope: `person`, `linkedin`, `email`, `x`. */
  killSwitches: Record<string, KillSwitchRow>;
}

/** The folds every log has had since T3. A log written before T4 P5 folds to exactly these rows and to nothing in the P5 folds. */
export const PRE_P5_FOLD_NAMES = ['seats', 'decisionTypes', 'items', 'rulings', 'verdicts', 'holds', 'cards', 'checks'] as const;
/** The folds T4 P5 adds (export format 3). */
export const P5_FOLD_NAMES = ['outcomes', 'silentChecks', 'epochs'] as const;
/** The fold piece I adds (the baseline replay). An export carries its table only when it has a row. */
export const REPLAY_FOLD_NAMES = ['replays'] as const;
/** The folds the edge as witness adds (vocabulary version 4). Like `replays`, an export carries each table only when it has a row. */
export const WITNESS_FOLD_NAMES = ['receipts', 'restores'] as const;
/** The fold the kill switch adds (vocabulary version 6). Like `replays`, an export carries its table only when it has a row. */
export const KILL_SWITCH_FOLD_NAMES = ['killSwitches'] as const;
export const FOLD_NAMES = [...PRE_P5_FOLD_NAMES, ...P5_FOLD_NAMES, ...REPLAY_FOLD_NAMES, ...WITNESS_FOLD_NAMES, ...KILL_SWITCH_FOLD_NAMES] as const;

export function emptyState(): FoldState {
  return { seats: {}, decisionTypes: {}, items: {}, rulings: {}, verdicts: {}, holds: {}, cards: {}, checks: {}, outcomes: {}, silentChecks: {}, epochs: {}, replays: {}, receipts: {}, restores: {}, killSwitches: {} };
}

/** The kill-switch table of a state, or an empty one for a state made before the table existed. */
function killSwitchesOf(state: Partial<Pick<FoldState, 'killSwitches'>>): Readonly<Record<string, KillSwitchRow>> {
  const t = state.killSwitches;
  return t !== null && typeof t === 'object' ? t : {};
}

/**
 * Whether a kill switch covers `channel` in this state (GAP-193(e)): the person's switch is on, or the channel's own.
 * Reads the two rows only (`viewOf` loads every scope's row for a `ruling.recorded`; a ledger does the same).
 */
export function killSwitchCovers(state: Partial<Pick<FoldState, 'killSwitches'>>, channel: string): boolean {
  const t = killSwitchesOf(state);
  const on = (k: string) => Object.hasOwn(t, k) && t[k]!.on === true;
  return on('person') || on(channel);
}

/** The receipts table of a state, or an empty one for a state made before the table existed. Own keys only. */
function receiptsOf(state: Partial<Pick<FoldState, 'receipts'>>): Readonly<Record<string, ReceiptRow>> {
  const t = state.receipts;
  return t !== null && typeof t === 'object' ? t : {};
}

/**
 * Whether the rows given hold a receipt: the log is WITNESSED from its first `receipt.issued`
 * on. Before it nothing about a log changes (`anchored` reads true, no check is left out).
 */
export function hasReceipt(state: Partial<Pick<FoldState, 'receipts'>>): boolean {
  for (const k in receiptsOf(state)) if (Object.hasOwn(receiptsOf(state), k)) return true;
  return false;
}

/**
 * The `seq` of a log's FIRST `receipt.issued`, or null for a log with none. Read from the
 * whole receipts table. A silent check drawn before it is left out of every match, miss and
 * rate, for good (`measures`): its draw was fixed with nobody outside the ledger holding
 * anything.
 */
export function firstReceiptSeq(state: Partial<Pick<FoldState, 'receipts'>>): number | null {
  let first: number | null = null;
  const table = receiptsOf(state);
  for (const k of Object.keys(table)) {
    const seq = table[k]?.seq;
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && (first === null || seq < first)) first = seq;
  }
  return first;
}

/**
 * Whether an observation ANCHORS a ruling recorded in `epoch` (the edge as witness, 12/5).
 * `afterEpoch` is the item row's: the newest epoch that had opened when the receipt the
 * observation names was written.
 *
 * THE RULE: the receipt stands at or after the FIRST event that holds the hash of that
 * epoch's seed. That event is `epoch.opened(epoch - 1)` when its `nextSeedHash` equals
 * `epoch.opened(epoch).seedHash`; otherwise it is `epoch.opened(epoch)` itself. So:
 *   - the week may turn ONCE between the receipt and the ruling (the opening before
 *     committed this seed), never twice;
 *   - epoch 1 is anchored only by a receipt written after its own opening;
 *   - an epoch that opened with a NEW seed after an abandonment (the operator's reseed) is
 *     anchored only by a receipt written after its own opening: the epoch before committed
 *     a seed that was then thrown away, and the new one was made after the seat's receipt.
 * Anything that is not a whole number and two readable rows is not anchored (fail closed);
 * without the row of the epoch before, only the epoch's own opening counts.
 * `epochs` holds the epoch's row and the row before it (`viewOf` loads both for a ruling).
 */
export function seedAnchored(afterEpoch: number | undefined, epochs: Readonly<Record<string, EpochRow>>, epoch: number): boolean {
  if (typeof afterEpoch !== 'number' || !Number.isSafeInteger(afterEpoch) || afterEpoch < 0) return false;
  if (epochs === null || typeof epochs !== 'object' || !Number.isSafeInteger(epoch) || epoch < 1) return false;
  const row = (n: number) => (Object.hasOwn(epochs, String(n)) ? epochs[String(n)] : undefined);
  const e = row(epoch);
  if (!e || typeof e.seedHash !== 'string') return false;
  const before = row(epoch - 1);
  const firstHolder = before && before.nextSeedHash === e.seedHash ? epoch - 1 : epoch;
  return afterEpoch >= firstHolder;
}

export class FoldError extends Error {
  readonly seq: number;
  constructor(seq: number, message: string) {
    super(`seq ${seq}: ${message}`);
    this.name = 'FoldError';
    this.seq = seq;
  }
}

const DAY_MICROS = 24 * 60 * 60 * 1000 * 1000;

function put<T>(table: Record<string, T>, key: string, row: T): Record<string, T> {
  return { ...table, [key]: row };
}

/** The action segment of a decision type: `ignore` in `linkedin.invite.ignore`. */
export function actionOf(decisionType: string): string {
  return decisionType.slice(decisionType.lastIndexOf('.') + 1);
}

/**
 * How a blind answer compares with the ruling (T3). Only a would-be settle is scored
 * (design, "What counts as a miss"): `needs-you`, `your-call` and `null` rulings, and an
 * answer that means no action (`need-more`, `your-call`), are `unscored`, never a match.
 */
export function checkOutcome(rulingAnswer: string, decisionType: string, answerAction: string | null): CheckOutcome {
  if (rulingAnswer !== 'settle' || answerAction === null) return 'unscored';
  return answerAction === actionOf(decisionType) ? 'match' : 'mismatch';
}

/**
 * Whether a ruling is SHOWN on its card (T4, C1): its verdict says the card shows the ruling
 * (`verdict.issued.showsRuling`, the verdict table's "Card shows the ruling?" column). The
 * plane sets it when the item's manifest declares a card shape for the kind and no hold is
 * open; every verdict before T4 says false, so every earlier log folds exactly as it did.
 * A shown ruling is revealed from the start: it takes no blind answer, its card can be
 * marked done without one, and its expiry drops no check.
 */
export function rulingIsShown(state: Pick<FoldState, 'verdicts'>, rulingId: string): boolean {
  return state.verdicts[rulingId]?.showsRuling === true;
}

/**
 * Whether a ruling was ruled SILENTLY (T4 P5): the sampler drew it and its verdict is
 * `silent`. The two always go together (the verdict reducer refuses one without the other),
 * and a silent verdict never shows its ruling, so no ruling is both silent and shown.
 */
export function rulingIsSilent(state: Pick<FoldState, 'verdicts'>, rulingId: string): boolean {
  return state.verdicts[rulingId]?.verdict === 'silent';
}

const OPEN_STATES: readonly CardState[] = ['open', 'deferred', 'parked'];
export function cardIsOpen(c: Pick<CardRow, 'state'>): boolean {
  return OPEN_STATES.includes(c.state);
}

/**
 * Whether a ruling is IN VIEW at its own sequence (review of 12/3): a silent check of it
 * would not be blind, so it is never drawn (`eligible`: `inView`). True when the ruling's
 * item has a card that is open, deferred (Later) or parked, or when any earlier
 * `ruling.recorded` exists for the same item and observation (voided or not; shown, blind
 * or silent). `itemCards` is every card row of the ruling's item as the folds hold them at
 * the ruling's sequence; `earlierRulings` is how many OTHER rulings the folds hold for the
 * same item and observation at that sequence. The ledger reads both from its fold tables
 * under the person's lock; the verifier reads them from the folds replayed to that sequence.
 * Anything that is not a list and a count is in view (fail closed).
 */
export function rulingInView(itemCards: readonly Pick<CardRow, 'state'>[], earlierRulings: number): boolean {
  if (!Array.isArray(itemCards) || !Number.isSafeInteger(earlierRulings) || earlierRulings < 0) return true;
  return earlierRulings > 0 || itemCards.some((c) => cardIsOpen(c));
}

/** Why a scored mismatch that was never answered can no longer be asked about (`oneTapBar`). */
export type OneTapBar = 'voided' | 'held' | 'turn-passed';

/**
 * Whether a silent MISMATCH with no answer can still be asked about, at `now` (review of 12/3
 * of the plane's outcomes endpoint: a hidden check must not stay stuck for ever). Null: it
 * can. Otherwise why not, and the check is then LEFT OUT (never a miss) and no longer hidden:
 *
 *   `voided`       its ruling was voided (the item changed). No card may name a voided ruling,
 *                  and a card already open for it takes no answer: what the person does now
 *                  is done with the successor in view;
 *   `held`         the item was held AFTER the check was scored (the hold's `raisedSeq` is
 *                  above `scoredSeq`), released since or not: the hold wins, and a ruling
 *                  made before a hold is never shown, so the card could show nothing;
 *   `turn-passed`  it has no one-tap card and `now` is at or past the draw's time plus
 *                  `ONE_TAP_TURN_DAYS` (30 + 7): its turn never came.
 *
 * A function of the log and `now` alone, so the ledger and the verifier agree with no event.
 * Not for a check that is not a mismatch, or that was answered: null. The reducers refuse a
 * one-tap card (`card.opened` with `ask`) and a one-tap answer (`check.reread`) for a barred
 * check; `silentStatus` reads it; the ledger skips a barred check when it opens cards.
 */
export function oneTapBar(state: Pick<FoldState, 'holds' | 'rulings'>, k: SilentCheckRow, now: string): OneTapBar | null {
  if (k.result !== 'mismatch' || k.pick !== null) return null;
  if (state.rulings[k.rulingId]?.voided === true) return 'voided';
  const h = state.holds[k.itemId];
  if (h && k.scoredSeq !== null && h.raisedSeq > k.scoredSeq) return 'held';
  if (k.askCardId === null && tsMicros(now) >= tsMicros(k.drawnAt) + ONE_TAP_TURN_DAYS * DAY_MICROS) return 'turn-passed';
  return null;
}

export type EventOrderProblem = 'time-goes-back' | 'epoch-open-not-adjacent';

/**
 * What is wrong with an event's place right after `prev` in one person's log, or null
 * (second look of 12/4, V3 and V4). `prev` is null for the first event.
 *   `time-goes-back`           its `at` is earlier than the previous event's (`timeGoesBack`, V3);
 *   `epoch-open-not-adjacent`  the previous event is an `epoch.closed` and this is not the
 *                              `epoch.opened` of the next epoch. A close and the next opening
 *                              are one step: nothing is recorded between two epochs.
 */
export function eventOrderProblem(
  prev: Pick<ChainedEvent, 'type' | 'at' | 'payload'> | null, ev: Pick<ChainedEvent, 'type' | 'at' | 'payload'>,
): EventOrderProblem | null {
  if (prev === null) return null;
  if (timeGoesBack(prev.at, ev.at)) return 'time-goes-back';
  if (prev.type === 'epoch.closed') {
    const n = prev.payload['epoch'];
    if (!(ev.type === 'epoch.opened' && typeof n === 'number' && ev.payload['epoch'] === n + 1)) return 'epoch-open-not-adjacent';
  }
  return null;
}

/**
 * The scope a seat needs to write each event a seat writes (second look of 12/4, V11): the
 * scope the ledger's own route asks for. Every type whose actor may be a seat is here.
 */
export const SEAT_EVENT_SCOPE: Readonly<Record<string, string>> = {
  'item.observed': 'items:write',
  'item.duplicate': 'items:write',
  'ruling.recorded': 'rulings:write',
  'hold.raised': 'holds:write',
  'outcome.observed': 'outcomes:write',
  'replay.run': 'outcomes:write',
  // Vocabulary version 5 (12/10): the hello's scope. A seat that posts items reports what it could not make items of.
  'skips.reported': 'items:write',
  // Vocabulary version 7 (cutover gap C6): a re-draft is the drafter's work, posted by the seat that posts rulings.
  'draft.redrafted': 'rulings:write',
};

/**
 * What is wrong with the seat that wrote an event, or null (12/4, V11): a seat's event counts
 * only from a seat the log itself created, that is not revoked, has not expired at the
 * event's time, and holds the scope the event needs. Null for an event no seat wrote.
 * `state` holds the seat's row (`touchedKeys` names it).
 */
export function seatProblem(
  state: Pick<FoldState, 'seats'>, ev: Pick<ChainedEvent, 'type' | 'at' | 'actor_kind' | 'actor_id'>,
): 'never-created' | 'revoked' | 'expired' | 'scope' | null {
  if (ev.actor_kind !== 'seat') return null;
  const seat = Object.hasOwn(state.seats, ev.actor_id) ? state.seats[ev.actor_id] : undefined;
  if (!seat) return 'never-created';
  if (seat.revoked) return 'revoked';
  let live = false;
  try { live = tsMicros(ev.at) < tsMicros(seat.expiresAt); } catch { live = false; }
  if (!live) return 'expired';
  const scope = SEAT_EVENT_SCOPE[ev.type];
  if (scope === undefined || !seat.scopes.includes(scope)) return 'scope';
  return null;
}

/**
 * The key of the epochs fold that says a log has had an epoch: epochs are numbered from 1
 * with no gap, so epoch 1 is there exactly when any `epoch.opened` was applied. `touchedKeys`
 * names it for every event a seat wrote (A7: the seat rule holds from the first epoch on).
 */
export const FIRST_EPOCH_KEY = '1';

/** Apply one event. Validates it against the vocabulary first; refuses reserved types. */
export function applyEvent(before: FoldState, ev: ChainedEvent): FoldState {
  let state = before;
  const valid = validateEvent(ev);
  const seq = ev.seq;
  // V11 (12/4): a seat's event counts only from a seat the log itself created, that is not
  // revoked, has not expired at the event's time, and holds the scope the event needs. Before
  // this a log could carry rulings, outcomes and replay reports from a seat no event made.
  // A7 (12/4, second round): the rule holds from the log's first `epoch.opened` on. A log from
  // before the sampler was written by a ledger that did not look at the seat again between
  // its sign-in check and its write, so an honest one can hold an event a seat wrote just
  // after it was revoked or expired. The verifier counts those and says so; it does not fail them.
  if (valid.actor_kind === 'seat' && Object.hasOwn(state.epochs, FIRST_EPOCH_KEY)) {
    const problem = seatProblem(state, valid);
    if (problem === 'never-created') throw new FoldError(seq, `${valid.type} written by seat ${valid.actor_id}, which the log never created`);
    if (problem === 'revoked') throw new FoldError(seq, `${valid.type} written by seat ${valid.actor_id} after it was revoked`);
    if (problem === 'expired') throw new FoldError(seq, `${valid.type} written by seat ${valid.actor_id} after it expired`);
    if (problem === 'scope') throw new FoldError(seq, `${valid.type} written by seat ${valid.actor_id}, which does not hold the scope for it`);
  }
  // A person writes only for themself (T3): a person event's actor is the person.
  if (valid.actor_kind === 'person' && valid.actor_id !== valid.person_id) {
    throw new FoldError(seq, `${valid.type} written by person ${valid.actor_id} on another person's log`);
  }
  /** A card the event names, which must exist, belong to the item it names, and (unless allowed) be open. */
  const cardOf = (cardId: string, itemId: string, mustBeOpen = true): CardRow => {
    const c = state.cards[cardId];
    if (!c) throw new FoldError(seq, `${valid.type} on unknown card ${cardId}`);
    if (c.itemId !== itemId) throw new FoldError(seq, `card ${cardId} is not on item ${itemId}`);
    if (mustBeOpen && !cardIsOpen(c)) throw new FoldError(seq, `card ${cardId} is ${c.state}`);
    return c;
  };
  /** The ruling and hold a card opens or is updated with must be the item's own and current. */
  const checkCardRefs = (itemId: string, rid: string | null, held: boolean, holdId: string | null, cardId: string) => {
    if (rid !== null) {
      const r = state.rulings[rid];
      if (!r) throw new FoldError(seq, `card names unknown ruling ${rid}`);
      if (r.itemId !== itemId) throw new FoldError(seq, `ruling ${rid} is not on item ${itemId}`);
      if (r.voided) throw new FoldError(seq, `card names voided ruling ${rid}`);
      // T4 P5: a silent ruling is on no card before its outcome. Three cards may name one: a
      // held card; the one-tap card its mismatch opened; and any card once the item was held
      // after the draw (the check is then left out of every count, so nothing is given away).
      const k = state.silentChecks[rid];
      if (k && !held && k.askCardId !== cardId) {
        const h = state.holds[itemId];
        if (!(h && h.raisedSeq > k.drawnSeq)) throw new FoldError(seq, `ruling ${rid} is silent: it is on no card before its outcome`);
      }
    }
    if (held !== (holdId !== null)) throw new FoldError(seq, 'a card is held exactly when it names a hold');
    if (holdId !== null) {
      const h = state.holds[itemId];
      if (!h || h.holdId !== holdId || !h.open) throw new FoldError(seq, `card names hold ${holdId}, which is not the item's open hold`);
    }
  };
  switch (valid.type) {
    case 'seat.created': {
      const pl = valid.payload as PayloadOf<'seat.created'>;
      if (state.seats[pl.seatId]) throw new FoldError(seq, `seat ${pl.seatId} already exists`);
      return { ...state, seats: put(state.seats, pl.seatId, {
        seatId: pl.seatId, scopes: [...pl.scopes].sort(), expiresAt: pl.expiresAt,
        revoked: false, revokedReason: null, createdSeq: seq, lastSeq: seq,
      }) };
    }
    case 'seat.revoked': {
      const pl = valid.payload as PayloadOf<'seat.revoked'>;
      const row = state.seats[pl.seatId];
      if (!row) throw new FoldError(seq, `revoke of unknown seat ${pl.seatId}`);
      if (row.revoked) throw new FoldError(seq, `seat ${pl.seatId} already revoked`);
      return { ...state, seats: put(state.seats, pl.seatId, { ...row, revoked: true, revokedReason: pl.reason, lastSeq: seq }) };
    }
    case 'type.created': {
      const pl = valid.payload as PayloadOf<'type.created'>;
      if (state.decisionTypes[pl.decisionType]) throw new FoldError(seq, `type ${pl.decisionType} already exists`);
      return { ...state, decisionTypes: put(state.decisionTypes, pl.decisionType, {
        decisionType: pl.decisionType, state: 'shadow', createdSeq: seq, lastSeq: seq,
      }) };
    }
    case 'item.observed': {
      const pl = valid.payload as PayloadOf<'item.observed'>;
      const row = state.items[pl.itemId];
      // 12/5 (G2, D4): the row keeps the observation's own time (the ledger's clock) from a log's first epoch on (the seat's row
      // names epoch 1 for the view), and for any item a ledger with the sampler or adaptation on wrote (it says `manifestListed`
      // or carries pattern facts). An item of a log from before both has neither, and its row is what it was.
      const sampled = Object.hasOwn(state.epochs, FIRST_EPOCH_KEY) || pl.manifestListed === true || pl.patternFields !== undefined;
      const factsOf = (f: NonNullable<typeof pl.patternFields>) => ({ ...(f.mutuals !== undefined ? { mutuals: f.mutuals } : {}), ...(f.sender !== undefined ? { sender: f.sender } : {}) });
      // The edge as witness (12/5). `nonce`: the edge made the item's id, so it is on a FIRST observation only and its hash is
      // the id. `after`: the receipt the seat held when it sent this, which must be a receipt the log gave that seat before
      // this event (`touchedKeys` names it). Neither is on any event written before receipts, so those fold as they did.
      if (pl.nonce !== undefined) {
        if (row) throw new FoldError(seq, `item ${pl.itemId} carries a nonce on a later observation: an item's id is made once`);
        if (itemIdOf2(valid.person_id, pl.nonce) !== pl.itemId) throw new FoldError(seq, `item id ${pl.itemId} is not made from its nonce`);
      }
      let anchor: Pick<ItemRow, 'afterEpoch'> = {};
      if (pl.after !== undefined) {
        const table = receiptsOf(state);
        const rc = Object.hasOwn(table, pl.after) ? table[pl.after] : undefined;
        if (!rc) throw new FoldError(seq, `item ${pl.itemId} says it was sent after a receipt that is not in the log before it`);
        if (rc.seatId !== pl.seatId) throw new FoldError(seq, `item ${pl.itemId} says it was sent after a receipt given to another seat`);
        // Not "anchored": that depends on the epoch of the ruling, which is not known yet.
        if (!Number.isSafeInteger(rc.epoch)) throw new FoldError(seq, `the receipt item ${pl.itemId} names does not say which epoch it stands in`);
        anchor = { afterEpoch: rc.epoch };
      }
      if (!row) {
        return { ...state, items: put(state.items, pl.itemId, {
          itemId: pl.itemId, channel: pl.channel, kind: pl.kind, contentHash: pl.contentHash,
          receivedAt: pl.receivedAt, firstOfKind: pl.firstOfKind, personWritten: pl.personWritten,
          manifestHash: pl.manifestHash, ...(pl.manifestListed === true ? { manifestListed: true as const } : {}),
          ...(pl.patternFields !== undefined ? { patternFields: factsOf(pl.patternFields) } : {}),
          ...(pl.contentKeyed === true ? { contentKeyed: true as const } : {}),
          ...(sampled ? { observedAt: valid.at } : {}), ...anchor,
          firstSeatId: pl.seatId, observations: 1, duplicates: 0, firstSeq: seq, lastSeq: seq,
        }) };
      }
      if (row.channel !== pl.channel || row.kind !== pl.kind) {
        throw new FoldError(seq, `item ${pl.itemId} re-observed under another channel or kind`);
      }
      if (row.contentHash === pl.contentHash) throw new FoldError(seq, `item ${pl.itemId} re-observed with unchanged content`);
      // The listed flag is the LATEST observation's: a row keeps it only when this event carries it.
      // So are the pattern facts: they are the latest observation's, or absent.
      // And the receipt it was sent after: a later observation without `after` is not anchored by an earlier one's.
      // And the keyed marker: it says of THIS content hash that it is keyed, so an unmarked observation takes it off the row.
      const { manifestListed: _before, patternFields: _facts, observedAt: _seen, afterEpoch: _anchor, contentKeyed: _keyed, ...kept } = row;
      return { ...state, items: put(state.items, pl.itemId, {
        ...kept, contentHash: pl.contentHash, receivedAt: pl.receivedAt, manifestHash: pl.manifestHash,
        ...(pl.manifestListed === true ? { manifestListed: true as const } : {}),
        ...(pl.patternFields !== undefined ? { patternFields: factsOf(pl.patternFields) } : {}),
        ...(pl.contentKeyed === true ? { contentKeyed: true as const } : {}),
        ...(sampled ? { observedAt: valid.at } : {}), ...anchor,
        observations: row.observations + 1, lastSeq: seq,
      }) };
    }
    case 'item.duplicate': {
      const pl = valid.payload as PayloadOf<'item.duplicate'>;
      const row = state.items[pl.itemId];
      if (!row) throw new FoldError(seq, `duplicate of unknown item ${pl.itemId}`);
      return { ...state, items: put(state.items, pl.itemId, { ...row, duplicates: row.duplicates + 1, lastSeq: seq }) };
    }
    case 'ruling.recorded': {
      const pl = valid.payload as PayloadOf<'ruling.recorded'>;
      const item = state.items[pl.itemId];
      if (!item) throw new FoldError(seq, `ruling on unknown item ${pl.itemId}`);
      if (item.contentHash !== pl.contentHash) throw new FoldError(seq, `ruling on stale content of item ${pl.itemId}`);
      if (item.observations !== pl.observation) throw new FoldError(seq, `ruling on observation ${pl.observation} of item ${pl.itemId}, which is at ${item.observations}`);
      if (rulingIdOf(pl) !== pl.rulingId) throw new FoldError(seq, `ruling id ${pl.rulingId} is not derived from what it rules`);
      if (!state.decisionTypes[pl.decisionType]) throw new FoldError(seq, `ruling under unknown type ${pl.decisionType}`);
      if (state.rulings[pl.rulingId]) throw new FoldError(seq, `ruling ${pl.rulingId} already recorded`);
      // 12/5 (G1, G2, and the manifest at the ruling). From a log's first epoch on, the row says under which manifest and in
      // which epoch the ruling was recorded, and whether the ledger's own word (a time it wrote, a flag it wrote) kept it out
      // of the sample. A log from before the sampler has no epoch 1, and its rows are what they were.
      let sampling: Pick<RulingRow, 'manifestHash' | 'epoch' | 'lost' | 'unlisted' | 'unanchored'> = {};
      // S-2: the first ruling of the item's current observation, kept on the item row (the row every ruling of the item loads).
      const first = item.firstRuling !== undefined && item.firstRuling.observation === pl.observation ? item.firstRuling : undefined;
      let nextItem = item;
      if (Object.hasOwn(state.epochs, FIRST_EPOCH_KEY)) {
        if (first === undefined) nextItem = { ...item, firstRuling: { observation: pl.observation, at: valid.at, seatId: pl.seatId, drawn: false } };
        sampling = { manifestHash: item.manifestHash };
        const open = latestEpochOf(state.epochs);
        if (open !== null && open.open) {
          const listed = item.manifestListed === true;
          // The edge as witness (12/5): from the log's first receipt on (`viewOf` adds one receipt row for this event, and the
          // row of the epoch before the open one), a ruling is anchored only when its observation was sent after a receipt
          // that covers the commitment of this epoch's seed. A log with no receipt has no such row, and nothing changes.
          const unanchored = hasReceipt(state) && !seedAnchored(item.afterEpoch, state.epochs, open.epoch);
          let lost: RulingRow['lost'];
          if (pl.answer === 'settle' && pl.edgeChecks.length === 0 && state.holds[pl.itemId]?.open !== true) {
            let late = true;
            try {
              const d = item.observedAt === undefined ? -1 : tsMicros(valid.at) - tsMicros(item.observedAt);
              late = !(d >= 0 && d <= LATE_RULING_MS * 1000);
            } catch { late = true; }
            lost = late ? 'late' : unanchored ? 'unanchored' : listed ? undefined : 'unlisted';
            // S-2: a second ruling on the observation, after an undrawn first one by the same seat. (No time bound of its own: a
            // ruling more than 24 hours after its item is `late` above, and the first ruling is not before the item, so every
            // ruling that reaches here is inside 24 hours of the first. A separate bound was dead code, removed 12/5.)
            if (lost === undefined && first !== undefined && !first.drawn && first.seatId === pl.seatId) lost = 'in-view';
          }
          sampling = { ...sampling, epoch: open.epoch, ...(lost !== undefined ? { lost } : {}), ...(listed ? {} : { unlisted: true as const }), ...(unanchored ? { unanchored: true as const } : {}) };
        }
      }
      return { ...state, items: nextItem === item ? state.items : put(state.items, pl.itemId, nextItem), rulings: put(state.rulings, pl.rulingId, {
        rulingId: pl.rulingId, itemId: pl.itemId, observation: pl.observation, decisionType: pl.decisionType, answer: pl.answer,
        basisKind: pl.basisKind, contentHash: pl.contentHash, tupleHash: pl.tupleHash, seatId: pl.seatId,
        voided: false, ...sampling, ...(typeof item.observedAt === 'string' ? { observedAt: item.observedAt } : {}),
        // GAP-193(e): written only while a switch covers the item's channel, so a log with no switch folds the rows it did.
        ...(killSwitchCovers(state, item.channel) ? { killSwitch: true as const } : {}),
        recordedSeq: seq, lastSeq: seq,
      }) };
    }
    case 'ruling.voided': {
      const pl = valid.payload as PayloadOf<'ruling.voided'>;
      const row = state.rulings[pl.rulingId];
      if (!row) throw new FoldError(seq, `void of unknown ruling ${pl.rulingId}`);
      if (row.voided) throw new FoldError(seq, `ruling ${pl.rulingId} already voided`);
      return { ...state, rulings: put(state.rulings, pl.rulingId, { ...row, voided: true, lastSeq: seq }) };
    }
    case 'verdict.issued': {
      const pl = valid.payload as PayloadOf<'verdict.issued'>;
      if (!state.rulings[pl.rulingId]) throw new FoldError(seq, `verdict on unknown ruling ${pl.rulingId}`);
      if (state.verdicts[pl.rulingId]) throw new FoldError(seq, `verdict on ruling ${pl.rulingId} already issued`);
      // T4: a held item's ruling is never shown (the verdict table's row 2).
      if (pl.showsRuling && pl.verdict === 'held') throw new FoldError(seq, `a held verdict cannot show its ruling (${pl.rulingId})`);
      // T4 P5: a ruling is silent exactly when the sampler drew it, and a silent ruling is never shown.
      const drawn = state.silentChecks[pl.rulingId] !== undefined;
      if (pl.verdict === 'silent' && !drawn) throw new FoldError(seq, `a silent verdict without a draw (${pl.rulingId})`);
      if (pl.verdict !== 'silent' && drawn) throw new FoldError(seq, `ruling ${pl.rulingId} was drawn: its verdict is silent`);
      if (pl.verdict === 'silent' && pl.showsRuling) throw new FoldError(seq, `a silent verdict cannot show its ruling (${pl.rulingId})`);
      // GAP-193(e), the verdict table's row 3: a ruling recorded under a kill switch is a card for the reason `killswitch`,
      // its ruling not shown, unless a hold on its item makes it `held` (row 2 comes first). And that reason is never given
      // to a ruling no switch covered.
      const underSwitch = state.rulings[pl.rulingId]!.killSwitch === true;
      if (underSwitch && pl.verdict !== 'held' && !(pl.verdict === 'card' && pl.reason === 'killswitch' && !pl.showsRuling)) {
        throw new FoldError(seq, `ruling ${pl.rulingId} was recorded under a kill switch: its verdict is a card for the reason killswitch, not shown`);
      }
      if (!underSwitch && pl.reason === 'killswitch') throw new FoldError(seq, `no kill switch covered ruling ${pl.rulingId}: its verdict cannot give that reason`);
      let shaped: Pick<VerdictRow, 'patternKey' | 'evidenceAction' | 'shownAction' | 'shapedBy'> = {};
      if (pl.patternKey !== undefined && pl.evidenceAction !== undefined && pl.shownAction !== undefined && pl.shapedBy !== undefined) {
        // T4 P5 (C7): what an adapted recommendation may never touch, checked where the verifier folds.
        const r = state.rulings[pl.rulingId]!;
        if (!ADAPT_KINDS.includes(parseDecisionType(r.decisionType).kind)) throw new FoldError(seq, `a recommendation never adapts for ${r.decisionType}`);
        if (pl.evidenceAction !== actionOf(r.decisionType)) throw new FoldError(seq, `evidenceAction is not the ruling's own action (${pl.rulingId})`);
        // L7: a pattern key is made from its evidence action (`patternKey`): the action alone, or the action and its features.
        if (pl.patternKey !== pl.evidenceAction && !pl.patternKey.startsWith(`${pl.evidenceAction}-`)) {
          throw new FoldError(seq, `patternKey ${pl.patternKey} is not made from the evidence action ${pl.evidenceAction} (${pl.rulingId})`);
        }
        if ((pl.shapedBy === 'evidence') !== (pl.shownAction === pl.evidenceAction)) throw new FoldError(seq, `shapedBy does not say which action is shown (${pl.rulingId})`);
        // Only a shown card of a would-be settle is adapted: never a held, silent, escalated or null ruling.
        if (pl.shapedBy === 'choices' && !(pl.verdict === 'card' && pl.showsRuling && r.answer === 'settle')) {
          throw new FoldError(seq, `only a shown card of a settled ruling is shaped by choices (${pl.rulingId})`);
        }
        shaped = { patternKey: pl.patternKey, evidenceAction: pl.evidenceAction, shownAction: pl.shownAction, shapedBy: pl.shapedBy };
      }
      return { ...state, verdicts: put(state.verdicts, pl.rulingId, {
        rulingId: pl.rulingId, verdict: pl.verdict, reason: pl.reason, showsRuling: pl.showsRuling, ...shaped, lastSeq: seq,
      }) };
    }
    case 'hold.raised': {
      const pl = valid.payload as PayloadOf<'hold.raised'>;
      if (!state.items[pl.itemId]) throw new FoldError(seq, `hold on unknown item ${pl.itemId}`);
      const prev = state.holds[pl.itemId];
      if (prev?.open) throw new FoldError(seq, `item ${pl.itemId} is already held`);
      if (pl.raisedBy !== valid.actor_id) throw new FoldError(seq, `hold raised by ${pl.raisedBy} but written by ${valid.actor_id}`);
      const n = prev ? prev.n + 1 : 1;
      // D5: the key names which hold of the item this is, so a re-hold after a release has its own key.
      if (holdKeyN(valid.idempotency_key, pl.itemId) !== n) throw new FoldError(seq, `hold key does not name hold ${n} of item ${pl.itemId}`);
      return { ...state, holds: put(state.holds, pl.itemId, {
        holdId: pl.holdId, itemId: pl.itemId, n, reason: pl.reason, raisedBy: pl.raisedBy, open: true, releasedSeq: null,
        raisedSeq: seq, lastSeq: seq,
      }) };
    }
    case 'hold.released': {
      const pl = valid.payload as PayloadOf<'hold.released'>;
      const row = state.holds[pl.itemId];
      if (!row || row.holdId !== pl.holdId) throw new FoldError(seq, `release of hold ${pl.holdId}, which is not item ${pl.itemId}'s hold`);
      if (!row.open) throw new FoldError(seq, `hold ${pl.holdId} is already released`);
      return { ...state, holds: put(state.holds, pl.itemId, { ...row, open: false, releasedSeq: seq, lastSeq: seq }) };
    }
    case 'card.opened': {
      const pl = valid.payload as PayloadOf<'card.opened'>;
      const item = state.items[pl.itemId];
      if (!item) throw new FoldError(seq, `card on unknown item ${pl.itemId}`);
      if (item.kind !== pl.kind) throw new FoldError(seq, `card kind ${pl.kind} is not item ${pl.itemId}'s kind`);
      if (state.cards[pl.cardId]) throw new FoldError(seq, `card ${pl.cardId} already exists`);
      if (pl.rulingId === null && !pl.held) throw new FoldError(seq, 'a card opens for a ruling or a hold');
      // T4 P5 (A5): the one-tap card opens only for a silent check that is a mismatch, once.
      if (pl.ask !== undefined) {
        const k = pl.rulingId === null ? undefined : state.silentChecks[pl.rulingId];
        if (!k || pl.held) throw new FoldError(seq, 'a one-tap card is for a silent check, and is never held');
        if (k.result !== 'mismatch') throw new FoldError(seq, `silent check ${k.rulingId} is ${k.result}: only a mismatch asks`);
        if (k.askCardId !== null) throw new FoldError(seq, `silent check ${k.rulingId} has its one-tap card`);
        // Review of 12/3: a mismatch that can no longer be asked about is left out and gets no card.
        // (A voided ruling is refused just below, like on any card.)
        const bar = oneTapBar(state, k, valid.at);
        if (bar === 'held') throw new FoldError(seq, `silent check ${k.rulingId} is left out: its item was held after it was scored`);
        if (bar === 'turn-passed') throw new FoldError(seq, `silent check ${k.rulingId} is left out: its one-tap turn did not come within ${ONE_TAP_TURN_DAYS} days of the draw`);
        state = { ...state, silentChecks: put(state.silentChecks, k.rulingId, { ...k, askCardId: pl.cardId, lastSeq: seq }) };
      }
      checkCardRefs(pl.itemId, pl.rulingId, pl.held, pl.holdId, pl.cardId);
      if (valid.idempotency_key !== `card:${pl.itemId}:${pl.n}`) throw new FoldError(seq, `card key does not name card ${pl.n} of item ${pl.itemId}`);
      if (!(Date.parse(pl.dueAt) > Date.parse(valid.at))) throw new FoldError(seq, 'a card is due after it opens');
      return { ...state, cards: put(state.cards, pl.cardId, {
        cardId: pl.cardId, itemId: pl.itemId, n: pl.n, kind: pl.kind, rulingId: pl.rulingId, held: pl.held, holdId: pl.holdId,
        state: 'open', dueAt: pl.dueAt, deferredUntil: null, laters: 0, updates: 0, action: null,
        ...(pl.ask !== undefined ? { ask: pl.ask } : {}), openedSeq: seq, lastSeq: seq,
      }) };
    }
    case 'card.updated': {
      const pl = valid.payload as PayloadOf<'card.updated'>;
      const c = cardOf(pl.cardId, pl.itemId);
      checkCardRefs(pl.itemId, pl.rulingId, pl.held, pl.holdId, pl.cardId);
      // T4 P5: a one-tap card asks about one silent check for as long as it is open.
      if (c.ask !== undefined && (pl.rulingId !== c.rulingId || pl.held)) throw new FoldError(seq, `card ${pl.cardId} is a one-tap card: it keeps its ruling and is never held`);
      // Vocabulary version 7: another ruling brings its own draft (version 1): the card's re-drafts were of the old one.
      const { redraft, edit, ...rest } = c;
      const keep = pl.rulingId === c.rulingId ? { ...(redraft !== undefined ? { redraft } : {}), ...(edit !== undefined ? { edit } : {}) } : {};
      return { ...state, cards: put(state.cards, pl.cardId, {
        ...rest, ...keep, rulingId: pl.rulingId, held: pl.held, holdId: pl.holdId, updates: c.updates + 1, lastSeq: seq,
      }) };
    }
    case 'check.answered': {
      const pl = valid.payload as PayloadOf<'check.answered'>;
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held: release comes before an answer`);
      // T4 P5 (I4): a one-tap card takes a re-read, never a blind answer. The check it asks about was an observed outcome.
      if (c.ask !== undefined) throw new FoldError(seq, `card ${pl.cardId} is a one-tap card: it takes no blind answer`);
      if (c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not ask about ruling ${pl.rulingId}`);
      // T4 (R2): a ruling shown on its card cannot be answered blind. A choice made with it in view is an approval, not a check.
      if (rulingIsShown(state, pl.rulingId)) throw new FoldError(seq, `ruling ${pl.rulingId} is shown on its card: it takes no blind answer`);
      if (state.checks[pl.rulingId]) throw new FoldError(seq, `ruling ${pl.rulingId} is already answered`);
      const r = state.rulings[pl.rulingId];
      if (!r) throw new FoldError(seq, `answer on unknown ruling ${pl.rulingId}`);
      const outcome = checkOutcome(r.answer, r.decisionType, pl.answerAction);
      if (outcome !== pl.outcome) throw new FoldError(seq, `answer outcome ${pl.outcome} is not what the ruling gives (${outcome})`);
      return { ...state, checks: put(state.checks, pl.rulingId, {
        rulingId: pl.rulingId, cardId: pl.cardId, itemId: pl.itemId, decisionType: r.decisionType, answer: pl.answer,
        answerAction: pl.answerAction, outcome, pick: null, missConfirmed: false, answeredSeq: seq, lastSeq: seq,
      }) };
    }
    case 'check.reread': {
      const pl = valid.payload as PayloadOf<'check.reread'>;
      const k = state.checks[pl.rulingId];
      // T4 P5 (spec 5.3): the one-tap answer to a silent mismatch is a re-read too. It needs the
      // open one-tap card of that check, takes one of the three picks offered, and is given once.
      const sk = state.silentChecks[pl.rulingId];
      if (!k && sk) {
        if (sk.askCardId === null || sk.askCardId !== pl.cardId || sk.itemId !== pl.itemId) throw new FoldError(seq, `re-read of silent check ${pl.rulingId} without its one-tap card`);
        cardOf(pl.cardId, pl.itemId);
        if (sk.result !== 'mismatch') throw new FoldError(seq, `silent check ${pl.rulingId} is ${sk.result}: only a mismatch is re-read`);
        if (sk.pick !== null) throw new FoldError(seq, `silent check ${pl.rulingId} is already re-read`);
        // Review of 12/3: a card that can show nothing takes no answer. The check is left out (`oneTapBar`), never a miss.
        const bar = oneTapBar(state, sk, valid.at);
        if (bar !== null) throw new FoldError(seq, `silent check ${pl.rulingId} is left out (${bar}): it takes no one-tap answer`);
        if (!(ONE_TAP_PICKS as readonly string[]).includes(pl.pick)) throw new FoldError(seq, `${pl.pick} is not a pick the one-tap card offers`);
        return { ...state, silentChecks: put(state.silentChecks, pl.rulingId, { ...sk, pick: pl.pick, lastSeq: seq }) };
      }
      if (!k || k.cardId !== pl.cardId || k.itemId !== pl.itemId) throw new FoldError(seq, `re-read of unknown check ${pl.rulingId}`);
      if (k.outcome !== 'mismatch') throw new FoldError(seq, `check ${pl.rulingId} is a ${k.outcome}: only a mismatch is re-read`);
      if (k.pick !== null) throw new FoldError(seq, `check ${pl.rulingId} is already re-read`);
      return { ...state, checks: put(state.checks, pl.rulingId, { ...k, pick: pl.pick, lastSeq: seq }) };
    }
    case 'miss.confirmed': {
      const pl = valid.payload as PayloadOf<'miss.confirmed'>;
      const k = state.checks[pl.rulingId];
      if (!k || k.cardId !== pl.cardId || k.itemId !== pl.itemId) throw new FoldError(seq, `miss on unknown check ${pl.rulingId}`);
      // R3: nothing is scored before its re-read, and "agent right, label wrong" is not a miss.
      if (k.pick === null) throw new FoldError(seq, `miss on check ${pl.rulingId} before its re-read`);
      if (k.pick === 'label-wrong') throw new FoldError(seq, `check ${pl.rulingId} was re-read as label-wrong: not a miss`);
      if (k.missConfirmed) throw new FoldError(seq, `miss on check ${pl.rulingId} already confirmed`);
      if (k.decisionType !== pl.decisionType) throw new FoldError(seq, `miss names type ${pl.decisionType}, the check is on ${k.decisionType}`);
      return { ...state, checks: put(state.checks, pl.rulingId, { ...k, missConfirmed: true, lastSeq: seq }) };
    }
    case 'card.acted': {
      const pl = valid.payload as PayloadOf<'card.acted'>;
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held`);
      if (c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not ask about ruling ${pl.rulingId}`);
      let proposed: boolean | null = null;
      if (c.rulingId !== null) {
        // T4: a shown card (its verdict says the card shows the ruling) needs no answer and has no re-read.
        if (c.ask !== undefined) {
          // T4 P5: a one-tap card is done only after its one tap (the check is closed first).
          if ((state.silentChecks[c.rulingId]?.pick ?? null) === null) throw new FoldError(seq, `card ${pl.cardId} is marked done before its one-tap answer`);
        } else if (!rulingIsShown(state, c.rulingId)) {
          const k = state.checks[c.rulingId];
          // R5: a blind card is answered before it is acted on.
          if (!k) throw new FoldError(seq, `card ${pl.cardId} is marked done before its blind answer`);
          // R3 / D4: a mismatch is re-read before the card is done.
          if (k.outcome === 'mismatch' && k.pick === null) throw new FoldError(seq, `card ${pl.cardId} is marked done before its re-read`);
        }
        const r = state.rulings[c.rulingId];
        if (!r) throw new FoldError(seq, `card ${pl.cardId} names unknown ruling ${c.rulingId}`);
        // Whether the person did what the ruler proposed: only a would-be settle proposes an action.
        if (r.answer === 'settle' && pl.answerAction !== null) proposed = pl.answerAction === actionOf(r.decisionType);
      }
      if (proposed !== pl.proposed) throw new FoldError(seq, `card ${pl.cardId}: proposed is ${String(pl.proposed)}, the ruling gives ${String(proposed)}`);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, state: 'done', action: pl.action, lastSeq: seq }) };
    }
    case 'draft.redraft_requested': {
      // Vocabulary version 7 (cutover gap C6). The person asks for the card's draft again, from a note (content). Only on
      // an open, unheld, shown card of the ruling it names, on the version it shows now, with no request open, under the cap.
      const pl = valid.payload as PayloadOf<'draft.redraft_requested'>;
      if (valid.idempotency_key !== idem.redraftRequested(pl.cardId, pl.request)) throw new FoldError(seq, 'redraft request key does not name its card and request');
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held: no re-draft`);
      if (c.ask !== undefined) throw new FoldError(seq, `card ${pl.cardId} is a one-tap card: no re-draft`);
      if (c.rulingId === null || c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not show ruling ${pl.rulingId}`);
      if (!rulingIsShown(state, pl.rulingId)) throw new FoldError(seq, `ruling ${pl.rulingId} is not shown on its card: no re-draft`);
      const r = state.rulings[pl.rulingId];
      if (!r || r.voided) throw new FoldError(seq, `ruling ${pl.rulingId} is not current: no re-draft`);
      const now = c.redraft ?? { version: 1, pending: false, requests: 0 };
      if (now.pending) throw new FoldError(seq, `card ${pl.cardId} already waits for a re-draft`);
      if (pl.version !== now.version) throw new FoldError(seq, `card ${pl.cardId} shows draft ${now.version}, not ${pl.version}`);
      if (now.requests >= REDRAFTS_PER_CARD_MAX) throw new FoldError(seq, `card ${pl.cardId} has had its ${REDRAFTS_PER_CARD_MAX} re-drafts`);
      if (pl.request !== now.requests + 1) throw new FoldError(seq, `card ${pl.cardId} has had ${now.requests} re-draft requests: this one is ${now.requests + 1}, not ${pl.request}`);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, redraft: { version: now.version, pending: true, requests: now.requests + 1 }, lastSeq: seq }) };
    }
    case 'draft.redrafted': {
      // Vocabulary version 7 (cutover gap C6). The seat's one answer to the open request: on the same card, ruling and
      // version, while the card is open. Content exactly when a draft was made; then the card's draft is one version on.
      const pl = valid.payload as PayloadOf<'draft.redrafted'>;
      if (pl.seatId !== valid.actor_id) throw new FoldError(seq, `re-draft by ${pl.seatId} but written by ${valid.actor_id}`);
      if (valid.idempotency_key !== idem.redrafted(pl.cardId, pl.request)) throw new FoldError(seq, 're-draft key does not name its card and request');
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held: no re-draft`);
      if (c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not show ruling ${pl.rulingId}`);
      if (!c.redraft || !c.redraft.pending || c.redraft.version !== pl.version || c.redraft.requests !== pl.request) {
        throw new FoldError(seq, `no re-draft of version ${pl.version} (request ${pl.request}) was asked on card ${pl.cardId}`);
      }
      const drafted = pl.result === 'drafted';
      if (drafted !== (valid.content_hash !== null)) throw new FoldError(seq, 'a re-draft carries content exactly when it was made');
      return { ...state, cards: put(state.cards, pl.cardId, {
        ...c, redraft: { version: drafted ? c.redraft.version + 1 : c.redraft.version, pending: false, requests: c.redraft.requests }, lastSeq: seq,
      }) };
    }
    case 'draft.edited': {
      // Vocabulary version 7 (cutover gap C7). The plane records the person's edit of the card's draft: on an open, unheld,
      // shown card of the ruling it names, of the version the card shows now, numbered in turn, with text exactly when
      // the class is not `as-written`.
      const pl = valid.payload as PayloadOf<'draft.edited'>;
      if (valid.idempotency_key !== idem.draftEdited(pl.cardId, pl.edit)) throw new FoldError(seq, 'edit key does not name its card and number');
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held: no edit`);
      if (c.ask !== undefined) throw new FoldError(seq, `card ${pl.cardId} is a one-tap card: no edit`);
      if (c.rulingId === null || c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not show ruling ${pl.rulingId}`);
      if (!rulingIsShown(state, pl.rulingId)) throw new FoldError(seq, `ruling ${pl.rulingId} is not shown on its card: no edit`);
      const shown = c.redraft?.version ?? 1;
      if (pl.version !== shown) throw new FoldError(seq, `card ${pl.cardId} shows draft ${shown}, not ${pl.version}`);
      const n = c.edit?.n ?? 0;
      if (n >= EDITS_PER_CARD_MAX) throw new FoldError(seq, `card ${pl.cardId} has saved its ${EDITS_PER_CARD_MAX} edits`);
      if (pl.edit !== n + 1) throw new FoldError(seq, `card ${pl.cardId} has saved ${n} edits: this one is ${n + 1}, not ${pl.edit}`);
      const kept = pl.draftClass !== 'as-written';
      if (kept !== (valid.content_hash !== null)) throw new FoldError(seq, 'an edit carries its text exactly when it is not as written');
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, edit: { version: pl.version, n: pl.edit, kept }, lastSeq: seq }) };
    }
    case 'card.deferred': {
      const pl = valid.payload as PayloadOf<'card.deferred'>;
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.state === 'parked') throw new FoldError(seq, `card ${pl.cardId} is already parked`);
      const parks = c.state === 'deferred';
      if (pl.parks !== parks) throw new FoldError(seq, parks ? 'a second Later parks the card' : 'a first Later defers the card');
      if (parks) {
        if (pl.until !== null) throw new FoldError(seq, 'a parked card has no return day');
      } else {
        if (pl.until === null) throw new FoldError(seq, 'Later names a day');
        const until = Date.parse(pl.until);
        if (!(until > Date.parse(valid.at))) throw new FoldError(seq, 'Later names a day after now');
        if (until > Date.parse(c.dueAt)) throw new FoldError(seq, 'Later cannot pass the due date');
      }
      return { ...state, cards: put(state.cards, pl.cardId, {
        ...c, state: parks ? 'parked' : 'deferred', deferredUntil: pl.until, laters: c.laters + 1, lastSeq: seq,
      }) };
    }
    case 'card.declined': {
      const pl = valid.payload as PayloadOf<'card.declined'>;
      const c = cardOf(pl.cardId, pl.itemId);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, state: 'declined', lastSeq: seq }) };
    }
    case 'card.expired': {
      const pl = valid.payload as PayloadOf<'card.expired'>;
      const c = cardOf(pl.cardId, pl.itemId);
      if (Date.parse(valid.at) < Date.parse(c.dueAt)) throw new FoldError(seq, `card ${pl.cardId} expired before its due date`);
      if (c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not ask about ruling ${pl.rulingId}`);
      // D3: an unanswered blind check is dropped, never counted as agreement.
      // T4: a shown card was never a blind check, so its expiry drops none.
      // T4 P5 (A5): an unanswered one-tap card drops its check too: left out, never a miss.
      const dropped = c.ask !== undefined
        ? (state.silentChecks[c.rulingId ?? '']?.pick ?? null) === null
        : c.rulingId !== null && !state.checks[c.rulingId] && !rulingIsShown(state, c.rulingId);
      if (pl.checkDropped !== dropped) throw new FoldError(seq, `card ${pl.cardId}: checkDropped must be ${String(dropped)}`);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, state: 'expired', lastSeq: seq }) };
    }
    case 'card.closed': {
      // Vocabulary version 8 (12/14): the plane closed the card; a seat said the person already answered its item in the
      // channel, by hand. NOT the person's act: the card's `action` stays null and nothing that counts an answer reads it.
      // Only an open card (a card he acted on, declined, or that expired stays as it is), never a held card (a hold is
      // his to release) and never a one-tap card (it asks him about a check). An unanswered blind check is dropped, as
      // on expiry: left out, never read as agreement.
      const pl = valid.payload as PayloadOf<'card.closed'>;
      if (valid.idempotency_key !== idem.cardClosed(pl.cardId)) throw new FoldError(seq, 'close key does not name its card');
      // Review of #12740 (finding 1): the route is not witnessed, so what the plane may close is the fold's rule, and the
      // verifier recomputes it. The v8 rule: only an item on X (the one channel whose sweep reads his own replies); never
      // while a kill switch covers the item's channel at the event's time; and only at the word of a seat that is live at
      // the event's time (created by the log, not revoked, not expired, holding `items:write`, the route's scope).
      const item = state.items[pl.itemId];
      if (!item) throw new FoldError(seq, `card closed on unknown item ${pl.itemId}`);
      if (!(CARD_CLOSE_CHANNELS as readonly string[]).includes(item.channel)) throw new FoldError(seq, `item ${pl.itemId} is on ${item.channel}: only an X item's card is closed`);
      if (killSwitchCovers(state, item.channel)) throw new FoldError(seq, `card ${pl.cardId} closed while a kill switch covers ${item.channel}`);
      const asker = seatProblem(state, { type: 'item.observed', at: valid.at, actor_kind: 'seat', actor_id: pl.seatId });
      if (asker === 'never-created') throw new FoldError(seq, `card closed at the word of seat ${pl.seatId}, which the log never created`);
      if (asker !== null) throw new FoldError(seq, `card closed at the word of seat ${pl.seatId}, which is ${asker === 'scope' ? 'without the scope for it' : asker} at the event's time`);
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held: only the person releases it`);
      if (c.ask !== undefined) throw new FoldError(seq, `card ${pl.cardId} is a one-tap card: only the person or its due date closes it`);
      if (c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not ask about ruling ${pl.rulingId}`);
      const dropped = c.rulingId !== null && !state.checks[c.rulingId] && !rulingIsShown(state, c.rulingId);
      if (pl.checkDropped !== dropped) throw new FoldError(seq, `card ${pl.cardId}: checkDropped must be ${String(dropped)}`);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, state: 'closed', closed: pl.reason, lastSeq: seq }) };
    }
    case 'epoch.opened': {
      const pl = valid.payload as PayloadOf<'epoch.opened'>;
      if (state.epochs[String(pl.epoch)]) throw new FoldError(seq, `epoch ${pl.epoch} already opened`);
      // V13 (12/4): the SCHEMA caps the number at `EPOCHS_MAX` (`validateEvent`, above). No line
      // here repeats it: it could never be reached, so no test could show it holds (A10).
      // Epochs are numbered from 1 with no gap, and one is open at a time: epoch N + 1 opens
      // after epoch N is closed or abandoned (neither is `open`).
      const prior = state.epochs[String(pl.epoch - 1)];
      if (pl.epoch > 1 && !prior) throw new FoldError(seq, `epoch ${pl.epoch} opened before epoch ${pl.epoch - 1}`);
      if (prior?.open) throw new FoldError(seq, `epoch ${pl.epoch} opened while epoch ${prior.epoch} is open`);
      // L5: a commitment is used once. (`touchedKeys` names every earlier epoch for this event.)
      const reused = Object.values(state.epochs).find((x) => x.seedHash === pl.seedHash);
      if (reused) throw new FoldError(seq, `epoch ${pl.epoch}: its seed hash is epoch ${reused.epoch}'s`);
      // V4 (12/4): an epoch that follows a CLOSED epoch opens with the seed hash that epoch
      // committed to (`nextSeedHash`). So the hash of a week's seed is in the log when the
      // week before it opens. What that is worth, and what it is not: the ledger makes every
      // seed and writes every event, so this binds a seed to an earlier point OF THE LOG, and
      // the log is only as old as someone outside the ledger can attest (head receipts, not
      // built). Epoch 1 has no epoch before it: its own opening is its commitment.
      // Second round of 12/4 (B4): after an ABANDONED epoch the next may open with the hash
      // that epoch committed to, or with a NEW one (a new seed chain: the operator's
      // reseed command, for a ledger that lost the committed seed and could otherwise
      // never sample again). The fold takes both; the verifier reports every abandonment and
      // a new chain as PARTIAL, never as a pass.
      if (prior && prior.abandoned === undefined && prior.nextSeedHash !== pl.seedHash) throw new FoldError(seq, `epoch ${pl.epoch}: its seed hash is not the one epoch ${prior.epoch} committed to`);
      // The commitment for the next epoch is fresh too: not this epoch's, and not one any epoch used or promised.
      const promised = pl.nextSeedHash === pl.seedHash ? pl.epoch
        : Object.values(state.epochs).find((x) => x.seedHash === pl.nextSeedHash || x.nextSeedHash === pl.nextSeedHash)?.epoch;
      if (promised !== undefined) throw new FoldError(seq, `epoch ${pl.epoch}: the seed hash it commits the next epoch to is already epoch ${promised}'s`);
      return { ...state, epochs: put(state.epochs, String(pl.epoch), {
        epoch: pl.epoch, seedHash: pl.seedHash, nextSeedHash: pl.nextSeedHash, silentPerMille: pl.silentPerMille, open: true, seed: null, draws: 0,
        openedAt: valid.at, openedSeq: seq, closedSeq: null, lastSeq: seq,
      }) };
    }
    case 'epoch.closed': {
      const pl = valid.payload as PayloadOf<'epoch.closed'>;
      const e = state.epochs[String(pl.epoch)];
      if (!e) throw new FoldError(seq, `close of unknown epoch ${pl.epoch}`);
      if (e.abandoned !== undefined) throw new FoldError(seq, `epoch ${pl.epoch} was abandoned: it never closes`);
      if (!e.open) throw new FoldError(seq, `epoch ${pl.epoch} is already closed`);
      // V4 (12/4): an epoch closes only in a later Monday-week (UTC) than the one it opened in.
      if (!epochMayCloseAt(e.openedAt, valid.at)) throw new FoldError(seq, `epoch ${pl.epoch} closes in the week it opened in: an epoch lasts to the end of its week`);
      // The seed revealed is the seed committed to when the epoch opened, for this person and this epoch.
      if (seedHash(pl.seed, valid.person_id, pl.epoch) !== e.seedHash) throw new FoldError(seq, `epoch ${pl.epoch}: the seed is not the one its opening committed to`);
      // L5: a seed is used once. The commitment is bound to the epoch, so the same seed has
      // another hash in another epoch; it shows only here, when it is revealed.
      const earlier = Object.values(state.epochs).find((x) => x.epoch !== pl.epoch && x.seed === pl.seed);
      if (earlier) throw new FoldError(seq, `epoch ${pl.epoch}: its seed was epoch ${earlier.epoch}'s`);
      return { ...state, epochs: put(state.epochs, String(pl.epoch), { ...e, open: false, seed: pl.seed, closedSeq: seq, lastSeq: seq }) };
    }
    case 'epoch.abandoned': {
      // Review of 12/3: an epoch ends without its seed (the operator stopped the sampler, or
      // the seed is lost). Its draws can never be redone, so none of its checks is counted:
      // every check drawn in it is left out here, one already scored included, and the outcome
      // row's `scored` goes with it (it is set exactly when the check is a match or a mismatch).
      // No ruling is drawn in it afterwards (a draw needs an open epoch), and the next may open.
      // The caller's state must hold the epoch's checks: `viewOf` names them for this event.
      const pl = valid.payload as PayloadOf<'epoch.abandoned'>;
      const e = state.epochs[String(pl.epoch)];
      if (!e) throw new FoldError(seq, `abandon of unknown epoch ${pl.epoch}`);
      if (!e.open) throw new FoldError(seq, `epoch ${pl.epoch} is not open: only an open epoch is abandoned`);
      let silentChecks = state.silentChecks;
      let outcomes = state.outcomes;
      for (const rid of abandonedCheckIds(state.silentChecks, pl.epoch)) {
        const k = state.silentChecks[rid]!;
        silentChecks = put(silentChecks, rid, { ...k, result: 'left-out', leftOut: 'epoch-abandoned', lastSeq: seq });
        const o = outcomes[rid];
        if (o && o.scored !== null) outcomes = put(outcomes, rid, { ...o, scored: null, lastSeq: seq });
      }
      return {
        ...state, silentChecks, outcomes,
        epochs: put(state.epochs, String(pl.epoch), { ...e, open: false, abandoned: pl.reason, abandonedSeq: seq, lastSeq: seq }),
      };
    }
    case 'replay.run': {
      // T4 P5, piece I: one run of a channel, kind and tuple. The schema already holds the
      // arithmetic, the cap and the kind; here: who wrote it, its key, its time (not ahead of its
      // event past the slack, not older than 30 days), and the interval since the group's last run
      // (review of 12/3, M1: at most one run in 6 days, by the ledger's clock, so the fold itself
      // refuses a log in which a floor was shopped for).
      const pl = valid.payload as PayloadOf<'replay.run'>;
      if (pl.seatId !== valid.actor_id) throw new FoldError(seq, `replay run by ${pl.seatId} but written by ${valid.actor_id}`);
      if (valid.idempotency_key !== idem.replay(pl.runId)) throw new FoldError(seq, 'replay key does not name its run');
      const eventAt = tsMicros(valid.at);
      if (tsMicros(pl.at) > eventAt + REPLAY_FUTURE_SLACK_MS * 1000) throw new FoldError(seq, `REPLAY_IN_FUTURE: at ${pl.at} is after the event's time ${valid.at}`);
      if (tsMicros(pl.at) < eventAt - REPLAY_AT_MAX_AGE_MS * 1000) throw new FoldError(seq, `REPLAY_TOO_OLD: at ${pl.at} is more than 30 days before the event's time ${valid.at}`);
      const key = replayKey(pl.channel, pl.kind, pl.tupleHash);
      const prev = state.replays[key];
      const last = prev?.runs.at(-1);
      if (last && eventAt - tsMicros(last.recordedAt) < REPLAY_MIN_INTERVAL_MS * 1000) throw new FoldError(seq, `REPLAY_TOO_SOON: the group's last run was recorded at ${last.recordedAt}`);
      const run: ReplayRun = {
        runId: pl.runId, manifestHash: pl.manifestHash,
        items: pl.items, agreeAB: pl.agreeAB, agreePersonA: pl.agreePersonA, agreePersonB: pl.agreePersonB, personReplied: pl.personReplied,
        started: pl.started, incomplete: pl.incomplete, flagged: pl.flagged, oneSided: pl.oneSided,
        at: pl.at, recordedAt: valid.at, seatId: pl.seatId, seq,
      };
      // A run that can never be a floor again (RECORDED more than 90 days before this event; R8, 12/5: the ledger's time, not the edge's `at`) is dropped.
      const kept = (prev?.runs ?? []).filter((r) => tsMicros(r.recordedAt) >= eventAt - NOISE_FLOOR_MAX_AGE_MS * 1000);
      return { ...state, replays: put(state.replays, key, {
        key, channel: pl.channel, kind: pl.kind, tupleHash: pl.tupleHash,
        runs: [...kept, run].slice(-REPLAY_RUNS_KEPT), count: (prev?.count ?? 0) + 1, lastSeq: seq,
      }) };
    }
    case 'skips.reported': {
      // Vocabulary version 5 (12/10, the queue skip line): what one sweep could not make an item of. The schema holds the
      // closed lists and the one form; here: who wrote it, its key, and its time against its event's (the replay's rule).
      // No fold row: nothing is counted from it, and nothing it says touches an item, a ruling, a card or a draw.
      const pl = valid.payload as PayloadOf<'skips.reported'>;
      if (pl.seatId !== valid.actor_id) throw new FoldError(seq, `skips reported by ${pl.seatId} but written by ${valid.actor_id}`);
      if (valid.idempotency_key !== idem.skips(pl.runId)) throw new FoldError(seq, 'skips key does not name its run');
      const t = skipsTimeRefusal(pl.at, valid.at);
      if (t !== null) throw new FoldError(seq, `${t}: at ${pl.at} against the event's time ${valid.at}`);
      return state;
    }
    case 'check.drawn': {
      const pl = valid.payload as PayloadOf<'check.drawn'>;
      const r = state.rulings[pl.rulingId];
      if (!r) throw new FoldError(seq, `draw on unknown ruling ${pl.rulingId}`);
      if (r.itemId !== pl.itemId) throw new FoldError(seq, `ruling ${pl.rulingId} is not on item ${pl.itemId}`);
      if (r.decisionType !== pl.decisionType) throw new FoldError(seq, `draw names type ${pl.decisionType}, the ruling is on ${r.decisionType}`);
      if (state.silentChecks[pl.rulingId]) throw new FoldError(seq, `ruling ${pl.rulingId} is already drawn`);
      // Spec 4.3: the draw is in the ruling's own transaction, before its verdict.
      if (state.verdicts[pl.rulingId]) throw new FoldError(seq, `draw on ruling ${pl.rulingId} after its verdict`);
      // Spec 4.4, as far as the folds can tell: never an escalated or null ruling, a voided one, or a held item.
      if (r.answer !== 'settle') throw new FoldError(seq, `a ${r.answer} ruling is never silent (${pl.rulingId})`);
      if (r.voided) throw new FoldError(seq, `a voided ruling is never silent (${pl.rulingId})`);
      if (state.holds[pl.itemId]?.open) throw new FoldError(seq, `item ${pl.itemId} is held: its ruling is never silent`);
      // The edge as witness (12/5): the ruling's row says its observation was not sent after a receipt that covers the
      // commitment of its epoch's seed. Its draw could have been fixed on sight of the item, so it is never silent.
      if (r.unanchored === true) throw new FoldError(seq, `ruling ${pl.rulingId} is unanchored: its item was not sent after a receipt that covers its epoch's seed, so it is never silent`);
      // GAP-193(e): a ruling recorded under a kill switch is never silent (the sampler's `eligible`, reason `killswitch`).
      if (r.killSwitch === true) throw new FoldError(seq, `ruling ${pl.rulingId} was recorded under a kill switch, so it is never silent`);
      const e = state.epochs[String(pl.epoch)];
      if (e?.abandoned !== undefined) throw new FoldError(seq, `draw in epoch ${pl.epoch}, which was abandoned (${e.abandoned})`);
      if (!e || !e.open) throw new FoldError(seq, `draw in epoch ${pl.epoch}, which is not open`);
      if (e.silentPerMille === 0) throw new FoldError(seq, `draw in epoch ${pl.epoch}, whose rate is 0`);
      // L5: a ruling is drawn in the epoch it was recorded in. Recorded before this epoch
      // opened, it would be drawn under a seed chosen after the ruling was known. (Recorded
      // after the epoch closed cannot pass the line above: the epoch is open at the draw.)
      if (!(r.recordedSeq > e.openedSeq)) throw new FoldError(seq, `ruling ${pl.rulingId} was recorded at seq ${r.recordedSeq}, before epoch ${pl.epoch} opened (seq ${e.openedSeq})`);
      // `dueAt` is the RULING's own due time: its `ruling.recorded` event's `at` plus the kind's
      // `dueDays` (`noReplyDueOf`; changed 12/3 after review). The fold cannot check that equality:
      // a ruling row has no time and no manifest is in the fold. The ledger writes it so and the
      // verifier's check 8 recomputes it (`DRAW_DUE_NOT_RULINGS`). What the fold can see is below.
      if (!(tsMicros(pl.dueAt) > tsMicros(valid.at))) throw new FoldError(seq, 'a silent check is due after it is drawn');
      // S-2: a ruling of this observation was drawn (the item row says so for every later ruling on it).
      const drawnItem = state.items[pl.itemId];
      const marked = drawnItem?.firstRuling !== undefined && drawnItem.firstRuling.observation === r.observation && !drawnItem.firstRuling.drawn
        ? put(state.items, pl.itemId, { ...drawnItem, firstRuling: { ...drawnItem.firstRuling, drawn: true } }) : state.items;
      return {
        ...state,
        items: marked,
        epochs: put(state.epochs, String(pl.epoch), { ...e, draws: e.draws + 1, lastSeq: seq }),
        silentChecks: put(state.silentChecks, pl.rulingId, {
          rulingId: pl.rulingId, itemId: pl.itemId, decisionType: pl.decisionType, epoch: pl.epoch, dueAt: pl.dueAt, drawnAt: valid.at,
          result: 'open', leftOut: null, outcome: null, askCardId: null, pick: null, drawnSeq: seq, scoredSeq: null, lastSeq: seq,
        }),
      };
    }
    case 'outcome.observed': {
      const pl = valid.payload as PayloadOf<'outcome.observed'>;
      // The I4 guard in the chain (spec 4.5, A4): an outcome is accepted only for a ruling that is
      // already in the fold, recorded at a lower seq, with its verdict issued. So a silent ruling
      // is posted and chained before its outcome can be observed.
      const r = state.rulings[pl.rulingId];
      if (!r) throw new FoldError(seq, `OUTCOME_BEFORE_RULING: outcome for ruling ${pl.rulingId}, which is not in the log before it`);
      if (!(r.recordedSeq < seq)) throw new FoldError(seq, `OUTCOME_BEFORE_RULING: ruling ${pl.rulingId} was recorded at seq ${r.recordedSeq}, not before this outcome`);
      const v = state.verdicts[pl.rulingId];
      if (!v) throw new FoldError(seq, `OUTCOME_BEFORE_RULING: outcome for ruling ${pl.rulingId} before its verdict`);
      if (r.itemId !== pl.itemId) throw new FoldError(seq, `ruling ${pl.rulingId} is not on item ${pl.itemId}`);
      if (pl.seatId !== valid.actor_id) throw new FoldError(seq, `outcome observed by ${pl.seatId} but written by ${valid.actor_id}`);
      // No content part: `validateEvent` refused one above (`CONTENT_NOT_ALLOWED`; the vocabulary says `none`).
      if (valid.idempotency_key !== idem.outcome(pl.rulingId, pl.outcome, pl.basis)) throw new FoldError(seq, 'outcome key does not name its ruling, outcome and basis');
      // Spec 3.1: a voided ruling takes only a reply read on its thread.
      if (r.voided && (pl.outcome === OUTCOME_NO_REPLY || pl.basis !== 'thread')) throw new FoldError(seq, `RULING_VOIDED: ruling ${pl.rulingId} is voided`);
      if (pl.patternKey !== v.patternKey) throw new FoldError(seq, `outcome patternKey is not its verdict's (${pl.rulingId})`);
      const obs: Observation = { outcome: pl.outcome, basis: pl.basis, actions: [...pl.outcomeActions], observedAt: pl.observedAt, seq };
      const k = state.silentChecks[pl.rulingId];
      const observedMicros = tsMicros(pl.observedAt);
      const eventMicros = tsMicros(valid.at);
      // L1: the edge's time is never ahead of the event's own time (the plane's clock) by more than the slack.
      if (observedMicros > eventMicros + OUTCOME_FUTURE_SLACK_MS * 1000) {
        throw new FoldError(seq, `OUTCOME_IN_FUTURE: observedAt ${pl.observedAt} is after the event's time ${valid.at}`);
      }
      // L1 (I4, by time): nothing is observed before its ruling was recorded. The fold has that
      // time for a silent ruling (its draw is in the ruling's own transaction). A ruling row has
      // no time, and gaining one would change every earlier fold: for a shown ruling the door
      // and the verifier check it from the events (`outcomeRefusal`).
      if (k && !(observedMicros > tsMicros(k.drawnAt))) {
        throw new FoldError(seq, `OUTCOME_BEFORE_RULING: observedAt ${pl.observedAt} is not after silent ruling ${pl.rulingId} was recorded (${k.drawnAt})`);
      }
      // F13: "no reply" exists only at or after the due date. The fold knows a silent check's due date.
      if (k && pl.outcome === OUTCOME_NO_REPLY && observedMicros < tsMicros(k.dueAt)) {
        throw new FoldError(seq, `OUTCOME_BEFORE_DUE: no-reply for silent check ${pl.rulingId} before its due date`);
      }
      // O7 (12/5): and the LEDGER's clock is at or past the due time too. `observedAt` is the edge's clock, which may run up
      // to the slack ahead: a `no-reply` could be posted 5 minutes before it was due.
      if (k && pl.outcome === OUTCOME_NO_REPLY && eventMicros < tsMicros(k.dueAt)) {
        throw new FoldError(seq, `OUTCOME_BEFORE_DUE: no-reply for silent check ${pl.rulingId} written before its due date (${k.dueAt})`);
      }
      const prev = state.outcomes[pl.rulingId];
      const tag = `${pl.outcome}:${pl.basis}`;
      if (prev?.seen.includes(tag)) throw new FoldError(seq, `outcome ${tag} for ruling ${pl.rulingId} is already recorded`);
      const confirming = isConfirming(obs);
      // What this observation would score against the ruling's own action: `open` when it is not confirmed or matches no action.
      const result = silentResult(actionOf(r.decisionType), obs);
      // L2 (changed 12/3 after review): a `no-reply` read from the list is not confirmed (`isConfirming`), so `result` is
      // `open` for it whether or not the list showed a reply before: it settles nothing. A `no-reply` read on the thread
      // IS the thread read that settles it, also after a `replied` seen in the list. No separate guard is needed here.
      // M1: at the 30-day point an open check is "not observed" and the ruling is revealed, so what the person does after it is not blind.
      const late = k !== undefined && eventMicros >= tsMicros(k.drawnAt) + NOT_OBSERVED_DAYS * DAY_MICROS;
      const h = state.holds[pl.itemId];
      const heldAfterDraw = k !== undefined && h !== undefined && h.raisedSeq > k.drawnSeq;
      // L6: the one observation every count reads. For a silent ruling it is the one its check is scored on, or there is none.
      const scores = result !== 'open' && !r.voided && !late && !heldAfterDraw && (k === undefined || k.result === 'open');
      // D3 (the founder, 12/5): a check scored a MATCH on a `no-reply` (the ruling said not to reply, and by the due date
      // nobody had) is turned into a MISMATCH by a reply read on the thread inside the 30 days, exactly as the opposite case
      // works: the person did reply. It is scored on the reply from here on and gets a one-tap card like any mismatch.
      // Never for a voided ruling (the reply was written with the next message in view), an item held since the draw, or at
      // or past the 30-day point; and once only (a mismatch is not flipped back).
      const flips = k !== undefined && k.result === 'match' && k.outcome === OUTCOME_NO_REPLY && pl.outcome === OUTCOME_REPLIED && pl.basis === 'thread'
        && result === 'mismatch' && !r.voided && !late && !heldAfterDraw;
      const scored = scores || flips ? obs : null;
      const row: OutcomeRow = prev
        ? {
          ...prev, latest: obs, confirmed: prev.confirmed || confirming, scored: flips ? obs : prev.scored ?? scored,
          draftClass: prev.draftClass ?? pl.draftClass ?? null, distancePct: prev.draftClass !== null ? prev.distancePct : pl.distancePct ?? null,
          classSeq: prev.draftClass !== null ? prev.classSeq : pl.draftClass !== undefined ? seq : null,
          count: prev.count + 1, seen: [...prev.seen, tag].sort(), lastSeq: seq,
        }
        : {
          rulingId: pl.rulingId, itemId: pl.itemId, first: obs, latest: obs, confirmed: confirming, scored,
          draftClass: pl.draftClass ?? null, distancePct: pl.distancePct ?? null, classSeq: pl.draftClass !== undefined ? seq : null, count: 1, seen: [tag], lastSeq: seq,
        };
      let silentChecks = state.silentChecks;
      if (k && k.result === 'open') {
        // Left out, never scored: held after the draw (at a confirmed outcome, as before); voided (M2); late (M1).
        const leftOut: LeftOutReason | null = heldAfterDraw && confirming ? 'held' : r.voided ? 'voided' : late ? 'late-outcome' : null;
        if (leftOut !== null) silentChecks = put(silentChecks, pl.rulingId, { ...k, result: 'left-out', leftOut, outcome: pl.outcome, scoredSeq: seq, lastSeq: seq });
        // Scored once: on the first confirmed scorable outcome, against the ruling's own action.
        else if (scores) silentChecks = put(silentChecks, pl.rulingId, { ...k, result, outcome: pl.outcome, scoredSeq: seq, lastSeq: seq });
      } else if (k && flips) {
        silentChecks = put(silentChecks, pl.rulingId, { ...k, result: 'mismatch', outcome: pl.outcome, flipped: true, scoredSeq: seq, lastSeq: seq });
      }
      return { ...state, silentChecks, outcomes: put(state.outcomes, pl.rulingId, row) };
    }
    case 'adapt.started':
    case 'adapt.stopped': {
      // Vocabulary version 3 (12/5): the ledger says in the log when adaptation is turned on and off, so check 10 can follow
      // the switch both ways. No fold row: the verifier's walk reads the events in order; here only the key is checked.
      const pl = valid.payload as { n: number };
      if (valid.idempotency_key !== idem.adaptSwitch(pl.n)) throw new FoldError(seq, `${valid.type} key does not name switch ${pl.n}`);
      // An odd switch turns it on, an even one off: 1 started, 2 stopped, 3 started.
      if ((pl.n % 2 === 1) !== (valid.type === 'adapt.started')) throw new FoldError(seq, `${valid.type} cannot be switch ${pl.n}: odd switches start, even ones stop`);
      return state;
    }
    case 'receipt.issued': {
      // Vocabulary version 4 (12/5): the receipt a seat's write ends with. The row is keyed by the event's own hash, which is
      // what the seat holds; `seq` is where it stands. The key names the seat and the request, never a sequence number.
      const pl = valid.payload as PayloadOf<'receipt.issued'>;
      if (valid.idempotency_key !== idem.receiptIssued(pl.seatId, pl.post)) throw new FoldError(seq, 'receipt key does not name its seat and its post');
      // A receipt is given to a seat the log itself created (`touchedKeys` names the seat's row by the payload's `seatId`).
      if (!Object.hasOwn(state.seats, pl.seatId)) throw new FoldError(seq, `receipt for seat ${pl.seatId}, which the log never created`);
      const table = receiptsOf(state);
      if (Object.hasOwn(table, ev.hash)) throw new FoldError(seq, 'this receipt is already in the log');
      // What the seat presented and this log does not hold: a receipt the log DOES hold is not unknown (`touchedKeys` names it).
      if (pl.unknownAfter !== undefined && Object.hasOwn(table, pl.unknownAfter)) throw new FoldError(seq, 'unknownAfter names a receipt this log holds');
      // The newest epoch that has opened, open or not (`NEWEST_EPOCH_EVENTS`): the receipt stands at or after its opening.
      const newest = latestEpochOf(state.epochs);
      return { ...state, receipts: put(table as Record<string, ReceiptRow>, ev.hash, {
        receipt: ev.hash, seatId: pl.seatId, seq, epoch: newest === null ? 0 : newest.epoch,
        ...(pl.unknownAfter !== undefined ? { unknownAfter: pl.unknownAfter } : {}), lastSeq: seq,
      }) };
    }
    case 'log.restored': {
      // Vocabulary version 4 (12/5): the ledger says its log was restored from a backup. Recorded, with where it stands; no
      // rule reads it yet. Restores are numbered from 1 with no gap (`viewOf` loads the one before for this event).
      const pl = valid.payload as PayloadOf<'log.restored'>;
      if (valid.idempotency_key !== idem.logRestored(pl.n)) throw new FoldError(seq, `log.restored key does not name restore ${pl.n}`);
      const table: Record<string, RestoreRow> = state.restores !== null && typeof state.restores === 'object' ? state.restores : {};
      if (Object.hasOwn(table, String(pl.n))) throw new FoldError(seq, `restore ${pl.n} is already recorded`);
      if (pl.n > 1 && !Object.hasOwn(table, String(pl.n - 1))) throw new FoldError(seq, `restore ${pl.n} recorded before restore ${pl.n - 1}`);
      return { ...state, restores: put(table, String(pl.n), { n: pl.n, seq, lastSeq: seq }) };
    }
    case 'key.shredded': {
      // Vocabulary version 9 (per-party keys P4): a party's key was destroyed. It changes no row: which items were sealed
      // under the key is sealed itself, and the log never says it. What the fold holds the ledger to: the key of the event
      // names the key destroyed; the person's erase carries the act and the assertion; and the ledger writes one of its own
      // only in a log that was put back from a backup (`viewOf` loads a restore's row for this event), with neither hash.
      const pl = valid.payload as PayloadOf<'key.shredded'>;
      if (valid.idempotency_key !== idem.keyShredded(pl.keyId)) throw new FoldError(seq, 'key.shredded key does not name its key');
      if (valid.actor_kind === 'person') {
        if (pl.actHash === null) throw new FoldError(seq, 'an erase by the person carries the act it was approved with');
      } else {
        if (pl.actHash !== null) throw new FoldError(seq, 'an erase applied again by the ledger carries no act');
        const restores = state.restores !== null && typeof state.restores === 'object' ? state.restores : {};
        if (Object.keys(restores).length === 0) throw new FoldError(seq, 'the ledger applies an erase again only after a log.restored');
      }
      return state;
    }
    case 'killswitch.on':
    case 'killswitch.off': {
      // Vocabulary version 6 (GAP-193(e)). One row per scope; its switches are counted from 1 with no gap, odd ones turn it
      // on and even ones off, and the key names the switch. So an `on` while on, or an `off` while off, is refused.
      const pl = valid.payload as PayloadOf<'killswitch.on'> | PayloadOf<'killswitch.off'>;
      if (valid.idempotency_key !== idem.killSwitch(pl.scope, pl.n)) throw new FoldError(seq, `${valid.type} key does not name switch ${pl.n} of ${pl.scope}`);
      const turnsOn = valid.type === 'killswitch.on';
      if ((pl.n % 2 === 1) !== turnsOn) throw new FoldError(seq, `${valid.type} cannot be switch ${pl.n}: odd switches turn it on, even ones off`);
      const table = killSwitchesOf(state);
      const prev = Object.hasOwn(table, pl.scope) ? table[pl.scope] : undefined;
      if ((prev?.n ?? 0) !== pl.n - 1) throw new FoldError(seq, `${valid.type} is switch ${pl.n} of ${pl.scope}, which is at ${prev?.n ?? 0}`);
      const row: KillSwitchRow = turnsOn
        ? { scope: pl.scope, on: true, n: pl.n, onSeq: seq, offSeq: prev?.offSeq ?? null, lastSeq: seq }
        : { scope: pl.scope, on: false, n: pl.n, onSeq: prev!.onSeq, offSeq: seq, lastSeq: seq };
      return { ...state, killSwitches: put(table as Record<string, KillSwitchRow>, pl.scope, row) };
    }
    default:
      // validateEvent already refused reserved and unknown types; this is unreachable.
      throw new FoldError(seq, `no reducer for ${valid.type}`);
  }
}

/**
 * Fold a person's events in `seq` order into the full state. Runs in linear time: the
 * reducers copy a whole table per event, so folding many events by repeated applyEvent
 * would be quadratic. Here each table is updated in place on a state only this function
 * holds. Any refusal (a FoldError, or an event the vocabulary refuses) is reported as a
 * FoldError at the event's `seq`.
 */
export function foldAll(events: readonly ChainedEvent[]): FoldState {
  const state = emptyState();
  let prev: ChainedEvent | null = null;
  // A7: the time rule holds from the log's first `epoch.opened` (that event included); see `EVENT_TIME_SLACK_MS`.
  let ordered = false;
  for (const ev of events) {
    // V3, V4 (12/4): an event's place in the log. Times never go back, and nothing stands between a close and the next opening.
    const order = eventOrderProblem(prev, ev);
    if (ev.type === 'epoch.opened') ordered = true;
    if (order === 'time-goes-back' && ordered) throw new FoldError(ev.seq, `the event's time ${ev.at} is before the time of the event before it (${prev!.at})`);
    if (order === 'epoch-open-not-adjacent') throw new FoldError(ev.seq, 'an epoch closed just before this event, and this is not the opening of the next epoch');
    prev = ev;
    let next: FoldState;
    try {
      next = applyEvent(viewOf(state, ev), ev);
    } catch (e) {
      if (e instanceof FoldError) throw e;
      throw new FoldError(ev.seq, (e as Error).message);
    }
    for (const fold of FOLD_NAMES) Object.assign(state[fold], next[fold]);
  }
  return state;
}

/**
 * The ids, per fold, whose rows one event can read or change: named by its payload, and
 * (12/4, V11) the seat that wrote it when a seat did: `actor`, the event's `actor_kind` and
 * `actor_id`. A caller that folds a seat's event without its actor leaves the seat's row out,
 * and the reducer then refuses the event (fail closed).
 */
export function touchedKeys(
  payload: Record<string, unknown>, actor?: { readonly actor_kind?: unknown; readonly actor_id?: unknown },
): Record<(typeof FOLD_NAMES)[number], string[]> {
  const one = (k: string) => (typeof payload[k] === 'string' ? [payload[k] as string] : []);
  const writer = actor?.actor_kind === 'seat' && typeof actor.actor_id === 'string' ? [actor.actor_id] : [];
  return {
    seats: [...new Set([...one('seatId'), ...writer])],
    decisionTypes: one('decisionType'),
    items: one('itemId'),
    rulings: one('rulingId'),
    verdicts: one('rulingId'),
    holds: one('itemId'),
    cards: one('cardId'),
    checks: one('rulingId'),
    outcomes: one('rulingId'),
    silentChecks: one('rulingId'),
    epochs: writer.length > 0 ? [...new Set([...epochKeys(payload), FIRST_EPOCH_KEY])] : epochKeys(payload),
    replays: replayKeys(payload),
    // The receipt an `item.observed` says it was sent after, and the one a `receipt.issued` says the log does not hold. (A
    // `receipt.issued` does not name its own row: that is keyed by its hash.)
    receipts: [...one('after'), ...one('unknownAfter')],
    // A `log.restored` reads the restore before it; its payload is `{ n }`, like a switch of adaptation, so `viewOf` names the rows by the event's type.
    restores: [],
    // Vocabulary version 6: a switch names its scope. (No other payload has a `scope`.) A `ruling.recorded` reads every
    // scope's row too: `viewOf` adds them (`KILL_SWITCH_EVENTS`).
    killSwitches: one('scope'),
  };
}

/** A `replay.run` names its group's row: the only payload with a `runId`, a `channel`, a `kind` and a `tupleHash`. */
function replayKeys(payload: Record<string, unknown>): string[] {
  const { runId, channel, kind, tupleHash } = payload;
  return typeof runId === 'string' && typeof channel === 'string' && typeof kind === 'string' && typeof tupleHash === 'string' ? [replayKey(channel, kind, tupleHash)] : [];
}

/**
 * A draw reads its own epoch (and names the one before it, as it always did). An epoch's
 * opening and its close read EVERY earlier epoch (L5: no seed hash and no seed is used
 * twice), so they name all of them, newest first. Those are the two payloads with `seedHash`
 * or `seed`. One a week per person: a few hundred keys after years, and never more than
 * `EPOCHS_MAX` (12/4, V13: it was the schema's old ceiling of a million, and a file with
 * thousands of epochs cost quadratic time).
 */
function epochKeys(payload: Record<string, unknown>): string[] {
  const n = payload['epoch'];
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return [];
  if (typeof payload['seedHash'] !== 'string' && typeof payload['seed'] !== 'string') return [String(n), String(n - 1)];
  const out: string[] = [];
  for (let i = Math.min(n, EPOCHS_MAX); i >= 1; i--) out.push(String(i));
  return out;
}

/**
 * The events whose reducer reads the NEWEST epoch's row (12/5): `ruling.recorded` writes the
 * open epoch on its row, and `receipt.issued` (vocabulary version 4) the newest epoch's
 * number on its own, open or not. Whoever loads rows for one adds that row (core's `viewOf`;
 * the ledger, from its table: the epoch with the highest number).
 */
export const NEWEST_EPOCH_EVENTS: readonly string[] = ['ruling.recorded', 'receipt.issued'];

/**
 * The events whose reducer asks whether the log is WITNESSED (the edge as witness, 12/5):
 * `ruling.recorded` writes `unanchored` on its row from the log's first receipt on. Its
 * payload names no receipt, so whoever loads rows for one adds, WHEN THE LOG HOLDS A RECEIPT:
 * any one receipt row (`hasReceipt` asks only whether there is one), and the row of the epoch
 * BEFORE the newest (`seedAnchored` reads which opening committed the newest epoch's seed).
 * Core's `viewOf` does; a ledger does the same from its tables. A ledger that leaves the
 * receipt row out folds a row the verifier does not (check 2 fails), and the fold still
 * refuses the draw of a ruling whose row says `unanchored`.
 */
export const WITNESS_EVENTS: readonly string[] = ['ruling.recorded'];

/**
 * The events whose reducer asks whether a KILL SWITCH covers their channel (GAP-193(e)): `ruling.recorded` writes
 * `killSwitch` on its row. Whoever loads rows for one adds every scope's kill-switch row (`KILL_SWITCH_SCOPES`): at most
 * four, and none at all in a log that never had a switch. Core's `viewOf` does; a ledger does the same from its table.
 * Vocabulary version 8: `card.closed` too (its reducer refuses a close while a switch covers the item's channel).
 */
export const KILL_SWITCH_EVENTS: readonly string[] = ['ruling.recorded', 'card.closed'];

/**
 * The events whose reducer asks whether the log was ever RESTORED (vocabulary version 9): the ledger may write a
 * `key.shredded` of its own only then. Whoever loads rows for one adds the first restore's row (`FIRST_RESTORE_KEY`:
 * restores are numbered from 1 with no gap). Core's `viewOf` does; a ledger does the same from its table.
 */
export const KEY_SHRED_EVENTS: readonly string[] = ['key.shredded'];
export const FIRST_RESTORE_KEY = '1';

/** The epoch with the highest number among the rows given, or null. */
export function latestEpochOf(epochs: Readonly<Record<string, EpochRow>>): EpochRow | null {
  let best: EpochRow | null = null;
  for (const e of Object.values(epochs)) if (e !== null && typeof e === 'object' && typeof e.epoch === 'number' && (best === null || e.epoch > best.epoch)) best = e;
  return best;
}

/**
 * The checks an `epoch.abandoned` leaves out: every silent check drawn in that epoch that is
 * not left out already, by ruling id, sorted. The one event whose rows its payload cannot
 * name: whoever loads rows for it (core's `viewOf`; the ledger, from its tables) adds these
 * ids to `silentChecks` and `outcomes`.
 */
export function abandonedCheckIds(silentChecks: Readonly<Record<string, SilentCheckRow>>, epoch: number): string[] {
  return Object.values(silentChecks).filter((k) => k.epoch === epoch && k.result !== 'left-out').map((k) => k.rulingId).sort();
}

/**
 * The rows one event can touch, as a small state, so applyEvent copies only those:
 * `touchedKeys` of its payload, and for an `epoch.abandoned` the checks of its epoch
 * (`abandonedCheckIds`) with their outcome rows. `foldAll` and the verifier's walk use it.
 */
export function viewOf(state: FoldState, ev: Pick<ChainedEvent, 'type' | 'payload'> & Partial<Pick<ChainedEvent, 'actor_kind' | 'actor_id'>>): FoldState {
  const keys = touchedKeys(ev.payload, ev);
  // 12/5 (G1, G2): a ruling's row says which epoch was open when it was recorded. Its payload cannot name that epoch.
  if (NEWEST_EPOCH_EVENTS.includes(ev.type)) {
    const newest = latestEpochOf(state.epochs);
    if (newest !== null) keys.epochs = [...new Set([...keys.epochs, String(newest.epoch)])];
  }
  // The edge as witness (12/5): from the log's first receipt on, a ruling's reducer reads that there is one, and the epoch before the newest.
  if (WITNESS_EVENTS.includes(ev.type)) {
    const table = receiptsOf(state);
    let any: string | undefined;
    for (const k in table) if (Object.hasOwn(table, k)) { any = k; break; }
    if (any !== undefined) {
      keys.receipts = [...keys.receipts, any];
      const newest = latestEpochOf(state.epochs);
      if (newest !== null && newest.epoch > 1) keys.epochs = [...new Set([...keys.epochs, String(newest.epoch - 1)])];
    }
  }
  if (KILL_SWITCH_EVENTS.includes(ev.type)) keys.killSwitches = [...new Set([...keys.killSwitches, ...KILL_SWITCH_SCOPES])];
  if (ev.type === 'log.restored' && typeof ev.payload['n'] === 'number') keys.restores = [String(ev.payload['n']), String(ev.payload['n'] - 1)];
  // Vocabulary version 9: whether the log was ever restored (its first restore's row answers).
  if (KEY_SHRED_EVENTS.includes(ev.type)) keys.restores = [FIRST_RESTORE_KEY];
  if (ev.type === 'epoch.abandoned' && typeof ev.payload['epoch'] === 'number') {
    const ids = abandonedCheckIds(state.silentChecks, ev.payload['epoch']);
    keys.silentChecks = [...keys.silentChecks, ...ids];
    keys.outcomes = [...keys.outcomes, ...ids];
  }
  const view = emptyState();
  for (const fold of FOLD_NAMES) {
    const table = state[fold] as Record<string, unknown>;
    for (const k of keys[fold]) if (Object.hasOwn(table, k)) (view[fold] as Record<string, unknown>)[k] = table[k];
  }
  return view;
}
