import { describe, expect, it } from 'vitest';
import {
  connectionsPage, node, parseConnections, parsePage, PLANTED_CONNECTIONS, PLANTED_PAGES, plantedConnections, START_PAGES, structureNodes, structureTree, URLS,
} from '../src/linkedin/index.ts';
import { keyedRef } from '../src/index.ts';
import type { PageRead } from '../src/types.ts';

// 12/13: an attribute value holding escaped quotes. On 5 of ~22 scheduled sweeps the connections
// page was refused as `parse_ambiguous` ("a page structure line that is not one node"), then as a
// possible wall: ONE structure line of ~340 was a LinkedIn people-search link whose href carries a
// JSON-like list in its query (`[\"…\"]`), and the strict attribute grammar (no quote or backslash
// in a value) made the whole structure unusable. Attribute values are now the name's escaped
// string; an href holding any backslash is withheld (the node has no href). Every fixture below
// is made up in the shape of that line: no name, id or address from a captured page.

const NOW = new Date('2026-12-13T12:00:00Z');
const REF = keyedRef(new Uint8Array(32).fill(5));

/** The search link's href as the tool writes it: the query's quotes escaped. Made up. */
const SEARCH_HREF = 'https://www.linkedin.com/search/results/people/?connectionOf=[\\"madeup-ACoAAMadeUp0\\"]&origin=MADEUP_CANNED_SEARCH';
/** The search link's line: a link named with two words, its href escaped. */
const searchLine = (indent: number, ref: number, name = 'Quinn Madeup') => `${' '.repeat(indent)}link "${name}" [ref_${ref}] href="${SEARCH_HREF}"`;

describe('an attribute value with escaped quotes (12/13)', () => {
  it('the search link is one node: its role and name kept, its href WITHHELD (never unescaped, never a profile link)', () => {
    expect(structureNodes(searchLine(3, 7))).toEqual([{ indent: 3, role: 'link', name: 'Quinn Madeup' }]);
    // The same with a second attribute after it, and with no name.
    expect(structureNodes(`  link [ref_7] href="${SEARCH_HREF}" type="button"`)).toEqual([{ indent: 2, role: 'link' }]);
    // A backslash-free href is read exactly as before.
    expect(structureNodes('  link "More filters" [ref_7] href="https://www.linkedin.com/search/results/people/?network=F"'))
      .toEqual([{ indent: 2, role: 'link', name: 'More filters', href: 'https://www.linkedin.com/search/results/people/?network=F' }]);
  });

  it('GUARD (withheld): an href holding any escape is no href; an escaped backslash too', () => {
    for (const href of ['/in/madeup-a\\"b/', '/in/madeup-a\\\\b/', '\\"/in/madeup-a/\\"']) {
      const nodes = structureNodes(`  link [ref_7] href="${href}"`);
      expect(nodes).toEqual([{ indent: 2, role: 'link' }]);
    }
  });

  it('GUARD (one href): a line with two href attributes gives no href, never the first or the last', () => {
    expect(structureNodes('  link [ref_7] href="/in/madeup-a/" href="/in/madeup-b/"')).toEqual([{ indent: 2, role: 'link' }]);
    // Another attribute whose value mentions an href is not an href.
    expect(structureNodes('  link [ref_7] title="see href=\\"/in/madeup-b/\\"" href="/in/madeup-a/"')).toEqual([{ indent: 2, role: 'link', href: '/in/madeup-a/' }]);
  });

  it('the value grammar is the name\'s: an unescaped quote ends a value; anything left that is not an attribute makes the line no node (F10)', () => {
    expect(structureNodes('  link [ref_7] href="/x/" junk')).toBeNull();
    expect(structureNodes('  link [ref_7] href="/x/"y"')).toBeNull();
    expect(structureNodes('  link [ref_7] href="/x/\\"')).toBeNull();
    expect(structureNodes('  link [ref_7] href="/x/" [ref_8]')).toBeNull();
    expect(structureNodes(`${searchLine(2, 7)} [ref_8] href="/in/madeup-b/"`)).toBeNull();
  });
});

// ── An adversary who controls a name ──────────────────────────────────────────────────
//
// A stranger controls their own name, and names sit in nodes on every LinkedIn page this pack
// reads (`structureNodes` is shared by every layout). Two models of the tool's escaping:
// BOTH (backslash and quote, as the planted pages and `node()` write it) and QUOTES (only the
// quote: the weaker tool, where a stranger's backslash goes through raw). Under either, a hostile
// name must never give a node an href it did not have, split into two nodes, or change another
// line's node. The only allowed outcomes for its line: the node with its tail's own href (or
// none), or the whole structure unusable (null, fail closed).

const EVIL = 'https://www.linkedin.com/in/madeup-evil/';
const HOSTILE = [
  `Evil" [ref_9] href="${EVIL}`,
  `Evil" [ref_9] href="${EVIL}" type="button`,
  'Evil" [ref_9] href=',
  'Evil" [ref_9] title=',
  `Evil\\" [ref_9] href="${EVIL}`,
  'Evil\\" [ref_9] href=',
  `Evil\\\\" [ref_9] href=\\"${EVIL}\\"`,
  `Evil" [ref_9]\n  link [ref_10] href="${EVIL}`,
  `${'w'.repeat(95)}" [ref_9] href="${EVIL}`,
  `${'w'.repeat(98)}" [ref_9] href="${EVIL}`,
  `${'w'.repeat(98)}\\" [ref_9] href=`,
  `Evil" [ref_9] href="${SEARCH_HREF}`,
];
const escBoth = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const escQuotes = (s: string) => s.replace(/"/g, '\\"');
/** The tool cuts a long name at about 100 characters, after escaping. */
const cut100 = (s: string) => s.slice(0, 100);
const TAILS: ReadonlyArray<{ attrs: string; href?: string }> = [
  { attrs: '' },
  { attrs: ' href="/in/madeup-real/"', href: '/in/madeup-real/' },
  { attrs: ' href="/in/madeup-real/" type="button"', href: '/in/madeup-real/' },
  { attrs: ' type="button" href="/in/madeup-real/"', href: '/in/madeup-real/' },
  { attrs: ` href="${SEARCH_HREF}"` },
  { attrs: ` href="" title="${'Evil'}"`, href: '' },
];
const BEFORE = '  generic "before" [ref_1]';
const AFTER = '  link [ref_4] href="/in/madeup-other/"';

describe('GUARD: a hostile name can never become an href, split into two nodes, or change another node', () => {
  for (const [model, esc] of [['BOTH', escBoth], ['QUOTES', escQuotes]] as const) {
    for (const cutIt of [false, true]) {
      it(`${model} escaping${cutIt ? ', cut at 100' : ''}: every hostile name, every tail`, () => {
        for (const raw of HOSTILE) {
          for (const tail of TAILS) {
            const name = cutIt ? cut100(esc(raw)) : esc(raw);
            const line = `    link "${name}" [ref_3]${tail.attrs}`;
            const nodes = structureNodes([BEFORE, ...line.split('\n'), AFTER].join('\n'));
            const ctx = `${model} ${cutIt} ${JSON.stringify(raw)} ${JSON.stringify(tail.attrs)}`;
            if (nodes === null) continue; // fail closed: the section that needed it is parse_ambiguous
            expect(nodes, ctx).toHaveLength(3);
            expect(nodes[0], ctx).toEqual({ indent: 2, role: 'generic', name: 'before' });
            expect(nodes[2], ctx).toEqual({ indent: 2, role: 'link', href: '/in/madeup-other/' });
            const n = nodes[1]!;
            expect(n.role, ctx).toBe('link');
            expect(n.indent, ctx).toBe(4);
            // The node's href is its tail's own, or none: never anything the name wrote.
            if (tail.href === undefined) expect(n.href, ctx).toBeUndefined();
            else expect(n.href, ctx).toBe(tail.href);
            expect(JSON.stringify(nodes), ctx).not.toMatch(/"href":"[^"]*(?:evil|ref_)/);
          }
        }
      });
    }
  }

  it('BOTH escaping (the tool as the planted pages write it): every one-line hostile name reads back as itself, whole, on one node', () => {
    for (const raw of HOSTILE.filter((h) => !h.includes('\n'))) {
      for (const tail of TAILS) {
        const nodes = structureNodes(`    link "${escBoth(raw)}" [ref_3]${tail.attrs}`);
        expect(nodes, raw).toEqual([{ indent: 4, role: 'link', name: raw, ...(tail.href !== undefined ? { href: tail.href } : {}) }]);
      }
    }
  });

  it('QUOTES escaping: a stranger\'s raw backslash before a quote closes the name early, and the line is then no node (fail closed), never an href', () => {
    for (const raw of [`Evil\\" [ref_9] href="${EVIL}`, 'Evil\\" [ref_9] href=', 'Evil\\" [ref_9] title=']) {
      for (const tail of TAILS) expect(structureNodes(`    link "${escQuotes(raw)}" [ref_3]${tail.attrs}`), `${raw} ${tail.attrs}`).toBeNull();
    }
  });

  it('the cut-escape rule (H6) still reads a name cut right after an escape, with an escaped href after it withheld', () => {
    const w = 'w'.repeat(98);
    expect(structureNodes(`  generic "${w}\\" [ref_4]`)).toEqual([{ indent: 2, role: 'generic', name: w }]);
    expect(structureNodes(`  link "${w}\\" [ref_4] href="/in/madeup-real/"`)).toEqual([{ indent: 2, role: 'link', name: w, href: '/in/madeup-real/' }]);
    expect(structureNodes(`  link "${w}\\" [ref_4] href="${SEARCH_HREF}"`)).toEqual([{ indent: 2, role: 'link', name: w }]);
    expect(structureNodes('  generic "short\\" [ref_4]')).toBeNull();
    // A hostile tail after a cut is as dead as anywhere.
    expect(structureNodes(`  link "${w}\\" [ref_4] href=\\"${EVIL}\\"`)).toBeNull();
    // The plain form is tried first: an escaped quote inside a long name is the name's own text.
    expect(structureNodes(`  link "${w}\\" [ref_9] href=" [ref_4] href="/in/madeup-real/"`)).toEqual([{ indent: 2, role: 'link', name: `${w}" [ref_9] href=`, href: '/in/madeup-real/' }]);
  });

  it('every planted page, with a hostile name put in each of its named nodes in turn, keeps every href and every other node', () => {
    const pages = [PLANTED_PAGES[URLS.invitations]!, PLANTED_PAGES[URLS.notifications]!, PLANTED_PAGES[URLS.messaging]!, plantedConnections()];
    const raw = `Evil" [ref_9] href="${EVIL}`;
    for (const read of pages) {
      const lines = read.links!.split('\n');
      const clean = structureNodes(read.links)!;
      expect(clean).not.toBeNull();
      lines.forEach((l, i) => {
        const m = /^(\s*[a-z]+) "(?:[^"\\]|\\.)*"( \[ref_\d+\].*)$/.exec(l);
        if (!m) return;
        const forged = [...lines.slice(0, i), `${m[1]} "${escBoth(raw)}"${m[2]}`, ...lines.slice(i + 1)].join('\n');
        const got = structureNodes(forged)!;
        expect(got).toHaveLength(clean.length);
        const k = got.findIndex((n, j) => n.name !== clean[j]!.name);
        expect(got.map((n, j) => (j === k ? { ...n, name: clean[j]!.name } : n))).toEqual(clean);
        expect(got.filter((n) => n.href === EVIL)).toEqual([]);
      });
    }
  });
});

// ── The connections page with the search link present ─────────────────────────────────

const CONN = connectionsPage();
const withLine = (read: PageRead, after: string | RegExp, add: string): PageRead => {
  const lines = read.links!.split('\n');
  const at = lines.findIndex((l) => (typeof after === 'string' ? l.includes(after) : after.test(l)));
  expect(at).toBeGreaterThanOrEqual(0);
  return { ...read, links: [...lines.slice(0, at + 1), add, ...lines.slice(at + 1)].join('\n') };
};

describe('connections@2026-12s with a people-search link on the page (12/13)', () => {
  const P = plantedConnections();
  const clean = parsePage(CONN, P, NOW, REF);

  it('the page with the link reads exactly as without it, wherever the link sits among the heading\'s siblings; the link is no connection', () => {
    expect(clean.ambiguous).toBeUndefined();
    expect(clean.connections!.rows).toHaveLength(PLANTED_CONNECTIONS.length);
    const placements = [
      withLine(P, 'More filters', searchLine(3, 9001)),
      // Right after a row's more-actions button, before the next divider.
      withLine(P, `More for ${PLANTED_CONNECTIONS[1]!.name}`, searchLine(3, 9001)),
      // After the last row.
      withLine(P, `More for ${PLANTED_CONNECTIONS.at(-1)!.name}`, searchLine(3, 9001)),
      // Elsewhere on the page, outside the list.
      withLine(P, /complementary "Aside"/, searchLine(2, 9001)),
    ];
    for (const read of placements) {
      expect(structureNodes(read.links)).not.toBeNull();
      const r = parsePage(CONN, read, NOW, REF);
      expect(r.ambiguous).toBeUndefined();
      expect(r.layout).toBe('connections@2026-12s');
      expect(r.layoutDrift).toBeUndefined();
      expect(r.connections).toEqual(clean.connections);
      expect(r.outcomeRows).toEqual(clean.outcomeRows);
      expect(r.itemSkipped).toBeUndefined();
      expect(r.connections!.rows.map((x) => x.name)).not.toContain('Quinn Madeup');
    }
  });

  it('a search link inside a row\'s name link makes that row no row (skipped and counted), never a connection; under a text node it is not read at all', () => {
    const name = PLANTED_CONNECTIONS[2]!.name;
    const read = withLine(P, new RegExp(`^ {4}generic "${name}" \\[ref_\\d+\\]$`), searchLine(4, 9001));
    const r = parseConnections(read.links, REF);
    expect(r.ambiguous).toBeUndefined();
    expect(r.connections!.rowsSkipped).toBe(1);
    expect(r.connections!.rows.map((x) => x.name)).toEqual(PLANTED_CONNECTIONS.filter((c) => c.name !== name).map((c) => c.name));
    const underText = withLine(P, new RegExp(`^ {4}generic "${name}" \\[ref_\\d+\\]$`), searchLine(5, 9001));
    expect(parseConnections(underText.links, REF).connections).toEqual(clean.connections);
  });

  it('a hostile row name (a stranger\'s own name) is read as that row\'s name, whole; the row\'s ref is still its own profile\'s', () => {
    const hostile = `Evil" [ref_9] href="${EVIL}`;
    const rows = PLANTED_CONNECTIONS.map((c, i) => (i === 1 ? { ...c, name: hostile } : c));
    const read = withLine(plantedConnections(rows), 'More filters', searchLine(3, 9001));
    const r = parsePage(CONN, read, NOW, REF);
    expect(r.ambiguous).toBeUndefined();
    expect(r.connections!.rows[1]).toEqual({ ref: REF('connection', `in/${PLANTED_CONNECTIONS[1]!.slug}`), name: hostile, dateText: PLANTED_CONNECTIONS[1]!.date });
    expect(r.connections!.rows.map((x) => x.ref)).not.toContain(REF('connection', 'in/madeup-evil'));
    expect(r.outcomeRows!.map((o) => o.itemRef)).not.toContain(REF('invite', 'in/madeup-evil'));
    // The tree has no node with the forged href anywhere.
    expect(structureTree(read.links)!.nodes.some((n) => n.href === EVIL)).toBe(false);
  });

  it('the other layouts read their planted pages as before with the search link added at their top', () => {
    const [INVP, NOTP, MSGP] = START_PAGES;
    for (const [page, read] of [[INVP!, PLANTED_PAGES[URLS.invitations]!], [NOTP!, PLANTED_PAGES[URLS.notifications]!], [MSGP!, PLANTED_PAGES[URLS.messaging]!]] as const) {
      const lines = read.links!.split('\n');
      const withSearch = { ...read, links: [lines[0]!, searchLine(1, 9001), ...lines.slice(1)].join('\n') };
      const before = parsePage(page, read, NOW, REF);
      const after = parsePage(page, withSearch, NOW, REF);
      expect(after.ambiguous).toEqual(before.ambiguous);
      expect(after.items).toEqual(before.items);
    }
  });
});

// `node()` writes a name the way the planted pages model the tool: backslash and quote escaped.
it('node() and structureNodes agree on a name holding quotes and backslashes', () => {
  const raw = 'a "b" \\c\\';
  expect(structureNodes(node(2, 'generic', 1, raw))).toEqual([{ indent: 2, role: 'generic', name: raw }]);
});
