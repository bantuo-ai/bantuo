import type { CaptureOffer, InvitationListRead, PageRead, RawItem, RefMaker } from '../../types.ts';
import { deepLink, inviterCaptureOffer, PARTY_PROFILE_LINK, partyProfileId } from '../pages.ts';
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
// T4 P5 (12/3), additions, all from the page's own nodes:
//   - the page field `mutuals` (`yes` or `no`; spec 7.1; in `patternFields`): whether the card
//     shows a mutual line. Taken by structure AND position only (review of #11455, F9): the text
//     nodes before the buttons must be exactly the headline, or exactly the headline and one more,
//     each the card's own direct child with nothing under it. The FIRST is the headline, which the
//     inviter wrote, so it is never read as the mutual line: a headline saying "… is a mutual
//     connection" gives `no`. A SECOND node in the page's mutual form gives `yes`. A note stands
//     after the buttons and is never read for it. Any other shape (no node, three nodes, a nested
//     one, a second node in another form): the field is ABSENT, never `yes`. It is a weak signal
//     all the same: whether a card has a mutual line depends on who the sender is connected to;
//   - `partyRef` (F6): the inviter's profile as the connections page would key it, in one form;
//   - `invitationList` (spec 1.2, "left the manager"): this layout's id, the refs read, the names
//     on the cards read (local only), the cards in the structure, the cards skipped, and the
//     page's own count chip (the first filter chip with a number, a `checkbox` or `label` node
//     before the first card: `Focused <n>`; `Verified` and `Mutual Connections` chips count a
//     subset and are never it). The read is `complete` only when the chip is there, equals the
//     cards, and no card was skipped; the empty state only with its chip saying zero. See
//     `invitesLeftManager`.
//
// Capture of 12/11 (parser-only fix, same layout id): a newsletter invitation card puts a type
// label (`Newsletter • <cadence>`) before its `invited you to subscribe to` head, so the head was
// not the card's first text node and the card was skipped as `item_shape` on every sweep. The
// head may now follow one such label for page invitations only (see `headOf`); the card is
// counted as `invite-to-subscribe`, never read as an item.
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
  /** A mutual line, as the page writes it (a node before the buttons that is not the first). */
  mutual: /^\d{1,5} (?:mutual|shared) connections?$|^.{1,200} (?:is a mutual connection|and \d{1,5} others? mutual connections?)$/i,
  /** The count chip: a filter with a number. */
  countChip: /^(?:all|focused|other|people|invitations|received)\s*\(?(\d{1,4})\)?$/i,
  /** A card's own link: the inviter's profile path, then at most a locale segment and a query (F6). Whole href; group 1 is the id as written. */
  profileLink: PARTY_PROFILE_LINK,
} as const;

/** This layout's id: what `InvitationListRead.layout` says made the refs. */
export const INVITATIONS_2026_12S_ID = 'invitations@2026-12s';

/**
 * The `mutuals` page field of one card, or undefined when the card is not exactly the expected
 * shape (review of #11455, F9). `before` are the card's text nodes before its buttons, outside
 * its head. Guards (each has a test): one or two nodes only; each the card's own direct child
 * with nothing under it; the first is the headline and never the mutual line; the second must
 * have the page's mutual form.
 */
function mutualsOf(card: TreeNode, before: readonly TreeNode[]): 'yes' | 'no' | undefined {
  if (before.length < 1 || before.length > 2) return undefined;
  if (before.some((n) => n.parent !== card || n.children.length > 0)) return undefined;
  if (before.length === 1) return 'no';
  return M.mutual.test(before[1]!.name!) ? 'yes' : undefined;
}

const M = INVITATIONS_2026_12S_MARKERS;

const isButton = (re: RegExp) => (n: TreeNode) => n.role === 'button' && n.name !== undefined && re.test(n.name);
const within = (n: TreeNode, role: string) => { for (let a = n.parent; a; a = a.parent) if (a.role === role) return true; return false; };

/**
 * The received section in the structure: its cards (the `listitem`s after the header and before
 * the suggestions heading, not nested in another `listitem` or in a navigation), and whether an
 * Accept button sits anywhere in it. `undefined` without the header.
 */
function receivedSection(tree: Tree): { cards: TreeNode[]; accept: boolean; count?: number } | undefined {
  const h = tree.nodes.find((n) => n.name === M.header);
  if (!h) return undefined;
  const end = tree.nodes.find((n) => n.index > h.index && n.role === 'heading' && n.name !== undefined && M.sectionEnd.test(n.name) && !within(n, 'listitem'));
  const inSection = (n: TreeNode) => n.index > h.index && (!end || n.index < end.index);
  const cards = tree.nodes.filter((n) => inSection(n) && n.role === 'listitem' && !within(n, 'listitem') && !within(n, 'navigation'));
  // The count chip: the first filter chip with a number before the first card, a chip node of the page's own (never text in a card).
  const first = cards[0];
  const chip = tree.nodes.find((n) => inSection(n) && (!first || n.index < first.index) && (n.role === 'checkbox' || n.role === 'label') && n.name !== undefined && M.countChip.test(n.name));
  const count = chip ? Number(M.countChip.exec(chip.name!)![1]) : undefined;
  return { cards, accept: tree.nodes.some((n) => inSection(n) && isButton(M.acceptButton)(n)), ...(count !== undefined ? { count } : {}) };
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

/**
 * A card's head (capture of 12/11). The card's first text node, as always, EXCEPT for an
 * invitation to a page, newsletter, event or group, whose head may follow one type label (the
 * real newsletter card: a `generic "Newsletter • <cadence>"` before `generic "invited you to
 * subscribe to"`). That second node is the head only when ALL hold: the first is a childless
 * own child of the card (the label); the second is an own child of the card in the other-invite
 * form; and the second holds a link (the page's head carries the inviter's and the target's
 * links). An inviter-written headline is a childless node, so a headline reading "invited you
 * to follow …" never turns a connect card into a counted page invitation. A `wants to connect`
 * head must still be the first text node: no label is ever skipped for it.
 */
function headOf(card: TreeNode, texts: readonly TreeNode[]): TreeNode | undefined {
  const [first, second] = texts;
  if (!first || first.name === M.connectPhrase || M.otherPhrase.test(first.name!)) return first;
  if (second && first.parent === card && first.children.length === 0 && second.parent === card
    && M.otherPhrase.test(second.name!) && descendants(second).some((n) => n.role === 'link')) return second;
  return first;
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

export function parseInvitationsStructure(text: string, now: Date, ref: RefMaker, links: string | undefined): SectionParse & { itemSkips: ItemSkips; list?: InvitationListRead; captureOffers?: CaptureOffer[] } {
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
    // The empty state: complete only when the page's own chip says zero.
    return { items: [], itemSkips: skips, list: { layout: INVITATIONS_2026_12S_ID, refs: [], names: [], cards: 0, skipped: 0, ...(sec.count !== undefined ? { count: sec.count } : {}), complete: sec.count === 0 } };
  }

  const ls = frameOf(text).body;
  const cursor = new TextCursor(ls, receivedRegion(ls), { lead: M.lead, slack: M.slack, per: M.perCard });
  const items: RawItem[] = [];
  const kinds: string[] = [];
  const offers: CaptureOffer[] = [];
  for (const card of sec.cards) {
    const skip = (code: Parameters<ItemSkips['add']>[0]) => { skips.add(code); cursor.pass(); };
    const all = descendants(card);
    const ignore = all.filter(isButton(M.ignoreButton));
    const accept = all.filter(isButton(M.acceptButton));
    if (ignore.length !== 1 || accept.length !== 1 || accept[0]!.index < ignore[0]!.index) { skip('item_shape'); continue; }
    // The card's text nodes, not inside a button or a link (their names are the button's or the link's).
    const texts = all.filter((n) => isText(n) && !under(n, card, (a) => a.role === 'button' || a.role === 'link'));
    const head = headOf(card, texts);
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
    const mutuals = mutualsOf(card, before);
    // F6: the party as the connections page keys it, in one form. Absent when the id is not one `profileId` reads.
    const party = partyProfileId(`/in/${ids[0]!}/`);
    // C5-1 (capture only): the inviter's profile, from that same id and nothing else.
    const externalRef = ref('invite', `in/${ids[0]!}`);
    const offer = inviterCaptureOffer(externalRef, party);
    if (offer) offers.push(offer);
    items.push({
      kind: 'invite',
      externalRef,
      body: text.slice(ls[at.start]!.start, ls[end]!.end),
      party: { name },
      deepLink: deepLink('invite'),
      personWritten: !!note,
      ...(mutuals !== undefined ? { patternFields: { mutuals } } : {}),
      ...(party !== null ? { partyRef: ref('connection', `in/${party}`) } : {}),
    });
  }
  const skipped = tally(S, kinds);
  const list: InvitationListRead = {
    layout: INVITATIONS_2026_12S_ID, refs: items.map((i) => i.externalRef), names: items.map((i) => i.party.name!), cards: sec.cards.length, skipped: skips.total,
    ...(sec.count !== undefined ? { count: sec.count } : {}),
    complete: sec.count !== undefined && sec.count === sec.cards.length && skips.total === 0,
  };
  return { items, itemSkips: skips, list, ...(skipped ? { skipped } : {}), ...(offers.length ? { captureOffers: offers } : {}) };
}

/** The invitation manager, structure-first (12/2), fitted to its real structure. */
export const INVITATIONS_2026_12S: PageLayout = {
  id: INVITATIONS_2026_12S_ID,
  page: 'invitations',
  recognize: recognizeInvitationsStructure,
  parse: (_page, read, now, ref) => {
    const r = parseInvitationsStructure(read.pageText, now, ref, read.links);
    const itemSkipped = r.itemSkips.list();
    return { ...sectionResult(r), ...(itemSkipped ? { itemSkipped } : {}), ...(r.list ? { invitationList: r.list } : {}), ...(r.captureOffers ? { captureOffers: r.captureOffers } : {}) };
  },
};
