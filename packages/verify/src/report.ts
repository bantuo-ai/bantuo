import { countPct, NO_FLOOR_WORDS, rateCounts, rateLine, TIMESTAMP, type ReceiptsFile } from '@bantuo/core';
import { cutLeadLines, type CutAge } from './cut.ts';
import { allImplementedPass, anyPartial, measuresReport, runVerification, type CheckOptions, type CheckResult, type MeasuresReport } from './checks.ts';
import { killSwitchLines, type KillSwitchReport } from './killswitch.ts';
import type { ManifestReport, NoRateReason } from './walk.ts';
import { parseExport, parseManifests } from './export-file.ts';
import { parseReceipts } from './receipts-file.ts';
import { contentHashLines, contentHashReport, type ContentHashReport } from './keyed.ts';
import { answersLines, answersReport, type AnswersReport } from './answers.ts';
import { WITNESS_NO_RECEIPT, WITNESS_NOTHING_TO_CHECK } from './witness.ts';

/**
 * The verifier's own version, printed on every report. Patch: wording only. Minor: it reads
 * something an earlier version refuses, or checks something new. 0.2.0 (12/3): reads the T4
 * fields of `ruling.recorded` (`hasContextNote`, `unsourcedMarks`), and a payload with a key
 * this version does not know now fails by naming the key (never its value). 0.3.0 (12/3, T4
 * P4): reads shown cards. A verdict with `showsRuling: true` lets its card be marked done with
 * no blind answer (core's `rulingIsShown`); an earlier verifier fails such an export at the mark.
 * 0.4.0 (12/3, T4 P5): reads export format 3 (outcomes, silent checks, epochs) and checks
 * draws (3), outcomes (8), silent rulings and cards (9) and adapted recommendations (10).
 * 0.5.0 (12/3, after the review of the ledger's sampler): reads vocabulary version 2 (the
 * event `epoch.abandoned`) and `item.observed.manifestListed`. Check 3 recomputes two more
 * conditions of eligibility from the log (`in-view`, `unlisted`) and reports an abandoned
 * epoch by name as not verifiable, never as passed. Check 9 is wider: no card names any
 * ruling of a silently ruled item and observation while the check is hidden. The counts
 * gain `abandoned` among the left-out.
 * 0.6.0 (12/3, after the review of the ledger's outcomes endpoint): check 8 dates a
 * `no-reply` by the RULING's own due time (its event's time plus the kind's declared
 * `dueDays`; core's `noReplyDueOf`), never by a card's due date, and fails a `check.drawn`
 * whose `dueAt` is not that time (`DRAW_DUE_NOT_RULINGS`). Check 9 and the counts follow
 * core's rule that a mismatch which can no longer be asked about is left out (`oneTapBar`).
 * 0.7.0 (12/3, with the ledger's adapting recommendation): reads `item.observed.patternFields`
 * and makes check 10 exact about the pattern key: it is the key the item's own row gives
 * (core's `itemPatternKey`), mutual line included; an invite that states no `mutuals` has none.
 * Still 0.7.0, after the review of 12/3 (PR #11487): check 10 follows core's rules for a
 * decided case (one per item and observation, none on an item ever held, a mark cannot
 * contradict a `gone`), reads the trigger guard from ANY observation of the item, caps a key
 * (`PATTERN_KEYED_MAX`), refuses a key under a manifest the ledger did not list
 * (`PATTERN_KEY_UNLISTED`) and requires one wherever it is due (`PATTERN_KEY_MISSING`).
 * 0.8.0 (12/3, T4 P5 piece I, as changed after its security review): reads `replay.run`
 * (the baseline replay's report of counts, under ONE tuple hash) and the optional `replays`
 * fold table of format 3. Check 11 is new: each report's arithmetic, that its manifest is in
 * the file and declares the kind, that a ruling of that kind stands in the log under its
 * tuple at most 30 days before it, and that no report of the same kind and tuple stands
 * inside 6 days before it. The noise floor of a kind and tuple is core's `noiseFloorOf` at
 * the time the counts are read: the LOWEST agreement among the group's reports of the last
 * 90 days under the group's current manifest. So a rate can now be printed, and a stated
 * one allowed, exactly where core's `checkRate` allows it with that floor; without a report
 * nothing changed.
 * 0.9.0 (12/4, after the second look: "the verifier must not take the ledger's word"). A new
 * status, PARTIAL, that is neither a pass nor a fail; the command exits 3 for it unless
 * `--allow-partial` is given. Check 1 also fails a log whose event times go back, and its
 * line now says plainly what a pass does not prove. Check 2 fails when the export's own
 * time, the stated counts' time or `--now` is before the log's last event, and core's fold
 * refuses a seat's event from a seat the log never created, revoked or let expire. Check 3
 * is stricter about epochs: each opens with the seed hash the one before it committed to
 * (`epoch.opened.nextSeedHash`, a required field now), closes only in a later week, is
 * followed at once by the next, and may not stay open past the second Monday after it
 * opened; a ruling outside any epoch fails unless an abandonment explains it; an item first
 * observed after the first epoch must have the id its key gives; an epoch abandoned after
 * its checks were scored is PARTIAL. A check of an epoch that has not closed is in no match,
 * miss or rate (core's `measures`). The verifier ships the hashes of the published pack
 * manifests: a check scored under any other is PARTIAL (check 8), and each manifest is
 * printed. A key that stands twice in one object makes a file unreadable. The export format
 * is still 3: no file with an epoch was ever written by a live ledger, so `epoch.opened`
 * changed in place.
 * 0.10.0 (12/4, the second round, after two reviews of 0.9.0). A verifier cannot by itself
 * catch a ledger that holds every seed and key and can hash a log again; that needs an
 * anchor outside the ledger (head receipts, an edge commitment to items: not built). So:
 * what it cannot stand behind is LEFT OUT BY EPOCH (core's `epochTaint`: the first epoch, an
 * abandoned one, the one after an abandonment, one at a changed rate; third round), never a
 * kind's whole rate and never for a stretch of time; the cheap routes are PARTIAL (any
 * abandonment; an abandoned epoch that held any drawn check; an epoch opened after one; a
 * new seed chain; rulings after an abandonment with no epoch; a week at rate 0; too many of
 * a seed's draws lost to late-dated rulings or a missing listed flag; items under a
 * manifest that is not on the list while an epoch draws); check 2 fails a stated rate the
 * verifier's own counts do not allow; check 3's line always says which epochs are left
 * out, what the seeds drew that was not eligible, and what a pass does not prove; the time
 * rule and the seat rule hold from a log's first `epoch.opened` on, with a note before it
 * (a back-step over 5 seconds fails there too), so an honest log from before the sampler
 * does not fail; and the accepted list is 0.2.0 and 0.3.0 until the ledger lists 0.4.0.
 * 0.11.0 (12/5, batch F5 of the second look). `replay.run` changed IN PLACE (no live log
 * holds one): it also says how many turns were started, dropped and ruled by one run only,
 * and check 11 refuses a report in which more than a quarter were (R3). The noise floor is
 * the lowest of ALL of a group's runs recorded in the last 90 days whatever their manifest,
 * and exists only when one ran under the current manifest (R2); the 90 days count from the
 * ledger's time of the report (R8). Check 11's floor line is core's own reading at the time
 * the counts are read (R7). Every percentage is printed with its counts, "14 of 20 (70.0%)",
 * and a rate is "above the floor" only past a margin that grows as the sample shrinks; a
 * rate below the floor is always printed (D1; the 5-point rule on either side is gone).
 * 0.11.1 (12/5, after the review of F5). The noise floor is POOLED: the agreed turns of
 * every run recorded in the 90 days over their turns (the lowest run, once there was a
 * margin, was the flattering choice). The margin is 1.645 standard errors of the difference,
 * computed as if the two figures shared one true rate (the usual test for whether two
 * proportions differ, one-sided at about one in twenty). The standings are symmetric:
 * "above" and "below" only past the margin; inside it, "not distinguishable" with the side
 * the raw figure fell on. A report of fewer than 20 turns fails check 11, which prints each
 * pooled run beside the sum. The rate line is core's one sentence (`rateLine`), the page's too.
 * 0.11.2 (12/5, after the second review of F5). The margin counts the floor as ONE run's
 * worth of turns (its largest run), because the edge's runs may replay the same turns: the
 * pooled turns are not independent ones. The line says so ("counting the floor as one run of
 * 26 turns"); a stated rate also states `floorLargestRun`.

 * 0.12.0 (12/5, batch F6 of the second look). Reads vocabulary version 3 (`adapt.started`,
 * `adapt.stopped`: check 10 follows the switch both ways) and `patternFields.sender`. Every
 * rate is printed with its LOWER BOUND (every drawn check that was left out, voided, held,
 * not observed, unanswered or lost to timing counted as a miss), and no headline rate when
 * more than a third of the drawn checks were never scored (D2, G4). What was kept out of the
 * sample on the ledger's own word is counted by core, as misses (G1, G2); the 10%/2
 * threshold only decides PARTIAL. More than one change of rate is PARTIAL (G3). A reply
 * after a `no-reply` match is a difference (D3). The door's 2-second margin and the ledger's
 * clock on a `no-reply` are recomputed in check 8 (O6, O7). Check 10 recomputes the window
 * under the rule of 12/5 (a card shown adapted, one case per sender, 90 days; D4), counts the
 * items that state no pattern fact and is PARTIAL above a tenth (A2), and says on its line
 * what it does not prove.
 * STILL 0.12.0 (12/5, the edge as witness, piece 4): the number is printed on the first line
 * of every report, and a log with no receipt must read byte for byte as it did, so it is
 * not raised here. What changed, for a log that holds receipts only: `--receipts <file>`
 * and check 7 (`witness.ts`); check 3 knows an item id made from an edge's nonce; a log with
 * checks drawn before its first receipt is PARTIAL for good (`CHECKS_BEFORE_FIRST_RECEIPT`).
 * The one change for every log: `DRAWS_LOST_TO_TIMING` names receipts only where the log
 * holds one.
 *
 * NOT A NEW VERSION (12/7, the keyed content hash): this build also reads export FORMAT 4
 * (format 3 under another number, written for a log in which an item says `contentKeyed`)
 * and, through core, the optional `item.observed.contentKeyed`. The number was left at 0.12.0
 * because it is the first line of every report; the piece that counts keyed and unkeyed
 * observations takes the next one.
 * 0.13.0 (12/8, the keyed content hash, the verifier's part). The number that was owed: this
 * version reads export format 4 and `item.observed.contentKeyed`, which the first build
 * numbered 0.12.0 refuses ("a newer export (format 4)"). So the first line of EVERY report
 * changes, and for a log that holds neither a marked observation nor a receipt nothing else
 * does: text, JSON and exit code are what THE BUILD BEFORE THIS ONE gave. (0.12.0 named
 * several builds; see the notes above. Nothing is claimed here about the earlier ones.) New, for a log that holds one or the other only: the
 * COUNT (`keyed.ts`; `contentHashes` in the JSON report): how many observations say their
 * content hash is keyed by the edge and how many do not, with the day of the last that does
 * not, and what an unkeyed hash gives away; with `--receipts`, the same for the items the
 * file records. Informational: no check, status or exit code reads it. And one finding, on
 * check 7: an observation that a request with a receipt wrote without the marker is PARTIAL
 * (`UNKEYED_UNDER_RECEIPT`, `witness.ts`), with a receipts file or without one. A ledger
 * that issues receipts refuses such a request, so no honest log holds one.
 *
 * STILL 0.13.0 (the edge as witness, piece 5a): the number is raised by the last part of
 * piece 5, not here. New: `--receipts` several times (one file per install of the edge),
 * `--all-installs` (the person's word that the files are every install) and check 7's step
 * 7g (`witness.ts`). No count and no rate changes. A log with no receipt and a run with no
 * file read byte for byte as they did; a run with ONE file and no `--all-installs` too,
 * but for what the README lists under this version (one "not checked" clause that is now
 * checked, one count that is judged after matching, and the new findings where their case
 * is met).
 *
 * STILL 0.13.0 (piece 5b). For a run with a receipts file against a log that holds receipts
 * only: check 7's step 7i sorts what the edge sent and the log does not hold into rightly
 * refused, waiting (`SENT_WAITING`) and not taken (`SENT_NOT_TAKEN`), in place of
 * `UNRECORDED_NOT_CHECKED`; what was not taken, and what rests on a seat no file vouches for,
 * is PRICED in the counts this report prints (core's `MeasuresInput.witness`; check 2 still
 * compares the export's stated counts without it); a retired install's file
 * (`SEAT_EVENT_AFTER_RETIREMENT` with `--all-installs`); only a STATED lost journal moves
 * the point `--all-installs` fails from; an item entry's clear `channel` and `kind` are read;
 * what the person can cure is said first. A log with no receipt and a run with no file read
 * byte for byte as they did.
 *
 * 0.14.0 (the edge as witness, piece 5e: the last part of piece 5, and the number that was owed
 * since 5a). The first line of every report changes. FOR EVERY LOG, with a receipts file or
 * without one: check 8 holds a new rule of the log itself, the rule on voids (`walk.ts`): a
 * `ruling.voided` stands directly after the observation that changed its item, and a changed
 * observation leaves no ruling of its item standing (`VOID_NOT_AT_CHANGE`, `CHANGE_NOT_VOIDED`).
 * Every build of the ledger writes its voids that way, so an honest log reads as it did. For
 * a log that HOLDS RECEIPTS, with a file or without one, the last clause of check 3's line no
 * longer says the times are "not checked against your edge's clock in this version": it says
 * where they are compared (check 7, with the receipts file). A run with no receipts file
 * changes in nothing else.
 * WITH A RECEIPTS FILE: the TAIL (what stands after the newest receipt the files hold) is in
 * no count: the counts are read at that receipt (`TAIL_NOT_COUNTED`, curable, in place of
 * `TAIL_NOT_WITNESSED`); the ANSWERS SUMMARY is printed after the counts (`answers.ts`); a
 * match on a ruling held across a week's turn into a week whose seed draws it is not counted
 * when the first week's seed does not; a changed item held across a turn is charged like a
 * new one; an outcome recorded by a seat no file knows is priced; `RECORD_ENDS_EARLY`.
 *
 * 0.15.0 (the edge as witness, piece 6, the verifier's part: THE CUT EXPORT). The first line of every report changes, and
 * so does the list of formats in the "not a readable export" and "newer export" messages. FOR A WHOLE EXPORT (formats 1 to
 * 4), with a receipts file or without one, NOTHING ELSE CHANGES: text, JSON and exit code are what 0.14.0 gave. New:
 *   - it reads export FORMAT 5, the cut export (`export-file.ts`, `cut.ts`): format 4 plus `cut`, which names the file's
 *     last event. 0.14.0 answers such a file with its one-line "a newer export (format 5)";
 *   - it reads a receipts file that says when it was written (`exportedAt`, core's `ReceiptsFile`), which 0.14.0 refuses
 *     ("a key this verifier does not know ... Update the verifier"). A file without the key still reads;
 *   - for a cut file only: every time is read at the cut (`--now` is set aside and said); check 3 fails a file that does
 *     not end at a week's edge (`CUT_NOT_AT_WEEK_EDGE`); check 7 sets aside the receipts the edge was given after the
 *     newest one the cut holds, row by row, with the guard against a stretch written again; the cut's AGE is read on the
 *     edge's own clock (`CUT_NOT_BOUNDED` on check 1, PARTIAL; `CUT_HELD_BACK`, PARTIAL, and `CUT_TOO_OLD`, FAIL, on check
 *     7); the report's first lines say that the file is cut and how old; the counts lead with the lower bound.
 * No ledger writes format 5 yet: that is the next piece, behind a switch that is off by default.
 *
 * 0.15.1 (piece 6e, the ledger's part: wording only). ONE line changes, and the version on line 1; no check, status, code,
 * JSON key or exit code does. `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]` no longer says "set both to network
 * time; the next pair of files reads right": rows already written keep their times, so the line now says what does mend
 * the report (an export that reaches the missing receipt; each file alone meanwhile) and why the verifier cannot take the
 * difference between two computers' clocks out by itself (`cut.ts`, `CUT_CLOCKS_ALLOWANCE_DAYS`). A ledger can write
 * format 5 from this piece on, behind a switch that is off by default.
 *
 * 0.16.0 (piece 6f; the founder's decision of 12/7). ONE NUMBER changes, and the words that state it: the allowance for
 * two computers' clocks in `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]` is FOUR days, where it was two
 * (`cut.ts`, `CUT_CLOCKS_ALLOWANCE_DAYS`). A minor version and not a patch, because a result can change: two receipts
 * files beside a cut export whose times are more than two and at most four days apart failed that rule and no longer do.
 * Nothing else changes: no other check, code, JSON key or exit code; every whole export (formats 1 to 4) reads as it did.
 * The 54 and 68 days of the cut's age stay as they are (decided the same day).
 *
 * 0.17.0 (the copy guard, piece CG-v; design `2026-12-10-t4-f7-copy-guard-design.md`, the founder's decisions of 12/8). A
 * minor version, not folded into 0.16.0 (which is not published yet): 0.16.0 is reviewed and documented as "one number
 * changes, every whole export reads as it did", and these rules change results on logs that already exist. What changes,
 * and only for a receipts file given here:
 *   - THE HOLD RULE (`GAP_HOLD_DRAWN`, PARTIAL): a hold that stands in the stretch a `gap` row excuses exempts no later
 *     draw; a later ruling on that item that its week's seed draws, with no silent check, is one miss in the rate. A hold
 *     request of a given record after the stretch vouches for the item's hold from then on.
 *   - THE OUTCOME RULE: an outcome that stands in such a stretch scores no check by itself; the first outcome a receipts
 *     file sent after the stretch does, as of that entry's own `observedAt` (also when the ledger answered it `known` for
 *     the same ruling, outcome and basis: the pin), the 30 days from the ruling's first sending. The same for a check the
 *     log left out as held by a hold in the stretch (fix rounds 1 and 2: holds only, not voids). Re-scored, never added (core's `gapScored`).
 *   - a row the edge closed `EDGE_NEVER_SENT` or `EDGE_RECORD_BEHIND`, that the log holds nothing for, is read as never
 *     sent (an older verifier charges what it carried); a stopped outcome so closed that differs from its ruling stays in
 *     the lower bound (Q10 a+); `EDGE_RECORD_BEHIND` rows are printed as one line, never a finding.
 * A log with no `gap` row and no such row reads as 0.16.0 read it, but for the version line. Publish this verifier before
 * any edge that writes those codes.
 *
 * 0.18.0 (the queue skip line; cutover piece B1, 12/10; its codes widened the same day, before it was published:
 * `section_unread`, `speaker_unknown`, `duplicate_ref`, and the `notRead` sections). A minor version: it reads something every earlier version
 * refuses. It reads core's vocabulary version 5 (`skips.reported`: one sweep's skipped page elements, codes and counts) and
 * a receipts file whose rows post to `/v1/skips` with a `skips` entry. Check 2 folds the event (core's reducer: its seat,
 * its key, its time; no fold row); check 7 matches it like a replay report (by run id and digest, both ways: an event of
 * the seat with no entry is `SEAT_EVENT_NOT_SENT`, an entry recorded and missing is `SENT_NOT_IN_LOG`), and a report not
 * taken changes no count. A log or file without it reads exactly as under 0.17.0, but for the version line. A newer
 * vocabulary than this verifier reads is now named in one line ("a newer export (event vocabulary N)").
 * 0.17.0 AND EVERY EARLIER VERSION REFUSE a log that holds the event (its header says vocabulary 5: "cannot verify: not a
 * readable export", no check run, "result: FAILED", exit 1) and a receipts file that holds such a row (its route is not in
 * their closed list: "not readable", exit 2). No check fails, but the first reads as FAILED to the person. Publish this
 * verifier before any ledger turns BANTUO_SKIP_LINE on.
 *
 * 0.19.0 (GAP-200, 12/11): check 7 says PARTIAL `LOG_HOLDS_NO_RECEIPT` for a log with no receipt unless `--no-receipts`
 * is given (README). Published.
 *
 * 0.20.0 (GAP-193(e), the kill switch, 12/11). A minor version: it reads something every earlier version refuses. It
 * reads core's vocabulary version 6 (`killswitch.on`, `killswitch.off`: person events, one row per scope in the new
 * `killSwitches` fold, carried by an export only when it has a row). Check 2 folds them with core's reducer, which also
 * holds a ruling recorded under a switch to the verdict table's row 3 (a card for the reason `killswitch`, not shown) and
 * refuses its draw. Check 3 recomputes eligibility with the switch read from the log (`eligible`'s `killSwitch`, reason
 * `killswitch`), where every earlier version passed the constant `false`: a ruling the switch kept out of the sample is
 * no longer `DRAW_MISSING`. A log without either event reads exactly as under 0.19.0, but for the version line. 0.18.0
 * and 0.19.0 refuse a version-6 log whole in one line ("a newer export (event vocabulary 6)", no check run, exit 1).
 * Publish this verifier before any ledger writes a kill-switch event.
 * STILL 0.20.0 (unpublished; fix rounds 1 and 2 of #12257, then the review's plan reads): the report lists every stop
 * window; check 3 is PARTIAL on late seat writes, on a switch that keeps more than a tenth of the draws out, and on more than
 * one window with writes in an epoch; and with a receipts file whose edge journals its PLAN READS (the receipts file's
 * `plan` rows, core's `PLAN_READ_SAW`), those guesses give way to exact rules: `KILL_SWITCH_WINDOW_UNSEEN` (PARTIAL),
 * `KILL_SWITCH_SEAT_WRITES` by the write's own plan read, and `KILL_SWITCH_PLAN_CONTRADICTS_LOG` (FAIL). A verifier before
 * 0.20.0 refuses a receipts file that holds a `plan` row ("not readable", exit 2), so this verifier is published before the
 * edge that writes them.
 *
 * 0.21.0 (cutover gap C6, re-draft from a note; 12/12). A minor version: it reads something every earlier version refuses.
 * It reads core's vocabulary version 7 (`draft.redraft_requested`, a person event; `draft.redrafted`, a seat event; ids, a
 * version, a request number and a closed result word: the note and the new draft are content, which an export never
 * carries) and a receipts file whose rows post to `/v1/redrafts` with a `redraft` entry. Check 2 folds both with core's
 * reducer (the card row's `redraft` state: one open request at a time, on the version shown, at most three per card, an
 * answer only to the open request, content exactly when a draft was made). Check 7 matches a re-draft like a skips report
 * (by card, request and digest, both ways: a re-draft of the seat with no entry is `SEAT_EVENT_NOT_SENT`, an entry
 * recorded and missing is `SENT_NOT_IN_LOG`), and one not taken changes no count. A log or file without them reads exactly
 * as under 0.20.0, but for the version line. 0.18.0 to 0.20.0 refuse a version-7 log whole in one line ("a newer export
 * (event vocabulary 7)", exit 1) and a receipts file with a `/v1/redrafts` row ("not readable", exit 2). Publish this
 * verifier before any ledger turns BANTUO_REDRAFT on.
 * STILL 0.21.0 (unpublished; cutover gap C7, edit on the card): vocabulary 7 also gives a payload to `draft.edited`, a
 * PLANE event (the person's edit saved on the card: ids, the draft version, the edit's number, the class and the
 * distance; the text is content). Check 2 folds it (the card row's `edit` state: of the version the card shows, numbered
 * in turn, text exactly when not `as-written`, the class agreeing with the distance). The class itself is the ledger's
 * word: the verifier has no text to recompute it. It is not a seat's write, so check 7 does not read it. Publish this
 * verifier before any ledger turns BANTUO_REDRAFT or BANTUO_CARD_EDIT on.
 *
 * 0.22.0 (12/14, the queue close for answered cards). A minor version: it reads something every earlier version refuses.
 * It reads core's vocabulary version 8 (`card.closed`: a PLANE event, the ledger's close of an open, unheld card whose item
 * the person already answered in the channel by hand; ids, a closed reason word, the dropped-check flag and the seat that
 * asked; no content). Check 2 folds it with core's reducer: only an open card that is not held and not a one-tap card, on an
 * X item, never while a kill switch covers X, at the word of a seat live at the event's time (the route is not witnessed,
 * so this rule is what holds the ledger to it); an unanswered blind check dropped exactly as on expiry. It is not the person's act: no answer, mark, case or count reads it.
 * It is not a seat's write and its route is not witnessed, so check 7 does not read it. A log without it reads exactly as
 * under 0.21.0, but for the version line. 0.18.0 to 0.21.0 refuse a version-8 log whole in one line ("a newer export
 * (event vocabulary 8)", exit 1). Publish this verifier before any ledger turns BANTUO_CARD_CLOSE on.
 *
 * 0.23.0 (12/15, founder: the X pack on the list). It accepts the X pack's manifest, `pack-x` 0.1.0 (`manifest-list.ts`),
 * which the ledger has listed since the X pack was released (12/14). Nothing else changes. Under 0.22.0 the same log's X
 * items print that manifest as "NOT on this verifier's list" (every implemented check still passes while no epoch draws);
 * under 0.23.0 it is on the list, so while an epoch draws an X item must say `manifestListed` (the ledger writes it for a
 * manifest on its own list) and a check scored under it counts toward its kind's rate.
 *
 * 0.24.0 (12/22, per-party keys P4: erase one third party). A minor version: it reads something every earlier version
 * refuses. It reads core's vocabulary version 9 (`key.shredded`: a party's key was destroyed; the key's random id and the
 * act's hashes, nothing of the party and no item). Check 2 folds it: the event's key names the key destroyed; the person's
 * erase carries its act and assertion; the ledger's own (an erase applied again) stands only in a log with a `log.restored`.
 * It moves no count and no row, and it is not a seat's write, so check 7 does not read it. That the content is gone is the
 * ledger's word: a log cannot prove a key was destroyed everywhere. 0.18.0 to 0.23.0 refuse a version-9 log whole in one
 * line ("a newer export (event vocabulary 9)", exit 1). Publish this verifier before any ledger turns BANTUO_PARTY_ERASE on.
 */
export const VERIFIER_VERSION = '0.24.0';

export interface Report {
  verifier: string;
  personId: string | null;
  /** Every implemented check PASSES: none failed and none is partial. */
  ok: boolean;
  /** No check failed, and at least one is PARTIAL (V8). `ok` is then false. */
  partial: boolean;
  /** Every manifest the log's items name: id, version, hash, and whether this verifier accepts it (V5). */
  manifests?: ManifestReport[];
  problem?: string;
  /**
   * The run was REFUSED before any check: the receipts file cannot be read, is of another
   * version, or is another person's. Not a finding about the log: the command exits 2.
   */
  refused?: true;
  /** Which file was refused. */
  refusedFile?: 'receipts';
  /**
   * Piece 6, a CUT export (format 5) only: where the file ends (`seq`), and what the receipts files say of how old the cut
   * is (`age`; null when check 7 could not run). Printed first, before check 1. `at` is deliberately not here: the cut's
   * own time is the ledger's word and is not what the age is read from.
   */
  cut?: { seq: number; age: CutAge | null };
  checks: CheckResult[];
  /** Format 3 only: the counts of the events, as the verifier computes them. Printed; check 2 compares any the export states. */
  measures?: MeasuresReport;
  /**
   * Only for a log that holds a marked observation (`contentKeyed`) or a receipt: how many observations are keyed by the
   * edge and how many are not (`keyed.ts`). A count: no check, status or exit code reads it.
   */
  contentHashes?: ContentHashReport;
  /**
   * Piece 5e, only with a usable receipts file whose newest receipt stands in the log: the person's own answers as the log
   * records them, week by week (`answers.ts`). Shown so the person can check them: no check, status or exit code reads it.
   */
  answers?: AnswersReport;
  /**
   * 0.20.0 (GAP-193(e), F1), only for a log that holds a kill-switch event: every window (a stop the log says the person
   * made), with the items and rulings a seat wrote inside it on the channels it covers (`killswitch.ts`). Past the grace,
   * check 3 is PARTIAL (`KILL_SWITCH_SEAT_WRITES`).
   */
  killSwitch?: KillSwitchReport;
}

export interface VerifyOptions {
  /** `--now`: the time the counts are read at (a timestamp). Default: the export's `exportedAt`. */
  now?: string;
  /** `--manifests`: the text of a file of pack manifests. */
  manifestsText?: string;
  /** `--receipts`: the text of the edge's receipts file (`bantuo-edge receipts export`). */
  receiptsText?: string;
  /** `--receipts` given several times: the text of each file, in the order given (one per install of the edge). Read after `receiptsText`. */
  receiptsTexts?: readonly string[];
  /** `--all-installs`: the person's word that the receipts files given are every install of the edge they have run on this ledger. */
  allInstalls?: boolean;
  /** GAP-200, `--no-receipts`: the person's word that their edge never got a receipt from this ledger. Not with `--receipts`. */
  noReceipts?: boolean;
}

/** Said when two receipts files are the same record: the same file twice, or two exports of one install. */
export const SAME_RECORD_TWICE = 'are the same record: the same file given twice, or two exports of one install of the edge. Give each install\'s file once (its newest export)';
/**
 * Said when two receipts files BEGAN AS ONE RECORD AND THEN WENT SEPARATE WAYS: they share their first rows and neither
 * goes on from where the other ends. One install keeps one journal, so this is a COPIED DATA FOLDER (the folder was copied
 * to another computer, or put back from a backup while the copy went on) and both copies kept running. No way of joining
 * them is built, so the message says the cause and what is true of each choice.
 */
export const RECORD_DIVERGED = 'began as ONE record and then went separate ways: they share their first rows, and neither goes on from where the other ends. The usual cause: the edge\'s data folder was copied to another computer (or put back from a backup while the copy kept running), and both copies went on sweeping with the same sign-in. One install keeps one journal; this verifier cannot use both of these, and no command joins them. What to do: (1) stop one of the copies for good (on that computer: bantuo-edge witness retire --no-hello; without --no-hello the retiring copy says one more hello, which is one more thing the kept copy\'s record has no row for). (2) On the copy you KEEP, say that its record has a gap: bantuo-edge witness gap; then run one sweep there and export its receipts file again. (3) Run this with that file only, without --all-installs. What that gives: what the stopped copy sent while both were running stands in this log in your seat\'s name with no row in the file you give. The gap row excuses ONE stretch of it: what the stopped copy sent after the kept copy\'s last request before you said so. When that is all of it, check 7 is then PARTIAL (WITNESS_GAP): not a pass, and not a failure. If the two copies took turns, what the stopped copy sent between EARLIER requests of the kept copy is not excused: it FAILS (SEAT_EVENT_NOT_SENT), and so does everything without step 2. That failure would be the copy\'s doing, not the ledger\'s, and this verifier cannot tell the two apart. If it stays, there are two ways on. EITHER retire BOTH copies (each with bantuo-edge witness retire --no-hello, and BEFORE the new folder\'s first sweep) and start again in a NEW, empty data folder with the same sign-in, and from then on give this verifier that new install\'s receipts file only: what the two copies sent is then reported as not witnessed (check 7 is PARTIAL, SEAT_NOT_WITNESSED or WITNESS_STARTS_LATE: not a pass, and not a failure), and everything the new install sends is witnessed. OR run this with no receipts file (check 7 then says RECEIPTS_NOT_CHECKED: nothing is witnessed, and nothing fails because of the copy). Either way your record does not witness the log for that stretch';

export function verifyText(text: string, opts: VerifyOptions = {}): Report {
  const cannot = (problem: string): Report => ({ verifier: VERIFIER_VERSION, personId: null, ok: false, partial: false, problem, checks: [] });
  if (opts.now !== undefined && !TIMESTAMP.test(opts.now)) return cannot('--now is not a timestamp (such as 2026-12-03T00:00:00Z)');
  const run: { now?: string; manifests?: NonNullable<CheckOptions['manifests']>; receipts?: NonNullable<CheckOptions['receipts']>; allInstalls?: true; noReceipts?: true } = {};
  if (opts.now !== undefined) run.now = opts.now;
  if (opts.manifestsText !== undefined) {
    const m = parseManifests(opts.manifestsText);
    if (!m.ok) return cannot(m.problem);
    run.manifests = m.manifests;
  }
  const p = parseExport(text);
  if (!p.ok) return cannot(p.problem);
  const texts = [...(opts.receiptsText !== undefined ? [opts.receiptsText] : []), ...(opts.receiptsTexts ?? [])];
  // A receipts file that cannot be used is refused before any check runs, and says nothing about the log (exit 2).
  const refuse = (problem: string): Report => ({ verifier: VERIFIER_VERSION, personId: p.file.personId, ok: false, partial: false, problem, refused: true, refusedFile: 'receipts', checks: [] });
  // The person's word about the files given: with no file there is nothing for it to be about. Not a finding about the log.
  if (opts.allInstalls === true && texts.length === 0) return refuse('--all-installs says the receipts files given are every install of your edge, and no receipts file was given. Give each install\'s file with --receipts');
  // GAP-200: the word that the edge never got a receipt cannot stand beside a receipts file.
  if (opts.noReceipts === true && texts.length > 0) return refuse('--no-receipts says your edge never got a receipt, and a receipts file was given. Give one or the other');
  if (opts.noReceipts === true) run.noReceipts = true;
  if (texts.length > 0) {
    // Each file is read alone, and every one must be this person's. With several, a refusal says which (in the order given).
    const which = (i: number) => (texts.length > 1 ? `receipts file ${i + 1}: ` : '');
    const read: ReceiptsFile[] = [];
    for (let i = 0; i < texts.length; i++) {
      const r = parseReceipts(texts[i]!);
      if (!r.ok) return refuse(`${which(i)}${r.problem}`);
      if (r.file.personId === null) return refuse(`${which(i)}the receipts file names no person (its edge never had an answer from a ledger), so it cannot be checked against any log. Run a sweep or \`bantuo-edge hello\`, then export the receipts file again`);
      if (r.file.personId !== p.file.personId) return refuse(`${which(i)}the receipts file is another person\'s: its person is not the person of this export`);
      read.push(r.file);
    }
    // One install, one file. Two files that end on the same row, or share any row (a row's link is made from every row
    // before it, so only two exports of ONE record share one), would have each request counted and claimed twice.
    const links = new Map<string, number>();
    for (let i = 0; i < read.length; i++) {
      const f = read[i]!;
      const own = new Set([f.head, ...f.rows.map((row) => row.link)]);
      for (const l of own) {
        const other = links.get(l);
        if (other === undefined) continue;
        // The same record (one file is the other, or an older export of it: the shorter one's last row is a row of the
        // longer), or two records that share a beginning and then differ: a copied data folder. Each is named for what it is.
        const [short, long] = read[other]!.rows.length <= f.rows.length ? [read[other]!, f] : [f, read[other]!];
        const oneRecord = short.rows.length === 0 || long.rows[short.rows.length - 1]?.link === short.head;
        return refuse(`receipts files ${other + 1} and ${i + 1} ${oneRecord ? SAME_RECORD_TWICE : RECORD_DIVERGED}`);
      }
      for (const l of own) links.set(l, i);
    }
    run.receipts = read.length === 1 ? read[0]! : read;
    if (opts.allInstalls === true) run.allInstalls = true;
  }
  const { checks, noRate, manifests, pricing, countLine, cutAge, killSwitch } = runVerification(p.file, run);
  // The counts as the verifier itself reads them: the log's, with what check 7 found against the receipts file(s) priced in,
  // and (piece 5e) read at the newest receipt those files hold: what stands after it is in no count.
  const counts = p.file.formatVersion >= 3 ? measuresReport(p.file, run, noRate, pricing, countLine) : null;
  const contentHashes = contentHashReport(p.file.events, run.receipts ?? null);
  const answers = countLine === null ? null : answersReport(p.file.events, countLine.count, countLine.unbound,
    counts === null ? null : { awaiting: counts.kinds.reduce((n, k) => n + k.silent.awaitingAnswer, 0), unanswered: counts.kinds.reduce((n, k) => n + k.silent.unanswered, 0) }, countLine.retiredOnly === true);
  return {
    verifier: VERIFIER_VERSION, personId: p.file.personId, ok: allImplementedPass(checks), partial: anyPartial(checks),
    ...(p.file.cut !== undefined ? { cut: { seq: p.file.cut.seq, age: cutAge } } : {}), checks,
    ...(p.file.formatVersion >= 3 && manifests.length > 0 ? { manifests } : {}), ...(counts ? { measures: counts } : {}),
    ...(answers ? { answers } : {}),
    ...(contentHashes ? { contentHashes } : {}),
    // 0.20.0 (GAP-193(e), F1): only for a log that holds a kill-switch event, so every other report is as it was.
    ...(killSwitch ? { killSwitch } : {}),
  };
}

/** Why this verifier gives a kind no rate, in fixed words (see check 8's PARTIAL line). Every other loss is by epoch: the "left out" count. */
export const NO_RATE_TEXT: Record<NoRateReason, string> = {
  'manifest-not-on-list': 'a check of this kind was scored under a manifest that is not on this verifier\'s list',
};

/** The counts, two lines a kind. A rate is printed only when core's `checkRate` allows one. */
function measuresLines(m: MeasuresReport, cutOwnWord: 'no-file' | 'none-used' | null = null): string[] {
  const lines: string[] = [];
  for (const k of m.kinds) {
    const s = k.silent;
    const name = `${k.channel}/${k.kind} ${k.tupleHash.slice(0, 8)}`;
    // D1 (12/5): the counts beside every percentage, and "above the floor" only past core's margin (core's `rateLine`, the page's words too).
    // S-5 (after the review of F6): this report hides nothing, so it also says the bound with the checks still inside their 30 days counted as misses.
    const withOpen = k.rate.shown && s.openVouched > 0
      ? `; and with the ${s.openVouched} ${s.openVouched === 1 ? 'check' : 'checks'} still inside their 30 days counted as misses: ${countPct(k.rate.lowerBound.matches, k.rate.lowerBound.drawn + s.openVouched)}` : '';
    // A headline figure that leaves out checks drawn before the first receipt is pointed at its lower bound, before the figure itself.
    const readBound = k.rate.shown && k.rate.headline && (s.drawnBeforeReceipt ?? 0) > 0
      ? ` (READ WITH ITS LOWER BOUND, ${countPct(k.rate.lowerBound.matches, k.rate.lowerBound.drawn)}: the matched figure leaves out the ${s.drawnBeforeReceipt} drawn before this log's first receipt, and the bound counts each of them as missed)` : '';
    const rate = k.rate.shown
      ? `rate${readBound}: ${rateLine(k.rate)}${withOpen}`
      : Object.hasOwn(NO_RATE_TEXT, k.rate.reason) ? `no rate: ${NO_RATE_TEXT[k.rate.reason as NoRateReason]}`
        : `no rate: ${k.rate.reason} (${k.rate.scored} of ${k.rate.needed} scored)${k.rate.reason === 'no-noise-floor' && k.noFloor !== undefined ? `: ${NO_FLOOR_WORDS[k.noFloor]}` : ''}`;
    // The edge as witness: named only when there is one, so the line of a log with no receipt is the line it was.
    const beforeReceipt = (s.drawnBeforeReceipt ?? 0) > 0 ? `${s.drawnBeforeReceipt} drawn before this log's first receipt (in no match, miss or headline rate, for good; each counted as missed in the lower bound), ` : '';
    // In a log that holds a receipt a ruling is also lost when its item was not sent after one that covers the epoch's seed (core's `unanchored`).
    const lostHow = m.witnessed === true ? 'dated late, not sent after a receipt that covers the epoch\'s seed, not listed, or after another ruling on the same observation' : 'dated late, not listed, or after another ruling on the same observation';
    // Piece 5b: what check 7 found against the receipts file(s). Each is named only when there is one, so every other line is the line it was.
    const withheld = (s.withheldMisses ?? 0) > 0 ? ` (${s.withheldMisses} of them ${s.withheldMisses === 1 ? 'is a check' : 'are checks'} whose differing outcome your edge sent and the ledger did not take)` : '';
    const unvouched = (s.unvouchedMatches ?? 0) > 0 ? `${s.unvouchedMatches} that would be a match and ${s.unvouchedMatches === 1 ? 'rests' : 'rest'} on something no receipts file vouches for (in no match or headline rate; each counted as missed in the lower bound), ` : '';
    // A ruling the ledger took a week late is said in its own words: it WAS taken.
    const dodged = s.dodgedMisses ?? 0;
    // And one a restore of the ledger lost (piece 5c): the ledger HAD told the edge it held it.
    const restored = s.restoreMisses ?? 0;
    // And one written into a week the ledger had left open past its Monday turn (piece 5d): it WAS taken, in the wrong week.
    const turned = s.turnMisses ?? 0;
    // And one drawn as if not held, because the only hold on its item stood in a gap's stretch (the copy guard, 0.17.0).
    const gapHeld = s.gapHoldMisses ?? 0;
    const untaken = (s.witnessMisses ?? 0) - dodged - restored - turned - gapHeld;
    const lateOutcome = (s.lateOutcomeMisses ?? 0) > 0 ? ` (${s.lateOutcomeMisses} of them ${s.lateOutcomeMisses === 1 ? 'is a check' : 'are checks'} this log left out as late, whose differing outcome your edge first sent inside the 30 days)` : '';
    const neverDrawn = (s.witnessUnscored ?? 0) > 0 ? `${s.witnessUnscored} the seed draws that ${s.witnessUnscored === 1 ? 'was' : 'were'} never drawn because a hold no receipts file vouches for stood on the item (in no match, miss or headline rate; each counted as missed in the lower bound), ` : '';
    const notTaken = (restored > 0 ? `${restored} lost when the ledger was put back from a backup (the ledger had told your edge it held ${restored === 1 ? 'it' : 'them'}), that the seed of the week your edge first sent ${restored === 1 ? 'it' : 'them'} in draws or whose seed cannot be had from this log, each counted as missed in the rate, ` : '')
      + (untaken > 0 ? `${untaken} sent by your edge, not taken by the ledger, that the week's seed draws (or whose week was abandoned), each counted as missed in the rate, ` : '')
      + (dodged > 0 ? `${dodged} not taken when your edge first sent ${dodged === 1 ? 'it' : 'them'} and recorded in a later week, that the first week's seed draws, each counted as missed in the rate, ` : '')
      + (turned > 0 ? `${turned} recorded in a week the ledger turned late or early by your edge's clock, that the seed of the week ${turned === 1 ? 'it belongs' : 'they belong'} to draws, each counted as missed in the rate, ` : '')
      + (gapHeld > 0 ? `${gapHeld} drawn as if not held, because the only hold on ${gapHeld === 1 ? 'its item' : 'their items'} stands in the stretch a gap row of your record excuses (GAP_HOLD_DRAWN), each counted as missed in the rate, ` : '');
    // Piece 6: in a cut file the newest weeks count agreements at once and differences only when answered, so the bound is printed BEFORE the headline.
    if (m.cut !== undefined) {
      const lb = k.rate.shown ? k.rate.lowerBound : rateCounts(k.silent);
      lines.push(`counts  ${name}  LOWER BOUND FIRST (this export is cut): ${lb.drawn === 0 ? 'no check was drawn in a week that counts' : `${countPct(lb.matches, lb.drawn)} of the drawn checks matched, with every drawn check that was not scored counted as a miss`}. Read this before the matched figure on the next line`);
    }
    lines.push(`counts  ${name}  checked silently: ${s.matches} matched, ${s.misses} missed${withheld}${lateOutcome}, ${notTaken}${unvouched}${neverDrawn}${s.waitingForEpoch} waiting for the epoch to close (in no match, miss or rate), ${s.leftOutEpoch} left out: epoch not vouched for (in no match, miss or rate, for good), ${beforeReceipt}${s.agentRight} agent right, ${s.awaitingAnswer} awaiting an answer, ${s.unanswered} unanswered, ${s.open} open, ${s.notObserved} not observed, left out ${s.leftOutHeld} held ${s.leftOutVoided} voided ${s.leftOutLate} late, ${s.leftOutAbandoned + s.abandonedOther} abandoned, counted as missed in the rate, ${s.lostToTiming} rulings the seed draws that were never drawn (${lostHow}), each counted as missed in the rate; of the ${s.leftOutVoided} voided, ${s.voidedThenOutcome} had an outcome after the void; ${s.repliedAfterNoReply} matched on no reply and then replied (a difference now); ${rate}`);
    const a = k.shown;
    lines.push(`counts  ${name}  approved when shown (not checks, never a rate): ${a.rulings} shown, ${a.proposals.same} same, ${a.proposals.different} different, ${a.markedNotObserved} marked and not observed, ${a.marksThatDiffer} marks that differ`);
  }
  // Piece 5e: with a receipts file the counts are read at the newest receipt it holds, and say so.
  const head = m.readAt === undefined ? `counts as of ${m.now}`
    : `counts as of ${m.now}, the time of the newest receipt your edge holds (seq ${m.readAt.seq}): ${m.readAt.eventsAfter === 0 ? 'nothing stands in this log after it' : `the ${m.readAt.eventsAfter} ${m.readAt.eventsAfter === 1 ? 'event that stands' : 'events that stand'} in this log after it ${m.readAt.eventsAfter === 1 ? 'is' : 'are'} in no count below`}${m.readAt.nowSetAside === true ? ' (--now is not used with a receipts file: no receipt of yours binds anything later than that)' : ''}`;
  if (m.cut === undefined) return lines.length > 0 ? [head, ...lines] : [];
  // Piece 6, a cut file. With no receipts file the counts are read at the cut's own time, and `--now` is set aside.
  const cutHead = m.readAt !== undefined ? head : `counts as of ${m.now}, the time of this cut export's last event (seq ${m.cut.seq})${m.cut.nowSetAside === true ? ' (--now is not used with a cut export: the file holds nothing after its cut, so a later time would only age what the cut hides the answers to)' : ''}`;
  const why = 'counts  THIS EXPORT IS CUT: each kind\'s LOWER BOUND is printed first. In the last weeks before a cut a check that agrees is a match at once, and one that differs is a miss only when you answer; your answer may stand after the cut. So the matched figure of those weeks reads high, and the lower bound does not';
  const waiting = m.cut.awaiting === 0 ? [] : [`counts  ${m.cut.awaiting} ${m.cut.awaiting === 1 ? 'check' : 'checks'} drawn in the last ${m.cut.weeks} ${m.cut.weeks === 1 ? 'week' : 'weeks'} before the cut ${m.cut.awaiting === 1 ? 'differs and waits' : 'differ and wait'} for your answer in this file. You may have answered ${m.cut.awaiting === 1 ? 'it' : 'them'} since: those answers are after the cut`];
  // Fix round 1: where nothing the edge recorded was used, the counts say whose word they are BEFORE any figure.
  const whose = cutOwnWord === null ? [] : [cutOwnWord === 'no-file'
    ? 'counts  THESE COUNTS ARE THE LEDGER\'S OWN WORD: no receipts file was given, so nothing your edge recorded vouches for a single figure below'
    : 'counts  THESE COUNTS ARE THE LEDGER\'S OWN WORD: no receipts file given here could be used against this export (see the first lines and check 7), so nothing your edge recorded vouches for a single figure below. Do not read them as checked'];
  return lines.length > 0 ? [cutHead, ...whose, why, ...waiting, ...lines] : [];
}

/** A manifest's id or version as a report may print it: a plain token, or a fixed word. Nothing else from the file. */
const plain = (s: string | null) => (s !== null && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) ? s : null);

/** One line per manifest the log's items name (V5): its id, version and hash, and whether this verifier accepts it. */
function manifestLines(ms: readonly ManifestReport[]): string[] {
  return ms.map((m) => {
    const name = plain(m.id) !== null && plain(m.version) !== null ? `${plain(m.id)} ${plain(m.version)}` : m.id === null ? '(not in this file: give it with --manifests)' : '(a name this report does not print)';
    return `manifest  ${name}  ${m.hash}  ${m.accepted ? 'on this verifier\'s list' : 'NOT on this verifier\'s list'}  (${m.observations} item observation${m.observations === 1 ? '' : 's'})`;
  });
}

/** The command's exit code: 0 a full pass; 3 PARTIAL (0 with `--allow-partial`); 1 a failed check, or an export that cannot be verified; 2 a receipts file that was refused. */
export function exitCode(r: Pick<Report, 'ok' | 'partial'> & { readonly refused?: Report['refused'] }, allowPartial: boolean): 0 | 1 | 2 | 3 {
  // A file given beside the export was refused: nothing was checked, and it is not a finding about the log.
  if (r.refused !== undefined) return 2;
  if (r.ok) return 0;
  if (r.partial) return allowPartial ? 0 : 3;
  return 1;
}

/** The report's last line. "every implemented check passes" only when none failed AND none is partial (V8). */
export function resultLine(r: Pick<Report, 'ok' | 'partial' | 'checks'> & { readonly refused?: Report['refused'] }): string {
  if (r.refused !== undefined) return 'result: NOT VERIFIED: the receipts file was refused, so no check was run. This says nothing about the log';
  if (r.ok) return 'result: every implemented check passes';
  if (r.partial) {
    const ids = r.checks.filter((c) => c.status === 'partial').map((c) => c.id).join(', ');
    return `result: PARTIAL: no check failed, but check ${ids} cannot stand behind everything it looked at (see its line). This is not a pass`;
  }
  return 'result: FAILED';
}

/** One line per check: `check 1  hash chain  pass  (…)`, `FAIL at seq 30 (…)`, `PARTIAL at seq 30 (…)`, `not in this version` (checks 4 to 6), or, for check 7 on a log with no receipt, `nothing to check  (this log holds no receipt…)`. */
export function formatReport(r: Report): string {
  const lines = [`bantuo-verify ${r.verifier}${r.personId ? `  person ${r.personId}` : ''}`];
  if (r.problem) lines.push(`cannot verify: ${r.problem}`);
  // Piece 6: a cut file says so FIRST, before check 1: that it is cut, where it ends, and how old the cut is by the edge's own clock.
  if (r.cut !== undefined) lines.push(...cutLeadLines(r.cut, r.cut.age).map((l) => `cut  ${l}`));
  for (const c of r.checks) {
    const status = c.status === 'fail'
      ? `FAIL${c.seq !== undefined ? ` at seq ${c.seq}` : ''}`
      : c.status === 'partial' ? `PARTIAL${c.seq !== undefined ? ` at seq ${c.seq}` : ''}`
        : c.status === 'pass' ? 'pass'
          // Check 7 is built (0.12.0): its "not-in-this-version" means the log holds no receipt, and the line says so (12/10).
          : c.id === 7 ? WITNESS_NOTHING_TO_CHECK : 'not in this version';
    const detail = c.id === 7 && c.status === 'not-in-this-version' ? (c.detail ?? WITNESS_NO_RECEIPT) : c.detail;
    // A detail of several lines (check 7 with a receipts file) is printed under the check's own line, one short line each.
    if (detail !== undefined && detail.includes('\n')) lines.push(`check ${c.id}  ${c.name.padEnd(48)}  ${status}`, ...detail.split('\n').map((l) => `    - ${l}`));
    else lines.push(`check ${c.id}  ${c.name.padEnd(48)}  ${status}${detail ? `  (${detail})` : ''}`);
  }
  if (r.manifests) lines.push(...manifestLines(r.manifests));
  const used = r.cut?.age?.files.some((f) => f.state === 'used') === true;
  if (r.measures) lines.push(...measuresLines(r.measures, r.cut === undefined || used ? null : (r.cut.age?.files.length ?? 0) === 0 ? 'no-file' : 'none-used'));
  if (r.answers) lines.push(...answersLines(r.answers));
  if (r.contentHashes) lines.push(...contentHashLines(r.contentHashes));
  if (r.killSwitch) lines.push(...killSwitchLines(r.killSwitch));
  lines.push(resultLine(r));
  return `${lines.join('\n')}\n`;
}
