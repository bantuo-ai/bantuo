import { describe, expect, it } from 'vitest';
import { checkedLink, deepLinkHostsOf, manifestDecisionTypes, manifestHash, PackManifest } from '@bantuo/core';
import { keyedRef } from '../src/index.ts';
import {
  xLookupRequest, xParentsOf, X_LOOKUP_IDS, xQuotesRequests, X_QUOTES_PER_READ, PLANTED_X_QUOTES,
  cursorInWindow, isAllowedXRequest, X_MENTIONS_PER_READ, xAnswerCost, xNextPage, xOwnConversationIds, parseXReads, PLANTED_OWN_POST, PLANTED_OWN_POST_2, PLANTED_X_IDS, PLANTED_X_NOW, PLANTED_X_RESPONSES, PLANTED_X_SELF,
  PLANTED_X_OWN_REPLIES, plantedOwnReply, xAnsweredIds, xAnsweredReplies, xOwnRepliesRequest, X_OWN_REPLIES_PER_READ,
  plantedId, snowflakeTime, X_BODY_MAX, X_CONVERSATIONS_PER_QUERY, X_MANIFEST, xDeepLink, xFirstRequests, xSearchRequests, type XRequest,
} from '../src/x/index.ts';

const REF = keyedRef(new Uint8Array(32).fill(9));
// The external ref is keyed (HMAC) like every pack's, though for X the deep link that leaves with the card carries the
// status id and handle anyway (founder 12/14: the handle and link may leave); the keying adds little privacy here.
const parse = () => parseXReads(PLANTED_X_RESPONSES, PLANTED_X_SELF, REF);

describe('X manifest', () => {
  it('parses, has three kinds, and executes nothing', () => {
    expect(PackManifest.parse(X_MANIFEST)).toEqual(X_MANIFEST);
    expect(X_MANIFEST.channel).toBe('x');
    expect(X_MANIFEST.kinds.map((k) => k.kind)).toEqual(['reply', 'mention', 'quote']);
    for (const k of X_MANIFEST.kinds) {
      expect(k.actions.every((a) => a.class === 'never')).toBe(true);
      expect(k.dueDays).toBe(2);
      expect(k.card).toBe('draft');
    }
    expect(manifestDecisionTypes(X_MANIFEST)).toContain('x.reply.reply');
    expect(deepLinkHostsOf(X_MANIFEST)).toEqual(['x.com']);
    expect(manifestHash(X_MANIFEST)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('X requests', () => {
  it('names the own-posts and mentions reads first, on the fixed paths', () => {
    const rs = xFirstRequests(PLANTED_X_SELF);
    expect(rs.map((r) => [r.read, r.path])).toEqual([
      ['own-posts', '/2/users/1000000001/tweets'],
      ['mentions', '/2/users/1000000001/mentions'],
    ]);
    expect(rs.every((r) => isAllowedXRequest(r, PLANTED_X_SELF.selfId))).toBe(true);
    expect(rs[1]!.query['start_time']).toBe('2026-12-11T18:00:00Z');
    expect(rs[1]!.query['since_id']).toBeUndefined();
  });
  it('uses the cursor instead of the window once there is one', () => {
    const since = PLANTED_X_IDS.replyToMe;
    const rs = xFirstRequests({ ...PLANTED_X_SELF, sinceIds: { mentions: since } });
    expect(rs[1]!.query['since_id']).toBe(cursorInWindow(since, PLANTED_X_NOW));
    expect(rs[1]!.query['start_time']).toBeUndefined();
  });
  it('batches conversation ids into searches that exclude the person', () => {
    const ids = Array.from({ length: X_CONVERSATIONS_PER_QUERY + 3 }, (_, i) => plantedId(PLANTED_X_NOW, i));
    const rs = xSearchRequests(PLANTED_X_SELF, [...ids, ids[0]!, 'junk']);
    expect(rs).toHaveLength(2);
    expect(rs[0]!.query['query']).toMatch(/^\(conversation_id:\d+( OR conversation_id:\d+){9}\) -from:planted_self -is:retweet$/);
    expect(rs.every((r) => isAllowedXRequest(r, PLANTED_X_SELF.selfId))).toBe(true);
    expect(rs.every((r) => r.query['query']!.length <= 512)).toBe(true);
    expect(xSearchRequests(PLANTED_X_SELF, [])).toEqual([]);
  });
  it('drops a cursor older than the window (X refuses an old since_id in search)', () => {
    const old = plantedId(new Date(PLANTED_X_NOW.getTime() - 80 * 3_600_000));
    const fresh = plantedId(new Date(PLANTED_X_NOW.getTime() - 3_600_000));
    expect(cursorInWindow(old, PLANTED_X_NOW)).toBeUndefined();
    // A fresh cursor is used 5 minutes early (posts X indexes late), never later than itself.
    const back = cursorInWindow(fresh, PLANTED_X_NOW)!;
    expect(BigInt(back) < BigInt(fresh)).toBe(true);
    expect(snowflakeTime(fresh)!.getTime() - snowflakeTime(back)!.getTime()).toBe(5 * 60_000);
    // A future-dated cursor is not believed.
    expect(cursorInWindow(plantedId(new Date(PLANTED_X_NOW.getTime() + 3_600_000)), PLANTED_X_NOW)).toBeUndefined();
    expect(cursorInWindow('9999999999999999999', PLANTED_X_NOW)).toBeUndefined();
    const rs = xFirstRequests({ ...PLANTED_X_SELF, sinceIds: { mentions: old } });
    expect(rs[1]!.query['since_id']).toBeUndefined();
    const ss = xSearchRequests({ ...PLANTED_X_SELF, sinceIds: { search: old } }, [PLANTED_OWN_POST]);
    expect(ss[0]!.query['since_id']).toBeUndefined();
    expect(xSearchRequests({ ...PLANTED_X_SELF, sinceIds: { search: fresh } }, [PLANTED_OWN_POST])[0]!.query['since_id']).toBe(cursorInWindow(fresh, PLANTED_X_NOW));
  });
  it('follows a page token, and only a token-shaped one', () => {
    const req = xFirstRequests(PLANTED_X_SELF)[1]!;
    const next = xNextPage(req, { meta: { next_token: 'b26v89c19zqg8o3fo7' } })!;
    expect(next.query['pagination_token']).toBe('b26v89c19zqg8o3fo7');
    expect(isAllowedXRequest(next, PLANTED_X_SELF.selfId)).toBe(true);
    expect(xNextPage(req, { meta: {} })).toBeNull();
    expect(xNextPage(req, { meta: { next_token: 'a&b=c' } })).toBeNull();
    expect(Number(req.query['max_results'])).toBe(X_MENTIONS_PER_READ);
  });
  it('refuses a bad context', () => {
    expect(() => xFirstRequests({ ...PLANTED_X_SELF, selfId: '1/../2' })).toThrow();
    expect(() => xFirstRequests({ ...PLANTED_X_SELF, selfHandle: 'a b' })).toThrow();
    expect(() => xFirstRequests({ ...PLANTED_X_SELF, sinceIds: { mentions: '1&x=2' } })).toThrow();
  });
  it('the allowlist refuses other paths, write paths, wrong kinds and unknown query keys', () => {
    const ok = xFirstRequests(PLANTED_X_SELF)[1]!;
    const bad: XRequest[] = [
      { ...ok, path: '/2/tweets' },
      { ...ok, path: '/2/users/1/likes' },
      { ...ok, path: '/2/dm_events' },
      { ...ok, path: '/2/users/1/mentions/../following' },
      { ...ok, path: 'https://evil.example/2/users/1/mentions' },
      { ...ok, read: 'search' },
      { ...ok, query: { ...ok.query, pagination_token: 'a b' } },
      { ...ok, query: { ...ok.query, unknown_key: 'x' } },
      { ...ok, path: '/2/users/1000000002/mentions' },
      { ...ok, query: { ...ok.query, max_results: '100' } },
      { ...ok, query: { ...ok.query, start_time: 'yesterday' } },
      { ...ok, query: { ...ok.query, query: 'from:someone' } },
      { ...ok, query: { ...ok.query, since_id: 'a\nb' } },
      { ...ok, query: { ...ok.query, max_results: '' } },
    ];
    for (const r of bad) expect(isAllowedXRequest(r, PLANTED_X_SELF.selfId)).toBe(false);
  });
});

describe('X own replies (read 5)', () => {
  const SELF_ID = PLANTED_X_SELF.selfId;
  it('reads his own timeline with replies, posts only, from the window or its own cursor', () => {
    const req = xOwnRepliesRequest(PLANTED_X_SELF);
    expect(req.read).toBe('own-replies');
    expect(req.path).toBe('/2/users/1000000001/tweets');
    expect(req.query).toEqual({
      max_results: String(X_OWN_REPLIES_PER_READ), exclude: 'retweets', start_time: '2026-12-11T18:00:00Z',
      'tweet.fields': 'author_id,conversation_id,created_at,referenced_tweets,edit_history_tweet_ids',
    });
    expect(req.maxCostUsd).toBeCloseTo(0.5, 9);
    expect(isAllowedXRequest(req, SELF_ID)).toBe(true);
    // Its own cursor, by the mentions cursor's rules: 5 minutes early; a future or too-old one gives way to the window.
    const fresh = PLANTED_X_IDS.myReplyElsewhere;
    const withCursor = xOwnRepliesRequest({ ...PLANTED_X_SELF, sinceIds: { ownReplies: fresh, mentions: PLANTED_X_IDS.replyToMe } });
    expect(withCursor.query['since_id']).toBe(cursorInWindow(fresh, PLANTED_X_NOW));
    expect(withCursor.query['start_time']).toBeUndefined();
    expect(isAllowedXRequest(withCursor, SELF_ID)).toBe(true);
    const future = plantedId(new Date(PLANTED_X_NOW.getTime() + 3_600_000));
    expect(xOwnRepliesRequest({ ...PLANTED_X_SELF, sinceIds: { ownReplies: future } }).query['since_id']).toBeUndefined();
    expect(() => xOwnRepliesRequest({ ...PLANTED_X_SELF, sinceIds: { ownReplies: '1&x=2' } })).toThrow();
    // The page follows like the others, and stays allowed.
    expect(isAllowedXRequest(xNextPage(req, { meta: { next_token: 'abc123' } })!, SELF_ID)).toBe(true);
  });
  it('the allowlist tells own posts and own replies apart by their shape, and pins both to his id', () => {
    const replies = xOwnRepliesRequest(PLANTED_X_SELF);
    const posts = xFirstRequests(PLANTED_X_SELF)[0]!;
    expect(isAllowedXRequest(posts, SELF_ID)).toBe(true);
    const bad: XRequest[] = [
      // One read's shape under the other's name.
      { ...replies, read: 'own-posts' },
      { ...posts, read: 'own-replies' },
      // Replies with no exclude at all (reposts would come back), or another exclude.
      { ...replies, query: { ...replies.query, exclude: 'replies' } },
      { ...replies, query: Object.fromEntries(Object.entries(replies.query).filter(([k]) => k !== 'exclude')) },
      // Expansions or users would bill past the reservation (posts only).
      { ...replies, query: { ...replies.query, expansions: 'author_id' } },
      { ...replies, query: { ...replies.query, 'user.fields': 'username' } },
      { ...posts, query: { ...posts.query, expansions: 'referenced_tweets.id' } },
      // Someone else's timeline.
      { ...replies, path: '/2/users/1000000002/tweets' },
      { ...replies, query: { ...replies.query, max_results: String(X_OWN_REPLIES_PER_READ + 1) } },
      { ...replies, query: { ...replies.query, query: 'from:someone' } },
      { ...replies, path: '/2/users/1000000001/mentions' },
      // `exclude` belongs to his own timeline only.
      { ...xFirstRequests(PLANTED_X_SELF)[1]!, query: { ...xFirstRequests(PLANTED_X_SELF)[1]!.query, exclude: 'retweets' } },
    ];
    for (const r of bad) expect(isAllowedXRequest(r, SELF_ID)).toBe(false);
    expect(isAllowedXRequest(replies, '1000000002')).toBe(false);
  });
  it('xAnsweredIds: the posts he replied to and quoted, from his own posts in the window only', () => {
    const got = xAnsweredIds([PLANTED_X_OWN_REPLIES], PLANTED_X_SELF);
    // Not his original (no reference), not someone else's post in the answer, not his reply older than the window.
    expect([...got.keys()].sort()).toEqual([PLANTED_X_IDS.othersRoot, PLANTED_X_IDS.someoneElsesReply].sort());
    expect(got.get(PLANTED_X_IDS.othersRoot)).toEqual(snowflakeTime(PLANTED_X_IDS.myReplyElsewhere));
    // A reply with no author is not counted (fails closed); other reads are not read for this.
    const noAuthor = { read: 'own-replies' as const, answer: { data: [{ id: PLANTED_X_IDS.myReplyElsewhere, referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.mention }] }] } };
    expect(xAnsweredIds([noAuthor, ...PLANTED_X_RESPONSES], PLANTED_X_SELF).size).toBe(0);
    // His newest answer to a post is its time; a retweet is no answer.
    const at = new Date(PLANTED_X_NOW.getTime() - 3_600_000);
    const two = { read: 'own-replies' as const, answer: { data: [
      plantedOwnReply(PLANTED_X_IDS.replyToMe, new Date(at.getTime() - 60_000), 1), plantedOwnReply(PLANTED_X_IDS.replyToMe, at, 2),
      plantedOwnReply(PLANTED_X_IDS.quote, at, 3, 'quoted'), { ...plantedOwnReply(PLANTED_X_IDS.mention, at, 4), referenced_tweets: [{ type: 'retweeted', id: PLANTED_X_IDS.mention }] },
    ] } };
    const m = xAnsweredIds([two], PLANTED_X_SELF);
    expect([...m.keys()].sort()).toEqual([PLANTED_X_IDS.replyToMe, PLANTED_X_IDS.quote].sort());
    expect(m.get(PLANTED_X_IDS.replyToMe)!.getTime()).toBe(snowflakeTime(plantedId(at, 2))!.getTime());
    expect(xAnsweredIds([{ read: 'own-replies', answer: 'junk' }], PLANTED_X_SELF).size).toBe(0);
  });
  it('12/16, reply proof: his answer\'s own id and whether he edited it, from edit_history_tweet_ids', () => {
    const at = new Date(PLANTED_X_NOW.getTime() - 3_600_000);
    const first = plantedId(new Date(at.getTime() - 120_000), 11);
    const newest = plantedId(at, 12);
    const plain = plantedOwnReply(PLANTED_X_IDS.replyToMe, at, 10);
    const answer = { read: 'own-replies' as const, answer: { data: [
      // An answer read before the field was asked for: not edited, its own id.
      plain,
      // Edited: X returns the newest version, its history oldest first.
      { ...plantedOwnReply(PLANTED_X_IDS.quote, at, 12, 'quoted'), id: newest, edit_history_tweet_ids: [first, newest] },
      // Never edited: a history of one.
      { ...plantedOwnReply(PLANTED_X_IDS.mention, at, 13), edit_history_tweet_ids: [plantedId(at, 13)] },
    ] } };
    const m = xAnsweredReplies([answer], PLANTED_X_SELF);
    expect(m.get(PLANTED_X_IDS.replyToMe)).toEqual({ at: snowflakeTime(plain['id'] as string), replyId: plain['id'], edited: false });
    expect(m.get(PLANTED_X_IDS.quote)).toEqual({ at: snowflakeTime(newest), replyId: newest, edited: true });
    expect(m.get(PLANTED_X_IDS.mention)).toEqual({ at: snowflakeTime(plantedId(at, 13)), replyId: plantedId(at, 13), edited: false });
    // An older version returned with the newer one in its history: the reply is the newest id.
    const older = { read: 'own-replies' as const, answer: { data: [{ ...plantedOwnReply(PLANTED_X_IDS.quote, at, 11), id: first, edit_history_tweet_ids: [first, newest] }] } };
    expect(xAnsweredReplies([older], PLANTED_X_SELF).get(PLANTED_X_IDS.quote)).toMatchObject({ replyId: newest, edited: true });
    // A history id that is not a status id, or is dated past the clock's slack, is never the reply's id.
    const future = plantedId(new Date(PLANTED_X_NOW.getTime() + 3_600_000), 1);
    const odd = { read: 'own-replies' as const, answer: { data: [{ ...plain, edit_history_tweet_ids: [plain['id'], 'x1', future] }] } };
    expect(xAnsweredReplies([odd], PLANTED_X_SELF).get(PLANTED_X_IDS.replyToMe)).toMatchObject({ replyId: plain['id'], edited: true });
    // The same checks as before: someone else's post, or his post outside the window, gives nothing.
    const notHis = { read: 'own-replies' as const, answer: { data: [{ ...plain, author_id: '2000000002', edit_history_tweet_ids: [first, newest] }] } };
    expect(xAnsweredReplies([notHis], PLANTED_X_SELF).size).toBe(0);
    expect(xAnsweredReplies([PLANTED_X_OWN_REPLIES], PLANTED_X_SELF).get(PLANTED_X_IDS.othersRoot)).toEqual({ at: snowflakeTime(PLANTED_X_IDS.myReplyElsewhere), replyId: PLANTED_X_IDS.myReplyElsewhere, edited: false });
    // Review of #12917, N4: the newest answer is decided by the reply's newest version, not by the version X returned. Two
    // answers to one post: B (made later) came back as itself; A (made earlier) came back as its ORIGINAL version, but was
    // edited after B. A's edit is his newest answer.
    const aFirst = plantedId(new Date(at.getTime() - 600_000), 21);
    const bOnly = plantedId(new Date(at.getTime() - 300_000), 22);
    const aEdit = plantedId(at, 23);
    const two = { read: 'own-replies' as const, answer: { data: [
      { ...plantedOwnReply(PLANTED_X_IDS.replyToMe, at, 22), id: bOnly, edit_history_tweet_ids: [bOnly] },
      { ...plantedOwnReply(PLANTED_X_IDS.replyToMe, at, 21), id: aFirst, edit_history_tweet_ids: [aFirst, aEdit] },
    ] } };
    expect(xAnsweredReplies([two], PLANTED_X_SELF).get(PLANTED_X_IDS.replyToMe)).toEqual({ at: snowflakeTime(aEdit), replyId: aEdit, edited: true });
    // In the other order too.
    const swapped = { read: 'own-replies' as const, answer: { data: [...two.answer.data].reverse() } };
    expect(xAnsweredReplies([swapped], PLANTED_X_SELF).get(PLANTED_X_IDS.replyToMe)).toMatchObject({ replyId: aEdit });
    // xAnsweredIds is unchanged: the same posts, the same times.
    expect([...xAnsweredIds([answer], PLANTED_X_SELF)]).toEqual([...m].map(([k, v]) => [k, v.at]));
  });
  it('parseXReads makes no item of it; its cursor moves only when it came back whole', () => {
    const all = [...PLANTED_X_RESPONSES, PLANTED_X_OWN_REPLIES];
    const r = parseXReads(all, PLANTED_X_SELF, REF);
    expect(r.items).toHaveLength(5);
    expect(r.skips).toEqual(parse().skips);
    expect(r.answered.sort()).toEqual([PLANTED_X_IDS.othersRoot, PLANTED_X_IDS.someoneElsesReply].sort());
    expect(r.newest.ownReplies).toBe(PLANTED_X_IDS.myReplyElsewhere);
    expect(parseXReads(all, PLANTED_X_SELF, REF, { mentions: true, search: true, ownReplies: false }).newest.ownReplies).toBeUndefined();
    expect(parse().newest.ownReplies).toBeUndefined();
    expect(parse().answered).toEqual([]);
  });
});

describe('X lookup (read 4)', () => {
  it('asks for stored items by id only, and the allowlist holds it to that', () => {
    const req = xLookupRequest(PLANTED_X_SELF, [PLANTED_X_IDS.replyToMe, PLANTED_X_IDS.replyToMe, 'junk', PLANTED_X_IDS.deepReply])!;
    expect(req.path).toBe('/2/tweets');
    expect(req.query['ids']).toBe(`${PLANTED_X_IDS.replyToMe},${PLANTED_X_IDS.deepReply}`);
    expect(isAllowedXRequest(req, PLANTED_X_SELF.selfId)).toBe(true);
    expect(xLookupRequest(PLANTED_X_SELF, ['junk'])).toBeNull();
    const many = Array.from({ length: X_LOOKUP_IDS + 5 }, (_, i) => plantedId(PLANTED_X_NOW, i));
    expect(xLookupRequest(PLANTED_X_SELF, many)!.query['ids']!.split(',')).toHaveLength(X_LOOKUP_IDS);
    // Real ids are 19 digits: a full lookup of 100 must still pass (review of #12669: it was refused past 25).
    const real = Array.from({ length: X_LOOKUP_IDS }, (_, i) => `20000000000000000${String(i).padStart(2, '0')}`);
    expect(real[0]!.length).toBe(19);
    expect(isAllowedXRequest(xLookupRequest(PLANTED_X_SELF, real)!, PLANTED_X_SELF.selfId)).toBe(true);
    for (const bad of [{ ...req, query: { ...req.query, max_results: '10' } }, { ...req, query: { ...req.query, ids: 'a,b' } }, { ...req, query: { ...req.query, query: 'x' } }, { ...xFirstRequests(PLANTED_X_SELF)[1]!, query: { ...xFirstRequests(PLANTED_X_SELF)[1]!.query, ids: '1' } }]) {
      expect(isAllowedXRequest(bad, PLANTED_X_SELF.selfId)).toBe(false);
    }
  });
  it('xParentsOf gives each post\'s parent, with who wrote it', () => {
    const mentions = PLANTED_X_RESPONSES.find((r) => r.read === 'mentions')!.answer;
    const parents = xParentsOf(mentions, PLANTED_X_SELF);
    expect(parents.get(PLANTED_X_IDS.replyToMe)).toEqual({ text: expect.stringContaining('receipt'), self: true, handle: 'planted_self' });
    expect(parents.get(PLANTED_X_IDS.quote)?.self).toBe(true);
    expect(parents.has(PLANTED_X_IDS.mention)).toBe(false);
    expect(xParentsOf(null, PLANTED_X_SELF).size).toBe(0);
  });
});

describe('X quotes of his posts (read 6)', () => {
  it('one request per own original, first page only; the allowlist holds it to that', () => {
    const rs = xQuotesRequests(PLANTED_X_SELF, [PLANTED_OWN_POST, PLANTED_OWN_POST, 'junk', PLANTED_OWN_POST_2]);
    expect(rs.map((r) => r.path)).toEqual([`/2/tweets/${PLANTED_OWN_POST}/quote_tweets`, `/2/tweets/${PLANTED_OWN_POST_2}/quote_tweets`]);
    expect(rs.every((r) => r.read === 'quotes' && r.query['max_results'] === String(X_QUOTES_PER_READ))).toBe(true);
    expect(rs.every((r) => isAllowedXRequest(r, PLANTED_X_SELF.selfId))).toBe(true);
    // No next page: the read has no cursor, so a second page would be read again every sweep.
    expect(xNextPage(rs[0]!, { meta: { next_token: 'abc123' } })).toBeNull();
    const r = rs[0]!;
    for (const bad of [
      { ...r, query: { ...r.query, pagination_token: 'abc123' } }, { ...r, query: { ...r.query, since_id: PLANTED_X_IDS.quote } },
      { ...r, query: { ...r.query, start_time: '2026-12-14T00:00:00Z' } }, { ...r, query: { ...r.query, max_results: '100' } },
      { ...r, query: { ...r.query, max_results: '5' } }, { ...r, query: { ...r.query, exclude: 'retweets,replies' } },
      { ...r, query: { ...r.query, query: 'x' } }, { ...r, path: '/2/tweets/abc/quote_tweets' }, { ...r, path: '/2/tweets/1/retweeted_by' },
      { ...r, read: 'search' as const },
    ]) expect(isAllowedXRequest(bad, PLANTED_X_SELF.selfId)).toBe(false);
  });
  it('an untagged quote of his post is an item; a tagged one read twice is one item', () => {
    const items = parseXReads([...PLANTED_X_RESPONSES, PLANTED_X_QUOTES], PLANTED_X_SELF, REF).items;
    const quotes = items.filter((i) => i.kind === 'quote');
    expect(quotes.map((i) => i.deepLink).sort()).toEqual([xDeepLink('cy_demo', PLANTED_X_IDS.quote), xDeepLink('dee_test', PLANTED_X_IDS.untaggedQuote)].sort());
    const untagged = quotes.find((i) => i.deepLink.endsWith(PLANTED_X_IDS.untaggedQuote))!;
    expect(untagged.inReplyTo).toMatchObject({ self: true, text: expect.stringContaining('receipt') });
    expect(items.length).toBe(parse().items.length + 1);
  });
  it('a quote of someone else\'s post from the quotes read is not an item', () => {
    const other = { read: 'quotes' as const, answer: { ...(PLANTED_X_QUOTES.answer as object), includes: { users: (PLANTED_X_QUOTES.answer as { includes: { users: unknown } }).includes.users, tweets: [{ id: PLANTED_OWN_POST, text: 'not his', author_id: '2000000001' }] } } };
    const out = parseXReads([other], PLANTED_X_SELF, REF);
    expect(out.items).toHaveLength(0);
    expect(out.skips.not_to_me).toBe(2);
  });
});

describe('X answers to items', () => {
  it('keeps the replies, the mention and the tagged quote, once each', () => {
    const r = parse();
    const byRef = new Map(r.items.map((i) => [i.deepLink, i]));
    const link = (h: string, id: string) => `https://x.com/${h}/status/${id}`;
    expect(r.items.map((i) => [i.kind, i.deepLink]).sort()).toEqual([
      ['mention', link('ben_sample', PLANTED_X_IDS.mention)],
      ['quote', link('cy_demo', PLANTED_X_IDS.quote)],
      ['reply', link('madeup_ana', PLANTED_X_IDS.replyToMe)],
      ['reply', link('ben_sample', PLANTED_X_IDS.deepReply)],
      ['reply', link('dee_test', PLANTED_X_IDS.withMedia)],
    ].sort());
    const reply = byRef.get(link('madeup_ana', PLANTED_X_IDS.replyToMe))!;
    // Party keys P1 (12/20): the post's numeric author id rides with the party (its one stable identity).
    expect(reply.party).toEqual({ name: 'Ana Example', handle: 'madeup_ana', profileUrl: 'https://x.com/madeup_ana', authorId: '2000000001' });
    expect(reply.personWritten).toBe(true);
    expect(reply.fields).toEqual({ media: 'no', 'to-me': 'yes' });
    expect(reply.inReplyTo).toEqual({ text: expect.stringContaining('receipt'), self: true, handle: 'planted_self' });
    expect(reply.receivedAt).toBe(snowflakeTime(PLANTED_X_IDS.replyToMe)!.toISOString());
    expect(reply.externalRef).toMatch(/^x-post:[0-9a-f]{32}$/);
    expect(reply.externalRef).not.toContain(PLANTED_X_IDS.replyToMe);
    // Two replies in one conversation share the thread ref.
    expect(byRef.get(link('ben_sample', PLANTED_X_IDS.deepReply))!.threadRef).toBe(reply.threadRef);
    expect(byRef.get(link('ben_sample', PLANTED_X_IDS.deepReply))!.inReplyTo).toEqual({ text: expect.any(String), self: false, handle: 'madeup_ana' });
    expect(byRef.get(link('dee_test', PLANTED_X_IDS.withMedia))!.fields).toEqual({ media: 'yes', 'to-me': 'yes' });
    expect(byRef.get(link('cy_demo', PLANTED_X_IDS.quote))!.inReplyTo?.self).toBe(true);
  });
  it('skips his own posts, old posts, reposts, unknown authors, broken rows and other conversations, counted', () => {
    expect(parse().skips).toEqual({ own_post: 1, out_of_window: 1, repost: 1, no_author: 1, item_shape: 1, not_to_me: 1, duplicate: 1 });
  });
  it('reads his conversation ids and moves the cursors past every id read', () => {
    const r = parse();
    expect(r.ownConversationIds).toEqual([PLANTED_OWN_POST, PLANTED_OWN_POST_2]);
    expect(r.newest.mentions).toBe(PLANTED_X_IDS.myOwnReply);
    expect(r.newest.search).toBe(PLANTED_X_IDS.replyToMe);
    expect(r.costUsd).toBeGreaterThan(0);
  });
  it('every deep link and profile URL passes the plane\'s link check on the manifest hosts', () => {
    for (const i of parse().items) {
      expect(checkedLink(i.deepLink, deepLinkHostsOf(X_MANIFEST))).toBe(i.deepLink);
      expect(checkedLink(i.party.profileUrl, deepLinkHostsOf(X_MANIFEST))).toBe(i.party.profileUrl);
    }
  });
  it('a mention whose author poses as the person by handle is not kept', () => {
    const at = PLANTED_X_IDS.mention;
    const answer = { data: [{ id: at, text: 'hi @planted_self', author_id: '2000000009' }], includes: { users: [{ id: '2000000009', name: 'Planted Self', username: 'PLANTED_SELF' }] } };
    const r = parseXReads([{ read: 'mentions', answer }], PLANTED_X_SELF, REF);
    expect(r.items).toEqual([]);
    expect(r.skips).toEqual({ no_author: 1 });
  });
  it('a cursor moves only for a read that came back whole', () => {
    const r = parseXReads(PLANTED_X_RESPONSES, PLANTED_X_SELF, REF, { mentions: true, search: false });
    expect(r.newest).toEqual({ mentions: PLANTED_X_IDS.myOwnReply });
    expect(r.items).toHaveLength(5); // the items are still kept
    expect(parseXReads(PLANTED_X_RESPONSES, PLANTED_X_SELF, REF, { mentions: false, search: false }).newest).toEqual({});
  });
  it('xOwnConversationIds and xAnswerCost read the answers on their own', () => {
    expect(xOwnConversationIds(PLANTED_X_RESPONSES)).toEqual([PLANTED_OWN_POST, PLANTED_OWN_POST_2]);
    const total = PLANTED_X_RESPONSES.reduce((n, r) => n + xAnswerCost(r.answer), 0);
    expect(parse().costUsd).toBeCloseTo(total, 9);
    expect(xAnswerCost(null)).toBe(0);
  });
  it('a reply to him inside someone else\'s conversation is still a reply (it names him)', () => {
    const id = PLANTED_X_IDS.mention;
    const answer = { data: [{ id, text: '@planted_self agreed', author_id: '2000000002', conversation_id: PLANTED_X_IDS.othersRoot, in_reply_to_user_id: PLANTED_X_SELF.selfId, referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.othersRoot }] }], includes: { users: [{ id: '2000000002', username: 'ben_sample' }] } };
    expect(parseXReads([{ read: 'mentions', answer }], PLANTED_X_SELF, REF).items.map((i) => i.kind)).toEqual(['reply']);
  });
  it('a future-dated id in an answer never becomes the cursor', () => {
    const future = '9999999999999999999';
    const answer = { data: [{ id: future, text: '@planted_self hi', author_id: '2000000002' }], includes: { users: [{ id: '2000000002', username: 'ben_sample' }] } };
    const r = parseXReads([{ read: 'mentions', answer }], PLANTED_X_SELF, REF);
    expect(r.newest).toEqual({});
    expect(r.skips).toEqual({ out_of_window: 1 });
  });
  it('tolerates junk answers', () => {
    for (const answer of [null, 'x', 42, { data: 'x' }, { data: [null, 1, {}] }, { includes: { users: 'x' } }]) {
      expect(parseXReads([{ read: 'mentions', answer }], PLANTED_X_SELF, REF).items).toEqual([]);
    }
  });
  it('prefers a long post\'s full text and cuts it', () => {
    const long = 'a'.repeat(X_BODY_MAX + 50);
    const answer = { data: [{ id: PLANTED_X_IDS.mention, text: 'short', note_tweet: { text: long }, author_id: '2000000002' }], includes: { users: [{ id: '2000000002', username: 'ben_sample' }] } };
    const [item] = parseXReads([{ read: 'mentions', answer }], PLANTED_X_SELF, REF).items;
    expect(item!.body).toHaveLength(X_BODY_MAX);
    expect(item!.party.name).toBeUndefined();
  });
  it('xDeepLink refuses what is not a handle and an id', () => {
    expect(() => xDeepLink('a/b', '1')).toThrow();
    expect(() => xDeepLink('ok', '1?x')).toThrow();
  });
});
