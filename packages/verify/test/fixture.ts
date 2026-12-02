import { createHash } from 'node:crypto';
import {
  foldAll, genesisHash, idem, link, rulingId, tupleHash,
  type ChainedEvent, type EventRecord, type Hex256, type ItemId,
} from '@bantuo/core';

/** A small, valid export built from core alone: a seat, a type, two items, two rulings, two verdicts, one change. */
export const PERSON = '3d6f1a2b-4c5d-4e6f-8a7b-9c0d1e2f3a4b';
const SEAT = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const ITEM_1 = '0b1c2d3e-4f5a-4b6c-8d7e-8f9a0b1c2d3e' as ItemId;
const ITEM_2 = '1c2d3e4f-5a6b-4c7d-8e8f-9a0b1c2d3e4f' as ItemId;
const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const MANIFEST_HASH = h('manifest linkedin 0.1.0');
const TH = tupleHash({ rules: [], model: 'claude-sonnet-5-5', promptHash: h('prompt'), extractorVersion: '0.1.0', harness: 'claude-code' });

function at(i: number) {
  return new Date(Date.UTC(2026, 11, 1, 9, 0, i)).toISOString();
}

export function records(): EventRecord[] {
  const r1 = rulingId(ITEM_1, 1, h('c1'), TH);
  const r2 = rulingId(ITEM_2, 1, h('c2'), TH);
  const item = (itemId: ItemId, c: string, key: string) => ({
    person_id: PERSON, type: 'item.observed', actor_kind: 'seat' as const, actor_id: SEAT, at: '', idempotency_key: key,
    payload: { itemId, channel: 'linkedin', kind: 'invite', contentHash: h(c), receivedAt: '2026-12-01T08:00:00.000Z',
      firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH },
    content_hash: h(`cipher ${c}`),
  });
  const ruling = (itemId: ItemId, c: string, rid: Hex256) => ({
    person_id: PERSON, type: 'ruling.recorded', actor_kind: 'seat' as const, actor_id: SEAT, at: '',
    idempotency_key: idem.ruling(itemId, 1, h(c), TH),
    payload: { rulingId: rid, itemId, observation: 1, decisionType: 'linkedin.invite.ignore', answer: 'settle', basisKind: 'quote',
      confidence: 0.9, contentHash: h(c), tupleHash: TH, edgeChecks: [], hasDraft: false, seatId: SEAT },
    content_hash: h(`cipher ruling ${c}`),
  });
  const verdict = (rid: Hex256) => ({
    person_id: PERSON, type: 'verdict.issued', actor_kind: 'plane' as const, actor_id: 'plane:verdicts', at: '',
    idempotency_key: idem.verdict(rid as never), payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: false }, content_hash: null,
  });
  const list: EventRecord[] = [
    { person_id: PERSON, type: 'seat.created', actor_kind: 'plane', actor_id: 'plane:exchange', at: '', idempotency_key: 'seat:jti-1',
      payload: { seatId: SEAT, scopes: ['items:write', 'rulings:write'], expiresAt: '2027-03-01T09:00:00.000Z' }, content_hash: null },
    item(ITEM_1, 'c1', idem.item('linkedin', h('ref1'))),
    item(ITEM_2, 'c2', idem.item('linkedin', h('ref2'))),
    { person_id: PERSON, type: 'type.created', actor_kind: 'plane', actor_id: 'plane:rulings', at: '', idempotency_key: 'type:linkedin.invite.ignore',
      payload: { decisionType: 'linkedin.invite.ignore', state: 'shadow' }, content_hash: null },
    ruling(ITEM_1, 'c1', r1), verdict(r1),
    ruling(ITEM_2, 'c2', r2), verdict(r2),
    { ...item(ITEM_1, 'c1b', idem.itemChanged(ITEM_1, 2)), payload: { ...item(ITEM_1, 'c1b', '').payload, receivedAt: '2026-12-01T10:00:00.000Z' } },
    { person_id: PERSON, type: 'ruling.voided', actor_kind: 'plane', actor_id: 'plane:items', at: '', idempotency_key: idem.rulingVoided(r1 as never),
      payload: { rulingId: r1, reason: 'content-changed', replacedContentHash: h('c1b') }, content_hash: null },
  ];
  return list.map((r, i) => ({ ...r, at: at(i) }));
}

/** The same story, then a seat holds the first item (T2). */
export function recordsWithHold(): EventRecord[] {
  const recs = records();
  const last = recs.at(-1)!;
  return [...recs, {
    person_id: PERSON, type: 'hold.raised', actor_kind: 'seat', actor_id: SEAT, at: '2026-12-02T09:00:00.000Z',
    idempotency_key: idem.hold(ITEM_1),
    payload: { holdId: '6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d', itemId: ITEM_1, reason: 'instruction', raisedBy: SEAT },
    content_hash: h(`cipher hold after ${last.idempotency_key}`),
  }];
}

export function chained(recs = records()): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return recs.map((r, i) => {
    const ev = link(prev, r, 100 + i * 3); // seq is global: gaps from other people's events
    prev = ev.hash;
    return ev;
  });
}

export function exportFile(events = chained()) {
  return {
    format: 'bantuo-export', formatVersion: 1, vocabularyVersion: 1, chainVersion: 1,
    personId: PERSON, genesis: genesisHash(PERSON), exportedAt: '2026-12-02T00:00:00.000Z',
    events, folds: foldAll(events),
  };
}
