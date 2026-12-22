import type { RawItem } from '@bantuo/packs';
import { profileSlugOf, skipNameKey } from './draft.ts';
import type { Flags } from './store.ts';

/**
 * Step 4, the code checks (roadmap P3.6). Pure functions, run before any model call:
 *   - the do-not-engage list: an item from a listed name or handle carries the trigger hit
 *     `do-not-engage`, which forbids a downgrade (edge check `TRIGGER_HIT`). A profile address is
 *     matched later in the sweep, once a dm's conversation is known (`sweep.ts`, B5);
 *   - first of a kind (R7): the first item of this kind from this party;
 *   - person-written (R8): another person wrote the text (the pack says which items).
 * LinkedIn's starter rules IN1 to IN5 are drafts and stay off (unit 11).
 */

export const DO_NOT_ENGAGE = 'do-not-engage';

const norm = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().replace(/^@/, '');

/** The profile id of a list entry written as a profile address: `https://…/in/<id>/`, `www.linkedin.com/in/<id>`, `/in/<id>` or `in/<id>`. Null for anything else. */
export function dneEntrySlug(entry: string): string | null {
  const e = entry.trim();
  if (!/(?:^|\/)in\/[^/\s]/.test(e)) return null;
  const href = /^https?:\/\//i.test(e) ? e : e.startsWith('/') ? `https://host.invalid${e}` : /^in\//.test(e) ? `https://host.invalid/${e}` : `https://${e}`;
  // `profileSlugOf` reads the path only: a query or a fragment (a shared link often carries one) is no part of the profile.
  return profileSlugOf(href);
}

/** An X (or Twitter) address: `https://x.com/<handle>`, `x.com/<handle>`, `twitter.com/@<handle>/status/…`, any scheme or `www.`/`mobile.`. */
const X_ADDRESS = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com(?:[/?#]|$)/i;
const X_ADDRESS_HANDLE = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})(?:[/?#]|$)/i;
/** First path segments on x.com that are pages, not people. */
const X_NOT_HANDLES = new Set(['i', 'home', 'search', 'explore', 'notifications', 'messages', 'settings', 'intent', 'share', 'hashtag', 'compose', 'login', 'logout', 'signup', 'tos', 'privacy', 'bookmarks', 'lists', 'communities', 'jobs', 'premium', 'account', 'download']);

/**
 * The handle of a list entry written as an X profile address (lower case, no `@`), null for anything else (B8 review,
 * 12/19: such an entry used to match nobody, so a `hold:` written as the link a person copies from X held no one).
 */
export function dneEntryXHandle(entry: string): string | null {
  const m = X_ADDRESS_HANDLE.exec(entry.trim());
  if (!m) return null;
  const h = m[1]!.toLowerCase();
  return X_NOT_HANDLES.has(h) ? null : h;
}

/**
 * A `hold:` entry (founder decision 2026-12-10): the person's items are HELD, not only tagged.
 * Kept inside `doNotEngage` rather than a key of its own because the config refuses unknown keys:
 * an edge built before this reads a `hold:` entry as a name nobody has, and keeps running.
 * Only the exact prefix the import writes counts (lower case, at the very start, no space
 * before the colon): `HOLD: x` or ` hold:x` is an ordinary name entry, never a hold.
 */
export const DNE_HOLD_PREFIX = /^hold:/;
const unprefixed = (entry: string) => entry.replace(DNE_HOLD_PREFIX, '');

/**
 * Latin look-alikes from Cyrillic and Greek (lower case, after case folding), folded on both sides
 * of a NAME comparison only. Folding can only make more names match: a listed person written with
 * a Cyrillic `а` still matches. The cost: a namesake who differs only in such a letter gets no draft.
 */
const LOOKALIKES: Readonly<Record<string, string>> = {
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x',
  'і': 'i', 'ї': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'һ': 'h',
  'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ζ': 'z', 'μ': 'u',
};
const foldLookalikes = (s: string) => s.replace(/[Ͱ-ϿЀ-ԯ]/gu, (c) => LOOKALIKES[c] ?? c);
const nameKey = (s: string) => foldLookalikes(skipNameKey(s));

/** The list in the forms it is matched in: profile ids, display names (as the skip list keys them, look-alikes folded), and names or handles as written. */
interface DneKeys { readonly slugs: ReadonlySet<string>; readonly names: ReadonlySet<string>; readonly plain: ReadonlySet<string> }
function dneKeys(list: readonly string[]): DneKeys {
  const slugs = new Set<string>(); const names = new Set<string>(); const plain = new Set<string>();
  for (const raw of list) {
    const entry = unprefixed(raw);
    const xh = dneEntryXHandle(entry);
    if (xh !== null) { plain.add(xh); slugs.add(xh); continue; }
    const slug = dneEntrySlug(entry);
    if (slug !== null) { slugs.add(slug); continue; }
    const p = norm(entry);
    if (p !== '') plain.add(p);
    // A bare handle (no white space) may be a profile id as written: it is matched against profile addresses too.
    if (p !== '' && !/\s/.test(p)) slugs.add(p);
    const n = nameKey(entry);
    if (n !== '') names.add(n);
  }
  return { slugs, names, plain };
}

/** More of the party than the item's own line: a dm's stored conversation (its participant's name and profile address). */
export interface DneMore { readonly names?: ReadonlyArray<string | null | undefined>; readonly profiles?: ReadonlyArray<string | null | undefined> }

function matches(k: DneKeys, item: Pick<RawItem, 'party'>, more: DneMore): boolean {
  const names = [item.party.name, item.party.handle, item.party.address, ...(more.names ?? [])].filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  if (names.some((v) => k.plain.has(norm(v)) || k.names.has(nameKey(v)) || k.slugs.has(norm(v)))) return true;
  const profiles = [item.party.profileUrl, ...(more.profiles ?? [])];
  return profiles.some((h) => { const s = profileSlugOf(h); return s !== null && k.slugs.has(s); });
}

/**
 * Whether a party is on the do-not-engage list (any entry, `hold:` entries too). An entry may be
 * a display name, a handle (`@id` or `id`) or a profile address (any form `dneEntrySlug` reads, or an X address
 * `dneEntryXHandle` reads).
 * Names are compared whole, as written (case and spacing aside) and as the skip list keys them
 * (a trailing parenthetical such as a pronoun off; Cyrillic and Greek look-alikes folded).
 * Profile ids are compared with the item's `profileUrl` and, for a dm, the stored
 * conversation's profile link. The list's entries are never returned.
 */
export function onDoNotEngage(item: Pick<RawItem, 'party'>, list: readonly string[], more: DneMore = {}): boolean {
  return list.length > 0 && matches(dneKeys(list), item, more);
}

/** Whether a party is on the list by a `hold:` entry: their items are held (no extractor, no ruling, no excerpt, no draft). */
export function onDoNotEngageHold(item: Pick<RawItem, 'party'>, list: readonly string[], more: DneMore = {}): boolean {
  const holds = list.filter((e) => DNE_HOLD_PREFIX.test(e));
  return holds.length > 0 && matches(dneKeys(holds), item, more);
}

/**
 * How many entries can match nothing: an address that is not a profile's own (a sub-page such as
 * `/in/<id>/detail/…`, an app link such as `/mwlite/in/<id>`, a company page) or a member-id link
 * (`/in/ACoAA…`: LinkedIn shows people by their public id, never by it). A count only.
 */
export function dneDeadEntries(list: readonly string[]): number {
  return list.filter((raw) => {
    const e = unprefixed(raw).trim();
    if (dneEntryXHandle(e) !== null) return false;
    if (X_ADDRESS.test(e)) return true;
    const slug = dneEntrySlug(e);
    if (slug !== null) return /^acoa[a-z0-9_-]{20,}$/.test(slug);
    return /linkedin\.|(?:^|\/)in\//i.test(e) || e === '';
  }).length;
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
