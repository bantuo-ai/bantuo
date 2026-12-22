import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyedRef, x } from '@bantuo/packs';
import { main, summary as cliSummary } from '../src/cli.ts';
import { checkedNote, commentDraftInput, draftFromAnswer, drafterPrompt, priorParentQuotes } from '../src/draft.ts';
import { sourcedBySelf } from '../src/draft-rules.ts';
import { MemorySecrets, SECRET } from '../src/secrets.ts';
import { sweep } from '../src/sweep.ts';
import {
  answerResources, bookSpend, proofHash, readAnswered, readContinuations, readCursors, X_CONTINUE_FILE, X_CONTINUE_MAX, X_ANSWERED_FILE, X_SWEEP_SHARE, readX, spentThisMonth, X_CURSOR_FILE, X_POST_MAX, X_SPEND_FILE, xGet, xPack, xWeightedLength,
} from '../src/x-read.ts';
import { plantedItems, rig, type Rig } from './harness.ts';
import { codeChecks } from '../src/checks.ts';
import { storeKey } from '../src/secrets.ts';
import { registerStoreBuild, Store } from '../src/store.ts';
import { DatabaseSync } from 'node:sqlite';
import { parseConfig } from '../src/config.ts';
import { CARD_CLOSES_ROUTE, CARD_PROOFS_ROUTE, manifestHash } from '@bantuo/core';
import { linkedin } from '@bantuo/packs';

// The X reader (12/14): plain code over the X API, through a fake fetch. Every handle, id and text is the pack's
// synthetic planted set. Nothing here reaches the network.

const NOW = x.PLANTED_X_NOW;
const SELF = x.PLANTED_X_SELF;
const SETTINGS = { userId: SELF.selfId, handle: SELF.selfHandle, monthlyCapUsd: 10 };
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAFakeBearerTokenForTests0123456789';
const REF = keyedRef(new Uint8Array(32).fill(3));
const OWN_POST_TEXT = 'leave a receipt you can check later';

interface FetchCall { url: URL; init: RequestInit | undefined }
type Route = (url: URL) => Response | Promise<Response>;

function answerFor(read: x.XReadKind): unknown {
  // A lookup answers with the posts asked for and their parents: the mentions answer has both.
  if (read === 'own-replies') return x.PLANTED_X_OWN_REPLIES.answer;
  // No quotes by default (the tests of read 6 route their own answer).
  if (read === 'quotes') return { meta: { result_count: 0 } };
  return x.PLANTED_X_RESPONSES.find((r) => r.read === (read === 'lookup' ? 'mentions' : read))!.answer;
}
function readOf(url: URL): x.XReadKind {
  // His own timeline is read twice: originals only (own posts), and with his replies (own replies).
  if (url.pathname.endsWith('/quote_tweets')) return 'quotes';
  return url.pathname === '/2/tweets' ? 'lookup' : url.pathname.endsWith('/tweets') ? (url.searchParams.get('exclude') === 'retweets' ? 'own-replies' : 'own-posts') : url.pathname.endsWith('/mentions') ? 'mentions' : 'search';
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
function fakeFetch(route?: Route): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return route ? route(url) : json(answerFor(readOf(url)));
  }) as typeof fetch;
  return { fetch: f, calls };
}

let dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'bantuo-x-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

describe('xGet: the only way out to X', () => {
  const req = x.xFirstRequests(SELF)[1]!;
  it('GETs api.x.com with the bearer header and refuses redirects', async () => {
    const f = fakeFetch();
    const r = await xGet(req, SELF.selfId, TOKEN, f.fetch);
    expect(r.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
    const c = f.calls[0]!;
    expect(c.url.origin).toBe('https://api.x.com');
    expect(c.url.pathname).toBe(`/2/users/${SELF.selfId}/mentions`);
    expect(c.init?.method).toBe('GET');
    expect(c.init?.redirect).toBe('error');
    expect((c.init?.headers as Record<string, string>)['authorization']).toBe(`Bearer ${TOKEN}`);
  });
  it('refuses, without a call, anything the pack does not allow', async () => {
    const f = fakeFetch();
    for (const bad of [
      { ...req, path: '/2/tweets' }, { ...req, path: '/2/users/1000000002/mentions' }, { ...req, path: '/2/dm_events' },
      { ...req, path: '//evil.example/2/users/1/mentions' }, { ...req, query: { ...req.query, max_results: '100' } },
    ]) expect(await xGet(bad, SELF.selfId, TOKEN, f.fetch)).toEqual({ ok: false, status: null, code: 'refused' });
    expect(f.calls).toHaveLength(0);
  });
  it('402 is the credits stop', async () => {
    expect(await xGet(req, SELF.selfId, TOKEN, fakeFetch(() => json({ title: 'CreditsDepleted' }, 402)).fetch)).toEqual({ ok: false, status: 402, code: 'credits' });
  });
  it('refuses an answer past the size cap while it streams', async () => {
    const big = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(1_000_000)); c.close(); } });
    expect(await xGet(req, SELF.selfId, TOKEN, fakeFetch(() => new Response(big, { status: 200 })).fetch)).toEqual({ ok: false, status: 200, code: 'too_large' });
  });
  it('codes the failures by status only', async () => {
    expect(await xGet(req, SELF.selfId, TOKEN, fakeFetch(() => json({}, 429)).fetch)).toEqual({ ok: false, status: 429, code: 'rate_limited' });
    expect(await xGet(req, SELF.selfId, TOKEN, fakeFetch(() => json({ detail: TOKEN }, 401)).fetch)).toEqual({ ok: false, status: 401, code: 'auth' });
    expect(await xGet(req, SELF.selfId, TOKEN, fakeFetch(() => json({}, 503)).fetch)).toEqual({ ok: false, status: 503, code: 'http' });
    expect(await xGet(req, SELF.selfId, TOKEN, fakeFetch(() => new Response('<html>', { status: 200 })).fetch)).toEqual({ ok: false, status: 200, code: 'not_json' });
    const thrown = (async () => { throw new Error(`boom ${TOKEN}`); }) as unknown as typeof fetch;
    expect(await xGet(req, SELF.selfId, TOKEN, thrown)).toEqual({ ok: false, status: null, code: 'network' });
  });
});

describe('readX', () => {
  it('reads own posts, mentions, then the search; returns the planted items; books the spend', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => json(readOf(u) === 'quotes' ? x.PLANTED_X_QUOTES.answer : answerFor(readOf(u))));
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    // Read 6: the quotes of each of his two originals (the untagged quote is found only there; the tagged one is one item).
    expect(f.calls.map((c) => readOf(c.url))).toEqual(['own-posts', 'mentions', 'search', 'quotes', 'quotes', 'own-replies']);
    expect(out.items.map((i) => i.kind).sort()).toEqual(['mention', 'quote', 'quote', 'reply', 'reply', 'reply']);
    expect(out.report).toMatchObject({ calls: 6, items: 6, truncated: 0, capUsd: 10, quotes: { reads: 2, items: 1 } });
    expect(out.report.stop).toBeUndefined();
    expect(out.report.costUsd).toBeGreaterThan(0);
    expect(spentThisMonth(dir, NOW)).toBeCloseTo(out.report.costUsd, 6);
    expect(JSON.stringify(out.report)).not.toContain(TOKEN);
  });
  it('B8 review 12/19: read 4 picks the parent of a post that both replies and quotes by its stored kind', async () => {
    const P = '1900000000000000001', MINE = '1900000000000000002', Q = '1900000000000000003';
    const both = {
      data: [{ id: Q, author_id: '42', text: 'madeup reply and quote', created_at: NOW.toISOString(), in_reply_to_user_id: '42', conversation_id: P,
        referenced_tweets: [{ type: 'replied_to', id: P }, { type: 'quoted', id: MINE }] }],
      includes: {
        tweets: [{ id: P, author_id: '42', text: 'madeup third-party post' }, { id: MINE, author_id: SELF.selfId, text: 'madeup own post' }],
        users: [{ id: '42', username: 'madeup_att', name: 'Madeup Att' }, { id: SELF.selfId, username: SELF.selfHandle, name: 'Me' }],
      },
    };
    const go = async (kinds?: ReadonlyMap<string, x.XKind>) => {
      const f = fakeFetch((u) => json(readOf(u) === 'lookup' ? both : { meta: { result_count: 0 } }));
      return (await readX({ settings: SETTINGS, token: TOKEN, dataDir: tmp(), now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true, lookupIds: [Q], ...(kinds ? { lookupKinds: kinds } : {}) })).parents.get(Q);
    };
    expect(await go(new Map([[Q, 'quote']]))).toMatchObject({ text: 'madeup own post', self: true });
    expect(await go(new Map([[Q, 'reply']]))).toMatchObject({ text: 'madeup third-party post', self: false });
    expect(await go()).toBeUndefined();
  });
  it('read 6: a quotes read X refuses is its own line; the other reads, their cursors and read 5 go on', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => (readOf(u) === 'quotes' ? json({ title: 'Forbidden' }, 403) : json(answerFor(readOf(u)))));
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(f.calls.map((c) => readOf(c.url))).toEqual(['own-posts', 'mentions', 'search', 'quotes', 'own-replies']);
    expect(out.report.stop).toBeUndefined();
    expect(out.report.quotes).toEqual({ reads: 0, items: 0, failed: 'auth' });
    expect(out.items).toHaveLength(5);
    out.commitCursors();
    expect(readCursors(dir)).toEqual({ mentions: x.PLANTED_X_IDS.myOwnReply, search: x.PLANTED_X_IDS.replyToMe, ownReplies: x.PLANTED_X_IDS.myReplyElsewhere });
  });
  it('read 6: X rate-limiting a quotes read ends the sweep\'s reading, as on any read', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => (readOf(u) === 'quotes' ? json({}, 429) : json(answerFor(readOf(u)))));
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(out.report.stop).toBe('rate_limited');
    expect(f.calls.map((c) => readOf(c.url))).toEqual(['own-posts', 'mentions', 'search', 'quotes']);
  });
  it('read 6 runs after the continuations of cut reads (they have a deadline), before read 5', async () => {
    const dir = tmp();
    const later = x.plantedId(new Date(NOW.getTime() - 1_800_000), 77);
    writeFileSync(join(dir, X_CONTINUE_FILE), JSON.stringify({ cuts: [{ read: 'mentions', path: x.xFirstRequests(SELF)[1]!.path, query: { ...x.xFirstRequests(SELF)[1]!.query }, untilId: later }] }));
    const f = fakeFetch();
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(f.calls.map((c) => readOf(c.url) + (c.url.searchParams.has('until_id') ? '+cont' : ''))).toEqual(['own-posts', 'mentions', 'search', 'mentions+cont', 'quotes', 'quotes', 'own-replies']);
    expect(out.report.continued).toEqual({ read: 1, left: 0, dropped: 0 });
  });
  it('read 6: a quotes page the month\'s cap cannot hold stops the quotes only; read 5 still runs (review of #12907)', async () => {
    const dir = tmp();
    bookSpend(dir, NOW, 8.0);
    // Something else spends during the search (another sweep's ledger, X's bill): the quotes page no longer fits.
    const f = fakeFetch((u) => { if (readOf(u) === 'search') bookSpend(dir, NOW, 0.7); return json(answerFor(readOf(u))); });
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(f.calls.map((c) => readOf(c.url))).toEqual(['own-posts', 'mentions', 'search', 'own-replies']);
    expect(out.report.stop).toBeUndefined();
    expect(out.report.quotes).toEqual({ reads: 0, items: 0, failed: 'cap' });
    expect(out.report.answered?.incomplete).toBeUndefined();
  });
  it('moves the cursors only when told, and the next read uses them', async () => {
    const dir = tmp();
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: fakeFetch().fetch, mayGo: () => true });
    expect(existsSync(join(dir, X_CURSOR_FILE))).toBe(false);
    out.commitCursors();
    expect(readCursors(dir)).toEqual({ mentions: x.PLANTED_X_IDS.myOwnReply, search: x.PLANTED_X_IDS.replyToMe, ownReplies: x.PLANTED_X_IDS.myReplyElsewhere });
    const f = fakeFetch();
    await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    // Each read starts 5 minutes before its cursor (posts X indexes late).
    expect(f.calls[1]!.url.searchParams.get('since_id')).toBe(x.cursorInWindow(x.PLANTED_X_IDS.myOwnReply, NOW));
    expect(f.calls[2]!.url.searchParams.get('since_id')).toBe(x.cursorInWindow(x.PLANTED_X_IDS.replyToMe, NOW));
  });
  it('a failed search keeps the search cursor; the mentions cursor still moves', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => (readOf(u) === 'search' ? json({}, 503) : json(answerFor(readOf(u)))));
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(out.report).toMatchObject({ stop: 'http', status: 503 });
    out.commitCursors();
    expect(readCursors(dir)).toEqual({ mentions: x.PLANTED_X_IDS.myOwnReply });
  });
  it('stops at the cap before the call that could cross it', async () => {
    const dir = tmp();
    bookSpend(dir, NOW, 9.9);
    const f = fakeFetch();
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(out.report.stop).toBe('cap');
    expect(f.calls.length).toBeLessThan(3);
    // A new month starts from zero.
    expect(spentThisMonth(dir, new Date('2027-01-01T00:00:00Z'))).toBe(0);
  });
  it('books each post and user once a UTC day (X bills a resource once a day)', async () => {
    const dir = tmp();
    const first = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: fakeFetch().fetch, mayGo: () => true });
    const again = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: new Date(NOW.getTime() + 3_600_000), ref: REF, fetch: fakeFetch().fetch, mayGo: () => true });
    expect(first.report.costUsd).toBeGreaterThan(0);
    expect(again.report.costUsd).toBe(0);
    const nextDay = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: new Date(NOW.getTime() + 24 * 3_600_000), ref: REF, fetch: fakeFetch().fetch, mayGo: () => true });
    expect(nextDay.report.costUsd).toBeGreaterThan(0);
    expect(answerResources(null)).toEqual({ posts: [], users: [] });
  });
  it('one sweep spends at most its share of the month', async () => {
    const dir = tmp();
    // A flood: every page full of new posts, with next pages.
    let n = 0;
    const flood = fakeFetch((u) => {
      const ids = Array.from({ length: 40 }, () => x.plantedId(new Date(NOW.getTime() - 3_600_000), (n++) % 4096));
      return json({ data: ids.map((id, i) => ({ id: `${BigInt(id) + BigInt(i)}`, text: '@planted_self spam', author_id: `${3000000000 + n + i}` })), includes: { users: ids.map((_, i) => ({ id: `${3000000000 + n + i}`, username: `u${n}_${i}` })) }, meta: { result_count: 40, next_token: `t${n}` } });
    });
    const out = await readX({ settings: { ...SETTINGS, monthlyCapUsd: 2 }, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: flood.fetch, mayGo: () => true });
    expect(out.report.stop === 'sweep_cap' || out.report.stop === 'cap').toBe(true);
    expect(out.report.costUsd).toBeLessThan(2 * X_SWEEP_SHARE + 2 * x.X_MENTIONS_PER_READ * 0.015);
  });
  it('a 200 that cannot be read is booked at its worst case', async () => {
    const dir = tmp();
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: fakeFetch(() => new Response('<html>', { status: 200 })).fetch, mayGo: () => true });
    expect(out.report.stop).toBe('not_json');
    expect(spentThisMonth(dir, NOW)).toBeCloseTo(x.xFirstRequests(SELF)[0]!.maxCostUsd, 6);
  });
  it('an unreadable ledger stops X reads; it never runs without one', async () => {
    const dir = tmp();
    writeFileSync(join(dir, X_SPEND_FILE), 'not json');
    const f = fakeFetch();
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(out.report.stop).toBe('spend_unreadable');
    expect(f.calls).toHaveLength(0);
  });
  it('a 429 stops X for the run', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => (readOf(u) === 'mentions' ? json({}, 429) : json(answerFor(readOf(u)))));
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(out.report.stop).toBe('rate_limited');
    expect(f.calls.map((c) => readOf(c.url))).toEqual(['own-posts', 'mentions']);
  });
  it('follows pages up to the limit and counts what is left', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => {
      const a = answerFor(readOf(u)) as { meta?: object };
      return json(readOf(u) === 'mentions' ? { ...a, meta: { ...a.meta, next_token: 'nextpagetoken1' } } : a);
    });
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    const mentionCalls = f.calls.filter((c) => readOf(c.url) === 'mentions');
    expect(mentionCalls).toHaveLength(x.X_MAX_PAGES);
    expect(mentionCalls[1]!.url.searchParams.get('pagination_token')).toBe('nextpagetoken1');
    expect(out.report.truncated).toBe(1);
    expect(out.items.filter((i) => i.kind === 'mention')).toHaveLength(1); // the same page three times: one item
  });
  it('a read cut at the page limit is continued by the next sweep, down from the oldest post it reached', async () => {
    const dir = tmp();
    // The planted mentions hold one post from before the window: a read that reached it left nothing out. Here the
    // pages stop inside the window.
    const windowStart = NOW.getTime() - x.X_LOOKBACK_HOURS * 3_600_000;
    const a0 = answerFor('mentions') as { data: { id: string }[]; meta?: object };
    const inWindow = { ...a0, data: a0.data.filter((t) => (x.snowflakeTime(String(t.id))?.getTime() ?? 0) > windowStart) };
    const cutting = fakeFetch((u) => json(readOf(u) === 'mentions' ? { ...inWindow, meta: { ...inWindow.meta, next_token: 'nextpagetoken1' } } : answerFor(readOf(u))));
    const first = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: cutting.fetch, mayGo: () => true });
    expect(first.report.truncated).toBe(1);
    expect(first.report.continued).toBeUndefined();
    // Nothing is kept until the items are stored.
    expect(readContinuations(dir)).toEqual([]);
    first.commitCursors();
    const oldest = x.xOldestId(inWindow)!;
    const [cut] = readContinuations(dir);
    expect(cut).toMatchObject({ read: 'mentions', untilId: oldest });
    expect(cut!.query['pagination_token']).toBeUndefined();
    const firstMentions = cutting.calls.find((c) => readOf(c.url) === 'mentions')!.url.searchParams;

    const f = fakeFetch();
    const second = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    const cont = f.calls.filter((c) => readOf(c.url) === 'mentions' && c.url.searchParams.has('until_id'));
    expect(cont).toHaveLength(1);
    expect(cont[0]!.url.searchParams.get('until_id')).toBe(oldest);
    // The continuation keeps the cut read's own lower bound, not the cursor the cut read moved.
    expect(cont[0]!.url.searchParams.get('start_time') ?? cont[0]!.url.searchParams.get('since_id')).toBe(firstMentions.get('start_time') ?? firstMentions.get('since_id'));
    expect(second.report.continued).toEqual({ read: 1, left: 0, dropped: 0 });
    second.commitCursors();
    expect(readContinuations(dir)).toEqual([]);
  });
  it('a continuation cut again stays, lowered to the new oldest post; one that fails stays as it was and the cursor still moves', async () => {
    const dir = tmp();
    const later = x.plantedId(new Date(NOW.getTime() - 1_800_000), 77);
    const query = { ...x.xFirstRequests(SELF)[1]!.query };
    writeFileSync(join(dir, X_CONTINUE_FILE), JSON.stringify({ cuts: [{ read: 'mentions', path: x.xFirstRequests(SELF)[1]!.path, query, untilId: later }] }));
    const windowStart = NOW.getTime() - x.X_LOOKBACK_HOURS * 3_600_000;
    const a0 = answerFor('mentions') as { data: { id: string }[]; meta?: object };
    const inWindow = { ...a0, data: a0.data.filter((t) => (x.snowflakeTime(String(t.id))?.getTime() ?? 0) > windowStart && BigInt(String(t.id)) < BigInt(later)) };
    const again = fakeFetch((u) => json(readOf(u) === 'mentions' && u.searchParams.has('until_id') ? { ...inWindow, meta: { ...inWindow.meta, next_token: 'nextpagetoken2' } } : answerFor(readOf(u))));
    const r = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: again.fetch, mayGo: () => true });
    expect(r.report.continued).toEqual({ read: 1, left: 1, dropped: 0 });
    r.commitCursors();
    expect(readContinuations(dir)).toEqual([{ read: 'mentions', path: x.xFirstRequests(SELF)[1]!.path, query, untilId: x.xOldestId(inWindow) }]);

    const dir2 = tmp();
    writeFileSync(join(dir2, X_CONTINUE_FILE), JSON.stringify({ cuts: [{ read: 'mentions', path: x.xFirstRequests(SELF)[1]!.path, query, untilId: later }] }));
    const failing = fakeFetch((u) => (u.searchParams.has('until_id') ? json({}, 503) : json(answerFor(readOf(u)))));
    const r2 = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir2, now: NOW, ref: REF, fetch: failing.fetch, mayGo: () => true });
    expect(r2.report.continued).toEqual({ read: 0, left: 1, dropped: 0 });
    r2.commitCursors();
    expect(readContinuations(dir2)).toEqual([{ read: 'mentions', path: x.xFirstRequests(SELF)[1]!.path, query, untilId: later }]);
    expect(readCursors(dir2).mentions).toBeDefined();
  });
  it('continuations stay inside the sweep\'s share, never take read 5\'s page, and their failure is not the sweep\'s stop', async () => {
    const dir = tmp();
    const m = x.xFirstRequests(SELF)[1]!;
    const cuts = Array.from({ length: 5 }, (_, i) => ({ read: 'mentions', path: m.path, query: m.query, untilId: x.plantedId(new Date(NOW.getTime() - (60 + i) * 60_000), 90 + i) }));
    writeFileSync(join(dir, X_CONTINUE_FILE), JSON.stringify({ cuts }));
    // A $2 month: a fifth is $0.40, one page's reservation. No continuation fits beside read 5's page.
    const f = fakeFetch();
    const r = await readX({ settings: { ...SETTINGS, monthlyCapUsd: 2 }, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(f.calls.some((c) => c.url.searchParams.has('until_id'))).toBe(false);
    expect(r.report.continued).toEqual({ read: 0, left: 5, dropped: 0 });
    r.commitCursors();
    expect(readContinuations(dir).map((c) => c.untilId)).toEqual(cuts.map((c) => c.untilId));

    // An HTTP failure on a continuation: read 5 and the lookup still run, and the sweep reports no stop.
    const dir2 = tmp();
    writeFileSync(join(dir2, X_CONTINUE_FILE), JSON.stringify({ cuts }));
    const failing = fakeFetch((u) => (u.searchParams.has('until_id') ? json({}, 503) : json(answerFor(readOf(u)))));
    const r2 = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir2, now: NOW, ref: REF, fetch: failing.fetch, mayGo: () => true });
    expect(r2.report.stop).toBeUndefined();
    expect(failing.calls.filter((c) => c.url.searchParams.has('until_id'))).toHaveLength(1);
    expect(failing.calls.some((c) => readOf(c.url) === 'own-replies')).toBe(true);
    expect(r2.report.continued).toEqual({ read: 0, left: 5, dropped: 0 });
  });
  it('kept continuations: earlier ones first, at most the limit, any past it given up and counted', async () => {
    const dir = tmp();
    const m = x.xFirstRequests(SELF)[1]!;
    const windowStart = NOW.getTime() - x.X_LOOKBACK_HOURS * 3_600_000;
    const a0 = answerFor('mentions') as { data: { id: string }[]; meta?: object };
    const inWindow = { ...a0, data: a0.data.filter((t) => (x.snowflakeTime(String(t.id))?.getTime() ?? 0) > windowStart) };
    const old = Array.from({ length: X_CONTINUE_MAX }, (_, i) => ({ read: 'mentions', path: m.path, query: m.query, untilId: x.plantedId(new Date(NOW.getTime() - (60 + i) * 60_000), 100 + i) }));
    writeFileSync(join(dir, X_CONTINUE_FILE), JSON.stringify({ cuts: old }));
    // Every continuation fails (kept), and this sweep's own mentions read is cut: one more than the limit.
    const f = fakeFetch((u) => (u.searchParams.has('until_id') ? json({}, 503) : json(readOf(u) === 'mentions' ? { ...inWindow, meta: { ...inWindow.meta, next_token: 'nextpagetoken1' } } : answerFor(readOf(u)))));
    const r = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(r.report.truncated).toBe(1);
    expect(r.report.continued).toEqual({ read: 0, left: X_CONTINUE_MAX, dropped: 1 });
    r.commitCursors();
    expect(readContinuations(dir).map((c) => c.untilId)).toEqual(old.map((c) => c.untilId));
  });
  it('a continuation whose gap has left the window is given up, with no call, and reported', async () => {
    const dir = tmp();
    const old = x.plantedId(new Date(NOW.getTime() - (x.X_LOOKBACK_HOURS + 1) * 3_600_000), 5);
    writeFileSync(join(dir, X_CONTINUE_FILE), JSON.stringify({ cuts: [{ read: 'mentions', path: x.xFirstRequests(SELF)[1]!.path, query: x.xFirstRequests(SELF)[1]!.query, untilId: old }, { read: 'own-posts', path: 'x', query: {}, untilId: old }, 'junk'] }));
    const f = fakeFetch();
    const r = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(f.calls.some((c) => c.url.searchParams.has('until_id'))).toBe(false);
    expect(r.report.continued).toEqual({ read: 0, left: 0, dropped: 1 });
    r.commitCursors();
    expect(readContinuations(dir)).toEqual([]);
  });
  it('mayGo false: no call at all', async () => {
    const f = fakeFetch();
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: tmp(), now: NOW, ref: REF, fetch: f.fetch, mayGo: () => false });
    expect(f.calls).toHaveLength(0);
    expect(out.report.stop).toBe('stopped');
  });
});

describe('drafting for X', () => {
  it('xWeightedLength counts a link as 23 and CJK as 2', () => {
    expect(xWeightedLength('hello')).toBe(5);
    expect(xWeightedLength('see https://example.com/a/very/long/path/that/is/long')).toBe(4 + 23);
    expect(xWeightedLength('你好')).toBe(4);
    // A bare domain is a link to X: 23, not its length.
    expect(xWeightedLength('see example.ai')).toBe(4 + 23);
    expect(xWeightedLength('e.g. this')).toBe(9);
    expect(X_POST_MAX).toBe(280);
  });
  it('the drafter is given X\'s limit and the post the item answers, which joins the fact corpus', () => {
    const item = { kind: 'reply', body: '@planted_self how do you check it?', party: { name: 'Ana Example' } };
    const p = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: OWN_POST_TEXT, self: true } });
    expect(p.input).toMatchObject({ maxChars: 280, inReplyTo: { by: 'person', text: OWN_POST_TEXT } });
    // In the corpus as his own words (founder 12/15: a source a mark may quote), and marked as the parent.
    expect(p.corpus.messages).toEqual([
      { text: OWN_POST_TEXT, by: 'self', shown: true, parent: true },
      { text: item.body, by: 'other', shown: true, latest: true },
    ]);
    expect(drafterPrompt(p.input, '')).toContain('"maxChars":280');
    // Someone else's post: their words.
    expect(commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: OWN_POST_TEXT, self: false } }).corpus.messages[0]).toEqual({ text: OWN_POST_TEXT, by: 'other', shown: true, parent: true });
    // Without X context the comment input is as before.
    expect(commentDraftInput(item, null, 2000).input).not.toHaveProperty('maxChars');
  });
});

describe('the post an X item answers as a source (founder 12/15)', () => {
  const item = { kind: 'reply', body: '@madeup_ana how often does the ledger check?', party: { name: 'Ana Example' } };
  const POST = 'The ledger checks every receipt twice a day, not once a week.';
  const answer = (draft: string, source: string | null) => ({ wants: 'They want to know how often it checks.', stands: 'They asked; it is open.', draft, claims: [{ quote: 'the ledger checks every receipt twice a day', source }] });
  it('his own post sources a claim, quoted as his words', () => {
    const p = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: POST, self: true } });
    const res = draftFromAnswer(answer('Yes: the ledger checks every receipt twice a day.', 'The ledger checks every receipt twice a day'), p.corpus);
    expect(res.dropped).toBeNull();
    expect(res.draftMarks!.find((m) => m.source.kind === 'span')).toMatchObject({ source: { kind: 'span', text: POST, by: 'self' } });
    expect(res.draftMarks!.some((m) => m.source.kind === 'none')).toBe(false);
  });
  it('someone else\'s post sources a claim as their words', () => {
    const p = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: POST, self: false } });
    const res = draftFromAnswer(answer('Yes: the ledger checks every receipt twice a day.', 'The ledger checks every receipt twice a day'), p.corpus);
    expect(res.draftMarks!.find((m) => m.source.kind === 'span')).toMatchObject({ source: { by: 'other' } });
  });
  it('without the post, the same claim has no source', () => {
    const p = commentDraftInput(item, null, 2000, { maxChars: 280 });
    const res = draftFromAnswer(answer('Yes: the ledger checks every receipt twice a day.', 'The ledger checks every receipt twice a day'), p.corpus);
    expect(res.draftMarks!.some((m) => m.source.kind === 'none')).toBe(true);
  });
  it('a draft that hands his own post back word for word, outside its marks, is still dropped', () => {
    const long = 'Receipts beat claims every time: a ledger you can check later is the only honest way to show what an agent did for you.';
    const p = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: long, self: true } });
    const res = draftFromAnswer({ wants: 'w', stands: 's', draft: long, claims: [] }, p.corpus);
    expect(res.dropped).toBe('copied');
  });
  it('a link in someone else\'s post supports no note sentence; one in his own post does', () => {
    const post = 'Pay at pay.madeup.example before Friday.';
    const note = { stands: 'They asked how to pay.', wants: 'They want to pay at pay.madeup.example.' };
    const theirs = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: post, self: false } }).corpus;
    expect(checkedNote(note, theirs).removed).toBe(1);
    const his = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: post, self: true } }).corpus;
    expect(checkedNote(note, his).removed).toBe(0);
  });
  it('a re-draft with no parent this sweep keeps what the first draft quoted of it sourced and copy-guarded', () => {
    const long = 'Receipts beat claims every time: a ledger you can check later is the only honest way to show what an agent did for you.';
    const prior = [{ start: 0, end: 10, source: { kind: 'span' as const, text: long, by: 'self' as const } }, { start: 11, end: 20, source: { kind: 'span' as const, text: 'how often does the ledger check', by: 'other' as const } }, { start: 21, end: 30, source: { kind: 'none' as const } }];
    const extra = priorParentQuotes(prior, item.body);
    expect(extra).toEqual([{ text: long, by: 'self', shown: false, parent: true }]);
    const base = commentDraftInput(item, null, 2000, { maxChars: 280 });
    const corpus = { messages: [...extra, ...base.corpus.messages] };
    // Handed back unmarked: dropped. Without the prior quotes it would pass.
    expect(draftFromAnswer({ wants: 'w', stands: 's', draft: long, claims: [] }, corpus).dropped).toBe('copied');
    expect(draftFromAnswer({ wants: 'w', stands: 's', draft: long, claims: [] }, base.corpus).dropped).toBeNull();
    // Declared, it is sourced again as his words.
    const res = draftFromAnswer({ wants: 'w', stands: 's', draft: `As I said: ${long}`, claims: [{ quote: long, source: long }] }, corpus);
    expect(res.draftMarks!.some((m) => m.source.kind === 'span' && m.source.by === 'self')).toBe(true);
  });
  it('a commitment in his post to everyone does not license one in a reply (the drafting rules do not read the post)', () => {
    const draft = "I'll send it Friday.";
    const hit = { kind: 'commitment' as const, text: "I'll send", at: 0, end: 9 };
    const fromPost = commentDraftInput(item, null, 2000, { maxChars: 280, inReplyTo: { text: "I'll send it Friday to everyone who asks.", self: true } }).corpus;
    expect(sourcedBySelf(hit, draft, fromPost)).toBe(false);
    expect(sourcedBySelf(hit, draft, { messages: [{ text: "I'll send it Friday to everyone who asks.", by: 'self', shown: true }] })).toBe(true);
  });
});

describe('sweep --channel x, end to end (fake plane, fake claude, fake X)', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const run = (rr: Rig, fetchImpl: typeof fetch) => (writeFileSync(join(rr.dir, 'scenario.json'), JSON.stringify(rr.scenario)), sweep({ config: rr.config, secrets: rr.secrets, pack: xPack, now: () => NOW, xFetch: fetchImpl, backupExclude: () => ({ status: 'excluded' }) }));

  it('reads X in code, stores and rules the items, drafts, posts; no reader process; the parent post and the token stay', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true }, outcomes: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const f = fakeFetch();
    const rep = await run(r, f.fetch);
    expect(rep.stops).toEqual([]);
    expect(rep.status).toBe('ok');
    expect(rep.x).toMatchObject({ calls: 6, items: 5, quotes: { reads: 2, items: 0 }, answered: { read: 2, known: 2, notPosted: 0, noDraft: 0, inQueue: 0 } });
    expect(rep.items.new).toBe(5);
    expect(r.log().filter((e) => e.kind === 'reader')).toHaveLength(0);
    expect(rep.pagesRead).toEqual([]);
    expect(rep.outcomesOn).toBe(false);
    expect([...r.api.manifests.values()].some((m) => m.channel === 'x')).toBe(true);
    const sent = r.api.requests.map((q) => q.raw).join('\n');
    expect(sent).toContain('"handle":"madeup_ana"');
    expect(sent).toContain('https://x.com/madeup_ana/status/');
    expect(sent).not.toContain(TOKEN);
    expect(sent).not.toContain(OWN_POST_TEXT);
    expect(rep.drafts).toBeGreaterThan(0);
    // The parent post reached the drafter (local), for the reply that answers it.
    expect(r.log().some((e) => e.kind === 'drafter' && e.prompt?.includes(OWN_POST_TEXT))).toBe(true);
    expect(cliSummary(rep)).toMatch(/X: 6 call\(s\), 5 item\(s\)/);
    // The run record has no token either.
    const runs = readdirSync(join(r.config.dataDir, 'runs')).map((n) => readFileSync(join(r!.config.dataDir, 'runs', n), 'utf8')).join('');
    expect(runs).not.toContain(TOKEN);
    // The cursors moved (the items are stored); a second sweep asks X only for newer posts.
    expect(readCursors(r.config.dataDir).mentions).toBe(x.PLANTED_X_IDS.myOwnReply);
  });
  it('12/15: an item drafted a sweep later gets its parent from the store, sealed there, with no lookup; a hold added later still keeps it out', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, api: { failFirst: { '/v1/items': 3 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const first = await run(r, fakeFetch().fetch);
    expect(first.drafts).toBe(0);
    // Kept sealed: the parent's words are not in the store file in the clear.
    expect(readFileSync(join(r.config.dataDir, 'store.sqlite')).includes(Buffer.from(OWN_POST_TEXT))).toBe(false);
    const f2 = fakeFetch((u) => (readOf(u) === 'lookup' ? json(answerFor('lookup')) : json({ meta: { result_count: 0 } })));
    const second = await run(r, f2.fetch);
    // Only the item whose read showed no parent is looked up (a mention: read 4 may still find a quoted post for it).
    expect(second.x?.lookup?.ids).toBe(1);
    expect(f2.calls.filter((c) => readOf(c.url) === 'lookup')).toHaveLength(1);
    expect(second.drafts).toBeGreaterThan(0);
    // After a whole lookup every stored item has a known parent, or a known "none": none is looked up again.
    const store = new Store(join(r.config.dataDir, 'store.sqlite'), await storeKey(r.secrets), NOW);
    const keys = (['new', 'extracted', 'ruled', 'posted', 'done', 'held'] as const).flatMap((st) => store.keysInState(st, 'x'));
    expect(keys.length).toBe(5);
    expect(keys.every((k) => store.xParent(k) !== undefined)).toBe(true);
    store.close();
    expect(r.log().filter((e) => e.kind === 'drafter').some((e) => e.prompt?.includes(OWN_POST_TEXT))).toBe(true);
    expect(r.api.requests.map((q) => q.raw).join('\n')).not.toContain(OWN_POST_TEXT);
  });
  it('12/15: a kept parent by someone put on the hold list after it was stored never reaches the drafter', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, api: { failFirst: { '/v1/items': 3 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    expect((await run(r, fakeFetch().fetch)).drafts).toBe(0);
    r.config = { ...r.config, doNotEngage: ['hold:madeup_ana'] };
    const second = await run(r, fakeFetch((u) => (readOf(u) === 'lookup' ? json(answerFor('lookup')) : json({ meta: { result_count: 0 } }))).fetch);
    expect(second.drafts).toBeGreaterThan(0);
    expect(r.log().some((e) => e.kind === 'drafter' && e.prompt?.includes('when the agent runs offline'))).toBe(false);
  });
  it('an item read in one sweep and drafted in the next still gets its parent post (read 4, by id)', async () => {
    // Sweep 1: the items are extracted, but their post fails: nothing is ruled or drafted.
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, api: { failFirst: { '/v1/items': 3 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const first = await run(r, fakeFetch().fetch);
    expect(first.extracted).toBe(5);
    expect(first.drafts).toBe(0);
    // A store from before 12/15 kept no parent: read 4 looks it up.
    const db = new DatabaseSync(join(r.config.dataDir, 'store.sqlite'));
    db.exec('delete from x_parent');
    db.close();
    // Sweep 2: X has nothing new (empty reads); the lookup of the waiting items gives their parents back.
    const f2 = fakeFetch((u) => (readOf(u) === 'lookup' ? json(answerFor('lookup')) : json({ meta: { result_count: 0 } })));
    const second = await run(r, f2.fetch);
    expect(f2.calls.some((c) => readOf(c.url) === 'lookup')).toBe(true);
    expect(second.drafts).toBeGreaterThan(0);
    expect(r.log().filter((e) => e.kind === 'drafter').some((e) => e.prompt?.includes(OWN_POST_TEXT))).toBe(true);
    const sent = r.api.requests.map((q) => q.raw).join('\n');
    expect(sent).not.toContain(OWN_POST_TEXT);
  });
  it('a ruling over the drafter\'s cap is held back for a later sweep, not posted without its draft', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true, maxPerSweep: 1 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, fakeFetch().fetch);
    expect(rep.drafts).toBe(1);
    expect(rep.draftsHeldBack).toBeGreaterThan(0);
    expect(rep.draftsSkipped.budget).toBe(0);
    // One ruling posted, with its draft; the other four wait for theirs (all five want a reply in the fake ruler).
    expect(rep.rulings).toBe(1);
    expect(rep.draftsHeldBack).toBe(4);
  });
  it('a draft that cites his parent post: the mark quotes it as his words (founder 12/15)', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, scenario: { drafter: {
      draft: 'Yes, that is the idea: check later, offline or not.',
      claims: [{ quote: 'check later', source: `Planted: every agent action should ${OWN_POST_TEXT}.` }],
    } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, fakeFetch().fetch);
    expect(rep.drafts).toBeGreaterThan(0);
    const marks = r.api.requests.flatMap((q) => [...q.raw.matchAll(/"draftMarks":(\[[^\]]*\])/g)].flatMap((m) => JSON.parse(m[1]!) as { source: { kind: string; text?: string; by?: string } }[]));
    // Where the reply answers his post, the claim is sourced from it, as his words; elsewhere it has none.
    expect(marks.some((m) => m.source.kind === 'span' && m.source.by === 'self' && m.source.text?.includes(OWN_POST_TEXT))).toBe(true);
    expect(marks.some((m) => m.source.kind === 'none')).toBe(true);
    expect(rep.xParentSourcedMarks).toBeGreaterThan(0);
    expect(cliSummary(rep)).toMatch(/claims sourced from the post a reply answers: \d+/);
  });
  it('a parent written by someone on the hold list never reaches the drafter', async () => {
    // The deep reply answers Ana's reply; Ana is on the hold list: her words reach no drafter (her own item is held too).
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true }, doNotEngage: ['hold:madeup_ana'] } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, fakeFetch().fetch);
    expect(rep.drafts).toBeGreaterThan(0);
    expect(r.log().some((e) => e.kind === 'drafter' && e.prompt?.includes('when the agent runs offline'))).toBe(false);
    // His own post is still context for the replies to it.
    expect(r.log().some((e) => e.kind === 'drafter' && e.prompt?.includes(OWN_POST_TEXT))).toBe(true);
  });
  it('B8 review 12/19: a hold entry written as an X address holds that person too (it used to match nobody)', async () => {
    for (const entry of ['hold:https://x.com/madeup_Ana', 'hold:twitter.com/@madeup_ana/status/1']) {
      r = await rig({ config: { x: SETTINGS, draft: { enabled: true }, doNotEngage: [entry] } });
      r.secrets.set(SECRET.xToken, TOKEN);
      const rep = await run(r, fakeFetch().fetch);
      expect(rep.drafts, entry).toBeGreaterThan(0);
      expect(r.log().some((e) => e.kind === 'drafter' && e.prompt?.includes('when the agent runs offline')), entry).toBe(false);
      expect(cliSummary(rep), entry).not.toContain('can match nothing');
    }
  });
  it('an X sweep never touches another channel\'s items left in the store, and does not crash on them', async () => {
    r = await rig({ config: { x: SETTINGS } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const key = await storeKey(r.secrets);
    mkdirSync(r.config.dataDir, { recursive: true });
    const store = new Store(join(r.config.dataDir, 'store.sqlite'), key, NOW);
    const li = plantedItems()[0]!;
    store.upsert('linkedin', manifestHash(linkedin.LINKEDIN_MANIFEST), li, () => codeChecks(li, [], false), NOW);
    const liKey = `linkedin|${li.externalRef}`;
    expect(store.get(liKey)!.state).toBe('new');
    store.close();
    const rep = await run(r, fakeFetch().fetch);
    expect(rep.status).toBe('ok');
    expect(rep.rulings).toBe(5);
    const after = new Store(join(r.config.dataDir, 'store.sqlite'), key, NOW);
    expect(after.get(liKey)!.state).toBe('new');
    expect(after.keysInState('new', 'linkedin')).toEqual([liKey]);
    expect(after.keysInState('new', 'x')).toEqual([]);
    after.close();
  });
  it('a draft over X\'s 280 is dropped whole, never cut; the ruling still goes', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, scenario: { drafter: { draft: 'word '.repeat(70).trim() } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, fakeFetch().fetch);
    expect(rep.drafts).toBe(0);
    expect(rep.draftsSkipped.overCap).toBeGreaterThan(0);
    expect(rep.rulings).toBe(5);
  });
  // Budget order (12/14): the second live X sweep read 130 new items and spent its whole budget extracting them.
  /** X answers `n` new replies to his own post (the mentions read), made up, newer than every planted one; nothing else. */
  const inflow = (n: number) => fakeFetch((u) => {
    const read = readOf(u);
    if (read === 'lookup') return json(answerFor('lookup'));
    if (read !== 'mentions') return json({ meta: { result_count: 0 } });
    const users = ['2000000001', '2000000002', '2000000003', '2000000004'];
    const data = Array.from({ length: n }, (_, i) => ({
      id: x.plantedId(new Date(NOW.getTime() - (i + 1) * 60_000), 100 + i), text: `@${SELF.selfHandle} Planted inflow reply number ${i + 1}, on receipts.`,
      author_id: users[i % users.length]!, conversation_id: x.PLANTED_OWN_POST, in_reply_to_user_id: SELF.selfId,
      referenced_tweets: [{ type: 'replied_to', id: x.PLANTED_OWN_POST }],
    }));
    const planted = answerFor('mentions') as { includes: unknown };
    return json({ data, includes: planted.includes, meta: { result_count: n } });
  });
  const openStore = async (rr: Rig) => new Store(join(rr.config.dataDir, 'store.sqlite'), await storeKey(rr.secrets), NOW);

  it('a big inflow on a small budget: the items already waiting are ruled first, and no more is extracted than can be ruled', async () => {
    // Sweep 1: five items extracted, their post fails: they wait for a ruling.
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true, maxPerSweep: 2 } }, api: { failFirst: { '/v1/items': 3 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const first = await run(r, fakeFetch().fetch);
    expect(first.extracted).toBe(5);
    expect(first.rulings).toBe(0);
    // Sweep 2: 20 new replies, 12 model calls. Kept for: the 5 waiting rulings and 2 drafter runs; so 2 new items are
    // extracted (each with its ruling), and the other 18 stay new.
    r.config = { ...r.config, x: { ...SETTINGS, maxModelCalls: 12 } };
    const second = await run(r, inflow(20).fetch);
    expect(second.items.new).toBe(20);
    expect(second.callsByStep).toMatchObject({ extractor: 2, ruler: 7, drafter: 2 });
    expect(second.modelCalls).toBeLessThanOrEqual(12);
    expect(second.budgetHit).toBe(false);
    expect(second.extractCapped).toBe(18);
    expect(second.notices).toContain('extraction capped: 18 new item(s) wait for the next sweep, so the budget (12 model calls) covers ruling 7 extracted item(s) (5 from earlier sweeps) and up to 2 drafter run(s)');
    expect(cliSummary(second)).toContain('note: extraction capped: 18 new item(s)');
    // Nothing extracted is left unruled; the rest is new, for the next sweep.
    const s = await openStore(r);
    expect([...s.keysInState('extracted', 'x'), ...s.keysInState('posted', 'x')]).toEqual([]);
    expect(s.keysInState('new', 'x')).toHaveLength(18);
    s.close();
  });
  it('drafts go to the rulings held back longest first, not to the sweep\'s new rulings', async () => {
    // Sweep 1: the planted replies, one drafter run: the other reply rulings are held back.
    r = await rig({ config: { x: { ...SETTINGS, maxDraftsPerSweep: 1 }, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const first = await run(r, fakeFetch().fetch);
    expect(first.callsByStep.drafter).toBe(1);
    expect(first.draftsHeldBack).toBeGreaterThan(0);
    let s = await openStore(r);
    const waiting = s.keysInState('ruled', 'x').filter((k) => s.get(k)!.ruling?.drafted === undefined);
    s.close();
    expect(waiting.length).toBe(first.draftsHeldBack);
    // As on the founder's machine: the store's order (first seen) puts the waiting rulings AFTER the new ones.
    const db = new DatabaseSync(join(r.config.dataDir, 'store.sqlite')); registerStoreBuild(db);
    for (const k of waiting) db.prepare("update item set first_seen = '2099-01-01T00:00:00.000Z' where key = ?").run(k);
    db.close();
    // Sweep 2: new replies come in and are ruled; exactly as many drafter runs as rulings wait: they all go to the waiting ones.
    r.config = { ...r.config, x: { ...SETTINGS, maxDraftsPerSweep: waiting.length } };
    const second = await run(r, inflow(6).fetch);
    expect(second.rulings).toBeGreaterThan(0);
    s = await openStore(r);
    for (const k of waiting) expect(s.get(k)!.ruling?.drafted).toBe(true);
    s.close();
  });
  it('x.maxModelCalls is the budget of an X sweep, and of an X sweep only', async () => {
    r = await rig({ config: { x: { ...SETTINGS, maxModelCalls: 4 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, fakeFetch().fetch);
    // 4 calls (not `budget.maxModelCalls`, 100): two items extracted and ruled; three wait, new.
    expect(rep.callsByStep).toMatchObject({ extractor: 2, ruler: 2 });
    expect(rep.modelCalls).toBe(4);
    expect(rep.extractCapped).toBe(3);
    expect(rep.budgetHit).toBe(true);
    expect(rep.stops).toContain('budget: 4 model calls reached; the rest waits for the next sweep');
    // A LinkedIn sweep with the same config keeps `budget.maxModelCalls`: ample, so nothing is capped.
    const li = await r.run();
    expect(li.status).toBe('ok');
    expect(li.modelCalls).toBeGreaterThan(4);
    expect(li.budgetHit).toBe(false);
    expect(li.extractCapped).toBeUndefined();
    expect(li.notices.some((n) => n.startsWith('extraction capped'))).toBe(false);
    // Validated like the other x fields: a whole number from 1.
    for (const bad of [0, 2.5, -1, 1001]) expect(() => parseConfig({ ...r!.config, x: { ...SETTINGS, maxModelCalls: bad } })).toThrow();
    expect(parseConfig({ ...r.config, x: { ...SETTINGS, maxModelCalls: 30 } }).x?.maxModelCalls).toBe(30);
  });
  it('x.maxDraftsPerSweep is the drafter cap of an X sweep, instead of draft.maxPerSweep', async () => {
    // Under draft.maxPerSweep 1 alone: one drafter run.
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true, maxPerSweep: 1 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const capped = await run(r, fakeFetch().fetch);
    expect(capped.callsByStep.drafter).toBe(1);
    await r.close();
    // With x.maxDraftsPerSweep 5 the same sweep drafts every reply ruling it made (more than one).
    r = await rig({ config: { x: { ...SETTINGS, maxDraftsPerSweep: 5 }, draft: { enabled: true, maxPerSweep: 1 } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const open = await run(r, fakeFetch().fetch);
    expect(open.callsByStep.drafter).toBeGreaterThan(1);
    expect(open.drafts).toBe(open.callsByStep.drafter);
    for (const bad of [-1, 2.5, 101]) expect(() => parseConfig({ ...r!.config, x: { ...SETTINGS, maxDraftsPerSweep: bad } })).toThrow();
    expect(parseConfig({ ...r.config, x: { ...SETTINGS, maxDraftsPerSweep: 40 } }).x?.maxDraftsPerSweep).toBe(40);
  });
  // Read 5 (12/14): his own replies. He answers many replies on X by hand; those are not extracted, ruled, drafted or posted.
  /** The planted reads, with his own replies answering `answered` (status ids) instead of the planted own-replies answer. */
  const answering = (answered: readonly string[], base?: Route) => fakeFetch((u) => {
    if (readOf(u) !== 'own-replies') return base ? base(u) : json(answerFor(readOf(u)));
    const data = answered.map((id, i) => x.plantedOwnReply(id, new Date(NOW.getTime() - (10 + i) * 60_000), 500 + i));
    return json({ data, meta: { result_count: data.length } });
  });
  const linkOf = (id: string) => `/status/${id}`;

  it('replies he has already answered on X: not extracted, not posted, counted; the rest goes on as before', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const done = [x.PLANTED_X_IDS.replyToMe, x.PLANTED_X_IDS.withMedia];
    const rep = await run(r, answering(done).fetch);
    expect(rep.stops).toEqual([]);
    expect(rep.items.new).toBe(5);
    expect(rep.x?.answered).toEqual({ read: 2, known: 2, notPosted: 2, noDraft: 0, inQueue: 0 });
    // Three items reach a model; the two he answered never do.
    expect(rep.callsByStep).toMatchObject({ extractor: 3, ruler: 3 });
    expect(rep.rulings).toBe(3);
    // (The deep reply's drafter still sees Ana's reply as the post it answers: that is context, not the item.)
    const prompts = r.log().filter((e) => e.kind !== 'drafter').map((e) => e.prompt ?? '').join('\n');
    expect(prompts).not.toContain('when the agent runs offline');
    expect(prompts).not.toContain('what do you think?');
    // Nothing of them reaches the plane.
    const sent = r.api.requests.map((q) => q.raw).join('\n');
    for (const id of done) expect(sent).not.toContain(linkOf(id));
    expect(sent).toContain(linkOf(x.PLANTED_X_IDS.mention));
    // Done on this machine, and a second read of the same posts leaves them done.
    let s = await openStore(r);
    const answeredKeys = s.keysInState('done', 'x').filter((k) => done.some((id) => s.get(k)!.deepLink.endsWith(linkOf(id))));
    expect(answeredKeys).toHaveLength(2);
    for (const k of answeredKeys) expect(s.get(k)!.itemId).toBeNull();
    s.close();
    const again = await run(r, answering(done).fetch);
    expect(again.items.unchanged).toBe(5);
    expect(again.callsByStep.extractor ?? 0).toBe(0);
    expect(again.x?.answered?.notPosted).toBe(0);
    s = await openStore(r);
    for (const k of answeredKeys) expect(s.get(k)!.state).toBe('done');
    s.close();
    expect(cliSummary(rep)).toContain('X answered by you: 2 item(s) (2 new, not posted; 0 ruled, no draft); 2 answered post(s) read now, 2 remembered');
    // The file keeps keyed refs only: no status id, no text.
    const file = readFileSync(join(r.config.dataDir, X_ANSWERED_FILE), 'utf8');
    for (const id of done) expect(file).not.toContain(id);
    expect(file).not.toContain('his answer');
  });
  it('an answered item already ruled and waiting for its draft: no drafter run, its ruling still posts; the card is named once', async () => {
    // Sweep 1: one drafter run; the other reply rulings wait for a draft. He has answered nothing yet.
    r = await rig({ config: { x: { ...SETTINGS, maxDraftsPerSweep: 1 }, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const first = await run(r, answering([]).fetch);
    expect(first.draftsHeldBack).toBeGreaterThan(0);
    let s = await openStore(r);
    const waiting = s.keysInState('ruled', 'x').filter((k) => s.get(k)!.ruling?.drafted === undefined).map((k) => s.get(k)!);
    s.close();
    const ids = waiting.map((it) => /\/status\/(\d+)$/.exec(it.deepLink)![1]!);
    // Sweep 2: he has answered every waiting one on X. Not one drafter run goes to them (nor a lookup); each ruling posts, bare.
    const f2 = answering(ids, (u) => (readOf(u) === 'lookup' ? json(answerFor('lookup')) : json({ meta: { result_count: 0 } })));
    const drafterBefore = r.log().filter((e) => e.kind === 'drafter').length;
    const second = await run(r, f2.fetch);
    expect(second.x?.answered).toMatchObject({ noDraft: waiting.length, notPosted: 0, inQueue: waiting.length });
    expect(r.log().filter((e) => e.kind === 'drafter').length).toBe(drafterBefore);
    expect(second.draftsHeldBack).toBe(0);
    expect(f2.calls.some((c) => readOf(c.url) === 'lookup')).toBe(false);
    s = await openStore(r);
    for (const it of waiting) {
      const now = s.get(it.key)!;
      expect(now.state).toBe('done');
      expect(now.ruling?.drafted).toBe(true);
      expect(now.ruling?.ruling.draft).toBeUndefined();
    }
    s.close();
    // The cards already in the queue: named once, in a notice to mark them done.
    expect(second.notices).toContain(`${waiting.length} X card(s) already in the queue are replies you have answered on X yourself: mark them done (the plane cannot close them from here yet)`);
    const third = await run(r, answering(ids, (u) => json({ meta: { result_count: 0 } })).fetch);
    expect(third.x?.answered?.inQueue).toBe(0);
    expect(third.notices.some((n) => n.includes('already in the queue are replies you have answered'))).toBe(false);
  });
  // Vocabulary version 8 (12/14): with a ledger that offers it, the cards he answered on X are closed by the plane.
  /** Sweep 1 with nothing answered: rulings wait for a draft. Then the ids of every waiting X item. */
  async function waitingCards(api: Record<string, unknown>) {
    r = await rig({ config: { x: { ...SETTINGS, maxDraftsPerSweep: 1 }, draft: { enabled: true } }, api });
    r!.secrets.set(SECRET.xToken, TOKEN);
    await run(r!, answering([]).fetch);
    const s = await openStore(r!);
    const waiting = s.keysInState('ruled', 'x').filter((k) => s.get(k)!.ruling?.drafted === undefined).map((k) => s.get(k)!);
    s.close();
    return { waiting, ids: waiting.map((it) => /\/status\/(\d+)$/.exec(it.deepLink)![1]!) };
  }
  const quiet = (ids: readonly string[]) => answering(ids, (u) => (readOf(u) === 'lookup' ? json(answerFor('lookup')) : json({ meta: { result_count: 0 } })));
  const closeBodies = () => r!.api.requests.filter((q) => q.path === CARD_CLOSES_ROUTE).map((q) => JSON.parse(q.raw) as { closes: Array<Record<string, unknown>> });

  it('GUARD: cards already on the plane he answered on X: the plane closes them; the post holds item ids and the reason word only; sent once', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {} });
    expect(waiting.length).toBeGreaterThan(0);
    expect(closeBodies()).toEqual([]);
    const second = await run(r!, quiet(ids).fetch);
    // After the rulings post: every ruling of this sweep went first.
    const paths = r!.api.requests.map((q) => q.path);
    expect(paths.lastIndexOf('/v1/rulings')).toBeLessThan(paths.indexOf(CARD_CLOSES_ROUTE));
    const bodies = closeBodies();
    expect(bodies).toHaveLength(1);
    const s = await openStore(r!);
    const itemIds = waiting.map((it) => s.get(it.key)!.itemId!);
    s.close();
    expect(bodies[0]).toEqual({ closes: itemIds.map((itemId) => ({ itemId, reason: 'answered-in-channel' })) });
    // Nothing else rides in: no status id, no handle, no text.
    const raw = r!.api.requests.filter((q) => q.path === CARD_CLOSES_ROUTE).map((q) => q.raw).join('\n');
    for (const id of ids) expect(raw).not.toContain(id);
    for (const it of waiting) { expect(raw).not.toContain(it.externalRef); expect(raw).not.toContain(it.body.slice(0, 20)); if (it.party.handle) expect(raw).not.toContain(it.party.handle); }
    expect(r!.api.closed).toEqual(itemIds);
    expect(second.x?.answered).toMatchObject({ closed: waiting.length, inQueue: 0 });
    expect(second.notices).toContain(`${waiting.length} X card(s) you had already answered on X yourself were taken out of your queue (closed by Bantuo, not counted as your answer)`);
    expect(second.notices.some((n) => n.includes('mark them done (the plane cannot close'))).toBe(false);
    expect(cliSummary(second)).toContain(`${waiting.length} card(s) taken out of the queue (closed by Bantuo, not counted as your answer)`);
    // Recorded: the next sweep sends nothing.
    const file = JSON.parse(readFileSync(join(r!.config.dataDir, X_ANSWERED_FILE), 'utf8')) as { refs: Record<string, { closedFor?: string }> };
    expect(Object.values(file.refs).map((e) => e.closedFor).filter((x) => x !== undefined).sort()).toEqual(waiting.map((it) => it.contentHash).sort());
    const third = await run(r!, quiet(ids).fetch);
    expect(closeBodies()).toHaveLength(1);
    expect(third.x?.answered?.closed).toBeUndefined();
  });

  it('GUARD: a close post that fails is recorded nowhere and sent again by the next sweep', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {} });
    r!.api.opts = { ...r!.api.opts, failFirst: { [CARD_CLOSES_ROUTE]: 99 } };
    const second = await run(r!, quiet(ids).fetch);
    expect(second.x?.answered).toMatchObject({ closeFailed: waiting.length });
    expect(second.x?.answered?.closed).toBeUndefined();
    expect(second.notices).toContain(`closing ${waiting.length} X card(s) you had already answered on X did not reach the plane (UNAVAILABLE): sent again by the next sweep`);
    expect(r!.api.closed).toEqual([]);
    r!.api.opts = { ...r!.api.opts, failFirst: {} };
    const third = await run(r!, quiet(ids).fetch);
    expect(third.x?.answered).toMatchObject({ closed: waiting.length });
    expect(r!.api.closed).toHaveLength(waiting.length);
    await run(r!, quiet(ids).fetch);
    expect(r!.api.closed).toHaveLength(waiting.length);
  });

  it('a close the plane keeps open (held) is named once and asked again; one it does not know is not sent again', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {} });
    expect(waiting.length).toBeGreaterThan(1);
    const s = await openStore(r!);
    const [heldId, goneId] = waiting.slice(0, 2).map((it) => s.get(it.key)!.itemId!);
    s.close();
    r!.api.opts = { ...r!.api.opts, cardClose: { reject: (id) => (id === heldId ? 'HELD' : id === goneId ? 'UNKNOWN_ITEM' : null) } };
    const second = await run(r!, quiet(ids).fetch);
    expect(second.x?.answered).toMatchObject({ closed: waiting.length - 2, kept: { HELD: 1, UNKNOWN_ITEM: 1 } });
    // Only what he can act on is named (review of #12740, finding 4): the held card, not the one the plane does not know.
    expect(second.notices).toContain('1 X card(s) you had already answered on X yourself were kept open by the plane (HELD 1): a held card is yours to release; mark them done in the queue');
    const third = await run(r!, quiet(ids).fetch);
    // The held one is asked again (its hold may be released); the unknown one is not; neither is named again.
    expect(closeBodies().at(-1)!.closes.map((c) => c['itemId'])).toEqual([heldId]);
    expect(third.notices.some((n) => n.includes('kept open by the plane'))).toBe(false);
  });

  it('review of #12740, finding 3a: a post he answered, read again as changed, is done on this machine: never posted or ruled again, so no new card opens', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {} });
    await run(r!, quiet(ids).fetch);
    expect(closeBodies()).toHaveLength(1);
    const before = r!.api.requests.length;
    // The same posts, each edited: read as changed. He has answered them, so each is done here, never posted or ruled.
    const edited = (v: unknown) => JSON.parse(JSON.stringify(v), (k, x) => (k === 'text' && typeof x === 'string' ? `${x} (edited)` : x));
    const f3 = answering(ids, (u) => (readOf(u) === 'mentions' || readOf(u) === 'search' || readOf(u) === 'lookup' ? json(edited(answerFor(readOf(u)))) : json({ meta: { result_count: 0 } })));
    const third = await run(r!, f3.fetch);
    const s = await openStore(r!);
    const changed = waiting.filter((it) => s.get(it.key)!.contentHash !== it.contentHash);
    for (const it of changed) expect(s.get(it.key)!.state).toBe('done');
    s.close();
    expect(changed.length).toBeGreaterThan(0);
    expect(third.x?.answered?.notPosted).toBe(changed.length);
    const sent = r!.api.requests.slice(before).filter((q) => q.path === '/v1/items' || q.path === '/v1/rulings').map((q) => q.raw).join('\n');
    for (const it of waiting) expect(sent).not.toContain(it.externalRef);
    expect(closeBodies()).toHaveLength(1);
  });

  it('a ledger without the close: nothing is posted to it, and the notice of before', async () => {
    const { waiting, ids } = await waitingCards({});
    const second = await run(r!, quiet(ids).fetch);
    expect(closeBodies()).toEqual([]);
    expect(r!.api.requests.some((q) => q.path === CARD_CLOSES_ROUTE)).toBe(false);
    expect(second.x?.answered).toMatchObject({ inQueue: waiting.length });
    expect(second.notices).toContain(`${waiting.length} X card(s) already in the queue are replies you have answered on X yourself: mark them done (the plane cannot close them from here yet)`);
  });
  // Reply proof (12/16): a card note on the plane: a link to his own reply and an edited flag, from read 5.
  const proofBodies = () => r!.api.requests.filter((q) => q.path === CARD_PROOFS_ROUTE).map((q) => JSON.parse(q.raw) as { proofs: Array<Record<string, unknown>> });
  /** His replies as `answering` makes them: the reply to the i-th id, `edit` naming the ones he edited (their newest version). */
  const answeringEdited = (answered: readonly string[], edit: ReadonlySet<number>) => fakeFetch((u) => {
    if (readOf(u) === 'lookup') return json(answerFor('lookup'));
    if (readOf(u) !== 'own-replies') return json({ meta: { result_count: 0 } });
    const data = answered.map((id, i) => {
      const first = x.plantedOwnReply(id, new Date(NOW.getTime() - (10 + i) * 60_000), 500 + i);
      if (!edit.has(i)) return first;
      const newest = x.plantedId(new Date(NOW.getTime() - (5 + i) * 60_000), 800 + i);
      return { ...first, id: newest, edit_history_tweet_ids: [first['id'], newest] };
    });
    return json({ data, meta: { result_count: data.length } });
  });
  const replyIdOf = (i: number) => x.plantedId(new Date(NOW.getTime() - (10 + i) * 60_000), 500 + i);

  it('GUARD: reply proof: each answered card gets the link to HIS reply and the flag, once; nothing else rides in', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {}, cardProof: {} });
    expect(proofBodies()).toEqual([]);
    const second = await run(r!, quiet(ids).fetch);
    const s = await openStore(r!);
    const itemIds = waiting.map((it) => s.get(it.key)!.itemId!);
    s.close();
    const bodies = proofBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.proofs.sort((a, b) => String(a['itemId']).localeCompare(String(b['itemId'])))).toEqual(
      ids.map((_, i) => ({ itemId: itemIds[i], url: `https://x.com/${SELF.selfHandle}/status/${replyIdOf(i)}`, edited: false }))
        .sort((a, b) => String(a.itemId).localeCompare(String(b.itemId))));
    // After the close: the plane's own rulings and closes went first.
    const paths = r!.api.requests.map((q) => q.path);
    expect(paths.indexOf(CARD_CLOSES_ROUTE)).toBeLessThan(paths.indexOf(CARD_PROOFS_ROUTE));
    // No text, no X id but his reply's, no other handle, no keyed ref.
    const raw = r!.api.requests.filter((q) => q.path === CARD_PROOFS_ROUTE).map((q) => q.raw).join('\n');
    for (const id of ids) expect(raw).not.toContain(id);
    for (const it of waiting) { expect(raw).not.toContain(it.externalRef); expect(raw).not.toContain(it.body.slice(0, 20)); if (it.party.handle) expect(raw).not.toContain(it.party.handle); }
    expect(raw).not.toContain('his answer');
    expect(raw).not.toContain(SELF.selfId);
    const statusIds = [...raw.matchAll(/\d{15,}/g)].map((m) => m[0]);
    expect(new Set(statusIds)).toEqual(new Set(ids.map((_, i) => replyIdOf(i))));
    const handles = [...raw.matchAll(/x\.com\/([A-Za-z0-9_]+)\//g)].map((m) => m[1]);
    expect(new Set(handles)).toEqual(new Set([SELF.selfHandle]));
    expect(second.x?.answered?.proofs).toEqual({ sent: waiting.length, failed: 0 });
    expect(cliSummary(second)).toContain(`${waiting.length} link(s) to your reply sent to the plane`);
    // Recorded: the next sweep sends nothing.
    const third = await run(r!, quiet(ids).fetch);
    expect(proofBodies()).toHaveLength(1);
    expect(third.x?.answered?.proofs).toBeUndefined();
    const file = JSON.parse(readFileSync(join(r!.config.dataDir, X_ANSWERED_FILE), 'utf8')) as { refs: Record<string, { proofSent?: string }> };
    expect(Object.values(file.refs).filter((e) => e.proofSent !== undefined)).toHaveLength(waiting.length);
  });

  it('GUARD: reply proof: sent again only when his reply or its edited flag changes', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {}, cardProof: {} });
    await run(r!, answeringEdited(ids, new Set()).fetch);
    expect(proofBodies()).toHaveLength(1);
    await run(r!, answeringEdited(ids, new Set()).fetch);
    expect(proofBodies()).toHaveLength(1);
    // He edits his first reply: that card alone, with the newest version's link and the flag.
    const edited = await run(r!, answeringEdited(ids, new Set([0])).fetch);
    expect(proofBodies()).toHaveLength(2);
    const s = await openStore(r!);
    const first = s.get(waiting[0]!.key)!.itemId!;
    s.close();
    const newest = x.plantedId(new Date(NOW.getTime() - 5 * 60_000), 800);
    expect(proofBodies()[1]).toEqual({ proofs: [{ itemId: first, url: `https://x.com/${SELF.selfHandle}/status/${newest}`, edited: true }] });
    expect(r!.api.proofs.get(first)).toEqual({ url: `https://x.com/${SELF.selfHandle}/status/${newest}`, edited: true });
    expect(edited.x?.answered?.proofs).toEqual({ sent: 1, failed: 0 });
    await run(r!, answeringEdited(ids, new Set([0])).fetch);
    expect(proofBodies()).toHaveLength(2);
  });

  it('reply proof: a post that fails is a notice; recorded nowhere; sent again by the next sweep. One the plane does not know is not sent again', async () => {
    const { waiting, ids } = await waitingCards({ cardClose: {}, cardProof: {} });
    r!.api.opts = { ...r!.api.opts, failFirst: { [CARD_PROOFS_ROUTE]: 99 } };
    const second = await run(r!, quiet(ids).fetch);
    expect(second.status).not.toBe('refused');
    expect(second.x?.answered?.proofs).toEqual({ sent: 0, failed: waiting.length });
    expect(second.notices).toContain(`the link to your reply on X for ${waiting.length} card(s) did not reach the plane (UNAVAILABLE): sent again by the next sweep`);
    // The close went through all the same.
    expect(second.x?.answered).toMatchObject({ closed: waiting.length });
    expect(r!.api.proofs.size).toBe(0);
    const s = await openStore(r!);
    const gone = s.get(waiting[0]!.key)!.itemId!;
    s.close();
    r!.api.opts = { ...r!.api.opts, failFirst: {}, cardProof: { reject: (id) => (id === gone ? 'UNKNOWN_ITEM' : null) } };
    const third = await run(r!, quiet(ids).fetch);
    expect(third.x?.answered?.proofs).toEqual({ sent: waiting.length - 1, failed: 0 });
    const n = proofBodies().length;
    await run(r!, quiet(ids).fetch);
    expect(proofBodies()).toHaveLength(n);
  });

  it('reply proof: a ledger without it is sent nothing', async () => {
    const { ids } = await waitingCards({ cardClose: {} });
    const second = await run(r!, quiet(ids).fetch);
    expect(r!.api.requests.some((q) => q.path === CARD_PROOFS_ROUTE)).toBe(false);
    expect(second.x?.answered?.proofs).toBeUndefined();
    expect(second.x?.answered?.closed).toBeGreaterThan(0);
  });

  it('reply proof: an x-answered.json written before it still loads; read 5 then adds his reply\'s id and flag', async () => {
    const dir = tmp();
    const k1 = REF('x-post', x.PLANTED_X_IDS.othersRoot);
    const k2 = REF('x-post', x.PLANTED_X_IDS.someoneElsesReply);
    const old = { refs: {
      [k1]: { at: x.snowflakeTime(x.PLANTED_X_IDS.myReplyElsewhere)!.toISOString(), told: true, closedFor: 'a'.repeat(64) },
      [k2]: { at: new Date(NOW.getTime() - 3_600_000).toISOString() },
    } };
    writeFileSync(join(dir, X_ANSWERED_FILE), JSON.stringify(old));
    const before = readAnswered(dir, NOW);
    expect(before.get(k1)).toEqual({ at: old.refs[k1]!.at, told: true, closedFor: 'a'.repeat(64) });
    expect(before.get(k2)).toEqual({ at: old.refs[k2]!.at });
    // A bad id or hash in the file is dropped, the entry kept.
    writeFileSync(join(dir, X_ANSWERED_FILE), JSON.stringify({ refs: { [k2]: { at: old.refs[k2]!.at, replyId: 'x1', edited: true, proofSent: 'nope' } } }));
    expect(readAnswered(dir, NOW).get(k2)).toEqual({ at: old.refs[k2]!.at });
    writeFileSync(join(dir, X_ANSWERED_FILE), JSON.stringify(old));
    const out = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: fakeFetch((u) => (readOf(u) === 'own-replies' ? json(answerFor('own-replies')) : json({ meta: { result_count: 0 } }))).fetch, mayGo: () => true });
    // The same answer read again: its time stays, its flags stay, and it gains his reply's id.
    expect(out.answered.get(k1)).toEqual({ at: old.refs[k1]!.at, told: true, closedFor: 'a'.repeat(64), replyId: x.PLANTED_X_IDS.myReplyElsewhere, edited: false });
    expect(readAnswered(dir, NOW).get(k1)).toMatchObject({ replyId: x.PLANTED_X_IDS.myReplyElsewhere, edited: false });
    out.markProofSent([[k1, proofHash('00000000-0000-4000-8000-000000000001', 'https://x.com/madeup_self/status/1', false)]]);
    expect(readAnswered(dir, NOW).get(k1)?.proofSent).toMatch(/^[0-9a-f]{64}$/);
  });
  it('his answer read in one sweep, the reply itself first read in a later one: still recognized', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const later = x.plantedId(new Date(NOW.getTime() - 30 * 60_000), 900);
    // Sweep 1: X has only his answer (the reply it answers is not indexed yet).
    const first = await run(r, answering([later], () => json({ meta: { result_count: 0 } })).fetch);
    expect(first.x?.answered).toMatchObject({ read: 1, known: 1, notPosted: 0 });
    // Sweep 2: the reply arrives; his replies read nothing new this time.
    const reply = { id: later, text: '@planted_self A late reply he already answered.', author_id: '2000000001', conversation_id: x.PLANTED_OWN_POST, in_reply_to_user_id: SELF.selfId, referenced_tweets: [{ type: 'replied_to', id: x.PLANTED_OWN_POST }] };
    const f2 = answering([], (u) => (readOf(u) === 'mentions' ? json({ data: [reply], includes: (answerFor('mentions') as { includes: unknown }).includes, meta: { result_count: 1 } }) : json({ meta: { result_count: 0 } })));
    const second = await run(r, f2.fetch);
    expect(second.items.new).toBe(1);
    expect(second.x?.answered).toMatchObject({ read: 0, known: 1, notPosted: 1 });
    expect(second.callsByStep.extractor ?? 0).toBe(0);
    expect(r.api.requests.map((q) => q.raw).join('\n')).not.toContain(linkOf(later));
  });
});

describe('readX: his own replies (read 5)', () => {
  it('runs after the item reads, books its posts, and moves its cursor only when it came back whole', async () => {
    const dir = tmp();
    const ok = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: fakeFetch((u) => (readOf(u) === 'own-replies' ? json(answerFor('own-replies')) : json({ meta: { result_count: 0 } }))).fetch, mayGo: () => true });
    // Five posts, no users: what the ledger booked for the sweep.
    expect(ok.report.costUsd).toBeCloseTo(5 * x.X_PRICES_USD.postRead, 9);
    expect(spentThisMonth(dir, NOW)).toBeCloseTo(5 * x.X_PRICES_USD.postRead, 9);
    expect(ok.answered.size).toBe(2);
    expect(ok.answered.has(REF('x-post', x.PLANTED_X_IDS.othersRoot))).toBe(true);
    ok.commitCursors();
    expect(readCursors(dir).ownReplies).toBe(x.PLANTED_X_IDS.myReplyElsewhere);
    // Failed: the cursor stays; what the item reads read still moves theirs; the answered posts known stay known.
    const dir2 = tmp();
    const failed = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir2, now: NOW, ref: REF, fetch: fakeFetch((u) => (readOf(u) === 'own-replies' ? json({}, 503) : json(answerFor(readOf(u))))).fetch, mayGo: () => true });
    expect(failed.report).toMatchObject({ stop: 'http', status: 503, items: 5, answered: { incomplete: true, read: 0 } });
    failed.commitCursors();
    expect(readCursors(dir2)).toEqual({ mentions: x.PLANTED_X_IDS.myOwnReply, search: x.PLANTED_X_IDS.replyToMe });
    // A second page cut at the limit is a truncated read; the pages read still count.
    const dir3 = tmp();
    const paged = await readX({ settings: SETTINGS, token: TOKEN, dataDir: dir3, now: NOW, ref: REF, fetch: fakeFetch((u) => (readOf(u) === 'own-replies' ? json({ ...(answerFor('own-replies') as object), meta: { next_token: 'more1' } }) : json({ meta: { result_count: 0 } }))).fetch, mayGo: () => true });
    expect(paged.report.truncated).toBe(1);
  });
  it('never starves the item reads: with the sweep\'s share spent by them, it is the read that is not made', async () => {
    const dir = tmp();
    const f = fakeFetch((u) => (readOf(u) === 'own-replies' ? json(answerFor('own-replies')) : json(answerFor(readOf(u)))));
    // A sweep share ($0.504) that covers the three item reads (~$0.11 booked, each page reserved at $0.40) and not one more page.
    const out = await readX({ settings: { ...SETTINGS, monthlyCapUsd: 2.52 }, token: TOKEN, dataDir: dir, now: NOW, ref: REF, fetch: f.fetch, mayGo: () => true });
    expect(f.calls.map((c) => readOf(c.url))).toEqual(['own-posts', 'mentions', 'search']);
    expect(out.items).toHaveLength(5);
    expect(out.report).toMatchObject({ stop: 'sweep_cap', answered: { incomplete: true, read: 0 } });
    out.commitCursors();
    expect(readCursors(dir)).toEqual({ mentions: x.PLANTED_X_IDS.myOwnReply, search: x.PLANTED_X_IDS.replyToMe });
  });
});

describe('sweep --channel x (setup)', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const run = (rr: Rig, fetchImpl: typeof fetch) => (writeFileSync(join(rr.dir, 'scenario.json'), JSON.stringify(rr.scenario)), sweep({ config: rr.config, secrets: rr.secrets, pack: xPack, now: () => NOW, xFetch: fetchImpl, backupExclude: () => ({ status: 'excluded' }) }));
  it('refuses without the account in the config, or without the token: nothing is read', async () => {
    r = await rig({ config: {} });
    r.secrets.set(SECRET.xToken, TOKEN);
    const f = fakeFetch();
    const a = await run(r, f.fetch);
    expect(a.status).toBe('refused');
    expect(a.stops.join(' ')).toMatch(/no `x` account/);
    await r.close();
    r = await rig({ config: { x: SETTINGS } });
    const b = await run(r, f.fetch);
    expect(b.status).toBe('refused');
    expect(b.stops.join(' ')).toMatch(/no X API token/);
    expect(f.calls).toHaveLength(0);
  });
  it('the checkpoint stop file stops the X read too', async () => {
    r = await rig({ config: { x: SETTINGS } });
    r.secrets.set(SECRET.xToken, TOKEN);
    mkdirSync(join(r.dir, 'stop'), { recursive: true });
    writeFileSync(r.config.checkpointStopFile, '');
    const f = fakeFetch();
    const rep = await run(r, f.fetch);
    expect(rep.status).toBe('refused');
    expect(f.calls).toHaveLength(0);
  });
});

describe('bantuo-edge x-key set', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const configFile = async () => { r = await rig(); const f = join(r.dir, 'config.json'); writeFileSync(f, JSON.stringify(r.config)); return f; };
  it('stores the token from stdin and never prints it; refuses junk', async () => {
    const cfg = await configFile();
    const secrets = new MemorySecrets();
    let out = '';
    let err = '';
    const io = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; }, secrets: () => secrets, stdin: async () => `${TOKEN}\n` };
    expect(await main(['x-key', 'set', '--config', cfg], io)).toBe(0);
    expect(await secrets.get(SECRET.xToken)).toBe(TOKEN);
    expect(out + err).not.toContain(TOKEN);
    expect(await main(['x-key', 'set', '--config', cfg], { ...io, stdin: async () => 'not a token!' })).toBe(64);
    expect(await main(['x-key', 'set', '--config', cfg], { ...io, stdin: async () => '' })).toBe(64);
  });
  it('sweep --channel x --capture is a usage error', async () => {
    const cfg = await configFile();
    let err = '';
    expect(await main(['sweep', '--channel', 'x', '--capture', '--config', cfg], { out: () => {}, err: (s) => { err += s; } })).toBe(64);
    expect(err).toMatch(/does not apply to --channel x/);
  });
});
