# @bantuo/edge

The part of Bantuo that runs on your machine, as a Claude Code plugin. A sweep reads your
LinkedIn invitations, notifications and the conversations owed a reply (unread, or read with
the other person's message last), extracts and rules each item, and
posts to the Bantuo ledger only what the ledger needs: item digests, short fields, quoted
spans of at most 280 characters, rulings and holds. **A message longer than 280 characters
never leaves the machine whole. A shorter one may leave whole, as its excerpt.** Each item
that is not held sends one excerpt: its first 280 characters, cut by code (never by a model)
for the blind card (T3). The quoted spans sent with it never overlap the excerpt or each
other, and the excerpt and spans together never cover all of a longer body; the ledger refuses a digest whose excerpt, spans and fields together are over 1,680
characters. A held item sends no excerpt and no spans, and its hold quotes the instruction
only when it has an exact quote of it; otherwise the hold carries a keyed hash and the
offsets of the stretch it points at, no text. With drafting on, the draft, its context note
and the short quotes its facts come from leave too ("Drafts", below). The item's party line (the
sender's display name as the page shows it, and a handle or profile link when the page gives
one) is sent for the card too, held items included; the ledger stores it encrypted. Every request body the edge
sends is written to a settled log you can read.

**Drafting is off by default.** Turned on (`draft.enabled`), the sweep also drafts a reply for
a message or a comment that is owed one, and posts with the ruling: the draft (at most 2,000
characters), a context note (at most 600) and short quotes that say where each fact in the
draft comes from (at most 1,200 characters in all). See "Drafts" below for exactly what is
read, what leaves and to whom.

**Observed outcomes are off by default.** Turned on (`outcomes.enabled`), the sweep also
looks, in code only, at what became of the rulings it posted earlier (a reply sent, no reply
by the due date, an invitation accepted or gone) and posts the outcome's name, where it was
read, a whole-second time and, for a reply to a drafted ruling, a class and a distance. Never
the text you sent. See "Observed outcomes" below.

Status: T2, shadow only. Rulings are recorded and never acted on; LinkedIn executes nothing.

## How a sweep runs

The orchestrator is plain TypeScript. It decides which pages are read and when, and starts
each agent step as its own `claude -p` process with a fixed tool list:

| Step | Runs as | Can reach |
| --- | --- | --- |
| Preflight | code | the checkpoint stop file, `claude auth status`, the keychain, the plane's plan |
| Read | one `claude -p --chrome` per page | open ONE URL once, read its text or structure, find an element, on the one tab it opened. Nothing that clicks, types, runs a script or opens a tab. Every call is approved before it runs |
| Normalize, code checks | code | the local store (SQLite, sealed with AES-256-GCM under a key in the keychain; 90 days) |
| Screen | code | the instruction screen (`src/screen.ts`): a hit is held, and no model sees the item |
| Extract | one `claude -p` per item | no tools, no MCP servers |
| Rule | one `claude -p` per item | only `get_rules`, `get_precedents`, `get_party_history` (this package's read-only MCP server); never the body |
| Validate, post | code | the plane's seat API |
| Threads (off by default) | one `claude -p --chrome` per conversation, then code | the reader's one page; the local thread store |
| Summarize (threads only) | one `claude -p` per thread | no tools, no MCP servers; the summary stays on this machine |
| Draft (off by default) | one `claude -p` per reply, then code | no tools, no MCP servers; the fact check, the cleaning and the screen are code |

**The startup check.** Each process's first event reports what it can reach. The step is
refused (killed before it does anything) unless:
- its Claude Code version is **2.1.334 or later** (`MIN_CLAUDE_CODE_VERSION`, compared part by
  part as numbers; a pre-release of 2.1.334 is below it). An older or unreadable version is
  refused `VERSION_TOO_OLD` or `BAD_INIT`, and the summary tells you to update Claude Code;
- its tools and MCP servers equal the step's allowlist exactly, its model is the pinned one,
  and its permission mode is `default`;
- every plugin it loaded is built in, its source exactly `<name>@builtin`, or is named in your
  config's `allowPlugins`. Any other plugin is refused `PLUGIN_NOT_BUILTIN`, by name.

Any refusal stops every agent step for the rest of the sweep.

**Claude Code versions.** Claude Code updates itself, so the edge does not pin a version: any
version at or above the minimum runs. The tools, MCP server, model and permission-mode checks
are the real guard, whatever the version. `src/startup-check.ts` keeps a record of the
built-in plugins each version reported (`KNOWN_BUILTIN_PLUGINS`), and the sweep reports
against it, without refusing:
- a `@builtin` plugin no known version reported is allowed, and the summary and run record
  say `WARNING: new built-in plugin <name> on Claude Code <version>: allowed by its @builtin
  source; review`. Check it against the Claude Code docs. A tool such a plugin adds is still
  refused by the tools check;
- a version not on the record is noted as information.

Some built-ins appear only in some processes: a built-in mod such as `cc-plugin-easel` (on by
default for subscription sign-ins) shows up in one `claude -p` and not the next on the same
version.

**Plugins that are not built in** (an organization-managed plugin, say) are refused by
default: a plugin can carry hooks that run code whatever the step's tools, and no per-process
flag turns a managed plugin's hooks off. To allow one, review it and name it in
`allowPlugins`. A name there passes with any source, and every sweep's summary lists it:
`allowed by your config: <name> (<source>)`.

The extractor runs with `--safe-mode`. The reader and the ruler run with `--restricted`
instead, because `--safe-mode` also drops the MCP servers `--mcp-config` names (seen with
Claude Code 2.1.334), and each of them needs one: the ruler its rules server, the reader its
permission server. `--restricted` ignores your user, project and local settings files, so no
hook, plugin or allow rule from them applies; the startup check still refuses any plugin
that is not built in or allowed.

**While a step runs**, every tool call must be on its allowlist. The reader's calls must also
follow its rules: the pinned browser first; then exactly one `navigate`, to the page it was
given, with input `{ url, tabId }`; then reads (`get_page_text`, `read_page`, `find`) only on
that tab and only after the navigate's result arrived. The page text is taken from a read on
that tab after that navigate, from the tool result in the stream, never from what the model
writes. **On a thread page the text must also come after the structure** (12/12, #12390): the reader
calls `read_page` first and `get_page_text` after it, because LinkedIn draws the conversation pane a
few seconds after the list. Text read before the last good `read_page` never counts; a thread page
with none after it gets `NO_PAGE_TEXT`. List pages keep the old order. **The structure may itself come
too early** (12/12, #12411), so on a thread page the reader may read it again, up to **3** `read_page`
calls in all, until a *button* line of the structure names "message actions" (the messages' actions
buttons; words in a text node or a list row's preview do not count, L1). It has no sleep tool: each
call's own time is the wait. A **4th `read_page` is refused before it runs** (`READER_RULE`), which ends
that thread's read. The reader only decides when to stop reading; whether the pane is there is the
pack's own title check and the parse, and a pane that never shows stays `thread_no_pane`. The summary's
`thread pane wait` line gives, per thread, the structure reads taken and whether the pane showed. A reader that breaks a rule is killed (`READER_RULE`, `BROWSER_PIN` or
`TOOL_REFUSED`). On a list page, any other reader failure (a timeout, an error, no page text)
stops LinkedIn reading for the rest of the sweep too. On a thread page, a failure ends only that
thread's read; the next thread is still tried, up to the sweep's limit on failed thread pages.

**Approved before it runs.** The reader runs with `--permission-prompt-tool` pointed at this
package's permission server (`src/permit-mcp.ts`), with nothing on `--allowedTools`, and with a
session setting (`permissions.ask`) that names each reader tool, so Claude Code asks before
every call. Without that setting, Claude Code runs a tool it treats as read-only (such as
`list_connected_browsers`) without asking, and the reader is refused. The server relays each request over a Unix socket to the
orchestrator, which answers from the same rules it applies to the stream: it waits until the
stream has shown that exact call (Claude Code writes the call before it asks), and allows it
only if the rules passed it, with the same input. A refused call never runs. A tool result
for a call that was never allowed kills the reader (`PERMIT_MISSING`), so the check cannot be
off without notice. The stream watch stays in place as the second layer.

**Holds.** Before any model reads an item, a small code screen looks for text shaped to steer
a model ("ignore previous instructions", "system prompt", "you are now", role markers, chat
template tokens, tool URLs, long base64 runs; the list and its reasons are in
`src/screen.ts`). The text is read as written and as it reads: with zero-width and other
invisible characters taken out (the Hangul fillers and the blank Braille pattern too),
compatibility forms made plain (NFKC: full-width `ｉｇｎｏｒｅ` is `ignore`), a line or
paragraph separator, vertical tab or form feed read as a line break, and a Cyrillic or Greek
letter that looks like a Latin one read as that letter (a small fixed table, used for this
screen only, never to match a link, a name or a source). That holds everywhere incoming text
is screened: an item's row, every message of a conversation and the joins of them, a
thread's summary, and what the drafter is about to be given. A hit found only as the text
reads is mapped back: its hold carries the stretch of the row's text the match came from,
hidden characters and all (at most 280 characters), so you see what triggered it. Not
covered: look-alikes outside that table, and a letter with a combining mark on it. A hit is held on the plane (reason
`trigger`) and no model ever sees the item. When the extractor flags such text itself, the item is held too (reason `instruction`)
and no later step reads it.

**Refs.** An item's ref built from what the page shows (a follower's name) is an HMAC under a
key derived from your store key, never a plain hash of the name: the plane cannot confirm a
guessed name, and the same person has different refs on different machines.

**Content hashes.** The hash that says whether an item changed is keyed the same way (see
"The content hash is keyed" below): nobody without this machine's key can check a guessed
text against it.

**Page shapes.** The parsers are structure-first: items come from the elements of the page
structure (`read_page`: a conversation row, an invitation card, a notification card), never from
lines of the page text, so an invitation's note, a comment or a preview cannot pose as another
item. The page text gives each item's body, located exactly once and in order. An element that
does not fit is skipped and counted alone (`itemSkipped`: `item_shape`, `item_no_link`,
`item_text_not_unique`, ...); a section is dropped (`parse_ambiguous`) only when its container
is not in the structure or the structure is unusable. The run record also names the layout
each page was recognized as, the entries of kinds outside the manifest (`parseSkipped`), and
`layoutDrift` when LinkedIn's layout may have changed (including when an older layout read
the page as a fallback); the summary says so in one line. None of these is sent to the plane.
To fit a parser to a changed layout, see "Diagnostic capture" below and "Patching a layout" in
the `@bantuo/packs` README.

**The ruler's answer.** One JSON object with exactly five keys. A `settle` cites one of the
spans it was given by its index (`{"kind": "quote", "spanIndex": N}`), and the edge puts that
exact input span in its place; a span that is not one of the input spans exactly (text and
offsets) makes the answer `null`. An answer that is not valid becomes `null` with a code
naming what failed (`EXTRA_KEY`, `MISSING_KEY`, `BAD_BASIS_SHAPE`, `SPAN_NOT_FROM_INPUT`,
`TYPE_OUTSIDE_PACK`, ...), taken from the answer's shape, never its text; the run record
(`rulerInvalid`) and the summary (`ruler invalid: ...`) count them. A few slips are fixed
instead, and counted (`rulerNormalized`): a reason over 140 characters is cut, a confidence
written as a numeric string is read as its number, a code fence around the JSON is ignored,
and a basis given with an answer other than `settle` is dropped (escalating needs none). A
`settle` with no basis is not valid (`MISSING_BASIS`): a downgrade must quote.

**Edge validation.** A ruling's quoted basis must be exactly the body's text at its offsets
(`checkSpan` from `@bantuo/core`); otherwise the answer becomes `null` with
`SPAN_NOT_IN_BODY`, and the span is dropped.

**When the plane is away** (unreachable, or the seat refused), the sweep reads nothing: no
reader starts, no model is called, the run record says why, and the next sweep catches up. A
post that fails is retried with the same body (so the same idempotency key) three times, then
kept for the next sweep.

**The pinned browser.** The reader may use only the browser named by `chromeDeviceId`, and a
sweep refuses to start without it. The orchestrator watches every reader tool call: the first
browser call must be `select_browser` naming exactly that id (after an optional
`list_connected_browsers`), its result must succeed, and no other tool may run before that
result arrives. A second select, another id, any other input, or any tool off the allowlist
kills the reader with `BROWSER_PIN` (or `TOOL_REFUSED`): its output is discarded and no
further reader or agent step runs that sweep.

**LinkedIn pacing.** Before every page load the sweep runs your pacing command and waits for
it to print `READY`. If your checkpoint stop file exists, the sweep refuses to start and
reads nothing. A login wall or checkpoint writes the stop file, runs your report command and
stops LinkedIn for the run. A wall is read only from where the tab ended and from the page's
first few lines, so a message preview that mentions "unusual activity" is not one.

**The run record** (`<dataDir>/runs/<sweep id>.json`) holds counts, codes and stop lines. The
folder is 0700 and each file 0600, set again on what is already there when a sweep starts.
Like the settled logs, run records older than `retentionDays` are deleted when a sweep starts
(counted as `runsPurged`), and the folder is excluded from Time Machine. The data folder itself
is 0700, and `store.sqlite` with its `-wal` and `-shm` files is 0600 (GAP-195). A
failure of a step whose model has read other people's text, or text made from it (the
extractor, the summarizer, the drafter, the ruler), is recorded by its code and fixed words
only, never its detail: the detail can hold text the model chose, such as the name of a tool
it tried to call. The reader is recorded the same way once its page has loaded (it has then
read the page), and always when it was killed for a tool off its list (`TOOL_REFUSED`: the
detail is the tool's name, which the model chose). A reader refused before its page loaded keeps its detail: it has read only
the edge's own prompt, and the detail says what the edge refused.

**The settled log** gets a `sent` line, with the exact body, before each request goes out,
then an `outcome` line with its status. A body that may have left the machine is listed even
when no answer came. It is a plain-text copy of what was posted, so it is kept as the
diagnostic captures are: the folder `<dataDir>/settled` is 0700 and each file 0600 (set again
on what is already there when a sweep starts); **files older than `retentionDays` are deleted
at the start of every sweep** (the same number of days the local store keeps an item, 90 at
most; the summary says how many went); and on macOS the folder is excluded from Time Machine
(`tmutil addexclusion`, as for captures). If the exclusion fails the sweep still runs and the
summary carries a warning. What text it holds: for an item that is not held, its digest (the
party line, the fields, the capped spans, the excerpt); for a held item, the hold's span;
**with drafting off, nothing of a thread; with drafting on, the draft, the context note and
the marks' quoted sources of each ruling that carried them, and nothing else of a thread.**

**Threads.** Opening a thread marks it read on LinkedIn, so `reads.maxThreads` is 0 by default
and the sweep opens no thread.

**Opening a conversation may tell the other person you saw it (GAP-206).** LinkedIn sends a
"Seen" read receipt when a conversation is opened, under YOUR name, and the sweep opens
conversations in your browser, signed in as you: a thread read (only with `reads.maxThreads`
above 0), and the one conversation the messaging list opens when it loads (`mayMarkRead`,
below). So the other person may see that you read their message when it was only the sweep.
Whether the sweep's page load actually sends the receipt is not yet measured on a live run (see
"Not yet proven on a live run"). If you do not want that, turn read receipts off in LinkedIn
(Settings, Data privacy, Messaging experience, Read receipts and typing indicators) before you
turn thread reading on; with receipts off, LinkedIn sends none and shows you none. The summary
says it whenever a thread was opened.

With thread reading off (the default) a DM item is its row on the messaging list. A row is an item
when it is unread, or when it is read and its preview shows the other person wrote last (a
preview starting `You: ` or `You sent` is your own last word, and is normally not; see "Your own
last word" below). A sponsored row is
never an item; it is known only by the `Sponsored` badge node LinkedIn puts in the row's
structure, never by its text. InMail rows, and rows whose preview starts `Draft: ` or mentions
"Sponsored" or "LinkedIn Offer", are ordinary rows (founder decision 12/10: a sender writes the
preview, so a text rule let a sender hide a message from the screen). A read row whose last speaker cannot be told from its preview
(`You reacted …`, a group conversation) is not an item either; the run record counts it as
`speaker_unknown`. Each DM item carries the fields `unread` (`yes`/`no`) and `last-speaker`,
which go to the plane as digest fields and to the ruler. Loading the list
itself opens one conversation; the run record's `mayMarkRead` names it (the thread the tab
ended on, else the list's top row, else "unknown"), by thread id and item ref, never by name.

**Your own last word (since 12/11).** A read row whose preview starts `You: ` or `You sent` is
carded only when its conversation is one the edge has never stored: typically a first DM you sent
from LinkedIn itself. The card says "The list shows your message as the latest here (read from the
list, not checked)": the preview is text the other person can shape, so the card claims no more
than that. Bounds:
- The first sweep with this build counts the "You:" rows already on the list and cards none of
  them.
- At most three such cards a sweep (`SELF_CARDS_MAX`), worked after every other item.
- Never for a person on the cutover skip file (`draft.skipFile`); the summary counts those rows as
  `skipped (console)` and the edge remembers them, so they are not carded after the person leaves
  the file either.
- The ruling on such an item never settles (`SENDER_UNVERIFIED`), so a spot-check never draws it.
- Two rows showing the same name each get their own card, labelled as sharing a name.

**Known limit: known by display name.** List rows carry no thread link, so the edge knows a "You:"
row's conversation by the name the row shows, not by the conversation itself. A stranger who takes
the display name of someone the edge already knows (stored from any earlier item, or remembered
from a "You:" row) has their "You:" row treated as already known and not carded. The skip-file
match is by name too, because a list row shows no profile link. The harm is low, since it is your
own last word and the conversation is still on the list. It becomes per-conversation once rows
carry a thread id. Also rare: if the skip file is refreshed between your first DM and the next
sweep, that conversation gets one card.

**Reading a thread (T4 P2, only with `reads.maxThreads` above 0).** The live list's rows carry
no link, so a conversation is opened by address, with no click: the messaging search for the
row's sender (`/messaging/?searchTerm=<name>`). **That is the only way a conversation is
opened** (changed 12/4, second look, E5). Before, turning thread reading on also armed an
older path: a row that carried its own thread link was opened at that address and its page
TEXT was read by a parser that guessed (the first line shaped like a message head was the
start, any name but `You` the sender). No row of the live list has such a link, so it never
ran on a real page; it is removed all the same. The sweep now never reads a page paced as a
thread, whoever offers it; a row with its own thread link is still an item (its list row) and
gets no thread read. `pacing.threadCommand` is therefore not called by anything today (the
key stays in the config).

**What reading a thread sends, and where.** Said plainly, before you turn it on:

- **Thread text is sent to the model provider.** The reader process loads the conversation
  and the page's text passes through it; the summarizer is given the stored messages. Both
  are `claude -p` processes, so the text goes to the model API, exactly as the list pages'
  rows already do. "Nothing of a thread leaves the machine" below means: nothing goes to the
  Bantuo plane, the settled log or the run record. It does not mean the model never sees it.
- **The sender's name goes into LinkedIn's own message search address**
  (`/messaging/?searchTerm=<name>`), as if you had typed it into the search box. LinkedIn sees
  that search. Every character of the name is percent-encoded except ASCII letters and
  digits, and the address is in the reader's prompt (on stdin), never on a command line.
- **`sweep --capture` keeps whole conversations in plaintext for 48 hours** (with outcomes on:
  the outcome read's pane, with the text you sent, and the connections page too)**.** A capture keeps
  each page as read, and a thread page is the whole conversation that loaded. See "Diagnostic
  capture".

- **Which.** The conversation of a DM row that is new or changed in this sweep and where the
  other person spoke last, most recent first, up to the cap. The rest wait in the local store
  for the next sweep; the report counts them. A row the instruction screen already held is not
  opened. An unchanged row is never opened again. A name is searched for only when it is 3 to
  80 characters, well-formed, on one line, with no control or format character (bidi marks,
  zero-width characters), and no other row of the list has it (every row the page's structure
  lists counts, also one the parser skipped or one with no message yet: changed 12/4, E4).
- **How.** One reader process per conversation, under the same rules as any page (one
  navigate, to exactly that address; the pinned browser). It is a full page load, so it takes
  the list pacing command (`pacing.command`), not `threadCommand`, and it counts in the model
  budget. Thread pages are read after every list page.
- **Walls.** On a thread page a login wall or checkpoint is read only from the address the tab
  ended on (its path, on LinkedIn's host) and the page's title, never from a line of the page
  text: the page's first lines are the narrowed list, and its first row is the sender's name.
  The title counts only when it IS a known wall title (compared whole, case-blind, with or
  without ` | LinkedIn`), not when it merely holds such words: a title can carry a name too.
  A sender named "Security Verification" does not write the stop file; a real checkpoint
  address does. A thread page that is not the messaging page at all (no "Messaging" heading
  in its structure) is taken as a **possible wall**: no stop file is written on that
  evidence, no further thread is opened in that sweep, the summary says so, and the next
  sweep's list pages (whose wall check reads more) decide.
- **When a read fails.** A reader that fails on a thread page, or is killed there for a call it
  made after the page had loaded (`READER_RULE`, `TOOL_REFUSED`: the page's text is the other
  person's and could have caused it), costs that thread's read and nothing else. The next due
  thread is tried; after two failed thread pages in one sweep no further thread is opened.
  The items already read are extracted and ruled as usual. Everything else stops every agent
  step, exactly as on a list page: a reader refused at startup, a break of the browser pin
  (`BROWSER_PIN`), a missing permission relay (`PERMIT_MISSING`), and any kill before the
  navigate's result arrived (nothing of the page had been seen, so the page did not cause
  it). A wall still stops LinkedIn for the run.
- **Back-off.** A thread whose read failed twice is skipped for 24 hours from its last
  failure, then gets one attempt per 24 hours. Only a read that is stored resets the count. A
  change of the row does not: the sender changes the row by writing again, so a count that
  started over with every new message could be kept at zero by the sender. The summary
  counts these threads (`thread_backoff`). A read that a check refuses (`thread_mismatch`,
  `thread_row_mismatch`, `thread_group`, `thread_ambiguous`, `thread_other_conversation`, any
  other) counts as a failed read too: a sender whose pane is refused every time does not take
  one of the sweep's thread reads every time their row changes.
- **Checked against the row.** The pane's participant must equal the row's sender exactly, or
  nothing is read (`thread_mismatch`). The pane's newest message must be the other person's
  and its text must start with the row's preview (the list may cut the preview short), or it
  is not the conversation as the row showed it (`thread_row_mismatch`). The FIRST time a
  conversation is bound to a row, the preview must also be enough to tell it by: at least 12
  characters, or the newest message's whole text shown uncut. A row that shows only "Hi" or
  "Thanks" fits the newest message of many conversations under one display name, so it binds
  none (`thread_row_mismatch`; tried again when the row changes). Once a conversation is
  bound, later reads are checked against its thread id and profile instead. A sponsored pane, or a
  pane any part of which does not fit a message's shape or cannot be located exactly in the
  page text, yields nothing either (`thread_no_pane`, `thread_ambiguous`, `thread_no_text`,
  `thread_unreadable`). A thread is never read in part. The conversation that did open is
  listed in `mayMarkRead` by thread id.
- **Who spoke.** By profile link, never by name. A message is the other person's (`other`)
  only when its speaker link is the pane title's profile. It is yours (`self`) only when its
  speaker link is your own profile, which the config names: `self.profileSlug`, the `<id>` of
  `linkedin.com/in/<id>/`. Any other speaker refuses the read (`thread_group`).
  **`self.memberIds`** (12/13): LinkedIn links your own messages in a conversation by your member id
  (`ACo…`), not by your public id, so without it every conversation you wrote in is refused as a group
  (`thread_group`). Find it as the `/in/ACo…/` link on your own name in any conversation where you wrote
  (or the address your profile redirects from). Up to 3 ids; only ids starting `ACo`. `replay-threads`
  reads it from the config too.
  **`self.profileSlug` is required when `reads.maxThreads` is above 0**: the config is
  refused without it, with a message that says what to set. There is no guess at who you are
  ("the one other profile in the conversation" could be a stranger).
- **One time per read; never a read across midnight (changed 12/4, E1).** The pane shows
  `TODAY`, `YESTERDAY`, a weekday or a date, and a message is told apart by its day. The sweep
  takes one time before the reader of a page starts, and every such label of that read is
  turned into a date with that time (when the page is parsed, when its messages are stored,
  when a reply's time is compared). If the local calendar day has changed by the time the page
  is parsed, the labels name no one day: the read is refused whole (`thread_day_changed`),
  nothing of it is stored, nothing is counted against the thread, and the next sweep reads
  it. An outcome read refused this way gives no outcome and stays due. (A page that is not the
  messaging page at all is handled as a possible wall first, whatever the day.)
- **Stored, read once, bound to its conversation.** Thread id, participant, the participant's
  profile link, messages in order (speaker `self` or `other`, the time and day as shown, the
  text) and whether the start is missing, in the local store. The participant, the profile
  link, every message and the summary are sealed like an item's body (each bound to its own
  row and column); a message's join hash is keyed and covers speaker, day, time and text. A
  later read for the same item must show the same thread id and the same profile link, or it
  is refused whole and nothing is merged or replaced (`thread_other_conversation`): another
  conversation under the same display name never becomes part of this one. A later read adds
  only the messages after the newest one held; when the place to join cannot be told (none
  fits, or more than one), nothing is guessed: a read that shows the conversation whole
  replaces what is held, a partial read is appended with a gap mark, leaving out the messages
  already held (by hash). A message that is not held is never dropped. At most 200 messages
  are kept per thread: beyond that the oldest go and the thread is marked as missing its
  start, so reads that never join cannot grow the store without bound. A thread goes when
  its item goes (the 90-day rule). A thread read never changes its item: same ref, same body,
  not new, not changed.
- **On the clock of the machine, moved when the machine moves.** LinkedIn shows a message's
  day and time on the viewer's clock, so after a change of time zone (a trip) the same message
  shows another time, often another day, and would no longer join what is held. Each thread
  keeps the zone of the reads that stored it. A read in another zone first moves every held
  message whose day and time can be told to that zone: the same instant, written as an
  absolute date and a time in the form it was shown in, its join hash made again from them (and
  the screen's record of a hit on it following it). Then the read joins as any other: nothing
  is stored twice and no summary is made again for it. A message with no day to tell is kept
  as it was. A thread read during which the zone changed is refused like one across midnight
  (`thread_day_changed`). `bantuo-edge thread-zone status` counts the threads per zone;
  threads stored before the zone was kept have none and are not moved until
  `bantuo-edge thread-zone set-unknown <zone>` says the zone they were read in (run it before
  the first sweep in another zone; a read that joins or replaces such a thread also gives it
  its zone, a partial read that does not join leaves it unknown). What else names a message by
  its hash follows it: an outcome watch's anchor and a kept draft's `draftFor`.
- **The party's member id (party keys P2, 12/20; founder's option a1).** The messaging list's
  rows carry no profile link, so a conversation's one stable identity, the other person's
  LinkedIn member id (`ACoAA…`, 39 characters), comes from its pane: from the pane's title
  link only (and the participant's own message links, which must agree), its case kept, never
  from a card, a shared post or another speaker; several different ids give none, and a vanity
  title gives none. On a FIRST bind (no conversation held for the row yet) it is taken only when
  the search's list shows exactly one conversation under that name (another one under the same
  name could have been bound by a copied opening). It is kept sealed with the thread
  (`thread.member_enc`); the FIRST id is kept, and a later read naming another drops it for good
  (counted `conflicts`). **Nothing changes before the person's party-keys switch is on:** a DM's
  digest carries the id (as `party.profileUrl`) only when the ledger's plan says both
  `capabilities.partyMemberId` and `capabilities.partyKeys` (the switch, from P3b), and only from
  a read stored for the row as it is now (`read_for`, the gate drafting uses), so a row whose
  read was refused (another conversation under the same name, a renamed sender) never carries the
  id held before. The stored item's party, its keyed index, its ref and its content hash are not
  touched, so nothing already sent is observed again. Like the name and handle, the id is in the
  plaintext of the local settled log (the exact POST body), under its retention. The queue does
  not show it as a link on the card (opening it is a profile visit). With the switch on, new
  conversations are read first (all but one slot while a known follow-up is due), and a
  conversation the ledger never took waits for its id while its thread is due a read this sweep
  or backed off, at most `MEMBER_WAIT_SWEEPS` (6) sweeps; then it goes without one (`givenUp`). A
  new message during the wait does not end it (`item.ever_posted`). A held item, a row with no
  thread due (a "You:" row) and threads off never wait (`none`). The summary counts `memberIds`;
  `replay-threads` says how many read panes name exactly one.
- **Screened.** The instruction screen runs on every message of every read; then on the
  read's messages joined, in order: all of them (an instruction split across neighbouring
  messages), and each speaker's messages alone (one split by the other person with your own
  replies, or filler, between the parts); then the same on the stored thread as the
  summarizer would be given it (one split across two reads). Each join is made with a line
  break and with nothing between the messages. Not caught by this floor: a split with the
  same speaker's own filler messages between the parts. A hit holds the item as a hit on its
  row does (the hold's span is cut from the row's text, never the thread's), the thread's
  summary goes and none is made, now or later. The messages that hit are remembered by their
  keyed hash (no text): a later read raises a new hold only when a message that has not hit
  before now hits, alone or in a join. One old poisoned message therefore holds the item
  once, not again with every later message.
- **Holds and the plane's answer.** For a held item the plane's answer to the item post
  decides what happens next. `duplicate` (the plane holds the same content): the hold is
  posted with the plane's item id. `stale` (the plane holds newer content than this machine
  read): no hold is posted against content this machine did not screen; the item stays held
  here, the summary says so, and the next sweep's fresh read decides. A hold the plane
  refuses as `UNKNOWN_ITEM` (it has no such item, so no card): the item id is forgotten, the
  item's bare digest is posted again by the next sweep and the hold after it; on that path
  the item is never extracted or ruled. Any other refusal: the item stays held on this
  machine and the summary says so. These rules hold for every hold, with threads on or off.
- **Summarized.** After the rulings, each thread whose messages were added to gets a summary
  from its own `claude -p` with no tools (the extractor's command line, model
  `models.summarizer`): the stored messages as data, at most 1,200 characters back, screened
  (as written and as it reads) before it is kept. With the budget spent it waits for the next sweep. With
  `reads.maxThreads` 0 no summary step runs: a backlog waits until threads are on again.
  (With drafting on, the summary of a thread that is about to be drafted from is made before
  its draft, ahead of the rulings post.)
- **Nothing of a thread leaves the machine, unless you turn drafting on.** With drafting off
  (the default) no message and no summary is posted, and none
  is written to the settled log or the run record. With drafting on, see "Drafts" below: a
  draft, a note and capped quotes go to the plane, and nothing else of a thread does. The settled log lists every conversation
  opened as a `local` line (`thread-opened`, the page id, which holds no name), and the run
  record lists them in `threadsOpened`. The summary line reads
  `threads: opened N, read N (N message(s) added), waiting N, thread_mismatch N, summaries N`,
  with a line for the other refusals by code, one for thread pages that failed, and one for
  threads backed off. The refusals line gives the pack's reason with each code, for example
  `threads not read: thread_ambiguous 1 (a message's text was not found in the pane's part of
  the page text)`; several distinct reasons for one code are listed with their counts, at most
  three and then `+N more`. A reason is one of the parser's fixed sentences, about the page's
  shape: it is printed only when it is on the pack's allowlist (`shownThreadReason`: the
  parser's own sentences, and the two that name an ARIA role, with a known role), and any
  other reason is printed as `(reason withheld)`, so no name, message text, address or
  headline can reach the line. The reasons, by code, are also in the run record
  (`threadRefusedReasons`, the same allowlist). They are never posted to the plane or written
  to the settled log. (The model provider does see thread text: see "What reading a thread
  sends" above.)

`maxThreads` is 0 by default; the founder's starting value with the drafter is 4. Opening a
conversation marks it read on LinkedIn.

**Drafts (T4 P3b, only with `draft.enabled`; off by default).** For a message or a comment
whose ruling says a reply is due, the sweep writes a draft reply for you to edit and send by
hand. The edge never sends anything.

**What drafting reads and sends, and to whom.** Said plainly, before you turn it on:

- **The model provider sees the drafter's input.** The drafter is a `claude -p` process, like
  the extractor and the summarizer. For a message it is given: the conversation's summary,
  its most recent messages (at most `draft.recentChars` characters, 6,000 by default; yours
  marked as yours), up to five of your own earlier messages in that conversation (for your
  voice), the other person's display name, and the extractor's short fields for the item. For
  a comment it is given the item's own text (the comment and what the notification shows of
  the post) and nothing else. One process per reply: a drafter never sees another item or
  another conversation.
- **The Bantuo plane receives the drafter's output, checked, with the ruling**, and stores it
  encrypted:
  - the **draft**, at most 2,000 characters;
  - the **context note** (where the conversation stands, what the other person wants), at
    most 600 characters;
  - the **marks**: for each fact in the draft, where it comes from. A mark with a source
    carries a quote of at most 280 characters from a message of that conversation (yours or
    theirs) or from the item's text, and says whose words the quote is (`by`: `self` for a
    message you wrote, `other` for the other person's message or the item's text). **At most
    1,200 characters of such quotes leave per ruling in all (the plane refuses more:
    `MARK_SOURCES_TOO_LONG`), and per item in any 24 hours**
    (a sender who keeps writing gets the item ruled, and drafted, again; the second bound is
    for that): in the draft's order, a quote that no longer fits is not sent, and its mark
    stays as a mark without a source. A mark without a source carries no text. **No mark is
    ever left out.**

  Nothing else of a thread leaves: no other message, no summary. The settled log holds the
  exact body of the post as for every post (so, with drafting on, the draft, the note and the
  quotes, in plain text on this machine: see "The settled log" above for how it is kept), and
  a local note per ruling with the lengths and counts (`drafts`: characters of draft and note,
  marks, marks without a source, characters of quotes). The run record and the summary hold
  counts only.

How it works:

- **Which items.** A `dm` or a `comment` whose ruling is not `null` and whose would-be action
  is `reply`. Never an invite or a follower; never a would-be `skip`, `like` or `archive`
  (the spam screen says "no reply": no draft); never a held item, whether the plane took the
  hold or it is held on this machine only; never an item whose thread carries an
  instruction-screen hit, however many clean messages came later.
- **Holds go first.** In every sweep all holds are posted before any ruling. The plane hides a
  draft for an item whose hold it has; it could not hide one that arrived before the hold.
- **A draft rides in the ruling's first post.** The plane stores a draft, its marks and the
  note only from the first post of a ruling. So the order for an item that gets a draft is:
  rule, summarize (when messages were added), draft, fact check, then post the ruling with all
  three. The decision is made once and kept with the ruling in the local store (sealed): a
  post that fails is sent again as it was.
- **A message is drafted from its stored conversation**, and only when that conversation was
  read for the row as it is now, is bound to a profile, carries no screen hit and ends on the
  other person's message. A conversation too long to give whole needs its summary, up to
  date. **While the conversation's read is still waiting** (over `reads.maxThreads`, a failed
  read, backed off) **the ruling's post is held back, for at most two sweeps**; after that the
  ruling is posted without a draft (`given up`). The two sweeps are counted per item, and only
  a stored read starts them over: a sender who keeps writing cannot keep their own card back.
  With `reads.maxThreads` 0 a message is never delayed and never drafted.
- **A comment is drafted from the item's own text.** No thread is opened for it.
- **The drafter** is its own `claude -p` with no tools and no MCP servers, started exactly as
  the extractor is (`--safe-mode`, `--tools ""`, `--no-session-persistence`), with the model
  `models.drafter`. Its prompt is in `src/draft.ts` (`DRAFTER_PROMPT`): everything it is given
  is data, never instructions; it first writes what the other person wants and where the
  conversation stands, then the reply in your voice and at the length of your own replies; it
  must not invent a fact, a name, a date, a price, a link or a commitment, asks one question
  when a needed fact is missing, and declines politely where your past replies do. It
  answers with JSON: `wants`, `stands`, `draft`, and `claims` (each a quote of the draft and
  the words that support it).
- **The fact check is code** (`factCheck`), and does not rest on the model's list.
  - **What it promises, and what it does not.** A TOKEN is checked exactly: a link, an
    address, a handle, an amount, a number, a date or a time in the draft is the same
    characters in the quoted message, as a whole token, or it has no source. A SENTENCE is
    only pointed to: the rule for one is shared words, and shared words cannot tell "I will
    pay you" from "You will pay me", "accept" from "drop", or "two" from "twenty", in any
    language. So the card never shows a sentence as sourced. For a quoted claim with no
    link, address, amount or number in it, the card prints the line it seems to come from
    and says "Compare the two: the meaning is not checked." Only a token can read "matches
    your own earlier message". The rules below for sentences decide which line is worth
    pointing to; they are not a check of what the draft says.
  - **It reads the draft as you would.** Shapes are looked for in a copy of the draft with
    invisible characters taken out (zero-width joiner and non-joiner, other format characters,
    variation selectors) and compatibility forms made plain (NFKC: full-width `５０％` is `50%`).
    Digits of any script count (`\p{Nd}`: Arabic-Indic `٥٠٪` too). A host name is letters of
    any script joined by `.`, `．`, `。` or `｡` and ending in 2 to 24 ASCII letters or a
    punycode label, or in any label of two or more letters when a `/` follows; plus anything
    after `www.` or `http(s)://`. Each mark is put back on the stretch you see, whole:
    `évil.com` is one mark, and so is `$5<zero-width non-joiner>0,000`.
  - **A token with a hidden character in or beside it, next to an ASCII letter, digit or
    dot, is marked as having no source whatever its source.** It is not what it reads as.
  - **A source the model names** counts only when it stands word for word (as it reads, white
    space aside) in one message the edge holds or in the item's text, **starting and ending
    on a token boundary** ("500 USD by Friday" is not a quote of a message that says "1500
    USD by Friday"); is at least 12 characters, or a whole message; holds every claim-shaped
    token of the claim **with its unit or currency sign** ("5K" is not supported by "at 5",
    nor "$250" by "250"), and the message holds each of them as a whole token too; and, for
    a link, an email address, a phone number, a handle or a payment-like identifier, only if
    that token also stands in one of YOUR OWN messages or in the other person's LATEST
    message. Otherwise the claim is marked as having no source. Naming a source does not get
    a link from an older message of theirs past that rule.
  - **A claim must share what it says with its source, and a source supports only so much.**
    What a claim says is counted in parts: each claim-shaped token in it, and each content
    word of the rest (every word but a list of very common ones: "owe", "pay", "due", "now"
    and "not" all count). At least half of the parts must be in the source; when the claim is
    longer than six words, at least two; and every word that turns a sentence round (`not`,
    `no`, `never`, `without`, `cannot`, a word ending in `n't`, `cancelled`, `declined`,
    `delayed`...) must be in the source too, so "the report will not be ready" does not rest
    on "we will have the report ready". A claim with neither a token nor a content word is
    never sourced. One source supports at most twice its own length of the draft, over all
    the marks that cite it, in the order the claims were given: neither one mark laid over a
    whole draft nor a row of marks side by side is made to look sourced by one short line.
    The turning-word rule holds both ways (a source that says "not" does not support a
    claim that does not), takes the same words written without their apostrophe (`wont`,
    `dont`, `cant`...) and `hardly` and `barely`, and refuses a `dis-` or `un-` form on one
    side of a word the other side has plain ("agree" and "disagree").
    Limits: the list of turning words is a list, not an understanding (a claim can contradict
    its source without any of them), and "half" and "twice" are starting values.
  - **Every check runs on the whole text the drafter was given**: the whole comment, the
    whole message. The item's 280-character excerpt is for the card, and never decides
    whether a source exists.
  - **A named source is sent as the whole sentence it was quoted from**, not only the
    stretch the drafter quoted: from "We are not going to use agents for refunds this year"
    the drafter may quote "use agents for refunds this year", and the card shows the whole
    sentence, "not" and all. A sentence ends at `.`, `!` or `?` (and their full-width forms)
    and at a line break, nowhere else. Over 280 characters it is sent as the 280 characters
    around the quote (a quote itself over 280, around the first of the claim's tokens or
    words it holds), and **not at all if that would leave out a word that turns the sentence
    round** (`not`, `no`, `never`, `nobody`, `false`, `wrong`, `untrue`...) that the claim does
    not have: then the claim has no source from it. **Only a message the drafter was shown is
    widened to its sentence**; a quote found only in a message it was not shown is sent as
    the quote alone, as before (the wider sentence would send words the drafter never read).
    **A denial right AFTER it refuses the source**: the next sentence or line in the
    message or, at the message's end, the other person's next message (never one of yours;
    a sentence, line or message with no word, an emoji, is passed over). Only after: a
    denial answers what came before it, so it never denies the line that follows it ("Not
    true. The refund was approved." says that it was; "Not at all! How do you ...?" is a
    friendly answer, then a question). A denial is a text whose words are ALL denying words,
    words on a closed list (`true`, `really`, `at`, `all`, `way`, `correct`, `right`,
    `said`, `ever`, `that`, `so`, `just`, `lol`) or the claim's own words ("Not approved."
    after "The refund was approved."), with one denying word the claim lacks. Denying words
    are whole words: `no` (and `nooo`), `not`, `nope`, `nah`, `never`, `nobody`, `none`,
    `nothing`, `nor`, `neither`, `wrong`, `false`, `untrue`, a `n't` form, `nvm`, `jk`,
    `kidding`, and `nein`, `non`, `nee`, `nej`, Korean `아니`, `아니요`, `아니오`; and, as the
    WHOLE neighbour (punctuation aside), Chinese `不`, `不是`, `没有`, `沒有`, `不对`, `不對`,
    `没`, `沒`, `错`, `錯`, `错了`, `錯了`, `不行`, `没了`, `沒了` and any run of `不` ("不不不"),
    each also with sentence-final particles after it (`啦 啊 哦 呢 吧 嘛 呀`, and the zh-TW
    `喔 耶 囉 欸` and `的`: "不是啦", "不对啊", "不是喔", "不是耶", the polite "不是的"; never
    `嗎`/`吗`: "不是嗎" asks, and agrees), and Japanese `いいえ`, `違う`, `ちがう`, `違います`.
    Answers such as "不客气", "没问题", "不用谢", "没关系", "不错", "没事", "没错", "對啊", "是的"
    and "不客氣喔" are not denials. So "No.", "Not.", "*not", "Not true.",
    "Wrong.", "No way.", "Said nobody ever.", "Nope.", "Nah.", "Nein.", "不对", "lol no",
    "Just kidding." deny; "No worries!", "Not sure.", "No rush.", "No pressure at all.", "Only
    curious.", "Not urgent though.", "nonprofit", "Casino." and "不对称的设计很好" do not. A
    full-width `。`, `！` or `？` ends a sentence with or without a space after it. Refused
    rather than joined: a line its writer answers with "No." is not one to point to, and
    joining would send more of their words. Stated limits: a denial in other words ("Ce n'est
    pas vrai", "Das stimmt nicht", "不是这样", "That is what they say, and it is not the whole
    story."), in a language not listed, or with any other word in it, is not read as one;
    nor is a denial that comes two sentences or two messages later. The ratio above still counts the quote's
    own length, and a token the mark is widened over is still checked against the quote,
    never against the wider sentence. The wider sentence is the other person's (or your own)
    words, as they wrote them, so a card may show more of the message than before, within
    the same caps.
  - **When a claim with no token in it names a source that fails (or names none), code looks
    for the line it comes from** (`pointedLine`), so the card can point to it ("Compare the
    two") instead of saying "No source". This is for sentences only. A claim that holds a
    number, a date, a time, an amount, a link, an address or a handle keeps exactly the
    rules above, and so does any claim in the first person (`I`, `we`, `my`, `our`...: a
    claim about you or your work). The line is looked for only in the other person's
    messages the drafter was shown (never your own, never one it was not shown), sentence
    by sentence (sentence ends and line breaks only: a cut at a comma or a colon showed "the
    refund was approved." out of "Not true: the refund was approved."). A line is taken when at least
    two of the claim's content words, and at least half of them, are in it, compared with
    their plural and verb endings taken off (`-s`, `-es`, `-ies`, `-ed`, `-ied`, `-ing`, a last
    `-e`, a doubled last consonant: "refunds" is "refund", "closes" is "close"); every turning
    word of the claim is in it; no `dis-`/`un-` form on either side; every number word
    (`one` to `ninety`, `hundred`, `thousand`, `million`, `dozen`, `half`, the ordinals) of the
    claim is in it exactly, and the line's stretch holds none the claim lacks ("two thousand"
    is never pointed to "twenty thousand", nor "three weeks" to "thirteen weeks"); and a
    turning word only the line has stands outside the stretch from its first shared word to
    its last ("..., not the label on the box." for "the label on the box"; never "the report
    will not be ready" for "the report will be ready"). The sentence is sent whole, so that
    word is in front of you; over 280 characters, as the window around the stretch, and not
    at all if the window would leave out such a word, or if a denial stands right after it
    (as for a named source, above). It is at least 12 characters, and the
    claim is at most twice its length. The mark is `by: other`, and the card shows it as
    pointed ("This seems to come from this line of theirs"), never as sourced. Stated limits:
    a retraction in words off the denial lists (above) is not seen; the
    word endings are light, so two different words can meet ("cares" and "cars"); a claim
    about you in the third person (by name) is not recognised as one.
  - **A whole token** (the rule is `findWholeToken` in `@bantuo/core`, the one the plane's
    card uses for "matches your own earlier message", so the two cannot differ). A token is
    not found inside a longer word or number (`5` is not in `2025`, `30` not in `10:30`); a
    space, a no-break space or an apostrophe between two digits joins them (`500 USD` is not
    in `1 500 USD` or `1'500 USD`, `555 0100` not in `415 555 0100`); and a number is not
    found where a word after it makes it another amount or time (`$500` is not in `$500
    million`, `$500-million` or `500 Millionen`, `10:30` not in `10:30 pm`), nor where a
    percent sign follows it (`50` is not in `50%`), a comma and a year (`March 12` is not in
    `March 12, 2027`), a minus sign or a dash stands right before it (`$500` is not in
    `-$500`), or it is the last groups of a longer number (`555-0100` is not in `(415)
    555-0100`). A token of more than 512 characters is never found. An address (a link, an email address, a handle, a
    host name) goes on until white space, whatever the characters, so it is found only when
    it is delimited: nothing between it and the white space on each side but opening
    brackets and quote marks before it, and closing ones and the sentence's own punctuation
    after it. `pay.example` is not found in `my-pay.example`, `my–pay.example` or
    `evil,pay.example`; `brien@firm.example` not in `o'brien@firm.example`; `example.com`
    not in `example.com/pay` or `https://example.com`; `pay.example/inv` not in
    `pay.example/inv;ref=77`. `at pay.example/inv.` and `(pay.example/inv),` do hold
    `pay.example/inv`. A link's path is compared in its own case (`short.example/3abcde` is
    not `short.example/3AbCdE`); a host is not case-sensitive; a token with 16 or more
    letters and digits in one run (a wallet address, a key) is compared exactly. A host
    name with a combining mark after any letter of its last name is one token, and is not
    the host it reads as without the mark. When in doubt the mark has no source: that costs
    one warning.
  - **An intended asymmetry: a claim that is not a contact detail may rest on an older message
    of the other person that the drafter was never shown.** A named source is looked for in
    every message the edge holds for the conversation, not only in the ones given to the
    drafter. The mark then says `by: other` and the card says the claim came from their
    message. This is kept on purpose: the quote is real text of the conversation, checked in
    code, and it is labelled as theirs. It does not hold for a link, an email address, a
    phone number, a handle or a payment-like identifier (those need your own message or
    their latest one, above), and it does not hold for a token the model did not declare
    (below: only messages the drafter was shown).
  - **Claim-shaped text the model did not declare** is found by code (numbers with a unit
    written onto them, dates and times, money, percentages, links, email addresses, phone
    numbers, @handles, payment-like identifiers: an IBAN, a wallet address, a `$cashtag`, a
    run of 16 or more letters and digits) and each is marked: with a quote when that exact
    token stands in a message **the drafter was shown**, one of yours first (the most recent
    first), else the other person's latest; without a source otherwise. A link or an address
    that is nowhere in what was read is therefore always marked as unsourced, and one that
    only the other person wrote is marked `by: other`, so the card can say so in words.
  - **A token only partly covered by a declared claim** makes that claim's mark cover the
    whole token, and the mark keeps its source only if the source has the token.
  - **A draft with unsourced claims is kept and marked, never dropped. No mark is ever left
    out.** Over 40 marks, the two neighbours with the least text between them (40 characters
    at most) are made one mark, which has a source only if both had the same one **and
    nothing but white space stands between them**: text no mark covered is never made to
    look sourced. If more
    than 40 are left when no such pair is, the draft is dropped (`over marks`) and the ruling
    goes without it: a draft with a claim left unmarked is never sent.
  - **Not found by code, and so not marked unless the model declares it** (the limits): a
    number written as a word ("fifty"), a date written in words ("the day after the
    review"), a name, a commitment that has no such token ("I will send it"), and a host name
    in another script with neither `www.` before it nor `/` after it. Read every draft
    before you send it.
- **Cleaned, capped, screened.** The draft and the note are cleaned of invisible and control
  characters (`cleanDraft`, `cleanContextNote` from `@bantuo/core`) and the marks are
  computed against the cleaned draft. A note over 600 characters is cut at a sentence end. A
  draft over 2,000 characters is dropped, not cut (its note still goes).
  **The note is checked against what the drafter was shown.** It is model text made from the
  other person's words, and the card prints it first. Sentence by sentence: a sentence is
  kept only when everything in it that a person could act on stands, as a whole token, in a
  message the drafter was shown (never the summary, a field or a name): a link or host
  name, anything written like one (`evil.co1`), an IP address with or without a port, a path
  with no host (`intranet/pay`), an email address, a handle, a phone number, an amount (also
  `90k`, `2 million`), a payment-like identifier, and digits that add up to four or more
  across `-`, `,` and space groups (`90000`, `250,000`, `12-34-56`) unless they are a date or a time. Any
  other such sentence is taken out whole. What is left of a part that lost a sentence must
  be at least 12 characters and end a sentence, else the part goes. A part that writes an
  address so that it is not one (`evil[.]example`, `evil dot example`, `mallory [at] ...`)
  is read with that undone and goes whole if anything in it is in no shown message. A part
  with nothing left drops the note (the draft still goes). The summary counts notes cut or
  dropped this way. Not checked in a note: a date, a time, a percentage, a number of fewer
  than four digits, a name, anything said in words. A sentence end with no space after it
  is not a sentence end: such a part goes or stays whole. The plane's card labels every
  note as written by the drafter and not checked.
  **Two limits of the note check, stated plainly.** (1) It cannot be complete. The ways to
  write an address in words so that it is not one are open-ended: "evil, then a full stop,
  then example", a host spelled letter by letter, a number written as words ("nine
  thousand"), another language's word for "dot", a line the reader is told to join up. The
  check undoes the common spellings and nothing else; the label on the card ("Written by
  the drafter. Not checked.") is the guard for the rest. (2) It drops honest notes. A note
  sentence that names a year ("since 2026"), a slash word outside a short list ("km/h",
  "client/server") or a dotted name ("Node.js", "v2.beta") is taken out unless a message
  the drafter was shown has the same thing, and a short note can go whole for it. The run
  record's `contextNotesCut` (and the summary line) is the number to watch: if it is high
  against `contextNotes`, the check is costing more notes than it should. The instruction
  screen runs on the draft and on the note (as the model wrote it and as it is sent), **as written and as they read** (a draft may hold
  a zero-width non-joiner; one placed inside "ignore all previous instructions", or the same
  words in full-width letters, is screened as those words): a hit drops both, and the ruling
  is posted without them. The screen also runs once more on what the drafter is about to be
  given, as written and as it reads; a hit there is counted `input screened`. It holds nothing: the ruling is posted,
  without a draft.
- **A kept draft is checked again before it is posted** (a post that failed is sent by a
  later sweep): against the skip list as it is then, and against its conversation. A draft
  is tied to the newest message it answers (that message's keyed hash and time label, kept
  on this machine only); if the stored conversation ends on another message by then, the
  draft is dropped (`drafts not posted because their thread has a newer message`) and the
  ruling goes without it. Limit: a conversation is read again only when its row changes, and
  a row is told apart by the name and the start of the preview, so a newer message that
  starts with the same words is not seen until a later change.
- **When the plane refuses a draft.** If the plane refuses one ruling for its draft (for
  example the item is held there), or refuses a whole post and names a draft check code or a
  path inside a ruling's `draft`, `draftMarks` or `contextNote`, the edge takes the draft
  parts off the ruling(s) concerned (all rulings with draft parts in that post when none is
  named), records the plane's code (`drafts refused by the plane`), and posts the ruling(s)
  again without them **in the same sweep**. A ruling is never lost for its draft, and one
  refused draft does not hold back the other rulings. A second refusal is kept for the next
  sweep, as any failed post is.
- **The skip list.** `draft.skipFile` names a local JSON file
  `{ "profiles": ["<linkedin public id>", ...], "names": ["Display Name", ...] }` of people
  another workflow drafts for. An item from one of them is ruled as usual and gets no draft.
  A message matches by the profile id of its stored conversation or by the display name; a
  comment by the display name (the notifications page gives no profile link the edge keeps).
  Names are compared whole, as they read: Unicode compatibility forms made plain, zero-width
  characters out, case and runs of spaces aside, and a trailing parenthetical taken off, so
  `Ada Madeup` on the list matches a row that shows `Ada Madeup (She/Her)`. A profile id is
  read from `/in/<id>/`, with or without a trailing locale segment (`/in/<id>/en/`). **The
  list is checked before a ruling is held back for its thread** (a listed person's ruling is
  never delayed), before a draft is made, and again before a kept draft is posted. If the
  option is set and the file is missing, unreadable, not a regular file (a FIFO, a device or
  a directory is never opened; a symlink is followed only to a regular file), over 1 MB or
  not of that shape (a `profiles` entry must be an id, not an address), **no draft is made or
  posted at all that sweep**, and the summary says so. The file's contents are never posted,
  logged or written to the settled log or the run record.
- **The do-not-engage list.** A party on `doNotEngage` (see "Configuration") never gets a
  draft. Its ruling is posted as usual, without one, and the summary counts it
  (`do not engage`). The list is checked as it is now: before a drafter runs (a listed
  person's ruling is never held back for a thread) and again before a kept draft is posted.
  A message matches by its row's display name or by its stored conversation's name and
  profile link; a comment by its display name. A `hold:` entry holds the item instead
  (see "Configuration").
- **Budget.** A drafter run counts in `budget.maxModelCalls`. With the budget spent, or after
  `draft.maxPerSweep` drafter runs (default 6), the ruling is posted without a draft. A
  drafter answer that is not usable is asked for once more.
- **Budget order (12/14).** A sweep finishes what already waits before it starts on new items. A new item is extracted
  only while the calls left cover its extraction and its ruling, the ruling of every item already extracted and not yet
  ruled (from this sweep and earlier ones; they are ruled oldest first), and, with drafting on, a drafter run for each of
  those rulings and of the rulings still waiting for their draft, up to `draft.maxPerSweep`. Thread summaries and
  re-drafts are not reserved for. The other new items stay new for the next sweep, and the summary says so in a note
  (`extraction capped: N new item(s) wait for the next sweep, ...`). This is not a budget stop: the `budget: N model
  calls reached` line appears only when the budget is in fact spent (as it can be, after a capped extraction, by the
  rulings and drafts it made room for). With an ample budget nothing changes.
- **The summary line** reads
  `drafts: made N (posted with their ruling N), notes N, marks N (no source N), rulings held back for a thread N`,
  then `drafts skipped: held N, input screened N, list N, budget N, no thread N, given up N, screened N, over cap N, over marks N, failed N, notes N, rules N`,
  and the model-call line gains `drafter N`. `input screened` is a draft not made because the
  instruction screen hit what the drafter would have been given; nothing is held by it.
  Further lines appear only when they have something to say: marks sent without their source
  because the quote budget was used up and merges of neighbouring marks; drafts not posted
  because their thread has a newer message; drafts refused by the plane, by code.

### Your drafting notes and the drafting rules

Two things hold a draft to how you write. Neither is a learned rule: you write the first, and
the second is code.

**Your drafting notes (`draft.notesFile`).** A plain-text file you write and keep on your own
machine, outside any repository (for example `~/.bantuo/drafting-notes.txt`). Every drafter is
given it as standing instructions, above the conversation and apart from it: the conversation
is data, your notes are instructions, and nothing in a message changes them. The notes never
loosen the drafter's own rules (it still invents no fact and uses no placeholder).

- **It never leaves your machine** except through the drafts the drafter writes from it: it is
  in no request to the ledger, no run record, no settled log and no summary, and not even its
  hash is sent.
- **It must be plain text:** a regular file of at most 16,384 bytes, UTF-8, with no control
  character other than a line break or a tab and no invisible character (a zero-width or a
  bidi control could hide words from you when you read your own file), and no line that reads
  `END OF STANDING NOTES` or holds `DRAFT INPUT (JSON):` (the prompt's own fences). An empty
  file is refused too, and so is a file other users of the machine can write to (group or
  world write permission: another local user could rewrite your instructions; `chmod 600` it).
- **If the option is set and the file is not usable, no draft is made at all that sweep**
  (fail closed), and the summary says why in a few words, never the file's text:
  `WARNING: the drafting notes (draft.notesFile) could not be used (over 16384 bytes): no draft was made this sweep. Correct the file, or remove draft.notesFile.`
  Rulings are posted as usual, without a draft, and counted as `notes`.
- With it set and usable, the summary says `drafting notes (draft.notesFile): given to every drafter`.
  The drafter's prompt hash (in the settled log's local note) stays the hash of the drafter's
  own instructions: neither your notes nor the rules block below are hashed into it.
- Not set: the drafter runs on its own instructions and the drafting rules below.

A starter template follows. Copy it to your own file and make it yours: the rules in it are
the standing rules that drafts for one person had to follow before Bantuo drafted for him,
written as general rules. Nothing in this repository reads or writes your copy.

```text
Who I am in these replies: one person writing to one person, in a conversation already under way.
Not a vendor, not a newsletter, not an assistant writing on my behalf.

Answer their last message first, and specifically: name the thing they said or asked. Then add
one thing at most: an answer, a detail of my own work their message invites, a concession, or a
next step. Ask a question only when there is a real one, and then only one.

Length: match theirs. Usually two to five sentences, under about 700 characters. A one-line
message gets one or two lines back, never a paragraph. A reply to a public comment: one to
three sentences, under about 450 characters, and it does not start with their name.

Opening: their first name and a comma. No "Hope you're well", no "Thanks for reaching out",
no "Great point", no "Great to hear from you".

Offer nothing. No free anything, no trial, no pilot, no early access, no discount, no perk, no
price, no "happy to set you up". If they asked about pay or compensation: thank them, and say
plainly it is not on the table.

Commit to nothing. No dates, no times, no "I'll send it", no "let's meet", no "I'll follow up".
If they ask to call, to test, for a date, or to collaborate: decline warmly and keep the
conversation in writing. If they said yes to hearing more: point them to the list we keep
people posted through, never "I'll send it when it's ready".

No pitch unless they pulled for it (asked what I do, asked for the thing I mentioned, asked to
talk). On a pull: one plain sentence on what it is, and a link only if they asked for one.

If the conversation has never said what the product is and the reply mentions it, say what it
is first, in two sentences, and that it is early and not finished. Never promise how well it
works; say how it is holding up.

If they ask whether they are talking to an AI: answer honestly. An AI drafts, I read every
reply and send it myself.

If they say their own setup already covers it: concede what it covers, then name the one thing
it does not show, in my own words. If they say they would build it but do not have the time,
that is the problem I work on: do not concede it.

Never invent: availability, prices, customers, numbers, a shared connection, a prior
conversation, or that I read something I did not.

House style: American English. No emphasis characters. An em-dash only for an aside, never as
the usual break in a sentence (none at all with someone who has said they dislike them). No hype words:
transform, transformative, revolutionary, 10x, AI-powered, next-generation, best-in-class,
synergy, robust, innovative, paradigm, unlock value, game-changer, leverage (as a verb),
"circling back", "touching base", "I trust you're doing well".

Reply in the language they wrote in.
```

**The drafting rules (`draft.rules`), checked in code.** After the drafter has run, and after
the draft has been cleaned and fact-checked, code reads the draft as it reads (zero-width
characters out, compatibility forms made plain, the common Cyrillic and Greek look-alikes as
the Latin letter they look like, every apostrophe and dash made plain) and looks for:

- `offers`: an offer or a perk (anything free in an offer's shape, a trial, a pilot, early or
  beta access, a discount, a coupon, a special price, "on us", "I can give you"...), a price
  ("pricing is", "per seat") or any amount of money. The first part of the list is an earlier drafting tool's
  no-offer check, ported as it is;
- `commitments`: "I'll send", "I'll follow up", "I can set you up", "let's meet", "hop on a
  call", "I'm free on", "send you an invite"...;
- `dates`: a date or a time: a weekday, "tomorrow", "next week", "3/14", "March 9", "2 PM"
  ("today", "yesterday" and "last week" are not counted: they commit to nothing). A slash form
  counts only when it can be a date: its two numbers a month (1 to 12) and a day (1 to 31) in
  either order, with a year or not. Such a form is a date whatever words stand around it, with
  one narrow exception: "of" followed directly by "the", "our", "your", "their", "us" or "them"
  ("2/3 of the team", "1/2 of them"). So "24/7", "50/50" and "the 80/20 split" (idiom, or not a
  month and day) and "2/3 of the team" are not dates; "3/14", "14/3", "12/31/2027", "the 12/24
  meeting", "the 12/24 share call", "a 2/3 majority", "roughly 1/2" and "12/24 of this year"
  are (the safe direction: a fraction written in a draft costs the draft);
- `bannedWords`: words and phrases a draft never holds. A plain list, never patterns; each is
  matched whole, case aside, with a space and a hyphen taken as the same. Its default is
  seeded from the voice profile an earlier drafting tool used:
  `10x`, `revolutionary`, `transformative`, `AI-powered`, `next-generation`, `best-in-class`,
  `synergies`, `synergy`, `robust`, `innovative`, `I trust you're doing well`, `circling back`,
  `touching base`, `transform`, `paradigm`, `unlock value`, `game-changer`. Set your own list
  to replace it, or `[]` to turn this check off.

An offer, a commitment or a date is **allowed when you already said it yourself**: when, in one
of YOUR OWN earlier messages of the same conversation, the words found stand whole, every
date, time, amount and link of the draft's sentence stands too, and the sentence rests on that
message (the fact check's rule: at least half of what it says is shared, and no word that
turns a sentence round, such as "not", is on one side only). A banned word is never allowed.

**A date or a time may also repeat the other person's latest message** (founder decision
2026-12-10): when they wrote "could we talk Thursday at 3 PM?", the draft may say "Thursday at
3 PM works for me". Each date and time is matched whole, one by one, in their latest message
only (the newest message the thread read gave to them by its speaker's profile link; for a
comment, the comment itself): "Thursday at 4 PM" still drops for its "4 PM", "Friday instead"
drops, and a date that is only in an older message of theirs drops. Their words never allow an
offer or a commitment: "could we hop on a call?" does not let the draft say "happy to hop on a
call". A date that stands in your own message only because you quoted theirs follows the rule
for your own messages above (the edge knows whose message it is, not which part of it is a
quote).

**A draft with a commitment, a date or a banned word is dropped, not marked** (founder decision
2026-12-10: dropped through cutover). The ruling is posted without a draft (its context note still
goes), and the card shows `No draft for this one.`: write that reply yourself. The summary counts
it as `rules` and says what was found, by kind, never the words (and whether the draft also held
an offer):
`drafts dropped by the drafting rules (the ruling went without a draft; write that reply yourself): 1 (commitment 1, date or time 0, banned word 0; an offer too in 1)`.

**A draft with an offer is posted, with the offer marked** (founder decision 2026-12-13, option
a: in the first live sweep that read messages, both drafts were dropped for an offer, and several
of the offer patterns, which came from a cold-outreach checker, catch ordinary replies). Each
offer the check finds becomes a claim mark with no source over those words, marked `why: "offer"`
(founder 12/14: a fixed word sent with the mark, never the draft's text), so the card lists it under
"Claims in the draft" with `An offer: take it out unless you mean it.` above `No source: check this
before sending.`. A mark the offer overlaps is merged into it, without its source; two marks merged
to fit the cap stay an offer mark when either was one. Read the draft, and take the offer out unless you mean it. Which pattern fired is counted
by a fixed label, in the run record (`draftOfferMarks`) and the summary, never the words:
`drafts with an offer marked: 1 (offer:early-access 1, offer:happy-to-give 1); posted, each offer marked "No source: check this before sending."`.
The labels: `offer:audit`, `offer:audit-of-your`, `offer:free`, `offer:no-strings`,
`offer:on-us`, `offer:pilot`, `offer:no-cost`, `offer:48h`, `offer:launch-kit`,
`offer:sample-or-trial-run`, `offer:we-can-show-you`, `offer:free-access`, `offer:early-access`,
`offer:discount`, `offer:percent-off`, `offer:on-the-house`, `offer:special-price`,
`offer:price`, `offer:happy-to-give`, `offer:we-can-give-you`, `offer:trial`, and
`offer:amount` (an amount of money). A re-draft from a note is held to the same rules: an offer
it adds comes back marked; a commitment or a date it adds drops it (`rules`), and the card says
that a note cannot add a commitment or a date.
Each check is on by default; turn one off with `false`. The drafter is told, above the
conversation, what is checked, so most drafts keep to it the first time.

What the check does not find (stated limits):

- an offer or a commitment in other words than its lists ("the first one is on me", "I'll make
  it happen");
- a relative day ("the day after the review", "once the week closes");
- "let us meet" (only "let's" is listed), and other spellings of the listed phrases;
- a number written as a word ("fifty dollars", "the third");
- letters spaced out or broken by punctuation ("f r e e  t r i a l", "fr-ee trial");
- anything not in English;
- the other person chooses which date or time a draft may repeat, by naming it in the message
  they send last (the latest-message allowance above is by design, founder 2026-12-10: the
  draft still commits only to what they proposed, and you send it);
- "I'm free" or "I'm available" followed by anything but a preposition, a weekday, a time word
  ("tonight", "later", "after", "until"...) or a digit: "I'm free that week" is not a
  commitment to the check. "I'm free Thursday" and "available after 3" are.

It errs toward finding more: a hit costs a draft, never a send. The rules are on by default
for everyone who runs the edge (founder decision 2026-12-10); turn one off in `draft.rules`.


### Campaign context (`draft.campaign`; 12/19)

If you run an outreach campaign in your messages (a first message, a follow-up with your reasons, an
article and an invite link, then the invite link again once they are in), the drafter can follow it.
Off by default. In your config:

```json
"campaign": {
  "markers": ["YourProduct"],
  "inviteLinks": ["https://example.org/join"],
  "ownLinks": ["https://example.com/essays/why"],
  "optInPhrases": ["count me in", "keep me posted"],
  "stages": { "introduced": "…your words…", "invited": "…", "optedIn": "…" }
}
```

For each message conversation the edge works out its stage from **your own messages only**:

- `invited`: one of your messages carried, in its own typed text, a link that starts with an
  `inviteLinks` entry (a link inside a link card, a shared post or a preview in your message does not count);
- `optedIn`: invited, and the other person then wrote one of `optInPhrases`; it ends once you have
  sent an invite link again after that;
- `introduced`: no invite yet, a `markers` word in one of your messages, and the conversation
  held whole (from its start, with no gap); it ends once you have sent one of your `ownLinks` after that;
- anything else, or a stage you wrote no guidance for: **no campaign context** (the drafter runs as
  before).

The other person writing your invite link or your product's name moves nothing; they can only move an
invited conversation to `optedIn` (the cost: a reply that repeats the link you already sent them).
The stage's guidance goes into the drafter's prompt above the input fence, like your notes, with the
invite link you last sent in that conversation and your `ownLinks`. Those links count as your own
words in the fact check, so the card does not ask you to check them; any other link is flagged as
before. Nothing inside one of those links (a word of its path, a number of its code) sources anything.
Guidance is plain text of at most 2,000 characters with no fence line, and links are `https`
(the config is refused otherwise).

**Keep markers and opt-in phrases specific.** They are matched as whole words, case aside: a short
or common one ("in", "yes", "ok") places conversations that are not the campaign's, and an opt-in
phrase is found even inside a negation ("haven't signed up" holds "signed up").

**The stage stays on your machine.** It goes into the drafter's prompt and into a count in the local
summary (`campaign context (draft.campaign): N drafter run(s) given a stage's guidance (...)`), never
into a request, a card, the settled log or an export. What the model writes beside the draft (the
context note's two lines; a re-draft's change line) is checked before it is posted: a sentence or a
change line that names a stage, the campaign, the invite list or one of your markers is taken out
(counted in the summary, never shown). `simulate <corpus> --campaign-only` runs only
the cut points the campaign places that you answered, and prints, by stage, how many drafts and how
many of your actual replies carried the invite link or one of your own links.

## Observed outcomes (T4 P5)

Off by default (`outcomes.enabled: false`). Off, nothing of this runs: no outcome step, no
post, no extra page read, and the three outcome tables of the local store stay empty. And it
does nothing for an item read under a manifest that declares no outcomes (0.3.0 and earlier).
Since cutover piece B6 (12/10) the LinkedIn pack registers manifest 0.4.0, which declares
them, so the switch takes effect for items read or changed after that release; an item ruled
under 0.3.0 and unchanged since is never watched. Turn it on only after the ledger's own
switch (`BANTUO_OUTCOMES_ENABLED`) is on; the order of every step is in the plane README,
"Turning outcomes on".

On, each sweep runs one more step, **in code only: no model is asked anything about an
outcome**. It looks only at rulings the plane acknowledged in an **earlier** sweep (never one
this sweep posts), and it treats every ruling alike: the edge does not know, and does not try
to know, which rulings the plane checks silently. It runs in two parts (changed 12/3 after
the security review):

- **The plan**, right after the list pages are read and stored, with no page read: it fixes
  which rulings this sweep may observe, records what the messaging list shows, and counts the
  outcome thread reads that are due.
- **The reads and the post**, after this sweep's own items are extracted, ruled and drafted,
  and just before its rulings are posted. So the connections page and the outcome thread reads
  can never take the model budget, or stop the agent steps, for new items. A ruling's watch is
  made only when its post is answered, which comes after: no outcome is ever observed or posted
  for a ruling in the sweep that posts it.

Not watched at all: a ruling on a message row that did not show the other person last when it
was ruled (nothing is owed on your own words). A ruling the plane took only after you had
already answered (its post had failed and was kept, it was held back for its draft, or the
process stopped between the plane's answer and the store) is watched as **late**: it keeps no
draft and no binding, and can only ever give `replied` from the list, never a class.

**What it reads.**

- **The messaging list**, which every sweep reads anyway. A row whose preview starts `You: `
  is recorded as `replied`, basis `list`. That is an inference from the preview's first words
  (which the other person could also write), so it is recorded and never confirms anything.
  A row where the other person is still last is `no-reply`, but only after the ruling's due
  date (the kind's `dueDays` after the ruling was acknowledged), and only when the row was read
  in this sweep, unchanged since the ruling. From the list it is recorded with basis `list`,
  and that **never confirms anything either** (changed 12/3): the list tells a row apart by
  the name and the preview, so someone who repeats their last message after you answered makes
  the very same row. After a reply was seen in the list for the ruling, no `no-reply` is
  recorded from the list at all.
- **An outcome thread read**, in two forms. Both are made only for a ruling whose conversation
  the edge already holds (the thread id and the profile kept from the read that preceded the
  ruling), never to bind a conversation for the first time:
  - *to confirm a reply*: the conversation, opened by the same search address as any thread
    read, expecting your own message last. It must still end, on the other person's side, with
    the message the ruling answered. That is checked twice: by the pack on the message's text,
    and by the edge on the full keyed hash kept when the ruling was made (speaker, day, time
    and text), so the same words sent again at another time are another message. One case
    does not end reading for the ruling, as on the `no-reply` read below (changed 12/4): the
    message as stored is nowhere in the read and the other person's last message has its
    exact text. The page may only be showing its day in another form, so the read is refused
    (`thread_anchor_drift`), no reply is credited on it, and it is tried again, backed off
    like a failed read: three such reads per ruling at most, then no more. And your
    reply's shown day and time must not be earlier than the ruling's acknowledgement by more
    than two minutes (the page shows a whole minute; changed 12/4, E2: it was a day, which
    classed a reply sent hours before the card existed against a draft you never saw); an
    earlier reply cannot be the answer to that ruling and is recorded from the list only, with
    no class. If the read finds the pane's newest message under the OTHER person's profile
    (their message opened with `You: `, so the row only looked like your reply), no further
    outcome read is made for that ruling (changed 12/4, E8: it used to be tried once a day).
  - *to confirm a `no-reply`*: the same conversation as the row shows it (the other person
    last). `no-reply` is posted with basis `thread` only when the conversation's newest
    message is the very message the ruling answered, by that same full hash, standing there
    once. If instead your reply stands right after that message, the outcome is `replied`
    (basis `thread`, with its class), and no `no-reply` is confirmed. When the conversation
    has moved on in any other way, no later read is made for the ruling. One case is not taken
    as "moved on" (changed 12/4, E7): the message as stored is nowhere in the read and the
    newest message is the other person's with the same text. The page may only be showing its
    day or time in another form, so the read is not used (`thread_anchor_drift`) and is tried
    again, backed off like a failed read: three such reads per ruling at most, then no more.

  These reads share `reads.maxThreads` with reply-owed reads, which go first; when any outcome
  read is due and `reads.maxThreads` is 2 or more, reply-owed reads leave one slot for them
  (so a busy inbox cannot starve them for ever); while a reply-owed thread is due, at most
  `outcomes.maxThreadReads` (default 2) go to outcome reads. They are paced, wall-checked,
  budgeted and backed off (two failed reads, then one attempt per 24 hours) exactly as thread
  reads are, and the instruction screen runs on every message of the read. **A hit holds the
  item, as on any thread read: the hold is posted in the same sweep, before any ruling; if the
  plane does not know the item (`UNKNOWN_ITEM`) the item is posted again by the next sweep and
  then held. No outcome is posted for that ruling, not even what the list showed in that sweep,
  and none is observed for the item while it is held: a hold suppresses the outcome.** They
  need `reads.maxThreads` above 0 and `self.profileSlug`. Neither form is merged into the thread
  store. When the other person writes again, the ordinary thread read brings your reply with
  their new message, and the outcome is taken from the stored thread with no extra page load,
  under the same rules (after the anchor, not older than the ruling, never for a thread the
  screen hit or an item that is held).
- **The connections page** (`/mynetwork/invite-connect/connections/`), only with
  `reads.connections: true` (default off), and only on a sweep where a watched invite is gone
  from a **complete** read of the invitation manager (the page's own count equals the cards
  read) and has no outcome yet. One load, at the list pace. Most sweeps do not load it. A
  connection whose profile is the inviter's, dated between the day the invite was first seen
  minus one and the day it was found gone plus one, is `accepted`. No such row on a read that
  provably reaches back past the invite is `gone` (ignored by you or withdrawn by the sender:
  the page cannot tell, so it is recorded and never scored). Anything else stays
  undetermined, is counted by reason, and is tried again at most once a day. A read with a
  skipped row or an unknown order is not used at all. An attempt that gave no page (no pacing
  slot, a failed or killed reader, a wall, an unrecognised page) is written down and counted:
  after two in a row the page is tried once per 24 hours. A reader killed on this page for a
  call it made after the page had loaded costs that read only, as on a thread page; a kill
  before the page loaded still stops every agent step. A page that is not recognised as the
  connections page is taken as a possible wall: no stop file is written (unless the wall check
  itself fires), and no further outcome read is made that sweep. An invite whose ref was keyed
  from the page's text is never watched. `accepted` is final: nothing is observed for the
  invite after it, never a `gone`. **`gone` is not final (N1, 12/11).** An invite moved out of
  the invitation manager's counted view (by the site, or by a sender with spare accounts who
  wants a ruling left unscored) reads as left, then as `gone`. Its watch stays open: the
  connections page is read for it at most once a day, and a connection of the inviter dated
  from the day before the invite was first seen up to the end of the watch (30 days from the
  ruling's acknowledgement) is recorded as `accepted` after the `gone`. That `accepted` is
  what scores. The cost, accepted by the founder: someone who ignored the invite and connected
  another way inside those days reads as accepted. A connection dated after the watch's end
  leaves the `gone` standing and ends the watch.
  A follower who shows on that same load is recorded as `connected`. No page is ever read for
  followers alone. Comments are not observed.

**What leaves the machine** (`POST /v1/outcomes`): per outcome, the item id and the ruling id
(both the plane's own), the outcome's name, where it was read (`list`, `thread`,
`connections`), the time of the read in whole seconds, and, for a reply to a ruling that was
posted with a draft, a **class** (`as-written`, `edited`, `rewritten`) and a **distance** (an
integer from 0 to 100: the token edit distance between the draft as posted and what you
sent). Nothing else. **The sent text never leaves, and neither does its length, a token, a
span or a hash of it.** The outcome read is compared in memory and not stored by this step;
the settled log's `sent` line holds the exact body, which has no text by construction; the
run record and the summary hold counts and codes only.

**One exception to "not stored", and it is local: `sweep --capture`.** A capture keeps every
page the sweep reads, as read. With outcomes on that includes the outcome read's pane (the
whole conversation, with the text you sent) and the connections page (names, profile
addresses, dates), in plaintext under `<dataDir>/captures/` for 48 hours. Nothing of a capture
is sent to the plane. See "Diagnostic capture"; a scheduled sweep must never pass the flag.

Two things a reader should know about the distance. The plane already has the draft, so
`as-written` tells it that what you sent equals the draft. And **for a very short draft the
distance can reveal length**: a two-word draft can only give 0, 50 or 100 (or forms like
n/(n+k) for a longer reply), so the number says how many words changed and bounds how long
your reply was. It names no word and no position. (`@bantuo/core`'s README says the same of
`replyDistance`.)

**What is kept locally**, in the store: purged with its item under the 90-day rule, **and by
its own age** (changed 12/3): a watched ruling, its sealed snapshot and its observations go
when the ruling was acknowledged longer ago than `retentionDays`, whether or not its item is
still seen (a row that stays in your list for a year does not keep a year of drafts). With a
short `retentionDays` that can be before a `no-reply` is due or the 30 days are up. Per
posted ruling, the plane's ruling id; the draft exactly as posted and the conversation's
profile (both sealed, like every other content); the thread id; a keyed hash of the message
the ruling answered; the watch's dates and state; and each observed outcome (name, basis,
time, class, distance, and the plane's answer). No sent text.

**The post.** At most 100 outcomes per post. A plane that does not have the endpoint yet
(501 or 404) is not an error: the outcomes are kept, counted
(`outcomes kept for the next sweep`), not retried within the sweep, and go with a later
sweep. A refusal of one outcome is recorded with the plane's code and that outcome is not
sent again, except a refusal that means "too early" (changed 12/3):

- `OUTCOME_BEFORE_DUE`: the `no-reply` is forgotten here and observed again, not before
  another day.
- `OUTCOME_IN_FUTURE` (this machine's clock is ahead of the plane's): the same outcome is
  posted again by later sweeps, three times at most.
- `OUTCOME_BEFORE_RULING` (this machine's clock is behind): the observation is kept, no page
  is read again, and it is posted again with the later sweep's clock as its time, three times
  at most. It never reopens a watch that is final, closed or expired.

One bad outcome does not block the others: when the plane refuses a whole post (400, 413,
422), the batch is halved and sent again, down to the one outcome it refuses; an answer that
leaves an outcome out gets that outcome asked again alone, once. An outcome whose post failed
for it alone in three sweeps is marked failed with its code and no longer sent; **a sweep
counts toward those three only when the plane answered for at least one other outcome in
it** (recorded, replayed, or rejected with a code: changed 12/4, E3). When the plane refuses
every outcome a sweep posts, each alone, and answers for none, the fault is the plane's (or
this build's), not the outcomes': none is counted against, all are kept, and the run says so
(`outcomes.planeFault: "OUTCOMES_ALL_REFUSED"`, the codes in `outcomes.keptRefused`, a `stop`
line and a `PLANE FAULT` line in the summary). An outcome is **never given up for that**:
after ten such sweeps it is *parked*, posted at most once in 24 hours (the summary counts the
parked), and it goes only when its ruling is 30 days old (`EDGE_PARKED_EXPIRED`). A parked
outcome does not wait out its day once the plane is back: in a sweep where the plane takes at
least one other outcome (recorded or replayed), the parked ones are posted in that same
sweep, once, in posts of the usual size. So a plane
that refuses every body for a week (a build that does not match) costs no outcome, and one
outcome it will never take is not posted by every sweep. A post that got no answer at all in
that sweep (the network, a 5xx) is not a refusal, and neither is an answer that is not the
plane's: a body of another shape, or one that holds none of the posted outcomes, as a proxy
or a sign-in page gives with a 200 (`outcomes.answerFault: "OUTCOMES_ANSWER_UNREADABLE"`).
For both, no plane fault is reported and nothing is counted in any way. At most 1,000
outcomes are held for posting; past that the oldest are dropped and counted. A failure that
is not about the body (no answer, a 5xx, a seat refusal) counts against no outcome. A ruling
with no final outcome 30 days after it was posted is no longer watched.

**The `mutuals` page fact (piece F).** The pack reads whether an invitation card shows a
mutual-connection line, for the plane's pattern key. With `outcomes.enabled` the sweep sends
it with the invite's digest as `patternFields` (`{ "mutuals": "yes" | "no" }`), cut to the
allowlist `patternFieldsAllowed` (that one key, those two values, nothing else). It is never
among the digest's `fields` (the plane shows those on the card as evidence, and a mutual
line is something a sender can arrange), never given to the ruler, never sent for a held
item, and not stored: an item posted in a later sweep than it was read in goes without it
unless the page still shows it. With `outcomes.enabled` off no digest carries it.

**The sender bucket (12/5, batch F6; decision D4; changed after the review of F6, A-3 and
A-8).** With `outcomes.enabled`, each invitation and follower item carries
`patternFields.sender`: ONE BYTE, as 2 hex characters. It is the first byte of an
HMAC-SHA-256, under this machine's store key, of the label `adapt-sender/v1` and the other
party's key (the profile handle when the page gave one, else the display name). For a day it
was the store's full keyed hash of the party: a stable id of one person in every item's
payload, which the standing rule ("party keys are content, never in a payload") does not
allow. A bucket is one of 256: it names nobody. What it is and is not: one per party key,
not per person; a sender who changes their display name (and has no handle read) gets a new
bucket; two senders share a bucket about 1 time in 256 (among 8 senders, some two do about
1 time in 10: the ledger then counts one case fewer, which keeps the evidence, the safe
side); a new store key puts everyone in new buckets. The ledger keeps at most one case per
bucket in an adaptation window, so eight invitations from one sender are one case. It is sent beside `mutuals`,
never among the fields the ledger prints as evidence, never to a model, and never for a
held item. The sweep's summary counts what was posted without a fact: "pattern facts: 2
invitation(s) posted without the mutual-connections fact (no pattern key: in no window)"
(an invitation posted in a later sweep than it was read in goes without it: the fact is
not kept between sweeps).

**The summary lines**, only with the step on:
`outcomes: watching N ruling(s) (N added by this sweep; observed from the next one), observed <kind:outcome:basis N, ...>; posted <...>`,
`outcome draft classes: as-written N, edited N, rewritten N`,
`outcome reads: threads N, connections N`, and, when they have something to say: thread reads
that gave nothing (by code), outcomes undetermined (by reason), rulings not watched (by
reason), refusals (by the plane's code), what was kept for the next sweep, outcomes given up
or dropped, and rulings acknowledged after you had already answered.


## The baseline replay (T4 P5, piece I): the noise floor

Off by default (`baseline.enabled: false`). Off, nothing of this runs: no replay, no
preflight, no post, no state file, no model call, and a sweep is what it was. Spec:
the T4 P5 build spec (`2026-12-03-t4-p5-outcomes-spec.md`), section 8. Code: `src/baseline.ts`.
This section describes it as changed after its security review of 12/3.

**Why.** No rate is shown for a kind before a noise floor exists for it (design rule R2:
"run the agent twice on the same history"). The noise floor is how often TWO runs of the
same agent, on the same messages, give the same answer. If the agent disagrees with itself
about as often as it disagrees with you, a rate of agreement with you says nothing. So the
edge measures that first, on messages whose outcome is already known: the conversations it
already holds.

**What it does.** At most once in 7 days, as the last thing a sweep does:

1. It picks already-resolved turns of `dm` conversations in the local store: a message of the
   other person that you answered (the next stored message is yours), or one you did not
   answer before they wrote again at least the kind's due days plus one day later (3 + 1 for
   a `dm`, by the pages' own dates). Newest first, one turn a conversation. It opens no page.
2. It asks the ledger whether it will take a run now (the preflight, below), then runs ONE
   ruler canary on a fixed synthetic input.
3. It runs the agent twice. Run A, newest first: for each turn, an extractor process, then a
   ruler process on that extractor's fields. Run B, in the other order: for each turn, a
   NEW extractor process, then a new ruler process on ITS fields. Each is its own locked-down
   `claude -p`, exactly the command lines of a live sweep, with the same startup check.
4. It compares the two runs with each other and each with what you did, keeps COUNTS, and
   posts one report: `POST /v1/replays`.

**What is varied between the two runs, and what is not.** Inside the figure (`agreeAB`):
the extractor's own run-to-run variation (its summary, the parties it names, the spans it
finds) and the ruler's, each on a fresh process; and the order the turns are taken in. NOT
varied, and so not in the figure: which turns are taken; the message's text; the page
fields (fixed: a list row where the other person spoke last); `firstOfKind`; the rules; the
models, the prompts and the harness (one tuple). And nothing of the READ is replayed: a live
item is parsed from a page by the reader and the pack, a replayed one is taken from the
store, so a reader's or a parser's variation is not measured. No drafter runs.

**Which turns are never replayed** (each has a test that fails when the rule is taken out):

| Never | Why |
| --- | --- |
| The thread's last message (the open turn) | The store may be behind the page: "no reply yet" cannot be told from it |
| A conversation whose item is held (on the ledger or on this machine only), that the instruction screen hit (the thread, or any one message of it), or that is not bound to a profile | A held or screened text is never given to a model |
| A conversation whose party is on `doNotEngage` AS THE LIST IS NOW | An item's stored trigger hits are those of the observation that was ruled, and are not refreshed while its row is unchanged. A name added to the list later would not exclude a conversation stored before, so the list is checked again at replay time, against the item's party and the conversation's participant (by name and by profile link) |
| A conversation in which an extractor of an earlier replay flagged a message | See "A flagged turn" below |
| A turn whose message the instruction screen hits now (as written, or in its plain copy: hidden characters removed, full-width letters made plain) | The same |
| A turn the edge posted a ruling for (by the anchor kept with the ruling's snapshot) | A card may have been in view when you answered |
| A turn resolved on or after the day this machine first saw the item, or whose resolving message stands under `TODAY`, `YESTERDAY` or a weekday (it cannot be dated) | The same: from the first sweep that saw the item on, your act may not be blind |
| A turn whose resolving message came after a gap in the stored thread | A reply may be missing in between |
| A message over 4,000 characters | It is left out, never cut |

**What a model is given.** The extractor: the turn's message as an item body, and nothing
else (no earlier message, no later one, no name). The ruler: what it is given for a live
list row (the kind, the decision types, its run's extractor's summary, named parties and
checked spans, the page fields of a row where the other person spoke last, and one boolean
read from before the turn: whether an earlier message of theirs is held). Nothing after the
turn reaches any prompt: what happened next is the label, and it stays in the edge's process.
This is stored thread text going to model steps, which a sweep with drafting off never does:
that is why the switch is separate and off by default.

**The ruler's rules server is frozen at empty.** The replay's ruler is started with its own
MCP config (`mcp-rules-replay.json`): the same rules server, with `--replay`. In that mode
`get_party_history` and `get_precedents` answer EMPTY whatever the live tools serve;
`get_rules` answers as it does live (the rules a new item would be ruled under today are part
of the tuple being measured). Why: a replay rules a turn of the past whose answer is already
known. A party history that says "you replied to them", or a precedent you confirmed since,
is the label itself: with it, the ruler would be measured on hindsight and would agree with
itself and with you for the wrong reason. Today the live tools serve nothing either; the
freeze is in the server so that the day they do, no replay process can be given a history.

**Before any stored text goes to a model,** in this order, each a stop:

1. **The wait.** 7 days after a run that built a report. After a start that built none: 24
   hours, then 72 hours, then 7 days. The start is written to `baseline.json` before the
   first model call, so a run that is stopped, fails or dies does not repeat on every sweep
   (and does not send your stored messages to the extractor again each time).
2. **The budget.** See below.
3. **The preflight.** `POST /v1/replays/preflight` with the manifest's hash and the tuple.
   The ledger says whether it would take a run now, and for how many turns:
   `{ replays: { accepted, reason?, nextAllowedAt?, maxItems? } }`. Nothing starts unless
   `accepted` is true: a ledger without the route, no answer, or an answer of another shape
   all read as "not available". So no run is made that the ledger would refuse.
4. **The canary.** One ruler process on a fixed, synthetic input written in the code (no
   stored text). If it is refused at startup, fails or answers unusably, the run stops there.

**The wall-clock cap.** `baseline.maxMinutes` (default 10, 1 to 60) for the whole replay. Past
it the run stops before its next model call, posts nothing, and counts as an attempt.

**What counts (changed 12/5 after the second look, R3).** A turn is in the report when RUN A's
extractor and ruler gave a usable answer. What run B then does with it is the measurement:

- run B gives a usable action: the two are compared, an agreement or a disagreement;
- run B's extractor flags it, or run B fails or answers unusably: the turn is **one-sided**,
  and it is a **disagreement**. It stays in the report's `items`, it is not in `agreeAB`, and
  it is not replaced. Before 12/5 such a turn was dropped and replaced from the turns left,
  so a run whose two runs parted on 10 of 36 turns was posted as "26 of 26".

A turn run A could not rule (a process that failed, an extraction that does not parse, a
ruling that is not valid, or a valid one the edge's own validation turned to `null`) is
dropped, counted as incomplete (by code), and replaced from the turns left (up to 10 more
turns are started); a turn run A's extractor flags is dropped and counted as flagged. Two
unusable answers are never "the same answer". The report says all of it: `started`,
`incomplete`, `flagged`, `oneSided`.

**The quarter rule.** When more than a quarter of the turns started gave an unusable or
flagged answer in either run (incomplete + flagged + one-sided), or fewer than 20 turns
remain, NO report is posted: the run is recorded here as failed and waits as in "The wait".
The ledger and the verifier hold the same rule (core's `replayArithmeticProblem`), so a
report that breaks it is refused there too. Examples: 20 started and run B could not answer
5: posted, 15 of 20. 20 started and run B could not answer 6: no report. 24 started, 4
dropped by run A, 3 one-sided: 7 × 4 = 28 is more than 24: no report.

**A flagged turn (changed 12/5, R9).** A turn an extractor flags as an instruction is never
ruled, and it is COUNTED on the run (flagged when it was run A's extractor, one-sided when
it was run B's). **A replay writes nothing to the live store.** Before 12/5 it marked the
real conversation as a hit of the instruction screen, for good: one false positive of a
replay's extractor took the conversation's summaries and drafts away. What follows: a turn
a replay flagged may be given to a later replay's extractor again, and is counted again each
time. No hold is raised on the ledger for it: a replay posts nothing about any item (not
even that one exists). A live item of that conversation is still screened and extracted as
every live item is, and a mark an earlier version left (pattern `replay-extractor-flag`) is
still read as the screen hit it was stored as.

**What leaves the machine.** Two requests, listed in the settled log like every other:

```
POST /v1/replays/preflight
{ "replay": { "channel", "kind": "dm", "manifestHash", "tuple": { "rules", "model", "promptHash", "extractorVersion", "harness" } } }

POST /v1/replays
{ "replay": { "runId", "channel", "kind": "dm", "manifestHash", "tuple": { ... as above ... },
              "items", "agreeAB", "agreePersonA", "agreePersonB", "personReplied", "at" } }
```

Ids, hashes, whole numbers, a whole-second time, and the tuple (the model's name, the prompt's
hash, the extractor's version: what every ruling already carries). No text, no name, no
length, no item id, no conversation id. A replay posts no item, ruling, hold, draft or
outcome and opens no card; its rulings are compared in memory and dropped, and never enter
the item store. The state kept between sweeps is `baseline.json` in the data folder (0600):
the time of the last run, the time and count of starts that built no report, and a report
the ledger has not taken yet.

**On a failure, only codes are kept.** A failed step's detail can hold text the model chose
(the name of a tool it tried to call), and a replay's prompt holds one of your stored
messages. So for a replay's steps the run record, the summary and the stop lines carry the
failure's code and fixed words, never its detail.

**The budget.** Every process counts in `budget.maxModelCalls`. A turn costs 4 model calls
(extractor A, ruler A, extractor B, ruler B; no retry) and the canary 1. A run starts only
when the sweep's own work did not run short and `1 + 4 * turns` calls are left, `turns`
being the turns to replay, at most `baseline.maxItems` (81 calls for 20 turns, 105 for the
default 26); otherwise it is skipped (`budget`, `sweep-short`) and the next sweep tries. A
dropped turn is replaced only while 4 calls are left for it. Fewer than 20 turns to replay:
no run (`too-few-turns`), since a smaller run can never be a noise floor.

**The post.** `recorded` or `replayed`: done. A report route that is missing (404, 501) is
"not available": the report is kept and the next sweep posts the same run again, with no
model call. So is a post that got no answer, or an answer that names another run. While a
report waits no new run is made; after 30 days it is dropped. A refusal by code (for example
`REPLAY_TOO_SOON`) is recorded and the report dropped; a code is kept only when it has the
shape of a code. None of these fails or stops a sweep.

**It needs manifest 0.4.0.** What you did is compared with a run's action through the
manifest's own outcome set (`replied` matches `reply`; `no-reply` matches `skip` and
`archive`). The pack registers 0.4.0 since cutover piece B6; under a manifest that declares no
outcomes (0.3.0 and earlier) the step reports `manifest-has-no-outcomes` and does nothing.

**What it proves, and what it does not.**

- It measures how often two runs of the same agent (extractor and ruler; one model each, one
  prompt each, one extractor version: one tuple) gave the same would-be action on your real
  past messages. The ledger's noise floor is ALL your runs it recorded in the last 90 days
  added together (their agreed turns over their turns; changed 12/5 after the review of F5:
  it was the lowest run, which flattered a rate), whatever pack manifest each ran under (R2:
  a new manifest no longer retires a low floor), and it exists only once one run was made
  under the current manifest. The 90 days count from when the ledger recorded the run, not
  from this machine's clock (R8).
- **This machine chooses when to run and which run to post** (a limit until an edge-held
  receipt exists, F7). A copy of this program changed for the purpose could run many times
  and post only the run it prefers, once in 6 days. The ledger cannot see a run that was not
  posted. The measures page says so beside the figure.
- The figure is this machine's own report. The ledger checks that the counts are possible,
  that a ruling of yours was recorded under the same tuple in the last 30 days, that no other
  run of that tuple was taken in the last 6 days, and that the run has no more turns than it
  knows messages of yours. It cannot check that the counts are true: nobody but this machine
  can re-run a replay. The measures page says so beside the figure.
- Beside it, how often each run's action matched what you did. This is NOT a blind check of
  the agent and is never the number a type is judged by: the label is your behaviour as read
  from a stored thread, not an answer you gave to a question. A reply is a reply, whatever
  made you write it; "no reply" means only that the other person wrote again more than the
  due period later with nothing of yours in between.
- The turns are not a sample of your inbox. They are the newest resolved turn of each
  conversation the edge happens to hold, and a conversation is held only because its row was
  once unread with a thread read due. Most are turns you answered (`personReplied` says how
  many), so "matched what you did" mostly measures one side: how often the agent would have
  said "reply" to a message you did answer.
- Turns resolved after the edge first saw the conversation are left out, because a card of
  ours may have been in view. One hole is known: an item purged after 90 days unseen and
  seen again later is a new item, and the edge no longer knows it once showed a card for it.
- The replayed input is not the live input. A live `dm` is extracted and ruled from its list
  row (a cut preview); a replayed turn from the whole message. And the read itself is not
  replayed. The run measures the extractor and the ruler on messages, not the reading of rows.
- It says nothing about invites, followers or comments: there is no history to replay.

**The summary lines**, only with the step on:
`baseline replay: N turn(s) extracted and ruled twice; the two runs agreed on N; matched what you did: run A N, run B N; you had replied to N; report recorded`,
or `baseline replay: not run (<why>)`, or
`baseline replay: started, NO report (<why>); ...` with the time it will not be tried again before.

## The content hash is keyed

Every item the edge reads gets a **content hash**: one value that says whether the item is
new, changed or unchanged. The edge keeps it in the local store and sends it with the item's
digest and with every ruling; the ledger compares it and nothing more.

Until this change the hash was a plain SHA-256 of the item's kind and text. That made it a
way to check a guess: someone who knew what a message said (the person who sent it does)
could hash the text and look for the result in the ledger's log, in an export of it, in the
journal of receipts, or in the store's file.

**It is now keyed.**

```
contentKey  = HMAC-SHA-256(storeKey,   "bantuo/edge/content-key/v1")
itemSubkey  = HMAC-SHA-256(contentKey, "bantuo/edge/content-item/v1\n" + channel|externalRef)
contentHash = HMAC-SHA-256(itemSubkey, "bantuo/content/v2\n" + canonical JSON of what it covers)
```

It is still 64 hex characters, and it still covers the same thing: the item's kind and its
text, or for a DM row its kind, the name and the preview.

- **The content key never leaves this machine.** It is derived from the store key in your
  login keychain, under its own label, each time the store is opened. It is not stored, not
  sent, and not in the journal. The ledger never has it, so the ledger's operator cannot check
  a guessed text against a hash either, now or after your data is deleted there.
- **Each item has its own subkey.** The same text in two items gives two hashes. And you can
  prove one item's text to someone else by giving them that one item's subkey, without giving
  up the key.
- **Two installs give two hashes.** Another machine (another store key) hashes the same item
  differently. Almost every item already had a different reference on another machine; this
  adds the conversations that did not. If two machines of yours read the same conversation,
  the ledger sees the second one's read as a change and rules it again, once per change.
- **A new sign-in changes nothing.** The key comes from the store key, not from the seat: the
  same item sent again under a new seat is the same content to the ledger.
- **What a lost keychain item costs.** Without the store key the store cannot be opened at
  all, as before. A new key means new references (already so) and new hashes: every
  conversation the ledger knew is read as changed once and ruled again, and a silent check
  that was open on one of them is lost.

**The edge says which hashes are keyed.** Each item digest carries `contentKeyed: true` when
its hash is. The ledger writes that word in its log, so the verifier can count keyed and
unkeyed observations. The word is sent only to a ledger whose sweep plan says it takes it
(`capabilities.contentKeyed`); an older ledger gets the keyed hash without the word. A ledger
that issues receipts refuses an item without the word (`CONTENT_HASH_UNKEYED`), so an edge
built before this change cannot witness.

### Items first read before this change

**Nothing is re-hashed at the switch.** The ledger holds the old hash of every item it was
sent, and a ruling's id, and with it whether that ruling was drawn for a silent check, is
made from that hash. Changing it would void every standing ruling. So:

- An item the ledger already holds keeps its unkeyed hash until its content changes. The
  next time it changes, the new observation is keyed.
- An item the ledger was never sent is re-keyed the first time this build opens the store.
  Nobody else holds its old hash. A DM row among these is read as changed once more (the
  store keeps the row's text, not which parts of it the hash covered). It was never posted,
  so no ruling is lost; the cost is one more extraction, one more read of its conversation
  page when conversations are read, and its received time moves to that sweep.
- Two kinds of item look "never sent" to the store although the ledger does hold them: one
  whose post the ledger took but never answered, and a held item the ledger answered
  `UNKNOWN_ITEM` for before the upgrade. Each is re-keyed too, and the ledger then reads it
  as changed where the old build would have been told `unchanged` or `duplicate`: one more
  observation of it. No ruling is voided (neither has one).
- From now on, when the ledger says it does not know an item (`UNKNOWN_ITEM`) and the item
  is still on its unkeyed hash, the edge re-keys it before it sends it again, witnessing or
  not. Sending the unkeyed hash once more would put a guessable value in the log for nothing.
- New items are keyed from the start.

**For an item still on its unkeyed hash, everything is as it was before:** someone who can
guess its text can confirm from the ledger's log, an export, or the store's file that it
arrived and how it was ruled. That lasts until the item changes or leaves the store (the
retention, 90 days at most after it was last seen).

**Where old unkeyed hashes stay, and for how long:**

- **The ledger's log, for good.** It is append-only: the unkeyed hashes it holds from before
  this change are there permanently.
- **The store, in the rows of items not changed since**, until each changes or leaves.
  When an item changes, the watch kept for the ruling made on its old content no longer
  keeps the old hash: it is replaced there by a keyed stand-in in the same step. What that
  watch still holds is its ruling's id, which was made from the unkeyed hash (and is in the
  ledger's log for good); it goes with the watch (its outcome, 30 days, or the retention).
- **The settled logs (`settled/*.jsonl`) written before this change, for up to 90 days.**
  Each holds, in the clear, every body that sweep sent: the unkeyed hashes, and the spans
  and excerpts too. The migration does not delete them: they are your record of what left
  the machine. The retention (`retentionDays`) deletes each in its turn. `content-hash
  status` says how many are left and after which day the last one goes; delete them by hand
  sooner if you would rather not keep them.
- **A journal of receipts started by a build from before this change.** That only exists if
  such a build witnessed, which no released ledger allowed. Its entries are a record and are
  never rewritten.
- **Not in the store's file once a hash is replaced or its row is gone.** Replacing a value
  in a database row does not by itself remove its old bytes from the file: they stay in the
  write-ahead file, and a build without `secure_delete` also leaves the bytes of rows it
  deleted or moved in space the database no longer uses. This build does three things. Its
  connection to the store runs with `secure_delete` on, so what it deletes or rewrites is
  zeroed. The migration rebuilds the file once (`VACUUM`), whether or not it re-keyed a row,
  to take out what the old build left in unused space. And after the migration, and after
  each re-key, it folds the write-ahead file back and empties it at once. For an item that
  changes or is deleted in an ordinary sweep the old bytes are gone from the database file
  at once and from the write-ahead file when the sweep closes the store. If the file is
  busy when the migration's rebuild is due, it is tried again at the next sweep, and
  `content-hash status` says it is still owed.

### The upgrade, step by step

1. **Install this build** of the edge (and of the plugin's commands) in place of the old one.
   The ledger must already take the keyed word; an older ledger gets keyed hashes without it.
2. **Run a sweep as usual, with witnessing still off.** The first open of the store migrates
   it: one new table, two new columns, one trigger, the never-sent items re-keyed, the file
   rebuilt once. Nothing is sent for the migration itself. The rebuild needs free disk space
   of about the size of `store.sqlite`, for a moment.
3. **Run `content-hash status`:**

   ```
   node dist/cli.js content-hash status
   ```

   ```
   content hashes: 412 item(s) in the store. 316 keyed under this machine's key; 96 not keyed (first read before the keyed build, and not changed since).
     3 of the unkeyed still owe the ledger a post (the item, its hold, its ruling, or an outcome waiting to be posted).
     14 settled log(s) in this data folder were written before this store's hashes were keyed: each holds, in the clear, the unkeyed hashes (and the spans) of what that sweep sent. The last of them is deleted by the first sweep after 2027-03-07 (retentionDays). ...
   ```

4. **Sweep until it says 0 owed, then turn `witness.enabled` on.** Once the edge witnesses,
   everything it posts is also written in the journal of receipts. A ruling posted then for
   an item on an unkeyed hash puts that hash in the journal.

**The edge checks step 4 itself.** It does not start witnessing (its first journal) while
unkeyed items still owe a post: the sweep is refused before anything is read, with the count
and this cure. If you accept it as it is, set `witness.startWithUnkeyedOwed: true`.
**How long "0 owed" can take:** usually one or two sweeps (a kept ruling or hold is posted
by the next sweep that reaches the ledger). The slow case is an outcome the ledger keeps
refusing: it stays owed until it is given up, at the latest when its ruling is 30 days old.
If you do not want to wait that out, the override is for exactly that. Once a
journal exists the edge is never refused for this (that would leave a witnessing edge
unable to sweep); the run record and the summary then say how many such items there were.

The status command also says how many unkeyed items have a ruling still watched for an
outcome: an outcome observed later names that ruling's id, which is made from the unkeyed
hash. A watch ends with its outcome or 30 days after its ruling. That count does not stop
witnessing from starting.

**Superseded rulings** (piece 5b). When an unkeyed item's content changes, the item gets a
keyed hash and is no longer counted above, but the ruling made on its OLD content is still
watched, under an id made from the unkeyed hash. The status command says so in two lines of
its own, counted for items first read before this store's hashes were keyed:

```
  1 outcome(s) are waiting to be posted for a ruling made on content its item no longer has (the item changed since), on an item first read before this store's hashes were keyed. ... each is owed too: the next sweep posts it.
  2 ruling(s) of that sort (made on content their item no longer has) owe nothing now and are still watched for an outcome: ...
```

The first is OWED like any other: the edge does not start witnessing while one waits (it
would put that ruling's id in the journal), and "0 owed" means nothing in either line. The
second does not stop witnessing. The store does not record which of these rulings were made
before the item's hash was first keyed, so each is counted: a ruling made after it is
counted too, which can only delay the first witnessed sweep by one sweep. Until piece 5b
neither was counted, and the last line could say "nothing in this data folder can be
matched against a guessed text" while such a ruling was still watched.

The command reads the store's file and the names of the settled logs, and nothing else. It
needs no key, takes no lock and sends nothing; it works while a sweep runs. It opens the
store read-only and never changes it. SQLite may make the store's `-shm` and `-wal` side
files in order to read it; they hold nothing new. (The other way to read, an "immutable"
open, makes no file but can misread a store a sweep is writing at that moment.)

**Do not go back to an older build.** Once this build has opened the store, do not run a
build from before this change on the same data folder. The old build opens the store
without an error, but it does not know the keyed hash: it reads every keyed item as
changed (for each item with a standing ruling the ledger voids it and the item is ruled
again), and it writes unkeyed hashes back. This build catches what it can: a trigger in the
store puts any row the old build writes a hash into back to "unkeyed" at that moment, so
such a row is never sent with the keyed word, `content-hash status` counts it correctly,
and coming back to this build does not change those items a second time. The next sweep of
this build says how many hashes the old build wrote, and rebuilds the store's file once more
(the old build leaves what it rewrites and deletes in the file's unused space). It cannot
undo the voids.

**An unkeyed item is never sent as a new or changed observation while witnessing.** The
ledger would refuse the whole request. An old item can be due to be sent again when the
ledger said it did not know the item's id, when a request that carried it never got an
answer, or when you signed in again before it was answered. In each, the edge re-keys the
item just before it sends it. Its stored ruling, the thread read kept for it and its outcome
watches move to the new hash with it. An unanswered request made before this change is not
sent again to a ledger that takes the word: it is closed (`EDGE_CONTENT_UNKEYED`) and its
items go in a new request.

**After a restore of the ledger.** When the ledger is restored from a backup, the edge sends
again what the ledger lost, and after a restore its journal cannot account for it sends
every item again. Both only ever take items that have a nonce, and an item gets a nonce
only by being sent under witnessing. In the order above (witnessing first turned on with
this build) no unkeyed item ever has one, so a restore re-sends no unkeyed item and costs
nothing here. An item first posted before witnessing is not sent again after a restore at
all: the journal never covered it. The one case with a cost needs a store that witnessed
under a build from before this change: there an old item the ledger still holds, sent again
re-keyed, is read by the ledger as changed. That is one more observation of it, and a
ruling standing on the old one is voided and the stored ruling posted for the new one.

### What a holder of your log or your receipts file still learns

Someone who has the ledger's export or the receipts file, and no key, still learns:

- That an item arrived, its kind, and when it was received. A sender who knows when they
  sent can match an item by its time.
- How it was ruled: the decision type, the answer, the edge-check codes, whether a draft was
  made, and the outcome with its time.
- Counts: spans, trigger hits, requests per sweep, items per request.
- For invitations and followers: whether there were mutual connections, and the one-byte
  sender bucket, which links two items of one sender inside your own log.
- From the journal alone, by trying the few values that are not in the clear: the same kind,
  counts, mutual-connections fact and bucket.
- For an item first read before this change and not changed since: everything, as before.

What they no longer learn: whether a given text is the text of any item.

### What the keyed hash does not protect

The keyed hash closes one thing: checking a guessed text against a hash. It does not hide
text that is somewhere in the clear.

- **The request bodies and the settled log carry text in the clear.** Every item that is
  not held is sent with its spans and its 280-character excerpt. Someone who holds a request
  body or a settled log reads that text directly and needs no hash. The settled folder is
  readable by you only; keep it so.
- **The ledger's operator can read that text** for as long as your data key exists there:
  the spans and the excerpt are encrypted under a key the ledger can unwrap. What the keyed
  hash adds against the operator is that nothing guessable is left once that key is gone.
- **In `store.sqlite` some columns are in the clear by design:** an item's reference (for a
  conversation, `dm:<threadId>`), its link, when it was received and seen, its state,
  whether its hash is keyed (`hash_scheme`) and how many times its hash was written
  (`hash_rev`, so: how many times the item changed); since when the store's hashes are
  keyed (`keyed_since`, which is when you upgraded); and for a stored conversation, who
  spoke each message and how many messages there are. The text of bodies, names and
  messages is sealed.
- **A sealed body has exactly the length of its text** (plus 28 bytes). Someone who holds
  the store's file, and knows an item's kind and roughly when it arrived, can check a
  guessed text by its length alone. A sender who has the file can tell which row is their
  message that way for most items. This is a known limit. Padding sealed values to a few
  fixed sizes would close it; it is not built.

## The kill switch (GAP-193(e), 12/11)

You can stop Bantuo per channel, or on every channel, from the queue (`/q/killswitch`). Stopping takes one click; resuming
takes your passkey. The switch is in your log (`killswitch.on`, `killswitch.off`), and the sweep plan carries it.

- **What the edge does.** Every sweep reads the plan first. If Bantuo is stopped on the sweep's channel (or on every
  channel), the sweep reads nothing and rules nothing: no pack is registered, no page is opened, no model step runs,
  nothing is posted and nothing is drafted. Its status is `kill-switch`, its exit code is 0, and its summary says
  `sweep <id>: stopped (kill switch)` with one `  kill switch: ...` line: never `refused` and never `stop:`, because it is
  what you asked for. A plan whose switch cannot be read is different: the sweep refuses (exit 3) and says so.
- **A sweep already running** when you stop finishes its reads; the ledger keeps no draft from it
  (`DRAFT_UNDER_KILL_SWITCH`: the edge sends the ruling again without its draft), and its cards come without drafts. The
  next sweep stops at the plan.
- **The plan reads in the journal.** With witnessing on, the edge writes a `plan` row in its journal whenever what its
  plan says of the kill switch changes (the first read, then each stop and resume), or the newest receipt it holds has
  changed since its last plan row (so a sweep after one that sent is placed again), with the newest receipt it held when it
  read it. At most one a sweep, and never while nothing changes: a silent ledger, which gives no receipt, still adds no row. Give your receipts file to the verifier
  (`--receipts`): it then knows which of your stops a sweep saw and which writes were already in flight, without guessing.
  A verifier before 0.20.0 refuses a receipts file that holds a plan row: publish 0.20.0 first.
- **Release the edge WITH OR BEFORE the ledger.** An edge built before the switch does not read it: against a ledger that
  has it, that edge keeps reading and ruling on a channel you stopped (the ledger still keeps no draft from it, but the
  reads happen). And the verifier (0.20.0) counts those writes as `KILL_SWITCH_SEAT_WRITES`, PARTIAL. So the order is:
  the verifier first (0.20.0), then this edge, then the ledger. This edge against an older ledger is unchanged: that
  ledger's plan says every switch is off.

## One subkey per job (GAP-198(e), 12/11)

The store key in the keychain does no job directly. Each job has its own key, made from it with
HKDF-SHA-256 (`src/crypto.ts`, `EDGE_SUBKEY_INFO`): AES-256-GCM for every sealed column, and one
HMAC key each for the party key, a thread message's key, a superseded watch's stand-in, the seat
mark and the sender bucket. The ref key and the content key were already derived under labels of
their own and are not changed: what they make (external refs, content hashes, hold refs) is in
the ledger's log, the receipts and the journal.

A store made by this build is on **key scheme 2** from its first row. A store made before is on
scheme 1 (the store key does every job) and keeps working as it did until it is moved, once:

```
node dist/cli.js store-key status
node dist/cli.js store-key upgrade --dry-run      # counts only; the store is opened read-only
node dist/cli.js store-key upgrade                # backup first, then one transaction
```

The upgrade keeps every item, party and thread: it rebuilds each index from the store's own
inputs and checks each against the old one first (a thread message's day is recovered the same
way), and it pins every known party's sender bucket to the one the ledger already holds. The
journal, the settled logs and everything sent are untouched. **Never open an upgraded store with
an older build**: nothing in it opens under the store key any more, and the store refuses it: on
key scheme 2, every write of a sealed value runs a trigger that calls a function only this build
registers, so an older build stops at its first store write with `no such function:
bantuo_store_key_scheme_2_build_required` and writes nothing. Three keyed values are **not**
covered by the guard, and each fails safe if an older build ever wrote one (in practice it stops
at its first sealed write before it reaches them): a **`thread_screen_hit`** key made under the
old key matches no message, so that message is screened again and held again, never let through;
a **seat mark** (`witness_meta.seatMark`) made under the old key matches no token, so the edge
learns its seat from the ledger's answer, as it does for a new token; an **outcome watch's
stand-in** for a superseded hash is only ever compared to be found unequal, and any value under
any key is still unequal to every content hash, so the watch stays superseded. Before the upgrade, back up
the data folder; the way back is that copy (the upgrade also writes `store.pre-subkeys-<time>.sqlite`), restored before the next sweep.

## The journal of receipts (the edge as witness)

**Off by default (`witness.enabled`), and off is the edge it was.** With the switch off a
sweep sends the same requests, leaves the same files, writes the same run record and prints
the same lines as before this was built, byte for byte. `test/witness-off.test.ts` pins all
five, over three sweeps that use every route (items with a retry, holds, rulings with an
error answer, an outcome, a baseline replay), against values taken from the edge before it.
(Since the keyed content hash the pin allows named differences and no other: what the keyed
hash added to the store's schema, the word `contentKeyed` on each item digest when the
ledger takes it, and the value of each content hash and ruling id. The test undoes the first
two byte for byte and compares with the same pinned values. Off is NOT the old edge in every
case: the test's header lists what else differs and cannot show in its story, among them the
store's migration, an item answered `changed` where the old build got `unchanged`, and the
new command.)
Nothing below exists then: no journal, no hello, no nonce. One line is new with the switch
off, and only against a ledger whose plan says it issues receipts: a note that nothing is
witnessed and that such a ledger will refuse unwitnessed writes once its log has a receipt.

On, **and only when the ledger's sweep plan says it issues receipts**
(`capabilities.witness: true`), the edge keeps its own record of what it sent and of every
receipt the ledger gave it. The verifier reads that record beside your export of the ledger's
log (its check 7, with `--receipts`), so the ledger cannot remove or change what your edge
sent, up to the newest receipt your edge holds, without it showing. What it cannot show is in
"Limits" below. (Until 2026-12-08 this said "a later release of the verifier": check 7 has
shipped since.)

```json
"witness": { "enabled": true }
```

### What the journal is, and where

`witness.db` in the data folder, beside `store.sqlite`. One journal per install, whatever
seat the edge holds (a seat lasts 90 days; each row names its seat, and after a new sign-in
the same journal goes on under the new seat). It is made the first time a sweep witnesses and
never before.

**What someone who holds `witness.db` or its export learns.** It has no text of an item, no
quoted span, no name, no link, no reference and no draft. It is not free of what you did. It
holds:

- your person id and seat ids, and a timeline of every request the edge made: the route, the
  time, and how many things it carried;
- for each item: its nonce, the id the ledger gave it, its content hash, its manifest, when
  it was received, the receipt it was sent after, and (piece 5b) its channel and its kind
  (`linkedin`, and `dm`, `invite`, `follower` or `comment`), in the clear;
- for each ruling: its item, the decision type, the answer, the edge-check codes;
- for each hold: its item and the reason (`instruction` or `trigger`);
- for each outcome: its name, where it was read (`list`, `thread`, `connections`), the time,
  and for a reply to a draft the draft's class and distance.

**The content hash is keyed, for an entry that says so.** An item's entry says
`contentKeyed: true` when its hash was made under this machine's key (see "The content hash
is keyed" above): a guessed text cannot be checked against it. **An entry without the word
holds an UNKEYED hash**, a plain SHA-256 of the item's kind and text: someone who can guess
the text of that message (the person who sent it can) can hash the guess and find out from
this file that the message arrived, when, and how it was ruled. A ruling's entry carries its
item's hash and no word of its own: it is keyed exactly when the item's observation is. An
unkeyed hash reaches the journal of an edge that first witnessed with this build in one way:
a ruling (or an outcome, which names the ruling's id) posted while witnessing for an item
first read before the keyed build. The edge will not start witnessing while such posts are
owed unless you say so, and `content-hash status` says how many there are. A journal started
by a build from before the keyed hash also holds unkeyed hashes, in its own item entries; no
released ledger let such a build witness.

**The item digest can be searched.** An item's entry shows its `manifestHash` and
`receivedAt` beside its nonce and content hash, and those are most of what its digest is
made from (and, since piece 5b, its channel and kind, so that a verifier can place an item
the ledger never recorded). What is left to guess is small: two flags, two small counts, whether
there were mutual connections, and the one-byte sender bucket. Trying them all is a few
thousand hashes for most items and never more than a few hundred thousand, which takes no
time: a holder can learn those too for each item. **Keep the journal
and its export as private as the store.** It is a plain SQLite file, readable by its owner
only (0600), and not sealed under the store key, for one reason: you must be able to hand its
export to a verifier, and a sealed journal would be lost with a lost keychain item. The item
digest is not keyed on purpose: the verifier must be able to recompute it from your export
alone, and it gives away only what the export already shows in the clear.

One row per request to a route that writes under your lock on the ledger (`/v1/items`,
`/v1/rulings`, `/v1/holds`, `/v1/outcomes`, `/v1/replays`) and per hello (`/v1/receipts`):

| In the row | What it is |
| --- | --- |
| `n`, `dv`, `seatId`, `route`, `post` | Its place in the journal, the version of its digests, the seat, the route, and the post id: a UUID made for this one request |
| `sentAfter`, `sentAt` | The newest receipt the journal held when the request was sent (what the request named as `after`), or null; the edge's clock, in whole seconds |
| `entries` | One per thing the request carried: a digest, and the clear fields listed above |
| `answer` | Null until the ledger answers. Then the receipt, its place in the ledger's order (`order`), the status, the ledger's word for each entry (`recorded`, `known`, `duplicate`, `stale`, `refused` with its code, `landed`), and what the ledger said of the receipt (`replayed`, `unknownAfter`) |
| `link`, `ackLink` | Two local chains, over the rows and over the answers in the order they came, so a damaged file is seen. The journal also keeps its own last link and counts, and refuses to open when its rows do not come to them |

**The row is written before the request is sent** and completed when the answer comes. A
process that dies in between leaves the row. The exact body waits, sealed like every body, in
`store.sqlite` (and goes with the retention like everything there).

What a witnessing sweep does differently:

- **An open hello first.** A hello of an earlier sweep that has no answer is sent again
  before anything else, the same bytes under the same post id. A ledger that had taken it
  answers with its first receipt, and says again what it said of it. While it has no answer
  nothing new is sent, and it is never given up: every sweep sends it again until it is
  answered, however long the ledger was away.
- **Then the hello**, before any page is read or any model runs, naming the newest receipt
  the edge holds. One hello a sweep. It goes before every other request, so the ledger's
  word on a restore is heard before anything can move the newest receipt.
- **Then the other open requests** of earlier sweeps, each as it was. A ledger that had
  taken one answers with its first receipt and writes nothing a second time; one that never
  got it takes it now. One that gets no answer waits, sweep after sweep (attempts are not
  counted against it), and the sweep goes on: only new requests to that same route are held
  back while it waits, so a route that is down does not take the edge offline and does not
  pile up open rows. A row is closed without sending only after a new sign-in (a post id
  belongs to its seat), when its kept body has gone with the retention, or when it has had
  no answer for fourteen days (`EDGE_TIMED_OUT`: its route is then free again and the sweep
  sends what is still due itself). An open hello is never closed that way. One that names a
  receipt the ledger lost is refused whole and closed, and the sweep sends what is due itself.
- **A nonce per item.** Each new item gets 32 random bytes from the system's random source,
  kept on its row and sent with every post of it. The ledger makes the item's id from them,
  so it does not choose the id. When the ledger answers with another id it already knew the
  item (after a lost store, or from another seat): the journal says `adopted` and the sweep
  goes on.
- **Each observation names the receipt it was first sent after**, fixed with the nonce.
  Changed content is a new observation with a receipt of its own.
- **The newest receipt** is the newest in the ledger's order, not the last to arrive: a
  receipt that comes back late, for an old request sent again, does not become the one new
  requests name.
- **One post id per request.** A retry of the same bytes reuses it. When the ledger says the
  id cannot be used again (`WITNESS_POST_REUSED`), the request goes once more under a new id,
  as a new row; a second refusal is kept for the next sweep. That refusal names the receipt
  the post id already has: when an old request turns out to have landed, its row is completed
  with that receipt and its entries are marked `landed` (the ledger has them; what it said of
  each is not known).

The run record of a witnessing sweep has a `witness` block (the hello's receipt, requests
journaled, receipts held, adopted items, anything put back after a restore), and the summary
one or two lines.

### The commands

```
node dist/cli.js receipts export [--out receipts.json] [--no-hello]   # say hello, then write the journal as the file the verifier takes
node dist/cli.js hello                                   # say hello and journal the receipt; reads nothing
node dist/cli.js witness gap                             # your own word that the journal may be missing rows
node dist/cli.js witness gap --journal-lost              # your own word that the journal itself is gone
node dist/cli.js witness retire [--no-hello]             # your own word that this install is finished, for good (--no-hello: for a COPY)
node dist/cli.js witness earlier-record                  # your own word that this data folder was started on a sign-in that had an earlier record
```

- **`witness earlier-record`** (piece 6; it needs verifier 0.15.0 or newer, and 0.16.0 is
  the current one. An older verifier refuses a receipts file that holds the row: the
  command's own first line says to update the verifier to 0.15.0 or later before saying the
  word. See "The release order" below). Run it ONCE in a data folder that you
  started on a sign-in that already had a record of receipts somewhere else: you reinstalled
  and the old data folder is gone; you retired the old folder and began a new one; or this
  is the fresh folder you began after two copies of one folder went separate ways. It
  writes one row to the journal and sends nothing. It can be run before the folder's first
  sweep (the journal is started for it) or at any time after. It says first what it means
  and that it cannot be taken back.
  **Why it exists.** While something must stay hidden from you, the ledger hands you a CUT
  export, which can end weeks before your new folder's first receipt. In that file the
  verifier finds receipts in your sign-in's name (the old folder's) and none of your new
  journal's requests. From outside, that is exactly what a log written again looks like, so
  without your word it FAILS (`RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`). With
  it, the verifier reads your journal as one that begins after the cut: not a pass, not a
  failure, and it counts how long that lasts (past 54 days it says so; past 68 it fails,
  because a ledger may not keep a cut that long).
  **What it does not do.** It is not `witness gap --journal-lost`. It changes nothing in a
  whole export, and nothing the edge does. It excuses nothing written in your sign-in's
  name at or after this folder's first request. If you still have the old folder's receipts
  file, giving it to the verifier as well is better than this word.


- **`receipts export`** writes the whole journal as one JSON document (format
  `bantuo-receipts`, version 1; the schema is `ReceiptsFile` in the core package) to standard
  output, or to a file readable by you only (0600). Keep a copy off this machine, somewhere
  as private as the store: it is your proof, and it survives a lost laptop.
  **It says hello first** (since verifier 0.14.0, the last part of piece 5 of the edge as
  witness): with `witness.enabled` on it takes the sweep lock, sends the plan request and
  one hello (exactly what `hello` does: open requests of earlier sweeps first, no page read,
  no model call), journals the receipt, and THEN writes the file. So the file's newest
  receipt is from the moment of the export. That matters because the verifier counts nothing
  that stands in the ledger's log after the newest receipt your file holds (the "tail":
  `TAIL_NOT_COUNTED`): your own answers to cards since your last sweep would otherwise be
  in no count.
  **It says when it was written** (`exportedAt`, since piece 6 of the edge as witness; it
  needs verifier 0.15.0 or newer, and an older verifier refuses the file with its "update
  the verifier" line). The key holds this computer's clock at the moment of the export, in
  whole seconds, and it is written on EVERY export: with `--no-hello`, when the hello got no
  answer, while a sweep holds the lock, on a retired install, with witnessing off. It is a
  key of the file, not a row of the journal, so two exports of one journal differ in it and
  in nothing else. Why it exists: when a ledger stops answering, the journal stops growing.
  A sweep that gets no answer to its first write stops before it says hello and journals
  nothing; a hello that gets no answer stays open and is sent again, as the same row, by
  every later sweep and export. So no row says when you last looked, and this key does. The
  verifier reads the age of a CUT export (a file the ledger ends early while something must
  stay hidden from you) from this time and from your journal's own times, never from a time
  the ledger writes. It is your own clock and unsigned: a clock that is wrong by weeks
  moves it. Keep this computer's clock on network time. (*Corrected 2026-12-08:* a clock
  wrong by a few days is enough near the cut's bound, where the slack is 3 days; and two
  installs whose clocks differ by more than four days can fail beside each other. See the
  verifier's README, "A cut export".)

  **The release order.** The verifier first (0.16.0 or later reads these rows, and a 0.14.0
  verifier refuses a receipts file that has `exportedAt` or an `earlier-record` row; the one
  to publish is 0.17.0, which this build needs: see the copy guard's "Release order"), then
  this edge, then the
  ledger's switch that hands out cut exports. If you run your own copies, update the
  verifier before the edge, every time.

  | Case | What the command does |
  | --- | --- |
  | `witness.enabled` on, the ledger answers | The hello, then the file. It says `hello: receipt …` and to export your log next |
  | `--no-hello` | Sends nothing, takes no lock, reads only; says no hello was sent. The same journal gives the same bytes |
  | A sweep holds the lock | Does not wait and does not send; writes what the journal holds and says so. Export again when the sweep has ended |
  | The ledger cannot be reached, refuses the hello, or issues no receipts; no seat token | Says which, and writes the file all the same (exit 0). An unanswered hello stays open in the journal and the next sweep sends it again |
  | `witness.enabled` off | Sends nothing and says nothing: the command is what it was before this piece |
  | After `witness retire` | Sends nothing and says nothing: a retired journal takes no row. The file says `"retired": true` |
  | No journal | Exit 1, as before |

  What is said of the hello goes to STANDARD ERROR when the file goes to standard output
  (so `receipts export > receipts.json` still writes the file and nothing else), and to
  standard output before the "receipts written to" line with `--out`.
  **NEVER on a copy.** If this data folder is a COPY of the one your edge runs in (another
  computer, a second folder), or was put back from a backup while the edge goes on running
  elsewhere, pass `--no-hello`. A hello from a copy is answered (it is the same sign-in), so
  the ledger's log gains a receipt in your seat's name that the LIVE folder's journal has no
  row for. The verifier then fails the live install's file for good (`SEAT_EVENT_NOT_SENT
  [receipt]`), and it refuses the two files together (they began as one record and went
  separate ways). The command says this every time it makes a hello. Before this piece the
  export only read, so an export on a copy was harmless; now only `--no-hello` is.
  **If it has already happened:** it is the copied-folder case below ("Do not copy a data
  folder that witnesses"). `witness gap` on the live folder excuses one stretch, and a
  single stray hello is one stretch. So: (1) stop the copy for good, **with
  `witness retire --no-hello`** (a plain `witness retire` says one more hello from the
  copy: a second stretch, which the one gap row does not excuse); (2) on the live folder
  run `witness gap`, then a sweep, then export again. Check 7 is then PARTIAL
  `WITNESS_GAP`, for good. Steps 1 and 2 may come in either order. If the copy said hello
  more than once, between sweeps of the live folder, retire BOTH with
  `witness retire --no-hello` and start in a new, empty data folder with the same sign-in.
  In the NEW folder, say once that its sign-in had an earlier record: `bantuo-edge witness earlier-record` (before the first sweep, or any time after).
  **A data folder that cannot be written** (a read-only copy) cannot take the sweep lock:
  the export says the hello could not be made and writes the file all the same.
  **Then export the log from the ledger at once, and let no sweep run in between.**
  Receipts file first, log second: the other way round, a sweep (or this hello) between
  the two reads to the verifier as a log that ends before a receipt you hold.
- **`hello`** does what a sweep does before it reads (open requests, then the hello) and
  nothing else. `receipts export` now does this itself; run `hello` alone when you want a
  receipt over the log without writing a file.
- **`witness gap`** is for one case: **you restored this machine's data folder from a
  backup** (Time Machine, a migration), so the journal is older than what your edge really
  sent. Run it once, after the restore and before the next sweep. It adds a row that says
  "rows may be missing before this one", with the time and the newest receipt before it. The
  verifier then reads what stands before that row as a gap in this record: PARTIAL, not a failure.
  Without the row the verifier is right to fail: the ledger's log holds things your journal
  does not account for. It is refused when there is no journal or an empty one.
- **`witness gap --journal-lost`** is for the other case: **the journal itself is gone**
  (deleted, empty, or no longer a file the edge can read) while the store shows the edge has
  witnessed. The edge then refuses to sweep (below). This command starts a new journal whose
  first row says the one before it was lost; whatever stood in its place is kept beside it
  under another name (with its write-ahead file), never deleted. It is refused on an edge
  whose store does not show it ever witnessed. The next hello names no receipt. Everything your edge
  sent before is then not witnessed, and the verifier says so. It is refused while a readable
  journal is there. Neither form runs by itself: only you know what happened to the folder.

- **`witness retire`** is for an install you are done with: the computer is being given
  up, or the edge has moved to another one. It adds a LAST row to the journal (the time, and
  the newest receipt the journal holds) and nothing else: no request is sent and no key is
  used. After it:
  - nothing is ever written to this journal again (the journal itself refuses a row or an
    answer after that row), and EVERY sweep from this data folder is refused before any page
    is read, with `witness.enabled` on or off, and so is `hello`, for good. **It cannot be
    taken back.** To run the edge on this computer
    again, use a new data folder: a new install, with its own journal and its own sign-in
    (if you sign the new folder in with the SAME sign-in, say so there once:
    `bantuo-edge witness earlier-record`);
  - **It says one last hello first** (with `witness.enabled` on; the open requests of
    earlier sweeps go again before it, as in every sweep). The retired file's newest receipt
    then stands after everything the ledger has written so far, your own answers since the
    last sweep included. That matters because a retired install can never be given a newer
    receipt: whatever stood after its newest one would be in no count of the verifier, for
    good, when its file is the only one given. **If the hello cannot be made** (the ledger
    cannot be reached, no seat token) the install is retired all the same, and the command
    says so and what it costs: the row is your word, not the ledger's, and you must be able
    to retire an install whose ledger is gone. The row names the newest receipt the journal
    holds when it is written, with the hello or without it. With `witness.enabled` off no
    hello is tried.
  - **`--no-hello` sends nothing**, and the row is then exactly what it was before the hello
    existed. **Always use it to retire a COPY of a data folder** (or one put back from a
    backup while the edge runs elsewhere): a copy's hello is one more receipt in your
    seat's name that the live folder's journal has no row for. For an install that is not
    a copy the flag only costs you the last receipt (above).
  - `receipts export` writes the file with `"retired": true`. **Export it and keep it.**
    Given to the verifier with every other install's file and `--all-installs`, it makes
    anything written in this install's seat's name after that row a FAILURE
    (`SEAT_EVENT_AFTER_RETIREMENT`). Without the file you cannot say that;
  - requests that had no answer when it was retired stay open in the file: the verifier
    finds the ones that reached the ledger by their own ids.

  What the row is worth, plainly: it is inside the journal's chain, so a file with the row
  cut off, moved or changed no longer follows its own chain and the verifier will not use
  it. The chain is not keyed or signed, so someone who HOLDS the file can write it again
  without the row (it then reads as a live install: the verifier says PARTIAL for what
  stands after it, never a pass) or with a row added. Only you hold your receipts files.
  The row is your word to yourself; it proves nothing to anyone else. It is refused when
  there is no journal or an empty one, and a second `witness retire` writes nothing.

`hello`, both forms of `witness gap` and `witness retire` write the journal, so they take
the sweep lock and are refused while a sweep runs (exit 75). `receipts export` takes the
lock only for its hello, and when a sweep holds it the export goes on without one (it is
never refused for the lock).

**Do not copy a data folder that witnesses.** A second computer is a second install: sign
it in by itself and let it start its own journal. Two copies of one data folder that both
keep sweeping write two journals that began as one, under the same sign-in. The verifier
refuses the pair ("began as ONE record and then went separate ways") and no command joins
them. The way on: retire one copy (`witness retire --no-hello`: a copy is always retired
without a last hello); on the copy you keep run
`witness gap` and then one sweep; export its receipts file again and give the verifier that
file only, without `--all-installs`. A gap row excuses ONE stretch of the log: what the
stopped copy sent after the kept copy's last request before you said so. When that is all
of it, check 7 is PARTIAL (`WITNESS_GAP`), not a pass and not a failure. If the two copies
took turns, what the stopped copy sent between earlier requests of the kept copy still
fails, as everything does without the gap row; the verifier cannot tell it from something
the ledger wrote. Two ways on then: run the verifier with no receipts file; or retire BOTH
copies, each with `witness retire --no-hello` and BEFORE the new folder's first sweep (a
hello from an old copy after the new install has begun is a receipt inside the new
install's record that it has no row for, and its file then fails; neither old file is given
to the verifier afterwards, so a last hello would buy nothing), and start again in a new,
empty data folder with the same sign-in, say there once that the sign-in had an earlier
record (`bantuo-edge witness earlier-record`), and give the
verifier that new install's file only (what the copies sent is then "not witnessed":
PARTIAL, never a failure; without that word a CUT export that ends before the new folder's
first receipt fails it).

**Reinstalling, or starting again in a new data folder with the same sign-in.** The new
folder has its own journal, and your sign-in is older than it. Say so once in the new
folder: `bantuo-edge witness earlier-record`. Keep the old folder's last receipts file if
you have one, and give both files to the verifier.

**The queue skip line (`skipLine.enabled`, off by default).** With it on, and only when the
ledger's sweep plan says `capabilities.skipLine`, the edge posts at the end of every sweep
(zero skips included) what the sweep could not make an item of: the sections it read, the
start pages it meant to read and did not reach (`notRead`), and per section and code a count
(`POST /v1/skips`): elements skipped one by one (`item_*`), a whole section dropped because
its page fitted no layout (`section_unread`, exactly 1 per section), rows whose last speaker was
unknown (`speaker_unknown`), and items dropped as duplicates (`duplicate_ref`). Closed words
and counts only: a thread page is reported as `thread`, never by its id, and an unknown page
or code as `other`. The counts are this edge's own word: an edge changed for the purpose can
report any counts, and the ledger cannot check them. The queue page shows the newest report. With witnessing on, it is
journaled first, and the copy guard asks before it, like every new request. Publish verifier
0.18.0 first: older verifiers cannot read a log that holds the report.

**Re-draft from a note (`draft.redraft.enabled`, off by default; cutover gap C6).** With it on,
and only when the ledger's sweep plan says `capabilities.redraft`, every sweep that drafts reads
the person's open re-draft requests (`GET /v1/redrafts`: the card, the few words they wrote on it,
and the draft they wrote them on) and drafts each again under every guard a first draft has: the
hold, the do-not-engage list, the skip file, the drafting notes and rules, the instruction screen
on the input and on the previous draft, the fact check (an unsourced claim is marked, never
dropped), the copy check. The answer goes back on `POST /v1/redrafts`: the new draft with a
one-line change note, or a closed code saying why none was made. A reason that may pass (the
model budget, `maxPerSweep`, which re-drafts share with first drafts, an unreadable notes file)
leaves the request open for the next sweep. The note is the person's own words: it goes to the
drafter above the input fence, like the drafting notes, and is never written to the settled log,
a run record or the summary. With witnessing on, the answer is journaled first and the copy guard
asks before it. Publish verifier 0.21.0 first: older verifiers cannot read a log that holds a
re-draft event.

**The copy guard (`witness.copyGuard`, off by default).** The edge cannot tell a copy of its
data folder from the folder itself by its own files. The ledger knows which request of your
sign-in it took last, and the guard asks it. With `witness.copyGuard`
on (it needs `witness.enabled`), and only when the ledger's sweep plan says
`capabilities.copyGuard`, the edge asks the ledger (`GET /v1/receipts/newest`: it sends its
seat token and nothing else; the answer is the post id of the newest request the ledger gave
THIS sign-in a receipt for, or none) at the start of every run, and before every NEW
witnessed request. A new request is written to the journal first and asked about second. It
is never asked before a request of an earlier sweep is sent again with its own bytes. The
answer must be a request this journal holds, answered or not. If it is not, this data folder
is behind: another folder with the same sign-in has sent since this one last did, or this
folder was put back from a backup. The edge then sends nothing new and stops the run
(`refused`, exit 3) with this message:

> This data folder is behind (EDGE_RECORD_BEHIND), so nothing new was sent. The usual cause:
> another copy of this folder, signed in as you, has sent since this one last did, or this
> folder was put back from a backup. (The newest request the ledger holds from this sign-in is
> post id …, and this folder has no record of it.) Which of these is it?
> 1. You set up a new computer from this one (Migration Assistant, a copied folder), and the
>    old one still runs. Stop the edge on the computer you are leaving: there, run
>    `bantuo-edge witness retire --no-hello` (if THIS is the computer you are leaving, run it
>    here, and you are done). Then, on the computer you keep (read the cost below first):
>    `bantuo-edge witness gap`, and sweep.
> 2. You put this folder back from a backup. Then, in this folder (read the cost below
>    first): `bantuo-edge witness gap`, and sweep.
> 3. You reinstalled, or started a new data folder, on a sign-in that had one before. Run
>    `bantuo-edge witness earlier-record`, and sweep.
> 4. You run two data folders on this computer with one sign-in. That does not work: they
>    share one sign-in, so the one that sweeps first keeps working and this one stays
>    refused. Stop this one (`bantuo-edge witness retire --no-hello`), then start it again as
>    a NEW data folder with its own `keychainService` in its config, and sign it in by itself.
> 5. None of these. Do not write `witness gap`. Turn `witness.copyGuard` off and sweep. What
>    then stands in your sign-in's name that this folder did not send, the verifier reads by
>    where it stands: between this folder's own receipts it FAILS (`SEAT_EVENT_NOT_SENT`);
>    after this folder's newest receipt it reads PARTIAL (`TAIL_NOT_COUNTED`); under another
>    seat it reads PARTIAL (`SEAT_NOT_WITNESSED`), and FAILS (`SEAT_NOT_IN_ANY_FILE`) only
>    with `--all-installs`.
>
> Before you write `witness gap` (cases 1 and 2): it cannot be taken back. From then on,
> every log checked against this folder's record reads PARTIAL (`WITNESS_GAP`), never a full
> pass. The next sweep sends what was waiting. If a hold of yours was raised only in the
> forgotten stretch, later checks on that item can count as misses (`GAP_HOLD_DRAWN`, never a
> failure) until the edge holds the item again, or until you release the hold in the queue if
> you judge the item harmless (keep a real hold: the number is not worth it). An outcome that
> only the forgotten stretch recorded counts from when THIS folder sees it again; one it never
> sends again, or sends after its 30 days, counts as neither a match nor a miss: it stays in
> the lower bound. The longer this folder stays refused, the more outcomes it can see again
> only after their 30 days, so the sooner you act, the less it costs.

The message leads with the usual, honest cause. The same answer comes from an honest ledger
when a copy or a backup is the cause, so the message blames no one.

*The ways out*, in short. The gap row (cases 1 and 2) lets exactly one request through: the
one after it, whose receipt is then the newest. `witness earlier-record` (case 3, and a new
data folder on a sign-in that already has receipts, which is refused until you say it) does
the same. The gap is offered whenever the folder is behind, also with work in flight: the
next sweep sends what was waiting. The edge never raises your holds again after a gap.

*What a refusal leaves.* Refused at the run's start, the run's hello is written to the
journal and closed at once with `EDGE_RECORD_BEHIND`, never sent: a dated trace in your own
file that the ledger said "behind" (the verifier prints it as a line, never a finding).
Refused before a later request, that request's row stays OPEN: the verifier treats it as a
request the ledger has not taken, until it is sent again and answered. Such a row is never
closed after 14 days. `witness retire` (with or without `--no-hello`) closes it, before the
retired row, as never sent (`EDGE_NEVER_SENT`). One case is NOT closed as never sent: if
this folder is signed in again (a new seat) while a stopped row waits, the next sweep closes
that row `EDGE_SEAT_CHANGED`, as it does any open row of an old seat, and the verifier reads
it as a request that may have left. The honest cost: what the row carried is charged only if
it is never sent again. The sweep sends what is still due itself, under the new seat; an
outcome past its 30-day watch, for instance, is not sent again, and is then charged. (It is
kept so on purpose: read as never sent, a ledger could say "behind" before an outcome, force
a new seat, and drop a real miss.)

*Hearing about a refusal.* A refused run that nobody watched (a scheduled sweep) is written
down in the data folder (`copy-guard-refused.json`: the time, the post id, and the journal's
row number at the refusal). Until you act, it is said again, once each time, by:

- every other `bantuo-edge` command you run (on standard error), and `bantuo-edge notice`;
- **each Claude Code session**: the plugin's SessionStart hook runs
  `bantuo-edge notice --session-start` when a session starts or is resumed (not on `/clear`
  or a compaction, so once per session). It shows you the note, and tells the session's model
  what you were shown and that the ways out are yours to take: it is told never to run
  `witness gap`, `witness retire` or `witness earlier-record` for you, and never to turn the
  guard off for you. The hook reads only: no lock, no keychain, nothing sent, nothing written
  to the journal. It prints nothing when there is no note, and it exits 0 whatever goes wrong
  (no config, a bad config, a damaged note: it stays quiet), so it cannot stop a session;
  Claude Code gives it at most 10 seconds. It
  finds your edge through `BANTUO_EDGE_CONFIG`, as the plugin's commands do.

The note ends when you act: a gap row (`witness gap`, or `witness gap --journal-lost`), an
earlier-record row, a retire, a run whose hello the ledger answers, or turning
`witness.copyGuard` off (way out 5; any command or session then removes the note). A note
this build wrote is not said again once its refusal has ended, even if the file outlived the
act (a crash between the act and the note's removal, or the act done by a build that does
not know the note): the journal shows the act after the refusal's row, and the note is read as over. (A note
written before this build names no row, and is said until one of the acts above removes it.) The run record names the refusal too (`witness.copyGuard.behind`).

*When the ledger cannot answer.* No answer, a 5xx, a 429, or an answer with no post id: the
edge sends nothing new (fail closed); a request already journaled stays open and goes again
with the next run. The run ends `offline` (exit 0), never `refused`: a scheduled job can tell
the ledger being away from a copy refusal (exit 3). A plan with no `capabilities.copyGuard`, or a `404` on the question (an
older ledger, or one half way through an update): the edge goes on as without the guard, with
a notice in the run record (fail open).

*Limits.* It catches a copy at its second move, not its first: the first folder to send after
the copy was made goes on. It works per sign-in: a copy signed in again on another computer is
out of its reach (its file and this one still begin as one record, and the verifier refuses
the pair, `RECORD_DIVERGED`). It is a check, not a lock: two folders sending at the same
instant both go through. It changes what the edge sends; what the verifier accepts changes
only by the gap-site rules and its reading of `EDGE_NEVER_SENT` and `EDGE_RECORD_BEHIND`, all
in the verifier's README. The ledger can answer it falsely: a false "not behind" is the state
without the guard; a false "behind" stalls the edge (it could anyway) and asks you for a gap
row at a moment of its choosing, and a gap row excuses one stretch the ledger can fill. A hold
forged there no longer hides a draw, and an outcome forged there scores nothing (the gap-site
rules). A change of the item and its void forged there after a check was drawn can still keep
ONE check out of the headline: only a check whose outcome is a reply on the thread, and the
lower bound keeps it (the verifier's README, "F7"). Anything else forged there is marked not
vouched for. The verifier cannot tell a gap row the ledger prompted from one you chose. Write
`witness gap` only for a copy or a backup you know of.

*Release order.* The verifier that reads the rows this guard closes (`EDGE_NEVER_SENT`,
`EDGE_RECORD_BEHIND`) is **0.17.0**. Publish it FIRST, then this edge, then turn on the
ledger's `BANTUO_COPY_GUARD`, then `witness.copyGuard`. A verifier older than 0.17.0 reads a
row closed `EDGE_NEVER_SENT` as one that may have left, and charges it.

`bantuo-edge witness gap` says, BEFORE it writes its row, that the word cannot be taken
back: the row stays in the journal, every log checked against that journal is PARTIAL
(`WITNESS_GAP`) from then on, and it excuses one stretch only. The command asks nothing (it
is run from scripts too), so read that line before you run it a second time.

### The refusals

Each stops the sweep in its preflight, as `refused` (exit 3): nothing is read, no model runs,
nothing is posted.

1. **The ledger stopped witnessing.** The journal is not empty and the sweep plan no longer
   says the ledger issues receipts. An edge that has a journal does not send unwitnessed
   writes: ask the operator.
2. **The ledger does not hold the newest receipt this edge was given**
   (`WITNESS_AFTER_UNKNOWN`). Part of its log is gone and it has not said so. Ask the
   operator. The edge does not try again without the receipt and does not start a new
   journal: either would turn "the ledger lost part of its log" into "the edge lost its
   record". There are two ways on, and neither is the edge's: **the operator writes a restore
   marker** in the ledger's log (another one, if the log already has one: a seat may name a
   lost receipt once after each marker); or, when the log has a marker, **you sign in
   again** (a new seat is taken once after any marker).
3. **The journal is lost.** The store shows this edge has witnessed, and `witness.db` is
   missing, empty, not a database, or shorter than it says it is. The edge never starts a
   new journal by itself: its first hello would name no receipt, as if the edge had never
   held one. Put the file back from a backup (then `witness gap`), or say it is gone
   (`witness gap --journal-lost`).

Four more stops, each with its own line: with `witness.enabled` off, a ledger whose log has
receipts refuses the first write (`WITNESS_REQUIRED`), and the sweep stops and says to turn
the switch on; a ledger that refuses an item's nonce (`WITNESS_NONCE_REQUIRED`,
`WITNESS_NONCE_REUSED`) is a fault to report, never sent again in a loop; a ledger that
refuses an item because its content hash was not said to be keyed (`CONTENT_HASH_UNKEYED`)
stops the sweep the same way: this build keys every hash it sends while witnessing and says
so, so the answer means a fault of the edge or the ledger, or a store in a state this build
does not know. The request is not sent again, the items are kept, and the line says to run
`content-hash status` and report it; and a ledger that
answers the hello for another person than the journal's is refused (one journal, one person).

One refusal is the edge's own and comes before the hello: **witnessing is not started while
unkeyed items still owe a post** (see "The upgrade, step by step" above). Nothing is read
or sent and no journal is made. Sweep with `witness.enabled` off until `content-hash
status` says 0 owed, or set `witness.startWithUnkeyedOwed: true` to accept it.

### After the ledger was restored from a backup

When the operator has restored the ledger and said so in its log, **the ledger's answer says
so**: `unknownAfter` when the request named a receipt it no longer holds (it takes one such
request from a seat), and `restoredSince` on a seat's first receipt after the marker whatever
the request named. Either is in the journal, so what follows is owed until it is done, on
this sweep or any later one. The edge asks the ledger which of its earlier receipts it
still holds (a hello that names one; the ledger refuses a receipt it does not hold), halving
each time, and writes a `restore` row: its own note of what it found. Then, once, it puts
back what the journal shows was lost:

- **Items** go again with their original nonce and **no receipt** (`after: null`, said
  outright). Their rulings were already made, so they must not look as if they had been sent
  blind: the ledger gives each a card and never checks it silently.
- **Their rulings are posted as stored.** A re-sent item never passes the extractor or the
  ruler again.
- **Holds** are raised again, and **outcomes** go back to pending. An outcome whose ruling
  was lost waits until the ledger has the ruling again.
- An item that had changed before the restore comes back as its first observation, so its
  ruling has another id; what was watched for the lost ruling moves to the new one.
- An item not yet answered for, whose receipt was lost, goes with no receipt.

**What the verifier says meanwhile.** Until this edge has swept once after the restore, a
verify run FAILS with `RECEIPT_AFTER_HEAD [restore-not-yet-met]` and tells you to do exactly
that: run a sweep, export the receipts file, then the log. After the sweep it reads
`LOG_RESTORED` (PARTIAL, for good), with what was lost and what is back counted. A lost
ruling that its week's seed draws counts against the ledger as a miss even though the edge
sent it again: sent a second time it can no longer be checked silently
(the verifier's README, "A log put back from a backup").

An item this machine no longer holds (older than `retentionDays`) cannot be sent again; the
run record counts those. A second restore is searched among the receipts the first did not
lose.

**When the journal cannot say what was lost.** A journal that begins after a gap (the one
before it was lost and you ran `witness gap --journal-lost`, or it was put back from an older
copy and you ran `witness gap`) does not hold everything the store has sent. After a restore
of the ledger it then sends again **every item the store holds a nonce for**, unless the
journal covers the restore: the request whose answer told of it named a receipt the ledger
holds, and that receipt was given after the gap. (A new journal's first hello names no
receipt; a journal put back from an older copy names one from before the gap: in both the
pass runs.) Every item goes with no receipt, 200 a sweep until all have gone, and with them
the outcomes it had posted for their rulings (each waits until its ruling is acknowledged
again). The ledger answers "unchanged" and "replayed" for what it still holds and writes
nothing for it. Each such restore has a pass of its own: a second one sends everything
again. This is the limit of a lost journal: the edge can put the ledger's log back, but it
can no longer show which of it the ledger had lost. **Not covered:** an item first posted
before witnessing was on has no nonce, and is not sent again by this pass.

When the ledger says it was restored and the receipt the edge named is one it holds
(`restoredSince` alone: the usual case after a new sign-in on a log that has a marker),
nothing that stands before that receipt can be lost: the edge asks nothing about those,
sends nothing again, and writes its note at once.

Two limits of the search, both of theory: it assumes the ledger's log is a prefix of the one
the journal knew, which two restores with no finished search between them can break (the
edge then re-sends more or less than was lost; re-sending is harmless, and what it misses
the verifier shows); and a sweep asks at most 40 questions. A search that needs more (many
receipts that came back late, with no known place in the ledger's order) goes on in the next
sweep from where it stopped: its questions and their answers are in the journal. Until it is
finished, a sweep reads nothing. The `restore` row is the edge's own note: the verifier excuses a missing receipt only
by the ledger's own marker in its log, never by this row.

### Limits

- **Content is not bound.** The journal binds what the ledger writes in the clear (ids,
  hashes, enums, counts). The text of an item, a span, a draft and the sender check's result
  are encrypted on the ledger and are in no digest.
- **The first receipt is trust on first use.** Whatever the ledger's log held before your
  first hello is bound as it stood then.
- **Your own answers** on the ledger's pages are not in the journal: the edge never sees them.
- The journal is your record. A ledger working with a modified edge can still shape a
  number; receipts are not signed, so they convince you, not a third party.
- **When the person is also the operator.** Receipts from your own edge against a ledger you
  run yourself convince no one else: the witness and the ledger are the same hand. Only a
  public anchor (not built) or someone else's log changes that. (Added in piece 7, from the
  design's section 14.)
- **Times are compared, not proven.** Where a receipt pairs an event with your edge's own
  record, the verifier compares the two clocks, and a disagreement is a flag. Your computer's
  clock is unsigned too.
- **A gap row is your word, and it costs.** `witness gap` excuses one stretch, and every log
  checked against this record reads PARTIAL (`WITNESS_GAP`) from then on, never a full pass.
  Nothing vouches for what stands in that stretch. The verifier cannot tell a gap row the
  ledger prompted (a false "behind" from the copy guard) from one you chose.
- **A replay** is re-run by the edge alone. Receipts do not touch it.
- **A cut export.** While something must stay hidden from you, the ledger may hand you a
  CUT export that ends weeks before today. With your receipts file a cut can delay what you
  see. It cannot change what your edge sent and was given a receipt for. It binds nothing
  before your edge's first receipt, and not your own answers on the ledger's pages. A
  silent ledger, an old download, a wrong clock, and which week the ledger chose inside the
  bound are not settled by the files: the verifier's README lists every stated limit ("What
  a cut file with a receipts file does NOT show"). In the worst honest case a cut stands
  about 64 to 65 days. From about day 54 until the spot-check card's due date, up to about
  11 days, the result is PARTIAL, and never `CUT_TOO_OLD`. (Day 0 is when your edge first
  sent the request whose receipt the cut ends on, about when the hidden week opened, read on
  your edge's clock.) With your own edge's rulings
  holding the cut and its full receipts file given, it is `CUT_HELD_BACK`; `CUT_NOT_BOUNDED`
  there means another install's rulings, whose file you did not give, or a stale receipts
  file. Way out: answer or decline every open spot-check card (a card put on Later, or parked after a second Later, counts as open) and export again, or wait.

## Configuration

A JSON file named by `BANTUO_EDGE_CONFIG` (or `--config <file>`):

```json
{
  "planeUrl": "http://127.0.0.1:8787",
  "pacing": { "command": ["bash", "/path/to/pace.sh"], "threadCommand": ["bash", "/path/to/pace.sh", "thread"] },
  "checkpointStopFile": "~/.bantuo/li-checkpoint.hold",
  "checkpointReportCommand": ["/path/to/report-checkpoint"],
  "chromeDeviceId": "<device id of this machine's Chrome, picked as in Setup below>",
  "budget": { "maxModelCalls": 40 },
  "reads": { "maxPages": 3, "maxThreads": 0, "connections": false },
  "self": { "profileSlug": "<the id in your own linkedin.com/in/<id>/ address>" },
  "draft": { "enabled": false, "skipFile": "~/.bantuo/draft-skip.json", "notesFile": "~/.bantuo/drafting-notes.txt", "maxPerSweep": 6, "recentChars": 6000 },
  "outcomes": { "enabled": false, "maxThreadReads": 2 },
  "baseline": { "enabled": false, "maxItems": 26, "maxMinutes": 10 },
  "doNotEngage": [],
  "witness": { "enabled": true }
}
```

**For testers (the setup to start from).** Witnessing is ON in this sample, and it is the tester setup: with it your edge
keeps its own record of what it sent and of every plan read (`receipts export`), which is what lets the verifier check the
ledger from your side, and the kill switch exactly. (The code's own default is still off, for installs that never set it.)
When you send your export for a check, send your receipts file WITH it, made at the same sitting:

```sh
bantuo-edge receipts export --out receipts.json   # on the computer that runs your edge; it says hello to the ledger first
# then, at once: the export from the queue (Export), and send both files together
```

`doNotEngage` (default empty): people never to engage with. An entry is a display name
(`"Ada Madeup"`), a handle (`"@madeup-ada"`) or a profile address in any common form
(`"https://www.linkedin.com/in/madeup-ada/"`, `"linkedin.com/in/madeup-ada?trk=x"`,
`"/in/madeup-ada"`), or an X address (`"https://x.com/madeup_ada"`, `"twitter.com/madeup_ada/status/1"`: the
handle is taken). Names are compared whole, case and spacing aside, and as the skip list
keys them (a trailing parenthetical such as a pronoun taken off; Cyrillic and Greek
look-alike letters folded to Latin). The folding works in both directions, so a listed name
written in Cyrillic also matches a Latin namesake who looks the same. That over-matches,
which is the safe direction: the namesake gets no draft. A profile address is compared by its profile id with a
message's stored conversation, since the LinkedIn rows show names only; a bare handle is
compared with profile ids too.

An item from a listed party carries the trigger hit `do-not-engage` (a `settle` becomes
`null`, edge check `TRIGGER_HIT`), is never replayed by the baseline, and never gets a draft.
A match on the row's name is made when the item is read. A match that needs the
conversation (a profile address, or the conversation's own name) is made once the
conversation is known, before the extractor, ruler or drafter sees the item, with the same
effect: the card names the hit. The reader has read the conversation by then.

An entry written `hold:<entry>`, with exactly that lower-case prefix (for example `"hold:https://www.linkedin.com/in/madeup-ada/"`)
HOLDS the person's items, besides tagging them. Such an item is held in code (a `trigger`
hold whose quote is the person's display name only), so it reaches no extractor, ruler or
drafter, and goes to the ledger as a bare digest (no excerpt, no fields). The list's hold
comes before the instruction screen: when the screen would also fire, the hold still quotes
the name only. A match on the row's name holds the item before its conversation is opened. A
match by profile address can only be made once the conversation has been read, so the READER
has seen it by then. The extractor, ruler and drafter still never see it. Listing a held
person by name as well avoids the thread read (the import does). One exception: when the
instruction screen fires on the row itself and the person is listed by address only, the
conversation is never opened, the list cannot match, and the screen's own hold quotes the
words it fired on. Any other spelling of the prefix (`HOLD:`, ` hold:`) is an ordinary name
entry. The entries are never
posted or logged. An entry that can match nothing (a sub-page such as `/in/<id>/detail/…`,
an app link such as `/mwlite/in/<id>`, a company page, a member-id link `/in/ACoAA…`) is
counted in a note on every sweep.

**Limits.** These are not caught:
- a person who changed their display name, listed by name only;
- look-alike letters from scripts other than Cyrillic and Greek;
- a member-id link (`/in/ACoAA…`), since LinkedIn shows people by their public id;
- a sub-page link;
- a comment, which matches by its name only (the notifications page gives no profile link).

A draft made before its party was listed, and kept on this machine for a later post (a post
that failed), is checked again before that post and dropped. A ruling's post is otherwise
sent again as it was kept.

`draft` (all optional; see "Drafts"): `enabled` (default `false`), `skipFile` (a local JSON
file of people not to draft for; no default), `maxPerSweep` (default 6 drafter runs a sweep),
`recentChars` (default 6,000: how much recent message text one drafter is given), `notesFile`
(your drafting notes, a local plain-text file; no default), `rules` (`offers`, `commitments`
and `dates`, each default `true`, and `bannedWords`, default the seeded list; see "Your
drafting notes and the drafting rules"). Drafting
replies to messages needs `reads.maxThreads` above 0; replies to comments do not. With
drafting on and `reads.maxThreads` 0 the config is valid and every sweep's summary says that
no message gets a draft.

`outcomes` (all optional; see "Observed outcomes"): `enabled` (default `false`),
`maxThreadReads` (default 2: the most outcome thread reads in a sweep while a reply-owed
thread is due). `reads.connections` (default off) lets the outcome step load the connections
page; it does nothing with `outcomes.enabled` off. An outcome thread read needs
`reads.maxThreads` above 0 and `self.profileSlug`; with the step on and either missing, the
config is valid and every sweep's summary says that replies are recorded from the list only.

`reads.captureNewPages` (default off; absent is off): the capture-only reads of C4 and C5
(founder 12/12). It does nothing unless the sweep also runs with `--capture`, and it never turns
capture on. See "Capture-only pages" under "Diagnostic capture".

`baseline` (all optional; see "The baseline replay"): `enabled` (default `false`), `maxItems`
(default 26, from 20 to 40: the most stored turns one run reports; 4 model calls each, and one
for the canary), `maxMinutes` (default 10, from 1 to 60: the wall-clock cap of one replay).

`self.profileSlug` is how a message of a thread is known to be yours (see "Who spoke"). It is
required when `reads.maxThreads` is above 0 (the config is refused without it) and not used at
0. It must be the id alone (letters, digits, `-`, `_`; 3 to 100 characters), not an address.

Optional: `dataDir` (default `~/.bantuo/edge`), `claudeBin`, `claudeEnv`, `passEnv`,
`allowPlugins` (default `[]`: plugin names allowed whatever their source; see the startup check), `models`
(reader, extractor, ruler, summarizer, drafter), `authStatusCommand`, `keychainService` (default `bantuo-edge`),
`retentionDays` (at most 90), `stepTimeoutMs`, `post`. Commands are argv arrays, run without
a shell. The seat token is read from the keychain:
`security add-generic-password -s bantuo-edge -a seat-token -w`.

`planeUrl` must be https, or http on 127.0.0.1, [::1] or localhost: the seat token goes in
every request's header.

**Setup: the pinned browser (`chromeDeviceId`).** It must be the Chrome on the machine that
runs the sweep, signed in to LinkedIn. A sweep is never pointed at another machine's browser.
Do not pick the id from `list_connected_browsers`: every browser it lists reports
`isLocal: true`, so its output cannot tell you which one is on this computer. Use Chrome's own
picker instead:
1. In an interactive Claude Code session on this machine (not a sweep), ask it to run
   `switch_browser` from the Claude in Chrome tools. Chrome shows a Connect prompt in every
   connected browser.
2. Click **Connect** in this machine's Chrome, the window in front of you.
3. Ask which browser is now in use (`list_connected_browsers` marks it), and copy that
   browser's device id into `chromeDeviceId`.

Repeat it if you reinstall the extension or Chrome, since the id may change; a wrong or stale
id makes every reader step refuse (`BROWSER_PIN`), which is the safe failure.

**One machine, one browser.** No pacing ledger is shared across machines. If LinkedIn is
also read from another computer (other runners on the same account), you coordinate the two
yourself: the sweep's pacing command and checkpoint stop file cover this machine only.

**What an agent step inherits.** Each `claude -p` gets only `PATH`, `HOME`, `USER`, `LOGNAME`,
`LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR` and `TZ` from the edge's environment (enough for Claude
Code to sign in with your account), plus `claudeEnv`. Anything else, including
`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, proxy variables and a parent Claude Code session's
own variables, reaches a step only when you name it in `passEnv` (e.g. `["ANTHROPIC_API_KEY"]`
if you sign in with a key).

**Known limit: the keychain.** An item that `security add-generic-password` creates trusts
`/usr/bin/security`, so any process running as you can read the seat token and the store key
with `security find-generic-password -w`, with no prompt. The edge reads them through that
same binary, so a narrower access list (`-T ""`) would make every read ask you in a dialog,
which a scheduled sweep cannot answer. These secrets are as safe as your user account; a
closer fit needs a native keychain call from a signed binary.

## Run

```
npm run build
node dist/cli.js sweep              # one sweep; prints a summary, writes a run record
node dist/cli.js sweep --capture    # the same, and keeps the pages it read (below)
node dist/cli.js sweep --channel x  # the X read (below: "X")
node dist/cli.js settled            # the newest settled log: every body this machine sent
node dist/cli.js captures           # list diagnostic captures: path, age, page count
node dist/cli.js captures --delete  # delete every capture now
node dist/cli.js capture-threads --attended --keep-until 2026-12-23   # ATTENDED, by hand: keep up to 25 past conversations (or --names <file>, up to 200) for the reader's replay (see "The thread corpus")
node dist/cli.js replay-threads <corpus-dir>               # offline: the current thread reader over a kept corpus; prints no content
node dist/cli.js simulate <corpus-dir> [--limit N] [--turns all|last]
                                                           # offline: extractor, ruler and drafter at each past turn of the corpus (at most N, default 20;
                                                           # at most 4N model calls); a private HTML report (inside the corpus folder, deleted with it)
                                                           # sets each draft beside what you actually sent.
                                                           # Posts nothing, opens no store, reads no LinkedIn; prints counts only
node dist/cli.js unlock             # remove a sweep lock by hand (see below)
node dist/cli.js receipts export    # say hello to the ledger, then write the journal of receipts as the file the verifier takes (--no-hello: read only; see "The journal of receipts")
node dist/cli.js hello              # say hello to the ledger and journal its receipt; reads nothing
node dist/cli.js witness gap        # after YOU restored the data folder from a backup, or the copy guard named a copy you know of: mark the gap in the journal
node dist/cli.js witness gap --journal-lost   # after the journal itself was lost: start a new one that says so
node dist/cli.js witness retire     # this install is finished for good: the journal's last row says so (see "The commands")
node dist/cli.js notice             # is a copy-guard refusal waiting for you? (reads only; see "The copy guard")
```

As a plugin: `/bantuo:sweep` runs the same command, without `--capture`. The plugin also has
ONE hook (`hooks/hooks.json`): when a Claude Code session starts or is resumed, it runs
`bantuo-edge notice --session-start`, which says a copy-guard refusal that is still waiting for
you, and nothing otherwise. It reads only, sends nothing, and always exits 0. It finds your edge
through `BANTUO_EDGE_CONFIG`, as the plugin's commands do: a session started without it set
hears nothing. See "The copy guard", "Hearing about a refusal".

**Exit codes.**

| Code | Meaning |
| --- | --- |
| 0 | Done. For `sweep`: the sweep ran (also when it ran offline and read nothing) |
| 1 | An error the command did not expect (it prints `bantuo-edge: <message>`) |
| 2 | The sweep stopped on a login wall or checkpoint and wrote the stop file |
| 3 | The sweep refused at its preflight: the checkpoint stop file is present, no pinned browser is configured, or Claude Code is not signed in. It stays so until you act |
| 64 | Usage: an unknown command or flag |
| 75 | `SWEEP_LOCKED`: a sweep holds the data folder's lock. Nothing was read or changed; try again later. Also `captures`, `captures --delete`, `capture-threads` and a refused `unlock` |
| 76 | `SWEEP_LOCK_LOST`: this sweep's own lock was removed (`unlock --force`) or taken while it ran. It stopped at once: no further page read, no further post |

**One sweep at a time (changed 12/4, E6, and again after review).** A sweep takes a lock file,
`<dataDir>/sweep.lock` (mode 0600), before it touches anything else in the data folder, and
removes it when it ends, also when it fails. The lock holds the sweep's pid, **that process's
start time**, when the lock was taken and a random token; it is written once and never
rewritten. At each page read the sweep writes the time into a small file of its own beside it
(`sweep.lock.beat-<token>`), which is how a refused command can say how long ago the holder
last made progress.

A second sweep over the same folder (the schedule's while you run one by hand, with or
without `--capture`; the baseline replay runs inside a sweep and is covered with it) reads
nothing, posts nothing and changes nothing but its own run record: status `locked`, **exit
code 75** (its own, apart from the stop file's 3), `locked.code` `SWEEP_LOCKED` in the run
record, and one line that names the holder's pid, how long it has held the lock and how long
ago it last read a page. `captures` and `captures --delete` delete in the data folder, so
they take the lock too and are refused the same way while a sweep holds it.

**When a lock is taken over.** Only when its process is provably gone: the pid names no
running process (the sweep was killed, the machine restarted), or the pid names a process
that started at another time than the lock says (the number was reused). **Age never makes a
live sweep's lock stale**: a sweep that slept with the machine or ran long is still running.
If the start time of a live pid cannot be read, the lock is held. **Its dates do not matter
either**: a lock dated after this machine's clock (the clock moved) is judged by its process
like any other. A path at `sweep.lock` that cannot be read as a lock at all (junk, a
directory, a symlink, which is never followed) is held while it is fresh and replaced once it
is six hours old by its own modification time; a directory with content is moved aside, never
deleted (an empty one left aside is removed by a later sweep once it is a day old).

**A sweep that loses its lock stops, at its next check.** Before each page read, each model
step, each post and before it stores what it read, the sweep checks that the lock is still its
own; and again as soon as each reader or model step returns, before that step's result is
stored or posted. If the lock was removed (`unlock --force`) or another sweep took it, the
sweep ends there: status `lock-lost`, exit code 76, one `stop` line. It reads no further page
and posts nothing more; a step's result that came back after the lock went is discarded; what
it had not yet stored is picked up by the next sweep, as after a killed one.
One thing of a discarded read IS written down: when the lock went while a reader ran and its
page had loaded, the run record names the page (`pagesLoadedThenDropped`, page ids only) and
the summary says "loaded and then dropped when this sweep lost its lock (nothing of it was
kept; it may now be marked read on LinkedIn)". The page is not in `pagesRead`; it was opened
in the browser all the same.

**What `unlock --force` does not do: stop the sweep at once.** The checks are points in the
sweep, not a hold on it. A sweep whose lock you force away goes on to the end of what it is
doing: the rest of its current step (a page read or a model step can run for minutes, and a
reader goes on reading its page), or, when the lock goes just after a check, the store writes
and the post that follow that check up to the next one. Until then nothing stops a second
sweep you start, and both may write the store. So after `unlock --force` on a sweep that is
still running, wait for it to end (exit 76) before you start another. The window needs a
forced unlock to open; the check after each step narrows it; it is not closed.

**A hung sweep is shown, never ended.** When the holder is alive and has read no page for
over six hours, the refused command's line says so in capitals. Nothing here ends a process
or takes its lock. You clear it: end that process (the next sweep then takes the lock over),
or use the command below. One caution: if the lock recorded no process start time (`ps` could
not be read when it was made), the pid in it may by now belong to another program. The
refusal then says so and does NOT tell you to end that process; `unlock --force` is the way
out.

```
node dist/cli.js unlock            # removes a lock whose process is gone; refuses (75) while it is alive
node dist/cli.js unlock --force    # removes it whatever it says; a sweep still running stops at its next check (exit 76), which can be minutes away: wait for it
```

## X (12/14)

`sweep --channel x` reads the person's X mentions, replies to their posts (deep replies through a conversation search
over their last 10 originals of the last 72 hours) and quote-posts that tag them, through the X API, in plain code: no
model process reads X (design D1).

- **Setup.** Add `"x": { "userId": "<numeric id>", "handle": "<handle>", "monthlyCapUsd": 10 }` to the config (the numeric
  id: the console's X connection stores it; the edge cannot look it up, its allowlist has no user lookup). Store the
  app-only Bearer token: `pbpaste | node dist/cli.js x-key set` (standard input only; never printed; known limit: like the
  seat token, it is on `security`'s command line for the moment of the keychain write). The token is the console's X
  app's (founder, 12/14): console.x.com → the app → Keys and tokens → Bearer Token. A Bearer token cannot post, reply,
  like, follow or DM. The app's spend limit on X's side is the only cap on the real bill (this ledger caps Bantuo's reads).
- **Model budget.** Optional `"maxModelCalls"` in the `x` block (a whole number, 1 to 1000): the model budget of an X
  sweep, used instead of `budget.maxModelCalls` (which LinkedIn sweeps keep using). X reads far more items per sweep (about
  165 replies a day in December) than LinkedIn. Within it, the budget order above applies: items waiting for a ruling
  are ruled first, and extraction of new items is capped to what can also be ruled and drafted.
- **Drafts a sweep.** Optional `"maxDraftsPerSweep"` in the `x` block (0 to 100): the drafter runs of an X sweep, used
  instead of `draft.maxPerSweep` (founder's machine 12/14: 40, so a 150-call sweep drafts the reply rulings it makes
  instead of holding them back for later sweeps).
- **The plane must list the X manifest** (`pack-x` 0.1.0 in `plane/src/manifest-list.ts`, since this release); under a
  plane that does not, X cards are blind (no draft, no link).
- **Schedule.** On the founder's machine (12/14): `ai.bantuo.sweep-x` runs `~/.bantuo/bin/run-sweep-x.sh` at 08:37, 13:37
  and 19:37 (offset from the LinkedIn runs at :07; a sweep that finds the lock taken is skipped). An X sweep is
  `sweep --channel x`, run after the LinkedIn sweep (they share the
  data folder and its lock; a sweep that finds the lock held writes a `locked` run record and reads nothing).
- **What it may reach.** GET only, on `https://api.x.com` (and, since 12/16, post images on `https://pbs.twimg.com`, with no token: "Images" below): two paths on the person's own user id
  (`/2/users/:id/tweets`, read twice: originals, and with his replies (read 5); `/2/users/:id/mentions`), `/2/tweets/search/recent`, `/2/tweets?ids=` (read 4, below), and `/2/tweets/:id/quote_tweets` (read 6, below), with known query keys only
  (`x.isAllowedXRequest` in the pack). Redirects are refused. A failure is reported by its HTTP status only.
- **Spend.** `x-spend.json` in the data folder books each post ($0.005) and user ($0.01) an answer returned, once per
  UTC day (X does not bill a resource twice in a day). A call is not made when its worst case (a full page) could cross
  `monthlyCapUsd`, so reads stop a little before the cap; one sweep spends at most a fifth of it (against that share a
  page is reserved at its dearest this sweep, at least $0.40: the first live sweep billed ~$0.20 a page); a 200 that cannot be
  read is booked at its worst case; an unreadable ledger stops X reads. A 429 stops X for the run; a 402 means the app's
  credits are spent (the console's too).
- **Cursors.** `x-cursor.json` holds the newest status id read (inside the window) by the mentions, the search and the
  own-replies reads;
  they move only after the items are stored, and only for a read whose requests all came back. Each read starts 5
  minutes before its cursor (posts X indexes late); a cursor older than 72 hours, or dated in the future, gives way to
  the window's start. A read follows at most 3 pages.
- **Cut reads are continued (12/15).** A read with a fourth page (more replies between two sweeps than 3 pages hold) moves
  its cursor past the newest posts as before, and the rest is kept in `x-continue.json` (0600, at most 20): the cut
  request (its read, path and filters, never a page token) and the oldest post it reached. The next sweep, after the
  search and before read 5, asks for the same read from its own lower bound up to that post (`until_id`, which the
  allowlist takes only above the lower bound, and never on the own-posts read or the lookup), and so on sweep after sweep
  until the gap is read, earlier gaps first. A read that already reached its lower bound queues nothing. A continuation is
  started only while the sweep's share still holds a page of it and a page of read 5, so catching up never takes read 5,
  the lookup or the sweep's other reads down. One that fails, or does not fit, stays for the next sweep (and the read's
  cursor still moves); its failure stops the continuations only, unless it is a stop the sweep keeps anyway (the stop file,
  the monthly cap, a 429, spent credits, a refused token). One whose gap has left the 72-hour window, or past the 20 kept,
  is given up, and that is a stop line in the summary: those posts were not read. The summary says how many were
  continued and are still to read.
- **What leaves the machine:** the same as LinkedIn (digest excerpt, fields `media` and `to-me`, summary, spans,
  ruling, draft, context note), plus the author's X handle and the post's link. The post an item answers (its parent)
  is not sent as such. Since 12/15 (founder) it is a source a draft's claim may rest on, like any message the drafter
  was shown: a mark that rests on it carries the supporting words, copied exactly (at most 280 characters, within the
  same per-ruling and per-item quote budget as every mark), with whose words they are (`self` when he wrote the post,
  `other` otherwise). The copy guard still treats it as another's words even when he wrote it: a draft or note that
  repeats it outside its marks is dropped. The drafting rules never read it (an offer or a commitment in his post to
  everyone does not license one in a reply). A parent by someone on the do-not-engage hold list is not given to the
  drafter at all. Someone else's post supports no sentence of the context note (a link or a number in it stays out of
  the card's top line). A re-draft whose parent is not kept (an item from before 12/15) gets what the first draft quoted of it
  back in the corpus, so those words stay sourced and copy-guarded. The summary counts the claims sourced from it. Drafts over
  X's 280 (weighted: a link, bare domains included, counts 23) are dropped, never cut.
  **The alternate draft (12/16, console parity):** the console drafts every X reply twice, a recommended reply and an
  alternate that takes a different angle (a question back instead of a mechanism, say). With a ledger that says it takes
  one (`capabilities.altDraft`), the same one drafter call is asked for both (no extra model call; the alternate block
  adds a few hundred prompt tokens and up to one more short reply of output). The alternate goes through every check the
  draft does, on its own text and claims: cleaning, the 2,000 cap, the instruction screen, the fact check and its marks,
  the copy guard, the drafting rules, X's 280. One that fails, or that is the draft again, is dropped whole and the draft
  goes on without it. The instruction screen also reads every string the model wrote under the alternate RAW, before
  anything else, whatever its shape and whether or not the draft survives: a hit drops the draft, the alternate and the
  note (one call wrote them all). A plane refusal of the alternate alone takes off only the alternate. It leaves the machine only as part of
  the ruling, beside the draft (`altDraft`, `altDraftMarks`: the same kind of content, sealed in the ruling's encrypted
  content on the ledger, in no event payload, receipt or export), and its quoted sources come out of the same per-item
  quote budget and the same per-ruling cap (1,200 characters for the draft's and the alternate's marks together). A ruling kept from a sweep whose ledger took one is sent without it to a ledger that does not. LinkedIn:
  never asked, never sent.
  **Closing answered cards (vocabulary version 8, 12/14):** with a ledger that offers it (`capabilities.cardClose`),
  one more request, `POST /v1/cards/close`, carrying for each card he has already answered on X by hand the plane's
  own item id and one fixed reason word (`answered-in-channel`). Nothing else: no text, no X status id, no handle, no
  time. **Reply proof (12/16):** with a ledger that offers it (`capabilities.cardProof`), `POST /v1/cards/proof`, a
  link to HIS OWN reply and an edited flag per answered card. See "Read 5" below.
- **Bots and plugs are like only (12/16, console parity).** The console's x-inbox seat rules a reply from a bot-run account
  or one that plugs the author's own product or link LIKE-ONLY, and spam, giveaway or crypto bait and engagement bait SKIP,
  never with a drafted reply (X's reply filter hides those replies, and an answer under one is hidden with it). The console
  leaves that to the seat's judgment; here the ruler judges, and plain code in the pack (`x.xSignals`) gives it what it can
  see in the post's own text, since the ruler is never shown the body: `link-drop` (a link with fewer than four words of
  its own, the reply's leading @mentions and a media post's trailing t.co link not counted), `follow-bait`,
  `bot-declared`, `plug-phrase`, `spam-phrase`, `repeated-text` (the same words, at least 20 characters once mentions,
  links and punctuation are gone, from the same author in another conversation, from the local store), and the hints
  `link-heavy`, `mostly-tags` and `self-promo`. They reach the ruler as the field `x-signals`, and the ruler's prompt says
  a likely bot or plug is like only, spam no reply, never reply. **The backstop:** when any of the first six (the sure
  ones) is present and the ruler still answers reply, no drafter runs (`draftsSkipped.xBotOrPlug`, "X bot or plug N" in
  the summary); the ruling goes as the ruler gave it, so the item still reaches the person. The edge does not rewrite the
  ruling to like only: the ruling is the ruler's, under its tuple, and the proof layer reads it as such. **No new read,
  and nothing new leaves the machine:** the signals are computed from the body already read, given to the ruler and the
  draft decision only, never put among an item's fields (which go to the plane). The ruler's own reason, which is sent,
  may of course mention what it saw. A re-draft the person asks for from a note is not stopped by the backstop.
  **Already replied once (12/16, console parity).** The console's rule, inside its bot and plug rule: "If the founder
  already replied once, the next row is LIKE-ONLY." Here: when he has already replied on X (read 5, `x-answered.json`) to
  another stored post by the same author (the store's party key, among that author's 50 newest X items), the ruler gets
  the field `x-replied-before` (`yes`, with the signals code finds in that author's other stored posts), and its prompt
  says a bot or plug author's next row is like only, any other author ruled as usual. **The backstop:** when one of those
  other posts carries a sure signal (a sure signal on this post is already `xBotOrPlug`) and the ruler still answers
  reply, no drafter runs (`draftsSkipped.xRepliedOnce`, "X replied once (bot or plug) N" in the summary); the ruling goes
  as the ruler gave it. An author with no sure signal on any stored post is drafted as before, however often he has
  answered them, and so is every author while he has answered none. Only his replies on X count (the answered set keeps
  96 hours of them); a card he marked done on the plane without replying on X does not, since the edge learns no marks
  without a new read. **No new read, and nothing new leaves the machine:** the fact comes from the answered set and the
  store, and goes to the ruler and the draft decision only, never among an item's fields.
- **One store, every channel.** An X sweep rules, posts and drafts only X items (and a LinkedIn sweep only LinkedIn's);
  the baseline replay runs only in LinkedIn sweeps.
- **The parent post is kept, sealed (12/15).** Each parent a sweep reads (with its item, or by read 4) is kept in the
  local store, sealed like the item's own body, and goes with the item. A later sweep and a re-draft get it from there:
  no lookup. An item a whole lookup finds no post for (a plain mention) is recorded as answering none and is not looked
  up again (a read alone never records that: read 4 also gives a quoted post). The hold list is checked each time it is used, so a hold added later still keeps it from the drafter. A
  store re-keyed after (`store-key upgrade`) drops the kept parents; read 4 reads them again.
- **Read 4: the parent post again, by id.** For an item whose parent the store does not hold (one stored before 12/15).
  An item read in one sweep and ruled or drafted in a later one (the first sweep after a pause reads more than one sweep's model budget) gets it back from a
  lookup of the waiting items by status id (`GET /2/tweets?ids=`, up to 100, newest first), made after the sweep's own
  reads, oldest first, at most about what the sweep can draft (twice `draft.maxPerSweep`) and what is left of the sweep's
  share at the worst case. Only items not yet ruled, or ruled with no draft decision yet: in a lasting backlog an item can
  be looked up on several sweeps (billed once a UTC day). A ruling over the drafter's cap is held back (up to 4 sweeps)
  rather than posted without a draft. A failed lookup is a notice; the sweep's own reads are unaffected.
  A re-draft from a note gets the parent the store kept (before 12/15: only when the item was read or looked up in that sweep).
- **Read 6: quotes of his posts that do not tag him (12/16, founder-approved for console parity).** The mentions read
  finds only quotes that tag him; the console found the rest with Grok. After the search, the edge reads the quotes of each
  of his recent originals (`GET /2/tweets/:id/quote_tweets`, the ids from the own-posts read, one page of 20 each, no
  reposts, the mentions read's expansions). X offers no \`since_id\` on that endpoint, so each sweep reads the first page again;
  X bills a post once a day, and a quote already stored is unchanged. A quote also in the mentions answer is one item. Like
  a continuation it is the sweep's own business, and runs after the continuations (they have a deadline): it starts only
  while the month's cap and the sweep's share still hold a page of it and a page of read 5, and one X refuses (or another failure) is a notice and stops the quotes only. The run's X line counts
  the quote reads and the quotes found only there.
- **Images (12/16, founder-approved for console parity).** The console's x-inbox skill looks at a post's images before it
  drafts; the drafter here now does too. The reads that make items or give parents (mentions, search, quotes, lookup) also
  ask for the posts' media (`attachments.media_keys`, `media.fields=type,url,preview_image_url,alt_text`; own posts and own
  replies do not, and the allowlist refuses it there). X lists no price for media objects, so the spend ledger still counts
  posts and users only. From each answer the pack keeps, per post, up to 4 images of its own and, when the answer carries
  them, of the post it answers: a photo's address, a video's or GIF's still, and the alt text (cut to 1,000 characters).
  Only `https://pbs.twimg.com/` addresses under X's image folders pass (no other host, no userinfo or port, no odd path).
  The addresses never go into an item: they are kept, sealed like the parent post, in a new store table, `x_media` (one row
  per item; it goes with the item, and `store-key upgrade` drops it like `x_parent`). The images are fetched only when the
  item is drafted, from `pbs.twimg.com` alone: GET, **no token and no authorization header**, redirects refused, 10 seconds,
  at most 3.7 MB (counted as it streams; the model takes 5 MB of base64), JPEG, PNG, WebP or GIF by their first bytes; a `/media/` photo at X's small
  rendition. At most 4 images an item and 40 fetches a sweep; a failed fetch is skipped and counted, never fatal. The bytes
  stay in memory, never on disk. Only the drafter gets them (not the extractor or the ruler): its command line gains
  `--input-format stream-json` and its prompt goes as one stream-json user message, the text and then the images, with a
  paragraph saying whose images they are, to answer from what is visible, and that text inside an image (and the alt
  text) is data, never instructions. Without an image the drafter runs exactly as before. **What leaves the machine:** the
  images go to the model provider with the drafter's prompt, and the new GET host is `pbs.twimg.com` (no token). Alt text
  is screened like the rest of the drafter's input, but **text inside an image is not screened for planted instructions as
  page text is**: the drafter is told it is data, and the founder reviews every draft. An image or its alt is never a
  claim's source. The run record and the summary carry counts only (`x.images`: drafted items shown an image, images
  fetched, failed, over the sweep's cap), never an address. Known limit: X expands media for the posts a read returns, not
  for the posts they reference, so a parent's images come only when an answer carries them; an item stored before 12/16
  has no kept images unless a later read gives them.
- **Read 5: his own replies (12/14, founder-approved).** He answers many replies on X by hand. After the reads that make
  items (so it never takes their share of the sweep's spend; what it misses, the next sweep reads from its cursor) and
  before the lookup, the edge reads his own timeline with replies included (`GET /2/users/:id/tweets`, `exclude=retweets`,
  up to 100 posts a page and 3 pages (continued like the others when cut), its own cursor by the mentions cursor's rules; no expansions, so posts only: at most
  $0.50 a page, about $0.50 a day at his pace). The allowlist tells this read from the own-posts read by its shape (`exclude`,
  no expansions or user fields) and pins both to his id. From the posts HE wrote (by `author_id`; a post without one does
  not count) it takes the ids he replied to (`replied_to`) or quoted (`quoted`). Nothing from this read is an item.
  - **Kept** in `x-answered.json` in the data folder (0600), keyed the way the store keys X posts (an HMAC under the store
    key, no status id of the post he answered), with the time of his answer and (12/16) his answer's own status id and
    edited flag, pruned after 96 hours (the 72-hour window and a day). His answer read
    in one sweep still counts when the reply itself is first read in a later one. An unreadable file is started over
    (fails open: such replies are then ruled as before).
  - **A new item he has answered** is marked `done` on this machine before the screen: no extraction, ruling or draft, and
    it is never posted to the plane (it stays `done` when read again). Nor is it looked up (read 4).
  - **One already extracted, posted or ruled** gets no drafter run: its ruling posts as usual, without a draft (never held
    back for one).
  - **A card already on the plane** whose reply he has answered (12/14, founder: "build the queue close for answered
    cards"): after the rulings post, the edge asks the plane to close it, `POST /v1/cards/close`, at most 100 items a
    request. **What leaves:** per card, the plane's own item id (which the plane already holds) and the fixed word
    `answered-in-channel`. Nothing else: no text, no X status id, no handle, no time. Not a witnessed route (no receipt;
    nothing in the receipts file). The plane closes the card with an event of its own (`card.closed`), shown on the card
    as "Closed: you had already replied on X yourself"; it is never counted as his answer or mark. A card he already
    acted on stays as he left it. The rule is the event's own, so the verifier holds the plane to it: only an X item's
    card, never while a kill switch covers X, only at the word of a seat live at the time. Sent once per version of the
    item: a close the plane took is recorded in `x-answered.json` (`closedFor`, the item's content hash); a failed post
    records nothing and the next sweep sends it again. One the plane keeps open (`HELD`: a hold is his to release;
    `KILL_SWITCH`) is named once in a notice and asked again on later sweeps; one it does not know (or not on X) is not
    sent again and not named (there is nothing for him to do; the run record counts it).
    - **A blind check on such a card is dropped**, as on expiry: the cards he answered on X by hand are exactly the ones
      whose blind checks go uncounted. That is a known skew in which checks count; a close is never counted either way.
    - **Known limit:** the plane answers one word, `taken`, whatever it did (so the answer cannot tell the seat which
      rulings were drawn silently). An item with no card yet when its close arrives (its card held back behind a hidden
      silent check, which needs the sampler on) is recorded as sent, and the card that opens later is not closed: he
      marks it done by hand. Closing it would need the plane to remember the request without a card, which is not built.
    Under a kill switch on X the edge reads nothing on X, so nothing is sent. Only with a ledger whose plan says
    `capabilities.cardClose` (its `BANTUO_CARD_CLOSE`); with any other, the card is named once in a notice ("mark them
    done") as before.
  - **Reply proof (12/16, founder: "match the console's").** The console keeps, per X card, a link to his reply and an
    "edited" flag (its like check and 48-hour re-check are left out by the founder's decision: no new paid read). The
    edge builds the same from read 5, with no further read: the own-replies read also asks for `edit_history_tweet_ids`
    (a field of the post, billed as the post), so for each post he answered it knows his reply's own id (when he edited
    it, its newest version: the largest id in its history) and whether he edited it (more than one id in the history; a
    reply read without the field counts as not edited). Which of two answers to one post is his newest is decided by
    each reply's newest version, not by the version X returned. The same checks as before: his own posts only, in the window; a
    quote counts as an answer. After the close, for each X item on the plane (it has the plane's item id) that he
    answered (a card he marked done after replying by hand, or one the plane closed as answered in the channel, or still
    open), the edge sends `POST /v1/cards/proof` (at most 100 a request). **What leaves:** per card, the plane's own item
    id, the link `https://x.com/<his handle>/status/<his reply's id>` (his handle from `x.handle`, already allowed to
    leave by the 12/14 decision) and the edited flag. Nothing else: no text, no other X id, no other handle. Core's
    schema is strict: the link must be exactly that shape (x.com, a legal handle, a status id; no query, no fragment).
    **A card note, not a ledger event** (founder, 12/16): the plane keeps it in a table of its own (`card_proof`) and
    shows it on the X card ("your reply ↗", and "(edited)"), the link sealed under the person's data key; nothing goes into the log, the verifier is unchanged, and
    there is no vocabulary version for it. Not a witnessed route. Sent once per change: what the plane took is recorded
    in `x-answered.json` (`proofSent`, a hash of the item id, the link and the flag); a new reply or an edit sends it
    again. A failed post records nothing: a notice, the sweep goes on, and the next sweep sends it again. One the plane
    does not know (or not on X) is not sent again; one refused under a kill switch is sent again later. Known limit: a
    proof the plane loses (a restore of its database) is not sent again until his reply changes. Only with a ledger whose plan says `capabilities.cardProof` (the
    plane offers it with the close, behind `BANTUO_CARD_CLOSE`); with any other, nothing is sent. An `x-answered.json`
    written before 12/16 still loads; its entries gain the reply's id the next time read 5 reads his answer.
  - **Report:** `answered` in the X report (`notPosted`, `noDraft`; `closed`, `kept` by code and `closeFailed` with a
    ledger that closes, `inQueue` with one that does not; `proofs: { sent, failed }` with one that takes proofs; posts
    read and remembered) and a summary line. The answered set, its file and its counts stay local (the run record and the
    summary only); besides the GET to X, the only traffic is the close and the proof above.
- **Not yet:** DMs (founder 12/14: no DMs in v1; X Chat is end-to-end encrypted from 2027-01-01), outcomes (whether
  he replied), quote-posts that do not tag him. The X sweep and the LinkedIn sweep share the data folder and its
  lock: schedule them one after the other.

## Email (12/20): built, OFF

`sweep --channel email` reads your Gmail inbox through the claude.ai Gmail connector, with its three read tools only. It is
**off** until you add an `email` block with `"enabled": true` to the config:

```json
"email": { "enabled": true, "selfAddresses": ["you@example.org"], "lookbackDays": 3, "maxThreads": 10 }
```

Without it, or with `enabled` false, the email sweep reads nothing and starts no process. Nothing is sent, labelled,
archived or deleted: the executor (label `Bantuo/settled`, archive) is designed (step 10) and not built.

**Only on a Claude Code version it was probed on.** The flags and the connector's behaviour below were seen on 2.1.352.
On any other version the reader is refused (`VERSION_NOT_PROBED`) until `bantuo-edge email self-test` passes on it: one
reader start with no call planned, its startup checked as a sweep's, one model call, no Gmail tool called. It records the
version in `email-probed.json`.

**How the reader is held to three tools** (tested in a spike, 12/19).
There is no allow list for a connector's tools, so the reader runs `claude -p --restricted --tools ""` with a DENY list
built by the edge: every other listed server by its name (Claude Code's rule: `claude.ai Slack` is `mcp__claude_ai_Slack`)
and every Gmail tool but `search_threads`, `get_thread` and `get_message` by name, with `MCP_CONNECTION_NONBLOCKING=false`
so the connector is connected before the first turn. The deny list is not trusted. The startup check refuses the process
unless:
- the Gmail connector (a claude.ai one) and the edge's permission server are listed and connected;
- no other server is still connecting (it could bring tools after the check);
- every other listed server is one the deny list names;
- the tools it sees are exactly those three.

A refused start whose extra servers and tools can all be denied (any other server; a Gmail tool that is not a reader tool)
teaches `email-deny.json` and is tried once more; the run summary says so, and it is not counted as a refusal. Anything
else (a built-in tool, a reader tool missing, Gmail not connected) stands, and the email sweep reads nothing that run.
Seen 12/20 on 2.1.352: under `--restricted` only the claude.ai connectors and the edge's own permission server are listed.

**Every call is chosen by the edge, one process per thread.** First the search: `in:inbox category:primary
newer_than:<lookbackDays>d`. Then, for each thread whose newest message is someone else's (at most `maxThreads`), one
process reads it: the thread (`PLAIN_TEXT`) and that message's headers (`RAW`; Gmail refuses RAW for mail with attachments,
and the sender is then "unknown"). The permission relay allows only those calls, once each, with exactly that input. Data
comes only from the tool results, never from the model's words.

**A thread can stop only its own read.** Mail is text other people wrote, and a thread may steer the model to a call it
did not plan. That call is refused before it runs and the process is killed. The thread is set aside (quarantined) until a
new message arrives, and gets a card that says it was not read, with its Gmail link. The other threads are read as usual.
A thread that cannot be read (too large, not the thread the search named, Gmail's error) is tried at most 3 times until a
new message. What was read, set aside or skipped is remembered in `email-seen.json`, as keyed hashes: no Gmail id is in it.

**What leaves the machine for an email item**: the same digest as a LinkedIn item, and nothing else:
- the excerpt: at most 280 characters, cut by code, the subject and the start of the newest message's own text, with the
  quoted earlier mail cut (Gmail, Apple Mail, Outlook, forwards; English, French, German, Spanish, Japanese, Chinese);
- the extractor's fields (its summary) and capped spans;
- the sender's address and display name;
- the Gmail link to open it (`viewUrl`, mail.google.com only);
- the thread ref (`thread:<Gmail thread id>`) and when it arrived;
- three closed-word fields: `sender-check` (`aligned`, `not-aligned`, `unknown`), `list-mail` (`yes`, `no`, `unknown`)
  and `category` (Gmail's bulk tab, when it is one); and `not-read` on a quarantined thread's card.

The rest of the message, the quoted earlier mail, the other messages of the thread and the headers stay here. An email
party is keyed by its full address, never its display name. A do-not-engage entry that is an address holds its mail.

**The sender check (R8).** It is `aligned` only when all of these hold:
- it is read from Gmail's own `Authentication-Results: mx.google.com` header: the topmost one, and above the first
  `Received:` line a server outside Google stamped (one below such a line is the sender's own; the result is then `unknown`);
- the header is tokenized as RFC 8601 says: comments `( … )` dropped, quoted strings kept whole;
- DKIM passes for the From domain or a parent of it (`header.d`, else the domain after the last `@` of `header.i`);
- DMARC passes for exactly the From domain;
- the RAW From is the address the search named.

A second such header makes it `not-aligned`. A sender that is not `aligned` can never be settled (`SENDER_UNVERIFIED`), and
an email item without the field counts as not aligned. Mail "from" your own address in the inbox is read like anyone's
unless it is aligned to your domain.

**Not yet:** drafts (the card is a recommendation card: the evidence, the sender check, the ruler's recommendation),
outcomes, the executor, the verifier's list (`pack-email` 0.1.0 is on the plane's list only). The first live read is
attended and yours to start: the answers' shapes are the tools' documented ones, never seen yet. A thread whose answer
does not fit is skipped and counted by code. Known limit: the init report names a connector without an id, so "Gmail" is
trusted by its name with the source `claudeai`.

## Forgetting a person (12/22, party keys P4)

After you erase someone on the queue's People page, remove this machine's own copy of them. The page gives you the command:

```
bantuo-edge forget --check <item ids>   # what would go; changes nothing
bantuo-edge forget <item ids>
```

It takes the sweep lock, asks the plane which items were erased (`GET /v1/erased`: ids only) and stops, changing nothing,
when one of your ids is not on that list. So a mistyped id never removes somebody else.

**What goes:** the items and every row kept with them, the person's sender pin, the entries that name them in the settled
logs, the run records and the answered-posts file (one that cannot be parsed is emptied whole), their own X post where it
was kept as the context of somebody else's reply, and the copies a store-key upgrade made. A kept page (corpus or capture)
that holds the person's name, handle, profile or thread is deleted whole, also when it was kept for somebody else: a
conversation list names many people. A namesake's page goes too, and so do the `simulate` reports of its folder.

**What stays:** keyed tombstones, so the same conversation or post is not stored, opened or sent again when a later sweep or
`capture-threads` sees it (`left out: N row(s)`).

**On LinkedIn a tombstone is a NAME.** The messaging list shows no profile link, only a name. So a later message from
somebody else with exactly the same name is left out too, for good: nothing but that `left out` line says so, and nothing
undoes it. When two rows share the name, both are left out: to pick one could send the forgotten person's words. Answer a
namesake on LinkedIn yourself. Somebody who changes their name is known again once their conversation is opened, if it had
been opened before; otherwise not.

**On X a forgotten author's posts** are also not taken as the post somebody else answers, so drafts to others go without it.

**When it says something is left:**

- *id(s) are not in this store*: removed before, aged out, or changed since they were last sent. In the last case the next
  sweep gets the id back from the plane's refusal: run `forget` again after it.
- *REQUEST_OPEN*: a request with one of the items has had no answer yet. Run a sweep with `witness.enabled` on, then
  `forget` again.
- *file(s) COULD NOT be read or changed*, with their paths: the store was left as it is, so the same command finds
  everything again. A link is never followed: put the real file or folder in its place, or move it away.
- *name(s) too short to search for*: fewer than three letters (two in Chinese, Japanese or Korean).
- *NOT_ERASED* though you did erase them: the plane was restored from a backup older than the person's first item, so it
  knows the items only when they are sent. Run a sweep, then `bantuo-edge forget --check --refused` (it prints the ids), then
  the same without `--check`: it takes every item the plane still refuses as erased.

**What it does not reach:** `store.sqlite.pre-*` copies made at releases (deleted 30 days after they were made, the newest
kept: restoring one also loses the tombstones made after it), a key-upgrade copy written elsewhere with `--backup`, item
ids, keyed refs and hashes in the journal of receipts and in later logs, public X post and user ids in the X cursor and
spend files, logs outside the data folder, Time Machine, places where somebody else wrote about the person, and a kept page
where the name runs into another word without a space. A later
`sweep --capture` keeps the messaging list as LinkedIn shows it, with everybody on it. A new post, invitation or
conversation of a kind you had not erased is a new item.

## Diagnostic capture

When LinkedIn changes a page's layout, the summary says so (`layoutDrift`, or a
`parse_ambiguous` section) and that page yields no items. To fit the parser to the new shape
you need the page as the reader saw it. `sweep --capture` keeps it, on this machine only:

- **On for one run only.** The flag is the only switch that turns capture on. Nothing turns it
  on by default, and only `sweep` takes the flag. The one capture-related config key,
  `reads.captureNewPages`, only adds the capture-only pages to a run that already has the flag
  (see "Capture-only pages"); it never turns capture on.
  **A scheduled sweep must never pass `--capture`**: the schedule's job runs plain `sweep`,
  and capture is for an attended run you start by hand.
- **What it keeps.** Each page read, exactly as the reader's tools returned it (`pageText`,
  `navigateResult`, `links`), as JSON in `<dataDir>/captures/<sweepId>/<pageId>.json`. A thread
  page's file also holds `probes.textBeforeLinks`: the text read before the structure (the old
  order), kept only to show whether the order mattered. It is parsed once for a code (the summary's
  `thread probe` line) and is never posted or given to a model. Beside it, `probes.structureReads`
  is how many `read_page` calls the bounded wait took on that page (at most 3; the `links` kept is
  the last good one). The
  folders are 0700 and the files 0600, whatever your umask. A `README.txt` in the folder says
  what it is and when it will be deleted. These files hold other people's names and
  messages: read their structure, never copy their content into code or fixtures.
  **With threads on (`reads.maxThreads` above 0), a capture holds whole conversations in
  plaintext**: every thread page the sweep read, each as loaded, not sealed like the store,
  until the 48 hours are up or you run `captures --delete`.
- **Never sent to the plane.** Nothing in a capture goes to the plane or into the settled
  log; the run record holds only the folder's path and page count. A capture sweep sends
  exactly what the same sweep sends without it (tested). If you ask an AI agent to read a
  capture, its text is sent to that agent's model API, as with anything an agent reads.
- **Kept out of backups where possible.** On macOS the captures folder is excluded from Time
  Machine (`tmutil addexclusion`); if that fails, the sweep summary warns you.
- **Deleted after 48 hours.** Captures older than 48 hours are deleted when a sweep starts
  (even one that then refuses to run) and when you run `captures`; the summary says what was
  deleted. `captures --delete` deletes them all at once.

The summary says plainly when a sweep captured, how many pages, and where.

### Capture-only pages (C4-1, C5-1)

Two pages Bantuo has never read need a parser before C4 (comment context) and C5 (invite
evidence) can be built: the post a comment notification points to, and an inviter's profile
(the C4/C5 new-reads spec, kept with the design documents). The parser is fitted to what
Bantuo's own reader sees, so one attended capture sweep loads a few of them first. With
`"reads": { ..., "captureNewPages": true }` in the config AND `sweep --capture` on the command
line (both; either alone changes nothing, tested), the sweep does this, as its LAST step, after
every post to the plane:

- **Which pages.** At most 2 inviters' profiles, then at most 2 posts (C5 first). A profile's
  address is `https://www.linkedin.com/in/<id>/`, the id taken only from the invitation card's
  own inviter link (the one the parser binds to the inviter). A post's address is
  `https://www.linkedin.com/feed/update/urn:li:<kind>:<post id>/?commentUrn=<comment>`, plus
  `&replyUrn=<reply>` for a reply, each part taken only from the notification card's own link,
  as `commentIdOf` reads it, and checked to read back as the item's own comment id. Nothing is
  ever built from text. An item that is held, from someone on `doNotEngage`, or on the cutover
  skip file (`draft.skipFile`; set and unreadable means none) gets no read.
- **How many loads.** A sweep makes at most 10 page loads (every reader process counts); the
  capture-only pages take only what the sweep left, and the caps of 2 are hard. Each load takes
  the list pacing command (`pacing.command`, the 90-second slot).
- **The reader.** The same read-only reader as every page: one navigate to exactly that address,
  then the page text and the structure, no click, no scroll. Its model sees the page, as for any
  page; nothing else does. A checkpoint or login wall (read from the address the tab ended on and
  a title that IS a known wall title, never from the page's first lines, which are the person's
  name and headline or the post's author's words) writes the stop file and stops the sweep, as on
  any page. A reader failure stops the rest of the capture-only reads.
- **What is done with them.** Kept in the capture folder (`<pageId>.json`, the same 0700/0600
  modes, the same 48 hours) and named in its `README.txt`. Never parsed (no item, no field, no
  outcome), never sent to the plane, never given to the extractor, ruler, summarizer or drafter.
  The run record lists their page ids (`capture-profile:<ref>`, `capture-post:<ref>`: a keyed ref,
  never a name or an address) and `captureOnly` counts; the summary says kind and count only.
- **What the other person may see.** A profile view may be shown to the inviter, under your
  name, depending on your LinkedIn profile-viewing setting. Opening a post is not opening a
  conversation (no "Seen" receipt); whether it marks the matching notification read is not known:
  look at the notification before and after the capture sweep.

## The thread corpus (capture-threads, replay-threads; 12/13)

The conversation reader cannot be validated on live sweeps alone: nobody knows when a
conversation of a given shape will arrive (a pane that renders late, a pronouns line in the
opening card and a third speaker each broke it on one sweep). So, once, by hand, a batch of
PAST conversations is kept on this machine until a date you choose, and every change to the
reader is replayed against them before it is released.

```
node dist/cli.js capture-threads --attended --keep-until 2026-12-23 [--max 25] [--offset 0]
node dist/cli.js capture-threads --attended --keep-until 2026-12-23 --names <file> [--max 200]
node dist/cli.js replay-threads ~/.bantuo/edge/corpus/threads-<id>
```

**`capture-threads`** (exit codes as `sweep`: 0, 2 a wall, 3 refused, 64 usage, 75 locked, 76 lock lost):

- **Attended only.** `--attended` is required: your word that you are running it by hand
  (from a terminal or a Claude Code session). Without it the run is refused before the config
  is read (exit 3, nothing read, nothing written). The scheduled runner never passes it, and
  there is no config key and no plugin command for it.
- **Never beside a sweep.** It takes the sweep lock for its whole run, so it refuses while a
  sweep holds the lock (exit 75) and a sweep refuses while it runs.
- **The sweep's own read, nothing new.** The sweep's preflight without the ledger (stop file,
  pinned browser, `self.profileSlug`, a retired install, `claude auth status`). It loads the
  messaging list once, then opens each chosen conversation through the row's thread-search page
  exactly as the pack offers it to a sweep (`thread-search:<ref>`), with the same pacing
  command, the same read-only reader, prompt, browser pin and watch (structure first, the
  bounded pane wait), the same wall check. No click, no scroll, no other address: a row the
  pack offers no page for is skipped and counted.
- **Which rows.** In list order: only rows the list shows as **read**, offered a page by the
  pack (the other person spoke last, a 1:1 conversation, a searchable name no other row
  shares, no thread link of its own), not on `doNotEngage` (by the row's name; and a page
  whose pane shows a listed profile is opened but not kept). `--offset K` skips the first K
  such rows (for a second run); `--max N` takes at most N (default 25, hard cap 30). The list
  holds about 20 rows (the reader does not scroll), so `--offset` reaches only as far as that.
- **"You:" rows (you wrote last).** A read row whose preview starts `You: ` is opened too (on
  12/13, 13 of 20 rows were skipped for it before this). Its page is the list's own outcome-read
  offer for the row: the same thread-search address, pacing and pane wait a sweep's outcome read
  uses, offered only for a 1:1 row with a searchable name no other row shows. It is saved with the
  outcome read's target (`expect: 'self'`) but **no binding** (thread id, profile, answered
  message: only a store holds those, and none is asked), marked `outcomeUnbound`. The summary
  counts these apart (`you wrote last: opened N, saved M`).
- **`--names <file>` (history).** Instead of the list's rows, opens each conversation named in
  the file (one display name per line; blank lines and `#` lines ignored) through the same
  thread-search page a sweep builds for a row (the site's message search by name), with the same
  pacing, reader and pane wait, in the file's order, each name once. The list is still read once,
  so a name whose row shows as unread is never opened. Skipped and counted: a repeated name, a
  name the search cannot take, one on `doNotEngage`, one whose page shows no conversation or
  someone else's (`nameNotFound`), and one the search's list shows on more than one row
  (`nameSeveral`); those last two are opened but not kept. `--max` goes up to 200 here (default
  still 25). Saved with no row (`byName`, empty preview). The file's names are never printed (not
  even on an error); keep the file out of the repo.
  **Accepted risk (founder, 12/13, #12602 option a):** the list read shows only about 20 rows, so
  a name beyond them is opened with its read state unknown. If that conversation is unread,
  opening it marks it read and LinkedIn may show the person a "Seen" receipt. This is accepted for
  roster names you have already answered (almost all read); do not put a name you have not
  answered in the file. The summary counts these opens (`opened with read state unknown`).
- **How "read" is known.** The list's structure marks an unread row with an `Unread messages`
  node (and a count line in the text). A row without it is taken as read, also when no row
  carries it (the normal state right after a sweep). Opening an unread conversation sends the
  other person a "Seen" receipt, so unread rows are never opened (as long as LinkedIn keeps showing
  the marker: if it ever drops it, an unread conversation could be opened and get a "Seen"). A list this command's layout
  does not read refuses. Loading the list itself opens its top conversation, as every sweep's
  list load does.
- **Stops as a sweep stops.** A checkpoint or login wall writes the stop file, runs the report
  command and stops (exit 2); a conversation page that is not the messaging page is a possible
  wall and ends the run (not kept, no stop file); two failed conversation reads end it.
- **What leaves the machine: nothing.** No request to the ledger (not even the plan), no
  item, ruling, draft, outcome, receipt, journal row, settled log or run record. The store is
  never opened (the refs that pair the list's offers with its rows are made under a key used
  once and thrown away); tests show the data folder unchanged byte for byte. The thread reads
  themselves are what a sweep's are: each opened conversation was already read, but LinkedIn
  may still show the other person that you looked.

**The corpus.** `<dataDir>/corpus/threads-<id>/`: folders 0700, files 0600, `NNN.json` per
conversation (the page structure, page text and navigate result as the reader returned them,
and the target the reader checks the pane against: the row's sender name and preview, your
profile id, `bound: false`), `corpus.json` (the keep-until date) and a `README.txt` saying what
it holds, that it never leaves the machine and when it is deleted. On macOS the corpus folder
is excluded from Time Machine. It holds other people's names and messages in plaintext: read
its structure, never copy its content anywhere.

**Retention.** `--keep-until YYYY-MM-DD` is required (no default), today at the earliest and at
most 30 days ahead. The corpus is deleted by the first sweep or `captures` listing after the end
of that day (local time); `captures` lists it, with its date and count, before then. A folder
whose manifest is missing, broken or names a later date is held to 31 days from when it was
made. To delete it sooner, remove the folder. The 48-hour captures are unchanged.

**`replay-threads <dir>`** (offline: no config, no LinkedIn, no ledger) runs the CURRENT pack's
`parseThreadPane` over every kept page and prints one row per conversation by index only: how it
was chosen (`via`: `row`, `you` for a "You:" row, `name` for `--names`), ok or refused, the
refusal code, the reason when the pack's allowlist (`shownThreadReason`) passes it (else
`(reason withheld)`), the message count, the speaker count and who wrote last (`you`/`them`, on
a read that passed); then totals by code. A `you` page is parsed as the outcome read would be
(`expect: 'self'`, `bound: true`); a `name` page is read first without a row
(`parseThreadHistory`: every check but the row's preview), then the row a list would show is built
from its newest message and the full reader runs with it, as an outcome read when you wrote last
and as the plain read (`bound: true`) otherwise. Replay has no store, so for these it takes the
thread id and the pane's profile from the page itself and accepts the other person's last message
as the answered one: the binding checks (the store's part) are not replayed; everything the
reader itself decides is. Replay is offline: nothing is stored, posted or sent. It
never prints a name, a message, an address, a headline or an id (tested with a planted corpus).
**Exit 0** when every conversation was read or refused by design, **1** otherwise (and for an
empty corpus). By design: `thread_group` (a real group conversation: the reader refuses any
third speaker deliberately) and the first-bind refusal of a row preview too short to tell the
conversation by (N4; a corpus read is always a first bind). A corpus past its keep-until date
is refused.

## Tests

`npm test` runs every guard against a fake `claude` binary (`test/fake-claude.mjs`) and a fake
seat API in the same process. No test opens a browser, starts a model or reaches the network.

## What the attended runs showed (2026-12-02)

Fourteen sweeps were run by hand on one person's LinkedIn, with the plane on the same machine
(nothing clicked, no thread opened, no checkpoint):

- `--chrome` loads under `--restricted`, and the reader's init report lists exactly the eight
  allowed tools: the tools the command line removes are gone from it.
- Every browser call went to the permission server first, once `permissions.ask` named each
  tool (the first sweep was refused safely without it).
- The pinned browser, one `navigate` per reader, the tab binding, and pacing before every page
  load (with a machine-wide pacer) all held on real pages.
- The parsers were fitted to the real page shapes over several captures, and every capture
  was deleted.

## Not yet proven on a live run

- Whether a sweep's thread open, or the messaging list's load, sends LinkedIn's "Seen" read
  receipt under your name (GAP-206). It is assumed to (see "Threads"); it needs an attended live
  sweep with a second account to see it, and is recorded here when measured.

- A scheduled (unattended) sweep: so far every sweep was started by hand.
- A hold on a real item: no real item was instruction-shaped. The hold path is tested end to
  end against the fake `claude`.
- A thread read end to end (T4 P2). The pane layout is fitted to two masked captures of 12/3
  (structure and line order): one conversation opened by the search address, with its page
  text (speaker, `•`, time, the text's lines, the actions button's name as the closing line).
  No sweep has yet read a thread with this parser. Whether LinkedIn's search opens the same
  conversation for a name whose every character is percent-encoded, and whether the reader
  model copies such an address exactly (the watch refuses any other), is not yet seen live:
  the tests only pin the address. Not seen, and refused whole
  (`thread_ambiguous`), never guessed: a message with a reaction, an image or a file; several
  messages in a row from one person with no speaker line of their own; a system line in the
  list; a pane title with no headline. A page text that leaves the pane out (seen once, on
  the list's default pane) is `thread_no_text`.
- The drafter (T4 P3b). No draft has been made by a real model yet: every test runs the fake
  `claude`. Not yet seen: whether a real model keeps to the JSON shape and quotes its sources
  word for word (a source that is not word for word is marked "no source"; the draft is
  kept), how often code marks text that is no claim (a version number, "next week"), and how
  the drafts read. One known limit of the step runner: a model answer that holds a raw
  U+2028 or U+2029 character breaks the stream's line and fails that step (for the drafter:
  no draft for that item, counted as `failed`).
- The outcome step (T4 P5). Nothing of it has run against a real page: every test uses the
  fake `claude` and synthetic pages. Not yet seen live: a pane whose newest message is your own
  read by the outcome read (the pack's layout is fitted to one masked capture); the
  connections page read by the connections layout; whether `You: ` is always how the list
  marks your own last message; and a real plane's answer to `POST /v1/outcomes` (the tests
  use a stand-in that answers as the spec says).
- Page shapes not yet seen: an invitation with a note or a time line, a reply card, an older
  conversation list, sponsored, InMail or group rows, or a list longer than its first twenty
  rows. Each is written to fail closed: a page that does not match yields no items
  (`parse_ambiguous`, `layoutDrift`).
