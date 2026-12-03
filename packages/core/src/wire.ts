import { z } from 'zod';
import { CHANNELS, DECISION_TYPE, SEGMENT, UUID, decisionTypeId, type DecisionTypeId } from './ids.ts';
import { HEX256, hashCanonical, type Hex256 } from './hash.ts';
import { cutCodePoints } from './text.ts';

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
  holdsPerPost: 100,
  kindsPerManifest: 50,
  actionsPerKind: 20,
  /** T3: a kind's answer set (design, "Kinds, answers and due dates"). */
  answersPerKind: 8,
  /** T3: the longest due period a kind may declare. */
  dueDaysMax: 90,
  /** T3: the person's own note on a card they mark done (content, encrypted). */
  note: 280,
  /** T3 (12/3): a party's display name on the card's party line (content, encrypted). */
  partyName: 200,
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

/**
 * The party line of an item: who it is from. Content, like every party key: the plane keeps
 * it only in the encrypted event content, never in a payload (the payload lint refuses a
 * free string there). `name` (T3, 12/3) is the display name as the page showed it, read by
 * the pack's code (never by a model); a LinkedIn item has no other key. It is not a hard
 * key: nothing is merged on it.
 */
/**
 * What a party name may not hold (review of 12/3): control characters (Unicode Cc, newlines
 * included), format characters (Cf: the bidi embeddings and overrides U+202A to U+202E, the
 * isolates U+2066 to U+2069, zero-width characters) and the line and paragraph separators.
 * A name with any of them could reorder or hide text on the card.
 */
export const PARTY_NAME_FORBIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * A display name as the edge sends it: forbidden characters become spaces, runs of white
 * space one space, trimmed, then cut to CAPS.partyName on a code-point boundary (and trimmed
 * again). Nothing left: no name.
 */
export function cleanPartyName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const spaced = raw.replace(new RegExp(PARTY_NAME_FORBIDDEN.source, 'gu'), ' ').replace(/\s+/gu, ' ').trim();
  const out = cutCodePoints(spaced, CAPS.partyName).trim();
  return out === '' ? undefined : out;
}

export const PartyKeys = z.strictObject({
  name: z.string().trim().min(1).max(CAPS.partyName)
    .refine((s) => !PARTY_NAME_FORBIDDEN.test(s), { message: 'a party name holds a control or format character' })
    .optional(),
  handle: z.string().max(128).optional(),
  address: z.string().max(320).optional(),
  profileUrl: z.url().max(512).optional(),
});

/** A version as `x.y.z` (numbers only: no pre-release or build suffix). */
export const SEMVER = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const semver = z.string().regex(SEMVER);

/**
 * What an action does when it runs (design, "Pack contract"): `private` touches only the
 * person's own view (archive, mark read); `under-name` acts under the person's name
 * (reply, accept); `never` is a decision the edge may rule but never executes.
 */
export const ACTION_CLASSES = ['private', 'under-name', 'never'] as const;
export const ActionClass = z.enum(ACTION_CLASSES);

const unique = <T>(xs: readonly T[], key: (x: T) => string) => new Set(xs.map(key)).size === xs.length;

export const PackAction = z.strictObject({ action: segment, class: ActionClass });

/** A plain lower-case DNS host name (ASCII; an IDN only in its punycode form), no port. */
export const DEEP_LINK_HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** For manifests registered before `deepLinkHosts` existed: the one host each channel's links were made on. */
export const DEFAULT_DEEP_LINK_HOSTS: Readonly<Partial<Record<string, readonly string[]>>> = {
  linkedin: ['www.linkedin.com'],
};

/**
 * One answer a person can give on a card of this kind (T3, D4): a short id such as
 * `accept`, `like-only` or `need-more`, and the kind's action it means, if any. An answer
 * with no action (`need-more`, `your-call`, `nothing`) is recorded but never scored.
 */
export const PackAnswer = z.strictObject({ answer: segment, action: segment.optional() });
export type PackAnswer = z.infer<typeof PackAnswer>;

export const PackKind = z.strictObject({
  kind: segment,
  actions: z.array(PackAction).min(1).max(CAPS.actionsPerKind)
    .refine((as) => unique(as, (a) => a.action), { message: 'an action is listed twice in one kind' }),
  /** T3 (D4): the kind's answer set. Optional so that T2 manifests keep their hash. */
  answers: z.array(PackAnswer).min(2).max(CAPS.answersPerKind)
    .refine((as) => unique(as, (a) => a.answer), { message: 'an answer is listed twice in one kind' })
    .optional(),
  /** T3 (D4): days from a card's opening to its due date. Declared together with `answers`. */
  dueDays: z.int().min(1).max(CAPS.dueDaysMax).optional(),
}).refine((k) => (k.answers === undefined) === (k.dueDays === undefined), {
  message: 'a kind declares its answers and its due period together',
}).refine((k) => (k.answers ?? []).every((a) => a.action === undefined || k.actions.some((x) => x.action === a.action)), {
  message: "an answer names an action the kind does not list",
});

/**
 * A pack's manifest (T2, design "Pack contract"). The plane keeps manifests in its own
 * table, keyed by `manifestHash`; every item names the manifest it was read under, and a
 * ruling must use one of that manifest's decision types. `pack.registered` is not an
 * event: a manifest is configuration shared by every person, not something that
 * happened to one of them.
 */
export const PackManifest = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  version: semver,
  channel: ChannelEnum,
  extractorVersion: semver,
  kinds: z.array(PackKind).min(1).max(CAPS.kindsPerManifest)
    .refine((ks) => unique(ks, (k) => k.kind), { message: 'a kind is listed twice' }),
  /**
   * T3 (review of P3): the hosts a deep link of this pack may point at, exactly (lower
   * case, no port). A card prints an item's recorded link only when it is https on one of
   * them. Optional so that earlier manifests keep their hash; for those, the channel's
   * default (`DEFAULT_DEEP_LINK_HOSTS`) applies.
   */
  deepLinkHosts: z.array(z.string().regex(DEEP_LINK_HOST)).min(1).max(8)
    .refine((hs) => unique(hs, (x) => x), { message: 'a host is listed twice' })
    .optional(),
});
export type PackManifest = z.infer<typeof PackManifest>;

/** The hosts a manifest's deep links may use: its own list, else the channel's default (none for a channel without one). */
export function deepLinkHostsOf(m: PackManifest): readonly string[] {
  return m.deepLinkHosts ?? DEFAULT_DEEP_LINK_HOSTS[m.channel] ?? [];
}

/**
 * A recorded link, kept only when it is safe to print and on one of `hosts` (T3 review):
 * no backslash, whitespace or control character anywhere in the raw string (parsers
 * disagree on those), https, no credentials, and a `host` (which includes any port) exactly
 * one of the hosts. Anything else is null. The plane checks a card's deep link and a
 * party's profile URL with it; the edge checks a pack's profile URL with it before sending.
 */
export function checkedLink(raw: unknown, hosts: readonly string[], max = 1024): string | null {
  if (typeof raw !== 'string' || raw.length > max || /[\\\s\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || !hosts.includes(u.host)) return null;
  return u.href.length <= max ? u.href : null;
}

/** The manifest's identity: SHA-256 of its canonical JSON (keys sorted; list order kept). */
export function manifestHash(m: PackManifest): Hex256 {
  return hashCanonical(m);
}

/** Every decision type the manifest allows: `channel.kind.action` for each kind's actions. */
export function manifestDecisionTypes(m: PackManifest): DecisionTypeId[] {
  return m.kinds.flatMap((k) => k.actions.map((a) => decisionTypeId(m.channel, k.kind, a.action)));
}

export const PackPost = z.strictObject({ manifest: PackManifest });

/**
 * A kind's due period when its manifest declares none (every manifest registered before
 * T3). A placeholder until the LinkedIn manifest's new version (T3 P4.2) declares its own.
 */
export const DEFAULT_DUE_DAYS = 7;
/** The answer every fallback answer set ends with: the person needs more before deciding. */
export const NEED_MORE = 'need-more';

/**
 * A kind's answer set and due period (T3, D4): as the manifest declares them, or, for a
 * manifest without them, one answer per action plus `need-more`, due in DEFAULT_DUE_DAYS.
 */
export function kindQueueSpec(m: PackManifest, kind: string): { answers: PackAnswer[]; dueDays: number; declared: boolean } | null {
  const k = m.kinds.find((x) => x.kind === kind);
  if (!k) return null;
  if (k.answers && k.dueDays) return { answers: k.answers.map((a) => ({ ...a })), dueDays: k.dueDays, declared: true };
  const answers: PackAnswer[] = k.actions.map((a) => ({ answer: a.action, action: a.action }));
  if (!answers.some((a) => a.answer === NEED_MORE)) answers.push({ answer: NEED_MORE });
  return { answers, dueDays: DEFAULT_DUE_DAYS, declared: false };
}

/** The only item fields that leave the edge. Spans, fields and party keys are content. */
export const ItemDigest = z.strictObject({
  channel: ChannelEnum,
  kind: segment,
  /** The registered manifest the item was read under; its kinds must include `kind`. */
  manifestHash: hex256,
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
  /**
   * T3: the first characters of the body, cut by code at the edge (never by a model), for
   * the blind card. Content: stored encrypted with the digest. Never sent for a held item.
   */
  excerpt: z.string().min(1).max(CAPS.excerpt).optional(),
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

/** Why a seat holds an item: the extractor flagged an instruction, or a code check (trigger) fired. */
export const HOLD_REASONS = ['instruction', 'trigger'] as const;
export const HoldReason = z.enum(HOLD_REASONS);

/** One hold from the edge: the item, why, and the instruction span (content, encrypted at the plane). */
export const Hold = z.strictObject({ itemId: uuid, reason: HoldReason, span: Span });
export type Hold = z.infer<typeof Hold>;
export const HoldsPost = z.strictObject({ holds: z.array(Hold).min(1).max(CAPS.holdsPerPost) });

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

/** T3: the four picks of a re-read after a mismatch (R3). `label-wrong`: the agent was right and the person's label wrong (F5). */
export const REREAD_PICKS = ['rule-wrong', 'exception', 'one-off', 'label-wrong'] as const;
export const RereadPick = z.enum(REREAD_PICKS);
export type RereadPick = z.infer<typeof RereadPick>;

/** T3: how a blind answer compares with the ruling. Only a would-be settle is scored; the rest is `unscored`. */
export const CHECK_OUTCOMES = ['match', 'mismatch', 'unscored'] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

/** T3: a card's states (design, "Cards"). */
export const CARD_STATES = ['open', 'deferred', 'parked', 'done', 'declined', 'expired'] as const;
export type CardState = (typeof CARD_STATES)[number];
/** Why a card was updated in place. */
export const CARD_UPDATE_REASONS = ['ruling', 'held', 'released', 'changed'] as const;
