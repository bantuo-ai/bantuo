import type { RawItem, RefMaker } from '../types.ts';
import { snowflakeTime, X_HANDLE, X_ID, X_LOOKBACK_HOURS, X_PRICES_USD, type XReadContext, type XReadKind } from './api.ts';
import type { XKind } from './manifest.ts';

/**
 * X API answers to items (D1: plain code, no model). The answer is an observation, not a search result, but it
 * is still checked as if it might be wrong: every id must be a snowflake whose time is inside the read window,
 * every author a legal handle, and the person's own posts are never items. A post that fails a check is
 * skipped and counted by code; the rest of the answer is kept (readers are tolerant by default). Strict only
 * where a wrong read would mislead: who wrote it (the author must be in the answer's own `includes.users`),
 * and which conversation it belongs to.
 */

interface XTweet {
  readonly id?: unknown;
  readonly text?: unknown;
  readonly author_id?: unknown;
  readonly conversation_id?: unknown;
  readonly in_reply_to_user_id?: unknown;
  readonly referenced_tweets?: unknown;
  readonly attachments?: unknown;
  readonly note_tweet?: unknown;
  readonly edit_history_tweet_ids?: unknown;
}
interface XUser { readonly id?: unknown; readonly name?: unknown; readonly username?: unknown }
/** One answer of the X API v2, as much of it as the pack reads. */
export interface XAnswer {
  readonly data?: unknown;
  readonly includes?: { readonly users?: unknown; readonly tweets?: unknown; readonly media?: unknown };
  readonly meta?: unknown;
}

export interface XResponse { readonly read: XReadKind; readonly answer: unknown }

export type XSkipCode = 'item_shape' | 'own_post' | 'out_of_window' | 'no_author' | 'repost' | 'not_to_me' | 'duplicate';

export interface XReadResult {
  readonly items: RawItem[];
  /** Conversation ids of the person's own originals (from the own-posts read), for the search read (`xOwnConversationIds`). */
  readonly ownConversationIds: string[];
  /** The newest status id each cursor read saw (the next sweep's `since_id`). */
  readonly newest: { mentions?: string; search?: string; ownReplies?: string };
  /** Status ids of the posts the person replied to or quoted, from the own-replies read (`xAnsweredIds`). Never items. */
  readonly answered: string[];
  readonly skips: Partial<Record<XSkipCode, number>>;
  /** What the answers billed at most (resources returned × price), for the edge's ledger. */
  readonly costUsd: number;
}

/** Longest body kept (code points). X long posts run to 25,000 characters; the card and the drafter need far less. */
export const X_BODY_MAX = 4_000;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const arr = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

function cut(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length <= max ? s : cps.slice(0, max).join('');
}

function bodyOf(t: XTweet): string | undefined {
  const note = t.note_tweet && typeof t.note_tweet === 'object' ? str((t.note_tweet as { text?: unknown }).text) : undefined;
  const text = note ?? str(t.text);
  if (text === undefined || text.trim() === '') return undefined;
  return cut(text, X_BODY_MAX);
}

function refsOf(t: XTweet): Array<{ type: string; id: string }> {
  const out: Array<{ type: string; id: string }> = [];
  for (const r of arr(t.referenced_tweets)) {
    if (!r || typeof r !== 'object') continue;
    const type = str((r as { type?: unknown }).type);
    const id = str((r as { id?: unknown }).id);
    if (type && id && X_ID.test(id)) out.push({ type, id });
  }
  return out;
}

function hasMedia(t: XTweet): boolean {
  const a = t.attachments;
  return !!a && typeof a === 'object' && arr((a as { media_keys?: unknown }).media_keys).length > 0;
}

function maxId(a: string | undefined, b: string): string {
  return a === undefined || BigInt(b) > BigInt(a) ? b : a;
}

/** The X deep link of a post: `https://x.com/<handle>/status/<id>`. */
export function xDeepLink(handle: string, id: string): string {
  if (!X_HANDLE.test(handle) || !X_ID.test(id)) throw new Error('not an X handle and status id');
  return `https://x.com/${handle}/status/${id}`;
}

/** The conversation ids of the person's own originals, from the own-posts answers: what the search reads (phase 2). */
export function xOwnConversationIds(responses: readonly XResponse[]): string[] {
  const out: string[] = [];
  for (const r of responses) {
    if (r.read !== 'own-posts') continue;
    for (const t of arr(((r.answer ?? {}) as XAnswer).data) as XTweet[]) {
      const conv = str(t?.conversation_id) ?? str(t?.id);
      if (conv && X_ID.test(conv) && !out.includes(conv)) out.push(conv);
    }
  }
  return out;
}

/**
 * The post a post answers (B8 review, 12/19). With both a reply and a quote, `parseXReads` picks by the item's kind: the
 * quoted post for a `quote`, the replied-to post otherwise. The caller passes the kind when it knows it (the items just
 * parsed, or the stored items a lookup is for); without it the reply is taken only when it is to him (then the item is a
 * reply, always), else none, so a third party's words or images are never shown as his quoted post's, nor the reverse.
 * With one reference it is that one, as before (a mention that only quotes a third party's post has no parent in
 * `parseXReads` but gets the quoted post here: accepted in the review of #12830, it is held by the hold list as any).
 */
function parentRefOf(t: XTweet, ctx: XReadContext, kind?: XKind): { type: string; id: string } | undefined {
  const refs = refsOf(t);
  const repliedTo = refs.find((x) => x.type === 'replied_to');
  const quoted = refs.find((x) => x.type === 'quoted');
  if (repliedTo && quoted) {
    if (kind !== undefined) return kind === 'quote' ? quoted : repliedTo;
    return str(t.in_reply_to_user_id) === ctx.selfId ? repliedTo : undefined;
  }
  return repliedTo ?? quoted;
}

/**
 * The parent posts a lookup answer gives (read 4): for each post in it, the post it replies to or quotes, keyed by the
 * post's own status id. The same checks as `parseXReads` on what is kept: a legal id, the parent's text, who wrote it.
 * Nothing here makes an item: the items are already stored.
 */
export function xParentsOf(answer: unknown, ctx: XReadContext, kinds?: ReadonlyMap<string, XKind>): Map<string, NonNullable<RawItem['inReplyTo']>> {
  const out = new Map<string, NonNullable<RawItem['inReplyTo']>>();
  const a = (answer ?? {}) as XAnswer;
  const users = new Map<string, XUser>();
  const included = new Map<string, XTweet>();
  for (const u of arr(a.includes?.users) as XUser[]) { const id = str(u?.id); if (id) users.set(id, u); }
  for (const t of arr(a.includes?.tweets) as XTweet[]) { const id = str(t?.id); if (id) included.set(id, t); }
  for (const t of arr(a.data) as XTweet[]) {
    const id = str(t?.id);
    if (!id || !X_ID.test(id)) continue;
    const ref = parentRefOf(t, ctx, kinds?.get(id));
    const parent = ref ? included.get(ref.id) : undefined;
    const text = parent ? bodyOf(parent) : undefined;
    if (text === undefined) continue;
    const handle = str(users.get(str(parent?.author_id) ?? '')?.username);
    out.set(id, { text, self: str(parent?.author_id) === ctx.selfId, ...(handle !== undefined && X_HANDLE.test(handle) ? { handle } : {}) });
  }
  return out;
}

/** One image of a post, for the drafter only (12/16): a `https://pbs.twimg.com/` address and its alt text. Never in a RawItem. */
export interface XImage { readonly url: string; readonly alt?: string }
/** The images of one post and of the post it answers or quotes (its parent), with who wrote the parent (for the hold list). */
export interface XPostMedia {
  readonly own: readonly XImage[];
  readonly parent: readonly XImage[];
  /** The parent's author: his own post (`self`), and its handle when the answer gave it. Present when `parent` is not empty. */
  readonly parentBy?: { readonly self: boolean; readonly handle?: string };
}
/** Images kept per post (X allows four on a post). */
export const X_IMAGES_PER_POST = 4;
/** Alt text kept (code points). */
export const X_ALT_MAX = 1_000;
/**
 * The only image addresses taken: X's media host, over https, no userinfo or port, a path under one of X's image folders
 * (`/media/`, and the three video and GIF thumbnail folders) of plain path characters, no `..`, and a query only of X's own
 * plain `name=value` pairs. Checked again by the edge before it fetches.
 */
const X_IMAGE_URL = /^https:\/\/pbs\.twimg\.com\/(?:media|ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/[A-Za-z0-9_\-/]{1,200}(?:\.(?:jpg|jpeg|png|webp|gif))?(?:\?[A-Za-z0-9_]{1,20}=[A-Za-z0-9_]{1,40}(?:&[A-Za-z0-9_]{1,20}=[A-Za-z0-9_]{1,40}){0,3})?$/;
export function isXImageUrl(u: unknown): u is string {
  if (typeof u !== 'string' || u.length > 400 || !X_IMAGE_URL.test(u) || u.includes('..') || u.includes('//', 8)) return false;
  try {
    const p = new URL(u);
    return p.protocol === 'https:' && p.host === 'pbs.twimg.com' && p.port === '' && p.username === '' && p.password === '' && p.href === u;
  } catch { return false; }
}

function imagesOf(t: XTweet | undefined, media: ReadonlyMap<string, unknown>): XImage[] {
  const out: XImage[] = [];
  if (!t || !t.attachments || typeof t.attachments !== 'object') return out;
  for (const k of arr((t.attachments as { media_keys?: unknown }).media_keys)) {
    if (out.length >= X_IMAGES_PER_POST) break;
    const m = typeof k === 'string' ? media.get(k) : undefined;
    if (!m || typeof m !== 'object') continue;
    const type = str((m as { type?: unknown }).type);
    // A photo by its own address; a video or a GIF by its still (the preview).
    const url = type === 'photo' ? str((m as { url?: unknown }).url) : type === 'video' || type === 'animated_gif' ? str((m as { preview_image_url?: unknown }).preview_image_url) : undefined;
    if (!isXImageUrl(url) || out.some((i) => i.url === url)) continue;
    const alt = str((m as { alt_text?: unknown }).alt_text)?.trim();
    out.push({ url, ...(alt ? { alt: cut(alt, X_ALT_MAX) } : {}) });
  }
  return out;
}

/**
 * The images of each post in one answer (12/16), by the post's status id: its own (at most 4), and those of the post it
 * replies to or quotes when that post is in the answer's `includes.tweets` and its media came with the answer. Only
 * pbs.twimg.com addresses pass (`isXImageUrl`). A post with none is left out. Returned apart from the items, like
 * parents: an image address never goes into a RawItem (the item crosses to the plane).
 */
export function xMediaOf(answer: unknown, ctx: XReadContext, kinds?: ReadonlyMap<string, XKind>): Map<string, XPostMedia> {
  const out = new Map<string, XPostMedia>();
  const a = (answer ?? {}) as XAnswer;
  const media = new Map<string, unknown>();
  const users = new Map<string, XUser>();
  const included = new Map<string, XTweet>();
  for (const m of arr(a.includes?.media)) { const k = m && typeof m === 'object' ? str((m as { media_key?: unknown }).media_key) : undefined; if (k) media.set(k, m); }
  if (media.size === 0) return out;
  for (const u of arr(a.includes?.users) as XUser[]) { const id = str(u?.id); if (id) users.set(id, u); }
  for (const t of arr(a.includes?.tweets) as XTweet[]) { const id = str(t?.id); if (id) included.set(id, t); }
  for (const t of arr(a.data) as XTweet[]) {
    const id = str(t?.id);
    if (!id || !X_ID.test(id)) continue;
    const ref = parentRefOf(t, ctx, kinds?.get(id));
    const parent = ref ? included.get(ref.id) : undefined;
    const own = imagesOf(t, media);
    const fromParent = imagesOf(parent, media);
    if (own.length === 0 && fromParent.length === 0) continue;
    const handle = str(users.get(str(parent?.author_id) ?? '')?.username);
    out.set(id, {
      own, parent: fromParent,
      ...(fromParent.length ? { parentBy: { self: str(parent?.author_id) === ctx.selfId, ...(handle !== undefined && X_HANDLE.test(handle) ? { handle } : {}) } } : {}),
    });
  }
  return out;
}

/** What one answer bills at most: every post and user it returned, at the per-resource price. */
export function xAnswerCost(answer: unknown): number {
  const a = (answer ?? {}) as XAnswer;
  return arr(a.data).length * X_PRICES_USD.postRead + arr(a.includes?.tweets).length * X_PRICES_USD.postRead + arr(a.includes?.users).length * X_PRICES_USD.userRead;
}

/**
 * Whether every request of a read was answered. A cursor moves only for a read that is complete: when one search
 * batch of two failed, the other's newest id would carry the failed batch's conversations past replies never read.
 */
export interface XReadsComplete { readonly mentions: boolean; readonly search: boolean; readonly ownReplies?: boolean }

/**
 * The posts the person has answered on X, from the own-replies answers: for each post HE wrote (its `author_id` is his id;
 * a post without one is not counted), inside the read window, the ids it replies to (`replied_to`) and quotes (`quoted`).
 * With `at`, each id's time is that of his newest answer to it. Nothing here becomes an item.
 */
export function xAnsweredIds(responses: readonly XResponse[], ctx: XReadContext): Map<string, Date> {
  return new Map([...xAnsweredReplies(responses, ctx)].map(([id, a]) => [id, a.at]));
}

/** His answer to one post (12/16, reply proof): when, which of his posts it is, and whether he edited it. */
export interface XAnsweredReply {
  /** The time of his newest answer to the post: from `replyId`, its newest version's status id. */
  readonly at: Date;
  /** The status id of that answer: when he edited it, its newest version (the largest id of its edit history). */
  readonly replyId: string;
  /** He edited that answer: its edit history holds more than one id. An answer read without the field: false. */
  readonly edited: boolean;
}

/**
 * `xAnsweredIds` with his answer itself (12/16, the console's reply proof, from the same read): for each post he answered,
 * his answer's own id and whether he edited it (`edit_history_tweet_ids`). The same checks: his own posts only (by
 * `author_id`), inside the read window, a reply or a quote. An id in the edit history counts only in the shape of a status
 * id and dated no later than the clock's slack (a future-dated id is not believed).
 */
export function xAnsweredReplies(responses: readonly XResponse[], ctx: XReadContext): Map<string, XAnsweredReply> {
  const out = new Map<string, XAnsweredReply>();
  const startMs = ctx.now.getTime() - X_LOOKBACK_HOURS * 3_600_000;
  const endMs = ctx.now.getTime() + 10 * 60_000;
  for (const r of responses) {
    if (r.read !== 'own-replies') continue;
    for (const t of arr(((r.answer ?? {}) as XAnswer).data) as XTweet[]) {
      const id = str(t?.id);
      if (!id || !X_ID.test(id) || str(t?.author_id) !== ctx.selfId) continue;
      const at = snowflakeTime(id);
      if (!at || at.getTime() < startMs || at.getTime() > endMs) continue;
      const history = arr(t.edit_history_tweet_ids).filter((h): h is string => typeof h === 'string' && X_ID.test(h));
      const edited = arr(t.edit_history_tweet_ids).length > 1;
      let replyId = id;
      for (const h of history) { const ht = snowflakeTime(h); if (ht && ht.getTime() <= endMs) replyId = maxId(replyId, h); }
      // Which answer is his newest is decided by the reply's own newest version (review of #12917, N4): X may return an
      // older version, and an edited answer is newer than the version that came back.
      const replyAt = snowflakeTime(replyId) ?? at;
      for (const ref of refsOf(t)) {
        if (ref.type !== 'replied_to' && ref.type !== 'quoted') continue;
        const was = out.get(ref.id);
        if (!was || was.at < replyAt) out.set(ref.id, { at: replyAt, replyId, edited });
      }
    }
  }
  return out;
}

/**
 * All of one sweep's answers to items, in ONE call: the own-posts answer supplies the conversation ids that make a
 * deep reply a `reply`, and a post seen by two reads (a reply that names the person is in both the mentions and the
 * search) becomes one item. `complete` says which reads came back whole; only their cursors move.
 */
export function parseXReads(responses: readonly XResponse[], ctx: XReadContext, ref: RefMaker, complete: XReadsComplete = { mentions: true, search: true }): XReadResult {
  const skips: Partial<Record<XSkipCode, number>> = {};
  const skip = (c: XSkipCode) => { skips[c] = (skips[c] ?? 0) + 1; };
  const newest: { mentions?: string; search?: string; ownReplies?: string } = {};
  let costUsd = 0;
  for (const r of responses) costUsd += xAnswerCost(r.answer);
  // Own posts first: their conversation ids decide which deep replies are the person's.
  const ownConversationIds = xOwnConversationIds(responses);
  const ownConvs = new Set(ownConversationIds);
  const startMs = ctx.now.getTime() - X_LOOKBACK_HOURS * 3_600_000;
  // A clock a little behind X's still reads a post made just now.
  const endMs = ctx.now.getTime() + 10 * 60_000;

  // His own replies: no item, only the cursor (by the same rules as the others) and the posts he answered.
  if (complete.ownReplies !== false) {
    for (const r of responses) {
      if (r.read !== 'own-replies') continue;
      for (const t of arr(((r.answer ?? {}) as XAnswer).data) as XTweet[]) {
        const id = str(t?.id);
        const at = id && X_ID.test(id) ? snowflakeTime(id) : null;
        if (at && at.getTime() >= startMs && at.getTime() <= ctx.now.getTime()) newest.ownReplies = maxId(newest.ownReplies, id!);
      }
    }
  }
  const answered = [...xAnsweredIds(responses, ctx).keys()];

  const items: RawItem[] = [];
  const seen = new Set<string>();
  for (const r of responses) {
    if (r.read === 'own-posts' || r.read === 'own-replies') continue;
    const a = (r.answer ?? {}) as XAnswer;
    const users = new Map<string, XUser>();
    const included = new Map<string, XTweet>();
    for (const u of arr(a.includes?.users) as XUser[]) { const id = str(u?.id); if (id) users.set(id, u); }
    for (const t of arr(a.includes?.tweets) as XTweet[]) { const id = str(t?.id); if (id) included.set(id, t); }
    for (const t of arr(a.data) as XTweet[]) {
      const id = str(t?.id);
      const authorId = str(t?.author_id);
      const body = t ? bodyOf(t) : undefined;
      if (!id || !X_ID.test(id) || !authorId || !X_ID.test(authorId) || body === undefined) { skip('item_shape'); continue; }
      const at = snowflakeTime(id);
      if (!at || at.getTime() < startMs || at.getTime() > endMs) { skip('out_of_window'); continue; }
      // The cursor moves past every id read inside the window, kept or not, so a skipped post is not read again. Never
      // past an id outside it: a future-dated id would hide every later post (adversarial review of #12658).
      // Nor past an id dated after the clock (the parser's slack keeps the post; the cursor waits for the next sweep).
      const settled = at.getTime() <= ctx.now.getTime();
      if (r.read === 'mentions' && complete.mentions && settled) newest.mentions = maxId(newest.mentions, id);
      if (r.read === 'search' && complete.search && settled) newest.search = maxId(newest.search, id);
      if (authorId === ctx.selfId) { skip('own_post'); continue; }
      const refs = refsOf(t);
      if (refs.some((x) => x.type === 'retweeted')) { skip('repost'); continue; }
      const user = users.get(authorId);
      const handle = str(user?.username);
      if (!handle || !X_HANDLE.test(handle) || handle.toLowerCase() === ctx.selfHandle.toLowerCase()) { skip('no_author'); continue; }

      const repliedTo = refs.find((x) => x.type === 'replied_to');
      const quoted = refs.find((x) => x.type === 'quoted');
      const conv = str(t.conversation_id);
      const toMe = str(t.in_reply_to_user_id) === ctx.selfId;
      const inMyThread = conv !== undefined && ownConvs.has(conv);
      const quotedPost = quoted ? included.get(quoted.id) : undefined;
      let kind: XKind;
      if (repliedTo && (toMe || inMyThread)) kind = 'reply';
      else if (quoted && str(quotedPost?.author_id) === ctx.selfId) kind = 'quote';
      else if (r.read === 'mentions') kind = 'mention';
      else { skip('not_to_me'); continue; }

      if (seen.has(id)) { skip('duplicate'); continue; }
      seen.add(id);

      const parent = kind === 'quote' ? quotedPost : repliedTo ? included.get(repliedTo.id) : undefined;
      const parentText = parent ? bodyOf(parent) : undefined;
      const parentHandle = str(users.get(str(parent?.author_id) ?? '')?.username);
      const name = str(user?.name)?.trim();
      items.push({
        kind,
        externalRef: ref('x-post', id),
        body,
        party: { ...(name ? { name } : {}), handle, profileUrl: `https://x.com/${handle}`, authorId },
        deepLink: xDeepLink(handle, id),
        threadRef: ref('x-conv', conv && X_ID.test(conv) ? conv : id),
        receivedAt: at.toISOString(),
        personWritten: true,
        fields: { media: hasMedia(t) ? 'yes' : 'no', 'to-me': toMe ? 'yes' : 'no' },
        ...(parentText !== undefined ? { inReplyTo: {
          text: parentText, self: str(parent?.author_id) === ctx.selfId,
          ...(parentHandle !== undefined && X_HANDLE.test(parentHandle) ? { handle: parentHandle } : {}),
        } } : {}),
      });
    }
  }
  return { items, ownConversationIds, newest, answered, skips, costUsd };
}
