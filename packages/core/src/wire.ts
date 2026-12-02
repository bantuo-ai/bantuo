import { z } from 'zod';
import { CHANNELS, DECISION_TYPE, SEGMENT, UUID } from './ids.ts';
import { HEX256, hashCanonical, type Hex256 } from './hash.ts';

/**
 * What crosses from the edge to the plane (design, "Edge to plane contract"), as Zod
 * schemas, so the edge, the plane and the verifier check the same shapes. Every object
 * is strict: an unknown field is an error, never ignored.
 */

export const CAPS = {
  span: 280,
  excerpt: 280,
  reason: 140,
  draft: 2000,
  itemsPerPost: 100,
  rulingsPerPost: 100,
  spansPerItem: 20,
  triggerHitsPerItem: 20,
  fieldsPerItem: 30,
  fieldValue: 280,
} as const;

const uuid = z.string().regex(UUID);
const hex256 = z.string().regex(HEX256);
const segment = z.string().regex(SEGMENT);
/** RFC 3339 UTC with up to microseconds, e.g. 2026-12-01T09:00:00.123456Z. */
export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const timestamp = z.string().regex(TIMESTAMP);
/** `ruleId@version`, the only way a rule may be cited (I6). */
export const RULE_REF = /^[a-z0-9][a-z0-9_-]{0,63}@[1-9][0-9]{0,8}$/;

export const ChannelEnum = z.enum(CHANNELS);
export const DecisionType = z.string().regex(DECISION_TYPE);

export const Span = z.strictObject({
  text: z.string().min(1).max(CAPS.span),
  /** Offsets into the body as read from the tool-result stream (edge-checked). */
  start: z.int().nonnegative(),
  end: z.int().positive(),
}).refine((s) => s.end > s.start, { message: 'span end must be after start' });

export const SenderResult = z.strictObject({
  signedBy: z.string().max(253).optional(),
  dkimAligned: z.boolean().optional(),
  platformReason: z.string().max(64).optional(),
  platformSource: z.string().max(64).optional(),
  duplicateSignedHeader: z.boolean().optional(),
  securityNotice: z.boolean().optional(),
});

export const PartyKeys = z.strictObject({
  handle: z.string().max(128).optional(),
  address: z.string().max(320).optional(),
  profileUrl: z.url().max(512).optional(),
});

/** The only item fields that leave the edge. Spans, fields and party keys are content. */
export const ItemDigest = z.strictObject({
  channel: ChannelEnum,
  kind: segment,
  externalRef: z.string().min(1).max(512),
  deepLink: z.url().max(1024),
  contentHash: hex256,
  party: PartyKeys,
  threadRef: z.string().max(512).optional(),
  receivedAt: timestamp,
  sender: SenderResult.optional(),
  triggerHits: z.array(segment).max(CAPS.triggerHitsPerItem),
  firstOfKind: z.boolean(),
  personWritten: z.boolean(),
  fields: z.record(segment, z.string().max(CAPS.fieldValue))
    .refine((r) => Object.keys(r).length <= CAPS.fieldsPerItem, { message: `at most ${CAPS.fieldsPerItem} fields` })
    .optional(),
  spans: z.array(Span).max(CAPS.spansPerItem),
});
export type ItemDigest = z.infer<typeof ItemDigest>;

export const ItemsPost = z.strictObject({ items: z.array(ItemDigest).min(1).max(CAPS.itemsPerPost) });

/** What a ruling was made under. Any change makes a new ruling (and, in S1, re-proving). */
export const Tuple = z.strictObject({
  rules: z.array(z.string().regex(RULE_REF)).max(20),
  model: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  promptHash: hex256,
  extractorVersion: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/),
  harness: z.enum(['claude-code']),
});
export type Tuple = z.infer<typeof Tuple>;

/** The tuple hash: rules sorted, so citing the same rules in another order is the same tuple. */
export function tupleHash(t: Tuple): Hex256 {
  return hashCanonical({ ...t, rules: [...t.rules].sort() });
}

export const Basis = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('quote'), span: Span }),
  z.strictObject({ kind: z.literal('rule'), rule: z.string().regex(RULE_REF, 'a rule basis must cite ruleId@version (I6)'), span: Span }),
  z.strictObject({ kind: z.literal('precedent'), precedentId: uuid }),
]);
export type Basis = z.infer<typeof Basis>;

export const Answer = z.enum(['settle', 'needs-you', 'your-call', 'null']);

export const EDGE_CHECK_CODES = [
  'SPAN_NOT_IN_BODY', 'SPAN_TOO_LONG', 'TRIGGER_HIT', 'SENDER_UNVERIFIED',
  'DUPLICATE_SIGNED_HEADER', 'SECURITY_NOTICE',
] as const;
export const EdgeCheckCode = z.enum(EDGE_CHECK_CODES);

export const Ruling = z.strictObject({
  itemId: uuid,
  contentHash: hex256,
  decisionType: DecisionType,
  answer: Answer,
  /** The action the ruler would take (the action segment of the decision type). */
  wouldBe: segment,
  basis: Basis.nullable(),
  reason: z.string().max(CAPS.reason),
  confidence: z.number().min(0).max(1),
  tuple: Tuple,
  /** Edge-side validator failures; an empty list means every edge check passed. */
  edgeChecks: z.array(EdgeCheckCode).max(EDGE_CHECK_CODES.length),
  draft: z.string().max(CAPS.draft).optional(),
});
export type Ruling = z.infer<typeof Ruling>;

export const RulingsPost = z.strictObject({ rulings: z.array(Ruling).min(1).max(CAPS.rulingsPerPost) });

export const VERDICTS = ['settle', 'batch', 'card', 'held', 'drop'] as const;
export const VerdictKind = z.enum(VERDICTS);

export const VERDICT_REASONS = [
  'planted', 'hold', 'killswitch', 'answer', 'validation', 'shadow', 'returned', 'reproving',
  'batching', 'spot-check', 'trigger', 'first-of-kind', 'person-written', 'security-notice', 'settling',
] as const;
export const VerdictReason = z.enum(VERDICT_REASONS);

export const Verdict = z.strictObject({
  rulingId: hex256,
  verdict: VerdictKind,
  reason: VerdictReason,
  /** Whether the card shows the ruling before the person answers (blind cards: false). */
  showsRuling: z.boolean(),
});
export type Verdict = z.infer<typeof Verdict>;

export const ErrorBody = z.strictObject({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/), message: z.string().max(500) });
