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
| 2 | The state (seats, decision types, items, rulings, verdicts) recomputes from the events and matches what the export says. A difference fails at the `seq` that last changed the row | Yes |
| 3 | Every spot-check draw recomputes from the revealed seed, and no draw that was due is missing | Not yet |
| 4 | Every settle was allowed: the type was settling, the rule was accepted, the checks pass again | Not yet |
| 5 | Nothing was settled or executed under the person's name, and nothing on hold was settled | Not yet |
| 6 | Misses led to stretches, returns and resets at the right `seq` | Not yet |
| 7 | Receipts and events match both ways | Not yet |

A check that isn't in this version is reported as `not in this version`, never as
passing.

## What the export holds

A header (format version 1, vocabulary version, chain version, person id, genesis), then
every event in `seq` order with its hashes and the hash of its encrypted content, then
the state the ledger holds. It contains no message content: no quoted text, names or
drafts. A file in a format this version doesn't know is refused, never guessed at.

## License

Apache License 2.0.
