import type { PayloadOf } from '../events.ts';
import { validateEvent, type ChainedEvent } from '../record.ts';
import { rulingId, type ItemId } from '../ids.ts';
import type { Hex256 } from '../hash.ts';
import { holdKeyN } from '../idempotency.ts';
import type { CardState, CheckOutcome, RereadPick } from '../wire.ts';

const rulingIdOf = (pl: PayloadOf<'ruling.recorded'>) =>
  rulingId(pl.itemId as ItemId, pl.observation, pl.contentHash as Hex256, pl.tupleHash as Hex256);

/**
 * Fold reducers: pure `(state, event) => state` for the folds (seat, decision type,
 * item, ruling, verdict; hold from T2; card and check from T3). The plane writes these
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
  recordedSeq: number;
  lastSeq: number;
}

export interface VerdictRow {
  rulingId: string;
  verdict: string;
  reason: string;
  showsRuling: boolean;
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
  openedSeq: number;
  lastSeq: number;
}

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
}

export const FOLD_NAMES = ['seats', 'decisionTypes', 'items', 'rulings', 'verdicts', 'holds', 'cards', 'checks'] as const;

export function emptyState(): FoldState {
  return { seats: {}, decisionTypes: {}, items: {}, rulings: {}, verdicts: {}, holds: {}, cards: {}, checks: {} };
}

export class FoldError extends Error {
  readonly seq: number;
  constructor(seq: number, message: string) {
    super(`seq ${seq}: ${message}`);
    this.name = 'FoldError';
    this.seq = seq;
  }
}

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

const OPEN_STATES: readonly CardState[] = ['open', 'deferred', 'parked'];
export function cardIsOpen(c: Pick<CardRow, 'state'>): boolean {
  return OPEN_STATES.includes(c.state);
}

/** Apply one event. Validates it against the vocabulary first; refuses reserved types. */
export function applyEvent(state: FoldState, ev: ChainedEvent): FoldState {
  const valid = validateEvent(ev);
  const seq = ev.seq;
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
  const checkCardRefs = (itemId: string, rid: string | null, held: boolean, holdId: string | null) => {
    if (rid !== null) {
      const r = state.rulings[rid];
      if (!r) throw new FoldError(seq, `card names unknown ruling ${rid}`);
      if (r.itemId !== itemId) throw new FoldError(seq, `ruling ${rid} is not on item ${itemId}`);
      if (r.voided) throw new FoldError(seq, `card names voided ruling ${rid}`);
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
      if (!row) {
        return { ...state, items: put(state.items, pl.itemId, {
          itemId: pl.itemId, channel: pl.channel, kind: pl.kind, contentHash: pl.contentHash,
          receivedAt: pl.receivedAt, firstOfKind: pl.firstOfKind, personWritten: pl.personWritten,
          manifestHash: pl.manifestHash, firstSeatId: pl.seatId, observations: 1, duplicates: 0, firstSeq: seq, lastSeq: seq,
        }) };
      }
      if (row.channel !== pl.channel || row.kind !== pl.kind) {
        throw new FoldError(seq, `item ${pl.itemId} re-observed under another channel or kind`);
      }
      if (row.contentHash === pl.contentHash) throw new FoldError(seq, `item ${pl.itemId} re-observed with unchanged content`);
      return { ...state, items: put(state.items, pl.itemId, {
        ...row, contentHash: pl.contentHash, receivedAt: pl.receivedAt, manifestHash: pl.manifestHash,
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
      return { ...state, rulings: put(state.rulings, pl.rulingId, {
        rulingId: pl.rulingId, itemId: pl.itemId, observation: pl.observation, decisionType: pl.decisionType, answer: pl.answer,
        basisKind: pl.basisKind, contentHash: pl.contentHash, tupleHash: pl.tupleHash, seatId: pl.seatId,
        voided: false, recordedSeq: seq, lastSeq: seq,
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
      return { ...state, verdicts: put(state.verdicts, pl.rulingId, {
        rulingId: pl.rulingId, verdict: pl.verdict, reason: pl.reason, showsRuling: pl.showsRuling, lastSeq: seq,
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
      checkCardRefs(pl.itemId, pl.rulingId, pl.held, pl.holdId);
      if (valid.idempotency_key !== `card:${pl.itemId}:${pl.n}`) throw new FoldError(seq, `card key does not name card ${pl.n} of item ${pl.itemId}`);
      if (!(Date.parse(pl.dueAt) > Date.parse(valid.at))) throw new FoldError(seq, 'a card is due after it opens');
      return { ...state, cards: put(state.cards, pl.cardId, {
        cardId: pl.cardId, itemId: pl.itemId, n: pl.n, kind: pl.kind, rulingId: pl.rulingId, held: pl.held, holdId: pl.holdId,
        state: 'open', dueAt: pl.dueAt, deferredUntil: null, laters: 0, updates: 0, action: null, openedSeq: seq, lastSeq: seq,
      }) };
    }
    case 'card.updated': {
      const pl = valid.payload as PayloadOf<'card.updated'>;
      const c = cardOf(pl.cardId, pl.itemId);
      checkCardRefs(pl.itemId, pl.rulingId, pl.held, pl.holdId);
      return { ...state, cards: put(state.cards, pl.cardId, {
        ...c, rulingId: pl.rulingId, held: pl.held, holdId: pl.holdId, updates: c.updates + 1, lastSeq: seq,
      }) };
    }
    case 'check.answered': {
      const pl = valid.payload as PayloadOf<'check.answered'>;
      const c = cardOf(pl.cardId, pl.itemId);
      if (c.held) throw new FoldError(seq, `card ${pl.cardId} is held: release comes before an answer`);
      if (c.rulingId !== pl.rulingId) throw new FoldError(seq, `card ${pl.cardId} does not ask about ruling ${pl.rulingId}`);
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
        const k = state.checks[c.rulingId];
        // R5: a blind card is answered before it is acted on.
        if (!k) throw new FoldError(seq, `card ${pl.cardId} is marked done before its blind answer`);
        // R3 / D4: a mismatch is re-read before the card is done.
        if (k.outcome === 'mismatch' && k.pick === null) throw new FoldError(seq, `card ${pl.cardId} is marked done before its re-read`);
        const r = state.rulings[c.rulingId];
        if (!r) throw new FoldError(seq, `card ${pl.cardId} names unknown ruling ${c.rulingId}`);
        // Whether the person did what the ruler proposed: only a would-be settle proposes an action.
        if (r.answer === 'settle' && pl.answerAction !== null) proposed = pl.answerAction === actionOf(r.decisionType);
      }
      if (proposed !== pl.proposed) throw new FoldError(seq, `card ${pl.cardId}: proposed is ${String(pl.proposed)}, the ruling gives ${String(proposed)}`);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, state: 'done', action: pl.action, lastSeq: seq }) };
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
      const dropped = c.rulingId !== null && !state.checks[c.rulingId];
      if (pl.checkDropped !== dropped) throw new FoldError(seq, `card ${pl.cardId}: checkDropped must be ${String(dropped)}`);
      return { ...state, cards: put(state.cards, pl.cardId, { ...c, state: 'expired', lastSeq: seq }) };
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
  for (const ev of events) {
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

/** The ids, per fold, whose rows one event can read or change: named by its payload. */
export function touchedKeys(payload: Record<string, unknown>): Record<(typeof FOLD_NAMES)[number], string[]> {
  const one = (k: string) => (typeof payload[k] === 'string' ? [payload[k] as string] : []);
  return {
    seats: one('seatId'),
    decisionTypes: one('decisionType'),
    items: one('itemId'),
    rulings: one('rulingId'),
    verdicts: one('rulingId'),
    holds: one('itemId'),
    cards: one('cardId'),
    checks: one('rulingId'),
  };
}

/** The rows one event can touch, as a small state, so applyEvent copies only those. */
function viewOf(state: FoldState, ev: ChainedEvent): FoldState {
  const keys = touchedKeys(ev.payload);
  const view = emptyState();
  for (const fold of FOLD_NAMES) {
    const table = state[fold] as Record<string, unknown>;
    for (const k of keys[fold]) if (Object.hasOwn(table, k)) (view[fold] as Record<string, unknown>)[k] = table[k];
  }
  return view;
}
