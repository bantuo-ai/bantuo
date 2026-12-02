import { UUID } from './ids.ts';
import { HEX256, type Hex256 } from './hash.ts';
import { TIMESTAMP } from './wire.ts';
import { EVENTS, isEventType, type ActorKind, type EventType } from './events.ts';

/**
 * One event as it is chained: the fields of the `event` row that the hash covers.
 * `content_hash` is the SHA-256 of the row's ciphertext in event_content, or null when
 * the event has no content part. Chaining over the ciphertext hash (not the plaintext)
 * lets a shredded key make content unreadable while the chain still verifies (F6).
 */
export interface EventRecord {
  readonly person_id: string;
  readonly type: string;
  readonly actor_kind: ActorKind;
  readonly actor_id: string;
  readonly at: string;
  readonly idempotency_key: string;
  readonly payload: Record<string, unknown>;
  readonly content_hash: Hex256 | null;
}

/** A chained event as stored and exported: the record plus its position and hashes. */
export interface ChainedEvent extends EventRecord {
  readonly seq: number;
  readonly prev_hash: Hex256;
  readonly hash: Hex256;
}

export class EventRejected extends Error {
  readonly code: EventRejectCode;
  constructor(code: EventRejectCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'EventRejected';
    this.code = code;
  }
}

export type EventRejectCode =
  | 'UNKNOWN_EVENT_TYPE'
  | 'RESERVED_EVENT_TYPE'
  | 'ACTOR_NOT_ALLOWED'
  | 'BAD_PAYLOAD'
  | 'CONTENT_REQUIRED'
  | 'CONTENT_NOT_ALLOWED'
  | 'BAD_RECORD';

const ACTOR_ID = /^[A-Za-z0-9@._:-]{1,128}$/;
const IDEM_KEY = /^[\x21-\x7e]{1,600}$/;

/**
 * Check one record against the vocabulary before it is appended. Throws EventRejected
 * with a code; returns the record with its payload as parsed (strict: no extra fields).
 */
export function validateEvent(rec: EventRecord): EventRecord {
  if (!isEventType(rec.type)) throw new EventRejected('UNKNOWN_EVENT_TYPE', rec.type);
  const spec = EVENTS[rec.type as EventType];
  if (spec.payload === null) throw new EventRejected('RESERVED_EVENT_TYPE', `${rec.type} is reserved until its milestone defines it`);
  if (!(spec.actors as readonly string[]).includes(rec.actor_kind)) {
    throw new EventRejected('ACTOR_NOT_ALLOWED', `${rec.actor_kind} may not write ${rec.type}`);
  }
  if (!UUID.test(rec.person_id)) throw new EventRejected('BAD_RECORD', 'person_id');
  if (!ACTOR_ID.test(rec.actor_id)) throw new EventRejected('BAD_RECORD', 'actor_id');
  if (!TIMESTAMP.test(rec.at)) throw new EventRejected('BAD_RECORD', 'at');
  if (!IDEM_KEY.test(rec.idempotency_key)) throw new EventRejected('BAD_RECORD', 'idempotency_key');
  if (rec.content_hash !== null && !HEX256.test(rec.content_hash)) throw new EventRejected('BAD_RECORD', 'content_hash');
  if (spec.content === 'required' && rec.content_hash === null) throw new EventRejected('CONTENT_REQUIRED', rec.type);
  if (spec.content === 'none' && rec.content_hash !== null) throw new EventRejected('CONTENT_NOT_ALLOWED', rec.type);
  const parsed = spec.payload.safeParse(rec.payload);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => i.path.join('.') || '<payload>').join(', ');
    throw new EventRejected('BAD_PAYLOAD', `${rec.type}: ${where}`);
  }
  return { ...rec, payload: parsed.data as Record<string, unknown> };
}

/** The fields the hash covers, in the shape that is canonicalized. */
export function chainedFields(rec: EventRecord): Record<string, unknown> {
  return {
    person_id: rec.person_id,
    type: rec.type,
    actor_kind: rec.actor_kind,
    actor_id: rec.actor_id,
    at: rec.at,
    idempotency_key: rec.idempotency_key,
    payload: rec.payload,
    content_hash: rec.content_hash,
  };
}
