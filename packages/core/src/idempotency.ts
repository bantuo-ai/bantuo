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
  /**
   * T4 P5 (spec 3.2; replaces `outcome:<itemId>:<kind>`, which nothing ever wrote): one
   * outcome of a name per ruling per basis. A ruling can then hold `replied` by `list` and
   * later `replied` by `thread`; and `no-reply`, then a late `replied`. A repeat writes nothing.
   */
  outcome: (ruling: string, outcome: string, basis: string) => `outcome:${ruling}:${outcome}:${basis}`,
  /** T4 P5, piece I: one baseline replay report per run id (a uuid the edge made). A repeat writes nothing. */
  replay: (runId: string) => `replay:${runId}`,
  /** Vocabulary version 5 (12/10): one skips report per sweep run id (a uuid the edge made). A repeat writes nothing. */
  skips: (runId: string) => `skips:${runId}`,
  /** Vocabulary version 7 (cutover gap C6): the seat's one answer to a card's n-th re-draft request. */
  redrafted: (card: string, request: number) => `redrafted:${card}:${request}`,
  /** @deprecated Never written. A receipt carries no sequence number: `receiptIssued` keys `receipt.issued`. */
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
  /** Vocabulary version 8: the plane closed the card (`card.closed`). Once per card. */
  cardClosed: (card: string) => `card-closed:${card}`,
  checkAnswered: (ruling: string) => `check:${ruling}`,
  checkReread: (ruling: string) => `reread:${ruling}`,
  missConfirmed: (ruling: string) => `miss:${ruling}`,
  /** Vocabulary version 7 (cutover gap C6): a card's n-th re-draft request (from 1; the card fold counts them). */
  redraftRequested: (card: string, request: number) => `redraft:${card}:${request}`,
  /** Vocabulary version 7 (cutover gap C7): a card's n-th saved edit (from 1; the card fold counts them). */
  draftEdited: (card: string, edit: number) => `edited:${card}:${edit}`,
  // T4 P5: the sampler. One draw per ruling; one open and one close per epoch.
  checkDrawn: (ruling: string) => `draw:${ruling}`,
  epochOpened: (epoch: number) => `epoch-open:${epoch}`,
  epochClosed: (epoch: number) => `epoch-close:${epoch}`,
  /** An epoch ends once: closed (its seed revealed) or abandoned (never revealed). */
  epochAbandoned: (epoch: number) => `epoch-abandon:${epoch}`,
  /** Vocabulary version 3 (12/5): the n-th time adaptation was switched (1 on, 2 off, 3 on). */
  adaptSwitch: (n: number) => `adapt-switch:${n}`,
  /**
   * Vocabulary version 4 (12/5): the receipt that ends one seat request. `post` is the UUID
   * the seat made for the request and sends again on a retry, so a retry writes nothing and
   * gets the first receipt back. No sequence number is in the key.
   */
  receiptIssued: (seat: string, post: string) => `receipt:${seat}:${post}`,
  /** Vocabulary version 4 (12/5): the n-th restore of the log, from 1. */
  logRestored: (n: number) => `log-restored:${n}`,
  /** Vocabulary version 6 (GAP-193(e)): the n-th switch of one kill-switch scope, from 1 (odd on, even off). */
  killSwitch: (scope: string, n: number) => `killswitch:${scope}:${n}`,
  /** Vocabulary version 9 (per-party keys P4): a party's key was destroyed. Once per key. */
  keyShredded: (keyId: string) => `key-shredded:${keyId}`,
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
