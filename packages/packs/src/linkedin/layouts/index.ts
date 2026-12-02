import type { PageLayout } from './layout.ts';
import { INVITATIONS_2026_12 } from './invitations-2026-12.ts';
import { MESSAGING_2026_12 } from './messaging-2026-12.ts';
import { NOTIFICATIONS_2026_12 } from './notifications-2026-12.ts';

export type { PageLayout } from './layout.ts';
export * from './invitations-2026-12.ts';
export * from './notifications-2026-12.ts';
export * from './messaging-2026-12.ts';

/**
 * Every registered layout, per page, newest first. The dispatcher uses the first one whose
 * markers it recognizes. A layout patch adds a module and puts it at the front of its page's
 * list; the older layouts stay, with their fixtures and tests, until LinkedIn has stopped
 * showing them for good.
 */
export const LAYOUTS: Readonly<Record<string, readonly PageLayout[]>> = {
  invitations: [INVITATIONS_2026_12],
  notifications: [NOTIFICATIONS_2026_12],
  messaging: [MESSAGING_2026_12],
};
