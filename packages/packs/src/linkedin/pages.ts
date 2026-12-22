import { LI_MEMBER_ID } from '@bantuo/core';
import type { CaptureOffer, CaptureOnlyKind, PageSpec, RefMaker, ThreadAnchor, ThreadBinding } from '../types.ts';
import { NODE_CUT } from './structure.ts';
import { normSpace } from './text.ts';

/**
 * The pages a LinkedIn sweep reads (roadmap D4): the invitation manager, the notifications
 * and the messaging list, each one full page load. The thread cap is 0 by default (decided
 * 2026-12-02): T2 opens no thread, and a DM item is its messaging-list row.
 *
 * T4 P2 (12/3): the live list's rows carry no thread link, so a row's conversation is opened
 * by address through the messaging search (`threadSearchPage`), under that cap. The edge
 * decides which rows (new or changed, the other person spoke last); the pack only offers.
 * It is the ONLY way a conversation is opened (second look of 12/4, E5): the page at a row's
 * own thread address (`/messaging/thread/<id>/`) is no longer offered, because the one parser
 * for it read the page text first and guessed. A row that carries its own thread link is
 * still an item (keyed by that id) and gets no thread read.
 *
 * Note for whoever runs it: LinkedIn marks a conversation read when its thread opens, and
 * the messaging list itself opens its top conversation. The run record lists every thread
 * the sweep opened and the conversation the list load may have marked read.
 */

export const LINKEDIN_ORIGIN = 'https://www.linkedin.com';

export const URLS = {
  invitations: `${LINKEDIN_ORIGIN}/mynetwork/invitation-manager/received/`,
  notifications: `${LINKEDIN_ORIGIN}/notifications/`,
  messaging: `${LINKEDIN_ORIGIN}/messaging/`,
  followers: `${LINKEDIN_ORIGIN}/mynetwork/network-manager/people-follow/followers/`,
  /** The connections page (T4 P5, read 2 of the spec's section 12): newest connection first. */
  connections: `${LINKEDIN_ORIGIN}/mynetwork/invite-connect/connections/`,
  thread: (threadId: string) => `${LINKEDIN_ORIGIN}/messaging/thread/${encodeURIComponent(threadId)}/`,
  /**
   * The messaging search for one sender: it narrows the list and opens the matching conversation
   * (T4 P1). Every byte of the name is percent-encoded except ASCII letters and digits (review
   * of #11362, L2): the address goes into the reader's prompt, and a name like
   * `STOP.Do.not.navigate` must not stand there as a sentence. Never throws.
   */
  threadSearch: (sender: string) => `${LINKEDIN_ORIGIN}/messaging/?searchTerm=${encodeAll(sender)}`,
} as const;

/** UTF-8, every byte percent-encoded except ASCII letters and digits. A lone surrogate becomes U+FFFD; nothing throws. */
export function encodeAll(s: string): string {
  let out = '';
  for (const b of new TextEncoder().encode(s)) {
    out += (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** What a name must be to go into the messaging search. */
export const SEARCH_NAME = {
  /** Shorter than this and the search is not for one person. */
  min: 3,
  /** A sender name longer than this is not searched for. */
  max: 80,
  /** The site's stand-in for a member whose name it does not show: never searched for. */
  noName: /^linkedin (?:member|user)$/i,
} as const;

/**
 * Whether a row's name can go into the messaging search to open its conversation (T4 P2;
 * review of #11362, L3): one line as shown, whole (not at `read_page`'s cut length), of a sane
 * length (3 to 80), well-formed (no lone surrogate), with no control character (C0, DEL, C1)
 * and no Unicode format character (bidi marks and overrides, zero-width characters, a soft
 * hyphen, a byte-order mark), and a person's (not the site's stand-in for a hidden member).
 */
export function searchableName(name: string): boolean {
  if (typeof name !== 'string' || name.length < SEARCH_NAME.min || name.length > SEARCH_NAME.max || name.length >= NODE_CUT) return false;
  // In Unicode mode a lone surrogate is a code point of category Cs; a pair is not. The same test as `isWellFormed()`.
  if (/\p{Cs}/u.test(name)) return false;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) return false;
  return name === normSpace(name) && !SEARCH_NAME.noName.test(name);
}

export const START_PAGES: readonly PageSpec[] = [
  // Structure-first (12/2): every list page asks for its structure (read_page); items come from its elements.
  { id: 'invitations', url: URLS.invitations, pace: 'list', wantLinks: true },
  { id: 'notifications', url: URLS.notifications, pace: 'list', wantLinks: true },
  { id: 'messaging', url: URLS.messaging, pace: 'list', wantLinks: true },
];

/** The connections page's id, in run records and in `LAYOUTS`. */
export const CONNECTIONS_PAGE_ID = 'connections';

/**
 * The connections page (T4 P5, spec 1.2): one full page load with the structure. It is NOT a
 * start page: the edge asks for it only on a sweep where a watched invite left the invitation
 * manager and has no outcome yet (and only with `reads.connections` on).
 */
export function connectionsPage(): PageSpec {
  return { id: CONNECTIONS_PAGE_ID, url: URLS.connections, pace: 'list', wantLinks: true };
}

/**
 * The conversation of one list row, opened by address (T4 P2; founder, 12/3: no click). The
 * live list's rows carry no thread link, so the row's sender goes into the site's own message
 * search. It is a full page load (the 90-second `list` slot), and it asks for the structure:
 * the pane's messages are read structure-first. The id holds the row's item ref, never the name.
 * The row's preview goes with it: the pane's newest message is checked against it.
 *
 * Throws for a name that is not `searchableName`: no address is ever built from one. The list
 * parse catches it (the row is simply not offered a page).
 *
 * T4 P5: `expect` says whose message the pane's newest one must be. Left out (or `other`), the
 * page is the P2 read of a row where the other person spoke last, byte for byte as before.
 * `self` is the OUTCOME read of a row whose preview starts `You: ` (the person spoke last): the
 * same address, the same id, the same guards, and the pane must end on the person's own
 * message. `preview` is the row's preview as the list showed it, prefix included.
 *
 * Review of #11455 (F4): `self` REQUIRES `binding`, the conversation the edge's store already
 * holds for the item (from an earlier `other` read) and the message the ruling answered. It
 * throws without one, or with one that is not well-formed: a display name alone never ties an
 * outcome to an item, and nothing is bound on the person's own words. A binding with any other
 * expectation throws too (the P2 read binds through the edge's store, as before).
 */
export function threadSearchPage(itemRef: string, sender: string, preview: string, expect?: 'other' | 'self', binding?: ThreadBinding): PageSpec {
  if (!searchableName(sender)) throw new Error('not a searchable name');
  if (expect !== undefined && expect !== 'other' && expect !== 'self') throw new Error('not a thread expectation');
  if (expect !== 'self') {
    if (binding !== undefined) throw new Error('a binding goes with an outcome read only');
    return { id: `thread-search:${itemRef}`, url: URLS.threadSearch(sender), pace: 'list', wantLinks: true, thread: { itemRef, sender, preview } };
  }
  const b = threadBinding(binding);
  if (!b) throw new Error('an outcome read needs the stored binding (thread id, profile, anchor)');
  return {
    id: `thread-search:${itemRef}`, url: URLS.threadSearch(sender), pace: 'list', wantLinks: true,
    thread: { itemRef, sender, preview, expect, boundThreadId: b.boundThreadId, boundProfile: b.boundProfile, anchor: b.anchor },
  };
}

/**
 * The offer of an outcome read, as the messaging list makes it (`ParseResult.confirmPages`):
 * the page's address and the row, with NO binding. It is not readable as it stands (the pane
 * parser refuses it, `thread_unbound`); the edge builds the real page with `threadSearchPage`
 * and its stored binding. Throws for a name that is not `searchableName`.
 */
export function outcomeReadOffer(itemRef: string, sender: string, preview: string): PageSpec {
  if (!searchableName(sender)) throw new Error('not a searchable name');
  return { id: `thread-search:${itemRef}`, url: URLS.threadSearch(sender), pace: 'list', wantLinks: true, thread: { itemRef, sender, preview, expect: 'self' } };
}

/** A thread id as the tab's address holds it, decoded. */
export const THREAD_ID = /^[A-Za-z0-9_=-]{1,128}$/;
/** An anchor hash: `threadAnchorHash`'s result under a keyed ref maker. */
export const THREAD_ANCHOR_HASH = /^thread-anchor:[0-9a-f]{32}$/;
/** An anchor text is one message: at most the site's own limit. */
export const THREAD_ANCHOR_TEXT_MAX = 8000;

/**
 * The keyed hash of a message's text, for an outcome read's anchor (`ThreadAnchor.hash`). `ref`
 * is the edge's keyed ref maker, the one it gives `parse`: the pane parser makes the same hash
 * of the other person's last message and compares.
 */
export function threadAnchorHash(ref: RefMaker, text: string): string {
  return ref('thread-anchor', text);
}

/**
 * A well-formed binding, in one form, or null (review of #11455, F4): a thread id, a profile
 * address `profileId` reads (kept as `profileHref` of its id), and an anchor that is exactly a
 * text (not empty, one message long at most) or exactly a hash (`threadAnchorHash`'s form).
 */
export function threadBinding(b: Partial<ThreadBinding> | undefined): ThreadBinding | null {
  if (!b || typeof b.boundThreadId !== 'string' || !THREAD_ID.test(b.boundThreadId) || typeof b.boundProfile !== 'string') return null;
  const id = profileId(b.boundProfile);
  const a = b.anchor as { text?: unknown; hash?: unknown } | undefined;
  if (id === null || !a || typeof a !== 'object') return null;
  const keys = Object.keys(a);
  let anchor: ThreadAnchor;
  if (keys.length === 1 && typeof a.text === 'string' && a.text.trim() !== '' && a.text.length <= THREAD_ANCHOR_TEXT_MAX) anchor = { text: a.text };
  else if (keys.length === 1 && typeof a.hash === 'string' && THREAD_ANCHOR_HASH.test(a.hash)) anchor = { hash: a.hash };
  else return null;
  return { boundThreadId: b.boundThreadId, boundProfile: profileHref(id), anchor };
}

/** The list's own-word marker before a message's text (T4 P5): `You: `, at a preview's START only. */
export const SELF_SAID = /^You:\s+/;

/**
 * A row's preview without the own-word marker (`You: `): the start of the person's own newest
 * message as the list shows it. Null when the preview does not START with the marker or
 * nothing follows it. Never searches further into the preview: text after the start is a
 * message's text, whoever wrote it.
 */
export function ownPreview(preview: string): string | null {
  const m = SELF_SAID.exec(preview);
  if (!m || m.index !== 0) return null;
  const rest = preview.slice(m[0].length);
  return rest.trim() ? rest : null;
}

/** A profile link's public id (`/in/<id>/`, with or without the origin), decoded and lower-cased; or null. */
export function profileId(href: string | undefined): string | null {
  const m = /^(?:https:\/\/www\.linkedin\.com)?\/in\/([^/\s?#]+)\/?$/.exec(href ?? '');
  if (!m) return null;
  let id: string;
  try { id = decodeURIComponent(m[1]!); } catch { return null; }
  id = id.normalize('NFC').toLowerCase();
  return PROFILE_ID.test(id) ? id : null;
}
/**
 * A profile link's MEMBER id with its case KEPT (`ACoAA` and 34 more characters; party keys P2, 12/20), from a link written
 * as `profileId` reads one (`/in/<id>/`, with or without the origin); or null when the link is not a member id (a vanity
 * id, anything else). Unlike `profileId`, never lower-cased: the member id is the LinkedIn party's one stable identity
 * (`partyIdentityInput`, `linkedin:member:`), and its case is part of it.
 */
export function memberIdOf(href: string | undefined): string | null {
  const m = /^(?:https:\/\/www\.linkedin\.com)?\/in\/([^/\s?#]+)\/?$/.exec(href ?? '');
  if (!m) return null;
  let id: string;
  try { id = decodeURIComponent(m[1]!); } catch { return null; }
  id = id.normalize('NFC');
  return LI_MEMBER_ID.test(id) ? id : null;
}
/**
 * A profile link's public id in ONE form, for matching a person across pages (review of #11455,
 * F6): the invitation manager's card and the connections page's row may write one profile's
 * address differently. On top of `profileId` (percent-decoding, NFC, lower case, an optional
 * origin and trailing slash) this drops a locale segment after the id (`/in/<id>/en/`) and a
 * query (`?miniProfileUrn=…`). Anything else after the id (`/in/<id>/detail/…`) is not a
 * profile address: null. `profileId` itself is unchanged (the thread pane reads with it).
 */
export function partyProfileId(href: string | undefined): string | null {
  if (typeof href !== 'string' || href.length > PARTY_HREF_MAX) return null;
  const m = PARTY_PROFILE_LINK.exec(href);
  return m ? profileId(`/in/${m[1]!}/`) : null;
}
/** A profile address as a card or a row may write it: the id, an optional locale segment, an optional query. The WHOLE href; group 1 is the id as written. */
export const PARTY_PROFILE_LINK = /^(?:https:\/\/www\.linkedin\.com)?\/in\/([A-Za-z0-9_%-]{1,100})(?:\/[a-z]{2}(?:[-_][A-Za-z]{2})?)?\/?(?:\?[^\s#]{0,2000})?$/;
const PARTY_HREF_MAX = 2400;
/** A LinkedIn public id, decoded: letters, digits, `-` and `_`, 3 to 100 characters. */
export const PROFILE_ID = /^[\p{L}\p{N}_-]{3,100}$/u;
/** A profile's address in one form. */
export const profileHref = (id: string) => `${LINKEDIN_ORIGIN}/in/${encodeURIComponent(id)}/`;

// ── Capture-only pages (C4-1, C5-1; founder 12/12) ─────────────────────────────────────
//
// Two pages Bantuo has never read: the post a comment notification points to (C4) and an
// inviter's profile (C5). Before a parser is written for either, ONE attended `sweep --capture`
// loads a few of them so the parser can be fitted to what the reader really sees
// (`2026-12-12-c4-c5-new-reads-spec.md`, section 3.3). Until then such a page yields nothing.

/** A capture-only page's id: its kind and the keyed ref of the item it was offered for (never a name, never an address). */
export const CAPTURE_PAGE_ID = /^capture-(post|profile):/;
export const isCaptureOnlyPageId = (id: string): boolean => CAPTURE_PAGE_ID.test(id);

/**
 * The capture-only page of one item. `url` must already be the address built by code from
 * validated parts (`commentCaptureOffer`, `inviterCaptureOffer`); this only wraps it. A full
 * page load (the 90-second list slot), with the structure, as every list page.
 */
export function captureOffer(kind: CaptureOnlyKind, itemRef: string, url: string): CaptureOffer {
  return { kind, itemRef, page: { id: `capture-${kind}:${itemRef}`, url, pace: 'list', wantLinks: true, captureOnly: kind } };
}

/**
 * C5-1: an inviter's profile, `https://www.linkedin.com/in/<id>/`, built ONLY by
 * `profileHref` from the id the invitation parser read off the card's own inviter link and put
 * in one form (`partyProfileId`). Null when the id is not one, or when the address built does
 * not read back as the same id: nothing is ever built from a name.
 */
export function inviterCaptureOffer(itemRef: string, inviterId: string | null): CaptureOffer | null {
  if (inviterId === null || !PROFILE_ID.test(inviterId)) return null;
  const url = profileHref(inviterId);
  if (partyProfileId(url) !== inviterId) return null;
  return captureOffer('profile', itemRef, url);
}

/** Where the person acts by hand on an item of this kind (roadmap P4.4). */
export function deepLink(kind: string, ref: { threadId?: string } = {}): string {
  switch (kind) {
    case 'invite': return URLS.invitations;
    case 'comment': return URLS.notifications;
    case 'dm': return ref.threadId ? URLS.thread(ref.threadId) : URLS.messaging;
    case 'follower': return URLS.followers;
    default: throw new Error(`no deep link for kind ${kind}`);
  }
}
