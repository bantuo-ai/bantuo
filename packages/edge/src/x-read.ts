import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { x, type ChannelPack, type RawItem, type RefMaker } from '@bantuo/packs';

/**
 * The X reader (design step 2c, D1). Plain code: no model
 * process reads X. The pack names the reads and parses the answers; this module makes the calls.
 *
 * What it can reach is fixed here, not by the pack: the host is `api.x.com`, the method GET, and a request is sent only
 * when the pack's allowlist (`x.isAllowedXRequest`) passes it (four read paths, known query keys). Redirects are
 * refused, so the token cannot follow one to another host. The token is the console's app-only Bearer token (founder,
 * 12/14), which X does not let post, reply, like, follow or DM: the key on this machine cannot act under the person's
 * name. It comes from the keychain, goes only into the `authorization` header, and never into a report, a log, an
 * error or the plane: a failure is reported by its HTTP status only.
 *
 * Spend: X bills per resource read. Each call first checks the month's ledger (`x-spend.json` in the data folder)
 * against its worst case and is not made when that could cross the cap; the answer's estimated cost is booked after.
 * A 429 stops X for this run (step 2c). The cursors (`x-cursor.json`) move only once the sweep has stored the items.
 */

export const X_SPEND_FILE = 'x-spend.json';
export const X_CURSOR_FILE = 'x-cursor.json';
/**
 * The posts the person has answered on X by hand (read 5), as the store keys X posts (`ref('x-post', id)`, an HMAC under
 * the store key: no status id of the posts he answered in the file), each with the time of his newest answer and (12/16,
 * reply proof) that answer's own status id and edited flag. Local only, but for the proof: the link to his own reply and
 * the flag go to the plane (`POST /v1/cards/proof`, the sweep).
 */
export const X_ANSWERED_FILE = 'x-answered.json';
/** How long an answered post is remembered: the read window and a day of slack (an item waits a few sweeps at most). */
export const X_ANSWERED_KEEP_MS = (x.X_LOOKBACK_HOURS + 24) * 3_600_000;
/** The most entries kept (newest first): about a month of his replies at today's pace. */
export const X_ANSWERED_MAX = 5_000;
/** Largest answer read (bytes): 40 posts with their includes are well under 200 KB. */
export const X_ANSWER_MAX_BYTES = 2_000_000;
const FETCH_TIMEOUT_MS = 15_000;
/** The share of the monthly cap one sweep may spend. */
export const X_SWEEP_SHARE = 0.2;

/** The X pack as the sweep sees it: no browser and no pages (the X read runs in code, `readX`). */
export const xPack: ChannelPack = {
  manifest: x.X_MANIFEST,
  readerTools: [],
  readerMcpServers: [],
  readerRemovedTools: [],
  readerRoles: { navigate: '', getPageText: '', readPage: '', otherReads: [], tabsContext: '', tabsClose: '' },
  startPages: () => [],
  parse: () => ({ items: [], follow: [] }),
  detectWall: () => null,
  deepLink: () => 'https://x.com/notifications',
};

export interface XSettings {
  readonly userId: string;
  readonly handle: string;
  readonly monthlyCapUsd: number;
}

export type XGetResult =
  | { readonly ok: true; readonly status: number; readonly answer: unknown }
  | { readonly ok: false; readonly status: number | null; readonly code: 'refused' | 'rate_limited' | 'credits' | 'auth' | 'http' | 'network' | 'too_large' | 'not_json' };

/** Read a body, refusing it as soon as it passes `max` bytes (a stream with no content-length cannot fill memory). */
async function boundedText(res: Response, max: number): Promise<string | null> {
  const b = await boundedBytes(res, max);
  return b === null ? null : b.toString('utf8');
}
async function boundedBytes(res: Response, max: number): Promise<Buffer | null> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

/** One GET on api.x.com. The request must pass the pack's allowlist for the person's own id; nothing else is ever sent. */
export async function xGet(req: x.XRequest, selfId: string, token: string, fetchImpl: typeof fetch): Promise<XGetResult> {
  if (!x.isAllowedXRequest(req, selfId)) return { ok: false, status: null, code: 'refused' };
  const url = new URL(`https://${x.X_API_HOST}${req.path}`);
  if (url.host !== x.X_API_HOST || url.protocol !== 'https:' || url.pathname !== req.path) return { ok: false, status: null, code: 'refused' };
  for (const [k, v] of Object.entries(req.query)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    return { ok: false, status: null, code: 'network' };
  }
  if (res.status === 429) return { ok: false, status: 429, code: 'rate_limited' };
  // Pay-per-use: 402 when the app's credits are spent.
  if (res.status === 402) return { ok: false, status: 402, code: 'credits' };
  if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, code: 'auth' };
  if (res.status !== 200) return { ok: false, status: res.status, code: 'http' };
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > X_ANSWER_MAX_BYTES) return { ok: false, status: res.status, code: 'too_large' };
  let text: string | null;
  try { text = await boundedText(res, X_ANSWER_MAX_BYTES); } catch { return { ok: false, status: res.status, code: 'network' }; }
  if (text === null) return { ok: false, status: res.status, code: 'too_large' };
  try { return { ok: true, status: 200, answer: JSON.parse(text) as unknown }; } catch { return { ok: false, status: 200, code: 'not_json' }; }
}

/**
 * Images (12/16, founder-approved for console parity). The drafter of an X item is shown the post's images (and those of
 * the post it answers), as the console's x-inbox skill looks at them before it drafts. They are fetched here, at draft
 * time, from X's image host only, with NO token and no header that names the person: the images X serves there are
 * public. The bytes stay in memory for the drafter's prompt and are never written anywhere.
 */
export const X_IMAGE_HOST = 'pbs.twimg.com';
/** The largest image taken (bytes): refused past it while it streams. */
// 3.7 MB raw: the model API's per-image limit is 5 MB of base64 (review of #12914); a larger image would sink the draft.
export const X_IMAGE_MAX_BYTES = 3_700_000;
export const X_IMAGE_TIMEOUT_MS = 10_000;
/** Images given to the drafter for one item, its own first, then its parent's. */
export const X_IMAGES_PER_ITEM = 4;
/** Image fetches in one sweep, at most (failed ones count). */
export const X_IMAGE_FETCHES_PER_SWEEP = 40;
export type XImageMediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
export type XImageResult =
  | { readonly ok: true; readonly mediaType: XImageMediaType; readonly data: Buffer }
  | { readonly ok: false; readonly code: 'refused' | 'network' | 'http' | 'too_large' | 'not_image' };

/** The image's kind by its first bytes (never by what the server says it is): JPEG, PNG, WebP or GIF, else null. */
export function imageKind(b: Uint8Array): XImageMediaType | null {
  const at = (i: number, ...v: number[]) => v.every((x2, j) => b[i + j] === x2);
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return 'image/gif';
  return null;
}

/** The address fetched: a `/media/` photo asked for at X's small rendition (its format kept); the thumbnails as they are. */
export function xImageFetchUrl(url: string): string | null {
  if (!x.isXImageUrl(url)) return null;
  const u = new URL(url);
  if (u.pathname.startsWith('/media/')) u.searchParams.set('name', 'small');
  return x.isXImageUrl(u.href) ? u.href : null;
}

/**
 * One image GET on pbs.twimg.com. The address must pass the pack's check (`x.isXImageUrl`) before and after the small
 * rendition is asked for; redirects are refused; no authorization header, no cookie, never the X token; a timeout; at most
 * `X_IMAGE_MAX_BYTES`, counted as it streams; and the bytes must be a JPEG, PNG, WebP or GIF. A failure is a code only.
 */
export async function fetchXImage(url: string, fetchImpl: typeof fetch): Promise<XImageResult> {
  const href = xImageFetchUrl(url);
  if (href === null) return { ok: false, code: 'refused' };
  const u = new URL(href);
  if (u.protocol !== 'https:' || u.host !== X_IMAGE_HOST) return { ok: false, code: 'refused' };
  let res: Response;
  try {
    res = await fetchImpl(u, { method: 'GET', headers: { accept: 'image/jpeg,image/png,image/webp,image/gif' }, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(X_IMAGE_TIMEOUT_MS) });
  } catch {
    return { ok: false, code: 'network' };
  }
  if (res.status !== 200) { await res.body?.cancel().catch(() => {}); return { ok: false, code: 'http' }; }
  if (Number(res.headers.get('content-length') ?? '0') > X_IMAGE_MAX_BYTES) { await res.body?.cancel().catch(() => {}); return { ok: false, code: 'too_large' }; }
  let data: Buffer | null;
  try { data = await boundedBytes(res, X_IMAGE_MAX_BYTES); } catch { return { ok: false, code: 'network' }; }
  if (data === null) return { ok: false, code: 'too_large' };
  const mediaType = imageKind(data);
  if (mediaType === null) return { ok: false, code: 'not_image' };
  return { ok: true, mediaType, data };
}

function readJson(file: string): unknown {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown : null; } catch { return null; }
}
function writePrivate(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/**
 * The spend ledger, `x-spend.json`: the month's total (UTC month) and the resources already booked today (UTC day). X
 * does not bill a resource twice within a UTC day, so a post or user read again the same day is not booked again (the
 * own-posts page and the person's own user come back on every sweep). Still an upper estimate.
 */
interface Ledger { month: string; usd: number; day: string; seen: string[] }
function readLedger(dataDir: string, now: Date): Ledger | null {
  const month = now.toISOString().slice(0, 7);
  const day = now.toISOString().slice(0, 10);
  const file = join(dataDir, X_SPEND_FILE);
  if (!existsSync(file)) return { month, usd: 0, day, seen: [] };
  const v = readJson(file) as Partial<Ledger> | null;
  if (!v || typeof v.month !== 'string' || typeof v.usd !== 'number' || !Number.isFinite(v.usd) || v.usd < 0) return null;
  const seen = v.day === day && Array.isArray(v.seen) ? v.seen.filter((x): x is string => typeof x === 'string') : [];
  return { month, usd: v.month === month ? v.usd : 0, day, seen };
}
/** The month's spend. A file that cannot be read gives null: reads stop, never run free. */
export function spentThisMonth(dataDir: string, now: Date): number | null {
  return readLedger(dataDir, now)?.usd ?? null;
}
/** Book a cost in dollars, or the resources of an answer (each id once a UTC day). Returns what was booked. */
export function bookSpend(dataDir: string, now: Date, usd: number, resources?: { readonly posts: readonly string[]; readonly users: readonly string[] }): number {
  const l = readLedger(dataDir, now);
  // An unreadable ledger is never replaced by an empty one (the next call's check stops on it).
  if (l === null) return 0;
  const seen = new Set(l.seen);
  let add = usd;
  if (resources) {
    for (const id of resources.posts) if (!seen.has(`p${id}`)) { seen.add(`p${id}`); add += x.X_PRICES_USD.postRead; }
    for (const id of resources.users) if (!seen.has(`u${id}`)) { seen.add(`u${id}`); add += x.X_PRICES_USD.userRead; }
  }
  writePrivate(join(dataDir, X_SPEND_FILE), { month: l.month, usd: Math.round((l.usd + add) * 1e6) / 1e6, day: l.day, seen: [...seen].slice(-5000) });
  return add;
}
/** The post and user ids an answer returned (what X bills). */
export function answerResources(answer: unknown): { posts: string[]; users: string[] } {
  const a = (answer ?? {}) as { data?: unknown; includes?: { tweets?: unknown; users?: unknown } };
  const ids = (v: unknown) => (Array.isArray(v) ? v : []).map((t) => (t && typeof t === 'object' ? (t as { id?: unknown }).id : undefined)).filter((id): id is string => typeof id === 'string' && x.X_ID.test(id));
  return { posts: [...ids(a.data), ...ids(a.includes?.tweets)], users: ids(a.includes?.users) };
}

export interface XCursors { readonly mentions?: string; readonly search?: string; readonly ownReplies?: string }
/** The stored cursors (status ids only). One older than the read window is set aside by the pack (`x.cursorInWindow`). */
export function readCursors(dataDir: string): XCursors {
  const v = readJson(join(dataDir, X_CURSOR_FILE)) as Record<string, unknown> | null;
  const out: { mentions?: string; search?: string; ownReplies?: string } = {};
  for (const k of ['mentions', 'search', 'ownReplies'] as const) { const id = v?.[k]; if (typeof id === 'string' && x.X_ID.test(id)) out[k] = id; }
  return out;
}
export function writeCursors(dataDir: string, before: XCursors, newest: XCursors, now: Date = new Date()): void {
  // A stored cursor the pack refuses (future-dated, or older than the window) is dropped, never kept as the larger one.
  const ok = (id?: string) => (id !== undefined && x.cursorInWindow(id, now) !== undefined ? id : undefined);
  const pick = (a?: string, b?: string) => { a = ok(a); return a === undefined ? b : b === undefined ? a : BigInt(b) > BigInt(a) ? b : a; };
  const mentions = pick(before.mentions, newest.mentions);
  const search = pick(before.search, newest.search);
  const ownReplies = pick(before.ownReplies, newest.ownReplies);
  writePrivate(join(dataDir, X_CURSOR_FILE), { ...(mentions ? { mentions } : {}), ...(search ? { search } : {}), ...(ownReplies ? { ownReplies } : {}) });
}

/**
 * Reads cut at `x.X_MAX_PAGES` (12/15): each the cut request (no page token) and the oldest post it reached. The next sweep
 * reads the rest (`x.xContinueRequest`) before it reads his own replies, and keeps going sweep after sweep until the gap is
 * read or has left the window. Local only (mode 0600): it holds his own id and conversation ids, never the token.
 */
export const X_CONTINUE_FILE = 'x-continue.json';
/** Continuations kept at most (one per cut read; the search has one per batch of conversations). */
export const X_CONTINUE_MAX = 20;
export interface XContinuation { readonly read: x.XReadKind; readonly path: string; readonly query: Readonly<Record<string, string>>; readonly untilId: string }
export function readContinuations(dataDir: string): XContinuation[] {
  const v = readJson(join(dataDir, X_CONTINUE_FILE)) as { cuts?: unknown } | null;
  const out: XContinuation[] = [];
  for (const c of Array.isArray(v?.cuts) ? v.cuts : []) {
    if (!c || typeof c !== 'object') continue;
    const { read, path, query, untilId } = c as Record<string, unknown>;
    if (typeof read !== 'string' || !x.X_CONTINUED_READS.includes(read as x.XReadKind) || typeof path !== 'string' || typeof untilId !== 'string' || !x.X_ID.test(untilId)) continue;
    if (!query || typeof query !== 'object' || Object.values(query).some((q) => typeof q !== 'string')) continue;
    out.push({ read: read as x.XReadKind, path, query: query as Record<string, string>, untilId });
  }
  return out.slice(0, X_CONTINUE_MAX);
}
function writeContinuations(dataDir: string, cuts: readonly XContinuation[]): void {
  writePrivate(join(dataDir, X_CONTINUE_FILE), { cuts: cuts.slice(0, X_CONTINUE_MAX) });
}

/**
 * One answered post: when he last answered it; whether a card for it was already named in a notice (`told`); and the
 * content hash of the item version whose close the plane took (`closedFor`, vocabulary version 8). The close is sent once
 * per VERSION of the item: a post read again as changed is ruled again and gets a new card, so its new version is sent
 * again (review of #12740, finding 3a). A failed post leaves it unset, so the next sweep sends it again.
 */
export interface AnsweredEntry {
  readonly at: string; readonly told?: true; readonly closedFor?: string;
  /**
   * Reply proof (12/16): his answer's own status id (its newest version when edited) and whether he edited it, from read 5.
   * Absent in a file written before (such an entry gets them when read 5 reads his answer again).
   */
  readonly replyId?: string; readonly edited?: boolean;
  /** The proof the plane took, as a hash of what was sent (`proofHash`): sent again only when it changes. */
  readonly proofSent?: string;
}
const HASH_SHAPE = /^[0-9a-f]{64}$/;
type EntryLike = { told?: unknown; closedFor?: unknown; replyId?: unknown; edited?: unknown; proofSent?: unknown } | undefined;
const flagsOf = (e: EntryLike) => ({
  ...(e?.told === true ? { told: true as const } : {}), ...(typeof e?.closedFor === 'string' && HASH_SHAPE.test(e.closedFor) ? { closedFor: e.closedFor } : {}),
  ...(typeof e?.replyId === 'string' && x.X_ID.test(e.replyId) ? { replyId: e.replyId, edited: e.edited === true } : {}),
  ...(typeof e?.proofSent === 'string' && HASH_SHAPE.test(e.proofSent) ? { proofSent: e.proofSent } : {}),
});
/** What one proof sent says, as a hash: the plane's item id, the link and the flag. A change to any of them sends it again. */
export function proofHash(itemId: string, url: string, edited: boolean): string {
  return createHash('sha256').update(`${itemId}\n${url}\n${edited ? 1 : 0}`).digest('hex');
}
const REF_SHAPE = /^x-post:[0-9a-f]{16,128}$/;
/**
 * The answered posts kept, pruned past `X_ANSWERED_KEEP_MS`. A file that cannot be read gives an empty set (fails open:
 * an answered reply is then ruled as before, which costs model calls but hides nothing) and is rewritten.
 */
export function readAnswered(dataDir: string, now: Date): Map<string, AnsweredEntry> {
  const v = readJson(join(dataDir, X_ANSWERED_FILE)) as { refs?: unknown } | null;
  const out = new Map<string, AnsweredEntry>();
  const refs = v && typeof v.refs === 'object' && v.refs !== null ? v.refs as Record<string, unknown> : {};
  for (const [k, e] of Object.entries(refs)) {
    if (!REF_SHAPE.test(k) || !e || typeof e !== 'object') continue;
    const at = (e as { at?: unknown }).at;
    const t = typeof at === 'string' ? Date.parse(at) : NaN;
    if (!Number.isFinite(t) || t < now.getTime() - X_ANSWERED_KEEP_MS) continue;
    out.set(k, { at: new Date(t).toISOString(), ...flagsOf(e as EntryLike) });
  }
  return out;
}
export function writeAnswered(dataDir: string, entries: ReadonlyMap<string, AnsweredEntry>): void {
  const kept = [...entries].sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0)).slice(0, X_ANSWERED_MAX);
  writePrivate(join(dataDir, X_ANSWERED_FILE), { refs: Object.fromEntries(kept) });
}

/** What one X read did: counts, codes and dollars only. Never a handle, an id, a text or the token. */
export interface XReadReport {
  readonly calls: number;
  readonly items: number;
  readonly skips: Partial<Record<x.XSkipCode, number>>;
  readonly costUsd: number;
  readonly spentThisMonthUsd: number;
  readonly capUsd: number;
  /** Why X reading stopped early, if it did. */
  readonly stop?: 'cap' | 'sweep_cap' | 'spend_unreadable' | 'rate_limited' | 'credits' | 'auth' | 'http' | 'network' | 'too_large' | 'not_json' | 'refused' | 'stopped';
  readonly status?: number;
  /** Reads that still had a next page after `X_MAX_PAGES`: their older posts are read by the next sweep (`continued`). */
  readonly truncated: number;
  /**
   * Cut reads of earlier sweeps continued this sweep (`read`), and those still not read to the end after it (`left`: kept for
   * the next sweep). `dropped`: continuations given up because their gap has left the read window, or past the
   * `X_CONTINUE_MAX` kept. Absent when there were none.
   */
  readonly continued?: { readonly read: number; readonly left: number; readonly dropped: number };
  /** Read 4: ids looked up, parents found, and why it did not run whole (its own line: the sweep's reads are unaffected). */
  readonly lookup?: { readonly ids: number; readonly parents: number; readonly failed?: string };
  /**
   * Read 6 (12/16): quote reads made (one per own original), quote items they gave that the mentions and search answers
   * did not (the read takes no \`since_id\`, so a quote stored by an earlier sweep counts again), and why they stopped early (their own line: the sweep's other reads are unaffected). Absent when none ran.
   */
  readonly quotes?: { readonly reads: number; readonly items: number; readonly failed?: string };
  /**
   * Images (12/16, filled in by the sweep): drafted items given at least one image (`items`), images fetched and failed
   * (`fetched`, `failed`), and those not fetched because the sweep's `X_IMAGE_FETCHES_PER_SWEEP` was reached (`overCap`).
   * Counts only: never an address. Absent when no drafted item had an image.
   */
  readonly images?: { readonly items: number; readonly fetched: number; readonly failed: number; readonly overCap?: number };
  /**
   * Read 5, his own replies: posts he answered found by this read (`read`), answered posts remembered (`known`, this
   * read's included), and (filled in by the sweep) X items it changed: new ones marked done without a model call or a post
   * (`notPosted`), rulings that went without a drafter run (`noDraft`), cards already on the plane he has answered that
   * the plane cannot close, named in a notice to mark them done (`inQueue`: a ledger without the close). With a ledger that
   * closes them (vocabulary version 8): closes the plane took (`closed`), kept open (`kept`, by code), and could not send
   * (`closeFailed`: sent again next sweep); each absent when none. `incomplete`: the read did not come back whole (its
   * cursor stays). Counts only.
   */
  readonly answered?: {
    readonly read: number; readonly known: number; readonly notPosted: number; readonly noDraft: number; readonly inQueue: number;
    readonly closed?: number; readonly kept?: Readonly<Record<string, number>>; readonly closeFailed?: number; readonly incomplete?: true;
    /** Reply proof (12/16): proofs the plane took this sweep, and those that did not reach it (sent again next sweep). Absent when none was owed. */
    readonly proofs?: { readonly sent: number; readonly failed: number };
  };
}

export interface XReadOut {
  readonly items: RawItem[];
  readonly report: XReadReport;
  /** Move the cursors past what was read (only reads that came back whole). Call it only after the items are stored. */
  readonly commitCursors: () => void;
  /** Read 4: the parent post of each looked-up item, by the item's status id (drafting context; local only). */
  readonly parents: ReadonlyMap<string, NonNullable<RawItem['inReplyTo']>>;
  /** 12/16: the images of each post read this sweep (its own, and its parent's), by status id; the lookup's included. Local only. */
  readonly media: ReadonlyMap<string, x.XPostMedia>;
  /** Read 4: the status ids a lookup that answered whole asked for (an id among them with no entry in \`parents\` answers no post X gave). */
  readonly lookedUp: readonly string[];
  /** Read 5: the external refs (`ref('x-post', id)`) of the posts he has answered on X, remembered across sweeps. */
  readonly answered: ReadonlyMap<string, AnsweredEntry>;
  /** Record that these answered refs' cards were named in a notice, so a later sweep does not name them again. */
  readonly markTold: (refs: Iterable<string>) => void;
  /** Record that the plane took these answered refs' closes, each for the item version (content hash) sent (vocabulary version 8). */
  readonly markClosed: (closes: Iterable<readonly [ref: string, contentHash: string]>) => void;
  /** Reply proof (12/16): record that the plane took these answered refs' proofs, each as its `proofHash`. */
  readonly markProofSent: (proofs: Iterable<readonly [ref: string, hash: string]>) => void;
}

/**
 * The cost one page is reserved at against the per-sweep share (the first live sweep, 12/14: a page of 40 billed about
 * $0.20; the worst case, $1.80, stopped the search after $0.69). The monthly cap still reserves the worst case.
 */
export const X_PAGE_TYPICAL_USD = 0.4;

/**
 * The reads of one sweep: own originals, mentions, the search over his conversations, then his own replies, each followed up to
 * `X_MAX_PAGES` pages. `mayGo` is asked before each call (the lock, the stop file); when it says no, reading stops and
 * what was read is still returned. A read whose requests did not all come back keeps its cursor where it was.
 */
export async function readX(o: {
  readonly settings: XSettings; readonly token: string; readonly dataDir: string; readonly now: Date; readonly ref: RefMaker;
  readonly fetch: typeof fetch; readonly mayGo: () => boolean;
  /** Status ids of stored items still waiting for a ruling or a draft, in the order the sweep works them (oldest first): read 4 gets their parent posts back. */
  readonly lookupIds?: readonly string[];
  /** Each looked-up id's stored kind: a post that both replies and quotes answers the quoted post only as a `quote` (B8 review, 12/19). */
  readonly lookupKinds?: ReadonlyMap<string, x.XKind>;
  /** At most this many ids are looked up (about what the sweep can rule and draft). */
  readonly lookupMax?: number;
}): Promise<XReadOut> {
  const before = readCursors(o.dataDir);
  const ctx: x.XReadContext = { selfId: o.settings.userId, selfHandle: o.settings.handle, now: o.now, sinceIds: before };
  const responses: x.XResponse[] = [];
  const complete = { 'own-posts': true, 'own-replies': true, mentions: true, search: true, lookup: true, quotes: true };
  /** The dearest page this sweep so far: what the next one is reserved at against the per-sweep share. */
  let pageMax = X_PAGE_TYPICAL_USD;
  let calls = 0;
  let stop: XReadReport['stop'];
  let status: number | undefined;
  let truncated = 0;
  let booked = 0;
  /** Reads cut this sweep (`fresh`), and earlier continuations still unfinished (`carried`): written, carried first, when the items are stored. */
  const fresh: XContinuation[] = [];
  const carried: XContinuation[] = [];
  /** The continuation the last `read` queued when cut (and the rest of it was left out), else undefined. */
  let lastCut: XContinuation | undefined;
  /** Whether the last `read` was cut at the page limit (whether or not anything was left out). */
  let lastWasCut = false;
  /** One read and its pages. False: reading stops for the sweep (the read is marked incomplete). */
  const read = async (first: x.XRequest): Promise<boolean> => {
    let req: x.XRequest | null = first;
    let oldest: string | undefined;
    lastCut = undefined; lastWasCut = false;
    for (let page = 1; req; page++) {
      if (!o.mayGo()) { stop = 'stopped'; complete[first.read] = false; return false; }
      const spent = spentThisMonth(o.dataDir, o.now);
      if (spent === null) { stop = 'spend_unreadable'; complete[first.read] = false; return false; }
      if (spent + req.maxCostUsd > o.settings.monthlyCapUsd) { stop = 'cap'; complete[first.read] = false; return false; }
      // One sweep may spend at most a fifth of the month (a burst of posts, or someone flooding the mentions to spend it).
      if (booked + (req.read === 'lookup' ? req.maxCostUsd : Math.min(req.maxCostUsd, pageMax)) > o.settings.monthlyCapUsd * X_SWEEP_SHARE) { stop = 'sweep_cap'; complete[first.read] = false; return false; }
      calls++;
      const r = await xGet(req, o.settings.userId, o.token, o.fetch);
      if (!r.ok) {
        // A 200 that could not be read was billed all the same: booked at its worst case.
        if (r.status === 200) booked += bookSpend(o.dataDir, o.now, req.maxCostUsd);
        stop = r.code; if (r.status !== null) status = r.status; complete[first.read] = false; return false;
      }
      // Booked per answer, right away: a sweep that dies after a call has still spent it.
      const cost = bookSpend(o.dataDir, o.now, 0, answerResources(r.answer));
      booked += cost;
      pageMax = Math.max(pageMax, cost);
      responses.push({ read: req.read, answer: r.answer });
      const low = x.xOldestId(r.answer);
      if (low !== undefined && (oldest === undefined || BigInt(low) < BigInt(oldest))) oldest = low;
      const next = x.xNextPage(req, r.answer);
      if (next && page >= x.X_MAX_PAGES) {
        lastWasCut = true;
        // The rest, from the read's own lower bound up to the oldest post reached, is read by the next sweep.
        // A read that already reached past its lower bound (or the window's start) left nothing out: none is queued.
        if (oldest !== undefined && x.xContinueRequest(ctx, first, oldest) !== null) {
          const { pagination_token: _t, ...query } = first.query;
          lastCut = { read: first.read, path: first.path, query, untilId: oldest };
        }
        break;
      }
      req = next;
    }
    return true;
  };
  /** A read of this sweep (not a continuation): a cut is counted, and its continuation queued. */
  const readNew = async (req: x.XRequest): Promise<boolean> => {
    const ok = await read(req);
    if (ok && lastWasCut) truncated++;
    if (ok && lastCut) fresh.push(lastCut);
    return ok;
  };
  let go = true;
  for (const req of x.xFirstRequests(ctx)) { if (go) go = await readNew(req); else complete[req.read] = false; }
  // The search needs every own-posts page: without them a deep reply cannot be told from someone else's thread.
  if (go && complete['own-posts']) {
    for (const req of x.xSearchRequests(ctx, x.xOwnConversationIds(responses))) { if (go) go = await readNew(req); else complete.search = false; }
  } else complete.search = false;
  const ownRepliesPage = x.X_OWN_REPLIES_PER_READ * x.X_PRICES_USD.postRead;
  const share = o.settings.monthlyCapUsd * X_SWEEP_SHARE;
  // Reads cut by an earlier sweep: the rest of each, in the order cut (the oldest gaps first). They are the sweep's own
  // business (like the lookup): one is started only while the sweep's share still holds a page of it and read 5's page,
  // and one that fails, or meets the share, stops the continuations only. Its stop is not the sweep's, and it stays as
  // it was. One still cut stays, lowered to its new oldest post; one whose gap left the window is given up.
  const pending = readContinuations(o.dataDir);
  let continuedRead = 0; let dropped = 0; let continuing = go;
  for (const c of pending) {
    const req = x.xContinueRequest(ctx, c, c.untilId);
    if (!req) { dropped++; continue; }
    if (!continuing || booked + Math.min(req.maxCostUsd, pageMax) + ownRepliesPage > share) { continuing = false; carried.push(c); continue; }
    const wasComplete = complete[c.read]; const stopBefore = stop; const statusBefore = status;
    const ok = await read(req);
    if (!ok) {
      complete[c.read] = wasComplete;
      // A stop the sweep must keep (the stop file, the lock, the monthly cap, X refusing the app) ends reading as before.
      if (stop === 'stopped' || stop === 'cap' || stop === 'spend_unreadable' || stop === 'rate_limited' || stop === 'credits' || stop === 'auth') go = false;
      else { stop = stopBefore; status = statusBefore; }
      continuing = false;
      carried.push(c);
      continue;
    }
    continuedRead++;
    // Cut again: the same filters, lowered to the new oldest post.
    if (lastCut) carried.push({ ...c, untilId: lastCut.untilId });
  }
  // At most X_CONTINUE_MAX are kept, carried first; any past it is given up (counted with the rest, a stop line).
  const overflow = Math.max(0, carried.length + fresh.length - X_CONTINUE_MAX);
  const kept = [...carried, ...fresh].slice(0, X_CONTINUE_MAX);
  // Read 6 (12/16): the quotes of his originals, which may not tag him. Its own business, like a continuation, and after
  // the continuations (review of #12907: they have a deadline, the window; read 6 reads the same page again next sweep).
  // One page per original, started only while the month and the sweep's share still hold it and read 5's page; one that
  // fails, or meets either, stops the quotes only, unless its stop is the sweep's (the stop file, X's limits).
  let quotes: XReadReport['quotes'];
  if (go && complete['own-posts']) {
    let reads = 0; let failed: string | undefined;
    for (const req of x.xQuotesRequests(ctx, x.xOwnConversationIds(responses))) {
      if (booked + Math.min(req.maxCostUsd, pageMax) + ownRepliesPage > share) { failed = 'sweep_cap'; break; }
      // The month's cap at the read's worst case, checked here so that a quotes page that does not fit stops the quotes
      // only (inside \`read\` it would be the sweep's stop, and read 5 would not run; review of #12907).
      const spent = spentThisMonth(o.dataDir, o.now);
      if (spent !== null && spent + req.maxCostUsd + ownRepliesPage > o.settings.monthlyCapUsd) { failed = 'cap'; break; }
      const stopBefore = stop; const statusBefore = status;
      const ok = await read(req);
      if (!ok) {
        failed = stop ?? 'stopped';
        // A refusal (401/403) here is not the sweep's: the endpoint may be outside the app's access while every other read
        // works. If the token itself is bad, read 5 meets it next and stops the sweep there.
        if (stop === 'stopped' || stop === 'cap' || stop === 'spend_unreadable' || stop === 'rate_limited' || stop === 'credits') go = false;
        else { stop = stopBefore; status = statusBefore; }
        break;
      }
      reads++;
    }
    if (reads || failed) quotes = { reads, items: 0, ...(failed ? { failed } : {}) };
  }
  // Read 5, after the reads that make items (it must never starve them; what it misses this sweep, the next one reads from
  // its cursor) and before the lookup (an answered item needs no parent): the posts he has answered on X himself.
  if (go) go = await readNew(x.xOwnRepliesRequest(ctx)); else complete['own-replies'] = false;
  const parsed = x.parseXReads(responses.filter((r) => r.read !== 'lookup'), ctx, o.ref, { mentions: complete.mentions, search: complete.search, ownReplies: complete['own-replies'] });
  if (quotes) {
    // A quote item counts here when the quotes read gave it and no mentions or search read did (those count it).
    const elsewhere = new Set<string>();
    for (const r of responses) if (r.read === 'mentions' || r.read === 'search') for (const t of (Array.isArray((r.answer as { data?: unknown } | null)?.data) ? (r.answer as { data: Array<{ id?: unknown }> }).data : [])) if (typeof t?.id === 'string') elsewhere.add(t.id);
    const fromQuotes = new Set<string>();
    for (const r of responses) if (r.read === 'quotes') for (const t of (Array.isArray((r.answer as { data?: unknown } | null)?.data) ? (r.answer as { data: Array<{ id?: unknown }> }).data : [])) if (typeof t?.id === 'string' && !elsewhere.has(t.id)) fromQuotes.add(t.id);
    quotes = { ...quotes, items: parsed.items.filter((i) => fromQuotes.has(/\/status\/(\d+)$/.exec(i.deepLink)?.[1] ?? '')).length };
  }
  // Remembered by keyed ref only, and kept even from a read that did not come back whole (each id in it is still his answer).
  const answeredEntries = readAnswered(o.dataDir, o.now);
  const readNowAnswered = x.xAnsweredReplies(responses, ctx);
  for (const [id, a] of readNowAnswered) {
    const k = o.ref('x-post', id);
    const was = answeredEntries.get(k);
    const iso = a.at.toISOString();
    // His newest answer wins; the same answer read again keeps its time and takes its id and flag (an edit, or a file from before).
    if (!was || was.at < iso || (was.at === iso && (was.replyId !== a.replyId || was.edited !== a.edited))) {
      answeredEntries.set(k, { ...flagsOf(was), at: iso, replyId: a.replyId, edited: a.edited });
    }
  }
  writeAnswered(o.dataDir, answeredEntries);
  const answered: ReadonlyMap<string, AnsweredEntry> = answeredEntries;
  // Read 4, last (the sweep's own reads come first): the parents of stored items not read again just now.
  const parents = new Map<string, NonNullable<RawItem['inReplyTo']>>();
  let lookup: XReadReport['lookup'];
  const lookedUp: string[] = [];
  if (go && o.lookupIds?.length) {
    // Items read again just now already have their parent; then oldest first (the sweep's order), sized to what is left
    // of this sweep's share at the worst case per id (review of #12669: the lookup is the one read that can be large).
    const readNow = new Set(parsed.items.map((i) => /\/status\/(\d+)$/.exec(i.deepLink)?.[1]).filter((id): id is string => id !== undefined));
    const left = o.settings.monthlyCapUsd * X_SWEEP_SHARE - booked;
    const fit = Math.max(0, Math.floor(left / x.X_WORST_PER_RESULT_USD));
    const ids = o.lookupIds.filter((id) => !readNow.has(id) && !answered.has(o.ref('x-post', id))).slice(0, Math.min(x.X_LOOKUP_IDS, o.lookupMax ?? x.X_LOOKUP_IDS, fit));
    const req = ids.length ? x.xLookupRequest(ctx, ids) : null;
    if (req) {
      const stopBefore = stop; const statusBefore = status;
      const ok = await read(req);
      lookup = { ids: ids.length, parents: 0, ...(ok ? {} : { failed: stop ?? 'stopped' }) };
      // A failed lookup is its own line: the sweep's own reads were whole, and their stop (none) stands.
      stop = stopBefore; status = statusBefore;
      if (ok) { lookedUp.push(...ids); for (const r of responses) if (r.read === 'lookup') for (const [id, p] of x.xParentsOf(r.answer, ctx, o.lookupKinds)) parents.set(id, p); }
      lookup = { ...lookup, parents: parents.size };
    } else if (o.lookupIds.some((id) => !readNow.has(id) && !answered.has(o.ref('x-post', id)))) lookup = { ids: 0, parents: 0, failed: 'sweep_cap' };
  }
  /** Set one flag on the entries named, in the file and in the map this sweep reads. */
  const mark = (pairs: Iterable<readonly [string, Partial<AnsweredEntry>]>) => {
    const now = readAnswered(o.dataDir, o.now);
    let changed = false;
    for (const [k, flag] of pairs) {
      const e = now.get(k);
      if (e) { now.set(k, { ...e, ...flag }); changed = true; }
      const m = answeredEntries.get(k);
      if (m) answeredEntries.set(k, { ...m, ...flag });
    }
    if (changed) writeAnswered(o.dataDir, now);
  };
  // 12/16: the images of the posts read (the reads that make items, and the lookup), apart from the items.
  const media = new Map<string, x.XPostMedia>();
  // The kind of each post read: the items just parsed, then the stored items looked up (a parent picked as parseXReads picks it).
  const kinds = new Map<string, x.XKind>(o.lookupKinds ?? []);
  for (const i of parsed.items) { const id = /\/status\/(\d+)$/.exec(i.deepLink)?.[1]; if (id) kinds.set(id, i.kind as x.XKind); }
  for (const r of responses) if (r.read === 'mentions' || r.read === 'search' || r.read === 'quotes' || r.read === 'lookup') for (const [id, m] of x.xMediaOf(r.answer, ctx, kinds)) if (!media.has(id)) media.set(id, m);
  return {
    parents,
    media,
    lookedUp,
    answered,
    markTold: (refs) => mark([...refs].map((k) => [k, { told: true as const }] as const)),
    markClosed: (closes) => mark([...closes].filter(([, h]) => HASH_SHAPE.test(h)).map(([k, h]) => [k, { closedFor: h }] as const)),
    markProofSent: (proofs) => mark([...proofs].filter(([, h]) => HASH_SHAPE.test(h)).map(([k, h]) => [k, { proofSent: h }] as const)),
    items: parsed.items,
    report: {
      calls, items: parsed.items.length, skips: parsed.skips, costUsd: Math.round(booked * 1e6) / 1e6,
      spentThisMonthUsd: spentThisMonth(o.dataDir, o.now) ?? 0, capUsd: o.settings.monthlyCapUsd, truncated, ...(lookup ? { lookup } : {}), ...(quotes ? { quotes } : {}),
      ...(pending.length || overflow ? { continued: { read: continuedRead, left: carried.length, dropped: dropped + overflow } } : {}),
      answered: { read: readNowAnswered.size, known: answered.size, notPosted: 0, noDraft: 0, inQueue: 0, ...(complete['own-replies'] ? {} : { incomplete: true as const }) },
      ...(stop ? { stop } : {}), ...(status !== undefined ? { status } : {}),
    },
    commitCursors: () => { writeCursors(o.dataDir, before, parsed.newest, o.now); writeContinuations(o.dataDir, kept); },
  };
}

/** X's weighted length (twitter-text v3): most Latin and punctuation weigh 1, other characters 2, each URL 23. */
export function xWeightedLength(text: string): number {
  let n = 0;
  // A link X detects (with a scheme, or a bare domain such as example.ai) counts 23, whatever its length.
  const withoutUrls = text
    .replace(/https?:\/\/\S+/giu, () => { n += 23; return ''; })
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b(?:\/\S*)?/giu, (m) => (/\.(?:com|net|org|ai|io|co|dev|app|xyz|me|so|gg|tv|ly|us|uk|de|fr|es|jp|cn|tw|info|biz|edu|gov)\b/iu.test(m) ? (n += 23, '') : m));
  for (const ch of withoutUrls) {
    const cp = ch.codePointAt(0)!;
    const light = cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d) || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037);
    n += light ? 1 : 2;
  }
  return n;
}
/** The longest X reply a draft may be (weighted). */
export const X_POST_MAX = 280;
