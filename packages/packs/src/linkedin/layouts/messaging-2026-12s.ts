import type { MarkedRead, OutcomeRow, PageSpec, ParseAmbiguity, ParseResult, RawItem, RefMaker } from '../../types.ts';
import { deepLink, outcomeReadOffer, ownPreview, threadSearchPage } from '../pages.ts';
export { searchableName } from '../pages.ts';
import { ItemSkips, TextCursor, exact, isText, nodeText, ownIds, ownLinks, seq, showsNode, structureTree, structureUnusable, type Matcher, type Tree, type TreeNode } from '../structure.ts';
import type { Line } from '../text.ts';
import { frameOf, normSpace } from '../text.ts';
import type { PageLayout } from './layout.ts';
import { openedThread } from './thread-pane-2026-12s.ts';

// Layout `messaging@2026-12s`: the messaging list, read STRUCTURE-FIRST (founder decision 12/2).
//
// The container: the first `list` after the `Messaging` heading in the page structure. The
// items: that list's `listitem` children, one per conversation row. A row's fields come from
// its own nodes: its text nodes (named generics) are name, date and preview, and an unread row
// also carries an `Unread messages` node (the real list of 12/2: listitem > button > generic
// name, date, preview, all 20 rows). A row's thread id comes only from the row's OWN link
// (`ownLinks`: not nested under a text node), matched on the whole href (F9); the real list
// showed none, so a row without one is keyed by name (`ref`), as before. Two different ids:
// the row is skipped (`item_link_ambiguous`).
//
// The page text is used only for the body: each row's lines (the name exactly, the date
// exactly, the preview as its node shows it, and the unread count line when the structure
// marks it unread) must be found exactly once in the page text, after the row before it. Else
// the row is skipped (`item_text_*`). Anything else the text holds (more rows than the
// structure lists, the opened conversation's pane, its header, a footer in another place) is
// simply not read: it is no element of the list.
//
// Per item: a row that is not a conversation row (no date where its shape puts it, more text
// nodes than a row has, a name or preview shaped like row structure) is skipped (`item_shape`).
// Rows that are not DMs (sponsored, no message yet) are counted in `skipped`. B1b (12/10): a
// row's kind never comes from its preview text; InMail and `Draft: ` rows are ordinary rows.
// B1 (12/10): a sponsored row on the real list carries a `Sponsored` badge as its preview
// node's one child (four text nodes), and the page text shows `Sponsored <preview>` on one
// line. Before, that row failed the shape check (`item_shape`) on every sweep. Now the badge
// makes it `sponsored` (counted, never an item); its body is located like any row's.
// Read rows whose last speaker cannot be told are `speaker_unknown`. `last-speaker` stays
// labelled as INFERRED (F14).
//
// 12/11 (founder decisions; the capture of 12/11 showed the `You:` marker is TEXT ONLY, the start
// of the preview node's name, and the list rows carry no link or id at all):
//   - a READ row whose preview starts `You: ` (or `You sent`) is no longer dropped as `self_last`:
//     it is an item (and a card), under a ref family of its own, so the conversation's item and
//     its outcome watch are untouched. A few extra cards for threads already answered is the
//     accepted cost. No read before the card confirms it: the one read that confirms the
//     person's own message by structure (the outcome read, `expect: 'self'`) needs a ruling's
//     binding and anchor, and runs after the sweep's cards are made;
//   - an UNREAD row is never `self`, whatever its preview says (`lastSpeaker`);
//   - rows that share a name are each kept as an item, by slot (`RawItem.refSlots`), never
//     dropped together as `duplicate_ref`.
// Fix round (founder decision "bounded"): a "You:" row's item carries `seenUnder` and is only a
// candidate; the edge cards it only for a conversation never stored, after its first sweep, at
// most three a sweep (`edge/src/selfrows.ts`), and counts every other one as `self_last`. A
// same-name row carries the page field `same-name: yes`, for the card's line and for the edge's
// SENDER_UNVERIFIED check.
//
// The section fails (`parse_ambiguous`) only when there is no usable structure (none, or F10:
// a line that is not one node), or no `Messaging` heading with a list after it.
//
// T4 P5 (12/3): the list also yields OUTCOME ROWS (`outcomeRows`, never items), for a 1:1
// conversation with a person only (not sponsored or a group):
//   - `replied`, basis `list`: the row's preview STARTS with the page's own-word marker (`You: `
//     or `You sent`). The preview is the page text's lines that show the row's preview node. The masked
//     capture of 12/3 shows the marker is the start of the preview node's name, not a node of
//     its own, so it is still an inference (the other person can open a message with those
//     words: F14). That is why basis `list` is recorded and never confirms (F3). A preview that
//     merely holds the marker further in is the other person's text and makes no such row;
//   - `no-reply`, basis `list`, `dueGated`: the other person's message is the row's last. It is
//     an outcome only when the edge reads it after the ruling's due date, unchanged.
// A row whose name another row of the list shares gets no outcome row when it is keyed by name
// (the two rows would share one ref). An outcome row is exactly its scalar fields (review of
// #11455, F5). The page that could confirm a `replied` row is offered apart from it, in
// `confirmPages` under the row's item ref (it holds the sender's name, the search address and the
// preview, which stay on the machine): only when the row is one a search can open and its preview
// is the `You: ` form with text after it. The offer has no binding and is not readable as it
// stands (F4): the edge builds the page to read from its stored binding.

export const MESSAGING_2026_12S_MARKERS = {
  heading: 'Messaging',
  /** Folder tabs after the heading in the page text (recognition only). */
  folders: /^(?:focused|other|jobs|unread|my connections|inmail|starred|archived|spam|sent|drafts)$/i,
  /** A row's date node. */
  date: /^(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:, \d{4})?|\d{1,2}:\d{2}\s?(?:am|pm)|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|yesterday|today|now|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,3}\s?(?:m|h|d|w|mo|y|yr)s?)$/i, // relative forms: console messaging-list.js (12/13 audit)
  /** An unread row's count line in the page text, after its preview. */
  unreadCount: /^\d{1,3}\+?$/,
  /** The structure's unread marker inside a row. */
  structureUnread: 'Unread messages',
  /**
   * B1 (12/10): a sponsored row's badge. In the structure it is the preview node's ONE child, a
   * text node named exactly this, with nothing under it; the page text shows it on the preview's
   * line, before the preview and a space. Seen on the real list of 12/10 (structure only).
   */
  sponsoredBadge: 'Sponsored',
  /** A row's own thread link: the WHOLE href (F9). */
  threadLink: /^(?:https:\/\/www\.linkedin\.com)?\/messaging\/thread\/([A-Za-z0-9_=-]{1,128})\/?$/,
  /** Where the list ends in the page text (besides the opened conversation's header and the footer). */
  end: /^(?:more inboxes|load more conversations)$/i,
  /** The opened conversation's header after the list in the structure: a profile link. */
  paneLink: /^(?:https:\/\/www\.linkedin\.com)?\/in\/[^/\s]+\/?$/,
  /** Lines the first row may start after the heading (folder tabs, the jump line). */
  lead: 12,
  /** Lines the next row may start after a located row (stray lines), and per row passed over. */
  slack: 4,
  perRow: 5,
  /** Who spoke last, from the preview's START only: the person wrote last. */
  selfLast: /^(?:You:\s|You sent\b)/,
  /** Any other start with "you": cannot be told. */
  selfOther: /^you\b/i,
  // B1b (founder decision 12/10): no rule reads a row's kind from its PREVIEW text. The text
  // rules for sponsored (`^Sponsored`, `LinkedIn Offer`), InMail (`^InMail`) and drafts
  // (`^Draft: `) are gone: a sender writes the preview, so each let a sender hide a message
  // before the screen. Only the structure's badge (`sponsoredBadge`) marks an ad.
  group: / and \d+ others?$/i,
} as const;

const M = MESSAGING_2026_12S_MARKERS;

/** The slots of a name a "You:" row's `seenUnder` lists at the least (12/11 fix round): a store may hold a slot of a group bigger than this read shows. */
export const SEEN_SLOTS = 8;

/** Who wrote a row's last message, INFERRED from its preview's opening words (F14): never a page fact. */
export type LastSpeaker = 'self' | 'other' | 'unknown';
export type RowKind = 'dm' | 'sponsored' | 'group';

/**
 * A row's kind: `sponsored` only from the structure's badge (B1), `group` from the name's
 * ` and N others` form, else `dm`. Never from the preview (B1b, 12/10): InMail rows, rows whose
 * preview starts `Draft: ` and rows whose text merely says "Sponsored" or "LinkedIn Offer" are
 * ordinary rows, read by the same rules as any other, and every item goes through the screen.
 */
export function rowKind(name: string, sponsored: boolean): RowKind {
  if (sponsored) return 'sponsored';
  if (M.group.test(name)) return 'group';
  return 'dm';
}

/**
 * `self` for `You: …`/`You sent …`; `unknown` for empty, another "you" start, or a group; else `other`.
 * 12/11 (founder decision): an UNREAD row is never `self`. A new message from the other person is what makes a row
 * unread, and a preview's opening words are theirs to write: such a row reads `unknown`.
 */
export function lastSpeaker(name: string, preview: string, unread = false): LastSpeaker {
  const p = preview.trim();
  if (!p) return 'unknown';
  if (M.selfLast.test(p)) return unread ? 'unknown' : 'self';
  if (M.selfOther.test(p)) return 'unknown';
  if (rowKind(name, false) === 'group') return 'unknown';
  return 'other';
}

export interface Conversation {
  readonly name: string;
  readonly date: string;
  readonly preview: string;
  readonly unread: boolean;
  readonly threadId?: string;
  /** B1: the row carries the structure's sponsored badge (`sponsoredBadge`). Never an item. */
  readonly sponsored?: true;
  readonly start: number;
  readonly end: number;
}

/**
 * B1: the sponsored badge of a row whose third text node is `preview`: that node's one child,
 * a text node named exactly `Sponsored` with no children. Anything else (a second child, a
 * badge with children, a badge under the name or beside the preview) is no badge, and the row
 * keeps its old shape check. Only the structure decides: a person's text is inside one node's
 * name, so it can never add this child to a preview node.
 */
function sponsoredBadge(preview: TreeNode | undefined): TreeNode | undefined {
  if (!preview || preview.children.length !== 1) return undefined;
  const b = preview.children[0]!;
  return isText(b) && b.name === M.sponsoredBadge && b.children.length === 0 ? b : undefined;
}

const BADGE_LEAD = new RegExp(`^${M.sponsoredBadge}\\s+`);
/** Where the preview starts on a badged line: after the badge word and its spaces. */
const afterBadge = (line: string): number => BADGE_LEAD.exec(line)![0].length;

/** A badged row's preview line: the badge word, a space, then the preview as its node shows it (`showsNode`). One line only. */
function badgedPreview(preview: string): Matcher {
  return (ls, at) => {
    const l = ls[at]?.text ?? '';
    const lead = BADGE_LEAD.exec(l);
    return lead && showsNode(l.slice(lead[0].length), preview) ? at : -1;
  };
}

/** The list container in the structure: the first `list` after the `Messaging` heading. */
function listContainer(tree: Tree): TreeNode | null {
  const h = tree.nodes.findIndex((n) => n.role === 'heading' && n.name === M.heading);
  if (h < 0) return null;
  return tree.nodes.find((n) => n.index > h && n.role === 'list') ?? null;
}

/** The opened conversation's header (its profile link's text nodes) right after the list in the structure, if any. */
function paneHeader(list: TreeNode): string[] | undefined {
  const sibs = list.parent?.children ?? [];
  let x = sibs.indexOf(list) + 1;
  while (x < sibs.length && sibs[x]!.role === 'button') x++;
  const link = sibs[x];
  if (!link || link.role !== 'link' || !M.paneLink.test(link.href ?? '')) return undefined;
  const t = link.children.filter(isText).map((n) => n.name!);
  return t.length >= 2 ? t : undefined;
}

/**
 * The list's own region of the page text (review of #11330, H1): from the `Messaging` heading
 * (followed by a folder tab) to the opened conversation's header (both its lines, as the
 * structure's profile link shows them), else to the last end-of-list line or the footer.
 * The pane's messages, written by its newest sender, are outside it. Null without the heading.
 */
function listRegion(ls: readonly Line[], pane: string[] | undefined): { lo: number; hi: number } | null {
  const h = ls.findIndex((l, x) => l.text === M.heading && M.folders.test(normSpace(ls[x + 1]?.text ?? '')));
  if (h < 0) return null;
  const lo = h + 1;
  if (pane) {
    for (let i = lo; i + 1 < ls.length; i++) if (ls[i]!.text === pane[0] && showsNode(ls[i + 1]!.text, pane[1]!)) return { lo, hi: i };
  }
  let hi = -1;
  for (let i = lo; i < ls.length; i++) if (M.end.test(ls[i]!.text)) hi = i;
  if (hi < 0) hi = ls.findIndex((l, x) => x >= lo && l.text === 'About' && ls[x + 1]?.text === 'Accessibility');
  return { lo, hi: hi < 0 ? ls.length : hi };
}

export interface ConversationParse {
  readonly conversations: Conversation[];
  /**
   * How many rows of the STRUCTURE's list show each name (second look of 12/4, E4): every
   * `listitem`, also one that was skipped, has no message yet or was not found in the page
   * text. A row that fits a conversation row's shape counts its name; any other row counts
   * every text it holds, once, since which of them is its name cannot be told. Whether a name
   * stands for ONE conversation is asked of this, never of the rows that happened to parse.
   */
  readonly rowNames: ReadonlyMap<string, number>;
  readonly ambiguous?: ParseAmbiguity;
  readonly itemSkips: ItemSkips;
  readonly noMessage: number;
}

export function parseConversations(text: string, links: string | undefined): ConversationParse {
  const S = 'messaging';
  const skips = new ItemSkips(S);
  const fail = (reason: string): ConversationParse => ({ conversations: [], rowNames: new Map(), itemSkips: skips, noMessage: 0, ambiguous: { section: S, code: 'parse_ambiguous', reason } });
  if (structureUnusable(links)) return fail('a page structure line that is not one node (the structure is unusable)');
  const tree = structureTree(links);
  if (!tree) return fail('no page structure to read the conversation rows from');
  const list = listContainer(tree);
  if (!list) return fail('no conversation list after the "Messaging" heading in the page structure');

  const ls = frameOf(text).body;
  const cursor = new TextCursor(ls, listRegion(ls, paneHeader(list)), { lead: M.lead, slack: M.slack, per: M.perRow });
  const out: Conversation[] = [];
  let noMessage = 0;
  const rowNames = new Map<string, number>();
  const count = (names: Iterable<string>) => { for (const n of new Set(names)) rowNames.set(n, (rowNames.get(n) ?? 0) + 1); };
  for (const row of list.children) {
    if (row.role !== 'listitem') continue;
    const skip = (code: Parameters<ItemSkips['add']>[0]) => { skips.add(code); cursor.pass(); };
    const all: TreeNode[] = [];
    const walk = (x: TreeNode) => { for (const c of x.children) { if (isText(c)) all.push(c); walk(c); } };
    walk(row);
    const unread = all.some((n) => n.name === M.structureUnread);
    // B1 (12/10): a sponsored row's badge is a node of LinkedIn's own, the preview node's one child. Never read from the text.
    const badge = sponsoredBadge(all.filter((n) => n.name !== M.structureUnread)[2]);
    const texts = all.filter((n) => n.name !== M.structureUnread && n !== badge).map((n) => n.name!);
    const ids = ownIds(ownLinks(row), M.threadLink);
    const [name, date, preview] = texts;
    // E4: the row is in the list whatever becomes of it below. Its name is its first text when it has a row's shape; else any of its texts may be.
    const shaped = name !== undefined && date !== undefined && M.date.test(date) && !M.date.test(name) && !M.unreadCount.test(name);
    count(shaped ? [name] : texts);
    if (ids.length > 1) { skip('item_link_ambiguous'); continue; }
    if (!shaped) { skip('item_shape'); continue; }
    if (preview === undefined) { noMessage++; cursor.pass(); continue; }
    if (texts.length > 3 || M.date.test(preview) || M.unreadCount.test(preview)) { skip('item_shape'); continue; }
    const previewText = badge ? badgedPreview(preview) : nodeText(preview);
    const parts: Matcher[] = [exact(name), exact(date), previewText];
    if (unread) parts.push((l, at) => (M.unreadCount.test(l[at]?.text ?? '') ? at : -1));
    const at = cursor.find(seq(...parts));
    if (typeof at === 'string') { skips.add(at); continue; }
    const pEnd = previewText(ls, at.start + 2);
    // A badged row's preview is its line after the badge word and the space after it (the line starts with both: `badgedPreview`).
    const pStart = ls[at.start + 2]!.start + (badge ? afterBadge(ls[at.start + 2]!.text) : 0);
    out.push({
      name, date, preview: text.slice(pStart, ls[pEnd]!.end), unread, start: ls[at.start]!.start, end: ls[at.end]!.end,
      ...(ids[0] !== undefined ? { threadId: ids[0] } : {}),
      ...(badge ? { sponsored: true } : {}),
    });
  }
  return { conversations: out, rowNames, itemSkips: skips, noMessage };
}

/**
 * The messaging list, structure-first. A DM item comes from an unread row (whoever wrote last)
 * and from a read row whose preview shows the other person wrote last. Never from a sponsored
 * row (the structure's badge) or a row with no message yet (counted in `skipped`). The body is the
 * row's lines (name, date, preview, count), an exact slice of the page text; `changeBasis` is
 * name and preview. No page is offered for a row whose own link names its thread (second look
 * of 12/4, E5: the parser for that page guessed; no row of the live list has such a link). T4
 * P2: for a row with no such link, the
 * conversation's thread-search page is offered when the other person spoke last, the row is a
 * 1:1 conversation with a person (not sponsored or a group), its name is
 * searchable (`searchableName`, checked where the page is built: `threadSearchPage` throws for
 * any other name and the row is then offered nothing) and no other row of the STRUCTURE's list
 * shows that name (E4: `rowNames` counts every row, also a skipped one and one with no message
 * yet). The page carries the row's preview, for the pane to be checked against. The edge decides
 * whether to read it. Loading the list opens one conversation, which LinkedIn may mark read: the thread the
 * tab ended on, else the list's top row, else unknown.
 */
export function parseMessagingList(text: string, links: string | undefined, navigateResult: string | undefined, ref: RefMaker): ParseResult {
  const items: RawItem[] = [];
  const follow: PageSpec[] = [];
  const outcomeRows: OutcomeRow[] = [];
  const confirmPages: Record<string, PageSpec> = {};
  const { conversations: convs, rowNames, ambiguous, itemSkips, noMessage } = parseConversations(text, links);
  // The CONVERSATION's ref: its own thread link's id, else its name. Outcome rows, confirm offers and thread offers are
  // keyed by it, and are made only for a row with a thread link or a name no other row shows (E4), as before.
  const refOf = (c: Conversation) => (c.threadId ? `dm:${c.threadId}` : ref('dm-list', c.name));
  const skipped = new Map<string, number>();
  if (noMessage) skipped.set('no-message', noMessage);
  let speakerUnknown = 0;
  // E4: a name stands for one conversation only when ONE row of the structure's list shows it, parsed or not.
  const nameUnique = (name: string) => rowNames.get(name) === 1;

  // Pass 1: which rows become items, and in which ref family.
  //   `dm`    the conversation's own family: the other person spoke last, or the row is unread.
  //   `self`  (founder decision 12/11) a READ row whose preview starts `You: ` / `You sent`. It was dropped as `self_last`;
  //           the words are the sender's to write, so it is now an item (a card) like any other. Under a ref family of
  //           its own (`dm-self:` / `dm-list-self`): the conversation's item keeps the content its ruling was made on,
  //           so the outcome step still finds it (`itemOf`) and records `replied` by list, and confirms it by its
  //           bound read, exactly as before. `last-speaker` stays `self`, INFERRED (F14): no outcome is watched on it.
  type Row = { readonly c: Conversation; readonly kind: RowKind; readonly speaker: LastSpeaker; readonly family: 'dm' | 'self' };
  const rows: Row[] = [];
  for (const c of convs) {
    const kind = rowKind(c.name, c.sponsored === true);
    if (kind === 'sponsored') { skipped.set(kind, (skipped.get(kind) ?? 0) + 1); continue; }
    // 12/11: an unread row is never read as the person having spoken last, whatever its preview says.
    const speaker = lastSpeaker(c.name, c.preview, c.unread);
    const outcome = listOutcome(c, kind, speaker, nameUnique(c.name), refOf(c));
    if (outcome) {
      outcomeRows.push(outcome.row);
      if (outcome.confirm) confirmPages[outcome.row.itemRef] = outcome.confirm;
    }
    if (!c.unread && speaker === 'unknown') { speakerUnknown++; continue; }
    rows.push({ c, kind, speaker, family: speaker === 'self' ? 'self' : 'dm' });
  }

  // Pass 2: the item refs. A row with its own thread link is keyed by it; a row whose name no other row of the
  // structure's list shows, by that name. Rows that SHARE a name with no thread link (12/11) are each kept as an item:
  // each takes a SLOT of the name's group, in list order (slot 0 is the name's own ref, so the conversation the name
  // stood for keeps its history), and the edge re-pairs the group against its store before upserting
  // (`RawItem.refSlots`). Before, they shared one ref and the edge dropped them all. Never keyed from the preview.
  const base = (r: Row) => (r.c.threadId ? `${r.family === 'self' ? 'dm-self' : 'dm'}:${r.c.threadId}` : ref(r.family === 'self' ? 'dm-list-self' : 'dm-list', r.c.name));
  const slotRef = (r: Row, k: number) => (k === 0 ? base(r) : ref(r.family === 'self' ? 'dm-list-self-slot' : 'dm-list-slot', r.c.name, String(k)));
  const itemRefs = new Map<Row, { readonly ref: string; readonly slots?: readonly string[] }>();
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    if (r.c.threadId || nameUnique(r.c.name)) { itemRefs.set(r, { ref: base(r) }); continue; }
    const g = `${r.family}\n${r.c.name}`;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  for (const g of groups.values()) {
    const slots = g.map((r, k) => slotRef(r, k));
    g.forEach((r, k) => itemRefs.set(r, { ref: slots[k]!, ...(g.length > 1 ? { slots } : {}) }));
  }
  // What `mayMarkRead` names: the conversation's ref, as before; none for a row of a same-name group (its name is no ref).
  const slotted = new Set(rows.filter((r) => itemRefs.get(r)!.slots !== undefined).map((r) => r.c));

  // 12/11 fix round (bounded): every ref the conversation of a "You:" row may already be stored under, in either family
  // (`RawItem.seenUnder`): its thread link's two refs, or its name's ref and its slots (at least `SEEN_SLOTS`, more when
  // this read shows more rows of the name). The edge cards a "You:" row only when none of them holds an item.
  const seenUnder = (c: Conversation): string[] => {
    if (c.threadId) return [`dm:${c.threadId}`, `dm-self:${c.threadId}`];
    const k = Math.max(SEEN_SLOTS, rowNames.get(c.name) ?? 1);
    const slots = (fam: string) => Array.from({ length: k }, (_, i) => ref(fam, c.name, String(i + 1)));
    return [ref('dm-list', c.name), ref('dm-list-self', c.name), ...slots('dm-list-slot'), ...slots('dm-list-self-slot')];
  };

  for (const r of rows) {
    const { c, kind, speaker } = r;
    const { ref: itemRef, slots } = itemRefs.get(r)!;
    // 12/11 fix round: a name another row of the structure's list shows (no thread link): said on the card as a page
    // field (`same-name: yes`, a word, never text), and the edge keeps a settle from standing on it (SENDER_UNVERIFIED).
    const sameName = !c.threadId && !nameUnique(c.name);
    items.push({
      kind: 'dm',
      externalRef: itemRef,
      body: text.slice(c.start, c.end),
      party: { name: c.name },
      deepLink: deepLink('dm', c.threadId ? { threadId: c.threadId } : {}),
      personWritten: true,
      fields: { unread: c.unread ? 'yes' : 'no', 'last-speaker': speaker, ...(sameName ? { 'same-name': 'yes' } : {}) },
      changeBasis: [c.name, c.preview],
      ...(c.threadId ? { threadRef: c.threadId } : {}),
      ...(slots ? { refSlots: slots } : {}),
      ...(r.family === 'self' ? { seenUnder: seenUnder(c) } : {}),
    });
    // E5: a row with its own thread link is offered no page (the page at that address has no parser that does not guess).
    if (!c.threadId && kind === 'dm' && speaker === 'other' && nameUnique(c.name)) {
      // No name can make the list parse throw (review of #11362, L3): a row whose page cannot be built is offered none.
      try { follow.push(threadSearchPage(refOf(c), c.name, c.preview)); } catch { /* not offered */ }
    }
  }
  const opened = openedThread(navigateResult) ?? openedThread(frameOf(text).url);
  const itemSkipped = itemSkips.list();
  return {
    items, follow, mayMarkRead: [listMarksRead(convs, opened, (c) => (slotted.has(c) ? undefined : refOf(c)))],
    ...(skipped.size ? { skipped: [...skipped].map(([what, count]) => ({ section: 'messaging', what, count })) } : {}),
    ...(speakerUnknown ? { undetermined: [{ section: 'messaging', code: 'speaker_unknown' as const, count: speakerUnknown }] } : {}),
    ...(itemSkipped ? { itemSkipped } : {}),
    ...(ambiguous ? { ambiguous: [ambiguous] } : {}),
    ...(outcomeRows.length ? { outcomeRows } : {}),
    ...(Object.keys(confirmPages).length ? { confirmPages } : {}),
  };
}

/**
 * The outcome one list row shows (T4 P5), or none. The row is the structure's; the speaker is
 * read from the START of its preview only (`lastSpeaker`). Only a 1:1 conversation with a
 * person; a row keyed by a name another row shares gets none.
 */
function listOutcome(c: Conversation, kind: RowKind, speaker: LastSpeaker, nameUnique: boolean, itemRef: string): { row: OutcomeRow; confirm?: PageSpec } | null {
  if (kind !== 'dm') return null;
  if (!c.threadId && !nameUnique) return null;
  if (speaker === 'other') return { row: { kind: 'dm', outcome: 'no-reply', basis: 'list', itemRef, dueGated: true } };
  if (speaker !== 'self') return null;
  let confirm: PageSpec | undefined;
  // The page that could confirm it: only for a row the search can open (no own thread link, as for P2's read), in the `You: ` form.
  if (!c.threadId && ownPreview(c.preview) !== null) {
    try { confirm = outcomeReadOffer(itemRef, c.name, c.preview); } catch { /* not a searchable name: not offered */ }
  }
  // The row is its scalar fields only (F5): the offer goes beside it, never in it.
  return { row: { kind: 'dm', outcome: 'replied', basis: 'list', itemRef }, ...(confirm ? { confirm } : {}) };
}

function listMarksRead(convs: Conversation[], opened: string | undefined, refOf: (c: Conversation) => string | undefined): MarkedRead {
  const itemRefOf = (c: Conversation) => { const r = refOf(c); return r !== undefined ? { itemRef: r } : {}; };
  if (opened) {
    const c = convs.find((x) => x.threadId === opened);
    return {
      page: 'messaging', basis: 'navigate-result', threadId: opened, deepLink: deepLink('dm', { threadId: opened }),
      ...(c ? { ...itemRefOf(c), unread: c.unread } : {}),
    };
  }
  const top = convs[0];
  if (top) {
    return {
      page: 'messaging', basis: 'top-row', ...itemRefOf(top), unread: top.unread,
      deepLink: deepLink('dm', top.threadId ? { threadId: top.threadId } : {}), ...(top.threadId ? { threadId: top.threadId } : {}),
    };
  }
  return { page: 'messaging', basis: 'unknown', deepLink: deepLink('dm') };
}

/** The messaging list, structure-first (12/2). Recognized by its structure, or by its page-text heading. */
export const MESSAGING_2026_12S: PageLayout = {
  id: 'messaging@2026-12s',
  page: 'messaging',
  recognize: (read) => {
    const tree = structureTree(read.links);
    if (tree && tree.nodes.some((n) => n.role === 'heading' && n.name === M.heading)) return true;
    const ls = frameOf(read.pageText).body;
    return ls.some((l, x) => l.text === M.heading && M.folders.test(normSpace(ls[x + 1]?.text ?? '')));
  },
  parse: (_page, read, _now, ref) => parseMessagingList(read.pageText, read.links, read.navigateResult, ref),
};
