import { PackManifest } from '@bantuo/core';

/**
 * The LinkedIn pack's manifest (roadmap P4.1). LinkedIn executes nothing in v1: every action
 * is `never` (the edge may rule it; the person does it by hand from the deep link) or
 * `private` (it would touch only the person's own view). Nothing is `under-name`.
 *
 * Bump `extractorVersion` when the extractor's prompt or output changes (that sends the
 * pack's decision types back to re-proving); a reader-only or parser-only fix leaves it.
 */
export const LINKEDIN_MANIFEST: PackManifest = PackManifest.parse({
  id: 'pack-linkedin',
  version: '0.1.0',
  channel: 'linkedin',
  extractorVersion: '0.1.0',
  kinds: [
    {
      kind: 'invite',
      actions: [
        { action: 'accept', class: 'never' },
        { action: 'ignore', class: 'never' },
        { action: 'leave', class: 'never' },
      ],
    },
    {
      kind: 'comment',
      actions: [
        { action: 'reply', class: 'never' },
        { action: 'like', class: 'never' },
        { action: 'skip', class: 'never' },
      ],
    },
    {
      kind: 'dm',
      actions: [
        { action: 'reply', class: 'never' },
        { action: 'archive', class: 'private' },
        { action: 'skip', class: 'never' },
      ],
    },
    {
      kind: 'follower',
      actions: [
        { action: 'follow-back', class: 'never' },
        { action: 'skip', class: 'never' },
      ],
    },
  ],
});

export const LINKEDIN_KINDS = ['invite', 'comment', 'dm', 'follower'] as const;
export type LinkedInKind = (typeof LINKEDIN_KINDS)[number];
