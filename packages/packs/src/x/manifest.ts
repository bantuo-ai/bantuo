import { PackManifest } from '@bantuo/core';

/**
 * The X pack's manifest (design: step 2c, the X
 * kind row, D1). Three kinds, each a post someone else wrote that may be owed a word from the person:
 *   - `reply`: a reply to one of the person's posts, or deeper in one of the person's conversations;
 *   - `mention`: a post that names the person and is not a reply to them;
 *   - `quote`: a quote-post of one of the person's posts that also names them (founder 12/14: quotes that
 *     tag him; quotes that do not tag him cost one more search per sweep and are left out).
 * X executes nothing: a reply, a like and a follow are all under the person's name (I1). Every action is
 * class `never`; the person acts by hand from the deep link. Due in 2 days; on expiry, no reply.
 */
const X_KIND_COMMON = {
  actions: [
    { action: 'reply', class: 'never' },
    { action: 'like', class: 'never' },
    { action: 'skip', class: 'never' },
  ],
  answers: [{ answer: 'reply', action: 'reply' }, { answer: 'like-only', action: 'like' }, { answer: 'no-reply', action: 'skip' }, { answer: 'need-more' }],
  dueDays: 2,
  card: 'draft',
  marks: [
    { mark: 'replied', label: 'I replied', action: 'reply' },
    { mark: 'liked-only', label: 'Liked only', action: 'like' },
    { mark: 'nothing', label: 'Nothing', action: 'skip' },
  ],
} as const;

export const X_KINDS = ['reply', 'mention', 'quote'] as const;
export type XKind = (typeof X_KINDS)[number];

export const X_MANIFEST_0_1_0: PackManifest = PackManifest.parse({
  id: 'pack-x',
  version: '0.1.0',
  channel: 'x',
  extractorVersion: '0.1.0',
  // The only host a card may link to: every deep link and profile URL the pack makes is on it.
  deepLinkHosts: ['x.com'],
  kinds: X_KINDS.map((kind) => ({ kind, ...structuredClone(X_KIND_COMMON) })),
});

export const X_MANIFEST: PackManifest = X_MANIFEST_0_1_0;

/**
 * The hash of 0.1.0 (`manifestHash`), pinned as a literal: the verifier's accepted list (verifier 0.23.0, founder 12/15)
 * and the plane's list carry it, and their tests read it here as text. A test fails when it no longer matches the manifest.
 */
export const X_MANIFEST_HASH_0_1_0 = 'a21af66cc2bddfd4434ef7623c5c16daaff0543009a376195c157084cb4798a1';
