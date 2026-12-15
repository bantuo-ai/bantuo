import { describe, expect, it } from 'vitest';
import { x } from '../src/index.ts';

const SELF = x.PLANTED_X_SELF;
const NOW = x.PLANTED_X_NOW;
const recent = (mins: number, seq: number) => x.plantedId(new Date(NOW.getTime() - mins * 60_000), seq);

describe('continuing a read cut at the page limit (12/15)', () => {
  const mentions = x.xFirstRequests(SELF)[1]!;
  it('asks for the same read below the oldest post reached, from its own lower bound', () => {
    const until = recent(30, 1);
    const req = x.xContinueRequest(SELF, mentions, until)!;
    expect(req.path).toBe(mentions.path);
    expect(req.query['until_id']).toBe(until);
    expect(req.query['pagination_token']).toBeUndefined();
    expect(req.query['start_time']).toBe(mentions.query['start_time']);
    expect(req.maxCostUsd).toBe(mentions.maxCostUsd);
    expect(x.isAllowedXRequest(req, SELF.selfId)).toBe(true);
  });
  it('keeps a stored since_id in the window, and is over when the gap is empty or out of the window', () => {
    const since = recent(120, 2);
    const { start_time: _s, ...q } = mentions.query;
    const cut = { ...mentions, query: { ...q, since_id: since } };
    expect(x.xContinueRequest(SELF, cut, recent(30, 3))!.query['since_id']).toBe(since);
    expect(x.xContinueRequest(SELF, cut, recent(180, 4))).toBeNull();
    expect(x.xContinueRequest(SELF, mentions, x.plantedId(new Date(NOW.getTime() - (x.X_LOOKBACK_HOURS + 1) * 3_600_000), 5))).toBeNull();
  });
  it('never continues own posts or a lookup', () => {
    const own = x.xFirstRequests(SELF)[0]!;
    expect(x.xContinueRequest(SELF, own, recent(30, 6))).toBeNull();
    expect(x.isAllowedXRequest({ ...own, query: { ...own.query, until_id: recent(30, 6) } }, SELF.selfId)).toBe(false);
    const lookup = x.xLookupRequest(SELF, [recent(30, 7)])!;
    expect(x.isAllowedXRequest({ ...lookup, query: { ...lookup.query, until_id: recent(30, 7) } }, SELF.selfId)).toBe(false);
  });
  it('the allowlist refuses an until_id that is not an id, has no lower bound, or is not above it', () => {
    const base = { ...mentions, query: { ...mentions.query } };
    expect(x.isAllowedXRequest({ ...base, query: { ...base.query, until_id: 'abc' } }, SELF.selfId)).toBe(false);
    const { start_time: _s, ...noLower } = base.query;
    expect(x.isAllowedXRequest({ ...base, query: { ...noLower, until_id: recent(30, 8) } }, SELF.selfId)).toBe(false);
    const since = recent(30, 9);
    expect(x.isAllowedXRequest({ ...base, query: { ...noLower, since_id: since, until_id: since } }, SELF.selfId)).toBe(false);
    expect(x.isAllowedXRequest({ ...base, query: { ...noLower, since_id: since, until_id: recent(10, 9) } }, SELF.selfId)).toBe(true);
  });
  it('the oldest id of an answer', () => {
    expect(x.xOldestId({ data: [{ id: '200' }, { id: '150' }, { id: 'x' }, {}] })).toBe('150');
    expect(x.xOldestId({})).toBeUndefined();
  });
});
