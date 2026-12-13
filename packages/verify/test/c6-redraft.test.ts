import { describe, expect, it } from 'vitest';
import { ENTRY_KINDS, readLog } from '../src/witness.ts';

/**
 * Cutover gap C6 (0.21.0): the verifier's log view keeps a seat's re-drafts by card and request, the key a journal's
 * `redraft` entry is looked up by when the ledger answered "already held" (`replayed`). The end-to-end check 7 run (the
 * real edge, the real ledger, this verifier) is in the plane's `c6-redraft-e2e.test.ts`.
 */
describe('re-drafts in the log view', () => {
  it('GUARD: a seat\'s draft.redrafted is kept by card and request; a person\'s request is not a seat event', () => {
    const card = 'c6c6c6c6-0000-4000-8000-000000000001';
    const seat = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
    const base = { person_id: '6f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d', at: '2026-12-14T10:00:00Z', prev_hash: '0'.repeat(64), content_hash: null };
    const v = readLog([
      { ...base, seq: 1, hash: '1'.repeat(64), type: 'draft.redraft_requested', actor_kind: 'person', actor_id: base.person_id, idempotency_key: `redraft:${card}:1`, payload: { cardId: card, request: 1 } },
      { ...base, seq: 2, hash: '2'.repeat(64), type: 'draft.redrafted', actor_kind: 'seat', actor_id: seat, idempotency_key: `redrafted:${card}:1`, payload: { cardId: card, request: 1, seatId: seat } },
    ] as never);
    expect([...v.redrafts.keys()]).toEqual([`${card}\n1`]);
    expect(v.seatEvents.map((e) => e.type)).toEqual(['draft.redrafted']);
    expect(ENTRY_KINDS).toContain('redraft');
  });
});
