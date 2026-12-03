import type { PageRead, RawItem, RefMaker } from '../../types.ts';
import { deepLink } from '../pages.ts';
import { ItemSkips, TextCursor, descendants, either, exact, isText, nodeText, ownIds, ownLinks, seq, structureTree, structureUnusable, under, type Matcher, type Tree, type TreeNode } from '../structure.ts';
import { footerAt, frameOf, sectionResult, tally, type Line, type SectionParse } from '../text.ts';
import type { PageLayout } from './layout.ts';

// Layout `invitations@2026-12s`: the invitation manager, read STRUCTURE-FIRST, fitted to the real
// structure first captured on 12/2 (late; the capture stays on the founder's machine, every
// fixture here is synthetic in its shape).
//
// The real structure: a `generic "Manage invitations"`, the `Received` and `Sent` tab links in a
// navigation list, the filter chips as checkbox and label pairs (`Focused <n>`, `Verified <n>`,
// `Mutual Connections <n>`), then the received invitations as `listitem` siblings (no `list`
// around them), then a `heading "Suggestions for you"` and the suggestions, each a `link`
// holding a `listitem` with a `Connect` button. Each received invitation's `listitem` holds:
//   - `link "<name>’s profile picture"` to the inviter's `/in/<slug>/` (with the picture);
//   - `generic "wants to connect"`, the head, with `link "View <name>’s profile"` (same href)
//     under it and the name's `generic` under that (sometimes with a badge image);
//   - the headline and the mutual line as `generic`s (and, for some, a `presentation` of
//     avatar `listitem`s);
//   - `button "Ignore an invitation to connect from <name>"` and `button "Accept <name>’s
//     invitation"`, each with its word under it.
// No note, no time node was on the page.
//
// The container: the `listitem`s after the `Manage invitations` node and before the
// suggestions heading, not nested in another `listitem` (the avatars) or in a navigation (the
// tabs). A card must have exactly one `Ignore…` and one `Accept…` button, both naming the
// inviter, Ignore first; anything else is `item_shape`. Suggestions come after their heading:
// never read, whatever their shape.
//
// A card's fields come from its own nodes: the head (`wants to connect`, the name the first text
// node under it; `invited you to follow|subscribe|attend|join …` heads are counted and skipped),
// up to three text nodes before the buttons (headline, mutual line, ...), at most one after them
// (a note: the invitation is then person-written). Its id comes only from the inviter's own
// profile links, bound to the inviter (review of #11330, H4): an own link (not under a text
// node), or the head's own `View <name>’s profile` link, whose name (or a node under it) names
// the inviter, matched on the whole href (F9). None → `item_no_link`; two different →
// `item_link_ambiguous`. A mutual connection's link, or a note's, never names the card. The
// ref is keyed from that path (F6). No arrival time: none was on the page, and the nodes before
// the buttons include the inviter-written headline (H5).
//
// The body: the head line (`<name> wants to connect`, or the name and the phrase on two lines,
// both seen in the real page text), each text node before the buttons, the `Ignore` and
// `Accept` lines, and the note, located in the received section's own region of the page text,
// close to the item before it (H1). The body runs from the head to the note (or to the last
// line before the buttons when there is no note), as the text-first layout cut it.
//
// The older text-first `invitations@2026-12` stays registered behind this layout (fallback):
// when this one does not recognize the structure, it reads the page and the drift line says so.

export const INVITATIONS_2026_12S_MARKERS = {
  /** The node (any role) the received section starts after. */
  header: 'Manage invitations',
  /** Where the received section ends: the suggestions' heading. */
  sectionEnd: /^(?:suggestions for you|people you may know\b.*|more suggestions\b.*)$/i,
  /** The connect head's phrase node; the name is the first text node under it. */
  connectPhrase: 'wants to connect',
  /** Other invitations (page, newsletter, event, group), as a head phrase: counted, skipped. */
  otherPhrase: /^invited you to (follow|subscribe|attend|join)\b/,
  /** The card's buttons, by the start of their accessible names. */
  ignoreButton: /^Ignore\b/,
  acceptButton: /^Accept\b/,
  /** The names LinkedIn gives the inviter's own profile links. */
  inviterLinkNames: (name: string) => [name, `${name}’s profile picture`, `${name}'s profile picture`, `View ${name}’s profile`, `View ${name}'s profile`],
  /** The button words as the page text shows them. */
  buttonLines: ['Ignore', 'Accept'],
  /** The text header the received invitations follow (the page and its two tabs). */
  textHeader: ['Manage invitations', 'Received', 'Sent'],
  /** Lines the first card may start after the header (the filter line, chips); after a located card (a Reply line); per card passed over. */
  lead: 8,
  slack: 3,
  perCard: 12,
  /** A card's own link: the inviter's profile path. Whole href. */
  profileLink: /^(?:https:\/\/www\.linkedin\.com)?\/in\/([A-Za-z0-9_%-]{1,100})\/?$/,
} as const;

const M = INVITATIONS_2026_12S_MARKERS;

const isButton = (re: RegExp) => (n: TreeNode) => n.role === 'button' && n.name !== undefined && re.test(n.name);
const within = (n: TreeNode, role: string) => { for (let a = n.parent; a; a = a.parent) if (a.role === role) return true; return false; };

/**
 * The received section in the structure: its cards (the `listitem`s after the header and before
 * the suggestions heading, not nested in another `listitem` or in a navigation), and whether an
 * Accept button sits anywhere in it. `undefined` without the header.
 */
function receivedSection(tree: Tree): { cards: TreeNode[]; accept: boolean } | undefined {
  const h = tree.nodes.find((n) => n.name === M.header);
  if (!h) return undefined;
  const end = tree.nodes.find((n) => n.index > h.index && n.role === 'heading' && n.name !== undefined && M.sectionEnd.test(n.name) && !within(n, 'listitem'));
  const inSection = (n: TreeNode) => n.index > h.index && (!end || n.index < end.index);
  const cards = tree.nodes.filter((n) => inSection(n) && n.role === 'listitem' && !within(n, 'listitem') && !within(n, 'navigation'));
  return { cards, accept: tree.nodes.some((n) => inSection(n) && isButton(M.acceptButton)(n)) };
}

/**
 * The received invitations' own region of the page text (review of #11330, H1): after the
 * header and its tabs, up to the LAST suggestions heading (a note holding that line comes
 * before it), else the footer. Null without the header (then nothing is located).
 */
function receivedRegion(ls: readonly Line[]): { lo: number; hi: number } | null {
  const [a, b, c] = M.textHeader;
  const h = ls.findIndex((l, x) => l.text === a && ls[x + 1]?.text === b && ls[x + 2]?.text === c);
  if (h < 0) return null;
  const lo = h + 3;
  let hi = -1;
  for (let i = lo; i < ls.length; i++) if (M.sectionEnd.test(ls[i]!.text)) hi = i;
  if (hi < 0) hi = footerAt(ls, lo);
  return { lo, hi: hi < 0 ? ls.length : hi };
}

/**
 * The inviter's own profile links (review of #11330, H4): the card's own links (not under a
 * text node) and the head's own links, whose name, or a node under them, names the inviter.
 * A mutual connection's link, or any other profile link in the card, never names the card.
 */
function inviterLinks(card: TreeNode, head: TreeNode, name: string): TreeNode[] {
  const names = M.inviterLinkNames(name);
  const candidates = new Set([...ownLinks(card), ...descendants(head).filter((n) => n.role === 'link' && n.href !== undefined && !under(n, head, isText))]);
  return [...candidates].filter((l) => names.includes(l.name ?? '') || descendants(l).some((d) => names.includes(d.name ?? '')));
}

/** Whether the structure-first layout can read this page: a structure (usable or not) that shows the received section or its empty state. */
export function recognizeInvitationsStructure(read: PageRead): boolean {
  if (structureUnusable(read.links)) return true; // the section must fail (F10), never fall back around it
  const tree = structureTree(read.links);
  if (!tree) return false;
  const sec = receivedSection(tree);
  if (!sec) return false;
  if (!sec.accept) return !sec.cards.length; // the empty state: no card, no Accept button
  return sec.cards.some((c) => descendants(c).some(isButton(M.acceptButton)));
}

export function parseInvitationsStructure(text: string, now: Date, ref: RefMaker, links: string | undefined): SectionParse & { itemSkips: ItemSkips } {
  const S = 'invitations';
  const skips = new ItemSkips(S);
  const fail = (reason: string) => ({ items: [], itemSkips: skips, ambiguous: { section: S, code: 'parse_ambiguous' as const, reason } });
  if (structureUnusable(links)) return fail('a page structure line that is not one node (the structure is unusable)');
  const tree = structureTree(links);
  if (!tree) return fail('no page structure to read the invitations from');
  const sec = receivedSection(tree);
  if (!sec) return fail('no "Manage invitations" in the page structure');
  if (!sec.cards.length) {
    if (sec.accept) return fail('Accept buttons in the page structure, but no received invitation cards');
    return { items: [], itemSkips: skips };
  }

  const ls = frameOf(text).body;
  const cursor = new TextCursor(ls, receivedRegion(ls), { lead: M.lead, slack: M.slack, per: M.perCard });
  const items: RawItem[] = [];
  const kinds: string[] = [];
  for (const card of sec.cards) {
    const skip = (code: Parameters<ItemSkips['add']>[0]) => { skips.add(code); cursor.pass(); };
    const all = descendants(card);
    const ignore = all.filter(isButton(M.ignoreButton));
    const accept = all.filter(isButton(M.acceptButton));
    if (ignore.length !== 1 || accept.length !== 1 || accept[0]!.index < ignore[0]!.index) { skip('item_shape'); continue; }
    // The card's text nodes, not inside a button or a link (their names are the button's or the link's).
    const texts = all.filter((n) => isText(n) && !under(n, card, (a) => a.role === 'button' || a.role === 'link'));
    const head = texts[0];
    const nameNode = head ? descendants(head).find(isText) : undefined;
    if (!head || !nameNode) { skip('item_shape'); continue; }
    const other = M.otherPhrase.exec(head.name!);
    if (other) { kinds.push(`invite-to-${other[1]}`); cursor.pass(); continue; }
    if (head.name !== M.connectPhrase) { skip('item_shape'); continue; }
    const name = nameNode.name!;
    // Both buttons name the inviter: they act on this card's invitation.
    if (!ignore[0]!.name!.includes(name) || !accept[0]!.name!.includes(name)) { skip('item_shape'); continue; }
    const inHead = new Set(descendants(head));
    const rest = texts.filter((n) => n !== head && !inHead.has(n));
    const before = rest.filter((n) => n.index < ignore[0]!.index);
    const after = rest.filter((n) => n.index > accept[0]!.index);
    const between = rest.filter((n) => n.index > ignore[0]!.index && n.index < accept[0]!.index);
    if (before.length > 3 || after.length > 1 || between.length) { skip('item_shape'); continue; }
    const ids = ownIds(inviterLinks(card, head, name), M.profileLink);
    if (ids.length > 1) { skip('item_link_ambiguous'); continue; }
    if (!ids.length) { skip('item_no_link'); continue; }

    const headLine = either(exact(`${name} ${M.connectPhrase}`), seq(exact(name), exact(M.connectPhrase)));
    const pre: Matcher = seq(headLine, ...before.map((n) => nodeText(n.name!)));
    const note = after[0];
    const whole = seq(pre, exact(M.buttonLines[0]), exact(M.buttonLines[1]), ...(note ? [nodeText(note.name!)] : []));
    const at = cursor.find(whole);
    if (typeof at === 'string') { skips.add(at); continue; }
    const end = note ? at.end : pre(ls, at.start);
    // No arrival time (review of #11330, H5): the nodes before the buttons include the
    // inviter-written headline, so a time-looking one is not trusted. None was seen on a real page.
    items.push({
      kind: 'invite',
      externalRef: ref('invite', `in/${ids[0]!}`),
      body: text.slice(ls[at.start]!.start, ls[end]!.end),
      party: { name },
      deepLink: deepLink('invite'),
      personWritten: !!note,
    });
  }
  const skipped = tally(S, kinds);
  return { items, itemSkips: skips, ...(skipped ? { skipped } : {}) };
}

/** The invitation manager, structure-first (12/2), fitted to its real structure. */
export const INVITATIONS_2026_12S: PageLayout = {
  id: 'invitations@2026-12s',
  page: 'invitations',
  recognize: recognizeInvitationsStructure,
  parse: (_page, read, now, ref) => {
    const r = parseInvitationsStructure(read.pageText, now, ref, read.links);
    const itemSkipped = r.itemSkips.list();
    return { ...sectionResult(r), ...(itemSkipped ? { itemSkipped } : {}) };
  },
};
