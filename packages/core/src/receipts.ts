import { z } from 'zod';
import { canonicalize } from './canonical.ts';
import { HEX256, hashCanonical, sha256Hex, type Hex256 } from './hash.ts';
import { UUID } from './ids.ts';
import { itemPatternFields, tupleHash, type ItemDigest, type Outcome, type Ruling } from './wire.ts';
import type { ReplayReport } from './replay.ts';
import type { SkipsReport } from './skips.ts';

/**
 * The edge as witness: the edge's own record of what it sent and what the ledger answered
 * (its JOURNAL), as the file `bantuo-edge receipts export` writes and the verifier reads
 * (`--receipts`). Everything in this module is shared by the two, so they cannot disagree on
 * a digest, a link or the shape of the file.
 *
 * WHAT A HOLDER OF THE FILE LEARNS. It has no text of an item, no span, no name, no link, no
 * external reference and no draft, and every object is strict. It is NOT free of what the
 * person did. It holds: the person and seat ids; a timeline of every request (route, time,
 * how many things it carried); per item its nonce, the id the ledger gave it, its content
 * hash, its manifest, when it was received and the receipt it was sent after; per ruling its
 * item, decision type, answer and edge-check codes; per hold its item and reason; per outcome
 * its name, basis, time and, for a reply to a draft, the draft's class and distance.
 * WHAT STAYS GUESSABLE (K5, with F7 piece 7; the keyed content hash design, section 7.3). An
 * item entry that says `contentKeyed: true` holds a hash the edge made under a key that never
 * leaves its machine, so a holder of this file (or of the ledger's export) with no key no
 * longer learns whether a given text is the text of any item. They still learn: that an item
 * arrived, its kind, and when it was received (a sender who knows when they sent can match an
 * item by its time); how it was ruled (decision type, answer, edge-check codes, whether a
 * draft was made) and the outcome with its time; the counts (spans, trigger hits, requests
 * per sweep, items per request); for invitations and followers, whether there were mutual
 * connections and the one-byte sender bucket, which links two items of one sender inside one
 * person's log; from this file alone, by trying the few values not in the clear, the same
 * kind, counts, mutual-connections fact and bucket; and, for an item first read before the
 * keyed build and not changed since (an entry WITHOUT the marker, or a ruling entry with
 * `observation: null`), everything, as before: someone who can guess that text (its sender
 * can) can confirm it arrived, when, and how it was ruled. A ruling entry has no marker of its
 * own: its hash, and the ruling id made from it, are keyed exactly when the observation it
 * rules is. The marker is the edge's word; nothing here can check it. Keep the file as
 * private as the edge's store. It is not encrypted because the person must be able to hand
 * it to a verifier.
 *
 * One JSON document:
 *
 *   { format: "bantuo-receipts", version: 1, personId, seats, head, ackHead, rows }
 *   (and `retired: true` when the last row is a `retired` row; and `exportedAt`, when the
 *   file was written by the edge's own clock: optional, written by every export since piece 6)
 *
 * `rows` are in the journal's order (`n` from 1, no gaps). Five kinds (the fifth, `earlier-record`, since piece 6: the
 * person's word that this data folder was started on a sign-in that had an earlier record; see the schema below):
 *
 *   post     one request to a route that writes under the person's lock (and the hello).
 *            Written BEFORE the request was sent (`link`), completed when it was answered
 *            (`answer`, `ackLink`). `answer` null: no answer has come (yet).
 *   gap      the person's own word (`bantuo-edge witness gap`) that the journal may be
 *            missing rows before this one: the data folder was restored from a backup, or
 *            (`journalLost`, then it is the first row) the journal itself was lost.
 *   restore  THE EDGE'S OWN NOTE, ADVISORY: the ledger said it took a receipt its log does
 *            not hold, and the edge asked which of its receipts the ledger still holds.
 *            A reader must never take it as an excuse for a missing receipt: only the log's
 *            own `log.restored` event excuses anything. An edge could write this row at will.
 *   retired  the person's own word (`bantuo-edge witness retire`) that this install is
 *            finished: the last row, and nothing is written after it.
 *   plan     (GAP-193(e), the kill switch; the verifier from 0.20.0 reads it) one read of the sweep plan, every sweep,
 *            with what the plan said of the kill switch for the sweep's channel (`saw`) and the newest receipt the
 *            journal held then (`lastReceipt`), written before the sweep sends anything. It places the read in the
 *            ledger's log: after that receipt, and before the next one the edge was given. A verifier then knows,
 *            from the edge's side and not the ledger's, which stops a sweep saw and which writes were already in
 *            flight when a stop began. No request, no answer. A verifier before 0.20.0 does not read the kind and
 *            refuses the file ("not readable"): publish it before any edge that writes this row.
 *
 * THE LOCAL CHAINS (they show a damaged file; they prove nothing to anyone else, since
 * nothing in them is secret or signed):
 *   `link`     SHA-256 of the previous row's `link` (64 zeros before the first), a line
 *              feed, and the canonical JSON of the row without `link`, `answer`, `ackLink`.
 *   `ackLink`  answers are chained in the order they CAME (`answer.n`, from 1, no gaps; not
 *              the rows' order: an old request can be answered late). SHA-256 of the
 *              previous answer's `ackLink` (64 zeros before the first), a line feed, the
 *              row's `link`, a line feed, and the canonical JSON of `answer`. So an answer
 *              cannot be taken out, or a row's answer set back to null, without the later
 *              answers and `ackHead` ceasing to follow.
 *   `head`, `ackHead`  the last row's `link` and the last answer's `ackLink`. The edge keeps
 *              both, with the two counts, beside the rows, and refuses a journal whose rows
 *              do not come to them (a tail that was cut).
 */

export const RECEIPTS_FORMAT = 'bantuo-receipts';
export const RECEIPTS_VERSION = 1;
/** The version of the digest functions below. On every post row (`dv`), inside its `link`. */
export const DIGEST_VERSION = 1;

/**
 * The routes a witnessing edge journals: the hello and the writes that take the person's lock. `/v1/skips` (12/10, the queue
 * skip line) is the sixth write. A file that holds a row of it is refused whole by a verifier before 0.18.0 (this list is a
 * closed enum of the file's schema): "the receipts file is not readable", exit 2, no check run. The verifier is published
 * before the edge posts it.
 */
export const WITNESS_HELLO_ROUTE = '/v1/receipts';
export const SKIPS_ROUTE = '/v1/skips';
/**
 * Vocabulary version 7 (cutover gap C6): the seat's re-drafts. The seventh locked write. A file that holds a row of it is
 * refused whole by a verifier before 0.21.0 ("not readable", exit 2): the verifier is published before the edge posts it.
 */
export const REDRAFTS_ROUTE = '/v1/redrafts';
export const WITNESS_ROUTES = [WITNESS_HELLO_ROUTE, '/v1/items', '/v1/rulings', '/v1/holds', '/v1/outcomes', '/v1/replays', SKIPS_ROUTE, REDRAFTS_ROUTE] as const;
export type WitnessRoute = (typeof WITNESS_ROUTES)[number];
/**
 * The copy guard's question (F7, piece CG-a): `GET` it with the seat token and the ledger answers `{ post }`, the post id
 * of the newest receipt it gave THIS seat, or `{ post: null }`. Nothing else. Not a witnessed route: it writes nothing and
 * is never journaled. A ledger that does not offer it (no `capabilities.copyGuard` in the plan) answers `404`.
 */
export const COPY_GUARD_ROUTE = '/v1/receipts/newest';

/** What a `plan` row says the sweep plan said of the kill switch for the sweep's channel. */
export const PLAN_READ_SAW = ['running', 'stopped', 'unreadable'] as const;
export type PlanReadSaw = (typeof PLAN_READ_SAW)[number];

/** The link before the first row, and before the first answer. */
export const JOURNAL_GENESIS = '0'.repeat(64) as Hex256;

const hex = z.string().regex(HEX256);
const uuid = z.string().regex(UUID);
const code = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
const seg = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);
const time = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/);

/**
 * What one entry of a post SAID, fixed before the request left. `digest` is over the fields
 * the ledger writes in the clear payload of the event the entry becomes (the functions
 * below), so the verifier recomputes it from the export alone.
 */
export const ReceiptsEntry = z.discriminatedUnion('type', [
  /**
   * An item. `manifestHash` and `receivedAt` are also inside the digest; they are here in the
   * clear so a reader can place and count an entry the ledger never recorded. `after`: the
   * receipt its observation was sent after AS THE EDGE SENT IT, or null (none: a ruling on it
   * is unanchored). The ledger writes `after` on the event only when it names a receipt it
   * gave the SAME seat. `contentKeyed` (12/7; optional, only ever `true`, left out otherwise):
   * the edge said the entry's `contentHash` is keyed (`ItemDigest.contentKeyed`). It is inside
   * the digest only when present, so an entry without it has the digest it always had, and
   * `dv` stays 1.
   *
   * THE RULE FOR A READER. The event an entry is matched with must be written by THE ROW'S
   * SEAT (the answer's `seatId`, else the row's): an item event of another seat is another
   * seat's sending, whatever its fields. Recompute the digest with the ENTRY's `after` (not
   * the event's). Then compare `after` itself: the event's must equal the entry's, except
   * that an event WITHOUT `after` is excused for an entry that has one in exactly two cases:
   * (1) the entry's `after` is absent from the log AND the row's receipt is its seat's FIRST
   * receipt after a `log.restored` marker (read from the log: where the marker, the receipt
   * and the seat's earlier receipts stand; that receipt's event then also carries
   * `unknownAfter` when it was the request's own `after` that the log lacked); (2) the
   * entry's `after` is a receipt the log gave ANOTHER seat (a new sign-in between fixing the
   * receipt and the send that landed). `contentKeyed` has no such excuse: the ledger writes
   * the marker exactly when the digest carried it, so the event's must equal the entry's
   * (both `true`, or both absent), and the digest is recomputed with it only when it is there.
   * A ruling entry has no marker: its hash is keyed exactly when the hash of the observation
   * it rules is. `channel` and `kind` (12/8, piece 5b; optional, so a file written before them
   * still reads): the item's channel and kind in the clear. Both are inside the digest already,
   * so the digest and `dv` are what they were; they are here, like `manifestHash` and
   * `receivedAt`, so a reader can PLACE an item the ledger never recorded (which kind's rate it
   * would have counted in). For an entry matched with its event a reader compares the two with
   * the event's (an entry whose clear word is not the one inside its own digest); for an entry
   * with no event they are the edge's own word, as the whole file is.
   * The edge as built produces neither on its own requests:
   * after a restore it sends its hello first, so a request sent again that names a lost
   * receipt is refused whole, and after a new seat it fixes `after` again and closes the old
   * seat's open rows. A reader still applies the rule: another build of the edge may not.
   */
  z.strictObject({ type: z.literal('item'), digest: hex, nonce: hex, contentHash: hex, manifestHash: hex, receivedAt: time, after: hex.nullable(), channel: seg.optional(), kind: seg.optional(), contentKeyed: z.literal(true).optional() }),
  /**
   * A ruling. `observation` and `rulingId` are null when the edge did not know which
   * observation it ruled (an item first posted before witnessing). The digest is over
   * `rulingId` and the ruling's own facts: it does NOT cover `itemId`, `observation`,
   * `contentHash` or `tupleHash`, which are bound only through `rulingId`. With
   * `rulingId: null` nothing binds them: a reader must compare those four clear fields with
   * the event's, and recompute the ruling id from them, itself.
   */
  z.strictObject({
    type: z.literal('ruling'), digest: hex, itemId: uuid, observation: z.int().min(1).nullable(), rulingId: hex.nullable(),
    contentHash: hex, tupleHash: hex, decisionType: seg, answer: seg, edgeChecks: z.array(code).max(32),
  }),
  z.strictObject({
    type: z.literal('outcome'), digest: hex, itemId: uuid, rulingId: hex, outcome: seg, basis: seg, observedAt: time,
    draftClass: seg.optional(), distancePct: z.int().min(0).max(100).optional(),
  }),
  z.strictObject({ type: z.literal('hold'), digest: hex, itemId: uuid, reason: seg }),
  z.strictObject({ type: z.literal('replay'), digest: hex, runId: uuid }),
  /** A skips report (12/10): its run id and the digest of what `skips.reported` holds. Counts and closed words only. */
  z.strictObject({ type: z.literal('skips'), digest: hex, runId: uuid }),
  /** A re-draft (vocabulary version 7): its card, the request it answers, and the digest of what `draft.redrafted` holds. No text. */
  z.strictObject({ type: z.literal('redraft'), digest: hex, cardId: uuid, request: z.int().min(1).max(1000) }),
]);
export type ReceiptsEntry = z.infer<typeof ReceiptsEntry>;

/**
 * The ledger's word for one entry:
 *   recorded  it wrote the entry's event (an item `new` or `changed`, a ruling or outcome `recorded`, a hold `raised`);
 *   known     it already held it and wrote nothing (`unchanged`, `replayed`; a ruling `duplicate`: another seat's);
 *   duplicate an item another seat posted first. The ledger writes ONE `item.duplicate` for this seat, item and
 *             observation, however many times it answers so: several `duplicate` acks map to one event;
 *   stale     an item the ledger holds newer content for: nothing written, nothing expected;
 *   refused   this one entry, with the ledger's code;
 *   landed    the request reached the ledger and has a receipt, and the edge never saw its answer (it learned the
 *             receipt later, from the ledger's refusal to take the post id again). The entry's event may be in the
 *             log; which word the ledger had for it is not known. Never "refused";
 *   none      the answer did not name it.
 * `status` is the ledger's own word, kept when it is one of a closed list.
 */
export const RECEIPTS_ACKS = ['recorded', 'known', 'duplicate', 'stale', 'refused', 'landed', 'none'] as const;
export const ReceiptsAck = z.strictObject({
  ack: z.enum(RECEIPTS_ACKS),
  status: seg.optional(),
  code: code.optional(),
  /** An item: the id the ledger answered with, and the observation it left the item at. */
  itemId: uuid.optional(),
  observation: z.int().min(1).optional(),
  /**
   * An item whose answered id is NOT the one made from the entry's nonce (the ledger knew the
   * item already). REDUNDANT: a reader recomputes it from `itemId`, the nonce and the file's
   * person, and trusts its own answer.
   */
  adopted: z.literal(true).optional(),
  /** A ruling: the id the ledger answered with. */
  rulingId: hex.optional(),
});
export type ReceiptsAck = z.infer<typeof ReceiptsAck>;

/**
 * How a post ended.
 *   `n`        the answer's place among the answers, in the order they came (from 1).
 *   `status`   the HTTP status, or null when the edge closed the row without an answer (`code` says why:
 *              `EDGE_NO_BODY`, `EDGE_SEAT_CHANGED`, `EDGE_TIMED_OUT`: a request that is not a hello had no answer for 14 days;
 *              and, with the copy guard, `EDGE_NEVER_SENT` and `EDGE_RECORD_BEHIND`: the request never left, below).
 *   `receipt`  the receipt (a 2xx from a ledger that issues them; or, with status 409 and code
 *              `WITNESS_POST_REUSED`, the receipt the ledger says this post id already has), else null.
 *   `order`    the receipt's place in the LEDGER's log as the edge knows it: a counter that grows by one with each
 *              receipt known to stand after every one counted before (a first answer; or a receipt of a request that
 *              named the newest one counted). Null with a receipt: the receipt came back for a request sent again
 *              and its place in the log is not known (after the row's `sentAfter`, and nothing more). The newest
 *              receipt, the one the next request names, is the one with the highest `order`.
 *   `unknownAfter`  the ledger said the request named a receipt its log does not hold (it was restored).
 *   `restoredSince` the ledger said this receipt is the seat's first after a restore marker, whatever the request named.
 *              FOR A READER, both are checkable against the log when the receipt is in it (`unknownAfter` is in the
 *              receipt's event; `restoredSince` follows from where markers and the seat's receipts stand). The journal
 *              says one and the log does not bear it out: FAIL (the ledger told the edge of a restore its log does not
 *              show). The log says one and the journal's answer lacks it: PARTIAL at most (the edge may be older than
 *              the word, or the answer was one it completed from a refusal).
 *   `replayed`      the ledger said this is the request's first receipt again.
 *   `resent`, `lastSentAt`  the answer came to the same bytes sent again by a later sweep, at that time.
 *   `code`     the ledger's refusal code for a request refused whole (nothing of it was written), or the edge's own.
 *   `acks`     one per entry, in the entries' order; empty when the request was refused whole or closed.
 *   `seatId`   the seat the answer was given to (the hello's answer says it); `personId` on a hello.
 */
/**
 * The copy guard (design `2026-12-10-t4-f7-copy-guard-design.md`): two codes the EDGE writes on a row it closes itself, with
 * no status and no receipt, for a request that NEVER LEFT. A verifier from 0.17.0 on reads such a row as not sent (when the
 * log holds nothing under its post id): what it carried is in no count of what the ledger did not take.
 *   `EDGE_NEVER_SENT`     a request the guard stopped (journaled first, then the ledger said this data folder was behind),
 *                         closed by `witness retire`. A stopped OUTCOME so closed still counts in the lower bound (Q10 a+).
 *   `EDGE_RECORD_BEHIND`  the run's hello, journaled and closed at once when the run's opening check was told "behind"
 *                         (Q8b): a dated trace. The verifier prints it as a line, never a finding.
 * An older verifier reads an `EDGE_NEVER_SENT` outcome row as "may have left" and charges it: the verifier that reads these
 * codes is published before any edge that writes them.
 */
export const EDGE_NEVER_SENT = 'EDGE_NEVER_SENT';
export const EDGE_RECORD_BEHIND = 'EDGE_RECORD_BEHIND';

export const ReceiptsAnswer = z.strictObject({
  n: z.int().min(1),
  at: time,
  status: z.int().min(100).max(599).nullable(),
  receipt: hex.nullable(),
  order: z.int().min(1).nullable(),
  code: code.nullable(),
  seatId: uuid.nullable(),
  personId: uuid.optional(),
  unknownAfter: z.literal(true).optional(),
  restoredSince: z.literal(true).optional(),
  replayed: z.literal(true).optional(),
  resent: z.literal(true).optional(),
  lastSentAt: time.optional(),
  acks: z.array(ReceiptsAck),
});
export type ReceiptsAnswer = z.infer<typeof ReceiptsAnswer>;

export const ReceiptsRow = z.discriminatedUnion('kind', [
  z.strictObject({
    n: z.int().min(1), kind: z.literal('post'),
    /** The version of the digests in `entries` (`DIGEST_VERSION`). */
    dv: z.literal(DIGEST_VERSION),
    /**
     * The seat the edge believed it was when it wrote the row. On a hello: the seat of the journal's last answer
     * (the hello's own answer then says which seat it really is); null only on the first hello ever.
     *
     * ONE POST ID CAN HAVE TWO RECEIPTS IN THE LOG, under two seats: an open hello is sent again as it was after a
     * new sign-in, and the ledger keys a receipt by seat AND post id. A reader looks a row's receipt up by its hash;
     * when it goes by post id, it takes the receipt of the answer's `seatId` or of the row's `seatId`, either one.
     */
    seatId: uuid.nullable(),
    route: z.enum(WITNESS_ROUTES), post: uuid,
    /** The receipt this request named as `witness.after`: the newest the journal held when it was sent, or null. */
    sentAfter: hex.nullable(), sentAt: time,
    /** `probe`: a hello sent to ask whether the ledger holds `sentAfter` (which is then NOT the newest receipt). Absent on every other row. */
    probe: z.literal(true).optional(),
    entries: z.array(ReceiptsEntry),
    link: hex, answer: ReceiptsAnswer.nullable(), ackLink: hex.nullable(),
  }),
  z.strictObject({ n: z.int().min(1), kind: z.literal('gap'), at: time, lastReceipt: hex.nullable(), journalLost: z.literal(true).optional(), link: hex, answer: z.null(), ackLink: z.null() }),
  /**
   * Advisory (see the header). `seen`: the `answer.n` that carried `unknownAfter` or `restoredSince`. `lost`: the receipt
   * that request named when the ledger did not hold it (`unknownAfter`), else null. `lastHeld`: the newest receipt the ledger still said it holds (null: none). `lostReceipts`: how many of
   * the journal's receipts the ledger no longer said it holds.
   */
  z.strictObject({ n: z.int().min(1), kind: z.literal('restore'), at: time, seen: z.int().min(1), lost: hex.nullable(), lastHeld: hex.nullable(), lostReceipts: z.int().min(0), link: hex, answer: z.null(), ackLink: z.null() }),
  /**
   * THE PERSON'S OWN WORD THAT THIS INSTALL IS RETIRED (`bantuo-edge witness retire`; the founder's decision of 12/6): it
   * will send nothing more. Always the LAST row: the edge writes nothing after it, and a file with a row after it does not
   * follow its own chain (`receiptsChainBreak`: `retired`). `lastReceipt`: the newest receipt the journal held when it was
   * written (null: none), which a reader checks against the rows. It is a row like any other, so it is inside the chain of
   * `link`s and under `head`: a file cut before it, or with it taken out, does not come to its `head`. WHAT THAT IS WORTH:
   * the chains are unkeyed and unsigned, so they show a file that was cut or damaged, not one written again by someone who
   * holds it. Only the person holds this file; the ledger never does.
   */
  z.strictObject({ n: z.int().min(1), kind: z.literal('retired'), at: time, lastReceipt: hex.nullable(), link: hex, answer: z.null(), ackLink: z.null() }),
  /**
   * THE PERSON'S OWN WORD THAT THIS DATA FOLDER WAS STARTED ON A SIGN-IN THAT HAD AN EARLIER RECORD (`bantuo-edge witness
   * earlier-record`; piece 6, fix round 2): a reinstall with the old folder gone, a new data folder after the old one was
   * retired, the way out of a copied folder. The seat is then OLDER than this journal: the ledger's log holds receipts in
   * the seat's name that no row here made. The row may stand anywhere (it can be said before the first sweep, or later),
   * and it is inside the chain like any other row. `lastReceipt`: the newest receipt the journal held when it was
   * written (null: none yet). WHAT A READER MAY DO WITH IT IS NARROW, and is the verifier's to hold: it bears on ONE
   * reading of a CUT export and on nothing else. It is NOT the word that a journal was lost (`gap` with `journalLost`),
   * and a reader must not take it for one. Like every row, it is the person's own and unsigned.
   */
  z.strictObject({ n: z.int().min(1), kind: z.literal('earlier-record'), at: time, lastReceipt: hex.nullable(), link: hex, answer: z.null(), ackLink: z.null() }),
  /**
   * ONE READ OF THE SWEEP PLAN (GAP-193(e), the kill switch; see the header). `channel`: the sweep's. `saw`: what the plan
   * said for it (`running`: every switch that covers it off; `stopped`: the person's or the channel's switch on;
   * `unreadable`: the plan's kill switch could not be read, and the sweep stopped). `lastReceipt`: the newest receipt the
   * journal held when it was read (null: none). The edge's own word, like the whole file: it is what the ledger TOLD the
   * edge, so a ledger cannot write it, and cannot take it back.
   */
  z.strictObject({
    n: z.int().min(1), kind: z.literal('plan'), at: time, channel: seg, saw: z.enum(PLAN_READ_SAW), lastReceipt: hex.nullable(),
    link: hex, answer: z.null(), ackLink: z.null(),
  }),
]);
export type ReceiptsRow = z.infer<typeof ReceiptsRow>;

export const ReceiptsFile = z.strictObject({
  format: z.literal(RECEIPTS_FORMAT),
  version: z.literal(RECEIPTS_VERSION),
  /** The person the ledger said this edge works for (the hello's answer); null for a journal that never got one. */
  personId: uuid.nullable(),
  /** Every seat a row or an answer names, in order of first appearance. REDUNDANT: a reader recomputes it from the rows. */
  seats: z.array(uuid),
  /** The last row's `link`; 64 zeros for no rows. */
  head: hex,
  /** The last answer's `ackLink` (the answer with the highest `n`); 64 zeros for no answers. */
  ackHead: hex,
  /**
   * The install is retired: present (only ever `true`) exactly when the LAST row is a `retired` row. REDUNDANT, like `seats`:
   * it is there so a reader sees it without reading the rows, and a file where the two disagree does not follow its own
   * chain (`receiptsChainBreak`: `retired`).
   */
  retired: z.literal(true).optional(),
  /**
   * WHEN THE FILE WAS WRITTEN, by the edge's own clock (piece 6; the founder's decision 4 of 12/7). Optional: a file an
   * older edge wrote has none and still reads. The edge writes it on EVERY `receipts export`: with `--no-hello`, when the
   * hello got no answer, when a sweep holds the lock, on a retired install. FILE-LEVEL, like `seats`: it is not in a row,
   * so it is under neither chain (`head`, `ackHead`), and the same journal exported twice differs in this key alone.
   * WHY IT IS HERE: it is the only thing in the file that moves while a ledger is silent. Against a ledger that stops
   * answering, the journal gains at most ONE open hello and no row after it: every later sweep sends that same row again
   * and nothing new (and a sweep that gets no answer to its first write, registering the pack, stops before any hello and
   * journals nothing: then the one open hello is the first `receipts export`'s own). So nothing in the rows says how long
   * ago the person last looked. The verifier measures the age of a CUT export
   * to this time and to no time the ledger writes. WHAT IT IS WORTH: it is the person's own clock and unsigned, like the
   * rest of the file. A clock that is wrong moves it; so can anyone who holds the file.
   */
  exportedAt: time.optional(),
  rows: z.array(ReceiptsRow),
});
export type ReceiptsFile = z.infer<typeof ReceiptsFile>;

/** The part of a row its `link` is made from: everything but `link`, `answer` and `ackLink`. */
export function journalSentPart(row: Record<string, unknown>): Record<string, unknown> {
  const { link: _l, answer: _a, ackLink: _k, ...sent } = row;
  return sent;
}
export function journalLink(prev: string, sent: Record<string, unknown>): Hex256 {
  return sha256Hex(`${prev}\n${canonicalize(sent)}`);
}
/** `prevAck`: the `ackLink` of the answer that came before this one (`answer.n - 1`), or `JOURNAL_GENESIS`. */
export function journalAckLink(prevAck: string, link: string, answer: ReceiptsAnswer): Hex256 {
  return sha256Hex(`${prevAck}\n${link}\n${canonicalize(answer)}`);
}

export type ReceiptsBreak = { n: number; why: 'number' | 'link' | 'ackLink' | 'answers' | 'head' | 'ackHead' | 'retired' };

/**
 * Whether a receipts file's local chains hold. Null: they do. Otherwise the `n` of the first
 * row that does not follow and why: `number` (the rows are not 1, 2, 3...), `link`, `answers`
 * (the answers' own numbers are not 1, 2, 3...: one was taken out, or a row's answer was set
 * back to null), `ackLink`, `head`, `ackHead` (the file ends before its last row or answer),
 * `retired` (a `retired` row that is not the last row; the file's `retired` word and its last
 * row disagree; or the row names another receipt than the newest the rows hold).
 */
export function receiptsChainBreak(file: ReceiptsFile): ReceiptsBreak | null {
  let prev: string = JOURNAL_GENESIS;
  for (let i = 0; i < file.rows.length; i++) {
    const row = file.rows[i]!;
    if (row.n !== i + 1) return { n: row.n, why: 'number' };
    if (journalLink(prev, journalSentPart(row)) !== row.link) return { n: row.n, why: 'link' };
    if ((row.answer === null) !== (row.ackLink === null)) return { n: row.n, why: 'ackLink' };
    prev = row.link;
  }
  if (file.head !== prev) return { n: file.rows.length, why: 'head' };
  // A retired install wrote nothing more: the row is the last one, and the file's own word says the same.
  const early = file.rows.find((r, i) => r.kind === 'retired' && i !== file.rows.length - 1);
  if (early !== undefined) return { n: early.n, why: 'retired' };
  const last = file.rows[file.rows.length - 1];
  if ((last !== undefined && last.kind === 'retired') !== (file.retired === true)) return { n: file.rows.length, why: 'retired' };
  if (last !== undefined && last.kind === 'retired') {
    // The newest receipt the rows hold: the one with the highest place in the ledger's order (`answer.order`).
    let newest: { order: number; receipt: string } | null = null;
    for (const r of file.rows) if (r.kind === 'post' && r.answer !== null && r.answer.receipt !== null && r.answer.order !== null && (newest === null || r.answer.order > newest.order)) newest = { order: r.answer.order, receipt: r.answer.receipt };
    if (last.lastReceipt !== (newest?.receipt ?? null)) return { n: last.n, why: 'retired' };
  }
  const answered = file.rows.filter((r) => r.answer !== null).sort((a, b) => a.answer!.n - b.answer!.n);
  let prevAck: string = JOURNAL_GENESIS;
  for (let i = 0; i < answered.length; i++) {
    const row = answered[i]!;
    if (row.answer!.n !== i + 1) return { n: row.n, why: 'answers' };
    if (journalAckLink(prevAck, row.link, row.answer!) !== row.ackLink) return { n: row.n, why: 'ackLink' };
    prevAck = row.ackLink!;
  }
  return file.ackHead === prevAck ? null : { n: answered.length ? answered[answered.length - 1]!.n : 0, why: 'ackHead' };
}

// ── The digests (version `DIGEST_VERSION`) ───────────────────────────────────────────

/**
 * An item's digest: over what the ledger writes in the clear on `item.observed` for it.
 * `patternFields` are core's `itemPatternFields` of the digest (the one function the ledger
 * writes them with). `nonce` is the EDGE's nonce for the item, on every observation (the
 * event carries it on the first only: a reader takes it from the entry and checks the first
 * observation's separately). `after` is left out when it is null. `contentKeyed` (12/7) is
 * left out unless it is exactly `true`: an unmarked item's digest is byte for byte what it
 * was before the marker existed, so the digest version is still 1.
 */
export function witnessItemDigest(
  d: Pick<ItemDigest, 'channel' | 'kind' | 'contentHash' | 'receivedAt' | 'firstOfKind' | 'personWritten' | 'manifestHash'> & { readonly triggerHitCount: number; readonly spanCount: number; readonly patternFields?: { readonly mutuals?: unknown; readonly sender?: unknown } | undefined; readonly contentKeyed?: unknown },
  nonce: string, after: string | null,
): Hex256 {
  return hashCanonical({
    channel: d.channel, kind: d.kind, contentHash: d.contentHash, receivedAt: d.receivedAt, firstOfKind: d.firstOfKind,
    personWritten: d.personWritten, triggerHitCount: d.triggerHitCount, spanCount: d.spanCount, manifestHash: d.manifestHash,
    ...itemPatternFields(d), nonce, ...(after !== null ? { after } : {}),
    ...(d.contentKeyed === true ? { contentKeyed: true as const } : {}),
  });
}

/**
 * An item's journal ENTRY, whole: the clear fields and the digest, made from the one digest
 * object the edge sends. The only way an edge makes an item entry, so that what the entry
 * says in the clear and what its digest covers cannot differ: the marker (`contentKeyed`) is
 * on the entry exactly when it is inside the digest, which is exactly when the digest object
 * carries it as `true`. `channel` and `kind` are the digest object's own (they are inside the
 * digest too), in the clear since piece 5b.
 * `nonce` and `after` as for `witnessItemDigest` (`after`: what the edge sent, the request's
 * when the digest names none, or null).
 */
export function witnessItemEntry(
  d: Pick<ItemDigest, 'channel' | 'kind' | 'contentHash' | 'receivedAt' | 'firstOfKind' | 'personWritten' | 'manifestHash' | 'triggerHits' | 'spans' | 'patternFields' | 'contentKeyed'>,
  nonce: string, after: string | null,
): Extract<ReceiptsEntry, { type: 'item' }> {
  const keyed = d.contentKeyed === true ? { contentKeyed: true as const } : {};
  return {
    type: 'item' as const,
    digest: witnessItemDigest({
      channel: d.channel, kind: d.kind, contentHash: d.contentHash, receivedAt: d.receivedAt, firstOfKind: d.firstOfKind, personWritten: d.personWritten,
      manifestHash: d.manifestHash, triggerHitCount: d.triggerHits.length, spanCount: d.spans.length, patternFields: d.patternFields, ...keyed,
    }, nonce, after),
    nonce, contentHash: d.contentHash, manifestHash: d.manifestHash, receivedAt: d.receivedAt, after, channel: d.channel, kind: d.kind, ...keyed,
  };
}

/** The clear fields of a ruling as `ruling.recorded` holds them, made from the ruling as posted. */
export function witnessRulingFacts(r: Omit<Ruling, 'itemId'>) {
  return {
    decisionType: r.decisionType as string, answer: r.answer as string, basisKind: r.basis?.kind ?? null, confidence: r.confidence,
    edgeChecks: [...r.edgeChecks] as string[], hasDraft: r.draft !== undefined,
    ...(r.contextNote !== undefined ? { hasContextNote: true as const } : {}),
    ...(r.draftMarks !== undefined ? { unsourcedMarks: r.draftMarks.filter((m) => m.source.kind === 'none').length } : {}),
    contentHash: r.contentHash as string, tupleHash: tupleHash(r.tuple) as string,
  };
}

/**
 * A ruling's digest: over `rulingId` (null when the edge could not make it), the decision
 * type, the answer, the basis kind, the confidence, the edge checks and the draft flags, as
 * `ruling.recorded` holds them. Not over the item, the observation, the content hash or the
 * tuple hash: those are bound through `rulingId` when there is one (see the entry).
 */
export function witnessRulingDigest(f: {
  readonly rulingId: string | null; readonly decisionType: string; readonly answer: string; readonly basisKind: string | null; readonly confidence: number;
  readonly edgeChecks: readonly string[]; readonly hasDraft: boolean; readonly hasContextNote?: true | undefined; readonly unsourcedMarks?: number | undefined;
}): Hex256 {
  return hashCanonical({
    rulingId: f.rulingId, decisionType: f.decisionType, answer: f.answer, basisKind: f.basisKind, confidence: f.confidence,
    edgeChecks: [...f.edgeChecks], hasDraft: f.hasDraft,
    ...(f.hasContextNote === true ? { hasContextNote: true } : {}), ...(f.unsourcedMarks !== undefined ? { unsourcedMarks: f.unsourcedMarks } : {}),
  });
}

/** An outcome's digest: its ruling, name, basis, time and (a reply to a drafted ruling) class and distance. */
export function witnessOutcomeDigest(o: Pick<Outcome, 'rulingId' | 'outcome' | 'basis' | 'observedAt' | 'draftClass' | 'distancePct'>): Hex256 {
  return hashCanonical({
    rulingId: o.rulingId, outcome: o.outcome, basis: o.basis, observedAt: o.observedAt,
    ...(o.draftClass !== undefined ? { draftClass: o.draftClass } : {}), ...(o.distancePct !== undefined ? { distancePct: o.distancePct } : {}),
  });
}

/** A hold's digest: the item and the reason. */
export function witnessHoldDigest(h: { readonly itemId: string; readonly reason: string }): Hex256 {
  return hashCanonical({ itemId: h.itemId, reason: h.reason });
}

/** A replay report's digest: its run id, what it ran under (the tuple as its hash) and its counts, as `replay.run` holds them. */
export function witnessReplayDigest(r: Omit<ReplayReport, 'tuple'> & { readonly tupleHash: string }): Hex256 {
  return hashCanonical({
    runId: r.runId, channel: r.channel, kind: r.kind, manifestHash: r.manifestHash, tupleHash: r.tupleHash,
    items: r.items, agreeAB: r.agreeAB, started: r.started, incomplete: r.incomplete, flagged: r.flagged, oneSided: r.oneSided,
    agreePersonA: r.agreePersonA, agreePersonB: r.agreePersonB, personReplied: r.personReplied, at: r.at,
  });
}

/** A skips report's digest: its run id, time, sections read and not read, and skips, as `skips.reported` holds them (the seat id aside). */
export function witnessSkipsDigest(r: Pick<SkipsReport, 'runId' | 'at' | 'read' | 'notRead' | 'skips'>): Hex256 {
  return hashCanonical({
    runId: r.runId, at: r.at, read: [...r.read], notRead: [...r.notRead], skips: r.skips.map((x) => ({ section: x.section, code: x.code, count: x.count })),
  });
}

/**
 * A re-draft's digest (vocabulary version 7): its card, item, ruling, version, result and draft flags, as `draft.redrafted`
 * holds them (the seat id aside). Never over the draft: that is content.
 */
export function witnessRedraftDigest(r: {
  readonly cardId: string; readonly itemId: string; readonly rulingId: string; readonly version: number; readonly request: number; readonly result: string;
  readonly hasContextNote?: true | undefined; readonly unsourcedMarks?: number | undefined;
}): Hex256 {
  return hashCanonical({
    cardId: r.cardId, itemId: r.itemId, rulingId: r.rulingId, version: r.version, request: r.request, result: r.result,
    ...(r.hasContextNote === true ? { hasContextNote: true } : {}), ...(r.unsourcedMarks !== undefined ? { unsourcedMarks: r.unsourcedMarks } : {}),
  });
}
