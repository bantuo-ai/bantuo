import type { MarkedRead, OutcomeRow, PageRead, PageSpec, ParseResult, RefMaker, ThreadMessage, ThreadRead, ThreadRefusalCode, ThreadTarget } from '../../types.ts';
import { deepLink, memberIdOf, ownPreview, profileHref, profileId, threadAnchorHash, threadBinding } from '../pages.ts';
import { cutPrefix, descendants, either, exact, isText, seq, showsNode, structureTree, structureUnusable, type Matcher, type TreeNode } from '../structure.ts';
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
//     it the start is taken as missing. The card may show the participant's pronouns (12/13,
//     a live 1:1 thread; masked): one text such as `(He/Him)`, right after the card's name
//     link, before any day header or message. 12/14: more generally, up to two short lines wholly
//     in parentheses (`M.cardNote`: pronouns, another name), each right after the card's name link
//     or the card line before it, at most one pronouns line, none twice; a non-pronouns one is
//     skipped and counted. A pronoun-shaped text anywhere else in the list is refused;
//   - then day headers (`TODAY`, a weekday, a date: `M.day` or `M.dayDate`), system lines (12/13:
//     any other short text right after a `presentation` node; skipped and counted, never a day),
//     and one `listitem` per message GROUP: a picture link (`View <name>’s profile`), a link
//     whose name is the speaker, a time, then per message its content and a `message actions`
//     button. The content may be anything (12/13): texts, a link card or shared post, an image,
//     a figure, a heading (an InMail subject), a nested `listitem` (a link's preview card),
//     reaction buttons. It is never read from the structure.
//
// The pane in the page text (fitted from the masked capture of a person's conversation opened
// by the search address, 12/3): the title's name and headline, the card's name, its pronouns
// line when the structure's card has one (the same text, between the name and the headline),
// and headline,
// then per message: the speaker, a `•` line, the time, the text over one or more lines
// (paragraphs), and a closing line that is the name of the message's actions button. A day
// header stands on its own line between two messages.
//
// Checks, in this order; each one refuses the WHOLE read (a thread is never read in part):
//   1. the title's name must equal the expected sender exactly (`thread_mismatch`): a search
//      can open another conversation, and that one is not read;
//   2. the thread id comes from the address the tab ended on (the navigate result, else the
//      page text tool's own frame);
//   3. every element of the message list must be a message group, a day header, a system line
//      or the opening card (`thread_ambiguous`). A group is strict where it says who and where
//      (12/13): exactly one named profile link (the speaker), the time first after it (after an
//      optional lead: a line in parentheses such as pronouns, or a bullet), at least one actions button after the time, one label
//      for all; and tolerant inside: any parts between the time and the actions buttons;
//   4. speakers, by profile link (review of #11362, M2): a message is the participant's only
//      when its speaker link is the pane title's profile, and the person's only when it is the
//      person's own profile (`target.selfProfile`, from the edge's config). Anyone else is a
//      third party (`thread_group`), and with no `selfProfile` given everyone who is not the
//      participant is (second review, N5: never "the one other profile must be the person").
//      The participant's name under another profile, or another name under the participant's
//      profile, is `thread_ambiguous`;
//   5. every group's head (speaker, lead in parentheses, `•`, time) must be found in the pane's part of
//      the page text exactly as many times as the structure has that head, and in the
//      structure's order (`thread_ambiguous`);
//   6. a message's TEXT is the page text's (12/13; the structure only counts, names and orders
//      the messages): from its start (after the time, or after the previous message's closing
//      line) to its closing line (its actions button's label), with reaction lines (emoji and
//      numbers only, a copy artifact) at either end dropped; a message with no text at all gets
//      `THREAD_ATTACHMENT_TEXT`. So `read_page`'s cuts, a link's text it leaves out, a link
//      card's or a subject's lines never refuse a read. A group's window (its head to the next
//      group's head, or the pane's end) must hold EXACTLY as many closing lines as the group has
//      messages, and no message's text may hold a message head (a speaker's name, then a time).
//      Between a group's last closing line and the next group only the day headers and system
//      lines the structure has there may stand (reaction lines aside). So text the other person
//      wrote can never come out as a message of its own, or as part of the person's: a forged
//      closing line is one too many for its window, a forged head is refused in the text, and a
//      forged head equal to a real one is one hit too many for rule 5. After the LAST message's
//      closing line nothing is read (a draft in the composer stands there), and a further
//      closing line there refuses the read: the one before it was not the message's end;
//   7. the pane must be the row's conversation as the list showed it (review of #11362, M1):
//      its newest message is the other person's and its text starts with the row's preview
//      (the list may cut the preview short), else `thread_row_mismatch`. One exception (12/13,
//      list snippet lag): the newest message is the person's own and the row's preview starts
//      the other person's LAST message: a normal read that ends on `self` (nothing owed; the
//      edge drafts only for a thread ending on the other person's message). For a FIRST bind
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
  /** A day header in a form known beforehand. */
  day: /^(?:today|yesterday|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)\.?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:, \d{4})?)$/i,
  /** A date-shaped day header (12/13): `2.1.2020`, `02/01`, `2 Jan`, `2 Jan 2020`. Any other short text right after a `presentation` node is a system line, never a day. */
  dayDate: /^(?:\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?|\d{1,2} (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:,? \d{4})?)$/i,
  /**
   * A deleted message (12/14, history batch): the site keeps its speaker and time, shows this line as its only text,
   * and gives it NO actions button, so the page text has no closing line after it. Matched whole, nothing else.
   */
  deleted: 'This message has been deleted.',
  /** The message's action button (its name holds these words). Its name is the message's closing line in the page text. */
  actions: /message actions/i,
  /**
   * The opening card's pronouns line (12/13). The form the console's thread reader skips
   * (`dm-thread.js` PRONOUN), bounded here in length and to one line with no nested parenthesis.
   */
  pronouns: /^\((?:he|she|they|any|xe|ze)\b[^()\n]{0,30}\)$/i,
  /**
   * Any other short line of the opening card wholly in parentheses (12/14, history batch: a two-word one between the
   * card's name and its headline, most likely another name the profile shows). Skipped and counted, only in the card.
   */
  cardNote: /^\([^()\n]{1,40}\)$/,
  /** The card shows at most this many such lines (pronouns included). */
  cardNotesMax: 2,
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

/**
 * One message GROUP of the structure: one speaker, one time, and as many messages as it has
 * actions buttons. What a message SAYS is never taken from the structure (12/13): only how many
 * messages there are, who sent them, when, and in what order. The text comes from the page text.
 */
interface Group {
  readonly speaker: string;
  readonly href: string;
  readonly time: string;
  readonly day?: string;
  /** Each message's closing line in the page text: its actions button's label. One label per group. */
  readonly closing: string;
  /** How many messages the group holds (its actions buttons after the time). */
  count: number;
  /**
   * What the group shows between the speaker and the time: a line wholly in parentheses (pronouns, or another name:
   * 12/14) or a lone bullet. Part of the head (matched exactly in the page text), so not counted as a skipped line.
   * Not required to equal a card line: who said what is the speaker's profile link, never the lead.
   */
  readonly lead?: string;
  /** What stands between this group and the next in the list, in order: day headers and system lines (12/13). */
  readonly between: string[];
  /** A day header is among `between`. */
  dayAfter?: true;
  /** A deleted message (`M.deleted`): one message, its `closing` is the marker line itself. */
  readonly deleted?: true;
  /**
   * The group shows a reaction button (12/15): only then are reaction-shaped lines at a message's edges taken as the
   * copy artifact the reaction leaves in the page text. Without one, an emoji or a number at an edge is the message's.
   */
  reacted?: true;
  /** Per message of the group, in order: the links its own text blocks show (`typedLinksOf`). */
  typedLinks?: string[][];
}

/** A node a message's own typed text may sit in: a plain container, never a card, a preview, a heading or a figure. */
const PLAIN_CONTAINER = new Set(['generic', 'paragraph', 'text', 'StaticText']);
/** A link's name that is a web address as the site shows it: a scheme or not, a host with a dot, no white space. */
const WEB_ADDRESS = /^(?:https?:\/\/)?[^\s/?#@]+\.[^\s/?#@]+(?:[/?#]\S*)?$/i;
/**
 * 12/19 (review of #13004, S3): the links one content child of a message group shows in the message's OWN text: link nodes
 * named with a web address (the site shows them without a scheme), every node between the group and the link a plain container, and nothing under the link but
 * text (a link card has an image or a heading). A cut name is kept as its prefix plus `…`.
 */
export function typedLinksOf(child: TreeNode): string[] {
  const out: string[] = [];
  const walk = (n: TreeNode) => {
    if (n.role === 'link') {
      // The site names a link typed in a message "Open <address>" (12/19: every one of 102 in the saved conversations).
      const name = n.name !== undefined ? normSpace(n.name).replace(/^Open\s+/, '') : '';
      if (WEB_ADDRESS.test(name) && descendants(n).every((d) => PLAIN_CONTAINER.has(d.role))) {
        // Cut or not is judged on the name as `read_page` gave it (with its "Open " word).
        const cut = cutPrefix(normSpace(n.name!));
        out.push(cut !== null ? `${cut.replace(/^Open\s+/, '')}…` : name);
      }
      return;
    }
    if (!PLAIN_CONTAINER.has(n.role)) return;
    for (const c of n.children) walk(c);
  };
  walk(child);
  return out;
}

/** Per message, in order: the links its own text shows (the content children between one actions button and the next). */
function typedLinksPerMessage(children: readonly TreeNode[], count: number): string[][] {
  const out: string[][] = Array.from({ length: count }, () => []);
  let n = 0;
  for (const k of children) {
    if (k.role === 'button' && actionsLabel(k) !== undefined) { n++; continue; }
    if (n < out.length) out[n]!.push(...typedLinksOf(k));
  }
  return out;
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

/**
 * One message GROUP element, or why it is not one. As the console's `dm-thread.js` reads it
 * since the 12/01 redesign: the speaker's link, optionally a lead (pronouns or another line in parentheses, or a lone `•`), the
 * time, then one or more messages, each closed by its actions button.
 *
 * Strict on what says who and where (12/13): exactly one named profile link (the speaker), and
 * it comes before the time; the time is the first text after the speaker (after an optional
 * lead in parentheses or bullet); at least one actions button after the time, all with one label.
 * Tolerant on content: between the time and each actions button ANY parts may stand (texts,
 * links that are not profile links: a shared post, a link card, a document; images, figures,
 * headings, nested listitems, other buttons such as reactions). None of them is read as the
 * message: the page text is.
 */
function messageOf(li: TreeNode, day: string | undefined): Group | string {
  // Guards (each has a test): two speaker links, no speaker link, a picture of another person, no time, no actions button.
  let speaker: TreeNode | undefined;
  let speakerAt = -1;
  const parts: ({ kind: 'text'; text: string } | { kind: 'close'; label: string } | { kind: 'other' })[] = [];
  for (const k of li.children) {
    if (isProfile(k) && named(k)) {
      if (speaker) return 'a message with two speaker links';
      speaker = k;
      speakerAt = parts.length;
      continue;
    }
    if (k.role === 'generic' && named(k)) parts.push({ kind: 'text', text: k.name! });
    else if (k.role === 'button') {
      const label = actionsLabel(k);
      parts.push(label !== undefined ? { kind: 'close', label } : { kind: 'other' });
    } else parts.push({ kind: 'other' });
  }
  if (!speaker) return 'a message with no speaker link';
  // The picture link names the same person as the speaker link, or the element is not one message.
  for (const k of li.children) {
    if (k.role !== 'link' || named(k) || !isProfile(k)) continue;
    for (const d of descendants(k)) {
      const v = M.viewProfile.exec(d.name ?? '');
      if ((d.role === 'img' || d.role === 'image') && v && v[1] !== speaker.name) return 'a message whose picture names another person than its speaker link';
    }
  }
  // Before the speaker: no text and no actions button (the picture link only).
  if (parts.slice(0, speakerAt).some((x) => x.kind !== 'other')) return 'a message that is not a time and one text';
  // Before the time: at most one lead: a line in parentheses or a lone bullet (the console skips pronouns and the bullet).
  let i = speakerAt;
  let lead: string | undefined;
  const at = (x: number) => parts[x]?.kind === 'text' ? (parts[x] as { text: string }).text : undefined;
  const l0 = at(i);
  // 12/14: or another short line wholly in parentheses (the speaker's other name, as their card shows it).
  if (l0 !== undefined && (M.cardNote.test(normSpace(l0)) || /^[•·]$/.test(l0.trim()))) { lead = normSpace(l0); i++; }
  const time = at(i);
  if (time === undefined || !M.time.test(time)) return 'a message that is not a time and one text';
  const closes = parts.slice(i + 1).filter((x): x is { kind: 'close'; label: string } => x.kind === 'close');
  // A deleted message (its marker with no actions button after it) among other messages of the group: read on, the
  // marker would join the next message or fall after the last closing line. Refused (review of #12617, F1).
  if (closes.length) {
    const after = parts.slice(i + 1).filter((x) => x.kind !== 'other');
    if (after.some((x, n) => x.kind === 'text' && x.text === M.deleted && after[n + 1]?.kind !== 'close')) return 'a deleted message among other messages of one group';
  }
  if (!closes.length) {
    // A deleted message: the time, then exactly the marker, and nothing else (12/14). Its marker line closes it.
    const rest = parts.slice(i + 1);
    if (rest.length === 1 && rest[0]!.kind === 'text' && rest[0]!.text === M.deleted) {
      return { speaker: speaker.name!, href: speaker.href!, time, closing: M.deleted, count: 1, between: [], deleted: true, ...(day !== undefined ? { day } : {}), ...(lead !== undefined ? { lead } : {}) };
    }
    return 'a message with no actions button';
  }
  const label = closes[0]!.label;
  if (closes.some((c) => c.label !== label)) return 'a message with two different actions buttons';
  const typedLinks = typedLinksPerMessage(li.children.slice(li.children.indexOf(speaker) + 1), closes.length);
  return { speaker: speaker.name!, href: speaker.href!, time, closing: label, count: closes.length, between: [], typedLinks, ...(day !== undefined ? { day } : {}), ...(lead !== undefined ? { lead } : {}), ...(li.children.some(isReactionButton) ? { reacted: true as const } : {}) };
}

/** A reaction under a message (12/15): a button, not the actions button, named for a reaction or showing an emoji. */
const isReactionButton = (b: TreeNode) => b.role === 'button' && actionsLabel(b) === undefined
  && [b, ...descendants(b)].some((d) => d.name !== undefined && (/\breactions?\b/i.test(d.name) || /\p{Extended_Pictographic}/u.test(d.name)));

/** A day header: a known form (`M.day`) or a date-shaped text (`M.dayDate`). Nothing else is ever a day (12/13). */
const isDay = (t: string) => M.day.test(t) || M.dayDate.test(t);

/**
 * A reaction line (12/13): only emoji, digits, spaces and commas, with at least one emoji or
 * digit. A copy artifact of the page (the li-messaging-inbox guardrail), never the person's
 * words. It can hold no name, no time (no colon) and no closing line.
 */
const REACTION = /^(?=.*[\p{Extended_Pictographic}\d])[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️⃣\d\s,]+$/u;
export const isReactionLine = (t: string): boolean => REACTION.test(t);

/** The text a message with no words gets (an attachment or an image only), so the drafter sees something was sent. */
export const THREAD_ATTACHMENT_TEXT = '[attachment]';
/** The text a deleted message gets (12/14): the drafter sees that one was sent and then deleted, and nothing of it. */
export const THREAD_DELETED_TEXT = '[deleted message]';

// ── Refusal reasons the edge may print (privacy guard, 12/13) ─────────────────────────

/**
 * Every fixed reason sentence `parseThreadPane` gives with a refusal, word for word. The edge
 * prints a reason in its local summary only when `shownThreadReason` passes it: a reason that
 * is not one of these (or one of the role templates below with a known role) is withheld, so
 * no name, message text, address or headline can reach the summary through a reason, whatever
 * a later change to the parser does. A test keeps this list and the parser's literals equal.
 */
export const THREAD_REFUSAL_REASONS: ReadonlySet<string> = new Set([
  'a message with two speaker links',
  'a message with two different actions buttons',
  'a message with no speaker link',
  'a message whose picture names another person than its speaker link',
  'a message that is not a time and one text',
  'a message with no actions button',
  'a deleted message with other lines before its marker',
  'a deleted message among other messages of one group',
  'the other person\'s last message was deleted',
  'no "Messaging" heading in the page structure',
  'the "Messaging" heading has no parent in the page structure',
  'no person\'s conversation is open (no profile link as the pane\'s title)',
  'the pane\'s title link is not a profile address this layout knows',
  'the pane\'s title names nobody',
  'the page\'s expectation is neither the other person\'s message nor the person\'s own',
  'an outcome read without the stored binding (thread id, profile, anchor)',
  'an outcome read with a hash anchor and no ref maker to check it with',
  'a page structure line that is not one node (the structure is unusable)',
  'no page structure to read the conversation from',
  'the conversation that opened is not the row\'s sender\'s',
  'the tab did not end on a thread address',
  'the conversation that opened is not the one bound to the item (another thread id)',
  'the conversation that opened is not the one bound to the item (another profile)',
  'no message list after the pane\'s title',
  'an element of the message list that is neither a message nor a day header',
  'two day headers with no message between them',
  'a link in the message list that is not the opening profile card',
  'an opening profile card for another person',
  'the pane shows no message',
  'more messages than one load shows',
  'a speaker link that is not a profile address this layout knows',
  'another name under the participant\'s profile',
  'two profiles under the participant\'s name',
  'the person\'s own profile id (from the config) is not a profile id',
  'the pane\'s title is the person\'s own profile',
  'an outcome read without the person\'s own profile id (from the config)',
  'the pane\'s title has no second line to find the pane by in the page text',
  'the pane is in the page structure but not in the page text',
  'a message\'s text was not found in the pane\'s part of the page text',
  'a message\'s lines stand in the pane more often than the structure has that message',
  'the messages are not in the structure\'s order in the page text',
  'a message with no closing line before the next message',
  'a second closing line after the last message',
  'a message whose text holds a message head',
  'lines between two messages that are not the day header the structure has there',
  'a message longer than one message can be',
  'a speaker who is not the participant, and the person\'s own profile was not given',
  'a speaker who is neither the participant nor the person',
  'the pane\'s newest message is not the person\'s own',
  'the row\'s preview does not start with the person\'s own-word marker',
  'the pane\'s newest message does not start with the row\'s preview',
  'the read holds no message of the other person to find the ruling\'s anchor in',
  'the other person\'s last message is not the one the ruling answered',
  'the pane\'s newest message is not the other person\'s',
  'the row\'s preview is too short to bind a conversation to the row for the first time',
]);

/** The roles a role-templated reason may name: ARIA roles as the structure tool writes them. Anything else is withheld. */
export const THREAD_REASON_ROLES: ReadonlySet<string> = new Set([
  'alert', 'alertdialog', 'application', 'article', 'audio', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox', 'code',
  'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition', 'deletion', 'dialog', 'document', 'emphasis', 'feed',
  'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'iframe', 'image', 'img', 'insertion', 'label', 'link',
  'list', 'listbox', 'listitem', 'log', 'main', 'mark', 'marquee', 'math', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'meter', 'navigation', 'none', 'note', 'option', 'paragraph', 'presentation', 'progressbar', 'radio',
  'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox', 'section', 'separator', 'slider',
  'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'term',
  'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem', 'video',
]);

/** The reasons that name the role of an element the parser did not expect (`messageOf`, the message list). */
export const THREAD_ROLE_REASONS: readonly RegExp[] = [/^a message with a ([a-z]{1,20}) part$/, /^a ([a-z]{1,20}) element in the message list$/];

/**
 * A refusal's reason as the edge may print it: the reason itself when it is one of the
 * parser's fixed sentences, or a role template naming a known ARIA role; otherwise `null`
 * (the caller prints `(reason withheld)`). Pure; never echoes anything it did not vet.
 */
export function shownThreadReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  if (THREAD_REFUSAL_REASONS.has(reason)) return reason;
  for (const re of THREAD_ROLE_REASONS) {
    const m = re.exec(reason);
    if (m && THREAD_REASON_ROLES.has(m[1]!)) return reason;
  }
  return null;
}

/**
 * The open pane's title in a structure (checks N6 and the `thread_no_pane` ones of
 * `parseThreadPane`, in its order): under the `Messaging` heading's parent, the first `link`
 * after the heading, a profile link this layout knows, naming somebody. Or why there is none.
 */
function paneTitle(tree: { readonly nodes: readonly TreeNode[] }):
  | { readonly sibs: TreeNode[]; readonly title: TreeNode; readonly titleId: string }
  | { readonly code: ThreadRefusalCode; readonly reason: string; readonly notMessaging?: true } {
  const heading = tree.nodes.find((n) => n.role === 'heading' && n.name === M.heading);
  if (!heading) return { code: 'thread_unreadable', reason: 'no "Messaging" heading in the page structure', notMessaging: true };
  if (!heading.parent) return { code: 'thread_unreadable', reason: 'the "Messaging" heading has no parent in the page structure' };
  const sibs = heading.parent.children.filter((n) => n.index > heading.index);
  const title = sibs.find((n) => n.role === 'link');
  if (!title || !isProfile(title)) return { code: 'thread_no_pane', reason: 'no person\'s conversation is open (no profile link as the pane\'s title)' };
  const titleId = profileId(title.href);
  if (titleId === null) return { code: 'thread_no_pane', reason: 'the pane\'s title link is not a profile address this layout knows' };
  if (!title.children.some(isText)) return { code: 'thread_no_pane', reason: 'the pane\'s title names nobody' };
  return { sibs, title, titleId };
}

/**
 * Whether a thread-search page's structure shows an open person's conversation: the same
 * title check `parseThreadPane` starts with (`paneTitle`). The edge records it for the
 * structure it used (12/12, the bounded wait for a pane that renders late); the parse still
 * decides. A structure that is missing or unusable shows no pane.
 */
export function threadPaneShown(links: string | undefined): boolean {
  // An unusable structure (F10) gives no tree (`structureTree` returns null for it), so it shows no pane.
  const tree = structureTree(links);
  return tree !== null && !('code' in paneTitle(tree));
}

/**
 * What conversation a thread-search page OPENED, as the page itself shows it: the thread id the
 * tab ended on (as `parseThreadPane` takes it) and the pane title's profile (`profileHref` form),
 * each when shown. An observation only, never a binding: an outcome read's binding comes from
 * the edge's store. The one caller is the offline corpus replay (`replay-threads`), which has no
 * store and so cannot check a binding; it reads the person's own rows against what opened.
 *
 * With `name`: also `rowsNamed`, how many rows of the search's narrowed conversation list (the
 * first list after the "Messaging" heading, before the pane's title) show exactly that name. The
 * corpus capture by name keeps a page only when that is exactly one (several conversations under
 * one name: the search opened whichever ranks first).
 */
export function threadPaneOpened(read: PageRead, name?: string): { readonly threadId?: string; readonly profile?: string; readonly rowsNamed?: number } {
  const threadId = openedThread(read.navigateResult) ?? openedThread(frameOf(read.pageText).url);
  const tree = structureTree(read.links);
  const pane = tree ? paneTitle(tree) : null;
  const profile = pane && !('code' in pane) ? profileHref(pane.titleId) : undefined;
  let rowsNamed: number | undefined;
  if (name !== undefined && tree) {
    const heading = tree.nodes.find((n) => n.role === 'heading' && n.name === M.heading);
    const sibs = heading?.parent ? heading.parent.children.filter((n) => n.index > heading.index) : [];
    const titleAt = pane && !('code' in pane) ? pane.title.index : Infinity;
    const list = sibs.find((n) => n.role === 'list' && n.index < titleAt);
    const rowName = (li: TreeNode) => descendants(li).find((d) => d.role === 'generic' && d.name !== undefined)?.name;
    rowsNamed = list ? list.children.filter((li) => li.role === 'listitem' && rowName(li) === name).length : 0;
  }
  return { ...(threadId ? { threadId } : {}), ...(profile ? { profile } : {}), ...(rowsNamed !== undefined ? { rowsNamed } : {}) };
}

/**
 * The pane's part of the page text: after its header (name, headline), to the composer, the side
 * column or the footer. `cardLines`: the opening card's lines in parentheses as the STRUCTURE showed them,
 * when it showed any; only then may those exact lines stand, all of them in order, between the name and the headline.
 */
function paneRegion(ls: readonly Line[], participant: string, headline: string, side: readonly string[], cardLines: readonly string[] = []): { lo: number; hi: number } | null {
  let lo = -1;
  const n = cardLines.length;
  for (let i = 0; i + 1 < ls.length; i++) {
    if (ls[i]!.text !== participant) continue;
    if (showsNode(ls[i + 1]!.text, headline)) { lo = i + 2; break; }
    // The card's lines in parentheses (pronouns and others), all of them, in the structure's order (12/14).
    if (n > 0 && i + n + 1 < ls.length && cardLines.every((c, x) => normSpace(ls[i + 1 + x]!.text) === c) && showsNode(ls[i + n + 1]!.text, headline)) { lo = i + n + 2; break; }
  }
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
  return paneParse(read, target, ref, false);
}

/**
 * HISTORY read (12/13, the thread corpus only): a conversation opened by name, with no list row to
 * check it against. Checks 1 to 6 exactly as `parseThreadPane` (the participant must be `sender`,
 * the thread id, the structure, who said what, where each message starts and ends); check 7 (the
 * row's preview) is not made, as there is no row. Never an outcome read and never a bind: no
 * expectation, no binding. Its one caller is the offline `replay-threads`, which then builds the
 * row a list would show from what it read and runs `parseThreadPane` with it. Never used live.
 */
export function parseThreadHistory(read: PageRead, target: Pick<ThreadTarget, 'itemRef' | 'sender' | 'selfProfile' | 'selfAliases'>): ThreadPaneParse {
  const t: ThreadTarget = { itemRef: target.itemRef, sender: target.sender, preview: '', ...(target.selfProfile !== undefined ? { selfProfile: target.selfProfile } : {}), ...(target.selfAliases ? { selfAliases: target.selfAliases } : {}) };
  return paneParse(read, t, undefined, true);
}

function paneParse(read: PageRead, target: ThreadTarget, ref: RefMaker | undefined, history: boolean): ThreadPaneParse {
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
  const pane = paneTitle(tree);
  if ('code' in pane) return no(pane.code, pane.reason, pane.notMessaging === true);
  const { sibs, title, titleId } = pane;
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
  const groups: Group[] = [];
  let whole = false;
  /** The opening card's lines in parentheses (its pronouns, another name), in order (12/14). */
  const cardLines: string[] = [];
  let day: string | undefined;
  let prev: TreeNode | undefined;
  let skipped = 0;
  for (const k of list.children) {
    const before = prev;
    prev = k;
    if (k.role === 'listitem') {
      const g = messageOf(k, day);
      if (g === 'a message with no speaker link') {
        // 12/13, live: a follow-up message of the same sender can stand in its OWN listitem, with no speaker
        // link and no time, right after the previous one: it continues that group. Only right after a
        // listitem (never after a day header), only with no profile link at all, and its first text is no time.
        const closes = k.children.filter((c) => c.role === 'button' && actionsLabel(c) !== undefined);
        const last = groups[groups.length - 1];
        const firstText = k.children.find((c) => c.role === 'generic' && named(c))?.name;
        if (last && before?.role === 'listitem' && closes.length > 0 && !k.children.some((c) => isProfile(c))
          && closes.every((c) => actionsLabel(c) === last.closing) && !(firstText !== undefined && M.time.test(firstText))) {
          last.count += closes.length;
          // Its messages' own links follow the group's (review of #13004, S3).
          last.typedLinks = [...(last.typedLinks ?? []), ...typedLinksPerMessage(k.children, closes.length)];
          if (k.children.some(isReactionButton)) last.reacted = true;
          continue;
        }
      }
      if (typeof g === 'string') return no('thread_ambiguous', g);
      groups.push(g);
    } else if (k.role === 'generic' && named(k)) {
      const t = normSpace(k.name!);
      if (!groups.length && day === undefined && headline !== undefined && k.name === headline) continue; // the opening card's headline
      // The opening card's pronouns line (12/13): right after the card's name link (so before any day header or
      // message), once. A pronoun-shaped text anywhere else is refused, never taken as a day header. (No message
      // can come before it: a card name link after a message is refused above, so it would not be `before`.)
      // 12/14: so may another short line wholly in parentheses (skipped and counted), at most two such lines in all,
      // each right after the card's name link or the card line before it.
      if (M.cardNote.test(t)) {
        const afterCardName = before?.role === 'link' && named(before) && before.name === participant;
        const afterCardLine = cardLines.length > 0 && before?.role === 'generic' && named(before) && normSpace(before.name!) === cardLines[cardLines.length - 1];
        // At most one pronouns line, and no line twice (two pronouns lines stay refused, as before 12/14).
        const once = !cardLines.includes(t) && !(M.pronouns.test(t) && cardLines.some((c) => M.pronouns.test(c)));
        const inCard = day === undefined && !groups.length && (afterCardName || afterCardLine) && cardLines.length < M.cardNotesMax && once;
        if (inCard) {
          cardLines.push(t);
          if (!M.pronouns.test(t)) skipped++;
          continue;
        }
        if (M.pronouns.test(t)) return no('thread_ambiguous', 'an element of the message list that is neither a message nor a day header');
      }
      const last = groups[groups.length - 1];
      if (isDay(t)) {
        day = t;
        if (last) {
          if (last.dayAfter) return no('thread_ambiguous', 'two day headers with no message between them');
          last.dayAfter = true;
          last.between.push(t);
        }
        continue;
      }
      // 12/13: any other short text right after a `presentation` node is a system line ("… is now a connection",
      // "… left the conversation"): skipped and counted, never a day. Anywhere else, or longer, it is refused.
      if (before?.role === 'presentation' && t.length <= M.dayMax) {
        skipped++;
        if (last) last.between.push(t);
        // 12/15: right after a message (no day header since it), it may be a day header in a form not known here. The
        // previous day's label would then be wrong for the messages after it: they get none (unknown) instead.
        if (last && !last.dayAfter) day = undefined;
        continue;
      }
      return no('thread_ambiguous', 'an element of the message list that is neither a message nor a day header');
    } else if (k.role === 'link') {
      // The opening card: only above the first message, and only the participant's.
      if (groups.length || !isProfile(k)) return no('thread_ambiguous', 'a link in the message list that is not the opening profile card');
      if (named(k)) {
        if (k.name !== participant) return no('thread_ambiguous', 'an opening profile card for another person');
        whole = true;
      }
    } else if (k.role !== 'presentation' && k.role !== 'status') {
      return no('thread_ambiguous', `a ${k.role} element in the message list`);
    }
  }
  if (!groups.length) return no('thread_unreadable', 'the pane shows no message');
  if (groups.reduce((n, g) => n + g.count, 0) > M.maxMessages) return no('thread_ambiguous', 'more messages than one load shows');

  // 4. Speakers, by profile link: the pane title's profile is the participant, the person's own profile is the person.
  const ids = groups.map((g) => profileId(g.href));
  if (ids.some((id) => id === null)) return no('thread_ambiguous', 'a speaker link that is not a profile address this layout knows');
  for (let i = 0; i < groups.length; i++) {
    const mine = ids[i] === titleId;
    if (mine && groups[i]!.speaker !== participant) return no('thread_ambiguous', 'another name under the participant\'s profile');
    if (!mine && groups[i]!.speaker === participant) return no('thread_ambiguous', 'two profiles under the participant\'s name');
  }
  // The person: the profile the config names, and no other. Without one nobody is the person (N5): no "the one other
  // profile must be them". A message under any other profile is a third party's: refused where the messages are made.
  let selfId: string | null = null;
  if (target.selfProfile !== undefined) {
    selfId = profileId(`/in/${target.selfProfile}/`);
    if (selfId === null) return no('thread_unreadable', 'the person\'s own profile id (from the config) is not a profile id');
    if (selfId === titleId) return no('thread_ambiguous', 'the pane\'s title is the person\'s own profile');
  }
  // 12/13: the person's other ids (their member id): LinkedIn links their own messages by it.
  const selfIds = new Set<string>(selfId !== null ? [selfId] : []);
  for (const a of target.selfAliases ?? []) {
    const id = profileId(`/in/${a}/`);
    if (id === null) return no('thread_unreadable', 'the person\'s own profile id (from the config) is not a profile id');
    if (id === titleId) return no('thread_ambiguous', 'the pane\'s title is the person\'s own profile');
    selfIds.add(id);
  }
  // T4 P5: an outcome read is about the person's own message, so it cannot be read without knowing who the person is.
  if (expectSelf && selfId === null) return no('thread_unreadable', 'an outcome read without the person\'s own profile id (from the config)');

  // 5. Each group's head (speaker, pronouns, `•`, time), in the pane's part of the page text.
  if (headline === undefined) return no('thread_ambiguous', 'the pane\'s title has no second line to find the pane by in the page text');
  const ls = frameOf(read.pageText).body;
  const side = tree.nodes.find((n) => n.index > list.index && n.role === 'complementary');
  const region = paneRegion(ls, participant, headline, side ? descendants(side).filter(isText).map((n) => n.name!) : [], cardLines);
  if (!region) return no('thread_no_text', 'the pane is in the page structure but not in the page text');
  const { lo, hi } = region;
  const head = (g: Group): Matcher => g.lead !== undefined
    ? either(
      seq(exact(g.speaker), exact(g.lead), exact(M.bullet), exact(g.time)),
      seq(exact(g.speaker), exact(g.lead), exact(g.time)),
      seq(exact(g.speaker), exact(M.bullet), exact(g.time)),
      seq(exact(g.speaker), exact(g.time)),
    )
    : either(
      seq(exact(g.speaker), exact(M.bullet), exact(g.time)),
      seq(exact(g.speaker), exact(g.time)),
    );
  // Every place in the pane where a group's head stands, per distinct head: exactly as many as the structure has.
  const sig = (g: Group) => JSON.stringify([g.speaker, g.time, g.lead ?? null]);
  const heads = new Map<string, { members: number[]; hits: Array<{ start: number; end: number }> }>();
  groups.forEach((g, i) => {
    let h = heads.get(sig(g));
    if (!h) {
      h = { members: [], hits: [] };
      const mt = head(g);
      for (let s = lo; s < hi; s++) { const e = mt(ls, s); if (e >= 0 && e < hi) h.hits.push({ start: s, end: e }); }
      heads.set(sig(g), h);
    }
    h.members.push(i);
  });
  const at: Array<{ start: number; end: number }> = [];
  for (const h of heads.values()) {
    if (h.hits.length < h.members.length) return no('thread_ambiguous', 'a message\'s text was not found in the pane\'s part of the page text');
    if (h.hits.length > h.members.length) return no('thread_ambiguous', 'a message\'s lines stand in the pane more often than the structure has that message');
    h.members.forEach((i, k) => { at[i] = h.hits[k]!; });
  }
  for (let i = 1; i < at.length; i++) if (at[i]!.start <= at[i - 1]!.end) return no('thread_ambiguous', 'the messages are not in the structure\'s order in the page text');

  // 6. The messages: each one's text is the page text from its start (after the time, or after the previous
  // message's closing line) to its closing line. A group's window (its head to the next group's head, or the pane's
  // end) holds EXACTLY as many closing lines as the group has messages: a forged closing line in a message is one too many.
  const names = new Set(groups.map((g) => g.speaker));
  const headAt = (x: number) => {
    if (!names.has(ls[x]!.text)) return false;
    let y = x + 1;
    if (ls[y] !== undefined && (M.cardNote.test(normSpace(ls[y]!.text)) || ls[y]!.text === M.bullet)) y++;
    if (ls[y]?.text === M.bullet) y++;
    return ls[y] !== undefined && M.time.test(ls[y]!.text);
  };
  const messages: ThreadMessage[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]!;
    const a = at[i]!;
    const limit = i + 1 < at.length ? at[i + 1]!.start : hi;
    const closes: number[] = [];
    for (let x = a.end + 1; x < limit; x++) if (normSpace(ls[x]!.text) === g.closing) closes.push(x);
    if (closes.length < g.count) return no('thread_ambiguous', 'a message with no closing line before the next message');
    // The last group: nothing after its last closing line is read (a draft in the composer stands there), and no
    // further closing line may stand there (L6): the one before it was then not the message's end.
    if (closes.length > g.count) return no('thread_ambiguous', i + 1 === at.length ? 'a second closing line after the last message' : 'a message with no closing line before the next message');
    const who = ids[i] === titleId ? 'other' : ids[i] !== null && selfIds.has(ids[i]!) ? 'self' : null;
    if (who === null) return no('thread_group', selfId === null ? 'a speaker who is not the participant, and the person\'s own profile was not given' : 'a speaker who is neither the participant nor the person');
    let from = a.end + 1;
    if (g.deleted) {
      // The marker stands right after the head, alone: nothing of the message is read but that it was deleted.
      if (closes[0] !== from) return no('thread_ambiguous', 'a deleted message with other lines before its marker');
      messages.push({ speaker: who, time: g.time, text: THREAD_DELETED_TEXT, deleted: true, ...(g.day !== undefined ? { day: g.day } : {}) });
      from = closes[0]! + 1;
    }
    let nth = 0;
    for (const close of g.deleted ? [] : closes) {
      const links = g.typedLinks?.[nth++] ?? [];
      // The text's lines, with reaction lines at either end dropped (a copy artifact). When nothing else is left, the
      // reaction-shaped lines ARE the message (an emoji or a number sent on its own).
      // 12/15: only in a group that shows a reaction button; otherwise such a line is the person's own ("Thanks" then 🙏).
      let first = from, last = close - 1;
      while (g.reacted && first <= last && isReactionLine(ls[first]!.text)) first++;
      while (g.reacted && last >= first && isReactionLine(ls[last]!.text)) last--;
      if (first > last) { first = from; last = close - 1; }
      for (let x = first; x <= last; x++) if (headAt(x)) return no('thread_ambiguous', 'a message whose text holds a message head');
      const text = first <= last ? read.pageText.slice(ls[first]!.start, ls[last]!.end) : THREAD_ATTACHMENT_TEXT;
      if (text.length > M.messageMax) return no('thread_ambiguous', 'a message longer than one message can be');
      messages.push({ speaker: who, time: g.time, text, ...(g.day !== undefined ? { day: g.day } : {}), ...(links.length ? { links } : {}) });
      from = close + 1;
    }
    // Between this group's last closing line and the next group: only what the structure has there (day headers,
    // system lines), in its order. Reaction lines are dropped first.
    if (i + 1 < at.length) {
      const gap = ls.slice(from, limit).map((l) => normSpace(l.text)).filter((t) => !isReactionLine(t));
      if (gap.length !== g.between.length || gap.some((t, x) => t !== g.between[x])) return no('thread_ambiguous', 'lines between two messages that are not the day header the structure has there');
    }
  }
  if (messages.length > M.maxMessages) return no('thread_ambiguous', 'more messages than one load shows');

  // 7. The pane is the row's conversation as the list showed it.
  const newest = messages[messages.length - 1]!;
  // Party keys P2 (12/20, a1): the other party's MEMBER id, case kept, from the pane's own title link and the links of
  // the participant's own message groups only (never a card, a shared post or another speaker). Several different ids
  // among them: none (never a guess). The title a vanity link: none.
  const memberIds = new Set<string>();
  const titleMember = memberIdOf(title.href);
  if (titleMember !== null) {
    memberIds.add(titleMember);
    for (let i = 0; i < groups.length; i++) if (ids[i] === titleId) { const m = memberIdOf(groups[i]!.href); if (m !== null) memberIds.add(m); }
  }
  // Review of #13068 (S1): a FIRST bind (no conversation held for the row yet) attaches a member id only when the search's
  // narrowed list shows exactly one conversation under the sender's name. The first bind itself rests on the row's preview
  // (a prefix of the newest message); with a second conversation under the same name, a sender who copies the opening words
  // could have the wrong conversation bound, and its id would become the row's identity. One row under that name means the
  // search had no other conversation to open. A bound read (the edge holds this conversation's thread id and profile, and
  // refuses another) needs no such check.
  const firstBindAlone = target.bound === true || threadPaneOpened(read, target.sender).rowsNamed === 1;
  const participantMemberId = memberIds.size === 1 && firstBindAlone ? [...memberIds][0]! : undefined;
  const thread: ThreadRead = { itemRef: target.itemRef, threadId, participant, participantHref: profileHref(titleId), ...(participantMemberId !== undefined ? { participantMemberId } : {}), messages, startMissing: !whole, ...(skipped ? { skippedLines: skipped } : {}) };
  if (history) return { ok: true, thread };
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
    // A deleted message is never an anchor: its fixed text would match any other deleted message (review of #12617, F2).
    if (messages[lastOther]!.deleted) return no('thread_anchor_mismatch', 'the other person\'s last message was deleted');
    const anchored = 'text' in binding!.anchor
      ? messages[lastOther]!.text === binding!.anchor.text
      : threadAnchorHash(ref!, messages[lastOther]!.text) === binding!.anchor.hash;
    if (!anchored) return no('thread_anchor_mismatch', 'the other person\'s last message is not the one the ruling answered');
    return { ok: true, thread: { ...thread, sentReply: messages.slice(lastOther + 1) } };
  }
  // 12/13, list snippet lag (li-messaging-inbox: "he had the last word after all; nothing owed"): the newest message is
  // the person's own, and the row's preview is the start of the OTHER person's last message. A normal read: the edge
  // drafts only for a thread that ends on the other person's message, so nothing is drafted for it. The row is checked
  // against that last message of theirs exactly as it would be against the newest (start, and N4 for a first bind).
  let checked = newest;
  if (newest.speaker !== 'other') {
    const lastOther = [...messages].reverse().find((m) => m.speaker === 'other');
    if (lastOther === undefined || !startsWithPreview(lastOther.text, target.preview)) return no('thread_row_mismatch', 'the pane\'s newest message is not the other person\'s');
    checked = lastOther;
  }
  if (!startsWithPreview(checked.text, target.preview)) return no('thread_row_mismatch', 'the pane\'s newest message does not start with the row\'s preview');
  // N4: a first bind needs a preview that tells the conversation.
  if (target.bound !== true && !bindsFirst(checked.text, target.preview)) return no('thread_row_mismatch', 'the row\'s preview is too short to bind a conversation to the row for the first time');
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
