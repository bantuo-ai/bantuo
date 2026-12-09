/**
 * Writes test/vectors/chain-v1.json: a fixed person's events with the canonical text
 * and hashes this implementation computes. The vectors are checked in; the tests
 * recompute them, and another implementation of the chain must reproduce them exactly.
 *
 *   npm run vectors     (only when the chain format deliberately changes: a version bump)
 */
import { writeFileSync } from 'node:fs';
import { canonicalize } from '../src/canonical.ts';
import { CHAIN_VERSION, genesisHash, link } from '../src/chain.ts';
import { chainedFields } from '../src/record.ts';
import { asPinned, PERSON, t3Story } from '../test/fixtures.ts';

// The seat's scopes as the vectors were first made (see `asPinned`): the vectors pin hashing, which folds nothing.
const story = () => asPinned(t3Story());

let prev = genesisHash(PERSON);
const events = story().map((rec, i) => {
  const ev = link(prev, rec, (i + 1) * 10);
  prev = ev.hash;
  return { canonical: canonicalize(chainedFields(rec)), ...ev };
});

const out = {
  description:
    'Bantuo chain v1 test vectors. hash = SHA-256(bytes(prev_hash) || UTF-8(canonical)), canonical = RFC 8785 JSON of the chained fields. The first prev_hash is the genesis: SHA-256(UTF-8("bantuo/chain/v1/genesis:" + person_id)).',
  chainVersion: CHAIN_VERSION,
  personId: PERSON,
  genesis: genesisHash(PERSON),
  head: prev,
  events,
};
writeFileSync(new URL('../test/vectors/chain-v1.json', import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
console.log(`wrote ${events.length} events, head ${prev}`);
