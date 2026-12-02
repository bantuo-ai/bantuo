import type { Channel, ItemId, RulingId, SeatId } from './ids.ts';
import type { Hex256 } from './hash.ts';
import type { DecisionTypeId } from './ids.ts';

/**
 * Idempotency keys, spelled once so the edge and the plane cannot drift. The first
 * eight are the contract table's (design, "Edge to plane contract"); the rest key the
 * events the plane writes itself. A key is unique per person: a repeated key writes
 * nothing and returns the first result.
 */
export const idem = {
  // Seat-posted (contract table)
  seatExchange: (jti: string) => `exchange:${jti}`,
  item: (channel: Channel, externalRef: string) => `${channel}:${externalRef}`,
  hold: (item: ItemId) => `hold:${item}`,
  ruling: (item: ItemId, contentHash: Hex256, tupleHash: Hex256) => `ruling:${item}:${contentHash}:${tupleHash}`,
  execution: (runId: string) => `exec:${runId}`,
  outcome: (item: ItemId, kind: string) => `outcome:${item}:${kind}`,
  receipt: (seat: SeatId, seq: number) => `receipt:${seat}:${seq}`,
  // Plane-written
  seatCreated: (jti: string) => `seat:${jti}`,
  seatRevoked: (seat: SeatId) => `seat-revoked:${seat}`,
  typeCreated: (type: DecisionTypeId) => `type:${type}`,
  itemDuplicate: (seat: SeatId, channel: Channel, externalRef: string, contentHash: Hex256) =>
    `dup:${seat}:${channel}:${externalRef}:${contentHash}`,
  itemChanged: (channel: Channel, externalRef: string, contentHash: Hex256) => `${channel}:${externalRef}:${contentHash}`,
  rulingVoided: (ruling: RulingId) => `void:${ruling}`,
  verdict: (ruling: RulingId) => `verdict:${ruling}`,
} as const;
