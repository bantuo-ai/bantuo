import { z } from 'zod';
import { DECISION_TYPE, SEGMENT, UUID } from './ids.ts';
import { HEX256 } from './hash.ts';
import { SENDER_BUCKET, TIMESTAMP } from './wire.ts';

/**
 * Building blocks for event payloads. A payload holds ids, enums, numbers, booleans,
 * hashes and timestamps only (design, "Data lifecycle and deletion"): content goes in
 * the event's content part, encrypted and shreddable. Every string a payload may hold
 * is one of the patterns below; the payload lint refuses any other string.
 */
export const PAYLOAD_STRING_PATTERNS = {
  uuid: UUID,
  hex256: HEX256,
  timestamp: TIMESTAMP,
  decisionType: DECISION_TYPE,
  /** A kind or action segment, such as `invite`: a short lowercase id, never prose. */
  segment: SEGMENT,
  /** A sender bucket (A-3, 12/5): one byte as 2 hex characters. 256 values: an id of nobody. */
  senderBucket: SENDER_BUCKET,
} as const;

export const p = {
  uuid: () => z.string().regex(PAYLOAD_STRING_PATTERNS.uuid),
  hex256: () => z.string().regex(PAYLOAD_STRING_PATTERNS.hex256),
  timestamp: () => z.string().regex(PAYLOAD_STRING_PATTERNS.timestamp),
  decisionType: () => z.string().regex(PAYLOAD_STRING_PATTERNS.decisionType),
  segment: () => z.string().regex(PAYLOAD_STRING_PATTERNS.segment),
  senderBucket: () => z.string().regex(PAYLOAD_STRING_PATTERNS.senderBucket),
};
