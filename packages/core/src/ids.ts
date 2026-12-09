import { HEX256, hashCanonical, type Hex256 } from './hash.ts';

/**
 * Identifiers. Person, seat and item ids are UUIDs minted by the plane; a ruling id is
 * derived from what was ruled, so the plane cannot choose an id to steer a later draw
 * (the check draw is HMAC(seed, rulingId)).
 */

export type PersonId = string & { readonly __brand: 'PersonId' };
export type SeatId = string & { readonly __brand: 'SeatId' };
export type ItemId = string & { readonly __brand: 'ItemId' };
export type RulingId = Hex256 & { readonly __ruling: true };
export type DecisionTypeId = string & { readonly __brand: 'DecisionTypeId' };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const CHANNELS = ['linkedin', 'email', 'x'] as const;
export type Channel = (typeof CHANNELS)[number];

/** One segment of a decision type: lowercase, starts with a letter. */
export const SEGMENT = /^[a-z][a-z0-9_-]{0,39}$/;
/** `channel.kind.action`, such as `linkedin.invite.ignore`. */
export const DECISION_TYPE = /^(linkedin|email|x)\.[a-z][a-z0-9_-]{0,39}\.[a-z][a-z0-9_-]{0,39}$/;

function asUuid<T extends string>(s: string, what: string): T {
  if (!UUID.test(s)) throw new Error(`${what} must be a lowercase UUID`);
  return s as T;
}
export const personId = (s: string): PersonId => asUuid<PersonId>(s, 'personId');
export const seatId = (s: string): SeatId => asUuid<SeatId>(s, 'seatId');
export const itemId = (s: string): ItemId => asUuid<ItemId>(s, 'itemId');

export function isChannel(s: string): s is Channel {
  return (CHANNELS as readonly string[]).includes(s);
}

export function decisionTypeId(channel: Channel, kind: string, action: string): DecisionTypeId {
  if (!isChannel(channel)) throw new Error(`unknown channel: ${String(channel)}`);
  if (!SEGMENT.test(kind)) throw new Error(`bad kind segment: ${kind}`);
  if (!SEGMENT.test(action)) throw new Error(`bad action segment: ${action}`);
  return `${channel}.${kind}.${action}` as DecisionTypeId;
}

export function parseDecisionType(id: string): { channel: Channel; kind: string; action: string } {
  if (!DECISION_TYPE.test(id)) throw new Error(`not a decision type: ${id}`);
  const [channel, kind, action] = id.split('.') as [Channel, string, string];
  return { channel, kind, action };
}

/**
 * The item id (second look of 12/4, V10): derived from the person and the idempotency key of
 * the item's FIRST observation, so the ledger does not choose it. The ruling id is derived
 * from the item id and feeds the draw; a free item id was a number the ledger could try
 * again until a draw fell where it wanted. SHA-256 over the canonical JSON of a domain tag,
 * the person id and the key; the first 16 bytes, written as a UUID (version 8, RFC 9562: a
 * hash-made id). The verifier recomputes it for every item first observed after the log's
 * first `epoch.opened`; an item observed before that keeps the random id it was given.
 *
 * The limit: the key itself is the ledger's (`item:<channel>:<refKey>`, where `refKey` is an
 * HMAC of the item's external reference under the person's data key, which the ledger
 * holds). The verifier cannot recompute that HMAC, so this binds the id to the key and not
 * to the page.
 */
export function itemIdOf(person: string, firstObservationKey: string): ItemId {
  if (!UUID.test(person)) throw new Error('personId must be a lowercase UUID');
  if (typeof firstObservationKey !== 'string' || firstObservationKey.length === 0) throw new Error('an item id is derived from a key');
  return hashAsItemId(hashCanonical(['bantuo/item/v1', person, firstObservationKey]));
}

/** The first 16 bytes of a hash, written as a UUID (version 8, RFC 9562: a hash-made id). */
function hashAsItemId(h: string): ItemId {
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}` as ItemId;
}

/**
 * The item id of an item whose EDGE made a nonce for it (the edge as witness, 12/5): SHA-256
 * over the canonical JSON of the domain tag `bantuo/item/v2`, the person id and the nonce
 * (32 random bytes, as 64 lowercase hex characters); the first 16 bytes, written as a UUID,
 * the same shape as `itemIdOf`. The edge makes the nonce before it sends the item and keeps
 * it, so neither side can try ids until a draw falls where it wants: the ledger does not
 * choose the nonce, and the edge has no seed to aim at. It stands beside `itemIdOf`, which
 * still names every item that carries no nonce. The fold refuses an `item.observed` whose
 * `nonce` does not give its `itemId`.
 */
export function itemIdOf2(person: string, nonce: string): ItemId {
  if (!UUID.test(person)) throw new Error('personId must be a lowercase UUID');
  if (typeof nonce !== 'string' || !HEX256.test(nonce)) throw new Error('an item nonce is 32 bytes as 64 lowercase hex characters');
  return hashAsItemId(hashCanonical(['bantuo/item/v2', person, nonce]));
}

/**
 * The ruling id: SHA-256 over the canonical JSON of a domain tag, the item id, which
 * observation of the item it rules (1 for the first, n after n - 1 changes), the item's
 * content hash and the tuple hash. A rerun under a new tuple, or a ruling on changed
 * content, is a new ruling; the same ruling posted twice has the same id. The
 * observation number comes from the log, so content that returns to an earlier version
 * gets a fresh ruling, not the voided one.
 */
export function rulingId(item: ItemId, observation: number, contentHash: Hex256, tupleHash: Hex256): RulingId {
  if (!Number.isInteger(observation) || observation < 1) throw new Error('observation must be a positive integer');
  return hashCanonical(['bantuo/ruling/v1', item, observation, contentHash, tupleHash]) as RulingId;
}
