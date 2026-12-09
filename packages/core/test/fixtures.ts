import { createHash } from 'node:crypto';
import type { EventRecord } from '../src/record.ts';
import type { Hex256 } from '../src/hash.ts';
import { rulingId, type ItemId } from '../src/ids.ts';
import { manifestHash, tupleHash, type PackManifest, type Tuple } from '../src/wire.ts';
import { idem } from '../src/idempotency.ts';
import { actHash, type Act } from '../src/act.ts';

/** A fixed person's story: a seat, a type, one item, one ruling, one shadow verdict, then a hold on the item (T2). */
export const PERSON = '6f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d';
export const SEAT = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
export const ITEM = '11111111-2222-4333-8444-555555555555' as ItemId;

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
export const CONTENT_1 = h('item ciphertext v1');
export const CONTENT_2 = h('item ciphertext v2');
/** The item's ref key: an HMAC of its external ref under the person's data key (computed by the plane). */
export const REF_KEY = h('hmac of urn:li:invitation:7001');
export const CIPHER_ITEM = h('event_content row for item.observed');
export const CIPHER_RULING = h('event_content row for ruling.recorded');

export const MANIFEST: PackManifest = {
  id: 'linkedin',
  version: '0.1.0',
  channel: 'linkedin',
  extractorVersion: '0.1.0',
  kinds: [
    { kind: 'invite', actions: [{ action: 'ignore', class: 'never' }, { action: 'accept', class: 'under-name' }] },
    { kind: 'dm', actions: [{ action: 'archive', class: 'private' }] },
  ],
};
export const MANIFEST_HASH = manifestHash(MANIFEST);
export const HOLD = '7a7b7c7d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
export const CIPHER_HOLD = h('event_content row for hold.raised');

export const TUPLE: Tuple = {
  rules: [],
  model: 'claude-sonnet-5-5',
  promptHash: h('ruler prompt v1'),
  extractorVersion: '0.1.0',
  harness: 'claude-code',
};
export const TUPLE_HASH = tupleHash(TUPLE);
export const RULING = rulingId(ITEM, 1, CONTENT_1, TUPLE_HASH);

/**
 * The seat's scopes as this story was first written (T1) and as the chain vectors and the
 * hashes pinned on main have them. Since 12/4 (V11) a seat's event folds only when the seat
 * holds the scope for it, so the story a test FOLDS gives the seat `holds:write` as well (it
 * raises a hold); a real ledger always wrote the scopes a seat really had. `asPinned` puts
 * the first scopes back: hashing does not fold, so the vectors and the pinned heads stand.
 */
export const PINNED_SEAT_SCOPES = ['items:write', 'rulings:write'];
export const asPinned = (recs: EventRecord[]): EventRecord[] =>
  recs.map((r) => (r.type === 'seat.created' ? { ...r, payload: { ...r.payload, scopes: [...PINNED_SEAT_SCOPES] } } : r));

export function story(): EventRecord[] {
  return [
    {
      person_id: PERSON, type: 'seat.created', actor_kind: 'plane', actor_id: 'plane:exchange',
      at: '2026-12-01T09:00:00.000001Z', idempotency_key: idem.seatCreated('jti-0001'),
      payload: { seatId: SEAT, scopes: ['items:write', 'rulings:write', 'holds:write'], expiresAt: '2027-03-01T09:00:00Z' },
      content_hash: null,
    },
    {
      person_id: PERSON, type: 'type.created', actor_kind: 'plane', actor_id: 'plane:items',
      at: '2026-12-01T09:01:00.5Z', idempotency_key: 'type:linkedin.invite.ignore',
      payload: { decisionType: 'linkedin.invite.ignore', state: 'shadow' },
      content_hash: null,
    },
    {
      person_id: PERSON, type: 'item.observed', actor_kind: 'seat', actor_id: SEAT,
      at: '2026-12-01T09:01:00.5Z', idempotency_key: idem.item('linkedin', REF_KEY),
      payload: {
        itemId: ITEM, channel: 'linkedin', kind: 'invite', contentHash: CONTENT_1,
        receivedAt: '2026-12-01T08:55:00Z', firstOfKind: false, personWritten: false,
        triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH,
      },
      content_hash: CIPHER_ITEM,
    },
    {
      person_id: PERSON, type: 'ruling.recorded', actor_kind: 'seat', actor_id: SEAT,
      at: '2026-12-01T09:01:02Z', idempotency_key: idem.ruling(ITEM, 1, CONTENT_1, TUPLE_HASH),
      payload: {
        rulingId: RULING, itemId: ITEM, observation: 1, decisionType: 'linkedin.invite.ignore', answer: 'settle',
        basisKind: 'quote', confidence: 0.92, contentHash: CONTENT_1, tupleHash: TUPLE_HASH,
        edgeChecks: [], hasDraft: false, seatId: SEAT,
      },
      content_hash: CIPHER_RULING,
    },
    {
      person_id: PERSON, type: 'verdict.issued', actor_kind: 'plane', actor_id: 'plane:verdicts',
      at: '2026-12-01T09:01:02Z', idempotency_key: idem.verdict(RULING),
      payload: { rulingId: RULING, verdict: 'card', reason: 'shadow', showsRuling: false },
      content_hash: null,
    },
    {
      person_id: PERSON, type: 'hold.raised', actor_kind: 'seat', actor_id: SEAT,
      // T2's key, kept as written then: `hold:<itemId>` reads as the item's first hold (T3, D5).
      at: '2026-12-02T09:00:00Z', idempotency_key: `hold:${ITEM}`,
      payload: { holdId: HOLD, itemId: ITEM, reason: 'instruction', raisedBy: SEAT },
      content_hash: CIPHER_HOLD,
    },
  ];
}

// T3: a card for the held item, the release, a blind answer that misses, its re-read, the
// confirmed miss, done, and a second hold on the same item under its own key.
export const CARD = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
export const HOLD_2 = '8b9c0d1e-2f3a-4b4c-8d5e-6f7a8b9c0d1e';
export const CIPHER_HOLD_2 = h('event_content row for the second hold.raised');
export const ACT: Extract<Act, { type: 'hold.release' }> = {
  type: 'hold.release', ids: { holdId: HOLD, itemId: ITEM }, person: PERSON,
  nonce: h('act nonce 1'), expiresAt: '2026-12-02T09:15:00Z',
};
export const ACT_HASH = actHash(ACT);
export const ASSERTION_HASH = h('the passkey assertion for ACT');

/** The T2 story, then T3's card, release, check and re-hold events. The chain vectors are made from this. */
export function t3Story(): EventRecord[] {
  const base = { person_id: PERSON, content_hash: null } as const;
  const ids = { cardId: CARD, itemId: ITEM };
  return [
    ...story(),
    { ...base, type: 'card.opened', actor_kind: 'plane', actor_id: 'plane:cards', at: '2026-12-02T09:00:00Z',
      idempotency_key: idem.cardOpened(ITEM, 1),
      payload: { ...ids, n: 1, kind: 'invite', rulingId: RULING, held: true, holdId: HOLD, dueAt: '2026-12-16T09:00:00Z' } },
    { ...base, type: 'hold.released', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:10:00Z',
      idempotency_key: idem.holdReleased(HOLD),
      payload: { holdId: HOLD, itemId: ITEM, actHash: ACT_HASH, assertionHash: ASSERTION_HASH } },
    { ...base, type: 'card.updated', actor_kind: 'plane', actor_id: 'plane:cards', at: '2026-12-02T09:10:00Z',
      idempotency_key: idem.cardUpdated(CARD, 1),
      payload: { ...ids, rulingId: RULING, held: false, holdId: null, reason: 'released' } },
    { ...base, type: 'check.answered', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:11:00.25Z',
      idempotency_key: idem.checkAnswered(RULING),
      payload: { ...ids, rulingId: RULING, answer: 'accept', answerAction: 'accept', outcome: 'mismatch' } },
    { ...base, type: 'check.reread', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:12:00Z',
      idempotency_key: idem.checkReread(RULING), payload: { ...ids, rulingId: RULING, pick: 'one-off' } },
    { ...base, type: 'miss.confirmed', actor_kind: 'plane', actor_id: 'plane:checks', at: '2026-12-02T09:12:00Z',
      idempotency_key: idem.missConfirmed(RULING), payload: { ...ids, rulingId: RULING, decisionType: 'linkedin.invite.ignore' } },
    { ...base, type: 'card.acted', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:13:00Z',
      idempotency_key: idem.cardActed(CARD),
      payload: { ...ids, rulingId: RULING, action: 'accept', answerAction: 'accept', proposed: false } },
    { ...base, type: 'hold.raised', actor_kind: 'seat', actor_id: SEAT, at: '2026-12-03T09:00:00Z',
      idempotency_key: idem.hold(ITEM, 2),
      payload: { holdId: HOLD_2, itemId: ITEM, reason: 'trigger', raisedBy: SEAT }, content_hash: CIPHER_HOLD_2 },
  ];
}
