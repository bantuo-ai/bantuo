import type { PackManifest } from '@bantuo/core';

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
   * The party's profile page, when the page gives one. The edge sends it only when it is
   * https on one of the manifest's `deepLinkHosts`; otherwise it is dropped. No LinkedIn
   * layout supplies one today.
   */
  readonly profileUrl?: string;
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
}

export type WallKind = 'checkpoint' | 'login';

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
  /** Further pages this page leads to (thread pages for unread conversations). */
  readonly follow: PageSpec[];
  /**
   * Conversations the site itself may have marked read because this page loaded (LinkedIn's
   * messaging list opens its top conversation). Recorded in the run record; no names.
   */
  readonly mayMarkRead?: MarkedRead[];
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
   * only (its first lines), never from text deep in the page that someone else wrote.
   */
  detectWall(read: PageRead): WallKind | null;
  deepLink(kind: string, ref: { threadId?: string }): string;
}
