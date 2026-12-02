import { createHash } from 'node:crypto';
import { canonicalBytes } from './canonical.ts';
import { hexToBytes, sha256Hex, type Hex256 } from './hash.ts';
import { chainedFields, type ChainedEvent, type EventRecord } from './record.ts';

/**
 * The per-person hash chain (design, "Event vocabulary and plane schema"):
 *
 *   hash = SHA-256( prev_hash bytes || canonical JSON of the event's chained fields )
 *
 * The first event of a person links to a fixed genesis derived from the person id, so a
 * chain cannot be grafted onto another person's. Test vectors: test/vectors/chain-v1.json.
 */

export const CHAIN_VERSION = 1;

export function genesisHash(personId: string): Hex256 {
  return sha256Hex(`bantuo/chain/v${CHAIN_VERSION}/genesis:${personId}`);
}

export function eventHash(prevHash: Hex256, rec: EventRecord): Hex256 {
  return createHash('sha256')
    .update(hexToBytes(prevHash))
    .update(canonicalBytes(chainedFields(rec)))
    .digest('hex') as Hex256;
}

/** Link a record onto the chain after `prevHash`. */
export function link(prevHash: Hex256, rec: EventRecord, seq: number): ChainedEvent {
  return { ...rec, seq, prev_hash: prevHash, hash: eventHash(prevHash, rec) };
}

export type ChainResult =
  | { readonly ok: true; readonly count: number; readonly head: Hex256 }
  | { readonly ok: false; readonly seq: number; readonly reason: ChainFailure };

export type ChainFailure = 'wrong-person' | 'seq-not-increasing' | 'prev-hash-mismatch' | 'hash-mismatch' | 'unhashable';

/**
 * Recompute one person's chain over events in `seq` order. Returns the first failing
 * `seq` and why, or the head hash. `seq` is the global order, so it only has to increase.
 */
export function verifyChain(personId: string, events: readonly ChainedEvent[]): ChainResult {
  let prev = genesisHash(personId);
  let lastSeq = -Infinity;
  for (const ev of events) {
    if (ev.person_id !== personId) return { ok: false, seq: ev.seq, reason: 'wrong-person' };
    if (!(ev.seq > lastSeq)) return { ok: false, seq: ev.seq, reason: 'seq-not-increasing' };
    if (ev.prev_hash !== prev) return { ok: false, seq: ev.seq, reason: 'prev-hash-mismatch' };
    let h: Hex256;
    try {
      h = eventHash(prev, ev);
    } catch {
      return { ok: false, seq: ev.seq, reason: 'unhashable' };
    }
    if (h !== ev.hash) return { ok: false, seq: ev.seq, reason: 'hash-mismatch' };
    prev = h;
    lastSeq = ev.seq;
  }
  return { ok: true, count: events.length, head: prev };
}
