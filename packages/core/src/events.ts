import { z } from 'zod';
import { CHANNELS } from './ids.ts';
import { p } from './payload.ts';
import {
  Answer, CARD_UPDATE_REASONS, CHECK_OUTCOMES, EDGE_CHECK_CODES, HOLD_REASONS, REREAD_PICKS, VERDICTS, VERDICT_REASONS,
} from './wire.ts';

/**
 * The closed event vocabulary, version 1 (design, "Event vocabulary and plane schema",
 * plus the Drafts group of unit 13). An event type not listed here is refused. A listed
 * type whose milestone has not come is `reserved`: it is part of the vocabulary (so
 * adding its payload later is not a version bump) but appending one is refused until
 * its payload is defined.
 */
export const VOCABULARY_VERSION = 1;

export type ActorKind = 'person' | 'seat' | 'plane';

export interface EventSpec {
  readonly group: string;
  /** Who may write it. */
  readonly actors: readonly ActorKind[];
  /** The payload schema, or null while the type is reserved. */
  readonly payload: z.ZodType | null;
  /** Whether the event carries a content part (encrypted spans, reasons, drafts). */
  readonly content: 'none' | 'optional' | 'required';
}

const SCOPES = ['items:write', 'rulings:write', 'holds:write', 'outcomes:write', 'executions:write', 'rules:read'] as const;
export const SeatScope = z.enum(SCOPES);
export type SeatScope = z.infer<typeof SeatScope>;
export const SEAT_SCOPES = SCOPES;

const BASIS_KINDS = ['quote', 'rule', 'precedent'] as const;

const payloads = {
  'seat.created': z.strictObject({
    seatId: p.uuid(),
    scopes: z.array(SeatScope).min(1).max(SCOPES.length),
    expiresAt: p.timestamp(),
  }),
  'seat.revoked': z.strictObject({
    seatId: p.uuid(),
    reason: z.enum(['person', 'expired', 'person-deleted', 'replaced']),
  }),
  'type.created': z.strictObject({
    decisionType: p.decisionType(),
    state: z.literal('shadow'),
  }),
  'item.observed': z.strictObject({
    itemId: p.uuid(),
    channel: z.enum(CHANNELS),
    kind: p.segment(),
    contentHash: p.hex256(),
    receivedAt: p.timestamp(),
    firstOfKind: z.boolean(),
    personWritten: z.boolean(),
    triggerHitCount: z.int().nonnegative(),
    spanCount: z.int().nonnegative(),
    seatId: p.uuid(),
    /** The registered pack manifest the item was read under (T2). */
    manifestHash: p.hex256(),
  }),
  'item.duplicate': z.strictObject({
    itemId: p.uuid(),
    seatId: p.uuid(),
    contentHash: p.hex256(),
  }),
  'ruling.recorded': z.strictObject({
    rulingId: p.hex256(),
    itemId: p.uuid(),
    observation: z.int().min(1),
    decisionType: p.decisionType(),
    answer: Answer,
    basisKind: z.enum(BASIS_KINDS).nullable(),
    confidence: z.number().min(0).max(1),
    contentHash: p.hex256(),
    tupleHash: p.hex256(),
    edgeChecks: z.array(z.enum(EDGE_CHECK_CODES)).max(EDGE_CHECK_CODES.length),
    hasDraft: z.boolean(),
    seatId: p.uuid(),
  }),
  'ruling.voided': z.strictObject({
    rulingId: p.hex256(),
    reason: z.enum(['content-changed']),
    replacedContentHash: p.hex256(),
  }),
  /**
   * A seat holds an item (T2): the extractor found an instruction, or a code check fired.
   * The instruction span is content (encrypted); the payload holds ids and the reason only.
   * Only a person releases a hold (`hold.released`, T3).
   */
  'hold.raised': z.strictObject({
    holdId: p.uuid(),
    itemId: p.uuid(),
    reason: z.enum(HOLD_REASONS),
    /** The seat that raised it; equal to the event's actor id. */
    raisedBy: p.uuid(),
  }),
  'verdict.issued': z.strictObject({
    rulingId: p.hex256(),
    verdict: z.enum(VERDICTS),
    reason: z.enum(VERDICT_REASONS),
    showsRuling: z.boolean(),
  }),
  /**
   * T3 (D5): a person releases a hold, in two steps, the second a passkey touch bound to
   * this act. The payload holds the act's hash (core `actHash`) and the hash of the
   * assertion that approved it; the assertion itself is not content and is not kept.
   */
  'hold.released': z.strictObject({
    holdId: p.uuid(),
    itemId: p.uuid(),
    actHash: p.hex256(),
    assertionHash: p.hex256(),
  }),
  /** T3: the plane opens a card for a `card` or `held` verdict, or for a hold (P2.9). */
  'card.opened': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    /** The card's number on its item: a closed card's item gets card n + 1 when a new ruling or hold arrives. */
    n: z.int().min(1),
    kind: p.segment(),
    rulingId: p.hex256().nullable(),
    held: z.boolean(),
    holdId: p.uuid().nullable(),
    dueAt: p.timestamp(),
  }),
  /** T3: the same item arrives again while its card is open: the card is updated in place. */
  'card.updated': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256().nullable(),
    held: z.boolean(),
    holdId: p.uuid().nullable(),
    reason: z.enum(CARD_UPDATE_REASONS),
  }),
  /**
   * T3: the person acted and marked the card done. `action` is the answer they acted on
   * (from the kind's answer set), `answerAction` the kind's action it means, and
   * `proposed` whether that was the ruling's action (null when the card has no scored
   * ruling). A note, if any, is content.
   */
  'card.acted': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    /** The card's ruling when it was marked (null for a card with none). */
    rulingId: p.hex256().nullable(),
    action: p.segment(),
    answerAction: p.segment().nullable(),
    proposed: z.boolean().nullable(),
  }),
  /** T3: Later. The first defers to a day no later than the due date; a second parks the card. */
  'card.deferred': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    until: p.timestamp().nullable(),
    parks: z.boolean(),
  }),
  /** T3: No. Final; never asked again. */
  'card.declined': z.strictObject({ cardId: p.uuid(), itemId: p.uuid() }),
  /**
   * T3 (D3): silence past the due date. An act reads as no and never runs; a blind check
   * still unanswered is dropped (`checkDropped`), never read as agreement.
   */
  'card.expired': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256().nullable(),
    checkDropped: z.boolean(),
  }),
  /**
   * T3: a blind answer (I4: a person only). `outcome` is recomputed by the fold from the
   * ruling and `answerAction`; a payload that disagrees is refused.
   */
  'check.answered': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256(),
    answer: p.segment(),
    answerAction: p.segment().nullable(),
    outcome: z.enum(CHECK_OUTCOMES),
  }),
  /** T3 (R3): the four-way re-read of a mismatch, made with the ruling in view. */
  'check.reread': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256(),
    pick: z.enum(REREAD_PICKS),
  }),
  /** T3 (R3): a mismatch the re-read did not mark `label-wrong` is a miss, confirmed. */
  'miss.confirmed': z.strictObject({
    rulingId: p.hex256(),
    cardId: p.uuid(),
    itemId: p.uuid(),
    decisionType: p.decisionType(),
  }),
} as const;

function reserved(group: string, actors: readonly ActorKind[], content: EventSpec['content'] = 'none'): EventSpec {
  return { group, actors, payload: null, content };
}

export const EVENTS = {
  // Items
  'item.observed': { group: 'items', actors: ['seat'], payload: payloads['item.observed'], content: 'required' },
  'item.duplicate': { group: 'items', actors: ['seat'], payload: payloads['item.duplicate'], content: 'none' },
  'outcome.observed': reserved('items', ['seat'], 'optional'),
  // Holds
  'hold.raised': { group: 'holds', actors: ['seat'], payload: payloads['hold.raised'], content: 'required' },
  'hold.released': { group: 'holds', actors: ['person'], payload: payloads['hold.released'], content: 'none' },
  // Rulings
  'ruling.recorded': { group: 'rulings', actors: ['seat'], payload: payloads['ruling.recorded'], content: 'required' },
  'ruling.voided': { group: 'rulings', actors: ['plane'], payload: payloads['ruling.voided'], content: 'none' },
  'verdict.issued': { group: 'rulings', actors: ['plane'], payload: payloads['verdict.issued'], content: 'none' },
  // Cards
  'card.opened': { group: 'cards', actors: ['plane'], payload: payloads['card.opened'], content: 'none' },
  'card.updated': { group: 'cards', actors: ['plane'], payload: payloads['card.updated'], content: 'none' },
  'card.acted': { group: 'cards', actors: ['person'], payload: payloads['card.acted'], content: 'optional' },
  'card.deferred': { group: 'cards', actors: ['person'], payload: payloads['card.deferred'], content: 'none' },
  'card.declined': { group: 'cards', actors: ['person'], payload: payloads['card.declined'], content: 'none' },
  'card.expired': { group: 'cards', actors: ['plane'], payload: payloads['card.expired'], content: 'none' },
  // Checks
  'check.drawn': reserved('checks', ['plane']),
  'check.answered': { group: 'checks', actors: ['person'], payload: payloads['check.answered'], content: 'none' },
  'check.reread': { group: 'checks', actors: ['person'], payload: payloads['check.reread'], content: 'none' },
  'miss.confirmed': { group: 'checks', actors: ['plane', 'person'], payload: payloads['miss.confirmed'], content: 'none' },
  'miss.reported': reserved('checks', ['person']),
  // Decision types
  'type.created': { group: 'types', actors: ['plane'], payload: payloads['type.created'], content: 'none' },
  'type.graduated': reserved('types', ['person']),
  'type.stretch_started': reserved('types', ['plane']),
  'type.stretch_ended': reserved('types', ['plane']),
  'type.returned': reserved('types', ['plane']),
  'type.reset': reserved('types', ['plane', 'person']),
  'type.reproving': reserved('types', ['plane']),
  // Rules
  'rule.proposed': reserved('rules', ['seat', 'plane'], 'required'),
  'rule.accepted': reserved('rules', ['person']),
  'rule.superseded': reserved('rules', ['person']),
  'rule.withdrawn': reserved('rules', ['person']),
  // Precedents
  'precedent.candidate': reserved('precedents', ['plane'], 'required'),
  'precedent.confirmed': reserved('precedents', ['person']),
  'precedent.changed': reserved('precedents', ['person'], 'optional'),
  'precedent.retired': reserved('precedents', ['person', 'plane']),
  // Planted
  'planted.injected': reserved('planted', ['plane']),
  'planted.result': reserved('planted', ['plane']),
  // Execution
  'execution.reported': reserved('execution', ['seat']),
  'execution.mismatch': reserved('execution', ['seat', 'plane']),
  // Safety
  'killswitch.on': reserved('safety', ['seat', 'person']),
  'killswitch.off': reserved('safety', ['person']),
  // Identity
  'seat.created': { group: 'identity', actors: ['plane'], payload: payloads['seat.created'], content: 'optional' },
  'seat.revoked': { group: 'identity', actors: ['plane', 'person'], payload: payloads['seat.revoked'], content: 'none' },
  'person.deleted': reserved('identity', ['person']),
  'party.merged': reserved('identity', ['plane']),
  'party.split': reserved('identity', ['person']),
  'key.shredded': reserved('identity', ['plane']),
  // Replays
  'replay.run': reserved('replays', ['seat'], 'optional'),
  // Sampler
  'epoch.opened': reserved('sampler', ['plane']),
  'epoch.closed': reserved('sampler', ['plane']),
  // Drafts (unit 13)
  'draft.redrafted': reserved('drafts', ['seat'], 'required'),
  'draft.replaced': reserved('drafts', ['seat'], 'required'),
  'draft.redraft_requested': reserved('drafts', ['person'], 'required'),
  'draft.edited': reserved('drafts', ['seat', 'plane'], 'required'),
} as const satisfies Record<string, EventSpec>;

export type EventType = keyof typeof EVENTS;
export const EVENT_TYPES = Object.keys(EVENTS) as EventType[];
export type ImplementedEventType = keyof typeof payloads;
export const IMPLEMENTED_EVENT_TYPES = Object.keys(payloads) as ImplementedEventType[];
export type PayloadOf<T extends ImplementedEventType> = z.infer<(typeof payloads)[T]>;

export function isEventType(s: string): s is EventType {
  return Object.hasOwn(EVENTS, s);
}

export function isImplemented(t: EventType): t is ImplementedEventType {
  return EVENTS[t].payload !== null;
}
