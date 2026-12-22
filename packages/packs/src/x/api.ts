/**
 * The X pack's requests (D1: plain code on the builder's X API key, no model step). The pack never touches
 * the network: it NAMES the GET requests and the edge makes them, through a client fixed to `X_API_HOST`
 * that sends only a request `isAllowedXRequest` passes. The token is the edge's; nothing here sees it.
 *
 * Three reads, as the console's API inbox (`gtm-x-inbox-api.ts`), in this order:
 *   1. the person's own recent originals (`/2/users/:id/tweets`, no replies or reposts): their conversation ids;
 *   2. mentions (`/2/users/:id/mentions`): replies that name the person, plain mentions, quotes that tag them;
 *   3. one recent search per batch of those conversation ids, `-from:<handle>`: replies deeper in the person's
 *      threads that do not name them.
 * Each read asks for its referenced posts and their authors (`expansions`), so the post a reply answers comes
 * back in the same call as drafting context, with no further read.
 *
 * A fourth read (12/14, founder-approved, ~$0.50 a day) makes no item: the person's OWN replies and quotes
 * (`/2/users/:id/tweets`, replies included, no expansions), so the edge knows which posts he has already answered on X
 * by hand and spends no model call, and no draft, on them (`xAnsweredIds`).
 *
 * A sixth read (12/16, founder-approved for console parity) finds quotes of his recent originals that do NOT tag him (the
 * mentions read finds only those that do; the console finds them with Grok): `/2/tweets/:id/quote_tweets`, one per
 * original, with the same expansions as the mentions read. X offers no \`since_id\` or window on that endpoint (only page
 * tokens, which the edge does not follow): each sweep reads the first page again; X bills a post once a day, and a quote already stored is unchanged.
 */

export const X_API_HOST = 'api.x.com';

/** X's own epoch for snowflake ids (ms). A status id's creation time is `(id >> 22) + this`. */
export const X_SNOWFLAKE_EPOCH_MS = 1_288_834_974_657n;
export const X_ID = /^[1-9][0-9]{0,19}$/;
/** A legal X handle (no `@`). */
export const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/** Results per read (the console's sizes: one page each, three syncs a day keep well clear of the window). */
export const X_MENTIONS_PER_READ = 40;
export const X_OWN_POSTS_PER_READ = 10;
/** His own replies and quotes per page (X's largest page for a user timeline). Posts only: 100 × $0.005 = $0.50 a page at most. */
export const X_OWN_REPLIES_PER_READ = 100;
export const X_SEARCH_PER_READ = 40;
/** Quotes per own original per sweep (one page; X's smallest page for this endpoint is 10). */
export const X_QUOTES_PER_READ = 20;
/** Pages one read may follow (`pagination_token`) before it stops and reports the rest as not read. */
export const X_MAX_PAGES = 3;
/** Conversation ids in one search query (each `conversation_id:<id>` is ~36 characters; X caps a query at 512). */
export const X_CONVERSATIONS_PER_QUERY = 10;
/** First read with no cursor: how far back (hours). Replies arrive for days after a post. */
export const X_LOOKBACK_HOURS = 72;

/**
 * Pay-per-use prices (docs.x.com pricing, read 2026-12-14): a post read $0.005, a user read $0.010, per
 * resource returned. X deduplicates a resource within a 24 h UTC window, so this is an upper estimate; the
 * edge's ledger books it and stops reads at the monthly cap. The console's app is shared (founder 12/14), so
 * X's Usage page mixes both: this ledger is Bantuo's own share only.
 */
export const X_PRICES_USD = { postRead: 0.005, userRead: 0.01 } as const;

const TWEET_FIELDS = 'author_id,conversation_id,created_at,in_reply_to_user_id,referenced_tweets,attachments,note_tweet';
/**
 * Images (12/16, founder-approved for console parity): the reads that make items or give parents (mentions, search, quotes,
 * lookup) also ask for each post's media objects (`attachments.media_keys`, and `media.fields`), so the drafter can be shown
 * a post's images. Only the posts' own media: X lists no expansion for a referenced post's media that the edge relies on
 * (a parent's images come only when an answer happens to carry them). Media objects are not priced: X's pricing page lists
 * no Media read, and the ledger (`answerResources`, `xAnswerCost`) counts posts and users only; left so on purpose.
 * Own posts and own replies take no expansions at all, media included.
 */
const EXPANSIONS = 'author_id,referenced_tweets.id,referenced_tweets.id.author_id,attachments.media_keys';
export const X_MEDIA_FIELDS = 'type,url,preview_image_url,alt_text';
const USER_FIELDS = 'name,username';

export type XReadKind = 'own-posts' | 'own-replies' | 'mentions' | 'search' | 'lookup' | 'quotes';
/** Ids in one lookup (X's limit for `GET /2/tweets`). */
export const X_LOOKUP_IDS = 100;

export interface XRequest {
  readonly read: XReadKind;
  /** The path on `X_API_HOST`, starting `/2/`. */
  readonly path: string;
  /** Query parameters, exactly; the edge encodes them. */
  readonly query: Readonly<Record<string, string>>;
  /** The most resources the answer can bill (for the ledger's reservation before the call). */
  readonly maxCostUsd: number;
}

export interface XReadContext {
  /** The person's X user id (numeric). */
  readonly selfId: string;
  /** The person's handle, without `@`. */
  readonly selfHandle: string;
  readonly now: Date;
  /** Newest status id already read by mentions / search (the cursor); absent on the first read. */
  readonly sinceIds?: { readonly mentions?: string; readonly search?: string; readonly ownReplies?: string };
}

/**
 * The worst case one result bills: the post and its author, and up to two referenced posts (a reply that also quotes)
 * with their authors.
 */
const worstPerResult = 3 * X_PRICES_USD.postRead + 3 * X_PRICES_USD.userRead;
export const X_WORST_PER_RESULT_USD = worstPerResult;
const MAX_RESULTS: Readonly<Record<XReadKind, number>> = { 'own-posts': X_OWN_POSTS_PER_READ, 'own-replies': X_OWN_REPLIES_PER_READ, mentions: X_MENTIONS_PER_READ, search: X_SEARCH_PER_READ, lookup: X_LOOKUP_IDS, quotes: X_QUOTES_PER_READ };
const ISO_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const PAGE_TOKEN = /^[A-Za-z0-9_-]{1,256}$/;

function windowStart(now: Date): string {
  return new Date(now.getTime() - X_LOOKBACK_HOURS * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** How far back from the stored cursor a read starts: X indexes some posts late, after a newer one was already read. */
export const X_CURSOR_OVERLAP_MS = 5 * 60_000;
/** How far ahead of the clock an id may be and still be believed (a clock a little behind X's). */
export const X_CLOCK_SLACK_MS = 10 * 60_000;

/** The smallest status id X could give a post made at `at`: a `since_id` that reads everything from then on. */
export function snowflakeAt(at: Date): string {
  const ms = BigInt(Math.max(0, at.getTime())) - X_SNOWFLAKE_EPOCH_MS;
  return ((ms > 0n ? ms : 0n) << 22n).toString();
}

/**
 * The `since_id` to send for a stored cursor, or undefined to read from the window's start instead:
 *   - a cursor older than the window gives way to the window (X's recent search refuses a `since_id` older than 7 days,
 *     and the parser drops anything older than the window anyway);
 *   - a cursor dated after the clock (plus slack) is not believed: a wrong id there would hide every later post;
 *   - otherwise the read starts `X_CURSOR_OVERLAP_MS` before the cursor's time, so a post X indexed late is still read
 *     (the store keeps a post read twice as unchanged, and X does not bill a resource twice in a day).
 */
export function cursorInWindow(id: string | undefined, now: Date): string | undefined {
  if (id === undefined) return undefined;
  const at = snowflakeTime(id);
  if (!at || at.getTime() < now.getTime() - X_LOOKBACK_HOURS * 3_600_000 || at.getTime() > now.getTime() + X_CLOCK_SLACK_MS) return undefined;
  return snowflakeAt(new Date(Math.max(at.getTime() - X_CURSOR_OVERLAP_MS, now.getTime() - X_LOOKBACK_HOURS * 3_600_000)));
}

function checkContext(ctx: XReadContext): void {
  if (!X_ID.test(ctx.selfId)) throw new Error('the X user id must be numeric');
  if (!X_HANDLE.test(ctx.selfHandle)) throw new Error('the X handle is not a legal handle');
  for (const v of [ctx.sinceIds?.mentions, ctx.sinceIds?.search, ctx.sinceIds?.ownReplies]) if (v !== undefined && !X_ID.test(v)) throw new Error('a cursor is not a status id');
}

/** Reads 1 and 2: the person's own originals (for their conversation ids) and the mentions timeline. */
export function xFirstRequests(ctx: XReadContext): XRequest[] {
  checkContext(ctx);
  const start = windowStart(ctx.now);
  const since = cursorInWindow(ctx.sinceIds?.mentions, ctx.now);
  const mentionsCursor: Record<string, string> = since ? { since_id: since } : { start_time: start };
  return [
    {
      read: 'own-posts',
      path: `/2/users/${ctx.selfId}/tweets`,
      query: { max_results: String(X_OWN_POSTS_PER_READ), exclude: 'retweets,replies', start_time: start, 'tweet.fields': 'conversation_id,created_at' },
      maxCostUsd: X_OWN_POSTS_PER_READ * X_PRICES_USD.postRead,
    },
    {
      read: 'mentions',
      path: `/2/users/${ctx.selfId}/mentions`,
      query: { max_results: String(X_MENTIONS_PER_READ), ...mentionsCursor, 'tweet.fields': TWEET_FIELDS, expansions: EXPANSIONS, 'user.fields': USER_FIELDS, 'media.fields': X_MEDIA_FIELDS },
      maxCostUsd: X_MENTIONS_PER_READ * worstPerResult,
    },
  ];
}

/** The `tweet.fields` of the own-replies read: what tells a reply or a quote, and by whom. No expansions: no user objects. */
/**
 * `edit_history_tweet_ids` (12/16, reply proof): which of his replies he edited, and the id of a reply's newest version. A
 * field of the post itself, billed as the post: no further read.
 */
const OWN_REPLIES_FIELDS = 'author_id,conversation_id,created_at,referenced_tweets,edit_history_tweet_ids';

/**
 * Read 5 (12/14): the person's own posts with his replies and quotes (`exclude: retweets` only), for the ids of the posts he
 * has answered. Its own cursor, by the mentions cursor's rules (in the window, never future-dated, 5 minutes of overlap);
 * the window's start on the first read. Posts only (no expansions), so a page bills at most 100 posts.
 */
export function xOwnRepliesRequest(ctx: XReadContext): XRequest {
  checkContext(ctx);
  const since = cursorInWindow(ctx.sinceIds?.ownReplies, ctx.now);
  const cursor: Record<string, string> = since ? { since_id: since } : { start_time: windowStart(ctx.now) };
  return {
    read: 'own-replies',
    path: `/2/users/${ctx.selfId}/tweets`,
    query: { max_results: String(X_OWN_REPLIES_PER_READ), exclude: 'retweets', ...cursor, 'tweet.fields': OWN_REPLIES_FIELDS },
    maxCostUsd: X_OWN_REPLIES_PER_READ * X_PRICES_USD.postRead,
  };
}

/** Read 3: replies deeper in the person's own conversations, one search per batch of conversation ids. */
export function xSearchRequests(ctx: XReadContext, conversationIds: readonly string[]): XRequest[] {
  checkContext(ctx);
  const ids = [...new Set(conversationIds.filter((id) => X_ID.test(id)))];
  const out: XRequest[] = [];
  for (let i = 0; i < ids.length; i += X_CONVERSATIONS_PER_QUERY) {
    const batch = ids.slice(i, i + X_CONVERSATIONS_PER_QUERY);
    const query = `(${batch.map((id) => `conversation_id:${id}`).join(' OR ')}) -from:${ctx.selfHandle} -is:retweet`;
    const since = cursorInWindow(ctx.sinceIds?.search, ctx.now);
    const cursor: Record<string, string> = since ? { since_id: since } : { start_time: windowStart(ctx.now) };
    out.push({
      read: 'search',
      path: '/2/tweets/search/recent',
      query: { query, max_results: String(X_SEARCH_PER_READ), ...cursor, 'tweet.fields': TWEET_FIELDS, expansions: EXPANSIONS, 'user.fields': USER_FIELDS, 'media.fields': X_MEDIA_FIELDS },
      maxCostUsd: X_SEARCH_PER_READ * worstPerResult,
    });
  }
  return out;
}

/**
 * Read 6 (12/16): the quotes of each of the person's own recent originals (their ids, from the own-posts read: an original's
 * conversation id is its own id), one request each, first page only. Untagged quotes are found here; tagged ones also come
 * through the mentions read and are counted once.
 */
export function xQuotesRequests(ctx: XReadContext, ownOriginalIds: readonly string[]): XRequest[] {
  checkContext(ctx);
  return [...new Set(ownOriginalIds.filter((id) => X_ID.test(id)))].slice(0, X_OWN_POSTS_PER_READ * X_MAX_PAGES).map((id) => ({
    read: 'quotes' as const,
    path: `/2/tweets/${id}/quote_tweets`,
    query: { max_results: String(X_QUOTES_PER_READ), exclude: 'retweets', 'tweet.fields': TWEET_FIELDS, expansions: EXPANSIONS, 'user.fields': USER_FIELDS, 'media.fields': X_MEDIA_FIELDS },
    maxCostUsd: X_QUOTES_PER_READ * worstPerResult,
  }));
}

/**
 * Read 4 (12/14, after the first live sweep): the posts of items already stored and still waiting for a ruling or a draft,
 * by id, with the posts they answer. The answer gives the drafter the parent post again in a later sweep, without keeping
 * it on disk. X bills a post once a day, so a post read earlier the same day costs nothing more.
 */
export function xLookupRequest(ctx: XReadContext, ids: readonly string[]): XRequest | null {
  checkContext(ctx);
  const ok = [...new Set(ids.filter((id) => X_ID.test(id)))].slice(0, X_LOOKUP_IDS);
  if (ok.length === 0) return null;
  return {
    read: 'lookup', path: '/2/tweets',
    query: { ids: ok.join(','), 'tweet.fields': TWEET_FIELDS, expansions: EXPANSIONS, 'user.fields': USER_FIELDS, 'media.fields': X_MEDIA_FIELDS },
    maxCostUsd: ok.length * worstPerResult,
  };
}

const PATHS: ReadonlyArray<readonly [XReadKind, RegExp]> = [
  ['own-posts', /^\/2\/users\/[1-9][0-9]{0,19}\/tweets$/],
  ['own-replies', /^\/2\/users\/[1-9][0-9]{0,19}\/tweets$/],
  ['mentions', /^\/2\/users\/[1-9][0-9]{0,19}\/mentions$/],
  ['search', /^\/2\/tweets\/search\/recent$/],
  ['lookup', /^\/2\/tweets$/],
  ['quotes', /^\/2\/tweets\/[1-9][0-9]{0,19}\/quote_tweets$/],
];
const QUERY_KEYS: ReadonlySet<string> = new Set(['ids', 'max_results', 'exclude', 'start_time', 'since_id', 'query', 'tweet.fields', 'expansions', 'user.fields', 'pagination_token', 'until_id', 'media.fields']);

/** The next page of a read, from its answer's `meta.next_token`; null when there is none or it is not a token. */
export function xNextPage(req: XRequest, answer: unknown): XRequest | null {
  // The quotes read is one page by design (no since_id on it: a second page would be read again every sweep).
  if (req.read === 'quotes') return null;
  const meta = answer && typeof answer === 'object' ? (answer as { meta?: unknown }).meta : undefined;
  const next = meta && typeof meta === 'object' ? (meta as { next_token?: unknown }).next_token : undefined;
  if (typeof next !== 'string' || !PAGE_TOKEN.test(next)) return null;
  return { ...req, query: { ...req.query, pagination_token: next } };
}

/** The reads a cut read is continued for (`xContinueRequest`): each makes items, or (own replies) answered ids. */
export const X_CONTINUED_READS: readonly XReadKind[] = ['mentions', 'search', 'own-replies'];

/** The oldest status id in an answer's `data` (what a cut read was read down to), or undefined. */
export function xOldestId(answer: unknown): string | undefined {
  const data = answer && typeof answer === 'object' ? (answer as { data?: unknown }).data : undefined;
  let min: bigint | undefined;
  for (const t of Array.isArray(data) ? data : []) {
    const id = t && typeof t === 'object' ? (t as { id?: unknown }).id : undefined;
    if (typeof id === 'string' && X_ID.test(id) && (min === undefined || BigInt(id) < min)) min = BigInt(id);
  }
  return min === undefined ? undefined : min.toString();
}

/**
 * The rest of a read cut at `X_MAX_PAGES` (12/15): the same request (same read, path and filters), from its own lower
 * bound up to `untilId` (exclusive), the oldest post the cut read reached. A lower bound older than the window gives way to
 * the window's start; a continuation whose `untilId` is already out of the window (or not above its lower bound) is over:
 * null. The pagination token is never kept (X's tokens are for one walk); the continuation pages on its own.
 */
export function xContinueRequest(ctx: XReadContext, cut: Pick<XRequest, 'read' | 'path' | 'query'>, untilId: string): XRequest | null {
  checkContext(ctx);
  if (!X_CONTINUED_READS.includes(cut.read) || !X_ID.test(untilId)) return null;
  const until = snowflakeTime(untilId);
  if (!until || until.getTime() <= ctx.now.getTime() - X_LOOKBACK_HOURS * 3_600_000) return null;
  const { pagination_token: _t, until_id: _u, since_id: since, start_time: _s, ...rest } = cut.query;
  // The stored since_id is the cut request's own (its overlap already applied): kept while it is in the window.
  const keepSince = since !== undefined && cursorInWindow(since, ctx.now) !== undefined;
  const bound: Record<string, string> = keepSince ? { since_id: since } : { start_time: windowStart(ctx.now) };
  if (bound['since_id'] !== undefined && BigInt(untilId) <= BigInt(bound['since_id'])) return null;
  const max = Number(rest['max_results']);
  const per = cut.read === 'own-replies' ? X_PRICES_USD.postRead : worstPerResult;
  const req: XRequest = { read: cut.read, path: cut.path, query: { ...rest, ...bound, until_id: untilId }, maxCostUsd: (Number.isInteger(max) ? max : 0) * per };
  return isAllowedXRequest(req, ctx.selfId) ? req : null;
}

/**
 * The client's allowlist: one of the read paths for its read kind, on the person's OWN user id; only known query
 * keys, values with no control characters and a bounded length; `max_results` no larger than the read's own size (the
 * ledger reserves for that size); ids, times and page tokens in their own shapes. Everything the edge sends to X
 * passes this first; anything else is refused before a connection is opened.
 */
export function isAllowedXRequest(r: XRequest, selfId: string): boolean {
  const p = PATHS.find(([k]) => k === r.read);
  if (!p || !p[1].test(r.path) || !X_ID.test(selfId)) return false;
  if ((r.read === 'own-posts' || r.read === 'own-replies' || r.read === 'mentions') && r.path.split('/')[3] !== selfId) return false;
  for (const [k, v] of Object.entries(r.query)) {
    // `ids` (the lookup) has its own bound below: 100 ids of up to 20 digits run past 512.
    if (!QUERY_KEYS.has(k) || typeof v !== 'string' || v.length === 0 || (k !== 'ids' && v.length > 512) || /[\u0000-\u001f\u007f]/.test(v)) return false;
  }
  const q = r.query;
  if (r.read === 'lookup') {
    // Ids only: no max_results, no cursor, no window, no query.
    const ids = q['ids']?.split(',') ?? [];
    return ids.length >= 1 && ids.length <= X_LOOKUP_IDS && ids.every((id) => X_ID.test(id)) && q['ids']!.length <= 2_100
      && ['max_results', 'since_id', 'start_time', 'until_id', 'pagination_token', 'query', 'exclude'].every((k) => q[k] === undefined);
  }
  if (q['ids'] !== undefined) return false;
  if (r.read === 'quotes') {
    // One page of one post's quotes: X offers no cursor or window on this endpoint, and the edge follows no next page.
    const n = Number(q['max_results']);
    return Number.isInteger(n) && n >= 10 && n <= X_QUOTES_PER_READ && q['exclude'] === 'retweets'
      && ['since_id', 'start_time', 'until_id', 'pagination_token', 'query'].every((k) => q[k] === undefined);
  }
  const max = Number(q['max_results']);
  if (!Number.isInteger(max) || max < 5 || max > MAX_RESULTS[r.read]) return false;
  if (q['since_id'] !== undefined && !X_ID.test(q['since_id'])) return false;
  if (q['start_time'] !== undefined && !ISO_SECOND.test(q['start_time'])) return false;
  // A continuation's upper bound: only on a read of the window, never above its lower bound, and never on own posts
  // (that read is not continued: its pages decide the search's conversations in the same sweep).
  if (q['until_id'] !== undefined) {
    if (!X_ID.test(q['until_id']) || r.read === 'own-posts' || (q['since_id'] === undefined && q['start_time'] === undefined)) return false;
    if (q['since_id'] !== undefined && BigInt(q['until_id']) <= BigInt(q['since_id'])) return false;
  }
  if (q['pagination_token'] !== undefined && !PAGE_TOKEN.test(q['pagination_token'])) return false;
  if ((q['query'] !== undefined) !== (r.read === 'search')) return false;
  // The two reads of his own timeline share a path; they are told apart by their shape. Own posts: originals only. Own
  // replies: replies too. Neither may ask for expansions or users: their reservation counts posts only, and an expansion
  // would bill authors and referenced posts past it. `exclude` belongs to these two reads alone.
  if (r.read === 'own-posts' && q['exclude'] !== 'retweets,replies') return false;
  if (r.read === 'own-replies' && q['exclude'] !== 'retweets') return false;
  if (r.read !== 'own-posts' && r.read !== 'own-replies' && q['exclude'] !== undefined) return false;
  if ((r.read === 'own-posts' || r.read === 'own-replies') && (q['expansions'] !== undefined || q['user.fields'] !== undefined || q['media.fields'] !== undefined)) return false;
  return true;
}

/** A status id's creation time, from the id itself (never from a field someone could set). Null when not an id. */
export function snowflakeTime(id: string): Date | null {
  if (!X_ID.test(id)) return null;
  const ms = (BigInt(id) >> 22n) + X_SNOWFLAKE_EPOCH_MS;
  return new Date(Number(ms));
}
