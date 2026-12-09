import { createHash } from 'node:crypto';
import { canonicalBytes } from './canonical.ts';
import { hexToBytes, sha256Hex, type Hex256 } from './hash.ts';
import { chainedFields, type ChainedEvent, type EventRecord } from './record.ts';
import { tsMicros } from './outcome.ts';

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

/**
 * How far an event's time may be BEFORE the time of the event before it in the same person's
 * log (second look of 12/4, V3): not at all. The 30-day reveal, the 24-hour late rule, due
 * dates, the replay interval and the week of an epoch all compare event times, so a log
 * whose times go back could hide any of them. The ledger writes one person's events under
 * that person's lock, in order, and dates each one at or after the last (its `append`), so
 * an honest log never needs slack. `foldAll`, the ledger's append and the verifier's check 1
 * all ask `timeGoesBack`.
 *
 * FROM WHERE IT HOLDS (12/4, second round, A7). The ledger's own append refuses a back-step
 * always. A READER of a log (`verifyChain`, `foldAll`) holds a log to it from the log's first
 * `epoch.opened` on: every rule above belongs to the sampler, and a log written before the
 * sampler existed was written by a ledger that did not date events in order (two requests
 * could land a few milliseconds apart, in the other order). Such a log is honest, and it
 * must not fail. Before the first `epoch.opened` a back-step is counted, not refused
 * (`ChainResult.backSteps`), and the verifier says so on its check 1.
 */
export const EVENT_TIME_SLACK_MS = 0;

/**
 * The largest back-step a READER takes before a log's first `epoch.opened` (12/4, third
 * round, R4): 5 seconds. Two requests of one person that landed out of order differ by
 * milliseconds; nothing an honest ledger did ever dated an event seconds before the one it
 * had already chained. A larger step fails (`time-goes-back`), also before the first epoch:
 * otherwise items could be dated far in the future before the sampler starts, to decide
 * later which rulings count as "late".
 */
export const OLD_LOG_BACK_STEP_MAX_MS = 5000;

/** Whether `at` is before `prevAt` (past `EVENT_TIME_SLACK_MS`). A time that is not a timestamp goes back (fail closed). */
export function timeGoesBack(prevAt: string, at: string): boolean {
  try {
    return tsMicros(at) < tsMicros(prevAt) - EVENT_TIME_SLACK_MS * 1000;
  } catch {
    return true;
  }
}

export type ChainResult =
  | {
    readonly ok: true; readonly count: number; readonly head: Hex256;
    /** Events before the log's first `epoch.opened` that are dated before the event before them, and the largest such step. */
    readonly backSteps: number; readonly largestBackStepMicros: number;
  }
  | { readonly ok: false; readonly seq: number; readonly reason: ChainFailure };

export type ChainFailure = 'wrong-person' | 'seq-not-increasing' | 'prev-hash-mismatch' | 'hash-mismatch' | 'unhashable' | 'time-goes-back';

/**
 * Recompute one person's chain over events in `seq` order. Returns the first failing
 * `seq` and why, or the head hash. `seq` is the global order, so it only has to increase.
 *
 * Second look of 12/4 (V3): an event's time (`at`) is never before the time of the event
 * before it (`time-goes-back`, by `timeGoesBack`). Every rule that compares two event times
 * rests on that.
 *
 * WHAT THIS PROVES, AND WHAT IT DOES NOT. A pass says the events are consistent with each
 * other: each hash is the hash of its event and of the one before it. It does not say nothing
 * was removed or rewritten. Whoever can recompute hashes (the ledger can: it holds no secret
 * for them) can drop or change an event and hash the rest again, and the result passes. That
 * stays so until something outside the ledger holds a head hash it was once given (head
 * receipts, the verifier's check 7, not built).
 */
export function verifyChain(personId: string, events: readonly ChainedEvent[]): ChainResult {
  let prev = genesisHash(personId);
  let lastSeq = -Infinity;
  let lastAt: string | null = null;
  // A7: the time rule holds from the log's first `epoch.opened` (that event included). Before it a back-step is counted.
  let ordered = false;
  let backSteps = 0;
  let largestBackStepMicros = 0;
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
    if (ev.type === 'epoch.opened') ordered = true;
    if (lastAt !== null && timeGoesBack(lastAt, ev.at)) {
      if (ordered) return { ok: false, seq: ev.seq, reason: 'time-goes-back' };
      backSteps++;
      let step = Infinity;
      try { step = tsMicros(lastAt) - tsMicros(ev.at); } catch { step = Infinity; }
      // R4: a step no honest out-of-order write explains fails, before the first epoch too.
      if (!(step <= OLD_LOG_BACK_STEP_MAX_MS * 1000)) return { ok: false, seq: ev.seq, reason: 'time-goes-back' };
      if (step > largestBackStepMicros) largestBackStepMicros = step;
    }
    lastAt = ev.at;
    prev = h;
    lastSeq = ev.seq;
  }
  return { ok: true, count: events.length, head: prev, backSteps, largestBackStepMicros };
}
