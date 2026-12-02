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
| `wire` | The schemas for what crosses from the edge: item digests, rulings, verdicts, with their caps (a quoted span is at most 280 characters, a reason 140, a draft 2,000, 100 items a post). Every object is strict: an unknown field is an error |
| `ids`, `idempotency` | Ids (a ruling id is derived from what was ruled, so it cannot be chosen) and the idempotency keys, spelled once |
| `folds` | Pure reducers that rebuild the state (seats, decision types, items, rulings, verdicts) from the events |

## Test vectors

`test/vectors/chain-v1.json` holds a short chain with the canonical text and the hashes
of every event. Another implementation of the chain has to reproduce them exactly.
They are only regenerated (`npm run vectors`) when the chain format changes, and that
change comes with a version bump.

## Run

```bash
npm install
npm run check   # types
npm test        # unit tests, including the test vectors
npm run build   # dist/
```

Node 22.12 or later.

## Not in this version

Only eight event types have payloads so far: seats, decision types, items, rulings and
verdicts. That is what the first milestone (the ledger) needs. The sampler draw, the
basis validator and the other folds (cards, checks, rules, precedents) arrive with the
milestones that use them.

## License

Apache License 2.0.
