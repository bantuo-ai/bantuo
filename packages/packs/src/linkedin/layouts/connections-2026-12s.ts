import type { ConnectionRow, OutcomeRow, PageRead, ParseResult, RefMaker } from '../../types.ts';
import { CONNECTIONS_PAGE_ID, PARTY_PROFILE_LINK, partyProfileId } from '../pages.ts';
import { ItemSkips, isText, structureTree, structureUnusable, type Tree, type TreeNode } from '../structure.ts';
import type { PageLayout } from './layout.ts';

// Layout `connections@2026-12s`: the connections page, read STRUCTURE-ONLY (T4 P5, 12/3), fitted
// to a masked capture of 12/3 (structure only; every fixture is synthetic in its shape).
//
// The page in the structure: a `heading "<n> connections"`, and under the heading's parent, as
// its DIRECT children: a search box, filter chips, a `More filters` link, then the rows, flat
// (no `list` and no `listitem` around them). One row is this run of direct children:
//   - a `presentation` node (a divider);
//   - a `link` to the connection's `/in/<id>/` with the picture under it and no text node;
//   - a `link` to the same `/in/<id>/` with two text nodes under it: the name, the headline;
//   - a `generic "Connected on <Month> <d>, <yyyy>"`;
//   - a `link` to the message composer with a `Message` text node under it;
//   - a `button` (more actions).
// The capture showed 20 rows on one load, newest first, and NO sort control in the structure
// (two filter chips and `More filters` only).
//
// What is read, and from where. Nothing is read from the page text: this page makes no item, so
// no body slice is needed, and every fact below is a node of the page's own.
//   - A row exists only as that run of DIRECT children of the heading's parent. The headline is
//     another person's text, and it is a node UNDER the name link: whatever it says (`Connected
//     on …`, a name, an address) it is never a direct child, so it can never be a row, a date or
//     a link of one. A link nested under a text node is never read either.
//   - The connection's profile id comes only from the row's own two links (the direct children),
//     matched on the whole href. They must name the same profile (`item_link_ambiguous`): the
//     same id once both are in ONE form (`partyProfileId`: case, percent-encoding, a trailing
//     slash, a locale segment and a query are not part of an id; review of #11455, F6).
//   - The name is the name link's FIRST child, a text node, and the link holds exactly two text
//     nodes (name, headline). A row with one text node has lost its name or its headline, and
//     which cannot be told: it is skipped, never read with the headline as its name (F8).
//   - The date is the `Connected on` node's, kept only when it has the page's date form.
//
// What it yields: no item. `connections` (the rows in page order: a keyed ref of the profile in
// one form, the name, the date; whether the page's own dates run newest first; how many rows
// were skipped; the page's count), and two outcome rows per connection, each for the item that
// connection may have been: `accepted` for an invite, `connected` for a follower, both basis
// `connections`, joined by the item's keyed ref as its own layout built it (from the id as the
// link writes it). A name is never a match key (identity is the profile link). An invite's
// outcome is decided by `inviteOutcomes`, which matches the invite's `partyRef` against a row's
// `ref` (both in one form) and never reads these rows.
//
// The order (a Builder's call, see the README): the spec asks that the sort control read
// "Recently added". The capture shows no sort control, so the order is taken from the rows'
// own `Connected on` dates instead: `newestFirst` only when there are at least two rows, every
// row has a date, none is older than the row after it, and the first row's day is later than
// the last row's. A page of one row, or whose last row has no date, has an unknown order.
// `gone` is never concluded from a read without it.
//
// Failure is per row: a run that is not a row's shape is skipped and counted (`item_shape`) ONCE,
// and any skipped row makes the read incomplete for `gone` (the skipped row could be the
// invite). The section fails (`parse_ambiguous`) when the structure is unusable (F10), has no
// connections heading, or shows more nodes than one load can (`maxNodes`).
//
// The scan is one pass forward over the heading's later siblings (review of #11455, F11): after
// a run that is not a row it moves on to the next divider and never looks back, so its cost is
// the number of nodes, whatever they are.

export const CONNECTIONS_2026_12S_MARKERS = {
  /** The page's heading: its count of connections. */
  heading: /^(\d{1,3}(?:,\d{3})*|\d{1,7})\+? connections?$/i,
  /** A row's date node, as a direct child of the container. */
  connected: /^Connected on (.{1,60})$/,
  /** The page's date form inside that node. */
  date: /^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})$/,
  /** A row's own profile link: the WHOLE href; the id, then at most a locale segment and a query. Group 1 is the id as written. */
  profileLink: PARTY_PROFILE_LINK,
  /** A row's message link: the composer's address (its query is not read). */
  composeLink: /^(?:https:\/\/www\.linkedin\.com)?\/messaging\/compose\/(?:\?[^\s#]{0,2000})?$/,
  /** The text node under the message link. */
  message: 'Message',
  /** More rows than one load shows: the rest is not read. */
  maxRows: 200,
  /** More nodes among the heading's siblings than one load shows (20 rows are about 120): the page is not read at all. */
  maxNodes: 2000,
} as const;

const M = CONNECTIONS_2026_12S_MARKERS;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** A `Connected on` date as a number that sorts by day (`yyyymmdd`), or null when it is not the page's date form or not a date. */
export function connectedDay(dateText: string): number | null {
  const m = M.date.exec(dateText);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!.toLowerCase()) + 1;
  const day = Number(m[2]);
  const year = Number(m[3]);
  if (month < 1 || day < 1 || day > 31 || year < 2003 || year > 2200) return null;
  return year * 10000 + month * 100 + day;
}

/**
 * A `connectedDay` number as a count of days (so that "one day earlier" is a subtraction), or
 * null when it is not a day of the calendar (`February 31`).
 */
export function dayCount(day: number | null): number | null {
  if (day === null || !Number.isInteger(day)) return null;
  const y = Math.floor(day / 10000), m = Math.floor(day / 100) % 100, d = day % 100;
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return Math.round(t / 86_400_000);
}

/**
 * Whether rows' own dates show the page lists the newest connection first (F10): at least two
 * rows, every one a real day, none older than the one after it, the first later than the last.
 */
export function datesRunNewestFirst(dateTexts: ReadonlyArray<string | undefined>): boolean {
  if (dateTexts.length < 2) return false;
  const days = dateTexts.map((t) => (t === undefined ? null : dayCount(connectedDay(t))));
  if (days.some((d) => d === null)) return false;
  for (let i = 1; i < days.length; i++) if (days[i - 1]! < days[i]!) return false;
  return days[0]! > days[days.length - 1]!;
}

/** The connections heading in the structure, or undefined. Its ROLE decides: a text node that reads like it (a headline) is never it. */
function headingOf(tree: Tree): TreeNode | undefined {
  return tree.nodes.find((n) => n.role === 'heading' && n.name !== undefined && M.heading.test(n.name));
}

const profileRaw = (n: TreeNode | undefined): string | null => {
  if (!n || n.role !== 'link') return null;
  const m = M.profileLink.exec(n.href ?? '');
  return m && m[0].length === (n.href ?? '').length ? m[1]! : null;
};

interface Row { readonly raw: string; readonly id: string; readonly name: string; readonly dateText?: string }

/**
 * One row from the container's direct children at `at`, how many children it took, or why it
 * is not one. Guards (each has a test): the two links are the row's own (direct children, never
 * a link under a text node) and name one profile; the picture link holds no text; the name link
 * has no name of its own, no link under it, and exactly two text nodes, the name first; the
 * date is a direct child, a `generic` with nothing under it.
 */
function rowAt(kids: readonly TreeNode[], at: number): { row: Row; took: number } | 'item_shape' | 'item_link_ambiguous' | 'item_no_link' {
  const [picture, nameLink, connected, message, more] = [kids[at], kids[at + 1], kids[at + 2], kids[at + 3], kids[at + 4]];
  const rawA = profileRaw(picture);
  const rawB = profileRaw(nameLink);
  if (rawA === null || rawB === null) return 'item_shape';
  // The picture link holds no text node.
  if (picture!.name !== undefined || picture!.children.some(isText)) return 'item_shape';
  // The name link: no name of its own, no link under it, exactly the name and the headline, the name first (F8).
  const texts = nameLink!.children.filter(isText);
  if (nameLink!.name !== undefined || nameLink!.children.some((c) => c.role === 'link')) return 'item_shape';
  if (texts.length !== 2 || nameLink!.children[0] !== texts[0]) return 'item_shape';
  if (!connected || connected.role !== 'generic' || connected.children.length) return 'item_shape';
  const when = M.connected.exec(connected.name ?? '');
  if (!when) return 'item_shape';
  if (!message || message.role !== 'link' || !M.composeLink.test(message.href ?? '') || !message.children.some((c) => isText(c) && c.name === M.message)) return 'item_shape';
  const idA = partyProfileId(picture!.href);
  const idB = partyProfileId(nameLink!.href);
  if (idA === null || idB === null) return 'item_no_link';
  // One profile, in one form (F6): the two links may write it differently, but never name two.
  if (idA !== idB) return 'item_link_ambiguous';
  const dated = dayCount(connectedDay(when[1]!)) !== null;
  return {
    row: { raw: rawB, id: idB, name: texts[0]!.name!, ...(dated ? { dateText: when[1]! } : {}) },
    took: more?.role === 'button' ? 5 : 4,
  };
}

/** Whether a page read shows this layout: a usable structure with the connections heading (or an unusable one: the section must fail). */
export function recognizeConnections(read: PageRead): boolean {
  if (structureUnusable(read.links)) return true;
  const tree = structureTree(read.links);
  return !!tree && !!headingOf(tree);
}

/** The connections page: its rows, in order, and the outcome rows they give. Never an item. */
export function parseConnections(links: string | undefined, ref: RefMaker): ParseResult {
  const S = CONNECTIONS_PAGE_ID;
  const fail = (reason: string): ParseResult => ({ items: [], follow: [], ambiguous: [{ section: S, code: 'parse_ambiguous', reason }] });
  if (structureUnusable(links)) return fail('a page structure line that is not one node (the structure is unusable)');
  const tree = structureTree(links);
  if (!tree) return fail('no page structure to read the connections from');
  const heading = headingOf(tree);
  if (!heading) return fail('no connections heading in the page structure');
  if (!heading.parent) return fail('the connections heading has no parent in the page structure');

  const skips = new ItemSkips(S);
  // Only what follows the heading among its siblings: a run before it is not the list.
  const kids = heading.parent.children.filter((n) => n.index > heading.index);
  // F11: a page with more nodes here than one load shows is not read at all.
  if (kids.length > M.maxNodes) return fail('more nodes after the connections heading than one load shows');
  const rows: Row[] = [];
  // One pass forward. `bad` is set from a run that was not a row until the next divider: that run counts as ONE skip.
  let bad = false;
  for (let i = 0; i < kids.length;) {
    const k = kids[i]!;
    if (k.role === 'presentation') { bad = false; i++; continue; }
    if (bad) { i++; continue; }
    if (profileRaw(k) !== null) {
      if (rows.length >= M.maxRows) { skips.add('item_shape'); break; }
      const r = rowAt(kids, i);
      if (typeof r !== 'string') { rows.push(r.row); i += r.took; continue; }
      skips.add(r);
      bad = true;
      i++;
      continue;
    }
    // A date with no row before it: a row this layout did not see.
    if (k.role === 'generic' && k.name !== undefined && M.connected.test(k.name)) { skips.add('item_shape'); bad = true; }
    i++;
  }

  const connections: ConnectionRow[] = rows.map((r) => ({ ref: ref('connection', `in/${r.id}`), name: r.name, ...(r.dateText !== undefined ? { dateText: r.dateText } : {}) }));
  const newestFirst = datesRunNewestFirst(rows.map((r) => r.dateText));
  const total = Number(M.heading.exec(heading.name!)![1]!.replace(/,/g, ''));
  // Each connection may have been an invite the person accepted, or a follower the person connected with: the refs
  // are built exactly as `invitations@2026-12s` and `notifications@2026-12s` build theirs (the id as the link writes it).
  const outcomeRows: OutcomeRow[] = rows.flatMap((r) => {
    const date = r.dateText !== undefined ? { dateText: r.dateText } : {};
    return [
      { kind: 'invite', outcome: 'accepted', basis: 'connections' as const, itemRef: ref('invite', `in/${r.raw}`), ...date },
      { kind: 'follower', outcome: 'connected', basis: 'connections' as const, itemRef: ref('follower', `in/${r.raw}`), ...date },
    ];
  });
  const itemSkipped = skips.list();
  return {
    items: [], follow: [],
    connections: { rows: connections, newestFirst, rowsSkipped: skips.total, ...(Number.isSafeInteger(total) ? { total } : {}) },
    ...(outcomeRows.length ? { outcomeRows } : {}),
    ...(itemSkipped ? { itemSkipped } : {}),
  };
}

/** The connections page, structure only (T4 P5). */
export const CONNECTIONS_2026_12S: PageLayout = {
  id: 'connections@2026-12s',
  page: CONNECTIONS_PAGE_ID,
  recognize: recognizeConnections,
  parse: (_page, read, _now, ref) => parseConnections(read.links, ref),
};
