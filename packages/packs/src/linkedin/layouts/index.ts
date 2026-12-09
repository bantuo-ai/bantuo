import type { PageLayout } from './layout.ts';
import { CONNECTIONS_2026_12S } from './connections-2026-12s.ts';
import { INVITATIONS_2026_12 } from './invitations-2026-12.ts';
import { INVITATIONS_2026_12S } from './invitations-2026-12s.ts';
import { MESSAGING_2026_12S } from './messaging-2026-12s.ts';
import { NOTIFICATIONS_2026_12S } from './notifications-2026-12s.ts';

export type { PageLayout } from './layout.ts';
export * from './invitations-2026-12.ts';
export * from './invitations-2026-12s.ts';
export * from './notifications-2026-12s.ts';
export * from './messaging-2026-12s.ts';
export * from './thread-pane-2026-12s.ts';
export * from './connections-2026-12s.ts';

/**
 * Every registered layout, per page, newest first. The dispatcher uses the first one that
 * recognizes the page; when that is not the first registered (an older layout behind the
 * newest read it), the parse raises `layoutDrift` with reason `fallback`, naming both.
 *
 * Structure-first (founder decision 12/2): `@2026-12s` layouts take items from the page
 * structure's elements. Of the text-first `@2026-12` layouts, only invitations stays, as a
 * fallback behind its structure-first layout: the text-first module (fail closed per section,
 * F4) reads the page exactly as it did before whenever the structure-first module does not
 * recognize its structure (none read, or a redesign), and the drift line says so. The text-first
 * messaging and notifications layouts were removed: they needed the same structure container
 * as their structure-first replacements, so behind them they could only ever fail the section.
 */
export const LAYOUTS: Readonly<Record<string, readonly PageLayout[]>> = {
  invitations: [INVITATIONS_2026_12S, INVITATIONS_2026_12],
  notifications: [NOTIFICATIONS_2026_12S],
  messaging: [MESSAGING_2026_12S],
  // T4 P5: not a start page; the edge asks for it (`connectionsPage`).
  connections: [CONNECTIONS_2026_12S],
};
