import { DEFAULT_DUE_DAYS, kindQueueSpec, type ChainedEvent, type PackManifest } from '@bantuo/core';
import { ACCEPTED_LONGEST_DUE_DAYS } from './manifest-list.ts';

/**
 * A CUT EXPORT (export format 5; design `2026-12-09-t4-f7-piece-6-design.md`, the founder's
 * decisions of 12/7). The ledger hands a person who is not its operator a file that STOPS
 * before the oldest thing it must keep hidden (a silent check, a blind card): the events up
 * to a week's edge, the fold tables of those events, and one more header key, `cut`, which
 * names the file's last event. Everything this verifier says of such a file follows from
 * three rules, and this module holds the two that are not check 7's own:
 *
 *   WHERE IT MAY END (`cutEdgeProblem`; check 3, `CUT_NOT_AT_WEEK_EDGE`): on a week's close
 *   or abandonment, or on a `receipt.issued` that stands after the file's last week opening
 *   with no ruling between the two. A file that ends anywhere else was cut mid-week.
 *
 *   HOW OLD IT MAY BE (`CutAge`; worked out in `witness.ts`, said here). The age of a cut is
 *   read on the EDGE'S OWN CLOCK and on nothing the ledger writes: not `cut.at`, not the
 *   export's `exportedAt`, not a receipt's time in the log. Per receipts file:
 *     now             the file's own `exportedAt` (when the person ran `receipts export`);
 *     fresh by        now, less when the request whose receipt is the newest this cut holds was
 *                     FIRST SENT. A receipt is written when its request lands, so the cut is
 *                     no older than that: an UPPER bound, and nothing more;
 *     held for        now, less the earliest time the edge had an answer WITH A RECEIPT that
 *                     this cut does not hold. EVIDENCE: the ledger gave the edge a receipt
 *                     that long ago, and its export still ends before it;
 *     unanswered for  now, less when the oldest request after that receipt that has no answer
 *                     was first sent. NOT evidence: a silent ledger and a laptop that was off
 *                     write the same row.
 *   A file that is fresh by 54 days or less settles it. Otherwise the worst evidence of any
 *   file decides: held for more than 54 days is PARTIAL (`CUT_HELD_BACK`), for more than 54
 *   days plus the longest time a spot-check card may stay open is a FAILURE
 *   (`CUT_TOO_OLD`). No evidence either way is PARTIAL (`CUT_NOT_BOUNDED`): never a pass, and
 *   never a failure.
 *
 * No line made here holds a value from either file other than a `seq`, a count, or a date
 * this verifier parsed and wrote again itself.
 */

export const DAY_MS = 86_400_000;
/**
 * How long a hidden silent check can hold a cut at a week (51 days: the week may stay open 14, a check stays hidden 30,
 * or 37 when it differs and no one-tap card has opened), and 3 days of slack. A cut proven younger than this is fresh.
 */
export const CUT_FRESH_DAYS = 54;
/**
 * Fix round 2: how far the clocks of TWO of the person's computers may differ before one file's times are read against
 * another's. A file whose anchor request was first sent at P proves the cut reaches at least to P (a receipt is written
 * when its request lands, at or after its first sending). A receipt ANOTHER install had more than this long before P was
 * written before the cut's end, so the cut must hold it. FOUR days (0.16.0; the founder's decision of 12/7; it was two).
 * A computer set to the wrong time zone is off by at most 14 hours, so two computers each wrong that way, in opposite
 * directions, differ by 28 hours; two days covered that, and still failed two honest installs whose clocks were three
 * days apart (a wrong date, not a wrong zone). Four days is still far below anything the rule is there to catch (a
 * record weeks behind). The cost is exact: a ledger that gives one install receipts and never writes what it sent, while
 * another install's fresh file hides it, is failed by this rule two days later than before; the held-for stages
 * (`CUT_HELD_BACK`, `CUT_TOO_OLD`) do not move. A clock wrong by more than that is the first question on the line.
 *
 * WHY THE STEADY DIFFERENCE OF EACH FILE IS NOT TAKEN OUT HERE (piece 6e, 0.15.1; asked after the review of 6a to 6d, where
 * two honest installs with clocks three days apart failed this rule). Step 7h measures a file's steady difference against
 * the times THE LOG gives that file's receipts (`stepClock`). Used here, that would hand the rule to the ledger:
 *   - the log's times are the ledger's own word. A ledger that dates the receipts of the install the cut ends on N days
 *     early makes that install's clock read N days fast, and P moves N days back with it. The rule exists to fail a
 *     ledger that gives install B receipts and never writes what B sent, while a fresh file of install A hides it; with
 *     the difference taken out, that ledger chooses N and the rule never fires;
 *   - and in that very attack install B has NOTHING in the cut, so B's own difference cannot be measured at all;
 *   - nothing else in either file ties the two clocks together: each install names only its own receipts.
 * So the allowance stays a fixed number of days read on the edges' own clocks, and the line says plainly what an honest
 * person with two clocks apart can and cannot do. Widening the allowance is the only sound lever, and it widens the window
 * of the attack by the same amount: the founder decided it on 12/7 (two days to four).
 */
export const CUT_CLOCKS_ALLOWANCE_DAYS = 4;

/** The longest a card of one of this verifier's ACCEPTED manifests, or of a manifest the person gave, stays open. */
export function longestDueDaysOf(given: readonly PackManifest[] = []): number {
  let days = Math.max(DEFAULT_DUE_DAYS, ACCEPTED_LONGEST_DUE_DAYS);
  // A manifest the PERSON supplies (`--manifests`) counts. One only the export carries does not: the ledger wrote the
  // export, and could carry one with the schema's 90 days to widen its own bound.
  for (const m of given) for (const k of m.kinds) { try { days = Math.max(days, kindQueueSpec(m, k.kind)?.dueDays ?? DEFAULT_DUE_DAYS); } catch { /* a manifest core cannot read widens nothing */ } }
  return days;
}

/**
 * Whether a cut file ends where a cut may end. Null: it does. Otherwise the event the finding is about and a closed word.
 *   on a week's close or abandonment: yes (the file holds no part of the week after it);
 *   on a `receipt.issued`: yes, when the file holds a week opening and no `ruling.recorded` stands after the last one
 *     (the cut is the edge's last receipt before the hidden week's first ruling: the founder's decision 1 of 12/7);
 *   anything else, or a receipt in a file that never opens a week, or with a ruling after the last opening: mid-week.
 */
export function cutEdgeProblem(events: readonly ChainedEvent[]): { seq: number; why: 'last-event' | 'no-week' | 'ruling-after-the-last-opening' } | null {
  const last = events[events.length - 1];
  if (last === undefined) return { seq: 0, why: 'last-event' };
  if (last.type === 'epoch.closed' || last.type === 'epoch.abandoned') return null;
  if (last.type !== 'receipt.issued') return { seq: last.seq, why: 'last-event' };
  let opened = -1;
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.type === 'epoch.opened') { opened = i; break; }
  if (opened < 0) return { seq: last.seq, why: 'no-week' };
  for (let i = opened + 1; i < events.length; i++) if (events[i]!.type === 'ruling.recorded') return { seq: events[i]!.seq, why: 'ruling-after-the-last-opening' };
  return null;
}

export const CUT_NOT_AT_WEEK_EDGE_MEANING = 'this export is CUT (format 5), and it does not end where a cut may end. A ledger cuts at a week\'s edge: the file\'s last event is the close (or the abandonment) of a week, or it is a receipt that stands after the file\'s last week opening with no ruling between the two (the last receipt your edge was given before the first ruling of the week that holds something hidden). This file ends somewhere else, so part of a week\'s rulings is in it and part is not, and nothing says which part was chosen';

/** One receipts file's readings of a cut's age. Every time is the edge's own, written again by this verifier. */
export interface CutFileAge {
  /** Its place among the `--receipts` given, from 1. */
  file: number;
  /**
   * `used`: read. `damaged`: it does not follow its own chain. `after-the-cut`: the export holds no receipt of any request
   * of it AND no receipt in the name of any seat it names that another given file did not make (or its first row is the
   * person's word that the journal was lost): the record begins after the cut, and nothing of it is used but its age
   * reading. `written-again`: the export holds no receipt of any request of it, and DOES hold receipts in its own seat's
   * name that no given file made: a failure of check 7.
   */
  state: 'used' | 'damaged' | 'after-the-cut' | 'written-again';
  retired?: true;
  /** When the file says it was written (`exportedAt`). Absent: an older edge wrote it. */
  writtenAt?: string;
  /** The newest receipt of this record the cut holds: its `seq`, when its request was first sent, and when the edge had the answer. */
  anchorSeq?: number;
  anchorSentAt?: string;
  anchorHadAt?: string;
  /** Piece 7: the record holds a `gap` row after the anchor's row (the person's word that rows are missing: a folder put back from a backup, or a copy). */
  gapAfterAnchor?: true;
  /** Whole days from the anchor's first sending to `writtenAt`; `fresh`: at most `CUT_FRESH_DAYS`. Absent without `writtenAt`. */
  freshByDays?: number;
  fresh?: boolean;
  /** Receipts the record holds after the anchor that the cut does not hold: set aside. */
  receiptsAfterCut: number;
  /** The earliest time the edge had one of them, and whole days from then to `writtenAt`. */
  heldSince?: string;
  heldDays?: number;
  /** The first sending of the oldest request after the anchor that has no answer, and whole days from then to `writtenAt`. */
  unansweredSince?: string;
  unansweredDays?: number;
  /** When the edge had its newest answer from the ledger THAT CARRIED A RECEIPT. */
  newestReceiptAt?: string;
  /** When the edge had its newest answer with NO receipt (a refusal, an error), only when that is later than `newestReceiptAt`: it binds nothing, and must not read as fresher than it is. */
  newestAnswerAt?: string;
}

export type CutNotBounded = 'no-receipts-file' | 'no-usable-file' | 'record-after-the-cut' | 'no-exported-at' | 'unanswered' | 'idle';

/** What the receipts files given say of how old a cut export is. */
export interface CutAge {
  /** `fresh`: some file proves it at most `freshDays` old. `held-back`, `too-old`: no file does, and one holds a receipt the cut has lacked for that long. `not-bounded`: no evidence either way. */
  stage: 'fresh' | 'held-back' | 'too-old' | 'not-bounded';
  /** Why nothing bounds it (only with `not-bounded`). */
  why?: CutNotBounded;
  freshDays: number;
  /** `freshDays` plus the longest time a spot-check card may stay open: held for longer than this fails. */
  failDays: number;
  longestDueDays: number;
  /** The file whose reading decided a `held-back`, `too-old` or `not-bounded` stage (its place among those given). */
  decidedBy?: number;
  files: CutFileAge[];
}

const day = (iso: string | undefined) => (iso === undefined ? '(no date)' : iso.slice(0, 10));
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;
const ofFile = (age: CutAge, f: CutFileAge) => (age.files.length > 1 ? `receipts file ${f.file}` : 'your receipts file');
const decider = (age: CutAge): CutFileAge | undefined => age.files.find((f) => f.file === age.decidedBy);

/**
 * 6g fix rounds 1 to 3 (G1). An honest cut can stand past the fresh bound while an open spot-check card holds it. With
 * the FULL journal of the install whose ruling the card asks about, the reading is CUT_HELD_BACK (that install was given
 * receipts after the cut). The idle CUT_NOT_BOUNDED reading meets it only when the rulings that hold the cut come from a
 * seat no given file vouches for (another install of the person's; or a seat the ledger made up) or the journal given is
 * missing rows (a stale receipts file). So the card is offered for another install's rulings, and only while the record's
 * own upper bound on the cut's age is within the fail bound (past it a card cannot explain the cut, and the sentence would
 * hand a withholding ledger beside an idle edge an excuse). The idle record cannot accuse: its "fresh by" is an upper
 * bound on the cut's age, not the age.
 */
export function notBoundedOpenCard(failDays: number): string {
  return `An honest cause, when another install of yours makes rulings: an OPEN spot-check card, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open), can hold a cut up to ${failDays} days. Answer or decline every open one and export again, or wait: the cut moves when that card is answered, declined or due. If the export still ends at the same place once every open card is answered, declined or due, a card is not what holds it`;
}

/** 6g fix round 3: a person with one install, whose full journal would read CUT_HELD_BACK if its own rulings held the cut. */
export const NOT_BOUNDED_ONE_INSTALL = 'If you run no other install, export the receipts file again and download the export again; if it still reads this way, nothing your own edge sent holds this cut, and the ledger holds it on rulings no file of yours vouches for: report it with this log';

/**
 * Piece 7 (the 6g follow-up). The same person, when the record holds a gap row after the anchor (`witness gap`, from a data
 * folder put back from a backup, or a copy): the rulings that hold the cut may be the person's own, from the stretch the
 * record forgot, so "report it" would send an honest person to accuse an honest ledger. The reading stays bounded: a
 * receipt the edge was given after the gap, still missing from the cut, is read by the held-back and fail bounds as any other.
 */
export function notBoundedOneInstallAfterGap(freshDays: number): string {
  return `If you run no other install: your record holds a gap row after that receipt (bantuo-edge witness gap), so the rulings that hold this cut may be your own, from the stretch your record does not hold. That is not by itself a reason to report the ledger. An OPEN spot-check card on one of those rulings, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open), can hold the cut: answer or decline every open one, then export the receipts file again and download the export again, or wait: a receipt your edge was given after the gap that an export still lacks more than ${days(freshDays)} later reads CUT_HELD_BACK`;
}

/** `CUT_NOT_BOUNDED`, by why: said on check 1 (and on check 7 for a record that begins after the cut). */
export function notBoundedMeaning(age: CutAge): string {
  const f = decider(age);
  const head = 'this export is CUT, and nothing your own edge recorded says how old the cut is';
  // (A record the export holds a request of, and none of the receipts the edge counted: it has no reading to give.)
  if ((age.why === 'unanswered' || age.why === 'idle') && f !== undefined && f.freshByDays === undefined) return `${head}: this export holds a request of the record you gave and none of the receipts your edge counted, so the record gives no reading of the cut's age (see check 7 for what that is)`;
  switch (age.why) {
    case 'no-receipts-file': return `${head}: no receipts file was given. Nothing but the ledger's own word says how old this cut is, and nothing binds what it withholds. On the computer that runs your edge: bantuo-edge receipts export --out receipts.json; then run this again with --receipts receipts.json`;
    case 'no-usable-file': return `${head}: no receipts file given here could be used (see check 7). Nothing but the ledger's own word says how old this cut is`;
    case 'record-after-the-cut': return `${head}: this export holds no receipt of the record you gave, and nothing in the name of its seat, so the record begins after the cut and nothing of it was used. It cannot prove the cut fresh. If another install of your edge was running before this one, give its receipts file as well (one more --receipts); otherwise wait for an export that reaches this record's first receipt.${afterCutWait(age, f)}`;
    case 'no-exported-at': return `${head}: the receipts file does not say when it was written (it is from an edge older than this verifier's rule). Nothing but the ledger's own word says how old this cut is. Update the edge, export the receipts file again (bantuo-edge receipts export --out receipts.json), then the log, and run this again`;
    case 'unanswered': return `${head}. Your edge has had no answer from the ledger since ${day(f?.unansweredSince)} (${days(f?.unansweredDays ?? 0)} before ${ofFile(age, f!)} was written), and the last receipt of yours this export holds answers a request first sent ${days(f?.freshByDays ?? 0)} before that: more than ${age.freshDays}. A ledger that stopped answering your edge and a computer that was off write the same record, so this is not a failure; it is not a pass either, for as long as it lasts. Run a sweep; if it is answered, export both files again`;
    default: return `${head}. This record holds nothing between ${day(f?.anchorHadAt)} and ${day(f?.heldSince ?? f?.writtenAt)}: the last receipt of it this export holds answers a request first sent ${days(f?.freshByDays ?? 0)} before ${f === undefined ? 'the receipts file' : ofFile(age, f)} was written, more than ${age.freshDays}. It cannot say how old this cut is${f?.retired === true ? ' (the install is retired: this stays said when its file is given alone)' : ''}.${f?.freshByDays !== undefined && f.freshByDays <= age.failDays ? ` ${notBoundedOpenCard(age.failDays)}.` : ''} If another install of your edge is running, give its file as well (one more --receipts). ${f?.gapAfterAnchor === true ? notBoundedOneInstallAfterGap(age.freshDays) : NOT_BOUNDED_ONE_INSTALL}`;
  }
}

/**
 * How long "wait for an export that reaches this record" may last (fix round 1): a record that begins after the cut still
 * holds receipts the edge was given, so the wait is counted from the first of them, by the same two stages as any other.
 */
export function afterCutWait(age: CutAge, f: CutFileAge | undefined): string {
  if (f === undefined || f.heldSince === undefined || f.heldDays === undefined) return '';
  return ` That wait is counted: your edge was first given a receipt of this record on ${day(f.heldSince)}, ${days(f.heldDays)} before ${ofFile(age, f)} was written. A cut that still ends before it after more than ${age.freshDays} days is CUT_HELD_BACK, and after more than ${age.failDays} a failure (CUT_TOO_OLD)`;
}

/** `CUT_HELD_BACK`: check 7, PARTIAL. The remedy that costs nothing comes first. */
export function heldBackMeaning(age: CutAge): string {
  const f = decider(age);
  return `FIRST: download the export again and run this again; an old download reads the same. Then: the ledger gave your edge a receipt on ${day(f?.heldSince)}, and ${days(f?.heldDays ?? 0)} later (when ${f === undefined ? 'the receipts file' : ofFile(age, f)} was written) this export still ends before it. A hidden silent check cannot hold a cut longer than ${age.freshDays} days; only an unanswered spot-check card can. Look at your queue for an OPEN spot-check card, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open: look there too): it may have opened weeks after ${day(f?.heldSince)} (a card a silent check held back opens when that check is revealed), so its own date does not matter. Answer or decline every open one and export again. If none is open, or the export still ends before that receipt after you have answered or declined every open one, the ledger is withholding more than its rules allow. Past ${age.failDays} days this is a failure (CUT_TOO_OLD)`;
}

/** `CUT_TOO_OLD`: check 7, FAIL. Its three honest causes, in this order, before what it means. */
export function tooOldMeaning(age: CutAge): string {
  const f = decider(age);
  return `FIRST: download the export again and run this again. THEN: was this computer's clock wrong by days on either date here (${day(f?.heldSince)}, when your edge was given the receipt; ${day(f?.writtenAt)}, when ${f === undefined ? 'the receipts file' : ofFile(age, f)} was written)? THEN: does the ledger use a pack manifest whose cards stay open longer than any this verifier knows (the longest it knows is ${days(age.longestDueDays)})? If so, run this again with that manifest (--manifests). If none of the three: the ledger gave your edge a receipt on ${day(f?.heldSince)} and ${days(f?.heldDays ?? 0)} later its export still ends before it. Nothing in its rules allows that: a hidden check holds a cut for at most ${age.freshDays} days and a spot-check card for at most ${age.failDays}`;
}

/**
 * What a report of a cut file says FIRST, before check 1. Every date is the edge's own; no count of withheld events is
 * printed (the file does not say how many there are, and the verifier must not guess).
 */
export function cutLeadLines(cut: { seq: number }, age: CutAge | null): string[] {
  const lines = [`This export is CUT. It ends at seq ${cut.seq}. The ledger withholds later events while a silent check or a spot-check card of a later week is hidden from you.`];
  if (age === null || age.files.length === 0) return [...lines, 'No receipts file was given: nothing but the ledger\'s own word says how old this cut is, and nothing binds what it withholds.'];
  for (const f of age.files) {
    const name = age.files.length > 1 ? `Receipts file ${f.file}` : 'Your receipts file';
    if (f.state === 'damaged') { lines.push(`${name} does not follow its own chain: nothing of it was used.`); continue; }
    if (f.state === 'written-again') { lines.push(`${name}: this export holds no receipt of it, and it holds receipts in your sign-in's name that this record has no request for. FIRST: was this data folder started on a sign-in that already had a record in another folder (a reinstall, a new folder after a retire, the fresh folder after a copied one)? If so, say it once in that folder (bantuo-edge witness earlier-record), export the receipts file again and run this again. If not, see check 7.`); continue; }
    if (f.state === 'after-the-cut') { lines.push(`${name}: this export holds no receipt of it. The record begins after the cut, and cannot prove the cut fresh.${f.heldSince !== undefined ? ` Your edge was first given a receipt of it on ${day(f.heldSince)}${f.heldDays !== undefined && f.writtenAt !== undefined ? `, ${days(f.heldDays)} before the file was written (${day(f.writtenAt)})` : ''}.` : ''}`); continue; }
    // (A record the export holds a request of, and none of the receipts the edge counted: check 7 says what that is.)
    if (f.anchorHadAt === undefined) { lines.push(`${name}: this export holds a request of this record, and none of the receipts your edge counted. It cannot say how old this cut is (see check 7).`); continue; }
    const had = `${age.files.length > 1 ? `${name}: your edge` : 'Your edge'} had the last receipt this file holds on ${day(f.anchorHadAt)}${f.anchorSentAt !== undefined && day(f.anchorSentAt) !== day(f.anchorHadAt) ? ` (for a request it first sent on ${day(f.anchorSentAt)})` : ''}.`;
    const written = f.writtenAt === undefined ? `${name} does not say when it was written (an older edge): it cannot say how old this cut is.`
      : `${name} was written on ${day(f.writtenAt)}: ${days(f.freshByDays ?? 0)} after that request was first sent.`;
    const after = f.receiptsAfterCut === 0 ? 'It holds no receipt after the cut.' : f.receiptsAfterCut === 1 ? 'It holds 1 receipt after the cut. A later export must hold it.' : `It holds ${f.receiptsAfterCut} receipts after the cut. A later export must hold every one of them.`;
    lines.push(`${had} ${written} ${after}`);
    if (f.unansweredSince !== undefined) lines.push(`Your edge has had no answer from the ledger since ${day(f.unansweredSince)}${f.unansweredDays !== undefined ? `: ${days(f.unansweredDays)}` : ''}. A request first sent that day is still open.`);
    else if (f.newestReceiptAt !== undefined) lines.push(`Your edge's newest receipt from the ledger is from ${day(f.newestReceiptAt)}.${f.newestAnswerAt !== undefined ? ` (It was answered again on ${day(f.newestAnswerAt)}, with no receipt: a refusal or an error. That answer binds nothing.)` : ''}`);
    else if (f.newestAnswerAt !== undefined) lines.push(`Your edge has no receipt from the ledger in this record. Its newest answer, on ${day(f.newestAnswerAt)}, carried none (a refusal or an error): it binds nothing.`);
    if (f.retired === true) lines.push(`${name} is a RETIRED install's: no newer receipt can come from it.`);
  }
  if (age.stage === 'fresh') lines.push(`So the cut is at most ${days(age.freshDays)} old by your own edge's clock: no finding from its age.`);
  else if (age.stage === 'held-back') lines.push(`No file proves the cut at most ${days(age.freshDays)} old, and a receipt your edge was given is still missing from it: CUT_HELD_BACK (check 7).`);
  else if (age.stage === 'too-old') lines.push(`A receipt your edge was given more than ${days(age.failDays)} ago is still missing from this export: CUT_TOO_OLD (check 7).`);
  else lines.push(`Nothing here proves the cut at most ${days(age.freshDays)} old: CUT_NOT_BOUNDED (check 1). Not a pass, and not a failure.`);
  return lines;
}

/** What a cut file with a receipts file does NOT show (the design's section 6), said on every report of one whose check 7 read a receipts file. */
export const CUT_LIMITS = 'WHAT A CUT FILE DOES NOT SHOW: anything after its last event; that the ledger cut where its rule says and not earlier (it may serve any week\'s edge inside the bound); that the receipt it ends on is the last one before the hidden week\'s first ruling. With a receipts file a cut can delay what you see; it cannot change what your edge sent and was given a receipt for';
