import { createHmac } from 'node:crypto';
import { HEX256, hexToBytes, sha256Hex, type Hex256 } from './hash.ts';
import { UUID } from './ids.ts';
import { CONFIRMING_BASES, tsMicros } from './outcome.ts';

/**
 * T4 P5: the sampler (spec `2026-12-03-t4-p5-outcomes-spec.md`, section 4). The silent
 * tenth is a seeded draw, so the verifier can redraw which rulings were silent once an
 * epoch's seed is revealed. Pure functions only: the seed and every time are arguments.
 * Nothing here makes a seed, reads a clock or keeps state; the plane does that.
 */

/** The draw's domain tag. A change to the draw is a new tag. */
export const DRAW_TAG = 'bantuo/draw/v1\n';
/** `u` is the first 6 bytes of the HMAC: an integer below 2^48, exact in a JavaScript number. */
export const DRAW_SPACE = 2 ** 48;
/** A rate is a whole number of rulings in a thousand. */
export const PER_MILLE_SCALE = 1000;
/**
 * The highest rate an epoch may open with (review of 12/3, L5): 200 in a thousand, twice the
 * rate the founder accepted (spec 4.7, F6: 100, flat). A silent ruling hides a card from the
 * person, so a plane, or a mistaken config, cannot make most rulings silent. The event
 * schema, the fold and `isDrawn` all refuse a rate above it. Raising it is a core change.
 */
export const PER_MILLE_MAX = 200;
/** The seed commitment's domain tag. A change to the commitment is a new tag. */
export const SEED_TAG = 'bantuo/seed/v1\n';
/** A ruling posted more than this after its item observation is never silent (spec 4.4). */
export const LATE_RULING_MS = 24 * 60 * 60 * 1000;
/** A check with no confirmed outcome this long after its draw is "not observed" (spec 4.4, 5.2). */
export const NOT_OBSERVED_DAYS = 30;
/** The one-tap card's days (spec 5.3). */
export const ONE_TAP_DAYS = 7;
/**
 * How long after its draw a mismatch may still get its one-tap card (review of 12/3): the 30
 * days of "not observed" plus the card's own 7. A mismatch whose turn has not come by then is
 * `unanswered`: left out, never a miss, and no card opens for it afterwards (`oneTapBar`).
 */
export const ONE_TAP_TURN_DAYS = NOT_OBSERVED_DAYS + ONE_TAP_DAYS;
/** At most this many one-tap cards wait for an answer at once (spec 5.3; a starting value). */
export const ONE_TAP_OPEN_MAX = 3;

function seedBytes(seed: string): Uint8Array {
  if (!HEX256.test(seed)) throw new Error('a seed is 32 bytes as 64 lowercase hex characters');
  return hexToBytes(seed);
}

/**
 * What `epoch.opened` commits to (review of 12/3, L5: bound to the person and the epoch):
 *
 *   SHA-256( UTF-8("bantuo/seed/v1\n" + personId + "\n" + epoch + "\n") ‖ the seed's 32 bytes )
 *
 * `personId` is the log's person (a UUID, as text); `epoch` is the epoch's number in decimal.
 * The same seed under another person or another epoch has another hash, so a commitment
 * cannot be replayed across either, and the fold's "no seed hash twice" rule cannot be met
 * by accident. Nothing was written under the unbound form (the plane's sampler is piece B).
 *
 * Second look of 12/4 (V4): a seed is committed to one epoch AHEAD. `epoch.opened` of epoch N
 * carries `seedHash` (this function for N) and `nextSeedHash` (this function for N + 1, over
 * the seed the ledger made and sealed when it opened N). Epoch N + 1 must open with exactly
 * that hash, so the seed of a week is fixed before any ruling of that week exists.
 */
export function seedHash(seed: string, personId: string, epoch: number): Hex256 {
  if (typeof personId !== 'string' || !UUID.test(personId)) throw new Error('a person id is a UUID');
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('an epoch is a whole number from 1');
  const head = Buffer.from(`${SEED_TAG}${personId}\n${epoch}\n`, 'utf8');
  return sha256Hex(Buffer.concat([head, seedBytes(seed)]));
}

/**
 * The draw's number for one ruling (spec 4.1):
 *
 *   h = HMAC-SHA256(key = the seed's 32 bytes, message = UTF-8("bantuo/draw/v1\n" + rulingId))
 *   u = the first 6 bytes of h, big-endian
 *
 * `seed` is 64 hex characters; `rulingId` is the ruling's 64 hex characters, as text. An
 * integer in [0, 2^48). The same seed and ruling always give the same number.
 *
 * Who can steer a draw, stated exactly (review of 12/3). The EDGE cannot compute one: it has
 * no seed before the epoch closes. It does choose part of what a ruling id is derived from
 * (the content hash and the tuple hash), so it can change WHICH number a ruling gets, but
 * not see or aim it. The PLANE holds the seed, so it can compute every draw of the open
 * epoch: the commitment (`seedHash` in `epoch.opened`) stops it changing the seed after the
 * epoch opened, and the fold stops it drawing a ruling in a later epoch than the one it was
 * recorded in; nothing in core stops a plane from choosing a seed before it opens an epoch,
 * or from declining to record a ruling. The draw is checkable after the fact, not blind to
 * the plane.
 */
export function drawU(seed: string, rulingId: string): number {
  if (!HEX256.test(rulingId)) throw new Error('a ruling id is 64 lowercase hex characters');
  const h = createHmac('sha256', seedBytes(seed)).update(DRAW_TAG + rulingId, 'utf8').digest();
  return h.readUIntBE(0, 6);
}

/**
 * Whether a draw's number falls inside a rate: `u * 1000 < silentPerMille * 2^48`, in
 * integer arithmetic (BigInt: the products pass 2^53). Rate 0 draws nothing. A rate above
 * `PER_MILLE_MAX` (200) is refused here too, so no caller can draw at a rate no epoch may have.
 */
export function isDrawn(u: number, silentPerMille: number): boolean {
  if (!Number.isInteger(u) || u < 0 || u >= DRAW_SPACE) throw new Error('u must be an integer in [0, 2^48)');
  if (!Number.isInteger(silentPerMille) || silentPerMille < 0 || silentPerMille > PER_MILLE_MAX) throw new Error(`silentPerMille must be an integer from 0 to ${PER_MILLE_MAX}`);
  return BigInt(u) * BigInt(PER_MILLE_SCALE) < BigInt(silentPerMille) * BigInt(DRAW_SPACE);
}

/** The draw for one ruling under one epoch's seed and rate. */
export function drawn(seed: string, rulingId: string, silentPerMille: number): boolean {
  return isDrawn(drawU(seed, rulingId), silentPerMille);
}

/**
 * The epoch boundary at or before a time (spec 4.2): Monday 00:00 UTC, as a timestamp. The
 * plane closes the open epoch at the first write at or after the next one.
 */
export function epochWeekStart(at: string): string {
  const ms = Math.floor(tsMicros(at) / 1000);
  const day = 24 * 60 * 60 * 1000;
  const midnight = Math.floor(ms / day) * day;
  // 1970-01-01 was a Thursday: Monday is three days before it, modulo seven.
  const sinceMonday = ((Math.floor(ms / day) % 7) + 3) % 7;
  return new Date(midnight - sinceMonday * day).toISOString().replace('.000Z', 'Z');
}

/**
 * The most epochs one person's log may hold (second look of 12/4, V13). One epoch a week:
 * 1,000 is nineteen years. The schema refuses a higher number, so the events that read every
 * earlier epoch (an opening and a close) stay cheap however a file was made.
 */
export const EPOCHS_MAX = 1000;

const WEEK_MICROS = 7 * 24 * 60 * 60 * 1000 * 1000;

/**
 * Whether an epoch opened at `openedAt` may CLOSE at `at` (second look of 12/4, V4): only in a
 * later Monday-week (UTC, `epochWeekStart`) than the week it opened in. So an epoch lasts to
 * the end of its week at least, and a ledger cannot open and close many in an hour to try
 * seeds. The fold refuses an earlier close, and the verifier's check 3 names it.
 */
export function epochMayCloseAt(openedAt: string, at: string): boolean {
  return tsMicros(epochWeekStart(at)) > tsMicros(epochWeekStart(openedAt));
}

/**
 * When an epoch that is still open is OVERDUE (second look of 12/4, V1): the second Monday
 * 00:00 UTC after it opened, as a timestamp. An epoch may close from the first Monday; a log
 * with any event at or past the second while the epoch is still open (or an export made
 * then) fails the verifier's check 3 (`EPOCH_OVERDUE`): its draws were never made checkable.
 */
export function epochOverdueAt(openedAt: string): string {
  return new Date((tsMicros(epochWeekStart(openedAt)) + 2 * WEEK_MICROS) / 1000).toISOString().replace('.000Z', 'Z');
}

/** Why a ruling can never be silent (spec 4.4), in the order they are tried. */
export const NEVER_SILENT = ['planted', 'held', 'in-view', 'killswitch', 'answer', 'validation', 'late', 'unanchored', 'unlisted', 'unscorable'] as const;
export type NeverSilent = (typeof NEVER_SILENT)[number];

/**
 * What eligibility is decided from. Every field is required: a caller cannot leave a guard
 * out. A caller that passes `undefined` anyway (an untyped caller, a missing column) is not
 * eligible: each boolean must be exactly `false` to pass (review of 12/3, L4).
 */
export interface EligibilityInput {
  /** The ruling's answer (`ruling.recorded`). Only a would-be settle can be silent. */
  readonly answer: string;
  /** The action segment of the ruling's decision type. */
  readonly action: string;
  /** How many edge checks failed (`ruling.recorded.edgeChecks`). */
  readonly edgeChecks: number;
  /** The item's hold is open at the draw. */
  readonly held: boolean;
  /**
   * Review of 12/3: something of the item is, or was, in the person's view at the ruling's
   * sequence, so a check of this ruling would not be blind (`rulingInView`): the item has a
   * card that is open, deferred (Later) or parked, or an earlier `ruling.recorded` exists for
   * the same item and observation.
   */
  readonly inView: boolean;
  readonly killSwitch: boolean;
  readonly planted: boolean;
  /** The `at` of the item observation the ruling rules, and of the ruling's own event. */
  readonly observedAt: string;
  readonly rulingAt: string;
  /**
   * Review of 12/3: the item's manifest is on the ledger's accepted list, as the log says it
   * (`item.observed.manifestListed`, the item's fold row). A manifest a seat registered and
   * the ledger does not list makes no ruling eligible: it could declare a `no-reply` that
   * matches every action and so define how its own rulings score.
   */
  readonly listed: boolean;
  /**
   * The edge as witness (12/5): the draw's inputs were fixed before the ledger saw the item.
   * True when the log holds no `receipt.issued` before the ruling (a log from before
   * receipts: nothing changes for it), or when the item observation the ruling rules was
   * sent after a receipt that covers the commitment of the ruling's epoch's seed
   * (`seedAnchored`). The fold says which on the ruling's row (`RulingRow.unanchored`), and
   * refuses a draw of an unanchored ruling. Exactly `true` passes; anything else is not eligible.
   * NOT the same thing as a check drawn before a log's first receipt: such a ruling was
   * anchored by this rule (the log had no receipt then), was drawn, and its check is left out
   * of every count for good once the log has a receipt (`drawnBeforeWitness`).
   */
  readonly anchored: boolean;
  /** The kind's outcome set (`kindOutcomeSpec`), whole: the name, the bases and the actions are read. Empty: the kind declares none. */
  readonly outcomes: readonly ScorableOutcome[];
}

/** The part of a declared outcome (`PackOutcome`) that eligibility reads. */
export interface ScorableOutcome {
  readonly outcome: string;
  readonly bases: readonly string[];
  readonly actions: readonly string[];
}

/**
 * Whether one declared outcome could ever SCORE a silent check on `action` (L4): it lists the
 * action, and it can be confirmed: one of its bases is a confirming one (`thread`,
 * `connections`, `followers`). An outcome read only from the messaging list is recorded and
 * never scores, so a kind that has nothing else for an action is unscorable. That holds for
 * `no-reply` too (changed 12/3 after review, with `isConfirming`): a `no-reply` declared with
 * the basis `list` alone can never score.
 */
export function canScore(o: ScorableOutcome, action: string): boolean {
  if (!Array.isArray(o?.actions) || !Array.isArray(o.bases) || !o.actions.includes(action)) return false;
  return o.bases.some((b) => (CONFIRMING_BASES as readonly string[]).includes(b));
}

/**
 * Whether a ruling may be drawn at all (spec 4.4, F5). Eligible only when none of these
 * holds; otherwise it always reaches the person, whatever the draw says:
 *   planted or kill switch on (verdict rows 1 and 3); the item's hold is open; the item is in
 *   view (an open, deferred or parked card, or an earlier ruling on the same observation: the
 *   check would not be blind); the item's manifest is not on the ledger's list; the answer is
 *   not `settle` (`needs-you`, `your-call`, `null`: row 4 wins); an edge check failed; the
 *   ruling arrived more than 24 hours after its item observation's `at` (or before it); in a
 *   log that holds a receipt, the item was not sent after a receipt that covers the
 *   commitment of the epoch's seed (`anchored`: the seed could have been chosen on sight of
 *   the item); no
 *   outcome of the kind can score the ruling's action (`canScore`: it lists the action and
 *   has a confirming basis; a check that can never be scored only hides a
 *   card: `comment`, `follower`, an invite's `leave`, an action only a list read could show).
 * The plane and the verifier's check 3 call this same function.
 *
 * What the 24-hour rule bounds, exactly: the time between the plane receiving an item
 * observation and receiving its ruling, both on the plane's clock. It does NOT bound an edge
 * that holds back the item observation as well, watches the outcome, and then posts the
 * item, the ruling and the outcome in order: core cannot see that (spec 4.5, "the limit").
 */
export function eligible(i: EligibilityInput): { eligible: true } | { eligible: false; reason: NeverSilent } {
  const no = (reason: NeverSilent) => ({ eligible: false as const, reason });
  // Each guard passes only on exactly `false` (or exactly 0): `undefined`, null and any other value fail closed.
  if (i.planted !== false) return no('planted');
  if (i.held !== false) return no('held');
  if (i.inView !== false) return no('in-view');
  if (i.killSwitch !== false) return no('killswitch');
  if (i.answer !== 'settle') return no('answer');
  if (i.edgeChecks !== 0) return no('validation');
  if (typeof i.rulingAt !== 'string' || typeof i.observedAt !== 'string') return no('late');
  const late = tsMicros(i.rulingAt) - tsMicros(i.observedAt);
  if (!(late >= 0 && late <= LATE_RULING_MS * 1000)) return no('late');
  // The edge as witness: exactly `true`, so a caller that leaves the fact out is not eligible.
  if (i.anchored !== true) return no('unanchored');
  // The outcome set counts only under a listed manifest: exactly `true`, so a missing fact fails closed.
  if (i.listed !== true) return no('unlisted');
  if (typeof i.action !== 'string' || !Array.isArray(i.outcomes) || !i.outcomes.some((o) => canScore(o, i.action))) return no('unscorable');
  return { eligible: true };
}
