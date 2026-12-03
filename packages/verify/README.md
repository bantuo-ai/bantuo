# @bantuo/verify

The offline verifier. Give it a person's exported ledger and it recomputes, from the
file alone, whether the hosted ledger kept its own record honestly. It runs the same
code from `@bantuo/core` that the ledger runs. It imports nothing from the hosted
service and makes no network call.

```bash
npm install && npm run build
npx bantuo-verify export.json          # one line per check
npx bantuo-verify export.json --json   # the same, as a JSON report
```

Exit 0 when every implemented check passes. Exit 1 when a check fails or the file can't
be verified. Exit 2 when the command is used wrongly or the file can't be read.

## The checks

| # | Check | This version |
| --- | --- | --- |
| 1 | The hash chain holds from the person's genesis to the last event. A changed byte anywhere fails at that event's `seq` | Yes. Day signatures and digest heads come later |
| 2 | The state (seats, decision types, items, rulings, verdicts, holds, cards, checks) recomputes from the events and matches what the export says. A difference fails at the `seq` that last changed the row | Yes |
| 3 | Every spot-check draw recomputes from the revealed seed, and no draw that was due is missing | Not yet |
| 4 | Every settle was allowed: the type was settling, the rule was accepted, the checks pass again | Not yet |
| 5 | Nothing was settled or executed under the person's name, and nothing on hold was settled | Not yet |
| 6 | Misses led to stretches, returns and resets at the right `seq` | Not yet |
| 7 | Receipts and events match both ways | Not yet |

A check that isn't in this version is reported as `not in this version`, never as
passing.

**What check 1 cannot see yet.** Without day signatures and digest heads, a log cut off
after any event still verifies, and `seq` is not inside the hash, so events renumbered
consistently verify too. Check 1 catches edits, insertions and deletions inside the
chain. Every pass says so in its detail line.

**Hostile files.** A key named `__proto__`, `constructor` or `prototype` anywhere in the
file, or nesting deeper than 64 levels, makes the file unreadable rather than risk a
hidden row. A check that throws is reported as failed, with a report. Folding runs in
linear time: 20,000 items verify in a few seconds.

## What the export holds

A header (format version 2, vocabulary version, chain version, person id, genesis), then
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

## License

Apache License 2.0.
