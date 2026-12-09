import type { RefMaker } from '../../types.ts';
import { deepLink } from '../pages.ts';
import { drop, frameOf, relativeTime, sectionResult, tally, type Line, type SectionParse } from '../text.ts';
import type { PageLayout } from './layout.ts';

// Layout `invitations@2026-12`, the real page of 12/2: the frame, `Manage invitations`, the `Received` and `Sent` tabs, a
// filter line with the count (`Focused 1`), then the received invitations, each
// `<name> wants to connect`, a headline, then `Ignore` and `Accept`; then a
// `Suggestions for you` section of people to connect with (name, headline, a mutual or
// "Based on your profile" line, `Connect`), then the footer. Suggestions are not invitations
// and never make an item: the received section ends where they begin.
//
// Two cases seen on a later real page of 12/2 (the same layout, extended):
//   - sub-filter chips after the count line, each with its own number (`Verified 1`,
//     `Mutual Connections 1`). They count a subset of the invitations, never the total: each
//     must be at most the count, they may appear only in the filter run before the first
//     invitation, and a note line shaped like one breaks the page as any structure line does;
//   - a connect head split over two lines: the name on its own line, then `wants to connect`
//     alone on the next (the other invitation on the same page kept the one-line head).
//
// Security review F4 (12/2), kept: a stranger's note holding `Ignore`/`Accept` lines, a head
// line, a time or a mutual line must not make an invitation from another party. So:
//   - every block has the exact shape: its head line (`<name> wants to connect`, or the
//     name alone followed by a `wants to connect` line; a page,
//     newsletter or event invitation is read, counted and skipped), an optional headline,
//     an optional mutual line, an optional time line, then `Ignore` and `Accept`; then, when
//     the invitation carries a note, the note lines and `Reply to <name>` (the name, or the
//     start of it, as the existing extractors found on cards with notes; no real note was on
//     the 12/2 page);
//   - a note line may not look like page structure (a head, a time, a mutual line, an
//     action, a tab, a section header, a Reply line): a note holding one is left without its
//     Reply line, so its lines start a block that has no head line, and the page breaks. A
//     lone `Ignore`, `Accept` or `Reply to` line breaks the page too;
//   - lines left open when the section ends (a block without its buttons) break the page;
//   - the page shows exactly one count, and the blocks number exactly that. A forged block
//     can copy a real block line for line, so only the count tells: forging adds a block,
//     never to the count.
// Any break drops every invitation on the page and records `parse_ambiguous`.

/** The markers of this layout: what a future layout patch changes. */
export const INVITATIONS_2026_12_MARKERS = {
  /** The page header, then its two tabs, on consecutive lines. */
  header: ['Manage invitations', 'Received', 'Sent'],
  /** Filter lines after the tabs; the one with a number is the invitation count (`Focused 1`). */
  filter: /^(?:all|focused|other|people|newsletters|events|pages|invitations|received)(?:\s*\(?(\d{1,4})\)?)?$/i,
  /** Sub-filter chips after the count, each counting a subset (`Verified 1`, `Mutual Connections 1`): never the total. */
  subFilter: /^(?:verified|mutual connections?)\s*\(?(\d{1,4})\)?$/i,
  /** Where the received invitations end (the suggestions section), besides the footer. */
  sectionEnd: /^(?:suggestions for you|people you may know\b.*|more suggestions\b.*)$/i,
  /** A connect invitation's head line. */
  connectHead: /^(.{1,100}?) wants to connect$/,
  /** The head's phrase alone on its own line, when the name sits on the line before it. */
  connectPhrase: 'wants to connect',
  /** Other invitations (page, newsletter, event, group): counted, skipped. */
  otherInvite: /^(.{1,100}?) invited you to (follow|subscribe|attend|join)\b/,
  mutual: /^\d+ (?:mutual|shared) connections?$|^.{1,80} (?:is a mutual connection|and \d+ others? mutual connections?)$/i,
  profileAction: /^(?:view profile|message|connect|follow|based on your profile)$/i,
  /** Closes a note (the note sits between `Accept` and this line). */
  replyTo: /^Reply to (.{1,100})$/,
  buttons: { ignore: 'Ignore', accept: 'Accept' },
} as const;

const M = INVITATIONS_2026_12_MARKERS;
const INVITE_TABS = M.header;
const INVITE_FILTER = M.filter;
const SUB_FILTER = M.subFilter;
const CONNECT_PHRASE = M.connectPhrase;
const INVITE_SECTION_END = M.sectionEnd;
const CONNECT_HEAD = M.connectHead;
const OTHER_INVITE = M.otherInvite;
const MUTUAL = M.mutual;
const PROFILE_ACTION = M.profileAction;
const REPLY_TO = M.replyTo;
const { ignore: IGNORE, accept: ACCEPT } = M.buttons;

const looksStructural = (t: string, now: Date) =>
  t === IGNORE || t === ACCEPT || t === CONNECT_PHRASE || (INVITE_TABS as readonly string[]).includes(t) || INVITE_FILTER.test(t) ||
  SUB_FILTER.test(t) || INVITE_SECTION_END.test(t) || CONNECT_HEAD.test(t) || OTHER_INVITE.test(t) || MUTUAL.test(t) || PROFILE_ACTION.test(t) || REPLY_TO.test(t) ||
  relativeTime(t, now) !== null;

interface InviteBlock { readonly lines: Line[]; readonly name: string; readonly headline: string; readonly receivedAt?: string; readonly note: boolean }

export function parseInvitations(text: string, now: Date, ref: RefMaker): SectionParse {
  const S = 'invitations';
  const ls = frameOf(text).body;
  const h = ls.findIndex((l, x) => l.text === INVITE_TABS[0] && ls[x + 1]?.text === INVITE_TABS[1] && ls[x + 2]?.text === INVITE_TABS[2]);
  if (h < 0) return drop(S, 'no "Manage invitations" header with its Received and Sent tabs');
  let i = h + 3;
  let count: number | null = null;
  let counts = 0;
  const subCounts: number[] = [];
  for (; i < ls.length && (INVITE_FILTER.test(ls[i]!.text) || SUB_FILTER.test(ls[i]!.text)); i++) {
    const sub = SUB_FILTER.exec(ls[i]!.text);
    if (sub) {
      if (count === null) return drop(S, 'a sub-filter count before the invitation count');
      subCounts.push(Number(sub[1]));
      continue;
    }
    const n = INVITE_FILTER.exec(ls[i]!.text)![1];
    if (n !== undefined) { count = Number(n); counts++; }
  }
  if (counts > 1) return drop(S, 'more than one invitation count on the page');
  if (count !== null && subCounts.some((n) => n > count!)) return drop(S, 'a sub-filter counting more invitations than the page count');
  let end = i;
  while (end < ls.length && !INVITE_SECTION_END.test(ls[end]!.text) && !(ls[end]!.text === 'About' && ls[end + 1]?.text === 'Accessibility')) end++;
  if (end >= ls.length) return drop(S, 'no end to the received invitations (no suggestions section or footer)');

  // Blocks: the lines before `Ignore`, `Accept`; then, when a `Reply to <name>` line follows
  // with only plain lines between, those lines are the note (the existing extractors read the
  // note there, between `Accept` and `Reply to`).
  const raw: Array<{ pre: Line[]; note: Line[]; last: Line }> = [];
  let cur: Line[] = [];
  for (; i < end; i++) {
    const t = ls[i]!.text;
    if (t === IGNORE) {
      if (ls[i + 1]?.text !== ACCEPT || i + 1 >= end) return drop(S, 'an Ignore line not followed by Accept');
      i++;
      const accept = ls[i]!;
      let r = i + 1;
      while (r < end && !looksStructural(ls[r]!.text, now)) r++;
      const reply = r < end ? REPLY_TO.exec(ls[r]!.text) : null;
      if (reply) {
        raw.push({ pre: cur, note: ls.slice(i + 1, r), last: ls[r]! });
        i = r;
      } else {
        raw.push({ pre: cur, note: [], last: accept });
      }
      cur = [];
    } else if (t === ACCEPT) {
      return drop(S, 'an Accept line with no Ignore before it');
    } else if (REPLY_TO.test(t)) {
      return drop(S, 'a Reply line that closes no note');
    } else {
      cur.push(ls[i]!);
    }
  }
  if (cur.length) return drop(S, 'invitation lines left without their Ignore and Accept where the section ends');

  const blocks: InviteBlock[] = [];
  const skips: string[] = [];
  for (const { pre: b, note, last } of raw) {
    if (!b.length) return drop(S, 'an Ignore/Accept pair with no invitation before it');
    const head = b[0]!.text;
    // The split head: the name alone on its line (no structure shape, at most 100
    // characters), then the bare phrase. The name line is the block's first line.
    const split = !CONNECT_HEAD.test(head) && b[1]?.text === CONNECT_PHRASE && head.length <= 100 && !looksStructural(head, now);
    const c = split ? [head, head] : CONNECT_HEAD.exec(head);
    if (!c) {
      const o = OTHER_INVITE.exec(head);
      if (!o) return drop(S, 'an invitation block that does not start with its head line');
      if (b.slice(1).some((l) => looksStructural(l.text, now))) return drop(S, 'a line in an invitation shaped like page structure');
      skips.push(`invite-to-${o[2]}`);
      continue;
    }
    const name = c[1]!;
    let j = split ? 2 : 1;
    let headline = '';
    if (b[j] && !looksStructural(b[j]!.text, now)) { headline = b[j]!.text; j++; }
    if (b[j] && MUTUAL.test(b[j]!.text)) j++;
    const at = b[j] ? relativeTime(b[j]!.text, now) : null;
    if (at) j++;
    if (j < b.length) return drop(S, 'an invitation with a line before its buttons that is not its headline, mutual or time line');
    if (note.length) {
      const to = REPLY_TO.exec(last.text)![1]!;
      if (!(name === to || name.startsWith(`${to} `))) return drop(S, 'a note closed by a Reply line naming someone else');
    }
    const lines = note.length ? [...b, ...note] : b;
    blocks.push({ lines, name, headline, ...(at ? { receivedAt: at } : {}), note: note.length > 0 });
  }
  const total = blocks.length + skips.length;
  if (count === null) {
    if (total) return drop(S, 'no invitation count on the page to check the blocks against');
  } else if (total !== count) {
    return drop(S, `${total} invitation blocks, but the page counts ${count}`);
  }
  const skipped = tally(S, skips);
  return {
    items: blocks.map((b) => ({
      kind: 'invite',
      externalRef: ref('invite', b.name, b.headline),
      body: text.slice(b.lines[0]!.start, b.lines[b.lines.length - 1]!.end),
      party: { name: b.name },
      deepLink: deepLink('invite'),
      personWritten: b.note,
      // Review of #11455 (F3): this ref is keyed from the page's text (name, headline), not from a profile link. The
      // structure-first layout keys the same invite by its profile, so the edge must not watch this item for an outcome.
      textKeyed: true as const,
      ...(b.receivedAt ? { receivedAt: b.receivedAt } : {}),
    })),
    ...(skipped ? { skipped } : {}),
  };
}

/** The invitation manager as LinkedIn laid it out on 2026-12-02. */
export const INVITATIONS_2026_12: PageLayout = {
  id: 'invitations@2026-12',
  page: 'invitations',
  recognize: (read) => {
    const ls = frameOf(read.pageText).body;
    return ls.some((l, x) => l.text === M.header[0] && ls[x + 1]?.text === M.header[1] && ls[x + 2]?.text === M.header[2]);
  },
  parse: (_page, read, now, ref) => sectionResult(parseInvitations(read.pageText, now, ref)),
};

