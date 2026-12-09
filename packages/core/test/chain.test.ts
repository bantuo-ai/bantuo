import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '../src/canonical.ts';
import { genesisHash, link, verifyChain } from '../src/chain.ts';
import { chainedFields, type ChainedEvent } from '../src/record.ts';
import type { Hex256 } from '../src/hash.ts';
import { asPinned, PERSON, t3Story } from './fixtures.ts';

// The seat's scopes as the vectors were made (see `asPinned`).
const story = () => asPinned(t3Story());

interface Vectors {
  personId: string;
  genesis: string;
  head: string;
  events: Array<ChainedEvent & { canonical: string }>;
}
const vectors = JSON.parse(readFileSync(new URL('./vectors/chain-v1.json', import.meta.url), 'utf8')) as Vectors;

function chained(): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return story().map((rec, i) => {
    const ev = link(prev, rec, (i + 1) * 10);
    prev = ev.hash;
    return ev;
  });
}

/** Flip one character of a hex string (one nibble of one byte). */
function flip(hex: string, at = 0): Hex256 {
  const c = hex[at] === '0' ? '1' : '0';
  return (hex.slice(0, at) + c + hex.slice(at + 1)) as Hex256;
}

describe('chain test vectors (another implementation must reproduce these)', () => {
  it('the genesis is derived from the person id', () => {
    expect(genesisHash(vectors.personId)).toBe(vectors.genesis);
  });

  it('every canonical text and hash matches the checked-in vectors', () => {
    const ours = chained();
    expect(ours).toHaveLength(vectors.events.length);
    ours.forEach((ev, i) => {
      const v = vectors.events[i]!;
      expect(canonicalize(chainedFields(ev))).toBe(v.canonical);
      expect(ev.prev_hash).toBe(v.prev_hash);
      expect(ev.hash).toBe(v.hash);
    });
  });

  it('the vectors verify as a chain, ending at the recorded head', () => {
    const r = verifyChain(vectors.personId, vectors.events);
    expect(r).toEqual({ ok: true, count: vectors.events.length, head: vectors.head, backSteps: 0, largestBackStepMicros: 0 });
  });
});

describe('verifyChain finds the first broken seq', () => {
  it('passes an untouched chain', () => {
    expect(verifyChain(PERSON, chained()).ok).toBe(true);
  });

  it('a one-character change in a payload fails at that seq', () => {
    const evs = chained();
    const ev = evs[2]!;
    evs[2] = { ...ev, payload: { ...ev.payload, triggerHitCount: 1 } };
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 30, reason: 'hash-mismatch' });
  });

  it('a flipped content hash fails at that seq', () => {
    const evs = chained();
    const ev = evs[3]!;
    evs[3] = { ...ev, content_hash: flip(ev.content_hash!) };
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 40, reason: 'hash-mismatch' });
  });

  it('a flipped stored hash fails at that seq', () => {
    const evs = chained();
    evs[1] = { ...evs[1]!, hash: flip(evs[1]!.hash) };
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 20, reason: 'hash-mismatch' });
  });

  it('recomputing one hash to cover a tamper breaks the next link', () => {
    const evs = chained();
    const tampered = { ...evs[1]!, at: '2026-12-01T09:01:00.6Z' };
    evs[1] = link(tampered.prev_hash, tampered, tampered.seq);
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 30, reason: 'prev-hash-mismatch' });
  });

  it('a deleted event breaks the chain at the one after it', () => {
    const evs = chained();
    evs.splice(2, 1);
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 40, reason: 'prev-hash-mismatch' });
  });

  it('two swapped events fail at the first one out of place', () => {
    const evs = chained();
    [evs[1], evs[2]] = [evs[2]!, evs[1]!];
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 30, reason: 'prev-hash-mismatch' });
  });

  it('a seq that does not increase fails', () => {
    const evs = chained();
    evs[2] = { ...evs[2]!, seq: 20 };
    expect(verifyChain(PERSON, evs)).toEqual({ ok: false, seq: 20, reason: 'seq-not-increasing' });
  });

  it("one person's chain does not verify as another's", () => {
    const other = '7f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d';
    expect(genesisHash(other)).not.toBe(genesisHash(PERSON));
    expect(verifyChain(other, chained())).toEqual({ ok: false, seq: 10, reason: 'wrong-person' });
  });

  it('an empty chain verifies with the genesis as head', () => {
    expect(verifyChain(PERSON, [])).toEqual({ ok: true, count: 0, head: genesisHash(PERSON), backSteps: 0, largestBackStepMicros: 0 });
  });
});
