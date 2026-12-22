import { z } from 'zod';
import { CHANNELS } from './ids.ts';
import { p } from './payload.ts';
import {
  Answer, CAPS, CARD_ASKS, CARD_CLOSE_REASONS, CARD_UPDATE_REASONS, CHECK_DRAW_REASONS, CHECK_OUTCOMES, DRAFT_CLASSES, EDGE_CHECK_CODES, EPOCH_ABANDON_REASONS, HOLD_REASONS,
  OUTCOME_BASES, PATTERN_MUTUALS, REREAD_PICKS, SHAPED_BY, VERDICTS, VERDICT_REASONS, WHOLE_SECOND,
} from './wire.ts';
import { draftClassRefusal } from './outcome.ts';
import { EPOCHS_MAX, PER_MILLE_MAX } from './sampler.ts';
import { REPLAY_ITEMS_MAX, REPLAY_KINDS, REPLAY_STARTED_MAX, replayArithmeticProblem } from './replay.ts';
import { SKIP_CODES, SKIP_COUNT_MAX, SKIP_SECTIONS, skipsFormProblem } from './skips.ts';
import { KILL_SWITCH_FLIPS_MAX, KILL_SWITCH_SCOPES } from './killswitch.ts';
import { REDRAFT_RESULTS, REDRAFT_VERSION_MAX, REDRAFTS_PER_CARD_MAX } from './redraft.ts';
import { EDIT_SOURCES, EDITS_PER_CARD_MAX, editClassAgrees } from './edit.ts';

/**
 * The closed event vocabulary, version 1 (design, "Event vocabulary and plane schema",
 * plus the Drafts group of unit 13). An event type not listed here is refused. A listed
 * type whose milestone has not come is `reserved`: it is part of the vocabulary (so
 * adding its payload later is not a version bump) but appending one is refused until
 * its payload is defined.
 *
 * A field added to a defined payload (T4: `hasContextNote` and `unsourcedMarks` on
 * `ruling.recorded`) is optional and is left out when it has nothing to say, so the
 * version stays 1: every event written before the field existed validates and hashes
 * unchanged, and an export made before it verifies unchanged. A verifier built before the
 * field refuses an event that carries it (payloads are strict), never silently; since the
 * review of 12/3 `validateEvent` names the keys it does not know (`unrecognised key(s): …`),
 * so the report says why. (As first written: "the export header has no revision an older
 * verifier could compare: its header is strict and its versions are literals, so a new header
 * field or a bumped number would make an older verifier refuse every new export, with or
 * without the fields." That is no longer how a ledger exports. The export's format number is
 * now chosen PER LOG, by what the log holds: a log with nothing of a newer format keeps the
 * older number and an older verifier still reads it, and a log that holds a field an older
 * verifier cannot fold takes a number that verifier refuses by name, in one line.)
 *
 * T4 P5 (outcomes and learning) follows both rules. It gives payloads to four names that
 * were reserved (`outcome.observed`, `check.drawn`, `epoch.opened`, `epoch.closed`) and adds
 * no name, so the version stays 1. It adds optional fields to two defined payloads
 * (`verdict.issued`: `patternKey`, `evidenceAction`, `shownAction`, `shapedBy`;
 * `card.opened`: `ask`) and one value to an enum (`verdict.issued.verdict`: `silent`). None
 * is ever written as `null`, `false` or a default: an event that has nothing to say in a
 * field leaves it out, so every earlier event validates and hashes as it did. A verifier
 * built before P5 refuses an event that carries a new field or the `silent` value, by name.
 *
 * VERSION 2 (12/3, after the review of the plane's sampler). One NAME was added:
 * `epoch.abandoned`. No reserved name fits it, and a name the vocabulary never listed is not
 * covered by either rule above, so the version is 2. Nothing else changed: every version-1
 * event validates, hashes and folds exactly as it did, and a version-1 log is a version-2 log.
 * `vocabularyVersionOf(types)` gives the LOWEST version that holds a log's event types (1
 * unless it holds an `epoch.abandoned`): an export states that number, so a log with no such
 * event has the header it always had and an older verifier still reads it. The same review
 * added one optional field under the first rule (`item.observed`: `manifestListed`).
 * Piece F (the adapting recommendation) added one more under the same rule
 * (`item.observed`: `patternFields`, written only while adaptation is on).
 *
 * T4 P5, piece I (the baseline replay) gives a payload to one more reserved name,
 * `replay.run`, under the same rule as P5's first four: no name is added, so the version
 * stays 2, a log with no `replay.run` is untouched, and `vocabularyVersionOf` does not read
 * it (a version-1 log with a `replay.run` still says 1: the name was always in version 1).
 * A verifier built before it refuses the event by name (`replay.run is reserved`).
 *
 * VERSION 3 (12/5, batch F6 of the second look). Two NAMES were added: `adapt.started` and
 * `adapt.stopped`, written by the ledger when its adaptation is switched on or off. Nothing
 * else changed: a version-2 log is a version-3 log, and `vocabularyVersionOf` says 3 only
 * for a log that holds one of them. The same batch added one optional key under the first
 * rule (`item.observed.patternFields.sender`) and made `mutuals` optional beside it (a
 * follower has a sender and no mutual line); `patternFields` is still never empty.
 *
 * VERSION 4 (12/5, the edge as witness, piece 1). Two NAMES were added. `receipt.issued`:
 * written by the ledger as the last event of a seat's write; its hash is the RECEIPT the
 * seat is given. `log.restored`: the ledger says its log was restored from a backup, so
 * receipts it gave out after that backup are not in it. Nothing else changed: a version-3
 * log is a version-4 log, and `vocabularyVersionOf` says 4 only for a log that holds one of
 * the two. The same piece added two optional fields under the first rule (`item.observed`:
 * `nonce` and `after`), each left out when it has nothing to say. Nothing writes any of
 * these yet.
 *
 * The keyed content hash (12/7) added one optional field under the first rule
 * (`item.observed`: `contentKeyed`, written only as `true`). No name was added, so the
 * version stays 4 and `vocabularyVersionOf` does not read it: every earlier event validates
 * and hashes as it did. A verifier built before the field refuses an event that carries it,
 * by name (`unrecognised key(s): contentKeyed`); so that it never gets that far, a ledger
 * exports a log that holds the marker under a format number of its own (4), which that
 * verifier refuses whole: "a newer export".
 *
 * VERSION 5 (12/10, the queue skip line; cutover piece B1). One NAME was added:
 * `skips.reported`, written by a seat at the end of every sweep: per section and code, how many
 * page elements the sweep could not make an item of. Counts and closed words only. Nothing else
 * changed: a version-4 log is a version-5 log, and `vocabularyVersionOf` says 5 only for a log
 * that holds one. A verifier that reads versions 1 to 4 (0.17.0 and before) refuses a version-5
 * export WHOLE at its header: "cannot verify: not a readable export ... vocabularyVersion", no check run, and its last
 * line says "result: FAILED" with exit 1 (run 12/10 on a real export of the new build). That reads as a failure to the
 * person, so the verifier that reads version 5 (0.18.0) is published BEFORE any ledger writes the event.
 *
 * VERSION 6 (12/11, GAP-193(e), the kill switch; `killswitch.ts`). Two names that were RESERVED since version 1 get
 * payloads: `killswitch.on` and `killswitch.off`. Under the first rule above that would not be a bump (piece I did it for
 * `replay.run`), but a verifier that reads versions 1 to 5 would then fold such a log and stop mid-way at "killswitch.on
 * is reserved", a failed check that reads as a dishonest ledger. So a log that holds either event states version 6, and
 * every verifier from 0.18.0 on refuses it whole in one line ("a newer export (event vocabulary 6)"). Nothing else
 * changed: a version-5 log is a version-6 log, and `vocabularyVersionOf` says 6 only for a log that holds one. Both are
 * PERSON events only (narrower than the design's D6, which lets a seat raise the switch: nothing in this vocabulary
 * gives a seat that, so a seat cannot flip it either way). The verifier that reads version 6 (0.20.0) is published
 * BEFORE any ledger writes either event.
 *
 * VERSION 7 (12/12, cutover gap C6: re-draft from a note; `redraft.ts`). Two names RESERVED since version 1 (the Drafts
 * group of unit 13) get payloads: `draft.redraft_requested` (person) and `draft.redrafted` (seat). For the kill switch's
 * reason a log that holds either states version 7, and every verifier from 0.18.0 on refuses it whole in one line. Both
 * carry ids, a version and (the seat's) a closed result word; the note and the new draft are CONTENT, encrypted, never in
 * the payload. `draft.redrafted`'s content went from `required` to `optional` (nothing was ever written under the reserved
 * name): a re-draft that was not made has none. Nothing else changed: a version-6 log is a version-7 log. The verifier
 * that reads version 7 (0.21.0) is published BEFORE any ledger writes either event.
 * The same version (cutover gap C7, edit on the card; `edit.ts`) gives a payload to a third reserved name of the Drafts
 * group, `draft.edited`, before 0.21.0 was published, so one verifier release reads all three. Its actors narrow from
 * `seat`, `plane` to `plane` (the card's edit; an edit seen in the channel by a seat is not built) and its content from
 * `required` to `optional` (none for an edit back to the draft).
 *
 * VERSION 8 (12/14, the founder: "build the queue close for answered cards"). One NAME was added: `card.closed`, written by
 * the PLANE when a seat says the person already answered the card's item in the channel itself, by hand (the X sweep reads
 * his own replies). No reserved name fits it (a close that is nobody's verdict), so the version is 8. It closes an open,
 * unheld card that is not a one-tap card; it is NOT the person's act: no answer, no mark, no check outcome and no
 * adaptation case reads it (they read `card.acted`, `check.answered` and `check.reread`, and a card's `done` state), and an
 * unanswered blind check on the card is dropped exactly as an expiry drops it. Ids, a closed reason word, the dropped flag
 * and the seat that asked; no content. Nothing else changed: a version-7 log is a version-8 log, and `vocabularyVersionOf`
 * says 8 only for a log that holds one. A verifier that reads versions 1 to 7 (0.21.0 and before) refuses a version-8 log
 * whole in one line ("a newer export (event vocabulary 8)"): the verifier that reads it (0.22.0) is published BEFORE any
 * ledger writes one (the plane writes it only while BANTUO_CARD_CLOSE is on).
 *
 * VERSION 9 (12/22, per-party keys P4: erase one third party).
 * A name RESERVED since version 1, `key.shredded`, gets a payload: a party's key was destroyed, so every content sealed
 * under it is unreadable for good. The key's random id, the word `party`, and the hashes of the act and the assertion the
 * person approved it with. NOTHING ELSE: no item, no card, no count, no party. And nothing of the erased party's cards is
 * written beside it (their cards leave the queue on the plane's side and expire at their own due dates), because events
 * naming those items next to this one would group one party's items for anyone who holds the export. Its actor widens from
 * `plane` to `person` and `plane`: the person erases (with a passkey, both hashes set); the plane only applies an erase
 * AGAIN to a log that was put back from a backup (both hashes null, and only after a `log.restored`). Nothing else changed:
 * a version-8 log is a version-9 log, and `vocabularyVersionOf` says 9 only for a log that holds one. The verifier that
 * reads version 9 (0.24.0) is published BEFORE any ledger writes one (the plane writes it only while BANTUO_PARTY_ERASE is on).
 */
export const VOCABULARY_VERSION = 9;
/** The vocabulary versions this code reads. A version-1 log has no `epoch.abandoned`; a version-2 log has no `adapt.started` or `adapt.stopped`; a version-3 log has no `receipt.issued` or `log.restored`; a version-4 log has no `skips.reported`; a version-5 log has no `killswitch.on` or `killswitch.off`; a version-7 log has no `card.closed`; a version-8 log has no `key.shredded`. */
export const VOCABULARY_VERSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
/** The most restores one log may record (`log.restored`). */
export const LOG_RESTORES_MAX = 1000;
/** What a `key.shredded` destroyed the key of (vocabulary version 9). */
export const KEY_SHRED_SCOPES = ['party'] as const;
/** The most times a log may switch adaptation. */
export const ADAPT_SWITCHES_MAX = 10_000;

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
    /**
     * T4 P5 (review of 12/3): the ledger says the manifest is on its accepted list. Optional,
     * and written only as `true`: an item under a manifest that is not listed, and every item
     * written before the field existed, has exactly the payload it had. Only a ruling on an
     * item that carries it can be drawn (`eligible`: `listed`); the verifier reads it here,
     * since it cannot know the ledger's list. A seat cannot set it: the ledger builds the payload.
     */
    manifestListed: z.literal(true).optional(),
    /**
     * T4 P5 (piece F, spec 7.1): the page facts the item's pattern key is made from, as the
     * seat's digest gave them (`ItemDigest.patternFields`): an invite's `mutuals`, `yes` or
     * `no`. Optional, written only when the ledger's adaptation is on and the digest carried
     * the fact, and never empty: every other item has exactly the payload it had. A closed
     * enum in the payload, not content: the verifier reads it here to recompute the key
     * (check 10). It is never evidence and is on no card.
     */
    patternFields: z.strictObject({
      mutuals: z.enum(PATTERN_MUTUALS).optional(),
      // D4 (12/5; A-3 after the review of F6): the item's sender BUCKET, one byte as 2 hex characters (never a per-person key): a window holds one case per bucket.
      sender: p.senderBucket().optional(),
    }).refine((f) => f.mutuals !== undefined || f.sender !== undefined, { message: 'patternFields is never empty' }).optional(),
    /**
     * The edge as witness (12/5): 32 random bytes the EDGE made for a new item, before it sent
     * it. The item's id is then a hash of them (`itemIdOf2`), so the ledger does not choose
     * the id. Optional, on an item's FIRST observation only: every other item has exactly the
     * payload it had. The fold refuses a nonce whose hash is not the item's id.
     */
    nonce: p.hex256().optional(),
    /**
     * The edge as witness (12/5): the RECEIPT the seat held when it sent this observation (the
     * hash of a `receipt.issued` of that seat, earlier in the log). Optional: left out when
     * the seat held none. The fold refuses one that names no receipt of the seat. A ruling on
     * this observation can be silent only when that receipt covers the commitment of its
     * epoch's seed (`seedAnchored`, decided when the ruling is recorded).
     */
    after: p.hex256().optional(),
    /**
     * The keyed content hash (12/7): the seat's edge said this observation's `contentHash` is
     * keyed under a key only the edge holds (`ItemDigest.contentKeyed`). Optional, written
     * only as `true`: an observation without it, and every one written before the field
     * existed, has exactly the payload it had, and its hash is read as UNKEYED (someone who
     * can guess the item's text can confirm it from the log). It is the edge's word: neither
     * the ledger nor a verifier can check it. A ruling's `contentHash` is keyed exactly when
     * its observation's is (they are equal), so `ruling.recorded` carries no marker.
     */
    contentKeyed: z.literal(true).optional(),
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
    /**
     * T4 (P3.1): the ruling's content holds a context note. Optional, and written only when
     * true: a ruling without a note has exactly the payload it had before T4, so every
     * earlier event still validates and hashes as it did. Absent reads as false.
     */
    hasContextNote: z.literal(true).optional(),
    /**
     * T4 (P3.3): how many of the draft's marks have no source. Optional, and written only
     * when the ruling carried `draftMarks` (0 then means: checked, every claim sourced).
     * Absent: the draft's claims were not checked, or there is no draft.
     */
    unsourcedMarks: z.int().min(0).max(CAPS.draftMarks).optional(),
  })
    // Review of 12/3 (L6): the event refuses what the wire refuses, for the T4 fields. Both
    // rules name only fields no event had before T4, so every earlier event still validates
    // (a pre-T4 `null` answer with `hasDraft: true` was allowed on the wire then, and still
    // validates here).
    .refine((r) => r.unsourcedMarks === undefined || r.hasDraft, {
      message: 'unsourcedMarks without a draft', path: ['unsourcedMarks'],
    })
    .refine((r) => r.answer !== 'null' || (r.hasContextNote === undefined && r.unsourcedMarks === undefined), {
      message: 'a context note or marks on a null answer', path: ['answer'],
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
  /**
   * `showsRuling` is the verdict table's "Card shows the ruling?" column. T1 to T3 wrote
   * false on every verdict (every card was blind). T4 (P4): true for a `card` verdict on an
   * item whose manifest declares a card shape for its kind: the card is SHOWN, with its
   * proposal at once. The fold reads it (`rulingIsShown`): a shown ruling takes no
   * `check.answered`, its `card.acted` needs no check, and its `card.expired` drops none.
   * No payload changed shape, so the vocabulary stays at version 1.
   */
  'verdict.issued': z.strictObject({
    rulingId: p.hex256(),
    verdict: z.enum(VERDICTS),
    reason: z.enum(VERDICT_REASONS),
    showsRuling: z.boolean(),
    /**
     * T4 P5 (C7, spec 7.4): the adapting recommendation's ledger line. The four are written
     * together, and only for an invite or follower ruling once adaptation is on; absent
     * means `evidence` (every event before P5). `evidenceAction` is the ruling's own action,
     * `shownAction` the one the card shows first, `shapedBy` which of the two shaped it.
     * A field on a verdict, never a ruling: `ruling.recorded` is not touched by it.
     */
    patternKey: p.segment().optional(),
    evidenceAction: p.segment().optional(),
    shownAction: p.segment().optional(),
    shapedBy: z.enum(SHAPED_BY).optional(),
  })
    .refine((v) => new Set([v.patternKey, v.evidenceAction, v.shownAction, v.shapedBy].map((x) => x === undefined)).size === 1, {
      message: 'patternKey, evidenceAction, shownAction and shapedBy are written together', path: ['patternKey'],
    })
    // A silent ruling is never shown, and is silent for one reason (spec 3.3).
    .refine((v) => v.verdict !== 'silent' || (v.showsRuling === false && v.reason === 'spot-check'), {
      message: 'a silent verdict never shows its ruling and has the reason spot-check', path: ['verdict'],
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
  /**
   * Vocabulary version 6 (GAP-193(e)): the person turned a kill switch on, for `scope` (`person`: every channel; or one
   * channel). `n` is the scope's switch count after this one (odd: on; the key is `killswitch:<scope>:<n>`). A stop is
   * free: no passkey. No content.
   */
  'killswitch.on': z.strictObject({
    scope: z.enum(KILL_SWITCH_SCOPES),
    n: z.int().min(1).max(KILL_SWITCH_FLIPS_MAX),
  }),
  /**
   * Vocabulary version 6 (GAP-193(e)): the person turned the switch for `scope` off again (`n` even). Widening what Bantuo
   * may do, so it is an act approved with a passkey (I5), recorded as `hold.released` records its release: the act's hash
   * and the assertion's hash. No content.
   */
  'killswitch.off': z.strictObject({
    scope: z.enum(KILL_SWITCH_SCOPES),
    n: z.int().min(2).max(KILL_SWITCH_FLIPS_MAX),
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
    /**
     * T4 P5 (spec 5.3): the one-tap card a silent mismatch opens. Optional, and written only
     * on that card, so every other `card.opened` has exactly the payload it had.
     */
    ask: z.enum(CARD_ASKS).optional(),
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
   * (from the kind's answer set; on a T4 shown card, the manifest MARK they pressed, such as
   * `replied`), `answerAction` the kind's action it means (null for a mark that names none), and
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
   * Vocabulary version 8: the PLANE closed the card because a seat said the person already answered its item in the
   * channel itself, by hand (`reason`; on X, his own reply). Not the person's act and never counted as one. `checkDropped`
   * as on `card.expired`: an unanswered blind check is dropped, never read as agreement. `seatId` is the seat that asked.
   * No content. The key is `card-closed:<cardId>`.
   */
  'card.closed': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256().nullable(),
    reason: z.enum(CARD_CLOSE_REASONS),
    checkDropped: z.boolean(),
    seatId: p.uuid(),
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
  /**
   * T4 P5 (spec 3.3): what a sweep saw happen after a ruling, read from the page by pack
   * code (never by a model; A4). Ids, enums, a time and one integer: an outcome carries no
   * text, no length and no hash of text (F4). `outcomeActions` is the kind's actions the
   * outcome matches, copied from the manifest by the plane (the way `check.answered` carries
   * `answerAction`), so the fold needs no manifest; it may be empty. `draftClass` and
   * `distancePct` come together, only on a `replied` read on a `thread`. `patternKey` is
   * written when the ruling's verdict has one.
   */
  'outcome.observed': z.strictObject({
    itemId: p.uuid(),
    rulingId: p.hex256(),
    outcome: p.segment(),
    basis: z.enum(OUTCOME_BASES),
    outcomeActions: z.array(p.segment()).max(CAPS.actionsPerKind),
    /** The edge's clock, at the page read, in whole seconds (review of 12/3, L9). */
    observedAt: p.timestamp(),
    /** The seat that observed it; equal to the event's actor id. */
    seatId: p.uuid(),
    draftClass: z.enum(DRAFT_CLASSES).optional(),
    distancePct: z.int().min(0).max(100).optional(),
    patternKey: p.segment().optional(),
  }).refine((o) => draftClassRefusal(o) === null, { message: 'class and distance do not fit', path: ['draftClass'] })
    .refine((o) => WHOLE_SECOND.test(o.observedAt), { message: 'observedAt is in whole seconds', path: ['observedAt'] }),
  /**
   * T4 P5 (spec 4.3): the sampler drew this ruling. Written by the plane in the ruling's own
   * transaction, after `ruling.recorded` and before `verdict.issued`, whose verdict is then
   * `silent`. `dueAt` dates the "no reply" outcome, since a silent ruling has no card.
   */
  'check.drawn': z.strictObject({
    rulingId: p.hex256(),
    itemId: p.uuid(),
    decisionType: p.decisionType(),
    epoch: z.int().min(1).max(EPOCHS_MAX),
    reasons: z.array(z.enum(CHECK_DRAW_REASONS)).min(1).max(CHECK_DRAW_REASONS.length),
    dueAt: p.timestamp(),
  }),
  /**
   * T4 P5 (spec 4.2): an epoch opens with the hash of its seed and its rate. The seed itself
   * is in no event until `epoch.closed`. The hash is bound to the person and the epoch
   * (`seedHash(seed, personId, epoch)`); the rate is at most `PER_MILLE_MAX` (200).
   */
  'epoch.opened': z.strictObject({
    epoch: z.int().min(1).max(EPOCHS_MAX),
    seedHash: p.hex256(),
    /**
     * Second look of 12/4 (V4): the hash of the NEXT epoch's seed (`seedHash(seed, personId,
     * epoch + 1)`). The ledger makes and seals that seed when it opens this epoch, so the next
     * week's draws are fixed before the week begins. The fold requires the next `epoch.opened`
     * to carry this hash as its `seedHash`. Changed in place under the current vocabulary
     * version: no `epoch.opened` was ever written to a live log.
     */
    nextSeedHash: p.hex256(),
    silentPerMille: z.int().min(0).max(PER_MILLE_MAX),
  }),
  /** T4 P5: the epoch closes and its seed (32 bytes, hex) is revealed, so every draw in it can be redone. */
  'epoch.closed': z.strictObject({
    epoch: z.int().min(1).max(EPOCHS_MAX),
    seed: p.hex256(),
  }),
  /**
   * T4 P5 (review of 12/3): an epoch ends WITHOUT its seed. `operator-stop`: the sampler was
   * turned off while the epoch was open. `seed-lost`: the ledger cannot open the epoch's seed.
   * No seed is in the payload: an abandoned epoch's draws can never be redone, so none of its
   * checks is ever counted (the fold leaves every one of them out), no ruling is drawn in it
   * after this event, and the next epoch may open.
   */
  'epoch.abandoned': z.strictObject({
    epoch: z.int().min(1).max(EPOCHS_MAX),
    reason: z.enum(EPOCH_ABANDON_REASONS),
  }),
  /**
   * Vocabulary version 3 (12/5): the ledger's adaptation was switched ON (`adapt.started`) or
   * OFF (`adapt.stopped`). `n` counts the switches of the log from 1: odd ones start, even
   * ones stop. Written by the ledger, before the first verdict it writes under the new
   * setting. Without them a log could not tell "adaptation was turned off" from "keys were
   * left out to steer a window", so turning it off after it was on failed check 10.
   */
  // A-10 (after the review of F6): a start says under which version of the window's rule the ledger adapts from here on (`ADAPT_RULE_VERSION`).
  'adapt.started': z.strictObject({ n: z.int().min(1).max(ADAPT_SWITCHES_MAX), ruleVersion: z.int().min(1).max(1000) }),
  'adapt.stopped': z.strictObject({ n: z.int().min(1).max(ADAPT_SWITCHES_MAX) }),
  /**
   * Vocabulary version 4 (12/5, the edge as witness): the last event of a seat's write. The
   * RECEIPT the seat is given is this event's `hash`, and nothing else: no sequence number,
   * no count and no time is in it. `nonce` is 32 random bytes the LEDGER makes, so a seat
   * that holds the previous hash cannot recompute this one, and cannot tell from it how many
   * events the ledger wrote in between. `post` is a UUID the seat makes per request and
   * sends again on a retry (the key is `receipt:<seatId>:<post>`, so a retry writes nothing).
   * A receipt binds every event at or before it. It is not signed.
   * `unknownAfter`, optional and left out when there is nothing to say: a receipt the seat
   * presented that this log does not hold (the seat had got further than a restored log).
   * The fold records it, and refuses one that names a receipt the log does hold.
   */
  'receipt.issued': z.strictObject({ seatId: p.uuid(), post: p.uuid(), nonce: p.hex256(), unknownAfter: p.hex256().optional() }),
  /**
   * Vocabulary version 4 (12/5): the ledger says this log was RESTORED from a backup. `n`
   * counts the restores of the log from 1. It holds nothing else: its place in the chain is
   * the cut (the event before it is the last that survived), and a backup time would be the
   * ledger's word. The fold records where each one stands; no rule reads it yet.
   */
  'log.restored': z.strictObject({ n: z.int().min(1).max(LOG_RESTORES_MAX) }),
  /**
   * Vocabulary version 9 (12/22, per-party keys P4): one party's key was destroyed (`what`: only a party's, for now).
   * `keyId` is the key's random id: it says nothing of whose key it was, and no item names it (an item's link to its key is
   * sealed). Both hashes when the person approved it with a passkey; both null when the ledger applied an erase again after a
   * restore. The key: `key-shredded:<keyId>`, so a key is destroyed once.
   */
  'key.shredded': z.strictObject({
    keyId: p.uuid(),
    what: z.enum(KEY_SHRED_SCOPES),
    actHash: p.hex256().nullable(),
    assertionHash: p.hex256().nullable(),
  }).refine((e) => (e.actHash === null) === (e.assertionHash === null), { message: 'an act and its assertion come together', path: ['assertionHash'] }),
  /**
   * T4 P5, piece I (spec section 8, F12; `replay.ts`): one baseline replay, as COUNTS. The
   * edge ruled `items` already-resolved turns of conversations it holds, twice (run A, run B),
   * and says on how many the two runs gave the same would-be action (`agreeAB`), on how many
   * each matched what the person did (`agreePersonA`, `agreePersonB`), and how many of the
   * turns the person answered (`personReplied`). Ids, enums, hashes, whole numbers and a
   * time: no text, no length, no item id. ONE tuple hash (changed after the review of 12/3:
   * the edge posts the tuple itself and the ledger hashes it, so run A and run B are runs of
   * one tuple by construction, and the hash is the ledger's own; the tuple's parts are a
   * model name and versions, which a payload may not hold, so only the hash is written). The
   * counts add up (`replayArithmeticProblem`), and `items` is at most `REPLAY_ITEMS_MAX`.
   * Nobody but the edge can re-run it (design F6).
   */
  'replay.run': z.strictObject({
    runId: p.uuid(),
    channel: z.enum(CHANNELS),
    kind: z.enum(REPLAY_KINDS),
    manifestHash: p.hex256(),
    tupleHash: p.hex256(),
    items: z.int().min(1).max(REPLAY_ITEMS_MAX),
    agreeAB: z.int().min(0).max(REPLAY_ITEMS_MAX),
    /** 12/5 (R3; changed in place: no live log holds a `replay.run`): turns started, turns dropped in run A (no usable answer; flagged), and turns in `items` run B gave no usable answer for (each a disagreement). */
    started: z.int().min(1).max(REPLAY_STARTED_MAX),
    incomplete: z.int().min(0).max(REPLAY_STARTED_MAX),
    flagged: z.int().min(0).max(REPLAY_STARTED_MAX),
    oneSided: z.int().min(0).max(REPLAY_ITEMS_MAX),
    agreePersonA: z.int().min(0).max(REPLAY_ITEMS_MAX),
    agreePersonB: z.int().min(0).max(REPLAY_ITEMS_MAX),
    personReplied: z.int().min(0).max(REPLAY_ITEMS_MAX),
    /** The edge's clock when the run ended, in whole seconds. */
    at: p.timestamp(),
    /** The seat that ran it; equal to the event's actor id. */
    seatId: p.uuid(),
  }).refine((r) => replayArithmeticProblem(r) === null, { message: 'the counts do not add up', path: ['items'] })    .refine((r) => WHOLE_SECOND.test(r.at), { message: 'at is in whole seconds', path: ['at'] }),
  /**
   * Vocabulary version 5 (12/10, the queue skip line; `skips.ts`): what one sweep could not make
   * an item of. The sections it read, the sections it meant to read and did not, and per section
   * and code how many elements (or, for `section_unread`, whole sections) it skipped,
   * from closed lists, in the one form (`skipsFormProblem`). `runId` is the sweep's (the key is
   * `skips:<runId>`), `at` the edge's clock when it ended (whole seconds), `seatId` the writer.
   * No text, no length, no item id, no page address. Written on every sweep, zero skips
   * included, so its presence says nothing. No fold row: the queue page reads the newest one.
   */
  'skips.reported': z.strictObject({
    runId: p.uuid(),
    at: p.timestamp(),
    read: z.array(z.enum(SKIP_SECTIONS)).max(SKIP_SECTIONS.length),
    // 12/10 (founder; changed in place, before any verifier that reads version 5 was published and before any log held
    // the event): the sections the sweep meant to read and did not reach. And the codes now hold the edge's own three.
    notRead: z.array(z.enum(SKIP_SECTIONS)).max(SKIP_SECTIONS.length),
    skips: z.array(z.strictObject({ section: z.enum(SKIP_SECTIONS), code: z.enum(SKIP_CODES), count: z.int().min(1).max(SKIP_COUNT_MAX) }))
      .max(SKIP_SECTIONS.length * SKIP_CODES.length),
    seatId: p.uuid(),
  }).refine((r) => skipsFormProblem(r) === null, { message: 'not the one form of a skips report', path: ['skips'] })
    .refine((r) => WHOLE_SECOND.test(r.at), { message: 'at is in whole seconds', path: ['at'] }),
  /**
   * Vocabulary version 7 (cutover gap C6): the person asks for the card's draft again, from a note. `version` is the draft
   * version the note was written on (1: the ruling's own draft); `request` counts the card's requests from 1 (at most
   * `REDRAFTS_PER_CARD_MAX`). The note is CONTENT (`{ note }`, encrypted). The key is `redraft:<cardId>:<request>`.
   */
  'draft.redraft_requested': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256(),
    version: z.int().min(1).max(REDRAFTS_PER_CARD_MAX),
    request: z.int().min(1).max(REDRAFTS_PER_CARD_MAX),
  }),
  /**
   * Vocabulary version 7 (cutover gap C6): the seat's answer to the request for `version`. `result` is `drafted` (the
   * card's draft is now `version + 1`; the new draft, its marks, its context note and a change line are CONTENT) or a
   * closed word saying why none was made (no content). `hasContextNote` and `unsourcedMarks` as on `ruling.recorded`,
   * written only with a draft. `request` is the request it answers. The key is `redrafted:<cardId>:<request>`.
   */
  'draft.redrafted': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256(),
    version: z.int().min(1).max(REDRAFTS_PER_CARD_MAX),
    request: z.int().min(1).max(REDRAFTS_PER_CARD_MAX),
    result: z.enum(REDRAFT_RESULTS),
    seatId: p.uuid(),
    hasContextNote: z.literal(true).optional(),
    unsourcedMarks: z.int().min(0).max(CAPS.draftMarks).optional(),
  }).refine((r) => r.result === 'drafted' || (r.hasContextNote === undefined && r.unsourcedMarks === undefined), {
    message: 'draft flags on a re-draft that was not made', path: ['result'],
  }),
  /**
   * Vocabulary version 7 (cutover gap C7): the person saved an edit of the card's draft, on the card. Written by the
   * PLANE, which compared the edit with the draft version the card showed (`version`). `edit` counts the card's saved
   * edits from 1 (the key: `edited:<cardId>:<edit>`). The class and distance are the outcome's own measure; the edited
   * text is CONTENT, encrypted, present exactly when the class is not `as-written`.
   */
  'draft.edited': z.strictObject({
    cardId: p.uuid(),
    itemId: p.uuid(),
    rulingId: p.hex256(),
    version: z.int().min(1).max(REDRAFT_VERSION_MAX),
    edit: z.int().min(1).max(EDITS_PER_CARD_MAX),
    source: z.enum(EDIT_SOURCES),
    draftClass: z.enum(DRAFT_CLASSES),
    distancePct: z.int().min(0).max(100),
  }).refine((e) => editClassAgrees(e.draftClass, e.distancePct), { message: 'class and distance do not fit', path: ['draftClass'] }),
} as const;

function reserved(group: string, actors: readonly ActorKind[], content: EventSpec['content'] = 'none'): EventSpec {
  return { group, actors, payload: null, content };
}

export const EVENTS = {
  // Items
  'item.observed': { group: 'items', actors: ['seat'], payload: payloads['item.observed'], content: 'required' },
  'item.duplicate': { group: 'items', actors: ['seat'], payload: payloads['item.duplicate'], content: 'none' },
  // T4 P5. No content (review of 12/3; the reserved name said `optional`, and nothing was
  // ever written under it): ids, enums, a time and one integer, and `validateEvent` refuses a
  // content part (`CONTENT_NOT_ALLOWED`). A later milestone that needs content changes this line.
  'outcome.observed': { group: 'items', actors: ['seat'], payload: payloads['outcome.observed'], content: 'none' },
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
  // Vocabulary version 8 (12/14): the plane closed the card; the person answered its item in the channel by hand. No content.
  'card.closed': { group: 'cards', actors: ['plane'], payload: payloads['card.closed'], content: 'none' },
  // Checks
  'check.drawn': { group: 'checks', actors: ['plane'], payload: payloads['check.drawn'], content: 'none' },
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
  // Vocabulary version 6 (GAP-193(e)): reserved since version 1, given payloads. Person only, both ways.
  'killswitch.on': { group: 'safety', actors: ['person'], payload: payloads['killswitch.on'], content: 'none' },
  'killswitch.off': { group: 'safety', actors: ['person'], payload: payloads['killswitch.off'], content: 'none' },
  // Identity
  'seat.created': { group: 'identity', actors: ['plane'], payload: payloads['seat.created'], content: 'optional' },
  'seat.revoked': { group: 'identity', actors: ['plane', 'person'], payload: payloads['seat.revoked'], content: 'none' },
  'person.deleted': reserved('identity', ['person']),
  'party.merged': reserved('identity', ['plane']),
  'party.split': reserved('identity', ['person']),
  // Vocabulary version 9 (12/22, per-party keys P4): reserved since version 1, given a payload. No content.
  'key.shredded': { group: 'identity', actors: ['person', 'plane'], payload: payloads['key.shredded'], content: 'none' },
  // Replays
  // T4 P5, piece I. No content (the reserved name said `optional`, and nothing was ever written
  // under it): counts only, and `validateEvent` refuses a content part.
  'replay.run': { group: 'replays', actors: ['seat'], payload: payloads['replay.run'], content: 'none' },
  // Sampler
  'epoch.opened': { group: 'sampler', actors: ['plane'], payload: payloads['epoch.opened'], content: 'none' },
  'epoch.closed': { group: 'sampler', actors: ['plane'], payload: payloads['epoch.closed'], content: 'none' },
  // Vocabulary version 2: the one name added after version 1.
  'epoch.abandoned': { group: 'sampler', actors: ['plane'], payload: payloads['epoch.abandoned'], content: 'none' },
  // Vocabulary version 3 (12/5): the two names that say when adaptation is on.
  'adapt.started': { group: 'adapt', actors: ['plane'], payload: payloads['adapt.started'], content: 'none' },
  'adapt.stopped': { group: 'adapt', actors: ['plane'], payload: payloads['adapt.stopped'], content: 'none' },
  // Vocabulary version 4 (12/5): the receipt a seat's write ends with.
  'receipt.issued': { group: 'witness', actors: ['plane'], payload: payloads['receipt.issued'], content: 'none' },
  // Vocabulary version 4 (12/5): the log was restored from a backup.
  'log.restored': { group: 'witness', actors: ['plane'], payload: payloads['log.restored'], content: 'none' },
  // Vocabulary version 5 (12/10): the queue skip line. Counts and closed words only, no content.
  'skips.reported': { group: 'sweeps', actors: ['seat'], payload: payloads['skips.reported'], content: 'none' },
  // Drafts (unit 13)
  // Vocabulary version 7 (cutover gap C6): reserved since version 1, given payloads. Content optional on the seat's answer.
  'draft.redrafted': { group: 'drafts', actors: ['seat'], payload: payloads['draft.redrafted'], content: 'optional' },
  'draft.replaced': reserved('drafts', ['seat'], 'required'),
  'draft.redraft_requested': { group: 'drafts', actors: ['person'], payload: payloads['draft.redraft_requested'], content: 'required' },
  // Vocabulary version 7 (cutover gap C7): the card's edit, written by the plane. Content optional (none for `as-written`).
  'draft.edited': { group: 'drafts', actors: ['plane'], payload: payloads['draft.edited'], content: 'optional' },
} as const satisfies Record<string, EventSpec>;

export type EventType = keyof typeof EVENTS;
export const EVENT_TYPES = Object.keys(EVENTS) as EventType[];
export type ImplementedEventType = keyof typeof payloads;
export const IMPLEMENTED_EVENT_TYPES = Object.keys(payloads) as ImplementedEventType[];
export type PayloadOf<T extends ImplementedEventType> = z.infer<(typeof payloads)[T]>;

/** The event types each later vocabulary version added. Version 1 is every other name. */
export const EVENT_TYPES_SINCE: Readonly<Record<number, readonly EventType[]>> = { 2: ['epoch.abandoned'], 3: ['adapt.started', 'adapt.stopped'], 4: ['receipt.issued', 'log.restored'], 5: ['skips.reported'], 6: ['killswitch.on', 'killswitch.off'], 7: ['draft.redraft_requested', 'draft.redrafted', 'draft.edited'], 8: ['card.closed'], 9: ['key.shredded'] };

/**
 * The lowest vocabulary version that holds every one of these event types: what an export
 * states for its log. 1 for a log with no `epoch.abandoned`, whatever version wrote it; 4
 * only for a log that holds a `receipt.issued` or a `log.restored` (and no `skips.reported`);
 * 5 only for a log that holds a `skips.reported` (and no `killswitch.*`); 6 only for a log that holds a `killswitch.on` or
 * a `killswitch.off` (and no `draft.*`); 7 only for a log that holds a `draft.redraft_requested`, a `draft.redrafted` or a `draft.edited`
 * (and no `card.closed`); 8 only for a log that holds a `card.closed` (and no `key.shredded`); 9 only for a log that holds a `key.shredded`.
 */
export function vocabularyVersionOf(types: Iterable<string>): (typeof VOCABULARY_VERSIONS)[number] {
  const v2 = EVENT_TYPES_SINCE[2] as readonly string[];
  const v3 = EVENT_TYPES_SINCE[3] as readonly string[];
  const v4 = EVENT_TYPES_SINCE[4] as readonly string[];
  const v5 = EVENT_TYPES_SINCE[5] as readonly string[];
  const v6 = EVENT_TYPES_SINCE[6] as readonly string[];
  const v7 = EVENT_TYPES_SINCE[7] as readonly string[];
  const v8 = EVENT_TYPES_SINCE[8] as readonly string[];
  const v9 = EVENT_TYPES_SINCE[9] as readonly string[];
  let v: (typeof VOCABULARY_VERSIONS)[number] = 1;
  for (const t of types) {
    if (v9.includes(t)) return 9;
    if (v8.includes(t)) v = 8;
    else if (v7.includes(t) && v < 7) v = 7;
    else if (v6.includes(t) && v < 6) v = 6;
    else if (v5.includes(t) && v < 5) v = 5;
    else if (v4.includes(t) && v < 4) v = 4;
    else if (v3.includes(t) && v < 3) v = 3;
    else if (v2.includes(t) && v < 2) v = 2;
  }
  return v;
}

export function isEventType(s: string): s is EventType {
  return Object.hasOwn(EVENTS, s);
}

export function isImplemented(t: EventType): t is ImplementedEventType {
  return EVENTS[t].payload !== null;
}
