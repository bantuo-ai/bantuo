import { X_USER_ID } from './party-ref.ts';
import { z } from 'zod';
import { CHANNELS, DECISION_TYPE, SEGMENT, UUID, decisionTypeId, type DecisionTypeId } from './ids.ts';
import { HEX256, hashCanonical, type Hex256 } from './hash.ts';
import { cutCodePoints, mixedScriptWord } from './text.ts';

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
  /**
   * GAP-191 (ruling 12/11): ALL the text one item digest carries, together: its excerpt, its
   * spans' text and its field values (UTF-16 code units, as each part's own cap counts). The
   * per-part caps alone allowed 20 spans and 30 fields of 280 each, so tiled spans could carry
   * a whole message. A starting value: six spans' worth. The edge stays well inside it (an
   * excerpt, two fields of 280 and eight short page words leave room for two spans and more).
   */
  itemText: 1680,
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
  /**
   * T4 (decided 12/3): the context note, its two parts together (content, encrypted). A
   * starting value, tuned after the T4 week.
   */
  contextNote: 600,
  /** T4: the source marks on one draft (one per factual claim). */
  draftMarks: 40,
  /**
   * T4 (second look 12/4, D8f): the quoted source text of one draft's marks, all together.
   * Quoted text is thread text that leaves the person's machine; the edge has always kept to
   * this number, and the door now refuses more.
   */
  markSourceChars: 1200,
  /** T4 (manifest 0.3.0): what a person can mark as done on a card of one kind. */
  marksPerKind: 8,
  /** T4: a mark's button label. */
  markLabel: 40,
  /** T4 P5 (manifest 0.4.0): the outcomes a kind may declare. */
  outcomesPerKind: 8,
  /** T4 P5: the outcomes in one post to `/v1/outcomes`. */
  outcomesPerPost: 100,
} as const;

const uuid = z.string().regex(UUID);
const hex256 = z.string().regex(HEX256);
const segment = z.string().regex(SEGMENT);
/** RFC 3339 UTC with up to microseconds, e.g. 2026-12-01T09:00:00.123456Z. */
export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const timestamp = z.string().regex(TIMESTAMP);
/** A timestamp with no fraction of a second (T4 P5: an outcome's `observedAt`). Every match is a TIMESTAMP. */
export const WHOLE_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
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
  /**
   * X only (party-keys plan P1, 12/20): the numeric author id X gives the post: the one stable identity of an X party
   * (`partyIdentityInput`), unlike the handle, which is renamed and reused. Content, like every party key; never shown on
   * a card. A ledger built before the field refuses a digest that carries it (strict), so an edge sends it only when the
   * sweep plan says `capabilities.partyAuthorId`.
   */
  authorId: z.string().regex(X_USER_ID).optional(),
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

/**
 * How a kind's card is laid out (T4, C5 and C7; manifest 0.3.0). `draft`: where the
 * conversation stands, what the other person wants, and a draft reply (a message, a comment).
 * `recommendation`: the evidence, then a recommendation (an invite, a follower). A kind that
 * declares a shape gets a SHOWN card: the proposal is on the card at once and nothing is
 * asked first. A kind that declares none (every manifest before 0.3.0) keeps T3's blind card.
 */
export const CARD_SHAPES = ['draft', 'recommendation'] as const;
export const CardShape = z.enum(CARD_SHAPES);
export type CardShape = z.infer<typeof CardShape>;

/**
 * One thing a person can mark as done on a shown card (T4): a short id such as `replied`,
 * the button's words, and the kind's action it means, if any. A mark with no action
 * (a follower's `connected`) is recorded and compared with nothing. The label is one line of
 * display text (the context note's character rule): a manifest is posted by a seat, so its
 * words are checked like any other text a page prints. Since the review of T4 P4 (L1) a label
 * also holds only letters, digits, spaces and basic punctuation, mixes no alphabets (Latin,
 * Cyrillic, Greek) in one word, is not one of the page's own button texts, and is not the
 * label of another mark of its kind (compared NFKC and case-folded). What no rule here can
 * tell is a label that CONTRADICTS its action ("Ignored" on `accept`): the control for that
 * is the plane's list of accepted manifests (a card is shown only under a listed manifest).
 */
/** The card page's own button texts: a mark may not be labelled as one of them (compared case-folded, NFKC). */
export const RESERVED_MARK_LABELS: readonly string[] = ['Later', 'No: close', 'Copy draft'];
/** A label as it is compared: NFKC, lower case, single spaces. */
export const foldLabel = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
/** What a mark label may hold: letters, digits and combining marks of any script, spaces, and basic punctuation. */
const MARK_LABEL_CHARS = /^[\p{L}\p{M}\p{N} .,:;!?'\u2019"()\-\/&+]+$/u;

export const PackMark = z.strictObject({
  mark: segment,
  label: z.string().min(1).max(CAPS.markLabel)
    .refine((s) => !DISPLAY_TEXT_FORBIDDEN.test(s) && !NOT_CANONICAL_SPACE.test(s) && !MARK_RUN_OVER.test(s), {
      message: 'a mark label is one line of plain display text',
    })
    .refine((s) => MARK_LABEL_CHARS.test(s), { message: 'a mark label holds only letters, digits, spaces and basic punctuation' })
    .refine((s) => !s.split(/[^\p{L}\p{M}\p{N}]+/u).some(mixedScriptWord), { message: 'a mark label mixes alphabets in one word' })
    .refine((s) => !RESERVED_MARK_LABELS.some((r) => foldLabel(r) === foldLabel(s)), { message: 'a mark label is one of the card page\'s own button texts' }),
  action: segment.optional(),
});
export type PackMark = z.infer<typeof PackMark>;

/**
 * Where an outcome was read (T4 P5, spec section 1): the messaging `list`, a `thread` pane,
 * the `invitations` manager, the `connections` page, the `followers` page. A closed list.
 */
export const OUTCOME_BASES = ['list', 'thread', 'invitations', 'connections', 'followers'] as const;
export const OutcomeBasis = z.enum(OUTCOME_BASES);
export type OutcomeBasis = z.infer<typeof OutcomeBasis>;

/**
 * One outcome a sweep can observe for a kind (T4 P5, manifest 0.4.0): its name (`replied`,
 * `accepted`), the bases it may be read on, and the kind's actions it matches (`accepted`
 * matches `accept`; a follower's `connected` matches none and is recorded, never scored).
 * The plane copies `actions` into `outcome.observed` as `outcomeActions`, so the fold and
 * the verifier need no manifest.
 */
export const PackOutcome = z.strictObject({
  outcome: segment,
  bases: z.array(OutcomeBasis).min(1).max(OUTCOME_BASES.length)
    .refine((bs) => unique(bs, (b) => b), { message: 'a basis is listed twice in one outcome' }),
  actions: z.array(segment).max(CAPS.actionsPerKind)
    .refine((as) => unique(as, (a) => a), { message: 'an action is listed twice in one outcome' }),
});
export type PackOutcome = z.infer<typeof PackOutcome>;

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
  /** T4 (0.3.0): the card's shape. Optional so that earlier manifests keep their hash; absent, the card is T3's blind card. */
  card: CardShape.optional(),
  /** T4 (0.3.0): what the person can mark as done. Declared together with `card`. */
  marks: z.array(PackMark).min(1).max(CAPS.marksPerKind)
    .refine((ms) => unique(ms, (m) => m.mark), { message: 'a mark is listed twice in one kind' })
    .refine((ms) => unique(ms, (m) => foldLabel(m.label)), { message: 'two marks of one kind have the same label' })
    .optional(),
  /**
   * T4 P5 (0.4.0): the outcomes a sweep can observe for this kind. Optional so that earlier
   * manifests keep their hash; absent, no outcome of the kind is accepted and none of its
   * rulings can be ruled silently.
   */
  outcomes: z.array(PackOutcome).min(1).max(CAPS.outcomesPerKind)
    .refine((os) => unique(os, (o) => o.outcome), { message: 'an outcome is listed twice in one kind' })
    .optional(),
}).refine((k) => (k.outcomes ?? []).every((o) => o.actions.every((a) => k.actions.some((x) => x.action === a))), {
  message: 'an outcome names an action the kind does not list',
}).refine((k) => (k.card === undefined) === (k.marks === undefined), {
  message: 'a kind declares its card shape and its marks together',
}).refine((k) => (k.marks ?? []).every((m) => m.action === undefined || k.actions.some((x) => x.action === m.action)), {
  message: 'a mark names an action the kind does not list',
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

/**
 * The days after a ruling at which its `no-reply` is due (T4 P5; `noReplyDueOf`): the kind's
 * `dueDays` AS DECLARED in the manifest. Null for a kind that declares none (no default is
 * read in: such a kind takes no `no-reply`) and for a kind the manifest does not list.
 */
export function kindNoReplyDays(m: PackManifest, kind: string): number | null {
  return m.kinds.find((x) => x.kind === kind)?.dueDays ?? null;
}

/**
 * A kind's card shape and marks (T4), as the manifest declares them; null for a kind that
 * declares none (a manifest before 0.3.0), whose cards stay blind, and for a kind the
 * manifest does not list.
 */
export function kindCardSpec(m: PackManifest, kind: string): { card: CardShape; marks: PackMark[] } | null {
  const k = m.kinds.find((x) => x.kind === kind);
  if (!k || k.card === undefined || k.marks === undefined) return null;
  return { card: k.card, marks: k.marks.map((x) => ({ ...x })) };
}

/**
 * A kind's outcome set (T4 P5), as the manifest declares it; empty for a kind that declares
 * none (every manifest before 0.4.0) and for a kind the manifest does not list.
 */
export function kindOutcomeSpec(m: PackManifest, kind: string): PackOutcome[] {
  const k = m.kinds.find((x) => x.kind === kind);
  return (k?.outcomes ?? []).map((o) => ({ outcome: o.outcome, bases: [...o.bases], actions: [...o.actions] }));
}

/**
 * T4 P5 (piece F, spec 7.1): the page facts an item's PATTERN KEY is made from, apart from
 * `fields`. One optional key, from a fixed list of values: an invite's `mutuals` (`yes`: the
 * card has the page's mutual-connections line; `no`: it does not). No name, no text, no count.
 *
 * It is NOT evidence and is never shown: `fields` are printed on a card as evidence lines,
 * and whether a card has a mutual line is something the sender can arrange. It may only
 * choose which pattern a ruling's case is counted under. The ledger keeps it in the item's
 * event (`item.observed.patternFields`), never in the item's content.
 */
export const PATTERN_MUTUALS = ['yes', 'no'] as const;
/** A sender bucket: 2 lowercase hex characters (one byte). */
export const SENDER_BUCKET = /^[0-9a-f]{2}$/;
/** The label the edge derives a sender bucket under (its own, not the store's blind index). */
export const SENDER_BUCKET_LABEL = 'adapt-sender/v1';
export const PatternFields = z.strictObject({
  mutuals: z.enum(PATTERN_MUTUALS).optional(),
  /**
   * D4 (12/5), as changed after the review of F6 (A-3, A-8): the item's SENDER BUCKET, one of
   * 256: the first byte, as 2 hex characters, of the edge's HMAC-SHA-256 under its store key
   * of "adapt-sender/v1" and the other party's key. A window holds one case per bucket.
   *
   * THE EXCEPTION IT IS (accepted by the founder on 12/5, option A; DESIGN-RULES section 1a). The
   * standing rule below is "party keys are content, never in a payload". For one day this
   * field carried the edge's full keyed hash of the party in the clear: a stable, per-person
   * identifier in the log. Eight bits are not that: 256 values cannot name a person, and two
   * senders share one about 1 time in 256. It is still a function of who sent the item, in a
   * payload, which is why it is recorded as an exception and not as nothing.
   */
  sender: z.string().regex(SENDER_BUCKET).optional(),
});
export type PatternFields = z.infer<typeof PatternFields>;

/**
 * What of a digest's pattern facts a ledger writes on `item.observed` and a seat counts in
 * its item digest: ONE function, so the ledger, the seat's own record of what it sent and the
 * verifier cannot disagree on it. Facts are kept only for a kind whose recommendation may
 * adapt (`ADAPT_KINDS`); `mutuals` only for an invite, and only as `yes` or `no`; `sender`
 * only as a sender bucket. Anything else is dropped, and when nothing is left the key itself
 * is left out (a payload's `patternFields` is never empty). Returned ready to spread.
 */
export function itemPatternFields(
  d: { readonly kind: string; readonly patternFields?: { readonly mutuals?: unknown; readonly sender?: unknown } | undefined },
): { patternFields?: { mutuals?: 'yes' | 'no'; sender?: string } } {
  if (!ADAPT_KINDS.includes(d.kind)) return {};
  const mutuals = d.patternFields?.mutuals;
  const sender = d.patternFields?.sender;
  const facts = {
    ...(d.kind === 'invite' && (mutuals === 'yes' || mutuals === 'no') ? { mutuals: mutuals as 'yes' | 'no' } : {}),
    ...(typeof sender === 'string' && SENDER_BUCKET.test(sender) ? { sender } : {}),
  };
  return Object.keys(facts).length > 0 ? { patternFields: facts } : {};
}

/**
 * The edge as witness (vocabulary version 4): what a seat adds to a request that writes
 * under the person's lock (items, rulings, holds, outcomes, a replay report, and the hello).
 *   `post`    a UUID the seat makes for this request and sends again, unchanged, on a retry
 *             of the same body. The ledger ends the request with one `receipt.issued` keyed
 *             by it and answers with that event's hash (`receipt`).
 *   `after`   the newest receipt the seat held when it sent this, or null when it holds none.
 *   `edgeAt`  the seat's clock at send. Read for the ledger's own request log only; it is
 *             never written to the chain (the seat's own record is the witness of its clock).
 * Optional on every body: a request without it is the request it always was. A ledger that
 * does not issue receipts parses with the `Unwitnessed` schemas below, to which `witness`,
 * `nonce` and `after` are unknown keys, refused like any other.
 */
export const Witness = z.strictObject({ post: uuid, after: hex256.nullable(), edgeAt: timestamp });
export type Witness = z.infer<typeof Witness>;

/**
 * What a ledger that issues receipts adds to the ANSWER of a witnessed request (the answer's
 * own keys stand beside these):
 *   `receipt`       the hash of the request's `receipt.issued`.
 *   `unknownAfter`  only as `true`: that event records that the request named a receipt the
 *                   log does not hold (`unknownAfter` in its payload), which the ledger takes
 *                   only when its log says it was restored. Read from the event, so the same
 *                   request again says it again. How an edge learns of a restore.
 *   `restoredSince` only as `true`: this receipt is the seat's FIRST after a restore marker
 *                   in the log, whatever receipt the request named (a seat with no earlier
 *                   receipt: any marker). Read from where the receipt stands, so the same
 *                   request again says it again. With `unknownAfter`, how an edge learns of
 *                   a restore: either means the edge owes a look at what the ledger still holds.
 *   `replayed`      only as `true`: the request had come before (the same seat, post id,
 *                   route and body) and this is its FIRST receipt again; nothing was written
 *                   for the request this time.
 * None of them depends on whether a ruling was drawn.
 */
export const WitnessAnswer = z.object({ receipt: hex256, unknownAfter: z.literal(true).optional(), restoredSince: z.literal(true).optional(), replayed: z.literal(true).optional() });
export type WitnessAnswer = z.infer<typeof WitnessAnswer>;

/**
 * The body of `409 WITNESS_POST_REUSED`: the post id already has a receipt, and this request
 * is not (or is no longer) the same request written nothing. `receipt` is the one that post
 * id has, for the same seat: the seat's own earlier request landed, and this is its receipt.
 * `unknownAfter` and `restoredSince` say of that receipt what its own answer said (or would have).
 */
export const WitnessPostReused = z.object({ code: z.literal('WITNESS_POST_REUSED'), message: z.string(), receipt: hex256, unknownAfter: z.literal(true).optional(), restoredSince: z.literal(true).optional() });
export type WitnessPostReused = z.infer<typeof WitnessPostReused>;

/**
 * GAP-191: the text an item digest carries, all together (`CAPS.itemText` counts it): the
 * excerpt, every span's text, every field value. Party keys are not counted (a name, a handle,
 * a link: not message text).
 */
export function itemDigestTextLength(d: { readonly excerpt?: string | undefined; readonly spans: readonly { readonly text: string }[]; readonly fields?: Readonly<Record<string, string>> | undefined }): number {
  let n = d.excerpt?.length ?? 0;
  for (const s of d.spans) n += s.text.length;
  for (const v of Object.values(d.fields ?? {})) n += v.length;
  return n;
}

const itemTextWithinTotal = (d: Parameters<typeof itemDigestTextLength>[0] & { channel?: string; party?: { authorId?: string | undefined } }, ctx: z.RefinementCtx) => {
  const n = itemDigestTextLength(d);
  if (n > CAPS.itemText) ctx.addIssue({ code: 'custom', message: `the digest carries ${n} characters of text; at most ${CAPS.itemText} per item (excerpt, spans and fields together)`, path: ['spans'] });
  // Party keys P1 (12/20): an author id is X's; on any other channel it is refused.
  if (d.party?.authorId !== undefined && d.channel !== 'x') ctx.addIssue({ code: 'custom', message: 'party.authorId is an X author id: only on an X item', path: ['party', 'authorId'] });
};

/** The only item fields that leave the edge. Spans, fields and party keys are content. */
const ItemDigestShape = z.strictObject({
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
  /**
   * T4 P5 (piece F): the item's pattern facts (`PatternFields`). Optional: a digest without
   * it is exactly the digest it was. Never evidence, never shown.
   */
  patternFields: PatternFields.optional(),
  /**
   * The keyed content hash (12/7): the edge says `contentHash` is KEYED, made under a key only
   * the edge holds, so someone who can guess the item's text cannot recompute it. Optional and
   * only ever `true` (never `false`): a digest without it is exactly the digest it was, and
   * its hash is read as unkeyed. It is the EDGE'S WORD: a ledger cannot check it, it writes it
   * (`item.observed.contentKeyed`). An edge sends it only to a ledger whose sweep plan says it
   * takes it (`capabilities.contentKeyed`): request bodies are strict, so a ledger built
   * before the field refuses a digest that carries it. NOT a witness field: a ledger that
   * issues no receipts takes it too (`ItemDigestUnwitnessed` keeps it). A ledger that issues
   * receipts refuses a witnessed observation without it (`409 CONTENT_HASH_UNKEYED`).
   */
  contentKeyed: z.literal(true).optional(),
  /**
   * The edge as witness: 32 random bytes the EDGE made for this item before it first sent it
   * (64 lowercase hex characters), kept and sent again on every later post of the item. A
   * ledger that issues receipts makes a new item's id from it (`itemIdOf2`), so it does not
   * choose the id. Optional: a digest without it is exactly the digest it was.
   */
  nonce: hex256.optional(),
  /**
   * The edge as witness: the receipt the seat held when it FIRST sent this item, fixed with
   * the nonce. Three forms, and they are not the same:
   *   absent  the request's own `witness.after` stands for it;
   *   a hash  that receipt;
   *   null    NO receipt, said outright: the request's is NOT used in its place. A ledger
   *           then writes no `after` on the observation, so a ruling on it is unanchored
   *           (shown to the person, never drawn silently). A seat says this for an item it
   *           sends AGAIN with hindsight, whose first sending the ledger no longer holds
   *           (after a ledger was restored from a backup): naming a fresh receipt there
   *           would make an already-ruled item look as if it had been sent blind.
   */
  after: hex256.nullable().optional(),
});
/** GAP-191: refused whole when its text, all together, is over `CAPS.itemText`. */
export const ItemDigest = ItemDigestShape.superRefine(itemTextWithinTotal);
export type ItemDigest = z.infer<typeof ItemDigest>;

export const ItemsPost = z.strictObject({ items: z.array(ItemDigest).min(1).max(CAPS.itemsPerPost), witness: Witness.optional() });

/** The item digest and the items post as they were before the witness fields: `nonce`, `after` and `witness` are unknown keys. `contentKeyed` is not a witness field and stays. */
export const ItemDigestUnwitnessed = ItemDigestShape.omit({ nonce: true, after: true }).superRefine(itemTextWithinTotal);
export const ItemsPostUnwitnessed = z.strictObject({ items: z.array(ItemDigestUnwitnessed).min(1).max(CAPS.itemsPerPost) });

/** The hello (`POST /v1/receipts`): a request that writes nothing but its receipt. What a seat sends first in a sweep. */
export const ReceiptsPost = z.strictObject({ witness: Witness });
export type ReceiptsPost = z.infer<typeof ReceiptsPost>;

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

/**
 * Invisible fillers: characters that are letters or symbols by category but draw nothing
 * (the Hangul fillers, the blank Braille pattern). A run of them looks like white space and
 * is not collapsed as white space.
 */
const FILLERS = '\\u3164\\u115F\\u1160\\u2800\\uFFA0';

/**
 * What one line of model-written display text may not hold (the context note, a mark's quoted
 * source). The party name's rule (control characters, newlines included; format characters:
 * the bidi embeddings, overrides and isolates, zero-width characters; the line and paragraph
 * separators), and since the review of 12/3 also: lone surrogates (Cs), private-use (Co) and
 * unassigned (Cn) code points, and the invisible fillers. Any of them could reorder, hide or
 * fake text on a card. "Unassigned" is as the running Unicode tables have it: a character
 * newer than the runtime is refused, never passed unseen.
 */
export const DISPLAY_TEXT_FORBIDDEN = new RegExp(`[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\u2028\\u2029${FILLERS}]`, 'u');

/** The most combining marks (Unicode M) one base character may carry in a line of display text. */
export const MAX_COMBINING_MARKS = 4;
const MARK_RUN_OVER = new RegExp(`\\p{M}{${MAX_COMBINING_MARKS + 1},}`, 'u');
const MARK_RUN_CUT = new RegExp(`(\\p{M}{${MAX_COMBINING_MARKS}})\\p{M}+`, 'gu');
/** White space that is not a single space between two other characters: what `cleanLine` would change. */
const NOT_CANONICAL_SPACE = /[^\S ]| {2,}|^ | $/u;

/**
 * What a draft may not hold (review of 12/3, M2; widened by the review of T4 P4, M1). A draft
 * is a message the person may send: it has lines (`\n`), tabs, emoji joined by ZWJ, scripts
 * that need ZWNJ, and variation selectors. It may hold no other invisible character:
 *   - C0 and C1 controls except `\n` and `\t` (a `\r` too: `cleanDraft` makes `\r\n` a `\n`);
 *   - the bidi controls (U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F, U+061C) and
 *     every other format character (Cf: zero-width space, word joiner, soft hyphen, U+FEFF)
 *     except ZWJ (U+200D) and ZWNJ (U+200C);
 *   - the Unicode tag block (U+E0000 to U+E007F), whole;
 *   - lone surrogates; the line and paragraph separators (U+2028, U+2029); the invisible fillers;
 *   - (P4, M1) every other default-ignorable code point (`Default_Ignorable_Code_Point`: the
 *     combining grapheme joiner, the Khmer inherent vowels U+17B4 and U+17B5, U+2065,
 *     U+FFF0 to U+FFF8, the unassigned default-ignorable ranges), except ZWJ, ZWNJ, the
 *     variation selectors (U+FE00 to U+FE0F, U+E0100 to U+E01EF) and the Mongolian free
 *     variation selectors (U+180B to U+180D, U+180F), which legitimate text uses;
 *   - (P4, M1) private-use code points, noncharacters, and the object replacement character U+FFFC.
 * And at most MAX_COMBINING_MARKS combining marks (Unicode M, which counts a variation
 * selector) on one base character (`DRAFT_COMBINING_MARKS`).
 * Unassigned code points that are not default-ignorable are not refused here (an emoji newer
 * than the runtime's tables is unassigned to it). WHERE a joiner or a variation selector sits
 * (a ZWNJ inside an ASCII word, a selector after a letter that takes none) is not checked
 * here: the card's own display rule (the plane's `draft-text`) shows those as placeholders
 * and leaves them out of the copy.
 */
const DRAFT_KEPT_IGNORABLE = '\\u200C\\u200D\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}\\u180B-\\u180D\\u180F';
export const DRAFT_FORBIDDEN = new RegExp(
  `[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u202A-\\u202E\\u2066-\\u2069\\u200E\\u200F\\u061C\\u{E0000}-\\u{E007F}\\uFEFF\\u2028\\u2029\\uFFFC\\p{Cs}\\p{Co}\\p{Noncharacter_Code_Point}${FILLERS}]`
  + `|(?![\\u200C\\u200D])\\p{Cf}|(?![${DRAFT_KEPT_IGNORABLE}])\\p{Default_Ignorable_Code_Point}`, 'u');

/**
 * Whether a draft holds a character `DRAFT_FORBIDDEN` names, or more than MAX_COMBINING_MARKS
 * combining marks on one base. Pure; the door and the card view both call it.
 */
export function checkDraft(draft: string): { code: DraftCheckCode } | null {
  if (DRAFT_FORBIDDEN.test(draft)) return { code: 'DRAFT_FORBIDDEN_CHARACTER' };
  return MARK_RUN_OVER.test(draft) ? { code: 'DRAFT_COMBINING_MARKS' } : null;
}

/**
 * A draft as the edge sends it: `\r\n` and a lone `\r` become `\n`, the line and paragraph
 * separators become `\n`, every other forbidden character is removed (never replaced: a
 * hidden character leaves no gap), combining marks past the MAX_COMBINING_MARKS-th on one
 * base are dropped, then the text is cut to CAPS.draft on a code-point boundary. Nothing is
 * trimmed. Not a string, or nothing left: no draft. Cleaning moves offsets: clean the draft
 * first, then compute its marks against the cleaned text.
 */
export function cleanDraft(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const lines = raw.replace(/\r\n?|[\u2028\u2029]/g, '\n');
  const out = cutCodePoints(lines.replace(new RegExp(DRAFT_FORBIDDEN.source, 'gu'), '').replace(MARK_RUN_CUT, '$1'), CAPS.draft);
  return out === '' ? undefined : out;
}

/**
 * The context note (T4, C4 and C5): where the conversation stands and what the other person
 * wants, written by the drafter's model at the edge and shown on the card above the draft.
 * Content: the plane keeps it only in the ruling's encrypted content. Each part is one line
 * (no character of `DISPLAY_TEXT_FORBIDDEN`), not empty, with single spaces as its only white
 * space and at most MAX_COMBINING_MARKS combining marks on a base character, and the two
 * together are at most CAPS.contextNote characters. The edge cleans a note with
 * `cleanContextNote` before sending; the schema refuses what the cleaner would change (so
 * what is stored is canonical), it never repairs (beyond trimming the ends, as the party
 * name's schema does).
 */
const notePart = z.string().trim().min(1).max(CAPS.contextNote);
export const ContextNote = z.strictObject({ stands: notePart, wants: notePart });
export type ContextNote = z.infer<typeof ContextNote>;

const cleanLine = (raw: string) =>
  raw.replace(new RegExp(DISPLAY_TEXT_FORBIDDEN.source, 'gu'), ' ').replace(/\s+/gu, ' ').trim().replace(MARK_RUN_CUT, '$1');

/**
 * A context note as the edge sends it: in each part, forbidden characters become spaces,
 * runs of white space one space, trimmed (as `cleanPartyName` does), and combining marks past
 * the fourth on one base are dropped. Then the two are cut to CAPS.contextNote together on
 * code-point boundaries: `wants` is promised half the cap, `stands` gets the rest, and
 * `wants` then takes any room `stands` did not use. A part with nothing left: no note (a note
 * is both parts or none). Model output is not trusted to have a shape: anything that is not
 * an object with two string parts is no note, never a throw.
 */
export function cleanContextNote(raw: unknown): ContextNote | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { stands: rs, wants: rw } = raw as { stands?: unknown; wants?: unknown };
  if (typeof rs !== 'string' || typeof rw !== 'string') return undefined;
  const s = cleanLine(rs);
  const w = cleanLine(rw);
  const wantsFirst = cutCodePoints(w, CAPS.contextNote >> 1).trim();
  const stands = cutCodePoints(s, CAPS.contextNote - wantsFirst.length).trim();
  const wants = cutCodePoints(w, CAPS.contextNote - stands.length).trim();
  return stands === '' || wants === '' ? undefined : { stands, wants };
}

/**
 * A mark's quoted source as the edge sends it: one clean line (as a context note's part),
 * cut to CAPS.span. Not a string, or nothing left: undefined.
 */
export function cleanMarkSourceText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const out = cutCodePoints(cleanLine(raw), CAPS.span).trim();
  return out === '' ? undefined : out;
}

/**
 * Where a factual claim in a draft comes from (T4 P3.3; unit 13, "A source for every
 * fact"): `span` is the quoted text the claim rests on (at most CAPS.span characters, as
 * every span); `none` is a claim no source was found for. An unsourced claim never drops the
 * draft (A3): the draft is kept and the claim is marked.
 *
 * A mark's source is **quoted by the drafter, checked at the edge**. It carries no offsets
 * into the item's body, and neither the plane nor the verifier can check it: the plane never
 * has the body. A card may label it "quoted by the drafter", never "verified". The text is
 * one line under the context note's character rule (`DISPLAY_TEXT_FORBIDDEN`, and at most
 * MAX_COMBINING_MARKS marks on a base); `cleanMarkSourceText` makes a quote fit.
 *
 * `by` (optional; review of the edge drafter, M4) says whose words the quoted text is, as the
 * edge found it: `self` (a message the person wrote) or `other` (the other person's message,
 * or the item's own text). A quote of the other person's words supports a claim less than the
 * person's own (a link they sent is not a link the person vouches for), so a card says which
 * in words. Absent: not stated (every mark sent before the field existed); such a payload is
 * valid and is stored and hashed exactly as before. Content, kept with the mark.
 */
export const MARK_SOURCE_BY = ['self', 'other'] as const;
/**
 * `why` on a mark with no source (founder 12/14): `offer` when the edge's drafting rules marked
 * an offer there (the card then says so instead of only "No source"). Absent: not stated (every
 * mark before the field existed, and a plain unsourced claim); such a payload is valid and is
 * stored and hashed exactly as before. A fixed word, never the draft's text.
 */
export const MARK_NONE_WHY = ['offer'] as const;
export const DraftMarkSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('span'), text: z.string().min(1).max(CAPS.span), by: z.enum(MARK_SOURCE_BY).optional() }),
  z.strictObject({ kind: z.literal('none'), why: z.enum(MARK_NONE_WHY).optional() }),
]);
export type DraftMarkSource = z.infer<typeof DraftMarkSource>;

/**
 * One marked claim: `draft.slice(start, end)` is the claim. Offsets are UTF-16 code units,
 * as JavaScript strings index them and as spans count (`checkSpan`).
 */
export const DraftMark = z.strictObject({
  start: z.int().nonnegative(),
  end: z.int().positive(),
  source: DraftMarkSource,
});
export type DraftMark = z.infer<typeof DraftMark>;

/**
 * Why a ruling's draft parts are refused, beyond the caps and shapes the schemas hold. The
 * `Ruling` schema reports the code as the issue's message, and the plane answers 400 with it
 * as the error code.
 *   - `DRAFT_WITHOUT_RULING`: `draft`, `contextNote` or `draftMarks` on a ruling whose
 *     answer is `null` (the ruler gave no valid ruling, so there is nothing to draft from);
 *   - `MARKS_WITHOUT_DRAFT`: `draftMarks` with no `draft`;
 *   - `MARK_OUT_OF_RANGE`: a mark that is empty or backwards (`end <= start`), or that ends
 *     past the draft's end;
 *   - `MARK_SPLITS_CHARACTER`: a mark that starts or ends between the two halves of a
 *     character outside the Basic Multilingual Plane;
 *   - `MARKS_NOT_SORTED`: a mark that starts before the one before it;
 *   - `MARK_OVERLAP`: a mark that starts inside the one before it;
 *   - `CONTEXT_NOTE_TOO_LONG`: the note's two parts together are over CAPS.contextNote;
 *   - `CONTEXT_NOTE_FORBIDDEN_CHARACTER`: a part holds a character of `DISPLAY_TEXT_FORBIDDEN`;
 *   - `CONTEXT_NOTE_WHITE_SPACE`: a part holds white space other than single spaces between
 *     its words (what `cleanContextNote` would collapse);
 *   - `CONTEXT_NOTE_COMBINING_MARKS`: a part has more than MAX_COMBINING_MARKS combining
 *     marks on one base character;
 *   - `DRAFT_FORBIDDEN_CHARACTER`: the draft holds a character of `DRAFT_FORBIDDEN`;
 *   - `DRAFT_COMBINING_MARKS`: the draft has more than MAX_COMBINING_MARKS combining marks on
 *     one base character;
 *   - `MARK_SOURCE_FORBIDDEN_CHARACTER`: a mark's quoted source is not one line of display
 *     text (a character of `DISPLAY_TEXT_FORBIDDEN`, or too many combining marks on a base);
 *   - `MARK_SOURCES_TOO_LONG`: the marks' quoted sources are over CAPS.markSourceChars
 *     characters together.
 * The alternate draft (X parity, 12/16: the console offers a second version of an X reply) is
 * checked by the same rules as the draft, on its own text and its own marks, with the same
 * codes (the issue's path says `altDraft` or `altDraftMarks`), and three of its own:
 *   - `ALT_WITHOUT_DRAFT`: `altDraft` or `altDraftMarks` on a ruling with no `draft` (an
 *     alternate is a second choice beside a draft, never the only one);
 *   - `ALT_WITHOUT_MARKS`: `altDraft` without `altDraftMarks`, or marks without the alternate:
 *     an alternate goes only with its claims checked;
 *   - `ALT_SAME_AS_DRAFT`: the alternate is the draft again (`sameDraftText`).
 * `MARK_SOURCES_TOO_LONG` counts the draft's and the alternate's quoted sources together: one
 * CAPS.markSourceChars per ruling, whatever it carries.
 * The plane adds one of its own, per ruling: `DRAFT_ON_HELD_ITEM`.
 */
export const DRAFT_CHECK_CODES = [
  'DRAFT_WITHOUT_RULING', 'MARKS_WITHOUT_DRAFT', 'MARK_OUT_OF_RANGE', 'MARK_SPLITS_CHARACTER',
  'MARKS_NOT_SORTED', 'MARK_OVERLAP', 'CONTEXT_NOTE_TOO_LONG', 'CONTEXT_NOTE_FORBIDDEN_CHARACTER',
  'CONTEXT_NOTE_WHITE_SPACE', 'CONTEXT_NOTE_COMBINING_MARKS', 'DRAFT_FORBIDDEN_CHARACTER', 'MARK_SOURCE_FORBIDDEN_CHARACTER',
  'DRAFT_COMBINING_MARKS', 'MARK_SOURCES_TOO_LONG',
  'ALT_WITHOUT_DRAFT', 'ALT_WITHOUT_MARKS', 'ALT_SAME_AS_DRAFT',
] as const;
export type DraftCheckCode = (typeof DRAFT_CHECK_CODES)[number];

const inPair = (s: string, i: number) =>
  i > 0 && i < s.length && /[\uD800-\uDBFF]/.test(s[i - 1]!) && /[\uDC00-\uDFFF]/.test(s[i]!);

/**
 * The marks against their draft: each in range and not empty, on character boundaries,
 * sorted by start and not overlapping (a mark may begin where the one before it ends).
 * Null when they hold. Pure; the edge, the plane's door and the plane's card view all call it.
 */
export function checkDraftMarks(draft: string, marks: readonly Pick<DraftMark, 'start' | 'end'>[]): { code: DraftCheckCode; index: number } | null {
  let prev: Pick<DraftMark, 'start' | 'end'> | null = null;
  for (const [index, m] of marks.entries()) {
    if (!Number.isInteger(m.start) || !Number.isInteger(m.end) || m.start < 0 || m.end <= m.start || m.end > draft.length) return { code: 'MARK_OUT_OF_RANGE', index };
    if (inPair(draft, m.start) || inPair(draft, m.end)) return { code: 'MARK_SPLITS_CHARACTER', index };
    if (prev && m.start < prev.start) return { code: 'MARKS_NOT_SORTED', index };
    if (prev && m.start < prev.end) return { code: 'MARK_OVERLAP', index };
    prev = m;
  }
  return null;
}

/**
 * The context note's own rules beyond its shape: the forbidden characters, canonical white
 * space, the combining-mark cap and the joint length cap. A note `cleanContextNote` returned
 * always passes; a note the cleaner would change does not.
 */
export function checkContextNote(note: { stands: string; wants: string }): { code: DraftCheckCode; part: 'stands' | 'wants' } | null {
  for (const part of ['stands', 'wants'] as const) {
    if (DISPLAY_TEXT_FORBIDDEN.test(note[part])) return { code: 'CONTEXT_NOTE_FORBIDDEN_CHARACTER', part };
    if (NOT_CANONICAL_SPACE.test(note[part])) return { code: 'CONTEXT_NOTE_WHITE_SPACE', part };
    if (MARK_RUN_OVER.test(note[part])) return { code: 'CONTEXT_NOTE_COMBINING_MARKS', part };
  }
  if (note.stands.length + note.wants.length > CAPS.contextNote) return { code: 'CONTEXT_NOTE_TOO_LONG', part: 'wants' };
  return null;
}

/**
 * The first mark whose quoted source is not one line of display text (the note's character
 * rule), or the mark at which the quoted sources pass CAPS.markSourceChars together (D8f).
 * Null when all hold.
 */
export function checkMarkSources(marks: readonly Pick<DraftMark, 'source'>[]): { code: DraftCheckCode; index: number } | null {
  let chars = 0;
  for (const [index, m] of marks.entries()) {
    if (m.source.kind !== 'span') continue;
    if (DISPLAY_TEXT_FORBIDDEN.test(m.source.text) || MARK_RUN_OVER.test(m.source.text)) {
      return { code: 'MARK_SOURCE_FORBIDDEN_CHARACTER', index };
    }
    chars += m.source.text.length;
    if (chars > CAPS.markSourceChars) return { code: 'MARK_SOURCES_TOO_LONG', index };
  }
  return null;
}

/**
 * Whether two drafts say the same thing word for word: equal once white space is collapsed,
 * the ends trimmed and letters lower-cased. An alternate that is the draft again is no choice.
 */
export function sameDraftText(a: string, b: string): boolean {
  const norm = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
  return norm(a) === norm(b);
}

/** The claims marked as having no source, as the draft's own text, in order. */
export function unsourcedClaims(draft: string, marks: readonly DraftMark[]): string[] {
  return marks.filter((m) => m.source.kind === 'none').map((m) => draft.slice(m.start, m.end));
}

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
  /** T4: where the conversation stands and what the other person wants. Content, like the draft. */
  contextNote: ContextNote.optional(),
  /**
   * T4 (P3.3): one mark per factual claim in `draft`, with its source or `none`. Absent: the
   * draft's claims were not checked. Present and empty: checked, and no claim was found.
   */
  draftMarks: z.array(DraftMark).max(CAPS.draftMarks).optional(),
  /**
   * X parity (12/16): a second version of the reply the person may send instead, written by the
   * same drafter call and checked like the draft, on its own (`ALT_*` codes above). Content, like
   * the draft: it lives in the ruling's encrypted content and in no payload field. Absent on every
   * ruling that has none, so such a ruling is exactly what it was.
   */
  altDraft: z.string().max(CAPS.draft).optional(),
  /** The alternate's marks, as `draftMarks` are the draft's. Required with `altDraft`. */
  altDraftMarks: z.array(DraftMark).max(CAPS.draftMarks).optional(),
}).superRefine((r, ctx) => {
  // Each issue's message is its DraftCheckCode: a constant, never content.
  const issue = (code: DraftCheckCode, path: PropertyKey[]) => ctx.addIssue({ code: 'custom', message: code, path });
  if (r.answer === 'null') {
    for (const k of ['draft', 'contextNote', 'draftMarks', 'altDraft', 'altDraftMarks'] as const) if (r[k] !== undefined) issue('DRAFT_WITHOUT_RULING', [k]);
  }
  if (r.altDraft !== undefined || r.altDraftMarks !== undefined) {
    if (r.draft === undefined) issue('ALT_WITHOUT_DRAFT', [r.altDraft !== undefined ? 'altDraft' : 'altDraftMarks']);
    if ((r.altDraft === undefined) !== (r.altDraftMarks === undefined)) issue('ALT_WITHOUT_MARKS', [r.altDraft !== undefined ? 'altDraft' : 'altDraftMarks']);
  }
  if (r.altDraft !== undefined) {
    const bad = checkDraft(r.altDraft);
    if (bad) issue(bad.code, ['altDraft']);
    if (r.draft !== undefined && sameDraftText(r.draft, r.altDraft)) issue('ALT_SAME_AS_DRAFT', ['altDraft']);
    if (r.altDraftMarks !== undefined) {
      // One cap on the other person's quoted words per ruling (review of #12932): the draft's and the alternate's marks
      // TOGETHER, so an alternate never doubles what a ruling may quote. A failure inside the draft's own marks is the
      // draft's issue (reported above); one at or past the alternate's first mark is the alternate's.
      const own = r.draftMarks?.length ?? 0;
      const src = checkMarkSources([...(r.draftMarks ?? []), ...r.altDraftMarks]);
      if (src && src.index >= own) issue(src.code, ['altDraftMarks', src.index - own, 'source', 'text']);
      const marks = checkDraftMarks(r.altDraft, r.altDraftMarks);
      if (marks) issue(marks.code, ['altDraftMarks', marks.index]);
    }
  }
  if (r.contextNote !== undefined) {
    const bad = checkContextNote(r.contextNote);
    if (bad) issue(bad.code, ['contextNote', bad.part]);
  }
  if (r.draft !== undefined) {
    const bad = checkDraft(r.draft);
    if (bad) issue(bad.code, ['draft']);
  }
  if (r.draftMarks !== undefined) {
    const src = checkMarkSources(r.draftMarks);
    if (src) issue(src.code, ['draftMarks', src.index, 'source', 'text']);
    if (r.draft === undefined) issue('MARKS_WITHOUT_DRAFT', ['draftMarks']);
    else {
      const bad = checkDraftMarks(r.draft, r.draftMarks);
      if (bad) issue(bad.code, ['draftMarks', bad.index]);
    }
  }
});
export type Ruling = z.infer<typeof Ruling>;

/** The draft check code among a failed parse's issues, if any (the first), with its path. */
export function draftCheckCodeOf(issues: readonly { code?: string; message: string; path: readonly PropertyKey[] }[]): { code: DraftCheckCode; path: readonly PropertyKey[] } | null {
  for (const i of issues) {
    if (i.code === 'custom' && (DRAFT_CHECK_CODES as readonly string[]).includes(i.message)) return { code: i.message as DraftCheckCode, path: i.path };
  }
  return null;
}

export const RulingsPost = z.strictObject({ rulings: z.array(Ruling).min(1).max(CAPS.rulingsPerPost), witness: Witness.optional() });
/** The rulings post as it was before the witness fields. */
export const RulingsPostUnwitnessed = RulingsPost.omit({ witness: true });

/** Why a seat holds an item: the extractor flagged an instruction, or a code check (trigger) fired. */
export const HOLD_REASONS = ['instruction', 'trigger'] as const;
export const HoldReason = z.enum(HOLD_REASONS);

/**
 * GAP-191: where a hold points when it has no exact instruction quote (the extractor's span
 * was not in the body, or the hit was in a thread message, not in the item's own body): a
 * hash of that stretch of the body, keyed on the edge (so it cannot be matched against
 * guessed text), and its offsets. No text.
 */
export const HoldRef = z.strictObject({
  hash: hex256,
  start: z.int().nonnegative(),
  end: z.int().positive(),
}).refine((r) => r.end > r.start, { message: 'ref end must be after start' });
export type HoldRef = z.infer<typeof HoldRef>;

/**
 * One hold from the edge: the item, why, and EITHER the instruction span (content, encrypted
 * at the plane) OR, when there is no exact quote of it, a `ref` (a hash and offsets, no text;
 * GAP-191). Exactly one of the two.
 */
export const Hold = z.strictObject({ itemId: uuid, reason: HoldReason, span: Span.optional(), ref: HoldRef.optional() })
  .refine((h) => (h.span === undefined) !== (h.ref === undefined), { message: 'a hold carries exactly one of span and ref' });
export type Hold = z.infer<typeof Hold>;
export const HoldsPost = z.strictObject({ holds: z.array(Hold).min(1).max(CAPS.holdsPerPost), witness: Witness.optional() });
/** The holds post as it was before the witness fields. */
export const HoldsPostUnwitnessed = HoldsPost.omit({ witness: true });

/**
 * `silent` (T4 P5, the silent tenth): the ruling was drawn by the sampler. It is stored like
 * any ruling, gets no card, and is shown nowhere before its outcome. Its reason is
 * `spot-check` and it never shows its ruling. A verifier built before P5 refuses the value
 * by name.
 */
export const VERDICTS = ['settle', 'batch', 'card', 'held', 'drop', 'silent'] as const;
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
export const CARD_STATES = ['open', 'deferred', 'parked', 'done', 'declined', 'expired', 'closed'] as const;
export type CardState = (typeof CARD_STATES)[number];

/**
 * Vocabulary version 8 (12/14, founder: "build the queue close for answered cards"): why the PLANE closed a card that the
 * person did not mark (`card.closed`). One word: `answered-in-channel`, the edge read that the person had already answered
 * the item in the channel itself, by hand (on X: his own reply to the post). It is not the person's verdict and is
 * counted as none: no answer, no mark, no check, no case.
 */
export const CARD_CLOSE_REASONS = ['answered-in-channel'] as const;
/**
 * The channels whose cards the plane may close (vocabulary version 8): X only, the one channel whose sweep reads the
 * person's own replies. Core's fold refuses a close on any other channel's item, so the verifier does too.
 */
export const CARD_CLOSE_CHANNELS = ['x'] as const;
export type CardCloseReason = (typeof CARD_CLOSE_REASONS)[number];
/** The route a seat asks the plane to close cards on (vocabulary version 8). Not a witnessed route. */
export const CARD_CLOSES_ROUTE = '/v1/cards/close';
/** At most this many items in one `POST /v1/cards/close`. */
export const CARD_CLOSES_PER_POST = 100;
/**
 * One close the edge asks for: the plane's own item id and the reason word. Nothing else: no text, no channel id, no
 * handle. Strict, so nothing else can ride in.
 */
export const CardClose = z.strictObject({ itemId: uuid, reason: z.enum(CARD_CLOSE_REASONS) });
export type CardClose = z.infer<typeof CardClose>;
export const CardClosesPost = z.strictObject({ closes: z.array(CardClose).min(1).max(CARD_CLOSES_PER_POST) })
  .refine((b) => new Set(b.closes.map((c) => c.itemId)).size === b.closes.length, { message: 'an item is named once', path: ['closes'] });
export type CardClosesPost = z.infer<typeof CardClosesPost>;
/**
 * Reply proof (12/16, founder: "match the console's"): the edge says, for an X item he answered on X himself, where his
 * reply is and whether he edited it. A CARD NOTE on the plane, not a ledger event: no vocabulary version, nothing the
 * verifier reads, and nothing in the log. Not a witnessed route. Built from read 5 (his own replies), no new X read.
 */
export const CARD_PROOFS_ROUTE = '/v1/cards/proof';
/** At most this many items in one `POST /v1/cards/proof`. */
export const CARD_PROOFS_PER_POST = 100;
/**
 * The link to HIS OWN reply, and nothing else: `https://x.com/<handle>/status/<status id>`, the handle 1 to 15 of
 * `[A-Za-z0-9_]`, the id a snowflake (1 to 20 digits, no leading zero). No query, no fragment, no other host or path.
 */
export const X_REPLY_URL = /^https:\/\/x\.com\/[A-Za-z0-9_]{1,15}\/status\/[1-9][0-9]{0,19}$/;
/** One proof: the plane's own item id, the link to his reply, and whether he edited it. Strict: nothing else rides in. */
export const CardProof = z.strictObject({ itemId: uuid, url: z.string().max(64).regex(X_REPLY_URL), edited: z.boolean() });
export type CardProof = z.infer<typeof CardProof>;
export const CardProofsPost = z.strictObject({ proofs: z.array(CardProof).min(1).max(CARD_PROOFS_PER_POST) })
  .refine((b) => new Set(b.proofs.map((c) => c.itemId)).size === b.proofs.length, { message: 'an item is named once', path: ['proofs'] });
export type CardProofsPost = z.infer<typeof CardProofsPost>;
/** Why a card was updated in place. */
export const CARD_UPDATE_REASONS = ['ruling', 'held', 'released', 'changed'] as const;

/**
 * T4 P5: outcomes (spec `2026-12-03-t4-p5-outcomes-spec.md`, sections 2 and 3).
 *
 * How far a sent reply is from its draft, as one of three classes. Only the class and the
 * integer distance ever leave the machine (F4): no text, no token, no length, no hash of the
 * sent text.
 */
export const DRAFT_CLASSES = ['as-written', 'edited', 'rewritten'] as const;
export const DraftClass = z.enum(DRAFT_CLASSES);
export type DraftClass = z.infer<typeof DraftClass>;

/**
 * The outcome names core gives a meaning beyond the manifest's: a reply; none by the due
 * date; and `gone` (review of 12/3, M4): an invite that left the invitation list and is not
 * in connections. The sender may have withdrawn it, so `gone` is not by itself the person's
 * act: it decides no pattern case without the person's own mark or one-tap answer (`adapt.ts`).
 */
export const OUTCOME_REPLIED = 'replied';
export const OUTCOME_NO_REPLY = 'no-reply';
export const OUTCOME_GONE = 'gone';

/**
 * One observed outcome as the edge posts it. Ids, enums, a time and one integer: there is no
 * field here that could carry text or a length, and the object is strict. Whether the class
 * fits the distance, and every rule that needs the ruling, is checked per outcome
 * (`outcomeRefusal`), so one bad outcome rejects only itself.
 */
export const Outcome = z.strictObject({
  itemId: uuid,
  rulingId: hex256,
  outcome: segment,
  basis: OutcomeBasis,
  /** The edge's clock, at the page read, in whole seconds (L9): a fraction of a second is refused (`toWholeSecond`). */
  observedAt: z.string().regex(WHOLE_SECOND),
  draftClass: DraftClass.optional(),
  distancePct: z.int().min(0).max(100).optional(),
});
export type Outcome = z.infer<typeof Outcome>;

export const OutcomesPost = z.strictObject({ outcomes: z.array(Outcome).min(1).max(CAPS.outcomesPerPost), witness: Witness.optional() });
export type OutcomesPost = z.infer<typeof OutcomesPost>;
/** The outcomes post as it was before the witness fields. */
export const OutcomesPostUnwitnessed = OutcomesPost.omit({ witness: true });

/** Why one outcome is refused (spec 3.1). The first two are the plane's lookups; the rest are `outcomeRefusal`'s. */
export const OUTCOME_REJECT_CODES = [
  'UNKNOWN_ITEM', 'UNKNOWN_RULING', 'OUTCOME_NOT_IN_MANIFEST', 'OUTCOME_BEFORE_RULING', 'OUTCOME_IN_FUTURE',
  'OUTCOME_BEFORE_DUE', 'RULING_VOIDED', 'DRAFT_CLASS_NOT_ALLOWED', 'CLASS_DISTANCE_MISMATCH',
] as const;
export type OutcomeRejectCode = (typeof OUTCOME_REJECT_CODES)[number];

/** Why the sampler drew a ruling. One reason in T4. */
export const CHECK_DRAW_REASONS = ['silent'] as const;

/**
 * Why an epoch was abandoned (`epoch.abandoned`; review of 12/3): the operator turned the
 * sampler off while the epoch was open, or the ledger no longer holds the epoch's seed. A
 * closed list: nothing else ends an epoch without revealing its seed.
 */
export const EPOCH_ABANDON_REASONS = ['operator-stop', 'seed-lost'] as const;
export type EpochAbandonReason = (typeof EPOCH_ABANDON_REASONS)[number];

/** The one-tap card's question (spec 5.3): was the mismatch deliberate? */
export const CARD_ASKS = ['deliberate'] as const;

/**
 * The picks the one-tap card offers (spec 5.3): `one-off` is not offered; `exception` covers
 * it. `label-wrong` is button 3, "a slip" ("not what I meant to do"; "I had not got to it").
 */
export const ONE_TAP_PICKS = ['rule-wrong', 'exception', 'label-wrong'] as const satisfies readonly RereadPick[];

/** Which of the two shaped a recommendation (C7): the evidence, or the person's past choices. */
export const SHAPED_BY = ['evidence', 'choices'] as const;
export type ShapedBy = (typeof SHAPED_BY)[number];

/** The only kinds whose recommendation may adapt (spec 7.3). An allowlist of two: never `dm`, never `comment`. */
export const ADAPT_KINDS: readonly string[] = ['invite', 'follower'];
