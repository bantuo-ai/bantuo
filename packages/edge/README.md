# @bantuo/edge

The part of Bantuo that runs on your machine, as a Claude Code plugin. A sweep reads your
LinkedIn invitations, notifications and the conversations owed a reply (unread, or read with
the other person's message last), extracts and rules each item, and
posts to the Bantuo ledger only what the ledger needs: item digests, short fields, quoted
spans of at most 280 characters, rulings and holds. **Message bodies never leave the
machine** beyond one excerpt per item: the first 280 characters, cut by code (never by a
model) for the blind card, and never sent for a held item (T3). The item's party line (the
sender's display name as the page shows it, and a handle or profile link when the page gives
one) is sent for the card too, held items included; the ledger stores it encrypted. Every request body the edge
sends is written to a settled log you can read.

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
writes. A reader that breaks a rule is killed (`READER_RULE`, `BROWSER_PIN` or
`TOOL_REFUSED`), and any other reader failure (a timeout, an error, no page text) stops
LinkedIn reading for the rest of the sweep too.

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
`src/screen.ts`). A hit is held on the plane (reason `trigger`) and no model ever sees the
item. When the extractor flags such text itself, the item is held too (reason `instruction`)
and no later step reads it.

**Refs.** An item's ref built from what the page shows (a follower's name) is an HMAC under a
key derived from your store key, never a plain hash of the name: the plane cannot confirm a
guessed name, and the same person has different refs on different machines.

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

**The settled log** gets a `sent` line, with the exact body, before each request goes out,
then an `outcome` line with its status. A body that may have left the machine is listed even
when no answer came.

**Threads.** Opening a thread marks it read on LinkedIn, so `reads.maxThreads` is 0 by default
and the sweep opens no thread: a DM item is its row on the messaging list. A row is an item
when it is unread, or when it is read and its preview shows the other person wrote last (a
preview starting `You: ` or `You sent` is your own last word, and is not). Sponsored and
InMail rows are never items. A read row whose last speaker cannot be told from its preview
(`You reacted …`, a group conversation) is not an item either; the run record counts it as
`speaker_unknown`. Each DM item carries the fields `unread` (`yes`/`no`) and `last-speaker`,
which go to the plane as digest fields and to the ruler. Loading the list
itself opens one conversation; the run record's `mayMarkRead` names it (the thread the tab
ended on, else the list's top row, else "unknown"), by thread id and item ref, never by name.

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
  "reads": { "maxPages": 3, "maxThreads": 0 },
  "doNotEngage": []
}
```

Optional: `dataDir` (default `~/.bantuo/edge`), `claudeBin`, `claudeEnv`, `passEnv`,
`allowPlugins` (default `[]`: plugin names allowed whatever their source; see the startup check), `models`
(reader, extractor, ruler), `authStatusCommand`, `keychainService` (default `bantuo-edge`),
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
node dist/cli.js settled            # the newest settled log: every body this machine sent
node dist/cli.js captures           # list diagnostic captures: path, age, page count
node dist/cli.js captures --delete  # delete every capture now
```

As a plugin: `/bantuo:sweep` runs the same command, without `--capture`.

## Diagnostic capture

When LinkedIn changes a page's layout, the summary says so (`layoutDrift`, or a
`parse_ambiguous` section) and that page yields no items. To fit the parser to the new shape
you need the page as the reader saw it. `sweep --capture` keeps it, on this machine only:

- **On for one run only.** The flag is the only switch. The config has no capture setting
  (its schema refuses one), nothing turns it on by default, and only `sweep` takes the flag.
  **A scheduled sweep must never pass `--capture`**: the schedule's job runs plain `sweep`,
  and capture is for an attended run you start by hand.
- **What it keeps.** Each page read, exactly as the reader's tools returned it (`pageText`,
  `navigateResult`, `links`), as JSON in `<dataDir>/captures/<sweepId>/<pageId>.json`. The
  folders are 0700 and the files 0600, whatever your umask. A `README.txt` in the folder says
  what it is and when it will be deleted. These files hold other people's names and
  messages: read their structure, never copy their content into code or fixtures.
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

- A scheduled (unattended) sweep: so far every sweep was started by hand.
- A hold on a real item: no real item was instruction-shaped. The hold path is tested end to
  end against the fake `claude`.
- Page shapes not yet seen: an invitation with a note or a time line, a reply card, an older
  conversation list, sponsored, InMail or group rows, or a list longer than its first twenty
  rows. Each is written to fail closed: a page that does not match yields no items
  (`parse_ambiguous`, `layoutDrift`).
