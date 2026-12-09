import type { RawItem } from '@bantuo/packs';
import type { Flags } from './store.ts';

/**
 * Step 4, the code checks (roadmap P3.6). Pure functions, run before any model call:
 *   - the do-not-engage list: an item from a listed name or handle carries the trigger hit
 *     `do-not-engage`, which forbids a downgrade (edge check `TRIGGER_HIT`);
 *   - first of a kind (R7): the first item of this kind from this party;
 *   - person-written (R8): another person wrote the text (the pack says which items).
 * LinkedIn's starter rules IN1 to IN5 are drafts and stay off (unit 11).
 */

export const DO_NOT_ENGAGE = 'do-not-engage';

const norm = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().replace(/^@/, '');

export function onDoNotEngage(item: Pick<RawItem, 'party'>, list: readonly string[]): boolean {
  const set = new Set(list.map(norm));
  return [item.party.name, item.party.handle].some((v) => v !== undefined && set.has(norm(v)));
}

/**
 * A page field's key must be a core segment; its value a short word from a fixed set, never
 * text someone wrote. Not every field is a fact of the page: a DM row's `last-speaker` is
 * inferred from its preview's opening words, which the other person writes (F14), and the
 * ruler's prompt says so.
 */
const PAGE_FIELD_KEY = /^[a-z][a-z0-9_-]{0,39}$/;
const PAGE_FIELD_VALUE = /^[a-z0-9_-]{1,32}$/;
export const MAX_PAGE_FIELDS = 8;

/** The pack's page fields that may leave the machine: segment keys, short-word values, at most eight. */
export function pageFields(item: RawItem): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(item.fields ?? {})) {
    if (Object.keys(out).length >= MAX_PAGE_FIELDS) break;
    if (PAGE_FIELD_KEY.test(k) && typeof v === 'string' && PAGE_FIELD_VALUE.test(v)) out[k] = v;
  }
  return out;
}

export function codeChecks(item: RawItem, doNotEngage: readonly string[], seenBefore: boolean): Flags {
  const pf = pageFields(item);
  return {
    triggerHits: onDoNotEngage(item, doNotEngage) ? [DO_NOT_ENGAGE] : [],
    firstOfKind: !seenBefore,
    personWritten: item.personWritten,
    ...(Object.keys(pf).length ? { pageFields: pf } : {}),
  };
}
