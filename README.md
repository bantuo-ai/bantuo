# Bantuo

Bantuo sorts the things that need you across your inboxes (email, LinkedIn, X), drafts the
replies, and settles the routine ones for you only after it has proven, on your own decisions,
that it gets them right. It runs as a Claude Code plugin on your machine.

**Status:** pre-release. The code arrives here as it is built, milestone by milestone, starting
with the ledger (T1). This repo is the build log: each milestone lands as a pull request, and
every number we publish about Bantuo can be re-run with the verifier in this repo.

## What is here (as it is built)

| Package | What it does |
| --- | --- |
| `packages/core` | Shared types, the event vocabulary, and the code checks every package uses |
| `packages/edge` | The Claude Code plugin: reads your inboxes, extracts, rules, drafts. Message bodies never leave your machine |
| `packages/packs` | One pack per channel: how to read and normalize it, its rules, and its development planted cases |
| `packages/verify` | The open verifier: checks an exported ledger against the rules it claims to follow |

You can read every line that touches your inbox and run the edge in local-only mode, where it
sorts and drafts and settles nothing.

## What is not here

The hosted service that keeps your ledger and decides what may settle stays private, along with
the held-out planted cases used to test rulers (published, a ruler could be tuned to them),
keys, and anyone's messages. No defense in this repo depends on the code being secret.

## Contributing

Issues are welcome. This repo is mirrored from the place Bantuo is developed, so a pull request
is adopted there first and then appears here.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
