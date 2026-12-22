/**
 * The one canonical identity of an item's party, as the input to its future `party_ref` (party-keys plan P1, 12/20;
 * the party-keys design, "Identity"). Shared by the edge and the plane so
 * both name a party the same way; nothing writes a `party_ref` yet (that is P3).
 *
 * ONE stable kind per channel, never a handle or a display name (handles are renamed and reused; names collide). The
 * result is KIND-tagged, so two kinds can never collide:
 *   - x:        `x:id:<digits>`, the numeric author id X gives the post (`party.authorId`), never the @handle;
 *   - linkedin: `linkedin:member:<id>` for a member id (`ACoAA` and 34 more characters, the full shape; its case KEPT,
 *               decoded, NFC), else `linkedin:vanity:<id>` for a vanity id (decoded, NFC, lower-cased: the form of the
 *               packs' `partyProfileId`, which stays the edge's matching key and is not changed). A member id and a
 *               vanity id of one profile are two identities (never merged; the design's dry run shows both);
 *   - email:    `email:addr:<address>`, NFC, trimmed, lower-cased, the domain in ASCII (an IDN as punycode), with NO
 *               folding of Gmail dots or `+` tags (they can be other mailboxes).
 * Anything else, or a malformed key: null (the party has no hard identity; it is never guessed).
 *
 * The keys it reads are personal data wherever they are: `party.authorId` is sent to the plane and kept there sealed in
 * the item's content, like the handle and the name, and the edge's local settled log holds the party in plaintext, as it
 * does the handle and name. The result here is only ever an INPUT to a keyed hash, never stored or sent as is.
 */
import { domainToASCII } from 'node:url';
import type { Channel } from './ids.ts';

/** X's numeric id of a user: digits only, no leading zero, at most 20 digits (a 64-bit integer). */
export const X_USER_ID = /^[1-9][0-9]{0,19}$/;
/** A LinkedIn member id in full: `ACoAA` and 34 characters (39 in all, as every saved pane shows them). Case-sensitive. */
export const LI_MEMBER_ID = /^ACoAA[A-Za-z0-9_-]{34}$/;
/** LinkedIn's public (vanity) profile id once decoded: letters, digits, `-` and `_`, 3 to 100 characters (as the packs' PROFILE_ID). */
const LI_VANITY_ID = /^[\p{L}\p{N}_-]{3,100}$/u;
/** A profile link: the host optional (`www.` optional, any case), an optional locale segment, an optional query. */
const LI_PROFILE_LINK = /^(?:https:\/\/(?:www\.)?linkedin\.com)?\/in\/([A-Za-z0-9_%-]{1,100})(?:\/[a-z]{2}(?:[-_][A-Za-z]{2})?)?\/?(?:\?[^\s#]{0,2000})?$/;
/** An address as the edge's `partyDigest` takes it: one `@`, no space or angle bracket, at most 320 in all. */
const EMAIL = /^[^\s<>@]+@[^\s<>@]+$/;

export interface PartyIdentityKeys { readonly authorId?: string | undefined; readonly profileUrl?: string | undefined; readonly address?: string | undefined }

/** A LinkedIn profile link's identity (`member:<id>` or `vanity:<id>`), or null. */
export function linkedinIdentityOf(href: string | undefined): string | null {
  if (typeof href !== 'string' || href.length > 2400) return null;
  // Only the scheme and host are case-insensitive; the path (a member id's case) is kept.
  const hostFolded = href.replace(/^https:\/\/(www\.)?linkedin\.com(?=\/)/i, (m) => m.toLowerCase());
  const m = LI_PROFILE_LINK.exec(hostFolded);
  if (!m) return null;
  let id: string;
  try { id = decodeURIComponent(m[1]!); } catch { return null; }
  id = id.normalize('NFC');
  if (LI_MEMBER_ID.test(id)) return `member:${id}`;
  const v = id.toLowerCase();
  return LI_VANITY_ID.test(v) ? `vanity:${v}` : null;
}

/** An address in the one form: NFC, trimmed, lower-cased, the domain in ASCII; null when it is not one. */
export function canonicalAddress(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.normalize('NFC').trim().toLowerCase();
  if (a.length > 320 || !EMAIL.test(a)) return null;
  const at = a.lastIndexOf('@');
  const domain = domainToASCII(a.slice(at + 1));
  return domain === '' ? null : `${a.slice(0, at)}@${domain}`;
}

/** The canonical identity input of a party on a channel (`<channel>:<kind>:<value>`), or null when it has none. */
export function partyIdentityInput(channel: Channel, party: PartyIdentityKeys | undefined): string | null {
  if (!party) return null;
  if (channel === 'x') return typeof party.authorId === 'string' && X_USER_ID.test(party.authorId) ? `x:id:${party.authorId}` : null;
  if (channel === 'linkedin') { const id = linkedinIdentityOf(party.profileUrl); return id === null ? null : `linkedin:${id}`; }
  if (channel === 'email') { const a = canonicalAddress(party.address); return a === null ? null : `email:addr:${a}`; }
  return null;
}
