import type { Channel, ItemId, RulingId, SeatId } from './ids.ts';
import type { Hex256 } from './hash.ts';
import type { DecisionTypeId } from './ids.ts';

/**
 * Idempotency keys, spelled once so the edge and the plane cannot drift. The first
 * eight follow the contract table (design, "Edge to plane contract"); the rest key the
 * events the plane writes itself. A key is unique per person: a repeated key writes
 * nothing and returns the first result.
 *
 * Keys are stored in the log in plain text and survive key shredding, so no key holds
 * content. An item is keyed by `refKey`, an HMAC of its external ref under the person's
 * data key (computed by the plane), never by the ref itself: a LinkedIn URN or an email
 * Message-ID points back at the message and its sender. Every key is built from fixed
 * prefixes, hex and uuids only, so two different keys cannot collide.
 */
export const idem = {
  // Seat-posted (contract table)
  seatExchange: (jti: string) => `exchange:${jti}`,
  item: (channel: Channel, refKey: Hex256) => `item:${channel}:${refKey}`,
  /**
   * The item's nth hold (T3, D5): a released item can be held again under its next key.
   * T2 keyed the only hold `hold:<itemId>`; that key still reads as the first (holdKeyN).
   */
  hold: (item: ItemId, n: number) => `hold:${item}:${n}`,
  ruling: (item: ItemId, observation: number, contentHash: Hex256, tupleHash: Hex256) =>
    `ruling:${item}:${observation}:${contentHash}:${tupleHash}`,
  execution: (runId: string) => `exec:${runId}`,
  outcome: (item: ItemId, kind: string) => `outcome:${item}:${kind}`,
  receipt: (seat: SeatId, seq: number) => `receipt:${seat}:${seq}`,
  // Plane-written
  seatCreated: (jti: string) => `seat:${jti}`,
  seatRevoked: (seat: SeatId) => `seat-revoked:${seat}`,
  typeCreated: (type: DecisionTypeId) => `type:${type}`,
  itemDuplicate: (seat: SeatId, item: ItemId, observation: number) => `dup:${seat}:${item}:${observation}`,
  /** The item's nth observation (n ≥ 2): one key per change, so content that returns to an earlier version is still a change. */
  itemChanged: (item: ItemId, observation: number) => `chg:${item}:${observation}`,
  rulingVoided: (ruling: RulingId) => `void:${ruling}`,
  verdict: (ruling: RulingId) => `verdict:${ruling}`,
  // T3: cards, checks and releases. Counters come from the card fold, so a key is never reused.
  holdReleased: (hold: string) => `release:${hold}`,
  cardOpened: (item: ItemId, n: number) => `card:${item}:${n}`,
  cardUpdated: (card: string, n: number) => `card-upd:${card}:${n}`,
  cardActed: (card: string) => `card-done:${card}`,
  cardDeferred: (card: string, n: number) => `card-later:${card}:${n}`,
  cardDeclined: (card: string) => `card-no:${card}`,
  cardExpired: (card: string) => `card-expired:${card}`,
  checkAnswered: (ruling: string) => `check:${ruling}`,
  checkReread: (ruling: string) => `reread:${ruling}`,
  missConfirmed: (ruling: string) => `miss:${ruling}`,
} as const;

/**
 * Which hold of its item a `hold.raised` key names: `hold:<itemId>:<n>`, or T2's
 * `hold:<itemId>` read as n = 1. Null when the key is neither.
 */
export function holdKeyN(key: string, item: string): number | null {
  if (key === `hold:${item}`) return 1;
  const prefix = `hold:${item}:`;
  if (!key.startsWith(prefix)) return null;
  const n = key.slice(prefix.length);
  return /^[1-9][0-9]{0,8}$/.test(n) ? Number(n) : null;
}
