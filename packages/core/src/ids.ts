import { hashCanonical, type Hex256 } from './hash.ts';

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
