import { PackManifest } from '@bantuo/core';

/**
 * The LinkedIn pack's manifest (T2 roadmap P4.1; T3 P4.2 adds each kind's answer set and
 * due period, design "Kinds, answers and due dates"). LinkedIn executes nothing in v1: every action
 * is `never` (the edge may rule it; the person does it by hand from the deep link) or
 * `private` (it would touch only the person's own view). Nothing is `under-name`.
 *
 * Bump `extractorVersion` when the extractor's prompt or output changes (that sends the
 * pack's decision types back to re-proving); a reader-only or parser-only fix leaves it.
 *
 * 0.2.0 (T3): the kinds and actions are 0.1.0's, unchanged, so every decision type stays
 * the same. Each kind now names the answers a card offers and its due period. An answer
 * that maps to an action is scored against a would-be settle of that action; one with no
 * action (`your-call`, `need-more`, a follower's `connect`) is recorded and never scored.
 * `connect` names no action because the pack lists none for it: the reader cannot tell a
 * connect apart from a follow-back on the followers page.
 */
export const LINKEDIN_MANIFEST: PackManifest = PackManifest.parse({
  id: 'pack-linkedin',
  version: '0.2.0',
  channel: 'linkedin',
  extractorVersion: '0.1.0',
  // The only host a card may link to for this pack (T3 review): every deep link the pack makes is on it.
  deepLinkHosts: ['www.linkedin.com'],
  kinds: [
    {
      kind: 'invite',
      actions: [
        { action: 'accept', class: 'never' },
        { action: 'ignore', class: 'never' },
        { action: 'leave', class: 'never' },
      ],
      answers: [{ answer: 'accept', action: 'accept' }, { answer: 'ignore', action: 'ignore' }, { answer: 'your-call' }, { answer: 'need-more' }],
      // Expiry leaves the invite pending on LinkedIn: no act.
      dueDays: 14,
    },
    {
      kind: 'comment',
      actions: [
        { action: 'reply', class: 'never' },
        { action: 'like', class: 'never' },
        { action: 'skip', class: 'never' },
      ],
      answers: [{ answer: 'reply', action: 'reply' }, { answer: 'like-only', action: 'like' }, { answer: 'no-reply', action: 'skip' }, { answer: 'need-more' }],
      // Expiry reads as no reply.
      dueDays: 3,
    },
    {
      kind: 'dm',
      actions: [
        { action: 'reply', class: 'never' },
        { action: 'archive', class: 'private' },
        { action: 'skip', class: 'never' },
      ],
      answers: [{ answer: 'reply', action: 'reply' }, { answer: 'no-reply', action: 'skip' }, { answer: 'need-more' }],
      dueDays: 3,
    },
    {
      kind: 'follower',
      actions: [
        { action: 'follow-back', class: 'never' },
        { action: 'skip', class: 'never' },
      ],
      answers: [{ answer: 'follow-back', action: 'follow-back' }, { answer: 'connect' }, { answer: 'nothing', action: 'skip' }],
      // Expiry: nothing.
      dueDays: 14,
    },
  ],
});

/**
 * The manifest's hash, pinned (D9: the plane will accept only manifests on a list shipped
 * with its release, built at S1; this is the first entry). A test recomputes it, so any
 * change to the manifest must change this line, and the plane's list with it.
 */
export const LINKEDIN_MANIFEST_HASH = '4ae41fb2d4a7b248c498be998af3d9e70f20339a926e2993d6d27caa14815bcf';

export const LINKEDIN_KINDS = ['invite', 'comment', 'dm', 'follower'] as const;
export type LinkedInKind = (typeof LINKEDIN_KINDS)[number];
