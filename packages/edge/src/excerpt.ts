import { CAPS, checkedLink, cleanPartyName, cutCodePoints, X_USER_ID, type ItemDigest } from '@bantuo/core';
import type { RawParty } from '@bantuo/packs';

/**
 * The blind card's excerpt (T3 P4.1; design, "The blind view"): the first characters of an
 * item's body, cut here by code, never by a model, so what the person reads before the
 * ruling is not something the ruler chose.
 *
 * The cap is CAPS.excerpt (280) UTF-16 code units, the unit the plane's schema counts (as
 * for spans). The cut is on a code-point boundary: a character outside the Basic
 * Multilingual Plane (most emoji) is kept whole or dropped whole, never split into a lone
 * surrogate. So an excerpt of astral characters holds fewer than 280 of them.
 *
 * Nothing is trimmed or normalized inside the cut. A body that is empty or only whitespace
 * in those first characters gives no excerpt (the schema needs at least one character, and
 * a blank excerpt says nothing).
 *
 * Never called for a held item: a held item stays a bare digest (the caller checks).
 */
export function cutExcerpt(body: string, cap: number = CAPS.excerpt): string | undefined {
  const out = cutCodePoints(body, cap);
  return out.trim() === '' ? undefined : out;
}

/**
 * The card's party line (T3, 12/3): who an item is from, as the pack's code read it. The
 * name (`cleanPartyName`: no control or format characters, trimmed, cut to CAPS.partyName
 * on a code-point boundary; blank gives none), the handle when
 * it fits, and the profile URL only when it passes the same check as a card's deep link
 * (https, no credentials, exactly one of the pack's declared hosts); otherwise it is left
 * out, never sent unchecked. Content: the plane stores it encrypted, never in a payload.
 *
 * Sent for a held item too: the design's held card leads with the party line (only what
 * code produced: the digest and the party line), and the name is neither the quoted
 * instruction nor the body.
 */
/**
 * `authorId` (X, 12/20) is sent only when the ledger says it takes it (`capabilities.partyAuthorId`): a ledger built before
 * the field refuses the whole post for the unknown key (bodies are strict).
 */
export function partyDigest(p: RawParty, hosts: readonly string[], opts: { authorId?: boolean } = {}): ItemDigest['party'] {
  const name = cleanPartyName(p.name);
  const handle = p.handle !== undefined && p.handle.length <= 128 ? p.handle : undefined;
  const profileUrl = checkedLink(p.profileUrl, hosts, 512);
  // Email (12/20): the sender's address, as the pack read it (lower case, one `@`, no space or angle bracket).
  const address = p.address !== undefined && p.address.length <= 320 && /^[^\s<>@]+@[^\s<>@]+$/.test(p.address) ? p.address : undefined;
  const authorId = opts.authorId === true && p.authorId !== undefined && X_USER_ID.test(p.authorId) ? p.authorId : undefined;
  return {
    ...(name ? { name } : {}),
    ...(handle ? { handle } : {}),
    ...(address ? { address } : {}),
    ...(profileUrl ? { profileUrl } : {}),
    ...(authorId ? { authorId } : {}),
  };
}
