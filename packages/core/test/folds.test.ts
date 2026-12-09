import { describe, expect, it } from 'vitest';
import { canonicalize } from '../src/canonical.ts';
import { genesisHash, link } from '../src/chain.ts';
import { applyEvent, emptyState, foldAll, FoldError } from '../src/folds/index.ts';
import { rulingId } from '../src/ids.ts';
import { idem } from '../src/idempotency.ts';
import type { ChainedEvent, EventRecord } from '../src/record.ts';
import { CIPHER_ITEM, CIPHER_RULING, CONTENT_1, CONTENT_2, ITEM, PERSON, RULING, SEAT, TUPLE_HASH, story } from './fixtures.ts';

function chain(recs: EventRecord[]): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return recs.map((r, i) => {
    const ev = link(prev, r, i + 1);
    prev = ev.hash;
    return ev;
  });
}

const SEAT_2 = '2a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const RULING_2 = rulingId(ITEM, 2, CONTENT_2, TUPLE_HASH);

/** The story, then: the item changes under the same key, the old ruling is voided, a new one is made (F7); then a second seat sees it. */
function changedStory(): EventRecord[] {
  const s = story();
  const observed = s[2]!;
  const recorded = s[3]!;
  return [
    ...s,
    // 12/4 (V3, V11): every event is dated at or after the one before it, and the second seat is one the log created.
    { ...s[0]!, at: '2026-12-02T09:30:00Z', idempotency_key: idem.seatCreated('jti-0002'), payload: { ...s[0]!.payload, seatId: SEAT_2 } },
    { ...observed, at: '2026-12-02T10:00:00Z', idempotency_key: idem.itemChanged(ITEM, 2),
      payload: { ...observed.payload, contentHash: CONTENT_2, receivedAt: '2026-12-02T09:59:00Z' } },
    { person_id: PERSON, type: 'ruling.voided', actor_kind: 'plane', actor_id: 'plane:rulings', at: '2026-12-02T10:00:00Z',
      idempotency_key: idem.rulingVoided(RULING), payload: { rulingId: RULING, reason: 'content-changed', replacedContentHash: CONTENT_2 }, content_hash: null },
    { ...recorded, at: '2026-12-02T10:00:05Z', idempotency_key: idem.ruling(ITEM, 2, CONTENT_2, TUPLE_HASH),
      payload: { ...recorded.payload, rulingId: RULING_2, observation: 2, contentHash: CONTENT_2 }, content_hash: CIPHER_RULING },
    { person_id: PERSON, type: 'item.duplicate', actor_kind: 'seat', actor_id: SEAT_2, at: '2026-12-02T10:05:00Z',
      idempotency_key: idem.itemDuplicate(SEAT_2 as never, ITEM, 2),
      payload: { itemId: ITEM, seatId: SEAT_2, contentHash: CONTENT_2 }, content_hash: null },
  ];
}

describe('folds', () => {
  it('fold the T1 story into one row per fold', () => {
    const s = foldAll(chain(story()));
    expect(Object.keys(s.seats)).toEqual([SEAT]);
    expect(s.seats[SEAT]).toMatchObject({ revoked: false, scopes: ['holds:write', 'items:write', 'rulings:write'], lastSeq: 1 });
    expect(s.decisionTypes['linkedin.invite.ignore']).toMatchObject({ state: 'shadow', createdSeq: 2 });
    expect(s.items[ITEM]).toMatchObject({ contentHash: CONTENT_1, observations: 1, duplicates: 0, firstSeq: 3, lastSeq: 3 });
    expect(s.rulings[RULING]).toMatchObject({ answer: 'settle', basisKind: 'quote', voided: false, recordedSeq: 4 });
    expect(s.verdicts[RULING]).toEqual({ rulingId: RULING, verdict: 'card', reason: 'shadow', showsRuling: false, lastSeq: 5 });
  });

  it('are deterministic: the same events give byte-identical state', () => {
    const evs = chain(changedStory());
    expect(canonicalize(foldAll(evs))).toBe(canonicalize(foldAll(structuredClone(evs))));
  });

  it('never mutate the state they are given', () => {
    const evs = chain(story());
    const before = foldAll(evs.slice(0, 4));
    const snapshot = canonicalize(before);
    applyEvent(before, evs[4]!);
    expect(canonicalize(before)).toBe(snapshot);
  });

  it('a changed item keeps one row, the old ruling is voided and the new one stands (F7)', () => {
    const s = foldAll(chain(changedStory()));
    expect(Object.keys(s.items)).toEqual([ITEM]);
    expect(s.items[ITEM]).toMatchObject({ contentHash: CONTENT_2, observations: 2, duplicates: 1 });
    expect(s.rulings[RULING]!.voided).toBe(true);
    expect(s.rulings[RULING_2]).toMatchObject({ voided: false, contentHash: CONTENT_2 });
  });

  it('refuse a ruling on stale content', () => {
    const recs = changedStory().slice(0, story().length + 2); // the story, the second seat, then the changed observation
    const recorded = story()[3]!;
    // A new tuple, so a new ruling id: the only thing wrong with it is the old content hash.
    const otherTuple = CONTENT_2;
    const stale = { ...recorded, idempotency_key: 'ruling:stale', at: '2026-12-02T10:01:00Z',
      payload: { ...recorded.payload, observation: 2, rulingId: rulingId(ITEM, 2, CONTENT_1, otherTuple), tupleHash: otherTuple } };
    expect(() => foldAll(chain([...recs, stale]))).toThrow(/stale content/);
  });

  it('refuse a ruling whose id is not derived from what it rules, or that names the wrong observation', () => {
    const s = story();
    const recorded = s[3]!;
    const forged = { ...recorded, payload: { ...recorded.payload, rulingId: CONTENT_2 } };
    expect(() => foldAll(chain([...s.slice(0, 3), forged]))).toThrow(/not derived/);
    const wrongObs = { ...recorded, payload: { ...recorded.payload, observation: 2, rulingId: rulingId(ITEM, 2, CONTENT_1, TUPLE_HASH) } };
    expect(() => foldAll(chain([...s.slice(0, 3), wrongObs]))).toThrow(/observation 2/);
  });

  it('record which seat first observed the item', () => {
    expect(foldAll(chain(changedStory())).items[ITEM]!.firstSeatId).toBe(SEAT);
  });

  it('refuse a re-observation with unchanged content (that is a duplicate, not a change)', () => {
    const s = story();
    expect(() => foldAll(chain([...s, { ...s[2]!, at: s.at(-1)!.at, idempotency_key: 'x:again' }]))).toThrow(/unchanged content/);
  });

  it('refuse references to rows that do not exist', () => {
    const s = story();
    expect(() => foldAll(chain([s[0]!, s[1]!, s[3]!]))).toThrow(/unknown item/);
    expect(() => foldAll(chain([s[0]!, s[2]!]))).not.toThrow();
    expect(() => foldAll(chain([s[0]!, s[4]!]))).toThrow(/unknown ruling/);
  });

  it('refuse a reserved event type', () => {
    const ev = chain(story())[0]!;
    expect(() => applyEvent(emptyState(), { ...ev, type: 'miss.reported', actor_kind: 'person' })).toThrow(/RESERVED_EVENT_TYPE/);
  });

  it('carry the content hash of the item, not its text', () => {
    expect(canonicalize(foldAll(chain(story())))).not.toContain(CIPHER_ITEM);
  });
});
