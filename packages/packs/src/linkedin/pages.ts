import type { PageSpec } from '../types.ts';

/**
 * The pages a LinkedIn sweep reads (roadmap D4): the invitation manager, the notifications
 * and the messaging list, each one full page load; then a thread page only for an unread
 * conversation, as far as the sweep's thread cap allows. The cap is 0 by default (decided
 * 2026-12-02): T2 opens no thread, and a DM item is its messaging-list row.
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
  thread: (threadId: string) => `${LINKEDIN_ORIGIN}/messaging/thread/${encodeURIComponent(threadId)}/`,
} as const;

export const START_PAGES: readonly PageSpec[] = [
  // Structure-first (12/2): every list page asks for its structure (read_page); items come from its elements.
  { id: 'invitations', url: URLS.invitations, pace: 'list', wantLinks: true },
  { id: 'notifications', url: URLS.notifications, pace: 'list', wantLinks: true },
  { id: 'messaging', url: URLS.messaging, pace: 'list', wantLinks: true },
];

export function threadPage(threadId: string): PageSpec {
  return { id: `thread:${threadId}`, url: URLS.thread(threadId), pace: 'thread', wantLinks: false };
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
