import type { LayoutDrift, PageRead, PageSpec, ParseResult, RawItem, RefMaker, WallKind } from '../types.ts';
import { LAYOUTS } from './layouts/index.ts';
import { deepLink } from './pages.ts';
import { frameOf, linesOf } from './text.ts';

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
 */

export * from './text.ts';
export * from './layouts/index.ts';
export * from './structure.ts';

/** A page with at least this many lines after the frame has content worth a drift signal. */
export const DRIFT_MIN_LINES = 8;

// ── One conversation ──────────────────────────────────────────────────────────────────
//
// Not yet seen on a real page (T2 opens no thread by default); written against synthetic text.

const MESSAGE_HEAD = /^(.{1,100}?)\s+(\d{1,2}:\d{2}\s?(am|pm))$/i;
const COMPOSER = /^(write a message|send$|attach)/i;

export function parseThread(text: string, threadId: string): RawItem[] {
  const ls = linesOf(text);
  const first = ls.findIndex((l) => MESSAGE_HEAD.test(l.text));
  if (first < 0) return [];
  let last = ls.length - 1;
  const composer = ls.findIndex((l, i) => i > first && COMPOSER.test(l.text));
  if (composer > 0) last = composer - 1;
  const heads = ls.slice(first, last + 1).map((l) => MESSAGE_HEAD.exec(l.text)?.[1]).filter((n): n is string => !!n);
  const other = heads.find((n) => n !== 'You');
  if (!other) return []; // only the person's own messages: nothing owed
  return [{
    kind: 'dm',
    externalRef: `dm:${threadId}`,
    body: text.slice(ls[first]!.start, ls[last]!.end),
    party: { name: other },
    deepLink: deepLink('dm', { threadId }),
    personWritten: true,
    threadRef: threadId,
  }];
}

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

export function detectWall(read: PageRead): WallKind | null {
  const nav = read.navigateResult ?? '';
  const frame = frameOf(read.pageText);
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
  if (page.id.startsWith('thread:')) return { items: parseThread(read.pageText, page.id.slice('thread:'.length)), follow: [], layout: 'thread@synthetic' };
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
  const d = amb ? drift(page.id, layout.id, 'parse-ambiguous', amb.reason)
    : layout !== layouts[0] ? drift(page.id, layout.id, 'fallback', layouts[0]!.id)
      : skippedItems > 0 && skippedItems >= r.items.length
        ? drift(page.id, layout.id, 'items-skipped', `${skippedItems} item(s) skipped against ${r.items.length} read: ${(r.itemSkipped ?? []).map((s) => `${s.code} ${s.count}`).join(', ')}`)
        : undefined;
  return { ...r, layout: layout.id, ...(d ? { layoutDrift: d } : {}) };
}
