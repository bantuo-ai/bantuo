import type { MarkedRead, PageSpec, ParseAmbiguity, ParseResult, RawItem, RefMaker, RowSkipCode } from '../../types.ts';
import { deepLink, threadPage } from '../pages.ts';
import { frameOf, lineStartsWithNode, normSpace, structureNodes } from '../text.ts';
import type { PageLayout } from './layout.ts';

// Layout `messaging@2026-12`, the real page of 12/2: the frame (its URL is the conversation the list opened), `Messaging`,
// the folder tabs (`Focused`, `Jobs`, `Unread`, …), `Jump to active conversation details`,
// then one row per conversation: the name, a date line (`9:10 AM`, `Nov 28`, a weekday), the
// preview on one line (`You: …` when the person wrote last), and an unread count line (`1`)
// on unread rows; then `More inboxes` and the footer. In the structure the rows are the
// list items of the first list after the `Messaging` heading: name, date and preview nodes,
// plus `Unread messages` on unread rows. The real list showed no thread link per row; a row
// that has one gives its thread id, from its OWN link only (second security review, 12/2, F9):
// a link node of the row's list item that is not nested under a text node (a name, a date, a
// preview), whose href is the whole path `/messaging/thread/<id>/` (absolute on
// www.linkedin.com, or relative). A link a stranger put in a preview sits under the preview's
// node, so it never names the row's thread (its ref, deep link, what a load may mark read, or
// a thread to open). A row whose own links name two different threads is dropped on its own
// (`row_thread_ambiguous`).
//
// Seen 12/2 (late; the same layout, a case it did not cover): the conversation the list opened
// can render in the page text right after the last row, before `More inboxes`: its header
// (the other person's name and headline, the two text nodes of a profile link that follows
// the row list in the structure), then the thread itself. That pane is never read.
//
// Seen 12/2 (the first scheduled sweep): the page text held more conversation rows than the
// 20 the structure listed (`read_page` most likely caps or virtualizes the list). When the
// first N text rows match the N structure rows under every check below, the text rows after
// the Nth are passed over: no items, counted as `rows_unconfirmed`. They must each read as a
// row by text shape and end at the end of the list or the opened conversation's header, as
// the rows themselves must. A stranger's lines in the LAST row's preview fall into that tail
// (never items); in an earlier row's preview they still shift the next row and fail the list.
//
// Seen 12/2 (night, the sweeps of 18:07 and 18:25): the opened conversation's header
// right after the 20th row, no tail rows at all, yet the list failed. The header's second
// line (the other person's headline) was longer than `read_page` keeps: the structure's node
// held its first 100 characters, the page text the whole line, so the exact header match
// missed and the header was read as tail lines that are not rows. The header now matches as
// the rows do, but stricter: its first line (the name) exactly, each later line equal to its
// node or, when the node is at the cut length, starting with the WHOLE node (`paneLineCut`).
// The header is only ever a stop after the last confirmed row, so it can end the list, never
// move a confirmed row.
//
// Rows are cut by the STRUCTURE, not by the text (founder decision 12/2, per-row fail closed):
// each structure row says how many text lines its row has (its text nodes, plus the count line
// when it is unread), and the text row must match it line for line (the name exactly, every
// other line its node, a count line exactly where the structure marks the row unread). After
// the last structure row the text must reach the end of the list or the opened conversation's
// header, exactly. Any break of that match drops the whole list as `parse_ambiguous`: rows in
// the text and the structure that differ in number, order or content, a count line the
// structure does not mark, a line left over or missing. A stranger's preview sits inside one
// node, so it cannot add, split or merge a structure row; lines it adds to the TEXT shift every
// later row off its structure row, and the list fails.
//
// Only once a row's boundaries are confirmed that way is its SHAPE judged: a confirmed row that
// is not a conversation row the layout reads (no date line where the shape puts it, more lines
// than a row has, a name or a preview shaped like row structure) is dropped on its own and
// counted in `rowSkipped` by code, while the other rows still give items. Rows that are
// recognizably not DMs (sponsored, InMail, drafts, a conversation with no message yet) are
// counted in `skipped` and never items.

/** The markers of this layout: what a future layout patch changes. */
export const MESSAGING_2026_12_MARKERS = {
  heading: 'Messaging',
  /** Folder tabs after the heading. */
  folders: /^(?:focused|other|jobs|unread|my connections|inmail|starred|archived|spam|sent|drafts)$/i,
  /** An optional line before the rows. */
  jump: /^jump to active conversation details$/i,
  /** Where the rows end, besides the footer. */
  end: /^(?:more inboxes|load more conversations)$/i,
  /** A row's date line. */
  date: /^(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:, \d{4})?|\d{1,2}:\d{2}\s?(?:am|pm)|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*|yesterday|today|now|\d{1,2}\/\d{1,2}\/\d{2,4})$/i,
  /** An unread row's count line, after its preview. */
  unreadCount: /^\d{1,3}\+?$/,
  /** The structure's unread marker inside a row. */
  structureUnread: 'Unread messages',
  /**
   * Who spoke last, from the preview's START only, as `messaging-list.js` and
   * `bantuo-threads.js` decide it: `You: …` or `You sent …` means the person wrote last.
   * Anchored, so a preview holding "You:" further in never flips the speaker.
   */
  selfLast: /^(?:You:\s|You sent\b)/,
  /**
   * A preview that starts with "you" in any other way (`You reacted …`, `You were added …`,
   * a lower-case `you: …`): neither clearly the person's own message nor the other's. A read
   * row like this is not an item; it is counted as `speaker_unknown`.
   */
  selfOther: /^you\b/i,
  /** Rows that are not a person's conversation (the extractors' `sponsored` and `inmail` kinds). Never items. */
  sponsored: /^Sponsored\b|LinkedIn Offer/i,
  inmail: /^InMail\b/i,
  /** A draft the person has not sent: the row shows it in place of the last message. Never an item. */
  draft: /^Draft:\s/,
  /** The opened conversation's header after the rows: a profile link in the structure. */
  paneLink: /^(?:https:\/\/www\.linkedin\.com)?\/in\/[^/\s]+\/?$/,
  /**
   * The length at which `read_page` cut a header line's node (12/2: a headline of more than
   * 100 characters showed whole in the text, its first 100 in the structure). A node this long
   * or longer may be a prefix of its text line; a shorter node must equal its line.
   */
  paneLineCut: 100,
  /** A group conversation's name (the extractors' `group`): whose message its preview is cannot be told from the row. */
  group: / and \d+ others?$/i,
} as const;

const M = MESSAGING_2026_12_MARKERS;
const MSG_FOLDERS = M.folders;
const MSG_JUMP = M.jump;
const MSG_END = M.end;
const LIST_DATE = M.date;
const UNREAD_COUNT = M.unreadCount;
/** A row's own thread link: the WHOLE href, anchored (F9), never a thread path found inside another URL. */
const THREAD_PATH = /^(?:https:\/\/www\.linkedin\.com)?\/messaging\/thread\/([A-Za-z0-9_=-]{1,128})\/?$/;

/**
 * Who wrote a row's last message, INFERRED from its preview's opening words the way the
 * existing extractors do. Not a fact of the page: the preview is text the other person
 * controls (F14), so `self` can be forged by a stranger's message starting `You: `.
 */
export type LastSpeaker = 'self' | 'other' | 'unknown';
/** What a row is: a person's conversation, or a row that is never an item. */
export type RowKind = 'dm' | 'sponsored' | 'inmail' | 'draft' | 'group';

export function rowKind(name: string, preview: string): RowKind {
  if (M.inmail.test(preview)) return 'inmail';
  if (M.sponsored.test(preview)) return 'sponsored';
  if (M.draft.test(preview)) return 'draft';
  if (M.group.test(name)) return 'group';
  return 'dm';
}

/**
 * The last speaker, from the preview's start alone. `self` for `You: …` or `You sent …`;
 * `unknown` for an empty preview, any other start with "you", or a group row (its preview
 * may be any member's); else `other`.
 */
export function lastSpeaker(name: string, preview: string): LastSpeaker {
  const p = preview.trim();
  if (!p) return 'unknown';
  if (M.selfLast.test(p)) return 'self';
  if (M.selfOther.test(p)) return 'unknown';
  if (rowKind(name, p) === 'group') return 'unknown';
  return 'other';
}

export interface Conversation {
  readonly name: string;
  readonly date: string;
  readonly preview: string;
  readonly unread: boolean;
  readonly threadId?: string;
  readonly start: number;
  readonly end: number;
}

interface ListRow {
  readonly texts: string[];
  readonly unread: boolean;
  readonly threadId?: string;
  /** The row's own links named more than one thread: the row is dropped (`row_thread_ambiguous`). */
  readonly threadAmbiguous?: boolean;
}

/** The structure of the list: its rows, and the opened conversation's header after them (its text nodes), if any. */
export interface ListStructure {
  readonly rows: ListRow[];
  readonly pane?: readonly string[];
}

/** The conversation rows of a `read_page` structure, or null without the list. */
export function conversationRows(links: string | undefined): ListRow[] | null {
  return listStructure(links)?.rows ?? null;
}

/**
 * The list's structure: the list items of the first list after the `Messaging` heading, each
 * with its text nodes (non-empty names) and its unread marker; and, when the list's next
 * sibling past any buttons is a profile link, that link's text nodes: the header of the
 * conversation the list opened, which the page text can show right after the rows (12/2).
 */
export function listStructure(links: string | undefined): ListStructure | null {
  const nodes = structureNodes(links);
  if (!nodes) return null; // a line that is not one node: the structure is unusable (F10)
  const h = nodes.findIndex((n) => n.role === 'heading' && n.name === M.heading);
  if (h < 0) return null;
  const l = nodes.findIndex((n, x) => x > h && n.role === 'list');
  if (l < 0) return null;
  const base = nodes[l]!.indent;
  const rows: Array<{ texts: string[]; unread: boolean; threads: Set<string> }> = [];
  let cur: (typeof rows)[number] | null = null;
  // The indents of the text nodes (named generics) open above the current node in this row.
  let textAbove: number[] = [];
  let x = l + 1;
  for (; x < nodes.length; x++) {
    const n = nodes[x]!;
    if (n.indent <= base) break;
    if (n.indent === base + 1) {
      cur = n.role === 'listitem' ? { texts: [], unread: false, threads: new Set() } : null;
      if (cur) rows.push(cur);
      textAbove = [];
      continue;
    }
    if (!cur) continue;
    while (textAbove.length && textAbove[textAbove.length - 1]! >= n.indent) textAbove.pop();
    const isText = n.role === 'generic' && n.name !== undefined && normSpace(n.name) !== '';
    // An empty name shows no line in the page text, so it is no line of the row.
    if (isText) {
      if (n.name === M.structureUnread) cur.unread = true;
      else cur.texts.push(n.name!);
    }
    // The row's own link only: never one nested under a text node (a stranger's link in a preview).
    if (n.role === 'link' && !textAbove.length && n.href !== undefined) {
      const t = THREAD_PATH.exec(n.href);
      if (t) cur.threads.add(t[1]!);
    }
    if (isText) textAbove.push(n.indent);
  }
  // The list's next siblings: any buttons (with their children), then the opened conversation's profile link.
  while (x < nodes.length && nodes[x]!.indent === base && nodes[x]!.role === 'button') {
    x++;
    while (x < nodes.length && nodes[x]!.indent > base) x++;
  }
  const link = nodes[x];
  const out = rows.map((r): ListRow => ({
    texts: r.texts, unread: r.unread,
    ...(r.threads.size === 1 ? { threadId: [...r.threads][0]! } : {}),
    ...(r.threads.size > 1 ? { threadAmbiguous: true } : {}),
  }));
  if (!link || link.indent !== base || link.role !== 'link' || !M.paneLink.test(link.href ?? '')) return { rows: out };
  const pane: string[] = [];
  for (let y = x + 1; y < nodes.length && nodes[y]!.indent > base; y++) {
    const n = nodes[y]!;
    if (n.indent === base + 1 && n.role === 'generic' && n.name !== undefined && normSpace(n.name)) pane.push(n.name);
  }
  return pane.length ? { rows: out, pane } : { rows: out };
}

/** Whether a page-text line is its structure node: equal, or starting with the node's opening (`read_page` cuts long names). */
const isNodeLine = (line: string, node: string) => normSpace(line) === normSpace(node) || lineStartsWithNode(line, node);

/**
 * Whether the page text at `at` is the opened conversation's header, as the structure's
 * profile link has it: the first line (the name) exactly, every later line equal to its node
 * or, only when the node is at `read_page`'s cut length, starting with the whole node.
 */
function isPaneHeader(ls: readonly { text: string }[], at: number, pane: readonly string[]): boolean {
  return pane.every((t, k) => {
    const line = ls[at + k]?.text;
    if (line === undefined) return false;
    if (line === t) return true;
    if (k === 0) return false; // the name: exactly
    return t.length >= M.paneLineCut && line.startsWith(t); // raw: a trimmed node would be a shorter prefix
  });
}

/**
 * A confirmed row's shape: null when it is a conversation row (name, date, preview), else why
 * not. `no-message` (a name and a date, nothing sent yet) is a kind of row, counted in
 * `skipped`; the codes are rows that do not fit, counted in `rowSkipped`.
 */
function rowShape(texts: readonly string[]): RowSkipCode | 'no-message' | null {
  const name = texts[0]!, date = texts[1], preview = texts[2];
  if (date === undefined || !LIST_DATE.test(date)) return 'row_no_date';
  if (LIST_DATE.test(name) || UNREAD_COUNT.test(name) || MSG_FOLDERS.test(name)) return 'row_name_shape';
  if (preview === undefined) return 'no-message';
  if (texts.length > 3) return 'row_extra_lines';
  if (LIST_DATE.test(preview) || UNREAD_COUNT.test(preview)) return 'row_preview_shape';
  return null;
}

export interface ConversationParse {
  readonly conversations: Conversation[];
  readonly ambiguous?: ParseAmbiguity;
  /** Confirmed rows dropped on their own, by code (their boundaries held; their shape did not fit). */
  readonly rowSkipped?: ReadonlyMap<RowSkipCode, number>;
  /** Confirmed rows with no message yet: never items. */
  readonly noMessage?: number;
  /**
   * Rows in the page text past the structure's last row (12/2, first scheduled sweep): read as
   * row-shaped lines up to the end of the list or the opened conversation's header, never items.
   */
  readonly rowsUnconfirmed?: number;
}

/**
 * The rows in the page text after the structure's last row, up to the end of the list or the
 * opened conversation's header (12/2, the first scheduled sweep: `read_page` listed 20 rows
 * while the text went on). Each must read as a row by its TEXT shape alone: a name (not a date
 * or a count), a date line, then an optional preview and an optional count line. Returns how
 * many there are, or a reason they cannot be passed over: a line that does not read as a row,
 * or no end. Nothing here is ever an item; the count is all that is kept.
 */
function unconfirmedTail(ls: readonly { text: string }[], from: number, stop: (at: number) => boolean): number | { notRows: number } | 'no-end' {
  let i = from, n = 0;
  for (;;) {
    if (i >= ls.length) return 'no-end';
    if (stop(i)) return n;
    const name = ls[i]!.text, date = ls[i + 1]?.text;
    if (date === undefined || !LIST_DATE.test(date) || LIST_DATE.test(name) || UNREAD_COUNT.test(name)) return { notRows: n };
    i += 2;
    // A preview, unless the next line is the end, the header, or another row's name (a date follows it).
    if (i < ls.length && !stop(i) && !LIST_DATE.test(ls[i + 1]?.text ?? '')) {
      if (UNREAD_COUNT.test(ls[i]!.text)) return { notRows: n };
      i++;
      if (i < ls.length && UNREAD_COUNT.test(ls[i]!.text)) i++;
    }
    n++;
  }
}

export function parseConversations(text: string, links?: string): ConversationParse {
  const S = 'messaging';
  const fail = (reason: string): ConversationParse => ({ conversations: [], ambiguous: { section: S, code: 'parse_ambiguous', reason } });
  const ls = frameOf(text).body;
  const m = ls.findIndex((l, x) => l.text === M.heading && MSG_FOLDERS.test(ls[x + 1]?.text ?? ''));
  if (m < 0) return fail('no "Messaging" header with its folder tabs');
  let i = m + 1;
  while (i < ls.length && MSG_FOLDERS.test(ls[i]!.text)) i++;
  if (ls[i] && MSG_JUMP.test(ls[i]!.text)) i++;

  if (links !== undefined && structureNodes(links) === null) return fail('a page structure line that is not one node (the structure is unusable)');
  const struct = listStructure(links);
  if (!struct) return fail('no page structure to check the conversation rows against');

  // Cut the text into rows by the STRUCTURE, and confirm every row line for line. Any break
  // here is a break of the row boundaries: the whole list fails.
  const out: Conversation[] = [];
  const skips = new Map<RowSkipCode, number>();
  let noMessage = 0;
  for (const s of struct.rows) {
    if (!s.texts.length) return fail('a conversation row with no text in the page structure');
    const len = s.texts.length + (s.unread ? 1 : 0);
    if (i + len > ls.length) return fail(`fewer conversation rows in the page text than the ${struct.rows.length} in the page structure`);
    const lines = ls.slice(i, i + len);
    if (lines[0]!.text !== s.texts[0] || s.texts.some((t, k) => k > 0 && !isNodeLine(lines[k]!.text, t))) {
      return fail('a conversation row that does not match its row in the page structure');
    }
    const count = s.unread ? lines[len - 1]! : undefined;
    if (count && !UNREAD_COUNT.test(count.text)) return fail('a conversation row whose unread state differs from the page structure');
    if (!s.unread && UNREAD_COUNT.test(ls[i + len]?.text ?? '')) return fail('a conversation row whose unread state differs from the page structure');
    i += len;
    // The row's boundaries hold. Its own links naming two threads: which is its thread cannot be told (F9).
    if (s.threadAmbiguous) { skips.set('row_thread_ambiguous', (skips.get('row_thread_ambiguous') ?? 0) + 1); continue; }
    // Now its own shape, judged for this row alone.
    const shape = rowShape(s.texts.map((_, k) => lines[k]!.text));
    if (shape === 'no-message') { noMessage++; continue; }
    if (shape) { skips.set(shape, (skips.get(shape) ?? 0) + 1); continue; }
    const name = lines[0]!, date = lines[1]!, preview = lines[2]!;
    out.push({
      name: name.text, date: date.text, preview: preview.text, unread: s.unread, start: name.start, end: (count ?? preview).end,
      ...(s.threadId !== undefined ? { threadId: s.threadId } : {}),
    });
  }

  // After the last structure row, the text must be at the end of the list, or at the opened
  // conversation's header exactly. Text rows past the structure's last row (12/2: `read_page`
  // listed 20 while the text went on) are passed over only when every one reads as a row and
  // they too end at the end of the list or the header: never items, counted. Anything else is
  // a line the structure does not explain, and the list fails.
  const stop = (at: number) => (MSG_END.test(ls[at]!.text) || (ls[at]!.text === 'About' && ls[at + 1]?.text === 'Accessibility'))
    || (!!struct.pane && isPaneHeader(ls, at, struct.pane));
  const tail = unconfirmedTail(ls, i, stop);
  if (tail === 'no-end') return fail('no end to the conversation list');
  if (typeof tail === 'object') {
    // Which it was matters to whoever reads the run record: tail rows then a stray line, or a
    // stray line right after the last confirmed row (no tail rows at all).
    return fail(tail.notRows
      ? `more conversation rows in the page text than the ${struct.rows.length} in the page structure, and lines after them that do not read as rows`
      : `lines after the ${struct.rows.length} conversation rows of the page structure that read neither as rows, the end of the list nor the opened conversation's header`);
  }
  return {
    conversations: out, ...(skips.size ? { rowSkipped: skips } : {}), ...(noMessage ? { noMessage } : {}),
    ...(tail ? { rowsUnconfirmed: tail } : {}),
  };
}

/**
 * The messaging list. A DM item comes from:
 *   - an unread row (name, date, preview, its count), whoever wrote last; and
 *   - since 2026-12-02 (founder's call), a READ row whose preview shows the other person
 *     spoke last: a conversation owed a reply.
 * Never from a sponsored, InMail or draft row or a row with no message yet (counted in
 * `skipped`), never from a row whose shape did not fit (counted in `rowSkipped`), and never from a read row
 * whose last speaker cannot be told from its preview (counted as `speaker_unknown`, in
 * `undetermined`). A read row whose preview starts `You: ` is the person's own last word: no
 * item, counted in `skipped` as `self_last` (second security review, 12/2, F14). Each item
 * carries `fields` `unread` (`yes`/`no`, from the structure's marker and the count line) and
 * `last-speaker`; they go out as the digest's fields (no new event type). `last-speaker` is
 * NOT a page fact: it is INFERRED from the preview's opening words, which the other person
 * writes (a preview that starts `You: ` reads as the person's own). The ruler is told so.
 *
 * The body is the whole row (name, date line, preview, count), an exact slice of the page.
 * Whether the item changed is decided on `changeBasis` = name + preview only (12/2): the date
 * label ages (`9:10 AM` → `Yesterday` → a weekday → `Nov 28`) and the count goes when the
 * row is read, and neither is a new message. So a row whose only change is its date label
 * or its unread state is the same item and is not ruled again; its `unread` field stays as
 * it was when the item was last ruled (the plane holds one digest per observation, and a
 * read-only change is not an observation). A new preview is a new message: the item changes.
 * The trade-off: a new message whose preview reads exactly like the last one is not seen as
 * a change.
 *
 * Still from list rows only: a thread page is offered as a follow-up only for an unread row
 * whose thread id is known, and the edge opens it only under its thread cap (0 by default
 * since 2026-12-02: T2 opens no thread).
 *
 * Loading the list itself opens one conversation, which LinkedIn may mark read. Which one:
 * the thread the tab ended on (the navigate result, else the frame's URL, which on the real
 * page named a thread); else the list's top row; else unknown.
 */
export function parseMessagingList(text: string, links: string | undefined, navigateResult: string | undefined, ref: RefMaker): ParseResult {
  const items: RawItem[] = [];
  const follow: PageSpec[] = [];
  const { conversations: convs, ambiguous, rowSkipped, noMessage, rowsUnconfirmed } = parseConversations(text, links);
  const refOf = (c: Conversation) => (c.threadId ? `dm:${c.threadId}` : ref('dm-list', c.name));
  const skipped = new Map<string, number>();
  if (noMessage) skipped.set('no-message', noMessage);
  let speakerUnknown = 0;
  for (const c of convs) {
    const kind = rowKind(c.name, c.preview);
    if (kind === 'sponsored' || kind === 'inmail' || kind === 'draft') { skipped.set(kind, (skipped.get(kind) ?? 0) + 1); continue; }
    const speaker = lastSpeaker(c.name, c.preview);
    if (!c.unread) {
      // The person had the last word: nothing owed. Counted (`self_last`, F14): the preview
      // is text a stranger controls, so a row dropped this way must show in the run record.
      if (speaker === 'self') { skipped.set('self_last', (skipped.get('self_last') ?? 0) + 1); continue; }
      if (speaker === 'unknown') { speakerUnknown++; continue; } // fail closed: never guessed
    }
    items.push({
      kind: 'dm',
      externalRef: refOf(c),
      body: text.slice(c.start, c.end),
      party: { name: c.name },
      deepLink: deepLink('dm', c.threadId ? { threadId: c.threadId } : {}),
      personWritten: true,
      fields: { unread: c.unread ? 'yes' : 'no', 'last-speaker': speaker },
      // What decides "changed": the name and the preview, never the date line or the unread
      // count, which age and clear on their own (see RawItem.changeBasis).
      changeBasis: [c.name, c.preview],
      ...(c.threadId ? { threadRef: c.threadId } : {}),
    });
    if (c.unread && c.threadId) follow.push(threadPage(c.threadId));
  }
  const opened = openedThread(navigateResult) ?? openedThread(frameOf(text).url);
  return {
    items, follow, mayMarkRead: [listMarksRead(convs, opened, refOf)],
    ...(skipped.size ? { skipped: [...skipped].map(([what, count]) => ({ section: 'messaging', what, count })) } : {}),
    ...(speakerUnknown ? { undetermined: [{ section: 'messaging', code: 'speaker_unknown' as const, count: speakerUnknown }] } : {}),
    ...(rowSkipped ? { rowSkipped: [...rowSkipped].map(([code, count]) => ({ section: 'messaging', code, count })) } : {}),
    ...(rowsUnconfirmed ? { rowsUnconfirmed: [{ section: 'messaging', code: 'rows_unconfirmed' as const, count: rowsUnconfirmed }] } : {}),
    ...(ambiguous ? { ambiguous: [ambiguous] } : {}),
  };
}

/** The thread id in a URL the tab ended on (percent-encoded there, as `threadPage` writes it), or undefined. */
function openedThread(where: string | undefined): string | undefined {
  const m = /\/messaging\/thread\/([A-Za-z0-9_=%-]{1,384})\/?/.exec(where ?? '');
  if (!m) return undefined;
  let id: string;
  try { id = decodeURIComponent(m[1]!); } catch { return undefined; }
  return /^[A-Za-z0-9_=-]{1,128}$/.test(id) ? id : undefined;
}

function listMarksRead(convs: Conversation[], opened: string | undefined, refOf: (c: Conversation) => string): MarkedRead {
  if (opened) {
    const c = convs.find((x) => x.threadId === opened);
    return {
      page: 'messaging', basis: 'navigate-result', threadId: opened, deepLink: deepLink('dm', { threadId: opened }),
      ...(c ? { itemRef: refOf(c), unread: c.unread } : {}),
    };
  }
  const top = convs[0];
  if (top) {
    return {
      page: 'messaging', basis: 'top-row', itemRef: refOf(top), unread: top.unread,
      deepLink: deepLink('dm', top.threadId ? { threadId: top.threadId } : {}), ...(top.threadId ? { threadId: top.threadId } : {}),
    };
  }
  return { page: 'messaging', basis: 'unknown', deepLink: deepLink('dm') };
}

/** The messaging list as LinkedIn laid it out on 2026-12-02. */
export const MESSAGING_2026_12: PageLayout = {
  id: 'messaging@2026-12',
  page: 'messaging',
  recognize: (read) => {
    const ls = frameOf(read.pageText).body;
    return ls.some((l, x) => l.text === M.heading && MSG_FOLDERS.test(ls[x + 1]?.text ?? ''));
  },
  parse: (_page, read, _now, ref) => parseMessagingList(read.pageText, read.links, read.navigateResult, ref),
};

