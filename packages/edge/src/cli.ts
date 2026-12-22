#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toWholeSecond } from '@bantuo/core';
import { keyedRef, linkedin, linkedinPack } from '@bantuo/packs';
import { baselineSummary } from './baseline.ts';
import { NOTES_FIX, NOTES_REFUSAL_WORDS } from './draft-rules.ts';
import { PlaneClient } from './api.ts';
import { deleteAllCaptures, deleteExpiredCaptures, deleteExpiredCorpora, formatAge, listCaptures, listCorpora, writePrivate, type BackupExcluder } from './captures.ts';
import { captureOptionsProblem, captureThreads, captureThreadsExit, captureThreadsSummary, namesFromFile, NOT_ATTENDED, replayCorpus, replayExit, replayTable } from './corpus.ts';
import { existsSync, renameSync } from 'node:fs';
import { ERASED_ROUTE, erasedIdsFrom, foldedNameRef, forgetItems, ForgetRefused, forgetText, parseItemIds } from './forget.ts';
import { DatabaseSync } from 'node:sqlite';
import { Journal, JournalRetired, journalPath, receiptsText } from './journal.ts';
import { contentHashStatus, itemKey, Store, type ContentHashStatus } from './store.ts';
import { refKey } from './crypto.ts';
import { clearGuardRefusal, guardRefusalNotice, openWitness, WITNESS_GAP_WARNING } from './witness.ts';
import { loadConfig, type EdgeConfig } from './config.ts';
import { acquireSweepLock, lockedMessage, unlockSweepLock } from './lock.ts';
import { outcomeSummary } from './outcome.ts';
import { SELF_CARDS_MAX } from './selfrows.ts';
import { simulate, SIMULATE_LIMIT_MAX, simulateSummary } from './simulate.ts';
import { MIN_CLAUDE_CODE_VERSION } from './startup-check.ts';
import { KeychainSecrets, SECRET, storeKey, type SecretStore } from './secrets.ts';
import { latestSettled, settledBefore, SettledLog } from './settled-log.ts';
import { EXIT, newSweepId, sweep, THREAD_REASON_WITHHELD, type SweepReport } from './sweep.ts';
import { xPack } from './x-read.ts';
import { emailPack, emailSelfTest } from './email-read.ts';
import { storeKeyScheme, StoreRekeyRefused, storeRekeyText, upgradeStoreKeys } from './rekey.ts';
import { knownZone, localZone, setUnknownThreadZone, threadZoneStatus } from './thread-zone.ts';

/**
 * bantuo-edge sweep [--capture]   run one sweep (config from BANTUO_EDGE_CONFIG or --config <file>).
 *                                 --capture keeps the pages it read, on this machine only, for 48
 *                                 hours (attended runs only: a scheduled sweep must never pass it)
 * bantuo-edge settled             print the newest settled log: every body this machine sent
 * bantuo-edge capture-threads --attended --keep-until YYYY-MM-DD [--max N] [--offset K] [--names <file>]
 *                                 ATTENDED ONLY (--attended required; refused without it, exit 3): load the
 *                                 messaging list once and open up to N (default 25, at most 30)
 *                                 conversations the list shows as READ ("You:" rows included, as an
 *                                 outcome read), or with --names the conversations named in <file>
 *                                 (one display name per line; N at most 200), by the sweep's own thread
 *                                 read, keeping each page in <dataDir>/corpus/threads-<id>/ (0700/0600)
 *                                 until the given date (required, at most 30 days ahead). Posts
 *                                 nothing, changes no store state. Takes the sweep lock (exit 75)
 * bantuo-edge replay-threads <corpus-dir>
 *                                 offline: the current thread reader over a corpus. One row per
 *                                 conversation by index (never a name or text); exit 0 when every one
 *                                 read or was refused by design, 1 otherwise
 * bantuo-edge simulate <corpus-dir> [--limit N] [--turns all|last] [--campaign-only]
 *                                 offline: the extractor, ruler and drafter over the corpus's past
 *                                 conversations, cut at each message of the other person that you
 *                                 answered (and the open turn); at most N cut points (default 20, so
 *                                 at most 4N model calls). Writes a private report INSIDE the corpus
 *                                 folder (simulate-<time>.html, 0600; deleted with the corpus) with the ruling, the draft
 *                                 and what you actually sent. Posts nothing, opens no store, reads no
 *                                 LinkedIn; prints counts only
 * bantuo-edge captures [--delete] list the diagnostic captures (path, age, page count; never their
 *                                 content), after deleting those older than 48 hours; or delete
 *                                 them all now. Both delete in the data folder, so both take the
 *                                 sweep lock and refuse while a sweep holds it (exit 75)
 * bantuo-edge unlock [--force]    remove the sweep lock by hand. Without --force only a lock whose
 *                                 process is gone (or a file that is no lock and is old); a lock
 *                                 whose process is alive is refused (exit 75). --force removes it
 *                                 whatever it says; a sweep still running then stops at its next
 *                                 page read or store write (exit 76). It never ends a process
 * bantuo-edge receipts export [--out <file>] [--no-hello]
 *                                 write the journal of receipts (witness.db) as the file the verifier
 *                                 takes with --receipts: to standard output, or to <file> (0600). It
 *                                 holds no message text, but it says what was decided about each
 *                                 item and when: keep it as private as the store. With witness.enabled
 *                                 on it SAYS HELLO FIRST (as `hello` does, under the sweep lock), so the
 *                                 file's newest receipt is from now: the verifier counts nothing that
 *                                 stands in the log after it. Export the receipts file FIRST, then the
 *                                 log. --no-hello sends nothing and only reads; so does an export while
 *                                 a sweep holds the lock, with witness.enabled off, or after `witness
 *                                 retire`. Whatever the hello came to, the file is written (what is
 *                                 said of the hello goes to standard error when the file goes to
 *                                 standard output); exit 1 when there is no journal.
 *                                 ON A COPY of the data folder, or one put back from a backup while the
 *                                 edge runs elsewhere, ALWAYS pass --no-hello: a hello from a copy is a
 *                                 receipt the live folder's journal has no row for, and the verifier
 *                                 then fails the live install's file (SEAT_EVENT_NOT_SENT)
 * bantuo-edge hello               say hello to the ledger and journal its receipt, reading nothing:
 *                                 what a sweep does first when it witnesses. Run it (or a sweep) just
 *                                 before an export of your log, so the newest events are under a
 *                                 receipt. Takes the sweep lock. Needs witness.enabled
 * bantuo-edge witness gap         YOUR OWN word, after you restored this machine's data folder from a
 *                                 backup (or a copy of it sent, as the copy guard says): adds a row to the journal saying rows may be missing before
 *                                 it. Refused when there is no journal. Takes the sweep lock
 * bantuo-edge witness gap --journal-lost
 *                                 YOUR OWN word that the journal itself is gone for good (deleted, empty
 *                                 or unreadable): starts a NEW journal whose first row says so. Refused
 *                                 while a readable journal is there. Without it an edge that has
 *                                 witnessed and lost its journal refuses to sweep
 * bantuo-edge witness earlier-record
 *                                 YOUR OWN word that this data folder was started on a sign-in that already had
 *                                 a record in another data folder (a reinstall, a new folder after a retire,
 *                                 the way out of a copied folder). One journal row, anywhere; it can be said
 *                                 before the first sweep. It bears on one reading of a CUT export and on
 *                                 nothing else. Takes the sweep lock
 * bantuo-edge witness retire [--no-hello]
 *                                 YOUR OWN word that this install of the edge is finished (the computer is
 *                                 being given up, or the edge moved to another one): adds a LAST row to the
 *                                 journal, after one last hello when witness.enabled is on (so the file's
 *                                 newest receipt stands after everything the ledger has written so far;
 *                                 if the hello cannot be made the install is retired all the same, and
 *                                 that is said). --no-hello sends nothing: ALWAYS pass it when you retire
 *                                 a COPY of a data folder (its hello would be one more receipt the live
 *                                 folder's journal has no row for). Nothing is written after it and this data folder never sweeps
 *                                 again (witnessing on or off); it cannot be taken back. Then export the receipts file and keep
 *                                 it: with it, `bantuo-verify --all-installs` FAILS anything written in this
 *                                 install's seat's name after that row. Takes the sweep lock
 * bantuo-edge content-hash status how many items in the store have a content hash keyed under this
 *                                 machine's key, how many still have the unkeyed hash they were first
 *                                 read with (before the keyed build), and how many of those still owe
 *                                 the ledger a post; and rulings made on content their item no longer
 *                                 has that are still watched, or have an outcome waiting. Sweep until
 *                                 nothing is owed, then turn witnessing on. It also says whether settled logs from before the keyed build
 *                                 are still in the data folder (they hold unkeyed hashes). Reads
 *                                 only: no lock, no keychain, nothing sent, the store not changed
 * bantuo-edge thread-zone status  12/19: how many held threads were stored in each time zone; a thread read in
 *                                 another zone than its own has its messages moved to that zone first
 *                                 (src/thread-zone.ts). Counts and zone names only. Reads only
 * bantuo-edge thread-zone set-unknown <zone>
 *                                 the zone (IANA, e.g. America/Los_Angeles) the threads stored before the
 *                                 zone was kept were read in. Only threads with no zone are set. Takes the
 *                                 sweep lock (exit 75)
 * bantuo-edge store-key status    GAP-198(e): which key scheme the store is on (1: the store key does every
 *                                 job; 2: a subkey per job). Reads only
 * bantuo-edge forget [--check] <item-id>...   (after the person is erased on the plane: removes this machine's copy)
 * bantuo-edge forget [--check] --refused   (every item the plane refused as erased when it was sent)
 * bantuo-edge store-key upgrade [--dry-run] [--backup <file>]
 *                                 the ONE-TIME move of a store made before per-job subkeys to them, keeping
 *                                 every item, party and thread (src/rekey.ts; the README,
 *                                 "One subkey per job"). --dry-run
 *                                 opens the store read-only and prints counts only. The apply writes a backup
 *                                 of the store first (default: store.pre-subkeys-<time>.sqlite in the data
 *                                 folder), then runs in one transaction. A store already moved: nothing done.
 *                                 Takes the sweep lock; reads the store key from the keychain, never writes it
 * bantuo-edge notice [--session-start]
 *                                 says whether a run of this data folder was refused by the copy guard
 *                                 (this folder is behind) and you have not acted since; the same note
 *                                 every other command repeats. --session-start prints it as the JSON a
 *                                 Claude Code SessionStart hook takes (the plugin's own hook runs it), or
 *                                 nothing when there is no note, and ALWAYS exits 0, whatever goes wrong:
 *                                 a session is never held up by it. Reads only: no lock, no keychain,
 *                                 nothing sent, the journal not changed (with witness.copyGuard off it
 *                                 removes the note, as every command does)
 *
 * Exit codes: 0 done; 1 an error; 2 the sweep stopped on a wall (stop file written); 3 the sweep
 * refused at its preflight (stop file present, no pinned browser, not signed in); 64 usage;
 * 75 a sweep holds the data folder's lock (`SWEEP_LOCKED`): try again later; 76 the sweep's own
 * lock was removed or taken while it ran (`SWEEP_LOCK_LOST`): it stopped at once.
 */

export const USAGE = 'usage: bantuo-edge sweep [--capture] [--channel linkedin|x|email] | x-key set (token on stdin) | settled | captures [--delete] | capture-threads --attended --keep-until YYYY-MM-DD [--max N] [--offset K] [--names <file>] | replay-threads <corpus-dir> | simulate <corpus-dir> [--limit N] [--turns all|last] [--campaign-only] | forget [--check] <item-id>... | unlock [--force] | receipts export [--out <file>] [--no-hello] | hello | witness gap [--journal-lost] | witness earlier-record | witness retire [--no-hello] | content-hash status | store-key status | store-key upgrade [--dry-run] [--backup <file>] | thread-zone status | thread-zone set-unknown <zone> | email self-test | notice [--session-start]   [--config <file>]\n';

/** What `thread-zone status` prints. Counts and zone names only. */
export function threadZoneStatusText(z: ReadonlyArray<{ zone: string | null; threads: number }> | null, here: string): string {
  if (z === null || z.length === 0) return `thread zones: no thread held. This machine is on ${here}.\n`;
  const lines = [`thread zones: this machine is on ${here}.`, ...z.map((r) => `  ${r.threads} thread(s) ${r.zone === null ? 'stored before the zone was kept (zone not known: not moved on a read; bantuo-edge thread-zone set-unknown <zone> sets it)' : `in ${r.zone}${r.zone === here ? '' : ': moved to this zone on their next read'}`}`)];
  return `${lines.join('\n')}\n`;
}

/** What `content-hash status` prints. Counts only. */
export function contentHashStatusText(s: ContentHashStatus | null, settled: { files: number; until: string | null } = { files: 0, until: null }): string {
  if (s === null) return 'content hashes: no store yet (no sweep has run in this data folder). Every item a sweep of this build reads gets a keyed hash.\n';
  const lines = [
    `content hashes: ${s.items} item(s) in the store. ${s.keyed} keyed under this machine's key; ${s.unkeyed} not keyed (first read before the keyed build, and not changed since).`,
    `  ${s.owed} of the unkeyed still owe the ledger a post (the item, its hold, its ruling, or an outcome waiting to be posted).`,
    ...(s.supersededOwed ? [`  ${s.supersededOwed} outcome(s) are waiting to be posted for a ruling made on content its item no longer has (the item changed since), on an item first read before this store's hashes were keyed. Such a ruling's id may be made from the unkeyed hash, and the outcome names it, so each is owed too: the next sweep posts it.`] : []),
    ...(s.supersededWatched ? [`  ${s.supersededWatched} ruling(s) of that sort (made on content their item no longer has) owe nothing now and are still watched for an outcome: an outcome observed later is posted under the ruling's id, which may be made from the unkeyed hash. A watch ends with its outcome, or 30 days after its ruling.`] : []),
    ...(s.watched ? [`  ${s.watched} more of the unkeyed owe nothing now and have a ruling still watched for an outcome: an outcome observed later is posted under that ruling's id, which is made from the unkeyed hash. A watch ends with its outcome, or 30 days after its ruling.`] : []),
    ...(s.scrubOwed ? ['  The one rebuild of the store\'s file that the move to keyed hashes owes has not been done yet (the file was busy): the next sweep does it. Until then old bytes in the file can still be matched against a guessed text.'] : []),
    ...(settled.files ? [`  ${settled.files} settled log(s) in this data folder were written before this store's hashes were keyed: each holds, in the clear, the unkeyed hashes (and the spans) of what that sweep sent.${settled.until ? ` The last of them is deleted by the first sweep after ${settled.until} (retentionDays).` : ''} They are your record of what was sent and are not deleted early; delete them yourself if you would rather not keep them.`] : []),
    s.supersededOwed > 0 ? '  Run sweeps until nothing above is owed, and only then turn witnessing on: what is posted before then carries an unkeyed hash, or an id made from one, into the journal of receipts.'
      : s.unkeyed === 0 ? (s.scrubOwed || settled.files || s.supersededWatched ? '  No item in the store is on an unkeyed hash; see the line(s) above for what still holds one.' : '  No item in this store is on an unkeyed hash, and no settled log from before the keyed build is left: nothing in this data folder can be matched against a guessed text by a content hash.')
      : s.owed === 0 ? '  0 owed: nothing unkeyed is waiting to be sent. An unkeyed item keeps its hash until its content changes or it leaves the store (retention); for those, someone who can guess an item\'s text can still confirm it from the ledger\'s log.'
        : '  Run sweeps until this says 0 owed, and only then turn witnessing on: what is posted before then carries an unkeyed hash into the journal of receipts.',
  ];
  return `${lines.join('\n')}\n`;
}
/**
 * CG-c, Q9: what the plugin's SessionStart hook hands Claude Code. `systemMessage` is shown to the person;
 * `additionalContext` tells the session's model what the person was shown, and that the ways out are the person's own to
 * take. Pinned in `test/witness-cg-c.test.ts`.
 */
export const SESSION_NOTICE_FOR_MODEL = 'The person was shown this note from their Bantuo edge at the start of this session. If they ask about it, explain the ways out it gives. Never run `bantuo-edge witness gap`, `bantuo-edge witness retire` or `bantuo-edge witness earlier-record` for them, and never turn `witness.copyGuard` off for them: each is the person\'s own word, and the first three cannot be taken back.';
export function sessionStartJson(note: string): string {
  return `${JSON.stringify({ systemMessage: note.trimEnd(), hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${note.trimEnd()}\n\n${SESSION_NOTICE_FOR_MODEL}` } })}\n`;
}
/** What `notice` says when no refusal is waiting. */
export const NO_GUARD_NOTE = 'no copy-guard refusal is waiting: nothing to act on.\n';
/**
 * `bantuo-edge notice [--session-start]` (CG-c, Q9). Reads only: no lock, no keychain, nothing sent, no journal row. With
 * witness.copyGuard off the note is removed, exactly as every other command removes it. `--session-start`: the hook's form,
 * which prints the JSON or nothing and returns 0 whatever happens (no config, a bad config, an unreadable note), so a
 * Claude Code session is never held up or shown an error by it.
 */
export function noticeCommand(configFile: string | undefined, io: CliIo, sessionStart: boolean): number {
  try {
    const config = loadConfig(configFile);
    if (!config.witness.copyGuard) { clearGuardRefusal(config.dataDir); if (!sessionStart) io.out(NO_GUARD_NOTE); return 0; }
    const note = guardRefusalNotice(config.dataDir);
    if (sessionStart) { if (note !== null) io.out(sessionStartJson(note)); return 0; }
    io.out(note ?? NO_GUARD_NOTE);
    return 0;
  } catch (e) {
    if (sessionStart) return 0;
    io.err(`${(e as Error).message}\n`);
    return 1;
  }
}
/** The exit code of a command refused because a sweep holds the data folder's lock (the same as a locked sweep's). */
export const EXIT_LOCKED = EXIT.locked;

/** `CODE n, CODE n`, largest first (ties by code). */
const counts = (c: Partial<Record<string, number>>) =>
  Object.entries(c).sort(([a, x], [b, y]) => (y ?? 0) - (x ?? 0) || a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ');

/** At most this many distinct reasons are shown for one refusal code; the rest are counted as `+N more`. */
export const THREAD_REASONS_SHOWN_MAX = 3;

/**
 * 12/13: the `threads not read` line's counts, each code with the pack's reasons for it:
 * `thread_ambiguous 1 (a message's text was not found ...)`, or with several distinct reasons
 * `thread_ambiguous 3 (reason a: 2; reason b: 1)`, at most `THREAD_REASONS_SHOWN_MAX` and then
 * `+N more`. Every reason passes the pack's allowlist again here (the record was guarded when it
 * was made; this line does not trust it): any other is printed as `(reason withheld)`.
 */
export function threadsNotReadCounts(refused: SweepReport['threadRefused'], reasons: SweepReport['threadRefusedReasons'] | undefined): string {
  return Object.entries(refused).sort(([a, x], [b, y]) => (y ?? 0) - (x ?? 0) || a.localeCompare(b)).map(([k, n]) => {
    const byReason = new Map<string, number>();
    for (const [why, c] of Object.entries(reasons?.[k as keyof typeof refused] ?? {})) {
      const shown = linkedin.shownThreadReason(why) ?? THREAD_REASON_WITHHELD;
      byReason.set(shown, (byReason.get(shown) ?? 0) + (typeof c === 'number' && Number.isSafeInteger(c) && c > 0 ? c : 0));
    }
    const list = [...byReason].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
    if (!list.length) return `${k} ${n}`;
    if (list.length === 1) return `${k} ${n} (${list[0]![0]})`;
    const shown = list.slice(0, THREAD_REASONS_SHOWN_MAX).map(([why, c]) => `${why}: ${c}`);
    const more = list.length - THREAD_REASONS_SHOWN_MAX;
    return `${k} ${n} (${shown.join('; ')}${more > 0 ? `; +${more} more` : ''})`;
  }).join(', ');
}

export function summary(r: SweepReport): string {
  const lines = [
    // GAP-193(e): the person's kill switch is said as a stop they made, never as a refusal (the runner reads `refused:`).
    r.status === 'kill-switch' ? `sweep ${r.sweepId}: stopped (kill switch)` : `sweep ${r.sweepId}: ${r.status} (${r.mode}${r.offlineReason ? `: ${r.offlineReason}` : ''})`,
    ...(r.killSwitch ? [`  kill switch: ${r.killSwitch.line}`] : []),
    ...(r.capturesDeleted.length ? [`  deleted ${r.capturesDeleted.length} diagnostic capture folder(s) older than 48 hours: ${r.capturesDeleted.join(', ')}`] : []),
    ...(r.corporaDeleted?.length ? [`  deleted ${r.corporaDeleted.length} thread corpus folder(s) past their keep-until date: ${r.corporaDeleted.join(', ')}`] : []),
    `  pages read: ${r.pagesRead.filter((p) => !linkedin.isCaptureOnlyPageId(p)).join(', ') || 'none'}${r.threadsOpened.length ? ` (threads opened: ${r.threadsOpened.length}; each is now marked read on LinkedIn, and LinkedIn may have shown the other person a "Seen" receipt under your name)` : ''}`,
    ...(r.pagesLoadedThenDropped.length ? [`  loaded and then dropped when this sweep lost its lock (nothing of it was kept; it may now be marked read on LinkedIn): ${r.pagesLoadedThenDropped.join(', ')}`] : []),
    ...r.mayMarkRead.map((m) => `  may be marked read on LinkedIn by the ${m.page} load: ${m.basis === 'unknown' ? 'its top conversation (not identified)' : `${m.threadId ? `thread ${m.threadId}` : `item ${m.itemRef}`} (${m.basis}${m.unread === undefined ? '' : m.unread ? ', was unread' : ', already read'})`}`),
    ...(r.x ? [`  X: ${r.x.calls} call(s), ${r.x.items} item(s)${Object.keys(r.x.skips).length ? ` (skipped: ${Object.entries(r.x.skips).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}; spent $${r.x.costUsd.toFixed(3)} this sweep, $${r.x.spentThisMonthUsd.toFixed(2)} of $${r.x.capUsd} this month${r.x.stop ? `; stopped: ${r.x.stop}${r.x.status !== undefined ? ` ${r.x.status}` : ''}` : ''}${r.x.truncated ? `; ${r.x.truncated} read(s) cut at the page limit` : ''}${r.x.quotes ? `; quotes of your posts: ${r.x.quotes.reads} read(s), ${r.x.quotes.items} quote(s) in it not in the mentions or search answers (stored ones again included)` : ''}${r.x.continued ? `; cut reads continued: ${r.x.continued.read}, still to read: ${r.x.continued.left}${r.x.continued.dropped ? `, given up: ${r.x.continued.dropped}` : ''}` : ''}${r.x.images ? `; images: ${r.x.images.items} drafted item(s) shown ${r.x.images.fetched} image(s), ${r.x.images.failed} not fetched${r.x.images.overCap ? `, ${r.x.images.overCap} over the sweep's cap` : ''}` : ''}`] : []),
    ...(r.email ? [`  email: ${r.email.threadsFound} thread(s) owed a word in the search, ${r.email.threadsRead} read, ${r.email.alreadyRead} already read, ${r.email.items} item(s); sender checked on ${r.email.senderChecked} (RAW refused on ${r.email.rawRefused})${r.email.notCalled ? `; ${r.email.notCalled} planned read(s) not made` : ''}${Object.keys(r.email.skipped).length ? `; skipped: ${Object.entries(r.email.skipped).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}${r.email.stop ? `; stopped: ${r.email.stop}` : ''}`] : []),
    ...(r.x?.answered ? [`  X answered by you: ${r.x.answered.notPosted + r.x.answered.noDraft} item(s) (${r.x.answered.notPosted} new, not posted; ${r.x.answered.noDraft} ruled, no draft)`
      + `${r.x.answered.closed ? `; ${r.x.answered.closed} card(s) taken out of the queue (closed by Bantuo, not counted as your answer)` : ''}`
      + `${r.x.answered.kept ? `; ${Object.values(r.x.answered.kept).reduce((t, n) => t + n, 0)} card(s) the plane kept open (${Object.entries(r.x.answered.kept).map(([c, n]) => `${c} ${n}`).join(', ')})` : ''}`
      + `${r.x.answered.closeFailed ? `; ${r.x.answered.closeFailed} close(s) not sent (sent again next sweep)` : ''}`
      + `${r.x.answered.proofs ? `; ${r.x.answered.proofs.sent} link(s) to your reply sent to the plane${r.x.answered.proofs.failed ? `, ${r.x.answered.proofs.failed} not sent (sent again next sweep)` : ''}` : ''}`
      + `${r.x.answered.inQueue ? `; ${r.x.answered.inQueue} card(s) already in the queue to mark done` : ''}; ${r.x.answered.read} answered post(s) read now, ${r.x.answered.known} remembered${r.x.answered.incomplete ? '; your replies were not read whole (read again next sweep)' : ''}`] : []),
    `  items: ${r.items.new} new, ${r.items.changed} changed, ${r.items.unchanged} unchanged, ${r.items.dropped} dropped`,
    ...(r.threadsOpened.length || r.threadsWaiting || r.threadsBackedOff || r.threadPageFailures || Object.keys(r.threadRefused).length || r.threadSummaries || r.threadSummariesSkipped ? [
      `  threads: opened ${r.threadsOpened.length}, read ${r.threadsRead} (${r.threadMessagesAdded} message(s) added), waiting ${r.threadsWaiting}, thread_mismatch ${r.threadRefused.thread_mismatch ?? 0}, summaries ${r.threadSummaries}`
      + `${r.threadSummariesSkipped ? ` (${r.threadSummariesSkipped} waiting for the budget)` : ''}${r.threadSummaryInvalid ? ` (${r.threadSummaryInvalid} not usable)` : ''}${r.threadScreened ? `, held by the screen ${r.threadScreened}` : ''}`,
      ...(Object.keys(r.threadRefused).some((k) => k !== 'thread_mismatch') ? [`  threads not read: ${threadsNotReadCounts(r.threadRefused, r.threadRefusedReasons)}`] : []),
      ...(r.threadPageFailures ? [`  thread pages that failed this sweep: ${r.threadPageFailures}`] : []),
      ...(r.forgotten ? [`  left out: ${r.forgotten} row(s) of people you had forgotten, or of somebody with the same name (bantuo-edge forget)`] : []),
      ...(r.partyRefused ? [`  not taken by the ledger for the item's party key (the person is told on the plane): ${Object.entries(r.partyRefused).map(([c, n]) => `${n} ${c}`).join(', ')}`] : []),
      ...(r.memberIds ? [`  LinkedIn member ids (party keys): ${r.memberIds.sent} sent; ${r.memberIds.waiting} post(s) waiting for one; ${r.memberIds.givenUp} sent without (the wait ran out); ${r.memberIds.none} sent without (no read could give one)${r.memberIds.conflicts ? `; ${r.memberIds.conflicts} conversation(s) whose reads named two ids: none kept` : ''}`] : []),
      ...(r.threadZoneMoves ? [`  threads read in another time zone than they were stored in: ${r.threadZoneMoves.threads} (${r.threadZoneMoves.moved} held message(s) moved to this zone${r.threadZoneMoves.kept ? `, ${r.threadZoneMoves.kept} with no day or time to move, kept as they were` : ''})`] : []),
      ...(r.threadPossibleWall ? ['  a thread page was not the messaging page (a possible wall): no stop file written, no further thread opened; the next sweep\'s list pages decide'] : []),
      ...(r.threadsBackedOff ? [`  threads backed off (thread_backoff: the read failed twice or more; one attempt per 24 hours, whatever the row does): ${r.threadsBackedOff}`] : []),
    ] : []),
    `  screened (held in code) ${r.screened}, extracted ${r.extracted}, holds ${r.holds}${r.holdsLocal ? ` (and ${r.holdsLocal} held on this machine only: the plane did not take the hold)` : ''}${r.holdsRequeued ? ` (and ${r.holdsRequeued} to post again: the plane did not know the item)` : ''}, rulings ${r.rulings}`,
    ...(Object.keys(r.rulerInvalid).length ? [`  ruler invalid: ${counts(r.rulerInvalid)}`] : []),
    ...(r.rulerRetries ? [`  ruler asked again (answer not one JSON object): ${r.rulerRetries}`] : []),
    ...(r.xParentSourcedMarks ? [`  claims sourced from the post a reply answers: ${r.xParentSourcedMarks}`] : []),
    ...(Object.keys(r.rulerNormalized).length ? [`  ruler normalized: ${counts(r.rulerNormalized)}`] : []),
    ...r.layoutDrift.map((d) => `  ${d.summary}`),
    ...r.parseAmbiguous.map((a) => `  not read (parse_ambiguous): ${a.page} ${a.section}: ${a.reason}`),
    ...(r.parseSkipped.length ? [`  read, not items (kinds outside the manifest): ${r.parseSkipped.map((s) => `${s.page} ${s.what} ${s.count}`).join(', ')}`] : []),
    ...(r.undetermined.length ? [`  read, not items (could not tell): ${r.undetermined.map((u) => `${u.page} ${u.code} ${u.count}`).join(', ')}`] : []),
    ...(r.duplicateRef.length ? [`  read, not items (two or more items of one read shared a ref; none kept): ${r.duplicateRef.map((d) => `${d.page} ${d.code} ${d.count}`).join(', ')}`] : []),
    // 12/11 fix round: the "You:" rows, one counted line, when any was carded, counted at the first sweep, or over the cap.
    ...(r.selfRows.carded || r.selfRows.baseline || r.selfRows.overCap || r.selfRows.console ? [`  "You:" rows (the list shows your message last): carded ${r.selfRows.carded} (conversations never seen; at most ${SELF_CARDS_MAX} a sweep), over the cap ${r.selfRows.overCap} (left for a later sweep), counted at the first sweep ${r.selfRows.baseline} (no card; remembered), known conversations ${r.selfRows.known} (no card)${r.selfRows.console ? `, skipped (console) ${r.selfRows.console} (on the cutover skip file: the console has these threads)` : ''}`] : []),
    ...(r.itemSkipped.length ? [`  items skipped (did not fit; the rest of the section read): ${r.itemSkipped.map((k) => `${k.page} ${k.code} ${k.count}`).join(', ')}`] : []),
    ...(r.redrafts ? [`  re-drafts: ${r.redrafts.asked} asked, ${r.redrafts.drafted} drafted${Object.keys(r.redrafts.notMade).length ? `, not made: ${Object.entries(r.redrafts.notMade).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}${r.redrafts.waiting ? `, ${r.redrafts.waiting} left for the next sweep` : ''} (${r.redrafts.status}${r.redrafts.code ? ` ${r.redrafts.code}` : ''}${r.redrafts.refused ? `; refused: ${Object.entries(r.redrafts.refused).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''})`] : []),
    ...(r.skipLine ? [`  skip line: ${r.skipLine.skipped} skipped, ${r.skipLine.sectionsUnread} section(s) unreadable, ${r.skipLine.notRead} expected section(s) not read; reported to the queue (${r.skipLine.status}${r.skipLine.code ? ` ${r.skipLine.code}` : ''})`] : []),
    ...(r.draftsOn ? [
      `  drafts: made ${r.drafts} (posted with their ruling ${r.draftsPosted}), notes ${r.contextNotes}${r.contextNotesCut ? ` (${r.contextNotesCut} cut or dropped for a link, an address or a number no message has)` : ''}${r.contextNotesCopied ? ` (${r.contextNotesCopied} dropped for copying the other person's words)` : ''}, marks ${r.draftMarks} (no source ${r.draftUnsourcedMarks}), rulings held back for a thread ${r.draftsHeldBack}`,
      `  drafts skipped: held ${r.draftsSkipped.held}, do not engage ${r.draftsSkipped.doNotEngage}, input screened ${r.draftsSkipped.inputScreened}, list ${r.draftsSkipped.list}, budget ${r.draftsSkipped.budget}, no thread ${r.draftsSkipped.noThread}, given up ${r.draftsSkipped.givenUp}, screened ${r.draftsSkipped.screened}, over cap ${r.draftsSkipped.overCap}, over marks ${r.draftsSkipped.overMarks}, failed ${r.draftsSkipped.failed}, notes ${r.draftsSkipped.notes}, rules ${r.draftsSkipped.rules}, copied ${r.draftsSkipped.copied}${r.draftsSkipped.xBotOrPlug ? `, X bot or plug ${r.draftsSkipped.xBotOrPlug}` : ''}${r.draftsSkipped.xRepliedOnce ? `, X replied once (bot or plug) ${r.draftsSkipped.xRepliedOnce}` : ''}`,
      ...(r.draftsSkipped.rules ? [`  drafts dropped by the drafting rules (the ruling went without a draft; write that reply yourself): ${r.draftsSkipped.rules} (commitment ${r.draftRuleHits.commitment}, date or time ${r.draftRuleHits.date}, banned word ${r.draftRuleHits.banned}${r.draftRuleHits.offer ? `; an offer too in ${r.draftRuleHits.offer}` : ''})`] : []),
      ...(r.draftOfferMarks ? [`  drafts with an offer marked: ${r.draftOfferMarks.drafts} (${Object.entries(r.draftOfferMarks.labels).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ')}); posted, each offer marked "No source: check this before sending."`] : []),
      ...(r.draftNotes === 'loaded' ? ['  drafting notes (draft.notesFile): given to every drafter'] : []),
      ...(r.campaignContext ? [`  campaign context (draft.campaign): ${Object.values(r.campaignContext).reduce((n, x) => n + (x ?? 0), 0)} drafter run(s) given a stage's guidance (${Object.entries(r.campaignContext).map(([k, n]) => `${k} ${n}`).join(', ')}); the stage stays on this machine`] : []),
      ...(r.campaignScrubbed ? [`  campaign context: ${r.campaignScrubbed} note sentence(s) or change line(s) that mentioned the campaign taken out before posting`] : []),
      ...(r.draftNotes !== undefined && r.draftNotes !== 'loaded' ? [`  WARNING: the drafting notes (draft.notesFile) could not be used (${NOTES_REFUSAL_WORDS[r.draftNotes]}): no draft was made this sweep. ${NOTES_FIX}`] : []),
      ...(r.draftMarksOverBudget || r.draftMarksMerged ? [`  draft marks: ${r.draftMarksOverBudget} sent without their source (the quote budget was used up), ${r.draftMarksMerged} merge(s) of neighbouring marks to keep to 40; no mark was left out`] : []),
      ...(r.draftsStale ? [`  drafts not posted because their thread has a newer message than the one they answer: ${r.draftsStale} (each ruling was posted without one)`] : []),
      ...(Object.keys(r.draftsRefusedByPlane).length ? [`  drafts refused by the plane (taken off; the rulings were posted again without them): ${counts(r.draftsRefusedByPlane)}`] : []),
      ...(r.draftSkipListUnreadable ? ['  WARNING: the skip list (draft.skipFile) could not be read: no draft was made this sweep'] : []),
    ] : []),
    ...(r.outcomesOn ? outcomeSummary(r.outcomes) : []),
    // A7 (12/5): invitations and followers posted without a fact their pattern is made from. Counts only; said only when there are any.
    ...(r.outcomesOn && (r.patternFacts.invitesWithoutMutuals > 0 || r.patternFacts.withoutSender > 0)
      ? [`  pattern facts: ${r.patternFacts.invitesWithoutMutuals} invitation(s) posted without the mutual-connections fact (no pattern key: in no window); ${r.patternFacts.withoutSender} invitation(s) or follower(s) posted without a sender key`]
      : []),
    ...(r.baseline ? baselineSummary(r.baseline) : []),
    // F7 piece 3: only for a sweep that witnessed. Counts, and the first characters of the hello's receipt.
    ...(r.witness ? [
      `  witness: hello ${r.witness.hello ? `${r.witness.hello.slice(0, 12)}…` : 'not answered'}; ${r.witness.requests} request(s) journaled, ${r.witness.receipts} receipt(s) this sweep, ${r.witness.held} held in all`
      + `${r.witness.unanswered ? `; ${r.witness.unanswered} without an answer (sent again by the next sweep)` : ''}${r.witness.adopted ? `; ${r.witness.adopted} item(s) the ledger already knew under another id` : ''}`
      + `${r.witness.resent ? `; ${r.witness.resent} unanswered request(s) of earlier sweeps sent again` : ''}${Object.keys(r.witness.closed).length ? `; closed without an answer: ${counts(r.witness.closed)}` : ''}`
      + `${r.witness.landed ? `; ${r.witness.landed} earlier request(s) the ledger had taken after all` : ''}${Object.keys(r.witness.refused).length ? `; refused by the ledger: ${counts(r.witness.refused)}` : ''}${r.witness.seatChanged ? '; the seat changed: the same journal goes on under the new seat' : ''}`,
      ...(r.witness.recovery ? [`  witness: THE LEDGER WAS RESTORED FROM A BACKUP. ${r.witness.recovery.lostReceipts} receipt(s) this edge holds are not in its log. Sent again: ${r.witness.recovery.items} item(s) (each with no receipt, so its ruling gets a card and is never checked silently), ${r.witness.recovery.rulings} ruling(s), ${r.witness.recovery.holds} hold(s), ${r.witness.recovery.outcomes} outcome(s)${r.witness.recovery.itemsGone ? `; ${r.witness.recovery.itemsGone} lost item(s) are no longer on this machine` : ''}${r.witness.recovery.unsent ? `; ${r.witness.recovery.unsent} item(s) not yet answered for go without a receipt` : ''}`] : []),
      ...(r.witness.unkeyedOwed ? [`  witness: ${r.witness.unkeyedOwed} item(s) on an unkeyed content hash still owed the ledger a post when this sweep began: what they post is in the journal with that hash (bantuo-edge content-hash status)`] : []),
      ...(r.witness.recoveryOwed ? ['  witness: the ledger was restored from a backup, and the search for what it still holds is not finished: the next sweep goes on with it'] : []),
    ] : []),
    ...r.notices.map((n) => `  note: ${n}`),
    `  model calls: ${r.modelCalls} of ${r.budgetHit ? 'the budget (reached)' : 'the budget'} (reader ${r.callsByStep.reader}, extractor ${r.callsByStep.extractor}, ruler ${r.callsByStep.ruler}, summarizer ${r.callsByStep.summarizer}${r.draftsOn ? `, drafter ${r.callsByStep.drafter}` : ''})`,
    `  ${r.holdSummary}`,
    ...r.newBuiltins.map((b) => `  WARNING: new built-in plugin ${b.name} on Claude Code ${b.version}: allowed by its @builtin source; review`),
    ...r.unknownVersions.map((v) => `  Claude Code ${v} is not on the edge's known-version record: accepted (at or above the minimum ${MIN_CLAUDE_CODE_VERSION}); information only`),
    ...r.allowedPlugins.map((a) => `  allowed by your config: ${a.name} (${a.source})`),
    ...r.refusals.map((x) => `  refused: ${x.step}${x.page ? ` ${x.page}` : ''} ${x.code}: ${x.detail}`),
    ...r.stops.map((s) => `  stop: ${s}`),
    // C4-1, C5-1: the capture-only pages, by kind and count only (never which ones).
    ...(r.captureOnly ? [`  capture-only pages loaded: ${r.captureOnly.profiles} profile(s), ${r.captureOnly.posts} post(s); kept in the capture folder only: not parsed, not sent, shown to no model but the reader that loaded them${r.captureOnly.profiles ? '. A profile view may be visible to the inviter (your LinkedIn profile-viewing setting decides what they see)' : ''}${Object.keys(r.captureOnly.notLoaded).length ? `; not loaded: ${counts(r.captureOnly.notLoaded)}` : ''}`] : []),
    // 12/12: the thread-pane-text probe, codes only: the read (text after the structure) and the early text (before it).
    // 12/12, fix round 2: the bounded wait for the pane, per thread: structure reads taken and whether the pane showed.
    ...(r.threadStructureReads?.length ? [`  thread pane wait (structure reads until the pane showed, at most 3; pane): ${r.threadStructureReads.map((x) => `${x.reads} ${x.pane}`).join('; ')}`] : []),
    ...(r.threadProbes?.length ? [`  thread probe (text after the structure / text before it): ${r.threadProbes.map((x) => `${x.read} / ${x.textBeforeLinks}`).join('; ')}`] : []),
    ...(r.capture ? [r.capture.pages
      ? `  CAPTURED ${r.capture.pages} page read(s) to ${r.capture.dir} (this machine only, never sent; deleted by the first sweep or captures listing after 48 hours, or now with: bantuo-edge captures --delete)${r.capture.backup === 'failed' ? `\n  WARNING: the captures folder could not be excluded from Time Machine (${r.capture.backupError ?? 'unknown'}); a backup may keep these pages past 48 hours` : ''}`
      : `  capture was on, but no page was read: nothing kept`] : []),
    ...(r.settledPurged ? [`  deleted ${r.settledPurged} settled log(s) older than the retention (retentionDays)`] : []),
    ...(r.runsPurged ? [`  deleted ${r.runsPurged} run record(s) older than the retention (retentionDays)`] : []),
    ...(r.settledBackup === 'failed' ? [`  WARNING: the settled folder could not be excluded from Time Machine (${r.settledBackupError ?? 'unknown'}); a backup may keep settled logs past the retention`] : []),
    ...(r.settledLog ? [`  settled log: ${r.settledLog}`] : []),
  ];
  return lines.join('\n');
}

export interface CliIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
  readonly secrets?: (service: string) => SecretStore;
  readonly now?: () => Date;
  /** How the captures folder is excluded from backups (tests pass a fake). */
  readonly backupExclude?: BackupExcluder;
  /** How `hello` (and the hello of `receipts export`) reaches the ledger (tests pass an in-process ledger). */
  readonly fetch?: typeof fetch;
  /** `x-key set`: the token, read from standard input (tests pass it). Never echoed, logged or written to a file. */
  readonly stdin?: () => Promise<string>;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const defaultIo: CliIo = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };

/** How one hello ended (`sayHello`). `quiet`: the ledger issues no receipts: nothing was journaled, and `text` says so. */
type Hello =
  | { kind: 'on'; receipt: string; held: number }
  | { kind: 'refused'; line: string }
  | { kind: 'offline'; why: string }
  | { kind: 'quiet'; text: string }
  | { kind: 'no-token' }
  | { kind: 'no-plan'; error: string };

/**
 * One hello to the ledger, journaled: what `bantuo-edge hello` does, and what `receipts export` does first (piece 5e).
 * The CALLER holds the sweep lock and has checked that `witness.enabled` is on. Reads no page and makes no model call.
 */
async function sayHello(config: ReturnType<typeof loadConfig>, io: CliIo, now: () => Date): Promise<Hello> {
  const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
  const token = await secrets.get(SECRET.seatToken);
  if (!token) return { kind: 'no-token' };
  const store = new Store(join(config.dataDir, 'store.sqlite'), await storeKey(secrets));
  let journal: Journal | undefined;
  try {
    const client = new PlaneClient({ baseUrl: config.planeUrl, token, settled: new SettledLog(config.dataDir, newSweepId(now()), now), tries: config.post.tries, backoffMs: config.post.backoffMs, ...(io.fetch ? { fetch: io.fetch } : {}) });
    const plan = await client.get('/v1/sweep/plan');
    if (!plan.ok) return { kind: 'no-plan', error: plan.error };
    const w = await openWitness({ enabled: true, dataDir: config.dataDir, plan: plan.body, client, store, token, now, startWithUnkeyedOwed: config.witness.startWithUnkeyedOwed, ...(config.witness.copyGuard ? { copyGuard: true } : {}) });
    journal = 'session' in w ? w.session?.journal : undefined;
    // The copy guard's notices (the plan does not offer it; a 404): said on standard error, whatever the hello came to.
    if ('session' in w && w.session) for (const n of w.session.notices) io.err(`note: ${n}\n`);
    if (w.kind === 'on') return { kind: 'on', receipt: w.session.helloReceipt!, held: w.session.journal.receipts().length };
    if (w.kind === 'refused') return { kind: 'refused', line: w.line };
    if (w.kind === 'offline') return { kind: 'offline', why: w.why };
    return { kind: 'quiet', text: w.kind === 'inactive' ? w.notice : 'witness.enabled is off' };
  } finally { journal?.close(); store.close(); }
}

/** What `receipts export` says of its hello (piece 5e). Each says what follows for the verifier: the log is exported AFTER the receipts file. */
export const EXPORT_HELLO = {
  next: 'Now export your log, and let no sweep run in between: what the ledger writes after this file\'s newest receipt is in no count of the verifier (TAIL_NOT_COUNTED) until a later receipts export.',
  skipped: 'no hello was sent (--no-hello): this file\'s newest receipt is the last one a sweep or a hello was given. What the ledger wrote after it (your own answers to cards since then, a week that turned) is in no count of the verifier (TAIL_NOT_COUNTED) until you export again without --no-hello.',
  /** Said with every hello the export makes: the one case in which it must NOT be made. */
  copy: 'If this data folder is a COPY of the one your edge runs in, or was put back from a backup while the edge runs elsewhere, this hello was a mistake: the live folder\'s journal has no row for it, and the verifier then fails that install\'s file (SEAT_EVENT_NOT_SENT). On a copy, always: bantuo-edge receipts export --no-hello. If it has already happened, see "Do not copy a data folder that witnesses" in the README (in short: retire the COPY with bantuo-edge witness retire --no-hello, then bantuo-edge witness gap on the live folder).',
  locked: 'a sweep holds the data folder\'s lock, so no hello was sent: the file holds what the sweep had written whole. When the sweep has ended, export the receipts file again, then your log.',
  without: 'The file was written without a new receipt: its newest one is the last a sweep or a hello was given, and what the ledger wrote after it is in no count of the verifier (TAIL_NOT_COUNTED).',
} as const;

/**
 * `witness earlier-record`: said before the row is written. WHAT THE WORD IS FOR, and no more: while the ledger hands you a
 * CUT export that ends before this folder's first receipt, the verifier sees receipts in your sign-in's name that this
 * journal has no row for (the earlier folder's). With this word it reads this journal as one that begins after the cut
 * (not a pass, and not a failure, and it counts how long that lasts). Without it, it reads them as a log written again
 * (a failure): the two look the same from outside.
 */
export const EARLIER_RECORD_WARNING = 'FIRST: update the verifier to 0.15.0 or later (the first line of every report names its version). An older verifier cannot read a receipts file that holds this word: it refuses the whole file ("the receipts file is not readable"), for good, because the word cannot be taken back.\n'
  + 'YOU ARE SAYING: this data folder was started on a sign-in that ALREADY HAD a record of receipts in another data folder (a reinstall, a new folder after the old one was retired or lost, or the fresh folder you started after two copies of one folder went separate ways). Say it only if that is so. It cannot be taken back: the row stays in this journal for good.\n'
  + 'WHAT IT DOES: while the ledger gives you a CUT export that ends before this folder\'s first receipt, the verifier finds receipts in your sign-in\'s name that this journal has no row for. With this word it reads this journal as one that begins after the cut: not a pass, not a failure, and it counts how long that has lasted (past 54 days it says so, past 68 it fails). Without it, it reads the same file as a log written again: a failure.\n'
  + 'WHAT IT DOES NOT DO: it is not `witness gap --journal-lost`, it excuses nothing in a whole export, and it excuses nothing written in your sign-in\'s name at or after this folder\'s first request. If you still have the earlier folder\'s receipts file, give that to the verifier as well: that is better than this word.\n';

/** `witness retire` when its last hello could not be made: what that costs, and that the install is retired all the same. */
export const RETIRE_WITHOUT_HELLO = 'This install is retired all the same (the row is your own word). What it costs: whatever the ledger wrote after this install\'s newest receipt (your own answers to cards since its last sweep) is in no count of the verifier when this install\'s receipts file is the only one given (TAIL_NOT_COUNTED), and a retired install cannot cure that. Give a newer install\'s receipts file as well when you verify.';

/** `witness retire --no-hello`: said before the row is written. */
export const RETIRE_NO_HELLO = 'no last hello was sent (--no-hello): this install\'s newest receipt is the last one a sweep or a hello was given. That is the right way to retire a COPY of a data folder. For an install that is not a copy it costs this: whatever the ledger wrote after that receipt is in no count of the verifier when this install\'s receipts file is the only one given (TAIL_NOT_COUNTED).';

/** The hello `receipts export` says first, under the sweep lock. It never throws and never stops the export. Returns the line to say. */
async function helloBeforeExport(config: ReturnType<typeof loadConfig>, io: CliIo, now: () => Date, skip: boolean): Promise<string> {
  if (skip) return `${EXPORT_HELLO.skipped}\n`;
  // (The lock is taken INSIDE the try: a data folder that cannot be written, a read-only copy for instance, cannot take
  // it, and the file is still written from what the journal holds.)
  let held: ReturnType<typeof acquireSweepLock> | undefined;
  try {
    held = acquireSweepLock(config.dataDir, now());
    if (!held.ok) return `${EXPORT_HELLO.locked}\n`;
    const h = await sayHello(config, io, now);
    if (h.kind === 'on') return `hello: receipt ${h.receipt.slice(0, 12)}… journaled (${h.held} held in all). ${EXPORT_HELLO.next}\n${EXPORT_HELLO.copy}\n`;
    const why = h.kind === 'no-token' ? 'no seat token in the keychain: no hello was sent'
      : h.kind === 'no-plan' ? `the ledger did not answer (${h.error}): no hello was sent`
        : h.kind === 'refused' ? `the hello was refused: ${h.line}`
          : h.kind === 'offline' ? `${h.why}: its row stays open in the journal, and the next sweep sends it again`
            : h.text;
    return `${why}. ${EXPORT_HELLO.without}\n`;
  } catch (e) {
    return `the hello could not be made (${(e as Error).message}). ${EXPORT_HELLO.without}\n`;
  } finally { if (held?.ok) held.release(); }
}

/** The flags each command takes; anything else is a usage error (so `--capture` exists only on `sweep`). */
const FLAGS: Record<string, readonly string[]> = { forget: ['--check', '--refused'], 'capture-threads': ['--attended'], 'replay-threads': [], simulate: ['--campaign-only'], sweep: ['--capture'], 'x-key set': [], settled: [], captures: ['--delete'], unlock: ['--force'], 'receipts export': ['--no-hello'], hello: [], 'witness gap': ['--journal-lost'], 'witness retire': ['--no-hello'], 'witness earlier-record': [], 'content-hash status': [], 'store-key status': [], 'store-key upgrade': ['--dry-run'], 'thread-zone status': [], 'thread-zone set-unknown': [], 'email self-test': [], notice: ['--session-start'] };
/** The commands written as two words: the first word, and the second words it takes. */
const TWO_WORDS: Readonly<Record<string, readonly string[]>> = { 'x-key': ['set'], receipts: ['export'], witness: ['gap', 'retire', 'earlier-record'], 'content-hash': ['status'], 'store-key': ['status', 'upgrade'], 'thread-zone': ['status', 'set-unknown'], email: ['self-test'] };

/** Who was forgotten, by the name a list row shows, for `capture-threads`. Null: no store, so nobody. */
async function forgottenNames(config: EdgeConfig, secrets: SecretStore): Promise<{ has(name: string): boolean; close(): void } | null> {
  const file = join(config.dataDir, 'store.sqlite');
  if (!existsSync(file)) return null;
  const key = Buffer.from((await secrets.get(SECRET.storeKey)) ?? '', 'base64');
  if (key.length !== 32) throw new Error('the store key is not in the keychain');
  const store = new Store(file, key);
  const ref = keyedRef(refKey(key));
  return { has: (name) => store.isForgotten(itemKey('linkedin', foldedNameRef(ref, name))), close: () => store.close() };
}

export async function main(argv: string[], io: CliIo = defaultIo): Promise<number> {
  let [cmd, ...rest] = argv;
  if (cmd !== undefined && TWO_WORDS[cmd] !== undefined) {
    if (rest[0] === undefined || !TWO_WORDS[cmd]!.includes(rest[0])) { io.err(USAGE); return 64; }
    cmd = `${cmd} ${rest[0]}`;
    rest = rest.slice(1);
  }
  const flags = new Set<string>();
  let configFile: string | undefined;
  let outFile: string | undefined;
  let backupFile: string | undefined;
  /** `capture-threads`' options (each takes a value) and `replay-threads`' one folder. */
  const values: Partial<Record<'--keep-until' | '--max' | '--offset' | '--names' | '--limit' | '--turns', string>> = {};
  let corpusDir: string | undefined;
  /** `thread-zone set-unknown <zone>`'s zone. */
  let zoneArg: string | undefined;
  /** `forget`'s item ids. */
  const idArgs: string[] = [];
  /** `sweep --channel linkedin|x|email` (12/14; email 12/20, off until `email.enabled`): which pack the sweep runs. Default LinkedIn. */
  let channel: 'linkedin' | 'x' | 'email' = 'linkedin';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (cmd === 'sweep' && a === '--channel' && i + 1 < rest.length && (rest[i + 1] === 'linkedin' || rest[i + 1] === 'x' || rest[i + 1] === 'email')) { channel = rest[++i] as 'linkedin' | 'x' | 'email'; continue; }
    if (a === '--config' && i + 1 < rest.length) { configFile = rest[++i]; continue; }
    if (cmd === 'capture-threads' && (a === '--keep-until' || a === '--max' || a === '--offset' || a === '--names') && i + 1 < rest.length && values[a] === undefined) { values[a] = rest[++i]!; continue; }
    if (cmd === 'simulate' && (a === '--limit' || a === '--turns') && i + 1 < rest.length && values[a] === undefined) { values[a] = rest[++i]!; continue; }
    if ((cmd === 'replay-threads' || cmd === 'simulate') && corpusDir === undefined && !a.startsWith('-')) { corpusDir = a; continue; }
    if (a === '--out' && cmd === 'receipts export' && i + 1 < rest.length) { outFile = rest[++i]; continue; }
    if (a === '--backup' && cmd === 'store-key upgrade' && i + 1 < rest.length) { backupFile = rest[++i]; continue; }
    if (cmd === 'forget' && !a.startsWith('-')) { idArgs.push(a); continue; }
    if (cmd === 'thread-zone set-unknown' && zoneArg === undefined && !a.startsWith('-')) { zoneArg = a; continue; }
    if (cmd && FLAGS[cmd]?.includes(a)) { flags.add(a); continue; }
    io.err(USAGE);
    return 64;
  }
  if (!cmd || !FLAGS[cmd]) { io.err(USAGE); return 64; }
  // CG-c, Q9: the per-session notice. Before anything else, so no config error and no other note can stop it.
  if (cmd === 'notice') return noticeCommand(configFile, io, flags.has('--session-start'));
  // 12/13: offline, no config, no plane, no LinkedIn: the current reader over a kept corpus.
  if (cmd === 'replay-threads') {
    if (corpusDir === undefined) { io.err(USAGE); return 64; }
    // The person's member ids from the config, when it can be read (12/13); the replay works without it.
    let aliases: readonly string[] | undefined;
    try { aliases = loadConfig(configFile).self.memberIds; } catch { aliases = undefined; }
    const res = replayCorpus(corpusDir, (io.now ?? (() => new Date()))(), undefined, aliases);
    if ('error' in res) { io.err(`replay-threads: ${res.error}\n`); return 1; }
    io.out(replayTable(res.rows, res.keepUntil));
    return replayExit(res.rows);
  }
  if (cmd === 'capture-threads') {
    // Attended only, checked before the config is read: a scheduled or piped run does nothing at all.
    if (!flags.has('--attended')) { io.err(`${NOT_ATTENDED}\n`); return EXIT.refused; }
    const num = (v: string | undefined) => (v === undefined ? undefined : /^\d{1,6}$/.test(v) ? Number(v) : NaN);
    const opts = { keepUntil: values['--keep-until'], max: num(values['--max']), offset: num(values['--offset']), byNames: values['--names'] !== undefined };
    const problem = captureOptionsProblem(opts, (io.now ?? (() => new Date()))());
    if (problem) { io.err(`capture-threads: ${problem}\n${USAGE}`); return 64; }
  }
  const config = loadConfig(configFile);
  const now = io.now ?? (() => new Date());
  // THE COPY GUARD, Q9: a run refused because this data folder is behind (a scheduled one included) is said by every
  // interactive command until the person acts (a gap row, an earlier-record row, a retire, or a run whose opening check
  // passes). Not by a sweep (it says its own), and not by the commands that ARE the person acting. On standard error.
  // With witness.copyGuard off (way out 5) the note is over: it is removed, never said.
  if (!config.witness.copyGuard) clearGuardRefusal(config.dataDir);
  else if (cmd !== 'sweep' && cmd !== 'witness gap' && cmd !== 'witness earlier-record' && cmd !== 'witness retire') {
    const said = guardRefusalNotice(config.dataDir);
    if (said !== null) io.err(said);
  }
  if (cmd === 'simulate') {
    // 12/13 (founder): offline over the person's history. No lock (no store, no LinkedIn), no plane, no keychain.
    const limit = values['--limit'];
    const turns = values['--turns'] ?? 'all';
    if (corpusDir === undefined || (limit !== undefined && !/^\d{1,3}$/.test(limit)) || Number(limit ?? 1) > SIMULATE_LIMIT_MAX || (turns !== 'all' && turns !== 'last')) {
      io.err(`simulate: give a corpus folder; --limit is a number from 0 to ${SIMULATE_LIMIT_MAX}; --turns is all or last\n${USAGE}`);
      return 64;
    }
    const r = await simulate({ config, corpusDir, now, turns, ...(limit !== undefined ? { limit: Number(limit) } : {}), ...(flags.has('--campaign-only') ? { campaignOnly: true } : {}) });
    io.out(simulateSummary(r));
    return r.status === 'ok' ? 0 : 1;
  }
  if (cmd === 'capture-threads') {
    const num = (v: string | undefined) => (v === undefined ? undefined : Number(v));
    // --names: a plain list, one display name per line. Its content is never printed (not even in an error).
    let names: string[] | undefined;
    if (values['--names'] !== undefined) {
      try { names = namesFromFile(readFileSync(values['--names'], 'utf8')); } catch { io.err(`capture-threads: the --names file cannot be read\n${USAGE}`); return 64; }
    }
    const r = await captureThreads({
      config, pack: linkedinPack, now, keepUntil: values['--keep-until'], max: num(values['--max']), offset: num(values['--offset']), names,
      attended: flags.has('--attended'), forgotten: () => forgottenNames(config, io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService)), ...(io.backupExclude ? { backupExclude: io.backupExclude } : {}),
    });
    io.out(captureThreadsSummary(r));
    return captureThreadsExit(r);
  }
  if (cmd === 'sweep') {
    const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
    // X has no pages to capture: `--capture` is refused with it rather than silently ignored.
    if (channel !== 'linkedin' && flags.has('--capture')) { io.err(`sweep: --capture reads LinkedIn pages; it does not apply to --channel ${channel}\n${USAGE}`); return 64; }
    const r = await sweep({ config, secrets, pack: channel === 'x' ? xPack : channel === 'email' ? emailPack : linkedinPack, now, capture: flags.has('--capture'), ...(io.backupExclude ? { backupExclude: io.backupExclude } : {}) });
    io.out(`${summary(r)}\n`);
    return EXIT[r.status];
  }
  if (cmd === 'x-key set') {
    // The token comes on standard input (e.g. `pbpaste | bantuo-edge x-key set`), so it is not in the shell history. Known
    // limit (as the seat token's, F8d): the keychain write passes it to `security -w`, so it is on that process's command
    // line for the moment the write runs. Only its shape is checked; only "stored" or the reason it was not is printed.
    const raw = (await (io.stdin ?? readAllStdin)()).trim();
    if (!/^[A-Za-z0-9%._~+/=-]{20,1024}$/.test(raw)) { io.err('x-key set: no token on standard input, or it is not a bearer token\n'); return 64; }
    const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
    await secrets.set(SECRET.xToken, raw);
    io.out(`X API token stored in the keychain (service ${config.keychainService}). \`sweep --channel x\` reads with it.\n`);
    return 0;
  }
  if (cmd === 'settled') {
    const f = latestSettled(config.dataDir);
    io.out(f ? readFileSync(f, 'utf8') : 'no settled log yet\n');
    return 0;
  }
  if (cmd === 'unlock') {
    const res = unlockSweepLock(config.dataDir, now(), { force: flags.has('--force') });
    if (res.status === 'none') { io.out('no sweep lock\n'); return 0; }
    if (res.status === 'removed') {
      io.out(`sweep lock removed (${res.why === 'forced' ? 'forced: a sweep that is still running stops at its next check (SWEEP_LOCK_LOST), which is at the end of the step it is in and can be minutes away; let it end before starting another' : res.why})\n`);
      return 0;
    }
    io.err(`${lockedMessage(res.lock, now(), 'the lock was NOT removed')}\n${res.why === 'fresh'
      ? 'It is not a readable lock and is fresh (a sweep may be writing it). Run this again in a moment, or pass --force.'
      : res.lock.holder?.identified === false
        ? 'A process has that pid, and the lock cannot say whether it is the sweep. If no sweep is running, pass --force.'
        : 'Its process is alive. If the sweep is running, wait for it. If it is hung, end that process and run this again, or pass --force.'}\n`);
    return EXIT_LOCKED;
  }
  if (cmd === 'content-hash status') {
    // Reads only: the store file is opened read-only and no key is used. No lock, no keychain, no request.
    try {
      const s = contentHashStatus(join(config.dataDir, 'store.sqlite'));
      // Settled logs from before the store's hashes were keyed (all of them, for a store no keyed build has opened).
      const old = s === null ? { files: 0, newest: null } : settledBefore(config.dataDir, s.keyedSince === null ? null : new Date(s.keyedSince));
      io.out(contentHashStatusText(s, { files: old.files, until: old.newest === null ? null : new Date(old.newest.getTime() + config.retentionDays * 86400e3).toISOString().slice(0, 10) }));
      return 0;
    }
    catch (e) { io.err(`the store could not be read (${(e as Error).message}). Nothing was changed.\n`); return 1; }
  }
  if (cmd === 'email self-test') {
    // Review of #13039 (#7): the email reader runs only on a Claude Code version it was seen working on. This starts the reader
    // once with NO call planned (the model is told to make none, and the relay would refuse any), checks its startup exactly as
    // a sweep does, and records the version. No Gmail tool is called and no mail is read. One model call.
    const r = await emailSelfTest({ dataDir: config.dataDir, model: config.models.reader, bin: config.claudeBin, env: config.claudeEnv, passEnv: config.passEnv, allowPlugins: config.allowPlugins, timeoutMs: config.stepTimeoutMs });
    if (r.ok) { io.out(`email self-test passed on Claude Code ${r.version}: exactly the three Gmail read tools at startup; this version is recorded for the email reader.\n`); return 0; }
    io.err(`email self-test refused (${r.code}): the email reader will not run on this version until it passes.\n`);
    return 1;
  }
  if (cmd === 'thread-zone status') {
    // 12/19 (b). Reads only: counts and zone names, the store opened read-only, no key, no lock.
    try {
      const z = threadZoneStatus(join(config.dataDir, 'store.sqlite'));
      io.out(threadZoneStatusText(z, localZone()));
      return 0;
    } catch (e) { io.err(`the store could not be read (${(e as Error).message}). Nothing was changed.\n`); return 1; }
  }
  if (cmd === 'thread-zone set-unknown') {
    // 12/19 (b): under the sweep lock, as every command that writes the data folder. No key: the zone is not sealed.
    if (zoneArg === undefined) { io.err(USAGE); return 64; }
    if (!knownZone(zoneArg)) { io.err(`not a known time zone: ${JSON.stringify(zoneArg)} (an IANA name, such as America/Los_Angeles). Nothing was changed.\n`); return 64; }
    const held = acquireSweepLock(config.dataDir, now());
    if (!held.ok) { io.err(`${lockedMessage(held, now(), 'the store was not changed')}\n`); return EXIT_LOCKED; }
    try {
      const n = setUnknownThreadZone(join(config.dataDir, 'store.sqlite'), zoneArg);
      io.out(`${n} thread(s) with no zone set to ${zoneArg}. A read in another zone now moves their messages to it.\n`);
      return 0;
    } catch (e) { io.err(`the store could not be changed (${(e as Error).message}). Nothing was changed.\n`); return 1; }
    finally { held.release(); }
  }
  if (cmd === 'forget') {
    // Per-party keys P4 (src/forget.ts; the README, "Forgetting a person"). Under the sweep lock. Every id is checked against
    // the plane's own list of erased items before anything is changed.
    const held = acquireSweepLock(config.dataDir, now());
    if (!held.ok) { io.err(`${lockedMessage(held, now(), 'nothing was removed')}\n`); return EXIT_LOCKED; }
    let store: Store | undefined;
    try {
      const refused = flags.has('--refused');
      if (refused && idArgs.length > 0) throw new ForgetRefused('BAD_ID', '--refused takes no item ids');
      const given = refused ? [] : parseItemIds(idArgs);
      if (!existsSync(join(config.dataDir, 'store.sqlite'))) throw new ForgetRefused('NO_STORE', 'there is no store in this data folder');
      const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
      // Read, never made: a new store key could open nothing here.
      const have = await secrets.get(SECRET.storeKey);
      const key = Buffer.from(have ?? '', 'base64');
      if (key.length !== 32) throw new ForgetRefused('NO_STORE_KEY', 'the store key is not in the keychain');
      const token = await secrets.get(SECRET.seatToken);
      if (!token) throw new ForgetRefused('NO_SEAT', 'no seat token in the keychain, so the plane cannot be asked what it erased');
      const client = new PlaneClient({ baseUrl: config.planeUrl, token, settled: new SettledLog(config.dataDir, newSweepId(now()), now), tries: config.post.tries, backoffMs: config.post.backoffMs, ...(io.fetch ? { fetch: io.fetch } : {}) });
      store = new Store(join(config.dataDir, 'store.sqlite'), key);
      const r = await client.get(ERASED_ROUTE);
      if (!r.ok) throw new ForgetRefused('NO_LIST', `the plane did not say what it erased (${r.error})`);
      const erased = erasedIdsFrom(r.body);
      // What the plane itself refused as erased when it was sent: a plane restored from before the person's first item
      // knows them so, and cannot list them.
      const ids = refused ? store.erasedSaid() : given;
      if (ids.length === 0) throw new ForgetRefused('NONE_REFUSED', 'the plane has refused no item of this store as erased');
      const said = new Set(store.erasedSaid());
      const unknown = ids.filter((i) => !erased.has(i) && !said.has(i)).length;
      if (unknown > 0) throw new ForgetRefused('NOT_ERASED', `${unknown} of ${ids.length} id(s) are not among the items the plane erased. Erase the person there first. If the plane was restored from an old backup, run a sweep, then \`bantuo-edge forget --refused\``);
      const apply = !flags.has('--check');
      const p = forgetItems(store, config.dataDir, ids, { apply, now: now(), ref: keyedRef(refKey(key)) });
      if (refused) io.out(`items the plane refused as erased:\n${ids.map((i) => `  ${i}`).join('\n')}\n`);
      io.out(forgetText(p, apply));
      if (apply && store.scrubOwed()) io.err('the store file is busy: its old bytes go at the next sweep.\n');
      return p.failed.length > 0 ? 1 : 0;
    } catch (e) {
      if (!(e instanceof ForgetRefused)) throw e;
      io.err(`refused (${e.code}): ${e.message}. Nothing was removed.\n`);
      return EXIT.refused;
    } finally { store?.close(); held.release(); }
  }
  if (cmd === 'store-key status') {
    // GAP-198(e). Reads only: the store opened read-only, no key, no lock.
    const file = join(config.dataDir, 'store.sqlite');
    if (!existsSync(file)) { io.out('no store yet: the first sweep makes one, on key scheme 2\n'); return 0; }
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const s = storeKeyScheme(db);
      io.out(s === 2 ? 'key scheme 2: a subkey per job\n' : 'key scheme 1: the store key does every job (run: bantuo-edge store-key upgrade --dry-run)\n');
      return 0;
    } finally { db.close(); }
  }
  if (cmd === 'store-key upgrade') {
    // GAP-198(e): the one-time move to per-job subkeys (src/rekey.ts; the README, "One subkey per job"). Under the sweep lock, as every command
    // that writes the data folder. The store key is READ from the keychain and never written: a missing key is refused,
    // never made (a new key would make the store unreadable).
    const held = acquireSweepLock(config.dataDir, now());
    if (!held.ok) { io.err(`${lockedMessage(held, now(), 'the store was not changed')}\n`); return EXIT_LOCKED; }
    try {
      const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
      const have = await secrets.get(SECRET.storeKey);
      if (!have) { io.err('no store key in the keychain: nothing to upgrade, and nothing was changed.\n'); return 1; }
      const key = Buffer.from(have, 'base64');
      if (key.length !== 32) { io.err('the store key in the keychain is not 32 bytes. Nothing was changed.\n'); return 1; }
      let token: string | null = null;
      try { token = await secrets.get(SECRET.seatToken); } catch { token = null; }
      const dryRun = flags.has('--dry-run');
      const stamp = now().toISOString().replace(/[:.]/g, '-');
      const backupTo = backupFile ?? join(config.dataDir, `store.pre-subkeys-${stamp}.sqlite`);
      const c = upgradeStoreKeys(join(config.dataDir, 'store.sqlite'), key, { dryRun, now: now(), seatToken: token, ...(dryRun ? {} : { backupTo }) });
      io.out(storeRekeyText(c));
      return 0;
    } catch (e) {
      io.err(`refused${e instanceof StoreRekeyRefused ? ` (${e.code})` : ''}: ${(e as Error).message}. The store was not changed.\n`);
      return 1;
    } finally { held.release(); }
  }
  if (cmd === 'receipts export') {
    // The file is to be kept as private as the store.
    let journal: Journal | null;
    try { journal = Journal.open(config.dataDir, { readOnly: true }); } catch (e) { io.err(`${(e as Error).message}. Nothing was exported.\n`); return 1; }
    if (!journal) { io.err('no journal of receipts in the data folder (witness.db): nothing to export. A journal is started by the first sweep with witness.enabled on against a ledger that issues receipts.\n'); return 1; }
    // Piece 5e: A HELLO FIRST, so the file's newest receipt is as fresh as it can be (the verifier counts nothing that
    // stands in the log after the newest receipt the file holds). Only for an install that witnesses and is not retired:
    // with witnessing off, or after `witness retire`, the command reads only, exactly as it did. `--no-hello` keeps it
    // read-only too, and so does a sweep that holds the lock: each says so. Whatever the hello came to, the file is written.
    let helloDue = false;
    try { helloDue = config.witness.enabled && !journal.isRetired(); } finally { journal.close(); }
    if (helloDue) {
      const line = await helloBeforeExport(config, io, now, flags.has('--no-hello'));
      // Standard output is the file itself when no --out was given: what is said of the hello then goes to standard error.
      if (outFile === undefined) io.err(line); else io.out(line);
      try { journal = Journal.open(config.dataDir, { readOnly: true }); } catch (e) { io.err(`${(e as Error).message}. Nothing was exported.\n`); return 1; }
      if (!journal) { io.err('no journal of receipts in the data folder (witness.db): nothing to export.\n'); return 1; }
    } else {
      // Reads only: no lock, and it works while a sweep is writing.
      journal = Journal.open(config.dataDir, { readOnly: true })!;
    }
    try {
      // Piece 6b: THE FILE SAYS WHEN IT WAS WRITTEN (`exportedAt`, this computer's clock), on EVERY export: with `--no-hello`,
      // when the hello got no answer, when a sweep holds the lock, on a retired install, with witnessing off. It is the one
      // thing in the file that moves while a ledger is silent (a sweep then stops before its hello, or sends the same open
      // hello again: either way the journal gets no new row), and the verifier measures the age of a cut export to it. This is the ONE place the command
      // writes its file, so no way through the command leaves the key out.
      const text = receiptsText(journal.export({ exportedAt: toWholeSecond(now().toISOString()) }));
      if (outFile === undefined) io.out(text);
      else { writePrivate(outFile, text); io.out(`receipts written to ${outFile} (give it to the verifier with --receipts; keep it as private as the edge's store)\n`); }
      return 0;
    } finally { journal.close(); }
  }
  if (cmd === 'witness gap' || cmd === 'witness retire' || cmd === 'witness earlier-record' || cmd === 'hello') {
    // Each adds to the journal, so each takes the sweep lock, as `captures` does: never while a sweep is writing it.
    const held = acquireSweepLock(config.dataDir, now());
    if (!held.ok) {
      io.err(`${lockedMessage(held, now(), 'nothing was added to the journal')}\n`);
      return EXIT_LOCKED;
    }
    try {
      if (cmd === 'witness earlier-record') {
        // The person's word that this data folder was started on a sign-in that already had a record. Written to the journal
        // only: nothing is sent and no key is used. It can be said BEFORE the first sweep (the journal is started for it) or
        // at any time after; once is enough.
        let journal: Journal | null;
        try { journal = Journal.open(config.dataDir, { create: true }); } catch (e) { io.err(`${(e as Error).message}. Nothing was written.\n`); return 1; }
        try {
          if (!journal) { io.err('the journal of receipts could not be opened. Nothing was written.\n'); return 1; }
          if (journal.isRetired()) { io.err(`${new JournalRetired().message}. Nothing was written.\n`); return 1; }
          if (journal.saysEarlierRecord()) { io.out('this journal already says that its sign-in had an earlier record. Nothing was written.\n'); return 0; }
          // Said BEFORE the row is written (the command asks nothing: it is run from scripts too). The word cannot be taken back.
          io.out(EARLIER_RECORD_WARNING);
          const n = journal.earlierRecord(toWholeSecond(now().toISOString()));
          clearGuardRefusal(config.dataDir);
          io.out(`journal row ${n}: this data folder was started on a sign-in that had an earlier record. Now export the receipts file again (bantuo-edge receipts export --out receipts.json) and give it to the verifier.\n`);
          return 0;
        } finally { journal?.close(); }
      }
      if (cmd === 'witness gap' && flags.has('--journal-lost')) {
        // The person's word that the journal is gone. Only when it IS gone (missing, empty, unreadable): a readable
        // journal is never replaced. What stood there is kept beside the new one, under another name, never deleted.
        const state = Journal.state(config.dataDir);
        if (state === 'ok') { io.err('the journal of receipts (witness.db) is there and can be read: it is not lost. Nothing was written. (After restoring the data folder from a backup, run: bantuo-edge witness gap)\n'); return 1; }
        // Only for an edge that HAS witnessed: one that never did has lost nothing, and its first sweep starts a journal.
        const storeFile = join(config.dataDir, 'store.sqlite');
        let witnessedBefore = false;
        if (existsSync(storeFile)) {
          const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
          const store = new Store(storeFile, await storeKey(secrets));
          try { witnessedBefore = store.witnessed() && store.witnessMeta('journaled') === '1'; } finally { store.close(); }
        }
        if (!witnessedBefore) { io.err('this edge\'s store does not show that it ever witnessed: no journal was lost, and nothing was written. A journal is started by the first sweep with witness.enabled on against a ledger that issues receipts.\n'); return 1; }
        if (state !== 'missing') {
          const file = journalPath(config.dataDir);
          const aside = `${file}.lost-${now().toISOString().replace(/[-:.]/g, '')}`;
          // What stood there is kept WHOLE: its write-ahead file is folded into it when it can be opened; when it cannot,
          // the three files are kept together under the new name. Nothing of it is deleted.
          // (A file that is no database is not opened at all: SQLite may discard a write-ahead file it cannot match to it.)
          if (state === 'empty') { try { const old = new DatabaseSync(file); try { old.exec('pragma wal_checkpoint(truncate)'); } finally { old.close(); } } catch { /* kept as it is */ } }
          renameSync(file, aside);
          for (const ext of ['-wal', '-shm']) if (existsSync(`${file}${ext}`)) renameSync(`${file}${ext}`, `${aside}${ext}`);
          io.out(`the file that stood there was kept as ${aside}\n`);
        }
        const fresh = Journal.open(config.dataDir, { create: true })!;
        try {
          const n = fresh.gap(toWholeSecond(now().toISOString()), { journalLost: true });
          // CG-c: a gap row, like `witness gap`: a copy-guard refusal noted before it is over.
          clearGuardRefusal(config.dataDir);
          io.out(`a new journal was started; its row ${n} says the journal before it was lost. The next sweep's hello names no receipt. The verifier reads everything this edge sent before it as not witnessed.\n`);
          return 0;
        } finally { fresh.close(); }
      }
      if (cmd === 'witness gap') {
        let journal: Journal | null;
        try { journal = Journal.open(config.dataDir); } catch (e) { io.err(`${(e as Error).message}. Nothing was written. If the journal is gone for good: bantuo-edge witness gap --journal-lost\n`); return 1; }
        try {
          if (!journal || journal.isEmpty()) { io.err('no journal of receipts in the data folder (witness.db), or an empty one: there is nothing a gap could be in. Nothing was written.\n'); return 1; }
          if (journal.isRetired()) { io.err(`${new JournalRetired().message}. Nothing was written.\n`); return 1; }
          // Said BEFORE the row is written (the command asks nothing: it is run from scripts too). The word cannot be taken back.
          io.out(WITNESS_GAP_WARNING);
          const n = journal.gap(toWholeSecond(now().toISOString()));
          clearGuardRefusal(config.dataDir);
          io.out(`journal row ${n}: a gap. The verifier reads what stands before it as a gap in this record: PARTIAL, not a failure. Run a sweep, then export the journal again.\n`);
          return 0;
        } finally { journal?.close(); }
      }
      if (cmd === 'witness retire') {
        // The person's word that this install is finished. Written to the journal only: nothing is sent, and no key is used.
        let journal: Journal | null;
        try { journal = Journal.open(config.dataDir); } catch (e) { io.err(`${(e as Error).message}. Nothing was written.\n`); return 1; }
        try {
          if (!journal || journal.isEmpty()) { io.err('no journal of receipts in the data folder (witness.db), or an empty one: this install never witnessed, so there is nothing to retire. Nothing was written.\n'); return 1; }
          if (journal.isRetired()) { io.out('this install is already retired: the journal\'s last row says so. Nothing was written.\n'); return 0; }
          // Piece 5e, fix round: A LAST HELLO FIRST, with witnessing on (the same request `receipts export` makes, with the
          // open requests of earlier sweeps sent again before it). The retired file's newest receipt then stands after
          // everything the ledger has written so far: a retired install can never get a newer one, so whatever stood after
          // its newest receipt would be in no count of the verifier for good. IF THE HELLO CANNOT BE MADE the install is
          // retired all the same, and it is said: a person must be able to retire an install whose ledger cannot be
          // reached (a lost network, a ledger that is gone), and the row is their own word, not the ledger's. The row names
          // the newest receipt the journal holds when it is written (`Journal.retire`), with the hello or without it.
          // `--no-hello` (fix round 2): nothing is sent. For a COPY of a data folder: a hello from a copy is one more
          // receipt in the seat's name that the live folder's journal has no row for, and one gap row excuses one stretch.
          if (config.witness.enabled && flags.has('--no-hello')) io.out(`${RETIRE_NO_HELLO}\n`);
          if (config.witness.enabled && !flags.has('--no-hello')) {
            journal.close();
            journal = null;
            let said: string;
            try {
              const h = await sayHello(config, io, now);
              said = h.kind === 'on' ? `a last hello: receipt ${h.receipt.slice(0, 12)}… journaled (${h.held} held in all), so this install's newest receipt stands after everything the ledger has written so far. (If this data folder is a COPY of one that is still in use, that hello was a mistake: a copy is retired with --no-hello. See "Do not copy a data folder that witnesses" in the README.)`
                : `NO LAST HELLO could be made (${h.kind === 'no-token' ? 'no seat token in the keychain' : h.kind === 'no-plan' ? `the ledger did not answer: ${h.error}` : h.kind === 'refused' ? h.line : h.kind === 'offline' ? h.why : h.text}). ${RETIRE_WITHOUT_HELLO}`;
            } catch (e) { said = `NO LAST HELLO could be made (${(e as Error).message}). ${RETIRE_WITHOUT_HELLO}`; }
            io.out(`${said}\n`);
            journal = Journal.open(config.dataDir);
            if (!journal || journal.isEmpty()) { io.err('the journal of receipts could not be opened again. Nothing was written.\n'); return 1; }
          }
          // THE COPY GUARD (R5, Q10 a+): every open row the guard stopped never left. Closed BEFORE the `retired` row with the
          // edge's code EDGE_NEVER_SENT, which a verifier from 0.17.0 reads as not sent: a retired copy's file given by
          // mistake (or with --all-installs) then charges an honest ledger nothing for it.
          const neverSent = journal.closeStopped(toWholeSecond(now().toISOString()));
          if (neverSent > 0) io.out(`${neverSent} request(s) the copy guard had stopped (they never left this computer) are closed as never sent (EDGE_NEVER_SENT), before the retired row.\n`);
          const open = journal.pending().length;
          const n = journal.retire(toWholeSecond(now().toISOString()));
          clearGuardRefusal(config.dataDir);
          io.out(`journal row ${n}: this install is retired. Nothing is written to this journal after it, and this data folder will not sweep again, with witnessing on or off (to run the edge here again, use a new data folder).\n`
            + `${open ? `${open} request(s) of this install had no answer when it was retired: the verifier finds the ones that reached the ledger by their own ids.\n` : ''}`
            + 'Now export the receipts file and KEEP it: bantuo-edge receipts export --out receipts.json. Given to the verifier with every other install\'s file and --all-installs, it makes anything written in this install\'s seat\'s name after this row a failure. Without the file that cannot be said.\n');
          return 0;
        } finally { journal?.close(); }
      }
      if (!config.witness.enabled) { io.err('witness.enabled is off in the edge config: hello does nothing. Nothing was sent.\n'); return 1; }
      const h = await sayHello(config, io, now);
      if (h.kind === 'no-token') { io.err('no seat token in the keychain: nothing was sent.\n'); return 1; }
      if (h.kind === 'no-plan') { io.err(`the ledger did not answer (${h.error}): nothing was journaled.\n`); return 1; }
      if (h.kind === 'on') { io.out(`hello: receipt ${h.receipt.slice(0, 12)}… journaled (${h.held} held in all)\n`); return 0; }
      if (h.kind === 'refused') { io.err(`refused: ${h.line}\n`); return EXIT.refused; }
      if (h.kind === 'offline') { io.err(`${h.why}: its row stays open in the journal, and the next sweep sends it again.\n`); return 1; }
      io.out(`${h.text}\n`);
      return 0;
    } finally { held.release(); }
  }
  // captures. Both forms delete in the data folder (the listing purges: F15), so both run under the sweep lock
  // (review of #11524, 7): never while a sweep is writing its capture there.
  const lock = acquireSweepLock(config.dataDir, now());
  if (!lock.ok) {
    io.err(`${lockedMessage(lock, now(), 'no capture was listed or deleted')}\n`);
    return EXIT_LOCKED;
  }
  try {
    if (flags.has('--delete')) {
      const gone = deleteAllCaptures(config.dataDir, now());
      io.out(gone.length ? `deleted ${gone.length} capture folder(s):\n${gone.map((p) => `  ${p}`).join('\n')}\n` : 'no captures\n');
      return 0;
    }
    // Listing purges too (F15): a capture older than 48 hours is deleted here, not only when a sweep starts.
    const t = now();
    const expired = deleteExpiredCaptures(config.dataDir, t);
    if (expired.length) io.out(`deleted ${expired.length} capture folder(s) older than 48 hours:\n${expired.map((p) => `  ${p}`).join('\n')}\n`);
    // 12/13: thread corpora (`capture-threads`) past their keep-until date are deleted here too.
    const corporaGone = deleteExpiredCorpora(config.dataDir, t);
    if (corporaGone.length) io.out(`deleted ${corporaGone.length} thread corpus folder(s) past their keep-until date:\n${corporaGone.map((p) => `  ${p}`).join('\n')}\n`);
    const all = listCaptures(config.dataDir, t);
    const corpora = listCorpora(config.dataDir);
    if (!all.length && !corpora.length) { io.out('no captures\n'); return 0; }
    if (all.length) io.out(`${all.map((c) => `${c.path}  age ${formatAge(c.ageMs)}  pages ${c.pages}`).join('\n')}\n`);
    if (corpora.length) io.out(`${corpora.map((c) => `${c.path}  thread corpus  kept until ${c.keepUntil ?? '(unreadable)'}  deleted after ${c.expiresAt.toISOString()}  conversations ${c.conversations}`).join('\n')}\n`);
    return 0;
  } finally { lock.release(); }
}

/**
 * True when this file is the program node was started with. Compared by resolved path: started
 * through a symlink (an install dir like app/current, npm's bin links, /var vs /private/var on
 * macOS) the two paths differ in text, and a text comparison made the CLI exit 0 having done
 * nothing (found 12/2, installing the schedule).
 */
export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e: unknown) => {
    process.stderr.write(`bantuo-edge: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
