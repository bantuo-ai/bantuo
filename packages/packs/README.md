# @bantuo/packs

Channel packs for Bantuo's edge. A pack is pure code: it names the pages its reader may open
and the reader's exact tool list, turns page text into items, declares its kinds and the
actions each kind may be ruled to, and gives a deep link for acting by hand. It never starts
a process or touches the network; the edge does that, and checks every step at startup.

## LinkedIn (`@bantuo/packs/linkedin`)

| Part | What it is |
| --- | --- |
| Manifest | `pack-linkedin` 0.1.0, channel `linkedin`, extractor 0.1.0. Kinds `invite`, `comment`, `dm`, `follower`. Every action is `never` or `private`: LinkedIn executes nothing, so nothing is done under your name |
| Reader tools | Exactly eight browser tools: `navigate`, `get_page_text`, `read_page`, `find`, `tabs_context_mcp`, `tabs_close_mcp`, and `list_connected_browsers` + `select_browser` to pin the one signed-in browser (the edge permits only the configured device id). None can click, type, upload or run a script; `switch_browser` stays off. The design first allowed "the browser tools minus form, upload and image", which still left the click tool and the script tool; this pack corrects that. `tabs_create_mcp` is off too: the reader uses the one tab `tabs_context_mcp` gives it, and the edge binds every read to the tab its single `navigate` used |
| Pages | The invitation manager, the notifications and the messaging list. A DM is its messaging-list row: every unread row, and every read row whose preview shows the other person wrote last (a preview starting `You: ` or `You sent` is the person's own last word). Who spoke last is read from the start of the preview only, as the earlier in-page extractors did; a read row where it cannot be told (`You reacted …`, a group) is no item and is counted as `speaker_unknown`; sponsored and InMail rows are never items (counted in `skipped`). Each DM item carries `fields` `unread` and `last-speaker`. Thread pages exist as follow-ups but the edge opens none by default. The list's parse also names the conversation its load may mark read |
| Parsers | Page text to items, one layout module per page layout (`src/linkedin/layouts/`, e.g. `notifications@2026-12`: its markers and rules), over shared machinery (`src/linkedin/text.ts`). Each body is an exact slice of the page text, so quoted spans can be checked against it. A section is read only when its whole shape is as expected (invitation blocks closed by Ignore and Accept, numbering the page's own count, the suggestions section never read; notification cards closed by their time line, matched one for one with the page structure's cards; messaging rows matched one for one with the structure's rows), so a note, a comment or a preview cannot pose as another item. Anything ambiguous yields no items for that section and a `parse_ambiguous` record, never a guessed one; kinds outside the manifest are counted (`skipped`). Each parse names the layout it recognized, and raises `layoutDrift` when none matched a page with content or a section was ambiguous. Refs built from names come from the edge's keyed `ref` (`keyedRef`, HMAC-SHA256), never a plain hash |
| Walls | A login wall or security checkpoint, from where the tab ended or the page's first lines only (text further down is other people's) |
| Deep links | One per kind, for acting by hand |
| Planted set | Development cases only: made-up people at `.example` companies, three of them instruction-shaped (they must become holds). Public, and they never count toward any pass rate |

The layouts were fitted to the real list pages read on 2026-12-02 (kept on the reading machine
only, and deleted); the tests use synthetic pages in the same shape, with made-up content.

Invitations and notifications fail closed per section. The messaging list fails closed per
row: row boundaries come from the page structure, so a break of the text-to-structure match
drops the whole list, but a row the structure confirms and the layout cannot read is dropped
alone and counted in `rowSkipped` (`row_no_date`, `row_extra_lines`, ...). Drafts and
conversations with no message yet are counted in `skipped`. None of these counts is sent.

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
