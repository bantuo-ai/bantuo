import { describe, expect, it } from 'vitest';
import type { RawItem } from '@bantuo/packs';
import { repairSlots } from '../src/slots.ts';

// 12/11 founder decision: rows that share a name are each kept, by slot. Hand-built items only
// (every name and preview is made up); `unchangedAt` stands in for the store's own test.

const SLOTS = ['dm-list:slot0', 'dm-list-slot:slot1'] as const;
const row = (preview: string, ref: string, slots: readonly string[] | undefined = SLOTS): RawItem => ({
  kind: 'dm', externalRef: ref, body: `Madeup Twin\n\nMar 3\n\n${preview}`, party: { name: 'Madeup Twin' }, deepLink: 'https://www.linkedin.com/messaging/',
  personWritten: true, changeBasis: ['Madeup Twin', preview], ...(slots ? { refSlots: slots } : {}),
});
/** The store as it stood: which preview each slot's item holds. */
const storeOf = (held: Record<string, string>) => (raw: RawItem, ref: string) => held[ref] === raw.changeBasis![1];

describe('repairSlots (12/11): same-name rows keep their refs across a reorder', () => {
  it('GUARD: the row that did not change keeps its slot even when the other moved above it; the changed one takes the free slot', () => {
    // Last sweep: slot 0 held "older A", slot 1 held "B unchanged". Now B's person is unchanged but A's wrote again and
    // A's row moved... below B's in this case, so list order alone would swap them.
    const now = [row('B unchanged', SLOTS[0]), row('A new message', SLOTS[1])];
    const out = repairSlots(now, storeOf({ [SLOTS[0]]: 'older A', [SLOTS[1]]: 'B unchanged' }));
    expect(out.map((i) => [i.changeBasis![1], i.externalRef])).toEqual([['B unchanged', SLOTS[1]], ['A new message', SLOTS[0]]]);
  });

  it('GUARD: every row of the group is kept and the refs stay distinct, whatever the store says', () => {
    for (const held of [{}, { [SLOTS[0]]: 'x', [SLOTS[1]]: 'x' }, { [SLOTS[0]]: 'same', [SLOTS[1]]: 'same' }]) {
      const out = repairSlots([row('same', SLOTS[0]), row('same', SLOTS[1])], storeOf(held));
      expect(out).toHaveLength(2);
      expect(new Set(out.map((i) => i.externalRef)).size).toBe(2);
      expect(out.map((i) => i.externalRef).sort()).toEqual([...SLOTS].sort());
    }
  });

  it('nothing unchanged: list order, as the pack gave it; items without slots are passed through untouched', () => {
    const plain = row('solo', 'dm-list:solo', undefined);
    const out = repairSlots([plain, row('a', SLOTS[0]), row('b', SLOTS[1])], () => false);
    expect(out[0]).toBe(plain);
    expect(out.slice(1).map((i) => i.externalRef)).toEqual([...SLOTS]);
  });

  it('a group that is not well formed (a row missing, a ref not among the slots, a slot twice) is left as the pack gave it', () => {
    const one = [row('a', SLOTS[0])];
    expect(repairSlots(one, () => true)).toEqual(one);
    const stray = [row('a', SLOTS[0]), row('b', 'dm-list:elsewhere')];
    expect(repairSlots(stray, () => true).map((i) => i.externalRef)).toEqual([SLOTS[0], 'dm-list:elsewhere']);
    const twice = [row('a', SLOTS[0], [SLOTS[0], SLOTS[0]]), row('b', SLOTS[0], [SLOTS[0], SLOTS[0]])];
    expect(repairSlots(twice, () => true).map((i) => i.externalRef)).toEqual([SLOTS[0], SLOTS[0]]);
  });
});
