import { createHash } from 'node:crypto';
import type { EventRecord } from '../src/record.ts';
import type { Hex256 } from '../src/hash.ts';
import { rulingId, type ItemId } from '../src/ids.ts';
import { manifestHash, tupleHash, type PackManifest, type Tuple } from '../src/wire.ts';
import { idem } from '../src/idempotency.ts';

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

export function story(): EventRecord[] {
  return [
    {
      person_id: PERSON, type: 'seat.created', actor_kind: 'plane', actor_id: 'plane:exchange',
      at: '2026-12-01T09:00:00.000001Z', idempotency_key: idem.seatCreated('jti-0001'),
      payload: { seatId: SEAT, scopes: ['items:write', 'rulings:write'], expiresAt: '2027-03-01T09:00:00Z' },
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
      at: '2026-12-02T09:00:00Z', idempotency_key: idem.hold(ITEM),
      payload: { holdId: HOLD, itemId: ITEM, reason: 'instruction', raisedBy: SEAT },
      content_hash: CIPHER_HOLD,
    },
  ];
}
