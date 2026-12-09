import { describe, expect, it } from 'vitest';
import { itemPatternKey, patternKey } from '../src/adapt.ts';
import { canonicalize } from '../src/canonical.ts';
import { foldAll } from '../src/folds/index.ts';
import { idem } from '../src/idempotency.ts';
import { lintVocabulary } from '../src/payload-lint.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { ADAPT_KINDS, ItemDigest, PATTERN_MUTUALS, PatternFields } from '../src/wire.ts';
import { story } from './fixtures.ts';
import { at, chain, contentOf, ev, head, itemOf } from './p5-fixtures.ts';

/**
 * T4 P5 piece F, core's part: the optional `patternFields` on the item digest and on
 * `item.observed`, the item row that carries it, and `itemPatternKey`. Every guard here was
 * broken on purpose in the source and its test seen to fail (the PR lists them).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const digest = {
  channel: 'linkedin', kind: 'invite', manifestHash: 'a'.repeat(64), externalRef: 'urn:li:invitation:1',
  deepLink: 'https://www.linkedin.com/mynetwork/invitation-manager/', contentHash: 'b'.repeat(64), party: {},
  receivedAt: '2026-12-01T08:55:00Z', triggerHits: [], firstOfKind: false, personWritten: false, spans: [],
};

describe('the digest: `patternFields` is one optional key from two values', () => {
  it('absent, the digest parses to exactly what it was; present, only `mutuals: yes | no` passes', () => {
    expect(PATTERN_MUTUALS).toEqual(['yes', 'no']);
    const plain = ItemDigest.parse(digest);
    expect(Object.keys(plain)).not.toContain('patternFields');
    expect(canonicalize(plain)).toBe(canonicalize(digest));
    for (const v of [{ mutuals: 'yes' }, { mutuals: 'no' }, {}]) expect(ItemDigest.parse({ ...digest, patternFields: v }).patternFields).toEqual(v);
  });

  it('GUARD: another key, another value, text, a count or a non-object is refused (the object is strict)', () => {
    for (const v of [{ mutuals: 'maybe' }, { mutuals: 'Robin Sample and 2 other mutual connections' }, { mutuals: 3 }, { mutuals: true }, { mutuals: null },
      { pitch: 'yes' }, { mutuals: 'yes', pitch: 'no' }, 'yes', null, ['yes'], 1]) {
      expect(ItemDigest.safeParse({ ...digest, patternFields: v }).success, JSON.stringify(v)).toBe(false);
      expect(PatternFields.safeParse(v).success, JSON.stringify(v)).toBe(false);
    }
  });
});

describe('`item.observed.patternFields`: optional, never empty, a closed enum', () => {
  const item = story().find((r) => r.type === 'item.observed')!;
  const withFacts = (v: unknown): EventRecord => ({ ...item, payload: { ...item.payload, patternFields: v } });

  it('GUARD: an item without it keeps its bytes; `{ mutuals }` is accepted; an empty object, null, text and another key are refused', () => {
    expect(Object.keys(validateEvent(item).payload)).not.toContain('patternFields');
    expect(canonicalize(validateEvent(item).payload)).toBe(canonicalize(item.payload));
    for (const m of PATTERN_MUTUALS) expect(validateEvent(withFacts({ mutuals: m })).payload['patternFields']).toEqual({ mutuals: m });
    for (const v of [{}, null, false, 'yes', { mutuals: 'maybe' }, { mutuals: 'has 3 mutual connections' }, { mutuals: 'yes', pitch: 'no' }, { pitch: 'yes' }]) {
      expect(() => validateEvent(withFacts(v)), JSON.stringify(v)).toThrow(/BAD_PAYLOAD/);
    }
  });

  it('the payload lint still passes for every payload: the new field can hold no free text', () => {
    expect(lintVocabulary()).toEqual([]);
  });

  it('GUARD: the item row carries the facts only when the LATEST observation did', () => {
    /** The fixture's item without the two optional facts (it carries both since 12/5). */
    const bare = (r: EventRecord): EventRecord => { const { manifestListed: _l, patternFields: _f, ...pl } = r.payload; return { ...r, payload: pl }; };
    const facts = (r: EventRecord, mutuals: string): EventRecord => ({ ...r, payload: { ...r.payload, patternFields: { mutuals } } });
    const plain = fold([...head(), bare(ev.item(1, 'invite'))]);
    expect(Object.keys(plain.items[itemOf(1)]!)).not.toContain('patternFields');
    expect(fold([...head(), facts(ev.item(1, 'invite'), 'yes')]).items[itemOf(1)]!.patternFields).toEqual({ mutuals: 'yes' });
    const changed: EventRecord = { ...ev.item(1, 'invite', at(5)), idempotency_key: idem.itemChanged(itemOf(1), 2), payload: { ...bare(ev.item(1, 'invite', at(5))).payload, contentHash: contentOf(901) } };
    // Observed again without the fact: it goes. Observed again with another value: the new one.
    const gone = fold([...head(), facts(ev.item(1, 'invite'), 'yes'), changed]);
    expect(Object.keys(gone.items[itemOf(1)]!)).not.toContain('patternFields');
    expect(gone.items[itemOf(1)]!.observations).toBe(2);
    expect(fold([...head(), facts(ev.item(1, 'invite'), 'yes'), facts(changed, 'no')]).items[itemOf(1)]!.patternFields).toEqual({ mutuals: 'no' });
  });
});

describe('`itemPatternKey`: the key from the item\'s own row, for the ledger and the verifier alike', () => {
  const invite = (personWritten: boolean, mutuals?: 'yes' | 'no') => ({ kind: 'invite', personWritten, ...(mutuals ? { patternFields: { mutuals } } : {}) });

  it('an invite: the action, `n1` exactly when personWritten, `m1` exactly when mutuals is yes', () => {
    expect(itemPatternKey(invite(false, 'yes'), 'ignore')).toBe('ignore-n0-m1');
    expect(itemPatternKey(invite(true, 'yes'), 'ignore')).toBe('ignore-n1-m1');
    expect(itemPatternKey(invite(false, 'no'), 'accept')).toBe('accept-n0-m0');
    expect(itemPatternKey(invite(true, 'no'), 'accept')).toBe('accept-n1-m0');
    for (const [note, m] of [[false, 'yes'], [true, 'no']] as const) {
      expect(itemPatternKey(invite(note, m), 'ignore')).toBe(patternKey('invite', 'ignore', { note, mutuals: m === 'yes' }));
    }
  });

  it('GUARD: an invite with no `mutuals` fact has NO key: a missing or malformed fact is never read as "no"', () => {
    expect(itemPatternKey(invite(false), 'ignore')).toBeNull();
    for (const v of [{}, { mutuals: 'maybe' }, { mutuals: true }, { mutuals: null }, null]) {
      expect(itemPatternKey({ kind: 'invite', personWritten: false, patternFields: v as never }, 'ignore'), JSON.stringify(v)).toBeNull();
    }
  });

  it('a follower: the action alone, whatever facts the row carries; every other kind: null', () => {
    expect(itemPatternKey({ kind: 'follower', personWritten: false }, 'skip')).toBe('skip');
    expect(itemPatternKey({ kind: 'follower', personWritten: true, patternFields: { mutuals: 'yes' } }, 'skip')).toBe('skip');
    expect([...ADAPT_KINDS]).toEqual(['invite', 'follower']);
    for (const kind of ['dm', 'comment', 'message', 'mention']) {
      expect(itemPatternKey({ kind, personWritten: false, patternFields: { mutuals: 'yes' } }, 'reply'), kind).toBeNull();
    }
  });
});
