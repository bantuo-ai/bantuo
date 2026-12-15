import type { ItemSkipCode, ParseItemSkip } from '../types.ts';
import { normSpace, structureNodes, type Line } from './text.ts';

/**
 * The structure-first machinery (founder decision 12/2: "rewrite the LinkedIn parsers
 * structure-first"). Items come from the ELEMENTS of the page structure (`read_page`): a
 * conversation row, an invitation card, a notification card. The page text is used for one
 * thing only: to find, for each item, the exact slice of the page text that shows it, so the
 * item's body stays an exact slice and quoted spans can be checked against it.
 *
 * Why this is safe against forging: in the structure, every node sits on one line and a name
 * holds its inner quotes escaped, so text a stranger wrote is always INSIDE one node's name.
 * It can never add, split or merge a node, so it can never create, split or merge an item.
 * A structure with any line that is not one node is unusable as a whole (F10, `structureNodes`
 * returns null), and the section that needed it fails. A stranger's text can, at most, make
 * the slice for SOME item impossible to find exactly once in the page text (it repeats that
 * item's lines); that item is then skipped and counted, never guessed.
 *
 * Failure is per item: an element that does not fit its kind's shape, has no own link where
 * its kind needs one, or whose text cannot be located exactly once and in document order, is
 * skipped and counted (`itemSkipped`, codes only). A section fails (`parse_ambiguous`) only
 * when its container is not in the structure, or the structure is unusable.
 */

// ── The structure as a tree ───────────────────────────────────────────────────────────

export interface TreeNode {
  readonly role: string;
  readonly name?: string;
  readonly href?: string;
  readonly indent: number;
  /** Position in document order. */
  readonly index: number;
  readonly parent?: TreeNode;
  readonly children: TreeNode[];
}

export interface Tree {
  /** Every node, in document order. */
  readonly nodes: readonly TreeNode[];
}

/**
 * The structure as a tree (nesting from indentation), or null when there is none or it is
 * unusable (a line before the tool's trailer that is not one node: F10).
 */
export function structureTree(links: string | undefined): Tree | null {
  if (typeof links !== 'string' || !links.trim()) return null;
  const flat = structureNodes(links);
  if (!flat || !flat.length) return null;
  const nodes: TreeNode[] = [];
  const stack: TreeNode[] = [];
  flat.forEach((n, index) => {
    while (stack.length && stack[stack.length - 1]!.indent >= n.indent) stack.pop();
    const parent = stack[stack.length - 1];
    const node: TreeNode = {
      role: n.role, indent: n.indent, index, children: [],
      ...(n.name !== undefined ? { name: n.name } : {}),
      ...(n.href !== undefined ? { href: n.href } : {}),
      ...(parent ? { parent } : {}),
    };
    parent?.children.push(node);
    nodes.push(node);
    stack.push(node);
  });
  return { nodes };
}

/** Whether a structure was given but is unusable (F10): a section that needs it must fail. */
export function structureUnusable(links: string | undefined): boolean {
  return typeof links === 'string' && links.trim() !== '' && structureNodes(links) === null;
}

/** Every node under `n`, in document order. */
export function descendants(n: TreeNode): TreeNode[] {
  const out: TreeNode[] = [];
  const walk = (x: TreeNode) => { for (const c of x.children) { out.push(c); walk(c); } };
  walk(n);
  return out;
}

/** A text node: a generic with a non-empty name. */
export const isText = (n: TreeNode): boolean => n.role === 'generic' && n.name !== undefined && normSpace(n.name) !== '';

/** Whether any ancestor of `n` (below `stop`) satisfies `p`. */
export function under(n: TreeNode, stop: TreeNode, p: (a: TreeNode) => boolean): boolean {
  for (let a = n.parent; a && a !== stop; a = a.parent) if (p(a)) return true;
  return false;
}

/**
 * An element's OWN links: link nodes under it that are not nested under one of its text
 * nodes (a name, a preview, a note, a comment). A link a stranger put in their text sits
 * under that text's node, so it is never the element's own (F9).
 */
export function ownLinks(el: TreeNode): TreeNode[] {
  return descendants(el).filter((n) => n.role === 'link' && n.href !== undefined && !under(n, el, isText));
}

/**
 * The ids an element's own links give, matched on the WHOLE href (F9): `pattern` must match
 * the whole href and capture the id in group 1. Returns the distinct ids.
 */
export function ownIds(links: readonly TreeNode[], pattern: RegExp): string[] {
  const ids = new Set<string>();
  for (const l of links) {
    const m = pattern.exec(l.href ?? '');
    if (m && m.index === 0 && m[0].length === (l.href ?? '').length && m[1] !== undefined) ids.add(m[1]);
  }
  return [...ids];
}

// ── Locating an item's text in the page text ─────────────────────────────────────────

/** `read_page` cuts a long name at about this many characters (seen 12/2: 100). */
export const NODE_CUT = 100;

/**
 * What a cut node guarantees of its text: the node, normalized, without the ellipsis `read_page`
 * may put where it cut. Seen on the real list (12/2): cut previews of 100 characters, some
 * ending in one to three dots that the page text does not have at that place (the ellipsis
 * itself cut at 100). Null when the node is not at the cut length.
 */
export function cutPrefix(node: string): string | null {
  if (node.length < NODE_CUT && !cutByBytes(node)) return null;
  return normSpace(normSpace(node).replace(/(?:\.{1,3}|…)$/, ''));
}
/**
 * 12/14 (history batch): `read_page` cuts a long name by its UTF-8 BYTES, not its characters: about 97 bytes, then
 * `...`. A name with characters of more than one byte (`·`, accents) is cut shorter than 100 characters: seen at 97
 * characters, 99 bytes. Such a node ends in an ellipsis and is at least 97 bytes long.
 */
const NODE_CUT_BYTES = NODE_CUT - 3;
function cutByBytes(node: string): boolean {
  return /(?:\.{3}|…)$/.test(node) && new TextEncoder().encode(node).length >= NODE_CUT_BYTES;
}
/** At most this many page-text lines are joined to show one node's text. */
const MAX_JOIN = 40;

/**
 * A matcher reads the page text from line `at`: the index of the last line it took, or -1.
 * Matchers never look outside the lines they take, so a match is a contiguous run of lines.
 */
export type Matcher = (ls: readonly Line[], at: number) => number;

/** The line at `at` is exactly `text`. */
export const exact = (text: string): Matcher => (ls, at) => (ls[at]?.text === text ? at : -1);

/**
 * The page text from `at` shows a node's text: the line equals it (spaces normalized), or, only
 * when the node is at `read_page`'s cut length, starts with the WHOLE node; or several
 * consecutive lines joined by single spaces equal it (a note or a comment over several lines;
 * its accessible name is one line) or, for a cut node, start with all of it. Every line taken
 * is text of that one node, so nothing here reaches into another element.
 *
 * Review of #11330 (H2): this used to accept any line starting with the node's first 40
 * characters, so a copy elsewhere on the page (an opened conversation's message) could be the
 * one match and carry a stranger's words into another contact's body. A preview whose text
 * differs from its node before the cut (a link's text left out of the node) is now not found,
 * and that item alone is skipped.
 */
export const nodeText = (node: string): Matcher => (ls, at) => {
  const n = normSpace(node);
  const first = ls[at];
  if (!n || !first) return -1;
  const l0 = normSpace(first.text);
  const cut = cutPrefix(node); // the raw length decides: a cut can end on a space that normalizing drops
  if (l0 === n || (cut !== null && cut !== '' && l0.startsWith(cut))) return at;
  let acc = normSpace(first.text);
  for (let k = at + 1; k < ls.length && k - at < MAX_JOIN && n.startsWith(`${acc} `); k++) {
    acc = `${acc} ${normSpace(ls[k]!.text)}`;
    if (acc === n) return k;
    if (cut !== null && cut !== '' && acc.startsWith(cut)) return k;
  }
  // 12/13, live: `read_page` may join a message's lines with no space at all ("line oneline two"), while the
  // page text keeps them on separate lines. Compare with all whitespace removed, line by line from `at`.
  const sq = (x: string) => x.replace(/\s+/g, '');
  const nq = sq(n), cq = cut !== null && cut !== '' ? sq(cut) : null;
  let accq = sq(first.text);
  for (let k = at + 1; k < ls.length && k - at < MAX_JOIN && accq.length < nq.length && nq.startsWith(accq); k++) {
    accq += sq(ls[k]!.text);
    if (accq === nq) return k;
    if (cq !== null && accq.startsWith(cq)) return k;
  }
  return -1;
};

/** One line shows a node's text: equal (spaces normalized), or, for a node at the cut length, starting with the whole node (H2). */
export function showsNode(line: string, node: string): boolean {
  const l = normSpace(line), n = normSpace(node);
  const cut = cutPrefix(node);
  return n !== '' && (l === n || (cut !== null && cut !== '' && l.startsWith(cut)));
}

/** Each matcher in turn, on consecutive lines. */
export const seq = (...ms: Matcher[]): Matcher => (ls, at) => {
  let k = at - 1;
  for (const m of ms) { k = m(ls, k + 1); if (k < 0) return -1; }
  return k;
};

/** The first matcher that matches. */
export const either = (...ms: Matcher[]): Matcher => (ls, at) => {
  for (const m of ms) { const k = m(ls, at); if (k >= 0) return k; }
  return -1;
};

export type Located = { readonly start: number; readonly end: number };
export type LocateMiss = 'item_text_not_found' | 'item_text_not_unique';

/**
 * Where an item's text is in the page text: the one run of lines the matcher takes that starts
 * in `[from, maxStart]` (after the item before it, and close to it) and ends inside the
 * section's region `[lo, hi)`. None there: not found; two or more: not unique. Matches outside
 * that window (another section, the opened conversation's pane, a copy further down) are never
 * looked at, so a stranger's copies elsewhere can neither stand in for an item nor make it
 * "not unique" (review of #11330, H1 to H3). Uniqueness is also checked for `after` lines past
 * the first hit's end: a copy placed just BEFORE the real lines (in the previous item's note or
 * preview) would otherwise be the one hit in the window, with the real lines right after it.
 */
export function locate(ls: readonly Line[], m: Matcher, from: number, lo = 0, hi = ls.length, maxStart = hi, after = 0): Located | LocateMiss {
  const hits: Located[] = [];
  let bound = maxStart;
  for (let s = Math.max(lo, from); s < hi && s <= bound; s++) {
    const e = m(ls, s);
    if (e >= 0 && e < hi) {
      hits.push({ start: s, end: e });
      bound = Math.max(bound, e + 1 + after);
    }
    if (hits.length > 1) return 'item_text_not_unique';
  }
  const h = hits[0];
  return h && h.start <= maxStart ? h : 'item_text_not_found';
}

/**
 * Review of #11330 (H1, H3): items are located only in their section's own region of the page
 * text, and each one close to the item before it. Before, the whole page was searched and the
 * search start moved to wherever a hit was, so one row found in the opened conversation's
 * pane (text its newest sender controls) pushed every later row out of order, and copies in
 * the pane could make chosen rows "not unique".
 *
 * `lead` is how far after the region start the first item may begin; `slack` how far after an
 * item's located lines the next may begin; `per` is added for every element passed over (an
 * element skipped, or of a kind not read), since its lines lie in between. Further on is not
 * found: that item alone is skipped.
 */
export class TextCursor {
  private from: number;
  private allow: number;
  private readonly ls: readonly Line[];
  private readonly lo: number;
  private readonly hi: number;
  private readonly slack: number;
  private readonly per: number;
  constructor(ls: readonly Line[], region: { lo: number; hi: number } | null, opts: { lead: number; slack: number; per: number }) {
    this.ls = ls;
    this.lo = region ? region.lo : 0;
    this.hi = region ? region.hi : 0; // no region: nothing can be located
    this.from = this.lo;
    this.allow = opts.lead;
    this.slack = opts.slack;
    this.per = opts.per;
  }
  /** An element passed over without locating it. */
  pass(): void { this.allow += this.per; }
  find(m: Matcher): Located | LocateMiss {
    const r = locate(this.ls, m, this.from, this.lo, this.hi, this.from + this.allow, this.slack);
    if (typeof r === 'string') { this.pass(); return r; }
    this.from = r.end + 1;
    this.allow = this.slack;
    return r;
  }
}

// ── Counting skipped items ────────────────────────────────────────────────────────────

export class ItemSkips {
  private readonly m = new Map<ItemSkipCode, number>();
  private readonly section: string;
  constructor(section: string) { this.section = section; }
  add(code: ItemSkipCode): void { this.m.set(code, (this.m.get(code) ?? 0) + 1); }
  get total(): number { let t = 0; for (const v of this.m.values()) t += v; return t; }
  list(): ParseItemSkip[] | undefined {
    return this.m.size ? [...this.m].map(([code, count]) => ({ section: this.section, code, count })) : undefined;
  }
}
