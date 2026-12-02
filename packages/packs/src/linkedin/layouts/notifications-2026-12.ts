import type { RawItem, RefMaker } from '../../types.ts';
import { deepLink } from '../pages.ts';
import { drop, footerAt, frameOf, lineStartsWithNode, normSpace, relativeTime, sectionResult, structureNodes, tally, type Line, type SectionParse } from '../text.ts';
import type { PageLayout } from './layout.ts';

// Layout `notifications@2026-12`, the real page of 12/2: the frame, the person's own sidebar, `Manage notifications`, the
// filter tabs (`All`, `Jobs`, `My posts`, `Mentions`), then cards, each CLOSED by its time
// line (`10m`, `1h`): a head line (`<name> commented on your post.`, `<name> followed you.`,
// `<name> posted: …`, `<name> and 4 others reacted to your post.`, …), then the card's other
// lines (the comment, the post it is on, a counts line, a follower's headline). A line can be
// very long: a post's whole text, several paragraphs, on one line. Then the footer.
//
// In the page structure each card ends with a `More options` button, and its head is two
// nodes: the phrase with the name cut out (`generic "commented on your post."`) and, one
// level deeper, the name (`generic "<name>"`). A comment's text is one node.
//
// Security review F4 (12/2), kept and fitted: a comment or post holding lines shaped like
// "X followed you", a time line or a whole forged card must not make an item. So:
//   - between the tabs and the footer the page is exactly a sequence of cards closed by a
//     time line (a time line with nothing before it, or lines left after the last one, break
//     the page);
//   - the structure must show exactly as many cards (`More options` buttons) as the text.
//     Forged lines add a card to the text, never to the structure;
//   - a kept card's head must be a head in that card's structure (the phrase node with the
//     name node under it, both exact), and a comment line must be one node of that card
//     (or, for a comment that opens with a mention, the mention node under the comment node:
//     `commentWitnessed`, added 12/2 from the second capture);
//   - a comment card is head, comment, then at most the post and a counts line; a follow card
//     is head and at most a headline; a line shaped like a card head inside any card breaks
//     the page;
//   - kinds outside the manifest (posts, reactions, views, analytics, newsletters, …) are
//     counted and skipped.
// Any break drops every notification item on the page and records `parse_ambiguous`.

/** The markers of this layout: what a future layout patch changes. */
export const NOTIFICATIONS_2026_12_MARKERS = {
  /** The filter tabs; the cards start after them (`All` first). */
  tabs: /^(?:all|jobs|my posts|mentions|posts|my posts and mentions)$/i,
  /** The structure's last tab label, after which the cards' nodes begin. */
  structureLastTab: 'Mentions',
  /** The button that ends each card in the structure. */
  cardEndButton: 'More options',
  /** Card heads of the manifest's kinds. A name holds no colon or quote. */
  commentHead: /^([^:"“”\n]{1,100}?) (commented on your post|replied to your comment|mentioned you in a comment)\.?$/,
  followHead: /^([^:"“”\n]{1,100}?) (followed you|started following you)\.?$/,
  /** A card's counts line. */
  counts: /^\d[\d,]* reactions?(?: • \d[\d,]* comments?)?$|^\d[\d,]* comments?$/,
} as const;

const M = NOTIFICATIONS_2026_12_MARKERS;
const NOTIF_TABS = M.tabs;
const COMMENT_HEAD = M.commentHead;
const FOLLOW_HEAD = M.followHead;
const COUNTS = M.counts;
const headLike = (t: string) => COMMENT_HEAD.test(t) || FOLLOW_HEAD.test(t);

/** What a card of a kind outside the manifest is, for the skipped count. */
function notificationWhat(head: string): string {
  if (/ posted:/.test(head)) return 'post';
  if (/ reposted\b/.test(head)) return 'repost';
  if (/ (?:liked|reacted to|loves|celebrated|supports|found .{0,20}(?:insightful|funny)) your (?:comment|reply)/.test(head)) return 'reaction-to-your-comment';
  if (/ reacted to | likes? your /.test(head)) return 'reaction';
  if (/ (?:commented on|replied to) /.test(head)) return 'comment-elsewhere';
  if (/viewed your profile/.test(head)) return 'profile-views';
  if (/impressions|analytics/i.test(head)) return 'analytics';
  if (/^New from /.test(head)) return 'newsletter';
  if (/ was live\b/.test(head)) return 'live';
  return 'other';
}

/** One card of the notifications structure: its head pairs (phrase, name), its node names, the link after it. */
export interface NotificationCard {
  readonly pairs: Array<readonly [string, string]>;
  readonly texts: string[];
  readonly href?: string;
}

/**
 * The notification cards in a `read_page` structure, in order, or null without one (or with
 * a structure that is unusable: a line that is not one node, F10). A card
 * is every node after the `Mentions` tab up to its `More options` button, at the cards'
 * level; the link right after the button (and what is under it) is that card's target.
 */
export function notificationCards(links: string | undefined): NotificationCard[] | null {
  const nodes = structureNodes(links);
  if (!nodes) return null; // a line that is not one node: the structure is unusable (F10)
  const s = nodes.findIndex((n) => n.role === 'label' && n.name === M.structureLastTab);
  if (s < 0) return null;
  const base = nodes[s]!.indent;
  const cards: Array<{ pairs: Array<readonly [string, string]>; texts: string[]; href?: string }> = [];
  let cur: (typeof cards)[number] = { pairs: [], texts: [] };
  let trailing = false;
  for (let x = s + 1; x < nodes.length; x++) {
    const n = nodes[x]!;
    if (n.indent < base) break;
    if (n.indent === base && n.role === 'button' && n.name === M.cardEndButton) {
      cards.push(cur);
      cur = { pairs: [], texts: [] };
      trailing = true;
      continue;
    }
    if (trailing) {
      if (n.indent > base || n.role === 'presentation') continue;
      if (n.role === 'link') {
        const prev = cards[cards.length - 1]!;
        if (n.href !== undefined && prev.href === undefined) prev.href = n.href;
        continue;
      }
      trailing = false;
    }
    if (n.role === 'generic' && n.name !== undefined) {
      cur.texts.push(n.name);
      const next = nodes[x + 1];
      if (next && next.role === 'generic' && next.name !== undefined && next.indent === n.indent + 1) cur.pairs.push([n.name, next.name]);
    }
  }
  if (cur.texts.length) cards.push(cur); // nodes after the last button: a card without one, so the counts differ
  return cards;
}

/**
 * Whether a card's comment line is one comment node of that card in the structure.
 *
 * Plain case: the line starts with one of the card's node names (`lineStartsWithNode`).
 *
 * Mention-first case (seen on the real page of 12/2, a `mentioned you in a comment.` card):
 * a comment that OPENS with a mention of a person shows in the page text as one line, the
 * mentioned name, a space, then the rest of the comment. In the structure it is two nodes:
 * the comment node, whose name is the comment's text after the mention, and one level under
 * it the mention's name (the same parent-and-child shape as a card head). So the line is
 * witnessed when, for a (parent, child) pair of the card, it reads exactly `<child> <parent…>`,
 * the parent compared as `lineStartsWithNode` compares any node. A pair that is one of the
 * card's head pairs (`<name> commented on your post.`) never witnesses a comment: such a line
 * is head-shaped, and dropped before this check. The mention itself is someone else's node
 * name, so text written by a stranger still cannot add a node, a pair or a card.
 */
export function commentWitnessed(line: string, card: NotificationCard): boolean {
  if (card.texts.some((t) => lineStartsWithNode(line, t))) return true;
  const l = normSpace(line);
  return card.pairs.some(([parent, child]) => {
    const lead = `${normSpace(child)} `;
    if (lead.length < 2 || headLike(`${child} ${parent}`) || !l.startsWith(lead)) return false;
    return lineStartsWithNode(l.slice(lead.length), parent);
  });
}

/** LinkedIn's id for the comment a card links to, from the link's `replyUrn` or `commentUrn`, or undefined. */
function commentIdOf(href: string | undefined): string | undefined {
  if (!href) return undefined;
  let h: string;
  try { h = decodeURIComponent(href); } catch { return undefined; }
  // A reply card's own id is its replyUrn (its commentUrn names the comment replied to), as in
  // the existing notif-comments extractor.
  const m = /[?&]replyUrn=urn:li:comment:([A-Za-z0-9(),:_-]{1,200})/.exec(h) ?? /[?&]commentUrn=urn:li:comment:([A-Za-z0-9(),:_-]{1,200})/.exec(h);
  return m ? `urn:li:comment:${m[1]}` : undefined;
}

export function parseNotifications(text: string, now: Date, ref: RefMaker, links?: string): SectionParse {
  const S = 'notifications';
  const ls = frameOf(text).body;
  const k = ls.findIndex((l, x) => /^all$/i.test(l.text) && NOTIF_TABS.test(ls[x + 1]?.text ?? ''));
  if (k < 0) return drop(S, 'no filter tabs (All, …) before the notifications');
  let start = k;
  while (start < ls.length && NOTIF_TABS.test(ls[start]!.text)) start++;
  const end = footerAt(ls, start);
  if (end < 0) return drop(S, 'no page footer after the notifications');

  const cards: Line[][] = [];
  let cur: Line[] = [];
  for (let x = start; x < end; x++) {
    const l = ls[x]!;
    if (relativeTime(l.text, now)) {
      if (!cur.length) return drop(S, 'a time line with no notification before it');
      cards.push([...cur, l]);
      cur = [];
    } else {
      cur.push(l);
    }
  }
  if (cur.length) return drop(S, 'notification lines not closed by a time line');

  const structure = notificationCards(links);
  if (!structure) return drop(S, 'no page structure to check the notification cards against');
  if (structure.length !== cards.length) return drop(S, `${cards.length} notification cards in the page text, but ${structure.length} in the page structure`);

  const items: RawItem[] = [];
  const skips: string[] = [];
  for (let n = 0; n < cards.length; n++) {
    const card = cards[n]!;
    const head = card[0]!;
    const rest = card.slice(1, -1);
    const receivedAt = relativeTime(card[card.length - 1]!.text, now)!;
    if (rest.some((l) => headLike(l.text))) return drop(S, 'a line inside a card shaped like a card head');
    const c = COMMENT_HEAD.exec(head.text);
    const f = c ? null : FOLLOW_HEAD.exec(head.text);
    if (!c && !f) { skips.push(notificationWhat(head.text)); continue; }
    const sc = structure[n]!;
    const name = (c ?? f)![1]!;
    const phrase = head.text.slice(name.length + 1);
    if (!sc.pairs.some(([p, nm]) => p === phrase && nm === name)) return drop(S, 'a card head the page structure does not show as that card\'s head');
    if (c) {
      if (rest.length < 1 || rest.length > 3) return drop(S, 'a comment card out of shape');
      if (rest.length === 3 && !COUNTS.test(rest[2]!.text)) return drop(S, 'a comment card out of shape');
      const comment = rest[0]!;
      if (!commentWitnessed(comment.text, sc)) return drop(S, 'a comment line that is not one node of its card in the page structure');
      const commentId = commentIdOf(sc.href);
      items.push({
        kind: 'comment',
        externalRef: commentId ? ref('comment', commentId) : ref('comment', name, comment.text),
        body: text.slice(head.start, comment.end),
        party: { name },
        deepLink: deepLink('comment'),
        personWritten: true,
        receivedAt,
      });
    } else {
      if (rest.length > 1) return drop(S, 'a follow card out of shape');
      items.push({
        kind: 'follower',
        externalRef: ref('follower', name),
        body: text.slice(head.start, (rest[0] ?? head).end),
        party: { name },
        deepLink: deepLink('follower'),
        personWritten: false,
        receivedAt,
      });
    }
  }
  const skipped = tally(S, skips);
  return { items, ...(skipped ? { skipped } : {}) };
}

/** The notifications page as LinkedIn laid it out on 2026-12-02. */
export const NOTIFICATIONS_2026_12: PageLayout = {
  id: 'notifications@2026-12',
  page: 'notifications',
  recognize: (read) => {
    const ls = frameOf(read.pageText).body;
    return ls.some((l, x) => /^all$/i.test(l.text) && NOTIF_TABS.test(ls[x + 1]?.text ?? ''));
  },
  parse: (_page, read, now, ref) => sectionResult(parseNotifications(read.pageText, now, ref, read.links)),
};

