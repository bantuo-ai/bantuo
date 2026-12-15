# @bantuo/verify

The offline verifier. Give it a person's exported ledger and it recomputes, from the
file alone, whether the hosted ledger's record follows the rules it claims to follow, and,
with your edge's receipts file, whether it still holds what your edge sent. It does not
prove the ledger honest: what it cannot see is listed below. It runs the same
code from `@bantuo/core` that the ledger runs. It imports nothing from the hosted
service and makes no network call.

```bash
npm install && npm run build
npx bantuo-verify export.json          # one line per check
npx bantuo-verify export.json --json   # the same, as a JSON report
npx bantuo-verify export.json --manifests manifests.json   # pack manifests the export does not carry
npx bantuo-verify export.json --now 2026-12-31T00:00:00Z   # read the counts as of a time
npx bantuo-verify export.json --allow-partial              # exit 0 for a PARTIAL result too
npx bantuo-verify export.json --receipts receipts.json     # check the log against your own edge's record (check 7)
npx bantuo-verify export.json --receipts laptop.json --receipts desktop.json                 # one file per install of your edge
npx bantuo-verify export.json --receipts laptop.json --receipts desktop.json --all-installs  # and your word that these are ALL of them
npx bantuo-verify export.json --no-receipts                # your word that your edge NEVER got a receipt (a log with none is then "nothing to check")
npx bantuo-verify --help               # what each flag is for, `--receipts` and `--all-installs` at length
```

A **cut export** (format 5: a file the ledger ends early while something must stay hidden
from you) is read with the same command. Give your receipts file with it: see "A cut
export".

| Exit | Means |
| --- | --- |
| 0 | Every implemented check passes |
| 1 | A check fails, or the file can't be verified |
| 2 | The command is used wrongly, or a file can't be read, or the receipts file is refused (not readable, another version, another person's). No check was run, and it says nothing about the log. In the JSON report: `"refused": true`, `"refusedFile": "receipts"`, `"checks": []`, and `problem` says why |
| 3 | No check failed, and at least one is PARTIAL (see below). With `--allow-partial` this case exits 0; the report still prints PARTIAL and its last line still says so |

**What a pass means, and what it does not.** The verifier does not take the ledger's word:
it recomputes what it can from the file, and since 0.9.0 it also checks things a ledger
could once simply assert (when an epoch opened and closed, which seed it used, which
manifest scored a check, what time "now" is). It still has limits, and it states them:

- **Check 1 proves the log is internally consistent. It does not prove that nothing was
  removed or rewritten.** Each hash follows from its event and the one before it, and no
  event is dated before the one before it. But the hashes need no secret, so a party able to
  recompute them (the ledger is) can drop an event, change one, or cut the log short, hash
  the rest again, and check 1 still passes. That changes only when someone outside the
  ledger keeps a head hash it was once given. A log written by a ledger that issues
  RECEIPTS has that: the person's own edge keeps each one, and check 7 looks every one of
  them up in the log (`--receipts`; see "Check 7"). A log with no receipt has nothing of
  the kind, and check 1's line says so, as it always did.
- **Times are the ledger's clock.** The verifier checks that they never go back and that
  each rule about a time holds between them. Without a receipts file it cannot check them
  against anything else: a ledger that dates everything consistently late is not caught.
  With one, check 7 compares them with your edge's own clock where a receipt pairs an event
  with your edge's record (step 7h). A disagreement is a flag, not a proof: your computer's
  clock is unsigned too.
- **In a log with no receipt, item ids are chosen by the ledger, so which items are drawn
  is not bound.** An item's
  id is derived from a key the ledger computes; the ledger can try keys. In a log that holds
  receipts a new item's id is made from a nonce the EDGE chose (check 3 recomputes it), and
  check 7 compares that nonce with the one in the edge's record. In a log with no receipt
  nothing binds it. See "Check 3" and "Check 7".
- **Seeds are consistent with the log; they are not proven to be older than the rulings they
  decide.** The ledger makes every seed, holds every key and writes every event. It could
  make a whole log again from the start, trying seeds and item ids until the draws fall
  where it wants, and every check but check 7 with your edge's receipts file would pass.
  Only something held OUTSIDE
  the ledger ends that: a head receipt someone else keeps (check 7), and the edge's
  commitment to an item before the ledger sees it. Both exist only for a log that holds
  receipts, and only with the edge's receipts file; with it, check 7 also works out again,
  from where the events stand, whether each ruling's item was sent after a receipt that
  covers the week's seed (step 7g). Check
  3's own line says which of this holds for the log in hand.
- **Event times are the ledger's own word, and they decide which rulings can be drawn.** A
  ruling dated more than 24 hours after its item is never drawn. The verifier counts, on
  check 3's line, the rulings each seed draws that were not eligible, by reason, and leaves
  an epoch out for a kind when too many were lost that way (below). It cannot check a time
  against the world.
- **What this version does about it:** it leaves out, BY EPOCH, the checks it cannot stand
  behind (the first epoch, an abandoned one, the one after an abandonment, one that opened
  at a changed rate), and it reports the ways a ledger could choose what gets checked
  (abandoning an epoch, a week at rate 0, rulings dated late, items under a manifest the
  verifier does not know) as PARTIAL. It does not make them impossible, and it cannot tell
  an honest use from a dishonest one.
- **What receipts do not change** (piece 7, the edge-as-witness design's section 14). The
  edge is the witness: a ledger working with a modified edge can still shape a number. A log
  whose person is also the ledger's operator is witnessed by that operator's own edge, so its
  receipts convince no one else; only a public anchor (not built) or someone else's log
  changes that. Your own answers on the ledger's pages are shown to you, not signed by you
  (the answers summary says so). Times are compared with your edge's clock where a receipt
  pairs them, and a disagreement is a flag, not a proof. A third party given your log
  without your receipts file gets PARTIAL; with it, they are trusting your file, which is
  unsigned. Nothing here touches a replay: only the edge can re-run one.

**PARTIAL.** A check can come out `pass`, `FAIL`, `PARTIAL` or `not in this version`
(check 7 on a log with no receipt prints `nothing to check`; see "Check 7").
PARTIAL means no rule of the log is broken and the check still cannot stand behind
everything it looked at. It is not a pass: the report's last line is then
`result: PARTIAL: ...` and never `every implemented check passes`. What is partial in this
version, each named by its code on the check's line (check 7 has its own list: see "Check 7"):

| Code (check) | When |
| --- | --- |
| `EPOCH_ABANDONED` (3) | An epoch was abandoned. From then on check 3 of that log is PARTIAL, for good |
| `ABANDONED_WITH_DRAWN_CHECKS` (3) | The abandoned epoch held drawn checks, scored or not |
| `OPENED_AFTER_ABANDONMENT` (3) | An epoch opened right after an abandoned one |
| `SEED_CHAIN_RESTARTED` (3) | That epoch opened with a seed hash the abandoned one did not commit to |
| `RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH` (3) | A ruling that could be drawn was recorded with no epoch open, after an abandonment, however long after |
| `RATE_ZERO_AFTER_SAMPLING` (3) | An epoch opened at rate 0 after the log had an epoch that draws |
| `DRAWS_LOST_TO_TIMING` (3) | In one epoch, for one kind, more than a tenth (and at least 2) of the rulings the seed draws were not eligible because the ruling is dated more than 24 hours after its item, or its item does not say its manifest is listed, or (only in a log that holds a receipt, and only then said on the line) its item was not sent after a receipt that covers the epoch's seed |
| `CHECKS_BEFORE_FIRST_RECEIPT` (3) | The log holds a receipt, and checks were drawn before its first one: ANY such check, whatever its epoch and whatever became of it, so a log is PARTIAL from the day it holds one and stays so, whatever check 7 says. None of them is in a match, a miss or a headline rate. The line says how many there are and how many of them the counts put in a lower bound as missed (those of a closed epoch that is otherwise vouched for, no longer open); the others are in no rate at all. Where a headline rate leaves some out, it is printed with a pointer to its lower bound |
| `LOG_HOLDS_NO_RECEIPT` (7) | (0.19.0, GAP-200) The log holds no receipt, no restore marker and no nonce-made item, and neither `--receipts` nor `--no-receipts` was given. A ledger that stripped every receipt from the log reads exactly like this, so it is not a pass (exit 3). `--receipts` is the defence: a log stripped of receipts then FAILS `RECEIPT_NOT_IN_LOG`. If your edge has never been given a receipt by this ledger, say so with `--no-receipts`: check 7 is then `nothing to check` (exit 0). `--no-receipts` beside `--receipts` is a usage error (exit 2) |
| `RECEIPTS_NOT_CHECKED` (7) | The log holds a receipt, a restore marker or an item whose id an edge's nonce made, and no `--receipts` file was given. The receipts are then the ledger's own word. The line says how to write the file |
| `UNLISTED_MANIFEST_IN_DRAWING_EPOCH` (3) | An item of a kind that can be drawn was observed under a manifest that is not on the verifier's list, while an epoch that draws was open |
| `SCORED_UNDER_UNLISTED_MANIFEST` (8) | A check was scored under a manifest that is not on the verifier's list. No rate for that kind |

**What is left out, and what it costs.** Checks are left out BY EPOCH, never by time and
never as a kind's whole rate. An epoch is VOUCHED FOR only when its seed's hash was
committed, in the log, by an epoch before it that then closed normally, and it opened at
the same rate as that epoch (core's `epochTaint`; the ledger's own page uses the same
function, so the two agree). The checks of every other epoch are in no match, no miss and
no rate, for good, and are counted in one number per kind that the report prints
(`left out: epoch not vouched for`). Check 3's line names each such epoch and why:

| Epoch | Why it is left out | Partial? |
| --- | --- | --- |
| The log's first epoch | Nothing before it committed its seed. Rulings the ledger knew before it opened and wrote after it can be steered | No: every log has one. Said on the line |
| An epoch that opened at another rate than the one before it | How much of a week is checked was changed. That epoch only: the next one at the same rate counts | No. Said on the line |
| An abandoned epoch | Its seed is never revealed. Its drawn checks are not left out of the rate: each counts as MISSED in it | Yes |
| The epoch after an abandoned one | Its seed is the first of a chain again | Yes |
| One epoch, for ONE kind | `DRAWS_LOST_TO_TIMING`, or `UNLISTED_MANIFEST_IN_DRAWING_EPOCH` (only the verifier can find these: it has the manifests and its own list) | Yes |

So an operator who turns the sampler on loses the first week's checks; one who changes the
rate once loses that week's; one who reseeds after a lost seed loses the next week's, and
the checks already drawn in the abandoned week count as missed. None of them loses the rate: it is printed from the epochs that are
vouched for, beside the count that was left out. And a ledger that hops over abandoned
epochs to a seed it made on the spot gets nothing from the epoch it lands on, however long
it waits. An export that STATES a rate the verifier's own counts do not allow fails check 2
(`RATE_NOT_ALLOWED`).

The verifier reads no clock. The counts depend on a time (a silent check with no outcome is
"not observed" 30 days after its draw): they are read at `--now`, or at the export's own
`exportedAt`. Either must be at or after the log's last event, or check 2 fails: a "now"
before the end of the log would read the counts as if the last events had not happened.
One check depends on the export's own time: an epoch still open two Mondays after it
opened (check 3, `EPOCH_OVERDUE`).

## The checks

| # | Check | This version |
| --- | --- | --- |
| 1 | The hash chain holds from the person's genesis to the last event, and, from the log's first `epoch.opened` on, no event is dated before the one before it (`time-goes-back`). Before the first epoch a back-step of up to 5 seconds is counted in a NOTE on the line, not failed: a log from before the sampler was not written in time order (two requests could land milliseconds apart). A larger step fails there too: no honest write explains it, and items dated ahead before the sampler starts would decide later which rulings are "late". A changed byte anywhere fails at that event's `seq` | Yes. It proves the log is internally consistent, not that nothing was removed or rewritten: see above. Head receipts (check 7) come later |
| 2 | The state (seats, decision types, items, rulings, verdicts, holds, cards, checks) recomputes from the events and matches what the export says. A difference fails at the `seq` that last changed the row. Since 0.9.0 the fold also refuses an event written by a seat the log never created, revoked or let expire, or that lacks the scope for it (0.10.0: from the log's first `epoch.opened` on; before it such events are counted in a NOTE on the line); and the check fails when the export's time, the stated counts' time or `--now` is before the last event | Yes |
| 3 | Every spot-check draw recomputes from the revealed seed, and no draw that was due is missing. Since 0.9.0: each epoch opens with the seed the one before it committed to, closes only in a later week, is followed at once by the next, and is not left open past the second Monday after it opened; no ruling stands outside an epoch | Yes, for every closed epoch. An open epoch's draws are counted and reported as not yet checkable, and its checks are in no match, miss or rate. PARTIAL for the reasons in the table above. Its line always says which epochs are left out, how many rulings the seeds draw and how many of those were not eligible (by reason), and what the check does not prove |
| 4 | Every settle was allowed: the type was settling, the rule was accepted, the checks pass again | Not yet |
| 5 | Nothing was settled or executed under the person's name, and nothing on hold was settled | Not yet |
| 6 | Misses led to stretches, returns and resets at the right `seq` | Not yet |
| 7 | Receipts and events match both ways: the log against the record the person's own edge keeps (`--receipts`) | For a log that holds receipts. Steps 7a to 7g: see "Check 7". A log with no receipt and no file: PARTIAL `LOG_HOLDS_NO_RECEIPT` (0.19.0), unless you give `--no-receipts` (your word that your edge never got one): then `nothing to check`, and the line says the log holds no receipt |
| 8 | Every observed outcome follows its ruling, by sequence and by time, and is one the pack manifest declares, with the manifest's actions | Yes. PARTIAL when a check was scored under a manifest that is not on the verifier's own list |
| 9 | A silently ruled item is on no card before its outcome | Yes |
| 10 | Every recommendation shaped by the person's past choices recomputes from the log as it stood at that verdict | Yes |
| 11 | Every baseline replay report (`replay.run`) adds up and is anchored to the log. Adds up: no count above its turns, at most 40 turns, one tuple hash, the two runs no further apart on the person than the turns they disagreed on, a time not after its own event and not more than 30 days before it. Anchored: its manifest is among the file's manifests (or `--manifests`) and declares `dm` on its channel; a ruling of that channel and kind was recorded under its tuple hash earlier in the log, at most 30 days before it; no report of the same channel, kind and tuple stands inside 6 days before it | Yes. It checks that the numbers are possible and that the report is not free-floating. It cannot check that they are true: the conversations never leave the person's machine, so nobody else can re-run a replay. Nor can it check, from a file, that the tuple's extractor version is the manifest's (the log holds the tuple's hash only) or how many items the ledger knew: the ledger's door checks those |

A check that isn't in this version (checks 4, 5 and 6) is reported as `not in this version`,
never as passing.

A failure of checks 3, 8, 9 or 10 names the check, the `seq` of the event, and a code
(`DRAW_MISSING at seq 30`), then what the code means in fixed words. When a failure involves
a second event (the ruling of a draw, the opening of an epoch) its `seq` follows. The JSON
report lists up to ten failures per check (`failures`) and counts them all (`failureCount`).
No line ever holds a value from the file other than a `seq`, an epoch number, or a word from
a closed list.

### Check 3: the draw

One ruling in ten (the rate is in the log) is ruled silently: no card is shown, and what the
person then does is compared with the ruling. Which rulings are silent is a seeded draw. The
ledger commits to a seed when an epoch opens (`epoch.opened` carries its hash, bound to the
person and the epoch) and reveals it when the epoch closes. For every closed epoch the
verifier:

- checks the revealed seed against the hash (`SEED_MISMATCH`), and that no seed and no seed
  hash is used by two epochs (`SEED_REUSED`, `SEED_HASH_REUSED`);
- redraws every ruling recorded in the epoch (`drawU`, `isDrawn`) and recomputes from the log
  whether it could be silent at all (`eligible`: not held, not escalated, no failed edge
  check, posted within 24 hours of its item, and an outcome exists that can score its action;
  since 0.5.0 also not IN VIEW, recomputed from the folds replayed to the ruling's sequence
  (the item had no open, deferred or parked card and no earlier ruling on the same
  observation), and under a manifest the ledger LISTS, read from the item's own event,
  `manifestListed`);
- fails a ruling the seed draws that has no `check.drawn` (`DRAW_MISSING`: a skipped draw), a
  `check.drawn` the seed does not draw (`DRAW_NOT_BY_SEED`), and a drawn ruling that could
  never be silent (`DRAW_NOT_ELIGIBLE`, with the reason);
- fails a `check.drawn` that does not directly follow its `ruling.recorded`
  (`DRAW_NOT_ADJACENT`).

An epoch that is still open has no revealed seed. Its rulings and draws are counted on the
check's line (`NOT YET CHECKABLE: epoch 3 is open ...`) and in `pending` in the JSON report.
They are not checked, and the line says so. Export again after the epoch closes.

**Since 0.9.0 an open epoch cannot be used to claim anything.** A check drawn in an epoch
that has not closed is in no match, no miss and no rate: the counts print it in one number,
`waiting for the epoch to close`, that does not say how many matched (core's `measures`, so
the ledger's own page says the same). And an epoch may not stay open: it can close from the
first Monday (00:00 UTC) after it opened, and a log with any event at or past the SECOND
Monday while the epoch is still open, or an export made then, fails (`EPOCH_OVERDUE`). The
event that closes or abandons it is the one event that may come that late, so a person who
was away for a month is fine as long as the ledger closes the epoch before it writes
anything else.

**When epochs open and close (0.9.0).** Before, nothing tied an epoch to a week, and the
ledger made a seed when the epoch opened: it could open and close ten epochs in ten minutes
and keep the seed whose draws it liked. Now:

- `epoch.opened` of epoch N carries `nextSeedHash`: the hash of the seed of epoch N + 1,
  which the ledger makes and seals when it opens N. After epoch N has CLOSED, epoch N + 1
  must open with exactly that hash (`SEED_NOT_COMMITTED`). So the hash of a week's seed
  stands in the log one epoch before the week's rulings do. That is a statement about the
  ORDER OF THE LOG, and no more: the ledger writes the log, so without a head receipt held
  outside it nothing shows the seed was made before those rulings (see "What this proves").
- After an ABANDONED epoch the next epoch may open with the committed hash or with a new one
  (0.10.0; a ledger that lost the committed seed could otherwise never sample again). A new
  one is `SEED_CHAIN_RESTARTED`: PARTIAL.
- **Epoch 1 commits to itself.** It has no epoch before it: its own opening is its
  commitment, made when the ledger chose to open it. A ruling is drawn in the epoch it was
  recorded in, but that does not bound epoch 1: rulings the ledger knew before epoch 1
  opened and wrote after it can be steered (it could try seeds against them first). So
  epoch 1's checks are left out of every rate, for good. Everything ruled before a log's
  first epoch is in no check at all.
- An epoch closes only in a later Monday-week (UTC) than the one it opened in
  (`EPOCH_CLOSED_EARLY`).
- The event right after an `epoch.closed` is the `epoch.opened` of the next epoch
  (`EPOCH_OPEN_NOT_ADJACENT`), and epochs are numbered 1, 2, 3 with no gap
  (`EPOCH_NOT_CONSECUTIVE`). A log holds at most 1,000 epochs.
- Once a log has an epoch, a ruling that could be drawn belongs to one. Recorded while no
  epoch is open it fails (`RULING_OUTSIDE_EPOCH`). When the newest epoch was ABANDONED and
  none has opened since, the log says why there is a gap: that is not a failure, and since
  0.10.0 it is not a pass either (`RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH`, PARTIAL, however
  long ago the abandonment was). "Could be drawn" means its kind has an outcome that can
  score some action; without the manifest that cannot be told, and it counts.
- An epoch opened at rate 0 draws nothing, and the check's line says how many there are.
  Before the log's first epoch that draws, that is the sampler being off. After it, a week
  at rate 0 is PARTIAL (`RATE_ZERO_AFTER_SAMPLING`). A change of the rate to another rate
  above 0 is not partial: the epoch that opens at the new rate is left out, and said.
- **Rulings the seed draws that were not eligible (0.10.0).** For every closed epoch the
  verifier redraws every ruling and, for each one the seed draws, recomputes whether it
  could be silent. The line always says how many the seeds draw and how many were not
  eligible, by reason (`late`, `unlisted`, `in-view`, `held`, ...). Two of the reasons rest
  on the ledger's word alone: `late` (the ruling is dated more than 24 hours after its item;
  the ledger dates both) and `unlisted` (the item does not say its manifest is listed; the
  ledger writes the flag, and this is judged at the ruling, so an item observed before the
  epoch without the flag and ruled inside it counts). When more than a tenth of a kind's
  would-be draws in an epoch, and at least 2, were lost to those two, that epoch is left
  out for that kind (`DRAWS_LOST_TO_TIMING`, PARTIAL).

Core's fold refuses the first three as well, so check 2 fails with them.

**The item id (0.9.0).** A ruling's id is derived from its item's id, and the draw is made
from the ruling's id. The item id used to be a random number the ledger picked, which it
could pick again until a draw fell where it wanted. Now the id is derived from the person
and the idempotency key of the item's first observation (core's `itemIdOf`), and for every
item first observed after the log's first `epoch.opened` the verifier recomputes it
(`ITEM_ID_NOT_DERIVED`). Items observed before that keep the random ids they were given.
The limit, plainly: **item ids are chosen by the ledger; which items are drawn is not yet
bound.** The key is itself computed by the ledger (an HMAC of the item's reference under the
person's data key), and the verifier cannot recompute an HMAC without the key. So the
derivation binds the id to the key, not to the page the item came from, and a ledger can
try keys until an item's ruling falls on the side of the draw it wants. Closing that needs
the edge to commit to an item before the ledger sees it. For a log with no receipt that is
still so, and a test in this package pins it as passing (`t4-f4-round2.test.ts`).

**An id made from the edge's nonce.** A ledger that issues receipts takes a new item only
with a nonce: 32 random bytes the edge made before it sent the item. The id is then a hash
of the person and that nonce (core's `itemIdOf2`), and the nonce is on the item's first
`item.observed`. For such an item check 3 recomputes the id from the nonce, whether or not
the log has an epoch (`ITEM_ID_NOT_FROM_NONCE`), and fails a nonce that stands on a second
observation (`ITEM_NONCE_REUSED`: a nonce makes exactly one item). An item with no nonce
keeps the rule above. This shows the id follows from the nonce IN THE LOG. That the nonce is
the one the edge made is check 7's to say, from the edge's record.

An ABANDONED epoch (`epoch.abandoned`: the operator stopped the sampler, or the ledger lost
the seed) never reveals its seed. It is named on the check's line (`epoch 2 not verifiable:
abandoned (seed-lost): 7 rulings, 1 draw can never be redrawn`) and counted in `unverifiable`
in the JSON report, never among the closed epochs and never as passed. Nothing of it counts:
the fold leaves every check drawn in it out (an export whose rows still count one fails check
2), and the counts print them as `abandoned`. A `check.drawn` in an epoch after it was
abandoned fails (`DRAW_AFTER_ABANDON`).

Since 0.10.0 ANY abandonment makes check 3 PARTIAL, for good (`EPOCH_ABANDONED`). 0.9.0 did
so only when the abandoned epoch held checks that already had a result, and that left three
ways through, each of which passed:

- abandon an epoch, open the next, abandon it too, and open a third with a seed made on the
  spot (nothing limited how often or how fast): now `OPENED_AFTER_ABANDONMENT` and
  `SEED_CHAIN_RESTARTED`, and the checks of the epoch it lands on are left out for good (it
  follows an abandoned epoch). Waiting does not bring them back;
- hold a week's outcomes back, abandon the epoch, and write the outcomes afterwards: now
  `ABANDONED_WITH_DRAWN_CHECKS` for any drawn check, scored or not, and an outcome for a
  check of an abandoned epoch never scores (core's fold);
- abandon an epoch and never open another, so nothing is drawn again: now
  `RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH`.

**What an abandonment costs.** Every check DRAWN in an abandoned epoch counts as a MISS in
the rate of its kind, for good, whatever its outcome was or would have been (core's
`rateCounts`; the ledger's page uses it too). The counts print them as their own number
(`2 abandoned, counted as missed in the rate`); they are in the rate's misses and its
denominator, and in no draft measure. So a ledger that abandons a week whose checks went
badly is not shown a flattering rate from its other weeks, and an honest operator who lost
a seed pays for the checks that were drawn that week and no more: an abandoned epoch with
no drawn check costs nothing in the rate. The epoch AFTER the abandonment is left out, as
above. Check 3 is PARTIAL either way.

What check 3 does not show, said on its own line in every report: the seeds, the item ids
and the draws are consistent with the log; they are not shown to have been fixed before the
rulings they decide, and event times, which decide which rulings can be drawn, are the
ledger's own word (see "What this proves"). Also: the ledger holds the seed while the
epoch is open, so it can compute a draw before it records a ruling. The draw is checkable
afterwards; it is not blind to the ledger. No event of this vocabulary plants an item, so that reason a ruling is never
silent is read as "no". The KILL SWITCH is read from the log (0.20.0, vocabulary 6): a ruling recorded while a switch
covered its channel (the person's own `killswitch.on`, for every channel or for that channel) is never eligible, so the
seed's draw of it is not `DRAW_MISSING`. Check 2 holds such a ruling to the verdict table's row 3 (a card for the reason
`killswitch`, its ruling not shown, or `held`) and refuses its draw. A switch is the person's word: turning one on takes
no passkey ("stops are always free"), so the ledger could write one that the person never asked for and keep rulings out
of the sample while it stands. Your queue page shows a banner for as long as any switch is on, but that page is the
ledger's, and the ledger could also tell your edge "off" while its log says "on" (your edge would then keep sweeping into a
window that keeps its rulings out). So the report lists EVERY window the log holds (`kill switch` lines; `killSwitch` in the
JSON report, with the item and ruling ids), with the items and rulings a seat wrote inside it on the channels it covers.
An edge that knows the switch stops at the plan, so once a sweep already running has ended nothing more should land there:
a seat write more than 60 minutes after the switch went on makes check 3 PARTIAL, `KILL_SWITCH_SEAT_WRITES` (a count of seat
writes; never a FAIL, since a long sweep or an edge on a machine that slept can post late honestly). What it cannot show: a
ledger that wrote a stop you never made AND told your edge, which then stopped. Check the windows against what you did.

The grace counts from each window's own start, so a ledger could open a stop just before every sweep and close it just
after (it writes the resume too: the log keeps only the passkey's hashes until GAP-204), keeping every write inside a grace
and every ruling out of the spot checks. Two more rules, both PARTIAL on check 3, close that; an honest stop holds one
sweep's in-flight writes, once, and trips neither:

- `KILL_SWITCH_KEPT_DRAWS`: more than a tenth (and at least 2) of the rulings the seeds draw were not eligible because a
  switch covered their channel (the same numbers as `DRAWS_KEPT_IN_VIEW`). Nothing is counted as missed.
- `KILL_SWITCH_WINDOWS_REPEATED`: more than one stop window holds writes from your edge in one epoch. Said by its code on
  its own `kill switch` line too. Two honest stops in one week, each catching a sweep in flight, trip it: check them
  against the stops you made.

**With your edge's plan reads, nothing above is guessed** (0.20.0; the review of #12257). An edge from this release on
writes a `plan` row in its journal whenever what its sweep plan says of the kill switch changes, or the newest receipt it
holds has changed since its last plan row (at most one a sweep; a silent ledger, which gives no receipt, adds none):
`running` or `stopped` for its channel, and the newest receipt it held when it read it. The read then stands in the log: after that receipt, and
before the next one your edge was given. Placed by your edge's own record, never by the ledger's word. Give the receipts
file (`--receipts`) and, if it holds any plan row, check 3 uses these rules in place of the grace, the tenth and the count
of windows:

- A stop is SEEN when a plan read that could have been made while it stood said `stopped`. An honest stop is seen by the
  next sweep, which stops at its plan read, so any number of honest stops passes.
- `KILL_SWITCH_WINDOW_UNSEEN` (PARTIAL; counts rulings): a stop kept rulings the seeds draw out of the sample, and no plan
  read saw it. A stop you made and lifted before your next sweep read its plan reads like this; so does one written around a sweep while
  your edge was told everything was running. Only stops that actually kept a drawn ruling out are counted. This closes the
  one case the log alone cannot: one short stop around one chosen ruling, which the ledger (holding the seed) could aim.
- A write inside a stop is IN FLIGHT when its own sweep's plan read said `running`: no grace. One whose plan read said
  `stopped` is `KILL_SWITCH_SEAT_WRITES` (PARTIAL). A write no plan read governs (an older edge, another install with no
  file) keeps the grace.
- `KILL_SWITCH_PLAN_CONTRADICTS_LOG` (FAIL): a plan read said `running` while a stop covering its channel stood through the
  whole time it could have been made, or `stopped` while no stop could have. The log and what the ledger told your edge
  cannot both be right.

A receipts file with no plan row (an edge from before this release), or no file, reads exactly as above. MIXED INSTALLS:
the exact rules apply to what an install with plan reads did. An install whose file holds no plan read (or that has no
file) keeps the guesses over its own writes only: the grace for its writes inside a stop, the tenth of the draws over the
drawn rulings it wrote that a stop kept out (`KILL_SWITCH_KEPT_DRAWS`), and more than one window in an epoch holding its
writes (`KILL_SWITCH_WINDOWS_REPEATED`). A stop another install saw does not excuse what such an install wrote into it. The report's
`kill switch` lines then say, per stop, whether a plan read saw it and how many drawn rulings it kept out; the JSON report
has `planReads`, and `seen` and `keptDraws` on each window.

### Check 7: receipts (`--receipts`)

A ledger that issues receipts ends every request of a seat with one more event,
`receipt.issued`, and answers the request with that event's hash: the RECEIPT. A hash of an
event is a hash of everything before it, so a receipt binds every event at or before it.
The person's own edge writes down every request it sends and every answer it gets, receipt
included. That record is a file:

```bash
bantuo-edge receipts export --out receipts.json     # on the computer that runs your edge
npx bantuo-verify export.json --receipts receipts.json
```

**Export in this order: the receipts file FIRST, then the log, at once.** Since piece 5e
`bantuo-edge receipts export` SAYS HELLO to the ledger before it writes the file (the same
request a sweep makes first), so the file's newest receipt is from that moment. Everything
the log holds up to that receipt is bound by it; what the log holds AFTER it (the TAIL) is
in no count ("The tail", below). Exported in this order and at once, the tail is the few
seconds between the two commands. Whatever the log gains meanwhile (you answer a card, a
sweep runs) is only a longer tail: PARTIAL `TAIL_NOT_COUNTED`, cured by exporting both
again. The other way round (the log first, then a sweep or the receipts export, then the
receipts file) the file holds receipts the log does not, and a log that was cut off looks
exactly the same: FAIL `RECEIPT_AFTER_HEAD`. Its line leads with what to do.

With a receipts file, check 7 prints its findings as short lines under its own line: what
failed or is held back, then the counts, then what a pass does not show.

The file is read strictly, with core's own schema (`format: "bantuo-receipts"`, `version`
1, every row's digest version 1, no unknown key). A file that cannot be read, is of another
version, or names another person (or none) is REFUSED: exit 2, no check is run, and the
last line says it says nothing about the log. A key this verifier does not know is named as
that ("perhaps it was written by a newer edge: update the verifier"), with the row it is in.

**Several files: one per install.** An edge keeps one record per install, whatever seats it
has had. If you run the edge on two computers, export a file on each and give both:

```bash
npx bantuo-verify export.json --receipts laptop.json --receipts desktop.json
```

- **Each file is read and chain-checked alone** (7a). A damaged file is unused and said by
  its number; the others are still checked. Every file must name the log's person; with
  several files a refusal says which one ("receipts file 2: ...").
- **One install, one file.** The same file twice, or two exports of the same install (an
  older one beside its newest), is refused (exit 2): each request would be counted twice.
  Give each install's newest export.
- **A copied data folder is refused too, and named.** Two files that share their first
  rows and then differ are two records that BEGAN AS ONE: the edge's data folder was copied
  to another computer (or put back from a backup while the copy kept running), and both
  copies went on sweeping with the same sign-in. The refusal says so ("began as ONE record
  and then went separate ways"). No command joins two such journals, and none is planned.
  What to do: (1) stop one copy for good (`bantuo-edge witness retire` on that computer);
  (2) on the copy you KEEP, say its record has a gap (`bantuo-edge witness gap`), run one
  sweep there and export its receipts file again; (3) give the verifier that file only,
  without `--all-installs`. What that gives, plainly: everything the stopped copy sent
  while both ran stands in the log in your seat's name with no row in the file you give.
  The gap row excuses ONE stretch of it (piece 5d): what the stopped copy sent after the
  kept copy's last request before you said so. When that is all of it, check 7 is PARTIAL
  (`WITNESS_GAP`): not a pass, not a failure. If the two copies took turns, what the stopped
  copy sent between EARLIER requests of the kept copy is not excused and FAILS
  (`SEAT_EVENT_NOT_SENT`), as everything does without step 2. That failure would be the
  copy's doing, not the ledger's, and the verifier cannot tell the two apart; if it stays,
  run the verifier with no receipts file (`RECEIPTS_NOT_CHECKED`: nothing is witnessed, and
  nothing fails because of the copy); or retire BOTH copies and start again in a NEW, empty
  data folder with the same sign-in, say there once that the sign-in had an earlier record
  (`bantuo-edge witness earlier-record`: without it a CUT export that ends before the new
  folder's first receipt fails that file), and give the verifier that new install's file only:
  what the two copies sent is then reported as not witnessed (PARTIAL
  `WITNESS_STARTS_LATE` or `SEAT_NOT_WITNESSED`, never a failure) and everything the new
  install sends is witnessed (run end to end in `plane/test/f7-5d-times.suite.ts`). Either way
  your record does not witness the log for that stretch. Do not copy a data folder that witnesses; a second
  computer is a second install, with its own sign-in and its own journal.
- **One view of the log.** What any file's requests wrote is known to all of them. A seat's
  event is covered when it lies from the first receipt to the newest of a file that NAMES
  that seat, and then some file must have sent it. A seat named in two files (a copied
  sign-in token) is covered by the two ranges together. Another file's range covers
  nothing of a seat it does not name.
- **"Already held" is judged at the end.** When the ledger answers `known`, `duplicate` or
  `stale`, the word rests on an earlier event. After every file is matched, the word is
  borne out when that event is one a given file sent. The words that rest on an event no
  file sent are counted on check 7's lines.
- **The report** says, for several files, one line per file (requests, how many have a
  receipt in the log, from which `seq` to which, how many seats it names), and a finding
  about a row says which file ("at row 4 of receipts file 2").

**`--all-installs`: your word, and exactly what it says.** "The receipts files I gave are
EVERY install of the edge I have ever run on this ledger." The verifier cannot know that;
only you can. With it, anything written in the name of a seat that none of the files knows
is a failure (`SEAT_NOT_IN_ANY_FILE`), because by your word no edge of yours ever held that
seat. Without it the same events are PARTIAL (`SEAT_NOT_WITNESSED`): they may be another
install's.

| | Without `--all-installs` | With it |
| --- | --- | --- |
| Events of a seat no file knows | PARTIAL `SEAT_NOT_WITNESSED`, counted | FAIL `SEAT_NOT_IN_ANY_FILE` from point F on |
| An item answered under an id your edge's nonce did not make, first written by such a seat after your request left | PARTIAL `ADOPTED_ITEM_UNWITNESSED` | FAIL `SEAT_NOT_IN_ANY_FILE` |
| Events before point F, or before the log's first receipt | PARTIAL, or only counted | The same: the word does not reach back there |
| Anything in the name of a RETIRED install's seat, after that install's newest receipt ("A retired install", below) | In no count when it stands after the newest receipt of every file (`TAIL_NOT_COUNTED`); PARTIAL `RECORD_ENDS_EARLY`, and not vouched for, when another file's receipt stands after it | FAIL `SEAT_EVENT_AFTER_RETIREMENT` |

**Do NOT pass it when:**

- you ran the edge on another computer, or in an earlier install, and do not have that
  install's receipts file. Its events would fail, and they are yours;
- an install is gone and its record with it (a lost laptop, a deleted data folder with no
  backup). You cannot say "all" then, for good. The report stays PARTIAL for those events.
  **This includes THIS computer before its data folder was lost or replaced:** the edge
  started over with a new sign-in, and there is no journal left to declare lost
  (`witness gap --journal-lost` needs the old store). Without the flag the old seat's events
  are PARTIAL; with it they FAIL, and the failure's line says to drop the flag;
- you are not sure. PARTIAL is the honest answer to "I do not know";
- an install was STARTED OVER and its new record does not say so. When a journal is lost and
  you begin it again with `bantuo-edge witness gap --journal-lost`, the new record's first row
  is your word that the old one is gone, and the word is safe to pass: before that record's
  first receipt nothing fails (point F, below), and while the log holds no receipt of the new
  record yet the report says the word could fail nothing. But an install begun again from an
  EMPTY data folder (a new machine, a deleted folder) has no such row: its old record is
  simply an install whose file you no longer have, which is the second case above.

The failure's line says this first, before it says what it means otherwise.

**Point F: from where the word bites.** F is the log's first receipt, unless a file SAYS its
record was lost and begun again: its first row is your own word,
`bantuo-edge witness gap --journal-lost`. Then F is the latest first receipt among such
files, because an unknown seat before that may be the lost record's. Before F an unknown
seat's events stay PARTIAL. The report says where F is and why.

**Only your stated word moves F** (the founder, 12/6; changed from piece 5a). A record can
also merely SHOW a late start: the log holds something of the file's own seat before the
file's first receipt. That is said on the file's line ("Its record begins after this log
first names its seat"), and what that seat wrote before the record began is PARTIAL
`WITNESS_STARTS_LATE`. It no longer moves F. The reason: the ledger writes the log, so what
the log shows of a seat before a record began is something a ledger could arrange, to make
the stretch before it safe for a made-up seat. If your journal really was lost, say so with
the command; that row is yours, and the ledger cannot write it.

**When the word can fail nothing**, the report says so and why: a given file is damaged
(the seats it names are unknown, so an unknown seat may be that install's); or a file says
its record was lost and the log holds no receipt of the new record yet (nothing says where
the lost record ended). `--all-installs` with no `--receipts` is a usage error (exit 2).

**What the word is worth.** It is yours and unsigned, like the receipts file. A ledger
cannot say it for you, and it cannot make a seat of yours out of one it invented: a
made-up seat is in no file. What the word cannot cover is the stretch before F.

**The steps.**

| Step | What is checked | When it does not hold |
| --- | --- | --- |
| 7a | The file follows its own two chains (rows, and answers in the order they came) | PARTIAL `RECEIPTS_FILE_DAMAGED`. Nothing of the file is used. This is the file's fault and says nothing against the ledger |
| 7b | Every receipt the record holds is a `receipt.issued` in the log, for that request (`post`) and under the seat the answer was given to (the row's seat where the answer names none) | FAIL `RECEIPT_NOT_IN_LOG` |
| 7c | Each row's receipt stands after the receipt its request named (`sentAfter`); the receipts whose place the edge knew (`answer.order`) stand in that order. The rows' own order is never used | FAIL `RECEIPT_ORDER` |
| 7d | The log does not end before the record's newest receipt. Events a seat of the record wrote AFTER it are counted | FAIL `RECEIPT_AFTER_HEAD` for every missing receipt of the record's tail when the log does not go on (one with no place of its own too). What stands after the newest receipt the files hold is the TAIL: in no count, and PARTIAL `TAIL_NOT_COUNTED` when it holds anything that can move one (piece 5e; "The tail", below). What stands in a seat's name after ITS file's newest receipt and before another file's is PARTIAL `RECORD_ENDS_EARLY`. Where a restore marker stands over the missing receipts and the edge has not been answered since: FAIL `RECEIPT_AFTER_HEAD [restore-not-yet-met]` (below) |
| 7e | What the edge sent is what the log holds: for each thing in a request (an item, a ruling, a hold, an outcome, a replay report) the digest the edge wrote down is recomputed from the event's clear payload with core's own function | FAIL `SENT_DIFFERS`, `SENT_NOT_IN_LOG` |
| 7f | Every event written by a seat of the record, from the record's first receipt in the log to its newest, belongs to a request in the record; so does every receipt of such a seat. With `--all-installs`: no event stands in the name of a seat no file knows, and nothing stands in a retired install's seat's name after its newest receipt | FAIL `SEAT_EVENT_NOT_SENT`; with the word, FAIL `SEAT_NOT_IN_ANY_FILE`, `SEAT_EVENT_AFTER_RETIREMENT` |
| 7g (a) | Anchoring, recomputed. A ruling can be checked silently only when its item was sent after a receipt that covers the week's seed. For every ruling the record sent, that is worked out again from where the events stand, without the shared code that folds the log, and compared with what that code said | FAIL `ANCHOR_DIFFERS` |
| 7g (b) | An adopted id is older. When the ledger answers an item under an id the edge's nonce did not make (it says it knew the item already), the item's first observation stands in the log before the request left (at or before the receipt the request named) | FAIL `ITEM_ADOPTED_NOT_OLDER`; PARTIAL `ADOPTED_ITEM_UNWITNESSED`; with the word, FAIL `SEAT_NOT_IN_ANY_FILE` |
| 7i | What the edge sent and the log holds nowhere, each thing once: rightly refused (the refusal is worked out again from the log), waiting, or not taken. What is not taken is priced in the counts ("Step 7i, in full", below) | PARTIAL `SENT_WAITING` (curable), `SENT_NOT_TAKEN` (priced; it goes away if a later sweep gets the thing recorded) and `DRAW_DODGED` (for good); never a FAIL |
| | The two words the ledger may say of a receipt (`unknownAfter`, `restoredSince`) against where the log's own restore markers and receipts stand | FAIL `RESTORE_FLAG_FALSE`; a word the log bears out and the record lacks is PARTIAL `RESTORE_FLAG_UNSAID` |
| | No request that was given a receipt wrote an observation without the marker that its content hash is keyed (`contentKeyed`). Read from the log, with a file or without one (0.13.0; "An observation without the marker, under a receipt", below) | PARTIAL `UNKEYED_UNDER_RECEIPT` |

In 7e the event must be one the ROW'S SEAT wrote (its actor, and the seat its own payload
names), standing after the receipt the request named and after that seat's receipt before,
and before its own. An item is recomputed with the nonce and the `after` THE EDGE
recorded; the nonce on a first observation must be the edge's (a first observation with no
nonce is an id the ledger named), and the event's `after` must be the edge's, except that an
event with none is excused in two cases only: the edge's `after` is absent from the log and
the request's receipt is its seat's first after a restore marker; or the edge's `after` is
a receipt the log gave another seat. The marker that an item's content hash is keyed
(`contentKeyed`) has no excuse: the digest is recomputed with the event's, and the entry's
clear word must be the event's (both `true`, or both absent); a marker the ledger took off
or put on is `SENT_DIFFERS [content-keyed]`. An item entry may also say its `channel` and
`kind` in the clear (piece 5b; a file written before them reads as it did). Both are inside
the digest, so an entry whose clear word is not the event's is `SENT_DIFFERS [clear-kind]`.
A ruling the edge sent without knowing its observation
has its four clear fields compared and its id recomputed. The ledger's other words for an
entry are held to the log too: `known` (it stands earlier, or in this request when the
answer came to the request sent again), `duplicate` (one `item.duplicate` of that seat,
however many times it was said), `stale` (the item's last observation is other content,
received later). A request the edge saw no answer to, or closed itself, or saw refused, is
NOT taken as "nothing was written": it is looked up by its own id, and what it wrote is
checked like any other; an event that is absent is not failed, and it is COUNTED: every
thing the edge sent that the log holds nowhere (refused, not named in an answer, never
answered, or in a request the log has no receipt for) is counted once, by kind, however many
requests carried it, and step 7i says which of three states it is in. A thing a later
request got recorded is not counted.

**Step 7i, in full: what your edge sent and the log does not hold.** Until piece 5b this was
one interim code (`UNRECORDED_NOT_CHECKED`). Each such thing is now in exactly one state:

| State | Rule | In the report |
| --- | --- | --- |
| Rightly refused | The ledger refused that one entry with a code, and this verifier works the refusal out again from the log as it stood at that request, in the ledger's own order, and gets the SAME code. A ruling: `UNKNOWN_ITEM`, `STALE_CONTENT`, `TYPE_CHANNEL_MISMATCH`, `TYPE_NOT_IN_MANIFEST` (the last needs the item's manifest). An outcome: `UNKNOWN_ITEM`, `UNKNOWN_RULING`, then core's `outcomeRefusal` (the ledger's own door: too early, before its ruling, a voided ruling, not in the manifest, a draft class). A hold: `UNKNOWN_ITEM`. **Only on facts the ledger does not write alone** (below) | A count on check 7's line. Not a finding, and not PARTIAL |
| Waiting | Not rightly refused, and the record holds no receipt, in the log, of a request sent MORE than 24 hours (the edge's own clock) after the thing was first sent | PARTIAL `SENT_WAITING`, curable, said first under "WHAT YOU CAN DO" |
| Not taken | Not rightly refused, and there is such a receipt: the ledger went on answering this edge for more than a day and still does not hold the thing | PARTIAL `SENT_NOT_TAKEN`, PRICED (below). It goes away, with its charge, if a later sweep gets the thing recorded: run a sweep and export both files again |

- **What a refusal may NOT rest on: the ledger's own word** (the fix round of piece 5b). A
  ledger that wants to withhold an outcome could otherwise write the reason for refusing it:
  - **Times are your edge's.** "Before its ruling", "before it is due" and "in the future"
    are judged by the times in your record, and "now" is the outcome request's own `sentAt`.
    The time the ledger gave the ruling's event is not used: a ledger that dates a ruling 20
    hours ahead cannot then refuse its outcome as "before the ruling". The ruling's time:
    - when the log shows the ruling was written by your edge's FIRST sending of it (its event
      stands in that request's own stretch of the log), it is that sending's time, give or
      take 10 minutes for the two clocks, and nothing else. When the ANSWER reached your edge
      does not matter: the ledger decides when an answer arrives, so a ledger that records a
      ruling at once and holds its answer a day gets no day of "before its ruling";
    - otherwise it lies between the first sending and the first answer with a receipt the
      log holds. Answered within 10 minutes: the refusal is right if either end gives its
      code. Answered later (the ruling went again): the refusal must be right at BOTH ends;
    - a ruling no request of your record carried, or none wrote and none was answered for
      (another install's whose file you did not give, or one from before the record), has no
      time on your edge's clock: a time-based refusal of its outcome is not "right"; it waits.
  - **A void needs a change someone vouches for, in the same request.** `RULING_VOIDED` is
    right only when the log holds the ruling's `ruling.voided` BEFORE the refused request,
    and that void stands in the request that recorded a change of the item (an observation
    with other content, after the ruling, with no receipt between it and the void) that a
    receipts file you gave sent (or that stands before the log's first receipt). The ledger
    voids a ruling in the request that records the change, so this costs an honest history
    nothing. A bare `ruling.voided`, one written after the refusal, one behind a "change" in
    a made-up seat's name, or one written LATER than a real change (when an outcome the
    ledger does not like arrives) is the ledger's own word: the outcome is not rightly
    refused, and if it differs it is charged.
  - **`STALE_CONTENT` likewise**: only when the observation that made the content stale is
    vouched for in the same sense.
  - The same holds for "would have been left out anyway" in the price below: a void or a
    hold counts there only with a vouched event behind it.
- **"This edge"** is a file that carried the thing: another install's later receipts do not
  make it not taken.
- **Known, and left as it is: waiting for ever.** A ledger that had issued receipts and then
  answers your edge with no receipt at all keeps everything in `SENT_WAITING`: nothing is
  "a later answer". Your edge stops at its first hello in that state (it reads and posts
  nothing), so nothing new is counted either, and the report stays PARTIAL with the cure
  line. It is not turned into "not taken": an operator who switches witnessing off for
  maintenance would be charged for what your stopped edge never sent again.
- **Why 24 hours and a later answer.** It covers the honest causes: a ledger that could not
  be reached (no later receipt, so never final), a "too early" outcome (worked out as rightly
  refused, or taken the next day), and an outcome parked and retried once a day.
- **Not worked out, so never "rightly refused":** `WOULD_BE_NOT_AN_ACTION` and
  `DRAFT_ON_HELD_ITEM` (they need what an entry does not hold in the clear), a refusal of a
  whole request, and anything about an item or a replay report. An honest edge does not send
  the first two; if one is refused that way for a day, it is charged.
- **A stale export.** When the log ends before the record's newest receipt
  (`RECEIPT_AFTER_HEAD`), a thing whose every request was sent after the log's end is in
  NEITHER count, and no waiting line is raised for it: the line says how many, and to export
  the log again.
- **The 24 hours and the week** are read from the times the record itself states (`sentAt`).
  Nothing here compares the edge's clock with the log's; that is a later piece.

**The price of what was not taken** (the founder, 12/8). It goes into the counts this
report prints, through an input only the verifier has (`MeasuresInput.witness` in core).
Nothing here fails a log.

| Not taken | What it costs | Where it shows |
| --- | --- | --- |
| A ruling that settles, with no failed edge check, on an item the log does not show held or already ruled for that observation, that an outcome could have scored | It is drawn again with the seed of the WEEK IT WAS FIRST SENT IN (within 10 minutes of a turn: either week). Drawn: one miss. **A week the ledger then ABANDONED: one miss, whatever its seed would have said** (the seed is never revealed, and a drawn ruling the ledger did record in an abandoned week is a miss too) | `N sent by your edge, not taken by the ledger, that the week's seed draws, each counted as missed in the rate` |
| An item (its entry says its kind) | The ruling it would have had is drawn the same way, under the tuple the record's nearest ruling of that kind used. Drawn: one miss. A ruling on an item that was itself not taken is not charged twice | The same count |
| An outcome that DIFFERS from its ruling, on a ruling with a silent check | The check is a miss, whatever the log shows of it (open, not observed, a match on an earlier outcome, or "left out" on a void or a hold nobody vouches for) | `M missed (K of them are checks whose differing outcome your edge sent and the ledger did not take)` |
| An outcome that AGREES | Nothing is credited: the check stays as the log has it (open, then not observed: a miss in the lower bound) | Check 7's line |
| A hold | A match on a silent check of any ruling on that item is not counted as a match | `N that would be a match and rest on something no receipts file vouches for` |
| A replay report | No rate changes; a run of the noise floor may be missing | Check 7's line |

No charge, and said as such on check 7's line: a ruling the seed does not draw; one that
could not have been drawn (not a settle, a failed edge check, a held item, an observation
already ruled, an action no outcome can score); a week that has not closed yet (charged or
not once it has), or that no rate counts (the first epoch, a changed rate); an outcome on a
ruling with no silent check, or one whose check would have been left out anyway (the ruling
voided behind a vouched change, the item held since the draw by a vouched hold, or first
sent 30 days or more after your edge had the ruling's answer); and what cannot be placed (an item entry with no kind, written by an edge
from before piece 5b; a ruling whose id the edge did not know).

**`DRAW_DODGED`.** A ruling the log DOES hold, which the ledger did NOT take when your edge
first sent it and recorded in a LATER week, which the first week's seed draws and for which
the log holds no silent check, is one miss, once (if the fold already charges it, as dated
late, that charge is replaced, not added). Without this a ledger could leave a drawn ruling
unanswered until the week turned and take it under the next seed. It charges a delay, never
a clock:

- **Recorded at once is no dodge.** If the first request that carried the ruling has its
  own receipt in the log, was not sent again, was answered within 10 minutes, AND the
  ruling's event stands in that request's own stretch of the log, the ledger took it when
  it came. A first sending that got a receipt and no word for the ruling (not named, or
  refused with a code nobody can work out), with the ruling recorded only when it went
  again after the week turned, IS a dodge. An edge whose clock is 20 minutes slow and that sweeps just
  after the week turns is not charged, whatever week its clock puts the sending in.
- **In view is no dodge.** A ruling that, where it stands, was in view (an open card on its
  item, or an earlier ruling on the same observation) or on a held item would not have been
  checked silently: check 3 lists it "not eligible", and nothing is charged.
- Within 10 minutes of the turn into the week it stands in, nothing is charged.
- The counts line says it in its own words: `N not taken when your edge first sent them and
  recorded in a later week, that the first week's seed draws` (`dodgedMisses` in the JSON, a
  part of `witnessMisses`). One honest cause: the ledger could not be reached across the
  turn of a week.

**Check 2 is not changed by any of this.** It compares the counts the export STATES with
the log's own, without the verifier's input: the ledger's page never holds a receipts file,
so an honest ledger's stated counts do not carry these charges, and check 2 still passes.
The counts and rates printed at the end of the report are the verifier's own, with them.

**Worked example** (one kind and tuple; floor 16 of 20). The log: 20 matched, 5 checks whose
outcome the edge sent and the ledger never took (it differed), and nothing else. As the log
tells it: `matched 20 of 20 (100.0%)`, lower bound 20 of 25 once the five are not observed.
With the receipts file: `20 matched, 5 missed (5 of them are checks whose differing outcome
your edge sent and the ledger did not take)`, `matched 20 of 25 (80.0%)`. Recording the five
honestly would have read the same 80.0%. Refusing is never cheaper than recording.

**Step 7g, in full.**

*(a) Anchoring.* Check 3 already redraws every ruling, and it takes "was this ruling's item
sent after a receipt that covers its week's seed?" from the folded log. Step 7g answers
the same question a second way, from positions only: it finds the first event that holds
the hash of the seed of the ruling's week (the opening of the week before, when that
opening committed to this seed; otherwise the week's own opening), and the receipt the
item's observation names must stand after it. The receipt is the one the edge recorded
sending: 7e has already failed an observation whose receipt is not the edge's. If the two
answers differ for a ruling the record sent, check 7 FAILS `ANCHOR_DIFFERS [unanchored]`
(or `[after-epoch]` when they agree on the answer and differ on which week the receipt
stands in). An honest log never shows this: it means a fault in the verifier or a log
built to use one, and there is nothing for the person to fix.

*(b) An adopted id.* A new item's id is made from a nonce the edge chose, so the ledger
chooses neither the id nor, through it, which rulings are drawn. The one way an item of the
record gets another id is that the ledger says it already knew the item: it was first sent
before witnessing, or by another install. Then its first observation must already have been
in the log when the edge's request left. One that stands AFTER the receipt the request named
was written while the request was on its way, when the ledger had seen what the edge sent:

| The first observation was written | Check 7 |
| --- | --- |
| Before the request left | Nothing: the ordinary case |
| After it left, by a request of a file given here (another install's) | Nothing: two installs read the same inbox at the same moment |
| After it left, in the name of a seat of the row's own file, by no request of that file | FAIL `ITEM_ADOPTED_NOT_OLDER` (also `SEAT_EVENT_NOT_SENT`). Held back, like every such event, inside the ONE stretch a gap row of the record excuses (`WITNESS_GAP`): an edge put back from a backup has forgotten its nonce |
| After it left, by a seat no file vouches for | PARTIAL `ADOPTED_ITEM_UNWITNESSED`: give the other install's file. With `--all-installs`, a seat no file knows: FAIL `SEAT_NOT_IN_ANY_FILE [adopted-item]` |

A request that named no receipt (the very first of a record) has no such bound, and
neither has one whose named receipt the log does not hold (a restore: "A log put back from a
backup", below).

**Two kinds of forgery, and which step meets each.** A ledger that changes its log AFTER
the edge was given receipts changes every hash after the change, and so every later
receipt: 7b fails, whatever was changed. A ledger that writes something else AT THE TIME,
and gives the edge its receipts over that, keeps the receipts in step; what gives it away
is that the edge wrote down what it sent: 7e and 7f.

**A third kind: the made-up seat.** A ledger can invent a seat and write events in its
name at the time. Nothing the edge sent differs, so 7b to 7f pass. Such a seat can write
matches of its own, "post an item first" so the edge's copy is answered under an id the
ledger chose, "rule" an item so the edge's different ruling is answered `known`, post a
"newer" observation so the edge's is `stale`, raise a hold that takes a drawn check out of
the sample, or write an outcome the ledger would not take from the edge. Every one of
these is an event of a seat no receipts file knows: PARTIAL `SEAT_NOT_WITNESSED` (with the
counts) without your word, FAIL `SEAT_NOT_IN_ANY_FILE` with `--all-installs`.

**Without the word they are priced** (piece 5b). A silent check that RESTS ON such an event
is not counted as a match: it leaves the headline rate and stays in the lower bound as a
miss (`N that would be a match and rest on something no receipts file vouches for`). A
check rests on it when, from the log's first receipt on and in the name of a seat no file
knows (or before the record of the files that name the seat, `WITNESS_STARTS_LATE`):

- the ruling itself was written by such an event;
- AN OBSERVATION OF THE ITEM is such an event. Its first: the item's id decides the draw, so
  an id fixed by something nobody witnessed makes every ruling on that item unvouched (the
  made-up seat's own items, and an id your edge adopted from one). Or a later one: the
  "change" that makes your edge's ruling `STALE_CONTENT` or voids it;
- a hold on the item was raised by such an event.

A check that MISSED stays a miss. The honest cost: a second install whose file you did not
give loses its matches from the headline until you give the file (then they count again); a
lost journal loses them for good. Not priced here: events after a record's newest receipt
(the tail) and events inside a gap the record declares; those are later pieces.

**A retired install** (the founder, 12/6). When you stop using an install for good, say so
on that computer: `bantuo-edge witness retire`. It adds a LAST row to the journal (naming
the newest receipt it holds) and the exported file then says `"retired": true`. The edge
writes nothing to that journal afterwards and will not witness from that data folder again.

- **What it does.** With `--all-installs`, anything in the name of a seat that only retired
  files name, after the newest receipt of each of them (an event, or a receipt, which says
  the seat made a request), FAILS `SEAT_EVENT_AFTER_RETIREMENT`. Without the word it is the
  tail it always was (in no count, `TAIL_NOT_COUNTED`; or `RECORD_ENDS_EARLY` when another
  file's receipt stands after it): another copy of the same sign-in may be running
  whose file you did not give. A seat that a retired file AND a live file name is not
  finished: the live file covers what it sent.
- **The shape.** One row, `{ "kind": "retired", "at", "lastReceipt" }`, and the file's own
  `"retired": true`. The row is in the file's chain like every other row and under its
  `head`. A file is refused as damaged (`RECEIPTS_FILE_DAMAGED [retired]`, or `[head]`,
  `[link]`) when the row is not the last one, when the file's word and its last row
  disagree, when the row names another receipt than the newest the rows hold, or when the
  row was cut off or changed and the links left as they were.
- **What it proves, and what it does not.** The chains are unkeyed and unsigned: they show
  a file that was cut, edited or damaged; they do not stop someone who HOLDS the file from
  writing it again. Such a person can take the row out and link the file again: then it
  reads as a live install, and what stands after its newest receipt is PARTIAL
  (`TAIL_NOT_COUNTED` or `RECORD_ENDS_EARLY`), never a pass. Or they can add a row to a live install's file: then
  what that install sent afterwards fails, and the failure is false. Only you hold your
  receipts files (the ledger never does), so neither is something the ledger can do. The
  flag is your word to yourself, like `--all-installs`: it lets YOU see that a seat whose
  edge you stopped was used again. It proves nothing to a third party, and it is only as
  good as your keeping the file.

**Status.**

| The log | The file | Check 7 |
| --- | --- | --- |
| No receipt, no restore marker, no nonce-made item | None | `nothing to check  (this log holds no receipt, so there is nothing to match: check 7 needs a log whose ledger gives your edge receipts, and your edge's receipts file)`. Before 12/10 the line said `not in this version`; the JSON still says `"status": "not-in-this-version"`, with no `detail` |
| The same | Holds no receipt | `nothing to check`, and a sentence: there is nothing to check it against |
| The same | Holds receipts | FAIL `RECEIPT_NOT_IN_LOG`: the edge was given receipts this log does not hold (a log made again without them) |
| Witnessed | None | PARTIAL `RECEIPTS_NOT_CHECKED` (exit 3) |
| Witnessed | Damaged | PARTIAL `RECEIPTS_FILE_DAMAGED` |
| Witnessed | Several, one damaged | PARTIAL `RECEIPTS_FILE_DAMAGED` for that file; the others are checked, and a failure in them is still a FAIL |
| Witnessed | Good, with `--all-installs`, and a seat no file knows wrote something from point F on | FAIL `SEAT_NOT_IN_ANY_FILE` |
| Witnessed | Good, with `--all-installs`, one of them retired, and something stands in that install's seat's name after its newest receipt | FAIL `SEAT_EVENT_AFTER_RETIREMENT` |
| Witnessed | Good, every step holds, nothing below | pass |
| Witnessed, and a request with a receipt wrote an observation without `contentKeyed` | Any, or none | PARTIAL `UNKEYED_UNDER_RECEIPT`, beside whatever else the row above it gives (a FAIL stays a FAIL) |

**PARTIAL, with the file** (none of these is a failure of the ledger; none is a pass). The
ones YOU can cure are printed first, each under "WHAT YOU CAN DO": `RECEIPTS_FILE_DAMAGED`,
`SENT_WAITING`, `TAIL_NOT_COUNTED`, `RECORD_ENDS_EARLY`, `SEAT_NOT_WITNESSED`, `CLOCKS_DIFFER`.

| Code | When |
| --- | --- |
| `SENT_WAITING` | (Curable.) Your edge sent things this log does not hold yet, and nothing shows the ledger answered your edge more than a day after. Everyday causes: the ledger could not be reached and they are waiting to be sent again; the ledger said it was too early and will take them tomorrow; or this log was exported before your edge's last sweep. What to do: run a sweep, export the receipts file, then the log, and run this again. If the ledger keeps answering your edge for a day and still does not hold them, they are counted against the ledger |
| `SENT_NOT_TAKEN` | Your edge sent things, the ledger went on answering your edge for more than a day after each was first sent, and the log still does not hold them; nor could the verifier work out that refusing them was right. They are counted against the ledger in the counts (step 7i). **If a later sweep gets them recorded, this goes away and so does the charge:** run a sweep, export the receipts file, then the log, and run this again (a route of the ledger that was away for three days while its hellos were answered ends this way). **Or, if another install of yours changed the item** (so that what this one sent was refused as out of date), give that install's receipts file as well: the refusal is then worked out as right. While the log does not hold them, it stays said |
| `DRAW_DODGED` | (For good.) A ruling the ledger did not take when your edge first sent it stands in the log in a later week, the first week's seed draws it, and the log holds no silent check for it: one miss, once (step 7i). Never for a ruling answered at once, or in view where it stands. **Also (piece 5d):** an ITEM not taken when first sent and recorded in a later week, whose ruling the first week's seed draws (the same dodge one step earlier: a ledger can work out a ruling's id from the item alone): one miss, once, and never two for an item and its ruling; and a ruling the log dates INSIDE 24 hours of its item, with a silent check, though your edge sent the two more than 24 hours apart (step 7h, rule 2: a match on it is not counted). Nothing for the person to do. (The other way round, a ruling dated more than 24 hours after its item that your edge first sent inside them, is NOT this: the log's own count has it as a miss, so it is a line with its everyday cause, an edge that could not reach the ledger for more than a day) |
| `LOG_RESTORED` | (For good.) The log holds a `log.restored` marker (the ledger says it was put back from a backup). A receipt the record holds and the log lacks is excused only where a marker stands and only once your edge has been answered by the restored ledger; what the ledger had told your edge it held in that stretch is counted ("A log put back from a backup", below). The line says how many receipts are missing and from when to when, what was lost and what is back, what it costs, that your own answers in the stretch are in no record, and what to do if something is not back (run a sweep, export the receipts file, then the log). A log with a marker is never a full pass, with nothing missing too |
| `WITNESS_GAP` | (For good. Nothing for the person to do.) The file holds a `gap` row: the person's own word, `bantuo-edge witness gap`, that the edge's data folder was put back from a backup, so its record forgot what it had sent. The row excuses ONE stretch of the log, and what stands there is not vouched for ("A gap in the edge's own record", below). Anything else in the record's seats' names that no row accounts for FAILS (`SEAT_EVENT_NOT_SENT`), gap row or not; so does the same stretch without the row |
| `CLOCKS_DIFFER` | (Curable.) The clock of the computer that runs your edge and the times the log gives its receipts differ steadily by more than an hour (step 7h). The count is the difference in minutes. Nothing fails, and the difference is taken out before a week or a day is read. What to do: let the computer set its clock itself; once most of the record was written with the right clock, this goes away. What stays: one line that counts the requests made with the old clock (not a finding) |
| `TIME_OUTSIDE_EDGE_WINDOW` | (For good.) Only for what is PRICED: a request the log dates more than ten minutes outside its own time that fits NEITHER the request before it nor the one after AND that wrote a ruling (rule 1; one that wrote no ruling is a line since the fix round of piece 5e: the first request after a clock is corrected, the hello of `receipts export` for instance, stands alone until the next sweep, and nothing rests on it), or an outcome your edge sent in time that the log dates too late to count (rule 4). Requests outside their window that fit a neighbour (a clock that was wrong for a while, or was corrected: what following the advice of `CLOCKS_DIFFER` leaves behind) are ONE LINE among what was looked at, not a finding, and charge nothing |
| `EPOCH_TURN_NOT_WITNESSED` | (For good.) A week was not turned when your edge's record shows it should have been, was OPENED BEFORE its Monday by your edge's clock, or weeks were turned faster than a week can turn (step 7h, rule 3). The rulings written meanwhile are read with the other week's seed too. One honest cause: the edge's clock jumped, or was corrected by hours just before a turn. Nothing fails |
| `TAIL_NOT_COUNTED` | (Curable. Piece 5e; it replaces `TAIL_NOT_WITNESSED`.) The log holds events AFTER the newest receipt your receipts files hold that can move a count: your own answers to cards since then, a week that turned, something an edge sent in a sweep the file does not know. No receipt of yours binds them, so NONE of them is in the counts: the counts are read as the log stood at that receipt, at its own time. The line says how many there are and who wrote them. What to do: export the receipts file again (it says hello first), then the log at once. An empty tail, or one that holds only what can move no count (a receipt, a restore marker, a seat created), is silent. When every file given is a retired install's, the line says there is nothing to do: no newer receipt can come |
| `RECORD_ENDS_EARLY` | (Curable. Piece 5e; only with several files.) Events stand in a seat's name after the newest receipt of the file that names that seat and BEFORE the newest receipt another file holds. They are in the counts (the other file's receipt binds them), and the install that could say whether it sent them has not been asked since: a silent check that rests on one is not counted as a match. What to do: export that install's receipts file again, then the log. If that install is finished: `bantuo-edge witness retire` there, and give every file with `--all-installs` (anything in its seat's name after its last receipt is then a FAIL) |
| `SEAT_NOT_WITNESSED` | (Curable.) Events written by a seat no file given knows (another install of the edge, or an earlier record). A silent check that rests on one (a ruling it wrote, a ruling on an item it sent first or changed, a hold it raised, and since piece 5e an OUTCOME it recorded) is not counted as a match in the counts (priced, above). What to do: give that install's receipts file too (one more `--receipts`). Check 7 also says how many of the ledger's "already held" answers (`known`, `duplicate`, `stale`) rest on an event no given file sent, and how many holds such a seat raised. A ledger could write events under a seat no edge holds; telling that from a second install needs every install's file and your word that they are all (`--all-installs`), which turns this into FAIL `SEAT_NOT_IN_ANY_FILE` |
| `ADOPTED_ITEM_UNWITNESSED` | The ledger answered an item under an id the edge's nonce did not make, and the item's first observation stands after the edge's request left, written by a seat no file vouches for (step 7g). What to do: give the other install's file. With it this goes away |
| `WITNESS_STARTS_LATE` | The log holds receipts older than the first one in the file (the edge's record was lost, or begun again). A silent check that rests on what its seat wrote before that is not counted as a match in the counts |
| `RECEIPTS_FILE_HOLDS_NONE` | The file holds no receipt, and the log was written by a ledger that issues them |
| `RESTORE_FLAG_UNSAID` | The log says a receipt was a seat's first after a restore, or was given for a receipt the log did not hold, and the record's answer does not say so |
| `UNKEYED_UNDER_RECEIPT` | (Also without the file.) A request that was given a receipt wrote an `item.observed` that does not say `contentKeyed`. See below |

**A log put back from a backup (piece 5c).** The ledger's operator says a database was
restored by writing a `log.restored` marker (`plane log restored`). The marker is the
ledger's own word. So check 7 excuses a receipt your edge holds and the log lacks only on
what your own receipts file shows, and only when ALL of this holds:

| Rule | What it asks | When it does not hold |
| --- | --- | --- |
| Position | Every receipt the record counted before the missing one stands before ONE marker, and every one counted after it stands after | FAIL `RECEIPT_NOT_IN_LOG [not-at-the-restore]` |
| A receipt with no place of its own (`order: null`: it came back for a request sent again) | Both bounds. It stands after the receipt its request named; and every placed receipt that answered a LATER request (one not sent again) stands after the marker, because your edge sends one request at a time | FAIL `RECEIPT_NOT_IN_LOG [not-at-the-restore]`. (Before this piece a marker at the very end of the log excused such a receipt taken out of the middle) |
| Your edge has met the restored ledger | The record holds a receipt, named by one of its own answers, that stands AFTER the marker. Each file meets it itself: another install's receipt does not count for it | FAIL `RECEIPT_AFTER_HEAD [restore-not-yet-met]`, with the remedy first: run one sweep, export the receipts file, then the log. **This is also what an honest restore reads as until your edge's next sweep.** It is a failure and not a PARTIAL because a log with its newest events cut off and a marker written over the cut looks the same, and nothing can be counted until your edge has been answered |
| A restore only loses | Between the record's last receipt before the marker and its first after it, the log holds nothing in the record's seats' names that no request of a given file wrote. (When no receipt of the record survives before the marker, this holds from the marker on; what its seats wrote before it is `WITNESS_STARTS_LATE`, priced.) Held back, like every such event, inside the one stretch a gap row of the record excuses (`WITNESS_GAP`) | FAIL `RECEIPT_NOT_IN_LOG [written-again-before-the-marker]` or `[written-again-after-the-marker]`: the stretch was not lost, it was written again |

Any other missing receipt fails as before, marker or not, and so does a missing receipt
whose request has ANOTHER receipt in the log (`[written-again]`). The edge's own `restore`
rows and its questions to the ledger excuse nothing: an edge could write them at will.

**What was lost, and what it costs (the counting rule).** A thing is LOST when the ledger
had told your edge it held it (`recorded`, `known`, `duplicate`) in a request whose receipt
is excused, and the log does not hold it from before that marker. It is BACK when the log
holds it after the marker (your edge sent it again). What the ledger had NOT said it held
(refused, not named, never answered) is step 7i's, as before. Lost things are in neither
count of step 7i: they are counted here, and the charge goes to the counts by the same
input as step 7i's (`WitnessPricing`).

| Lost | What it costs the ledger |
| --- | --- |
| A ruling that settles, with no failed edge check, that an outcome could score | Drawn again with the seed of the week your edge FIRST sent it in. Drawn: one miss in the rate of its kind and tuple, back or not. This is the cautious reading: whether it was shown on a card instead of checked silently, on a held item, dated late or later voided by a change of its item is not known from the record, and it is charged all the same |
| The same ruling recorded again | Counted once, by that first draw. Rulings on one item, content and tuple are one ruling (an item that had changed comes back as its first observation, so its ruling has another id). The charge the log itself would make for the second recording (its item names no receipt now, or it is dated late) is left out. One recorded again WITH a silent check (its item had survived) is scored as the log has it; a MATCH on it is not counted as a match where the first week did not draw it |
| An item not back, with no ruling of the record on it and no later version of it in the record | Placed and drawn like an item not taken (step 7i). A ruling your edge sends on an item the ledger lost, refused as "unknown item", is not "rightly refused": the ledger had held the item |
| An outcome on a check that survived | Back: scored as it is. Not back: when it DIFFERS from the ruling, the check is a miss; when it agrees, no credit |
| A hold not back | A match on a silent check of that item is not counted as a match |
| A replay report not back | No rate changes; a run of the noise floor may be missing |
| Your own answers (cards, quick checks) | In no record, so not countable. The line gives the two times they lie between. A card you had answered that is open again: answer it again |

**Which seed, and why only that one.** A dishonest ledger can also "restore": cut a
stretch it does not like, mark the cut, and choose what to write afterwards with the lost
rulings in view. So the only seeds used are ones the log committed to BEFORE a receipt you
hold. P is the newest receipt of ANY file you gave that stands before the marker; a receipt
is a hash over everything before it, so the log up to P is the log as it stood. The week
open at P committed, when it opened, to its own seed and to the next week's. A lost ruling
first sent before the first Monday 00:00 UTC after that week opened is that week's. One sent
in the seven days after may be EITHER week's: a ledger may leave a week open until the
Monday after, so it chooses when the week turns, and that turn is in the lost stretch. So
there a ruling is charged when either seed draws it (the next week's at the rate the log
had before P, whatever rate the ledger opens that week with afterwards). Otherwise a ledger
could draw Monday's rulings with the old seed, see the outcomes, restore to just before
them and only then turn the week.
**Where the seed cannot be had, every lost ruling that settles is a miss:**

- the week was abandoned after the restore, or the next one opened with another hash than
  the one committed (a reseed: the operator's runbook forbids it);
- the ruling was first sent later than the week after the backup's (the backup was more
  than a week old);
- no receipt of any file you gave stands before the marker (the backup was older than your
  record), or no week was open at P. Exception: a log that has NEVER opened a week draws
  nothing at all, so nothing is charged until it holds one.

No charge: the seed does not draw it; the week has not closed yet (its seed is not in the
log; said as "not yet"); or the week was in no rate before the backup (the first week, a
changed rate, after an abandonment).

**What an honest restore costs, plainly.** Each lost ruling its week's seed draws is one
miss, though your edge sent it again: recorded a second time it cannot be checked
silently, so nothing can show it would have matched. That includes a lost ruling that
would never have been checked silently because its item already had an open card or was
held: the record cannot show that the card was still open when the ruling was made (you
may have answered it meanwhile, and your answers are in no record), so it is charged when
the seed draws it. A backup taken inside the same week costs only those. Rulings lost in the week after the backup's cost
more: either of two seeds charges them. A backup from before your edge's first receipt, or more than a week old,
costs every lost ruling that settles. Operators: back up well inside a week, and never
reseed after a restore (the ledger's own restore runbook says so).

**What stays open after a restore** (as it stands after piece 5e).

- **Your own answers in the lost stretch.** They are unsigned and in no record. A ledger
  that restores can drop them (the cards open again) and, between your edge's last
  surviving receipt and its first after the marker, could write others. The answers
  summary (piece 5e, below) marks every answer the log holds in that stretch and tells you
  to check it; nothing proves them. This is not closed and cannot be from the files as
  they are.
- **An install that is retired, with its newest receipts lost**, can never meet the
  restore, so its file fails for good. Give the other files without it (and without
  `--all-installs`): what it sent is then "not witnessed".
- **A lost ruling that really was in view, and one whose item later changed**, are charged
  like any other lost ruling when the seed draws them (the cautious reading). Both softer
  rules are the founder's open questions, and neither is built: each would rest on answers
  that are in no record ("The answers summary", below, says why it does not change that).
- Closed since: a bare `ruling.voided` at the cut (the rule on voids, check 8, 0.14.0); a
  request that named a receipt no row holds (piece 5d); the week of a thing not taken
  (piece 5d).

**An observation without the marker, under a receipt (0.13.0).** An edge that keys its
content hashes says so on each observation (`contentKeyed: true`), and a ledger that issues
receipts refuses, whole, a request that would write an observation without it. So a log
from such a ledger holds no unmarked observation that a witnessed request wrote. One that
does was written with that rule off, or around it: check 7 is PARTIAL
`UNKEYED_UNDER_RECEIPT`, with the `seq` of the first one and how many there are. It is
PARTIAL and not FAIL because no rule of the log is broken (the chain holds, the folds
recompute, the draws are the seed's) and because the marker is the edge's own word: the
finding is about what the log gives away, not about a count being wrong. It is not a mere
note because the ledger said, by issuing receipts, that it keeps this rule. The observation
stays in the log, so the log stays PARTIAL.

Which request wrote an observation is read from the log alone: a witnessed request of a
seat ends with one `receipt.issued` of that seat, and once a log holds a receipt no seat
request is taken without one. An unmarked observation of a seat is under a receipt when a
receipt of ITS seat stands after it, and either it stands after the log's first receipt or
it carries a `nonce` (only a witnessed request writes one). **The one case the log alone
cannot tell:** a CHANGED item (no nonce) written unmarked by the log's very first witnessed
request stands before the first receipt, exactly like an observation from before
witnessing. With `--receipts` it is named all the same: step 7e matched an item of the
record to it, digest for digest, so a request of the record wrote it. The unmarked
observations from before witnessing are never named: they are the unkeyed hashes an older
log keeps, and "Content hashes" below counts them.

Events a seat wrote before the log's FIRST receipt (before witnessing began) are counted on
the line and are neither failed nor partial here: nothing vouches for them, and the first
receipt binds the log only as it then stood. **Trust on first use, plainly:** whatever was
removed or changed before any receipt was ever issued is not catchable, a check deleted
there included. Checks drawn there make check 3 PARTIAL
(`CHECKS_BEFORE_FIRST_RECEIPT`).

**What a pass shows.** From the record's first receipt to its newest: the log holds every
receipt the edge was given, in order; everything the edge recorded sending is there,
unchanged in every field the ledger writes in the clear; and nothing stands in its seats'
names that it did not send.

**What it does not show.**

- **Content under encryption is not bound.** An item's text and spans, the sender check's
  result and a draft are in no digest. A ledger could have stored other content than was
  sent and check 7 would pass.
- **Without the file the receipts are the ledger's own word.** So is the anchoring of a
  draw to a receipt, and the nonce an item's id is made from.
- **After the newest receipt your files hold, nothing is covered, and nothing is counted.**
  That stretch (the tail) is in no count and no rate; where it holds anything that can move
  one, check 7 is PARTIAL `TAIL_NOT_COUNTED` ("The tail", below).
- **Events the edge did not send** (the person's own answers, the ledger's own events) are
  bound from the edge's next receipt on. They are not shown to have been right when written.
- **The file is the edge's own, and unsigned.** It convinces the person whose edge wrote
  it. A third party who is handed both files is trusting the receipts file.
- **Before point F, `--all-installs` covers nothing** (see above), and without the word a
  seat no file knows is only PARTIAL. A match that rests on one is out of the headline rate
  (priced, above); its other events are still in the counts.
- **What "rightly refused" rests on.** The verifier works a refusal out again from the log
  the ledger wrote, and counts it only on facts the ledger does not write alone (your edge's
  own times; a change of the item that a receipts file vouches for). What is left: a
  refusal that rests on an event from BEFORE the log's first receipt is taken as the log
  has it (trust on first use), and `UNKNOWN_ITEM`, `UNKNOWN_RULING` and the two manifest
  refusals rest on what the log holds, which the other steps bind.
- **A void is held to the change it rests on (0.14.0).** A `ruling.voided` anywhere but
  directly after the observation that changed its item, and a changed observation that
  leaves a ruling standing, FAIL check 8 for every log, with a receipts file or without one
  ("The rule on voids", under check 8). What that rule cannot show: that the CHANGE itself
  was real. With no receipts file an `item.observed` in your seat's name is the ledger's
  own word; with the file it must be one your edge sent (step 7f), or a seat no file knows
  (priced, and a FAIL with `--all-installs`).

**A gap in the edge's own record (piece 5d).** `bantuo-edge witness gap` writes a `gap` row
into the journal: your own word that the edge's data folder was put back from a backup, so
its record forgot what it had sent since. Before this piece such a row held back everything
no row accounted for, anywhere before the first receipt after it. Now:

| | Rule |
| --- | --- |
| Where the forgotten stretch is | The record shows it. The first request your edge made after the put-back NAMED the put-back record's newest receipt, while the log holds, after that receipt, things in the seat's name that no row accounts for. A SITE is such a request: it named a receipt a row of this record holds and the log holds; it has its own receipt in the log (the site ends there) or lost it to a restore of the ledger that is excused (the site ends at that marker); and between the two stands a seat event or a receipt of the record's seats that no request of a given file wrote |
| What one row excuses | ONE site: the first request after the row that the log holds anything for, when that is a site (you said so before the edge went on, as the edge's own message asks); otherwise the latest site before the row and after the gap row before it (you said so later). The row's own place and its `lastReceipt` are not used as edges. Two forgotten stretches need two rows |
| What it does not excuse | Anything else in the record's seats' names that no row accounts for: FAIL `SEAT_EVENT_NOT_SENT`, gap row or not. A missing receipt: as before. A row over a record that forgot nothing excuses nothing, and is still said (count 0), in words of its own: nothing was lost that the log shows, and it stays said only because the word cannot be taken back (nothing about a stretch written again, since there is none) |
| The price | Nothing vouches for what stands in the site (no receipt the record still holds binds it). A ruling written there, a ruling on an item sent or changed there, a hold raised there, and an OUTCOME recorded there: a match on a silent check that rests on one is not counted as a match (core's `unvouchedMatches`: out of the headline, a miss in the lower bound). A miss stays a miss. PARTIAL `WITNESS_GAP`, for good, with the count |
| What the verifier cannot know: THE HEADLINE FOR THOSE WEEKS IS NOT VOUCHED FOR | What the stretch held when your edge was given the receipts it has forgotten. Pricing the stretch as unvouched only moves its MATCHES to the lower bound; a silent check the ledger had missed there and left out when it wrote the stretch again is in NO count, and cannot be recovered from the record. For the weeks a gap stretch touches, read the matched figure as the ledger's own word. The finding and a line among the counts say so. A ledger that sees a request name an old receipt knows the record was put back, and nothing your file holds stops it from writing that stretch again, a drawn miss left out. That is the cost of a lost record, and it is why the stretch is never a pass |
| `journalLost` | The word that the whole journal was lost is the FIRST row of the journal begun after it, and excuses nothing in the file's own range: what the seats wrote before its first receipt is `WITNESS_STARTS_LATE`. Anywhere else the file is not used (`RECEIPTS_FILE_DAMAGED [journal-lost-not-first]`) |

**The gap-site rules (the copy guard, 0.17.0).** A gap row excuses one stretch, and a ledger
can choose when to ask you for one: the edge's copy guard (when it is on) refuses a data
folder the ledger says is behind, and offers `bantuo-edge witness gap` as the way out. What
the ledger writes in your seat's name inside that stretch is not vouched for. Two reviews
showed what it could put there: a HOLD, which keeps a ruling out of the draw, and a MATCHING
OUTCOME, which scores a waiting check a match. Both took a miss out of the headline. So this
verifier reads what stands in a gap's stretch by two rules. They have no switch. They apply
to every log with a gap row, logs written before 0.17.0 included.

| | Rule |
| --- | --- |
| The hold rule (`GAP_HOLD_DRAWN`) | A hold that stands in the stretch exempts no later draw. For each ruling recorded after it on the same item while it stood (not released, and no hold request of your record for that item between the two, below), the ruling is drawn again with its week's seed AS IF NOT HELD. Every other reason a ruling is never drawn still applies. Drawn, and the log holds no silent check for it: ONE MISS in the rate, once (PARTIAL `GAP_HOLD_DRAWN`, like `DRAW_DODGED`). Not drawn: nothing. Never a FAIL |
| A hold your record vouches for | A hold request of a given receipts file for the same item, AFTER the stretch, that the ledger answered with anything but a refusal, vouches for the item's hold from then on: the rulings after it are exempt again. Such a request comes only when your edge holds the item for its own reasons (it read the item again and its screen tripped) |
| The outcome rule | An outcome that stands in the stretch scores no check BY ITSELF. The check is scored by the FIRST outcome for its ruling that a receipts file sent AFTER the stretch: the ledger recorded it (that event scores the check); or the ledger answered it `known` (`replayed`) for the SAME ruling, outcome and basis and wrote nothing, as it does for a repeated outcome (then the outcome inside the stretch with that ruling, outcome and basis scores it). The check is RE-SCORED, never added: it stays one drawn check, in its own kind and tuple |
| A hold in the stretch (the founder's decision of 12/8, revised the same day: holds only) | The same re-scoring applies when the log left a drawn check out as HELD and the hold (raised after the draw) stands in the stretch. The hold is ignored, and the first outcome a receipts file sent after the stretch scores the check. (A ledger could otherwise forge a hold there and have the real miss that came later left out of the headline.) The report says this in its own line, which leads with the honest cause: a hold of your own that the stretch lost. A check left out as VOIDED by a change of the item in the stretch is NOT re-scored: it stays unscored, in the lower bound only (a stated limit, below) |
| As of your edge's own time | Under the outcome rule the check is scored as of the receipts-file entry's own `observedAt`. The 30 days run from when your edge FIRST SENT the ruling (its own clock), never from when the ledger answered it: a ledger that held the ruling's answer back while your edge sent it again would otherwise stretch the 30 days. Whether a hold left the check out is read at the request that sent the outcome. Only a hold or a void someone vouches for leaves such a check out |
| `known` with nothing behind it | The ledger answers `replayed` and the log holds no outcome with that ruling, outcome and basis: FAIL `SENT_NOT_IN_LOG [known-outcome]`, as before, and the outcome is charged as not taken |
| With no outcome after the stretch | The check reads as the log has it, priced as before: a match on it is not counted as a match (out of the headline, a miss in the lower bound); a miss stays a miss |
| A row your edge closed as never sent | A row closed `EDGE_NEVER_SENT` (a request the guard stopped, closed by `bantuo-edge witness retire`) or `EDGE_RECORD_BEHIND` (a run's hello closed at once when its opening check was told "behind"), when the log holds nothing under its post id, is read as NOT SENT: what it carried is in no count of step 7i. One exception: a stopped OUTCOME so closed that differs from its ruling keeps its check in the LOWER BOUND, not the rate (a match the log holds on it is not counted as a match). An older verifier reads such a row as "may have left" and charges it, so this verifier is published before any edge that writes these codes. If the log DOES hold the post, the request left after all: it reads as any row |
| A run refused at its opening check | `EDGE_RECORD_BEHIND` hello rows are printed as ONE LINE: how many, between which times (your edge's clock), and, when a gap row follows, that this was the refusal that led to it. The line leads with the honest cause: another copy of this folder sent, or it was put back from a backup. It is never PARTIAL or FAIL, changes no count and never moves a cut's age: the receipts file is your own and unsigned, and its holder can add rows |

**What the rules cost an honest person.** Only a person who already has a gap row.

- **The hold rule.** A hold of your own that only the forgotten stretch (or a retired copy
  of the folder) raised, on an item the kept folder never held: later rulings on that item
  which the honest ledger rightly left undrawn, and which the seed draws, each count as one
  miss. PARTIAL `GAP_HOLD_DRAWN`, never a FAIL. It happens only when the item later CHANGES
  and the change no longer trips your edge's screen (otherwise your edge holds it again
  itself, and that hold is vouched for). The way out: if you judge the item harmless,
  release the hold in the queue; otherwise keep it held and accept the miss (a real hold,
  on an injection or a sensitive thread, is worth more than the number), or wait for your
  edge to hold the item again. Misses already counted stay counted.
- **The widening (a hold in the stretch).** A hold of your own that came after a draw and was
  lost with the stretch no longer leaves that check out: your later outcome counts. It is a
  miss only if your action differed from the silent ruling (a match if it agreed). PARTIAL
  only, never a FAIL. A change of the item in the stretch costs you nothing: the check it
  voided stays unscored, in the lower bound only, never a miss.
- **The outcome rule.** An outcome that only the forgotten stretch held, and that your edge
  never sends again, scores nothing in the rate: it stays in the lower bound. One your edge
  sends again is scored, recorded anew or answered `replayed`, as of the time your edge saw
  it. **The time rule's cost:** if the old copy saw the outcome inside the 30 days and the
  kept folder sees and sends it again only after day 30, it is late: unscored, in the lower
  bound, not a match. The cost grows with how long the folder stays refused: every outcome
  the kept folder can see again only after its check's 30 days have passed is late, so a
  longer refusal moves more of them out of the rate.
- **Upgrading.** This verifier reads logs you already have this way. Upgrading it can add
  `GAP_HOLD_DRAWN` misses to a record that already reads PARTIAL `WITNESS_GAP`, and can
  rescore an outcome or move one out of the rate. A log that passed fully cannot change: a
  full pass has no gap row.

**What the rules close, and what they do not.** A hold forged in the stretch on an item
whose ruling is in flight, or on a thread the ledger already knows, no longer hides a draw:
each draw it hid is a miss. A matching outcome forged there scores nothing. A forged ruling
on the same observation, and a forged "changed" observation with a void, were shown already
priced (the lower bound keeps the miss; `SENT_NOT_TAKEN`). A hold forged in the stretch
AFTER a check was drawn no longer leaves the real outcome that came after the stretch out of
the headline (found while building 0.17.0; the founder decided on 12/8 to widen the rule for
holds). **Stated, not closed (F7):** a change of the item and its void forged in the stretch
after a check was drawn leaves that check out as voided. The headline loses the miss (it
reads high by that one check); the lower bound keeps it. **Its exact scope: only a check whose
outcome is a reply observed on the thread** (`replied`, basis `thread`). That is the one
outcome a voided ruling still takes. Any other outcome on it (a `no-reply`, or an outcome
read anywhere but the thread) the ledger refuses `RULING_VOIDED`, and a void that nothing
your record sent vouches for does not make that refusal right: the outcome is charged as
not taken (PARTIAL `SENT_NOT_TAKEN`), and the miss stays a miss (a test pins it: a reply
ruling, a real `no-reply`, the change forged in the stretch: 4 matched, 1 missed, as its
honest control). It is not re-scored because a real change in the
forgotten stretch (the other person wrote again on the thread) gives the same log with an
honest void, and re-scoring it on your reply to the new content would charge an honest
ledger; DM threads change often. Anything else forged
there is marked not vouched for, and is not shown either way. **The verifier cannot tell a
gap row the ledger prompted from one you chose:** both are one row.

**A request that named a receipt no row holds.** A request whose `sentAfter` is a receipt
that no row of the record received and the log lacks was let through whenever the log held
a restore marker anywhere. Now it is excused as a missing receipt of the record is: the
marker stands after every receipt the record was given by an EARLIER row and before
whatever the log holds for this request and every later one, and the record holds a
receipt after the marker. A marker in that place with nothing of the record after it is the
restore not yet met (`RECEIPT_AFTER_HEAD [restore-not-yet-met]`, the remedy first); no such
marker is `RECEIPT_NOT_IN_LOG [sent-after]`.

**Step 7h: the edge's clock against the log's times (piece 5d).** Times never FAIL a log: a
laptop's clock can be wrong and can jump. Each rule compares two readings of your edge's
own clock, or an edge's reading with where an event STANDS; none trusts a time the ledger
wrote. Tolerance: ten minutes.

| Rule | What is compared | When it does not hold |
| --- | --- | --- |
| 1 | The time the log gives each receipt lies in its request's own window (sent to answered, by your edge's clock), with the STEADY DIFFERENCE taken out: the median, over a file's requests, of the receipt's time minus the middle of the window (a clock set wrong, or to another time zone) | A steady difference over ten minutes: a line with its size, and it is taken out wherever a time of that edge is read against a week. Over an hour: PARTIAL `CLOCKS_DIFFER` (curable). A receipt more than ten minutes outside its window that FITS the request before it or the one after: counted in a line, not a finding (a clock that was wrong for a while, or was corrected). One that fits NEITHER: PARTIAL `TIME_OUTSIDE_EDGE_WINDOW`, and a match on a check of a ruling that request wrote is not counted as a match |
| 2 | A ruling your edge FIRST sent less than 24 hours after its item, and the log dates more than 24 hours after it (a ruling dated late is never drawn); or the reverse | The first, where the week's seed draws it: a LINE, not a finding. The log's own count already has it as a miss and nothing else changes; its everyday cause is an edge that could not reach the ledger for more than a day between an item and its ruling. The reverse, with a silent check: PARTIAL `DRAW_DODGED`, and a match on it is not counted as a match |
| 3 | A ledger turns the week at its first write from Monday 00:00 UTC on. (a) A request your edge sent more than ten minutes AFTER a week's Monday stands after that week's close. (b) A request it sent more than ten minutes BEFORE the Monday a week may open on stands before that week's opening (only after a close; the time is when the request was LAST sent, where the record says). (c) Two weeks are not opened (one of them closed again) between two receipts your edge was given less than six days apart. For (a) and (b) the edge's clock is read by the steady difference as the requests BEFORE that week's opening show it, so a ledger that jumps its clock at the turn, and keeps it there until the whole-record median follows, cannot move the reference. EXCEPT a request whose own receipt the log dates inside the request's own time (sent to answered, on the edge's raw clock): that request shows the two clocks agree at that moment, so its time is read as it is (a request made just after you corrected a clock that had been hours off is not pushed across a Monday). And for (b) a request ON ITS WAY ACROSS THE TURN is not flagged: its receipt lies in its own time AND the week's opening is not dated later than your edge had the answer. A ledger that jumps ahead to open a week must date the opening days after your edge had the answer, whatever it dates the receipt (and the log's own rule refuses a time that goes back). Where your edge has no answer of its own to the request (never answered, or answered only on a resend), (b) does not read it; a ruling held that way is charged as not taken when first sent (`DRAW_DODGED`) | PARTIAL `EPOCH_TURN_NOT_WITNESSED`. (a) A ruling written into a week left open is read with the NEXT week's seed too, at the open week's rate; (b) one written into a week opened early is read with the seed of the week BEFORE too, at that week's rate. In both: no silent check and the other seed draws it: one miss in the rate (the log's own charge for it left out); a silent check and the other seed does not draw it, or is not in the log yet: not counted as a match. (c) A match on a check drawn in those weeks is not counted as a match |
| 4 | An outcome your edge first sent inside the 30 days after its ruling was first sent, which the log dates 30 days or more after the draw (so the check was left out as late) | PARTIAL `TIME_OUTSIDE_EDGE_WINDOW`. It differs from the ruling: the check is a miss (core's `lateDifferences`). It agrees: no credit |
| 5 | A "too early" refusal is worked out with your edge's own times | Step 7i, since piece 5b |

- **Where this departs from the design, and why.** Weeks turned too fast are NOT left out of
  every rate (the design's rule): that would drop their misses too, so a ledger could turn a
  bad week fast to lose it. A miss stays a miss; only a match is not counted. Rule 1 prices
  only a request that fits neither neighbour: a clock that was wrong for a while, or was
  corrected, is said and costs nothing.
- **Which week a thing is placed in (step 7i and the restore).** The ledger chooses when it
  WRITES a turn (it may leave a week open until the second Monday) and it knows both seeds.
  So a thing the ledger did not take at the time is placed by the Monday, not by the log's
  own turn: from a Monday on, a sending may be the next week's as well, and EITHER seed that
  draws it charges it. A ruling first sent on a Monday morning while the ledger was down,
  and recorded when it came back and turned the week, was sent in the week it stands in:
  not a dodge.
- **An outage that spans a Monday.** While a route of the ledger is away, what your edge
  sends from the Monday on until it is recorded is placed in EITHER week: for a thing the
  ledger never takes, either seed that draws it charges it (at a 20% rate about 36% of such
  things instead of 20%), until a later sweep gets it recorded and the charge goes away.
- **What stays open.** (A CHANGED item held across a turn is charged since piece 5e, like a
  new one: "Held across a week's turn", below.) The steady difference is a median over the whole record, so a ledger
  that runs its clock apart from your edge's for MOST of the record moves it; every request
  of the other stretch then reads `TIME_OUTSIDE_EDGE_WINDOW`, for good. A request your edge
  saw no answer to has no window end: only "not before it was sent" is asked of it.

**A hold no file vouches for, before a ruling.** A ruling on a held item is never drawn, and
the log's own counts have nothing for it. So a hold in the name of a seat no file knows (or
before a file's record, or in a gap), written before your edge's ruling arrives, would take
a ruling the seed draws out of every count. Each such ruling the seed of its week draws is
counted as ONE drawn check that was never scored (core's `extraUnscored`): a miss in the
lower bound, in no headline figure, and it weighs in the one-third rule. Not a miss in the
rate: the hold may be another install's, and with that install's file it is vouched for
and this goes away.

**The tail (piece 5e, 0.14.0).** A receipt binds what stands at or before it. So the part
of the log AFTER the newest receipt your receipts files hold is bound by nothing you hold:
the ledger can still write it again, and nobody could tell. Before 0.14.0 that part was in
the counts all the same.

| | Rule |
| --- | --- |
| Where the tail begins | After the newest receipt ANY usable file HOLDS: one that an answer in the file names, so the edge has its hash. A request the edge saw no answer to may have a receipt in the log; the edge does not hold it, so it does not move the line (once the edge learns that receipt, it does) |
| The counts | Core's `measures` over core's fold of the log UP TO that receipt, with the same pricing input as before: no second way of counting. The report's counts line says where it was read |
| The time | That receipt's own time, never the export's own and never `--now` (the report says when `--now` was set aside). The export's time is the ledger's word, and time alone moves counts: a check passes its 30 days, a quick check's turn closes. With a file nothing ages on the strength of time in which nothing is bound |
| Charges | Nothing in the tail decides one. Step 7i, the restore and step 7h read the same fold; a week that closes in the tail reveals its seed there, and a ruling that seed would charge is "not yet" until a receipt stands after the close |
| Recorded only in the tail | Not recorded yet. A ledger that did not take something when it came can write it into the tail at any later moment (it has the request and its id in hand), with whatever it has learned since. So a thing your edge sent that the log holds ONLY after your newest receipt is still read as waiting or not taken (step 7i says how many), and a thing a restore lost that stands again only there is still "not back". A hold, a void or a ruling written in the tail takes no charge away. An honest request whose answer was lost, when it is the last thing your edge sent, reads `SENT_WAITING` beside `TAIL_NOT_COUNTED` until the next hello |
| The finding | PARTIAL `TAIL_NOT_COUNTED`, curable, when the tail holds an event that can move a count: every event but a receipt, a restore marker, a seat's or a decision type's creation, and the adaptation switches. The line counts them by who wrote them: yours, a seat's, a week's turn, the ledger's own. An empty tail is silent |
| The cure | `bantuo-edge receipts export` (it says hello first), then the log at once, then this again. If the tail is still there after a FRESH pair of files, it is not yours to cure: the ledger did not give your edge a receipt for that hello (the export said so when it ran), or wrote on after it. That is the ledger's doing; ask its operator |
| A retired install's file alone | No sweep, no hello and no newer receipt can come from it, so its lines do not say "what you can do": the tail, a thing still waiting (`SENT_WAITING`) and the answers line each say that the cure is a newer install's file given as well. Since the fix round, `bantuo-edge witness retire` says one last hello before it writes its row, so a file retired from then on has no tail to begin with |
| On a copy of the edge's data folder | Export with `--no-hello`, and retire a copy with `bantuo-edge witness retire --no-hello`. A hello from a copy is a receipt the live folder's record has no row for: the live install's file then FAILS (`SEAT_EVENT_NOT_SENT [receipt]`). One stray hello is one stretch, which `bantuo-edge witness gap` on the live folder excuses (PARTIAL `WITNESS_GAP`); the edge's README has the steps |
| Checks 1 to 3 and 8 to 11 | Still walk the whole log. A broken rule in the tail fails as it always did |

What this closes: the two "rule wrong" answers cut from the end of a log (the design's
example). They now stand before a receipt (cutting them is `RECEIPT_AFTER_HEAD` or
`RECEIPT_NOT_IN_LOG`) or after the last one (they are in no count, cut or not).

What it does not close, plainly:

- **The seconds between the hello and the export of the log.** An answer you give in that
  time is in the tail, and a log exported without it reads as a full pass with that answer
  in no count. Export the two together.
- **A ledger that gives your edge no new receipt.** The tail then grows for ever and the
  counts stand still at the last receipt: PARTIAL for as long as it lasts, never a pass.
  Your edge refuses to sweep against a ledger that has stopped issuing receipts, and
  `receipts export` says the hello was not answered, so this cannot happen quietly.
- **A run with the file can show FEWER misses than a run without it,** when the misses
  stand in the tail: with no file the whole log is counted (as the ledger's own word).
  The tail's line counts what it holds, and the answers summary shows your answers there,
  marked. Read a `TAIL_NOT_COUNTED` report as "not finished", not as the headline.
- **A retired install's file can never be cured** this way. Give a live install's file as
  well, or read the counts without a file as the ledger's word.
- **A retired install given alone whose last hello was not answered** (the ledger could not
  be reached when it was retired, or it was retired with `--no-hello`) keeps everything that
  happened after its last sweep out of the counts for good: your own answers since then,
  and a week that turned. The report is PARTIAL (`TAIL_NOT_COUNTED`) for as long as that
  file is the only one given.
- **An old receipts file gives old counts.** The counts are as of the newest receipt the
  file holds, and the counts line gives that date. A file exported weeks ago, against a log
  in which nothing was written since, reads as it would have then: a check that has since
  passed its 30 days is still shown as open. This verifier reads no clock and the export's
  own time is the ledger's word, so it cannot say the file is old. Export a fresh pair.

**The answers summary (piece 5e, 0.14.0).** Your own answers (a card marked done, put off
or declined; a quick check answered; a re-read; a hold released) are the one kind of event
that nothing you hold records: your edge journals what the EDGE sends, and an answer is
given on the ledger's own page. With a receipts file whose receipt the log holds, the
report prints, after the counts:

```
your own answers, as this log records them (the ledger wrote these events; your edge's record holds none of them)
answers  week of 2026-12-07 (2026-12-07 to 2026-12-11): quick checks answered 3 (rule-wrong 2, exception 1); cards acted 12, deferred 2, declined 1; re-reads 0; blind answers 0; holds released 1  [1 after your edge's last receipt: not yet bound]
answers  quick checks waiting for your answer: 1; closed without an answer: 0. ...
answers  Your own answers are recorded by the ledger. They are shown here so you can check them. Nothing proves you made them.
```

| | |
| --- | --- |
| Who writes it | This verifier, each run, from the log's own events (those whose actor is the person). It is in no file and no record: there is nothing to keep, sign or lose |
| What covers the events it reads | The log's hash chain, and from your edge's NEXT receipt on, that receipt: an answer that stands before a receipt you hold cannot be changed or removed without check 7 failing. Nothing covers an answer at the moment it is written |
| What the ledger can do | Write an answer you never gave; write one differently; not write one. Each passes every check. The summary is how you would notice: it shows the week, the count and the pick |
| What a holder of the receipts file can do | Nothing to the answers. Cutting rows off the end of the file and linking it again moves the newest receipt back: more answers read "not yet bound" and FEWER events are counted. It cannot make an answer appear, disappear or change |
| Marked "after your edge's last receipt: not yet bound" | Answers in the tail. Export again and they are bound |
| Marked "in the stretch of a restore" | Answers the log holds between the newest receipt a file holds before a `log.restored` marker and the first it holds after it. The restore lost whatever you really answered in that time, and what the log holds there was written when no receipt of yours bound it. Check each against what you remember |
| "quick checks waiting for your answer" | Silent checks whose outcome differed and that have no answer, and those that closed without one, as the counts read them. If you DID answer one, the log does not hold your answer (a restore lost it, or the ledger never wrote it). Such a check is in neither the matched nor the missed figure; it is a miss in the lower bound. This line is the only place a "rule wrong" that was never recorded can be seen |

It is a count for you to read. No check, status or exit code depends on it, and it is not
printed without a receipts file. **What it does not change:** an answer is still the
ledger's word. So nothing may be EXCUSED on the strength of one. The two softer rules for a
restore that the founder was asked about (no charge for a lost ruling that was in view; no
charge for a lost ruling whose item later changed) would each rest on an answer, or the
lack of one, that only the ledger wrote; the summary shows those answers and proves none,
so it makes neither rule safe. What would: answers held by something of yours (the page
giving the edge a signed copy of each answer to journal, with the receipt that follows it).

**Held across a week's turn: what it costs, both ways (pieces 5b, 5d, 5e).** A ledger knows
each week's seed and has your edge's ruling (or its item, from which it can work the
ruling's id out) in hand before it answers. If it may choose WHEN to take one, it chooses
which week's seed decides it. So for a ruling or an item (any version of it, since 5e)
that your edge first sent in one week and that the ledger did not take then (not answered
at once with the event in that request), recorded in a later week:

| The first week's seed | The log | Counted as |
| --- | --- | --- |
| draws it | holds no silent check | ONE MISS in the rate (`DRAW_DODGED`, PARTIAL for good) |
| draws it | holds a silent check (the later week's seed draws it too) | as the log has it |
| does not draw it | holds a silent check | a match on it is NOT counted as a match: out of the headline, a miss in the lower bound (a line, not a finding; 5e). A miss stays a miss |
| does not draw it | holds no silent check | nothing |

**The price for an honest outage across a Monday** is this table: of what your edge sent
before the turn and the ledger took only after it, about a fifth (at a 20% rate) is charged
as missed if the later week does not draw it, and of what the later week does draw, about
four fifths lose their match from the headline. Everything else is untouched: a request
answered at once is never "held", whichever side of midnight either clock puts it on, and a
laptop that was asleep sent nothing to hold. One more honest case is charged, and it is
narrow: an item that changed while its card was open, sent while only the edge's route to
the ledger was away across a Monday, whose card you closed meanwhile (the record cannot
show the card was open when the item was first sent).

**Every finding of check 7, in one table** (as it stands after piece 5; the sections above
have the detail). "For good": no later export changes it. "Curable": its line starts with
WHAT YOU CAN DO.

| Code | Status | What it means | What to do |
| --- | --- | --- | --- |
| `RECEIPT_NOT_IN_LOG` | FAIL | A receipt your edge holds is not in the log, or stands there for another request: events were removed or rewritten after it was given. `[written-again-before-the-marker]`, `[written-again-after-the-marker]`: beside a restore marker, something in your seat's name that your edge never sent. `[not-at-the-restore]`: missing away from any marker. `[sent-after]`: a request named a receipt nothing holds | Check first: a second install or a copied data folder (give its file), or your edge's own data folder put back from a backup (`bantuo-edge witness gap`). Otherwise report it with the log |
| `RECEIPT_AFTER_HEAD` | FAIL | The log ends before a receipt your edge holds. `[restore-not-yet-met]`: a restore marker stands over the missing receipts and the ledger has not answered your edge since | Export the receipts file first, then the log. After a restore: one sweep, then both exports. If it stays, the log's end was cut off |
| `RECEIPT_ORDER` | FAIL | Receipts stand in another order than your edge was given them | Report it |
| `RESTORE_FLAG_FALSE` | FAIL | The ledger told your edge its log was restored, and the log does not bear that out | Report it |
| `SENT_NOT_IN_LOG` | FAIL | The ledger said it recorded (or already held) something, and the log does not hold it there | Report it |
| `SENT_DIFFERS` | FAIL | Something your edge sent stands in the log with other facts | Report it |
| `SEAT_EVENT_NOT_SENT` | FAIL | Something stands in your seat's name, inside your record's range, that your edge has no row for | If the edge's data folder was put back from a backup: `bantuo-edge witness gap`, a sweep, both exports. If two copies of one folder took turns: see "Two copies", below |
| `SEAT_NOT_IN_ANY_FILE` | FAIL (only with `--all-installs`) | A seat none of your files knows wrote something from point F on | Give the missing install's file; or, if it is gone, run without `--all-installs` |
| `SEAT_EVENT_AFTER_RETIREMENT` | FAIL (only with `--all-installs`) | Something stands in a retired install's seat's name after its last receipt | Check for a copy of that sign-in (give its file); otherwise report it |
| `ITEM_ADOPTED_NOT_OLDER` | FAIL | The ledger gave an item an id your edge's nonce did not make, and that item first appears, in your own seat's name, after your request left | As `SEAT_EVENT_NOT_SENT` |
| `ANCHOR_DIFFERS` | FAIL | The verifier's two ways of working out a ruling's anchoring disagree | Nothing in your edge; report it with the log |
| `RECEIPTS_NOT_CHECKED` | PARTIAL, curable | No receipts file was given for a log that holds receipts | Give the file |
| `RECEIPTS_FILE_DAMAGED` | PARTIAL, curable | A file does not follow its own chain; nothing of it was used | Export it again |
| `RECEIPTS_FILE_HOLDS_NONE` | PARTIAL | The file holds no receipt and the log was written by a ledger that issues them | Run a sweep (or `bantuo-edge hello`), export again |
| `SENT_WAITING` | PARTIAL, curable | Your edge sent things the log does not hold yet, and nothing shows the ledger answered your edge more than a day later | A sweep, then both exports |
| `SENT_NOT_TAKEN` | PARTIAL, priced; it goes away when a later sweep gets the thing recorded | The ledger went on answering for a day and still does not hold what your edge sent | A sweep, then both exports; or give the other install's file if it changed the item |
| `TAIL_NOT_COUNTED` | PARTIAL, curable | Events stand after the newest receipt your files hold; none of them is in a count | Export the receipts file again (it says hello), then the log at once |
| `RECORD_ENDS_EARLY` | PARTIAL, curable, priced | Events stand in a seat's name after its own file's newest receipt and before another file's | Export that install's file again; or retire it and use `--all-installs` |
| `SEAT_NOT_WITNESSED` | PARTIAL, curable, priced | A seat no file knows wrote something | Give that install's file |
| `ADOPTED_ITEM_UNWITNESSED` | PARTIAL, curable | An adopted item id whose first sending no file vouches for | Give the other install's file |
| `CLOCKS_DIFFER` | PARTIAL, curable | Your computer's clock and the log's times differ steadily by more than an hour | Let the computer set its clock |
| `WITNESS_STARTS_LATE` | PARTIAL for good, priced | The log holds receipts older than your record's first | Nothing |
| `WITNESS_GAP` | PARTIAL for good, priced | Your record says it has a gap (`bantuo-edge witness gap`); one stretch is excused and not vouched for | Nothing |
| `LOG_RESTORED` | PARTIAL for good, priced | The log holds a restore marker; what was lost is counted | A sweep so the edge sends again what is not back, then both exports |
| `DRAW_DODGED` | PARTIAL for good, priced | A ruling or an item held across a week's turn that the first week's seed draws; or a ruling dated inside 24 hours of its item though sent later | Nothing |
| `GAP_HOLD_DRAWN` (0.17.0) | PARTIAL for good, priced; never a FAIL | After a gap row, a hold that stands only in the gap's stretch stood on an item when a later ruling on it came; the seed draws that ruling and the log holds no silent check for it: one miss each. The line names each such hold by its date and the item's kind, as the queue shows a held card | If you judge the item harmless, release the hold in the queue; otherwise keep it, or wait for your edge to hold the item again. Misses already counted stay |
| `TIME_OUTSIDE_EDGE_WINDOW` | PARTIAL for good, priced | One request dated outside its own time that fits neither neighbour; or an outcome sent in time and dated too late | Nothing |
| `EPOCH_TURN_NOT_WITNESSED` | PARTIAL for good, priced | A week left open, opened early, or turned too fast, by your edge's clock | Nothing |
| `RESTORE_FLAG_UNSAID` | PARTIAL | The log says a receipt was the first after a restore and your record's answer does not | Nothing (an older edge, or an answer it never saw) |
| `UNKEYED_UNDER_RECEIPT` | PARTIAL for good (also without a file) | A witnessed request wrote an observation without the keyed-hash marker | Ask the operator why the rule was off |

The codes of the earlier builds that are GONE: `UNRECORDED_NOT_CHECKED` (now `SENT_WAITING`
and `SENT_NOT_TAKEN`), `RESTORE_NOT_CHECKED` (now `LOG_RESTORED`), `GAP_NOT_CHECKED` (now
`WITNESS_GAP`), `TAIL_NOT_WITNESSED` (now `TAIL_NOT_COUNTED`).

**The limits, plainly** (each is said in its own section too).

- **The gap put-back rewrite.** After your edge's data folder is put back from a backup,
  no receipt your record still holds binds the stretch it forgot. A ledger that sees a
  request name an old receipt knows that, and could write the stretch again without a
  silent check it had missed. `WITNESS_GAP` prices the stretch's matches; a miss left out
  that way is in no count and cannot be recovered. For the weeks a gap touches, the
  matched figure is the ledger's word.
- **The gap-site rules (0.17.0).** After a gap, a hold that only the forgotten stretch
  raised no longer exempts later checks on that item (PARTIAL `GAP_HOLD_DRAWN`, never a
  FAIL) until your edge holds it again, or you release it in the queue if you judge the
  item harmless. An outcome that only the forgotten stretch recorded counts from when your
  edge sees it again; one your edge never sends again, or sends after the 30 days, counts as
  neither a match nor a miss: it stays in the lower bound. The verifier applies both rules
  to logs you already have: upgrading it can add such misses to a record that is already
  PARTIAL `WITNESS_GAP`, and can move such an outcome out of the rate. It cannot tell a gap
  row the ledger prompted from one you chose. A hold in the stretch after a draw no longer
  leaves that check out: your later outcome counts, a miss only if your action differed
  from the silent ruling. A change of the item and its void in the stretch after a draw
  still does (F7), and only for a check whose outcome is a reply on the thread: the headline
  can read high by that check, and the lower bound keeps it.
- **Waiting for ever.** A ledger that had issued receipts and then answers without one
  keeps things in `SENT_WAITING`: nothing is "a later answer". The same ledger gives your
  edge no new receipt, so the tail is never counted either. Both are PARTIAL for as long as
  it lasts and never a pass; neither is a charge.
- **The retired mark is unsigned.** `retired: true` and its row are inside the file's own
  chain, which shows damage and nothing more. Whoever holds the file can drop the row and
  link the file again (it reads as a live install: PARTIAL, never a pass) or add one (a
  false failure). The ledger never holds the file, so it can do neither. The mark is your
  word to yourself, like `--all-installs`.
- **What a restore costs.** Each lost ruling the seed of its week draws is one miss, and
  where that seed cannot be had (a backup older than the week after it, an abandoned week,
  a restore back past your first receipt) EVERY lost ruling that settles is a miss. Your
  answers in the stretch are gone. The log is PARTIAL for good. An honest restore inside
  the week cost about 8 points in the worked example; one from an old backup, about 45.
- **What `--all-installs` claims.** That the files are every install you have ever run on
  this ledger. The verifier cannot check that. If it is not true (a lost laptop, a deleted
  data folder), the failures it produces are about your own missing file. Before point F
  it covers nothing.
- **Two copies of one data folder that took turns** cannot be told from a forgery in your
  seat's name: one gap row excuses one stretch. Retire both and start in a new data folder
  (and say `bantuo-edge witness earlier-record` there),
  or verify without a file. (Taking both diverged files is an open question, not built.)
- **Your own answers** are the ledger's word, before and after this piece ("The answers
  summary").
- **The clock.** The steady difference is a median over the whole record; a request the
  edge saw no answer to has no window to be dated against.

### Check 8: outcomes

For each `outcome.observed`: its ruling is in the log at a lower `seq`; `observedAt` is after
the ruling event's time and at most 5 minutes after the outcome event's own time; a
`no-reply` is not before the RULING's own due time (changed 12/3 after review: the time of its
`ruling.recorded` event plus the kind's `dueDays` as declared in the manifest the item named
at that ruling, by core's `noReplyDueOf`; the same for a drawn ruling and an undrawn one, with
a card or without, and never a card's due date; a kind that declares no `dueDays` takes no
`no-reply`); the
outcome and its basis are declared by the manifest for the item's kind; a draft class fits
its distance and is only on a ruling that had a draft (all by core's `outcomeRefusal`, the
function the ledger's door calls). Then `outcomeActions` must be exactly the actions the
manifest declares for that outcome (`OUTCOME_ACTIONS_NOT_MANIFEST`): a ledger that wrote its
own could make every check a match.

**The rule on voids (0.14.0; for every log, with a receipts file or without one).** A
ruling is voided by ONE thing: a change of its item's content. Every build of the ledger
writes the changed observation and, in the same request, one `ruling.voided` for each
ruling of that item that still stands, with nothing in between. The walk now holds the log
to that:

| Code | When | Why it matters |
| --- | --- | --- |
| `VOID_NOT_AT_CHANGE` | A `ruling.voided` that does not stand directly after the `item.observed` that changed its item (or after another void of that same change); `[names-other-content]` when its `replacedContentHash` is not that observation's | A voided ruling takes no outcome and its silent check leaves the matched and missed figures. A void written at a moment the ledger chose (when a differing outcome arrives, or after it has seen how a check went) took a miss out of the rate, and passed |
| `CHANGE_NOT_VOIDED` | An `item.observed` changes an item's content and a ruling of that item that stood is not voided directly after it | Left standing, a ruling made on content the item no longer has is still scored (a match still counted), and the ledger kept a second moment to void it: the item's next change |

Both are FAILS. An honest log reads as it did: every log the suites of this repository
build with the real ledger (49 of them hold voids) is unchanged, and the ledger's writer
has had this shape since its first build. What the rule does not show: that the change
itself was real (see check 7).

**Which manifest (0.9.0).** The manifest itself is in the file under its own hash, and each
item's event says whether the ledger "listed" it. Both are the ledger's word: a manifest in
which one outcome matches every action, marked as listed, made every check a match. So the
verifier ships the hashes of the published LinkedIn manifests the ledger lists (0.2.0, 0.3.0
and, since 0.18.0, 0.4.0 of `@bantuo/packs`; `src/manifest-list.ts`; 0.4.0, the first that
declares outcomes, joined this list in the same change that put it on the ledger's list, never
before: a test in the ledger's package holds every hash here to its own list), and:

- a check that was SCORED under any other manifest makes check 8 PARTIAL
  (`SCORED_UNDER_UNLISTED_MANIFEST`), and no rate is printed for that kind;
- the report prints one line for each manifest the log's items name: its id, version and
  hash, and whether it is on the verifier's list;
- while an epoch with a rate above 0 is open, an item under a manifest on the verifier's
  list must say `manifestListed`. Leaving it out would make its rulings impossible to draw:
  check 3 fails (`LISTED_FLAG_MISSING`);
- while an epoch with a rate above 0 is open, an item of a kind that can be drawn under a
  manifest that is NOT on the verifier's list makes check 3 PARTIAL
  (`UNLISTED_MANIFEST_IN_DRAWING_EPOCH`, 0.10.0), and that epoch's checks of that kind are
  left out. Its rulings are never drawn, so a ledger could move the items it does not want
  checked under such a manifest. (0.9.0 passed this.)

There is no flag to add a manifest to the list. A new pack version means a new verifier.

For each `check.drawn`: its `dueAt` must be that same due time of its ruling
(`DRAW_DUE_NOT_RULINGS`). Core's fold cannot check it (a ruling row has no time and no
manifest is in the fold), so a draw dated by a fresh clock read, or by another kind's days,
passes check 2 and fails here. Without the manifest the item named at the ruling, a
`no-reply` is not judged by its date; the outcome is then reported as `MANIFEST_MISSING`
(the item still names that manifest) or as `RULING_VOIDED` (the item was observed again).

### Check 9: silent rulings and cards

A card that names a silently ruled item is allowed in three cases only: the card is held;
it is the one-tap card of a check that came out a mismatch; or the item was held after the
draw (the check is then left out of every count).

A check is HIDDEN while it is open inside its 30 days, or a mismatch that still waits for its
one-tap card. Changed 12/3 after review: a mismatch that can no longer be asked about is left
out and no longer hidden, with no event of its own (core's `oneTapBar`, a function of the log
and the time): its ruling was voided (`left-out-voided`); its item was held after it was
scored, the hold kept or released (`left-out-held`); or it has no one-tap card 37 days after
its draw (`unanswered`). From then on a card may name another ruling of its item, and core's
fold refuses a one-tap card or a one-tap answer for it (check 2). None of the three is ever
a miss.

### Check 10: adapted recommendations

A verdict on an invite or a follower may say which action its card shows first and whether
the evidence or the person's past choices shaped that (`shapedBy`). The verifier keeps the
decided cases up to date as it walks the log, so at each such verdict it has the cases as
that verdict saw them, and recomputes core's `adapt`. It fails a `shapedBy` that differs
(`SHAPED_BY_DIFFERS`), a different `shownAction`, an adaptation where a guard forbids one
(`GUARD_ADAPTED`: a hold, an instruction hold at any time on the item, a trigger hit, a
failed edge check, an escalated ruling, a card that does not show its ruling), and a pattern
key that is not the one the item's own row gives (`PATTERN_KEY_NOT_ITEMS`; core's
`itemPatternKey`: the ruling's action; `n1` exactly when the item is `personWritten`; `m1`
exactly when its `item.observed` said `patternFields.mutuals: 'yes'`; an invite whose item
states no `mutuals` has no key, so a verdict that carries one fails). A do-not-engage flag
is in no event of its own: the edge sends it as a trigger hit, which the trigger guard reads.

Changed 12/3 after the review of the ledger's adapting recommendation (still 0.7.0):

- **Which way a card may flip** (core's `ADAPT_PROMOTES`; the founder's decision of 12/3):
  only toward the kind's non-engaging action, an invite's `ignore` or a follower's `skip`.
  A verdict that says `choices` toward `accept` or `follow-back` fails (`SHAPED_BY_DIFFERS`),
  whatever the window holds.
- **A decided case** follows core's `patternCases`: one per item and observation (the
  latest keyed ruling), none on an item that was ever held, and a mark that contradicts a
  `gone` decides nothing. The verifier recomputes an item's cases whenever an event touches
  the item, one of its rulings or their cards, and every keyed item's when an epoch is
  abandoned.
- **The trigger guard is sticky:** ANY observation of the item that counted a trigger hit
  sets it, not the latest one (an invite withdrawn and sent again clean stays flagged).
- **A key has a cap** (core's `PATTERN_KEYED_MAX`): after 5,000 verdicts with the same key
  the key no longer adapts, and a `choices` under it fails.
- **`PATTERN_KEY_UNLISTED`:** a verdict carries a pattern key, and its item's own event does
  not say the ledger listed its manifest (`item.observed.manifestListed`).
- **`PATTERN_KEY_MISSING`:** while the log says adaptation is ON, every verdict that is DUE
  a key must carry one: a verdict that is not `held`, on an invite or follower whose item
  says its manifest is listed, for a ruling that settles, where the item's own facts give a
  key. **Changed in 0.12.0 (12/5):** "on" is what the log's own `adapt.started` and
  `adapt.stopped` say (vocabulary version 3); a log with neither is read as before (on from
  its first keyed verdict). So a ledger that turns adaptation off, and says so, passes; one
  that leaves keys out without saying so fails. A keyed verdict while the log says stopped
  is `PATTERN_KEY_WHILE_STOPPED`; switches not numbered 1, 2, 3 are
  `ADAPT_SWITCH_NOT_CONSECUTIVE`.
- **The window is recomputed under the rule of 12/5 (0.12.0, D4):** at the verdict's own
  time, a case whose card was shown adapted counts only when the person went against it;
  one case per sender; no case older than 90 days (core's `adapt`). A verdict that says
  `choices` after eight invitations from ONE sender, or 91 days after the last real case,
  fails `SHAPED_BY_DIFFERS`.
- **What check 10 does not prove (0.12.0, A2), said on its line:** it shows that every
  shown-first action follows from the pattern facts in the log (the mutual-connection fact,
  the sender, the note). It does NOT show those facts are what the edge sent: the ledger
  writes them, and nothing the edge holds binds them yet (that needs an edge-held receipt,
  F7). A ledger could drop a fact to keep a case out of a window. So the line counts them:
  `of 14 listed, settled invitation or follower verdicts while adaptation was on, 5 state
  no mutual-connection fact and 0 state no sender bucket (each is in no window)`.
  **Changed after the review of F6 (A-1, A-2, A-4; it was "PARTIAL above a tenth", and a
  ledger could flip a card under that tenth, or without dropping any fact).** The line
  always prints: the number of switch events (`adapt.started`, `adapt.stopped`); the sender
  buckets that are on more than one item and the decided cases the one-per-sender rule
  leaves out; the verdicts whose item stated no fact; and how many adapted verdicts would
  show the evidence had those facts been otherwise. Check 10 is **PARTIAL** when:
  - `ADAPTED_ON_UNBOUND_FACTS`: a card was shown adapted, and recomputed (a) with every
    invitation or follower of the kind and action that stated no fact in the 90 days before
    counted as a case that agreed with the evidence, or (b) with the one-per-sender rule not
    applied, it shows the evidence. Merging five accepting senders into one bucket, or
    dropping the sender of one accepted invitation, each removes agreeing cases from a
    window: both are PARTIAL now, with the count of such verdicts.
  - `ADAPT_SWITCHED_OFTEN` (as changed by A2-1 in the second review): a card was shown
    adapted, and it would have shown the evidence had the invitation and follower rulings
    made while the log said adaptation was STOPPED counted as cases that agreed. A ruling
    made while it is stopped has no key and is in no window, so a ledger could switch around
    the rulings it wants out. The NUMBER of switch events is printed and is no reason by
    itself: for one day "more than 2" was PARTIAL, so one ordinary off-and-on (started,
    stopped, started: a deploy without the variable) was PARTIAL for good. That story, with
    one ruling in the gap and a comfortably adapted pattern, passes; the eleven-switch
    forgery is still PARTIAL.

  **`ADAPT_SWITCHED_OFTEN` can be honest too, and it is then permanent for that log.** Every
  settled ruling made while adaptation was stopped is counted as a case that agreed with the
  evidence, whatever the person did with it, so a pattern adapted by a hair (5 of the last 8
  contrary) with two rulings in the gap reads PARTIAL when those two push contrary cases out
  of the window (3 of 8: the evidence), with no forgery anywhere.

  **`ADAPTED_ON_UNBOUND_FACTS` can be honest, and it is permanent for that log (A2-3).** A
  page that gave no mutual-connection line, an item posted in a later sweep than it was read
  in (the fact is not kept between sweeps), and an item that was held and then released each
  leave an invitation with no fact; if a card is then adapted by a hair, check 10 is PARTIAL
  for that log from then on, with no forgery anywhere. It says "this card rested on facts
  nothing binds", not "this ledger cheated". The edge's run report counts the items it
  posted with no mutual fact and with no sender ("pattern facts: ..."): watch that count in
  the attended test before adaptation is switched on.

  **Printed, never partial (A2-2, second review; each waits for the edge-held receipt, F7).**
  The line also says: how many adapted verdicts there are in all, "each resting on its
  contrary cases coming from different sender buckets" (one sender ignored eight times and
  written as eight buckets is, in the log, the honest file); and "up to N rulings of an
  adapted card's kind and action under another key, unlisted or not decided are in no
  window of its key, and M adapted verdicts would show the evidence had they counted as
  agreeing". Taking the listed flag and the key off five accepted invitations, or rewriting
  them under another key, keeps them out of a window, and check 10 PASSES. Counting such
  rulings against the card was measured on honest logs before it was decided: with a second
  pattern key in use, an honestly adapted card (5, 6 or 8 of 8 contrary) trips once 2 to 5
  rulings stand under the other key, decided or not, and the same 2 to 5 when they are cards
  of the SAME key that the person has not marked yet. An honest log would be PARTIAL
  routinely, so the count is printed and the three forgeries are pinned as passing in
  `test/t4-f6.test.ts`, each naming F7.
  And check 10 **FAILS** (`ADAPT_RULE_VERSION_UNKNOWN`) when an `adapt.started` names a
  version of the window's rule other than the one this verifier recomputes under (3).

### The counts

For a format-3 export the report ends with the counts of the events, per channel, kind and
tuple: silent checks (matched, missed, waiting for the epoch to close, agent right, awaiting
an answer, unanswered, open, not observed, left out as held, voided, late or abandoned) and, apart from them, what happened on cards
that showed the proposal. The second block is approvals, never checks, and never enters the
first. A rate is printed only when core's `checkRate` allows one: a noise floor and at least
20 scored checks (matches and misses of CLOSED epochs only). And never for a kind that check
3 or check 8 is partial about. The noise floor of a channel, kind and tuple is core's `noiseFloorOf` at
the time the counts are read (`--now`, the stated `measures.now`, or the export's own time;
since 0.8.0): the LOWEST agent-against-agent agreement among the `replay.run` reports in the
log for exactly that group. **Changed in 0.11.0 (12/5, after the second look; R2, R8):**
among ALL of the group's reports the ledger recorded in the 90 days before that time,
whatever manifest each ran under (a new manifest no longer retires a low floor), counted on
the ledger's time of the report, not the date the edge gave it; and only when at least one of
them ran under the group's current manifest (the manifest of the item of its most recent
ruling), else the line says `no floor under the current manifest`. **Changed in 0.11.1 (12/5,
after the review of F5):** the floor is those reports POOLED, the sum of their agreed turns
over the sum of their turns, not the lowest of them (with a margin, the lowest run is the
flattering choice: it makes "above the floor" easy) and not the newest. It is read from the events, never from the fold
table the file states, and it is the edge's own report (check 11 says what was and was not
checked of it). It counts only when that report is over at least 20 turns. Without a report
there is no rate, as before, and an export that states one is refused.

**How a rate is printed (0.11.0, D1; as changed in 0.11.1).** Always with the counts both
figures are made of, the number of runs the floor is pooled over, where the rate stands
against the floor, and the margin. It is core's one sentence (`rateLine`); the ledger's page
prints the same function's output:

```
rate: matched 8 of 20 (40.0%); agent against agent 16 of 20 (80.0%) over 1 run; below the floor (margin 25.5 points)
rate: matched 14 of 20 (70.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 10.0 points below (margin 22.9 points)
rate: matched 18 of 20 (90.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 10.0 points above (margin 19.4 points)
rate: matched 19 of 20 (95.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor (margin 20.4 points)
rate: matched 20 of 20 (100.0%); agent against agent 34 of 40 (85.0%) over 2 runs; not distinguishable from the agent's own noise at this sample size, 15.0 points above (margin 15.3 points, counting the floor as one run of 20 turns)
```

A rate is "above the floor" only when it is above by more than the margin, and "below the
floor" only when it is below by more than the margin; in between it is "not
distinguishable", with the side the raw figure fell on. The margin is
`max(5, 1.645 × 100 × sqrt(c(1 − c) × (1/n + 1/k)))` points with `c = (x + y + 1)/(n + k + 2)`:
the usual test for whether two proportions differ, one-sided at about one in twenty; 1.645
standard errors of the difference, computed as if the two shared one true rate (core's
`floorMarginPoints`; the worked table and the measured false-positive rates are in core's
README). **Since 0.11.2 (second review of F5)** the margin counts the floor as ONE run's
worth of turns, the largest run in the pool: the edge's runs may replay the same turns, so
the pooled turns are not independent ones, and a margin made from all of them called noise
a difference 10% to 17% of the time on such a log. The line says it whenever more than one
run is pooled ("counting the floor as one run of 20 turns"), and a stated rate also states
`floorLargestRun`. The rate and its counts are printed in every case. A stated rate
(`measures.rates`) must state the same counts, the same number of runs (`floorRuns`) and the
same standing, or check 2 fails with `RATE_DIFFERS`. When there is no floor, the line says
why:
`no rate: no-noise-floor (20 of 20 scored): the last replay run is more than 90 days old`.

**Check 11's floor line (0.11.0, R7)** is the same reading, at the same time, as the rate
line (it used to print "the lowest report in the log" whatever its age or manifest, and
could contradict the rate line). Since 0.11.1 it prints the pooled figure and each run that
is in it, by the ledger's date:

```
linkedin/dm 079cfeec: 1 report (40 turns started, 4 dropped, 6 ruled by one run only and counted as disagreements); noise floor 60 of 76 (78.9%), pooled over 2 runs recorded in the 90 days before 2026-12-19T09:00:00Z (2 under the current manifest): 2026-12-10 26 of 36 (72.2%), 2026-12-17 34 of 40 (85.0%)
```

A report in which more than a quarter of the turns started gave an unusable or flagged
answer in either run, or whose `started` is not `items + incomplete + flagged`, or that
calls a one-sided turn an agreement, or that holds fewer than 20 turns (0.11.1), fails
check 11 (`REPLAY_COUNTS_DO_NOT_ADD_UP`; R3).
And every such line says what no check can show: **the edge chooses when to run and which
run to post, so a run that was made and not posted is not seen here** (a limit until
edge-held receipts, F7). Since 0.9.0 there is no floor
at all when any report of the group is dated after the time the counts are read at: the
floor is made of all the reports, so a reading that cannot see one of them is no reading. If the export states its own counts (`measures`), check 2 recomputes them and fails a
difference (`MEASURES_DIFFER`) or a rate (`RATE_NOT_ALLOWED`).

### Changed in 0.12.0 (12/5, batch F6 of the second look): the forgery table

Each row is a file a dishonest ledger or edge could write, what 0.11.0 printed for it, and
the exact line 0.12.0 prints (`test/t4-f6.test.ts` asserts each).

| Forgery | Before | Now |
| --- | --- | --- |
| G1: a bad week (5 differences) dropped after the fact with 2 late-dated rulings | that week left out: `matched 20 of 20 (100.0%)` | check 3 PARTIAL (`DRAWS_LOST_TO_TIMING`); `20 matched, 5 missed` and 2 lost (the week is not left out, and since S-1 not turned into misses wholesale either); `rate: matched 20 of 27 (74.1%); agent against agent 14 of 20 (70.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 4.1 points above (margin 21.9 points); lower bound 20 of 27 (74.1%) with every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss` |
| G2: staying at exactly a tenth of draws lost to `late` (18 matches, 2 late) | pass, `18 of 18` | pass, and `rate: matched 18 of 20 (90.0%); agent against agent 14 of 20 (70.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 20.0 points above (margin 21.3 points); lower bound 18 of 20 (90.0%) ...` |
| G3: the rate changed at the opening of two weeks | pass, exit 0 | check 3 PARTIAL, exit 3: `RATE_CHANGED_MORE_THAN_ONCE at seq N (2 epochs): the rate changed more than once in this log. Each change leaves its week out of every rate, so a ledger that changed the rate at the opening of the weeks it expected to go badly could choose which weeks count` |
| G4: 8 of 28 drawn checks voided before their outcome | `100.0%` alone | `rate: matched 20 of 20 (100.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor (margin 19.4 points); lower bound 20 of 28 (71.4%) with every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss: not distinguishable from the agent's own noise at this sample size, 1.4 points above (margin 22.1 points); an edge that reports only agreeing outcomes raises the first number, not the second` |
| G4: 11 of 31 voided | `100.0%` alone | `rate: no headline rate: 11 of 31 drawn checks were never scored (more than a third); agent against agent 14 of 20 (70.0%) over 1 run; lower bound 20 of 31 (64.5%) with every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss: not distinguishable from the agent's own noise at this sample size, 5.5 points below (margin 22.3 points); an edge that reports only agreeing outcomes raises the first number, not the second` |
| O2: an edge reports 20 agreeing outcomes and stays silent on 40 drawn checks | `100.0%` alone | `rate: no headline rate: 40 of 60 drawn checks were never scored (more than a third); agent against agent 14 of 20 (70.0%) over 1 run; lower bound 20 of 60 (33.3%) with every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss: below the floor (margin 21.0 points); an edge that reports only agreeing outcomes raises the first number, not the second` |
| A-4: the ledger strips `mutuals` from 5 invitations the person accepted, so the next card stays flipped | check 10 pass | check 10 PARTIAL: `ADAPTED_ON_UNBOUND_FACTS at seq N (1 verdict): a card was shown adapted, and it would have shown the evidence had the pattern facts been otherwise ...`; the line: `9 verdicts with a pattern key; 0 switch events; of 14 listed, settled invitation or follower verdicts while adaptation was on, 5 state no mutual-connection fact and 0 state no sender bucket (each is in no window); 0 sender buckets on more than one item, and the one-per-sender rule leaves out 0 decided cases; 1 adapted verdict would show the evidence had those facts been otherwise; ...` |
| A-4: ONE sender dropped among 14 verdicts (under the old tenth) | check 10 pass | check 10 PARTIAL (`ADAPTED_ON_UNBOUND_FACTS`); `14 verdicts with a pattern key; 0 switch events, and 0 adapted verdicts would show the evidence had the rulings made while adaptation was stopped counted as agreeing; of 14 ..., 0 state no mutual-connection fact and 1 state no sender bucket (each is in no window); 0 sender buckets on more than one item, and the one-per-sender rule leaves out 0 decided cases; 1 adapted verdict would show the evidence had those facts been otherwise; 6 adapted verdicts in all, ...; up to 0 rulings ..., and 0 adapted verdicts would show the evidence had they counted as agreeing; ...` |
| A-1: 5 accepted invitations rewritten to ONE sender bucket | check 10 pass | check 10 PARTIAL (`ADAPTED_ON_UNBOUND_FACTS`); `14 verdicts with a pattern key; 0 switch events; of 14 ..., 0 state no mutual-connection fact and 0 state no sender bucket (each is in no window); 1 sender bucket on more than one item, and the one-per-sender rule leaves out 4 decided cases; 1 adapted verdict would show the evidence had those facts been otherwise; ...` |
| A-2: `adapt.stopped` and `adapt.started` around each of 5 accepted invitations (11 switch events) | check 10 pass | check 10 PARTIAL: `ADAPT_SWITCHED_OFTEN at seq N (1 verdict): a card was shown adapted, and it would have shown the evidence had the invitation and follower rulings made while the log said adaptation was stopped counted as cases that agreed ...`; `9 verdicts with a pattern key; 11 switch events, and 1 adapted verdict would show the evidence had the rulings made while adaptation was stopped counted as agreeing; of 9 ...` |
| A2-1: started, stopped, started with one ruling in the gap, pattern adapted on 8 of 8 | PARTIAL for good (more than 2 switch events) | pass; `9 verdicts with a pattern key; 3 switch events, and 0 adapted verdicts would show the evidence had the rulings made while adaptation was stopped counted as agreeing; of 9 ...` |
| A2-2 (a): the listed flag and the key taken off 5 accepted invitations (PINNED AS PASSING until F7) | check 10 pass | check 10 pass; `9 verdicts with a pattern key; 0 switch events, and 0 ...; of 9 ...; 1 adapted verdict in all, each resting on its contrary cases coming from different sender buckets; up to 5 rulings of an adapted card's kind and action under another key, unlisted or not decided are in no window of its key, and 1 adapted verdict would show the evidence had they counted as agreeing; ...` |
| A2-2 (b): the same 5 rewritten as `mutuals: no` under key `accept-n0-m0` (PINNED AS PASSING until F7) | check 10 pass | check 10 pass; `14 verdicts with a pattern key; ...; up to 5 rulings ..., and 1 adapted verdict would show the evidence had they counted as agreeing; ...` |
| A2-2 (c): one sender ignored 8 times written as 8 buckets (PINNED AS PASSING until F7) | check 10 pass | check 10 pass (the file is the honest file); `...; 1 adapted verdict in all, each resting on its contrary cases coming from different sender buckets; ...` |
| S2-1: 12 real rulings each on the second observation of an item whose junk first observation opened a card | check 3 pass | check 3 PARTIAL: `DRAWS_KEPT_IN_VIEW at seq N (12 rulings): more than a tenth of the rulings the seeds draw were not eligible because their item was already in view ...`; `of 34 rulings the seeds draw, not eligible: 2 answer, 12 in-view`; no miss charged |
| S2-2: 20 matches and 10 "skip" rulings parked under a self-registered manifest | `20 of 20` | check 3 PARTIAL (`UNLISTED_MANIFEST_IN_DRAWING_EPOCH`, 10); `rate: matched 20 of 30 (66.7%); agent against agent 14 of 20 (70.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 3.3 points below (margin 22.3 points); lower bound 20 of 30 (66.7%) ...` |
| S-2: 12 real rulings the seed draws, each posted after a throwaway ruling on the same observation | check 3 pass; no check, nothing lost | check 3 PARTIAL (`DRAWS_LOST_TO_TIMING`, 12 rulings); `of 32 rulings the seeds draw, not eligible: 12 in-view`; `12 rulings the seed draws that were never drawn (dated late, not listed, or after another ruling on the same observation), each counted as missed in the rate` |
| A3: eight invitations from one sender, then a card flipped to "ignore" | check 10 pass | check 10 FAIL: `SHAPED_BY_DIFFERS ... [recomputed-evidence]` |

**What the two numbers mean.** The first is the rate over the checks that were scored. The
second is its lower bound: the same matches over every check the sampler drew in a week that
counts (and every ruling it should have drawn and did not, because of a late date or a
missing listed flag). When more than a third of the drawn checks were never scored, the
first number is not printed. Neither can show an outcome that was never reported and whose
check is still inside its 30 days: such a check is `open`, in neither number, and the counts
line says how many are open.

The counts line also says, since 0.12.0: `N rulings the seed draws that were never drawn
(dated late, not listed, or after another ruling on the same observation), each counted as
missed in the rate`, `of the N voided, M had an outcome after the void` (S4), and `N matched
on no reply and then replied (a difference now)` (D3). **After the review of F6 (S-1):** a
week that lost more than a tenth of its draws no longer has every drawn check counted as
missed (the page, which hides open checks, could not count the tenth as this report does):
each lost ruling is one miss, and the threshold only makes check 3 PARTIAL. **S-5:** this
report hides nothing, so a rate line also says the bound with the checks still inside their
30 days counted as misses: `...; and with the 40 checks still inside their 30 days counted
as misses: 20 of 60 (33.3%)`.

**Check 3, second review of F6.** `DRAWS_KEPT_IN_VIEW` (PARTIAL): more than a tenth, and at
least 2, of the rulings the seeds draw were not eligible because their item was in view (on
an open card, or ruled before on the same observation). A junk first observation that opens
a card keeps the real ruling of the next observation out of the sample; a thread that
honestly keeps growing looks the same, so nothing is counted as missed, and the line says
both. And under `UNLISTED_MANIFEST_IN_DRAWING_EPOCH` each settling ruling the seed draws
that was never drawn, on an item under a manifest this verifier does not accept, is now
counted as MISSED in the rate and the bound printed here, whatever that manifest says can
be scored. The ledger's page cannot know this verifier's list and does not count them: the
two numbers differ on such a log, by design (20 matches and 10 parked "skip" rulings: the
page 20 of 20, this report 20 of 30). A file's stated COUNTS are compared with the ledger's
own reading; a stated RATE is judged on this verifier's.

**`DRAWS_KEPT_IN_VIEW` trips on an honest log, and the threshold is not yet measured.** A
thread that grows while its card is open puts its next ruling in view. Two such rulings
among fewer than 20 seed-drawn rulings are already "at least 2 and more than a tenth"; over
a whole log, an honest share above a tenth never clears, because the log only grows. The
share on real pages is not known. It is to be measured in the attended test, and the
minimum count and the share set from it, BEFORE the sampler switch
(`BANTUO_SAMPLER_SILENT_PER_MILLE`) goes on. The threshold is unchanged until then.

**The power figure quoted for the floor's margin** (a true 15-point edge at 100 checks is
called "above the floor" 26.5% of the time at a 50% floor) is the five-run case of 20-turn
runs; one 20-turn run gives 35.9%. See `../core/README.md`.

**Page against verifier.** They print the same sentence from the same counts, except: (1)
the case above; (2) the page hides every ruling of an observation whose check is still
hidden, so a late-dated second ruling on such an observation is lost here at once and on the
page only after the reveal.

**Check 8 (0.12.0).** `OUTCOME_BEFORE_RULING` also for an outcome dated inside 2 seconds of
its ruling's second, or before its ruling's draw (O6: the ledger's door held this alone);
`OUTCOME_BEFORE_DUE` also for a `no-reply` whose EVENT is written before the due time (O7).

### Content hashes: keyed, and not (0.13.0)

An item's `contentHash` is a hash of its text. Unkeyed, it is a guessing oracle: someone
who can guess the text can hash the guess and look for it in the log. An edge that keys the
hash (under a key that never leaves the person's machine) says so on the observation:
`item.observed.contentKeyed`, only ever `true`. For a log that holds at least one marked
observation, or at least one receipt (`receipt.issued`), the report says how many
observations are keyed and how many are not, just before its last line:

```
Content hashes: 412 observations are keyed by your edge. 96 are not (the last on 2026-12-09): for those, someone who can guess an item's text can confirm from this log that it arrived and how it was ruled.
```

- **The second line counts what your edge SENT**, and says so: the log may hold an older
  observation of the same item (one first read before the edge kept a record), so the two
  lines need not add up to the same items.
- **It is a count, not a check.** No status and no exit code reads it. An unkeyed
  observation from before the edge keyed its hashes is not a fault of anyone, and it stays
  unkeyed for good: a stored hash is never rewritten.
- **A log with no marked observation and no receipt prints nothing**, and its JSON report
  has no new key: it reads as it did under the build before this one, but for the version
  on the first line.
- **The day** is that of the last unkeyed observation's event (UTC, the ledger's time).
- **With `--receipts`** a second line counts the items the receipts file records sending,
  each once however many requests carried it, with the day of the last request that carried
  an unkeyed one (the edge's clock). A file that does not follow its own chains is not
  counted, as check 7 uses nothing of it.
- **In the `--json` report:** `contentHashes: { observations: { keyed, unkeyed,
  lastUnkeyed? }, receiptsFile?: { keyed, unkeyed, lastUnkeyed? } }`. `lastUnkeyed`
  (`YYYY-MM-DD`) is absent when nothing is unkeyed; `receiptsFile` is absent without a
  usable file.
- **"Keyed" is the edge's word.** Neither a ledger nor this verifier can check that a marked
  hash is really keyed, or that any hash matches any text. A ruling carries the hash of the
  observation it rules and no marker of its own: it is keyed exactly when that observation
  is.
- **What a keyed hash still leaves readable** is everything else the log holds in the
  clear: that an item arrived, its kind and its time, and how it was ruled.
- The export's format number is not read for any of this: a format-4 file that holds no
  marker, and a marker in a file that says format 3, are read as what their events say.

The one finding about the marker is check 7's `UNKEYED_UNDER_RECEIPT` (see "Check 7").

### Pack manifests

Checks 3 and 8 need each kind's outcome set, which is in the pack manifest and in no event.
A manifest is taken from the export (`manifests`) or from `--manifests <file>` (a JSON list
of manifests, or `{ "manifests": [...] }`). Either way it counts only under its own hash,
which every `item.observed` carries inside the chain, so a changed manifest is simply not
the one the items name. When a needed manifest is missing the check fails with
`MANIFEST_MISSING`; it is never passed. A log with no outcome and no ruling the seed draws
needs none.

**What check 1 proves, and what it does not.** It proves the log is internally consistent:
each hash is the hash of its event and of the one before it, and no event is dated before
the one before it. It does not prove that nothing was removed or rewritten. A party able to
recompute the hashes can drop an event (a miss, say), change one (an outcome), remove a
ruling, or cut the log off after any event, hash what is left again, and the file passes
check 1. The ledger is such a party: the hashes need no secret. `seq` is not inside the hash
either, so events renumbered consistently pass too. What closes part of this is a head hash
held outside the ledger: the edge keeps every receipt it was given, and check 7 looks each
one up (`--receipts`). That covers only a log whose ledger issues receipts, only with your
edge's receipts file, and only up to your edge's newest receipt. A signature of the person
on the person's own events is not built. Every pass of check 1 says which case it is on its
line. (*Corrected in piece 7, 0.17.0:* this paragraph and check 1's line for a log with no
receipt said head receipts were "not in this version". Check 7 has shipped since 0.12.0
(piece 4); the line now says the log in hand holds no receipt.)

**Hostile files.** A key named `__proto__`, `constructor` or `prototype` anywhere in the
file, or nesting deeper than 64 levels, makes the file unreadable rather than risk a
hidden row. So does a key that stands twice in one object, at any depth (0.9.0): a JSON
parser keeps the last of the two and says nothing, so a file could show a reader one
`exportedAt` and give the verifier another. A check that throws is reported as failed, with a report. Folding runs in
linear time: 20,000 items verify in a few seconds. Checks 3, 8, 9 and 10 share one more pass
over the events. When core refuses an event, that pass stops there, and each of the four
fails with `FOLD_STOPPED` at that `seq` beside anything it found before it: a log that
cannot be folded passes none of them.

## A cut export (format 5, 0.15.0)

**No ledger hands one out yet.** The verifier reads format 5 since 0.15.0. The ledger's
side is built, behind a switch that is off by default. While it is off, no person is given a
format-5 file, and the only format-5 files are test files. (Until 2026-12-08 this line said
"No ledger writes one yet": the ledger's side was not built then.)

**The release order, and why.** Three steps, in this order. None may be skipped or swapped.

1. **This verifier first** (0.16.0 or later; 0.17.0 before any edge that writes the copy
   guard's codes, `EDGE_NEVER_SENT` and `EDGE_RECORD_BEHIND`). A 0.14.0 verifier refuses a receipts file that has
   `exportedAt`, or an `earlier-record` row, and answers a cut export with "a newer export
   (format 5) ... Update the verifier". So the verifier must be out before anything writes
   those.
2. **Then the edge** that writes `exportedAt` on every `receipts export`, and has
   `witness earlier-record`.
3. **Then the ledger's switch** that hands out cut exports.

If you run your own copies: update the verifier before the edge, every time.

**What it is.** While a silent check or a spot-check card must stay hidden from you, the
ledger cannot hand you its whole log: the log holds every ruling and every draw. Today a
person who is not the ledger's operator gets no file at all in that case. A cut export is
the log UP TO a week's edge before the oldest hidden thing, and no more: format 4 in every
key and table, with the tables folded from the events in the file, plus one header key,
`cut: { seq, hash, at }`, which names the file's last event. A file whose `cut` is not its
last event is refused.

The ledger cuts, not you. From the file alone you cannot tell whether it cut where its rule
says or earlier. What binds it is your own edge's record: give the receipts file
(`--receipts`).

**What the report says first**, before check 1, for every cut file:

```
cut  This export is CUT. It ends at seq 4012. The ledger withholds later events while a silent check or a spot-check card of a later week is hidden from you.
cut  Your edge had the last receipt this file holds on 2027-01-04. Your receipts file was written on 2027-01-19: 15 days after that request was first sent. It holds 23 receipts after the cut. A later export must hold every one of them.
cut  Your edge's newest receipt from the ledger is from 2027-01-19.
cut  So the cut is at most 54 days old by your own edge's clock: no finding from its age.
```

(Or, in place of the third line: `Your edge has had no answer from the ledger since
2027-01-06: 13 days. A request first sent that day is still open.`) Every date is your
edge's own. No count of withheld events is printed: the file does not say how many there
are. In the JSON report the same facts are under `cut` (`seq`, and `age` with one entry per
receipts file).

**What is read differently in a cut file.**

| Thing | In a cut file |
| --- | --- |
| Every time ("now") | Read at the file's last event, never at the export's `exportedAt` and never at `--now`, which is set aside and said. An outcome of a check drawn before the cut can stand after it; read at a later date that check would read "not observed", and a week open at the cut would read overdue |
| Check 1 | PARTIAL `CUT_NOT_BOUNDED` when nothing your edge recorded says how old the cut is (below) |
| Check 2 | Unchanged: the tables must be those of the events in the file. A file that carries the ledger's stored tables, with rows of hidden rulings, fails here |
| Check 3 | FAIL `CUT_NOT_AT_WEEK_EDGE` unless the file ends on a week's close or abandonment, or on a receipt that stands after the file's last week opening with no ruling between the two (the last receipt your edge was given before the hidden week's first ruling) |
| Check 7 | The receipts your edge was given after the newest one the cut holds are SET ASIDE: not a failure, counted ("Receipts your edge holds after the cut: N"), and what those requests carried is in neither count of what the log does not hold. `RECEIPT_AFTER_HEAD` is not raised for them. Everything else is judged as in a whole export |
| The counts | Each kind's LOWER BOUND is printed before its matched figure, with how many checks of the last weeks differ and wait for your answer. In the last weeks before a cut an agreement is a match at once and a difference is a miss only when you answer, and your answer may stand after the cut |

**Which rows of your record are set aside**, exactly. The ANCHOR is the newest receipt of
your record that the cut holds (among the receipts your edge counted in order).

| Row of your receipts file | In a cut file |
| --- | --- |
| A receipt your edge was given after the anchor, missing from the file | Set aside |
| A request the file holds nothing for, that named the receipt of a row already set aside | Set aside |
| A request with no receipt that named the anchor's receipt, or an older one | JUDGED: what it carried is `SENT_WAITING` (or `SENT_NOT_TAKEN`). It is the only trace this file can hold of a ledger that stopped taking things at the cut |
| A receipt your edge was given BEFORE the anchor, missing from the file | `RECEIPT_NOT_IN_LOG`, as in a whole export |
| A record none of whose requests is in the file, on a seat that wrote nothing in the file (or whose first row is your word that the journal was lost: `witness gap --journal-lost`) | Not used. PARTIAL `CUT_NOT_BOUNDED` on check 7: "the record begins after the cut". Never a pass. It cannot prove the cut fresh, but the wait is counted from the first receipt the record holds: `CUT_HELD_BACK` past 54 days, `CUT_TOO_OLD` past 68 |
| A record none of whose requests is in the file, while the file holds receipts in that record's own sign-in's name that no file you gave made | FAIL `RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`, UNLESS the record says, with your own word, that its data folder was started on a sign-in that had an earlier record (`bantuo-edge witness earlier-record`) and every such receipt is dated before the record's first request: then it is a record that begins after the cut (the row above). The line asks that question first. A seat writes nothing before its edge's first request, so without your word this is what a log written again looks like |
| A receipt one of your installs had more than four days before ANOTHER file's newest receipt in the cut was first asked for | FAIL `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]`, whether that install's record has anything in the cut or not. One file proves the cut reaches a point; nothing another install was given before that point is "after the cut". Four days is the allowance for two computers' clocks (a wrong time zone on each, in opposite directions, is 28 hours; four days also covers a computer whose date is a few days wrong). It was two days before 0.16.0 |

**Two installs whose clocks differ by more than four days.** The last row above compares
times written by two different computers, so two honest installs whose clocks are days
apart can fail it: the install with the slow clock is given a receipt just after the cut's
end, and by its own clock that was days before. Set both clocks to network time, so that
what they write from now on agrees. That does not mend rows already written: they keep the
times they were written with, and the pair of files goes on failing for as long as the
export ends before the missing receipt. Until then, verify with each install's file on its
own (the rule compares two files; it says nothing of either read alone). An export that
holds the missing receipt reads right with both files. The verifier does not take the
difference between the two clocks out by itself, and will not: the only thing both clocks
can be measured against is the times in the log, the ledger writes those, and a ledger
that could move that measure could switch this rule off.

One guard is kept from the whole export's rule. If the file holds, after the anchor, a
receipt in the name of your edge's own seat that no request of your files made, something
was written where your own requests should stand. Then nothing is set aside: every such
receipt of yours FAILS (`RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`), unless your
record holds your own `gap` row (`bantuo-edge witness gap`) after the anchor that no stretch
has used: then it is PARTIAL (`WITNESS_GAP`), and the stretch is judged when a later export
shows your first request after it. Without this guard a ledger could write the stretch
before the cut again and have your real receipts read as "after the cut".

**How old a cut may be.** A hidden silent check can hold a cut for at most 51 days (its
week may stay open 14, and a check stays hidden 30, or 37 when it differs and no one-tap
card has opened). An unanswered spot-check card can hold it for its own due days more: 14
in the published LinkedIn manifest. The verifier adds 3 days of slack: 54, and 68.

*Corrected 2026-12-08, after the ledger's side was built and measured.* The paragraph above
is the design's reading, kept as it was. What the ledger does:

| What holds the cut | Longest, after the hidden week opened |
| --- | --- |
| A hidden silent check | **44 days**, not 51. A ruling is recorded within 7 days of its week's opening, not 14 (the 14 days are how long a week may stay open) |
| A spot-check card behind it | 44 days + the card's due days: **58** with 14 |
| A spot-check card behind a check that differs, whose one-tap card is never answered | The spot-check card is dated from the one-tap card's closing, at most 7 days after it opened. So 7 + 44 + 14 = **65 days** at most; measured, about **64** |

So in the worst honest case a cut stands about 64 to 65 days. That is past 54 and inside 68.
**From about day 54 until that spot-check card's due date, up to about 11 days, the result
is PARTIAL, and never `CUT_TOO_OLD`.** (What the days count from: day 0 is when your edge
first SENT the request whose receipt the cut ends on, the last receipt before the hidden
week's first ruling, so about when the hidden week opened. The days are read on your edge's
clock, up to when your receipts file was written: the "fresh by" reading below. `CUT_HELD_BACK`
counts its own 54 days from a later day: when your edge was first given a receipt the cut
does not hold. When your own edge's rulings hold the cut, that is a day or so after day 54.
When another seat's rulings hold it, your edge may be given its first receipt after the cut
later, so `CUT_HELD_BACK` can start about a week after day 54, with `CUT_NOT_BOUNDED` before
it.) Which PARTIAL depends on
whose rulings hold the cut:

- **Your own edge's rulings, with its full receipts file** (one install, or every install's
  file given): `CUT_HELD_BACK`. Your edge was given receipts after the cut, and they are
  held. Measured on the real edge and ledger (the week's first ruling early with a receipt
  right after it, the hidden rulings in the week's last minute, the one-tap slots full,
  nobody answering): `CUT_HELD_BACK` from about day 55 to day 63, and about 11 days when the
  one-tap card opens at its 37-day turn.
- **Another install's rulings, whose file you did not give, or a receipts file that is
  stale** (missing the rows after the cut): `CUT_NOT_BOUNDED` for part or all of that window,
  because nothing in the files given is held that long. In such a run: about a week of
  `CUT_NOT_BOUNDED`, then about two days of `CUT_HELD_BACK`. With one install and a fresh
  receipts file you should not see `CUT_NOT_BOUNDED` here: see its line below.

Way out: answer or decline every open spot-check card (a card put on Later, or parked after a second Later, counts as open) and export again, or wait. The 54 and 68 days are not changed. (*Corrected 2026-12-08:* this
paragraph first said "`CUT_HELD_BACK` for about two days", and then "`CUT_NOT_BOUNDED` or
`CUT_HELD_BACK` ... depending on where your receipts fall". The first is one run, not the
bound; the second implied that one install might read a week of `CUT_NOT_BOUNDED`.)

Every reading is YOUR EDGE'S OWN CLOCK. Not the cut's time, not the export's `exportedAt`,
not a receipt's time in the log: the ledger writes all three.

| Reading | What it is | What it shows |
| --- | --- | --- |
| Now | Your receipts file's `exportedAt` | When you looked |
| Fresh by | Now, less when the request the anchor answers was FIRST SENT (never when your edge had the answer: the ledger decides when an answer arrives) | An upper bound on the cut's age |
| Held for | Now, less the earliest time your edge had a receipt that the cut does not hold | Evidence: the ledger gave your edge a receipt that long ago and its export still ends before it |
| Unanswered for | Now, less when the oldest request after the anchor that has no answer was first sent | Not evidence: a silent ledger and a computer that was off write the same record |

| What your files show | Result |
| --- | --- |
| Some file is fresh by 54 days or less | No finding from age. The first lines say so |
| No file is fresh, and a receipt has been held for more than 54 days | PARTIAL `CUT_HELD_BACK` (check 7): download the export again first; then look for an OPEN spot-check card (no proposal shown; a card put on Later, or parked after a second Later, counts as open) and answer or decline every open one. It may have opened weeks after the date the line names (a card a silent check held back opens when that check is revealed), so its own date does not matter. If none is open, or the export still ends before that receipt after every open one is answered or declined, the ledger is withholding more than its rules allow (an open card does not by itself clear the ledger: blind cards are often open for 14 days) |
| ... for more than 54 days plus the longest due days (68 today) | FAIL `CUT_TOO_OLD` (check 7): download the export again; then check this computer's clock (a clock wrong by a few days is enough: the slack is 3 days); then `--manifests` |
| No file is fresh and nothing is held that long (an idle or retired install, an unanswered edge; or an honest cut held by an OPEN spot-check card on the rulings of ANOTHER install whose file was not given, or seen through a stale receipts file, from about day 54 until that card's due date) | PARTIAL `CUT_NOT_BOUNDED` (check 1). For an idle record whose own reading ("fresh by") is 68 days or less, the line names an open spot-check card FIRST, as an honest cause when another install of yours makes rulings: answer or decline every open one (a card put on Later, or parked after a second Later, counts as open) and export again, or wait. If the export still ends at the same place once every open card is answered, declined or due, a card is not what holds it. At any age it then says: give another install's file if one is running; if you run no other install, export the receipts file again and download the export again, and if it still reads this way, nothing your own edge sent holds this cut, and the ledger holds it on rulings no file of yours vouches for: report it with this log. (Your one install's full receipts file would read `CUT_HELD_BACK` if its own rulings held the cut.) When your record holds your own `gap` row after the receipt the cut ends on (`bantuo-edge witness gap`, from a folder put back from a backup or a copy), it does not say "report it": the rulings that hold the cut may be your own, from the stretch your record does not hold. It names the way out: answer or decline every open spot-check card (a card put on Later, or parked after a second Later, counts as open), then export both files again, or wait; and a receipt your edge was given after the gap, still missing more than 54 days later, reads `CUT_HELD_BACK` (verifier 0.17.0, piece 7) Past 68 days the line names no card (a card cannot hold a cut that long). The idle reading does not accuse the ledger by itself: its "fresh by" is an upper bound on the cut's age, not the age |
| The receipts file has no `exportedAt` (an older edge), or no receipts file was given | PARTIAL `CUT_NOT_BOUNDED` (check 1) |

With several files the worst evidence of any file is looked at FIRST: a receipt held past
54 or past 68 days is said whatever another file proves. Only when no file holds one does a
file that proves the cut fresh settle it. Giving more of your own files never weakens a
failure (one exception, which the failing line itself names: the earlier folder's file
beside a new folder's). "The longest due days" counts the manifests this verifier
accepts and any YOU give with `--manifests`. A manifest that only the export carries does
not count: the ledger wrote the export, and could carry one with 90 days to widen its own
bound.

**An old download and a pinned cut look the same.** Nothing in either file tells them
apart. So both findings say "download the export again" first.

**What a cut file with a receipts file does NOT show.** These are the stated limits of the
cut export, word for word as the design wrote them. Every public sentence about the cut
export is held to them. Where a sentence no longer matches what shipped, it is kept as it
was, and a dated correction stands next to it. Items 8 to 10 were added after the design.
An earlier version of this README had reworded items 1 and 2 in place; that wording is now
in their dated corrections.

1. **A silent ledger.** A ledger that stops answering the edge gives it no new receipt.
   Nothing after the edge's newest receipt is bound, in a cut file or a whole one. A cut
   file says how long the silence is. For the first 54 days that is a line and the file may
   pass; after that it is PARTIAL for as long as the silence lasts, and never FAIL, because
   a laptop that was off writes the same record. So a ledger can hold a person at "not a
   pass" for ever by going silent, and cannot get a pass that way. (A whole export against
   a silent ledger has no such line today. Out of scope here; carried.)
   *Corrected 2026-12-07:* "says how long the silence is" claims too much. The line counts
   from when your edge first SENT a hello that got no answer. A sweep that gets no answer to
   its first write stops before it says hello, so that date can be later than the day the
   ledger went quiet: it is the first `receipts export` or hello after it. The line can
   understate the silence; nothing is decided by that number.
2. **The clock, and an old download.** The age of a cut is readings of the edge's own
   clock. A ledger cannot move them. A laptop clock wrong by weeks can, and so can an export
   file downloaded weeks before the receipts file was written: either makes an honest
   ledger read `CUT_HELD_BACK` and then fail `CUT_TOO_OLD`. Nothing in the files tells an
   old download from a pinned cut; both lines say "download again" first. An idle stretch
   of the record bounds nothing: a record that did not sweep for ten weeks cannot say how
   old a cut is. Event times inside the file are the ledger's word as before, checked by
   step 7h only where a receipt pairs them.
   *Corrected 2026-12-08 (verifier 0.16.0):* a clock wrong by a few DAYS can do it, not
   only one wrong by weeks, when the cut is near its bound: the slack is 3 days, and an
   honest cut can stand about 64 to 65 days (see "How old a cut may be", above). Two of your installs whose
   clocks differ by more than four days can also fail
   `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]` beside each other ("Two installs
   whose clocks differ", above). And a right clock with a fresh download is not enough to
   rule out `CUT_HELD_BACK` on an honest ledger: in its worst case, from about day 54 until
   the spot-check card's due date (up to about 11 days), it reads PARTIAL, and never
   `CUT_TOO_OLD`: `CUT_HELD_BACK` when your own edge's rulings hold the cut and its full
   receipts file is given; `CUT_NOT_BOUNDED` only when another install's rulings hold it and
   that install's file is not given, or the receipts file is stale ("How old a cut may be",
   above). Way out: answer or decline every open spot-check card (a card put on Later, or parked after a second Later, counts as open) and export again, or wait.
3. **A restore near the cut.** A restore whose marker the cut hides, or whose first receipt
   after the marker the cut hides, is not priced in this file. It is priced when an export
   shows that receipt. A ledger can sit inside this for as long as the age bound allows,
   and no longer.
4. **Matches ahead of misses.** The newest weeks before a cut count agreements at once and
   differences only when answered, and the person's answers may be after the cut. The
   headline of those weeks reads high. The lower bound does not.
5. **No receipts file.** Then nothing binds the withheld stretch and nothing bounds the
   cut's age. `--previous` (section 7) shows only that what was shown before was not
   rewritten.
   *Corrected 2026-12-07:* `--previous` was deferred and is not in this verifier (0.16.0).
   "Section 7" is a section of the design this list was taken from. With no receipts file,
   nothing here shows even that.
6. **Which week, inside the bound.** A ledger may serve any week's edge up to 54 days old
   and nothing says it chose an older one than it had to.
   *Corrected 2026-12-08:* from 54 to 68 days such a cut reads PARTIAL `CUT_HELD_BACK`, not
   a pass. But an honest ledger can reach about 64 to 65 days, so that line cannot say
   either whether the ledger chose an older week than it had to.
7. **The last receipt.** The file ends on *a* receipt before the week's first ruling. That
   it is the *last* such receipt cannot be checked.
8. **A spot-check ruling shown, then withheld again** (added 2026-12-08; known, and left
   bounded). A spot-check ruling recorded while a one-tap card is open on its item waits
   for its own card. Meanwhile a whole export may hold it. When its card opens, the ruling
   is hidden again, and a later export can be cut before it: a later export can end earlier
   than one you were given before. The wait is bounded by the one-tap card's closing (at
   most 7 days after it opened) plus the spot-check card's own due days. With your receipts
   file it is a delay, as every cut is: the receipts your edge was given after that ruling
   bind it, and a later export must hold it unchanged.
9. **A pack manifest whose cards stay open longer than 14 days** (added 2026-12-07). "The
   longest due days" counts only the manifests this verifier accepts (14 days at most) and
   any you give with `--manifests`. If the ledger uses a manifest this verifier does not
   know, with a kind whose cards stay open longer, an honest cut can be held past 68 days
   and FAIL `CUT_TOO_OLD`. Give that manifest with `--manifests`: the line asks this as its
   third question.
10. **Not run on a live ledger** (added 2026-12-08). The bounds above were measured on the
    ledger's own test suite, with the real edge. No cut export has been handed to a person
    yet (the switch is off), and none has been read from a ledger in use.

And as everywhere: the receipts file and the chain are unsigned. Anyone who holds a whole
export can cut it at a week's edge, fold the prefix with the public core and label it
format 5, and anyone who holds a receipts file can write any `exportedAt` into it. Nothing
here catches either, and nothing here claims to.

## What the export holds

A header (format version 3, or 4 for a log in which an item says its content hash is keyed:
the same file under another number, so a verifier built before that field says `a newer
export (format 4) ... Update the verifier` in one line; or 5 for a CUT export, which is
format 4 plus `cut` and holds the log only up to a week's edge: see "A cut export";
vocabulary version, chain version,
person id, genesis), then
every event in `seq` order with its hashes and the hash of its encrypted content, then
the state the ledger holds. It contains no message content: no quoted text, names or
drafts. A file in a format this version doesn't know is refused, never guessed at.

Format 2 (the queue) adds the card and check tables and gives each hold row its count
and its release (`n`, `open`, `releasedSeq`); every table is required. Format 1 (the
ledger and the edge sweep) is still read: its hold rows are upgraded by a fixed rule (hold
1 of its item, not released, `open` as the row says) and its card and check tables are
empty, then check 2 compares as usual, so a format-1 file cannot hide a card event. In
format 1 the holds table is optional: an export made before holds existed has none and
reads as an empty one. Check 2 still folds every hold event, so a file that leaves the
table out while its events raise holds fails there.

Format 3 (outcomes and the silent tenth) adds three tables, all required: `outcomes`,
`silentChecks`, `epochs`; and since 0.8.0 one optional table, `replays` (the baseline replay
reports per channel, kind and tuple that can still be a noise floor), which the ledger writes only when it holds a row
and which reads as empty when absent. Check 2 folds every `replay.run` all the same, so a
file that leaves the table out while its events hold a report fails there. It may also carry `manifests` (a list of pack manifests) and
`measures` (`{ now, kinds, rates? }`: the counts the ledger states, as core's `measures`
returns them at `now`, and any rate per channel, kind and tuple). Formats 1 and 2 have no
place for the three tables, so a format-1 or format-2 file whose events hold an outcome, a
draw or an epoch fails check 2.

## Versions

The report's first line names the verifier (`bantuo-verify 0.21.0`). A patch is wording
only; a minor version reads something an earlier one refuses, checks something new, or
changes a result.

- **0.21.0 (re-draft from a note, cutover gap C6). Update the verifier first.** Before any
  ledger turns `BANTUO_REDRAFT` on, update to this verifier: 0.18.0 to 0.20.0 refuse a log
  that holds a re-draft event, whole, in one line ("a newer export (event vocabulary 7)",
  exit 1), and a receipts file with a `/v1/redrafts` row ("not readable", exit 2). It reads
  event vocabulary 7: `draft.redraft_requested` (the person) and `draft.redrafted` (a seat),
  ids, a version, a request number and a closed result word; the note and the draft are
  content, which an export never carries. Check 2 folds both (the card row's `redraft`
  state). Check 7 matches each re-draft to the edge's journal by card, request and digest,
  both ways, like a skips report; one not taken changes no count. It also reads
  `draft.edited` (cutover gap C7): the person's edit saved on the card, written by the ledger,
  with the class and the distance against the draft the card showed (the text is content).
  Check 2 folds it; the class is the ledger's word (the verifier has no text). A log or file
  without them reads exactly as under 0.20.0, but for the version line. Publish it before
  `BANTUO_REDRAFT` or `BANTUO_CARD_EDIT` is turned on.

- **0.20.0 (the kill switch, GAP-193(e)). Update the verifier first.** Before any ledger
  writes a kill-switch event, update to this verifier: 0.18.0 and 0.19.0 refuse a log that
  holds one, whole, in one line ("a newer export (event vocabulary 6)", no check run, exit
  1). A minor version: it reads event vocabulary 6, which gives payloads to two names that
  were reserved since version 1, `killswitch.on` and `killswitch.off`. Both are written by
  the person only, never by a seat: on is free, off carries the hashes of the passkey act
  and assertion that approved it (like `hold.released`). One row per scope (`person`, or a
  channel) in the new `killSwitches` fold, carried by an export only when it has a row.
  Check 2 folds them; check 3 reads the switch from the log in place of the constant "no"
  it read before, lists every window with what a seat wrote inside it, and is PARTIAL
  (`KILL_SWITCH_SEAT_WRITES`) when a seat kept writing on a stopped channel more than 60
  minutes after the stop (see "Check 3"). A log without either event reads exactly as under
  0.19.0, but for the version line (checked by replaying a ledger's log under the old and
  the new code).

- **0.18.0 (the queue skip line). Update the verifier first.** Before the ledger turns
  the skip line on, update to this verifier: 0.17.0 and earlier print "result: FAILED" on a
  log that holds even one skip report (see the end of this entry).
  A minor version: it reads something every earlier
  version refuses. It reads event vocabulary 5, whose one new event is `skips.reported`:
  what one sweep could not make an item of, as the sections it read, the sections it meant
  to read and did not reach, and, per section and code, a count. The codes are a pack's
  per-element codes (`item_*`), `section_unread` (a whole section dropped: its page fitted
  no known layout, or its section did not fit; its count is exactly 1, and any other count
  is refused, so it cannot carry a hidden number), `speaker_unknown`
  (rows read but not made items because who spoke last could not be told), `duplicate_ref`
  (items dropped because two shared a ref) and `other`. Closed words and counts only; no
  text, no id, no page address. **The counts are your edge's own word:** an edge changed for
  the purpose can report any counts within the caps, and neither the ledger nor this
  verifier can check them. The verifier checks only that the ledger kept what your edge
  sent. Check 2
  folds it (its seat, its key, its time; no fold row). Check 7 matches it like a replay
  report, both ways, by run id and digest: an entry the ledger recorded and the log does not
  hold is `SENT_NOT_IN_LOG`, an event in your edge's name that your edge never sent is
  `SEAT_EVENT_NOT_SENT`, and a report not taken changes no count. A receipts file may hold
  rows to `/v1/skips` with a `skips` entry. A newer vocabulary than this verifier reads is
  named in one line ("a newer export (event vocabulary N)"). A log or file without the
  event reads as 0.17.0 read it, but for the version line. **0.17.0 and earlier cannot read
  a log that holds the event:** they print "cannot verify: not a readable export" and
  "result: FAILED" (exit 1) without running a check, and they refuse a receipts file that
  holds such a row (exit 2). So this verifier is published before any ledger writes the
  event.
  **0.18.0 also accepts LinkedIn manifest 0.4.0** (cutover piece B6, 12/10), the first that
  declares outcomes, now the manifest the pack registers; it joined this verifier's list in
  the same change that put it on the ledger's list. Under 0.17.0 a log whose items name 0.4.0
  prints that manifest as "NOT on this verifier's list"; with no epoch drawing every
  implemented check still passes, but once the silent tenth draws, check 3 is PARTIAL
  (`UNLISTED_MANIFEST_IN_DRAWING_EPOCH`) and a check scored under it makes check 8 PARTIAL
  (`SCORED_UNDER_UNLISTED_MANIFEST`), with no rate for its kind (exit 3). A log under 0.2.0
  and 0.3.0 only reads as before.

- **0.17.0 (the copy guard's verifier rules).** A minor version: it changes results, and
  only on a log read with a receipts file that holds a `gap` row, or a row the edge closed
  `EDGE_NEVER_SENT` or `EDGE_RECORD_BEHIND`. Every other input reads as 0.16.0 read it, but
  for the version line. (It is not folded into 0.16.0, which is not published yet: 0.16.0 is
  documented as "one number changes, every whole export reads as it did", and these rules
  change results on logs that already exist.) New, all in "The gap-site rules" under check 7:
  1. the hold rule: a hold that stands in a gap's stretch exempts no later draw (PARTIAL
     `GAP_HOLD_DRAWN`, one miss per later ruling the seed draws with no silent check; never
     a FAIL); a hold request of your record for the item after the stretch vouches for the
     hold from then on;
  2. the outcome rule: an outcome in a gap's stretch scores no check by itself; the first
     outcome a receipts file sent after the stretch does, as of that entry's own
     `observedAt`, also when the ledger answered it `replayed`, with the 30 days from the
     ruling's first sending. The same applies to a check the log left out as held by a hold
     in the stretch (not to one left out as voided by a change there: F7 is a stated limit).
     The check is re-scored, never added;
  3. a row the edge closed `EDGE_NEVER_SENT` or `EDGE_RECORD_BEHIND` that the log holds
     nothing for is read as not sent; a stopped outcome so closed that differs from its
     ruling stays in the lower bound; `EDGE_RECORD_BEHIND` rows are one line, never a
     finding.
  **Measured, old against new:** every input the verifier's own suite (1,530; 26 of them
  with a gap row) and the ledger's suite (294; 12 of them with a gap row) give the verifier was recorded at
  `91e4344b5` and run through 0.16.0 and through this build. All 1,824 give the same output but for the version line, the 38 with a gap row included. (Run again after each fix round, the widening for holds and the 30 days from the first
  sending included: the same.) The new tests' own inputs differ where the new rules apply, and nowhere else. **Publish this
  version before any edge that writes `EDGE_NEVER_SENT` or `EDGE_RECORD_BEHIND`** (0.16.0
  reads an `EDGE_NEVER_SENT` outcome row as "may have left" and charges it), and before
  either copy-guard switch is turned on.

- **0.17.0, as changed by piece 7 (wording only; still unpublished, so the number is not
  raised).** No check, code, status, exit code or JSON field moves, except one optional
  field: `gapAfterAnchor: true` on a receipts file's cut-age reading when the record holds a
  `gap` row after the receipt the cut ends on. What changes is text:
  1. check 1's line for a log with NO receipt no longer ends "until head receipts (check 7)
     exist. They are not in this version" (false since 0.12.0). It ends: "This log holds no
     receipt, so nothing held outside the ledger binds it: check 7 needs a log whose ledger
     gives your edge receipts, and your edge's receipts file";
  2. check 3's line for a log with NO receipt no longer ends "None of this is closed in this
     version". It ends: "This log holds no receipt, so none of this is closed for it. In a log
     whose ledger gives your edge receipts, part of it is, and only with your edge's receipts
     file (check 7)";
  3. `CUT_NOT_BOUNDED` for one idle record that holds a `gap` row after the cut's receipt no
     longer tells a person with one install to "report it": the rulings that hold the cut
     may be their own, from the stretch the record does not hold (see the table under "How
     old a cut may be");
  4. `--help`: the `--json` line is aligned with the others, after a blank line;
  5. (12/10, after the founder's first run on his own log) check 7's line for a log with NO
     receipt, no restore marker and no nonce-made item no longer says `not in this version`
     (false since 0.12.0). It says `nothing to check  (this log holds no receipt, so there is
     nothing to match: check 7 needs a log whose ledger gives your edge receipts, and your
     edge's receipts file)`. With a receipts file that holds none either, the status word is
     the same and its own sentence is kept. Text only: the JSON keeps
     `"status": "not-in-this-version"` and gains no `detail` (a machine reader's code, and
     the ledger's own tests read it). Checks 4, 5 and 6 are not built and still say `not in
     this version`.
  So the 0.17.0 entry's "every other input reads as 0.16.0 read it, but for the version
  line" no longer holds word for word: a log with no receipt now differs from 0.16.0 on
  check 1's, check 3's and check 7's text too, never on a status. Why no new number: a version number
  tells a reader which published text to expect, and 0.17.0 has not been published. Every
  copy of 0.17.0 that will ever exist outside this repo will carry these words.

- **0.16.0 (one number).** The allowance for two computers' clocks in
  `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]` is four days, where it was two, and
  the line that states it says so. Two receipts files beside a cut export whose times are
  more than two and at most four days apart failed that rule and no longer do; nothing else
  changes: no other check, code, JSON key or exit code, and every whole export (formats 1 to
  4) reads as it did. The cost: a ledger that gives one install receipts and never writes
  what it sent, while another install's fresh file hides it, is not failed by this rule at
  all while the two files' times are at most four days apart (it was two). That case is
  then caught only by the cut's age stages, which do not move: PARTIAL, then
  `CUT_HELD_BACK` past 54 days, then FAIL `CUT_TOO_OLD` past 68. (*Corrected 2026-12-08:*
  this entry first said "failed by this rule two days later than before". Inside the four
  days the rule never fires.) Also in 0.16.0, wording only and before it was published: the
  `CUT_NOT_BOUNDED` line of an idle record names an open spot-check card first, as an
  honest cause when another install of yours makes rulings, with its way out and what a
  cut that does not move then means, and only while the record's own reading is 68 days or
  less; it tells a person with no other install to export both files again and, if it
  still reads so, to report it (nothing their own edge sent holds the cut); and the limits
  line says a cut "cannot change what your edge
  sent and was given a receipt for", where it said "up to your edge's newest receipt it
  cannot change it". No check, code, status or exit code moves. Publish
  this version before the edge that writes `exportedAt` and before any ledger hands out cut
  exports ("The release order", under "A cut export").

- **0.15.1 (wording only).** One line changes, and the version on line 1; no check, status,
  code, JSON key or exit code does. `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]`
  (two receipts files beside a cut export, one install's receipt missing though the other
  file proves the cut reaches past it) used to end its first question with "set both to
  network time; the next pair of files reads right". That overclaimed: rows already written
  keep the times they were written with. The line now says so, says what does mend the
  report (an export that reaches the missing receipt; until then, each install's file on
  its own), and says why the verifier does not take the difference between two computers'
  clocks out by itself: the only thing both clocks can be measured against is the times in
  the log, and the ledger writes those. See "Two installs whose clocks differ" under "A cut
  export".

- **0.15.0 (the edge as witness, piece 6, the verifier's part: the cut export).** The first
  line of every report changes, and so does the list of formats in the "not a readable
  export" and "a newer export" messages (`1, 2, 3, 4, 5`). **For a whole export (formats 1
  to 4), with a receipts file or without one, nothing else changes**: text, JSON and exit
  code are what 0.14.0 gave. (Measured: every input the verifier's own suite and the
  ledger's suite give the verifier, 3,434 of them, was run through 0.14.0 and through this
  build; but for the version and that list they read the same.) New:
  1. it reads export format 5, the cut export (see "A cut export"). 0.14.0 answers such a
     file with its one line, `a newer export (format 5) ... Update the verifier`;
  2. it reads a receipts file that says when it was written (`exportedAt`). 0.14.0 refuses
     such a file ("a key this verifier does not know ... Update the verifier"), so update
     the verifier BEFORE the edge. A file without the key still reads, and against a whole
     export the key changes nothing;
  3. it reads a receipts file with an `earlier-record` row (`bantuo-edge witness
     earlier-record`: your word that a data folder was started on a sign-in that had an
     earlier record). The row is read by ONE rule, in a cut file. In a whole export it is
     read by none. 0.14.0, and a 0.15.0 built before the row existed, refuse a file that
     holds one ("the receipts file is not readable (version 1) at row N (kind)": exit 2, no check run): update the
     verifier before you say the word;
  4. for a cut file only: the first lines (`cut` in the JSON report); every time read at
     the cut; `CUT_NOT_AT_WEEK_EDGE` (check 3, FAIL); the set-aside rule of check 7;
     `CUT_NOT_BOUNDED` (check 1, PARTIAL; and on check 7 for a record that begins after the
     cut), `CUT_HELD_BACK` (check 7, PARTIAL) and `CUT_TOO_OLD` (check 7, FAIL); the lower
     bound before the headline.
  No ledger writes format 5 yet.

- **0.14.0 (the edge as witness, piece 5e: the last part of piece 5).** The number that was
  held at 0.13.0 through pieces 5a to 5d is raised, so the first line of EVERY report
  changes.
  **With NO receipts file** exactly one thing else changes, and only for a log that breaks
  it: the rule on voids (check 8; `VOID_NOT_AT_CHANGE`, `CHANGE_NOT_VOIDED`). An honest log
  with no file reads as it did but for the first line, and, FOR A LOG THAT HOLDS RECEIPTS,
  the last clause of check 3's line: it said the times "are not checked against your
  edge's clock in this version"; it now says "this check does not compare them with your
  edge's clock. Check 7 does, and only with your edge's receipts file", which is true with
  a file and without one. A log with no receipt keeps its sentence word for word.
  **With a receipts file:**
  1. the tail is in no count, and the counts are read at the newest receipt the files hold
     (`TAIL_NOT_COUNTED`, curable, in place of `TAIL_NOT_WITNESSED`); `RECORD_ENDS_EARLY`;
  2. the answers summary is printed after the counts (`answers` in the JSON report);
  3. a match on a ruling (or on an item's ruling) held across a week's turn into a week
     whose seed draws it is not counted when the first week's seed does not draw it;
  4. a CHANGED item held across a turn is charged as a new one is (`DRAW_DODGED`);
  5. an outcome recorded by a seat no file knows is priced outside a declared gap too;
  6. wording: the count line under a gap row that excuses nothing; the last line of what a
     pass does not show says the times were compared (it said "NOT CHECKED IN THIS
     VERSION" until step 7h found something);
  7. (fix round) a request dated outside its own time that fits neither neighbour is
     `TIME_OUTSIDE_EDGE_WINDOW` only when it wrote a ruling; a retired install's file
     alone gets lines that say what works; `SENT_WAITING` has words of its own there.
  New in the JSON report: `answers`; `measures.readAt`; check 7's `witness.tail`,
  `witness.counts.seatEventsAfterAFilesNewest`, `witness.sent.priced.selectedLater`. The
  export format number is not changed (the cut export, piece 6, takes format 5).

- **0.13.0, as changed again (the edge as witness, piece 5b).** The number is still not
  raised. For a run with a receipts file against a log that holds receipts ONLY (a log with
  no receipt and a run with no file read byte for byte as they did):
  1. step 7i: `UNRECORDED_NOT_CHECKED` is gone; in its place a count of what was rightly
     refused, PARTIAL `SENT_WAITING` (curable) and PARTIAL `SENT_NOT_TAKEN` (for good), and
     the new PARTIAL `DRAW_DODGED`;
  2. the counts and rates at the end of the report are priced with what check 7 found: three
     new counts on a kind's line, each printed only when it is not 0 (`witnessMisses`,
     `unvouchedMatches`, `withheldMisses` in the JSON). Check 2 still compares the export's
     stated counts without them;
  3. a retired install's file, and the FAIL code `SEAT_EVENT_AFTER_RETIREMENT` (with
     `--all-installs` only);
  4. only a STATED lost journal moves the point `--all-installs` fails from (a record that
     merely shows a late start moved it in piece 5a);
  5. an item entry's clear `channel` and `kind` are read (`SENT_DIFFERS [clear-kind]`);
  6. two receipts files that began as one record are refused with their own message (a
     copied data folder), no longer as "the same record";
  7. the partial lines a person can cure come first, each under "WHAT YOU CAN DO"; the last
     "not checked" line of check 7 no longer lists the charging;
  8. `--help`.

  In the `--json` report check 7's `witness` object gains, with a usable file, `sent`:

  ```json
  "sent": { "rightlyRefused": 1, "waiting": 0, "notTaken": 2, "notTakenByKind": { "item": 0, "ruling": 1, "outcome": 1, "hold": 0, "replay": 0 }, "afterLogEnd": 0,
            "priced": { "misses": 1, "drawDodged": 0, "withheldDifferences": 1, "outcomesAgree": 0, "outcomesNoCheck": 0, "holds": 0, "notDrawn": 0, "notYet": 0, "cannotTell": 0, "replays": 0, "unvouchedRulings": 0 } }
  ```

  and a file's entry may say `"retired": true`.

- **0.13.0, as changed after 12/8 (the edge as witness, piece 5a).** The number is not raised (it
  stays 0.13.0 until the last part of piece 5). New: `--receipts` may be given several
  times; `--all-installs`; step 7g; the FAIL codes `SEAT_NOT_IN_ANY_FILE`,
  `ITEM_ADOPTED_NOT_OLDER`, `ANCHOR_DIFFERS` and the PARTIAL code
  `ADOPTED_ITEM_UNWITNESSED`. No count and no rate changes.

  **What stays byte for byte.** A log with no receipt, restore marker or nonce-made item,
  and a witnessed log with no file: status, exit code, text and JSON are what they were. A
  run with ONE file and no `--all-installs` is what it was, with these exceptions:
  1. the last "what this does not show" line of check 7 no longer lists "each draw's
     anchoring against the record" as unchecked (it is checked now: 7g);
  2. the count "already held answers resting on a seat this file does not witness" is now
     judged after matching: it counts the `known`, `duplicate` AND `stale` answers that
     rest on an event the file did not send (before: `known` and `duplicate` resting on an
     unknown seat's event or on one before the file's first receipt). Where one of them
     rests on an event in the file's own seat's name that its record has no row for (a
     record with a gap), the line says so in other words;
  3. new findings can appear where their case is met: `ITEM_ADOPTED_NOT_OLDER`,
     `ADOPTED_ITEM_UNWITNESSED`, `ANCHOR_DIFFERS`;
  4. the same file given twice was a usage error (the usage line on stderr, exit 2); it is
     now refused in the report ("receipts files 1 and 2 are the same record", exit 2).

  **The `--json` report.** Check 7's `witness` object gains, ONLY when several files were
  given or `--all-installs` was:

  ```json
  "allInstalls": { "applied": true, "fromSeq": 12, "lateStart": true },
  "files": [
    { "file": 1, "usable": true, "seats": 1, "rows": 14, "rowsInLog": 14, "receiptsMissing": 0, "firstSeq": 12, "newestSeq": 240, "lateStart": "stated" },
    { "file": 2, "usable": false, "damaged": { "row": 9, "why": "head" } }
  ]
  ```

  - `allInstalls` (only with the flag). `applied`: whether the word could fail anything.
    `why` (when it could not): `damaged-file` or `lost-record-not-in-log`. `fromSeq`: point
    F (absent when the log holds no receipt). `lateStart`: F was moved by a file that
    STATES its record was lost and begun again (since piece 5b a record that only shows a
    late start does not move it).
  - `files`: one entry per `--receipts`, in the order given (`file` counts from 1).
    `usable` false: `damaged` says where the file stops following its own chain, and no
    other key is present. Otherwise: how many seats its rows and answers name, its
    requests, those with a receipt in the log, its receipts the log lacks, the `seq` of its
    first and newest receipt in the log (absent when the log holds none), `lateStart`
    (`stated` or `shown`) when its record begins late, and (piece 5b) `retired: true` when
    its last row says the install is retired.
  - `counts` are over every usable file. A failure or a partial reason about a row carries
    `file` when several files were given.
  - `contentHashes.receiptsFiles` (only with several files): how many files the
    `receiptsFile` count was taken over, each item once across them.
  - `refused` reports for one of several files name it in `problem` ("receipts file 2: ...").

- **0.13.0** (12/8, the keyed content hash). The number that was owed since this code
  learned to read export format 4 and `item.observed.contentKeyed`. The first line of EVERY
  report changes. New, for a log that holds a marked observation or a receipt: the count of
  keyed and unkeyed observations ("Content hashes", `contentHashes` in the `--json` report),
  and on check 7 the PARTIAL code `UNKEYED_UNDER_RECEIPT`.

  **What each version reads.** The number 0.12.0 named several builds: the first (batch F6),
  then the one that added the receipts check (`--receipts`, check 7) and changed one
  sentence for every log (see the next entry), then the one that learned format 4 and the
  marker. None raised the number. So two reports that both say 0.12.0 can differ, and a
  0.12.0 report is not comparable with a 0.13.0 one by its number: compare by what the
  report says (whether it has a check 7 line with a status, and whether it read the file).

  | | 0.12.0, first build | 0.12.0, later builds | 0.13.0 |
  | --- | --- | --- | --- |
  | Export formats 1, 2, 3 | reads | reads | reads |
  | Export format 4 (a log in which an observation says `contentKeyed`) | refused by name: `a newer export (format 4) ... Update the verifier` | refused by name, until the last of them, which reads it | reads |
  | The marker `item.observed.contentKeyed` | not known: an event that carries it fails check 2 by naming the key | the same, until the last of them, which reads it | reads, and counts it |
  | A receipts file (`--receipts`) | no such option | reads it, from the build that added check 7 | reads it, and counts its items |
  | A log with receipts | no receipts check | check 7 runs, from the build that added it | check 7 runs, and names an unmarked observation under a receipt |
  | Export format 5 or later | refused by name | refused by name | refused by name: `a newer export (format 5): this verifier reads formats 1, 2, 3, 4. Update the verifier` |

- **0.12.0, as changed 12/5 (the edge as witness, piece 4).** The version number is not
  raised: it is on the first line of every report, and a log with no receipt, restore
  marker or nonce-made item reads byte for byte as it did (status, exit code, text and
  JSON), with ONE exception, below. New, for a log that holds receipts: `--receipts <file>`
  and check 7 (steps 7a to 7f; "Check 7"); exit 2 for a receipts file that is refused;
  check 3 takes an item id made from an edge's nonce (`ITEM_ID_NOT_FROM_NONCE`,
  `ITEM_NONCE_REUSED`); `CHECKS_BEFORE_FIRST_RECEIPT` makes a log with checks drawn before
  its first receipt PARTIAL for good, and its rate line points at the lower bound; checks 1
  and 3 say, on such a log, that their limits are now check 7's question. The JSON report
  gains `witness` on check 7, `refused` on a refused run, and `measures.witnessed`, each only
  where it applies (and, after the review of this piece, `partials` on check 7 as on the
  other checks, `refused: true` with `refusedFile`). **The one change for every log:** the sentence of
  `DRAWS_LOST_TO_TIMING` names receipts only in a log that holds one. For a log with none it
  is again the sentence it was before receipts existed (it had read "..., or its item was
  not sent after a receipt that covers the epoch's seed (in a log that holds a receipt),
  ..." for every log).

- **0.10.0** (12/4, the second and third rounds after reviews of 0.9.0). The framing: a
  verifier cannot by itself catch a ledger that holds every seed and key and can hash a log
  again; that needs an anchor outside the ledger, which is not built. So this version
  leaves out what it cannot stand behind, by epoch; reports the cheap routes as PARTIAL;
  says on check 3's line what a pass does not prove; and stops failing honest logs from
  before the sampler.
  - Left out by epoch (core's `epochTaint`): the first epoch, an abandoned epoch, the epoch
    after one, an epoch at a changed rate. The counts gain `left out: epoch not vouched
    for` (`leftOutEpoch` in `--json`). Nothing takes a kind's whole rate away but a check
    scored under an unlisted manifest.
  - Check 3: seven partial reasons (the table under "PARTIAL"); `ABANDONED_AFTER_SCORING` is
    gone (`ABANDONED_WITH_DRAWN_CHECKS` covers it and more). After an abandoned epoch a new
    seed chain is PARTIAL instead of `SEED_NOT_COMMITTED`. Its line counts the rulings the
    seeds draw and those not eligible, by reason.
  - Check 2 fails a stated rate that the verifier's own counts do not allow, or for a kind
    it gives no rate (`RATE_NOT_ALLOWED`).
  - Checks 1 and 2: the rule that event times never go back, and the rule that a seat's
    event needs a live seat with the scope, hold from the log's first `epoch.opened` on.
    Before it they are counted and said in a NOTE on the line; a back-step of more than 5
    seconds fails there too. 0.9.0 applied both to every log, with no slack, and could fail
    an honest log from before the sampler.
  - The accepted list is LinkedIn 0.2.0 and 0.3.0. 0.4.0 was on it in 0.9.0 before the
    ledger listed it, which would have failed an honest log.

  | Export holds | 0.9.0 | 0.10.0 |
  | --- | --- | --- |
  | No epoch, a back-step of milliseconds or an event from a dead seat | fails check 1 or 2 | verifies, with a NOTE |
  | Checks scored in the log's first epoch | counted | left out, said on check 3's line; not partial |
  | An epoch at a changed rate | counted | that epoch left out, said; not partial |
  | An abandoned epoch | check 3 passes unless a check was scored | check 3 PARTIAL (exit 3); its drawn checks count as missed in the rate; the next epoch is left out |
  | A week at rate 0 after sampling began | passes | check 3 PARTIAL |
  | Items under a manifest not on the list while an epoch draws | passes | check 3 PARTIAL; that epoch left out for the kind |

- **0.9.0** (12/4, after the second look: "the verifier must not take the ledger's word").
  Stricter, and it says more plainly what it does not prove. New: the status PARTIAL and
  exit code 3 (`--allow-partial`); the manifest lines; `waiting for the epoch to close` in
  the counts. Check 1 fails event times that go back, and its line is reworded. Check 2
  fails a "now" before the last event (`EXPORTED_BEFORE_LAST_EVENT`,
  `MEASURES_NOW_BEFORE_LAST_EVENT`, `NOW_BEFORE_LAST_EVENT`) and an event from a seat the
  log never created, revoked, let expire or gave no scope for it. Check 3 has eight new
  codes (`EPOCH_OVERDUE`, `EPOCH_CLOSED_EARLY`, `SEED_NOT_COMMITTED`,
  `EPOCH_OPEN_NOT_ADJACENT`, `EPOCH_NOT_CONSECUTIVE`, `RULING_OUTSIDE_EPOCH`,
  `LISTED_FLAG_MISSING`, `ITEM_ID_NOT_DERIVED`) and one partial reason. Check 8 has one
  partial reason. A key twice in one object makes a file unreadable. The noise floor is not
  read at a time before one of the group's reports.

  | Export holds | 0.8.0 | 0.9.0 |
  | --- | --- | --- |
  | No epoch (every export a live ledger has written so far) | verifies | verifies, the same way, unless its event times go back, its `exportedAt` is before its last event, or a seat's event has no seat behind it: then it fails, by name |
  | An `epoch.opened` | verifies | read only with `nextSeedHash` in it: `epoch.opened` changed in place, under the same vocabulary and format numbers, because no live ledger had written one. A file from a development ledger of before 12/4 fails check 2 at that event, naming the field |
  | Checks in an open epoch | counted as matches and misses | in no match, miss or rate until the epoch closes |

  The `--json` report gained `partial` and `manifests` on the report, `partials` on a
  check, the status `partial`, and `waitingForEpoch` in each kind's silent counts. `ok` is
  true only for a full pass, as before.

- **0.8.0** (the baseline replay, T4 P5 piece I, as changed after its security review; 0.7.0
  is piece F's) reads the event `replay.run` and the optional `replays` table of format 3,
  adds check 11 (a report's arithmetic and its anchors: its manifest, a recent ruling under
  its tuple, the 6-day interval), and takes the noise floor from core's `noiseFloorOf` (the
  lowest report of the last 90 days under the current manifest), so a rate can be printed,
  and a stated one allowed, where core's `checkRate` allows it. Every export an earlier
  verifier verified still verifies, with one more line (`check 11 ... no replay report in
  this log: no noise floor, so no rate`); the `--json` report has one more entry in `checks`.

- **0.11.0** (12/5, batch F5 of the second look). `replay.run` changed in place (no live log
  holds one): `started`, `incomplete`, `flagged`, `oneSided`, and the quarter rule in check
  11 (R3). The noise floor is the lowest of ALL of a group's runs recorded in the last 90
  days whatever their manifest, exists only with one run under the current manifest (R2),
  and its 90 days count from the ledger's time (R8). Check 11's floor line is core's own
  reading (R7). Counts beside every percentage, and "above the floor" only past a margin
  that grows as the sample shrinks; a rate below the floor is always printed (D1). In the
  `--json` report a shown rate carries `matches`, `scored`, `floorAgreeAB`, `floorItems`,
  `marginPoints` and `standing`, and a kind with no floor carries `noFloor` (the reason).

- **0.11.1** (12/5, after the review of F5). The noise floor is POOLED over the runs of the
  90 days (it was the lowest of them, which flattered a rate once there was a margin); the
  margin is 1.645 standard errors of the difference under one shared rate (the two-proportion
  test, one-sided at about one in twenty; it was one standard error and collapsed to 5 points
  at 100%); the standings are symmetric ("below the floor" only past the margin; inside it,
  the side the raw figure fell on); a report of fewer than 20 turns fails check 11; check 11
  prints each pooled run. A shown rate in the `--json` report also carries `floorRuns`.

- **0.11.2** (12/5, after the second review of F5). The margin counts the floor as one run's
  worth of turns (its largest run), because runs may replay the same turns; the rate line
  says so; `floorLargestRun` in the `--json` report and in a stated rate.

- **0.12.0** (12/5, batch F6 of the second look). Reads vocabulary version 3
  (`adapt.started`, `adapt.stopped`) and `item.observed.patternFields.sender`. The lower
  bound beside every rate and the one-third rule (D2, G4); rulings and weeks kept out of the
  sample counted as misses by core (G1, G2); more than one rate change PARTIAL (G3); a
  reply after a `no-reply` match (D3); check 8's margin and clock (O6, O7); check 10 under
  the window's rule of 12/5, with its count of missing pattern facts and what it does not
  prove (D4, A2); voided-then-outcome counts (S4). In the `--json` report a shown rate
  carries `lowerBound`, `unscored` and `headline`; a stated rate (`measures.rates`) must
  state `drawn`, `unscored`, `headline` and `lowerBoundStanding` as core gives them.

  **Which verifier reads an export with a baseline replay.** The export's header has no
  field that says which verifier it needs, and one cannot be added for older verifiers'
  sake: they read the header strictly, so a new header field would make them refuse EVERY
  new export, also one with no replay in it. So nothing was added, and this table is the
  record:

  | Export holds | Before 0.8.0 | 0.8.0 |
  | --- | --- | --- |
  | No `replay.run` (every export before piece I; a person whose edge has the baseline off) | verifies, as before: the file is key for key what it was (no `replays` table is written while it is empty) | verifies, the same way, with the one extra line of check 11 |
  | A `replay.run` event, so a `replays` fold table | refused whole as unreadable (`not a readable export ...: folds: ...`: the table is a key the older reader does not know), before any check runs. The message does not say "newer": if an export that used to verify is refused this way, update the verifier | verifies: check 2 recomputes the table, check 11 reads the reports |
  | A `replay.run` event and the table left out | check 2 fails by name (`RESERVED_EVENT_TYPE`: the event is reserved in the older vocabulary) | check 2 fails (`missing from the export`) |

- **0.7.0** (with the ledger's adapting recommendation) reads `item.observed.patternFields`
  (`{ mutuals: 'yes' | 'no' }`) and makes check 10 exact about the pattern key: it must be
  the key the item's own row gives, mutual line included. Until now either value of
  `mutuals` was accepted, since no event said it. No ledger has written a pattern key, so no
  stored export changes its result; an export with none verifies as under 0.6.0. After the
  review of 12/3, still 0.7.0 (nothing had been released under that number): check 10 also
  follows core's changed rules for a decided case, the sticky trigger guard, the cap of a
  key and the table of actions that may be shown first, and reports `PATTERN_KEY_UNLISTED`
  and `PATTERN_KEY_MISSING` (see "Check 10").

- **0.6.0** (after the review of the ledger's outcomes endpoint) changes how check 8 dates
  a `no-reply` (the ruling's own due time, never a card's; `DRAW_DUE_NOT_RULINGS` for a
  `check.drawn` whose `dueAt` is anything else) and follows core's rule that a mismatch which
  can no longer be asked about is left out (check 9, the counts). No ledger has written an
  `outcome.observed` or a `check.drawn`, so no stored export changes its result. Every export
  with neither verifies as under 0.5.0.

- **0.5.0** (after the review of the ledger's sampler) reads vocabulary version 2 (version 1
  and the event `epoch.abandoned`; a header that says 1 and a file that holds that event is
  refused by name) and `item.observed.manifestListed`. Check 3 recomputes `in-view` and
  `unlisted` and names abandoned epochs. Check 9 is wider: no `card.opened` or `card.updated`
  names any ruling of a silently ruled item and observation while its check is hidden
  (`CARD_WHILE_CHECK_HIDDEN`; a held card excepted). The counts gain `abandoned`; a check
  may carry `unverifiable`. Every export 0.4.0 verified still verifies, with one exception
  that no ledger has written: a format-3 file with a draw on an item that carries no
  `manifestListed` now fails check 3 (`DRAW_NOT_ELIGIBLE [unlisted]`).

- **0.4.0** reads export format 3 and checks 3, 8, 9 and 10 (outcomes and the silent tenth).
  It reads the four events that were reserved names before (`outcome.observed`,
  `check.drawn`, `epoch.opened`, `epoch.closed`), the verdict `silent`, and the optional
  fields of `verdict.issued` (`patternKey`, `evidenceAction`, `shownAction`, `shapedBy`) and
  `card.opened` (`ask`).

  | Export | 0.3.0 and earlier | 0.4.0 |
  | --- | --- | --- |
  | Format 1 or 2, nothing new in its events | verifies | verifies. Checks 1 and 2 print the lines they printed. Check 3 now runs and says `no epoch in this log: nothing to redraw` (it said `not in this version`); checks 8, 9 and 10 are three new lines, each with nothing to check |
  | Format 3 | refused by name: `a newer export (format 3): this verifier reads formats 1, 2. Update the verifier` | verifies |
  | Format 1 or 2 with an outcome, a draw or an epoch in its events | fails check 2 at the first such event (a reserved type) | fails check 2: the rows have no table in that format |
  | Format 4 or later | refused by name | refused by name: `a newer export (format 4): this verifier reads formats 1, 2, 3. Update the verifier` |

  The JSON report gained optional fields: on a check `code`, `failures`, `failureCount` and
  `pending`; on the report `measures` (format 3 only). Nothing was removed or renamed.

- **0.3.0** reads shown cards (T4 P4). A verdict whose `showsRuling` is true means the card
  showed its ruling from the start: such a card may be marked done (`card.acted`) with no
  blind answer, its expiry drops no check, and a blind answer on its ruling is refused, as is
  a held verdict that shows its ruling. No payload and no fold row changed shape, so every
  export 0.2.0 reads, 0.3.0 reads the same way.

  **Which verifier reads which export.** The export format is still 2: T4 P4 did not bump
  it (review of T4 P4, L6). A bump would have made 0.2.0 and earlier refuse EVERY new export
  with `not a readable export (formats 1, 2): formatVersion: ...`, which does not say
  "newer", and would have refused exports that hold nothing new. Without the bump:

  | Export holds | 0.2.0 and earlier | 0.3.0 |
  | --- | --- | --- |
  | No shown card (everything before T4 P4; a plane whose cards are all blind) | verifies | verifies, the same way |
  | Shown cards that are only open, deferred, parked or closed with No | verifies (it reads `showsRuling` as a field it has always carried) | verifies |
  | A shown card marked done | fails check 2 at that `card.acted`, by seq: `marked done before its blind answer` | verifies |
  | A shown card that expired | fails check 2 at that `card.expired`, by seq: `checkDropped must be true` | verifies |

  (A verifier before 0.2.0 does not read T4's draft counts at all: see 0.2.0 below.)
  So an older verifier fails a new export only at a shown card's mark or expiry, as a fold
  error at that event, and the message does not name the cause: if you see either message,
  update the verifier and run it again. From 0.3.0 on, an export of a format newer than the
  verifier reads is refused by name before anything else (`a newer export (format N): this
  verifier reads formats 1, 2. Update the verifier`), so a later format bump fails cleanly.
- **0.2.0** reads rulings that carry the two draft counts (`hasContextNote`,
  `unsourcedMarks`) and refuses the combinations the wire refuses (marks counted on a
  ruling with no draft; either field on a `null` answer). When an event's payload has a
  key this version does not know, check 2 fails at that event's `seq` and names the key
  (`unrecognised key(s): …`, keys only, never a value; a key that is not a plain identifier
  is printed as `<other>`). That is what an export from a newer ledger looks like to an
  older verifier: update the verifier and run it again.
- **0.1.0** fails such an export at check 2 with `BAD_PAYLOAD: ruling.recorded: <payload>`
  and no key. If you see that line, the export is probably newer than the verifier.

The export header carries no revision an older verifier could compare. The header is strict
and its versions are exact, so a new header field or a higher number would make every older
verifier refuse every new export, including the ones it can read today.

## License

Apache License 2.0.
