import type { PayloadOf } from '../events.ts';
import { validateEvent, type ChainedEvent } from '../record.ts';
import { rulingId, type ItemId } from '../ids.ts';
import type { Hex256 } from '../hash.ts';

const rulingIdOf = (pl: PayloadOf<'ruling.recorded'>) =>
  rulingId(pl.itemId as ItemId, pl.observation, pl.contentHash as Hex256, pl.tupleHash as Hex256);

/**
 * Fold reducers: pure `(state, event) => state` for the folds (seat, decision type,
 * item, ruling, verdict, and hold from T2). The plane writes these rows in the same
 * transaction as the event; the verifier recomputes them from an export with this same
 * code (check 2).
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

/** An item held by a seat (T2). Open until a person releases it (`hold.released`, T3). */
export interface HoldRow {
  holdId: string;
  itemId: string;
  reason: string;
  raisedBy: string;
  open: true;
  raisedSeq: number;
  lastSeq: number;
}

export interface FoldState {
  seats: Record<string, SeatRow>;
  decisionTypes: Record<string, DecisionTypeRow>;
  items: Record<string, ItemRow>;
  rulings: Record<string, RulingRow>;
  verdicts: Record<string, VerdictRow>;
  /** Keyed by item id: at most one hold per item. */
  holds: Record<string, HoldRow>;
}

export const FOLD_NAMES = ['seats', 'decisionTypes', 'items', 'rulings', 'verdicts', 'holds'] as const;

export function emptyState(): FoldState {
  return { seats: {}, decisionTypes: {}, items: {}, rulings: {}, verdicts: {}, holds: {} };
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

/** Apply one event. Validates it against the vocabulary first; refuses reserved types. */
export function applyEvent(state: FoldState, ev: ChainedEvent): FoldState {
  const valid = validateEvent(ev);
  const seq = ev.seq;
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
      if (state.holds[pl.itemId]) throw new FoldError(seq, `item ${pl.itemId} is already held`);
      if (pl.raisedBy !== valid.actor_id) throw new FoldError(seq, `hold raised by ${pl.raisedBy} but written by ${valid.actor_id}`);
      return { ...state, holds: put(state.holds, pl.itemId, {
        holdId: pl.holdId, itemId: pl.itemId, reason: pl.reason, raisedBy: pl.raisedBy, open: true, raisedSeq: seq, lastSeq: seq,
      }) };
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

/** The rows one event can touch, as a small state, so applyEvent copies only those. */
function viewOf(state: FoldState, ev: ChainedEvent): FoldState {
  const p = ev.payload;
  const pick = <T>(table: Record<string, T>, key: unknown): Record<string, T> =>
    typeof key === 'string' && Object.hasOwn(table, key) ? { [key]: table[key]! } : {};
  return {
    seats: pick(state.seats, p['seatId']),
    decisionTypes: pick(state.decisionTypes, p['decisionType']),
    items: pick(state.items, p['itemId']),
    rulings: pick(state.rulings, p['rulingId']),
    verdicts: pick(state.verdicts, p['rulingId']),
    holds: pick(state.holds, p['itemId']),
  };
}
