# @bantuo/core

The shared core of Bantuo, used by the edge (the Claude Code plugin), the hosted ledger
and the offline verifier. It has no I/O, so all three can run the same code. That is
what lets the verifier recheck what the ledger did.

## What it holds

| Module | What it does |
| --- | --- |
| `canonical` | Canonical JSON (RFC 8785). Refuses anything it cannot represent exactly (NaN, `undefined`, lone surrogates, class instances), so two different values can never hash the same |
| `chain` | The per-person hash chain: `hash = SHA-256(prev_hash ‖ canonical(event))`, starting from a genesis derived from the person id. `verifyChain` returns the first broken `seq` and why |
| `events` | The closed event vocabulary, version 1: every event type, who may write it (seat, person or ledger), and whether it carries content. Types whose milestone has not come are reserved and refused |
| `payload-lint` | Proves that no event payload can hold free text. Payloads hold ids, enums, numbers, booleans, hashes and timestamps; content (quoted spans, reasons, drafts) is stored apart, encrypted, and can be deleted without breaking the chain |
| `wire` | The schemas for what crosses from the edge: item digests, rulings, holds, verdicts, with their caps (a quoted span is at most 280 characters, a reason 140, a draft 2,000, 100 items or holds a post). Every object is strict: an unknown field is an error. Also the pack manifest (a pack's kinds, their actions and each action's class: `private`, `under-name` or `never`), its hash, and the decision types it allows. Since T3 a kind may also declare its answer set (each answer naming the action it means, if any) and its due period, together; `kindQueueSpec` reads them, or falls back to one answer per action plus `need-more`, due in 7 days. An item digest may carry an `excerpt` (at most 280 characters, cut by code at the edge) for the blind card. A manifest may declare `deepLinkHosts`, the exact hosts its deep links may use (`deepLinkHostsOf`; earlier manifests get the channel's default). `cutCodePoints` (`text`) cuts a string to a UTF-16 cap without splitting a surrogate pair |
| `act` | An act a person approves with one passkey touch: `{type, ids, person, nonce, expiresAt}` and its hash. The plane uses the hash as the WebAuthn challenge, so one touch approves one named act |
| `span-check` | `checkSpan(body, span)`: a quoted span must be exactly the body's text at its offsets (UTF-16 code units) and at most 280 characters, else `SPAN_NOT_IN_BODY` or `SPAN_TOO_LONG`. Shared by the edge and the verifier |
| `ids`, `idempotency` | Ids (a ruling id is derived from what was ruled, so it cannot be chosen) and the idempotency keys, spelled once |
| `folds` | Pure reducers that rebuild the state (seats, decision types, items, rulings, verdicts, holds, cards, checks) from the events. The card and check reducers enforce the queue's rules themselves: an answer only on an open, unheld card, once per ruling, with an outcome the fold recomputes (only a would-be settle is scored); a miss only after a re-read that did not say "agent right, label wrong"; done only after the blind answer and, on a mismatch, the re-read; Later never past the due date, a second Later parks; expiry only at the due date, with an unanswered check dropped, never counted |

## Test vectors

`test/vectors/chain-v1.json` holds a short chain with the canonical text and the hashes
of every event. Another implementation of the chain has to reproduce them exactly.
They are regenerated (`npm run vectors`) when the chain format changes, which comes with
a version bump, or when the events they are made from change (T2 added a hold and the
item's manifest hash; T3 added a card, the release of the hold, a blind answer, its
re-read, the confirmed miss, done, and a second hold under its own key; the format did
not change). Each regeneration is re-checked with
an independent implementation before it is checked in.

## Run

```bash
npm install
npm run check   # types
npm test        # unit tests, including the test vectors
npm run build   # dist/
```

Node 22.12 or later.

## Not in this version

Nineteen event types have payloads so far: seats, decision types, items, rulings and
verdicts (the ledger, T1); `hold.raised` (the edge sweep, T2); and from the queue (T3)
`hold.released` (a person only, with the hashes of the act and its passkey assertion),
the six card events, `check.answered` and `check.reread` (a person only) and
`miss.confirmed`. A hold is keyed `hold:<itemId>:<n>`, the item's nth hold; T2's
`hold:<itemId>` reads as the first. The sampler draw (`check.drawn`), the rest of the
basis validator and the other folds (rules, precedents) arrive with the milestones that
use them.

## License

Apache License 2.0.
