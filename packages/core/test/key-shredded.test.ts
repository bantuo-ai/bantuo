import { describe, expect, it } from 'vitest';
import { Act, actHash } from '../src/act.ts';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { foldAll } from '../src/folds/index.ts';
import { idem } from '../src/idempotency.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { PERSON, SEAT } from './fixtures.ts';
import { at, chain, ev, head } from './p5-fixtures.ts';

/**
 * Vocabulary version 9 (per-party keys P4): `key.shredded`, one third party's key destroyed. It names the key's random id
 * and the act it was approved with; never an item, a card, a count or anything of the party.
 */
const KEY = '7c1f0a52-3b7e-4d0c-9a55-0f2f6f1b2c3d';
const H = 'a'.repeat(64);
const shred = (over: Partial<EventRecord> = {}, payload: Record<string, unknown> = {}): EventRecord => ({
  person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null, type: 'key.shredded', at: at(90),
  idempotency_key: idem.keyShredded(KEY), payload: { keyId: KEY, what: 'party', actHash: H, assertionHash: H, ...payload }, ...over,
} as EventRecord);
const again = (): EventRecord => shred({ actor_kind: 'plane', actor_id: 'plane:erase' }, { actHash: null, assertionHash: null });
const restored = (): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: at(80), idempotency_key: idem.logRestored(1), payload: { n: 1 } } as EventRecord);
const fold = (r: readonly EventRecord[]) => foldAll(chain(r));

describe('key.shredded (vocabulary 9)', () => {
  it('GUARD: the person or the ledger, never a seat; no content; ids and hashes only: no item, no count, no name', () => {
    expect(EVENTS['key.shredded']).toMatchObject({ group: 'identity', actors: ['person', 'plane'], content: 'none' });
    expect(lintPayloadSchema(EVENTS['key.shredded'].payload!)).toEqual([]);
    expect(() => validateEvent(shred())).not.toThrow();
    expect(() => validateEvent(shred({ actor_kind: 'seat', actor_id: SEAT }))).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    for (const extra of [{ itemId: KEY }, { itemIds: [KEY] }, { items: 3 }, { name: 'Ada' }, { party: 'x' }]) expect(() => validateEvent(shred({}, extra)), JSON.stringify(extra)).toThrow();
    expect(() => validateEvent(shred({}, { what: 'person' }))).toThrow();
    expect(() => validateEvent(shred({}, { assertionHash: null }))).toThrow();
    expect(() => validateEvent(shred({ content_hash: H as never }))).toThrow();
  });

  it('a log that holds one states version 9; any other keeps its version', () => {
    expect(vocabularyVersionOf(['card.closed', 'key.shredded', 'draft.edited'])).toBe(9);
    expect(vocabularyVersionOf(['card.closed', 'draft.edited'])).toBe(8);
    expect(vocabularyVersionOf(['draft.edited', 'card.closed'])).toBe(8);
  });

  it('it changes no row: the folds after it are the folds before it', () => {
    const before = [...head(), ev.item(1, 'dm')];
    expect(fold([...before, shred()])).toEqual(fold(before));
  });

  it('GUARD: its key names the key destroyed', () => {
    expect(() => fold([...head(), shred({ idempotency_key: idem.keyShredded(PERSON) })])).toThrow(/does not name its key/);
  });

  it('GUARD: the person\'s erase carries its act; the ledger\'s own never does, and stands only in a restored log', () => {
    expect(() => fold([...head(), shred({}, { actHash: null, assertionHash: null })])).toThrow(/carries the act/);
    expect(() => fold([...head(), again()])).toThrow(/only after a log\.restored/);
    expect(() => fold([...head(), restored(), again()])).not.toThrow();
    expect(() => fold([...head(), restored(), shred({ actor_kind: 'plane', actor_id: 'plane:erase' })])).toThrow(/carries no act/);
  });
});

describe('the act party.erase', () => {
  const act = (ids: unknown) => ({ type: 'party.erase', ids, person: PERSON, nonce: H, expiresAt: at(91) });
  it('GUARD: names the key and how many items were shown, nothing of the party; another count is another act', () => {
    expect(Act.safeParse(act({ keyId: KEY, items: 3 })).success).toBe(true);
    expect(Act.safeParse(act({ keyId: KEY })).success).toBe(false);
    expect(Act.safeParse(act({ keyId: KEY, items: 3, name: 'Ada' })).success).toBe(false);
    expect(actHash(Act.parse(act({ keyId: KEY, items: 3 })))).not.toBe(actHash(Act.parse(act({ keyId: KEY, items: 4 }))));
  });
});
