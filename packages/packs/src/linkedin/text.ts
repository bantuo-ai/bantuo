import type { ParseAmbiguity, ParseResult, ParseSkip, RawItem } from '../types.ts';

/**
 * The parsers' shared machinery, independent of any one LinkedIn layout: lines with their
 * offsets (so every body is an exact slice of the page text), the page text tool's frame, the
 * footer, relative times, the `read_page` structure, the node-prefix witness, and the
 * fail-closed section result (`parse_ambiguous`). The layout modules (`layouts/`) hold what is
 * specific to one layout of one page: its markers and its extraction rules.
 */

export interface Line { readonly text: string; readonly start: number; readonly end: number }

/** The page's non-empty lines, trimmed, with their offsets in the original text. */
export function linesOf(text: string): Line[] {
  const out: Line[] = [];
  let pos = 0;
  for (const raw of text.split('\n')) {
    const lead = raw.length - raw.trimStart().length;
    const t = raw.trim();
    if (t) out.push({ text: t, start: pos + lead, end: pos + lead + t.length });
    pos += raw.length + 1;
  }
  return out;
}

/**
 * The page text tool frames the page: a header of `Title: …`, `URL: …` (where the tab ended,
 * after any redirect), `Source element: …`, then a `---` line; the page follows. The header is
 * the tool's own, written before any page text, so the parsers take the title and URL from it
 * and read the page from the line after `---`. Text with no such header is all page.
 */
export interface PageFrame {
  readonly title?: string;
  readonly url?: string;
  readonly body: Line[];
}

const FRAME_HEADER_MAX = 6;

export function frameOf(text: string): PageFrame {
  const ls = linesOf(text);
  if (!ls[0]?.text.startsWith('Title:')) return { body: ls };
  const sep = ls.findIndex((l, i) => i < FRAME_HEADER_MAX && l.text === '---');
  if (sep < 0) return { body: ls };
  let title: string | undefined;
  let url: string | undefined;
  for (const l of ls.slice(0, sep)) {
    if (l.text.startsWith('Title:')) title = l.text.slice('Title:'.length).trim();
    else if (l.text.startsWith('URL:')) url = l.text.slice('URL:'.length).trim();
  }
  return { ...(title !== undefined ? { title } : {}), ...(url ? { url } : {}), body: ls.slice(sep + 1) };
}

/** Index of the page footer (an `About` line, then `Accessibility`) at or after `from`, or -1. */
export function footerAt(ls: readonly Line[], from: number): number {
  for (let i = from; i + 1 < ls.length; i++) if (ls[i]!.text === 'About' && ls[i + 1]!.text === 'Accessibility') return i;
  return -1;
}

const RELATIVE = /^(\d{1,3})\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|wk|wks|weeks?|mo|months?|y|yr|yrs|years?)(\s+ago)?$/i;
const UNIT_MS: Record<string, number> = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3, mo: 30 * 86400e3, y: 365 * 86400e3 };

/** A relative time ("3h", "2 days ago", "Yesterday") as an ISO timestamp, or null. */
export function relativeTime(s: string, now: Date): string | null {
  const t = s.trim().toLowerCase();
  if (t === 'just now' || t === 'today' || t === 'now') return now.toISOString();
  if (t === 'yesterday') return new Date(now.getTime() - 86400e3).toISOString();
  const m = RELATIVE.exec(t);
  if (!m) return null;
  const u = m[2]!.toLowerCase();
  const unit = u.startsWith('mo') ? 'mo' : u.startsWith('mi') || u === 'm' ? 'm' : u[0]!;
  const ms = UNIT_MS[unit];
  return ms === undefined ? null : new Date(now.getTime() - Number(m[1]) * ms).toISOString();
}

/** One section's items, or why the section was dropped. */
export interface SectionParse {
  readonly items: RawItem[];
  readonly ambiguous?: ParseAmbiguity;
  readonly skipped?: ParseSkip[];
}

/** A section's parse as a page's parse result. */
export const sectionResult = (r: SectionParse): ParseResult => ({
  items: r.items, follow: [],
  ...(r.ambiguous ? { ambiguous: [r.ambiguous] } : {}),
  ...(r.skipped ? { skipped: r.skipped } : {}),
});

export const drop = (section: string, reason: string): SectionParse => ({ items: [], ambiguous: { section, code: 'parse_ambiguous', reason } });

export function tally(section: string, whats: readonly string[]): ParseSkip[] | undefined {
  if (!whats.length) return undefined;
  const m = new Map<string, number>();
  for (const w of whats) m.set(w, (m.get(w) ?? 0) + 1);
  return [...m].map(([what, count]) => ({ section, what, count }));
}

export const normSpace = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Whether a page-text line starts with a node's name from the page structure, compared on
 * the node's first NODE_PREFIX characters. `read_page` cuts long names (about 100
 * characters), and on the real list (12/2) a preview holding a link read differently in the
 * structure after the link (the link's text left out), so only the opening is compared. It
 * must still be a real prefix: at least 20 characters, or the whole line.
 */
const NODE_PREFIX = 40;
export function lineStartsWithNode(line: string, node: string): boolean {
  const a = normSpace(line), b = normSpace(node).slice(0, NODE_PREFIX);
  return b.length > 0 && b.length >= Math.min(a.length, 20) && a.startsWith(b);
}

// ── The page structure (`read_page`) ──────────────────────────────────────────────────
//
// One node per line: indentation, a role, an optional quoted name (inner quotes escaped as
// \"), a `[ref_N]` and attributes such as `href="…"`. On the real pages (12/2) every name sat
// on one line, so text someone else wrote (a comment, a preview) is always INSIDE one node's
// quoted name: it can never add a node, a card boundary or a row.
//
// Second security review (12/2, F10): that "always on one line" was seen, not guaranteed. If
// `read_page` ever emitted a raw newline inside a quoted name, the rest of the name would sit
// on lines of its own, and a parser that skipped lines it could not read would take a
// stranger's text after the break as nodes (a forged row). So a structure is all or nothing:
// every non-empty line before the tool's trailer must parse as one node, or the structure is
// unusable (`null`) and the section that needed it is `parse_ambiguous`. The trailer is the
// tool's own: from a line `Viewport: <w>x<h>` (or `Tab Context:`) on, never read as nodes. A
// name split by a raw newline leaves a broken first line (an open quote, inner quotes
// escaped), so the structure is refused before any trailer could be forged.

export interface StructureNode {
  readonly indent: number;
  readonly role: string;
  readonly name?: string;
  readonly href?: string;
}

// Review of #11330 (H6, P3): what follows `[ref_N]` must be attributes only, each ` key="value"`,
// to the end of the line. A line with anything else there (a stray quote, a second `[ref_N]`) is
// not one node, so the structure is unusable (F10): text that escaped its name can never become
// an attribute (an href) of a node.
//
// 12/13 (5 of ~22 sweeps refused the connections page): an attribute value is the same escaped
// string a name is (`\"` inside it), because the tool escapes quotes inside an attribute value as
// it does inside a name. A LinkedIn people-search link carries a JSON-like list in its query
// (`?<param>=[\"<id>\"]&origin=…`), and before this one such link made the whole structure
// unusable. The value grammar is the name's: a quote ends a value only when no backslash escapes
// it, and each backslash takes the one character after it. So the line still splits one way only.
//
// Why this cannot let a name become an attribute (a test for each, broken on purpose in the PR):
//   - The name grammar is unchanged and unambiguous, and it is tried first: a name ends at its
//     first unescaped quote. Every quote a stranger writes in a name is escaped by the tool, so
//     their text never holds the `="` that opens an attribute; the only quotes after the name are
//     the tool's own, in pairs.
//   - An href whose value holds ANY backslash is WITHHELD: the node keeps its role and name and
//     has no href. So every href this parser can return is a backslash-free value, exactly the set
//     the strict grammar returned before: no href was added, none is unescaped (nothing guessed
//     about how the tool escapes), and a link that needed escaping is never a profile link.
//   - A line with two `href` attributes gives no href (never "the first one").
const VALUE = '"(?:[^"\\\\]|\\\\.)*"';
const ATTRS = `((?: [a-z][a-z-]*=${VALUE})*)`;
/** One attribute of a matched ATTRS run, in order: key, raw (still escaped) value. */
const ATTR = / ([a-z][a-z-]*)="((?:[^"\\]|\\.)*)"/y;
const NODE = new RegExp(`^(\\s*)([a-z]+)(?: "((?:[^"\\\\]|\\\\.)*)")? \\[ref_\\d+\\]${ATTRS}$`);
/**
 * H6: `read_page` cuts a long name at about 100 characters. If it cuts AFTER escaping, a quote
 * at the cut leaves the name ending in a lone backslash (`…\" [ref_N]`), which the strict form
 * reads as an escaped quote and the line as no node: one stranger's quote near character 100
 * would make the whole structure unusable. So a name of at least NAME_CUT_MIN escaped
 * characters that ends in one lone backslash right before its closing quote is read as cut
 * there (the backslash dropped). The attributes after it are read exactly as on any line. It is
 * tried only when the plain form does not match.
 */
const NODE_CUT_ESCAPE = new RegExp(`^(\\s*)([a-z]+) "((?:[^"\\\\]|\\\\.)*)\\\\" \\[ref_\\d+\\]${ATTRS}$`);
const NAME_CUT_MIN = 95;
/** Where the tool's trailer starts: nothing from this line on is structure. */
const TRAILER = /^(?:Viewport: \d+x\d+|Tab Context:)$/;

/** A line read as a name cut right after an escape (H6), or null. */
function cutEscape(line: string): RegExpExecArray | null {
  const m = NODE_CUT_ESCAPE.exec(line);
  return m && m[3]!.length + 1 >= NAME_CUT_MIN ? m : null;
}

/** The structure's nodes, in order; null when any line before the trailer is not one node (unusable). */
export function structureNodes(links: string | undefined): StructureNode[] | null {
  const out: StructureNode[] = [];
  for (const line of (links ?? '').split('\n')) {
    if (!line.trim()) continue;
    if (TRAILER.test(line.trim())) break;
    const m = NODE.exec(line) ?? cutEscape(line);
    if (!m) return null;
    const href = hrefOf(m[4]!);
    out.push({
      indent: m[1]!.length, role: m[2]!,
      ...(m[3] !== undefined ? { name: m[3].replace(/\\(.)/g, '$1') } : {}),
      ...(href !== undefined ? { href } : {}),
    });
  }
  return out;
}

/**
 * The href of a node's attribute run (already matched as ATTRS), or undefined: none, more than
 * one, or a value holding a backslash (an escape: withheld, never unescaped or guessed).
 */
function hrefOf(attrs: string): string | undefined {
  const hrefs: string[] = [];
  ATTR.lastIndex = 0;
  for (let a = ATTR.exec(attrs); a; a = ATTR.exec(attrs)) if (a[1] === 'href') hrefs.push(a[2]!);
  return hrefs.length === 1 && !hrefs[0]!.includes('\\') ? hrefs[0] : undefined;
}
