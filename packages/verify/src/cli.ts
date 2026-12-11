#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { exitCode, formatReport, verifyText, type VerifyOptions } from './report.ts';

/**
 * bantuo-verify <export.json> [--json] [--now <timestamp>] [--manifests <manifests.json>] [--receipts <receipts.json>]... [--all-installs] [--no-receipts] [--allow-partial]
 *
 * `--receipts`: the record your own edge keeps of what it sent and of every receipt the
 * ledger gave it (`bantuo-edge receipts export --out receipts.json`). With it check 7 is
 * run against the log; without it a log that holds receipts is PARTIAL. With it the counts
 * are read at the newest receipt the file holds (0.14.0): what the log holds after that
 * receipt is in no count, and `--now` is set aside. Give it once for
 * each install of the edge (each computer it runs on keeps its own record): the same file
 * twice, or two exports of one install, is refused (exit 2).
 *
 * `--all-installs`: YOUR WORD that the receipts files given are every install of the edge
 * you have ever run on this ledger. With it, anything written in the name of a seat none of
 * the files knows FAILS check 7; without it, it is PARTIAL. Do not pass it if an install is
 * gone with its record, or if you are not sure. It needs at least one `--receipts`.
 *
 * `--no-receipts` (GAP-200, 0.19.0): YOUR WORD that your edge never got a receipt from this
 * ledger. Without it, a log that holds no receipt and no `--receipts` file is PARTIAL
 * (`LOG_HOLDS_NO_RECEIPT`, exit 3): a ledger that stripped every receipt from the log reads
 * exactly like that, and only `--receipts` catches it. With it, check 7 is "nothing to check".
 * Not with `--receipts` (usage error, exit 2).
 *
 * `--help` (or `-h`): what each flag is for (`HELP`), on standard output; exit 0.
 *
 * Exit 0: every implemented check passes. Exit 1: a check fails, or the export cannot be
 * verified. Exit 2: usage, a file cannot be read, or the receipts file is refused (not
 * readable, another version, another person's): no check was run. Exit 3 (12/4): no check failed and at
 * least one is PARTIAL: it could not stand behind everything it looked at. `--allow-partial`
 * makes that case exit 0; the report still prints PARTIAL and its last line still says so.
 * Offline: reads the files named, nothing else, and no clock: counts that depend on a time
 * are read at `--now`, or at the export's own `exportedAt`. A CUT export (format 5, 0.15.0)
 * is read at its own last event: `--now` is set aside for it, and the report says so.
 */
const USAGE = 'usage: bantuo-verify <export.json> [--json] [--now <timestamp>] [--manifests <manifests.json>] [--receipts <receipts.json>]... [--all-installs] [--no-receipts] [--allow-partial]\n       bantuo-verify --help\n';
/** `--help`: what each flag is for, in the words the report itself uses. Printed to standard output; exit 0. */
export const HELP = `${USAGE}
Checks an export of your ledger's log, offline: it reads the files you name and nothing else.

  <export.json>      The export of your log (from the ledger).

  --receipts <file>  The record YOUR OWN EDGE keeps of what it sent and of every receipt the
                     ledger gave it. Write it on the computer that runs your edge:
                         bantuo-edge receipts export --out receipts.json
                     With it, check 7 compares the log with what your edge recorded: that the
                     log still holds every receipt your edge was given, that what your edge
                     sent stands there unchanged, and that nothing stands in its seat's name
                     that it did not send. Without it, a log that holds receipts is PARTIAL:
                     nothing in it is vouched for as witnessed.
                     Give it ONCE FOR EACH INSTALL of the edge (each computer, each data
                     folder keeps its own record):
                         --receipts laptop.json --receipts desktop.json
                     The same file twice, or two exports of one install, is refused. To keep
                     the two files in step: let no sweep run, export the receipts file FIRST,
                     then the log, at once. (The receipts export says hello to the ledger
                     first, so its newest receipt is from that moment. What the log holds
                     AFTER that receipt is in no count of this report: TAIL_NOT_COUNTED.)
                     ON A COPY of the edge's data folder, or one put back from a backup
                     while the edge runs elsewhere, export with --no-hello:
                         bantuo-edge receipts export --no-hello --out receipts.json
                     A hello from a copy is a receipt the live folder's record has no row
                     for, and the live install's file then FAILS (SEAT_EVENT_NOT_SENT).
                     The file has no message text, but it says what was decided about each
                     item and when: keep it as private as the edge's store.

  --all-installs     YOUR WORD that the receipts files you gave are EVERY install of the edge
                     you have ever run on this ledger. It needs at least one --receipts.
                     Without it: events written by a seat none of your files knows are
                     reported as not witnessed (PARTIAL), and a silent check that rests on one
                     is not counted as a match. That is the right reading while a file is
                     missing.
                     With it: such events FAIL check 7, from this log's first receipt on (or,
                     when a file says its journal was lost and begun again, from that file's
                     first receipt on). And anything written in the name of a RETIRED
                     install's seat after that install's last receipt fails too.
                     Do NOT pass it if an install is gone and its receipts file with it, or if
                     you are not sure: the failures would then be about your own missing
                     file, not about the ledger. A receipts file is your own and unsigned: the
                     word is a statement you make to yourself, and proves nothing to others.

  --no-receipts      YOUR WORD that your edge has NEVER been given a receipt by this ledger.
                     Without it, a log that holds no receipt, checked with no --receipts file,
                     is PARTIAL (LOG_HOLDS_NO_RECEIPT): a ledger that removed every receipt
                     from the log would read exactly like that. --receipts is the defence: a
                     log stripped of receipts then FAILS (RECEIPT_NOT_IN_LOG). If your edge
                     ever ran against this ledger, give its receipts file instead. Not with
                     --receipts.

  --manifests <file> Pack manifests, beside any the export carries.
  --now <timestamp>  The time the counts are read at (default: the export's own time). Not
                     used with --receipts: the counts are then read at the newest receipt.
                     Not used with a CUT export either: it is read at its own last event.

A CUT EXPORT (format 5) is what a ledger hands you while something must stay hidden from
you (a silent check, a spot-check card): the log up to a week's edge, and no more. The
report says so first. Give your receipts file with it: only your own edge's record says how
old the cut is and binds what it withholds. Without one, or with one that proves nothing
(an install that was idle, a ledger that stopped answering), the result is PARTIAL
(CUT_NOT_BOUNDED), never a pass. A receipt your edge was given that is still missing from
the export after 54 days is PARTIAL (CUT_HELD_BACK); after 54 days plus the longest time a
spot-check card may stay open it FAILS (CUT_TOO_OLD). For both: download the export again
first; an old download reads the same.

A GAP ROW in a receipts file is your own word (bantuo-edge witness gap) that the edge's data
folder was put back from a backup, or that a copy of it sent while it did not. The edge's
copy guard (when it is on) offers it when the ledger says the folder is behind. It excuses
ONE stretch of the log, and the result is PARTIAL (WITNESS_GAP) for good, never a pass.
Nothing vouches for what stands in that stretch, so two rules read it: a hold there exempts
no later draw (GAP_HOLD_DRAWN: one miss for each later ruling the week's seed draws; if you
judge the item harmless, release the hold in the queue), and an outcome there scores
nothing by itself (the first outcome your edge sent after the stretch does). Both apply to
logs you already have. This verifier cannot tell a gap row the ledger prompted from one you
chose. A request your edge closed as never sent (EDGE_NEVER_SENT, EDGE_RECORD_BEHIND) is in
no count; runs the copy guard stopped are said in one line, never a finding.

  --json             The report as JSON.
  --allow-partial    Exit 0 on PARTIAL (the report still says PARTIAL).

Exit codes: 0 every implemented check passes; 1 a check fails, or the export cannot be
verified; 2 usage, a file cannot be read, or a receipts file is refused (no check was run);
3 no check failed and at least one is PARTIAL (not a pass).
`;
const usage = (): never => {
  process.stderr.write(USAGE);
  process.exit(2);
};
const read = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    process.stderr.write(`cannot read ${path}\n`);
    process.exit(2);
  }
};

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}
let json = false;
let allowPartial = false;
const files: string[] = [];
const opts: VerifyOptions = {};
const receipts: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--json') json = true;
  else if (a === '--allow-partial') allowPartial = true;
  else if (a === '--all-installs') opts.allInstalls = true;
  else if (a === '--no-receipts') opts.noReceipts = true;
  else if (a === '--now' || a === '--manifests' || a === '--receipts') {
    const v = args[++i];
    if (v === undefined) usage();
    else if (a === '--now') opts.now = v;
    // One receipts file per install of the edge: an install keeps one record, whatever seats it has had.
    else if (a === '--receipts') receipts.push(read(v));
    else opts.manifestsText = read(v);
  } else if (a.startsWith('--')) usage();
  else files.push(a);
}
if (files.length !== 1) usage();
// The word is about the files given: with none there is nothing for it to be about.
if (opts.allInstalls === true && receipts.length === 0) {
  process.stderr.write('--all-installs says the receipts files given are every install of your edge: give at least one with --receipts\n');
  usage();
}
// GAP-200: the word that the edge never got a receipt cannot stand beside a receipts file.
if (opts.noReceipts === true && receipts.length > 0) {
  process.stderr.write('--no-receipts says your edge never got a receipt: do not give --receipts with it\n');
  usage();
}
if (receipts.length === 1) opts.receiptsText = receipts[0]!;
else if (receipts.length > 1) opts.receiptsTexts = receipts;
const report = verifyText(read(files[0]!), opts);
process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
process.exit(exitCode(report, allowPartial));
