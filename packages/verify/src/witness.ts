import {
  actionOf, canScore, drawU, EDGE_NEVER_SENT, EDGE_RECORD_BEHIND, epochTaint, epochWeekStart, foldAll, isConfirming, isDrawn, itemIdOf2, kindNoReplyDays, kindOutcomeSpec, manifestDecisionTypes, noReplyDueOf, outcomeRefusal, parseDecisionType, receiptsChainBreak, rulingId as rulingIdOf, silentResult,
  witnessHoldDigest, witnessItemDigest, witnessOutcomeDigest, witnessRedraftDigest, witnessReplayDigest, witnessRulingDigest, witnessSkipsDigest,
  type ChainedEvent, type FoldState, type GapScore, type PackManifest, type ReceiptsAck, type ReceiptsEntry, type ReceiptsFile, type ReceiptsRow, type WitnessMiss, type WitnessPricing,
} from '@bantuo/core';
import type { CheckResult } from './checks.ts';
import { afterCutWait, CUT_CLOCKS_ALLOWANCE_DAYS, CUT_FRESH_DAYS, CUT_LIMITS, DAY_MS, heldBackMeaning, longestDueDaysOf, notBoundedMeaning, tooOldMeaning, type CutAge, type CutFileAge, type CutNotBounded } from './cut.ts';

/**
 * Check 7: the ledger's log against the record the person's own edge keeps (the edge as
 * witness, piece 4). The edge writes down every request it sends to the ledger and every
 * answer it gets, with the RECEIPT each answer carried: the hash of a `receipt.issued`
 * event, which binds every event at or before it. `bantuo-edge receipts export` writes that
 * record as a file, and `--receipts <file>` gives it to this check.
 *
 * THE STEPS, each a function over one shared view (`Ctx`), so a later version adds a step
 * and rewrites none:
 *   7a  the file follows its own two chains (core's `receiptsChainBreak`);
 *   7b  every receipt the record holds is a `receipt.issued` of that seat and request in the log;
 *   7c  each row's receipt stands after the receipt the request named (`sentAfter`), and the
 *       receipts whose place the edge knew (`answer.order`) stand in that order;
 *   7d  the log does not end before the record's newest receipt; what stands after it is counted;
 *   7e  what the edge sent is what the log holds: each entry's digest recomputed from the
 *       event's clear payload with core's own functions;
 *   7f  every event a seat of the record wrote, from its first receipt to its newest, was sent;
 *   and the two words the ledger may say of a receipt (`unknownAfter`, `restoredSince`)
 *   against what the log itself shows;
 *   and, with a file or without one, an observation that a request with a receipt wrote
 *   without saying its content hash is keyed (`UNKEYED_UNDER_RECEIPT`: PARTIAL);
 *   7g  anchoring against the record: (a) whether each ruling the edge sent could be drawn
 *       (its item sent after a receipt that covers the week's seed) is worked out again from
 *       where the events stand, without core's fold, and compared with the fold's own row
 *       (`ANCHOR_DIFFERS`); (b) an item the ledger answered with an id the edge's nonce did
 *       not make ("adopted") was in the log before the edge's request left
 *       (`ITEM_ADOPTED_NOT_OLDER`, `ADOPTED_ITEM_UNWITNESSED`).
 *
 * SEVERAL FILES (one per install of the edge). Each is checked against its own chains alone
 * (7a) and its own receipts (7b, 7c, 7d); what the files' requests wrote is claimed in ONE
 * view of the log, so an event one install sent is known to the others. A seat's event is
 * covered when it lies from the first to the newest receipt of a file that names the seat (a
 * seat in two files: the union), and then some file must have sent it. What the ledger said
 * it "already held" is judged after every file is matched: it is borne out when the event it
 * rests on was sent by an install whose file was given.
 *
 * `--all-installs` is the PERSON'S WORD that the files given are every install of the edge
 * they have run on this ledger. With it, an event written in the name of a seat that no file
 * knows is a failure (`SEAT_NOT_IN_ANY_FILE`) from point F on; without it, it is PARTIAL
 * (`SEAT_NOT_WITNESSED`). F is the log's first receipt, unless a file STATES that its record
 * was lost and begun again (its first row is the person's own `witness gap --journal-lost`):
 * then F is the latest first receipt among such files, since an unknown seat before it may
 * be the lost record's. A record that merely SHOWS a late start (the log holds something of
 * its seat before its first receipt) does not move F (the founder, 12/6): only the person's
 * stated word does.
 *
 * A RETIRED INSTALL (the founder, 12/6). A file whose last row is the person's `retired` row
 * (`bantuo-edge witness retire`) says that install sends nothing more. With `--all-installs`
 * in force, an event or a receipt in the name of a seat that only retired files name, after
 * the newest receipt of every one of them, is a failure (`SEAT_EVENT_AFTER_RETIREMENT`);
 * without the word it is what it was (`TAIL_NOT_WITNESSED`).
 *
 * STEP 7i (piece 5b): WHAT THE EDGE SENT AND THE LOG DOES NOT HOLD. Each thing, once, is in
 * one of three states: RIGHTLY REFUSED (the ledger refused it with a code this verifier works
 * out again from the log: a count, not a finding); WAITING (`SENT_WAITING`, curable: nothing
 * shows the ledger answered this edge more than 24 hours, by the edge's clock, after the
 * thing was first sent); NOT TAKEN (`SENT_NOT_TAKEN`: the ledger did answer this edge more
 * than 24 hours after, and still does not hold it; it goes away, with its charge, when a
 * later sweep gets the thing recorded). A refusal is "right" only on facts the ledger does
 * not write alone: the edge's own times, and a change of the item that a file vouches for. What is not taken is PRICED:
 * handed to core's `measures` as the verifier's own input (`WitnessPricing`), with what a
 * seat no file vouches for wrote. The ledger's page never has that input.
 *
 * A LOG PUT BACK FROM A BACKUP (piece 5c; `stepReceipts`, `stepRestore`). The ledger's own
 * `log.restored` marker excuses a receipt the record holds and the log lacks ONLY when all
 * of this holds, and every part of it rests on the person's own receipts file:
 *   position   every placed receipt of the record counted before the missing one stands
 *              before the marker and every one counted after stands after it; a receipt with
 *              no place of its own (`order: null`) has both bounds too: after the receipt its
 *              request named, and before every placed receipt that answered a later request;
 *   met        the record holds a receipt, named by an answer, that stands AFTER the marker:
 *              the edge has met the restored ledger. Until then a marker over missing
 *              receipts is a FAILURE with its remedy first (`RECEIPT_AFTER_HEAD
 *              [restore-not-yet-met]`: one sweep, export both files again);
 *   only loses between the record's last receipt before the marker and its first after it,
 *              the log holds nothing in the record's seats' names that no row sent
 *              (`RECEIPT_NOT_IN_LOG [written-again-before-the-marker]`, `[...-after-the-marker]`).
 * What the ledger had told the edge it held in an excused request, and the log no longer
 * holds where it stood, is LOST and COUNTED (`LOG_RESTORED`, PARTIAL for good): a lost ruling
 * is drawn again with the seed of the week it was first sent in, and only a seed whose hash
 * the log committed to BEFORE a receipt the person holds is used; where that seed cannot be
 * had every such ruling is a miss. The same ruling recorded again is charged once, by that
 * first draw. It all goes to core's `measures` through the same `WitnessPricing`.
 *
 * A GAP IN THE EDGE'S OWN RECORD (piece 5d; `gapSites`). The person's `gap` row (`bantuo-edge
 * witness gap`: the data folder was put back from a backup) excuses ONE stretch of the log:
 * the one between the receipt the first request after the put-back named and that request's
 * own receipt, where the log holds things in the seat's name that no row accounts for. What
 * stands there is not vouched for and is priced as that (`WITNESS_GAP`, PARTIAL for good).
 * Everything else no row accounts for fails, gap row or not.
 *
 * STEP 7h (piece 5d; `stepClock`, `stepTimes`): THE EDGE'S CLOCK AGAINST THE LOG'S TIMES.
 * Nothing in it fails a log. The steady difference between a file's clock and the log's is
 * taken out before anything is placed in a week (`CLOCKS_DIFFER` above an hour); a receipt
 * dated outside its request's own window is `TIME_OUTSIDE_EDGE_WINDOW`; a week not turned
 * when the edge's record shows it should have been, or turned too fast, is
 * `EPOCH_TURN_NOT_WITNESSED`; and each is priced through the same `WitnessPricing`.
 *
 * THE TAIL (piece 5e; `tailOf`). What stands in the log after the NEWEST RECEIPT ANY GIVEN FILE HOLDS (a receipt one of
 * its own answers names: the edge holds its hash) is bound by nothing the person holds: the ledger can still write it
 * again. So it is in NO COUNT: the counts and rates are core's `measures` over core's fold of the log up to that receipt,
 * read at that receipt's own time, with the same pricing input; and nothing in the tail decides a charge (step 7i, the
 * restore and step 7h read that same fold). Where the tail holds anything that can move a count the check is PARTIAL
 * (`TAIL_NOT_COUNTED`, curable: `bantuo-edge receipts export` says hello first, so a fresh pair of files has a tail of
 * seconds). An empty tail is silent. Checks 1 to 3 and 8 to 11 still walk the whole log.
 *
 * Nothing here reads a fold table or trusts a redundant field of the file (`seats`,
 * `adopted`): both are recomputed. No line holds a value from either file other than a
 * `seq`, a row number, a count, a word from a closed list, or (the restore's lines) a time
 * that this verifier parsed and wrote again itself.
 */
export const WITNESS_CHECK_NAME = 'receipts and events match';

/**
 * Check 7's printed status and sentence for a log that holds NO receipt, no restore marker and no nonce-made item (fix of
 * 12/10, still 0.17.0). Check 7 has been built since 0.12.0, so the report no longer prints "not in this version" for it:
 * the true word is that this log holds nothing for check 7 to match. The ending is the one piece 7 gave check 1 and
 * check 3 (`CHAIN_LIMITS`, `DRAW_LIMITS`). Text only: the JSON keeps `status: 'not-in-this-version'` and gains no field.
 */
export const WITNESS_NOTHING_TO_CHECK = 'nothing to check';
export const WITNESS_NO_RECEIPT = 'this log holds no receipt, so there is nothing to match: check 7 needs a log whose ledger gives your edge receipts, and your edge\'s receipts file';

export const WITNESS_FAIL_CODES = ['RECEIPT_NOT_IN_LOG', 'RECEIPT_AFTER_HEAD', 'RECEIPT_ORDER', 'RESTORE_FLAG_FALSE', 'SENT_NOT_IN_LOG', 'SENT_DIFFERS', 'SEAT_EVENT_NOT_SENT',
  'SEAT_NOT_IN_ANY_FILE', 'ITEM_ADOPTED_NOT_OLDER', 'ANCHOR_DIFFERS', 'SEAT_EVENT_AFTER_RETIREMENT',
  // Piece 6 (0.15.0), a cut export only: a receipt the edge was given is still missing from the export after longer than any rule of the ledger allows.
  'CUT_TOO_OLD'] as const;
export type WitnessFailCode = (typeof WITNESS_FAIL_CODES)[number];
export const WITNESS_PARTIAL_CODES = [
  'RECEIPTS_NOT_CHECKED', 'RECEIPTS_FILE_DAMAGED', 'RECEIPTS_FILE_HOLDS_NONE', 'LOG_RESTORED', 'WITNESS_GAP', 'SENT_WAITING', 'SENT_NOT_TAKEN',
  'SEAT_NOT_WITNESSED', 'WITNESS_STARTS_LATE', 'TAIL_NOT_COUNTED', 'RECORD_ENDS_EARLY', 'RESTORE_FLAG_UNSAID', 'UNKEYED_UNDER_RECEIPT',
  'ADOPTED_ITEM_UNWITNESSED', 'DRAW_DODGED', 'CLOCKS_DIFFER', 'TIME_OUTSIDE_EDGE_WINDOW', 'EPOCH_TURN_NOT_WITNESSED',
  // Piece 6 (0.15.0), a cut export only. `CUT_NOT_BOUNDED` on check 7 is said of ONE receipts file (its record begins after the cut); of the cut's age it is check 1's.
  'CUT_HELD_BACK', 'CUT_NOT_BOUNDED',
  // The copy guard (0.17.0): a ruling drawn as if not held, because the only hold on its item stood in a gap's stretch.
  'GAP_HOLD_DRAWN',
  // GAP-200 (0.19.0): a log with no receipt and no receipts file. A ledger that stripped every receipt from the log would
  // otherwise pass check 7 as "nothing to check" (exit 0). Only the person's word (`--no-receipts`) that their edge never
  // got a receipt makes it "nothing to check" again.
  'LOG_HOLDS_NO_RECEIPT',
] as const;
export type WitnessPartialCode = (typeof WITNESS_PARTIAL_CODES)[number];
/**
 * The partial codes the PERSON can cure (by giving a file, exporting again, or waiting for a sweep). Their lines lead check
 * 7's detail, each under "WHAT YOU CAN DO". Every other partial code stays said for good, or is the next version's to account for.
 */
export const WITNESS_CURABLE: readonly WitnessPartialCode[] = ['RECEIPTS_FILE_DAMAGED', 'SENT_WAITING', 'TAIL_NOT_COUNTED', 'RECORD_ENDS_EARLY', 'SEAT_NOT_WITNESSED', 'CLOCKS_DIFFER'];
/** How long, by the edge's own clock, the ledger may go on answering an edge before a thing it still does not hold is NOT TAKEN. */
export const SENT_NOT_TAKEN_AFTER_MS = 24 * 3_600_000;
/** How near a week's turn (the ledger's clock) a sending (the edge's clock) is read as belonging to either week. */
export const WEEK_TURN_SLACK_MS = 10 * 60_000;
/** An outcome first sent this long after its check was drawn would have been left out as late, not scored. */
const NOT_OBSERVED_MS = 30 * 86_400_000;
/** Step 7h: a steady difference between the edge's clock and the log's times above this is PARTIAL (`CLOCKS_DIFFER`); above the slack and up to this it is a note. */
export const CLOCKS_DIFFER_MS = 3_600_000;
/** Core's own bound: a ruling dated more than this after its item is never drawn (`LATE_RULING_MS`). */
const LATE_RULING_AFTER_MS = 24 * 3_600_000;
/** Step 7h, rule 3: two weeks opened between two receipts the edge was given less than this apart were turned faster than a week can turn. */
const TWO_TURNS_AT_LEAST_MS = 6 * 86_400_000;

/** The order to export in, said wherever the two files may be out of step. */
export const EXPORT_ORDER = 'let no sweep run, export the receipts file FIRST (bantuo-edge receipts export --out receipts.json), then export the log, and run this again';

/** What a failing code means, in fixed words. */
export const WITNESS_FAIL_MEANING: Record<WitnessFailCode, string> = {
  RECEIPT_NOT_IN_LOG: 'the ledger gave your edge a receipt that is not in this log (or stands there for another request). Events were removed or rewritten after your edge was given it',
  RECEIPT_AFTER_HEAD: `this log ends before a receipt your edge holds. FIRST TRY THIS: your edge may simply have run after this log was exported, so ${EXPORT_ORDER}. If it still says this, the log's newest events were cut off`,
  RECEIPT_ORDER: 'receipts stand in this log in another order than your edge was given them',
  RESTORE_FLAG_FALSE: 'the ledger told your edge that its log had been restored from a backup, and this log does not bear that out',
  SENT_NOT_IN_LOG: 'the ledger told your edge it had recorded (or already held) something, and this log does not hold it where it must stand',
  SENT_DIFFERS: 'something your edge sent stands in this log with other facts than it was sent with',
  SEAT_EVENT_NOT_SENT: 'this log holds something written in the name of your edge\'s seat, between its first receipt and its newest, that your edge has no record of sending. (One honest cause: your edge\'s data folder was put back from a backup, so its record forgot what it sent. If so, run: bantuo-edge witness gap; then a sweep; then export both files again)',
  SEAT_NOT_IN_ANY_FILE: 'this log holds events written by a seat that none of the receipts files you gave knows, and you said (--all-installs) that those files are every install of the edge you have run on this ledger. FIRST CHECK THIS: have you run the edge anywhere else (another computer, an earlier install, a copy, or THIS computer before its data folder was lost or replaced)? If so, export that install\'s receipts file as well and give it with one more --receipts. If that install is gone and its record with it (a lost laptop; a data folder that was deleted, so that the edge started over with a new sign-in and there is no journal to say was lost), you cannot say "all": run this again WITHOUT --all-installs (those events are then reported as not witnessed, which is neither a pass nor a failure). If you are sure the files are every install you have run: the ledger wrote events in the name of a seat your edge never had',
  ITEM_ADOPTED_NOT_OLDER: 'the ledger answered an item your edge sent with the id of an item it said it already held, and this log shows that item first written, in your own edge\'s seat\'s name, AFTER your edge\'s request had left, by nothing your edge recorded sending. An item\'s id decides which rulings are checked silently, and this one was not made from your edge\'s number. (One honest cause: your edge\'s data folder was put back from a backup. If so, run: bantuo-edge witness gap; then a sweep; then export both files again)',
  SEAT_EVENT_AFTER_RETIREMENT: 'a receipts file you gave says its install was RETIRED (its last row is your own word, bantuo-edge witness retire: that install sends nothing more), you said (--all-installs) that the files are every install you have run, and this log holds something written in that install\'s seat\'s name AFTER the newest receipt its record holds. FIRST CHECK THIS: was the same sign-in used on another computer or in another data folder (a copy of the old one)? If so, that copy is an install too: give its receipts file as well. If not: the ledger wrote in the name of a seat whose edge had stopped. WHAT THIS RESTS ON: the receipts file is your own and unsigned. Nothing in it proves to anyone else when the install was retired; it shows you, who hold it, that your retired install did not send this',
  CUT_TOO_OLD: 'this export is CUT, and a receipt the ledger gave your edge is still missing from it after longer than any rule of the ledger lets it withhold one. FIRST: download the export again and run this again (an old download reads the same). THEN: was this computer\'s clock wrong by days when your edge was given that receipt, or when the receipts file was written? THEN: does the ledger use a pack manifest whose cards stay open longer than any this verifier knows? If so, run this again with that manifest (--manifests). If none of the three: nothing in the ledger\'s rules allows it',
  ANCHOR_DIFFERS: 'a ruling can be checked silently only when its item was sent after a receipt that covers the week\'s seed. This verifier works that out twice for every ruling your edge sent, once with the shared code that folds the log and once from where the events stand, and the two do not agree. That is a fault in the verifier, or a log made to use one: there is nothing for you to fix in your edge; report it with this log',
};

/** After a restore: what the person does so the edge meets the restored ledger and puts back what was lost. */
export const RESTORE_REMEDY = 'run one sweep on the computer that runs your edge (it then learns what the ledger lost and sends it again), then export the receipts file FIRST (bantuo-edge receipts export --out receipts.json), then export the log, and run this again';

/**
 * What a failure means where its narrowing word says more than its code: `CODE [why]`. A restore's three failures reuse
 * two codes (design of piece 5, section 8), and each has its own cause and its own remedy.
 */
/**
 * `RECEIPT_NOT_IN_LOG [written-again-before-the-cut]` said of a WHOLE RECORD (no row: the cut holds none of its requests,
 * and holds receipts in its seat's name that no file made). The everyday cause is asked FIRST, with its one action, before
 * anything that reads as an accusation (fix round 2): a new data folder on a sign-in that had an earlier record.
 */
export const WRITTEN_AGAIN_WHOLE_RECORD = 'this export is CUT. It holds NONE of the requests your receipts file records, and it DOES hold receipts in your sign-in\'s name that the file has no request for. FIRST, THE EVERYDAY CAUSE: was this data folder started on a sign-in that already had a record in ANOTHER data folder (you reinstalled and the old folder is gone; you retired the old folder and began a new one; or this is the fresh folder you started after two copies of one folder went separate ways)? Then those receipts are the earlier folder\'s, and this record simply begins after the cut. Say so, once, in this data folder: bantuo-edge witness earlier-record; then export the receipts file again (bantuo-edge receipts export --out receipts.json) and run this again. It then reads as a record that begins after the cut: not a pass, and not a failure. (If you still have the earlier folder\'s receipts file, give it as well with one more --receipts: that is better still. Or run this WITHOUT this file until an export reaches this record\'s first receipt.) ONLY IF NONE OF THAT IS SO: a seat writes nothing before its edge\'s first request, so receipts in your sign-in\'s name with none of your record\'s own among them are what a log written again looks like, with every request under another id. Then there is nothing for you to fix: report it with this log. (If you HAVE said it with bantuo-edge witness earlier-record and this still fails: the export holds a receipt in your sign-in\'s name dated at or after this record\'s first request, which an earlier folder cannot have made)';

export const WITNESS_FAIL_WHY_MEANING: Readonly<Record<string, string>> = {
  'RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]': 'this export is CUT, and a receipt the ledger gave one of your installs is not in it, though ANOTHER receipts file you gave proves the cut reaches past it: the cut holds a receipt for a request that other install first sent more than four days AFTER this install had the missing one. A receipt is written when its request lands, so the missing receipt was written before one the cut holds: it is not "after the cut", it was left out. FIRST CHECK THIS: are the clocks of the two computers more than four days apart, or was one of them wrong by days when either request was made? (The two dates are in the first lines of this report.) If so, set both to network time, so that what they write from now on agrees. THAT DOES NOT MEND THIS REPORT: rows already written keep the times they were written with, and this line stays for as long as the export ends before the missing receipt. Until an export reaches that receipt, run this with each install\'s file on its own (this rule compares two files, and says nothing of either read alone); with an export that holds the receipt, both files read right together. This verifier cannot take the difference between the two clocks out by itself: the only thing both clocks can be measured against is the times in the log, and the ledger writes those. If not: the ledger gave your edge a receipt and its log does not hold it where it must stand. There is nothing for you to fix: report it with this log',
  'RECEIPT_NOT_IN_LOG [written-again-before-the-cut]': 'this export is CUT, and your edge holds receipts that are not in it. That alone is what a cut does. But this export ALSO holds a receipt in the name of your edge\'s own seat that no request of your record made, where your record\'s own requests should stand: after the newest receipt of your record that the export still holds, or, when it holds NONE of your record\'s receipts, anywhere at all. Your edge\'s own requests should stand there, each with its receipt; something else was written in their place. So the missing receipts are not read as "after the cut": a ledger could otherwise write its log again and have your real receipts pass as withheld. FIRST CHECK THIS: is the same sign-in used by another install of the edge, or by a copy of this data folder? If so, give that install\'s receipts file as well (one more --receipts). Or was your edge\'s own data folder put back from a backup, so that its record forgot what it sent? If so, run: bantuo-edge witness gap; then a sweep; then export both files again (the stretch is then held back, WITNESS_GAP, and judged when a later export shows your first request after it). Or is this receipts file from a NEW data folder that was started with the same sign-in (so the seat is older than the record, and no lost journal was declared with bantuo-edge witness gap --journal-lost)? If so, run this again WITHOUT this file until an export reaches its first receipt: it is then read as a record that starts late (WITNESS_STARTS_LATE: not a pass, and not a failure). If none of these, there is nothing for you to fix: report it with this log',
  'RECEIPT_AFTER_HEAD [restore-not-yet-met]': `this log says it was put back from a backup (a restore marker), your edge holds receipts that are not in it, and nothing in this log shows the ledger has answered your edge since the marker was written. That is what a restore looks like before your edge has met it, and it is also what a log with its newest events cut off and a marker written over the cut looks like: nothing can be counted until your edge has been answered. FIRST TRY THIS: ${RESTORE_REMEDY}. It then reads as a restore (LOG_RESTORED), with what was lost counted. If the install this file is from is retired and can never sweep again, run this again without that file (and without --all-installs): what it sent is then reported as not witnessed, which is neither a pass nor a failure. If it still says this after a sweep that the ledger answered, the log's newest events were cut off`,
  'RECEIPT_NOT_IN_LOG [written-again-before-the-marker]': 'this log says it was put back from a backup, and receipts your edge holds are missing where the restore marker stands. But between the last receipt of your edge that the log still holds and the marker, the log holds something written in your edge\'s seat\'s name that your edge has no record of sending. A backup only loses what came after it: it cannot hold a request your edge never made. So that stretch was not lost: it was written again. FIRST CHECK THIS: is the same sign-in used by another install of the edge, or by a copy of this data folder? If so, give that install\'s receipts file as well (one more --receipts). Or was your edge\'s own data folder put back from a backup, so that its record forgot what it sent? If so, run: bantuo-edge witness gap; then a sweep; then export both files again. If neither, there is nothing for you to fix: report it with this log',
  'RECEIPT_NOT_IN_LOG [written-again-after-the-marker]': 'this log says it was put back from a backup, and receipts your edge holds are missing where the restore marker stands. But between the marker and the first receipt your edge was given after it, the log holds something written in your edge\'s seat\'s name that your edge has no record of sending. Your edge\'s first request after a restore is the first thing its seat writes. FIRST CHECK THIS: is the same sign-in used by another install of the edge, or by a copy of this data folder? If so, give that install\'s receipts file as well (one more --receipts). Or was your edge\'s own data folder put back from a backup, so that its record forgot what it sent? If so, run: bantuo-edge witness gap; then a sweep; then export both files again. If neither, there is nothing for you to fix: report it with this log',
};

/** How the tail is cured, said wherever something stands after the newest receipt the files hold. */
export const TAIL_CURE = 'on the computer that runs your edge, export the receipts file again (bantuo-edge receipts export --out receipts.json: it says hello to the ledger first, so its newest receipt is from that moment), then export the log at once, and run this again. IF IT STILL SAYS THIS AFTER A FRESH PAIR OF FILES, it is not something you can cure: the ledger did not give your edge a receipt for that hello (your edge\'s export said so when it ran), or it wrote on after it. That is the ledger\'s doing. Ask its operator, and until then read the counts below as they stood at your last receipt';
/** The same place in a report when every file given is a RETIRED install's: no newer receipt can come. */
export const TAIL_RETIRED = 'every receipts file you gave is from a RETIRED install, so no newer receipt can come from it and this stays said. If another install of your edge is running, give its receipts file as well (one more --receipts); to read the counts with everything this log holds, as the ledger\'s own word, run this without a receipts file';

/** `SENT_WAITING` when every usable file given is a RETIRED install's: no sweep of that install can send anything again. */
export const SENT_WAITING_RETIRED = 'your edge sent things this log does not hold, and every receipts file you gave is from a RETIRED install: it sends nothing more, so they will not be sent again from there and this stays said. Nothing is charged for them (the ledger was never shown, by a later answer, to have refused them). There is nothing for you to do with this file; if another install of your edge is running, give its receipts file as well (one more --receipts)';

/** `TAIL_NOT_COUNTED` in a CUT export (piece 6): the cure of a whole export (a fresh receipts export) cannot move a cut. */
export const TAIL_CUT = 'this export is CUT, so a fresh receipts export does not cure this: it gives your edge a newer receipt, and this file still ends where the ledger cut it. These events are counted when a later export holds a receipt of yours after them. There is nothing for you to do with this file';
/** `SENT_WAITING` in a CUT export (piece 6): near a cut everything unrecorded is waiting, and "run a sweep" cannot bring it into this file. `had`: the day the edge had the last receipt the cut holds, written again by this verifier. */
export const sentWaitingCut = (had: string | undefined) => `your edge sent things this export does not hold. This export is CUT: it ends ${had === undefined ? 'before your edge\'s newer receipts' : `with the last receipt of yours that it holds, which your edge had on ${had.slice(0, 10)}`}, and whatever the ledger took after that is not in this file. So near a cut everything unrecorded reads as waiting, and nothing is charged for it. It is the only trace this file can hold of a ledger that stopped taking things at the cut, so it stays said. A later export shows whether the ledger took them: a thing it still does not hold a day after your edge was next answered is then counted against it (SENT_NOT_TAKEN)`;
/** `WITNESS_GAP` in a CUT export where the gap row holds the set-aside rule open (piece 6, the `goesOn` guard). */
export const WITNESS_GAP_AFTER_CUT = 'the receipts file says its own record has a gap (your own word, bantuo-edge witness gap: the edge\'s data folder was put back from a backup, so its record forgot what it had sent). This export is CUT, and after the newest receipt of your record that it holds it holds receipts in your edge\'s seat\'s name that the record has no row for. Without your word that would fail (the stretch would read as written again); with it, the receipts your edge holds after the cut are set aside as they are in any cut file, and nothing in that stretch is vouched for. The stretch is judged when a later export shows your first request after it. Until then this stays said';

/** How to get the file, said wherever it is missing or unusable. */
export const RECEIPTS_HOW = 'on the computer that runs your edge: bantuo-edge receipts export --out receipts.json; then run this again with --receipts receipts.json';

/**
 * `GAP_HOLD_DRAWN` (the copy guard, 0.17.0; design section 3, "The gap-site rules"). Its own sentence, so the README and
 * the report say the same words: the rule, why, that it is never a failure, and the way out.
 */
export const GAP_HOLD_DRAWN_MEANING = 'your receipts file says its own record has a gap (bantuo-edge witness gap), and a hold stands in the one stretch that gap excuses: in your edge\'s seat\'s name, with no row of your record for it. A hold that stands only there exempts no later draw. So a ruling recorded after it on the same item, while it stood, is drawn again with its week\'s seed as if the item were not held; the seed draws it and this log holds no silent check for it, so it is counted as ONE MISS in the rate, once. Nothing vouches for that hold: the forgotten stretch (or a retired copy of this data folder) may have raised it for you, or the ledger may have written it there to keep rulings out of the sample, and this verifier cannot tell which. It is never a failure. WHAT YOU CAN DO from now on: if you judge the item harmless, release the hold in the queue; otherwise keep it held and accept the miss (a real hold, on an injection or a sensitive thread, is worth more than the number), or wait for your edge to hold the item again itself (it does when the item changes and its screen trips): a hold your edge sends is vouched for, and the rulings after it are exempt again. Misses already counted stay counted. This verifier reads every log with a gap row this way, logs written before it included';

/** What a partial code means, in fixed words. */
export const WITNESS_PARTIAL_MEANING: Record<WitnessPartialCode, string> = {
  RECEIPTS_NOT_CHECKED: `no receipts file was given, so these are the ledger's own word and nothing in this log is vouched for as witnessed: not that nothing was removed or changed, and not that the silent draws were fixed before the ledger saw the items. To check them, ${RECEIPTS_HOW}`,
  RECEIPTS_FILE_DAMAGED: `the receipts file does not follow its own chain (it was cut short, edited or damaged), so nothing in it was used and nothing in this log is vouched for as witnessed. This says nothing against the ledger. Write the file again, ${RECEIPTS_HOW}`,
  RECEIPTS_FILE_HOLDS_NONE: 'the receipts file holds no receipt, and this log was written by a ledger that issues them (to another record of an edge, or to none): this file vouches for nothing in this log',
  LOG_RESTORED: 'this log says it was put back from a backup (log.restored). A receipt your edge holds is excused only where a marker stands, and only once your edge has been answered by the restored ledger. What the ledger had told your edge it held in the lost stretch is counted: a lost ruling that the seed of its week draws is a miss in the rate (every lost ruling, where that seed cannot be had from this log); a lost outcome that differs from its ruling and is not back makes its check a miss. A log with a restore marker is never a full pass: this stays said',
  WITNESS_GAP: 'the receipts file says its own record has a gap (your own word, bantuo-edge witness gap: the edge\'s data folder was put back from a backup, so its record forgot what it had sent). That word excuses ONE stretch of this log and no more: the one between the last receipt the put-back record holds and the first request your edge made after it, where the log holds things in your edge\'s seat\'s name that the record has no row for. Nothing vouches for what stands in that stretch, so a silent check that rests on it (a ruling written there, a ruling on an item sent or changed there, an outcome or a hold recorded there) is not counted as a match in the counts below: it stays in the lower bound as a miss. WHAT NO COUNT CAN SHOW: the receipts that bound that stretch are among the rows your record lost, so a ledger that saw your edge come back with an older record could have written the stretch again without the silent checks it had missed. Such misses are in no count below, and nothing in your record can bring them back: for the weeks that stretch touches, read the matched figure as the ledger\'s own word. Anything in your seat\'s name that the record has no row for OUTSIDE that stretch is a failure, gap row or not. There is nothing for you to do: the rows are gone, so this stays said',
  SENT_WAITING: 'your edge sent things this log does not hold yet. Everyday causes: the ledger could not be reached and they are waiting to be sent again; the ledger said it was too early and will take them tomorrow; or this log was exported before your edge\'s last sweep. What to do: run a sweep, export the receipts file, then the log, and run this again. If the ledger keeps answering your edge for a day and still does not hold them, they are counted against the ledger',
  SENT_NOT_TAKEN: 'your edge sent things, the ledger went on answering your edge for more than a day (by your edge\'s clock) after each was first sent, and this log still does not hold them; nor could this verifier work out from the log that refusing them was right. A ledger could do that to the rulings and outcomes it does not like, so they are counted against it in the counts below, as the lines after this say: a ruling or an item the week\'s seed draws is a miss in the rate; an outcome that differs from its ruling makes its check a miss; an outcome that agrees gets no credit. If a later sweep gets them recorded, this goes away and so does the charge: run a sweep, export the receipts file, then the log, and run this again; or, if another install of yours changed the item (so that what this one sent was refused as out of date), give that install\'s receipts file as well. While the log does not hold them, this stays said',
  SEAT_NOT_WITNESSED: 'this log holds events written by a seat the receipts file does not know (another install of the edge, or an earlier record of this one). This file says nothing about them, and a silent check that rests on one (a ruling it wrote, a ruling on an item it sent first, a hold it raised, an outcome it recorded) is not counted as a match in the counts below: it stays in the lower bound as a miss. What to do: if you run the edge anywhere else, give that install\'s receipts file as well (one more --receipts)',
  WITNESS_STARTS_LATE: 'this log holds receipts older than the first one in the receipts file (the edge\'s record was lost, or begun again). What its seats wrote before that first receipt is not witnessed by this file, and a silent check that rests on it is not counted as a match in the counts below: it stays in the lower bound as a miss',
  TAIL_NOT_COUNTED: `this log holds events after the newest receipt your edge holds (your own answers to cards since then, a week that turned, something your edge sent in a sweep the receipts file does not know). No receipt of yours binds them yet: the ledger could still write them again. So NONE OF THEM IS IN THE COUNTS BELOW: the counts and rates are read as the log stood at that receipt, at that receipt's own time. What to do: ${TAIL_CURE}`,
  RECORD_ENDS_EARLY: 'this log holds events written in the name of a seat AFTER the newest receipt of the receipts file that names that seat, and before the newest receipt another file you gave holds: one install\'s file is older than another\'s. They are in the counts (the other file\'s receipt binds them), but the install that could say whether it sent them has not been asked since, so a silent check that rests on one is not counted as a match in the counts below: it stays in the lower bound as a miss. What to do: on the computer that runs that install, export its receipts file again (bantuo-edge receipts export --out receipts.json), then export the log, and run this again with every file. If that install is finished, retire it there (bantuo-edge witness retire), export its file, and give every install\'s file with --all-installs: anything in its seat\'s name after its last receipt is then a failure',
  RESTORE_FLAG_UNSAID: 'this log says a receipt was a seat\'s first after a restore, or was given for a receipt the log did not hold, and your edge\'s record of that answer does not say so (an older edge, or an answer it never saw)',
  UNKEYED_UNDER_RECEIPT: 'a request that was given a receipt wrote an observation that does not say its content hash is keyed by the edge (contentKeyed). A ledger that issues receipts must refuse such a request whole, so on this ledger that rule was off or was gone around. No rule of the log itself is broken, and whether a hash is keyed is the edge\'s own word; but for these observations someone who can guess an item\'s text can confirm from this log that it arrived and how it was ruled. They stay in the log, so this stays said. There is nothing for you to do; ask the ledger\'s operator why the rule was off',
  DRAW_DODGED: 'a ruling your edge first sent in one week, and the ledger did not take then, stands in this log in a LATER week; the first week\'s seed draws it, and the log holds no silent check for it. Taken when it was first sent it would have been checked silently, so it is counted as a miss in the rate, once. (One honest cause: the ledger could not be reached across the turn of a week.) There is nothing for you to do',
  CLOCKS_DIFFER: 'the clock of the computer that runs your edge and the times this log gives its receipts differ steadily by more than an hour. The usual cause is a computer clock that is set wrong, or to the wrong time zone. Nothing fails because of it, and the difference was taken out before this verifier read which week or which day anything was sent in. What to do: let the computer set its clock itself (network time), and go on as usual; once most of the record was written with the right clock, this goes away. What stays after that: one line that counts the requests made with the old clock (a line, not a finding, and it charges nothing). If your clock is right, the ledger\'s times are off by that much: ask its operator',
  TIME_OUTSIDE_EDGE_WINDOW: 'this log dates something later or earlier than your edge\'s own record of sending it allows, in a way a clock that was wrong for a while does not explain: one request dated more than ten minutes outside its own time that fits neither the request before it nor the one after, or an outcome your edge sent in time that the log dates too late to count. It is what a ledger that dates its events falsely looks like; one honest cause is a clock that jumped for a single request. Nothing fails because of it; what it costs is in the counts below, and the lines after this say which. This stays said',
  EPOCH_TURN_NOT_WITNESSED: 'a week of this log turns on a Monday at 00:00 UTC, and a ledger turns it before it writes anything else. Your edge\'s own record shows a week that was not turned when it should have been, a week opened BEFORE its Monday by your edge\'s clock (a request that was only on its way across the turn does not count), or weeks turned faster than a week can turn. A ledger that chooses when a week turns chooses which seed decides the rulings sent meanwhile, so those rulings are read with the other week\'s seed too, in the counts below. One honest cause: the clock of the computer that runs your edge jumped, or was corrected by hours just before a week turned. Nothing fails because of it. This stays said',
  CUT_HELD_BACK: 'this export is CUT, no receipts file given proves the cut fresh, and a receipt the ledger gave your edge has been missing from it for longer than a hidden silent check can hold a cut. FIRST: download the export again and run this again; an old download reads the same. Then: only an unanswered spot-check card can hold a cut this long. Look at your queue for an OPEN spot-check card, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open: look there too): it may have opened weeks after the receipt was given, so its own date does not matter. Answer or decline every open one and export again. If none is open, or the export still ends before that receipt after you have answered or declined every open one, the ledger is withholding more than its rules allow',
  CUT_NOT_BOUNDED: 'this export is CUT, and it holds no receipt of a receipts file you gave: that record begins after the cut. Nothing of that file was used, and it cannot prove the cut fresh. This is never a pass. If another install of your edge was running before that one, give its receipts file as well (one more --receipts); otherwise wait for an export that reaches the record\'s first receipt',
  GAP_HOLD_DRAWN: GAP_HOLD_DRAWN_MEANING,
  LOG_HOLDS_NO_RECEIPT: `this log holds no receipt and no receipts file was given, so nothing here is checked: a ledger that removed every receipt from the log would read exactly like this. If your edge was ever given a receipt by this ledger, check it: ${RECEIPTS_HOW} (a log stripped of receipts then FAILS, RECEIPT_NOT_IN_LOG). If your edge never got a receipt, say so with --no-receipts: check 7 is then "nothing to check"`,
  ADOPTED_ITEM_UNWITNESSED: 'the ledger answered an item your edge sent with the id of an item it said another seat had sent first, and that first sending stands in this log after your edge\'s request had left, written by a seat no receipts file given here vouches for. If you run the edge on another computer too, give that install\'s receipts file as well (one more --receipts): two installs reading the same inbox at the same moment do this honestly. Without it nothing shows the ledger did not choose the item\'s id itself, and an item\'s id decides which rulings are checked silently',
};

/** What a partial code counts. */
export const WITNESS_PARTIAL_COUNTS: Record<WitnessPartialCode, string> = {
  RECEIPTS_NOT_CHECKED: 'receipt', RECEIPTS_FILE_DAMAGED: 'row', RECEIPTS_FILE_HOLDS_NONE: 'receipt', LOG_RESTORED: 'restore marker', WITNESS_GAP: 'event',
  SENT_WAITING: 'thing', SENT_NOT_TAKEN: 'thing', DRAW_DODGED: 'ruling', SEAT_NOT_WITNESSED: 'event', WITNESS_STARTS_LATE: 'event', TAIL_NOT_COUNTED: 'event', RECORD_ENDS_EARLY: 'event', RESTORE_FLAG_UNSAID: 'receipt',
  UNKEYED_UNDER_RECEIPT: 'observation', ADOPTED_ITEM_UNWITNESSED: 'item', CLOCKS_DIFFER: 'minute', TIME_OUTSIDE_EDGE_WINDOW: 'time', EPOCH_TURN_NOT_WITNESSED: 'request',
  CUT_HELD_BACK: 'day', CUT_NOT_BOUNDED: 'file', GAP_HOLD_DRAWN: 'ruling', LOG_HOLDS_NO_RECEIPT: 'receipt',
};

/** What a pass of check 7 proves and what it does not, on every report of it that used a file: one short line each. */
export const WITNESS_LIMITS: readonly string[] = [
  'WHAT THIS SHOWS: from your edge\'s first receipt to its newest, the log holds what your edge recorded sending, unchanged in every field the ledger writes in the clear, and nothing in its seat\'s name that it did not send.',
  'IT DOES NOT SHOW that content under encryption (text, spans, the sender check\'s result, a draft) is what was sent: no digest covers it.',
  'IT DOES NOT SHOW anything about events after the newest receipt (they are in no count below), or about events before the log\'s first receipt (a check deleted before any receipt was ever issued cannot be caught).',
  'IT DOES NOT SHOW that events your edge did not send (your own answers, the ledger\'s own events) were right when written: only that they were not changed after your edge\'s next receipt.',
  'IT DOES NOT SHOW anything to a reader who does not trust the receipts file, which is your edge\'s own and unsigned.',
  'THE TIMES: "more than a day" and "which week" above are read from the times your edge\'s own record states. They were compared with the times this log gives the same requests (step 7h), and nothing was found to say.',
];

/** `WITNESS_GAP` where the gap row excuses NO stretch: nothing in this log is missing from the record, so nothing is said of a stretch written again. */
export const WITNESS_GAP_NOTHING_LOST = 'the receipts file says its own record has a gap (your own word, bantuo-edge witness gap: the edge\'s data folder was put back from a backup). This log holds nothing in your edge\'s seat\'s name that the record has no row for: nothing was lost that this log shows, and the row excuses nothing. It stays said because the word cannot be taken back: a record that says rows may be missing from it is never a full pass. There is nothing for you to do';

/** The last of `WITNESS_LIMITS`, in a report where step 7h found something to say of the times: they WERE compared. */
export const WITNESS_TIMES_COMPARED = 'THE TIMES: "more than a day" and "which week" above are read from the times your edge\'s own record states. They were compared with the times this log gives the same requests, and what differs is said above.';

export interface WitnessFailure {
  code: WitnessFailCode;
  /** Which receipts file the row is in (from 1, in the order given). Only when several files were given, and the failure is about a row. */
  file?: number;
  /** The row of the receipts file the failure is about (`n`), when it is about one. */
  row?: number;
  /** The event of the log it is about, when it is about one. */
  seq?: number;
  /** A closed word that narrows the code. Never text from either file. */
  why?: string;
}

/** What check 7 found, beside its status: the same facts its lines state, as data. */
export interface WitnessReport {
  /** Whether a receipts file was given. */
  file: boolean;
  /** `receipt.issued` and `log.restored` events in the log, and first observations whose id an edge's nonce made. */
  receipts: number;
  restores: number;
  nonceItems: number;
  failures?: WitnessFailure[];
  failureCount?: number;
  partials?: WitnessPartial[];
  /** With a file that could be used: what was looked at (over every file that could be used). */
  counts?: WitnessCounts;
  /** With a file that could be used: step 7i, what the edge sent that the log does not hold, by state, and how what was not taken is priced. */
  sent?: WitnessSent;
  /** With a file that could be used and a restore marker in the log: what the restore lost of the record, what is back, and what it costs (piece 5c). */
  restore?: WitnessRestore;
  /** Step 7h found something to say of the times (piece 5d). Absent when it did not. */
  times?: WitnessTimes;
  /** A file given says its own record has a gap (piece 5d): the one stretch each such word excuses, and what stands in it. Absent without such a row. */
  gap?: WitnessGap;
  /** Piece 5e: the newest receipt a usable file holds that stands in this log, and what stands after it (in no count). Absent when the log holds no receipt of a usable file. */
  tail?: WitnessTail;
  /** `--all-installs` was given: the person's word that the files are every install of the edge they have run on this ledger. */
  allInstalls?: WitnessAllInstalls;
  /** One entry per receipts file, in the order given. Only when several files were given or `--all-installs` was. */
  files?: WitnessFileReport[];
  /** Piece 6, a cut export only: how many receipts the files hold after the cut (set aside: not a failure, and what their requests carried is in neither count of step 7i). */
  receiptsAfterCut?: number;
  /** The copy guard, Q8b (0.17.0): a record holds runs stopped at their opening check (`EDGE_RECORD_BEHIND`). A line only. */
  stall?: WitnessStall;
}

export interface WitnessPartial { code: WitnessPartialCode; count: number; seq?: number; file?: number; row?: number; why?: string }

/**
 * Step 7i: the things the edge sent that the log holds nowhere, each once, by state; and what the things NOT TAKEN (and
 * what no file vouches for) come to in the counts. Counts only. `priced` is what was handed to core's `measures`.
 */
export interface WitnessSent {
  /** The ledger refused it with a code this verifier works out again from the log, and gets the same. A count: not a finding. */
  rightlyRefused: number;
  /** Not rightly refused, and nothing shows the ledger answered this edge more than 24 hours after it was first sent (`SENT_WAITING`). */
  waiting: number;
  /** Not rightly refused, and the ledger DID answer this edge more than 24 hours after it was first sent (`SENT_NOT_TAKEN`). */
  notTaken: number;
  notTakenByKind: KindCounts;
  /** Things whose every request was sent after this log ends (a stale export, `RECEIPT_AFTER_HEAD`): in none of the three, and not in `unrecorded`. */
  afterLogEnd: number;
  /**
   * Piece 5e, present only above 0. Of the things sorted above: those the log DOES hold, but only after the newest receipt
   * the files hold (the tail). No receipt binds them, so they are read as not held yet: waiting, or not taken.
   */
  onlyInTail?: number;
  priced: {
    /** Rulings and items not taken that the week's seed draws: one miss in the rate each (`WitnessPricing.extraMisses`). */
    misses: number;
    /** Rulings recorded in a later week than they were first sent in, drawn by the first week's seed, with no silent check: one miss each (`DRAW_DODGED`). */
    drawDodged: number;
    /** Checks whose DIFFERING outcome was not taken: each a miss (`withheldDifferences`). */
    withheldDifferences: number;
    /** Outcomes not taken that AGREE with their ruling (no credit), and those on a ruling with no silent check or that would have been left out anyway. */
    outcomesAgree: number;
    outcomesNoCheck: number;
    /** Holds not taken: the rulings on their items are unvouched. */
    holds: number;
    /** Rulings and items not taken that the seed does not draw, or that could never have been drawn (not a settle, a failed edge check, held, in view, not scorable): no charge. */
    notDrawn: number;
    /** Those whose week has not closed (no seed yet), or is left out of every rate: not charged (yet). */
    notYet: number;
    /** Those that cannot be placed (no kind, no tuple, no ruling id, no manifest): not charged. */
    cannotTell: number;
    /** Replay reports not taken: no rate changes; a floor run may be missing. */
    replays: number;
    /** 0.18.0, present only above 0: skips reports (the queue skip line) not taken. No count changes. */
    skips?: number;
    /** 0.21.0, present only above 0: re-drafts not taken. No count changes. */
    redraft?: number;
    /** Rulings that rest on something no given file vouches for: a match on a check of one is not a match (`unvouchedMatches`). */
    unvouchedRulings: number;
    /** Piece 5d, each present only above 0. ITEMS not taken when first sent and recorded in a later week, whose ruling the first week's seed draws: one miss each (`DRAW_DODGED`). */
    itemsDodged?: number;
    /** Rulings the week's seed draws that were never drawn because a hold no file vouches for stood on the item: each a drawn check never scored (`extraUnscored`). */
    heldByUnwitnessed?: number;
    /**
     * Piece 5e, present only above 0. Rulings (and rulings on items) not taken when first sent, recorded in a later week
     * WITH a silent check, that no seed of the week(s) they were first sent in draws: a match on that check is not counted
     * as a match (the mirror of `drawDodged`: the ledger could hold an answer back to choose which week's seed takes it).
     */
    selectedLater?: number;
    /** The copy guard (0.17.0), present only above 0: rulings drawn as if not held because the only hold on the item stood in a gap's stretch, with no silent check: one miss each (`GAP_HOLD_DRAWN`). */
    gapHoldDrawn?: number;
    /** The copy guard (0.17.0, Q10 a+), present only above 0: outcomes in a row your edge closed as never sent (`EDGE_NEVER_SENT`) that differ from their ruling: the check is in the lower bound, not the rate. */
    neverSentOutcomes?: number;
  };
  /** The copy guard (0.17.0), present only above 0: things carried only by rows your edge closed as never sent (`EDGE_NEVER_SENT`, `EDGE_RECORD_BEHIND`): in no count above. */
  neverSent?: number;
}

/**
 * THE TAIL (piece 5e): what stands after the newest receipt any usable file holds. Counts, a `seq`, and a time this
 * verifier parsed and wrote again. `moving`: the events there that can move a count (every event but a receipt, a restore
 * marker, a seat's or a decision type's creation, and the adaptation switches), by who wrote them.
 */
export interface WitnessTail {
  /** The receipt the counts are read at: its `seq`, and the time this log gives it. */
  seq: number;
  at: string;
  /** Events after it, and those of them that can move a count. */
  events: number;
  moving: number;
  /** Of `moving`: written in a seat's name; the person's own (cards, quick checks, a hold released); a week opened, closed or abandoned; the ledger's own (cards, draws, verdicts, voids). */
  seat: number;
  yours: number;
  turns: number;
  ledgers: number;
  /** Every usable file given is a retired install's: no newer receipt can come. */
  retiredOnly?: true;
}

/**
 * STEP 7h (piece 5d): THE EDGE'S CLOCK AGAINST THE LOG'S TIMES. Counts, and sizes in whole minutes. Nothing here fails a log.
 */
export interface WitnessTimes {
  /** The steady difference (the log's times minus the edge's, the median over a file's requests), in whole minutes: the largest among the files, by size. */
  offsetMinutes: number;
  /** Requests whose receipt the log dates more than ten minutes outside the request's own window (sent to answered), the steady difference taken out; the largest distance, in whole minutes. */
  outside: number;
  largestStepMinutes: number;
  /** Of `outside`: those that fit neither the request before nor the one after; and the rulings written in them (a match on a check of one is not counted as a match). */
  outsideAlone: number;
  outsideRulings: number;
  /** Rule 2. Rulings sent less than 24 hours after their item by the edge and dated more than 24 hours after it by the log, that the week's seed draws (the log's own count has each as a miss); and the reverse, with a silent check (a match is not counted as a match). */
  datedLate: number;
  datedOnTime: number;
  /** Rule 3. Requests sent more than ten minutes after a Monday that stand before that week's close (`turnRequests`), and requests sent more than ten minutes BEFORE a week's Monday that stand after that week's opening (`earlyRequests`); the rulings they wrote, by what the OTHER week's seed says. */
  turnRequests: number;
  earlyRequests: number;
  turn: { misses: number; unvouched: number; notYet: number; noCharge: number };
  /** Rule 3. Times two weeks were opened between two receipts the edge was given less than six days apart; the silent checks drawn in those weeks. */
  tooFast: number;
  tooFastChecks: number;
  /** Rule 4. Outcomes the edge first sent inside the 30 days after its ruling, that the log dates 30 days or more after the draw (the check left out as late): those that differ (each a miss), and those that agree (no credit). */
  lateOutcomes: { differ: number; agree: number; cannotTell: number };
}

/** A GAP IN THE EDGE'S OWN RECORD (piece 5d). Counts only. */
export interface WitnessGap {
  /** `gap` rows that bound a stretch (not the first row of a lost journal), over the files given. */
  rows: number;
  /** Of them: those that excuse a stretch (a site was found). */
  sites: number;
  /** Seat events and receipts in those stretches that no row of a given file accounts for. */
  events: number;
  receipts: number;
  /**
   * The copy guard's outcome rule (0.17.0), present only when a silent check was scored, in the log, by an outcome that
   * stands in a stretch: how many, and how each is read. `matched`, `missed`, `leftOut` (late, held or voided): scored by
   * the first outcome a receipts file sent after the stretch, as of that entry's own `observedAt`. `unscored`: no such
   * outcome, and the log's reading was a match: in the lower bound only. `keptMiss`: no such outcome, and the log's
   * reading was a miss: a miss stays a miss.
   */
  outcomes?: { checks: number; matched: number; missed: number; leftOut: number; late: number; unscored: number; keptMiss: number };
  /**
   * Fix round 1 (holds only, fix round 2): checks the log left out as HELD by a hold that stands in a stretch, re-scored by
   * the first outcome a receipts file sent after it (the same fields as `outcomes`). Present only when one was re-scored.
   */
  heldChecks?: { checks: number; matched: number; missed: number; leftOut: number; late: number; unscored: number; keptMiss: number };
  /** The hold rule (fix round 1), present only when it charged something: each hold that did, by the day the log dates it and the item's kind. */
  holds?: Array<{ heldOn: string; kind: string }>;
}

/**
 * The copy guard, Q8b (0.17.0): hello rows your edge closed at once, never sent, because a run's opening check was told this
 * data folder was behind (`EDGE_RECORD_BEHIND`). A line only: never a finding, never a count, never a cut's age. `from`,
 * `to`: the first and the last such row's time, by the edge's own clock, written again by this verifier. `gapAfter`: a
 * `gap` row of the same record follows one of them.
 */
export interface WitnessStall { rows: number; from: string; to: string; gapAfter: boolean }

/**
 * A LOG PUT BACK FROM A BACKUP, against the record (piece 5c). Counts, and four times the verifier wrote again itself from
 * the record's own (the edge's clock). A LOST thing is one the ledger had told the edge it held (`recorded`, `known`,
 * `duplicate`) in a request whose receipt is excused at a marker, and that the log does not hold from before that marker.
 */
export interface WitnessRestore {
  markers: number;
  /** Receipts of the record(s) the log lacks exactly where a marker stands, with the edge answered since: excused. */
  receiptsLost: number;
  /** Receipts the log lacks where a marker stands, with the edge NOT answered since (`RECEIPT_AFTER_HEAD [restore-not-yet-met]`): nothing of them is counted yet. */
  notYetMet: number;
  /** Piece 6, a cut export only, present only above 0: receipts the export lacks where a marker stands after the record's last receipt in it, while the record says the edge HAS been answered since the restore, in a request the cut does not show. Not a failure; nothing of them is priced until an export shows that receipt. */
  beyondCut?: number;
  /** When the first and the last request with such a receipt was sent, by the edge's clock. */
  lostFrom?: string;
  lostTo?: string;
  /** When the edge got the last receipt the log still holds before the first such marker, and the first after it (the person's own answers between the two are in no record). */
  keptUntil?: string;
  metAt?: string;
  /** Lost things by kind; those of them the log holds again (sent again after the marker); and those it does not. */
  lost: KindCounts;
  back: number;
  notBack: KindCounts;
  priced: {
    /** Lost rulings (back or not) and lost items not back, counted as ONE MISS in the rate each: the seed of the week it was first sent in draws it, or that seed cannot be had. */
    misses: number;
    /** Of `misses`: those counted because the seed cannot be had from this log (the week was abandoned, the seed is not the one committed before a receipt the person holds, or it was sent later than the week after the backup's). */
    seedGone: number;
    /** Lost rulings recorded again whose charge by the log's own fold is left out, so each counts once, by its first draw. */
    countedOnce: number;
    /** No charge: the seed does not draw it, or it could never have been drawn (not a settle, a failed edge check, not scorable, an older version of an item that changed). */
    notDrawn: number;
    /** No charge yet: the week's seed is not in the log yet (the week has not closed). */
    notYet: number;
    /** No charge: the week was in no rate before the backup (the first week, a changed rate, after an abandonment), or the log has never opened a week. */
    noRate: number;
    /** No charge: the log holds a silent check for the ruling recorded again (it is scored as the log has it). */
    hasCheck: number;
    /** Cannot be placed (no ruling id, no kind, no tuple): not charged. */
    cannotTell: number;
    /** Checks whose DIFFERING outcome was lost and is not back: each a miss (`withheldDifferences`). */
    withheldDifferences: number;
    outcomesAgree: number;
    outcomesNoCheck: number;
    /** Holds lost and not back: a match on a check of that item is not counted as a match. */
    holds: number;
    /** Replay reports lost and not back: a run of the noise floor may be missing. */
    replays: number;
    /** 0.18.0, present only above 0: skips reports lost and not back. No count changes. */
    skips?: number;
    /** 0.21.0, present only above 0: re-drafts lost and not back. No count changes. */
    redraft?: number;
  };
}

/**
 * What `--all-installs` came to. `applied` false: the word could fail nothing, and `why` says which case: `damaged-file` (a
 * given file does not follow its own chain, so its seats are not known) or `lost-record-not-in-log` (a file says its record
 * was lost and holds no receipt in this log, so no point F exists). `fromSeq`: point F, the event from which a seat outside
 * the files fails. `lateStart`: F was moved later than the log's first receipt by a file that STATES its record was lost
 * and begun again (its first row). A record that only shows a late start does not move it (12/6).
 */
export interface WitnessAllInstalls { applied: boolean; why?: 'damaged-file' | 'lost-record-not-in-log' | 'record-after-the-cut'; fromSeq?: number; lateStart?: true }

/** One receipts file of a run with several (or with `--all-installs`): numbers and closed words only. */
export interface WitnessFileReport {
  /** Its place among the `--receipts` given, from 1. */
  file: number;
  /** It follows its own chains and was used. False: `damaged` says where it stops following them, and nothing of it was used. */
  usable: boolean;
  damaged?: { row: number; why: string };
  /** Piece 6, a cut export only: the export holds no receipt of any request of this record (it begins after the cut). Nothing of it was used. */
  afterCut?: true;
  /** Piece 6, a cut export only: the export holds no receipt of any request of this record and DOES hold receipts in its seat's name that no given file made (`RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`). Nothing of it was used. */
  writtenAgain?: true;
  /** How many seats its rows and answers name; how many requests it holds; how many have a receipt in this log; how many of its receipts the log lacks. */
  seats?: number;
  rows?: number;
  rowsInLog?: number;
  receiptsMissing?: number;
  /** The `seq` of its first and its newest receipt in this log; absent when the log holds none of them. */
  firstSeq?: number;
  newestSeq?: number;
  /** Its record begins late: `stated` (its first row is the person's word that the journal was lost) or `shown` (the log holds something of its seats before its first receipt). Only `stated` moves point F. */
  lateStart?: 'stated' | 'shown';
  /** Its last row is the person's word that the install is retired (`bantuo-edge witness retire`). */
  retired?: true;
}

export const ENTRY_KINDS = ['item', 'ruling', 'outcome', 'hold', 'replay', 'skips', 'redraft'] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
/** How a report line names a kind: its own word, and `skips report` for the queue skip line's (0.18.0). */
const kindWord = (k: EntryKind): string => (k === 'skips' ? 'skips report' : k === 'redraft' ? 're-draft' : k);
/**
 * A count per kind of thing sent. `skips` (0.18.0) is there only above 0, so a report on a log or file without the queue
 * skip line is, key for key, what 0.17.0 wrote.
 */
export type KindCounts = Record<Exclude<EntryKind, 'skips' | 'redraft'>, number> & { skips?: number; redraft?: number };
const kindZero = (): KindCounts => ({ item: 0, ruling: 0, outcome: 0, hold: 0, replay: 0 });
const kindOf = (n: KindCounts, k: EntryKind): number => n[k] ?? 0;
const kindAdd = (n: KindCounts, k: EntryKind): void => { n[k] = kindOf(n, k) + 1; };

export interface WitnessCounts {
  /** Rows of the file that are requests, and those whose receipt (answered, or found by the request's own id) is in the log. */
  rows: number;
  rowsInLog: number;
  /** Requests the edge never saw an answer to (or closed, or saw refused) that the log holds a receipt for: they had landed. */
  landedUnanswered: number;
  /** Receipts the record holds that the log does not (failed, or at a restore marker: held back). */
  receiptsMissing: number;
  /** Entries matched to an event with an equal digest; entries the ledger said it already held, found earlier in the log. */
  entriesMatched: number;
  entriesKnown: number;
  /**
   * Things the edge sent that the log holds NOWHERE, by kind: refused, not named in an answer, never answered, or of a
   * request with no receipt in the log. Each thing once, however many requests carried it; a thing a later request got
   * recorded is not here, nor is one whose every request was sent after the log ends. Step 7i sorts them (`WitnessSent`).
   */
  unrecorded: KindCounts;
  /**
   * "Already held" answers (`known`, `duplicate`, `stale`) that rest on an event NO given file sent (another install's whose
   * file was not given, or one from before the record); and holds raised by a seat no file knows. Judged after every file
   * is matched. Counted here; the events themselves are what `SEAT_NOT_WITNESSED` or `SEAT_NOT_IN_ANY_FILE` is about.
   */
  restOnUnwitnessed: number;
  holdsByUnwitnessedSeats: number;
  /** Events a seat wrote: before the log's first receipt; by a seat no file knows; before the first receipt of the files that name the seat; from a file's first to its newest (all sent); in a gap; after the newest. */
  seatEventsBeforeWitness: number;
  seatEventsOtherSeats: number;
  seatEventsBeforeRecord: number;
  seatEventsCovered: number;
  seatEventsInGap: number;
  seatEventsAfterNewest: number;
  /** Piece 5e, present only above 0. Of `seatEventsAfterNewest`: those that stand BEFORE the newest receipt another file holds (`RECORD_ENDS_EARLY`): in the counts, and not vouched for. */
  seatEventsAfterAFilesNewest?: number;
}

type PostRow = Extract<ReceiptsRow, { kind: 'post' }>;
type GapRow = Extract<ReceiptsRow, { kind: 'gap' }>;
type Payload = Record<string, unknown>;

interface LogReceipt { idx: number; seq: number; hash: string; seatId: string; post: string; unknownAfter: string | null }
interface SeatEvent { idx: number; seq: number; type: string; seatId: string; payload: Payload; at: string }

/** The log as check 7 reads it: by the verifier itself, from the events in order. */
interface LogView {
  receipts: Map<string, LogReceipt>;
  byPost: Map<string, LogReceipt[]>;
  /** Positions of each seat's receipts, ascending. */
  ofSeat: Map<string, number[]>;
  restores: number[];
  /** Where each ruling's `ruling.voided` stands (the ledger's own event), by ruling id. */
  voids: Map<string, number>;
  seatEvents: SeatEvent[];
  /** Seat events by type and the id an entry names them by. */
  observed: Map<string, SeatEvent[]>;
  rulings: Map<string, SeatEvent[]>;
  outcomes: Map<string, SeatEvent[]>;
  holds: Map<string, SeatEvent[]>;
  replays: Map<string, SeatEvent[]>;
  /** 0.18.0: the queue skip line's reports, by run id. */
  skips: Map<string, SeatEvent[]>;
  /** 0.21.0: the seat's re-drafts, by card and request. */
  redrafts: Map<string, SeatEvent[]>;
  duplicates: Map<string, SeatEvent[]>;
  nonceItems: number;
  firstWitnessSeq: number | null;
  firstReceiptIdx: number | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A re-draft's key in the log view and among the things sent: its card and the request it answers. */
const redraftKey = (cardId: string, request: unknown): string => `${cardId}\n${String(request)}`;

export function readLog(events: readonly ChainedEvent[]): LogView {
  const v: LogView = {
    receipts: new Map(), byPost: new Map(), ofSeat: new Map(), restores: [], voids: new Map(), seatEvents: [], observed: new Map(), rulings: new Map(), outcomes: new Map(), holds: new Map(),
    replays: new Map(), skips: new Map(), redrafts: new Map(), duplicates: new Map(), nonceItems: 0, firstWitnessSeq: null, firstReceiptIdx: null,
  };
  events.forEach((ev, idx) => {
    const p = ev.payload;
    if (ev.type === 'receipt.issued') {
      v.firstWitnessSeq ??= ev.seq;
      v.firstReceiptIdx ??= idx;
      const seatId = str(p['seatId']);
      const post = str(p['post']);
      if (seatId === null || post === null) return;
      const r: LogReceipt = { idx, seq: ev.seq, hash: ev.hash, seatId, post, unknownAfter: str(p['unknownAfter']) };
      v.receipts.set(ev.hash, r);
      push(v.byPost, post, r);
      push(v.ofSeat, seatId, idx);
      return;
    }
    if (ev.type === 'log.restored') { v.firstWitnessSeq ??= ev.seq; v.restores.push(idx); return; }
    if (ev.type === 'ruling.voided' && typeof p['rulingId'] === 'string' && !v.voids.has(p['rulingId'])) { v.voids.set(p['rulingId'], idx); return; }
    if (ev.actor_kind !== 'seat') return;
    const se: SeatEvent = { idx, seq: ev.seq, type: ev.type, seatId: ev.actor_id, payload: p, at: ev.at };
    v.seatEvents.push(se);
    const itemId = str(p['itemId']);
    const rid = str(p['rulingId']);
    if (ev.type === 'item.observed' && itemId !== null) {
      push(v.observed, itemId, se);
      if (typeof p['nonce'] === 'string') { v.nonceItems++; v.firstWitnessSeq ??= ev.seq; }
    } else if (ev.type === 'item.duplicate' && itemId !== null) push(v.duplicates, itemId, se);
    else if (ev.type === 'ruling.recorded' && rid !== null) push(v.rulings, rid, se);
    else if (ev.type === 'outcome.observed' && rid !== null) push(v.outcomes, rid, se);
    else if (ev.type === 'hold.raised' && itemId !== null) push(v.holds, itemId, se);
    else if (ev.type === 'replay.run' && str(p['runId']) !== null) push(v.replays, p['runId'] as string, se);
    else if (ev.type === 'skips.reported' && str(p['runId']) !== null) push(v.skips, p['runId'] as string, se);
    else if (ev.type === 'draft.redrafted' && str(p['cardId']) !== null) push(v.redrafts, redraftKey(p['cardId'] as string, p['request']), se);
  });
  return v;
}

/** The position of the seat's receipt just before `idx`, or -1. */
function receiptOfSeatBefore(log: LogView, seatId: string, idx: number): number {
  let prev = -1;
  for (const i of log.ofSeat.get(seatId) ?? []) { if (i >= idx) break; prev = i; }
  return prev;
}

/**
 * Whether the receipt at `r` is its seat's FIRST after a `log.restored` marker: a marker
 * stands before it and no receipt of that seat stands between the two. Read from where the
 * events stand, as the ledger reads it for the word `restoredSince`.
 */
export function firstAfterRestore(log: Pick<LogView, 'restores' | 'ofSeat'>, r: Pick<LogReceipt, 'idx' | 'seatId'>): boolean {
  let marker = -1;
  for (const m of log.restores) { if (m >= r.idx) break; marker = m; }
  if (marker < 0) return false;
  return marker > receiptOfSeatBefore(log as LogView, r.seatId, r.idx);
}

/**
 * The keyed content hash: the observations a WITNESSED request wrote without the marker
 * (`item.observed.contentKeyed`). A ledger that issues receipts refuses such a request
 * whole, so an honest log holds none; one that does was written with that rule off, or
 * around it.
 *
 * WHICH REQUEST WROTE AN OBSERVATION, FROM THE LOG ALONE. A witnessed request of a seat
 * ends with one `receipt.issued` of that seat, and once a log holds a receipt no seat
 * request is taken without one. So an unmarked observation of a seat is under a receipt
 * when a receipt of ITS SEAT stands after it (the request was closed by one) and one of
 * these holds: it stands after the log's first receipt (every seat request from there on is
 * a witnessed one), or it carries a `nonce` (only a witnessed request writes one). What is
 * left out on purpose: an unmarked observation BEFORE the log's first receipt with no
 * nonce. Nearly all of those are from before witnessing (the unkeyed hashes an older log
 * keeps for good), and the log alone cannot tell them from a changed item written by the
 * seat's very first witnessed request. `sent`: with a receipts file, the observations an
 * item entry's own digest matched; each of those was written by a request of the record,
 * wherever it stands, so that one case is named with the file.
 */
export function unkeyedUnderReceipt(log: Pick<LogView, 'seatEvents' | 'ofSeat' | 'firstReceiptIdx'>, sent: ReadonlySet<number> = new Set()): SeatEvent[] {
  if (log.firstReceiptIdx === null) return [];
  const first = log.firstReceiptIdx;
  return log.seatEvents.filter((e) => {
    if (e.type !== 'item.observed' || e.payload['contentKeyed'] === true) return false;
    if (sent.has(e.idx)) return true;
    const closed = (log.ofSeat.get(e.seatId) ?? []).some((i) => i > e.idx);
    return closed && (e.idx > first || typeof e.payload['nonce'] === 'string');
  });
}

interface RowView {
  row: PostRow;
  /** The seats the row may have been sent as: the one the edge believed it was, and the one the answer was given to. */
  seats: string[];
  /** The receipt the row's answer names, where it stands in the log (null: no answer, no receipt, or not in the log). */
  own: LogReceipt | null;
  /** Every receipt the log holds for this request: `own`, and any found by the request's own id under one of its seats. */
  writes: LogReceipt[];
  /** The answer names a receipt and the log does not hold it. */
  missing: boolean;
  /** Its missing receipt is EXCUSED at this restore marker (the marker's position in the log): the position holds and the edge has met the restored ledger. */
  excused: number | null;
  /** The request NAMED a receipt no row holds and the log lacks, and that is excused at this marker (piece 5d): the marker stands where the request's own place puts the loss. */
  namedLostAt?: number;
}

/**
 * Piece 5e: whether a position of the log stands in the TAIL (after the newest receipt any usable file holds). Nothing
 * there is bound by a receipt the person holds, so nothing there decides a charge or takes one away.
 */
const inTail = (c: Pick<Shared, 'countAt'>, idx: number): boolean => c.countAt >= 0 && idx > c.countAt;
/**
 * Where the log holds a thing AS FAR AS A RECEIPT BINDS IT: the earliest event for it, unless that event stands in the
 * tail. A ledger that did not take something when it came can write it into the tail at any later moment (it has the
 * request, and its post id, in hand), with whatever it has learned since. Until a receipt of the edge stands after it, such
 * a thing is read as not held: still waiting, still not taken, still not back after a restore.
 */
const boundAt = (c: Shared, key: string): number | undefined => { const at = c.heldAt.get(key); return at === undefined || inTail(c, at) ? undefined : at; };
/** The events of a list that a receipt binds (those not in the tail): what a charge, or the lack of one, may rest on. */
const bound = <T extends { idx: number }>(c: Pick<Shared, 'countAt'>, list: readonly T[] | undefined): T[] => (list ?? []).filter((x) => !inTail(c, x.idx));

/** The one stretch of the log a `gap` row excuses: after `lo` (the receipt the first request after the put-back named) and before `hi` (that request's own receipt, or the restore marker it is excused at). */
interface Site { lo: number; hi: number }

/** An "already held" answer and the event that bears it out: judged once every file is matched. */
interface Word { ack: ReceiptsAck['ack']; by: SeatEvent }
/** An item entry the ledger answered with an id the entry's nonce did not make. */
interface Adopted { c: Ctx; row: number; sentAfter: string | null; itemId: string }

/** One request's carrying of one thing: the file, the row, the entry and its place among the row's entries. */
interface Carry { c: Ctx; v: RowView; e: ReceiptsEntry; i: number }
/** One thing the record says the edge sent, with every request that carried it. */
interface Thing { kind: EntryKind; carries: Carry[] }
type RulingEntry = Extract<ReceiptsEntry, { type: 'ruling' }>;

/** A thing a restore lost: the marker its first lost request is excused at, when it was first sent (the edge's clock), and whether the log holds it again. */
interface Lost { thing: Thing; first: Carry; marker: number; sentMs: number; back: boolean; /** The restore's rule counted it as a miss. */ charged?: true }

/** What every file of a run shares: one view of the log, and what any file's requests claimed in it. */
interface Shared {
  personId: string;
  log: LogView;
  events: readonly ChainedEvent[];
  /** Several files were given: a finding about a row says which file. */
  many: boolean;
  /**
   * Piece 5e: where the newest receipt ANY usable file holds stands in the log (`RowView.own`: named by one of the file's
   * own answers); -1 when the log holds none. What stands after it is the tail: in no count, and it decides no charge.
   */
  countAt: number;
  /** Piece 6: the export is CUT (format 5). Only then are a record's receipts after its anchor set aside (`judgeReceipts`, `resolveAside`). */
  cutFile: boolean;
  words: Word[];
  adopted: Adopted[];
  /** The `ruling.recorded` events a ruling entry's digest matched; and each with its entry and its thing. */
  ruled: SeatEvent[];
  ruledPairs: Array<{ key: string; ev: SeatEvent; e: RulingEntry }>;
  /** Seat events (by position) written by a seat no file knows, or before the record of the files that name the seat: what a silent check must not rest on. */
  unwitnessed: Set<number>;
  /** Step 7i's counts, and what is handed to core's `measures`. */
  sentReport: WitnessSent;
  extraMisses: WitnessMiss[];
  unvouched: Set<string>;
  charged: Set<string>;
  withheld: Set<string>;
  /** Piece 5d: rulings never drawn behind a hold no file vouches for (core's `extraUnscored`); checks left out as late whose differing outcome the edge sent in time (`lateDifferences`). */
  extraUnscored: WitnessMiss[];
  lateDiff: Set<string>;
  /** The request of a given file that wrote each seat event (by the event's position): the row whose entry's digest it matched. */
  sentBy: Map<number, { f: Ctx; v: RowView }>;
  /** Seat events (by position) inside a stretch a `gap` row excuses. */
  inGap: Set<number>;
  /** Requests whose receipt time fits neither their own window nor a neighbour's (step 7h, rule 1). */
  outsideAlone: Set<RowView>;
  times: WitnessTimes;
  gapReport: WitnessGap;
  /** Of the "already held" answers that rest on an event no file sent: those whose event is of a seat a file names, from that file's first receipt on (a record with a gap). */
  restingInOwnRange: number;
  claimedEvents: Set<number>;
  /** The `item.observed` events an item entry's digest matched: each was written by a request of the record. */
  sentItems: Set<number>;
  claimedReceipts: Set<number>;
  /** Every thing the record says the edge sent, by a key that is the same in every request that carried it; and those the log holds. */
  things: Map<string, Thing>;
  held: Set<string>;
  /** Where the log holds each thing: the earliest event a request of the record wrote for it, or that bears out the ledger's "already held". */
  heldAt: Map<string, number>;
  /** What a restore lost (piece 5c), by the thing's key: counted by `stepRestore`, and so in neither count of step 7i. */
  lost: Map<string, Lost>;
  /** Seat events and receipts (by position) the restore's own rule failed: not failed a second time as `SEAT_EVENT_NOT_SENT`. */
  restoreFailed: Set<number>;
  restore: WitnessRestore | null;
  /** The ids of the items a restore lost that are not back: the ledger HAD held each, so "I do not know this item" is not a refusal it can be right about. */
  lostItems: Set<string>;
  failures: WitnessFailure[];
  partials: Map<WitnessPartialCode, WitnessPartial>;
  counts: WitnessCounts;
  /** The copy guard (0.17.0): checks the outcome rule re-scored (core's `gapScored`). */
  gapScored: Map<string, GapScore>;
  /** The copy guard (0.17.0): carryings of rows the edge closed as never sent (`EDGE_NEVER_SENT`, `EDGE_RECORD_BEHIND`) that the log holds nothing for. Kept out of `things`. */
  neverSent: Carry[];
}

/** One file's own part, beside what it shares (the same objects in every file's `Ctx`). */
interface Ctx extends Shared {
  file: ReceiptsFile;
  /** Its place among the files given, from 1. */
  no: number;
  rows: RowView[];
  gaps: GapRow[];
  /** Every seat a row or an answer of THIS file names (the file's own `seats` is not trusted). */
  seats: Set<string>;
  /** This file's own: requests with a receipt in the log, and receipts the log lacks. */
  rowsInLog: number;
  receiptsMissing: number;
  /** The positions of the first and the newest receipt of THIS record that the log holds; null when it holds none. */
  first: number | null;
  newest: number | null;
  /** Rows sent after the log ends: those whose receipt is past the head (`RECEIPT_AFTER_HEAD`), and those that named such a receipt. */
  afterHead: Set<RowView>;
  /** The file's last row is the person's word that the install is retired. */
  retired: boolean;
  /** Step 7h: what is added to a time of this file's edge to read it on the log's clock. 0 unless the steady difference is more than the slack. */
  adjMs: number;
  /** The stretches this file's `gap` rows excuse (`gapSites`). */
  sites: Site[];
  /** Step 7h: for each request answered at once, where its receipt stands and what the two clocks differed by there (`adjBefore`). */
  mids: Array<{ idx: number; mid: number }>;
  /** The row that holds each receipt of this record (by the receipt's hash). */
  heldBy: Map<string, RowView>;
  /**
   * Piece 6, a cut export only. THE ANCHOR: among the rows whose answer holds a receipt that has a place of its own
   * (`answer.order`) and that stands in the export, the one with the highest `order`: the newest receipt of this record
   * that the cut holds. `aside`: the rows whose receipt the export lacks and that the edge was given AFTER the anchor (rows
   * A and B of the design): candidates, judged by `resolveAside` once every file's requests are claimed. `asideAt`: those
   * of them missing where a restore marker stands. `setAside`: the candidates that WERE set aside.
   */
  anchor: RowView | null;
  aside: Set<RowView>;
  asideAt: Map<RowView, number>;
  setAside: Set<RowView>;
  /** The record holds a `gap` row that held the set-aside rule open against the `goesOn` guard (`resolveAside`). */
  gapHeldAside: boolean;
  /** Receipts of this record set aside where a restore marker stands, the edge having met the restored ledger beyond the cut (`WitnessRestore.beyondCut`). */
  beyondCut: number;
}

/** A finding about a row says which file the row is in when several were given. */
const fileOf = (c: Shared & { no?: number }, at: { row?: number }) => (c.many && at.row !== undefined && c.no !== undefined ? { file: c.no } : {});
const fail = (c: Shared & { no?: number }, code: WitnessFailCode, at: { row?: number; seq?: number; why?: string }) => { c.failures.push({ code, ...fileOf(c, at), ...at }); };
const note = (c: Shared & { no?: number }, code: WitnessPartialCode, count: number, at: { row?: number; seq?: number; why?: string } = {}) => {
  const have = c.partials.get(code);
  if (have) have.count += count; else c.partials.set(code, { code, count, ...fileOf(c, at), ...at });
};

/** One thing the edge sent, named the same way in every request that carried it. */
function thingKey(e: ReceiptsEntry): string {
  if (e.type === 'item') return `item\n${e.nonce}\n${e.contentHash}`;
  if (e.type === 'ruling') return `ruling\n${e.rulingId ?? `${e.itemId}\n${e.contentHash}\n${e.tupleHash}`}`;
  if (e.type === 'outcome') return `outcome\n${e.rulingId}\n${e.outcome}\n${e.basis}`;
  if (e.type === 'hold') return `hold\n${e.itemId}\n${e.reason}`;
  if (e.type === 'skips') return `skips\n${e.runId}`;
  if (e.type === 'redraft') return `redraft\n${redraftKey(e.cardId, e.request)}`;
  return `replay\n${e.runId}`;
}

/**
 * THE COPY GUARD (0.17.0): a row the EDGE closed itself, with no status and no receipt, with one of the two codes it writes
 * for a request that never left (core's `EDGE_NEVER_SENT`: a request the guard stopped, closed by `witness retire`;
 * `EDGE_RECORD_BEHIND`: a run's hello closed at once when its opening check was told "behind"), and that the log holds
 * nothing for under its own post id. Before 0.17.0 such a row read as "may have left" (what the ledger said of each entry
 * is not known) and what it carried was charged. Who can write the code: only the file's holder, and on a row that DID
 * leave it only takes a charge off the ledger.
 */
const NEVER_LEFT_CODES: ReadonlySet<string> = new Set([EDGE_NEVER_SENT, EDGE_RECORD_BEHIND]);
const neverLeft = (v: RowView): boolean => {
  const a = v.row.answer;
  return v.writes.length === 0 && a !== null && a.status === null && a.receipt === null && a.code !== null && NEVER_LEFT_CODES.has(a.code);
};

/**
 * 7b, in two parts since piece 6 (a whole export runs them one after the other for each file, exactly as the one function
 * they were; a CUT export claims every file's receipts first, because whether a receipt after a record's anchor is one "no
 * row of a given file wrote" can only be said once every file has claimed its own).
 */
function stepReceipts(c: Ctx): void { claimReceipts(c); judgeReceipts(c); }

/** 7b, the first part: every receipt the record holds is a `receipt.issued` of that seat and request in the log; what the log holds for each request is claimed. */
function claimReceipts(c: Ctx): void {
  const held = c.heldBy;
  for (const row of c.file.rows) {
    if (row.kind !== 'post') { if (row.kind === 'gap') c.gaps.push(row); else if (row.kind === 'retired') c.retired = true; continue; }
    const seats = [...new Set([row.seatId, row.answer?.seatId ?? null].filter((s): s is string => s !== null))];
    for (const s of seats) c.seats.add(s);
    const v: RowView = { row, seats, own: null, writes: [], missing: false, excused: null };
    const receipt = row.answer?.receipt ?? null;
    // The seat the answer was given to, where it names one: the receipt it carried stands under THAT seat, and no other.
    const answeredAs = receipt === null ? null : row.answer!.seatId ?? row.seatId;
    if (receipt !== null) {
      held.set(receipt, v);
      const lr = c.log.receipts.get(receipt);
      if (lr === undefined) v.missing = true;
      // The receipt is in the log, for ANOTHER request or another seat than the one that was answered: not this row's receipt.
      else if (lr.post !== row.post || (answeredAs !== null && lr.seatId !== answeredAs)) fail(c, 'RECEIPT_NOT_IN_LOG', { row: row.n, seq: lr.seq, why: 'another-request' });
      else { v.own = lr; v.writes.push(lr); }
    }
    // By the request's own id: a request the edge saw no answer to (or closed, or saw refused) may have landed; and one id
    // may have two receipts under two seats. A receipt under a seat that is not the row's is another seat's request.
    for (const lr of c.log.byPost.get(row.post) ?? []) {
      if (lr === v.own || (seats.length > 0 && !seats.includes(lr.seatId))) continue;
      if (receipt !== null && (answeredAs === null || lr.seatId === answeredAs)) {
        // The answer NAMES a receipt the log lacks, and the log holds ANOTHER receipt for the same request under the seat
        // that was answered: the log was written again. A restore marker does not explain that: a restore only loses.
        if (v.missing) fail(c, 'RECEIPT_NOT_IN_LOG', { row: row.n, seq: lr.seq, why: 'written-again' });
        continue;
      }
      v.writes.push(lr);
    }
    for (const w of v.writes) { c.claimedReceipts.add(w.idx); c.seats.add(w.seatId); }
    // What the request carried. A row the edge closed as NEVER SENT (the copy guard, 0.17.0), that the log holds nothing
    // for, carried nothing that left: its entries are kept out of the things sent (so out of every count of step 7i, and of
    // every "first sent" time), and read by `stepNeverSent` only. If the log DOES hold its post, it left: read as any row.
    const never = neverLeft(v);
    row.entries.forEach((e, i) => {
      if (never) { c.neverSent.push({ c, v, e, i }); return; }
      const key = thingKey(e);
      const thing = c.things.get(key);
      if (thing) thing.carries.push({ c, v, e, i }); else c.things.set(key, { kind: e.type, carries: [{ c, v, e, i }] });
    });
    if (v.writes.length > 0) { c.counts.rowsInLog++; c.rowsInLog++; }
    if (v.own === null && v.writes.length > 0) c.counts.landedUnanswered++;
    c.rows.push(v);
  }
  c.counts.rows += c.rows.length;
  for (const v of c.rows) for (const w of v.writes) {
    if (c.first === null || w.idx < c.first) c.first = w.idx;
    if (c.newest === null || w.idx > c.newest) c.newest = w.idx;
  }
}

/** 7b, the second part, and 7d: each receipt the record holds and the log lacks is excused at a restore marker, is the missing tail of a log exported too early, or was removed. */
function judgeReceipts(c: Ctx): void {
  const held = c.heldBy;
  // The receipts of the record whose place the edge knew and the log holds: what a missing one is placed against.
  const placed = c.rows.filter((v) => v.own !== null && v.row.answer!.order !== null)
    .map((v) => ({ order: v.row.answer!.order!, idx: v.own!.idx, n: v.row.answer!.n, resent: v.row.answer!.resent === true }));
  let newestPlaced = 0;
  for (const p of placed) newestPlaced = Math.max(newestPlaced, p.order);
  // Piece 6: the anchor (see `Ctx.anchor`). Read in a cut export only.
  for (const v of c.rows) if (v.own !== null && v.row.answer!.order !== null && (c.anchor === null || v.row.answer!.order > c.anchor.row.answer!.order!)) c.anchor = v;
  /**
   * A CUT EXPORT, rows A and B of the design: the edge was given this receipt AFTER the anchor. A (it has a place of its
   * own): a higher `order` than the anchor's. B (no place: it came back for a request sent again): answered after the
   * anchor's answer (`answer.n` greater). A receipt with no place answered BEFORE the anchor's answer is B': the edge had
   * it before it had the anchor, so the cut should hold it, and it is judged as in a whole export. So is a placed receipt
   * at or below the anchor (row E).
   */
  const afterAnchor = (v: RowView): boolean => {
    if (!c.cutFile || c.anchor === null) return false;
    const { order, n } = v.row.answer!;
    return order !== null ? order > c.anchor.row.answer!.order! : n > c.anchor.row.answer!.n;
  };
  /** The edge's own count for a receipt the record holds, or null (no place, or no row holds it). */
  const orderOf = (receipt: string | null): number | null => (receipt === null ? null : held.get(receipt)?.row.answer!.order ?? null);
  /**
   * THE EXCUSE A RESTORE MARKER GIVES, and no more (design of piece 5, section 2). A restore loses a stretch, and its
   * marker stands where the stretch was.
   *
   * POSITION (`standsAt`): ONE marker has every placed receipt of the record that was counted before the missing one
   * standing before it, and every one counted after it standing after. A marker anywhere else explains nothing.
   *   (c) A receipt with NO PLACE of its own (`order: null`: it came back for a request sent again) has both bounds too.
   *   Lower: it stands after the receipt its request named, so everything counted up to that one stands before the marker.
   *   Upper: the edge sends one request at a time, so a request that was NOT sent again and was answered LATER
   *   (`answer.n` greater) left after this receipt had arrived: its receipt was given after this one. If the log still
   *   holds it, it was given after the restore, so it stands after the marker. Without the upper bound a marker at the
   *   very end of the log, after everything, excused any such receipt taken out of the middle.
   * MET (`met`, rules (b) and (d)): the record holds a receipt, named by one of its own answers, that stands AFTER the
   * marker. The edge has then been answered by the restored ledger, and that receipt binds the marker's place for good.
   * A marker that only stands where receipts are missing, with nothing of the record after it, is not excused: it is what
   * an honest restore looks like before the edge's next sweep, and also what a cut tail with a marker written over it
   * looks like. It FAILS with the remedy first (the founder's decision 2 of 12/8).
   */
  const standsAt = (v: RowView, m: number): boolean => {
    const { order, n } = v.row.answer!;
    if (order !== null) return placed.every((p) => (p.order < order ? p.idx < m : p.order > order ? p.idx > m : true));
    const after = orderOf(v.row.sentAfter);
    return placed.every((p) => (after !== null && p.order <= after ? p.idx < m : true) && (p.n > n && !p.resent ? p.idx > m : true));
  };
  const met = (m: number) => c.rows.some((x) => x.own !== null && x.own.idx > m);
  // 7d: the log ENDS before the record's newest receipts when no seat of the record has a receipt in the log after the
  // newest one it holds (nothing was written in their place), and the missing rows are the record's tail.
  const newest = c.newest;
  const goesOn = newest !== null && [...c.log.receipts.values()].some((r) => r.idx > newest && c.seats.has(r.seatId));
  const tail = new Set<RowView>();
  for (const v of c.rows) {
    if (!v.missing) continue;
    c.counts.receiptsMissing++;
    c.receiptsMissing++;
    if (c.failures.some((f) => f.row === v.row.n && (f.file === undefined || f.file === c.no) && f.why === 'written-again')) continue;
    const order = v.row.answer!.order;
    // A receipt with no place of its own is in the tail when the receipt its request named is the newest the log holds, or is itself in the tail.
    const namedBy = v.row.sentAfter === null ? undefined : held.get(v.row.sentAfter);
    // (In a cut export there is no "log exported too early": what the edge holds after the anchor is rows A and B, below.)
    const inTail = !c.cutFile && newestPlaced > 0 && !goesOn && (order !== null ? order > newestPlaced : namedBy !== undefined && (tail.has(namedBy) || (namedBy.own !== null && namedBy.row.answer!.order === newestPlaced)));
    // The first marker the receipt is missing AT. (A receipt of the record after a later marker stands after this one too.)
    const marker = c.log.restores.find((m) => standsAt(v, m));
    if (marker !== undefined && met(marker)) { v.excused = marker; continue; }
    // Piece 6: a candidate to be SET ASIDE. Not judged here: `resolveAside` holds the guard, and it needs every file's claims.
    if (afterAnchor(v)) { c.aside.add(v); if (marker !== undefined) c.asideAt.set(v, marker); continue; }
    // (d) A marker where the receipt is missing, and the edge not back: not excused, and said with its remedy. What such a
    // request carried is in neither count of step 7i, like the tail of a log exported too early.
    if (marker !== undefined) { tail.add(v); fail(c, 'RECEIPT_AFTER_HEAD', { row: v.row.n, seq: c.events[marker]!.seq, why: 'restore-not-yet-met' }); continue; }
    if (inTail) { tail.add(v); fail(c, 'RECEIPT_AFTER_HEAD', { row: v.row.n }); continue; }
    fail(c, 'RECEIPT_NOT_IN_LOG', { row: v.row.n, ...(c.log.restores.length > 0 ? { why: 'not-at-the-restore' } : {}) });
  }
  // Sent after the log ends: the rows of the missing tail, and every row with no receipt in the log whose request named a
  // receipt of such a row (an unanswered request of the same late sweep). What they carried is in neither count of step 7i.
  for (const v of tail) c.afterHead.add(v);
  for (let moved = tail.size > 0; moved;) {
    moved = false;
    for (const v of c.rows) {
      if (c.afterHead.has(v) || v.writes.length > 0 || v.row.sentAfter === null) continue;
      const namedRow = held.get(v.row.sentAfter);
      if (namedRow !== undefined && c.afterHead.has(namedRow)) { c.afterHead.add(v); moved = true; }
    }
  }
  // A request named a receipt (`sentAfter`) that no row of the record received and the log does not hold. The edge WAS given
  // it (the edge names only a receipt it holds), so the log lost it, and only a restore loses a receipt. A marker ANYWHERE
  // does not explain that (as piece 4 had it): it is excused exactly as a missing receipt of the record is (piece 5c).
  //   position  the receipt was the edge's newest when the request left, so every receipt of the record given before the
  //             request (an earlier row's) that the log still holds stands BEFORE the marker, and whatever the log holds
  //             for this request and every later one stands AFTER it;
  //   met       the record holds a receipt after the marker.
  // A marker that only stands after the earlier rows, with nothing of the record after it, is the restore not yet met
  // (its remedy first). No such marker: the receipt was removed.
  for (const v of c.rows) {
    const named = v.row.sentAfter;
    if (named === null || c.log.receipts.has(named) || held.has(named)) continue;
    c.counts.receiptsMissing++;
    c.receiptsMissing++;
    let lastBefore = -1;
    let firstFrom = Infinity;
    for (const x of c.rows) {
      if (x.row.n < v.row.n) { if (x.own !== null) lastBefore = Math.max(lastBefore, x.own.idx); }
      else for (const w of x.writes) firstFrom = Math.min(firstFrom, w.idx);
    }
    const at = c.log.restores.find((m) => m > lastBefore && m < firstFrom);
    if (at !== undefined && Number.isFinite(firstFrom)) { v.namedLostAt = at; continue; }
    if (at !== undefined) { c.afterHead.add(v); fail(c, 'RECEIPT_AFTER_HEAD', { row: v.row.n, seq: c.events[at]!.seq, why: 'restore-not-yet-met' }); continue; }
    fail(c, 'RECEIPT_NOT_IN_LOG', { row: v.row.n, why: 'sent-after' });
  }
}

/** 7c: a row's receipt stands after the receipt its request named; placed receipts stand in the order the edge counted them. */
function stepOrder(c: Ctx): void {
  for (const v of c.rows) {
    const named = v.row.sentAfter === null ? undefined : c.log.receipts.get(v.row.sentAfter);
    if (named === undefined) continue;
    // Every receipt the log holds for the request, the ones found by its own id too.
    for (const w of v.writes) if (!(named.idx < w.idx)) fail(c, 'RECEIPT_ORDER', { row: v.row.n, seq: w.seq, why: 'before-the-receipt-it-named' });
  }
  // `order` is the edge's own count of the receipts it knew to stand after every one before. Never the rows' order.
  const placed = c.rows.filter((v) => v.own !== null && v.row.answer!.order !== null).sort((a, b) => a.row.answer!.order! - b.row.answer!.order! || a.row.n - b.row.n);
  let last: RowView | null = null;
  for (const v of placed) {
    if (last !== null && (v.row.answer!.order === last.row.answer!.order || !(v.own!.idx > last.own!.idx))) {
      fail(c, 'RECEIPT_ORDER', { row: v.row.n, seq: v.own!.seq, why: v.row.answer!.order === last.row.answer!.order ? 'one-place-twice' : 'not-the-edges-order' });
      continue;
    }
    last = v;
  }
}

/** The two words the ledger may say of a receipt, against what the log shows. */
function stepFlags(c: Ctx): void {
  for (const v of c.rows) {
    if (v.own === null) continue;
    const a = v.row.answer!;
    const first = firstAfterRestore(c.log, v.own);
    if (a.unknownAfter === true && v.own.unknownAfter === null) fail(c, 'RESTORE_FLAG_FALSE', { row: v.row.n, seq: v.own.seq, why: 'unknown-after' });
    // The receipt the log says the seat presented is the one the request named.
    else if (a.unknownAfter === true && v.own.unknownAfter !== v.row.sentAfter) fail(c, 'RESTORE_FLAG_FALSE', { row: v.row.n, seq: v.own.seq, why: 'unknown-after-names-another' });
    if (a.restoredSince === true && !first) fail(c, 'RESTORE_FLAG_FALSE', { row: v.row.n, seq: v.own.seq, why: 'restored-since' });
    // Each word on its own: the log bears one out and the record's answer lacks it.
    if (v.own.unknownAfter !== null && a.unknownAfter !== true) note(c, 'RESTORE_FLAG_UNSAID', 1, { row: v.row.n, seq: v.own.seq });
    else if (first && a.restoredSince !== true) note(c, 'RESTORE_FLAG_UNSAID', 1, { row: v.row.n, seq: v.own.seq });
  }
}

const safe = (f: () => string): string | null => { try { return f(); } catch { return null; } };
const WORD: Record<string, string> = { 'item.observed': 'item', 'item.duplicate': 'duplicate', 'ruling.recorded': 'ruling', 'outcome.observed': 'outcome', 'hold.raised': 'hold', 'replay.run': 'replay', 'skips.reported': 'skips', 'draft.redrafted': 'redraft' };
/** A seat's event says in its payload which seat wrote it (`seatId`; a hold: `raisedBy`). It is the event's own actor, or the event is not that seat's sending. */
const saysItsOwnSeat = (ev: SeatEvent): boolean => { const s = ev.payload['seatId'] ?? ev.payload['raisedBy']; return s === undefined || s === ev.seatId; };

/**
 * 7e for one request and one receipt the log holds for it. The events the request wrote
 * are those of the receipt's seat that stand after the receipt it named and after that
 * seat's receipt before, and before its own receipt: one seat request is one transaction
 * under the person's lock, and every one ends with its receipt.
 */
function matchWrite(c: Ctx, v: RowView, w: LogReceipt): void {
  const { row } = v;
  const named = row.sentAfter === null ? undefined : c.log.receipts.get(row.sentAfter);
  const lo = Math.max(receiptOfSeatBefore(c.log, w.seatId, w.idx), named?.idx ?? -1);
  const inWrite = (e: SeatEvent) => e.seatId === w.seatId && e.idx > lo && e.idx < w.idx;
  // The seat's events of this request, in order (the log's seat events are in order: found by position, not by a pass over the log).
  const all = c.log.seatEvents;
  let from = 0;
  for (let hi = all.length; from < hi;) { const mid = (from + hi) >> 1; if (all[mid]!.idx <= lo) from = mid + 1; else hi = mid; }
  const mine: SeatEvent[] = [];
  for (let i = from; i < all.length && all[i]!.idx < w.idx; i++) if (all[i]!.seatId === w.seatId) mine.push(all[i]!);
  const free = (type: string) => mine.filter((e) => e.type === type && !c.claimedEvents.has(e.idx));
  const before = (list: readonly SeatEvent[] | undefined) => (list ?? []).filter((e) => e.idx < w.idx);
  // The ledger's word for each entry. Only an answer that IS this receipt's says anything of it: for a request found by
  // its own id (no answer, closed, refused) what the ledger said of each entry is not known.
  const acks: readonly ReceiptsAck[] | null = v.own === w && row.answer!.acks.length === row.entries.length ? row.answer!.acks : null;
  const at = { row: row.n };
  const pending: Array<{ e: ReceiptsEntry; a: ReceiptsAck }> = [];
  const holdsIt = (e: ReceiptsEntry, by: SeatEvent) => {
    const key = thingKey(e);
    c.held.add(key);
    const was = c.heldAt.get(key);
    if (was === undefined || by.idx < was) c.heldAt.set(key, by.idx);
  };

  // First every entry that has its event, digest for digest; then the rest, so an entry that differs cannot take the event of one that does not.
  row.entries.forEach((e, i) => {
    const a: ReceiptsAck = acks?.[i] ?? { ack: 'landed' };
    if (a.ack === 'duplicate' || a.ack === 'stale') { alreadyHeld(e, a); return; }
    // `known` too is looked for in this request first: an answer that came to the request SENT AGAIN says what the ledger
    // did the second time ("unchanged", "replayed"), and the event the first sending wrote stands right here.
    const hit = exact(e);
    if (hit === null) { pending.push({ e, a }); return; }
    c.claimedEvents.add(hit.idx);
    c.sentBy.set(hit.idx, { f: c, v });
    c.counts.entriesMatched++;
    holdsIt(e, hit);
    if (e.type === 'item') { c.sentItems.add(hit.idx); itemRules(e, hit); answeredAs(e, hit.payload['itemId']); }
    else if (e.type === 'ruling') { c.ruled.push(hit); c.ruledPairs.push({ key: thingKey(e), ev: hit, e }); }
  });
  for (const { e, a } of pending) {
    const near = sameThing(e, a);
    // Said by its own name where that is what differs: the marker that an item's content hash is keyed (the ledger took it
    // off an observation the edge sent marked, or put it on one the edge sent without).
    if (near !== null) { c.claimedEvents.add(near.idx); holdsIt(e, near); fail(c, 'SENT_DIFFERS', { ...at, seq: near.seq, why: e.type === 'item' && keyedDiffers(e, near) ? 'content-keyed' : e.type }); continue; }
    if (a.ack === 'known') { alreadyHeld(e, a); continue; }
    if (a.ack === 'recorded') { fail(c, 'SENT_NOT_IN_LOG', { ...at, why: e.type }); continue; }
    // Not "recorded": the event may be there with no word of the ledger's. Its absence is not a failure; it is counted (`unrecorded`).
    if (e.type === 'item') {
      // An item another seat posted first is written as ONE `item.duplicate`, which carries no digest: matched by its content hash.
      const dup = free('item.duplicate').find((d) => d.payload['contentHash'] === e.contentHash && saysItsOwnSeat(d));
      if (dup) { c.claimedEvents.add(dup.idx); c.counts.entriesMatched++; holdsIt(e, dup); answeredAs(e, dup.payload['itemId']); continue; }
    }
  }

  /** 7g: the id the log holds an item entry under. One the entry's nonce did not make is kept, to be judged once every file is matched. */
  function answeredAs(e: Extract<ReceiptsEntry, { type: 'item' }>, itemId: unknown): void {
    if (typeof itemId !== 'string' || itemId === safe(() => itemIdOf2(c.personId, e.nonce))) return;
    c.adopted.push({ c, row: row.n, sentAfter: row.sentAfter, itemId });
  }

  /** Whether the entry and the event disagree on `contentKeyed` (only ever `true`, or absent). No excuse exists for a difference. */
  function keyedDiffers(e: Extract<ReceiptsEntry, { type: 'item' }>, ev: SeatEvent): boolean {
    return (e.contentKeyed === true) !== (ev.payload['contentKeyed'] === true);
  }

  /** The event of this write whose clear payload gives the entry's digest (and, for a ruling or an outcome, its clear fields). */
  function exact(e: ReceiptsEntry): SeatEvent | null {
    if (e.type === 'item') {
      // The entry's nonce and the entry's `after`, never the event's: the edge fixed both before it sent. The marker
      // `contentKeyed` is the EVENT's: core's digest takes it from the payload only when it is exactly `true`.
      for (const ev of free('item.observed')) if (saysItsOwnSeat(ev) && safe(() => witnessItemDigest(ev.payload as never, e.nonce, e.after)) === e.digest) return ev;
      return null;
    }
    if (e.type === 'ruling') {
      for (const ev of free('ruling.recorded')) {
        const p = ev.payload;
        if (!saysItsOwnSeat(ev)) continue;
        if (safe(() => witnessRulingDigest({ ...(p as never as Parameters<typeof witnessRulingDigest>[0]), rulingId: e.rulingId })) !== e.digest) continue;
        // The digest covers the ruling id and the ruling's own facts. The item, the observation, the content hash and the
        // tuple hash are bound only through the id: compared here, and the id recomputed from the event's own four.
        if (p['itemId'] !== e.itemId || p['contentHash'] !== e.contentHash || p['tupleHash'] !== e.tupleHash) continue;
        if (e.observation !== null && p['observation'] !== e.observation) continue;
        if (e.rulingId !== null && p['rulingId'] !== e.rulingId) continue;
        if (safe(() => rulingIdOf(p['itemId'] as never, p['observation'] as number, p['contentHash'] as never, p['tupleHash'] as never)) !== p['rulingId']) continue;
        return ev;
      }
      return null;
    }
    if (e.type === 'outcome') {
      return free('outcome.observed').find((ev) => saysItsOwnSeat(ev) && ev.payload['rulingId'] === e.rulingId && ev.payload['itemId'] === e.itemId && safe(() => witnessOutcomeDigest(ev.payload as never)) === e.digest) ?? null;
    }
    if (e.type === 'hold') {
      return free('hold.raised').find((ev) => saysItsOwnSeat(ev) && ev.payload['itemId'] === e.itemId && safe(() => witnessHoldDigest({ itemId: String(ev.payload['itemId']), reason: String(ev.payload['reason']) })) === e.digest) ?? null;
    }
    if (e.type === 'skips') return free('skips.reported').find((ev) => saysItsOwnSeat(ev) && ev.payload['runId'] === e.runId && safe(() => witnessSkipsDigest(ev.payload as never)) === e.digest) ?? null;
    if (e.type === 'redraft') {
      return free('draft.redrafted').find((ev) => saysItsOwnSeat(ev) && ev.payload['cardId'] === e.cardId && ev.payload['request'] === e.request && safe(() => witnessRedraftDigest(ev.payload as never)) === e.digest) ?? null;
    }
    return free('replay.run').find((ev) => saysItsOwnSeat(ev) && ev.payload['runId'] === e.runId && safe(() => witnessReplayDigest(ev.payload as never)) === e.digest) ?? null;
  }

  /** An event of this write that is the entry's thing by its id, whatever its facts: found only after `exact` did not. */
  function sameThing(e: ReceiptsEntry, a: ReceiptsAck): SeatEvent | null {
    if (e.type === 'item') {
      const made = safe(() => itemIdOf2(c.personId, e.nonce));
      return free('item.observed').find((x) => x.payload['itemId'] === a.itemId) ?? free('item.observed').find((x) => x.payload['itemId'] === made) ?? null;
    }
    if (e.type === 'ruling') {
      const of = free('ruling.recorded');
      return of.find((x) => e.rulingId !== null && x.payload['rulingId'] === e.rulingId) ?? of.find((x) => a.rulingId !== undefined && x.payload['rulingId'] === a.rulingId) ?? of.find((x) => x.payload['itemId'] === e.itemId) ?? null;
    }
    if (e.type === 'outcome') {
      const of = free('outcome.observed').filter((x) => x.payload['rulingId'] === e.rulingId);
      return of.find((x) => x.payload['outcome'] === e.outcome && x.payload['basis'] === e.basis) ?? of[0] ?? null;
    }
    if (e.type === 'hold') return free('hold.raised').find((x) => x.payload['itemId'] === e.itemId) ?? null;
    if (e.type === 'skips') return free('skips.reported').find((x) => x.payload['runId'] === e.runId) ?? null;
    if (e.type === 'redraft') return free('draft.redrafted').find((x) => x.payload['cardId'] === e.cardId && x.payload['request'] === e.request) ?? null;
    return free('replay.run').find((x) => x.payload['runId'] === e.runId) ?? null;
  }

  /**
   * An item entry and the `item.observed` its digest matched: the nonce and `after`, by the reader's rules of core's
   * `ReceiptsEntry`. The digest was recomputed with the ENTRY's `after`; the event's own must equal it, except that an
   * event WITHOUT `after` is excused for an entry that has one in exactly two cases.
   */
  function itemRules(e: Extract<ReceiptsEntry, { type: 'item' }>, ev: SeatEvent): void {
    const p = ev.payload;
    const isFirst = c.log.observed.get(String(p['itemId']))?.[0] === ev;
    // What the entry says in the clear of its content hash is what the event says (the digest held, so a difference here is
    // an entry whose clear word is not the one inside its own digest).
    if (keyedDiffers(e, ev)) { fail(c, 'SENT_DIFFERS', { ...at, seq: ev.seq, why: 'content-keyed' }); return; }
    // The same for the channel and the kind an entry may say in the clear (piece 5b): both are inside the digest, which held.
    if ((e.channel !== undefined && e.channel !== p['channel']) || (e.kind !== undefined && e.kind !== p['kind'])) { fail(c, 'SENT_DIFFERS', { ...at, seq: ev.seq, why: 'clear-kind' }); return; }
    // The event carries the nonce on a first observation only. There it must be the edge's; and a first observation
    // with none has an id the edge's nonce did not make.
    if (p['nonce'] !== undefined && p['nonce'] !== e.nonce) { fail(c, 'SENT_DIFFERS', { ...at, seq: ev.seq, why: 'nonce' }); return; }
    if (p['nonce'] === undefined && isFirst) { fail(c, 'SENT_DIFFERS', { ...at, seq: ev.seq, why: 'nonce-dropped' }); return; }
    if (p['after'] !== undefined) { if (p['after'] !== e.after) fail(c, 'SENT_DIFFERS', { ...at, seq: ev.seq, why: 'after' }); return; }
    if (e.after === null) return;
    const namedByItem = c.log.receipts.get(e.after);
    // (1) The receipt is absent from the log AND this request's receipt is its seat's first after a restore marker.
    if (namedByItem === undefined && firstAfterRestore(c.log, w)) return;
    // (2) The receipt is one the log gave ANOTHER seat than the row's.
    if (namedByItem !== undefined && namedByItem.seatId !== w.seatId) return;
    fail(c, 'SENT_DIFFERS', { ...at, seq: ev.seq, why: 'after-dropped' });
  }

  /** An entry the ledger said it wrote nothing for because it already held it (`known`, `duplicate`) or held newer (`stale`). */
  function alreadyHeld(e: ReceiptsEntry, a: ReceiptsAck): void {
    /** The event that bears the ledger's word out, when there is one. */
    let by: SeatEvent | undefined;
    if (e.type === 'item') {
      const id = a.itemId ?? safe(() => itemIdOf2(c.personId, e.nonce));
      const seen = before(id == null ? undefined : c.log.observed.get(id));
      if (a.ack === 'known') by = seen.find((x) => x.payload['contentHash'] === e.contentHash);
      else if (a.ack === 'duplicate') {
        // ONE `item.duplicate` of THIS seat for the item and version, however many times the ledger answers so: it may stand in an earlier request.
        const dup = before(id == null ? undefined : c.log.duplicates.get(id)).filter((x) => x.seatId === w.seatId && saysItsOwnSeat(x) && x.payload['contentHash'] === e.contentHash).at(-1);
        if (dup !== undefined && inWrite(dup)) c.claimedEvents.add(dup.idx);
        // What it is a duplicate OF: the other seat's observation of that version. The count below is about that one.
        by = dup === undefined ? undefined : seen.find((x) => x.payload['contentHash'] === e.contentHash) ?? dup;
      } else {
        // `stale`: the ledger held newer content than the entry's. Borne out by the item's last observation before the
        // receipt: other content, received LATER (at the same time it would have been a change, not a stale one).
        const last = seen.at(-1);
        if (last !== undefined && last.payload['contentHash'] !== e.contentHash && Date.parse(String(last.payload['receivedAt'])) > Date.parse(e.receivedAt)) by = last;
      }
    } else if (e.type === 'ruling') {
      const ids = [a.rulingId, e.rulingId].filter((x): x is string => typeof x === 'string');
      by = ids.length === 0
        ? [...c.log.rulings.values()].flatMap((l) => before(l)).find((x) => x.payload['itemId'] === e.itemId && x.payload['contentHash'] === e.contentHash)
        : ids.flatMap((id) => before(c.log.rulings.get(id)))[0];
    } else if (e.type === 'outcome') by = before(c.log.outcomes.get(e.rulingId)).find((x) => x.payload['outcome'] === e.outcome && x.payload['basis'] === e.basis);
    else if (e.type === 'hold') by = before(c.log.holds.get(e.itemId))[0];
    else if (e.type === 'skips') by = before(c.log.skips.get(e.runId))[0];
    else if (e.type === 'redraft') by = before(c.log.redrafts.get(redraftKey(e.cardId, e.request)))[0];
    else by = before(c.log.replays.get(e.runId))[0];
    if (by === undefined) { fail(c, 'SENT_NOT_IN_LOG', { ...at, seq: w.seq, why: `${a.ack}-${e.type}` }); return; }
    c.counts.entriesKnown++;
    holdsIt(e, by);
    // Judged once every file is matched (`stepSent`): whether the event the word rests on was sent by an install whose file was given.
    c.words.push({ ack: a.ack, by });
    if (e.type === 'item') answeredAs(e, by.payload['itemId']);
  }
}

/** 7e: what was sent is what is there. (What was sent and is NOWHERE is step 7i's: `stepUnrecorded`.) */
function stepSent(cs: readonly Ctx[], c: Shared): void {
  for (const f of cs) for (const v of f.rows) for (const w of v.writes) matchWrite(f, v, w);
  // The ledger's "already held" (`known`, `duplicate`) and "holds newer" (`stale`), now that every file's sendings are
  // claimed: the word is borne out when the event it rests on is one a given file sent. Otherwise it rests on the ledger's
  // word for that event (another install's whose file was not given, a made-up seat's, or one from before the record).
  for (const w of c.words) {
    if (c.claimedEvents.has(w.by.idx)) continue;
    c.counts.restOnUnwitnessed++;
    if (cs.some((f) => f.seats.has(w.by.seatId) && !(f.first !== null && w.by.idx < f.first))) c.restingInOwnRange++;
  }
}

/** What step 7i reads beside the log and the files. Without `state` nothing is priced (the things are still sorted by state). */
interface PricingInput { state: FoldState | undefined; manifests: ReadonlyMap<string, PackManifest> | undefined; notBlind: ReadonlySet<string> | undefined }

/**
 * Whether a seat's event is VOUCHED FOR: a request of a given receipts file sent it; or it stands before the log's first
 * receipt (trust on first use: the first receipt binds the log as it then stood, and no ruling made under witnessing can
 * rest on a change written before it). An event in the name of a seat no file knows, before a file's record, in a gap or
 * in the tail is not.
 */
const vouchedEvent = (c: Shared, ev: SeatEvent): boolean => c.claimedEvents.has(ev.idx) || (c.log.firstReceiptIdx !== null && ev.idx < c.log.firstReceiptIdx);

/**
 * Whether a ruling was voided, before position `at`, BY SOMETHING VOUCHED FOR: the log holds its `ruling.voided` before
 * `at`, and between the ruling and that void stands an observation of its item with other content that is vouched for
 * (`vouchedEvent`). An honest ledger voids a ruling only when its item changes, in the same request. A `ruling.voided`
 * with no such observation behind it (a bare void, or one behind a made-up seat's "change") is the ledger's own word, and
 * a ledger could write it to refuse an outcome it does not like, at the refusal or after it: it is not a void here.
 */
function vouchedVoid(c: Shared, rulingId: string, at: number): boolean {
  const ruling = c.log.rulings.get(rulingId)?.[0];
  const voidedAt = c.log.voids.get(rulingId);
  if (ruling === undefined || voidedAt === undefined || !(voidedAt < at)) return false;
  const itemId = str(ruling.payload['itemId']);
  // IN THE SAME REQUEST AS THE CHANGE: the ledger voids a standing ruling in the request that records its item's change,
  // so no receipt stands between the two (every witnessed request ends with its own). A void written later, when an
  // outcome the ledger does not like arrives, is the ledger choosing its moment: not a void here.
  const receiptBetween = (from: number, to: number) => { for (const r of c.log.receipts.values()) if (r.idx > from && r.idx < to) return true; return false; };
  return itemId !== null && (c.log.observed.get(itemId) ?? []).some((x) => x.idx > ruling.idx && x.idx < voidedAt && x.payload['contentHash'] !== ruling.payload['contentHash']
    && vouchedEvent(c, x) && !receiptBetween(x.idx, voidedAt));
}

/** Whether an event was written by one of the receipts the log holds for a row's request: it stands in that request's own window (as step 7e reads it). */
function wroteIt(c: Shared, v: RowView, ev: SeatEvent): boolean {
  const named = v.row.sentAfter === null ? undefined : c.log.receipts.get(v.row.sentAfter);
  return v.writes.some((w) => ev.seatId === w.seatId && ev.idx < w.idx && ev.idx > Math.max(receiptOfSeatBefore(c.log, w.seatId, w.idx), named?.idx ?? -1));
}

/**
 * WHEN THE LEDGER WROTE A RULING, ON THE EDGE'S OWN CLOCK: two times it lies between, each end widened by the slack two
 * clocks may differ by; and whether a refusal must hold at BOTH ends to be right (`both`) or at either. Null: the record
 * cannot say (no request of it carried the ruling, or none has an answer and none wrote it).
 *   - The log shows the ruling written by the FIRST sending itself (its event stands in that request's own window): the
 *     first sending's time, and nothing else. When the answer reached the edge is then beside the point, and it is the
 *     ledger that decides when an answer arrives: a ledger that records a ruling at once and holds its answer a day does
 *     not get a day of "before its ruling".
 *   - Otherwise, from the first sending to the first answer with a receipt this log holds. Answered within the slack: a
 *     refusal is right at either end. Answered later (the ruling went again): the stretch is as long as the ledger made
 *     it, so the refusal must be right at BOTH ends.
 */
function rulingTimes(c: Shared, rulingId: string): { early: number; late: number; both: boolean } | null {
  const carries = c.things.get(`ruling\n${rulingId}`)?.carries ?? [];
  if (carries.length === 0) return null;
  const firstMs = Math.min(...carries.map((k) => Date.parse(k.v.row.sentAt)));
  const first = carries.find((k) => Date.parse(k.v.row.sentAt) === firstMs)!;
  const ev = c.log.rulings.get(rulingId)?.[0];
  if (ev !== undefined && wroteIt(c, first.v, ev)) return { early: firstMs - WEEK_TURN_SLACK_MS, late: firstMs + WEEK_TURN_SLACK_MS, both: false };
  const answered = rulingAnsweredMs(c, rulingId);
  if (answered === null) return null;
  return { early: firstMs - WEEK_TURN_SLACK_MS, late: answered + WEEK_TURN_SLACK_MS, both: answered - firstMs > WEEK_TURN_SLACK_MS };
}

/**
 * WHEN A RULING WAS RECORDED, ON THE EDGE'S OWN CLOCK: the earliest time the edge had an answer, with a receipt this log
 * holds, to a request that carried the ruling. The ledger wrote the ruling at or before that. Null: the record has no
 * such answer (the ruling is another install's, from before the record, or its request was never answered).
 */
function rulingAnsweredMs(c: Shared, rulingId: string): number | null {
  let at: number | null = null;
  for (const k of c.things.get(`ruling\n${rulingId}`)?.carries ?? []) {
    if (k.v.own === null || k.v.row.answer === null) continue;
    const ms = Date.parse(k.v.row.answer.at);
    if (at === null || ms < at) at = ms;
  }
  return at;
}

const before = (list: readonly SeatEvent[] | undefined, idx: number) => (list ?? []).filter((e) => e.idx < idx);

/**
 * 7i, the first state: THE REFUSAL WORKED OUT AGAIN. The code the ledger's door gives one entry, from the log as it stood
 * at `at` (the request's own receipt, or the receipt it named), in the door's own order; null: no code this verifier can
 * work out applies. A ruling: `UNKNOWN_ITEM`, `STALE_CONTENT`, `TYPE_CHANNEL_MISMATCH`, `TYPE_NOT_IN_MANIFEST` (the last
 * needs the item's manifest). An outcome: `UNKNOWN_ITEM`, `UNKNOWN_RULING`, then core's `outcomeRefusal`. A hold:
 * `UNKNOWN_ITEM`.
 *
 * WHAT THE LEDGER'S OWN WORD MAY NOT DECIDE (the fix round of piece 5b). A refusal is the ledger's, so it is "right" only
 * on facts the ledger does not write alone:
 *   - TIMES are the EDGE'S (`OUTCOME_BEFORE_RULING`, `OUTCOME_BEFORE_DUE`, `OUTCOME_IN_FUTURE`). The ruling's time is
 *     `rulingMs`, one end of the stretch `rulingTimes` gives (the caller tries both: `rightlyRefused`), never the `at`
 *     the ledger gave the event (a ledger that dates a ruling 20 hours ahead would otherwise refuse every outcome "before
 *     its ruling", rightly). Now is the outcome request's own `sentAt`; the draw's time is not used. Null (the record
 *     cannot say when the ruling was written): no time-based refusal is right.
 *   - A VOID counts only when it stands before the request, in the same request as a vouched change of the item (`vouchedVoid`).
 *   - `STALE_CONTENT` counts only when the observation that made the content stale is vouched for (`vouchedEvent`).
 * NOT worked out, and so never
 * "rightly refused": `WOULD_BE_NOT_AN_ACTION` and `DRAFT_ON_HELD_ITEM` (they need what an entry does not hold in the
 * clear), a refusal of a whole request, and anything about an item or a replay report.
 */
function refusalAt(c: Shared, o: PricingInput, e: ReceiptsEntry, sentAt: string, at: number, rulingMs: number | null = null): string | null {
  if (e.type === 'item' || e.type === 'replay' || e.type === 'skips' || e.type === 'redraft') return null;
  const item = before(c.log.observed.get(e.itemId), at).at(-1);
  // Not "right" for an item a restore lost and the log does not hold again (piece 5c): the ledger had told the edge it
  // held the item. Refusing what rests on it would otherwise cost nothing, since the refusal follows from the ledger's own loss.
  if (item === undefined) return c.lostItems.has(e.itemId) ? null : 'UNKNOWN_ITEM';
  if (e.type === 'hold') return null;
  const channel = String(item.payload['channel']);
  const kind = String(item.payload['kind']);
  const manifest = o.manifests?.get(String(item.payload['manifestHash']));
  if (e.type === 'ruling') {
    // Stale only on a change someone vouches for: a "newer observation" in a made-up seat's name is the ledger's own word.
    if (item.payload['contentHash'] !== e.contentHash) return vouchedEvent(c, item) ? 'STALE_CONTENT' : null;
    if (!e.decisionType.startsWith(`${channel}.`)) return 'TYPE_CHANNEL_MISMATCH';
    if (manifest === undefined) return null;
    let allowed: string[];
    try { allowed = manifestDecisionTypes(manifest).filter((t) => t.startsWith(`${channel}.${kind}.`)); } catch { return null; }
    return allowed.includes(e.decisionType) ? null : 'TYPE_NOT_IN_MANIFEST';
  }
  const ruling = before(c.log.rulings.get(e.rulingId), at)[0];
  if (ruling === undefined || ruling.payload['itemId'] !== e.itemId) return 'UNKNOWN_RULING';
  // Without the manifest the times and the class are still worked out, against a set that allows this outcome on this basis.
  const declared = manifest ? kindOutcomeSpec(manifest, kind) : null;
  const set = declared ?? ([{ outcome: e.outcome, bases: [e.basis], actions: [] }] as never);
  const atRuling = before(c.log.observed.get(e.itemId), ruling.idx).at(-1);
  const manifestAtRuling = atRuling === undefined ? undefined : o.manifests?.get(String(atRuling.payload['manifestHash']));
  // The ruling's time on the edge's clock. Unknown: a time no outcome is before.
  const rulingAt = rulingMs === null ? '1970-01-01T00:00:00Z' : new Date(rulingMs).toISOString();
  return safe(() => {
    const dueAt = manifestAtRuling ? noReplyDueOf(rulingAt, kindNoReplyDays(manifestAtRuling, String(atRuling!.payload['kind']))) : e.observedAt;
    return outcomeRefusal({
      itemId: e.itemId, rulingId: e.rulingId, outcome: e.outcome, basis: e.basis, observedAt: e.observedAt,
      ...(e.draftClass !== undefined ? { draftClass: e.draftClass } : {}), ...(e.distancePct !== undefined ? { distancePct: e.distancePct } : {}),
    } as never, {
      set, rulingAt, dueAt, voided: vouchedVoid(c, e.rulingId, at), hasDraft: ruling.payload['hasDraft'] === true, now: sentAt, drawnAt: null,
    }) ?? '';
  }) || null;
}

/** Whether one carrying of a thing was refused by the ledger with a code this verifier works out again, and gets the same. */
function rightlyRefused(c: Shared, o: PricingInput, k: Carry): boolean {
  const { row } = k.v;
  const a = row.answer;
  if (a === null || a.acks.length !== row.entries.length) return false;
  const ack = a.acks[k.i]!;
  if (ack.ack !== 'refused' || ack.code === undefined) return false;
  const at = k.v.own?.idx ?? (row.sentAfter === null ? undefined : c.log.receipts.get(row.sentAfter)?.idx);
  if (at === undefined) return false;
  if (k.e.type !== 'outcome') return refusalAt(c, o, k.e, row.sentAt, at) === ack.code;
  // An outcome: the ruling's time is read at the two ends of the stretch the ledger wrote it in (`rulingTimes`). Right at
  // either end when the stretch is the edge's own doing (a request and its answer); at BOTH when the ledger made it long.
  const t = rulingTimes(c, k.e.rulingId);
  if (t === null) return refusalAt(c, o, k.e, row.sentAt, at, null) === ack.code;
  const early = refusalAt(c, o, k.e, row.sentAt, at, t.early) === ack.code;
  const late = refusalAt(c, o, k.e, row.sentAt, at, t.late) === ack.code;
  return t.both ? early && late : early || late;
}

/** The weeks of the log, by the ledger's own clock: when each epoch opened and when it closed (or was abandoned); open: no end. */
/**
 * `mondayMs`: when the week MAY turn, and an honest ledger turns it at its next write: the first Monday 00:00 UTC after it
 * opened (core's `epochWeekStart`, plus seven days). `fromMs`: from when a thing may be this week's. THE LEDGER CHOOSES WHEN
 * IT WRITES A TURN (it may leave a week open until the second Monday), and it knows both seeds, so where the log's own turn
 * stands is not what places a thing the ledger did not take at the time: from the Monday on, a sending may be the NEXT
 * week's as well, whatever the log's close says (piece 5d; the restore's rule of piece 5c, for step 7i). So a week begins
 * at the earlier of its own opening and the Monday turn of the week before it.
 */
interface Week { epoch: number; openedMs: number; closedMs: number; openedIdx: number; closedIdx: number; mondayMs: number; fromMs: number }
function weeksOf(events: readonly ChainedEvent[], upTo = Infinity): Week[] {
  const out = new Map<number, Week>();
  events.forEach((ev, idx) => {
    // Piece 5e: a turn written after the newest receipt the files hold is in the tail. It places nothing and reveals no seed here.
    if (idx > upTo) return;
    const n = ev.payload['epoch'];
    if (typeof n !== 'number') return;
    if (ev.type === 'epoch.opened') {
      const openedMs = Date.parse(ev.at);
      const monday = safe(() => epochWeekStart(ev.at));
      out.set(n, { epoch: n, openedMs, closedMs: Infinity, openedIdx: idx, closedIdx: Infinity, mondayMs: monday === null ? Infinity : Date.parse(monday) + WEEK_MS, fromMs: openedMs });
    } else if (ev.type === 'epoch.closed' || ev.type === 'epoch.abandoned') { const w = out.get(n); if (w && w.closedIdx === Infinity) { w.closedMs = Date.parse(ev.at); w.closedIdx = idx; } }
  });
  for (const w of out.values()) { const prev = out.get(w.epoch - 1); if (prev !== undefined && prev.mondayMs < w.fromMs) w.fromMs = prev.mondayMs; }
  return [...out.values()].sort((a, b) => a.epoch - b.epoch);
}
/** The weeks a sending (on the log's clock) may be in: within the slack of a turn, and from a Monday on until the log's own turn, more than one. */
const weeksAt = (weeks: readonly Week[], ms: number, slack: number): Week[] => weeks.filter((w) => ms >= w.fromMs - slack && ms < w.closedMs + slack);
/** When a carry was sent, on the log's clock: the edge's own time, with its file's steady difference taken out (0 for nearly every record). */
const ledMs = (k: Carry): number => Date.parse(k.v.row.sentAt) + k.c.adjMs;

const WEEK_MS = 7 * 86_400_000;
type Redrawn = 'drawn' | 'not-drawn' | 'not-yet';
/**
 * Whether the seed of the week a thing was FIRST SENT in (the edge's clock, against the weeks' turns on the ledger's) draws
 * a ruling id. Within `slack` of a turn: either week. `drawn`: a week whose seed is revealed and vouched for draws it.
 * `not-yet`: no such week draws it and one of them is still open (its seed is not in the log yet). `not-drawn`: the rest,
 * which includes a week that is not vouched for (its checks are in no rate either) and a time before any week.
 * AN ABANDONED WEEK (`abandoned: 'miss'`, for a thing the ledger never took): its seed is never revealed, so the draw
 * cannot be made again, and the thing is charged as drawn, as the design's restore rule charges every lost ruling whose
 * seed cannot be had. Otherwise a ledger could leave a week's rulings untaken and abandon the week for nothing: a drawn
 * ruling it DID record in an abandoned week is a miss.
 */
function redraw(weeks: readonly Week[], state: FoldState, rulingId: string, sentMs: number, slack: number, abandoned: 'miss' | 'none' = 'none'): Redrawn {
  let open = false;
  for (const w of weeksAt(weeks, sentMs, slack)) {
    const row = Object.hasOwn(state.epochs, String(w.epoch)) ? state.epochs[String(w.epoch)] : undefined;
    if (row !== undefined && row.abandoned !== undefined && abandoned === 'miss') return 'drawn';
    if (row === undefined || row.abandoned !== undefined || epochTaint(state, w.epoch) !== null) continue;
    if (row.open !== false || typeof row.seed !== 'string') { open = true; continue; }
    if (isDrawn(drawU(row.seed, rulingId), row.silentPerMille)) return 'drawn';
  }
  return open ? 'not-yet' : 'not-drawn';
}

/** P: where the newest receipt of ANY given file stands before the marker `m` (a receipt named by one of its own answers); -1: none. The log up to P is the log as it stood when the edge was given that receipt. */
function boundBefore(cs: readonly Ctx[], m: number): number {
  let P = -1;
  for (const f of cs) for (const v of f.rows) if (v.own !== null && v.own.idx < m && v.own.idx > P) P = v.own.idx;
  return P;
}


/** The ledger's words that say it HELD a thing when it answered: what a restore can have lost. Any other word is step 7i's. */
const SAID_HELD: ReadonlySet<ReceiptsAck['ack']> = new Set(['recorded', 'known', 'duplicate']);
const saidHeld = (k: Carry): boolean => {
  const a = k.v.row.answer;
  return a !== null && a.acks.length === k.v.row.entries.length && SAID_HELD.has(a.acks[k.i]!.ack);
};
/** A time of the record, written again by this verifier (never the file's own text). */
const isoOf = (ms: number): string | undefined => (Number.isFinite(ms) ? new Date(ms).toISOString().replace('.000Z', 'Z') : undefined);

/**
 * `drawn`: the seed of the week it was first sent in draws it. `gone`: that seed cannot be had from this log: the charge is
 * the same. `not-drawn`, `not-yet` (the week has not closed), `no-rate` (the week was in no rate before the backup),
 * `no-week` (the log has never opened a week: nothing in it is drawn at all): no charge.
 */
type LostDraw = 'drawn' | 'gone' | 'not-drawn' | 'not-yet' | 'no-rate' | 'no-week';

/**
 * THE SEEDS A LOST RULING IS DRAWN AGAIN WITH (design of piece 5, section 2, the counting rule; the founder's decision 5
 * of 12/8), for what was lost at the marker `m`. A function of the ruling's id and of when it was first sent.
 *
 * ONLY A SEED THE PERSON'S OWN RECEIPTS BIND. `P` is the newest receipt of ANY given file that stands in the log before
 * the marker: a receipt is the hash of an event, so the log up to P is the log as it stood when the edge was given it. E0
 * is the week open at P. Its opening stands before P and commits to two seeds: its own (`seedHash`) and the next week's
 * (`nextSeedHash`). Those two hashes, and E0's rate, are all that is read of the log's word. Everything the ledger wrote
 * after P (a week's close, the next week's opening, a changed rate) could have been written with the lost rulings in
 * view; none of it is used but a seed revealed for a hash committed before P. (That a revealed seed GIVES the hash its own
 * week opened with, and that a week opens with the hash the week before it committed to, are core's rules: the fold
 * refuses a log where either fails, and then there is no `state` and nothing here is priced. The one case the fold lets
 * through is a new chain after an ABANDONED week; an abandoned E0 has no seed, so every ruling that may be E0's is
 * counted, and every ruling of the week after may be E0's.)
 *   - No receipt of any file before the marker (the restore went back past the record's beginning), or no week open at P:
 *     no seed is bound. Every lost ruling is counted (`gone`), unless the log has never opened a week at all (`no-week`).
 *   - E0 was abandoned: `gone`. Still open: `not-yet`.
 *   - E0 was in no rate when it opened (the first week, a changed rate, after an abandonment: all facts before P): `no-rate`.
 *   - E0+1: its seed is the one E0 committed to, drawn at E0's rate (the rate the log had before P); never opened after E0
 *     ended, or abandoned: `gone`.
 * WHICH WEEK, from the edge's own clock: a week may turn from Monday 00:00 UTC on (core's `epochWeekStart`) and must by
 * the Monday after. So a ruling first sent before the first Monday after E0 opened is E0's. One sent in the seven days
 * after may be either week's (the ledger chooses when it turns the week, and that turn is in the lost stretch): drawn by
 * EITHER seed is drawn. One sent later than that is `gone`: its seed was made after the backup.
 */
function lostDrawAt(cs: readonly Ctx[], c: Shared, state: FoldState, weeks: readonly Week[], m: number): (rulingId: string, sentMs: number) => LostDraw {
  const P = boundBefore(cs, m);
  const e0 = P < 0 ? undefined : weeks.find((w) => w.openedIdx < P && P < w.closedIdx);
  if (e0 === undefined) { const word: LostDraw = weeks.length === 0 ? 'no-week' : 'gone'; return () => word; }
  const opening = c.events[e0.openedIdx]!;
  const h0 = str(opening.payload['seedHash']);
  const h1 = str(opening.payload['nextSeedHash']);
  const rate = opening.payload['silentPerMille'];
  const monday = safe(() => epochWeekStart(opening.at));
  if (h0 === null || h1 === null || typeof rate !== 'number' || monday === null) return () => 'gone';
  const turn = Date.parse(monday) + WEEK_MS;
  /** The seed a week closed with (the fold has held it to the hash the week opened with); abandoned: none, ever. */
  const seedOf = (w: Week): string | 'gone' | 'not-yet' => {
    if (w.closedIdx === Infinity) return 'not-yet';
    const end = c.events[w.closedIdx]!;
    return (end.type === 'epoch.closed' ? str(end.payload['seed']) : null) ?? 'gone';
  };
  const draw = (seed: string, rulingId: string): LostDraw => (safe(() => (isDrawn(drawU(seed, rulingId), rate) ? 'yes' : 'no')) === 'yes' ? 'drawn' : 'not-drawn');
  const s0 = seedOf(e0);
  const taint0 = epochTaint(state, e0.epoch);
  const w1 = weeks.find((w) => w.epoch === e0.epoch + 1);
  const s1 = w1 === undefined ? (e0.closedIdx === Infinity ? 'not-yet' : 'gone') : seedOf(w1);
  const in0 = (rulingId: string): LostDraw => (s0 === 'gone' || s0 === 'not-yet' ? s0 : taint0 !== null ? 'no-rate' : draw(s0, rulingId));
  const in1 = (rulingId: string): LostDraw => (s1 === 'gone' || s1 === 'not-yet' ? s1 : draw(s1, rulingId));
  return (rulingId, sentMs) => {
    const words: LostDraw[] = [];
    // E0's seed, until E0 is OVERDUE (the second Monday after it opened), not only until the first: a ledger need not turn
    // the week on the Monday. It may leave E0 open, draw that week's rulings with E0's seed, and turn the week only after a
    // restore has lost them; the turn is then in the lost stretch and this verifier cannot see when it was. It knows both
    // seeds, so it would restore exactly when the second draws fewer. From the turn on, EITHER seed that draws a ruling
    // charges it (the cautious reading already used within ten minutes of a turn).
    if (sentMs < turn + WEEK_MS + WEEK_TURN_SLACK_MS) words.push(in0(rulingId));
    if (sentMs >= turn - WEEK_TURN_SLACK_MS && sentMs < turn + WEEK_MS + WEEK_TURN_SLACK_MS) words.push(in1(rulingId));
    // Sent later than the week after the backup's (or at no time this verifier can read): its seed was made after the backup.
    for (const word of ['drawn', 'gone', 'not-yet', 'not-drawn', 'no-rate'] as const) if (words.includes(word)) return word;
    return 'gone';
  };
}

/**
 * A LOG PUT BACK FROM A BACKUP, after every file's sendings are claimed (design of piece 5, section 2).
 *
 * (a), (b) A RESTORE ONLY LOSES. For each file and each marker a receipt of it is excused at: between the file's last
 * receipt before the marker (S) and its first after it, the log holds nothing in the name of the file's seats that no
 * request of a given file wrote. A real restore is a prefix that ends on a whole request, so nothing of the seat can
 * follow S there except a request whose answer the edge never saw, which is claimed by its own id; and the edge's first
 * request after the restore is the first thing its seat writes. When no receipt of the file survives before the marker,
 * the rule holds from the marker on; what its seats wrote before it is not witnessed, and priced as that
 * (`WITNESS_STARTS_LATE`). Held back, as everywhere, inside the one stretch a gap row of the record excuses (`WITNESS_GAP`: `gapSites`).
 *
 * THE COUNTING RULE. A LOST thing: the ledger said it held it (`recorded`, `known`, `duplicate`) in a request whose
 * receipt is excused, and the log does not hold it from before that marker. BACK: the log holds it after the marker (the
 * edge sent it again). What the ledger did not say it held goes to step 7i as before.
 *   a ruling    that settles with no failed edge check and that an outcome could score (the cautious reading: whether it
 *               was held, in view or late is not known, and a ruling is charged for those too when the seed draws it.
 *               A rule "not charged when its item had an open card or hold in the kept log" was built and taken out
 *               again in the fix round: the person may have answered that card, or released that hold, in the lost
 *               stretch, and their answers are in no record, so a ledger could restore to exactly such a receipt and
 *               erase a real drawn miss):
 *               drawn again by `lostDrawAt`. Drawn, or the seed cannot be had: ONE MISS in the rate of its kind and
 *               tuple, back or not. Rulings on one item, content and tuple are one ruling (an item that had changed
 *               comes back as observation 1, under another id). Recorded again: the log's own charge for the second
 *               recording (it is unanchored, or late) is left out (`chargedElsewhere`), so the FIRST draw decides and
 *               it counts once. One recorded again WITH a silent check is scored as the log has it; a MATCH on it is
 *               not counted as a match where the first draw did not draw it.
 *               (A ruling the ledger had not taken in an EARLIER week than the lost sending is still step 7i's draw dodged.)
 *   an item     not back, with no ruling of the record on it and no later version of it in the record: placed and drawn
 *               like an item not taken (`itemGuess`). (A ruling on it is charged as a lost ruling above, or by step 7i:
 *               there "the ledger does not know this item" is not a refusal it can be right about, `lostItems`.)
 *   an outcome  back: scored as it is. Not back: as one not taken (`outcomeWord`): a difference is a miss.
 *   a hold      not back: a match on a check of that item is not counted as a match.
 *   a replay report not back: no rate changes.
 * The person's own answers in the stretch are in no record: the line says so, with the two times they lie between.
 */
function stepRestore(cs: readonly Ctx[], c: Shared, o: PricingInput): void {
  const { log } = c;
  if (log.restores.length === 0) return;
  const zero = kindZero;
  const r: WitnessRestore = c.restore = {
    markers: log.restores.length, receiptsLost: 0, lost: zero(), back: 0, notBack: zero(),
    notYetMet: 0,
    priced: { misses: 0, seedGone: 0, countedOnce: 0, notDrawn: 0, notYet: 0, noRate: 0, hasCheck: 0, cannotTell: 0, withheldDifferences: 0, outcomesAgree: 0, outcomesNoCheck: 0, holds: 0, replays: 0 },
  };

  // (a), (b): nothing of the record's seats between its last receipt before the marker and its first after, but what a row sent.
  for (const f of cs) {
    for (const m of new Set(f.rows.flatMap((v) => [...(v.excused === null ? [] : [v.excused]), ...(v.namedLostAt === undefined ? [] : [v.namedLostAt])]))) {
      let last = -1;
      let next = Infinity;
      for (const v of f.rows) for (const w of v.writes) { if (w.idx < m) last = Math.max(last, w.idx); else next = Math.min(next, w.idx); }
      const from = last >= 0 ? last : m;
      const stray = (idx: number, seatId: string) => idx > from && idx < next && f.seats.has(seatId) && !c.restoreFailed.has(idx) && !inSite(f, idx);
      const why = (idx: number) => (idx < m ? 'written-again-before-the-marker' : 'written-again-after-the-marker');
      for (const e of log.seatEvents) if (stray(e.idx, e.seatId) && !c.claimedEvents.has(e.idx)) { c.restoreFailed.add(e.idx); fail(c, 'RECEIPT_NOT_IN_LOG', { seq: e.seq, why: why(e.idx) }); }
      for (const x of log.receipts.values()) if (stray(x.idx, x.seatId) && !c.claimedReceipts.has(x.idx)) { c.restoreFailed.add(x.idx); fail(c, 'RECEIPT_NOT_IN_LOG', { seq: x.seq, why: why(x.idx) }); }
    }
  }

  // The lost stretch, by the edge's own clock; and the two receipts of the record the person's own answers lie between.
  const excused = cs.flatMap((f) => f.rows.filter((v) => v.excused !== null));
  r.receiptsLost = excused.length;
  r.notYetMet = c.failures.filter((f) => f.why === 'restore-not-yet-met').length;
  const beyondCut = cs.reduce((n, f) => n + f.beyondCut, 0);
  if (beyondCut > 0) r.beyondCut = beyondCut;
  if (excused.length > 0) {
    const sent = excused.map((v) => Date.parse(v.row.sentAt));
    const from = isoOf(Math.min(...sent));
    const to = isoOf(Math.max(...sent));
    if (from !== undefined && to !== undefined) { r.lostFrom = from; r.lostTo = to; }
    const m = Math.min(...excused.map((v) => v.excused!));
    let kept: RowView | null = null;
    let metBy: RowView | null = null;
    for (const f of cs) for (const v of f.rows) {
      if (v.own === null) continue;
      if (v.own.idx < m && (kept === null || v.own.idx > kept.own!.idx)) kept = v;
      if (v.own.idx > m && (metBy === null || v.own.idx < metBy.own!.idx)) metBy = v;
    }
    const keptAt = kept === null ? undefined : isoOf(Date.parse(kept.row.answer!.at));
    const metAt = metBy === null ? undefined : isoOf(Date.parse(metBy.row.answer!.at));
    if (keptAt !== undefined) r.keptUntil = keptAt;
    if (metAt !== undefined) r.metAt = metAt;
  }

  // What was lost, each thing once.
  for (const [key, thing] of c.things) {
    let first: Carry | null = null;
    for (const k of thing.carries) if (k.v.excused !== null && saidHeld(k) && (first === null || Date.parse(k.v.row.sentAt) < Date.parse(first.v.row.sentAt))) first = k;
    if (first === null) continue;
    const marker = first.v.excused!;
    // (Sent again and standing only in the tail: not back yet.)
    const at = boundAt(c, key);
    // The log holds it from before the marker (a later request only said "already held"): the restore did not lose it.
    if (at !== undefined && at < marker) continue;
    c.lost.set(key, { thing, first, marker, sentMs: Date.parse(first.v.row.sentAt), back: at !== undefined });
    kindAdd(r.lost, thing.kind);
    if (at !== undefined) r.back++; else kindAdd(r.notBack, thing.kind);
  }

  const idOfItem = (k: Carry): string | null => {
    const a = k.v.row.answer;
    return (a !== null && a.acks.length === k.v.row.entries.length ? a.acks[k.i]!.itemId : undefined) ?? safe(() => itemIdOf2(c.personId, (k.e as Extract<ReceiptsEntry, { type: 'item' }>).nonce));
  };
  for (const l of c.lost.values()) if (l.thing.kind === 'item' && !l.back) { const id = idOfItem(l.first); if (id !== null) c.lostItems.add(id); }
  // An item the log holds (again, or still) is not lost, whichever version of it a request carried.
  for (const id of [...c.lostItems]) if (bound(c, log.observed.get(id)).length > 0) c.lostItems.delete(id);

  const pr = r.priced;
  const all = [...c.lost.values()];
  const notBack = (kind: EntryKind) => all.filter((l) => l.thing.kind === kind && !l.back);
  pr.replays = notBack('replay').length;
  if (notBack('skips').length > 0) pr.skips = notBack('skips').length;
  if (notBack('redraft').length > 0) pr.redraft = notBack('redraft').length;
  const { state } = o;
  if (state === undefined) { pr.cannotTell += all.filter((l) => l.thing.kind === 'ruling').length + notBack('item').length + notBack('outcome').length + notBack('hold').length; return; }
  const weeks = weeksOf(c.events, c.countAt < 0 ? Infinity : c.countAt);
  const draws = new Map<number, (rulingId: string, sentMs: number) => LostDraw>();
  const drawAt = (m: number) => { let d = draws.get(m); if (d === undefined) { d = lostDrawAt(cs, c, state, weeks, m); draws.set(m, d); } return d; };
  const onItem = rulingsOn(c);
  const charge = (word: LostDraw, miss: WitnessMiss) => {
    if (word === 'drawn' || word === 'gone') { c.extraMisses.push(miss); pr.misses++; if (word === 'gone') pr.seedGone++; }
    else if (word === 'not-yet') pr.notYet++;
    else if (word === 'not-drawn') pr.notDrawn++;
    else pr.noRate++;
  };
  // The manifest the record says an item was sent under: for an item the log no longer holds.
  const manifestOf = new Map<string, string>();
  for (const thing of c.things.values()) for (const k of thing.carries) {
    if (k.e.type !== 'item') continue;
    const id = idOfItem(k);
    if (id !== null) manifestOf.set(id, k.e.manifestHash);
  }

  // Rulings: one per item, content and tuple; the first lost sending decides.
  const groups = new Map<string, Lost>();
  for (const l of all) {
    if (l.thing.kind !== 'ruling') continue;
    const e = l.first.e as RulingEntry;
    const key = `${e.itemId}\n${e.contentHash}\n${e.tupleHash}`;
    const was = groups.get(key);
    if (was === undefined || l.sentMs < was.sentMs) groups.set(key, l);
  }
  for (const l of groups.values()) {
    const e = l.first.e as RulingEntry;
    const t = typeOfDecision(e.decisionType);
    if (t === null || e.rulingId === null) { pr.cannotTell++; continue; }
    const manifestHash = log.observed.get(e.itemId)?.at(-1)?.payload['manifestHash'] ?? manifestOf.get(e.itemId);
    if (!(e.answer === 'settle' && e.edgeChecks.length === 0 && scorableBy(o, manifestHash, t.kind, t.action))) { pr.notDrawn++; continue; }
    // The same ruling in the log again, after the marker: by its item, content and tuple (its id too, when the observation is the same).
    const again = (onItem.get(e.itemId) ?? []).filter((rid) => log.rulings.get(rid)!.some((x) => x.idx > l.marker && x.payload['contentHash'] === e.contentHash && x.payload['tupleHash'] === e.tupleHash));
    const word = drawAt(l.marker)(e.rulingId, ledMs(l.first));
    const checked = again.filter((rid) => Object.hasOwn(state.silentChecks, rid));
    if (checked.length > 0) {
      // Recorded again WITH a silent check (its item survived, so it could be drawn again): scored as the log has it, and
      // not charged here as well. But the FIRST draw still decides whether it may count as a match: where the week it was
      // first sent in did not draw it (or was in no rate, or its seed cannot be had), a match on the second draw is a
      // match the restore made possible. It is not counted as one (it stays in the lower bound as a miss).
      if (word === 'not-drawn' || word === 'no-rate' || word === 'gone') for (const rid of checked) c.unvouched.add(rid);
      pr.hasCheck++;
      continue;
    }
    // The first draw decides: the log's own charge for the second recording is left out, whatever the first draw says.
    if (again.length > 0 && word !== 'no-week') { for (const rid of again) c.charged.add(rid); pr.countedOnce++; }
    charge(word, { channel: t.channel, kind: t.kind, tupleHash: e.tupleHash, reason: 'lost-in-restore' });
    if (word === 'drawn' || word === 'gone') l.charged = true;
  }

  // Items not back: only where the record holds no ruling on the item (a lost one is charged above; any other by step 7i),
  // and no later version of it.
  const ruledItems = new Set<string>();
  for (const thing of c.things.values()) if (thing.kind === 'ruling') ruledItems.add((thing.carries[0]!.e as RulingEntry).itemId);
  const versions = new Map<string, number>();
  for (const thing of c.things.values()) {
    if (thing.kind !== 'item') continue;
    const nonce = (thing.carries[0]!.e as Extract<ReceiptsEntry, { type: 'item' }>).nonce;
    const sentMs = Math.min(...thing.carries.map((k) => Date.parse(k.v.row.sentAt)));
    if (!(versions.get(nonce)! >= sentMs)) versions.set(nonce, sentMs);
  }
  for (const l of notBack('item')) {
    const e = l.first.e as Extract<ReceiptsEntry, { type: 'item' }>;
    const itemId = idOfItem(l.first);
    if (itemId !== null && ruledItems.has(itemId)) continue;
    const firstMs = Math.min(...l.thing.carries.map((k) => Date.parse(k.v.row.sentAt)));
    if (versions.get(e.nonce)! > firstMs) { pr.notDrawn++; continue; }
    const guess = itemGuess(c, l.first);
    if (guess === null) { pr.cannotTell++; continue; }
    charge(drawAt(l.marker)(guess.rid, ledMs(l.first)), { channel: guess.channel, kind: guess.kind, tupleHash: guess.tupleHash, reason: 'lost-item-in-restore' });
  }

  for (const l of notBack('outcome')) {
    const e = l.first.e as Extract<ReceiptsEntry, { type: 'outcome' }>;
    const word = outcomeWord(c, o, state, e, Math.min(...l.thing.carries.map((k) => Date.parse(k.v.row.sentAt))));
    if (word === 'no-check') pr.outcomesNoCheck++;
    else if (word === 'cannot-tell') pr.cannotTell++;
    else if (word === 'agrees') pr.outcomesAgree++;
    else { c.withheld.add(e.rulingId); pr.withheldDifferences++; }
  }

  for (const l of notBack('hold')) {
    const e = l.first.e as Extract<ReceiptsEntry, { type: 'hold' }>;
    for (const rid of onItem.get(e.itemId) ?? []) c.unvouched.add(rid);
    pr.holds++;
  }
}

/**
 * A GAP IN THE EDGE'S OWN RECORD: THE ONE STRETCH A `gap` ROW EXCUSES (design of piece 5, section 7).
 *
 * The row is the person's own word (`bantuo-edge witness gap`) that the edge's data folder was put back from a backup, so
 * its record forgot what it had sent. WHERE the forgotten stretch is, the record itself shows: the first request the edge
 * made after the put-back named the put-back record's newest receipt, while the log holds, after that receipt, things in
 * the seat's name that no row accounts for. So a SITE is a request `b` of the record that
 *   - named a receipt `a` that a row of this record holds and the log holds, and
 *   - has a receipt in the log (the site ends there), or lost its receipt to a restore of the LEDGER that is excused
 *     (the site ends at that marker), and
 *   - has, between the two, a seat event or a receipt of the record's seats that no request of a given file wrote.
 * ONE row excuses ONE site: the first request after the row that the log holds anything for, when that is a site (the
 * person said so before the edge went on, as the edge's own message tells them to); otherwise the latest site before the
 * row and after the gap row before it (they said so later). The row's own place and its `lastReceipt` are not used as
 * edges. Everything else no row accounts for is a failure, gap row or not (`SEAT_EVENT_NOT_SENT`): before piece 5d a gap
 * row held back EVERYTHING before the first receipt after it.
 *
 * WHAT THE LEDGER GAINS: nothing it did not have. It cannot write the row. What stands in the site is bound by no receipt
 * the record still holds, so nothing vouches for it, and it is priced as that (`stepUnvouched`).
 */
function gapSites(f: Ctx, c: Shared): Site[] {
  const gaps = f.gaps.filter(boundsAStretch);
  if (gaps.length === 0) return [];
  const own = new Map<string, number>();
  for (const v of f.rows) if (v.own !== null) own.set(v.own.hash, v.own.idx);
  const siteOf = (v: RowView): Site | null => {
    const lo = v.row.sentAfter === null ? undefined : own.get(v.row.sentAfter);
    if (lo === undefined) return null;
    let hi = Infinity;
    for (const w of v.writes) if (w.idx > lo) hi = Math.min(hi, w.idx);
    if (v.writes.length === 0 && v.excused !== null && v.excused > lo) hi = v.excused;
    if (!Number.isFinite(hi)) return null;
    const between = (idx: number, seatId: string) => idx > lo && idx < hi && f.seats.has(seatId);
    if (c.log.seatEvents.some((e) => between(e.idx, e.seatId) && !c.claimedEvents.has(e.idx))) return { lo, hi };
    for (const r of c.log.receipts.values()) if (between(r.idx, r.seatId) && !c.claimedReceipts.has(r.idx)) return { lo, hi };
    return null;
  };
  const sites: Site[] = [];
  let prev = 0;
  for (const g of gaps) {
    const next = f.rows.find((v) => v.row.n > g.n && (v.writes.length > 0 || v.excused !== null));
    let site = next === undefined ? null : siteOf(next);
    for (let i = f.rows.length - 1; site === null && i >= 0; i--) { const v = f.rows[i]!; if (v.row.n < g.n && v.row.n > prev) site = siteOf(v); }
    if (site !== null && !sites.some((s) => s.lo === site.lo && s.hi === site.hi)) sites.push(site);
    prev = g.n;
  }
  return sites;
}
const inSite = (f: Ctx, idx: number): boolean => f.sites.some((s) => idx > s.lo && idx < s.hi);

/**
 * Piece 6, A CUT EXPORT: WHICH ROWS OF A RECORD ARE SET ASIDE (design of piece 6, section 3). The ledger withholds what
 * stands after the cut, so the receipts the edge was given after its ANCHOR (the newest receipt of the record the cut
 * holds) are missing from the file by construction. They are not a failure: they are counted ("N receipts after the
 * cut"), and what their requests carried is in neither count of step 7i (`afterHead`, as the tail of a log exported too
 * early). By the design's rows:
 *   A, B  a receipt the edge was given after the anchor (`judgeReceipts`: `aside`): set aside;
 *   C     a request the export holds nothing for that named the receipt of a row already set aside: set aside;
 *   D     a request with no receipt that named the ANCHOR's receipt or an older one: NOT set aside. What it carried is
 *         judged by step 7i (`SENT_WAITING`, `SENT_NOT_TAKEN`): it is the only trace of a ledger that stopped taking
 *         things at the cut;
 *   B', E a receipt the edge had before the anchor, or placed at or below it: judged as in a whole export (`judgeReceipts`).
 *
 * THE GUARD (`goesOn`, kept from the whole export's rule). If the export holds, AFTER the anchor, a receipt in the name
 * of one of the record's seats that no request of any given file made, something was written in the seat's name where
 * the record's own requests should stand. Then rows A to C are set aside only when the record holds the person's own
 * `gap` row, after the anchor's row, that no stretch has used yet (an edge put back from a backup: `WITNESS_GAP`, the
 * stretch is judged when a later export shows the first request after it). Without that row every row A and B FAILS
 * (`RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`): otherwise a ledger could write the stretch between the anchor
 * and the cut again and have the edge's real receipts read as "after the cut".
 * WHAT SLIPS THE GUARD, AND WHY THAT IS SAFE: a stretch written again after the anchor that holds no receipt in the
 * record's seats (the person's answers, the ledger's own events, a week's turn). It is harmless only because everything
 * after the anchor is the tail (in no count, deciding no charge: `inTail`, `boundAt`), and because the cut's age is never
 * read from anything after the anchor that the ledger wrote (`cutAgeOf` reads the record's own times only).
 *
 * A RESTORE NEAR THE CUT. A marker that stands after the anchor "stands at" every row A (nothing of the record is in the
 * file after it). In a whole export that is the restore the edge has not met yet, a failure with its remedy. In a cut
 * file the request that met the restored ledger may itself be after the cut: when the record holds, among the rows set
 * aside, an answer in which the ledger said it was restored (`restoredSince`, `unknownAfter`), it is not a failure and
 * NOTHING IS PRICED until an export shows that receipt (`WitnessRestore.beyondCut`, on the `LOG_RESTORED` line). With
 * no such answer it fails as in a whole export (`RECEIPT_AFTER_HEAD [restore-not-yet-met]`).
 */
function resolveAside(f: Ctx, c: Shared): void {
  if (!c.cutFile || f.anchor === null) return;
  const anchor = f.anchor;
  if (f.aside.size > 0) {
    const at = anchor.own!.idx;
    let goesOn = false;
    for (const r of c.log.receipts.values()) if (r.idx > at && f.seats.has(r.seatId) && !c.claimedReceipts.has(r.idx)) { goesOn = true; break; }
    const gaps = f.gaps.filter(boundsAStretch);
    const gapUnused = gaps.length > f.sites.length && gaps.some((g) => g.n > anchor.row.n);
    if (goesOn && !gapUnused) {
      for (const v of f.aside) fail(f, 'RECEIPT_NOT_IN_LOG', { row: v.row.n, why: 'written-again-before-the-cut' });
      return;
    }
    if (goesOn) f.gapHeldAside = true;
    const metBeyond = [...f.aside].some((v) => v.row.answer!.restoredSince === true || v.row.answer!.unknownAfter === true);
    for (const v of f.aside) {
      const marker = f.asideAt.get(v);
      f.afterHead.add(v);
      if (marker !== undefined && !metBeyond) { fail(f, 'RECEIPT_AFTER_HEAD', { row: v.row.n, seq: c.events[marker]!.seq, why: 'restore-not-yet-met' }); continue; }
      f.setAside.add(v);
      if (marker !== undefined) f.beyondCut++;
    }
  }
  // Row C: a request the export holds nothing for, that named the receipt of a row already set aside (and so on).
  for (let moved = f.afterHead.size > 0; moved;) {
    moved = false;
    for (const v of f.rows) {
      if (f.afterHead.has(v) || v.writes.length > 0 || v.row.sentAfter === null) continue;
      const namedRow = f.heldBy.get(v.row.sentAfter);
      if (namedRow !== undefined && f.afterHead.has(namedRow)) { f.afterHead.add(v); moved = true; }
    }
  }
}

const wholeDays = (ms: number): number => Math.max(0, Math.floor(ms / DAY_MS));

/**
 * Piece 6, HOW OLD A CUT IS, read from the receipts files alone (design of piece 6, section 4; `cut.ts` says the rule).
 * Every reading is the EDGE'S OWN CLOCK: the file's `exportedAt`, a row's `sentAt`, an answer's `at`. Nothing here reads
 * `cut.at`, the export's `exportedAt`, or the time of any event: the ledger writes all three.
 *   fresh by        `exportedAt` less the anchor row's FIRST SENDING (`sentAt`), never when the edge had the answer: the
 *                   ledger decides when an answer arrives, and a hello that landed on day 0 and was answered on day 50
 *                   with its day-0 receipt would otherwise read as a 0-day-old cut;
 *   held for        `exportedAt` less the earliest `answer.at` of a row set aside WITH a receipt. The edge cannot have
 *                   held a receipt before it had the answer, so this is a true lower bound, which is what a FAIL needs;
 *   unanswered for  `exportedAt` less the `sentAt` of the oldest request after the anchor's row that has NO answer. (A
 *                   request left open and answered on a later sending is answered: it is not here, and if its answer
 *                   carried a receipt it counts as held from that answer.)
 * `base`: the files that were not used (damaged, or beginning after the cut). `held`: the row of the earliest held receipt
 * of the file that decided a `held-back` or `too-old` stage.
 */
function cutAgeOf(cs: readonly Ctx[], base: readonly CutFileAge[], longestDueDays: number, baseHeld: ReadonlyArray<{ no: number; ms: number; row: number }> = []): { age: CutAge; held: { no: number; row: number } | null } {
  const failDays = CUT_FRESH_DAYS + longestDueDays;
  const files: CutFileAge[] = [...base];
  const heldMs = new Map<Ctx, { ms: number; row: number }>();
  const report = new Map<Ctx, CutFileAge>();
  for (const f of cs) {
    const a = f.anchor;
    const written = f.file.exportedAt === undefined ? NaN : Date.parse(f.file.exportedAt);
    const r: CutFileAge = { file: f.no, state: 'used', receiptsAfterCut: f.setAside.size, ...(f.retired ? { retired: true as const } : {}) };
    const set = (k: 'writtenAt' | 'anchorSentAt' | 'anchorHadAt' | 'heldSince' | 'unansweredSince' | 'newestAnswerAt' | 'newestReceiptAt', ms: number) => { const iso = isoOf(ms); if (iso !== undefined) r[k] = iso; };
    if (a !== null) { r.anchorSeq = a.own!.seq; set('anchorSentAt', Date.parse(a.row.sentAt)); set('anchorHadAt', Date.parse(a.row.answer!.at)); }
    if (f.gaps.some((g) => a === null || g.n > a.row.n)) r.gapAfterAnchor = true;
    if (Number.isFinite(written)) {
      set('writtenAt', written);
      if (a !== null) { const ms = written - Date.parse(a.row.sentAt); if (Number.isFinite(ms)) { r.freshByDays = wholeDays(ms); r.fresh = ms <= CUT_FRESH_DAYS * DAY_MS; } }
    }
    let held: { at: number; row: number } | null = null;
    for (const v of f.setAside) { const at = Date.parse(v.row.answer!.at); if (Number.isFinite(at) && (held === null || at < held.at)) held = { at, row: v.row.n }; }
    if (held !== null) {
      set('heldSince', held.at);
      if (Number.isFinite(written)) { r.heldDays = wholeDays(written - held.at); heldMs.set(f, { ms: written - held.at, row: held.row }); }
    }
    let open = Infinity;
    let newestReceipt = -Infinity;
    let newestBare = -Infinity;
    for (const v of f.rows) {
      if (v.row.answer === null) { if (a === null || v.row.n > a.row.n) open = Math.min(open, Date.parse(v.row.sentAt)); }
      // An answer FROM THE LEDGER (a row the edge closed itself has no status). One with a receipt binds the log; one without (a refusal, an error) binds nothing.
      else if (v.row.answer.receipt !== null) newestReceipt = Math.max(newestReceipt, Date.parse(v.row.answer.at));
      else if (v.row.answer.status !== null) newestBare = Math.max(newestBare, Date.parse(v.row.answer.at));
    }
    if (Number.isFinite(open)) { set('unansweredSince', open); if (Number.isFinite(written)) r.unansweredDays = wholeDays(written - open); }
    if (Number.isFinite(newestReceipt)) set('newestReceiptAt', newestReceipt);
    if (Number.isFinite(newestBare) && newestBare > newestReceipt) set('newestAnswerAt', newestBare);
    files.push(r);
    report.set(f, r);
  }
  files.sort((x, y) => x.file - y.file);
  const of = (stage: CutAge['stage'], more: Partial<CutAge> = {}): CutAge => ({ stage, freshDays: CUT_FRESH_DAYS, failDays, longestDueDays, files, ...more });
  // THE WORST EVIDENCE OF ANY FILE IS LOOKED AT FIRST (fix round 2): a receipt the edge was given, missing from the cut
  // for that long. A file that proves the cut fresh settles only that nothing is known to be OLD: it never hides what
  // another file holds. (Before, a fresh file returned here, and adding an honest install's file turned another
  // install's FAIL into a PARTIAL for good.)
  // (A record that begins after the cut gives this reading too, from the first receipt it holds: `baseHeld`. So "wait for an
  // export that reaches this record" is counted, and cannot last for ever.)
  let worst: { no: number; ms: number; row: number } | null = null;
  for (const [f, h] of heldMs) if (worst === null || h.ms > worst.ms) worst = { no: f.no, ...h };
  for (const h of baseHeld) if (worst === null || h.ms > worst.ms) worst = h;
  if (worst !== null && worst.ms > failDays * DAY_MS) return { age: of('too-old', { decidedBy: worst.no }), held: { no: worst.no, row: worst.row } };
  if (worst !== null && worst.ms > CUT_FRESH_DAYS * DAY_MS) return { age: of('held-back', { decidedBy: worst.no }), held: { no: worst.no, row: worst.row } };
  // No file holds a receipt the cut has lacked that long: any file that proves the cut fresh settles it.
  if (cs.some((f) => report.get(f)!.fresh === true)) return { age: of('fresh'), held: null };
  // No evidence either way: never a pass, never a failure. The words follow what the record that says most shows.
  const used = cs.map((f) => report.get(f)!);
  if (used.length === 0) { const after = base.find((b) => b.state === 'after-the-cut'); return { age: of('not-bounded', { why: after !== undefined ? 'record-after-the-cut' : 'no-usable-file', ...((after ?? base[0]) !== undefined ? { decidedBy: (after ?? base[0])!.file } : {}) }), held: null }; }
  const unanswered = used.filter((r) => r.unansweredSince !== undefined && r.writtenAt !== undefined).sort((x, y) => (y.unansweredDays ?? 0) - (x.unansweredDays ?? 0))[0];
  if (unanswered !== undefined) return { age: of('not-bounded', { why: 'unanswered', decidedBy: unanswered.file }), held: null };
  const idle = used.filter((r) => r.writtenAt !== undefined).sort((x, y) => (x.freshByDays ?? Infinity) - (y.freshByDays ?? Infinity))[0];
  if (idle !== undefined) return { age: of('not-bounded', { why: 'idle', decidedBy: idle.file }), held: null };
  return { age: of('not-bounded', { why: 'no-exported-at', decidedBy: used[0]!.file }), held: null };
}

/**
 * 7i: WHAT THE EDGE SENT AND THE LOG HOLDS NOWHERE. Each thing once, however many requests carried it:
 *   - sent after the log ends (every request that carried it is in the missing tail of a stale export): in no count;
 *   - RIGHTLY REFUSED: one of its requests was refused with a code worked out again from the log (`rightlyRefused`);
 *   - WAITING (`SENT_WAITING`, curable): no receipt of the record that carried it stands in the log for a request sent more
 *     than 24 hours, by the edge's clock, after the thing was first sent. An unreachable ledger, a "too early" answer and
 *     an export made before the last sweep all end here;
 *   - NOT TAKEN (`SENT_NOT_TAKEN`): there is such a receipt. The ledger went on answering this edge for a day and still
 *     does not hold the thing. Not final: a later sweep that gets it recorded takes the finding and the charge away.
 * What is not taken is PRICED (`priceNotTaken`). The 24 hours and the week are read from the record's own times.
 */
function stepUnrecorded(c: Shared, o: PricingInput): void {
  const r = c.sentReport;
  const notTaken: Array<{ thing: Thing; firstMs: number; led: number }> = [];
  for (const [key, thing] of c.things) {
    // What a restore lost is the restore's to count (`stepRestore`): the ledger had said it held it, and it is charged there.
    if (c.lost.has(key)) continue;
    // Held where a receipt binds it: not here. Held ONLY in the tail (piece 5e): read as not held yet, and counted (`inTail`).
    if (c.held.has(key)) { if (boundAt(c, key) !== undefined) continue; r.onlyInTail = (r.onlyInTail ?? 0) + 1; }
    if (thing.carries.every((k) => k.c.afterHead.has(k.v))) { r.afterLogEnd++; continue; }
    kindAdd(c.counts.unrecorded, thing.kind);
    if (thing.carries.some((k) => rightlyRefused(c, o, k))) { r.rightlyRefused++; continue; }
    const firstMs = Math.min(...thing.carries.map((k) => Date.parse(k.v.row.sentAt)));
    // "This edge": a file that carried the thing. Its record holds a receipt, in the log, of a request sent more than a day later.
    const answeredLater = thing.carries.some((k) => k.c.rows.some((v) => v.writes.length > 0 && Date.parse(v.row.sentAt) > firstMs + SENT_NOT_TAKEN_AFTER_MS));
    if (!answeredLater) { r.waiting++; continue; }
    r.notTaken++;
    kindAdd(r.notTakenByKind, thing.kind);
    notTaken.push({ thing, firstMs, led: Math.min(...thing.carries.map(ledMs)) });
  }
  if (r.waiting > 0) note(c, 'SENT_WAITING', r.waiting);
  if (r.notTaken > 0) note(c, 'SENT_NOT_TAKEN', r.notTaken);
  priceNotTaken(c, o, notTaken);
}

const typeOfDecision = (decisionType: string) => { try { return parseDecisionType(decisionType); } catch { return null; } };
/** Whether an outcome of the kind could score the action, by the item's manifest; unknown without it: it could. */
const scorableBy = (o: PricingInput, manifestHash: unknown, kind: string, action: string): boolean => {
  const m = typeof manifestHash === 'string' ? o.manifests?.get(manifestHash) : undefined;
  return m === undefined || kindOutcomeSpec(m, kind).some((x) => canScore(x, action));
};

/**
 * AN ITEM THE LOG DOES NOT HOLD, PLACED: the id of the ruling its next observation would have had, under the tuple the
 * record's nearest ruling of that kind used (by row number, in the same file), and the kind the entry says in the clear.
 * Null: it cannot be placed (no kind on the entry, no ruling of that kind in the record, no id).
 */
function itemGuess(c: Shared, k: Carry): { rid: string; channel: string; kind: string; tupleHash: string } | null {
  const e = k.e as Extract<ReceiptsEntry, { type: 'item' }>;
  const itemId = safe(() => itemIdOf2(c.personId, e.nonce));
  if (itemId === null || e.channel === undefined || e.kind === undefined) return null;
  let near: { tupleHash: string; far: number } | null = null;
  for (const v of k.c.rows) for (const x of v.row.entries) {
    if (x.type !== 'ruling') continue;
    const t = typeOfDecision(x.decisionType);
    const far = Math.abs(v.row.n - k.v.row.n);
    if (t !== null && t.channel === e.channel && t.kind === e.kind && (near === null || far < near.far)) near = { tupleHash: x.tupleHash, far };
  }
  if (near === null) return null;
  const { tupleHash } = near;
  const observation = bound(c, c.log.observed.get(itemId)).length + 1;
  const rid = safe(() => rulingIdOf(itemId as never, observation, e.contentHash as never, tupleHash as never));
  return rid === null ? null : { rid, channel: e.channel, kind: e.kind, tupleHash };
}

/**
 * AN OUTCOME THE EDGE SENT AND THE LOG DOES NOT HOLD, against the silent check of its ruling (the founder, 12/8, option B):
 *   `no-check`     the ruling has no silent check, or the check would have been left out anyway, on facts the ledger does
 *                  not write alone: a void with a vouched change behind it; a hold raised after the draw by a vouched
 *                  event; 30 days by the edge's own clock where the record has the ruling's time;
 *   `cannot-tell`  no manifest says what the outcome scores;
 *   `agrees`       it agrees with the ruling's action: no credit, the check stays as the log has it;
 *   `differs`      it differs: the check is a miss (the caller puts the ruling in `withheldDifferences`).
 */
function outcomeWord(c: Shared, o: PricingInput, state: FoldState, e: Extract<ReceiptsEntry, { type: 'outcome' }>, firstMs: number): 'no-check' | 'cannot-tell' | 'agrees' | 'differs' {
  const k = Object.hasOwn(state.silentChecks, e.rulingId) ? state.silentChecks[e.rulingId] : undefined;
  const ruling = Object.hasOwn(state.rulings, e.rulingId) ? state.rulings[e.rulingId] : undefined;
  const item = ruling === undefined ? undefined : state.items[ruling.itemId];
  if (k === undefined || ruling === undefined || item === undefined) return 'no-check';
  const declared = o.manifests?.get(item.manifestHash);
  const spec = declared === undefined ? undefined : kindOutcomeSpec(declared, item.kind).find((x) => x.outcome === e.outcome);
  if (spec === undefined) return 'cannot-tell';
  const result = silentResult(actionOf(ruling.decisionType), { outcome: e.outcome, basis: e.basis, actions: spec.actions });
  if (result === 'match') return 'agrees';
  if (result === 'open') return 'cannot-tell';
  const heldSince = bound(c, c.log.holds.get(ruling.itemId)).some((x) => x.seq > k.drawnSeq && vouchedEvent(c, x));
  const answered = rulingAnsweredMs(c, e.rulingId);
  // (A void or a hold written in the tail shields nothing: it could have been written once the outcome was in hand.)
  const leftOutAnyway = vouchedVoid(c, e.rulingId, c.countAt < 0 ? Infinity : c.countAt + 1) || heldSince || firstMs >= (answered ?? Date.parse(k.drawnAt)) + NOT_OBSERVED_MS;
  return leftOutAnyway ? 'no-check' : 'differs';
}

/** The ids of the rulings the log holds on an item. */
function rulingsOn(c: Shared): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [rid, list] of c.log.rulings) for (const ev of list) { const itemId = str(ev.payload['itemId']); if (itemId !== null) push(out, itemId, rid); }
  return out;
}

/**
 * THE CHARGE for what was not taken (design of piece 5, section 1), and for a ruling recorded in a later week than it was
 * first sent in. Nothing here fails a log: each is a count handed to core's `measures`.
 *   a ruling that settles, with no failed edge check, on an item the log does not show held or already ruled for that
 *       observation, that an outcome could have scored: redrawn with the seed of the week it was first sent in. Drawn: ONE
 *       MISS in the rate of its kind (its decision type's own) and tuple.
 *   an item (its entry says its kind): the ruling id of its next observation under the tuple the record's nearest ruling
 *       of that kind used is redrawn the same way. A ruling on an item that was itself not taken is not charged again.
 *   an outcome on a ruling with a silent check: when it DIFFERS from the ruling's action (core's `silentResult`, with the
 *       manifest's actions for the outcome) the check is a miss (the founder, 12/8, option B), unless the log shows the
 *       check would have been left out anyway (the ruling voided, the item held since the draw, or first sent 30 days or
 *       more after the draw). When it AGREES: no credit; the check stays as the log has it.
 *   a hold: a match on a silent check of any ruling on its item is not counted as a match.
 *   a replay report: no rate changes.
 * DRAW DODGED: a ruling the log DOES hold, recorded in a later week than the one it was first sent in (within the slack
 * of a turn: than either), drawn by that week's seed (either's), with no silent check: one miss, and the fold's own
 * charge for it (if any) is skipped so it counts once.
 */
function priceNotTaken(c: Shared, o: PricingInput, notTaken: ReadonlyArray<{ thing: Thing; firstMs: number; led: number }>): void {
  const { state } = o;
  const pr = c.sentReport.priced;
  const of = (k: EntryKind) => notTaken.filter((x) => x.thing.kind === k);
  pr.replays += of('replay').length;
  if (of('skips').length > 0) pr.skips = (pr.skips ?? 0) + of('skips').length;
  if (of('redraft').length > 0) pr.redraft = (pr.redraft ?? 0) + of('redraft').length;
  if (state === undefined) { pr.cannotTell += notTaken.length - of('replay').length - of('skips').length - of('redraft').length; return; }
  const weeks = weeksOf(c.events, c.countAt < 0 ? Infinity : c.countAt);
  const onItem = rulingsOn(c);
  const charge = (word: Redrawn, miss: WitnessMiss): boolean => { if (word === 'drawn') { c.extraMisses.push(miss); pr.misses++; } else if (word === 'not-yet') pr.notYet++; else pr.notDrawn++; return word === 'drawn'; };
  const typeOf = typeOfDecision;
  /** Rulings charged here, each once (by ruling id). */
  const said = new Set<string>();
  const scorable = (manifestHash: unknown, kind: string, action: string) => scorableBy(o, manifestHash, kind, action);

  // Items first: a ruling on an item that was not taken is the same loss, charged once.
  const itemsNotTaken = new Set<string>();
  for (const { thing, led } of of('item')) {
    const k = thing.carries[0]!;
    const e = k.e as Extract<ReceiptsEntry, { type: 'item' }>;
    const itemId = safe(() => itemIdOf2(c.personId, e.nonce));
    if (itemId !== null) itemsNotTaken.add(itemId);
    const guess = itemGuess(c, k);
    if (guess === null) { pr.cannotTell++; continue; }
    charge(redraw(weeks, state, guess.rid, led, WEEK_TURN_SLACK_MS, 'miss'), { channel: guess.channel, kind: guess.kind, tupleHash: guess.tupleHash, reason: 'item-not-taken' });
  }

  // (Read as far as a receipt binds the log: a hold or a ruling written in the tail takes no charge away.)
  const drawable = (e: RulingEntry, t: NonNullable<ReturnType<typeof typeOf>>) => e.answer === 'settle' && e.edgeChecks.length === 0 && bound(c, c.log.holds.get(e.itemId)).length === 0
    && scorable(bound(c, c.log.observed.get(e.itemId)).at(-1)?.payload['manifestHash'], t.kind, t.action);
  for (const { thing, led } of of('ruling')) {
    const e = thing.carries[0]!.e as RulingEntry;
    if (itemsNotTaken.has(e.itemId)) continue;
    const t = typeOf(e.decisionType);
    if (t === null || e.rulingId === null) { pr.cannotTell++; continue; }
    // In view: the log already holds a ruling on that observation of the item.
    const inView = (onItem.get(e.itemId) ?? []).some((rid) => bound(c, c.log.rulings.get(rid)).some((x) => x.payload['observation'] === e.observation));
    if (!drawable(e, t) || inView) { pr.notDrawn++; continue; }
    if (charge(redraw(weeks, state, e.rulingId, led, WEEK_TURN_SLACK_MS, 'miss'), { channel: t.channel, kind: t.kind, tupleHash: e.tupleHash, reason: 'ruling-not-taken' })) said.add(e.rulingId);
  }

  for (const { thing, firstMs } of of('outcome')) {
    const e = thing.carries[0]!.e as Extract<ReceiptsEntry, { type: 'outcome' }>;
    const word = outcomeWord(c, o, state, e, firstMs);
    if (word === 'no-check') pr.outcomesNoCheck++;
    else if (word === 'cannot-tell') pr.cannotTell++;
    else if (word === 'agrees') pr.outcomesAgree++;
    else { c.withheld.add(e.rulingId); pr.withheldDifferences++; }
  }

  for (const { thing } of of('hold')) {
    const e = thing.carries[0]!.e as Extract<ReceiptsEntry, { type: 'hold' }>;
    for (const rid of onItem.get(e.itemId) ?? []) c.unvouched.add(rid);
    pr.holds++;
  }

  // Draw dodged: recorded, in a later week than it was first sent in.
  for (const { key, ev, e } of c.ruledPairs) {
    const thing = c.things.get(key);
    const rid = str(ev.payload['rulingId']);
    const t = typeOf(e.decisionType);
    // (A ruling recorded only in the tail is not recorded yet: nothing is read off where it stands until a receipt binds it.)
    if (thing === undefined || rid === null || t === null || said.has(rid) || inTail(c, ev.idx)) continue;
    // Piece 5e, THE MIRROR: the log holds a silent check for it. Then nothing is charged; but if it was held across a
    // turn and no seed of the week(s) it was first sent in draws it, a match on that check is not counted (below).
    const hasCheck = Object.hasOwn(state.silentChecks, rid);
    // A ruling a restore lost and the edge sent again is the restore's to charge (`stepRestore`), once, by its first draw:
    // when the restore counted it, or when the lost sending WAS its first. One the ledger had not taken in an EARLIER week,
    // recorded only in the stretch the restore then lost, is still a dodge of that earlier week's draw.
    const lost = c.lost.get(key);
    if (lost !== undefined && (lost.charged === true || lost.sentMs <= Math.min(...thing.carries.map((k) => Date.parse(k.v.row.sentAt))))) continue;
    const firstMs = Math.min(...thing.carries.map((k) => Date.parse(k.v.row.sentAt)));
    // NOT A DODGE when the first sending was answered at once: the ledger took it when it came, and which week that was is
    // then the ledger's clock against the edge's (an edge 20 minutes slow that sweeps just after the turn), not a delay.
    // A dodge needs a sending the ledger did not take at the time: no receipt of its own in the log, taken only when it
    // was sent again, or answered later than the slack.
    const first = thing.carries.find((k) => Date.parse(k.v.row.sentAt) === firstMs)!;
    const a = first.v.row.answer;
    // ... AND the ruling's event must stand in that first request's own window: a first sending answered at once with a
    // receipt and no word for the ruling (`none`, or a refusal nobody can work out), recorded only when it went again
    // after the week turned, is exactly the dodge.
    if (first.v.own !== null && a !== null && a.resent !== true && Date.parse(a.at) - firstMs <= WEEK_TURN_SLACK_MS && wroteIt(c, first.v, ev)) continue;
    // Nor when it would not have been drawn where it stands: in view (an open card on its item, or an earlier ruling on
    // the observation) or on a held item, by the fold's own rule at the ruling's sequence (the walk's `notBlind`).
    if (o.notBlind?.has(rid) === true) continue;
    const recordedIn = weeks.find((w) => w.openedIdx < ev.idx && ev.idx < w.closedIdx);
    // The week it was first sent in, by the edge's clock: within the slack of a turn, either week. Every such week must be
    // EARLIER than the one it stands in: a sending the edge's clock may put in the week it was recorded in dodged nothing.
    // (From a Monday on a sending may be the next week's too, whatever the log's own turn says: `weeksOf`.)
    const led = ledMs(first);
    const sentIn = weeksAt(weeks, led, WEEK_TURN_SLACK_MS);
    if (recordedIn === undefined || sentIn.length === 0 || !sentIn.every((w) => w.epoch < recordedIn.epoch)) continue;
    if (!(e.answer === 'settle' && e.edgeChecks.length === 0 && scorable(c.log.observed.get(e.itemId)?.at(-1)?.payload['manifestHash'], t.kind, t.action))) continue;
    if (before(c.log.holds.get(e.itemId), ev.idx).length > 0) continue;
    const word = redraw(sentIn, state, rid, led, WEEK_TURN_SLACK_MS);
    // SELECTED INTO THE SAMPLE BEHIND A HELD ANSWER (piece 5e; carried from the reviews of 5d, where it was run: 4 matched
    // became 7, nothing charged). The ledger knows both weeks' seeds and has the ruling in hand. A ruling the first week's
    // seed does NOT draw and the next week's does, on something the ledger expects to match, is worth holding until the
    // week has turned: it enters the sample as a match it would never have been. So a silent check on a ruling that was
    // not taken when first sent, and that no seed of the week(s) it was first sent in draws, is not counted as a MATCH
    // (it stays drawn: a miss in the lower bound; a miss stays a miss). What the restore's rule does for a ruling recorded
    // again with a check. An honest outage across a Monday pays this too: the README states the price.
    if (hasCheck) { if (word !== 'drawn' && !c.unvouched.has(rid)) { c.unvouched.add(rid); pr.selectedLater = (pr.selectedLater ?? 0) + 1; } continue; }
    if (word !== 'drawn') continue;
    said.add(rid);
    c.extraMisses.push({ channel: t.channel, kind: t.kind, tupleHash: e.tupleHash, reason: 'draw-dodged' });
    c.charged.add(rid);
    pr.drawDodged++;
    note(c, 'DRAW_DODGED', 1, { seq: ev.seq });
  }

  // DRAW DODGED, THE ITEM (piece 5d). A ruling's id is made from its item's id, the observation's number, the content hash
  // and the tuple, and the item post alone gives a ledger all four (the tuple is the one the edge's other rulings use). So
  // a ledger can hold the ITEM across a week's turn (answer nothing for it, or not answer at all) and the ruling is then
  // first sent in a week whose seed does not draw it; the rule above reads rulings only. The same rule, one step earlier:
  //   - ANY observation of the item (piece 5e; pieces 5d read first observations only, since a later version may have
  //     been in view when it was sent and the record cannot say). A changed item held across a turn is the same dodge.
  //     "In view" is read where the ruling STANDS (the walk's `notBlind`), as the rule for rulings reads it: an open card
  //     can only keep a ruling OUT of the sample in both weeks, so a ledger gains nothing by it here. The honest price:
  //     an item that changed while its card was open, sent while only the edge's route was away across a Monday, whose
  //     card the person closed meanwhile, is charged when the first week's seed draws its ruling (the README says so);
  //   - NOT TAKEN AT ONCE, as above: not "answered within the slack by its own receipt, not sent again, and the item's
  //     event in that first request's own window". An edge with a slow clock that was answered at once dodged nothing;
  //   - every week the first sending may be in (the log's clock; from a Monday on, the next week too) is EARLIER than the
  //     week the observation stands in. A request that landed and whose answer was lost stands in the week it was sent in;
  //   - a ruling of the record on that observation that settles, with no failed edge check, that an outcome could score,
  //     with no silent check, not in view where it stands, not behind a hold a file vouches for, not charged already;
  //   - which a seed of those earlier weeks draws: ONE miss for the item, and the log's own charge for that ruling is left out.
  const evAt = new Map<number, SeatEvent>(c.log.seatEvents.map((x) => [x.idx, x]));
  const rulingsOfRecord = new Map<string, RulingEntry[]>();
  for (const thing of c.things.values()) if (thing.kind === 'ruling') { const e = thing.carries[0]!.e as RulingEntry; push(rulingsOfRecord, `${e.itemId}\n${e.contentHash}`, e); }
  for (const [key, thing] of c.things) {
    // (An item a restore lost and the edge sent again is the restore's to count.)
    if (thing.kind !== 'item' || c.lost.has(key)) continue;
    const at = boundAt(c, key);
    const ev = at === undefined ? undefined : evAt.get(at);
    const itemId = ev === undefined || ev.type !== 'item.observed' ? null : str(ev.payload['itemId']);
    if (ev === undefined || itemId === null) continue;
    // Which observation of the item it is (from 1): a ruling's id is made from it.
    const obsNo = (c.log.observed.get(itemId) ?? []).indexOf(ev) + 1;
    if (obsNo < 1) continue;
    const firstMs = Math.min(...thing.carries.map((k) => Date.parse(k.v.row.sentAt)));
    const first = thing.carries.find((k) => Date.parse(k.v.row.sentAt) === firstMs)!;
    const a = first.v.row.answer;
    if (first.v.own !== null && a !== null && a.resent !== true && Date.parse(a.at) - firstMs <= WEEK_TURN_SLACK_MS && wroteIt(c, first.v, ev)) continue;
    const standsIn = weeks.find((w) => w.openedIdx < ev.idx && ev.idx < w.closedIdx);
    const led = ledMs(first);
    const sentIn = weeksAt(weeks, led, WEEK_TURN_SLACK_MS);
    if (standsIn === undefined || sentIn.length === 0 || !sentIn.every((w) => w.epoch < standsIn.epoch)) continue;
    for (const e of rulingsOfRecord.get(`${itemId}\n${String(ev.payload['contentHash'])}`) ?? []) {
      if (e.observation !== null && e.observation !== obsNo) continue;
      const t = typeOf(e.decisionType);
      const rid = e.rulingId ?? safe(() => rulingIdOf(itemId as never, obsNo, e.contentHash as never, e.tupleHash as never));
      if (t === null || rid === null || said.has(rid) || c.charged.has(rid) || o.notBlind?.has(rid) === true) continue;
      if (!(e.answer === 'settle' && e.edgeChecks.length === 0 && scorable(ev.payload['manifestHash'], t.kind, t.action))) continue;
      const recorded = c.log.rulings.get(rid)?.[0];
      if (before(c.log.holds.get(itemId), recorded?.idx ?? Infinity).some((x) => vouchedEvent(c, x))) continue;
      const word = redraw(sentIn, state, rid, led, WEEK_TURN_SLACK_MS);
      // The mirror, one step earlier (see the rule for rulings above): the item was held across the turn, and its ruling
      // has a silent check that no seed of the week(s) the item was first sent in draws: a match on it is not counted.
      if (Object.hasOwn(state.silentChecks, rid)) { if (word !== 'drawn' && !c.unvouched.has(rid)) { c.unvouched.add(rid); pr.selectedLater = (pr.selectedLater ?? 0) + 1; } continue; }
      if (word !== 'drawn') continue;
      said.add(rid);
      c.extraMisses.push({ channel: t.channel, kind: t.kind, tupleHash: e.tupleHash, reason: 'draw-dodged' });
      c.charged.add(rid);
      pr.itemsDodged = (pr.itemsDodged ?? 0) + 1;
      note(c, 'DRAW_DODGED', 1, { seq: ev.seq });
      break;
    }
  }
}

/**
 * THE PRICE OF WHAT NO FILE VOUCHES FOR (design of piece 5, section 4). A match on a silent check is not counted as a match
 * (it stays in the lower bound as a miss) when the check RESTS ON an event that stands, from the log's first receipt on,
 * in the name of a seat no given file knows or before the record of the files that name its seat, and that no file sent:
 *   - the ruling itself was written by such an event;
 *   - AN OBSERVATION OF THE ITEM is such an event: its first (the item's id, which decides the draw, was fixed by
 *     something no file vouches for: the made-up seat's own items, and an id the edge adopted from one), or a later one
 *     (the "change" that makes the edge's ruling stale or voids it);
 *   - a hold on the item was raised by such an event.
 * With `--all-installs` in force such an event of an unknown seat FAILS from point F on as well. The tail (after the
 * newest receipt any file holds) is not priced: it is in no count at all (`TAIL_NOT_COUNTED`).
 *
 *   - AN OUTCOME of the ruling was recorded by such an event (piece 5e; in a declared gap since piece 5d): what the check
 *     was scored on is then something no file vouches for.
 *
 * A GAP THE RECORD DECLARES (piece 5d) is priced the same way: what stands in the one stretch a `gap` row excuses is in
 * `unwitnessed` too (`stepSeatEvents`). So is what stands in a seat's name after the newest receipt of the files that name
 * it and before the newest receipt another file holds (piece 5e, `RECORD_ENDS_EARLY`).
 */
function stepUnvouched(c: Shared): void {
  if (c.unwitnessed.size === 0) return;
  // (The copy guard's outcome rule: an outcome in a gap scores nothing by itself. Where a receipts file sent an outcome after
  // the stretch, that one scored the check (`stepGapOutcomes`), so the one in the stretch is nothing the check rests on.)
  for (const [rid, list] of c.log.outcomes) if (list.some((ev) => c.unwitnessed.has(ev.idx) && !(c.gapScored.has(rid) && c.inGap.has(ev.idx)))) c.unvouched.add(rid);
  const onItem = rulingsOn(c);
  for (const [rid, list] of c.log.rulings) if (list.some((ev) => c.unwitnessed.has(ev.idx))) c.unvouched.add(rid);
  // Any observation of the item, not only its first: a later one in a made-up seat's name is what makes the edge's ruling
  // `STALE_CONTENT` or voids it, so a check on that item rests on it as much as on the one that fixed its id.
  // (Fix round 1: a check the outcome rule re-scored ignores a hold or a change of its item in a stretch, as it was scored.)
  const rests = (rid: string, ev: SeatEvent) => c.unwitnessed.has(ev.idx) && !(c.gapScored.has(rid) && c.inGap.has(ev.idx));
  for (const [itemId, list] of c.log.observed) for (const rid of onItem.get(itemId) ?? []) if (list.some((ev) => rests(rid, ev))) c.unvouched.add(rid);
  for (const [itemId, list] of c.log.holds) for (const rid of onItem.get(itemId) ?? []) if (list.some((ev) => rests(rid, ev))) c.unvouched.add(rid);
}

/**
 * STEP 7h, RULE 1 (design of piece 5, section 6): THE EDGE'S CLOCK AGAINST THE LOG'S TIMES. Run before anything is placed
 * in a week. Nothing here fails a log: a laptop's clock can be wrong, and can jump.
 *
 * For each request of a file that was answered with a receipt the log holds, the time the log gives that receipt lies in
 * the request's own window (when the edge sent it, to when it had the answer), give or take what the two clocks differ by.
 * THE STEADY DIFFERENCE of a file is the median, over its requests, of (the receipt's time minus the middle of the
 * window); requests answered within the slack and not sent again decide it, when there are any. A steady difference is
 * what a clock set wrong, or to the wrong time zone, gives. Above the slack it is taken out (`Ctx.adjMs`) wherever a time
 * of that edge is read against a week of the log; up to an hour it is a note, above an hour PARTIAL (`CLOCKS_DIFFER`,
 * curable). A request whose receipt lies more than the slack OUTSIDE its window, with that difference taken out, is
 * counted (`TIME_OUTSIDE_EDGE_WINDOW`), with the largest distance. One that fits neither the request before it nor the
 * one after (`outsideAlone`) is not a clock that was wrong for a while: what it wrote is priced (`stepTimes`).
 * The median is over the whole record, so it is not a number the ledger can move by dating a few requests.
 */
function stepClock(cs: readonly Ctx[], c: Shared): void {
  const t = c.times;
  for (const f of cs) {
    const seen: Array<{ v: RowView; lo: number; hi: number; mid: number; narrow: boolean }> = [];
    for (const v of f.rows) {
      const a = v.row.answer;
      if (v.own === null || a === null) continue;
      const at = Date.parse(c.events[v.own.idx]!.at);
      const sent = Date.parse(v.row.sentAt);
      const got = Date.parse(a.at);
      if (!Number.isFinite(at) || !Number.isFinite(sent) || !Number.isFinite(got)) continue;
      const from = Math.min(sent, got);
      const to = Math.max(sent, got);
      seen.push({ v, lo: at - to, hi: at - from, mid: at - (from + to) / 2, narrow: a.resent !== true && to - from <= WEEK_TURN_SLACK_MS });
    }
    const base = seen.some((x) => x.narrow) ? seen.filter((x) => x.narrow) : seen;
    if (base.length === 0) continue;
    const mids = base.map((x) => x.mid).sort((x, y) => x - y);
    // (An even count: the middle one nearer to "the clocks agree", never the mean of two, which is a time neither clock showed.)
    const median = middle(mids);
    f.mids = base.map((x) => ({ idx: x.v.own!.idx, mid: x.mid }));
    const steady = Math.abs(median) > WEEK_TURN_SLACK_MS;
    f.adjMs = steady ? Math.round(median) : 0;
    if (steady && Math.abs(median) > Math.abs(t.offsetMinutes) * 60_000) t.offsetMinutes = Math.trunc(median / 60_000);
    const fits = (x: { lo: number; hi: number }, y: { lo: number; hi: number } | undefined) => y !== undefined && x.lo - WEEK_TURN_SLACK_MS <= y.hi && y.lo <= x.hi + WEEK_TURN_SLACK_MS;
    seen.forEach((x, i) => {
      const step = median < x.lo - WEEK_TURN_SLACK_MS ? x.lo - median : median > x.hi + WEEK_TURN_SLACK_MS ? median - x.hi : 0;
      if (step === 0) return;
      t.outside++;
      t.largestStepMinutes = Math.max(t.largestStepMinutes, Math.ceil(step / 60_000));
      if (!fits(x, seen[i - 1]) && !fits(x, seen[i + 1])) { t.outsideAlone++; c.outsideAlone.add(x.v); }
    });
  }
  if (Math.abs(t.offsetMinutes) * 60_000 > CLOCKS_DIFFER_MS) note(c, 'CLOCKS_DIFFER', Math.abs(t.offsetMinutes));
  // PARTIAL only for what is PRICED (`stepTimes`): a request that fits neither neighbour AND wrote a ruling. A run of
  // requests that fit one another (a clock that was wrong for a while, or was corrected: what following the advice of
  // `CLOCKS_DIFFER` leaves behind) is a line. So is a request that fits neither neighbour and wrote no ruling (fix round of
  // piece 5e): the hello of `receipts export` is the FIRST request after a clock was corrected, it stands alone until the
  // next sweep, and nothing rests on it. A finding that charges nothing and "stays said" is what the rule of 5d forbids.
}

/** The middle of a sorted list; of an even count the middle one nearer to zero (never the mean of two: a time neither clock showed). */
function middle(sorted: readonly number[]): number {
  const two = [sorted[Math.floor((sorted.length - 1) / 2)]!, sorted[Math.ceil((sorted.length - 1) / 2)]!];
  return Math.abs(two[0]!) <= Math.abs(two[1]!) ? two[0]! : two[1]!;
}

/**
 * What to add to a time of a file's edge to read it on the log's clock AT A WEEK'S TURN: the steady difference as the
 * requests whose receipts stand BEFORE `idx` (the week's opening) show it. Those receipts were given before the ledger
 * wrote the turn, and the edge holds them, so a ledger that jumps its clock at the turn (and keeps it there, until the
 * whole-record median follows it) cannot move this reference. With no such request, the whole record's.
 */
function adjBefore(f: Ctx, idx: number): number {
  const before = f.mids.filter((x) => x.idx < idx).map((x) => x.mid).sort((x, y) => x - y);
  if (before.length === 0) return f.adjMs;
  const median = middle(before);
  return Math.abs(median) > WEEK_TURN_SLACK_MS ? Math.round(median) : 0;
}

/**
 * What the seed of the week AFTER `wk` says of a ruling recorded in `wk`, drawn at `wk`'s own rate (the rate in force; a
 * ledger that opens the next week with another rate does not un-draw it). `not-drawn` also when `wk` itself is in no rate
 * or was abandoned (its checks are counted as that already). The next week abandoned: its seed is never shown, so it is
 * counted as drawn, as a thing not taken in an abandoned week is.
 */
function nextWeekSays(state: FoldState, wk: Week, rid: string): Redrawn {
  const row = (n: number) => (Object.hasOwn(state.epochs, String(n)) ? state.epochs[String(n)] : undefined);
  const cur = row(wk.epoch);
  const next = row(wk.epoch + 1);
  if (cur === undefined || cur.abandoned !== undefined || epochTaint(state, wk.epoch) !== null) return 'not-drawn';
  if (next === undefined) return 'not-yet';
  if (next.abandoned !== undefined) return 'drawn';
  if (next.open !== false || typeof next.seed !== 'string') return 'not-yet';
  const seed = next.seed;
  return safe(() => (isDrawn(drawU(seed, rid), cur.silentPerMille) ? 'yes' : 'no')) === 'yes' ? 'drawn' : 'not-drawn';
}

/** The mirror of `nextWeekSays`, for a ruling recorded in a week that was opened early: what the seed of the week BEFORE `wk` says of it, at that week's own rate. */
function prevWeekSays(state: FoldState, wk: Week, rid: string): Redrawn {
  const prev = Object.hasOwn(state.epochs, String(wk.epoch - 1)) ? state.epochs[String(wk.epoch - 1)] : undefined;
  if (prev === undefined || prev.abandoned !== undefined || epochTaint(state, wk.epoch - 1) !== null) return 'not-drawn';
  if (prev.open !== false || typeof prev.seed !== 'string') return 'not-yet';
  const seed = prev.seed;
  return safe(() => (isDrawn(drawU(seed, rid), prev.silentPerMille) ? 'yes' : 'no')) === 'yes' ? 'drawn' : 'not-drawn';
}

/**
 * STEP 7h, RULES 2 TO 4 (design of piece 5, section 6). Each compares two readings of the EDGE'S OWN clock (the steady
 * difference of its file taken out), or an edge's reading with where an event STANDS; none trusts a time the ledger wrote.
 * Nothing here fails a log, and each rule changes a count.
 *
 *   rule 1's price   a ruling written by a request whose receipt time fits neither its own window nor a neighbour's: a
 *                    match on its silent check is not counted as a match.
 *   rule 2           a ruling the edge FIRST sent less than 24 hours after its item, dated MORE than 24 hours after it by
 *                    the log (so never drawn), that the week's seed draws: the log's own count has it as a miss already,
 *                    and nothing else changes, so it is a LINE and not a finding (its everyday cause: the edge could not
 *                    reach the ledger for more than a day between an item and its ruling). The reverse (sent more than
 *                    24 hours apart, dated inside them) with a silent check: a match on it is not counted as a match
 *                    (`DRAW_DODGED`).
 *   rule 3 (turn)    a ledger turns the week at its first write from Monday 00:00 UTC on. A request the edge sent more
 *                    than the slack after a week's Monday whose receipt stands BEFORE that week's close was written
 *                    into a week left open (`EPOCH_TURN_NOT_WITNESSED`). The ledger knows both seeds, so it could
 *                    choose, ruling by ruling, which week takes it. Each ruling such a request wrote is read with the
 *                    NEXT week's seed too (`nextWeekSays`): no silent check, and that seed draws it: ONE MISS in the
 *                    rate (the log's own charge for it is left out); a silent check, and that seed does not draw it or
 *                    is not in the log yet: a match on it is not counted as a match.
 *   rule 3 (fast)    two weeks opened between two receipts the edge was given less than six days apart, the earlier of
 *                    them CLOSED there: weeks turned faster than a week turns (honestly the two receipts are more than
 *                    seven days apart). A match on a check drawn in those weeks is not counted as a match. (The design
 *                    leaves such weeks out of every rate; that would drop their MISSES too, so a ledger could turn a bad
 *                    week fast to lose it. A miss stays a miss here.)
 *   rule 4           an outcome the edge first sent inside the 30 days after its ruling was first sent, which the log
 *                    dates 30 days or more after the draw, so that the check was left out as late: it differs from the
 *                    ruling: the check is a MISS (`lateDifferences`); it agrees: no credit.
 *   (rule 5, a "too early" refusal worked out with the edge's times, is step 7i's since piece 5b: `refusalAt`.)
 */
function stepTimes(cs: readonly Ctx[], c: Shared, o: PricingInput): void {
  const t = c.times;
  const { state } = o;
  const weeks = weeksOf(c.events, c.countAt < 0 ? Infinity : c.countAt);
  const weekAt = (idx: number) => weeks.find((w) => w.openedIdx < idx && idx < w.closedIdx);
  const led = (x: { f: Ctx; v: RowView }) => Date.parse(x.v.row.sentAt) + x.f.adjMs;
  const vouchedHoldBefore = (itemId: string, idx: number) => before(c.log.holds.get(itemId), idx).some((x) => vouchedEvent(c, x));

  // Rule 3 (turn): the requests written into a week left open past its Monday.
  // And the mirror: OPENED EARLY. A request the edge sent more than the slack BEFORE the Monday a week may open on (the
  // Monday turn of the week before it) whose receipt stands AFTER that week's opening. A ledger that jumps its own clock
  // ahead closes a week days early by the edge's clock (the walk's rule on a week's length reads the ledger's own times),
  // and so moves rulings it has seen under the next seed. Only after a CLOSE (an abandoned week's successor may open any
  // day). The request's time is when it was LAST sent, where the record says (a request first sent on the Sunday that
  // only reached the ledger on the Monday was not early); one sent again with no such time is not read.
  // BOTH read the edge's clock by the steady difference as it stood BEFORE the week's opening (`adjBefore`), EXCEPT for a
  // request whose own receipt the log dates INSIDE the request's own window (sent to answered, on the edge's raw clock,
  // give or take the slack): that request itself shows the two clocks agree at that moment, so its time is read as it
  // is. (Otherwise a request made just after the person corrected a clock that had been hours off is pushed back, or
  // forward, across a Monday by a difference that no longer holds.)
  // AND a request IN FLIGHT ACROSS THE TURN is not "sent before the Monday into a week opened early": it was sent before
  // the Monday by nature and landed after it. It is known by two things, both needed: its own receipt lies in its own
  // window (`agrees`), and the week's OPENING is not dated later than the edge had the answer. The log's own rule holds an
  // opening at or after the Monday on the ledger's clock; with a receipt the edge had by then, the week was not opened
  // early on the edge's clock either. A ledger that jumps its clock ahead to open a week must date that opening days after
  // the edge had the answer, whatever it then dates the receipt (and the log's own rule refuses a time that goes back).
  const lateTurn = new Set<RowView>();
  const earlyTurn = new Set<RowView>();
  let turnSeq: number | undefined;
  for (const f of cs) for (const v of f.rows) for (const w of v.writes) {
    const wk = weekAt(w.idx);
    if (wk === undefined || lateTurn.has(v) || earlyTurn.has(v)) continue;
    const a = v.row.answer;
    const dated = Date.parse(c.events[w.idx]!.at);
    const agrees = v.own === w && a !== null && dated >= Date.parse(v.row.sentAt) - WEEK_TURN_SLACK_MS && dated <= Date.parse(a.at) + WEEK_TURN_SLACK_MS;
    const adj = agrees ? 0 : adjBefore(f, wk.openedIdx);
    if (Date.parse(v.row.sentAt) + adj > wk.mondayMs + WEEK_TURN_SLACK_MS) { lateTurn.add(v); t.turnRequests++; turnSeq ??= w.seq; continue; }
    const prev = weeks.find((x) => x.epoch === wk.epoch - 1);
    if (prev === undefined || prev.closedIdx === Infinity || c.events[prev.closedIdx]!.type !== 'epoch.closed' || v.own !== w || a === null) continue;
    if (a.resent === true && a.lastSentAt === undefined) continue;
    if (!(Date.parse(a.lastSentAt ?? v.row.sentAt) + adj < prev.mondayMs - WEEK_TURN_SLACK_MS)) continue;
    if (agrees && wk.openedMs <= Date.parse(a.at) + WEEK_TURN_SLACK_MS) continue;
    earlyTurn.add(v);
    t.earlyRequests++;
    turnSeq ??= w.seq;
  }
  if (t.turnRequests + t.earlyRequests > 0) note(c, 'EPOCH_TURN_NOT_WITNESSED', t.turnRequests + t.earlyRequests, turnSeq !== undefined ? { seq: turnSeq } : {});

  const seen = new Set<string>();
  /** Rule 1's finding: the requests that fit neither neighbour AND wrote a ruling (what is priced), with the first such ruling's seq. */
  const pricedAlone = new Map<RowView, number>();
  for (const { ev, e } of c.ruledPairs) {
    const by = c.sentBy.get(ev.idx);
    const rid = str(ev.payload['rulingId']);
    if (by === undefined || rid === null || seen.has(rid)) continue;
    seen.add(rid);
    const hasCheck = state !== undefined && Object.hasOwn(state.silentChecks, rid);
    if (c.outsideAlone.has(by.v)) { t.outsideRulings++; c.unvouched.add(rid); pricedAlone.set(by.v, Math.min(pricedAlone.get(by.v) ?? Infinity, ev.seq)); }
    // Rule 2: the item's observation the ruling was made on, and the request that sent it.
    const obs = before(c.log.observed.get(e.itemId), ev.idx).at(-1);
    const sentObs = obs === undefined ? undefined : c.sentBy.get(obs.idx);
    if (obs !== undefined && sentObs !== undefined) {
      const byEdge = led(by) - led(sentObs);
      const byLog = Date.parse(ev.at) - Date.parse(obs.at);
      if (byEdge < LATE_RULING_AFTER_MS - WEEK_TURN_SLACK_MS && byLog > LATE_RULING_AFTER_MS) {
        const row = state === undefined || !Object.hasOwn(state.rulings, rid) ? undefined : state.rulings[rid];
        const week = row === undefined || typeof row.epoch !== 'number' || !Object.hasOwn(state!.epochs, String(row.epoch)) ? undefined : state!.epochs[String(row.epoch)];
        const seed = week === undefined || week.open !== false || week.abandoned !== undefined ? undefined : week.seed;
        if (row?.lost === 'late' && week !== undefined && typeof seed === 'string' && safe(() => (isDrawn(drawU(seed, rid), week.silentPerMille) ? 'yes' : 'no')) === 'yes') t.datedLate++;
      } else if (byEdge > LATE_RULING_AFTER_MS + WEEK_TURN_SLACK_MS && byLog >= 0 && byLog <= LATE_RULING_AFTER_MS && hasCheck) {
        t.datedOnTime++;
        c.unvouched.add(rid);
        note(c, 'DRAW_DODGED', 1, { seq: ev.seq });
      }
    }
    // Rule 3 (turn): read with the next week's seed too.
    const early = earlyTurn.has(by.v);
    const wk = lateTurn.has(by.v) || early ? weekAt(ev.idx) : undefined;
    if (wk === undefined || state === undefined) continue;
    const word = early ? prevWeekSays(state, wk, rid) : nextWeekSays(state, wk, rid);
    if (hasCheck) { if (word === 'drawn') t.turn.noCharge++; else { c.unvouched.add(rid); t.turn.unvouched++; } continue; }
    const type = typeOfDecision(e.decisionType);
    const drawable = type !== null && e.answer === 'settle' && e.edgeChecks.length === 0 && scorableBy(o, obs?.payload['manifestHash'], type.kind, type.action)
      && o.notBlind?.has(rid) !== true && !vouchedHoldBefore(e.itemId, ev.idx) && !c.charged.has(rid);
    if (type === null || !drawable || word === 'not-drawn') t.turn.noCharge++;
    else if (word === 'not-yet') t.turn.notYet++;
    else { c.extraMisses.push({ channel: type.channel, kind: type.kind, tupleHash: e.tupleHash, reason: early ? 'turn-opened-early' : 'turn-left-open' }); c.charged.add(rid); t.turn.misses++; }
  }

  if (pricedAlone.size > 0) note(c, 'TIME_OUTSIDE_EDGE_WINDOW', pricedAlone.size, { seq: Math.min(...pricedAlone.values()) });

  // Rule 3 (fast): two weeks opened, one of them closed again, between two receipts given less than six days apart.
  const given = cs.flatMap((f) => f.rows.filter((v) => v.own !== null && v.row.answer !== null).map((v) => ({ f, v }))).sort((a, b) => a.v.own!.idx - b.v.own!.idx);
  const fast = new Set<number>();
  for (let i = 1; i < given.length; i++) {
    const p = given[i - 1]!;
    const n = given[i]!;
    const opened = weeks.filter((w) => w.openedIdx > p.v.own!.idx && w.openedIdx < n.v.own!.idx);
    if (opened.length < 2 || !opened.some((w) => w.closedIdx < n.v.own!.idx && c.events[w.closedIdx]!.type === 'epoch.closed')) continue;
    if (!(Date.parse(n.v.row.answer!.at) + n.f.adjMs - led(p) < TWO_TURNS_AT_LEAST_MS)) continue;
    t.tooFast++;
    for (const w of opened) fast.add(w.epoch);
    note(c, 'EPOCH_TURN_NOT_WITNESSED', 1, { seq: c.events[opened[0]!.openedIdx]!.seq });
  }
  if (state !== undefined && fast.size > 0) for (const k of Object.values(state.silentChecks)) if (fast.has(k.epoch)) { c.unvouched.add(k.rulingId); t.tooFastChecks++; }

  // Rule 4: an outcome sent in time by the edge's clock and dated late by the log.
  if (state === undefined) return;
  for (const [key, thing] of c.things) {
    if (thing.kind !== 'outcome') continue;
    const at = c.heldAt.get(key);
    const e = thing.carries[0]!.e as Extract<ReceiptsEntry, { type: 'outcome' }>;
    const k = Object.hasOwn(state.silentChecks, e.rulingId) ? state.silentChecks[e.rulingId] : undefined;
    // The check was left out as late AT THIS outcome's own event.
    if (at === undefined || k === undefined || k.result !== 'left-out' || k.leftOut !== 'late-outcome' || k.scoredSeq !== c.events[at]!.seq || c.gapScored.has(e.rulingId)) continue;
    const ruled = c.things.get(`ruling\n${e.rulingId}`)?.carries ?? [];
    // The draw was made no earlier than the ruling was first sent, so this is the longest the outcome can have taken.
    if (ruled.length > 0 && !(Math.min(...thing.carries.map(ledMs)) - Math.min(...ruled.map(ledMs)) < NOT_OBSERVED_MS - WEEK_TURN_SLACK_MS)) continue;
    const ruling = Object.hasOwn(state.rulings, e.rulingId) ? state.rulings[e.rulingId] : undefined;
    const item = ruling === undefined ? undefined : state.items[ruling.itemId];
    const manifest = item === undefined ? undefined : o.manifests?.get(item.manifestHash);
    const spec = manifest === undefined || item === undefined ? undefined : kindOutcomeSpec(manifest, item.kind).find((x) => x.outcome === e.outcome);
    const result = ruled.length === 0 || ruling === undefined || spec === undefined ? 'open' : silentResult(actionOf(ruling.decisionType), { outcome: e.outcome, basis: e.basis, actions: spec.actions });
    if (result === 'open') t.lateOutcomes.cannotTell++;
    else if (result === 'match') t.lateOutcomes.agree++;
    else { t.lateOutcomes.differ++; c.lateDiff.add(e.rulingId); }
    note(c, 'TIME_OUTSIDE_EDGE_WINDOW', 1, { seq: c.events[at]!.seq });
  }
}

/**
 * THE COPY GUARD'S OUTCOME RULE (0.17.0; design `2026-12-10-t4-f7-copy-guard-design.md`, section 3; the founder's
 * decision 1 of 12/8, option A). An outcome that stands in the stretch a `gap` row excuses (`c.inGap`) scores no check BY
 * ITSELF: nothing vouches for it, and a ledger that says "behind" at a moment of its choosing could have written there a
 * MATCHING outcome on a check still waiting for its real one (F4). So for every silent check the log scored (or left out)
 * AT such an outcome, the check is scored by the FIRST outcome for its ruling that a receipts file sent AFTER the stretch
 * (a request of a given file whose receipt stands at or after the stretch's end) that would score it or leave it out:
 *   - the ledger RECORDED it: the event it wrote scores the check;
 *   - THE PIN: the ledger answered it `known` (it already held that ruling, outcome and basis, and wrote nothing, as it
 *     does for a repeated outcome) and the log holds the same ruling, outcome and basis inside the stretch: that event
 *     scores the check. ALWAYS AS OF THE RECEIPTS-FILE ENTRY'S OWN `observedAt` (fix round 5): the 30 days, and whether a
 *     hold left it out, are read from the time the person's edge says it saw the outcome, never from the date the event in
 *     the stretch carries (the ledger's word, in a stretch nothing vouches for). Otherwise a ledger could forge "replied"
 *     dated day 29 and, when the edge sent it on day 33, have a late outcome scored as an on-time match (P5);
 *   - a `known` answer with no such outcome in the log is already a failure (`SENT_NOT_IN_LOG [known-outcome]`) and is
 *     not taken: the thing is not held, and step 7i charges it.
 * The check is RE-SCORED, never added (core's `gapScored`): it stays drawn, in its own kind and tuple. Left out as the
 * fold leaves one out, in its order: a hold a file vouches for, raised after the draw and standing before that request,
 * with a confirming outcome; a void with a vouched change behind it; the 30 days, from when the edge FIRST SENT the
 * ruling, on its own clock (fix round 1, P6; or the draw's time, on the log's, where no file carried the ruling). Only
 * HOLDS AND VOIDS SOMEONE VOUCHES FOR leave it out: one in the stretch does not.
 * FIX ROUND 1, revised in fix round 2 (the founder, 12/8: widen for HOLDS ONLY; F6): the same re-scoring when the log
 * left the check out as HELD and the hold (raised after the draw) stands in a stretch. Not a check left out as VOIDED by
 * a change in a stretch (F7, a stated limit): an honest change there gives the same log.
 * WITH NO SUCH OUTCOME, the check is read as the log has it, priced as before: a match on it is not counted as a match (it
 * stays drawn, unscored: in the lower bound only, `stepUnvouched`); a miss stays a miss. The residual (design O4b): a check
 * whose only outcome after the stretch is never sent counts in the lower bound only.
 */
function stepGapOutcomes(cs: readonly Ctx[], c: Shared, o: PricingInput): void {
  const { state } = o;
  if (state === undefined || c.inGap.size === 0) return;
  const idxOfSeq = new Map<number, number>();
  c.events.forEach((ev, i) => idxOfSeq.set(ev.seq, i));
  const released = new Map<string, number[]>();
  c.events.forEach((ev, idx) => { const id = ev.type === 'hold.released' ? str(ev.payload['itemId']) : null; if (id !== null) push(released, id, idx); });
  /** The end of the stretch an index stands in (the first request after the put-back: its receipt), over every file. */
  const siteEnd = (idx: number): number | undefined => { for (const f of cs) for (const st of f.sites) if (idx > st.lo && idx < st.hi) return st.hi; return undefined; };
  const outcomesOf = new Map<string, Array<{ key: string; thing: Thing }>>();
  for (const [key, thing] of c.things) if (thing.kind === 'outcome') push(outcomesOf, (thing.carries[0]!.e as Extract<ReceiptsEntry, { type: 'outcome' }>).rulingId, { key, thing });
  const to: NonNullable<WitnessGap['outcomes']> = { checks: 0, matched: 0, missed: 0, leftOut: 0, late: 0, unscored: 0, keptMiss: 0 };
  const th: NonNullable<WitnessGap['outcomes']> = { ...to };
  for (const k of Object.values(state.silentChecks)) {
    if (k.scoredSeq === null || k.leftOut === 'epoch-abandoned') continue;
    const at = idxOfSeq.get(k.scoredSeq);
    if (at === undefined || c.events[at]!.type !== 'outcome.observed') continue;
    // (a) the outcome the log scored (or left out) the check at stands in a stretch.
    let hi = c.inGap.has(at) ? siteEnd(at) : undefined;
    // (b) FIX ROUND 1, revised in fix round 2 (the founder, 12/8: widen for HOLDS ONLY; F6): the log left the check out as
    // HELD, and the hold (raised after the draw, before that outcome) stands in a stretch. NOT a check left out as VOIDED by
    // a change in a stretch (F7): a DM thread that really changed there (the other person wrote again) is an honest void,
    // and re-scoring it on the person's reply to the new content would charge an honest ledger. That check stays unscored,
    // in the lower bound only (a stated limit).
    const heldInStretch = hi === undefined && k.result === 'left-out' && k.leftOut === 'held';
    if (heldInStretch) {
      const h = (c.log.holds.get(k.itemId) ?? []).filter((x) => x.seq > k.drawnSeq && x.idx < at).at(-1);
      if (h !== undefined && c.inGap.has(h.idx)) hi = siteEnd(h.idx);
    }
    if (hi === undefined) continue;
    // Each cause is counted, and said, in its own words.
    const t = heldInStretch ? th : to;
    t.checks++;
    const ruling = Object.hasOwn(state.rulings, k.rulingId) ? state.rulings[k.rulingId] : undefined;
    const item = ruling === undefined ? undefined : state.items[ruling.itemId];
    const manifest = item === undefined ? undefined : o.manifests?.get(item.manifestHash);
    // Every carrying, by a given file, of an outcome of this ruling that the ledger recorded or said it held, in a request
    // whose receipt stands at or after the stretch's end.
    const after: Array<{ pos: number; i: number; e: Extract<ReceiptsEntry, { type: 'outcome' }>; f: Ctx; bearer: SeatEvent }> = [];
    for (const { key, thing } of outcomesOf.get(k.rulingId) ?? []) {
      const heldAt = boundAt(c, key);
      const bearer = heldAt === undefined ? undefined : c.log.seatEvents.find((x) => x.idx === heldAt);
      if (bearer === undefined) continue;
      for (const kk of thing.carries) {
        const a = kk.v.row.answer;
        if (a === null || kk.v.own === null || kk.v.own.idx < hi || a.acks.length !== kk.v.row.entries.length) continue;
        const ack = a.acks[kk.i]!.ack;
        if (ack !== 'recorded' && ack !== 'known') continue;
        after.push({ pos: kk.v.own.idx, i: kk.i, e: kk.e as Extract<ReceiptsEntry, { type: 'outcome' }>, f: kk.c, bearer });
      }
    }
    after.sort((x, y) => x.pos - y.pos || x.i - y.i);
    let word: GapScore | null = null;
    for (const x of after) {
      const actions = (manifest === undefined || item === undefined ? undefined : kindOutcomeSpec(manifest, item.kind).find((sp) => sp.outcome === x.e.outcome)?.actions)
        ?? (Array.isArray(x.bearer.payload['outcomeActions']) ? (x.bearer.payload['outcomeActions'] as unknown[]).filter((a): a is string => typeof a === 'string') : []);
      const obs = { outcome: x.e.outcome, basis: x.e.basis, actions };
      const result = silentResult(actionOf(k.decisionType), obs);
      // As the fold reads one outcome, in its order, with every time the EDGE's and only what someone vouches for.
      const holdBefore = bound(c, c.log.holds.get(k.itemId)).filter((h) => h.seq > k.drawnSeq && h.idx < x.pos && vouchedEvent(c, h)).at(-1);
      const held = holdBefore !== undefined && !(released.get(k.itemId) ?? []).some((r) => r > holdBefore.idx && r < x.pos) && isConfirming(obs);
      const observedMs = Date.parse(x.e.observedAt);
      // FIX ROUND 1 (P6): the 30 days run from when the edge FIRST SENT the ruling (its own clock), never from when the
      // ledger answered it: a ledger that holds the ruling's answer back while the edge sends it again would move that later.
      const firstSent = rulingFirstSentMs(c, k.rulingId);
      const late = firstSent !== null ? observedMs >= firstSent + NOT_OBSERVED_MS : observedMs + x.f.adjMs >= Date.parse(k.drawnAt) + NOT_OBSERVED_MS;
      if (held) word = 'held';
      else if (vouchedVoid(c, k.rulingId, x.pos)) word = 'voided';
      else if (late) word = 'late';
      else if (result !== 'open') word = result === 'match' ? 'match' : 'miss';
      if (word !== null) break;
    }
    if (word === null) { if (k.result === 'match') t.unscored++; else t.keptMiss++; continue; }
    c.gapScored.set(k.rulingId, word);
    if (word === 'match') t.matched++;
    else if (word === 'miss') t.missed++;
    else { t.leftOut++; if (word === 'late') t.late++; }
  }
  // Said only where the rule moved something: a check with no outcome after the stretch reads, and is priced, as before 0.17.0.
  if (to.matched + to.missed + to.leftOut > 0) c.gapReport.outcomes = to;
  if (th.matched + th.missed + th.leftOut > 0) c.gapReport.heldChecks = th;
}

/**
 * THE COPY GUARD, Q10 (a+) (0.17.0). What a row the edge closed as never sent carried is in no count of step 7i (it never
 * left: `neverLeft`). One exception: an OUTCOME the guard stopped (journaled first, then "behind"), closed `EDGE_NEVER_SENT`
 * when the folder was retired, that the log holds nowhere and that DIFFERS from its ruling: its check stays in the LOWER
 * BOUND, not the rate. A "behind" that talked a person into retiring their LIVE folder then still leaves the stall's trace;
 * an honest ledger's rate is not charged (the request never reached it). A match the log holds on that check is not
 * counted as a match (`unvouchedMatches`); a check the log holds open stays open, and is in the lower bound once its 30
 * days pass.
 */
function stepNeverSent(c: Shared, o: PricingInput): void {
  if (c.neverSent.length === 0) return;
  const said = new Set<string>();
  for (const k of c.neverSent) {
    const key = thingKey(k.e);
    if (said.has(key) || c.things.has(key) || c.held.has(key)) continue;
    said.add(key);
    c.sentReport.neverSent = (c.sentReport.neverSent ?? 0) + 1;
    if (k.e.type !== 'outcome' || o.state === undefined || k.v.row.answer?.code !== EDGE_NEVER_SENT) continue;
    if (outcomeWord(c, o, o.state, k.e, Date.parse(k.v.row.sentAt)) !== 'differs') continue;
    c.unvouched.add(k.e.rulingId);
    c.sentReport.priced.neverSentOutcomes = (c.sentReport.priced.neverSentOutcomes ?? 0) + 1;
  }
}

/**
 * THE COPY GUARD, Q8b (0.17.0): the runs a record says were stopped at their opening check (`EDGE_RECORD_BEHIND` hello
 * rows), summed over the files. A line only (`stallLine`): the receipts file is unsigned and its holder can add rows, so
 * this is never PARTIAL or FAIL, moves no count, and never moves a cut's age (`cutAgeOf` reads no row the edge closed).
 */
function stallOf(cs: readonly Ctx[]): WitnessStall | undefined {
  let rows = 0;
  let from = Infinity;
  let to = -Infinity;
  let gapAfter = false;
  for (const f of cs) {
    const behind = f.rows.filter((v) => v.writes.length === 0 && v.row.answer !== null && v.row.answer.status === null && v.row.answer.receipt === null && v.row.answer.code === EDGE_RECORD_BEHIND);
    if (behind.length === 0) continue;
    rows += behind.length;
    for (const v of behind) { const ms = Date.parse(v.row.sentAt); if (Number.isFinite(ms)) { from = Math.min(from, ms); to = Math.max(to, ms); } }
    const firstN = Math.min(...behind.map((v) => v.row.n));
    if (f.gaps.some((g) => g.n > firstN)) gapAfter = true;
  }
  if (rows === 0) return undefined;
  return { rows, from: isoOf(from) ?? '', to: isoOf(to) ?? '', gapAfter };
}

/** When the edge first sent a ruling, on its own clock: the earliest `sentAt` of a request of a given file that carried it. Null: none did. */
function rulingFirstSentMs(c: Shared, rulingId: string): number | null {
  const ms = (c.things.get(`ruling\n${rulingId}`)?.carries ?? []).map((k) => Date.parse(k.v.row.sentAt)).filter((x) => Number.isFinite(x));
  return ms.length === 0 ? null : Math.min(...ms);
}

/** The stall's one line (Q8b). It leads with the honest cause, and blames no one: an honest copy writes the same rows. */
export function stallLine(st: WitnessStall): string {
  const when = st.from === '' ? '' : st.from === st.to ? ` on ${st.from}` : ` between ${st.from} and ${st.to}`;
  const times = st.rows === 1 ? 'once' : `${st.rows} times`;
  return `Another copy of this data folder sent, or the folder was put back from a backup: so your edge's own record says, ${times}${when} (by its own clock), that it stopped a run before sending anything, because the ledger answered that this folder was behind (EDGE_RECORD_BEHIND).`
    + `${st.gapAfter ? ' A gap row of your record follows: this was the refusal that led to it.' : ''}`
    + ' The longer a folder stays refused, the more outcomes it can see again only after their 30 days: those count in the lower bound only.'
    + ' This is a line, not a finding: it charges nothing and changes no count and no cut\'s age (the receipts file is your own and unsigned).';
}

/**
 * A HOLD NO FILE VOUCHES FOR, STANDING BEFORE A RULING (carried from the reviews of piece 5b). A ruling on a held item is
 * never drawn, and the log's own counts have nothing for it: no check, no miss, no lower bound. So a hold written in the
 * name of a seat no receipts file knows (or before a file's record, or in a gap), just before the edge's ruling arrives,
 * takes a ruling the seed would draw out of EVERY count. (`stepUnvouched` prices a match that rests on such a hold; here
 * there is no check to rest on it.) Each such ruling the seed of its week draws is ONE DRAWN CHECK THAT WAS NEVER SCORED
 * (core's `extraUnscored`): a miss in the lower bound, in no headline figure, and it weighs in the one-third rule. Not a
 * miss in the rate: the hold may be another install's, and giving that install's file takes this away.
 *   - the hold is not vouched for, is the last such before the ruling, and no release of the item's hold stands between
 *     the two (an item has one open hold at a time, so no hold a file vouches for can be open beside it);
 *   - the ruling is one a file sent (not itself unwitnessed), settles, has no failed edge check, could be scored, has no
 *     silent check, is the first ruling on its observation, and was not charged by another rule;
 *   - its week closed with a seed, is in a rate, and that seed draws it.
 */
function stepHeldUnwitnessed(c: Shared, o: PricingInput): void {
  const { state } = o;
  if (state === undefined) return;
  const released = new Map<string, number[]>();
  c.events.forEach((ev, idx) => { const id = ev.type === 'hold.released' ? str(ev.payload['itemId']) : null; if (id !== null) push(released, id, idx); });
  const onItem = rulingsOn(c);
  /**
   * THE COPY GUARD'S HOLD RULE: a hold request of a given record for the item, whose receipt stands after `from` and before
   * `to`, that the ledger answered with anything but a refusal. It VOUCHES FOR the item's hold from then on: the edge held
   * the item for its own reasons (it read it again and its screen tripped), so a ruling after it is exempt again.
   */
  const vouchedHoldRequest = (itemId: string, from: number, to: number): boolean => [...c.things.values()].some((th) => th.kind === 'hold' && th.carries.some((k) => {
    const a = k.v.row.answer;
    return (k.e as Extract<ReceiptsEntry, { type: 'hold' }>).itemId === itemId && a !== null && k.v.own !== null && k.v.own.idx > from && k.v.own.idx < to
      && a.acks.length === k.v.row.entries.length && a.acks[k.i]!.ack !== 'refused';
  }));
  for (const [itemId, holds] of c.log.holds) {
    const bare = holds.filter((x) => c.unwitnessed.has(x.idx));
    if (bare.length === 0) continue;
    for (const rid of new Set(onItem.get(itemId) ?? [])) {
      const ev = c.log.rulings.get(rid)![0]!;
      const p = ev.payload;
      const hold = bare.filter((x) => x.idx < ev.idx).at(-1);
      if (hold === undefined || (released.get(itemId) ?? []).some((r) => r > hold.idx && r < ev.idx)) continue;
      if (!c.claimedEvents.has(ev.idx) || Object.hasOwn(state.silentChecks, rid) || c.charged.has(rid)) continue;
      const type = typeOfDecision(String(p['decisionType']));
      if (type === null || p['answer'] !== 'settle' || !Array.isArray(p['edgeChecks']) || p['edgeChecks'].length !== 0) continue;
      if (!scorableBy(o, before(c.log.observed.get(itemId), ev.idx).at(-1)?.payload['manifestHash'], type.kind, type.action)) continue;
      if ((onItem.get(itemId) ?? []).some((other) => other !== rid && c.log.rulings.get(other)!.some((x) => x.idx < ev.idx && x.payload['observation'] === p['observation']))) continue;
      const row = Object.hasOwn(state.rulings, rid) ? state.rulings[rid] : undefined;
      const week = row === undefined || typeof row.epoch !== 'number' || !Object.hasOwn(state.epochs, String(row.epoch)) ? undefined : state.epochs[String(row.epoch)];
      if (week === undefined || week.open !== false || week.abandoned !== undefined || typeof week.seed !== 'string' || epochTaint(state, week.epoch) !== null) continue;
      const seed = week.seed;
      // THE COPY GUARD'S HOLD RULE (0.17.0): a hold that stands in the stretch a `gap` row excuses exempts no later draw.
      // Not where a hold request of a given record for the item stands between the two (it vouches for the hold from then on).
      const gapHold = c.inGap.has(hold.idx);
      if (gapHold && vouchedHoldRequest(itemId, hold.idx, ev.idx)) continue;
      if (safe(() => (isDrawn(drawU(seed, rid), week.silentPerMille) ? 'yes' : 'no')) !== 'yes') continue;
      if (gapHold) {
        // Drawn as if not held, and the log holds no silent check for it: ONE MISS in the rate (like a dodged draw), once.
        c.extraMisses.push({ channel: type.channel, kind: type.kind, tupleHash: String(p['tupleHash']), reason: 'gap-hold-drawn' });
        c.charged.add(rid);
        c.sentReport.priced.gapHoldDrawn = (c.sentReport.priced.gapHoldDrawn ?? 0) + 1;
        // Which hold: its date and the item's kind, as the queue shows a held card (fix round 1). Written again by this verifier.
        const kind = str(before(c.log.observed.get(itemId), ev.idx).at(-1)?.payload['kind'] ?? null);
        (c.gapReport.holds ??= []).push({ heldOn: isoOf(Date.parse(hold.at))?.slice(0, 10) ?? '', kind: kind !== null && /^[a-z][a-z0-9-]{0,31}$/.test(kind) ? kind : 'item' });
        note(c, 'GAP_HOLD_DRAWN', 1, { seq: ev.seq });
        continue;
      }
      c.extraUnscored.push({ channel: type.channel, kind: type.kind, tupleHash: String(p['tupleHash']), reason: 'held-by-unwitnessed' });
      c.sentReport.priced.heldByUnwitnessed = (c.sentReport.priced.heldByUnwitnessed ?? 0) + 1;
    }
  }
}

/** The events that can move no count, wherever they stand: a receipt, a restore marker, a seat's or a decision type's creation, the adaptation switches, a party's key destroyed. */
const MOVES_NO_COUNT: ReadonlySet<string> = new Set(['receipt.issued', 'log.restored', 'seat.created', 'seat.revoked', 'type.created', 'adapt.started', 'adapt.stopped', 'key.shredded']);
const TURN_TYPES: ReadonlySet<string> = new Set(['epoch.opened', 'epoch.closed', 'epoch.abandoned']);

/**
 * THE TAIL (piece 5e; design of piece 5, section 3): what stands after the newest receipt any usable file holds, by who
 * wrote it. Null when the log holds no receipt of a usable file (then nothing is cut: there is no receipt to read at).
 * Everything in it is unbound: a receipt is the hash of an event and binds what stands at or before it, and the edge holds
 * none later than this one. The counts are read at that receipt, so nothing here is in one.
 */
function tailOf(cs: readonly Ctx[], c: Shared): WitnessTail | null {
  if (c.countAt < 0) return null;
  const head = c.events[c.countAt]!;
  const tail: WitnessTail = { seq: head.seq, at: isoOf(Date.parse(head.at)) ?? '', events: c.events.length - 1 - c.countAt, moving: 0, seat: 0, yours: 0, turns: 0, ledgers: 0 };
  for (let i = c.countAt + 1; i < c.events.length; i++) {
    const ev = c.events[i]!;
    if (MOVES_NO_COUNT.has(ev.type)) continue;
    tail.moving++;
    if (ev.actor_kind === 'seat') tail.seat++;
    else if (ev.actor_kind === 'person') tail.yours++;
    else if (TURN_TYPES.has(ev.type)) tail.turns++;
    else tail.ledgers++;
  }
  if (cs.length > 0 && cs.every((f) => f.retired)) tail.retiredOnly = true;
  return tail;
}

/** The tail's own line (`TAIL_NOT_COUNTED`): where the counts are read, what stands after it by who wrote it, and the cure. Counts, a seq, and a time this verifier wrote again. */
function tailMeaning(t: WitnessTail, cutFile = false): string {
  const parts = [
    ...(t.yours > 0 ? [`${t.yours} of your own (answers to cards and quick checks)`] : []),
    ...(t.seat > 0 ? [`${t.seat} written in a seat's name (something an edge sent)`] : []),
    ...(t.turns > 0 ? [`${plural(t.turns, 'event')} of a week turning`] : []),
    ...(t.ledgers > 0 ? [`${t.ledgers} of the ledger's own (cards, draws, verdicts, voids)`] : []),
  ];
  return `after the newest receipt your edge holds (seq ${t.seq}${t.at === '' ? '' : `, which this log dates ${t.at}`}) this log holds ${plural(t.moving, 'event')} that can move a count: ${parts.join(', ')}. No receipt of yours binds them yet: the ledger could still write them again. So NONE OF THEM IS IN THE COUNTS BELOW: the counts and rates are read as the log stood at that receipt, at its own time. ${cutFile ? `The usual cause in a cut export: the newest receipt of yours that this file holds is older than the file's last event (an install that was idle before the cut, or a file that ends on a week's close). What to know: ${TAIL_CUT}` : `Everyday causes: you answered cards after your edge last ran, or the log was exported a while after the receipts file. ${t.retiredOnly === true ? `There is nothing for you to do: ${TAIL_RETIRED}` : `What to do: ${TAIL_CURE}`}`}`;
}

/** A `gap` row that bounds a stretch (the first row of a lost journal bounds none: it says the file starts late). */
const boundsAStretch = (g: GapRow) => !(g.journalLost === true && g.n === 1);
/** The file's first row is the person's word that the journal was lost: the record begins late, and says so. */
const statesLostBeginning = (file: ReceiptsFile) => { const r = file.rows[0]; return r !== undefined && r.kind === 'gap' && r.journalLost === true; };

type Where = 'before-witness' | 'other-seat' | 'before-record' | 'after-newest' | 'covered';

/**
 * Where an event (or a receipt) of a seat stands against the files given. Covered: it lies from the first to the newest
 * receipt of a file that NAMES its seat (a seat in two files, a copied token, is covered by the union of the two). Not
 * covered, of a seat some file names: after the newest receipt of every such file, or before (or between) them.
 * `covering`: the files whose range it lies in. `late`: the files that name the seat and begin after it.
 */
function whereOf(cs: readonly Ctx[], log: LogView, idx: number, seatId: string): { at: Where; covering: Ctx[]; late: Ctx[]; naming: Ctx[] } {
  const none = { covering: [] as Ctx[], late: [] as Ctx[], naming: [] as Ctx[] };
  if (log.firstReceiptIdx === null || idx < log.firstReceiptIdx) return { at: 'before-witness', ...none };
  const naming = cs.filter((f) => f.seats.has(seatId));
  if (naming.length === 0) return { at: 'other-seat', ...none };
  const ranged = naming.filter((f) => f.first !== null && f.newest !== null);
  const covering = ranged.filter((f) => idx >= f.first! && idx <= f.newest!);
  if (covering.length > 0) return { at: 'covered', covering, late: [], naming };
  if (ranged.length > 0 && ranged.every((f) => idx > f.newest!)) return { at: 'after-newest', covering: [], late: [], naming };
  return { at: 'before-record', covering: [], late: ranged.filter((f) => idx < f.first!), naming };
}

/**
 * Which files SHOW that their record begins late: the log holds an event or a receipt of one of the file's seats, from the
 * log's first receipt on, that stands before the file's own first receipt and that no given file covers. (A file that
 * STATES it: `statesLostBeginning`.) For the report's line about the file only: since 12/6 a record that merely shows a
 * late start does NOT move point F (only the person's stated word does).
 */
function lateStarts(cs: readonly Ctx[], c: Shared): Set<Ctx> {
  const late = new Set<Ctx>();
  for (const e of c.log.seatEvents) for (const f of whereOf(cs, c.log, e.idx, e.seatId).late) late.add(f);
  for (const r of c.log.receipts.values()) if (!c.claimedReceipts.has(r.idx)) for (const f of whereOf(cs, c.log, r.idx, r.seatId).late) late.add(f);
  return late;
}

/**
 * 7d and 7f: every event a seat of a record wrote from that record's first receipt to its newest was sent; the rest is
 * counted, by where it stands. `from`: with `--all-installs` in force, point F: an event of a seat NO file knows that
 * stands at or after it fails (`SEAT_NOT_IN_ANY_FILE`); null: such an event is PARTIAL (`SEAT_NOT_WITNESSED`).
 * `word`: `--all-installs` is in force. Then what stands in the name of a seat that only RETIRED files name, after the
 * newest receipt of each of them, fails (`SEAT_EVENT_AFTER_RETIREMENT`): a retired install sends nothing more, and the
 * person said there is no other install. Without the word it is the tail it always was (another copy of the sign-in may
 * be running whose file was not given).
 */
function stepSeatEvents(cs: readonly Ctx[], c: Shared, from: number | null, word = false): void {
  const { log } = c;
  // The ONE stretch each `gap` row excuses (`gapSites`): what no row accounts for is held back there and nowhere else. It
  // is never a pass (`WITNESS_GAP`, for good), and what stands there is not vouched for (`unwitnessed`: `stepUnvouched`).
  const inGap = (covering: readonly Ctx[], idx: number) => covering.find((f) => inSite(f, idx));
  const gapEvents = new Map<Ctx, number>();
  let late = 0;
  const afterRetirement = (naming: readonly Ctx[]) => word && naming.length > 0 && naming.every((f) => f.retired);
  for (const e of log.seatEvents) {
    const { at, covering, naming } = whereOf(cs, log, e.idx, e.seatId);
    if (at === 'before-witness') c.counts.seatEventsBeforeWitness++;
    else if (at === 'other-seat') {
      c.counts.seatEventsOtherSeats++;
      c.unwitnessed.add(e.idx);
      if (e.type === 'hold.raised') c.counts.holdsByUnwitnessedSeats++;
      // The person said the files are every install: a seat outside them, from point F on, is not theirs.
      if (from !== null && e.idx >= from) fail(c, 'SEAT_NOT_IN_ANY_FILE', { seq: e.seq, why: WORD[e.type] ?? 'event' });
      else note(c, 'SEAT_NOT_WITNESSED', 1, { seq: e.seq });
    } else if (at === 'before-record') { c.counts.seatEventsBeforeRecord++; c.unwitnessed.add(e.idx); late++; note(c, 'WITNESS_STARTS_LATE', 1, { seq: e.seq }); }
    else if (at === 'after-newest') {
      c.counts.seatEventsAfterNewest++;
      if (afterRetirement(naming)) fail(c, 'SEAT_EVENT_AFTER_RETIREMENT', { seq: e.seq, why: WORD[e.type] ?? 'event' });
      // Piece 5e. After the newest receipt ANY file holds: the tail, in no count (`tailOf` says so). Before it: another
      // file's receipt binds the event, so it IS in the counts, and nothing vouches for it: priced as that, and curable.
      else if (e.idx < c.countAt) {
        c.unwitnessed.add(e.idx);
        c.counts.seatEventsAfterAFilesNewest = (c.counts.seatEventsAfterAFilesNewest ?? 0) + 1;
        note(c, 'RECORD_ENDS_EARLY', 1, { seq: e.seq });
      }
    }
    else if (c.claimedEvents.has(e.idx)) c.counts.seatEventsCovered++;
    else {
      const gap = inGap(covering, e.idx);
      if (gap !== undefined) { c.counts.seatEventsInGap++; gapEvents.set(gap, (gapEvents.get(gap) ?? 0) + 1); c.unwitnessed.add(e.idx); c.inGap.add(e.idx); c.gapReport.events++; }
      // (Not said twice: the restore's own rule failed it, by its own name.)
      else if (!c.restoreFailed.has(e.idx)) fail(c, 'SEAT_EVENT_NOT_SENT', { seq: e.seq, why: WORD[e.type] ?? 'event' });
    }
  }
  // A receipt is the ledger's event, and it says a seat made a request: one in a record's stretch that no row of a record made.
  for (const r of log.receipts.values()) {
    if (c.claimedReceipts.has(r.idx)) continue;
    const { at, covering, naming } = whereOf(cs, log, r.idx, r.seatId);
    if (at === 'covered' && inGap(covering, r.idx) !== undefined) c.gapReport.receipts++;
    else if (at === 'covered') { if (!c.restoreFailed.has(r.idx)) fail(c, 'SEAT_EVENT_NOT_SENT', { seq: r.seq, why: 'receipt' }); }
    // A receipt says its seat made a request: one after a retired install's newest receipt is a request that install did not make.
    else if (at === 'after-newest' && afterRetirement(naming)) fail(c, 'SEAT_EVENT_AFTER_RETIREMENT', { seq: r.seq, why: 'receipt' });
    else if (at === 'before-record' && late === 0) { late++; note(c, 'WITNESS_STARTS_LATE', 0, { seq: r.seq }); }
  }
  for (const f of cs) {
    const rows = f.gaps.filter(boundsAStretch);
    if (rows.length === 0) continue;
    c.gapReport.rows += rows.length;
    c.gapReport.sites += f.sites.length;
    note(f, 'WITNESS_GAP', gapEvents.get(f) ?? 0, { row: rows[0]!.n });
  }
}

/**
 * 7g (b): AN ADOPTED ID MUST BE OLDER. A new item's id is made from the edge's own nonce, so the ledger chooses neither
 * the id nor, through it, a draw. The one way an item of the record gets another id is that the ledger says it knew the
 * item already (it was first sent before witnessing, or by another install). Then the item's FIRST observation must have
 * been in the log before the edge's request left: at or before the receipt the request named (`sentAfter`). One that
 * stands after it was written while the request was on its way, when the ledger had seen what the edge sent:
 *   - sent by a given file (another install's, or this one's own): honest: two installs read the same inbox at once;
 *   - in the name of a seat of the row's own file, sent by no row: `ITEM_ADOPTED_NOT_OLDER` (held back, like every other
 *     event no row accounts for, inside a gap the record declares: an edge put back from a backup forgets its nonce);
 *   - of a seat another given file names, outside what that file sent, or of a seat no file names: PARTIAL
 *     `ADOPTED_ITEM_UNWITNESSED`; with `--all-installs` in force a seat no file names fails (`SEAT_NOT_IN_ANY_FILE`).
 * A request that named no receipt (the very first of a record) or one this log does not hold has no such bound here.
 */
function stepAdopted(cs: readonly Ctx[], c: Shared, from: number | null): void {
  const said = new Set<string>();
  for (const a of c.adopted) {
    const first = c.log.observed.get(a.itemId)?.[0];
    const named = a.sentAfter === null ? undefined : c.log.receipts.get(a.sentAfter);
    if (first === undefined || named === undefined || first.idx < named.idx) continue;
    if (c.claimedEvents.has(first.idx)) continue;
    const once = (key: string) => { if (said.has(key)) return false; said.add(key); return true; };
    if (a.c.seats.has(first.seatId)) {
      const declared = inSite(a.c, first.idx);
      if (!declared && once(`own ${a.c.no} ${a.row} ${first.idx}`)) fail(a.c, 'ITEM_ADOPTED_NOT_OLDER', { row: a.row, seq: first.seq });
    } else if (from !== null && first.idx >= from && !cs.some((f) => f.seats.has(first.seatId))) {
      if (once(`all ${a.c.no} ${a.row} ${first.idx}`)) fail(a.c, 'SEAT_NOT_IN_ANY_FILE', { row: a.row, seq: first.seq, why: 'adopted-item' });
    } else if (once(`item ${first.idx}`)) note(c, 'ADOPTED_ITEM_UNWITNESSED', 1, { seq: first.seq });
  }
}

/** What core's fold said of a ruling's anchoring (the walk keeps it), and what `anchoringByPosition` says of the same ruling. */
export interface Anchoring { unanchored: boolean; afterEpoch: number | null }

/**
 * 7g (a): each ruling's anchoring, worked out from WHERE THE EVENTS STAND and from nothing core's fold computed. By the
 * position of each `ruling.recorded` in `events`.
 *
 * A ruling is anchored when the receipt its item's current observation names (`item.observed.after`, a receipt the log gave
 * that seat before the observation) stands after the FIRST event that holds the hash of the seed of the ruling's epoch: the
 * opening of the epoch before, when that opening committed to this seed (`nextSeedHash`), else the epoch's own opening.
 * `unanchored` is said only where the fold says it: in a log that has an epoch, while the newest epoch is open, from the
 * log's first receipt on. `afterEpoch`: the number of the newest epoch that had opened before that receipt (0: none), or
 * null when the observation names no receipt.
 */
export function anchoringByPosition(events: readonly ChainedEvent[]): Map<number, Anchoring> {
  const out = new Map<number, Anchoring>();
  const opened = new Map<number, { idx: number; seedHash: unknown; nextSeedHash: unknown }>();
  const openings: Array<{ idx: number; epoch: number }> = [];
  let newest: number | null = null;
  let newestIsOpen = false;
  const receipts = new Map<string, { idx: number; seatId: unknown }>();
  /** The receipt each item's current observation names, by where it stands; null: it names none. */
  const anchor = new Map<string, number | null>();
  events.forEach((ev, idx) => {
    const p = ev.payload;
    if (ev.type === 'epoch.opened' && typeof p['epoch'] === 'number') {
      opened.set(p['epoch'], { idx, seedHash: p['seedHash'], nextSeedHash: p['nextSeedHash'] });
      openings.push({ idx, epoch: p['epoch'] });
      newest = p['epoch'];
      newestIsOpen = true;
    } else if ((ev.type === 'epoch.closed' || ev.type === 'epoch.abandoned') && p['epoch'] === newest) newestIsOpen = false;
    else if (ev.type === 'receipt.issued') receipts.set(ev.hash, { idx, seatId: p['seatId'] });
    else if (ev.type === 'item.observed' && typeof p['itemId'] === 'string') {
      const r = typeof p['after'] === 'string' ? receipts.get(p['after']) : undefined;
      anchor.set(p['itemId'], r !== undefined && r.seatId === p['seatId'] ? r.idx : null);
    } else if (ev.type === 'ruling.recorded' && typeof p['itemId'] === 'string') {
      const at = anchor.get(p['itemId']) ?? null;
      let afterEpoch: number | null = null;
      if (at !== null) { afterEpoch = 0; for (const o of openings) { if (o.idx > at) break; afterEpoch = o.epoch; } }
      let unanchored = false;
      if (newest !== null && newestIsOpen && receipts.size > 0) {
        const own = opened.get(newest)!;
        const before = opened.get(newest - 1);
        const firstHolder = before !== undefined && typeof own.seedHash === 'string' && before.nextSeedHash === own.seedHash ? before.idx : own.idx;
        unanchored = !(at !== null && typeof own.seedHash === 'string' && at > firstHolder);
      }
      out.set(idx, { unanchored, afterEpoch });
    }
  });
  return out;
}

/** 7g (a): the fold's word on each ruling the record sent, against the position's. The two never differ in a log core folds rightly. */
function stepAnchors(c: Shared, events: readonly ChainedEvent[], fold: ReadonlyMap<string, Anchoring> | undefined): void {
  if (fold === undefined) return;
  const mine = anchoringByPosition(events);
  for (const ev of c.ruled) {
    const said = fold.get(String(ev.payload['rulingId']));
    const here = mine.get(ev.idx);
    if (said === undefined || here === undefined) continue;
    if (said.unanchored !== here.unanchored) fail(c, 'ANCHOR_DIFFERS', { seq: ev.seq, why: 'unanchored' });
    else if (said.afterEpoch !== here.afterEpoch) fail(c, 'ANCHOR_DIFFERS', { seq: ev.seq, why: 'after-epoch' });
  }
}

const failureText = (f: WitnessFailure) => `${f.code}${f.row !== undefined ? (f.file !== undefined ? ` at row ${f.row} of receipts file ${f.file}` : ` at row ${f.row} of the receipts file`) : ''}${f.seq !== undefined ? `${f.row !== undefined ? ',' : ' at'} seq ${f.seq}` : ''}${f.why ? ` [${f.why}]` : ''}`;
/** How many failures and partial reasons one report lists; the rest are counted. */
export const WITNESS_LISTED = 10;

/** "3 receipts and 1 restore marker", "1 restore marker and no receipt", and so on: what the log holds of the witness. */
export function witnessHoldings(receipts: number, restores: number, nonceItems: number): string {
  const parts = [receipts > 0 ? plural(receipts, 'receipt') : 'no receipt'];
  if (restores > 0) parts.push(`${plural(restores, 'restore marker')} (the ledger says this log was put back from a backup)`);
  if (receipts === 0 && restores === 0 && nonceItems > 0) parts.push(`${plural(nonceItems, 'item')} whose id an edge's nonce made (a ledger that issues receipts writes those)`);
  return parts.join(' and ');
}

/** What was looked at, as short lines. `several`: more than one file was given, or `--all-installs` was (the words then speak of files). */
function lookedLines(n: WitnessCounts, several = false, restingInOwnRange = 0, sent?: WitnessSent, more: readonly string[] = [], cutFile = false): string[] {
  const u = n.unrecorded;
  const unrecorded = ENTRY_KINDS.reduce((s, k) => s + kindOf(u, k), 0);
  const resting = n.restOnUnwitnessed > 0 || n.holdsByUnwitnessedSeats > 0;
  const pr = sent?.priced;
  const states = sent === undefined || unrecorded === 0 ? '' : ` Of them: ${sent.rightlyRefused} rightly refused (this verifier worked the ledger's refusal out again from the log and got the same: not a finding), ${sent.waiting} waiting (SENT_WAITING), ${sent.notTaken} not taken by a ledger that went on answering (SENT_NOT_TAKEN).`;
  const tailOnly = sent === undefined || (sent.onlyInTail ?? 0) === 0 ? '' : ` ${plural(sent.onlyInTail!, 'of them stands', 'of them stand')} in this log only AFTER the newest receipt your edge holds: no receipt binds ${sent.onlyInTail === 1 ? 'it' : 'them'} yet, so ${sent.onlyInTail === 1 ? 'it is' : 'they are'} read as not held (export the receipts file again, then the log).`;
  const late = sent === undefined || sent.afterLogEnd === 0 ? ''
    : cutFile ? ` Not among them: ${plural(sent.afterLogEnd, 'thing')} your edge sent after the cut (in neither count: a later export shows what became of ${sent.afterLogEnd === 1 ? 'it' : 'them'}).`
      : ` Not among them: ${plural(sent.afterLogEnd, 'thing')} your edge sent after this log ends (in neither count: export the log again).`;
  const priced = sent === undefined || pr === undefined || (sent.notTaken === 0 && pr.drawDodged === 0) ? [] : [
    `What was not taken costs the ledger this, in the counts below: ${pr.misses + pr.drawDodged} counted as missed in the rate (${plural(pr.misses, 'ruling or item', 'rulings or items')} the week's seed draws, or sent in a week the ledger then abandoned${pr.drawDodged > 0 ? `; and ${plural(pr.drawDodged, 'ruling')} not taken when first sent and recorded a week later, that the first week's seed draws` : ''}); `
    + `${plural(pr.withheldDifferences, 'silent check')} counted as missed because the outcome your edge sent differs from the ruling; ${plural(pr.outcomesAgree, 'outcome')} that agree${pr.outcomesAgree === 1 ? 's' : ''} (no credit); `
    + `${plural(pr.holds, 'hold')} (a match on a check of that item is not counted as a match). `
    + `No charge: ${pr.notDrawn} the seed does not draw or that could not have been drawn, ${pr.outcomesNoCheck} outcomes on a ruling with no silent check (or one left out anyway), ${pr.notYet} whose week has not closed or is in no rate, ${pr.cannotTell} that cannot be placed${pr.replays > 0 ? `, ${plural(pr.replays, 'replay report')} (a run of the noise floor may be missing)` : ''}${(pr.skips ?? 0) > 0 ? `, ${plural(pr.skips ?? 0, 'skips report')} (no count changes)` : ''}${(pr.redraft ?? 0) > 0 ? `, ${plural(pr.redraft ?? 0, 're-draft')} (no count changes)` : ''}.`,
  ];
  const unvouched = pr === undefined || pr.unvouchedRulings === 0 ? [] : [
    `Rulings that rest on something no receipts file given here vouches for (written by a seat no file knows or before a file's record began, on an item such a seat sent first, or under a hold that was not vouched for): ${pr.unvouchedRulings}. A match on a silent check of one is not counted as a match in the counts below; it stays in the lower bound as a miss.`,
  ];
  return [
    `Requests in the receipts file${several ? 's' : ''}: ${n.rows}. With a receipt in this log: ${n.rowsInLog}${n.landedUnanswered > 0 ? ` (${n.landedUnanswered} of them your edge saw no answer to: they had landed)` : ''}. Receipts of the file${several ? 's' : ''} not in this log: ${n.receiptsMissing}.`,
    `Things your edge sent that stand in the log as sent: ${n.entriesMatched}. That the ledger said it already held, and the log bears out: ${n.entriesKnown}.`,
    `Things your edge sent that this log does not hold (refused, not named, or never answered): ${unrecorded}${unrecorded > 0 ? ` (${ENTRY_KINDS.filter((k) => kindOf(u, k) > 0).map((k) => plural(kindOf(u, k), kindWord(k))).join(', ')})` : ''}.${states}${tailOnly}${late}`,
    ...priced, ...unvouched, ...more,
    several
      ? `Events written by a seat, from the first receipt to the newest of a file that names the seat: ${n.seatEventsCovered}, each one sent by your edge.`
      : `Events written by a seat, from the file's first receipt to its newest: ${n.seatEventsCovered}, each one sent by your edge.`,
    several
      ? `Not covered by the files given: ${n.seatEventsAfterNewest} after the newest receipt of the files that name the seat${(n.seatEventsAfterAFilesNewest ?? 0) > 0 ? ` (${n.seatEventsAfterAFilesNewest} of them before the newest receipt another file holds: RECORD_ENDS_EARLY)` : ''}, ${n.seatEventsBeforeRecord} before their first, ${n.seatEventsOtherSeats} by a seat no file knows, ${n.seatEventsInGap} in a gap of a record, ${n.seatEventsBeforeWitness} before this log's first receipt (from before witnessing: nothing vouches for them).`
      : `Not covered by this file: ${n.seatEventsAfterNewest} after its newest receipt, ${n.seatEventsBeforeRecord} before its first, ${n.seatEventsOtherSeats} by a seat it does not know, ${n.seatEventsInGap} in a gap of the record, ${n.seatEventsBeforeWitness} before this log's first receipt (from before witnessing: nothing vouches for them).`,
    ...(!resting ? []
      : several ? [`Resting on something no file given here vouches for (an event of another install, of a seat no file knows, or from before the records): ${n.restOnUnwitnessed} "already held" answers, ${plural(n.holdsByUnwitnessedSeats, 'hold')} raised.`]
        // One file, and every such answer rests on another seat's event or on one from before the record: the line it always was.
        : restingInOwnRange === 0 ? [`Resting on a seat this file does not witness (counted, not judged: that needs every install's file): ${n.restOnUnwitnessed} "already held" answers, ${plural(n.holdsByUnwitnessedSeats, 'hold')} raised.`]
          : [`Resting on something this file does not vouch for (an event of a seat it does not know, or one in its own seat's name that its record has no row for): ${n.restOnUnwitnessed} "already held" answers, ${plural(n.holdsByUnwitnessedSeats, 'hold')} raised.`]),
  ];
}

const minutes = (n: number) => (n >= 120 ? `about ${Math.round(n / 60)} hours` : plural(n, 'minute'));

/** Piece 5d: what the carried rules, the gap and step 7h counted, as lines among what was looked at. Each only when there is something to say. */
function moreLines(sent: WitnessSent, gap: WitnessGap, t: WitnessTimes): string[] {
  const pr = sent.priced;
  const out: string[] = [];
  const items = pr.itemsDodged ?? 0;
  if (items > 0) out.push(`Items not taken when your edge first sent them and recorded in a later week, whose ruling the first week's seed draws: ${items}. Each is counted as missed in the rate in the counts below, once (what the log itself would charge for that ruling is left out).`);
  const later = pr.selectedLater ?? 0;
  if (later > 0) out.push(`Rulings not taken when your edge first sent them (or whose item was not), recorded in a later week WITH a silent check, that no seed of the week they were first sent in draws: ${later}. A ledger that holds an answer back across a week's turn chooses which week's seed takes the ruling, so a match on ${later === 1 ? 'that check' : 'those checks'} is not counted as a match in the counts below (it stays in the lower bound as a miss; a miss stays a miss). One honest cause: the ledger could not be reached across the turn of a week. Not a finding.`);
  const held = pr.heldByUnwitnessed ?? 0;
  if (held > 0) out.push(`Rulings the week's seed draws that were never drawn because a hold no receipts file given here vouches for stood on the item before the ruling: ${held}. A ruling on a held item is never checked silently, so each is counted in the counts below as a drawn check that was never scored: a miss in the lower bound. If you run the edge anywhere else, give that install's receipts file as well (one more --receipts): a hold that install raised is then vouched for, and this goes away.`);
  if (gap.rows > 0) out.push(gap.sites === 0
    ? `The gap your record declares (${plural(gap.rows, 'gap row')}): no stretch of this log is excused. This log holds nothing in your edge's seat's name that the record has no row for.`
    : `The gap your record declares (${plural(gap.rows, 'gap row')}): ${plural(gap.sites, 'stretch', 'stretches')} of this log excused, holding ${plural(gap.events, 'event')} and ${plural(gap.receipts, 'receipt')} in your edge's seat's name that the record has no row for. Nothing vouches for them.`);
  const off = Math.abs(t.offsetMinutes);
  if (gap.sites > 0) out.push('For the weeks that stretch touches, the matched figure below is not vouched for: a silent check the ledger missed there and left out when it wrote the stretch again is in no count, and cannot be recovered from your record.');
  // The copy guard (0.17.0): the two gap-site rules, and the rows the edge closed as never sent. Each only when there is something to say.
  const gapHold = pr.gapHoldDrawn ?? 0;
  if (gapHold > 0) out.push(`Rulings drawn as if not held, because the only hold on their item stands in the stretch your gap row excuses (GAP_HOLD_DRAWN): ${gapHold}. The week's seed draws each and this log holds no silent check for it, so each is counted as missed in the rate in the counts below, once. Never a failure. If you judge the item harmless, release the hold in the queue; otherwise keep it, or wait for your edge to hold the item again.`);
  const go = gap.outcomes;
  if (go !== undefined) out.push(`Silent checks this log scored on an outcome that stands only in the stretch your gap row excuses: ${go.checks}. An outcome there scores nothing by itself; the first outcome your edge sent after the stretch scores the check instead, as of the time your edge says it saw it. `
    + `So: ${go.matched} matched, ${go.missed} missed, ${go.leftOut} left out (${go.late} of them because your edge saw the outcome only after the 30 days: in the lower bound only)`
    + `${go.unscored > 0 ? `, and ${go.unscored} ${go.unscored === 1 ? 'is' : 'are'} not counted as a match (your edge sent no outcome after the stretch: in the lower bound only)` : ''}${go.keptMiss > 0 ? `, and ${go.keptMiss} stay${go.keptMiss === 1 ? 's' : ''} a miss` : ''}. `
    + 'Each check is scored once: none is added.');
  const gh = gap.heldChecks;
  if (gh !== undefined) out.push(`Silent checks whose item was held inside the forgotten stretch, after its ruling: ${gh.checks}. The usual cause: a hold of your own that the stretch lost (or a retired copy of this folder raised). A hold that stands only there leaves no check out: your edge's later outcome scores the check, as of the time your edge says it saw it. `
    + `So: ${gh.matched} matched, ${gh.missed} missed (a miss only where your action differed from the silent ruling), ${gh.leftOut} left out (${gh.late} of them because your edge saw the outcome only after the 30 days: in the lower bound only). Never a failure. Each check is scored once: none is added.`);
  if ((sent.neverSent ?? 0) > 0) out.push(`Things your edge's own record says never left (rows it closed as never sent: EDGE_NEVER_SENT, EDGE_RECORD_BEHIND): ${sent.neverSent}. They are in no count of what the ledger did not take.${(pr.neverSentOutcomes ?? 0) > 0 ? ` ${plural(pr.neverSentOutcomes!, 'of them is an outcome', 'of them are outcomes')} that differ${pr.neverSentOutcomes === 1 ? 's' : ''} from ${pr.neverSentOutcomes === 1 ? 'its' : 'their'} ruling: ${pr.neverSentOutcomes === 1 ? 'its check stays' : 'their checks stay'} in the lower bound (a match on ${pr.neverSentOutcomes === 1 ? 'it' : 'them'} is not counted as a match), not in the rate.` : ''}`);
  if (off > 0) out.push(`Your edge's clock and the times this log gives its receipts differ steadily by ${minutes(off)} (the log's times are ${t.offsetMinutes > 0 ? 'later' : 'earlier'}). That difference was taken out before this verifier read which week or which day anything was sent in.${off * 60_000 > CLOCKS_DIFFER_MS ? '' : ' Not a finding.'}`);
  if (t.outside > 0) out.push(`Requests whose receipt this log dates more than ten minutes outside the request's own time (from when your edge sent it to when it had the answer): ${t.outside}, the furthest by ${minutes(t.largestStepMinutes)}. ${t.outside - t.outsideAlone} of them fit the request before or after (what a computer clock that was wrong for a while, or was corrected, leaves behind): not a finding, and nothing is charged for them.${t.outsideAlone === 0 ? '' : t.outsideRulings === 0 ? ` ${t.outsideAlone} ${t.outsideAlone === 1 ? 'fits' : 'fit'} neither, and wrote no ruling: nothing rests on ${t.outsideAlone === 1 ? 'it' : 'them'}, so this is not a finding either. (The first request after a clock is corrected stands alone like this until the next sweep.)` : ` ${t.outsideAlone} ${t.outsideAlone === 1 ? 'fits' : 'fit'} neither (TIME_OUTSIDE_EDGE_WINDOW): a match on a silent check of ${t.outsideAlone === 1 ? 'a ruling that request wrote' : 'a ruling those requests wrote'} is not counted as a match (${plural(t.outsideRulings, 'ruling')}).`}`);
  const late = t.lateOutcomes;
  if (late.differ + late.agree + late.cannotTell > 0) out.push(`Outcomes your edge first sent inside the 30 days after their ruling, by its own clock, that this log dates 30 days or more after the check was drawn (so the log left the check out as late): ${late.differ + late.agree + late.cannotTell}. ${late.differ} ${late.differ === 1 ? 'differs' : 'differ'} from the ruling and ${late.differ === 1 ? 'is' : 'are'} counted as missed in the rate in the counts below; ${late.agree} ${late.agree === 1 ? 'agrees' : 'agree'} (no credit); ${late.cannotTell} cannot be told.`);
  if (t.datedLate > 0) out.push(`Rulings your edge first sent less than 24 hours after their item, that this log holds dated more than 24 hours after it, and that the week's seed draws: ${t.datedLate}. The everyday cause: your edge could not reach the ledger for more than a day between sending an item and its ruling. A ruling dated late is never checked silently, and each of these is already counted as missed in the rate below ("never drawn: dated late"); nothing else changes. Not a finding.`);
  if (t.datedOnTime > 0) out.push(`Rulings your edge sent more than 24 hours after their item, that this log dates inside the 24 hours, with a silent check: ${t.datedOnTime} (a match on it is not counted as a match).`);
  if (t.turnRequests > 0) out.push(`Requests your edge sent more than ten minutes after a Monday 00:00 UTC that stand in this log before that week was closed: ${t.turnRequests}. The rulings they wrote, read with the NEXT week's seed too: ${t.turn.misses} counted as missed in the rate in the counts below (that seed draws ${t.turn.misses === 1 ? 'it' : 'them'}, and the log holds no silent check), ${t.turn.unvouched} whose silent check is not counted as a match (that seed does not draw ${t.turn.unvouched === 1 ? 'it' : 'them'}, or is not in the log yet), ${t.turn.notYet} waiting for the next week to close, ${t.turn.noCharge} with no charge.`);
  if (t.earlyRequests > 0) out.push(`Requests your edge sent more than ten minutes BEFORE a week's Monday 00:00 UTC, by its own clock, that stand in this log AFTER that week was opened, and that were not simply on their way across the turn (the log dates the receipt outside the request's own time, or dates the week's opening later than your edge had the answer): ${t.earlyRequests}. A week opened early moves rulings under another seed, so the rulings those requests wrote are read with the seed of the week BEFORE too${t.turnRequests > 0 ? ' (they are counted in the line above)' : `: ${t.turn.misses} counted as missed in the rate in the counts below (that seed draws ${t.turn.misses === 1 ? 'it' : 'them'}, and the log holds no silent check), ${t.turn.unvouched} whose silent check is not counted as a match (that seed does not draw ${t.turn.unvouched === 1 ? 'it' : 'them'}), ${t.turn.notYet} waiting, ${t.turn.noCharge} with no charge`}. This is read against what your edge's clock and the log's times differed by BEFORE that week was opened, so a clock difference that begins at the turn does not explain it.`);
  if (t.tooFast > 0) out.push(`Weeks turned faster than a week can turn (two opened between two receipts your edge was given less than six days apart): ${plural(t.tooFast, 'time')}. A match on a silent check drawn in those weeks is not counted as a match (${plural(t.tooFastChecks, 'check')}); a miss stays a miss.`);
  return out;
}

/** `DRAW_DODGED`: the fixed sentence when only rulings were dodged (as before piece 5d); with an item or a dating, what each is. */
function dodgedMeaning(sent: WitnessSent, t: WitnessTimes): string {
  const items = sent.priced.itemsDodged ?? 0;
  const dated = t.datedOnTime;
  if (items === 0 && dated === 0) return WITNESS_PARTIAL_MEANING.DRAW_DODGED;
  const parts: string[] = [];
  if (sent.priced.drawDodged > 0) parts.push(`${plural(sent.priced.drawDodged, 'ruling')} your edge first sent in one week, and the ledger did not take then, ${sent.priced.drawDodged === 1 ? 'stands' : 'stand'} in this log in a LATER week; the first week's seed draws ${sent.priced.drawDodged === 1 ? 'it' : 'each'}, and the log holds no silent check for it. Taken when first sent it would have been checked silently, so each is counted as a miss in the rate, once`);
  if (items > 0) parts.push(`${plural(items, 'item')} your edge first sent in one week, and the ledger did not take then, ${items === 1 ? 'stands' : 'stand'} in this log in a LATER week; the first week's seed draws the ruling on ${items === 1 ? 'it' : 'each'}, and the log holds no silent check for that ruling. A ledger can work out a ruling's id from the item alone, so holding the item back is the same dodge one step earlier: each is counted as a miss in the rate, once`);
  if (dated > 0) parts.push(`${plural(dated, 'ruling')} ${dated === 1 ? 'stands' : 'stand'} in this log dated less than 24 hours after ${dated === 1 ? 'its' : 'their'} item, and so could be checked silently, though your edge sent the two more than 24 hours apart (a ruling sent that late is never checked silently): a match on its silent check is not counted as a match`);
  return `${parts.join('. ALSO: ')}. (One honest cause of a thing not taken when first sent: the ledger could not be reached across the turn of a week.) There is nothing for you to do`;
}

/** The restore's own line (`LOG_RESTORED`): what happened, what is back, the person's own answers, and what they can do. Counts, and times this verifier wrote again. */
function restoreMeaning(r: WitnessRestore): string {
  const sum = (n: KindCounts) => ENTRY_KINDS.reduce((s, k) => s + kindOf(n, k), 0);
  const kinds = (n: KindCounts) => ENTRY_KINDS.filter((k) => kindOf(n, k) > 0).map((k) => plural(kindOf(n, k), kindWord(k))).join(', ');
  const lost = sum(r.lost);
  const notBack = sum(r.notBack);
  const head = 'this log says it was put back from a backup.';
  // The edge has not met the restore: receipts ARE missing, and nothing of them is counted until it has (the failure beside this line says what to run).
  const unmet = r.notYetMet === 0 ? '' : `${plural(r.notYetMet, 'receipt')} your edge holds ${r.notYetMet === 1 ? 'is' : 'are'} missing where a restore marker stands, and the ledger has not answered your edge since the marker: what ${r.notYetMet === 1 ? 'that request' : 'those requests'} carried is NOT COUNTED YET, neither as lost nor against the ledger. Run one sweep, export the receipts file, then the log, and run this again: it is counted then.`;
  // Piece 6, a cut export: the request that met the restored ledger is itself after the cut. Not a failure, and nothing is priced yet.
  const beyond = (r.beyondCut ?? 0) === 0 ? '' : `This export is CUT, and a restore marker stands after the last receipt of yours that it holds. ${plural(r.beyondCut!, 'receipt')} your edge holds ${r.beyondCut === 1 ? 'is' : 'are'} not in this file, and your edge's record says the ledger has answered it since the restore, in a request this cut does not show. Whether ${r.beyondCut === 1 ? 'that receipt was' : 'those receipts were'} lost in the restore or only ${r.beyondCut === 1 ? 'stands' : 'stand'} after the cut cannot be told from this file, so what ${r.beyondCut === 1 ? 'that request' : 'those requests'} carried is NOT COUNTED YET, neither as lost nor against the ledger: it is counted when an export shows the receipt your edge was given after the marker.`;
  if (r.receiptsLost === 0 && beyond !== '') return `${head} ${beyond}${unmet === '' ? '' : ` ALSO: ${unmet}`} A log with a restore marker is never a full pass: this stays said`;
  if (r.receiptsLost === 0) return r.notYetMet > 0 ? `${head} ${unmet} A log with a restore marker is never a full pass: this stays said`
    : `${head} No receipt your edge holds is missing because of it, so nothing your edge sent was lost. A log with a restore marker is never a full pass: this stays said`;
  const span = r.lostFrom !== undefined && r.lostTo !== undefined ? ` (for requests it sent from ${r.lostFrom} to ${r.lostTo}, by its own clock)` : '';
  const missing = `${plural(r.receiptsLost, 'receipt')} your edge was given${span} ${r.receiptsLost === 1 ? 'is' : 'are'} not in this log, each missing exactly where a restore marker stands, and the ledger has answered your edge since: that is what a restore does, so ${r.receiptsLost === 1 ? 'it is' : 'they are'} not counted as removed.`;
  const things = lost === 0 ? 'In those requests the ledger had recorded nothing that this log lacks.'
    : `In those requests the ledger had told your edge it held ${plural(lost, 'thing')} (${kinds(r.lost)}) that the backup did not hold: ${r.back} ${r.back === 1 ? 'is' : 'are'} back in this log (your edge sent ${r.back === 1 ? 'it' : 'them'} again)${notBack > 0 ? `, ${notBack} ${notBack === 1 ? 'is' : 'are'} not (${kinds(r.notBack)})` : ''}. ${r.priced.misses + r.priced.withheldDifferences} of them ${r.priced.misses + r.priced.withheldDifferences === 1 ? 'is' : 'are'} counted against the ledger as missed in the counts below (the line "What the restore costs the ledger" says which and why).`;
  const between = r.keptUntil !== undefined && r.metAt !== undefined ? `between ${r.keptUntil} and ${r.metAt}` : r.metAt !== undefined ? `before ${r.metAt}` : 'in that stretch';
  const answers = `Your own answers (cards and quick checks) are not in your edge's record, so nothing here can count them: any you gave ${between} may be gone with the backup. If a card you had answered is open again, answer it again.`;
  const todo = notBack > 0 ? 'WHAT YOU CAN DO: run a sweep, so that your edge sends again what is not back; then export the receipts file, then the log, and run this again. An outcome that comes back is scored as it is, and its charge goes away.'
    : lost > 0 ? 'There is nothing more for you to do: your edge has sent again everything that was lost.' : 'There is nothing for you to do.';
  return `${head} ${missing} ${things} ${answers} ${todo}${unmet === '' ? '' : ` ALSO: ${unmet}`}${beyond === '' ? '' : ` ALSO: ${beyond}`} A log with a restore marker is never a full pass: this stays said`;
}

/** What the restore costs, as one line among what was looked at. Only when something was lost. */
function restoreCostLines(r: WitnessRestore): string[] {
  const pr = r.priced;
  if (ENTRY_KINDS.every((k) => kindOf(r.lost, k) === 0)) return [];
  const drawn = pr.misses - pr.seedGone;
  return [
    `What the restore costs the ledger, in the counts below: ${pr.misses} counted as missed in the rate (${plural(drawn, 'lost ruling or item', 'lost rulings or items')} that the seed of the week it was first sent in draws`
    + `${pr.seedGone > 0 ? `; and ${pr.seedGone} because that seed cannot be had from this log (the week was abandoned, its seed is not one this log had committed to before a receipt you hold, or the request was sent later than the week after the backup's): then every lost ruling is counted` : ''}); `
    + `${plural(pr.withheldDifferences, 'silent check')} counted as missed because the outcome your edge had sent differs from the ruling and is not back; ${plural(pr.outcomesAgree, 'outcome')} not back that agree${pr.outcomesAgree === 1 ? 's' : ''} (no credit); `
    + `${plural(pr.holds, 'hold')} not back (a match on a check of that item is not counted as a match). `
    + `Counted once: ${plural(pr.countedOnce, 'lost ruling')} recorded again (the week it was FIRST sent in decides; what the log itself would charge for the second recording is left out). `
    + `No charge: ${pr.notDrawn} the seed does not draw or that could never have been drawn, ${pr.notYet} whose week has not closed (its seed is not in the log yet), ${pr.noRate} in a week that was in no rate before the backup (or in a log that has never opened a week), `
    + `${pr.hasCheck} recorded again with a silent check of its own, ${pr.outcomesNoCheck} outcomes on a ruling with no silent check (or one left out anyway), ${pr.cannotTell} that cannot be placed${pr.replays > 0 ? `, ${plural(pr.replays, 'replay report')} not back (a run of the noise floor may be missing)` : ''}${(pr.skips ?? 0) > 0 ? `, ${plural(pr.skips ?? 0, 'skips report')} not back (no count changes)` : ''}${(pr.redraft ?? 0) > 0 ? `, ${plural(pr.redraft ?? 0, 're-draft')} not back (no count changes)` : ''}.`,
  ];
}

/** A file that does not follow its own chain, beside files that do: said of that one file. */
export const DAMAGED_AMONG_OTHERS = `a receipts file does not follow its own chain (it was cut short, edited or damaged), so nothing in it was used; the other files were. The seats it would have named are not known, so their events read as events of a seat no file knows, and --all-installs fails nothing while a file is damaged. This says nothing against the ledger. Write that file again, ${RECEIPTS_HOW}`;

/** Why `--all-installs` could fail nothing, in fixed words. */
export const ALL_INSTALLS_NOT_APPLIED: Record<NonNullable<WitnessAllInstalls['why']>, string> = {
  'damaged-file': 'a receipts file given here is damaged, so the seats it names are not known and an event of an unknown seat may be that install\'s. Write that file again and run this again',
  'record-after-the-cut': 'this export is cut, and it holds no receipt of a receipts file given here (that record begins after the cut), so the seats that file names cannot be told from a seat no file knows. Run this again when an export reaches that record\'s first receipt',
  'lost-record-not-in-log': 'a receipts file says its record was lost and begun again, and this log holds no receipt of the new record yet, so nothing says where the lost record ended. Run a sweep, export the files again, then the log, and run this again',
};

/** One line per file, and one for `--all-installs`: printed only when several files were given or the flag was. */
function fileLines(files: readonly WitnessFileReport[], all: WitnessAllInstalls | undefined, unknownSeatEvents: number): string[] {
  const usable = files.filter((f) => f.usable).length;
  const lines = [`Receipts files given: ${files.length}${usable === files.length ? '' : ` (${usable} could be used)`}.`];
  for (const f of files) {
    if (!f.usable && f.afterCut === true) { lines.push(`Receipts file ${f.file}: NOT USED: this cut export holds no receipt of it (the record begins after the cut).`); continue; }
    if (!f.usable && f.writtenAgain === true) { lines.push(`Receipts file ${f.file}: NOT USED: this cut export holds no receipt of it, and it holds receipts in the name of that record's own seat that no file given made (RECEIPT_NOT_IN_LOG).`); continue; }
    if (!f.usable) { lines.push(`Receipts file ${f.file}: NOT USED: it does not follow its own chain at row ${f.damaged!.row} [${f.damaged!.why}].`); continue; }
    const range = f.firstSeq !== undefined ? `, from seq ${f.firstSeq} to seq ${f.newestSeq}` : '';
    const late = f.lateStart === 'stated' ? ' Its record says it was lost and begun again.' : f.lateStart === 'shown' ? ' Its record begins after this log first names its seat.' : '';
    const retired = f.retired === true ? ' Its record says this install is RETIRED (its last row is your own word: it sends nothing more).' : '';
    lines.push(`Receipts file ${f.file}: ${plural(f.rows!, 'request')}, ${f.rowsInLog} with a receipt in this log${range}; it names ${plural(f.seats!, 'seat')}.${late}${retired}`);
  }
  if (all !== undefined) {
    const word = 'You said (--all-installs) that these files are every install of the edge you have run on this ledger';
    if (!all.applied) lines.push(`${word}. That word could fail nothing in this run: ${ALL_INSTALLS_NOT_APPLIED[all.why!]}.`);
    else {
      const where = all.fromSeq === undefined ? 'This log holds no receipt, so there is nothing for that word to bear on'
        : `So an event written by a seat no file knows fails from seq ${all.fromSeq} on${all.lateStart === true ? ' (not from this log\'s first receipt: a file says its record was lost and begun again, and an unknown seat before that file\'s first receipt may be the lost record\'s; such events are only reported as not witnessed)' : ''}`;
      lines.push(`${word}. ${where}. Events by a seat no file knows: ${unknownSeatEvents}.`);
    }
  }
  return lines;
}

export interface WitnessOptions {
  /** `--all-installs`: the person's word that the files given are every install of the edge they have run on this ledger. */
  allInstalls?: boolean;
  /** What core's fold said of each ruling's anchoring, by ruling id (the walk's `anchoring`). Without it step 7g (a) is not run. */
  anchoring?: ReadonlyMap<string, Anchoring>;
  /** The rulings that were in view or on a held item when recorded (the walk's `notBlind`): never a draw dodged. */
  notBlind?: ReadonlySet<string>;
  /** Core's fold of the whole log (recomputed from the events, never the export's tables). Without it step 7i prices nothing: what was not taken is still counted. */
  state?: FoldState;
  /** The pack manifests, by hash (the export's and any given with `--manifests`): which outcomes a kind has, and what each can score. */
  manifests?: ReadonlyMap<string, PackManifest>;
  /**
   * Piece 6: the export is CUT (format 5). Then a record's receipts after its anchor are set aside, a record with no
   * receipt in the export is not used, and the cut's age is read from the files (`WitnessRun.age`). Absent: a whole
   * export, read exactly as before.
   */
  cutFile?: true;
  /** Piece 6: the manifests the PERSON gave (`--manifests`), never the export's own: only these, and the accepted list, say how long a spot-check card may hold a cut. */
  givenManifests?: readonly PackManifest[];
  /**
   * GAP-200, `--no-receipts`: the person's word that their edge NEVER got a receipt from this ledger. Only with it is a log
   * that holds no receipt (and no file given) "nothing to check"; without it that log is PARTIAL `LOG_HOLDS_NO_RECEIPT`.
   */
  noReceipts?: boolean;
}

/**
 * Where the counts are read (piece 5e): the newest receipt a usable receipts file holds that stands in this log. `count`:
 * how many events of the log are read (everything up to and including that receipt); `at`: that receipt's own time, as the
 * log gives it. `unbound`: for each restore marker, the stretch of the log (two positions, exclusive) between the newest
 * receipt a file holds before the marker and the first it holds after it (to the log's end when the edge has not met the
 * marker): the person's own answers the log holds there were written when no receipt of theirs bound them, and a restore
 * lost whatever they really answered then.
 */
export interface CountLine { count: number; seq: number; at: string; unbound: Array<{ after: number; before: number }>; /** Every usable file given is a retired install's. */ retiredOnly?: true }

/** Check 7 and what it hands to the counts: the verifier's pricing input for core's `measures`, or null when there is nothing to price; and where the counts are read. */
export interface WitnessRun { check: CheckResult; pricing: WitnessPricing | null; countLine: CountLine | null; /** Piece 6: what the receipts files say of a CUT export's age; null for a whole export. */ age: CutAge | null }

/** Check 7 alone (`runWitness` without the pricing). */
export function checkWitness(x: { readonly personId: string; readonly events: readonly ChainedEvent[] }, given: ReceiptsFile | readonly ReceiptsFile[] | null, o: WitnessOptions = {}): CheckResult {
  return runWitness(x, given, o).check;
}

/**
 * Check 7. `given` null (or no file): no `--receipts` was given. One file, or several (one per install of the edge).
 *
 *   log with no receipt, no restore marker and no nonce-made item, no file:  as it always was ("not in this version");
 *   such a log WITH files that hold no receipt:  the same status, and a sentence that says there is nothing to check;
 *   such a log with a file that DOES hold receipts:  FAIL (`RECEIPT_NOT_IN_LOG`): the edge was given receipts this log does not hold;
 *   a witnessed log, no file:  PARTIAL `RECEIPTS_NOT_CHECKED`, with how to export the file;
 *   a file that does not follow its own chain:  PARTIAL `RECEIPTS_FILE_DAMAGED`; nothing of it is used (the other files are);
 *   otherwise steps 7b to 7i: FAIL on any failure; PARTIAL where a step met what this version cannot account for, or what
 *   the edge sent is waiting or was not taken; else pass. `pricing`: what steps 7f and 7i found that changes the counts.
 *
 * With a file, `detail` is several short lines (one finding, one count or one limit each): the report prints them under the
 * check's own line. One file and no `--all-installs`: every line and every key is what it was before several files could be given.
 */
export function runWitness(x: { readonly personId: string; readonly events: readonly ChainedEvent[] }, given: ReceiptsFile | readonly ReceiptsFile[] | null, o: WitnessOptions = {}): WitnessRun {
  const cutFile = o.cutFile === true;
  const longestDue = longestDueDaysOf(o.givenManifests);
  /** A cut export whose age nothing bounds, for the runs that end before any file is read. */
  const notBounded = (why: CutNotBounded, files: CutFileAge[] = []): CutAge => ({ stage: 'not-bounded', why, freshDays: CUT_FRESH_DAYS, failDays: CUT_FRESH_DAYS + longestDue, longestDueDays: longestDue, files, ...(files[0] !== undefined ? { decidedBy: files[0].file } : {}) });
  const only = (check: CheckResult, why: CutNotBounded = 'no-usable-file', ages: CutFileAge[] = []): WitnessRun => ({ check, pricing: null, countLine: null, age: cutFile ? notBounded(why, ages) : null });
  const id = 7;
  const name = WITNESS_CHECK_NAME;
  const files: readonly ReceiptsFile[] = given === null ? [] : Array.isArray(given) ? given as readonly ReceiptsFile[] : [given as ReceiptsFile];
  const many = files.length > 1;
  const flag = o.allInstalls === true && files.length > 0;
  /** Several files, or the flag: the report then speaks of files and carries one entry per file. */
  const several = many || flag;
  const log = readLog(x.events);
  const holds = { receipts: log.receipts.size, restores: log.restores.length, nonceItems: log.nonceItems };
  const witnessed = holds.receipts > 0 || holds.restores > 0 || holds.nonceItems > 0;
  const seq = log.firstWitnessSeq !== null ? { seq: log.firstWitnessSeq } : {};
  const has = witnessHoldings(holds.receipts, holds.restores, holds.nonceItems);
  const top = (ps: ReadonlyArray<{ code: WitnessPartialCode; count: number; seq?: number }>) => ({ partials: ps.map((p) => ({ code: p.code, ...(p.seq !== undefined ? { seq: p.seq } : {}), count: p.count })) });
  // The keyed content hash: an observation a witnessed request wrote without the marker, read from the log alone where no
  // usable file says more. Its own reason for PARTIAL, beside whatever else the check says.
  const unkeyed = (sent?: ReadonlySet<number>): Array<{ code: 'UNKEYED_UNDER_RECEIPT'; count: number; seq: number }> => {
    const found = unkeyedUnderReceipt(log, sent);
    return found.length > 0 ? [{ code: 'UNKEYED_UNDER_RECEIPT', count: found.length, seq: found[0]!.seq }] : [];
  };
  const unkeyedAlso = () => unkeyed().map((p) => `. ALSO UNKEYED_UNDER_RECEIPT at seq ${p.seq} (${plural(p.count, WITNESS_PARTIAL_COUNTS.UNKEYED_UNDER_RECEIPT)}): ${WITNESS_PARTIAL_MEANING.UNKEYED_UNDER_RECEIPT}`).join('');
  if (files.length === 0) {
    if (!witnessed) {
      // GAP-200: fail closed. A log with no receipt is "nothing to check" only on the person's word (--no-receipts).
      if (o.noReceipts === true) return only({ id, name, status: 'not-in-this-version' }, 'no-receipts-file');
      const partials = [{ code: 'LOG_HOLDS_NO_RECEIPT' as const, count: 0 }];
      return only({
        id, name, status: 'partial', code: 'LOG_HOLDS_NO_RECEIPT', ...top(partials), witness: { file: false, ...holds, partials },
        detail: `LOG_HOLDS_NO_RECEIPT: ${WITNESS_PARTIAL_MEANING.LOG_HOLDS_NO_RECEIPT}`,
      }, 'no-receipts-file');
    }
    const partials = [{ code: 'RECEIPTS_NOT_CHECKED' as const, count: holds.receipts, ...seq }, ...unkeyed()];
    return only({
      id, name, status: 'partial', code: 'RECEIPTS_NOT_CHECKED', ...seq, ...top(partials), witness: { file: false, ...holds, partials },
      detail: `RECEIPTS_NOT_CHECKED: this log holds ${has}; ${WITNESS_PARTIAL_MEANING.RECEIPTS_NOT_CHECKED}${unkeyedAlso()}`,
    }, 'no-receipts-file');
  }
  // 7a: each file's own chains, each file alone. A file that does not follow them is the file's fault, never the ledger's: nothing in it is used.
  // (Section 7 of the design of piece 5: the word that a journal was LOST is the first row of the journal begun after it.
  // Anywhere else it would say "everything before me is unwitnessed" in the middle of a record: such a file is not used.)
  const lostNotFirst = (f: ReceiptsFile) => { const r = f.rows.find((x) => x.kind === 'gap' && x.journalLost === true && x.n !== 1); return r === undefined ? null : { n: r.n, why: 'journal-lost-not-first' }; };
  const breaks = files.map((f) => receiptsChainBreak(f) ?? lostNotFirst(f));
  const damaged = breaks.flatMap((b, i) => (b === null ? [] : [{ file: i + 1, row: b.n, why: b.why as string }]));
  const damagedReports: WitnessFileReport[] = damaged.map((d) => ({ file: d.file, usable: false, damaged: { row: d.row, why: d.why } }));
  // The flag fails nothing while a file is damaged: the seats that file names are not known.
  let all: WitnessAllInstalls | undefined = !flag ? undefined : damaged.length > 0 ? { applied: false, why: 'damaged-file' } : { applied: true };
  if (damaged.length === files.length) {
    const d = damaged[0]!;
    const partials = [{ code: 'RECEIPTS_FILE_DAMAGED' as const, count: damaged.length, ...(many ? { file: d.file } : {}), row: d.row, why: d.why }, ...unkeyed()];
    const where = many ? damaged.map((k) => `at row ${k.row} of receipts file ${k.file} [${k.why}]`).join('; ') : `at row ${d.row} of the receipts file [${d.why}]`;
    return only({
      id, name, status: 'partial', code: 'RECEIPTS_FILE_DAMAGED', ...top(partials),
      witness: { file: true, ...holds, partials, ...(all !== undefined ? { allInstalls: all } : {}), ...(several ? { files: damagedReports } : {}) },
      detail: `RECEIPTS_FILE_DAMAGED ${where}: ${WITNESS_PARTIAL_MEANING.RECEIPTS_FILE_DAMAGED}; this log holds ${has}${unkeyedAlso()}`
        + (all !== undefined ? `. ALSO: you said (--all-installs) that these files are every install; that word could fail nothing in this run: ${ALL_INSTALLS_NOT_APPLIED['damaged-file']}` : ''),
    }, 'no-usable-file', damaged.map((d): CutFileAge => ({ file: d.file, state: 'damaged', receiptsAfterCut: 0 })));
  }
  const usableAll = files.map((f, i) => ({ file: f, no: i + 1 })).filter((_, i) => breaks[i] === null);
  const holdsOf = (f: ReceiptsFile) => f.rows.filter((r) => r.kind === 'post' && r.answer?.receipt != null).length;
  const recordHolds = usableAll.reduce((n, u) => n + holdsOf(u.file), 0);
  if (!witnessed && recordHolds === 0 && damaged.length === 0) {
    return only({
      id, name, status: 'not-in-this-version',
      detail: many ? 'receipts files were given: they hold no receipt and this log holds none, so there is nothing to check them against'
        : 'a receipts file was given: it holds no receipt and this log holds none, so there is nothing to check it against',
    });
  }
  /**
   * Piece 6, a cut export, row H of the design: A RECORD THAT BEGINS AFTER THE CUT. Three things must hold (the third since
   * fix round 1), or it is not one:
   *   1. the export holds nothing for any REQUEST of the record: not the receipt an answer names, and no receipt under a
   *      request's own id. (By the id too: a log written again from before the record's first receipt changes every
   *      receipt after it, and the requests are still there under their own ids, each with ANOTHER receipt. Then the
   *      file is used and step 7b fails it, `RECEIPT_NOT_IN_LOG [written-again]`, as in a whole export.)
   *   2. the export holds no receipt IN THE NAME OF A SEAT THE RECORD NAMES that no request of a given file made. A seat
   *      writes nothing before its edge's first request, so a seat's receipt in the cut with none of the record's own is
   *      not a record that begins later: it is a log written again, with every request under another id. It FAILS
   *      (`RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`), where before fix round 1 it was PARTIAL for good and the
   *      counts beside it were the rewritten log's.
   *   3. EXCEPT when the file's FIRST ROW is the person's own word that the journal was lost (`witness gap
   *      --journal-lost`): the seat then did write before this record began, and the record says so. Only the STATED word
   *      counts (as for point F of `--all-installs`, 12/6): what the log shows is the ledger's to write. WHAT THAT WORD
   *      GIVES A LEDGER: nothing it did not have. It cannot write the row. Where the person truthfully wrote it, nothing
   *      before the new record's first receipt is witnessed in a whole export either (`WITNESS_STARTS_LATE`).
   * A record that begins after the cut is NOT USED and is never a pass (`CUT_NOT_BOUNDED`). It cannot prove the cut fresh,
   * but it does hold receipts the edge was given, all of them missing from the cut: its age reading is "held for" from the
   * first of them, with the same two stages as any other record (`cutAgeOf`), so the wait is counted.
   */
  const seatsOfRow = (r: PostRow): string[] => [r.seatId, r.answer?.seatId ?? null].filter((s): s is string => s !== null);
  const standsInExport = (f: ReceiptsFile): boolean => f.rows.some((r) => {
    if (r.kind !== 'post') return false;
    const seats = seatsOfRow(r);
    return (r.answer?.receipt != null && log.receipts.has(r.answer.receipt)) || (log.byPost.get(r.post) ?? []).some((lr) => seats.length === 0 || seats.includes(lr.seatId));
  });
  /** Every receipt of the export that a request of ANY usable file given accounts for (by the receipt an answer names, or under the request's own id and seat). */
  const madeByAFile = new Set<number>();
  if (cutFile) for (const u of usableAll) for (const r of u.file.rows) {
    if (r.kind !== 'post') continue;
    const seats = seatsOfRow(r);
    const named = r.answer?.receipt != null ? log.receipts.get(r.answer.receipt) : undefined;
    if (named !== undefined) madeByAFile.add(named.idx);
    for (const lr of log.byPost.get(r.post) ?? []) if (seats.length === 0 || seats.includes(lr.seatId)) madeByAFile.add(lr.idx);
  }
  /** The first receipt the export holds in the name of a seat the file names that no given file made; undefined: none. */
  /**
   * FIX ROUND 2, THE PERSON'S WORD FOR A NEW DATA FOLDER ON AN OLD SIGN-IN (`earlier-record`, a journal row; `bantuo-edge
   * witness earlier-record`). Honoured HERE AND NOWHERE ELSE: in a cut export, for a record none of whose requests is in
   * the export, the receipts in its seat's name that no file made are read as the EARLIER folder's when each is dated
   * BEFORE this record's first request. A stray dated at or after it is not excused (an earlier folder cannot have made
   * it). The word does not move point F, is read by no rule of a whole export, and is not `journalLost`.
   * WHAT IT GIVES A LEDGER: what `journalLost` gives it, and no more. It cannot write the row. Where the person has
   * written it, a ledger that writes its log again from before the record's first receipt reads as "a record that begins
   * after the cut" instead of failing at once; the age reading then counts the wait from the record's first receipt, and
   * it is `CUT_HELD_BACK` past 54 days and FAILS (`CUT_TOO_OLD`) past 68. And a second file whose anchor proves the cut
   * reaches past this record's first receipt fails it whatever the word says (`before-a-receipt-the-cut-holds`).
   * WHAT IT GIVES A LYING HOLDER: nothing new. The file is the person's own and unsigned; a holder can already write any row.
   */
  const statesEarlierRecord = (f: ReceiptsFile): boolean => f.rows.some((r) => r.kind === 'earlier-record');
  const straysOf = (f: ReceiptsFile): LogReceipt[] => {
    const seats = new Set(f.rows.flatMap((r) => (r.kind === 'post' ? seatsOfRow(r) : [])));
    return [...log.receipts.values()].filter((lr) => seats.has(lr.seatId) && !madeByAFile.has(lr.idx)).sort((p, q) => p.idx - q.idx);
  };
  const notInExport = cutFile ? usableAll.filter((u) => !standsInExport(u.file)) : [];
  const rewritten = notInExport.flatMap((u) => {
    if (statesLostBeginning(u.file)) return [];
    const strays = straysOf(u.file);
    if (!statesEarlierRecord(u.file)) return strays[0] === undefined ? [] : [{ u, stray: strays[0] }];
    // The stated word: only what is dated before the record's first request is the earlier folder's.
    const firstSent = Math.min(...u.file.rows.flatMap((r) => (r.kind === 'post' ? [Date.parse(r.sentAt)] : [])));
    const late = strays.find((lr) => !(Date.parse(x.events[lr.idx]!.at) < firstSent));
    return late === undefined ? [] : [{ u, stray: late }];
  });
  const afterCut = notInExport.filter((u) => !rewritten.some((w) => w.u === u));
  const usable = usableAll.filter((u) => !notInExport.includes(u));
  const afterCutReports: WitnessFileReport[] = [...afterCut.map((u): WitnessFileReport => ({ file: u.no, usable: false, afterCut: true })), ...rewritten.map((w): WitnessFileReport => ({ file: w.u.no, usable: false, writtenAgain: true }))];
  const rewrittenFailures: WitnessFailure[] = rewritten.map((w) => ({ code: 'RECEIPT_NOT_IN_LOG', ...(many ? { file: w.u.no } : {}), seq: w.stray.seq, why: 'written-again-before-the-cut' }));
  /** The age reading of a record that begins after the cut: every receipt it holds is one the cut lacks, held from the first of them. */
  const baseHeld: Array<{ no: number; ms: number; row: number }> = [];
  /** When the edge had the first receipt of each record that begins after the cut (its own clock), and the row. */
  const afterCutFirst: Array<{ no: number; at: number; row: number }> = [];
  const afterCutAge = (u: { file: ReceiptsFile; no: number }): CutFileAge => {
    const written = u.file.exportedAt === undefined ? NaN : Date.parse(u.file.exportedAt);
    let first: { at: number; row: number } | null = null;
    let n = 0;
    for (const r of u.file.rows) if (r.kind === 'post' && r.answer?.receipt != null) { n++; const at = Date.parse(r.answer.at); if (Number.isFinite(at) && (first === null || at < first.at)) first = { at, row: r.n }; }
    const a: CutFileAge = { file: u.no, state: 'after-the-cut', receiptsAfterCut: n, ...(u.file.retired === true ? { retired: true as const } : {}) };
    const w = isoOf(written);
    if (w !== undefined) a.writtenAt = w;
    const since = first === null ? undefined : isoOf(first.at);
    if (first !== null && since !== undefined) {
      afterCutFirst.push({ no: u.no, at: first.at, row: first.row });
      a.heldSince = since;
      if (Number.isFinite(written)) { a.heldDays = wholeDays(written - first.at); baseHeld.push({ no: u.no, ms: written - first.at, row: first.row }); }
    }
    return a;
  };
  const unusedAges: CutFileAge[] = [
    ...damaged.map((d): CutFileAge => ({ file: d.file, state: 'damaged', receiptsAfterCut: 0 })), ...afterCut.map(afterCutAge),
    ...rewritten.map((w): CutFileAge => ({ file: w.u.no, state: 'written-again', receiptsAfterCut: 0 })),
  ].sort((p, q) => p.file - q.file);
  // The flag fails nothing while a record cannot be used: the seats that file names are not known.
  if (all?.applied === true && notInExport.length > 0) all = { applied: false, why: 'record-after-the-cut' };
  const afterCutPartial = afterCut.length === 0 ? [] : [{ code: 'CUT_NOT_BOUNDED' as const, count: afterCut.length, ...(many ? { file: afterCut[0]!.no } : {}) }];
  /** `CUT_NOT_BOUNDED` on check 7: the fixed sentence, and how long the wait has lasted by the record's own first receipt. */
  const afterCutLine = (count: number, file: number | undefined, a: CutAge) => `CUT_NOT_BOUNDED${file !== undefined ? ` (receipts file ${file})` : ''} (${plural(count, 'file')}): ${WITNESS_PARTIAL_MEANING.CUT_NOT_BOUNDED}.${afterCutWait(a, a.files.find((f) => f.state === 'after-the-cut' && (file === undefined || f.file === file)))}`;
  if (usable.length === 0) {
    // No file can be used. The cut's age is still read (a record that begins after the cut holds receipts), and a log
    // written again in a record's own seat's name still fails.
    const read = cutAgeOf([], unusedAges, longestDue, baseHeld);
    const a = read.age;
    const decided = a.files.find((f) => f.file === a.decidedBy);
    const failures: WitnessFailure[] = [...rewrittenFailures, ...(a.stage === 'too-old' && read.held !== null ? [{ code: 'CUT_TOO_OLD' as const, ...(many ? { file: read.held.no } : {}), row: read.held.row }] : [])];
    const partials: WitnessPartial[] = [
      ...(a.stage === 'held-back' && read.held !== null ? [{ code: 'CUT_HELD_BACK' as const, count: decided?.heldDays ?? 0, ...(many ? { file: read.held.no } : {}), row: read.held.row }] : []),
      ...afterCutPartial,
      ...(damaged.length > 0 ? [{ code: 'RECEIPTS_FILE_DAMAGED' as const, count: damaged.length, ...(many ? { file: damaged[0]!.file } : {}), row: damaged[0]!.row, why: damaged[0]!.why }] : []), ...unkeyed(),
    ];
    const partialLine = (p: WitnessPartial): string => {
      const where = p.row !== undefined ? (p.file !== undefined ? ` at row ${p.row} of receipts file ${p.file}` : ` at row ${p.row} of the receipts file`) : p.seq !== undefined ? ` at seq ${p.seq}` : '';
      if (p.code === 'CUT_HELD_BACK') return `WHAT YOU CAN DO: ${p.code}${where} (${plural(p.count, WITNESS_PARTIAL_COUNTS[p.code])}): ${heldBackMeaning(a)}`;
      if (p.code === 'CUT_NOT_BOUNDED') return afterCutLine(p.count, p.file, a);
      return `${p.code}${where} (${plural(p.count, p.code === 'RECEIPTS_FILE_DAMAGED' ? 'file' : WITNESS_PARTIAL_COUNTS[p.code])}): ${p.code === 'RECEIPTS_FILE_DAMAGED' ? WITNESS_PARTIAL_MEANING.RECEIPTS_FILE_DAMAGED : WITNESS_PARTIAL_MEANING[p.code]}`;
    };
    const none = 'No receipts file given here could be used, so nothing in this export is vouched for as witnessed, and the counts below are the ledger\'s own word.';
    const witness: WitnessReport = {
      file: true, ...holds, ...(failures.length > 0 ? { failures, failureCount: failures.length } : {}), ...(partials.length > 0 ? { partials } : {}),
      ...(all !== undefined ? { allInstalls: all } : {}), ...(several ? { files: [...damagedReports, ...afterCutReports].sort((p, q) => p.file - q.file) } : {}),
    };
    const run = (check: CheckResult): WitnessRun => ({ check, pricing: null, countLine: null, age: a });
    if (failures.length > 0) {
      const first = failures[0]!;
      const meaning = (f: WitnessFailure) => (f.code === 'CUT_TOO_OLD' ? tooOldMeaning(a) : f.why === 'written-again-before-the-cut' && f.row === undefined ? WRITTEN_AGAIN_WHOLE_RECORD : (f.why !== undefined ? WITNESS_FAIL_WHY_MEANING[`${f.code} [${f.why}]`] : undefined) ?? WITNESS_FAIL_MEANING[f.code]);
      const said = new Set([meaning(first)]);
      const lines = [
        `${failureText(first)}: ${meaning(first)}`,
        ...failures.flatMap((f) => { const m = meaning(f); if (said.has(m)) return []; said.add(m); return [`ALSO ${failureText(f)}: ${m}`]; }),
        ...(failures.length > 1 ? [`${failures.length} findings in all: ${failures.map(failureText).join('; ')}`] : []),
        ...partials.map((p) => `ALSO NOT VOUCHED FOR: ${partialLine(p)}`), none, `This log holds ${has}.`,
      ];
      return run({ id, name, status: 'fail', code: first.code, ...(first.seq !== undefined ? { seq: first.seq } : {}), ...(partials.length > 0 ? top(partials) : {}), witness, detail: lines.join('\n') });
    }
    const first = partials[0]!;
    return run({ id, name, status: 'partial', code: first.code, ...top(partials), witness, detail: [...partials.map(partialLine), none, `This log holds ${has}.`].join('\n') });
  }
  const c: Shared = {
    personId: x.personId, log, events: x.events, many, countAt: -1, cutFile, words: [], adopted: [], ruled: [], ruledPairs: [], unwitnessed: new Set(), restingInOwnRange: 0, claimedEvents: new Set(), sentItems: new Set(), claimedReceipts: new Set(), things: new Map(), held: new Set(), heldAt: new Map(), lost: new Map(), restoreFailed: new Set(), restore: null, lostItems: new Set(), failures: [], partials: new Map(),
    extraMisses: [], unvouched: new Set(), charged: new Set(), withheld: new Set(),
    extraUnscored: [], lateDiff: new Set(), sentBy: new Map(), inGap: new Set(), outsideAlone: new Set(), gapScored: new Map(), neverSent: [],
    times: { offsetMinutes: 0, outside: 0, largestStepMinutes: 0, outsideAlone: 0, outsideRulings: 0, datedLate: 0, datedOnTime: 0, turnRequests: 0, earlyRequests: 0, turn: { misses: 0, unvouched: 0, notYet: 0, noCharge: 0 }, tooFast: 0, tooFastChecks: 0, lateOutcomes: { differ: 0, agree: 0, cannotTell: 0 } },
    gapReport: { rows: 0, sites: 0, events: 0, receipts: 0 },
    sentReport: {
      rightlyRefused: 0, waiting: 0, notTaken: 0, notTakenByKind: kindZero(), afterLogEnd: 0,
      priced: { misses: 0, drawDodged: 0, withheldDifferences: 0, outcomesAgree: 0, outcomesNoCheck: 0, holds: 0, notDrawn: 0, notYet: 0, cannotTell: 0, replays: 0, unvouchedRulings: 0 },
    },
    counts: {
      rows: 0, rowsInLog: 0, landedUnanswered: 0, receiptsMissing: 0, entriesMatched: 0, entriesKnown: 0, unrecorded: kindZero(),
      restOnUnwitnessed: 0, holdsByUnwitnessedSeats: 0,
      seatEventsBeforeWitness: 0, seatEventsOtherSeats: 0, seatEventsBeforeRecord: 0, seatEventsCovered: 0, seatEventsInGap: 0, seatEventsAfterNewest: 0,
    },
  };
  // The same shared objects in every file's view; each file its own rows, seats and range.
  const cs: Ctx[] = usable.map((u) => ({ ...c, file: u.file, no: u.no, rows: [], gaps: [], seats: new Set<string>(), rowsInLog: 0, receiptsMissing: 0, first: null, newest: null, afterHead: new Set<RowView>(), retired: false, adjMs: 0, sites: [], mids: [], heldBy: new Map<string, RowView>(), anchor: null, aside: new Set<RowView>(), asideAt: new Map<RowView, number>(), setAside: new Set<RowView>(), gapHeldAside: false, beyondCut: 0 }));
  // Fix round 1: a record whose own seat wrote in the cut while the cut holds none of its requests (see `rewritten`).
  c.failures.push(...rewrittenFailures);
  // Said first where it is so: it is the one thing here the person can cure at once.
  if (damaged.length > 0) note({ ...c, no: damaged[0]!.file }, 'RECEIPTS_FILE_DAMAGED', damaged.length, { row: damaged[0]!.row, why: damaged[0]!.why });
  // The steps, in order. 7b, 7c and the ledger's two words: each file against its own receipts. Then what every file sent,
  // in one view of the log (7e); then every seat's events against the files that name the seat (7d, 7f); then 7g.
  // A later version adds its own here (the edge's clock, charging what was not recorded, the restore's accounting).
  // (A cut export claims every file's receipts before any file's missing ones are judged: `stepReceipts`, `resolveAside`.)
  if (cutFile) { for (const f of cs) claimReceipts(f); for (const f of cs) { judgeReceipts(f); stepOrder(f); stepFlags(f); } }
  else for (const f of cs) { stepReceipts(f); stepOrder(f); stepFlags(f); }
  // Piece 5e: the newest receipt any file HOLDS (named by one of its own answers: the edge has its hash) that stands in the
  // log. What stands after it is the tail. (`Shared.countAt` is one number; each file's view is a copy of the shared fields.)
  let lineAt = -1;
  for (const f of cs) for (const v of f.rows) if (v.own !== null && v.own.idx > lineAt) lineAt = v.own.idx;
  c.countAt = lineAt;
  for (const f of cs) f.countAt = lineAt;
  stepSent(cs, c);
  // 7h, rule 1: each file's clock against the log's times, before anything is placed in a week. Then the one stretch each
  // `gap` row of a record excuses (it needs what every file's requests claimed).
  stepClock(cs, c);
  for (const f of cs) f.sites = gapSites(f, c);
  // Piece 6, a cut export: which of each record's receipts after its anchor are set aside (the guard needs every file's claims and the gap sites).
  for (const f of cs) resolveAside(f, c);
  // What is priced is read from core's fold of the log UP TO that receipt: nothing in the tail decides a charge, as
  // nothing in it is in a count. (A caller that gave no fold wants nothing priced, and gets nothing priced.)
  const foldTo = (count: number): FoldState | undefined => { try { return foldAll(x.events.slice(0, count)); } catch { return undefined; } };
  const state = o.state === undefined || lineAt < 0 || lineAt === x.events.length - 1 ? o.state : foldTo(lineAt + 1);
  const reads: PricingInput = { state, manifests: o.manifests, notBlind: o.notBlind };
  // A log put back from a backup: a restore only loses; what it lost, and what that costs. Before 7i: what a restore lost is not "not taken".
  stepRestore(cs, c, reads);
  // 7i: what was sent and is nowhere, by state; and the charge for what was not taken.
  stepUnrecorded(c, reads);
  // The copy guard (0.17.0, Q10 a+): what rows the edge closed as never sent carried.
  stepNeverSent(c, reads);
  // Point F, for `--all-installs`: the log's first receipt, unless a file STATES that its record was lost and begun again
  // (its first row is the person's own word): then the latest first receipt among such files. Before F an unknown seat may
  // be the lost record's. A record that only SHOWS a late start is said on its file's line and does not move F (12/6): the
  // ledger writes the log, so what the log shows of a seat before a record began is not the person's word.
  const shown = lateStarts(cs, c);
  const lateOf = (f: Ctx): WitnessFileReport['lateStart'] => (statesLostBeginning(f.file) ? 'stated' : shown.has(f) ? 'shown' : undefined);
  let from: number | null = null;
  if (all?.applied === true) {
    const late = cs.filter((f) => statesLostBeginning(f.file));
    if (late.some((f) => f.first === null)) all = { applied: false, why: 'lost-record-not-in-log' };
    else {
      from = late.length > 0 ? Math.max(...late.map((f) => f.first!)) : log.firstReceiptIdx ?? Infinity;
      all = { applied: true, ...(Number.isFinite(from) ? { fromSeq: x.events[from]!.seq } : {}), ...(late.length > 0 ? { lateStart: true as const } : {}) };
    }
  }
  stepSeatEvents(cs, c, from, all?.applied === true);
  stepAdopted(cs, c, from);
  stepAnchors(c, x.events, o.anchoring);
  // The copy guard's outcome rule (0.17.0): a check scored by an outcome in a gap is scored by the first one a file sent after it.
  stepGapOutcomes(cs, c, reads);
  // 7h, rules 2 to 4; then a hold no file vouches for that stood before a ruling (and the copy guard's hold rule).
  stepTimes(cs, c, reads);
  stepHeldUnwitnessed(c, reads);
  // The price of what no file vouches for: read after every seat's events are placed.
  stepUnvouched(c);
  c.sentReport.priced.unvouchedRulings = c.unvouched.size;
  // A log with a restore marker is never a full pass, whatever was or was not lost (`stepRestore` counted it).
  if (holds.restores > 0) note(c, 'LOG_RESTORED', holds.restores, { seq: x.events[log.restores[0]!]!.seq });
  if (usable.some((u) => holdsOf(u.file) === 0)) note(c, 'RECEIPTS_FILE_HOLDS_NONE', holds.receipts, seq);
  for (const p of unkeyed(c.sentItems)) note(c, p.code, p.count, { seq: p.seq });
  // Piece 5e: the tail. PARTIAL only where it holds something that can move a count; an empty tail is silent.
  const tail = tailOf(cs, c);
  if (tail !== null && tail.moving > 0) note(c, 'TAIL_NOT_COUNTED', tail.moving, { seq: x.events[lineAt + 1]!.seq });
  const unbound = log.restores.map((m) => {
    let next = x.events.length;
    for (const f of cs) for (const v of f.rows) if (v.own !== null && v.own.idx > m && v.own.idx < next) next = v.own.idx;
    return { after: boundBefore(cs, m), before: next };
  });
  // Piece 6, a cut export: how old the cut is, by the files' own times. After every step, so that what was removed or
  // written again is said before how long the ledger has withheld.
  let age: CutAge | null = null;
  if (cutFile) {
    // FIX ROUND 2: ONE FILE'S ANCHOR BOUNDS WHAT ANOTHER FILE MAY LACK. A file whose anchor request was first sent at P
    // proves the cut reaches at least to P (the anchor's receipt was written at or after P, and the cut holds it). So a
    // receipt ANOTHER install had before P, less the allowance for two computers' clocks, was written before a receipt the
    // cut holds: it is not "after the cut", whether that install's record has an anchor (a row set aside) or none (a
    // record that "begins after the cut"). It FAILS. Without this, giving more of your own files could weaken the result.
    const allowance = CUT_CLOCKS_ALLOWANCE_DAYS * DAY_MS;
    const proven = cs.flatMap((f) => (f.anchor === null ? [] : [{ no: f.no, at: Date.parse(f.anchor.row.sentAt) }])).filter((p) => Number.isFinite(p.at));
    const reaches = (no: number, at: number) => proven.some((p) => p.no !== no && at < p.at - allowance);
    for (const f of cs) {
      let first: { at: number; row: number } | null = null;
      for (const v of f.setAside) { const at = Date.parse(v.row.answer!.at); if (Number.isFinite(at) && (first === null || at < first.at)) first = { at, row: v.row.n }; }
      if (first !== null && reaches(f.no, first.at)) fail(f, 'RECEIPT_NOT_IN_LOG', { row: first.row, why: 'before-a-receipt-the-cut-holds' });
    }
    for (const u of afterCutFirst) if (reaches(u.no, u.at)) fail({ ...c, no: u.no }, 'RECEIPT_NOT_IN_LOG', { row: u.row, why: 'before-a-receipt-the-cut-holds' });
    const read = cutAgeOf(cs, unusedAges, longestDue, baseHeld);
    age = read.age;
    if (age.stage === 'too-old' && read.held !== null) fail({ ...c, no: read.held.no }, 'CUT_TOO_OLD', { row: read.held.row });
    else if (age.stage === 'held-back' && read.held !== null) note({ ...c, no: read.held.no }, 'CUT_HELD_BACK', age.files.find((f) => f.file === age!.decidedBy)?.heldDays ?? 0, { row: read.held.row });
    for (const p of afterCutPartial) c.partials.set(p.code, p);
  }
  const receiptsAfterCut = cs.reduce((n, f) => n + f.setAside.size, 0);
  // The copy guard, Q8b: a line only, said after everything else was found (it decides nothing).
  const stall = stallOf(cs);
  const head = lineAt < 0 ? null : x.events[lineAt]!;
  const countLine: CountLine | null = head === null ? null : { count: lineAt + 1, seq: head.seq, at: head.at, unbound, ...(cs.length > 0 && cs.every((f) => f.retired) ? { retiredOnly: true as const } : {}) };

  // What the person can cure is said first (the order within each half is the steps').
  const found = [...c.partials.values()];
  // (Piece 6: `CUT_HELD_BACK` leads too. It is not in the exported list, which names what a whole export can say.)
  const leads = (code: WitnessPartialCode) => WITNESS_CURABLE.includes(code) || code === 'CUT_HELD_BACK';
  const partials = [...found.filter((q) => leads(q.code)), ...found.filter((q) => !leads(q.code))];
  const fileReports: WitnessFileReport[] = [...damagedReports, ...cs.map((f): WitnessFileReport => ({
    file: f.no, usable: true, seats: f.seats.size, rows: f.rows.length, rowsInLog: f.rowsInLog, receiptsMissing: f.receiptsMissing,
    ...(f.first !== null && f.newest !== null ? { firstSeq: x.events[f.first]!.seq, newestSeq: x.events[f.newest]!.seq } : {}),
    ...(lateOf(f) !== undefined ? { lateStart: lateOf(f)! } : {}),
    ...(f.retired ? { retired: true as const } : {}),
  })), ...afterCutReports].sort((a, b) => a.file - b.file);
  const t = c.times;
  /** Step 7h found something to say of the times. */
  const timesFound = t.offsetMinutes !== 0 || t.outside > 0 || t.datedLate + t.datedOnTime > 0 || t.turnRequests + t.earlyRequests > 0 || t.tooFast > 0 || t.lateOutcomes.differ + t.lateOutcomes.agree + t.lateOutcomes.cannotTell > 0;
  const limits = [...(timesFound ? [...WITNESS_LIMITS.slice(0, -1), WITNESS_TIMES_COMPARED] : WITNESS_LIMITS), ...(cutFile ? [CUT_LIMITS] : [])];
  const witness: WitnessReport = {
    file: true, ...holds, counts: c.counts, sent: c.sentReport,
    ...(c.restore !== null ? { restore: c.restore } : {}),
    ...(timesFound ? { times: t } : {}),
    ...(c.gapReport.rows > 0 ? { gap: c.gapReport } : {}),
    ...(tail !== null ? { tail } : {}),
    ...(c.failures.length > 0 ? { failures: c.failures.slice(0, WITNESS_LISTED), failureCount: c.failures.length } : {}),
    ...(partials.length > 0 ? { partials } : {}),
    ...(all !== undefined ? { allInstalls: all } : {}),
    ...(several ? { files: fileReports } : {}),
    ...(cutFile ? { receiptsAfterCut } : {}),
    ...(stall !== undefined ? { stall } : {}),
  };
  /** Every usable file given is a retired install's: no sweep, no hello and no newer receipt can come from any of them. */
  const retiredOnly = cs.length > 0 && cs.every((f) => f.retired);
  const partialLines = partials.map((p) => {
    const where = p.row !== undefined ? (p.file !== undefined ? ` at row ${p.row} of receipts file ${p.file}` : ` at row ${p.row} of the receipts file`) : p.seq !== undefined ? ` at seq ${p.seq}` : p.file !== undefined ? ` (receipts file ${p.file})` : '';
    // Piece 6, a cut export: the age's line is made of the dates the files state, each written again by this verifier.
    if (p.code === 'CUT_HELD_BACK' && age !== null) return `WHAT YOU CAN DO: ${p.code}${where} (${plural(p.count, WITNESS_PARTIAL_COUNTS[p.code])}): ${heldBackMeaning(age)}`;
    if (p.code === 'CUT_NOT_BOUNDED' && age !== null) return afterCutLine(p.count, p.file, age);
    // The restore's line is made of what was found (its fixed sentence, `WITNESS_PARTIAL_MEANING.LOG_RESTORED`, is the README's).
    if (p.code === 'GAP_HOLD_DRAWN' && c.gapReport.holds !== undefined) {
      const which = [...new Set(c.gapReport.holds.map((x) => `a hold dated ${x.heldOn} on a ${x.kind} item`))];
      return `${p.code}${where} (${plural(p.count, WITNESS_PARTIAL_COUNTS[p.code])}): ${GAP_HOLD_DRAWN_MEANING}. WHICH HOLD: ${which.join('; ')} (your queue shows each held card with its date and the item's kind)`;
    }
    if (p.code === 'LOG_RESTORED' && c.restore !== null) return `${p.code}${where} (${plural(p.count, WITNESS_PARTIAL_COUNTS[p.code])}): ${restoreMeaning(c.restore)}`;
    const meaning = p.code === 'RECEIPTS_FILE_DAMAGED' ? DAMAGED_AMONG_OTHERS : p.code === 'DRAW_DODGED' ? dodgedMeaning(c.sentReport, t)
      : p.code === 'TAIL_NOT_COUNTED' && tail !== null ? tailMeaning(tail, cutFile)
        : p.code === 'SENT_WAITING' && retiredOnly ? SENT_WAITING_RETIRED
        : p.code === 'SENT_WAITING' && cutFile ? sentWaitingCut(age?.files.map((f) => f.anchorHadAt).filter((d): d is string => d !== undefined).sort().at(-1))
        : p.code === 'WITNESS_GAP' && cs.some((f) => f.gapHeldAside) ? WITNESS_GAP_AFTER_CUT
        : p.code === 'WITNESS_GAP' && c.gapReport.sites === 0 ? WITNESS_GAP_NOTHING_LOST : WITNESS_PARTIAL_MEANING[p.code];
    // (Nothing the person can do with a retired install's file alone, or with a cut file: those lines do not say "what you can do".)
    const curable = WITNESS_CURABLE.includes(p.code) && !((retiredOnly || cutFile) && (p.code === 'TAIL_NOT_COUNTED' || p.code === 'SENT_WAITING'));
    return `${curable ? 'WHAT YOU CAN DO: ' : ''}${p.code}${where} (${plural(p.count, p.code === 'RECEIPTS_FILE_DAMAGED' ? 'file' : WITNESS_PARTIAL_COUNTS[p.code])}): ${meaning}`;
  });
  const asideLines = !cutFile || receiptsAfterCut === 0 ? [] : [`Receipts your edge holds after the cut: ${receiptsAfterCut} (set aside: this export is cut, so they are not a failure, and what those requests carried is in neither count above). A later export must hold every one of them.`];
  const looked = [...(several ? fileLines(fileReports, all, c.counts.seatEventsOtherSeats) : []), ...lookedLines(c.counts, several, c.restingInOwnRange, c.sentReport, [...asideLines, ...moreLines(c.sentReport, c.gapReport, t), ...(stall !== undefined ? [stallLine(stall)] : [])], cutFile), ...(c.restore !== null ? restoreCostLines(c.restore) : [])];
  // What check 7 hands to the counts. Null when it found nothing that changes one: the counts are then what they were.
  const pricing: WitnessPricing | null = c.extraMisses.length === 0 && c.unvouched.size === 0 && c.charged.size === 0 && c.withheld.size === 0 && c.extraUnscored.length === 0 && c.lateDiff.size === 0 && c.gapScored.size === 0 ? null
    : {
      extraMisses: c.extraMisses, unvouchedMatches: c.unvouched, chargedElsewhere: c.charged, withheldDifferences: c.withheld, ...(c.extraUnscored.length > 0 ? { extraUnscored: c.extraUnscored } : {}), ...(c.lateDiff.size > 0 ? { lateDifferences: c.lateDiff } : {}),
      ...(c.gapScored.size > 0 ? { gapScored: c.gapScored } : {}),
    };
  if (c.failures.length > 0) {
    // A log that ends early is said first: it has an everyday cause and a remedy, and what else is missing follows from it.
    const first = c.failures.find((f) => f.code === 'RECEIPT_AFTER_HEAD') ?? c.failures[0]!;
    const codes = [...new Set(c.failures.map((f) => f.code))];
    // A failure whose narrowing word has a sentence of its own (the restore's three) is said in that sentence. Every other
    // line is what it always was: one fixed sentence per code.
    const own = (f: WitnessFailure) => (f.code === 'CUT_TOO_OLD' && age !== null ? tooOldMeaning(age) : f.why === 'written-again-before-the-cut' && f.row === undefined ? WRITTEN_AGAIN_WHOLE_RECORD : f.why === undefined ? undefined : WITNESS_FAIL_WHY_MEANING[`${f.code} [${f.why}]`]);
    const said = new Set([own(first) ?? WITNESS_FAIL_MEANING[first.code]]);
    const lines = [
      `${failureText(first)}: ${own(first) ?? WITNESS_FAIL_MEANING[first.code]}`,
      ...codes.filter((k) => (own(first) !== undefined || k !== first.code) && c.failures.some((f) => f.code === k && own(f) === undefined)).map((k) => `ALSO ${k}: ${WITNESS_FAIL_MEANING[k]}`),
      ...c.failures.flatMap((f) => { const s = own(f); if (s === undefined || said.has(s)) return []; said.add(s); return [`ALSO ${f.code}${f.why !== undefined ? ` [${f.why}]` : ''}: ${s}`]; }),
      ...(c.failures.length > 1 ? [`${c.failures.length} findings in all: ${c.failures.slice(0, WITNESS_LISTED).map(failureText).join('; ')}${c.failures.length > WITNESS_LISTED ? '; ...' : ''}`] : []),
      ...(holds.receipts === 0 ? ['This log holds no receipt at all.'] : []),
      ...partialLines.map((l) => `ALSO NOT VOUCHED FOR: ${l}`), ...looked,
    ];
    return { check: { id, name, status: 'fail', code: first.code, ...(first.seq !== undefined ? { seq: first.seq } : {}), ...(partials.length > 0 ? top(partials) : {}), witness, detail: lines.join('\n') }, pricing, countLine, age };
  }
  if (partials.length > 0) {
    const first = partials[0]!;
    return { check: { id, name, status: 'partial', code: first.code, ...(first.seq !== undefined ? { seq: first.seq } : {}), ...top(partials), witness, detail: [...partialLines, ...looked, ...limits].join('\n') }, pricing, countLine, age };
  }
  return { check: { id, name, status: 'pass', witness, detail: [...looked, ...limits].join('\n') }, pricing, countLine, age };
}
