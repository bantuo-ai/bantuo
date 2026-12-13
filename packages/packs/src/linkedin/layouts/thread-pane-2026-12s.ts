import type { MarkedRead, OutcomeRow, PageRead, PageSpec, ParseResult, RefMaker, ThreadMessage, ThreadRead, ThreadRefusalCode, ThreadTarget } from '../../types.ts';
import { deepLink, ownPreview, profileHref, profileId, threadAnchorHash, threadBinding } from '../pages.ts';
import { cutPrefix, descendants, either, exact, isText, nodeText, seq, showsNode, structureTree, structureUnusable, type Matcher, type TreeNode } from '../structure.ts';
import type { Line } from '../text.ts';
import { footerAt, frameOf, normSpace } from '../text.ts';

// Layout `thread-pane@2026-12s`: ONE opened conversation, read STRUCTURE-FIRST (T4 P2, 12/3).
//
// The page is the messaging page after its search opened a conversation by address
// (`threadSearchPage`): the narrowed list, then the opened conversation's pane. Only the pane
// is read here; the list's rows are the messaging layout's and make no item on this page.
//
// The pane in the structure (fitted from masked captures of 12/3, structure only):
//   - under the `Messaging` heading's parent, the first direct `link` child is the pane's title:
//     a profile link whose text nodes are the other party's name and headline. A conversation
//     that is not a person's (a sponsored one) has no such link: `thread_no_pane`;
//   - the first `list` after the title is the message list. It may open with the other
//     party's profile card (a link named as the title, the headline again): the site shows the
//     card above the first message of a conversation, so with it the read is whole; without
//     it the start is taken as missing;
//   - then day headers (a short text right after a `presentation` node: `TODAY`, a weekday, a
//     date), and one `listitem` per message: a picture link (`View <name>’s profile`), a link
//     whose name is the speaker, a time, the text, optionally a nested `listitem` (the preview
//     card of a link in the text; not in the page text, and not read), and a `message
//     actions` button.
//
// The pane in the page text (fitted from the masked capture of a person's conversation opened
// by the search address, 12/3): the title's name and headline, the card's name and headline,
// then per message: the speaker, a `•` line, the time, the text over one or more lines
// (paragraphs), and a closing line that is the name of the message's actions button. A day
// header stands on its own line between two messages.
//
// Checks, in this order; each one refuses the WHOLE read (a thread is never read in part):
//   1. the title's name must equal the expected sender exactly (`thread_mismatch`): a search
//      can open another conversation, and that one is not read;
//   2. the thread id comes from the address the tab ended on (the navigate result, else the
//      page text tool's own frame);
//   3. every element of the message list must be a message of exactly that shape, a day
//      header, or the opening card (`thread_ambiguous`); nothing is skipped and nothing guessed;
//   4. speakers, by profile link (review of #11362, M2): a message is the participant's only
//      when its speaker link is the pane title's profile, and the person's only when it is the
//      person's own profile (`target.selfProfile`, from the edge's config). Anyone else is a
//      third party (`thread_group`), and with no `selfProfile` given everyone who is not the
//      participant is (second review, N5: never "the one other profile must be the person").
//      The participant's name under another profile, or another name under the participant's
//      profile, is `thread_ambiguous`;
//   5. every message's lines (speaker, `•`, time, text as its node shows it) must be found in
//      the pane's part of the page text exactly as many times as the structure has that
//      message, and in the structure's order (`thread_ambiguous`);
//   6. a message ends at its closing line (its actions button's name), which must come before
//      the next message. `read_page` cuts a text at about 100 characters; the whole text is
//      the page text's, from the located start to that closing line. A text the structure
//      shows whole must be followed by its closing line at once. Between a closing line and
//      the next message only the day header the structure has there may stand. A cut text
//      that holds another message's head (a speaker's name, then a time) is refused. So text
//      the other person wrote can never come out as a message of its own, or as part of the
//      person's: a forged closing line leaves lines behind that rule 6 refuses, and a forged
//      head is one hit too many for rule 5. After the LAST message's closing line nothing is
//      read (a draft in the composer stands there), and a second closing line there refuses
//      the read: the first one was not the message's end;
//   7. the pane must be the row's conversation as the list showed it (review of #11362, M1):
//      its newest message is the other person's and its text starts with the row's preview
//      (the list may cut the preview short), else `thread_row_mismatch`. For a FIRST bind
//      (`target.bound` not set: the edge holds no conversation for the row yet) the preview
//      must also be enough to tell a conversation by (second review, N4): at least
//      `FIRST_BIND_PREVIEW_MIN` characters after normalisation, or the newest message's whole
//      text with no cut by the list. A short preview ("Hi", "Thanks") fits the newest message
//      of many conversations under one display name; once a conversation is bound, the edge's
//      store checks its thread id and profile instead.
//
//
// T4 P5 (12/3), the OUTCOME read (`target.expect` is `self`; spec 1.1): the same page for a row
// whose preview starts `You: ` (the person spoke last). Checks 1 to 6 are the same, unchanged.
// Check 7 is turned to the person: the newest message must be under the person's OWN profile
// (`selfProfile`, which this mode cannot do without), the row's preview must start with the
// own-word marker, and the newest message must start with what follows the marker. The read
// then names the sent reply (`sentReply`): the newest run of consecutive `self` messages, which
// follows the other person's last message in the read. A pane whose newest message is the other
// person's is refused in this mode (`thread_row_mismatch`), as a pane whose newest message is
// the person's is refused in the other.
//
// The outcome read is tied to its item by the edge's STORED BINDING, never by the display name
// alone (review of #11455, F4). Two people can share a name, and the search opens whichever
// conversation the site ranks first; in this mode the row's preview is the person's own words,
// which tell nothing about whose conversation it is. So the target must carry what the edge's
// store holds from an earlier `other` read of this item, and the message the ruling answered:
//   - no binding (`boundThreadId`, `boundProfile`, `anchor`), or a malformed one: refused before
//     anything is read (`thread_unbound`). Nothing is ever bound in this mode: there is no
//     first-bind rule here, and `bound` is not read;
//   - the thread id from the address the tab ended on must equal `boundThreadId`, and the pane
//     title's profile must equal `boundProfile` (`thread_mismatch`);
//   - the LAST message of the other person in the read must be the anchor: its exact text, or
//     its keyed hash (`threadAnchorHash` under the edge's ref maker). No message of theirs in the
//     read, or another one (they wrote again after the ruling): `thread_anchor_mismatch`. So
//     `sentReply` is always the run that follows the very message the ruling answered.
//
// The closing line (fitted 12/3 to a second masked capture): a message's actions button may be
// named for its message (a long name, cut by `read_page`), with the page's own label as a text
// node under it; the page text's closing line is that label. So the closing line is the
// button's own label node when the button has text nodes under it, and the button's NAME only
// when it has none (review of #11455, F12): a button named for its message carries the
// sender's words in its name, so the name is never the fallback for a button whose label node
// is missing or doubled. Such a button is no actions button, and a message without one is refused.
//
// Why 5 counts instead of searching near the previous message, as the list layouts do: here
// the text between two messages is one party's own words, and a long message can hold lines
// that look like the next message's head. Counting over the whole pane sees such a copy
// (one more hit than the structure has messages) wherever it sits.
//
// Speakers: `other` is the pane title's profile; `self` is the person's own profile. Never
// "whoever is not the participant".
//
// The pane renders LATE (12/12, the thread-pane-text fix): the site draws the narrowed list
// first and the opened conversation a few seconds after (a DOM reader of this page waits
// 4.5 seconds for it). From 12/11 every read ended `thread_no_text`: the page text, taken right
// after the navigate, held the list row and short lines only, while the structure, taken one
// call later, held the whole pane. Nothing here changed for it: the edge now reads a
// thread-search page's structure FIRST and its text after (`structureFirst` in the edge's
// sweep), so the text shows at least what the structure shows. The rule stays: a message is
// named by the structure and its text taken from the page text, never from a cut name.

export const THREAD_PANE_2026_12S_MARKERS = {
  heading: 'Messaging',
  /** A profile link: the WHOLE href. */
  profileLink: /^(?:https:\/\/www\.linkedin\.com)?\/in\/[^/\s?#]+\/?$/,
  /** The picture link's image name in a message. */
  viewProfile: /^View (.+)’s profile$/,
  /** A message's time node. */
  time: /^\d{1,2}:\d{2}(?:\s?[AP]M)?$/i,
  /** A day header in a form known beforehand; any other short text right after a `presentation` node is one too. */
  day: /^(?:today|yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:, \d{4})?)$/i,
  /** The message's action button (its name holds these words). Its name is the message's closing line in the page text. */
  actions: /message actions/i,
  /** A day header is at most this long. */
  dayMax: 40,
  /** The composer under the pane, when the page text shows it. */
  composer: 'Write a message…',
  /** A separator some page texts put between a message's speaker and its time. */
  bullet: '•',
  /** A message longer than this is not one message (the site's own limit is 8,000). */
  messageMax: 8000,
  /** More messages than one load renders: not this layout. */
  maxMessages: 400,
  /** The thread the tab ended on. */
  threadAddress: /\/messaging\/thread\/([A-Za-z0-9_=%-]{1,384})\/?/,
} as const;

const M = THREAD_PANE_2026_12S_MARKERS;

/** The thread id in a URL the tab ended on (percent-encoded there), or undefined. */
export function openedThread(where: string | undefined): string | undefined {
  const m = M.threadAddress.exec(where ?? '');
  if (!m) return undefined;
  let id: string;
  try { id = decodeURIComponent(m[1]!); } catch { return undefined; }
  return /^[A-Za-z0-9_=-]{1,128}$/.test(id) ? id : undefined;
}

export type ThreadPaneParse =
  | { readonly ok: true; readonly thread: ThreadRead }
  | { readonly ok: false; readonly code: ThreadRefusalCode; readonly reason: string; /** The thread the tab ended on, when known. */ readonly threadId?: string; /** No "Messaging" heading in the structure (see `ThreadRefusal.notMessaging`). */ readonly notMessaging?: boolean; /** See `ThreadRefusal.newestOther`. */ readonly newestOther?: boolean };

interface Msg {
  readonly speaker: string;
  readonly href: string;
  readonly time: string;
  readonly node: string;
  readonly day?: string;
  /** The message's closing line in the page text: its actions button's name. */
  readonly closing: string;
  /** The day header that stands between this message and the next, if any. */
  nextDay?: string;
}

const isProfile = (n: TreeNode) => n.role === 'link' && M.profileLink.test(n.href ?? '');
const named = (n: TreeNode) => n.name !== undefined && normSpace(n.name) !== '';

/**
 * The closing line an actions button gives. A button with text nodes under it: its own label
 * (a text node directly under it that holds the actions words), when there is exactly one such
 * label; its NAME is never read (F12: the name may be made from the message's text). A button
 * with no text node under it: its name, when that holds the actions words. `undefined`: not an
 * actions button.
 */
function actionsLabel(button: TreeNode): string | undefined {
  const texts = button.children.filter(isText);
  if (texts.length) {
    const labels = new Set(texts.filter((c) => M.actions.test(c.name!)).map((c) => normSpace(c.name!)));
    return labels.size === 1 ? [...labels][0]! : undefined;
  }
  return named(button) && M.actions.test(button.name!) ? normSpace(button.name!) : undefined;
}

/** One message element, or why it is not one. */
function messageOf(li: TreeNode, day: string | undefined): Msg | string {
  // Guards (each has a test): a link that is no profile link, two speaker links, an unnamed part, a part of another role.
  let speaker: TreeNode | undefined;
  const texts: string[] = [];
  let closing: string | undefined;
  for (const k of li.children) {
    if (k.role === 'link') {
      if (!isProfile(k)) return 'a message with a link that is not a profile link';
      if (named(k)) {
        if (speaker) return 'a message with two speaker links';
        speaker = k;
      }
    } else if (k.role === 'generic') {
      if (!named(k)) return 'a message with an unnamed part';
      texts.push(k.name!);
    } else if (k.role === 'button') {
      const label = actionsLabel(k);
      if (label !== undefined) {
        if (closing !== undefined && closing !== label) return 'a message with two different actions buttons';
        closing = label;
      }
    } else if (k.role !== 'presentation' && k.role !== 'img' && k.role !== 'image' && k.role !== 'listitem') {
      // A nested `listitem` is the preview card of a link in the text: the page's own, not in the page text, not read.
      return `a message with a ${k.role} part`;
    }
  }
  if (!speaker) return 'a message with no speaker link';
  // The picture link names the same person as the speaker link, or the element is not one message.
  for (const k of li.children) {
    if (k.role !== 'link' || named(k)) continue;
    for (const d of descendants(k)) {
      const v = M.viewProfile.exec(d.name ?? '');
      if ((d.role === 'img' || d.role === 'image') && v && v[1] !== speaker.name) return 'a message whose picture names another person than its speaker link';
    }
  }
  const [time, node] = texts;
  if (texts.length !== 2 || time === undefined || node === undefined || !M.time.test(time)) return 'a message that is not a time and one text';
  if (closing === undefined) return 'a message with no actions button';
  return { speaker: speaker.name!, href: speaker.href!, time, node, closing, ...(day !== undefined ? { day } : {}) };
}

/** The pane's part of the page text: after its header (name, headline), to the composer, the side column or the footer. */
function paneRegion(ls: readonly Line[], participant: string, headline: string, side: readonly string[]): { lo: number; hi: number } | null {
  let lo = -1;
  for (let i = 0; i + 1 < ls.length; i++) if (ls[i]!.text === participant && showsNode(ls[i + 1]!.text, headline)) { lo = i + 2; break; }
  if (lo < 0) return null;
  const ends = [ls.findIndex((l, x) => x >= lo && l.text === M.composer), footerAt(ls, lo)];
  if (side.length >= 2) ends.push(ls.findIndex((l, x) => x >= lo && l.text === side[0] && ls[x + 1]?.text === side[1]));
  const found = ends.filter((e) => e >= 0);
  return { lo, hi: found.length ? Math.min(...found) : ls.length };
}

/**
 * One opened conversation from a thread-search page read, or why there is none. Pure; never a
 * partial thread. `ref` is the edge's keyed ref maker: needed only to check a HASH anchor of an
 * outcome read (a hash anchor without it is refused).
 */
export function parseThreadPane(read: PageRead, target: ThreadTarget, ref?: RefMaker): ThreadPaneParse {
  const threadId = openedThread(read.navigateResult) ?? openedThread(frameOf(read.pageText).url);
  const no = (code: ThreadRefusalCode, reason: string, notMessaging = false): ThreadPaneParse => ({ ok: false, code, reason, ...(threadId ? { threadId } : {}), ...(notMessaging ? { notMessaging: true } : {}) });
  // T4 P5: whose message the newest one must be. Any other value is a caller's mistake: nothing is read.
  if (target.expect !== undefined && target.expect !== 'self' && target.expect !== 'other') return no('thread_unreadable', 'the page\'s expectation is neither the other person\'s message nor the person\'s own');
  const expectSelf = target.expect === 'self';
  // F4: an outcome read without the edge's stored binding is refused before anything is read. Never bound here.
  const binding = expectSelf ? threadBinding(target) : null;
  if (expectSelf && !binding) return no('thread_unbound', 'an outcome read without the stored binding (thread id, profile, anchor)');
  if (binding && 'hash' in binding.anchor && !ref) return no('thread_unbound', 'an outcome read with a hash anchor and no ref maker to check it with');
  if (structureUnusable(read.links)) return no('thread_unreadable', 'a page structure line that is not one node (the structure is unusable)');
  const tree = structureTree(read.links);
  // N6: a page with no "Messaging" heading in its structure is not the messaging page. The edge takes it as a possible wall.
  if (!tree) return no('thread_unreadable', 'no page structure to read the conversation from', true);
  const heading = tree.nodes.find((n) => n.role === 'heading' && n.name === M.heading);
  if (!heading) return no('thread_unreadable', 'no "Messaging" heading in the page structure', true);
  if (!heading.parent) return no('thread_unreadable', 'the "Messaging" heading has no parent in the page structure');
  const sibs = heading.parent.children.filter((n) => n.index > heading.index);
  const title = sibs.find((n) => n.role === 'link');
  if (!title || !isProfile(title)) return no('thread_no_pane', 'no person\'s conversation is open (no profile link as the pane\'s title)');
  const titleId = profileId(title.href);
  if (titleId === null) return no('thread_no_pane', 'the pane\'s title link is not a profile address this layout knows');
  const [participant, headline] = title.children.filter(isText).map((n) => n.name!);
  if (participant === undefined) return no('thread_no_pane', 'the pane\'s title names nobody');

  // 1. The pane must be the expected sender's.
  if (participant !== target.sender) return no('thread_mismatch', 'the conversation that opened is not the row\'s sender\'s');
  // 2. The thread id, from where the tab ended.
  if (!threadId) return no('thread_unreadable', 'the tab did not end on a thread address');
  // F4: on an outcome read the pane must be the BOUND conversation: its thread id and its title's profile, never the name alone.
  if (binding) {
    if (threadId !== binding.boundThreadId) return no('thread_mismatch', 'the conversation that opened is not the one bound to the item (another thread id)');
    if (titleId !== profileId(binding.boundProfile)) return no('thread_mismatch', 'the conversation that opened is not the one bound to the item (another profile)');
  }

  // 3. The message list's elements.
  const list = sibs.find((n) => n.index > title.index && n.role === 'list');
  if (!list) return no('thread_unreadable', 'no message list after the pane\'s title');
  const msgs: Msg[] = [];
  let whole = false;
  let day: string | undefined;
  let prev: TreeNode | undefined;
  for (const k of list.children) {
    const before = prev;
    prev = k;
    if (k.role === 'listitem') {
      const m = messageOf(k, day);
      if (typeof m === 'string') return no('thread_ambiguous', m);
      msgs.push(m);
    } else if (k.role === 'generic' && named(k)) {
      if (!msgs.length && day === undefined && headline !== undefined && k.name === headline) continue; // the opening card's headline
      // A day header: a known form, or any short text right after a `presentation` node (the capture's other forms).
      const isDay = M.day.test(normSpace(k.name!)) || (before?.role === 'presentation' && normSpace(k.name!).length <= M.dayMax);
      if (!isDay) return no('thread_ambiguous', 'an element of the message list that is neither a message nor a day header');
      day = normSpace(k.name!);
      const last = msgs[msgs.length - 1];
      if (last) {
        if (last.nextDay !== undefined) return no('thread_ambiguous', 'two day headers with no message between them');
        last.nextDay = day;
      }
    } else if (k.role === 'link') {
      // The opening card: only above the first message, and only the participant's.
      if (msgs.length || !isProfile(k)) return no('thread_ambiguous', 'a link in the message list that is not the opening profile card');
      if (named(k)) {
        if (k.name !== participant) return no('thread_ambiguous', 'an opening profile card for another person');
        whole = true;
      }
    } else if (k.role !== 'presentation' && k.role !== 'status') {
      return no('thread_ambiguous', `a ${k.role} element in the message list`);
    }
  }
  if (!msgs.length) return no('thread_unreadable', 'the pane shows no message');
  if (msgs.length > M.maxMessages) return no('thread_ambiguous', 'more messages than one load shows');

  // 4. Speakers, by profile link: the pane title's profile is the participant, the person's own profile is the person.
  const ids = msgs.map((m) => profileId(m.href));
  if (ids.some((id) => id === null)) return no('thread_ambiguous', 'a speaker link that is not a profile address this layout knows');
  for (let i = 0; i < msgs.length; i++) {
    const mine = ids[i] === titleId;
    if (mine && msgs[i]!.speaker !== participant) return no('thread_ambiguous', 'another name under the participant\'s profile');
    if (!mine && msgs[i]!.speaker === participant) return no('thread_ambiguous', 'two profiles under the participant\'s name');
  }
  // The person: the profile the config names, and no other. Without one nobody is the person (N5): no "the one other
  // profile must be them". A message under any other profile is a third party's: refused where the messages are made.
  let selfId: string | null = null;
  if (target.selfProfile !== undefined) {
    selfId = profileId(`/in/${target.selfProfile}/`);
    if (selfId === null) return no('thread_unreadable', 'the person\'s own profile id (from the config) is not a profile id');
    if (selfId === titleId) return no('thread_ambiguous', 'the pane\'s title is the person\'s own profile');
  }
  // T4 P5: an outcome read is about the person's own message, so it cannot be read without knowing who the person is.
  if (expectSelf && selfId === null) return no('thread_unreadable', 'an outcome read without the person\'s own profile id (from the config)');

  // 5. Each message's text, from the pane's part of the page text.
  if (headline === undefined) return no('thread_ambiguous', 'the pane\'s title has no second line to find the pane by in the page text');
  const ls = frameOf(read.pageText).body;
  const side = tree.nodes.find((n) => n.index > list.index && n.role === 'complementary');
  const region = paneRegion(ls, participant, headline, side ? descendants(side).filter(isText).map((n) => n.name!) : []);
  if (!region) return no('thread_no_text', 'the pane is in the page structure but not in the page text');
  const { lo, hi } = region;
  const matcher = (m: Msg): Matcher => either(
    seq(exact(m.speaker), exact(M.bullet), exact(m.time), nodeText(m.node)),
    seq(exact(m.speaker), exact(m.time), nodeText(m.node)),
  );
  // Every place in the pane where a message's lines stand, per distinct message.
  const sig = (m: Msg) => JSON.stringify([m.speaker, m.time, m.node]);
  const groups = new Map<string, { members: number[]; hits: Array<{ start: number; end: number }> }>();
  msgs.forEach((m, i) => {
    let g = groups.get(sig(m));
    if (!g) {
      g = { members: [], hits: [] };
      const mt = matcher(m);
      for (let s = lo; s < hi; s++) { const e = mt(ls, s); if (e >= 0 && e < hi) g.hits.push({ start: s, end: e }); }
      groups.set(sig(m), g);
    }
    g.members.push(i);
  });
  const at: Array<{ start: number; end: number }> = [];
  for (const g of groups.values()) {
    if (g.hits.length < g.members.length) return no('thread_ambiguous', 'a message\'s text was not found in the pane\'s part of the page text');
    if (g.hits.length > g.members.length) return no('thread_ambiguous', 'a message\'s lines stand in the pane more often than the structure has that message');
    g.members.forEach((i, k) => { at[i] = g.hits[k]!; });
  }
  for (let i = 1; i < at.length; i++) if (at[i]!.start <= at[i - 1]!.end) return no('thread_ambiguous', 'the messages are not in the structure\'s order in the page text');

  const names = new Set(msgs.map((m) => m.speaker));
  const messages: ThreadMessage[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    const a = at[i]!;
    const first = a.start + (ls[a.start + 1]!.text === M.bullet && ls[a.start + 2]?.text === m.time ? 3 : 2);
    // 6. The message ends at its closing line, before the next message.
    const limit = i + 1 < at.length ? at[i + 1]!.start : hi;
    let close = -1;
    for (let x = a.end + 1; x < limit; x++) if (normSpace(ls[x]!.text) === m.closing) { close = x; break; }
    if (close < 0) return no('thread_ambiguous', 'a message with no closing line before the next message');
    // The last message: nothing after its closing line is read, and no second closing line may stand there (L6).
    if (i + 1 === at.length) {
      for (let x = close + 1; x < hi; x++) if (normSpace(ls[x]!.text) === m.closing) return no('thread_ambiguous', 'a second closing line after the last message');
    }
    const last = close - 1;
    if (cutPrefix(m.node) === null) {
      if (last !== a.end) return no('thread_ambiguous', 'lines between a message\'s text and its closing line that its node does not show');
    } else {
      for (let x = a.end + 1; x <= last; x++) {
        if (!names.has(ls[x]!.text)) continue;
        const next = ls[x + 1]?.text === M.bullet ? ls[x + 2]?.text : ls[x + 1]?.text;
        if (next !== undefined && M.time.test(next)) return no('thread_ambiguous', 'a cut message whose text holds a message head');
      }
    }
    if (i + 1 < at.length) {
      const gap = ls.slice(close + 1, limit).map((l) => normSpace(l.text));
      const want = m.nextDay !== undefined ? [m.nextDay] : [];
      if (gap.length !== want.length || gap.some((g, x) => g !== want[x])) return no('thread_ambiguous', 'lines between two messages that are not the day header the structure has there');
    }
    const text = read.pageText.slice(ls[first]!.start, ls[last]!.end);
    if (!text || text.length > M.messageMax) return no('thread_ambiguous', 'a message longer than one message can be');
    const who = ids[i] === titleId ? 'other' : ids[i] === selfId ? 'self' : null;
    if (who === null) return no('thread_group', selfId === null ? 'a speaker who is not the participant, and the person\'s own profile was not given' : 'a speaker who is neither the participant nor the person');
    messages.push({ speaker: who, time: m.time, text, ...(m.day !== undefined ? { day: m.day } : {}) });
  }

  // 7. The pane is the row's conversation as the list showed it.
  const newest = messages[messages.length - 1]!;
  const thread: ThreadRead = { itemRef: target.itemRef, threadId, participant, participantHref: profileHref(titleId), messages, startMissing: !whole };
  if (expectSelf) {
    // The outcome read: the same check, turned to the person. The newest message is under the person's own profile...
    // E8: said apart when it is the OTHER person's (by the profile link): the row's own-word opening was their text.
    if (newest.speaker !== 'self') return { ...no('thread_row_mismatch', 'the pane\'s newest message is not the person\'s own'), ...(newest.speaker === 'other' ? { newestOther: true } : {}) };
    // ...the row showed the person's own word last (the marker at the preview's START)...
    const own = ownPreview(target.preview);
    if (own === null) return no('thread_row_mismatch', 'the row\'s preview does not start with the person\'s own-word marker');
    // ...and the newest message starts with what the row showed after the marker.
    if (!startsWithPreview(newest.text, own)) return no('thread_row_mismatch', 'the pane\'s newest message does not start with the row\'s preview');
    // The sent reply: the newest run of the person's own messages, after the other person's last message in this read.
    let lastOther = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.speaker !== 'self') { lastOther = i; break; }
    // F4: that last message must be the one the ruling answered (the anchor), or the run is not the reply to that ruling.
    if (lastOther < 0) return no('thread_anchor_mismatch', 'the read holds no message of the other person to find the ruling\'s anchor in');
    const anchored = 'text' in binding!.anchor
      ? messages[lastOther]!.text === binding!.anchor.text
      : threadAnchorHash(ref!, messages[lastOther]!.text) === binding!.anchor.hash;
    if (!anchored) return no('thread_anchor_mismatch', 'the other person\'s last message is not the one the ruling answered');
    return { ok: true, thread: { ...thread, sentReply: messages.slice(lastOther + 1) } };
  }
  if (newest.speaker !== 'other') return no('thread_row_mismatch', 'the pane\'s newest message is not the other person\'s');
  if (!startsWithPreview(newest.text, target.preview)) return no('thread_row_mismatch', 'the pane\'s newest message does not start with the row\'s preview');
  // N4: a first bind needs a preview that tells the conversation.
  if (target.bound !== true && !bindsFirst(newest.text, target.preview)) return no('thread_row_mismatch', 'the row\'s preview is too short to bind a conversation to the row for the first time');
  return { ok: true, thread };
}

/**
 * Whether a message's text starts with a list row's preview. Spaces and line breaks are
 * normalized on both sides (the list shows a message on one line); an ellipsis the list put
 * where it cut the preview is dropped. An empty preview matches nothing.
 */
export function startsWithPreview(text: string, preview: string): boolean {
  const p = normSpace(normSpace(preview).replace(/(?:\.{3}|…)$/, ''));
  return p !== '' && normSpace(text).startsWith(p);
}

/** A row's preview must be at least this long, after normalisation, to bind a conversation to the row for the first time (N4). */
export const FIRST_BIND_PREVIEW_MIN = 12;

/**
 * Whether a row's preview is enough for a FIRST bind of this conversation to the row (N4):
 * at least `FIRST_BIND_PREVIEW_MIN` characters after normalisation (spaces, the list's
 * ellipsis dropped), or equal to the newest message's whole text when the list did not cut
 * it (no ellipsis at its end). The caller has checked `startsWithPreview` already.
 */
export function bindsFirst(text: string, preview: string): boolean {
  const shown = normSpace(preview);
  const cutByList = /(?:\.{3}|…)$/.test(shown);
  const p = normSpace(shown.replace(/(?:\.{3}|…)$/, ''));
  if ([...p].length >= FIRST_BIND_PREVIEW_MIN) return true;
  return !cutByList && p !== '' && p === normSpace(text);
}

/** The layout's id, as the run record names it. */
export const THREAD_PANE_2026_12S_ID = 'thread-pane@2026-12s';

/**
 * A thread-search page's parse: never an item (the list row's item keeps its ref, body and
 * hash), a `thread` or a `threadRefused`, and the conversation the load opened as
 * `mayMarkRead` (also when it was the wrong one: the site marked that one read).
 */
export function parseThreadSearch(page: PageSpec, read: PageRead, ref?: RefMaker): ParseResult {
  const target = page.thread!;
  const r = parseThreadPane(read, target, ref);
  const threadId = r.ok ? r.thread.threadId : r.threadId;
  const marked: MarkedRead = threadId
    ? { page: page.id, basis: 'navigate-result', threadId, deepLink: deepLink('dm', { threadId }), ...(r.ok ? { itemRef: target.itemRef } : {}) }
    : { page: page.id, basis: 'unknown', deepLink: deepLink('dm') };
  // T4 P5: a reply read on the thread is the one basis that confirms it. Only on a bound read whose anchor matched (F4).
  const outcomeRows: OutcomeRow[] = r.ok && target.expect === 'self' && r.thread.sentReply?.length
    ? [{ kind: 'dm', outcome: 'replied', basis: 'thread', itemRef: target.itemRef }] : [];
  return {
    items: [], follow: [], layout: THREAD_PANE_2026_12S_ID, mayMarkRead: [marked],
    ...(outcomeRows.length ? { outcomeRows } : {}),
    ...(r.ok ? { thread: r.thread } : { threadRefused: { itemRef: target.itemRef, code: r.code, reason: r.reason, ...(r.notMessaging ? { notMessaging: true } : {}), ...(r.newestOther ? { newestOther: true } : {}) } }),
  };
}
