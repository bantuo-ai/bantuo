# @bantuo/packs

Channel packs for Bantuo's edge. A pack is pure code: it names the pages its reader may open
and the reader's exact tool list, turns page text into items, declares its kinds and the
actions each kind may be ruled to, and gives a deep link for acting by hand. It never starts
a process or touches the network; the edge does that, and checks every step at startup.

## LinkedIn (`@bantuo/packs/linkedin`)

| Part | What it is |
| --- | --- |
| Manifest | `pack-linkedin` 0.2.0 (T3), channel `linkedin`, extractor 0.1.0. Kinds `invite`, `comment`, `dm`, `follower`, with the same actions as 0.1.0. Every action is `never` or `private`: LinkedIn executes nothing, so nothing is done under your name. Each kind declares its card answers and due period: invite (accept, ignore, your call, need more; 14 days), comment (reply, like only, no reply, need more; 3 days), DM (reply, no reply, need more; 3 days), follower (follow back, connect, nothing; 14 days). An answer with no action is never scored. It declares its one deep-link host, `www.linkedin.com` (`deepLinkHosts`): a card links only there. The hash is pinned as `LINKEDIN_MANIFEST_HASH` |
| Reader tools | Exactly eight browser tools: `navigate`, `get_page_text`, `read_page`, `find`, `tabs_context_mcp`, `tabs_close_mcp`, and `list_connected_browsers` + `select_browser` to pin the one signed-in browser (the edge permits only the configured device id). None can click, type, upload or run a script; `switch_browser` stays off. The design first allowed "the browser tools minus form, upload and image", which still left the click tool and the script tool; this pack corrects that. `tabs_create_mcp` is off too: the reader uses the one tab `tabs_context_mcp` gives it, and the edge binds every read to the tab its single `navigate` used |
| Pages | The invitation manager, the notifications and the messaging list. A DM is its messaging-list row: every unread row, and every read row whose preview shows the other person wrote last (a preview starting `You: ` or `You sent` is the person's own last word). Who spoke last is read from the start of the preview only, as the earlier in-page extractors did; a read row where it cannot be told (`You reacted …`, a group) is no item and is counted as `speaker_unknown`; sponsored and InMail rows are never items (counted in `skipped`). Each DM item carries `fields` `unread` and `last-speaker`. Thread pages exist as follow-ups but the edge opens none by default. The list's parse also names the conversation its load may mark read |
| Parsers | Page reads to items, STRUCTURE-FIRST (since 12/2): one layout module per page layout (`src/linkedin/layouts/`, e.g. `notifications@2026-12s`: its markers and rules), over shared machinery (`src/linkedin/structure.ts`, `src/linkedin/text.ts`). Items come from the elements of the page structure (`read_page`): a conversation row, an invitation card, a notification card. A stranger's text sits inside one node's name, so it can never create, split or merge an item. Each item's fields come from its own nodes; its id only from its own link, matched on the whole href. Each body is an exact slice of the page text, located exactly once and in document order, so quoted spans can be checked against it. An element that does not fit is skipped and counted (`itemSkipped`); a section is dropped as `parse_ambiguous` only when its container is not in the structure or the structure is unusable. Kinds outside the manifest are counted (`skipped`). Each parse names the layout it recognized, and raises `layoutDrift` when none matched, a section was ambiguous, an older layout read the page as a fallback, or at least as many items were skipped as read. Refs built from what the page shows come from the edge's keyed `ref` (`keyedRef`, HMAC-SHA256), never a plain hash |
| Walls | A login wall or security checkpoint, from where the tab ended or the page's first lines only (text further down is other people's) |
| Deep links | One per kind, for acting by hand |
| Planted set | Development cases only: made-up people at `.example` companies, three of them instruction-shaped (they must become holds). Public, and they never count toward any pass rate |

All three layouts were fitted to the real pages read on 2026-12-02 (kept on the reading machine
only); the tests use synthetic pages in the same shape, with made-up content. The older
text-first `invitations@2026-12` (fail closed per section) stays registered behind
`invitations@2026-12s`: when the structure-first layout does not recognize a page, the
text-first one reads it, and the run record says so (`layoutDrift` reason `fallback`).

Item text is located only in its section's own region of the page text (messaging: from the
heading to the opened conversation's header), close to the item before it, and a node's text
must equal its line (or, for a node cut at 100 characters, be a whole prefix of it). So a copy
of a row elsewhere on the page (in the opened conversation, say) can neither stand in for that
row nor hide it.

Failure is per item: an element that does not fit its kind's shape, has no own link where its
kind needs one, or whose text is not in the page text exactly once and in order is skipped and
counted in `itemSkipped`. Drafts, sponsored and InMail rows and conversations with no message
yet are counted in `skipped`. None of these counts is sent.

A DM item's change basis is its name and preview (`changeBasis`), so a date label that ages or
a row that is only read is not a change and is not ruled again.

## Patching a layout

When LinkedIn changes a page:

1. A sweep's summary shows `layoutDrift` for the page, or a `parse_ambiguous` section.
2. Run one attended sweep by hand with `sweep --capture` (see the `@bantuo/edge` README). It
   keeps that sweep's page reads on your machine only, for 48 hours. Never pass it from a
   schedule.
3. Read the capture's structure. Never copy its content: it holds other people's names and
   messages.
4. Add a layout module, `src/linkedin/layouts/<page>-<yyyy-mm>.ts`, with its markers and rules,
   and put it first in `LAYOUTS[<page>]`. Older layouts stay registered, with their fixtures
   and tests.
5. Add a synthetic fixture in the new shape, and forging tests for its boundaries. Check that
   nothing you add matches the captured text.
6. Run `npm run check && npm test`, and break each new guard once to see a test fail.
7. Delete the capture (`captures --delete`).
8. Release a new pack version. A parser-only change does not bump `extractorVersion`, so
   rulings already made keep their tuple.

Parser rules change only through reviewed code; there is no remote parser configuration.

## Run

```
npm run check && npm test && npm run build
```
