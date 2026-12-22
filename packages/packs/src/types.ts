import type { OutcomeBasis, PackManifest } from '@bantuo/core';

/**
 * The contract between a channel pack and the edge (design, "Pack contract"). A pack is
 * pure: it names the pages to read and the reader's tools, and turns page text into raw
 * items. It never starts a process, opens a page or talks to the network. The edge's
 * orchestrator decides when a page is read, paces it and checks the reader at startup.
 */

/** One page the reader loads, one page per reader process. */
export interface PageSpec {
  /** A stable name for the page, used in run records and caps. */
  readonly id: string;
  /** Absolute URL. The orchestrator tells the reader to open exactly this URL and nothing else. */
  readonly url: string;
  /**
   * `list` pages are full page loads (the 90-second pacing slot). `thread` pages are one
   * conversation opened from a list the reader already loaded (the shorter thread slot).
   */
  readonly pace: 'list' | 'thread';
  /** Also ask the reader for the page's structure (`read_page`), for links the page text lacks. */
  readonly wantLinks: boolean;
  /**
   * Set on a thread-search page (T4 P2): the conversation of ONE list row, opened by address
   * (the messaging search for the row's sender; no click). It carries what the parser needs to
   * check the result: the row's item ref and the sender's name exactly as the row showed it.
   * The reader still navigates to exactly `url` and nothing else. The name is in `url` (it is
   * what the person would type into the site's own message search) and here; `id` never holds it.
   */
  readonly thread?: ThreadTarget;
  /**
   * Set on a CAPTURE-ONLY page (C4-1, C5-1; founder 12/12): a page loaded only so that an
   * attended `sweep --capture` keeps it, to fit a parser that does not exist yet. `post`: the
   * post a comment notification points to, at the comment's own address. `profile`: an
   * inviter's profile. Such a page never yields anything: `parse` returns no item, no follow,
   * no outcome and no thread for it, whatever it shows, and its wall check reads only the
   * address the tab ended on and a title that IS a known wall title (its first lines and its
   * title are a stranger's words). The pack only OFFERS these pages (`ParseResult.captureOffers`);
   * the edge loads them only under `sweep --capture` with `reads.captureNewPages` on.
   */
  readonly captureOnly?: CaptureOnlyKind;
}

/** What a capture-only page is (C4-1 a post at a comment's own address, C5-1 an inviter's profile). */
export type CaptureOnlyKind = 'post' | 'profile';

/**
 * A capture-only page offered for one item of the page just parsed (C4-1, C5-1). The address
 * is built by code from parts the parser already validated on the card's OWN link (a comment's
 * post kind, post id and comment ids; an inviter's profile id), never from text. Local only:
 * never posted, never stored, never given to a model step.
 */
export interface CaptureOffer {
  readonly kind: CaptureOnlyKind;
  /** The external ref of the item it was offered for (keyed). */
  readonly itemRef: string;
  readonly page: PageSpec;
}

/** The list row a thread-search page was offered for. */
export interface ThreadTarget {
  /** The external ref of the list row's item. A thread read never re-keys it. */
  readonly itemRef: string;
  /** The sender's display name, exactly as the row showed it: the pane's participant must equal it. */
  readonly sender: string;
  /**
   * The row's preview as the list's page text showed it (review of #11362, M1): the pane's
   * newest message must be the other person's and its text must start with this (the list
   * may cut it short, with or without an ellipsis), or the pane is not the row's conversation
   * as the list showed it (`thread_row_mismatch`).
   */
  readonly preview: string;
  /**
   * The person's own profile public id (the `<id>` of `linkedin.com/in/<id>/`), from the edge's
   * config (`self.profileSlug`; review of #11362, M2). A message is `self` only when its
   * speaker link is this profile. Without it nobody is the person (second review, N5): a read
   * with any speaker who is not the participant is refused. The pack never offers it; the edge
   * adds it before the page is read, and its config refuses to read threads without it.
   */
  readonly selfProfile?: string;
  /**
   * Other ids of the person's own profile (12/13, live: LinkedIn links the person's own messages by
   * their member id, `ACo…`, not by their public id). A speaker link with any of them is `self` too.
   */
  readonly selfAliases?: readonly string[];
  /**
   * True when the edge already holds this item's conversation (the store then checks the
   * thread id and the participant's profile). Absent or false: this read would be the FIRST
   * bind of a conversation to the row, and the row's preview must then be enough to tell the
   * conversation by (second review, N4): at least `FIRST_BIND_PREVIEW_MIN` characters, or the
   * newest message's whole text. The pack never offers it; the edge adds it.
   */
  readonly bound?: boolean;
  /**
   * Whose message the pane's newest one must be (T4 P5). Absent or `other`: the other person's
   * (a reply is owed; the P2 read). `self`: the person's own, the OUTCOME read of a row whose
   * preview starts `You: ` (spec 1.1): the newest message must be under the person's own profile
   * (`selfProfile`) and start with the row's preview after its `You: ` prefix. Every other check
   * of the pane is the same in both modes. `preview` is the row's preview as the list showed it,
   * with the prefix, in both modes.
   *
   * An outcome read is tied to its item by the conversation the edge already holds, never by the
   * display name alone (review of #11455, F4): `self` REQUIRES `boundThreadId`, `boundProfile`
   * and `anchor`. Without all three the read is refused (`thread_unbound`). Nothing is ever
   * bound in this mode: `bound` is not read.
   */
  readonly expect?: 'other' | 'self';
  /**
   * Outcome read only: the thread id the edge's store holds for this item, from an earlier
   * `expect: 'other'` read (`ThreadRead.threadId`). The address the tab ended on must name it.
   */
  readonly boundThreadId?: string;
  /**
   * Outcome read only: the participant's profile the edge's store holds for this item, as that
   * earlier read returned it (`ThreadRead.participantHref`). The pane title's profile must be it.
   */
  readonly boundProfile?: string;
  /**
   * Outcome read only: the other person's last message that the ruling answered. The LAST
   * message of the other person in the read must be it, or the reply in the pane is not the
   * reply to that ruling (`thread_anchor_mismatch`). Local: it never leaves the machine.
   */
  readonly anchor?: ThreadAnchor;
}

/**
 * The message a ruling answered (review of #11455, F4): its exact text as the earlier read
 * returned it (`ThreadMessage.text`), or its keyed hash (`threadAnchorHash(ref, text)`, under the
 * edge's own ref key, so an edge need not keep the text for this).
 */
export type ThreadAnchor = { readonly text: string } | { readonly hash: string };

/** What an outcome read needs from the edge's stored binding. See `ThreadTarget`. */
export interface ThreadBinding {
  readonly boundThreadId: string;
  readonly boundProfile: string;
  readonly anchor: ThreadAnchor;
}

/** One message of an opened conversation, as its pane showed it. */
export interface ThreadMessage {
  /**
   * `other`: the message's speaker link is the pane title's profile. `self`: its speaker link is
   * the person's own profile (see `ThreadTarget.selfProfile`). A message from anyone else
   * refuses the whole read.
   */
  readonly speaker: 'self' | 'other';
  /** The time as shown (`1:11 PM`). */
  readonly time: string;
  /** The day header the message stood under, as shown (`TODAY`), when there was one. */
  readonly day?: string;
  /** A deleted message (12/14): its `text` is the fixed `[deleted message]`, never the person's words. Never an anchor. */
  readonly deleted?: true;
  /** The message's whole text: an exact slice of the page text. */
  readonly text: string;
  /**
   * 12/19 (review of #13004, S3): the links the message's OWN text blocks show, as the structure names them (a link node
   * whose name is a web address, reached from the message group only through plain text containers: never one inside a
   * link card, a shared post, a nested preview or a heading). A name `read_page` cut is kept as its prefix plus `…`.
   * Absent when there is none, and on messages stored before it was read.
   */
  readonly links?: readonly string[];
}

/** One conversation as read from its opened pane (T4 P2). Never an item: it belongs to a list row's item. */
export interface ThreadRead {
  /** The list row's item ref (from the page's `thread` target). */
  readonly itemRef: string;
  /** From the address the tab ended on (`/messaging/thread/<id>/`). */
  readonly threadId: string;
  /** The other party's display name, from the pane's title. Equal to the expected sender, or there is no read. */
  readonly participant: string;
  /**
   * The other party's profile, from the pane title's link, in one form
   * (`https://www.linkedin.com/in/<id>/`, the id lower-cased). The edge keeps it with the thread
   * and refuses a later read for the same item that shows another profile or another thread id.
   */
  readonly participantHref: string;
  /**
   * Party keys P2 (12/20): the other party's LinkedIn MEMBER id (`ACoAA…`, 39 characters) with its case KEPT, from the pane
   * title's link (and the participant's own message groups' links, which must agree). Absent when the title is a vanity
   * link or the links name several member ids: never guessed. The edge keeps it sealed with the thread and, when the ledger
   * takes it, sends it as the item's `party.profileUrl` (the input of its one stable identity).
   */
  readonly participantMemberId?: string;
  /** In the order the pane showed them (oldest first). */
  readonly messages: readonly ThreadMessage[];
  /**
   * Whether earlier messages may exist that this read does not hold. True unless the pane
   * itself shows the conversation is whole (its opening profile card above the first message).
   */
  readonly startMissing: boolean;
  /**
   * On an outcome read (`ThreadTarget.expect` is `self`; T4 P5), always: the newest run of
   * consecutive `self` messages, which follows the other person's last message in this read
   * (oldest first; the same objects as the tail of `messages`). That last message is the
   * target's `anchor`, or there is no read. The texts stay on the person's machine and are
   * never logged: the edge compares them with its draft and posts a class and a distance,
   * never a text, a length or a span.
   */
  readonly sentReply?: readonly ThreadMessage[];
  /** System lines in the message list (12/13: a short text after a `presentation` node that is no day header) the read skipped. Absent when none. */
  readonly skippedLines?: number;
}

/**
 * Why a thread-search page gave no thread (the read yields nothing; never a partial thread):
 *   - `thread_mismatch`: the pane that opened is another person's conversation;
 *   - `thread_group`: a speaker who is neither the participant nor the person (by profile link);
 *   - `thread_row_mismatch`: the pane's newest message is not the other person's, or its text
 *     does not start with the list row's preview: not the conversation as the row showed it;
 *     or, for a first bind, the row's preview is too short to tell a conversation by. On an
 *     outcome read (`expect: 'self'`): the newest message is not the person's own, the row's
 *     preview does not start `You: `, or the newest message does not start with what follows it;
 *   - `thread_unbound`: an outcome read (`expect: 'self'`) without the edge's stored binding
 *     (`boundThreadId`, `boundProfile`, `anchor`), or with one that is not well-formed. A
 *     conversation is never bound to an item on the person's own words;
 *   - `thread_anchor_mismatch`: an outcome read whose last message of the other person is not
 *     the message the ruling answered (they wrote again since, or the read holds none of theirs);
 *   - `thread_ambiguous`: an element of the pane did not fit a message's shape, or a message's
 *     text could not be located exactly once, in order, in the pane's part of the page text;
 *   - `thread_no_text`: the pane is in the structure but its text is not in the page text;
 *   - `thread_no_pane`: no person's conversation is open (a sponsored one, or none);
 *   - `thread_unreadable`: no usable structure, no message list, or no thread address.
 */
export type ThreadRefusalCode = 'thread_mismatch' | 'thread_group' | 'thread_row_mismatch' | 'thread_unbound' | 'thread_anchor_mismatch' | 'thread_ambiguous' | 'thread_no_text' | 'thread_no_pane' | 'thread_unreadable';

export interface ThreadRefusal {
  readonly itemRef: string;
  readonly code: ThreadRefusalCode;
  /** One plain line about the page's shape. Never the page's text. */
  readonly reason: string;
  /**
   * Set on a `thread_unreadable` whose page structure has no "Messaging" heading at all (or
   * there is no structure): the page is not the messaging page, and may be a wall whose
   * address and title are not known here. The edge then opens no further thread this sweep
   * (second review of #11362, N6). The page's own structure decides it, never text a sender wrote.
   */
  readonly notMessaging?: boolean;
  /**
   * Set on a `thread_row_mismatch` of an OUTCOME read (the row showed the person's own word
   * last) whose pane was read whole and whose newest message stands under the PARTICIPANT's
   * profile (second look of 12/4, E8): the row's `You: ` opening was the other person's text,
   * not the list's marker. The speaker is told by the message's profile link in the page
   * structure, never by text. The edge then makes no further outcome read for that ruling.
   */
  readonly newestOther?: boolean;
}

/** What one reader step returned, taken from tool results in the stream, never from the model's own text. */
export interface PageRead {
  /** The `get_page_text` tool result. */
  readonly pageText: string;
  /** The `read_page` tool result, when the page asked for links. */
  readonly links?: string;
  /** The `navigate` tool result (it names the URL the tab ended on). */
  readonly navigateResult?: string;
}

export interface RawParty {
  /**
   * The display name as the page shows it. Since T3 (12/3) the edge sends it to the plane
   * for the card's party line (content, encrypted there); it is never a match key there.
   */
  readonly name?: string;
  /** A hard key, when the page gives one (rarely, from page text alone). */
  readonly handle?: string;
  /**
   * The sender's email address (lower case), for the email pack: a hard key, read by the pack's code from the message's
   * `sender` field (never by a model). The edge sends it as the digest's `party.address` (the card's "from" line).
   */
  readonly address?: string;
  /**
   * The party's profile page, when the page gives one. The edge sends it only when it is
   * https on one of the manifest's `deepLinkHosts`; otherwise it is dropped. No LinkedIn
   * layout supplies one today.
   */
  readonly profileUrl?: string;
  /** X only (12/20): the post's numeric author id, the party's one stable identity (`partyIdentityInput`); never the handle. */
  readonly authorId?: string;
}

/** An item as a parser found it, before the edge normalizes and stores it. */
export interface RawItem {
  readonly kind: string;
  /** Stable per item: the same invitation, comment or thread gets the same ref on every read. */
  readonly externalRef: string;
  /** The item's text as it appears in the page text: the body the span check runs against. */
  readonly body: string;
  readonly party: RawParty;
  readonly deepLink: string;
  readonly threadRef?: string;
  /** Best estimate of when the item arrived, from relative times on the page; else absent. */
  readonly receivedAt?: string;
  /** Whether another person wrote this item's text (R8): a comment, a message, an invitation's note. */
  readonly personWritten: boolean;
  /**
   * The parts of the body that decide whether the item CHANGED, when not the whole body.
   * Each part is an exact substring of `body`. When present, the edge computes the item's
   * content hash over these parts (with the kind) instead of over the body, so a volatile
   * label in the body (a DM row's date line, `9:10 AM` → `Yesterday` → `Nov 28`, or its
   * unread count) does not make the item new again and send it back to the extractor and the
   * ruler. The body itself is unchanged: it stays the exact slice of the page text that spans
   * are checked against. A DM row gives `[name, preview]`, so a new message (a new preview)
   * still changes the item. Absent: the hash covers the whole body.
   */
  readonly changeBasis?: readonly string[];
  /**
   * Short page fields the parser read (a DM row's `unread` and `last-speaker`). Keys are core
   * segments, values short words. The edge sends them as the digest's `fields` and gives them
   * to the ruler. Not all are facts of the page's structure: `unread` is (the structure's
   * marker and the count line), but `last-speaker` is INFERRED from the preview's opening
   * words, which the other person writes (second security review, 12/2, F14).
   */
  readonly fields?: Readonly<Record<string, string>>;
  /**
   * Page fields read for the pattern key (T4 P5, spec 7.1): an invite's `mutuals` (`yes` or
   * `no`). The same form as `fields` (a segment key, a short word from a fixed set, never text
   * someone wrote), read from the page's own nodes. Kept apart from `fields` on purpose:
   * `fields` leave the machine with the item's digest today, and a new value leaving it is the
   * edge's to add and its review's to see. The edge sends these as digest fields once it does
   * (`{ ...fields, ...patternFields }`); until then they go nowhere. The edge sends them only
   * from an allowlist of key AND value (`mutuals`: `yes` or `no`).
   *
   * `mutuals` is a WEAK signal (review of #11455, F9). The layout takes it only from a node in
   * the page's own place for it, and leaves it out when a card is not exactly the expected
   * shape; but whether a card has that node depends on who the sender is connected to, which
   * the sender can arrange. It may shade a pattern; it is never evidence about the person.
   */
  readonly patternFields?: Readonly<Record<string, string>>;
  /**
   * An invite's party as the connections page would key it (review of #11455, F6): the keyed
   * ref of the inviter's profile in ONE form (`ref('connection', 'in/<profile id>')`, the id
   * as `partyProfileId` normalises it: case, percent-encoding, a trailing slash, a locale
   * segment and a query are not part of it). Equal to `ConnectionRow.ref` of that person's row.
   * Local: the edge keeps it with the invite and gives it to `inviteOutcomes`. Absent when the
   * item's layout has no profile link to take it from (the text-first invitation layout).
   */
  readonly partyRef?: string;
  /**
   * True when `externalRef` was keyed from what the page's TEXT shows (a name and a headline:
   * the text-first invitation layout), not from a profile link (review of #11455, F3). The
   * structure-first layout keys the same invite by its profile, so such a ref can vanish from
   * the list while the invite is still pending. The edge must not watch such an item for an
   * outcome; `invitesLeftManager` and `inviteOutcomes` refuse it either way.
   */
  readonly textKeyed?: true;
  /**
   * Same-name DM rows (founder decision 12/11): set when two or more rows of ONE list read show
   * the same name and none has its own thread link, so the name alone cannot tell them apart.
   * The group's refs, in slot order; every item of the group carries the same array and its
   * `externalRef` is one of them (the slot its list position gives). Before this, all such rows
   * shared one ref and the edge dropped them all (`duplicate_ref`): copying a contact's name
   * suppressed that contact's DM. Slot 0 is the ref the name had alone, so the conversation the
   * name stood for keeps its history.
   *
   * The edge RE-PAIRS the group before the store sees it: a row whose content is unchanged
   * against a slot's stored item keeps that slot; the others take the free slots in order. So
   * when one of the rows changes (a new message moves it up the list) the other keeps its ref.
   * Each row is kept as its own item either way: no row of the group is ever dropped. The ref
   * is never made from the preview (which every message changes, and the sender writes).
   */
  readonly refSlots?: readonly string[];
  /**
   * A read DM row whose preview starts "You:" (12/11 fix round, founder decision "bounded"): every ref under which its
   * conversation may already be stored, in either family (the conversation's own, and the "You:" family's), slots
   * included. Present only on such a row. The edge makes it an item (a card) only when no item is stored under any of
   * these refs or its own, the row is new or changed, the first sweep of the build has passed, and the sweep's cap
   * allows; otherwise it is counted as `self_last`, as before.
   */
  readonly seenUnder?: readonly string[];
  /**
   * X (12/14): the post this item answers: for a `reply` the post it replies to, for a `quote` the post it quotes, when
   * the API answer carried it (`self`: the person wrote it). Drafting context only: it stays on the machine like a thread's messages, and is never part of
   * the body, a span, a field or anything posted to the plane.
   */
  readonly inReplyTo?: { readonly text: string; readonly self: boolean; /** Its author's handle, when the answer named them (the edge checks it against the hold list). */ readonly handle?: string };
}

export type WallKind = 'checkpoint' | 'login';

/**
 * One outcome a page shows for an item (T4 P5, spec section 1), made by pack code from the
 * page's own structure; no model step is in its path. The edge joins a row to a watched item by
 * `itemRef` (the item's external ref, built the way the item's own layout builds it), adds the
 * ids, its ruling and the time of the read, and posts core's `Outcome`. A row carries no name,
 * no profile id, no address and no text another person wrote: it is EXACTLY the scalar fields
 * below (review of #11455, F5; a test enumerates the keys). The edge still never posts a row
 * as it stands: it builds core's `Outcome` from an allowlist and validates it before sending.
 *
 * Every (kind, outcome, basis) a layout can make is declared in manifest 0.4.0 (a test holds
 * the two together).
 */
export interface OutcomeRow {
  readonly kind: string;
  /** The manifest's outcome name: `replied`, `no-reply`, `accepted`, `connected`. (`gone` is never a row: it is an absence, see `inviteOutcomes`. An invite's `accepted` is decided by `inviteOutcomes` too, never from a row alone.) */
  readonly outcome: string;
  /** Where it was read. `list` never confirms a reply (F3): only `thread` does. */
  readonly basis: OutcomeBasis;
  /** The external ref of the item this row is about. */
  readonly itemRef: string;
  /** The page's own date for the outcome, as shown (`December 2, 2026` of a `Connected on` node), when it has the page's date form. */
  readonly dateText?: string;
  /**
   * Set on a `no-reply` row. The row says only what the list shows now: the other person's
   * message is the last. It is an outcome only when the edge reads it after the ruling's due
   * date, with the content hash the ruling was made on (spec 1.1); the ledger refuses it earlier.
   */
  readonly dueGated?: true;
}

/** One row of the connections page (T4 P5). Local to the edge: none of it is sent. */
export interface ConnectionRow {
  /** Keyed ref of the connection's profile in one form (`connection:<hmac>` over `in/<profile id>`, see `partyProfileId`): what an invite's `partyRef` is matched against. */
  readonly ref: string;
  /** The display name as the row shows it. Never a match key: a name can only WITHHOLD a `gone` (see `inviteOutcomes`). */
  readonly name: string;
  /** The row's `Connected on` date as shown, when it has the page's date form. */
  readonly dateText?: string;
}

/** The connections page as one read saw it (T4 P5, spec 1.2). */
export interface ConnectionsRead {
  /** In the page's order. */
  readonly rows: readonly ConnectionRow[];
  /**
   * True only when the page's own dates show it lists the newest connection first: at least two
   * rows, every row dated in the page's form, no row older than the row after it, and the first
   * row's day later than the last row's. A page of one row, with an undated row, or whose rows
   * all share one day has an unknown order. Else false, and no invite reads as `gone` from this
   * read. `inviteOutcomes` works the order out again from the rows; it does not trust this flag.
   */
  readonly newestFirst: boolean;
  /** Rows the structure shows that were not read (not a row's shape, no name node, two profiles, no profile id, past the row cap). A bad row counts once. Any makes the read incomplete. */
  readonly rowsSkipped: number;
  /** The page's own count of connections (its heading), when it shows one. */
  readonly total?: number;
}

/** The invitation manager's received list as one read saw it (T4 P5, spec 1.2: "left the manager"). */
export interface InvitationListRead {
  /** The layout that made every ref of this read (`invitations@2026-12s`). An invite watched under a ref another layout made is never "left" by this read (`rekeyed`). */
  readonly layout: string;
  /** The external refs of the invite items this read made. */
  readonly refs: readonly string[];
  /**
   * The display names on the cards read, in page order (review of #11455, F3). Local only:
   * never sent, never a match key. A watched invite whose name is still here under another ref
   * is never "left" (`same-name`).
   */
  readonly names: readonly string[];
  /** Invitation cards in the page structure, of any kind (connect, follow, subscribe, ...). */
  readonly cards: number;
  /** Cards that were not read (skipped one by one). */
  readonly skipped: number;
  /** The page's own count chip, when the structure shows it. */
  readonly count?: number;
  /**
   * True only when the page's own count chip is there, equals `cards`, and no card was skipped.
   * The empty state (no card) is complete only with its chip saying zero: a page that shows no
   * card and no count has told nothing.
   */
  readonly complete: boolean;
}

/**
 * A section of a page the parser could not read with certainty (roadmap, security review
 * F4): its layout did not match the expected shape, so a line written by someone else could
 * have posed as the page's own structure. The whole section's items are dropped (fail
 * closed) and this is recorded instead.
 */
export interface ParseAmbiguity {
  readonly section: string;
  readonly code: 'parse_ambiguous';
  readonly reason: string;
}

/**
 * Builds an item's external ref from values the page shows (a name, a headline). The edge
 * supplies a keyed one (HMAC under a key only the person's machine holds), so a ref cannot
 * be reversed by hashing guessed names (security review F6). A pack never hashes a name
 * itself.
 */
export type RefMaker = (prefix: string, ...parts: string[]) => string;

/**
 * Entries a parser read with certainty but made no item from, because their kind is not in
 * the pack's manifest (a reaction, a post by someone followed, a page invitation). Counted,
 * never turned into an item of another kind.
 */
export interface ParseSkip {
  readonly section: string;
  readonly what: string;
  readonly count: number;
}

/**
 * Rows a parser read with certainty but made no item from, because a fact the rule needs
 * could not be told (who spoke last in a read conversation). Counted, never guessed. Not
 * `parse_ambiguous`: the page's shape was fine.
 */
export interface ParseUndetermined {
  readonly section: string;
  readonly code: 'speaker_unknown';
  readonly count: number;
}

/**
 * Why one element of a section was skipped on its own (structure-first parsers, 12/2). Items
 * come from the elements of the page structure; an element that does not fit is skipped and
 * counted while the rest of its section still reads. Codes only, never the element's text.
 *   - `item_shape`: the element is not the shape its kind has (a row with no date, a card
 *     with more text nodes than its kind shows, a card with no head);
 *   - `item_no_link`: the element has no own link where its kind takes its id from one;
 *   - `item_link_ambiguous`: the element's own links name two different ids (F9);
 *   - `item_text_not_found` / `item_text_not_unique`: the element's text could not be located
 *     exactly once in its section's region of the page text, just after the item before it,
 *     so no exact body slice can be cut for it.
 */
export type ItemSkipCode = 'item_shape' | 'item_no_link' | 'item_link_ambiguous' | 'item_text_not_found' | 'item_text_not_unique';

export interface ParseItemSkip {
  readonly section: string;
  readonly code: ItemSkipCode;
  readonly count: number;
}

export interface LayoutDrift {
  readonly page: string;
  /** The layout that was recognized and then failed its checks, or `unrecognized`. */
  readonly layout: string;
  /**
   * `no-layout-matched`: no registered layout recognized a page with content.
   * `parse-ambiguous`: the recognized layout's section failed (its container is not in the
   * structure, or the structure is unusable).
   * `fallback`: an older layout behind the newest one read the page (the newest did not
   * recognize it); items were read, and the summary names which layout matched.
   * `items-skipped`: at least as many elements were skipped as read.
   */
  readonly reason: 'no-layout-matched' | 'parse-ambiguous' | 'fallback' | 'items-skipped';
  /** One plain line for the run summary. */
  readonly summary: string;
}

export interface ParseResult {
  readonly items: RawItem[];
  /** Sections dropped because their shape was ambiguous (fail closed). */
  readonly ambiguous?: ParseAmbiguity[];
  /** Entries of kinds outside the manifest, counted per section and kind of entry. */
  readonly skipped?: ParseSkip[];
  /** Rows read with certainty that made no item because a needed fact could not be told. */
  readonly undetermined?: ParseUndetermined[];
  /** Elements skipped one by one while the rest of their section was read (structure-first), counted per code. */
  readonly itemSkipped?: ParseItemSkip[];
  /**
   * The registered layout the page was recognized as (e.g. `notifications@2026-12s`), or
   * `unrecognized` when the page has a parser but no registered layout matched it.
   */
  readonly layout?: string;
  /**
   * Set when the site's layout may have changed: the page had substantial content but no
   * registered layout matched, or a recognized layout's section was `parse_ambiguous`. The
   * section still yields no items (fail closed); this says why in plain words. Run record only.
   */
  readonly layoutDrift?: LayoutDrift;
  /** Further pages this page leads to (a row's thread-search page; the edge decides whether to read it). */
  readonly follow: PageSpec[];
  /**
   * The conversation a thread-search page opened (T4 P2), when it passed every check. The list
   * row's item keeps its ref, its body and its content hash: a thread is never an item.
   */
  readonly thread?: ThreadRead;
  /** Why a thread-search page gave no thread. Exactly one of `thread` and `threadRefused` is set for such a page. */
  readonly threadRefused?: ThreadRefusal;
  /**
   * Conversations the site itself may have marked read because this page loaded (LinkedIn's
   * messaging list opens its top conversation). Recorded in the run record; no names.
   */
  readonly mayMarkRead?: MarkedRead[];
  /**
   * Outcomes the page shows (T4 P5): from the messaging list (`replied` and `no-reply`, basis
   * `list`), an outcome read of a conversation (`replied`, basis `thread`), the connections
   * page (`accepted` for an invite, `connected` for a follower, basis `connections`). Never an
   * item, and never from a section that failed.
   */
  readonly outcomeRows?: OutcomeRow[];
  /**
   * Per item ref, the page that could confirm a `replied` row of the messaging list (review of
   * #11455, F5: kept out of the row, because it holds the sender's name, the search address and
   * the preview). Local only. Each is an OFFER, not readable as it stands: it has no binding,
   * and the pane parser refuses it (`thread_unbound`). The edge builds the page to read with
   * `threadSearchPage(itemRef, sender, preview, 'self', binding)` from its stored binding, adds
   * the person's own profile, and counts the read under the thread cap. Never in `follow`.
   */
  readonly confirmPages?: Readonly<Record<string, PageSpec>>;
  /** The connections page's rows, order and completeness (only from that page). */
  readonly connections?: ConnectionsRead;
  /** The invitation manager's list as read (only from the structure-first layout of that page). */
  readonly invitationList?: InvitationListRead;
  /**
   * Capture-only pages this page offers (C4-1, C5-1), in the page's order: the notifications
   * page offers a comment's post, the invitation manager (structure-first layout only) an
   * inviter's profile. Only for an item this parse made. The edge ignores them unless the sweep
   * runs with `--capture` AND `reads.captureNewPages` is on. Never in `follow`.
   */
  readonly captureOffers?: readonly CaptureOffer[];
}

export interface MarkedRead {
  /** The page whose load may have marked it read. */
  readonly page: string;
  /** How the parser knows which conversation: the URL the tab ended on, the list's top row, or not at all. */
  readonly basis: 'navigate-result' | 'top-row' | 'unknown';
  readonly threadId?: string;
  /** The item ref the conversation has in this sweep, when it is an item. */
  readonly itemRef?: string;
  /** Whether the list showed it unread (only then does the load change what the person sees). */
  readonly unread?: boolean;
  /** Where the person can look at it. */
  readonly deepLink: string;
}

/**
 * How a reader pins the one browser it may use (roadmap D3). The edge enforces it on the
 * reader's tool calls: optional `listTool` calls, then exactly one `selectTool` call naming
 * the configured device id, whose result must succeed, before any other tool.
 */
export interface BrowserPin {
  readonly listTool: string;
  readonly selectTool: string;
  /** The device id a `selectTool` call names, or null when its input is not exactly that. */
  deviceIdOf(input: unknown): string | null;
}

/**
 * The reader's tools by role, so the edge can hold the reader to one page on one tab
 * (security review F1, F2): one `navigate`, then only reads on the tab it navigated, after its
 * result arrived.
 */
export interface ReaderToolRoles {
  readonly navigate: string;
  readonly getPageText: string;
  readonly readPage: string;
  /** Other reads bound to the navigated tab (e.g. `find`). */
  readonly otherReads: readonly string[];
  /** Lists the reader's tabs; allowed before and after the navigate. */
  readonly tabsContext: string;
  /** Closes a tab; only the navigated one, after its result. */
  readonly tabsClose: string;
}

export interface ChannelPack {
  readonly manifest: PackManifest;
  /**
   * The reader's tools, exactly. The startup check compares the reader process's tool
   * list to this set and refuses on any difference, one tool more or one fewer.
   */
  readonly readerTools: readonly string[];
  /** The MCP servers the reader process may show, exactly. */
  readonly readerMcpServers: readonly string[];
  /** Tools the reader's command line removes from what the browser integration offers. */
  readonly readerRemovedTools: readonly string[];
  /** Present when the reader reads through a browser that must be pinned by device id. */
  readonly readerBrowser?: BrowserPin;
  /** The reader's tools by role (every name is on `readerTools`). */
  readonly readerRoles: ReaderToolRoles;
  startPages(): PageSpec[];
  /** Page text to items. `ref` builds every ref derived from what the page shows (keyed by the edge). */
  parse(page: PageSpec, read: PageRead, now: Date, ref: RefMaker): ParseResult;
  /**
   * A login wall or a security checkpoint, from where the tab ended and the page's top region
   * only (its first lines), never from text deep in the page that someone else wrote. On a
   * page with a `thread` target (pass the page) a wall is read from the address the tab ended
   * on and the frame's title only, and the title only when it IS a known wall title (equal,
   * not containing one): that page's first lines hold the sender's name, and its title may.
   */
  detectWall(read: PageRead, page?: PageSpec): WallKind | null;
  deepLink(kind: string, ref: { threadId?: string }): string;
  /**
   * Whether a page structure shows an open conversation pane (12/12, the bounded wait on a
   * thread page: the pane renders after the list). Recorded by the edge for the structure a
   * thread read used; the parse still decides. Absent: the edge records nothing.
   */
  threadPaneShown?(links: string | undefined): boolean;
}
