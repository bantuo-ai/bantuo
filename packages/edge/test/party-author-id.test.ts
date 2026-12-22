import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { x } from '@bantuo/packs';
import { MemorySecrets, SECRET, storeKey } from '../src/secrets.ts';
import { sweep } from '../src/sweep.ts';
import { xPack } from '../src/x-read.ts';
import { partyDigest } from '../src/excerpt.ts';
import { contentHashInput, partyIndexInput, Store } from '../src/store.ts';
import { rig, type Rig } from './harness.ts';

/**
 * Party keys P1 (12/20): an X party's numeric author id rides on the digest (`party.authorId`) only when the ledger's
 * sweep plan says `capabilities.partyAuthorId` (a ledger built before the field refuses the whole post: bodies are
 * strict). It changes no content hash, no item ref and no party index: nothing stored is re-observed. Every value is made up.
 */
const NOW = x.PLANTED_X_NOW;
const SELF = x.PLANTED_X_SELF;
const SETTINGS = { userId: SELF.selfId, handle: SELF.selfHandle, monthlyCapUsd: 10 };
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAFakeBearerTokenForTests0123456789';
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
function answerFor(url: URL): unknown {
  if (url.pathname.endsWith('/quote_tweets')) return { meta: { result_count: 0 } };
  if (url.pathname === '/2/tweets') return x.PLANTED_X_RESPONSES.find((r) => r.read === 'mentions')!.answer;
  if (url.pathname.endsWith('/tweets')) return url.searchParams.get('exclude') === 'retweets' ? x.PLANTED_X_OWN_REPLIES.answer : x.PLANTED_X_RESPONSES.find((r) => r.read === 'own-posts')!.answer;
  return x.PLANTED_X_RESPONSES.find((r) => r.read === (url.pathname.endsWith('/mentions') ? 'mentions' : 'search'))!.answer;
}
const fakeFetch = (async (input: string | URL | Request) => json(answerFor(new URL(String(input))))) as typeof fetch;
type Party = { name?: string; handle?: string; profileUrl?: string; authorId?: string };
const storeFile = (x: Rig) => join(x.config.dataDir, 'store.sqlite');
const postedItems = (r: Rig) => r.api.requests.filter((q) => q.path === '/v1/items')
  .flatMap((q) => (JSON.parse(q.raw) as { items: Array<{ externalRef: string; contentHash: string; party: Party }> }).items);

describe('X author id on the wire', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const run = async (caps: boolean) => {
    r = await rig({ config: { x: SETTINGS }, api: caps ? { partyAuthorId: true } : {} });
    (r.secrets as MemorySecrets).set(SECRET.xToken, TOKEN);
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    await sweep({ config: r.config, secrets: r.secrets, pack: xPack, now: () => NOW, xFetch: fakeFetch, backupExclude: () => ({ status: 'excluded' }) });
    return postedItems(r);
  };

  it('GUARD: without the capability no digest carries authorId; with it every X digest does, digits only', async () => {
    const off = await run(false);
    expect(off.length).toBeGreaterThan(0);
    expect(off.every((i) => !('authorId' in i.party))).toBe(true);
    await r!.close(); r = undefined;
    const on = await run(true);
    expect(on.length).toBe(off.length);
    expect(on.every((i) => typeof i.party.authorId === 'string' && /^[1-9][0-9]*$/.test(i.party.authorId))).toBe(true);
  });

  it('turning the capability on re-observes nothing already stored: the second sweep reads the same posts, all unchanged, none posted', async () => {
    const first = await run(false);
    expect(first.length).toBeGreaterThan(0);
    (r!.api as unknown as { opts: { partyAuthorId?: boolean } }).opts.partyAuthorId = true;
    const before = r!.api.requests.length;
    const rep = await sweep({ config: r!.config, secrets: r!.secrets, pack: xPack, now: () => new Date(NOW.getTime() + 60_000), xFetch: fakeFetch, backupExclude: () => ({ status: 'excluded' }) });
    const again = r!.api.requests.slice(before).filter((q) => q.path === '/v1/items')
      .flatMap((q) => (JSON.parse(q.raw) as { items: unknown[] }).items);
    // Not vacuous: the same posts were read again, and each was unchanged.
    expect(rep.items.unchanged).toBe(first.length);
    expect(rep.items.new + rep.items.changed).toBe(0);
    expect(again).toHaveLength(0);
  });

  it('an item stored by a build before P1 (its party without authorId) re-read with one is unchanged', async () => {
    r = await rig();
    const key = await storeKey(r.secrets);
    const read = { kind: 'reply', externalRef: 'x-post:made-up-1', body: 'made-up words', party: { handle: 'madeup' }, deepLink: 'https://x.com/madeup_a/status/1', personWritten: true };
    const flags = () => ({ triggerHits: [], firstOfKind: false, personWritten: true });
    const s = new Store(storeFile(r), key);
    try {
      expect(s.upsert('x', 'a'.repeat(64), read, flags, new Date())).toBe('new');
      expect(s.upsert('x', 'a'.repeat(64), { ...read, party: { handle: 'madeup', authorId: '42' } }, flags, new Date())).toBe('unchanged');
    } finally { s.close(); }
  });

  it('partyDigest drops a malformed author id, and sends none without the switch', () => {
    const p = { handle: 'madeup', authorId: '42' };
    expect(partyDigest(p, ['x.com'])).toEqual({ handle: 'madeup' });
    expect(partyDigest(p, ['x.com'], { authorId: true })).toEqual({ handle: 'madeup', authorId: '42' });
    expect(partyDigest({ handle: 'madeup', authorId: '@42' }, ['x.com'], { authorId: true })).toEqual({ handle: 'madeup' });
  });

  it('the content hash input and the party index do not read the author id', () => {
    const a = { kind: 'reply', body: 'made-up words', party: { handle: 'madeup' } };
    const b = { ...a, party: { handle: 'madeup', authorId: '42' } };
    expect(contentHashInput(b)).toEqual(contentHashInput(a));
    expect(partyIndexInput(b.party)).toBe(partyIndexInput(a.party));
  });
});
