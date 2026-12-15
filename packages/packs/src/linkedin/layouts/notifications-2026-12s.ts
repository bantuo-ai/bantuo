import type { CaptureOffer, RawItem, RefMaker } from '../../types.ts';
import { captureOffer, deepLink, LINKEDIN_ORIGIN, PARTY_PROFILE_LINK } from '../pages.ts';
import { ItemSkips, TextCursor, either, exact, isText, nodeText, ownIds, seq, showsNode, structureTree, structureUnusable, type Matcher, type TreeNode } from '../structure.ts';
import { footerAt, frameOf, normSpace, relativeTime, sectionResult, tally, type Line, type SectionParse } from '../text.ts';
import type { PageLayout } from './layout.ts';

// Layout `notifications@2026-12s`: the notifications page, read STRUCTURE-FIRST (12/2).
//
// The container: the siblings after the `Mentions` filter label in the page structure. The
// items: the cards among them. Each card is the run of sibling nodes up to its `More options`
// button; the link right after that button (past any `presentation`) is the card's OWN link,
// and it repeats the card's head under it. The real page of 12/2, per card: the head pair
// (`generic "<phrase>"` with the name `generic` one level under it, the phrase being the head
// with the name cut out), the actor's profile link, the head pair again, then the card's other
// text nodes (a comment, the post it is on, a counts line, a follower's headline), then the
// button and the own link.
//
// The kind comes from the head's phrase node, compared whole: `commented on your post.`,
// `replied to your comment.`, `mentioned you in a comment.` make a comment; `followed you.`
// and `started following you.` a follower. Every other card is counted by kind (`skipped`):
// posts, reposts, reactions, analytics, newsletters, ... A stranger's text sits inside one
// node, so it can never add a card, change a card's phrase node, or move a card boundary.
//
// Ids: a comment's ref is keyed from LinkedIn's comment id in the card's OWN link (its
// `replyUrn`, else `commentUrn`), the href matched on its whole path (F9). A follower's ref is
// keyed from the profile path of its own link. A card with no such own link is skipped
// (`item_no_link`).
//
// B1 (12/10): scheduled sweeps skipped one comment-or-follow card as `item_no_link` for hours
// at a time; the capture of that day did not hold the card. Two link shapes that the rules above
// refused, and that the real page makes likely, are now read: a comment link whose query holds
// only the dash form of the id (`dashCommentUrn`, `dashReplyUrn`; the real page writes it beside
// the plain one, with the same id), and a follower link with a query or a locale segment (the
// rule the invitation and connections readers use). A card that still has no such link is still
// skipped and counted.
//
// The body: the head line (`<name> <phrase>`, exactly) and the comment (as its node shows it,
// or `<mention> <comment>` when the comment opens with a mention: the mention is the comment
// node's child) or the follower's headline, located exactly once in the page text, after the
// item before it. The card's time line (the first time line within a few lines after the
// body) dates it, when present.
//
// The section fails (`parse_ambiguous`) only when there is no usable structure, or no
// `Mentions` label to start the cards after.

export const NOTIFICATIONS_2026_12S_MARKERS = {
  /** The filter tabs in the page text (recognition only). */
  tabs: /^(?:all|jobs|my posts|mentions|posts|my posts and mentions)$/i,
  /** The structure's last filter label, after which the cards begin. */
  structureLastTab: 'Mentions',
  /** The button that ends each card in the structure. */
  cardEndButton: 'More options',
  /** Head phrases of the manifest's kinds, compared whole. */
  commentPhrases: ['commented on your post.', 'replied to your comment.', 'mentioned you in a comment.'],
  followPhrases: ['followed you.', 'started following you.'],
  /** A comment card's counts node. */
  counts: /^\d[\d,]* reactions?(?: • \d[\d,]* comments?)?$|^\d[\d,]* comments?$/,
  /**
   * A comment's own link: the post (an activity, a ugcPost or a share) with the comment's id in
   * its query, and an optional fragment. Whole href. Groups: 1 the post kind, 2 the post id, 3
   * the query.
   */
  commentLink: /^(?:https:\/\/www\.linkedin\.com)?\/feed\/update\/urn:li:(activity|ugcPost|share):(\d{1,30})\/?\?([^#\s]{1,2000})(?:#[^\s]{0,200})?$/,
  /**
   * A follower's own link: their profile address, the WHOLE href; group 1 is the id as written.
   * B1 (12/10): the rule the invitation and connections readers already use (`PARTY_PROFILE_LINK`):
   * the id, then at most a locale segment and a query. Before, a query (`?miniProfileUrn=…`) made
   * the card `item_no_link`. Any other path after the id is still no profile address.
   */
  profileLink: PARTY_PROFILE_LINK,
  /** Lines the first card may start after the tabs; after a located card's lines (its post, counts, time); per card passed over. */
  lead: 4,
  slack: 5,
  perCard: 8,
} as const;

const M = NOTIFICATIONS_2026_12S_MARKERS;

/** What a card of a kind outside the manifest is, for the skipped count, from its head phrase and name. */
export function notificationWhat(phrase: string, name: string): string {
  if (/^posted:/.test(phrase)) return 'post';
  if (/^reposted/.test(phrase) || /\breposted\b/.test(phrase)) return 'repost';
  if (/(?:liked|reacted to|loves|celebrated|supports|found .{0,20}(?:insightful|funny)) your (?:comment|reply)/.test(phrase)) return 'reaction-to-your-comment';
  if (/reacted to |\blikes? your /.test(phrase)) return 'reaction';
  if (/^(?:commented on|replied to) /.test(phrase)) return 'comment-elsewhere';
  if (/viewed your profile/.test(phrase)) return 'profile-views';
  if (/impressions|analytics/i.test(`${phrase} ${name}`)) return 'analytics';
  if (/^New from/.test(phrase)) return 'newsletter';
  if (/\bwas live\b/.test(phrase)) return 'live';
  return 'other';
}

export interface NotificationCard {
  /** The card's nodes before its `More options` button (each with its subtree). */
  readonly nodes: TreeNode[];
  /** The links right after the button: the first is the card's own link. */
  readonly after: TreeNode[];
  /** Whether the card was closed by its button. */
  readonly closed: boolean;
}

/** The notification cards in the structure, or null without the `Mentions` label to start from. */
export function notificationCards(links: string | undefined): NotificationCard[] | null {
  const tree = structureTree(links);
  if (!tree) return null;
  const label = tree.nodes.find((n) => n.role === 'label' && n.name === M.structureLastTab);
  if (!label?.parent) return null;
  const sibs = label.parent.children;
  const cards: NotificationCard[] = [];
  let cur: TreeNode[] = [];
  for (let x = sibs.indexOf(label) + 1; x < sibs.length; x++) {
    const n = sibs[x]!;
    if (n.role === 'button' && n.name === M.cardEndButton) {
      const after: TreeNode[] = [];
      while (x + 1 < sibs.length && (sibs[x + 1]!.role === 'presentation' || sibs[x + 1]!.role === 'link')) {
        x++;
        if (sibs[x]!.role === 'link') after.push(sibs[x]!);
      }
      cards.push({ nodes: cur, after, closed: true });
      cur = [];
      continue;
    }
    cur.push(n);
  }
  if (cur.some(isText)) cards.push({ nodes: cur, after: [], closed: false });
  return cards;
}

/** A head pair: a text node whose first child is a text node (the phrase, the name under it). */
const pairOf = (n: TreeNode): readonly [string, string] | null => {
  const c = n.children[0];
  return isText(n) && c && isText(c) ? [n.name!, c.name!] : null;
};
const samePair = (a: readonly [string, string] | null, b: readonly [string, string]) => !!a && a[0] === b[0] && a[1] === b[1];

const COMMENT_URN = /^urn:li:comment:([A-Za-z0-9(),:_-]{1,200})$/;
/**
 * B1 (12/10): the dash form LinkedIn writes beside the plain one: `urn:li:fsd_comment:(<comment
 * id>,urn:li:<activity|ugcPost|share>:<post id>)`. On the real page of 12/10 the plain form is
 * `urn:li:comment:<comment id>` and the dash form holds the same id, so a link with only the
 * dash form keys to exactly what the plain form would.
 */
const DASH_COMMENT_URN = /^urn:li:fsd_comment:\((\d{1,30}),(urn:li:(?:activity|ugcPost|share):\d{1,30})\)$/;
/** 12/12: a reply's id as bare digits (`replyUrn` only; see `commentIdOf`). */
const BARE_REPLY_ID = /^\d{1,30}$/;

/**
 * The comment's id from its own link's query: the reply's own id (`replyUrn`, else
 * `dashReplyUrn`), else the comment's (`commentUrn`, else `dashCommentUrn`). The plain form
 * decides when it is there: a plain form that does not fit is no id (never a fall back to the
 * dash form beside it). A dash form is read only when its plain form is absent (B1: a card
 * whose link carried only the dash form was skipped as `item_no_link`).
 *
 * One exception, for replies only (12/12): `replyUrn` may be BARE digits (`<id>`, no
 * `urn:li:comment:` prefix), the form a "mentioned you in a comment." reply card was seen to
 * carry; that card was skipped as `item_no_link` on every sweep. A bare `replyUrn` means
 * `urn:li:comment:<id>`. When `dashReplyUrn` is there too, it must fit the dash form, name the
 * SAME id, and name the link's own post (the post id in the link's path); else no id, never a
 * pick between two forms that disagree. Without `dashReplyUrn`, the bare id stands on its own.
 * `commentUrn` is never read bare.
 */
export function commentIdOf(href: string): string | undefined {
  const q = M.commentLink.exec(href);
  if (!q) return undefined;
  let params: URLSearchParams;
  try { params = new URLSearchParams(q[3]!); } catch { return undefined; }
  const one = (plain: string, dash: string) => urnParam(params, plain, dash);
  const bare = params.get('replyUrn');
  if (bare !== null && BARE_REPLY_ID.test(bare)) {
    const d = params.get('dashReplyUrn');
    if (d === null) return `urn:li:comment:${bare}`;
    const m = DASH_COMMENT_URN.exec(d);
    if (!m || m[1] !== bare || m[2] !== `urn:li:${q[1]!}:${q[2]!}`) return undefined;
    return `urn:li:comment:${bare}`;
  }
  const reply = one('replyUrn', 'dashReplyUrn');
  if (reply !== null) return reply;
  return one('commentUrn', 'dashCommentUrn') ?? undefined;
}

/**
 * One comment id from a link's query, under `commentIdOf`'s rules: the plain form decides when
 * it is there (one that does not fit is no id, `undefined`); the dash form is read only when the
 * plain one is absent; `null` when neither is there.
 */
function urnParam(params: URLSearchParams, plain: string, dash: string): string | undefined | null {
  const v = params.get(plain);
  if (v !== null) { const m = COMMENT_URN.exec(v); return m ? `urn:li:comment:${m[1]}` : undefined; }
  const d = params.get(dash);
  if (d !== null) { const m = DASH_COMMENT_URN.exec(d); return m ? `urn:li:comment:${m[1]}` : undefined; }
  return null;
}

/**
 * C4-1 (founder 12/12, capture only): the post a comment card points to, at the comment's own
 * address, rebuilt by code from parts this parser already validated on the card's OWN link:
 * `https://www.linkedin.com/feed/update/urn:li:<kind>:<postId>/?commentUrn=<the comment>`, and
 * for a reply card `&replyUrn=<the reply>` as well, as on the card (spec 1.3). Each id is one
 * `commentIdOf` reads, written as `urn:li:comment:<id>` and percent-encoded; nothing of the
 * card's text and nothing else of its query goes in.
 *
 * Null (no offer) when the link gives no item id, when it names no top-level comment (`commentUrn`
 * or its dash form: the spec's form needs one), or when the address built does not read back, by
 * `commentIdOf`, as the item's own id on the same post.
 */
export function commentCaptureOffer(itemRef: string, href: string): CaptureOffer | null {
  const id = commentIdOf(href);
  if (!id) return null;
  const q = M.commentLink.exec(href);
  if (!q) return null;
  let params: URLSearchParams;
  try { params = new URLSearchParams(q[3]!); } catch { return null; }
  const top = urnParam(params, 'commentUrn', 'dashCommentUrn');
  if (!top) return null;
  const isReply = params.has('replyUrn') || params.has('dashReplyUrn');
  // Without a reply, the item IS the top-level comment.
  if (!isReply && top !== id) return null;
  const post = `${LINKEDIN_ORIGIN}/feed/update/urn:li:${q[1]!}:${q[2]!}/`;
  const url = `${post}?commentUrn=${encodeURIComponent(top)}${isReply ? `&replyUrn=${encodeURIComponent(id)}` : ''}`;
  // The address must read back as the item's own id, on the post the card named.
  const back = M.commentLink.exec(url);
  if (!back || back[1] !== q[1] || back[2] !== q[2] || commentIdOf(url) !== id) return null;
  return captureOffer('post', itemRef, url);
}

/** The page text shows a comment node: as the node does, or `<mention> <comment>` when the mention is the node's child. */
function commentText(node: TreeNode): Matcher {
  const plain = nodeText(node.name!);
  const mention = node.children.find(isText);
  if (!mention) return plain;
  const lead = `${normSpace(mention.name!)} `;
  const withMention: Matcher = (ls, at) => {
    const l = normSpace(ls[at]?.text ?? '');
    if (!l.startsWith(lead)) return -1;
    const rest = l.slice(lead.length);
    return showsNode(rest, node.name!) ? at : -1;
  };
  return either(withMention, plain);
}

export function parseNotifications(text: string, now: Date, ref: RefMaker, links?: string): SectionParse & { itemSkips: ItemSkips; captureOffers?: CaptureOffer[] } {
  const S = 'notifications';
  const skips = new ItemSkips(S);
  const fail = (reason: string) => ({ items: [], itemSkips: skips, ambiguous: { section: S, code: 'parse_ambiguous' as const, reason } });
  if (structureUnusable(links)) return fail('a page structure line that is not one node (the structure is unusable)');
  if (!structureTree(links)) return fail('no page structure to read the notification cards from');
  const cards = notificationCards(links);
  if (!cards) return fail('no "Mentions" filter in the page structure to read the cards after');

  const ls = frameOf(text).body;
  const cursor = new TextCursor(ls, cardsRegion(ls), { lead: M.lead, slack: M.slack, per: M.perCard });
  const items: RawItem[] = [];
  const kinds: string[] = [];
  const offers: CaptureOffer[] = [];
  for (const card of cards) {
    const skip = (code: Parameters<ItemSkips['add']>[0]) => { skips.add(code); cursor.pass(); };
    const headNode = card.nodes.find(isText);
    const head = headNode ? pairOf(headNode) : null;
    if (!card.closed || !head) { skip('item_shape'); continue; }
    const [phrase, name] = head;
    // 12/13 audit (console notif-comments.js): the phrase may go on ("replied to your comment on <name>'s post.").
    const isComment = (M.commentPhrases as readonly string[]).some((c) => phrase === c || phrase.startsWith(c.replace(/\.$/, ' ')));
    const isFollow = (M.followPhrases as readonly string[]).includes(phrase);
    if (!isComment && !isFollow) { kinds.push(notificationWhat(phrase, name)); cursor.pass(); continue; }
    // The card's other text nodes: every text node at the card's level that is not its head pair again.
    const content = card.nodes.filter((n) => isText(n) && !samePair(pairOf(n), head) && relativeTime(n.name!, now) === null);
    const own = card.after[0];
    const ownHead = own ? own.children.some((c) => samePair(pairOf(c), head)) : false;
    if (card.after.length > 1 && new Set(card.after.map((a) => a.href)).size > 1) { skip('item_link_ambiguous'); continue; }
    const headLine = exact(`${name} ${phrase}`);
    if (isComment) {
      if (content.length < 1 || content.length > 3 || (content.length === 3 && !M.counts.test(content[2]!.name!))) { skip('item_shape'); continue; }
      const id = own && ownHead ? commentIdOf(own.href ?? '') : undefined;
      if (!id) { skip('item_no_link'); continue; }
      const at = cursor.find(seq(headLine, commentText(content[0]!)));
      if (typeof at === 'string') { skips.add(at); continue; }
      const externalRef = ref('comment', id);
      const offer = commentCaptureOffer(externalRef, own!.href ?? '');
      if (offer) offers.push(offer);
      items.push({
        kind: 'comment', externalRef,
        body: text.slice(ls[at.start]!.start, ls[at.end]!.end),
        party: { name }, deepLink: deepLink('comment'), personWritten: true,
        ...cardTime(card, content, now),
      });
    } else {
      if (content.length > 1) { skip('item_shape'); continue; }
      const slug = own && ownHead ? ownIds([own], M.profileLink) : [];
      if (slug.length !== 1) { skip('item_no_link'); continue; }
      const m = content[0] ? seq(headLine, nodeText(content[0].name!)) : headLine;
      const at = cursor.find(m);
      if (typeof at === 'string') { skips.add(at); continue; }
      items.push({
        kind: 'follower', externalRef: ref('follower', `in/${slug[0]!}`),
        body: text.slice(ls[at.start]!.start, ls[at.end]!.end),
        party: { name }, deepLink: deepLink('follower'), personWritten: false,
        ...cardTime(card, content, now),
      });
    }
  }
  const skipped = tally(S, kinds);
  return { items, itemSkips: skips, ...(skipped ? { skipped } : {}), ...(offers.length ? { captureOffers: offers } : {}) };
}

/**
 * The card's time, only from a node of its own (review of #11330, H5): the card's LAST text node
 * at its level, when it is a time and none of the card's content. Never from the page text after
 * the body, where a commenter's own lines can sit. No such node (the real page of 12/2 showed
 * none): no time.
 */
function cardTime(card: NotificationCard, content: readonly TreeNode[], now: Date): { receivedAt?: string } {
  const texts = card.nodes.filter(isText);
  const last = texts[texts.length - 1];
  if (!last || content.includes(last) || pairOf(last)) return {};
  const t = relativeTime(last.name!, now);
  return t ? { receivedAt: t } : {};
}

/**
 * The cards' own region of the page text (review of #11330, H1): after the filter tabs, up to
 * the last footer. Null without the tabs (then nothing is located).
 */
function cardsRegion(ls: readonly Line[]): { lo: number; hi: number } | null {
  const k = ls.findIndex((l, x) => /^all$/i.test(l.text) && M.tabs.test(ls[x + 1]?.text ?? ''));
  if (k < 0) return null;
  let lo = k;
  while (lo < ls.length && M.tabs.test(ls[lo]!.text)) lo++;
  let hi = -1;
  for (let f = footerAt(ls, lo); f >= 0; f = footerAt(ls, f + 1)) hi = f;
  return { lo, hi: hi < 0 ? ls.length : hi };
}

/** The notifications page, structure-first (12/2). */
export const NOTIFICATIONS_2026_12S: PageLayout = {
  id: 'notifications@2026-12s',
  page: 'notifications',
  recognize: (read) => {
    const tree = structureTree(read.links);
    if (tree && tree.nodes.some((n) => n.role === 'label' && n.name === M.structureLastTab)) return true;
    const ls = frameOf(read.pageText).body;
    return ls.some((l, x) => /^all$/i.test(l.text) && M.tabs.test(ls[x + 1]?.text ?? ''));
  },
  parse: (_page, read, now, ref) => {
    const r = parseNotifications(read.pageText, now, ref, read.links);
    const itemSkipped = r.itemSkips.list();
    return { ...sectionResult(r), ...(itemSkipped ? { itemSkipped } : {}), ...(r.captureOffers ? { captureOffers: r.captureOffers } : {}) };
  },
};
