import type { LayoutDrift, PageRead, PageSpec, ParseResult, RefMaker, WallKind } from '../types.ts';
import { LAYOUTS, parseThreadSearch } from './layouts/index.ts';
import { CONNECTIONS_PAGE_ID, isCaptureOnlyPageId } from './pages.ts';
import { frameOf } from './text.ts';

/**
 * Pure parsers from LinkedIn page reads to raw items (roadmap P4.2). Since 12/2 they are
 * STRUCTURE-FIRST (`structure.ts`, the `@2026-12s` layouts): items come from the elements of
 * the page structure (`read_page`), and the page text only gives each item's exact body slice.
 * They report what they cannot see as absent, never as "does not exist".
 *
 * Every body is an exact slice of the page text the reader's tool returned, so a quoted
 * span's offsets into the body can be checked against what the page actually said.
 *
 * Page text mixes the page's own structure with text other people wrote (notes, comments,
 * previews); the structure does not: a stranger's text sits inside one node's name and can
 * never add, split or merge a node. So items are bounded by structure elements, and an
 * element that does not fit is skipped and counted (`itemSkipped`), never guessed. A section
 * is dropped as `parse_ambiguous` only when its container is not in the structure or the
 * structure is unusable (F10). The one text-first layout kept (invitations, as a fallback)
 * still fails closed per section (security review F4, 12/2).
 *
 * Refs built from what the page shows (names, headlines) come from the edge's keyed `ref`
 * (security review F6): a pack never hashes a name itself.
 *
 * Layouts (12/2): what is specific to how LinkedIn lays out one page at one time lives in a
 * layout module (`layouts/`, e.g. `notifications@2026-12s`, tested on synthetic fixtures in
 * the real shape); the shared machinery is in `text.ts` and `structure.ts`. This file picks
 * the layout, reports which one it recognized, and raises `layoutDrift` when none matched a
 * page with content, when the recognized one found its section ambiguous, when an older
 * layout behind the newest one read the page (`fallback`), or when at least as many items
 * were skipped as read (`items-skipped`).
 * Parser changes leave the manifest's `extractorVersion` alone.
 *
 * T4 P2 (12/3): a page with a `thread` target (the messaging search for one row's sender) is
 * read by `layouts/thread-pane-2026-12s.ts`: one conversation, checked against the row's
 * sender, or a refusal. It never yields an item.
 */

export * from './text.ts';
export * from './layouts/index.ts';
export * from './structure.ts';

/** A page with at least this many lines after the frame has content worth a drift signal. */
export const DRIFT_MIN_LINES = 8;

// ── One conversation ──────────────────────────────────────────────────────────────────
//
// A conversation is read ONLY through its thread-search page (`threadSearchPage`, read by
// `layouts/thread-pane-2026-12s.ts`: structure first, checked against the row, or a refusal).
// The text-first parser of a `/messaging/thread/<id>/` page (`parseThread`, written against
// synthetic text before any real page was seen) is GONE (second look of 12/4, E5): it took the
// first line shaped like a message head as the start and any other name as the sender, which is
// a guess. Nothing offers such a page any more, and a page with a `thread:` id is read as a
// page no layout knows: no item, nothing to follow.

// ── Walls ─────────────────────────────────────────────────────────────────────────────
//
// Security review F8a (12/2): the checkpoint text used to be matched anywhere in the page, so
// a message preview saying "unusual activity" wrote the stop file. Now a wall is read only
// from where the tab ended (the navigate result, and the frame's URL) and from the page's
// title and top region: the frame's title, and the first WALL_TOP_LINES lines of the page
// after the frame, each at most WALL_LINE_MAX characters (a heading, not a paragraph). Text
// further down is other people's. Walls are not layout-specific: they are checked before any
// layout is chosen.

const CHECKPOINT_TEXT = /let['’]s do a quick security check|security verification|verify (it['’]s you|your identity)|unusual activity|account (has been )?restricted|we['’]ve restricted your account/i;
const CHECKPOINT_PATH = /linkedin\.com\/checkpoint\//i;
const LOGIN_PATH = /linkedin\.com\/(authwall|login|uas\/login|signup)/i;
export const WALL_TOP_LINES = 3;
export const WALL_LINE_MAX = 160;

/** The page's top region: its first lines after the frame, headings only (long lines are not headings). */
export function topRegion(pageText: string): string[] {
  return frameOf(pageText).body.slice(0, WALL_TOP_LINES).map((l) => l.text).filter((t) => t.length <= WALL_LINE_MAX);
}

/**
 * The paths of the LinkedIn addresses a read names as where the tab ended (the navigate result,
 * the frame's URL). Only parsed addresses on the site's own host count, and only their path:
 * a query (a search term) is never read.
 */
function endedOnPaths(read: PageRead): string[] {
  const out: string[] = [];
  for (const src of [read.navigateResult ?? '', frameOf(read.pageText).url ?? '']) {
    for (const m of src.matchAll(/https?:\/\/[^\s"'<>)]+/g)) {
      try {
        const u = new URL(m[0]);
        if (u.hostname === 'linkedin.com' || u.hostname.endsWith('.linkedin.com')) out.push(u.pathname);
      } catch { /* not an address */ }
    }
  }
  return out;
}
const CHECKPOINT_AT = /^\/checkpoint\//i;
/**
 * The titles a checkpoint page is known by, lower-cased, without the site's ` | LinkedIn`
 * suffix. On a thread page the frame's title is compared to these by equality (second review
 * of #11362, N6): a title that merely holds one of these words (a sender's name in it) is no wall.
 */
export const WALL_TITLES: readonly string[] = [
  'security verification', 'security check', 'let\'s do a quick security check', 'verify your identity', 'verify it\'s you',
  'unusual activity', 'account restricted', 'your account has been restricted', 'we\'ve restricted your account',
];
/** Whether a frame title IS a known wall title: trimmed, case-blind, with or without the site's unread count (`(3) `) and ` | LinkedIn`. */
export function isWallTitle(title: string | undefined): boolean {
  if (title === undefined) return false;
  const t = title.trim().replace(/\s+/g, ' ').toLowerCase().replace(/’/g, '\'').replace(/^\(\d{1,3}\+?\) /, '').replace(/ \| linkedin$/, '').trim();
  return WALL_TITLES.includes(t);
}
const LOGIN_AT = /^\/(?:authwall|login|uas\/login|signup)(?:\/|$)/i;

/**
 * A wall, or null. On a page with a `thread` target (review of #11362, M3) only the address
 * the tab ended on (its path) and the frame's title are read, never a line of the page text:
 * that page's first lines are the narrowed list, and the first row's name is the sender's.
 * A sender named like a checkpoint heading must not write the stop file. The title counts
 * only when it IS a known wall title (`isWallTitle`; N6), since a title can carry a name too.
 * A wall this does not know (another address, another title) shows as a page with no
 * "Messaging" heading: the thread layout marks that (`notMessaging`) and the edge stops
 * opening threads for the sweep; the next list page's wall check, which reads more, decides.
 */
export function detectWall(read: PageRead, page?: PageSpec): WallKind | null {
  const nav = read.navigateResult ?? '';
  const frame = frameOf(read.pageText);
  // T4 P5: the connections page too. Its first lines are the page's count and filter chips today, but right after them
  // stand the newest connection's name and headline, which that person wrote: a headline must not write the stop file.
  // C4-1, C5-1: a capture-only page too. A profile's title and first lines are the person's own name and headline; a
  // post's first lines are its author's words. Neither may write the stop file.
  if (page?.thread || page?.id === CONNECTIONS_PAGE_ID || page?.captureOnly !== undefined || (page !== undefined && isCaptureOnlyPageId(page.id))) {
    const paths = endedOnPaths(read);
    if (paths.some((p) => CHECKPOINT_AT.test(p))) return 'checkpoint';
    if (isWallTitle(frame.title)) return 'checkpoint';
    if (paths.some((p) => LOGIN_AT.test(p))) return 'login';
    return null;
  }
  const where = `${nav}\n${frame.url ?? ''}`;
  const heads = [...(frame.title && frame.title.length <= WALL_LINE_MAX ? [frame.title] : []), ...topRegion(read.pageText)];
  if (CHECKPOINT_PATH.test(where) || CHECKPOINT_TEXT.test(nav) || heads.some((t) => CHECKPOINT_TEXT.test(t))) return 'checkpoint';
  if (LOGIN_PATH.test(where)) return 'login';
  const head = frame.body.slice(0, 10).map((l) => l.text);
  if (head.some((t) => /^sign in$/i.test(t)) && head.some((t) => /\bjoin now\b/i.test(t) && t.length <= WALL_LINE_MAX)) return 'login';
  return null;
}

// ── Dispatch ──────────────────────────────────────────────────────────────────────────

function drift(page: string, layout: string, reason: LayoutDrift['reason'], detail: string): LayoutDrift {
  const summary = reason === 'no-layout-matched'
    ? `LinkedIn layout not recognized on ${page} (no registered layout matched); nothing read from it`
    : reason === 'fallback'
      ? `LinkedIn page ${page} read with the older layout ${layout} (${detail} did not recognize it); items were read; run one attended --capture sweep to fit the newer layout`
      : reason === 'items-skipped'
        ? `LinkedIn layout may have changed on ${page} (${layout} recognized, but ${detail}); the skipped items were not read`
        : `LinkedIn layout may have changed on ${page} (${layout} recognized, but a section did not fit: ${detail}); nothing read from that section`;
  return { page, layout, reason, summary };
}

export function parsePage(page: PageSpec, read: PageRead, now: Date, ref: RefMaker): ParseResult {
  // C4-1, C5-1 (founder 12/12): a capture-only page yields NOTHING, whatever it shows: no item, no follow, no layout, no
  // drift, no outcome. It is loaded only so that an attended `sweep --capture` keeps it; no parser is fitted to it yet.
  if (page.captureOnly !== undefined || isCaptureOnlyPageId(page.id)) return { items: [], follow: [] };
  // T4 P2: a thread-search page yields one conversation or a refusal, never an item.
  if (page.thread) return parseThreadSearch(page, read, ref);
  const layouts = LAYOUTS[page.id];
  if (!layouts) return { items: [], follow: [] };
  const layout = layouts.find((l) => l.recognize(read));
  if (!layout) {
    const substantial = frameOf(read.pageText).body.length >= DRIFT_MIN_LINES;
    return {
      items: [], follow: [], layout: 'unrecognized',
      ...(substantial ? { layoutDrift: drift(page.id, 'unrecognized', 'no-layout-matched', '') } : {}),
    };
  }
  const r = layout.parse(page, read, now, ref);
  const amb = r.ambiguous?.[0];
  const skippedItems = (r.itemSkipped ?? []).reduce((t, s) => t + s.count, 0);
  // What was read: items, or, on a page that makes none (connections), its rows.
  const readCount = r.items.length + (r.connections?.rows.length ?? 0);
  const d = amb ? drift(page.id, layout.id, 'parse-ambiguous', amb.reason)
    : layout !== layouts[0] ? drift(page.id, layout.id, 'fallback', layouts[0]!.id)
      : skippedItems > 0 && skippedItems >= readCount
        ? drift(page.id, layout.id, 'items-skipped', `${skippedItems} item(s) skipped against ${readCount} read: ${(r.itemSkipped ?? []).map((s) => `${s.code} ${s.count}`).join(', ')}`)
        : undefined;
  return { ...r, layout: layout.id, ...(d ? { layoutDrift: d } : {}) };
}
