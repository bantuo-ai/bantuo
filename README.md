# Bantuo

Bantuo is a decision inbox for builders who run agents. It sorts what needs you across your
inboxes (starting with LinkedIn; email and X to follow), drafts the replies, and records what you
then do with them, where it can see it, so its calls can be checked against yours. It never sends, posts, likes or connects for you: you make
every send by hand. (Reading does leave traces: opening a LinkedIn conversation may show the other
person LinkedIn's "Seen" receipt, and what leaves your machine is set out in the edge's README.)
It runs as a Claude Code plugin on your machine.

**Status:** pre-release. The code arrives here as it is built, milestone by milestone, starting
with the ledger (T1). This repo is the build log: each milestone lands as a pull request, and
every number we publish about Bantuo can be re-run with the verifier in this repo. Re-running
it checks that the log follows its own rules and, with the edge's receipts, what the edge
sent. It does not prove a number to a stranger: see "What the edge's receipts show".

## What is here (as it is built)

| Package | What it does |
| --- | --- |
| `packages/core` | Shared types, the event vocabulary, and the code checks every package uses |
| `packages/edge` | The Claude Code plugin: reads your inboxes, extracts, rules, drafts. Whole message bodies stay on your machine. For each item the hosted ledger is sent the sender's name as the page shows it (and a handle or profile link when the page gives one); for a held item, also the span that held it; for an item that is not held, also short fields, short quoted spans and an excerpt of up to 280 characters; with drafting on (off by default), the draft, a context note and the quotes its facts come from. Stored encrypted. The edge's README says exactly what |
| `packages/packs` | One pack per channel: how to read and normalize it, its rules, and its development planted cases |
| `packages/verify` | The open verifier: checks an exported ledger against the rules it claims to follow |

You can read every line that touches your inbox and run the edge in local-only mode, where it
sorts and drafts and settles nothing.

## What the edge's receipts show, and what they do not

With witnessing on (off by default), the hosted ledger answers each request of your edge with
a receipt: the hash of its log at that point. Your edge keeps its own record of what it sent
and of every receipt. The verifier checks the ledger's log against that record (check 7,
`--receipts`).

**Testers:** start from the edge README's sample config, which turns witnessing on (`"witness": { "enabled": true }`), and
send your receipts file (`bantuo-edge receipts export --out receipts.json`) together with your exported log, made at the
same sitting. Without the receipts file the verifier can only read the ledger's word.

Witnessing is built and switched off everywhere: it has not yet run against a live ledger.

What can be said:

- Your own computer keeps a record of what it sent and of every head the ledger gave it.
  The verifier checks the ledger's log against that record.
- From your first receipt on, the ledger cannot remove or change anything your edge sent, or
  anything at or before your edge's newest receipt, without check 7 showing it: a failure, or,
  where a restore or your own `witness gap` row excuses a stretch, a PARTIAL that names it.
  Only with your receipts file, and only up to your edge's newest receipt. (A cut export may
  withhold, for a while, what comes after its cut, but not change it: while the cut is fresh,
  check 7 passes. See "A cut export" below.)
- In a log whose ledger gives receipts, a new item's id comes from a value your edge chose,
  and a ruling is drawn only when its item was sent after a receipt that covers the week's
  seed. With your receipts file the verifier checks both: the ledger did not choose the ids
  that decide which items are drawn.
- When the ledger does not take something your edge sent, and the verifier cannot work out
  from the log that refusing it was right, it counts it against the ledger in the counts it
  prints (PARTIAL `SENT_NOT_TAKEN`; `SENT_WAITING` while it may still be on its way). Never
  a FAIL.

What cannot be said:

- "Nobody can shape the number." A ledger working with a modified edge can: the edge is the
  witness.
- Anything about a log whose person is also its operator. Our own published rate is
  witnessed by our own edge. A stranger gains nothing from those receipts. Only a public
  anchor (not built), or someone else's log, changes that.
- "Your answers are proven yours." Your answers on the ledger's pages are shown to you, not
  signed by you.
- "Times are proven." They are compared with your computer's clock where a receipt pairs
  them, and a disagreement is a flag.
- "A third party can verify your log." Without your receipts file they get PARTIAL. With it
  they are trusting your file: receipts are not signed.
- Anything about a replay. Only the edge can re-run one; receipts do not touch it.

Each limit, with the codes the verifier prints, is in `packages/verify/README.md` ("What a
pass means, and what it does not", and "Check 7").

## A cut export: what it shows, and the release order

While something must stay hidden from you (a silent check, a spot-check card), the hosted
ledger cannot hand you its whole log. It hands you a CUT export: the log up to a week's
edge before the oldest hidden thing. With your edge's receipts file the verifier binds what
the cut holds and, while the ledger answers your edge, bounds how old it may be. A silent
ledger or an idle record gives `CUT_NOT_BOUNDED`: PARTIAL for as long as it lasts, never a
pass. With that file, a cut can delay what you see; it cannot change what your edge sent
and was given a receipt for. It binds nothing before your edge's first receipt, and not your
own answers. Without the file, nothing binds the cut.
What it does not show is stated, item by item, in `packages/verify/README.md`, "A cut
export". Every claim we make about it is held to that list.

The order is fixed: the verifier first (0.16.0 or later reads a cut export; a 0.14.0
verifier refuses a receipts file that has `exportedAt` or an `earlier-record` row; the one to
publish is 0.17.0, below), then the edge, then the ledger's switch that hands out cut
exports. Until all three are out, no one is given a cut export.

## The copy guard: what it catches, and what it does not

A copy of the edge's data folder that goes on sending with the same sign-in (a new computer
set up from the old one while the old one still runs, or a folder put back from a backup)
leaves your record with a stretch it cannot vouch for. With the copy guard on (off by
default), the edge asks the ledger, before it sends, for the newest request of this sign-in
it holds. If this folder has no record of that request, the folder is refused and sends
nothing new until you say what happened; the message names each case and what it costs.

Its limits. It catches a copy at its second move, not its first. It works per sign-in. It is
a check, not a lock: two folders sending at the same instant both go through. The ledger can
answer it falsely: a false "behind" stalls the edge and asks you for a gap row, at a moment
the ledger chooses, and the stretch a gap row excuses is not vouched for. So the verifier
reads that stretch by two rules: a hold there hides no draw, and an outcome there scores
nothing by itself. One forgery there is stated, not closed: a forged change of a message
thread can keep ONE check out of the headline, only a check whose outcome is a reply on the
thread, and the lower bound keeps it. The verifier cannot tell a gap row the ledger prompted
from one you chose. Each limit is stated in `packages/edge/README.md` ("The copy guard") and
`packages/verify/README.md` ("The gap-site rules").

The order is fixed: the verifier first (0.17.0), then the edge, then the ledger's switch,
then the edge's.

## What is not here

The hosted service that keeps your ledger and decides what may settle stays private, along with
the held-out planted cases used to test rulers (published, a ruler could be tuned to them),
keys, and anyone's messages. No defense in this repo depends on the code being secret.

## Contributing

Issues are welcome. This repo is mirrored from the place Bantuo is developed, so a pull request
is adopted there first and then appears here.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
