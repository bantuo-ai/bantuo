import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalize, hashCanonical, manifestHash, receiptsChainBreak, type ItemDigest, type ReceiptsFile, type ReceiptsRow } from '@bantuo/core';
import { linkedin, linkedinPack, type ChannelPack, type PageRead } from '@bantuo/packs';
import { contentHashStatusText, main, summary, USAGE } from '../src/cli.ts';
import { contentKey, keyedContentHash, refKey } from '../src/crypto.ts';
import { Journal, JOURNAL_FILE } from '../src/journal.ts';
import { SECRET, storeKey, type SecretStore } from '../src/secrets.ts';
import { settledBefore } from '../src/settled-log.ts';
import { contentHashStatus, itemContentHash, registerStoreBuild, Store, unkeyedItemContentHash, type HashedRead } from '../src/store.ts';
// GAP-198(e) fix round 1: a raw connection that writes a sealed column of a scheme-2 store must say it is this build
// (`registerStoreBuild`); the tests here tamper with or stand in for rows on purpose, behind that guard.
import { sweep, type SweepReport } from '../src/sweep.ts';
import { CONTENT_HASH_UNKEYED_LINE, EDGE_CONTENT_UNKEYED, unkeyedWritesNotice, witnessUnkeyedOwedLine, WitnessSession, type WitnessStore } from '../src/witness.ts';
import { fakeSeatOf } from './fake-api.ts';
import { clearColumns, guessAttack, rawBytes, rawGuessAttack, rawNeedles, unkeyedGuesses } from './guess-attack.ts';
import { plantedItems, rig, type Rig, type Scenario } from './harness.ts';
import { sdescribe } from './shard.ts';

/**
 * The keyed content hash (12/7), the edge's side: the construction, the store's move to it,
 * what is sent and when, every path a row first read before the keyed build can take to a
 * witnessed request, the status command, and the guessing test. The ledger is the edge's
 * fake, which has the real ledger's gate (`fake-api.ts`); the same rules run against the
 * REAL ledger in the ledger's own tests. Every id, hash and text is made up. Every test
 * marked GUARD was run with its guard taken out on purpose and seen to fail (the table is in
 * the PR).
 *
 * "The old build" in these tests is this build with its keyed hash turned back into the
 * unkeyed one for the length of a sweep (`oldBuild`), against a ledger that does not take the
 * keyed word, and its store is that sweep's store with the scheme column dropped
 * (`toOldStore`): the file a store made before this change is.
 */

let r: Rig | undefined;
afterEach(async () => { vi.restoreAllMocks(); await r?.close(); r = undefined; });

const ON = { witness: { enabled: true } };
const ONE_TRY = { post: { tries: 1, backoffMs: 0 } };
type Post = Extract<ReceiptsRow, { kind: 'post' }>;
const storeFile = (x: Rig) => join(x.config.dataDir, 'store.sqlite');
async function withStore<T>(x: Rig, fn: (s: Store) => T): Promise<T> {
  const s = new Store(storeFile(x), await storeKey(x.secrets));
  try { return fn(s); } finally { s.close(); }
}
const journalOf = (x: Rig): ReceiptsFile => {
  const j = Journal.open(x.config.dataDir, { readOnly: true })!;
  try { return j.export(); } finally { j.close(); }
};
const posts = (f: ReceiptsFile, route?: string) => f.rows.filter((x): x is Post => x.kind === 'post' && (route === undefined || x.route === route));
const sent = (x: Rig, path: string, from = 0) => x.api.requests.slice(from).filter((q) => q.method === 'POST' && q.path === path).map((q) => JSON.parse(q.raw) as Record<string, any>);
const digestsOf = (x: Rig, from = 0) => sent(x, '/v1/items', from).flatMap((b) => b['items'] as ItemDigest[]);
const paths = (x: Rig, from = 0) => x.api.requests.slice(from).map((q) => `${q.method} ${q.path}`);
const cli = async (x: Rig, argv: string[], secrets: () => SecretStore = () => x.secrets) => {
  const out: string[] = []; const err: string[] = [];
  const cfgFile = join(x.dir, 'edge-config.json');
  writeFileSync(cfgFile, JSON.stringify(x.config));
  const code = await main([...argv, '--config', cfgFile], { out: (s) => out.push(s), err: (s) => err.push(s), secrets });
  return { code, out: out.join(''), err: err.join('') };
};

/** The build before the keyed hash, for the length of `fn`: every hash it makes is the unkeyed one. */
async function oldBuild<T>(fn: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(Store.prototype, 'keyedHash').mockImplementation((_key: string, raw: HashedRead) => unkeyedItemContentHash(raw));
  try { return await fn(); } finally { spy.mockRestore(); }
}
/** Everything the keyed build added to the store's schema, taken out again. */
const OLD_STORE_SQL = 'drop trigger if exists item_unkeyed_writer; alter table item drop column hash_scheme; alter table item drop column hash_rev; drop table if exists store_meta;';
/**
 * GAP-198(e): the store's KEY SCHEME is kept through `OLD_STORE_SQL` (a meta table holding that one row). It says which
 * key this file's rows were sealed and indexed under, and taking out the keyed hash's schema does not change that. (A
 * file a build before the keyed hash really wrote is scheme 1 throughout; the scheme-1 path is pinned value for value in
 * `gap-198e-subkeys.test.ts`.)
 */
function toOldSql(db: DatabaseSync) {
  const scheme = (db.prepare(`select v from store_meta where k = 'key_scheme'`).get() as { v: string } | undefined)?.v ?? '1';
  db.exec(OLD_STORE_SQL);
  db.exec('create table store_meta (k text primary key, v text not null)');
  db.prepare(`insert into store_meta (k, v) values ('key_scheme', ?)`).run(scheme);
}
/** The store file as the build before the keyed hash left it: no scheme column, no revision column, no trigger, no meta table. The next open of it by this build is its migration. */
function toOldStore(x: Rig) {
  const db = new DatabaseSync(storeFile(x)); registerStoreBuild(db);
  try { toOldSql(db); } finally { db.close(); }
}
/** The ledger is brought up to the build that takes the keyed word (and, when it witnesses, has the gate). */
const upgradeLedger = (x: Rig) => { x.api.opts = { ...x.api.opts, noContentKeyed: false }; };
/** A ledger built before the keyed word. */
const OLD_LEDGER = { noContentKeyed: true };
/** The item rows' clear hash columns, straight from the file. */
function hashColumns(x: Rig): Array<{ key: string; content_hash: string; hash_scheme: number | null; state: string }> {
  const db = new DatabaseSync(storeFile(x), { readOnly: true });
  try {
    const has = (db.prepare('pragma table_info(item)').all() as Array<{ name: string }>).some((c) => c.name === 'hash_scheme');
    return (db.prepare(`select key, content_hash, ${has ? 'hash_scheme' : 'null as hash_scheme'}, state from item order by key`).all() as Array<{ key: string; content_hash: string; hash_scheme: number | null; state: string }>).map((q) => ({ ...q }));
  } finally { db.close(); }
}
/** A status with these counts (and nothing owed to the file itself), for the text it prints. */
const counts = (o: { items: number; keyed: number; unkeyed: number; owed: number; watched: number }) => ({ ...o, supersededOwed: 0, supersededWatched: 0, keyedSince: null, scrubOwed: false });
/** Every hash someone with the planted texts and no key can make. */
const guessable = () => new Set<string>(plantedItems().flatMap(unkeyedGuesses));
/** The planted items as THIS rig's sweep reads them (its refs are keyed under its store key). */
const itemsOf = async (x: Rig) => plantedItems(refKey(await storeKey(x.secrets)));
/** A later sweep that has something new to post: one invitation's text changes. */
const changeOne = (x: Rig, word: string) => {
  const url = linkedin.URLS.invitations;
  x.scenario.pages![url] = { ...linkedin.PLANTED_PAGES[url]!, pageText: linkedin.PLANTED_PAGES[url]!.pageText.replace('Happy to share what we tried', `${word} to share what we tried`) };
};

// ── The construction ────────────────────────────────────────────────────────────────

sdescribe('the keyed content hash: how it is made', () => {
  const K = Buffer.alloc(32, 9);
  const raw = { kind: 'comment', body: 'A made-up comment about a made-up post.' };

  it('GUARD: it is HMAC-SHA-256 three deep (store key, then the item, then the content), under the three labels, over the canonical form: made here by hand and compared', () => {
    const byHand = (storeKeyBytes: Buffer, key: string, value: unknown) => {
      const ck = createHmac('sha256', storeKeyBytes).update('bantuo/edge/content-key/v1').digest();
      const sub = createHmac('sha256', ck).update(`bantuo/edge/content-item/v1\n${key}`).digest();
      return createHmac('sha256', sub).update(`bantuo/content/v2\n${canonicalize(value)}`).digest('hex');
    };
    expect(contentKey(K).toString('hex')).toBe(createHmac('sha256', K).update('bantuo/edge/content-key/v1').digest('hex'));
    expect(itemContentHash(contentKey(K), 'linkedin|ref-1', raw)).toBe(byHand(K, 'linkedin|ref-1', raw));
    expect(itemContentHash(contentKey(K), 'linkedin|ref-1', raw)).toMatch(/^[0-9a-f]{64}$/);
    // With a change basis the hash covers the basis, not the body: the canonical form of {kind, basis}.
    const dm = { kind: 'dm', body: 'Gray Stub\n\n9:10 AM\n\nCan we talk Friday?\n\n1', changeBasis: ['Gray Stub', 'Can we talk Friday?'] };
    expect(itemContentHash(contentKey(K), 'linkedin|dm-1', dm)).toBe(byHand(K, 'linkedin|dm-1', { kind: 'dm', basis: dm.changeBasis }));
    // The content key is the store key's, under its own label: not the store key itself, not the ref key.
    expect(itemContentHash(K, 'linkedin|ref-1', raw)).not.toBe(itemContentHash(contentKey(K), 'linkedin|ref-1', raw));
    expect(contentKey(K).equals(refKey(K))).toBe(false);
    // The store makes the same value for a read.
    const s = new Store(':memory:', K);
    try { expect(s.keyedHash('linkedin|ref-1', raw)).toBe(byHand(K, 'linkedin|ref-1', raw)); } finally { s.close(); }
  });

  it('GUARD: another store key gives another hash; the same text under two items gives two hashes; and neither is a hash the text alone gives', () => {
    const a = itemContentHash(contentKey(K), 'linkedin|ref-1', raw);
    expect(itemContentHash(contentKey(Buffer.alloc(32, 8)), 'linkedin|ref-1', raw)).not.toBe(a);
    expect(itemContentHash(contentKey(K), 'linkedin|ref-2', raw)).not.toBe(a);
    expect(itemContentHash(contentKey(K), 'email|ref-1', raw)).not.toBe(a);
    expect(a).not.toBe(unkeyedItemContentHash(raw));
    expect(a).not.toBe(hashCanonical(raw));
    expect(a).not.toBe(createHash('sha256').update(canonicalize(raw)).digest('hex'));
    // The item's key is bound by its own step: text that begins with another item's key is not that item's text.
    expect(keyedContentHash(contentKey(K), 'a', Buffer.from('bc'))).not.toBe(keyedContentHash(contentKey(K), 'ab', Buffer.from('c')));
  });

  it('GUARD: the same key and the same content give the same hash after the store is closed and opened again, and a read of the same page is `unchanged`', async () => {
    r = await rig();
    const key = await storeKey(r.secrets);
    const file = storeFile(r);
    const read = { ...raw, externalRef: 'ref-1', party: { name: 'Avery Madeup' }, deepLink: 'https://www.linkedin.com/x', personWritten: false };
    const flags = () => ({ triggerHits: [], firstOfKind: false, personWritten: false });
    let first: string;
    {
      const s = new Store(file, key);
      try { expect(s.upsert('linkedin', 'a'.repeat(64), read, flags, new Date())).toBe('new'); first = s.get('linkedin|ref-1')!.contentHash; expect(s.get('linkedin|ref-1')!.hashScheme).toBe(2); } finally { s.close(); }
    }
    const s = new Store(file, key);
    try {
      expect(s.upsert('linkedin', 'a'.repeat(64), read, flags, new Date())).toBe('unchanged');
      expect(s.get('linkedin|ref-1')!.contentHash).toBe(first);
      expect(s.keyedHash('linkedin|ref-1', read)).toBe(first);
      expect(s.upsert('linkedin', 'a'.repeat(64), { ...read, body: `${read.body} More.` }, flags, new Date())).toBe('changed');
      expect(s.get('linkedin|ref-1')!.contentHash).not.toBe(first);
    } finally { s.close(); }
  });
});

// ── What a sweep sends ──────────────────────────────────────────────────────────────

sdescribe('what a sweep sends', () => {
  it('GUARD: every new item is hashed keyed and stored as scheme 2; the word `contentKeyed: true` rides on its digest only when the plan says the ledger takes it', async () => {
    r = await rig();
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const digests = digestsOf(r);
    expect(digests).toHaveLength(10);
    // The hash each digest carries is the one made under this store's key for this item and this read, and nothing the text alone gives.
    const ck = contentKey(await storeKey(r.secrets));
    const want = new Map((await itemsOf(r)).map((i) => [i.externalRef, itemContentHash(ck, `linkedin|${i.externalRef}`, i)]));
    for (const d of digests) {
      expect(d.contentHash).toBe(want.get(d.externalRef));
      expect(guessable().has(d.contentHash)).toBe(false);
      expect(d.contentKeyed).toBe(true);
    }
    expect(hashColumns(r).map((q) => q.hash_scheme)).toEqual(Array.from({ length: 10 }, () => 2));
    // The rulings carry the same keyed hashes, and the ledger took them against the items'.
    expect(r.api.rulings).toHaveLength(7);
    for (const q of r.api.rulings as Array<{ contentHash: string }>) expect(digests.some((d) => d.contentHash === q.contentHash)).toBe(true);
    // The fake ledger kept the word with each item, as the real one writes it on the event.
    expect([...r.api.items.values()].every((i) => i.contentKeyed === true)).toBe(true);
    await r.close();

    // A ledger built before the word: its plan does not say it takes it, and it refuses a body with a key it does not know.
    r = await rig({ api: OLD_LEDGER });
    const old = await r.run();
    expect(old.status).toBe('ok');
    expect(old.stops).toEqual([]);
    expect(digestsOf(r)).toHaveLength(10);
    for (const d of digestsOf(r)) { expect('contentKeyed' in d).toBe(false); expect(guessable().has(d.contentHash)).toBe(false); }
    expect(r.api.requests.map((q) => q.raw).join('\n')).not.toContain('contentKeyed');
    expect(r.api.rulings).toHaveLength(7);
  });

  it('GUARD: the word is only ever on a keyed hash: a row still on its unkeyed hash that is sent (put in line here by hand; no path of this build sends one) goes with the hash it has and NO word (the key is left out, never sent as `false`)', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    toOldStore(r);
    upgradeLedger(r);
    // The migration, then one held row back in line WITHOUT its re-keying (the file is changed directly, as nothing in the edge does).
    const key = await withStore(r, (s) => s.keysInState('held')[0]!);
    const db = new DatabaseSync(storeFile(r)); registerStoreBuild(db);
    try { db.prepare(`update item set item_id = null, state = 'extracted' where key = ?`).run(key); } finally { db.close(); }
    const was = hashColumns(r).find((q) => q.key === key)!;
    expect([was.hash_scheme, guessable().has(was.content_hash)]).toEqual([1, true]);
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const digests = digestsOf(r, before);
    expect(digests).toHaveLength(1);
    expect(Object.keys(digests[0]!)).not.toContain('contentKeyed');
    expect(digests[0]!.contentHash).toBe(was.content_hash);
    expect(r.api.requests.slice(before).map((q) => q.raw).join('\n')).not.toContain('contentKeyed');
    expect(hashColumns(r).find((q) => q.key === key)).toMatchObject({ content_hash: was.content_hash, hash_scheme: 1 });
    expect(r.api.items.get(key)!.contentKeyed).toBeUndefined();
  });

  it.each([[false], [true]])('GUARD: the ledger says it does not know an item (`UNKNOWN_ITEM` on its hold): a row still on its unkeyed hash is re-keyed BEFORE it is sent again, and goes with the word (witnessing: %s)', async (witnessing) => {
    // The old build posted the items; its holds post never got through, so three rows wait to have their hold raised.
    r = await rig({ config: ONE_TRY, api: { ...OLD_LEDGER, ...(witnessing ? { witness: {} } : {}), failFirst: { '/v1/holds': 1 } } });
    await oldBuild(() => r!.run());
    toOldStore(r);
    upgradeLedger(r);
    // (Witnessing starts with three unkeyed rows that owe a hold: the person has said they accept that; see the refusal's own test.)
    if (witnessing) r.config = { ...r.config, witness: { enabled: true, startWithUnkeyedOwed: true, copyGuard: false } };
    const waiting = hashColumns(r).filter((q) => q.state === 'posted');
    expect(waiting).toHaveLength(3);
    // This build raises the holds; the ledger answers that it does not know the items.
    r.api.opts = { ...r.api.opts, rejectHolds: true };
    const refusedSweep = await r.run();
    expect(refusedSweep.holdsRequeued).toBe(3);
    const requeued = hashColumns(r).filter((q) => waiting.some((w) => w.key === q.key));
    // Re-keyed there and then, from this sweep's read of each row; nothing was sent for it yet.
    const ck = contentKey(await storeKey(r.secrets));
    const reads = new Map((await itemsOf(r)).map((i) => [`linkedin|${i.externalRef}`, i]));
    for (const q of requeued) expect([q.state, q.hash_scheme, q.content_hash]).toEqual(['extracted', 2, itemContentHash(ck, q.key, reads.get(q.key)!)]);
    expect(hashColumns(r).filter((q) => q.hash_scheme === 1)).toHaveLength(7);
    // The next sweep sends them: keyed, with the word, and their holds are raised.
    r.api.opts = { ...r.api.opts, rejectHolds: false };
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const digests = digestsOf(r, before);
    expect(digests.map((d) => `linkedin|${d.externalRef}`).sort()).toEqual(requeued.map((q) => q.key).sort());
    for (const d of digests) { expect(d.contentKeyed).toBe(true); expect(guessable().has(d.contentHash)).toBe(false); }
    expect(r.api.witnessRefused).not.toContain('CONTENT_HASH_UNKEYED');
    expect(rep.holds).toBe(3);
    expect((await r.run()).items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
  });

  it('the fake ledger built before the word refuses a digest that carries it (as a strict body does): that is why the word waits for the plan', async () => {
    r = await rig({ api: OLD_LEDGER });
    const res = await fetch(`${r.api.url}/v1/packs`, { method: 'POST', body: JSON.stringify({ manifest: linkedinPack.manifest }) });
    expect(res.status).toBe(200);
    const d = { channel: 'linkedin', kind: 'invite', manifestHash: manifestHash(linkedinPack.manifest), externalRef: 'made-up', deepLink: 'https://www.linkedin.com/x', contentHash: 'b'.repeat(64), party: {}, receivedAt: '2026-12-01T10:00:00.000Z', triggerHits: [], firstOfKind: false, personWritten: false, spans: [] };
    expect((await fetch(`${r.api.url}/v1/items`, { method: 'POST', body: JSON.stringify({ items: [{ ...d, contentKeyed: true }] }) })).status).toBe(400);
    expect((await fetch(`${r.api.url}/v1/items`, { method: 'POST', body: JSON.stringify({ items: [d] }) })).status).toBe(200);
  });
});

// ── The store's move to keyed hashes ────────────────────────────────────────────────

sdescribe('the one-time migration of a store made before the keyed hash', () => {
  const K = Buffer.alloc(32, 5);
  const H = 'a'.repeat(64);
  const flags = () => ({ triggerHits: [], firstOfKind: false, personWritten: false });
  const read = (ref: string, body = `Body of ${ref}, made up.`) => ({ kind: 'dm', externalRef: ref, body, party: { name: `Party ${ref}` }, deepLink: 'https://www.linkedin.com/messaging/', personWritten: true });
  const ruling = (contentHash: string) => ({ ruling: { contentHash, decisionType: 'dm.reply', answer: 'null', wouldBe: 'reply', reason: 'made up', tuple: {} } as never, claudeCodeVersion: null });
  const thread = (n: number) => ({ threadId: `2-thread-${n}`, participant: `Party ${n}`, participantHref: `https://profile.example/party-${n}/`, startMissing: false, messages: [{ speaker: 'other' as const, day: 'TODAY', time: '7:07 AM', text: `Made-up message ${n}` }] });
  const watch = (s: Store, key: string, id: string) => {
    const it = s.get(key)!;
    s.addWatch({ rulingId: id.repeat(64), itemKey: key, itemId: it.itemId!, kind: it.kind, manifestHash: H, contentHash: it.contentHash, sweepId: 'earlier', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
      { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
  };
  /** A store as the old build left it, with a row in every state the code can leave one in. */
  async function oldStore(file: string, o: { witnessed: boolean }) {
    await oldBuild(async () => {
      const s = new Store(file, K);
      try {
        const up = (ref: string) => { s.upsert('linkedin', H, read(ref), flags, new Date()); return `linkedin|${ref}`; };
        const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
        up('new');                                                              // read, nothing more
        const ex = up('extracted'); s.setExtract(ex, { ok: false, reason: 'made up' });   // extracted, its post never answered
        s.mergeThread(ex, thread(1), new Date()); s.threadStoredFor(ex, s.get(ex)!.contentHash);
        const po = up('posted'); s.setExtract(po, { ok: false, reason: 'made up' }); s.setPosted(po, id(1));
        s.mergeThread(po, thread(2), new Date()); s.threadStoredFor(po, s.get(po)!.contentHash);
        const ru = up('ruled'); s.setPosted(ru, id(2)); s.setRuling(ru, ruling(s.get(ru)!.contentHash)); watch(s, ru, 'c');
        const dn = up('done'); s.setPosted(dn, id(3)); s.setRuling(dn, ruling(s.get(dn)!.contentHash)); s.setState(dn, 'done'); watch(s, dn, 'd');
        const st = up('stale'); s.setExtract(st, { ok: false, reason: 'made up' }); s.setState(st, 'done');   // the ledger answered `stale` or `duplicate`: done, with no id
        const hl = up('held-local'); s.setExtract(hl, { ok: false, reason: 'made up' }); s.setState(hl, 'held');
        const ch = up('changed'); s.setPosted(ch, id(4)); s.setRuling(ch, ruling(s.get(ch)!.contentHash)); s.setState(ch, 'done'); watch(s, ch, 'e');
        s.upsert('linkedin', H, read('changed', 'A newer body, made up.'), flags, new Date());                // changed since: its new observation was never posted
        const fg = up('forgotten'); s.setExtract(fg, { ok: false, reason: 'made up' }); s.setPosted(fg, id(5)); s.forgetPosted(fg);   // the ledger said it did not know the id
        if (o.witnessed) {
          s.enableWitness();
          const rq = up('requeued'); s.witnessFix(rq, '1'.repeat(64), null, null); s.setPosted(rq, id(6)); s.setRuling(rq, ruling(s.get(rq)!.contentHash)); s.setState(rq, 'done');
          s.witnessRequeueByNonce('1'.repeat(64));                              // a restore: sent again, its ruling kept, no ledger id
          const op = up('open'); s.setExtract(op, { ok: false, reason: 'made up' }); s.witnessFix(op, '2'.repeat(64), null, null);   // in a journaled request with no answer
        }
      } finally { s.close(); }
    });
    const db = new DatabaseSync(file); registerStoreBuild(db);
    try { toOldSql(db); } finally { db.close(); }
  }
  const rows = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return Object.fromEntries((db.prepare('select key, content_hash, hash_scheme, state, item_id from item').all() as Array<Record<string, any>>).map((q) => [String(q['key']).slice('linkedin|'.length), { hash: q['content_hash'], scheme: q['hash_scheme'], state: q['state'], id: q['item_id'] }])); } finally { db.close(); }
  };
  const before = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return Object.fromEntries((db.prepare('select key, content_hash from item').all() as Array<Record<string, any>>).map((q) => [String(q['key']).slice('linkedin|'.length), String(q['content_hash'])])); } finally { db.close(); }
  };

  it.each([[true], [false]])('GUARD: only a row nothing outside this machine holds a hash for is re-keyed; every other row keeps its hash, scheme 1 (a store that witnessed: %s)', async (witnessed) => {
    r = await rig();
    const file = join(r.dir, 'old-store.sqlite');
    await oldStore(file, { witnessed });
    const was = before(file);
    for (const [ref, h] of Object.entries(was)) expect(h).toBe(hashCanonical({ kind: 'dm', body: ref === 'changed' ? 'A newer body, made up.' : `Body of ${ref}, made up.` }));
    // The first open by this build is the migration.
    const s = new Store(file, K);
    let now: ReturnType<typeof rows>;
    try {
      now = rows(file);
      const rekeyed = ['new', 'extracted', 'changed', 'forgotten'];
      const kept = ['posted', 'ruled', 'done', 'stale', 'held-local', ...(witnessed ? ['requeued', 'open'] : [])];
      expect(Object.keys(now).sort()).toEqual([...rekeyed, ...kept].sort());
      for (const ref of rekeyed) {
        const it = s.get(`linkedin|${ref}`)!;
        expect([ref, it.hashScheme, it.contentHash]).toEqual([ref, 2, itemContentHash(contentKey(K), `linkedin|${ref}`, { kind: 'dm', body: it.body })]);
        expect(it.contentHash).not.toBe(was[ref]);
        // Nothing else of the row moved.
        expect([it.itemId, it.ruling]).toEqual([null, null]);
      }
      for (const ref of kept) expect([ref, now[ref]!.scheme, now[ref]!.hash]).toEqual([ref, 1, was[ref]]);
      // Every copy of a hash still equals its row's: the thread read of the re-keyed row moved with it, the others stayed.
      expect(s.getThread('linkedin|extracted')!.readFor).toBe(s.get('linkedin|extracted')!.contentHash);
      expect(s.getThread('linkedin|posted')!.readFor).toBe(was['posted']);
      const superseded = 'e'.repeat(64);
      for (const w of s.watches('all')) if (w.rulingId !== superseded) expect(w.contentHash).toBe(s.get(w.itemKey)!.contentHash);
      // The watch of the ruling made on the 'changed' row's EARLIER text held that text's unkeyed hash. Its row is on
      // another hash: the watch is superseded, and its copy is replaced by a keyed stand-in. The old hash is in no byte of the file.
      const earlier = hashCanonical({ kind: 'dm', body: 'Body of changed, made up.' });
      const stood = s.watches('all').find((w) => w.rulingId === superseded)!;
      expect(stood.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect([stood.contentHash === earlier, stood.contentHash === s.get(stood.itemKey)!.contentHash, stood.state]).toEqual([false, false, 'watching']);
      expect(rawBytes(file).concat(rawBytes(`${file}-wal`)).some((f) => f.bytes.includes(Buffer.from(earlier)))).toBe(false);
      for (const ref of ['ruled', 'done', ...(witnessed ? ['requeued'] : [])]) expect(s.get(`linkedin|${ref}`)!.ruling!.ruling.contentHash).toBe(was[ref]);
      // A store that never witnessed is given nothing of the witness.
      expect(s.witnessed()).toBe(witnessed);
      expect(s.contentHashStatus()).toMatchObject({ items: witnessed ? 11 : 9, keyed: 4, unkeyed: witnessed ? 7 : 5, owed: witnessed ? 4 : 2, watched: 1 });
    } finally { s.close(); }
    // Once: a second and a third open change nothing.
    const bytes = () => JSON.stringify(rows(file));
    const after = bytes();
    for (let i = 0; i < 2; i++) { const again = new Store(file, K); again.close(); expect(bytes()).toBe(after); }
  });

  it('GUARD: the migration is one transaction: a store it could not finish on is left with no scheme column and its hashes as they were, and the next open does it whole', async () => {
    r = await rig();
    const file = join(r.dir, 'old-store.sqlite');
    await oldStore(file, { witnessed: false });
    const was = before(file);
    // Another store key cannot open the stored bodies: the re-keying of the first unanswered row throws.
    expect(() => new Store(file, Buffer.alloc(32, 6))).toThrow();
    const db = new DatabaseSync(file, { readOnly: true });
    try { expect((db.prepare('pragma table_info(item)').all() as Array<{ name: string }>).some((c) => c.name === 'hash_scheme')).toBe(false); } finally { db.close(); }
    expect(before(file)).toEqual(was);
    const s = new Store(file, K);
    try { expect(s.contentHashStatus().keyed).toBe(4); } finally { s.close(); }
  });

  it('GUARD: a store of rows the ledger holds, the same pages read again: all `unchanged`, no item posted, every hash column untouched; then a row that changes becomes scheme 2 and is sent with the word', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    expect(r.api.rulings).toHaveLength(7);
    toOldStore(r);
    upgradeLedger(r);
    const was = hashColumns(r);
    // What the old build left is what the text alone gives: every row's hash is guessable.
    expect(was.every((q) => guessable().has(q.content_hash))).toBe(true);
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs']);
    expect([rep.extracted, rep.rulings, rep.callsByStep.extractor, rep.callsByStep.ruler]).toEqual([0, 0, 0, 0]);
    expect(hashColumns(r)).toEqual(was.map((q) => ({ ...q, hash_scheme: 1 })));
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('10 item(s) in the store. 0 keyed under this machine\'s key; 10 not keyed');
    // One invitation's text changes.
    changeOne(r, 'Glad');
    const n = r.api.requests.length;
    const next = await r.run();
    expect(next.items).toEqual({ new: 0, changed: 1, unchanged: 9, dropped: 0 });
    const digests = digestsOf(r, n);
    expect(digests).toHaveLength(1);
    expect(digests[0]!.contentKeyed).toBe(true);
    const now = hashColumns(r);
    const moved = now.filter((q, i) => q.content_hash !== was[i]!.content_hash);
    expect(moved.map((q) => [q.hash_scheme, q.content_hash])).toEqual([[2, digests[0]!.contentHash]]);
    // The new hash is keyed: not what the new text alone gives (in either form).
    const changedBody = (await withStore(r, (s) => s.get(moved[0]!.key)))!;
    expect(changedBody.body).toContain('Glad to share');
    expect(unkeyedGuesses({ kind: changedBody.kind, body: changedBody.body })).not.toContain(changedBody.contentHash);
    expect(now.filter((q) => q.hash_scheme === 1)).toEqual(was.filter((q) => q.key !== moved[0]!.key).map((q) => ({ ...q, hash_scheme: 1 })));
    // And its ruling is taken against the keyed hash.
    expect(next.rulings).toBe(1);
    expect((r.api.rulings.at(-1) as { contentHash: string }).contentHash).toBe(digests[0]!.contentHash);
    expect(next.rejections).toEqual([]);
  });

  it('GUARD: rows the ledger never answered for are re-keyed by the migration and posted with the word; a DM row among them reads `changed` once (the stored row holds no change basis), and never again', async () => {
    r = await rig({ config: { ...ONE_TRY, reads: { maxPages: 3, maxThreads: 3 } }, api: { ...OLD_LEDGER, failFirst: { '/v1/items': 1 } } });
    const first = await oldBuild(() => r!.run());
    expect(first.stops.some((s) => s.includes('posting items failed'))).toBe(true);
    expect(first.threadsRead).toBe(2);
    toOldStore(r);
    upgradeLedger(r);
    expect(hashColumns(r).map((q) => q.state)).toEqual(Array.from({ length: 10 }, () => 'extracted'));
    expect(hashColumns(r).every((q) => guessable().has(q.content_hash))).toBe(true);
    // The migration alone (no sweep, no request): every row is re-keyed, and each stored thread read still stands for its row.
    const requests = r.api.requests.length;
    await withStore(r, (s) => {
      expect(s.contentHashStatus()).toMatchObject({ items: 10, keyed: 10, unkeyed: 0, owed: 0, watched: 0 });
      const withThread = s.rawRows().map((q) => String(q['key'])).filter((k) => s.getThread(k) !== null);
      expect(withThread).toHaveLength(2);
      for (const k of withThread) expect(s.getThread(k)!.readFor).toBe(s.get(k)!.contentHash);
    });
    expect(r.api.requests.length).toBe(requests);
    expect(hashColumns(r).some((q) => guessable().has(q.content_hash))).toBe(false);
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    // The four DM rows are hashed over name and preview from now on: one `changed` each, at the cost of one more extraction.
    expect(rep.items).toEqual({ new: 0, changed: 4, unchanged: 6, dropped: 0 });
    const digests = digestsOf(r).slice(10);
    expect(digests).toHaveLength(10);
    expect(digests.every((d) => d.contentKeyed === true && !guessable().has(d.contentHash))).toBe(true);
    expect(r.api.rulings).toHaveLength(7);
    const again = await r.run();
    expect(again.items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
  });
});

// ── The other uses of the hash, across the boundary ─────────────────────────────────

sdescribe('a row first read before the keyed build keeps working: its watch, its thread read, the no-reply rule', () => {
  const L = linkedin;
  type Pane = Parameters<typeof L.plantedThreadSearch>[0];
  type Row = { name: string; date: string; preview: string; unread?: boolean };
  const M4: ChannelPack = { ...linkedinPack, manifest: L.LINKEDIN_MANIFEST_0_4_0, startPages: () => [L.START_PAGES[2]!] };
  const T0 = Date.UTC(2026, 11, 1, 15, 0, 0, 250);
  const at = (h: number) => ({ now: () => new Date(T0 + h * 3600e3) });
  function listRead(rowsShown: Row[]): PageRead {
    const text = L.framed('', L.URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rowsShown.map((x) => `${x.name}\n\n${x.date}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${L.PLANTED_FOOTER}`);
    let n = 1;
    const links = [L.node(0, 'main', n++), L.node(1, 'heading', n++, 'Messaging'), L.node(1, 'list', n++), ...rowsShown.flatMap((x) => [
      L.node(2, 'listitem', n++), L.node(3, 'button', n++), L.node(4, 'generic', n++, x.name), L.node(4, 'generic', n++, x.date), L.node(4, 'generic', n++, L.cut(x.preview)),
      ...(x.unread ? [L.node(4, 'generic', n++, 'Unread messages')] : []),
    ])].join('\n');
    return { pageText: text, links, navigateResult: `Navigated to ${L.URLS.messaging}` };
  }
  const rowOf = (p: Pane): Row => { const last = p.messages[p.messages.length - 1]!; return { name: p.participant, date: last.time, preview: last.text.split('\n')[0]!, unread: true }; };
  const readRow = (p: Pane): Row => ({ ...rowOf(p), unread: false });
  const pagesOf = (panes: Pane[], shown: Row[]): NonNullable<Scenario['pages']> => ({
    [L.URLS.messaging]: listRead(shown), ...Object.fromEntries(panes.map((p) => [L.URLS.threadSearch(p.participant), L.plantedThreadSearch(p)])),
  });
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dayLabel = (ms: number) => { const d = new Date(ms); return `${MON[d.getMonth()]!} ${d.getDate()}`; };
  const dated = (p: Pane): Pane => ({ ...p, messages: p.messages.map((m) => (m.day === 'TODAY' ? { ...m, day: dayLabel(T0) } : m)) });
  const CAM: Pane = { participant: 'Cam Fictional', slug: 'cam-fictional-k3', headline: 'Works at Example 3', threadId: '2-dGhyZWFkLWsz', messages: [{ from: 'other', day: 'TODAY', time: '1:11 AM', text: 'Could we move the walkthrough to next week?' }] };
  const on = { reads: { maxPages: 3, maxThreads: 4 }, draft: { enabled: true }, outcomes: { enabled: true } };
  const outcomesSent = (x: Rig) => x.api.requests.filter((q) => q.path === '/v1/outcomes').flatMap((q) => (JSON.parse(q.raw) as { outcomes: Array<Record<string, unknown>> }).outcomes).map((o) => `${String(o['outcome'])}:${String(o['basis'])}`);

  it('GUARD: an item ruled by the old build, with an open watch: after the move the row is `unchanged`, its watch still stands on it, and `no-reply` is observed by the list and by the thread', async () => {
    r = await rig({ scenario: { pages: pagesOf([CAM], [rowOf(CAM)]) }, config: on, api: { ...OLD_LEDGER, outcomes: {} } });
    const first = await oldBuild(() => r!.run(M4, at(0)));
    expect([first.rulings, first.outcomes.watchesAdded]).toEqual([1, 1]);
    toOldStore(r);
    upgradeLedger(r);
    const was = hashColumns(r);
    expect(was).toHaveLength(1);
    // The row, its watch and its thread read all hold the one unkeyed hash (over the DM's name and preview).
    expect(was[0]!.content_hash).toBe(hashCanonical({ kind: 'dm', basis: ['Cam Fictional', 'Could we move the walkthrough to next week?'] }));
    // Four days on (the due date is three): the row is there, read, unchanged.
    r.scenario = { ...r.scenario, pages: pagesOf([dated(CAM)], [readRow(CAM)]) };
    const due = await r.run(M4, at(97));
    expect(due.items).toEqual({ new: 0, changed: 0, unchanged: 1, dropped: 0 });
    expect(hashColumns(r)).toEqual([{ ...was[0]!, hash_scheme: 1 }]);
    await withStore(r, (s) => {
      const it = s.get(was[0]!.key)!;
      const w = s.watches('all')[0]!;
      expect([it.hashScheme, w.contentHash, s.getThread(it.key)!.readFor, w.voided]).toEqual([1, it.contentHash, it.contentHash, false]);
    });
    expect(outcomesSent(r)).toEqual(['no-reply:list', 'no-reply:thread']);
    expect(due.outcomes.observed).toEqual({ 'dm:no-reply:list': 1, 'dm:no-reply:thread': 1 });
    // No item was posted again, and the outcome names the ruling the old build posted.
    expect(digestsOf(r)).toHaveLength(1);
    expect(due.rejections).toEqual([]);
  });

  it('GUARD: a ruling the old build made and could not post is posted by this build with the hash it was made on, and bound to the thread read stored for that hash', async () => {
    let refused = 0;
    r = await rig({ scenario: { pages: pagesOf([CAM], [rowOf(CAM)]) }, config: on, api: { ...OLD_LEDGER, outcomes: {}, rulings400: () => (refused++ === 0 ? { code: 'BAD_REQUEST', message: 'invalid body at: rulings.0.reason' } : null) } });
    const first = await oldBuild(() => r!.run(M4, at(0)));
    expect([first.rulings, first.threadsRead]).toEqual([0, 1]);
    toOldStore(r);
    upgradeLedger(r);
    const was = hashColumns(r);
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('1 of the unkeyed still owe the ledger a post');
    const second = await r.run(M4, at(1));
    expect([second.items.unchanged, second.rulings, second.draftsPosted]).toEqual([1, 1, 1]);
    expect(second.rejections).toEqual([]);
    // The ruling carries the row's (unkeyed) hash, which is the one the ledger holds for the item.
    expect((r.api.rulings[0] as { contentHash: string }).contentHash).toBe(was[0]!.content_hash);
    await withStore(r, (s) => {
      const w = s.watches('all')[0]!;
      expect(w.contentHash).toBe(was[0]!.content_hash);
      // Bound to the conversation: made only when the stored thread read is for the row's hash as it stands.
      expect(s.snapshot(w.rulingId)!.threadId).toBe(CAM.threadId);
    });
    expect((await cli(r, ['content-hash', 'status'])).out).toMatch(/0 of the unkeyed still owe the ledger a post[\s\S]*1 more of the unkeyed owe nothing now and have a ruling still watched/);
  });
  it('GUARD: when an unkeyed row\'s content changes, the thread read kept for its old content loses its copy of the unkeyed hash (it was already unusable), and the hash is in no byte of the store\'s files', async () => {
    r = await rig({ scenario: { pages: pagesOf([CAM], [rowOf(CAM)]) }, config: on, api: { ...OLD_LEDGER, outcomes: {} } });
    await oldBuild(() => r!.run(M4, at(0)));
    toOldStore(r);
    upgradeLedger(r);
    const was = hashColumns(r)[0]!;
    await withStore(r, (s) => expect(s.getThread(was.key)!.readFor).toBe(was.content_hash));
    // The other person writes again; this sweep reads no conversation (so nothing stores a new thread read over the old one).
    const again: Pane = { ...CAM, messages: [...CAM.messages, { from: 'other', day: 'TODAY', time: '6:16 AM', text: 'Or the week after, if that is easier?' }] };
    r.scenario = { ...r.scenario, pages: pagesOf([again], [rowOf(again)]) };
    r.config = { ...r.config, reads: { ...r.config.reads, maxThreads: 0 }, draft: { ...r.config.draft, enabled: false } };
    const rep = await r.run(M4, at(1));
    expect(rep.items.changed).toBe(1);
    expect(rep.threadsRead).toBe(0);
    const now = hashColumns(r)[0]!;
    expect([now.hash_scheme, now.content_hash === was.content_hash]).toEqual([2, false]);
    await withStore(r, (s) => expect(s.getThread(was.key)!.readFor).toBeNull());
    const sKey = await storeKey(r.secrets);
    // The WATCH of the ruling made on the old content is superseded: it is still there, still watching, and its copy of
    // the unkeyed hash is replaced by a keyed stand-in (64 hex, equal to no content hash).
    await withStore(r, (s) => {
      const watches = s.watches('all');
      expect(watches).toHaveLength(2);
      const [old, cur] = watches;
      expect([old!.contentHash === was.content_hash, old!.contentHash === now.content_hash, /^[0-9a-f]{64}$/.test(old!.contentHash), old!.state]).toEqual([false, false, true, 'watching']);
      expect(cur!.contentHash).toBe(now.content_hash);
      // The stand-in is KEYED: an HMAC under this store's key (made here by hand), so the old hash cannot be had back from it without the key.
      // GAP-198(e): a new store is on key scheme 2, so the key is the store key's `superseded` subkey (HKDF, made here by hand too).
      const sub = Buffer.from(hkdfSync('sha256', sKey, Buffer.from('bantuo/edge/store-key/hkdf-salt/v1'), Buffer.from('bantuo/edge/superseded-hash/v1'), 32));
      expect(old!.contentHash).toBe(createHmac('sha256', sub).update('bantuo/edge/index/v1\n').update(`superseded-content-hash/v1\n${was.content_hash}`).digest('hex'));
    });
    // So the old hash is in NO column and in no byte of the store's files.
    expect(clearColumns(storeFile(r))).not.toContain(was.content_hash);
    expect(rawBytes(r.config.dataDir, (f) => /\/store\.sqlite(-wal|-shm)?$/.test(f)).some((f) => f.bytes.includes(Buffer.from(was.content_hash)))).toBe(false);
    expect(rawGuessAttack([{ kind: 'dm', body: `Cam Fictional\n\n1:11 AM\n\n${CAM.messages[0]!.text}\n\n1`, changeBasis: ['Cam Fictional', CAM.messages[0]!.text], party: { name: 'Cam Fictional' } }],
      rawBytes(r.config.dataDir, (f) => /\/store\.sqlite(-wal|-shm)?$/.test(f)), { kinds: ['dm', 'invite', 'follower', 'comment'], itemKeys: [was.key] }).found).toBe(0);
    // And the status command's last line is now true of this store (the settled log of the old sweep aside).
    await withStore(r, (s) => expect(s.contentHashStatus()).toMatchObject({ unkeyed: 0, owed: 0, watched: 0 }));
  });

  it('GUARD: a superseded watch behaves as it did: the same three sweeps (a ruling, the other person writes again, the person answers) post the same outcomes for the same rulings whether the first sweep was the old build\'s or this one\'s', async () => {
    const again: Pane = { ...CAM, messages: [...CAM.messages, { from: 'other', day: 'TODAY', time: '6:16 AM', text: 'Or the week after, if that is easier?' }] };
    const answered: Pane = { ...again, messages: [...again.messages, { from: 'self', day: 'TODAY', time: '11:59 PM', text: 'The week after works. I will send a time.' }] };
    const selfRow = (p: Pane): Row => { const last = p.messages[p.messages.length - 1]!; return { name: p.participant, date: last.time, preview: `You: ${last.text.split('\n')[0]!}` }; };
    const story = async (firstByOldBuild: boolean) => {
      const x = await rig({ scenario: { pages: pagesOf([CAM], [rowOf(CAM)]) }, config: on, api: { ...(firstByOldBuild ? OLD_LEDGER : {}), outcomes: {} } });
      try {
        if (firstByOldBuild) { r = x; await oldBuild(() => x.run(M4, at(0))); toOldStore(x); upgradeLedger(x); } else await x.run(M4, at(0));
        x.scenario = { ...x.scenario, pages: pagesOf([again], [rowOf(again)]) };
        const second = await x.run(M4, at(1));
        x.scenario = { ...x.scenario, pages: pagesOf([answered], [selfRow(answered)]) };
        const third = await x.run(M4, at(3));
        const store = new Store(storeFile(x), await storeKey(x.secrets));
        try {
          const watches = store.watches('all');
          const nth = (rulingId: string) => watches.findIndex((w) => w.rulingId === rulingId);
          return {
            changed: [second.items.changed, third.items.changed], rulings: [second.rulings, third.rulings],
            watches: watches.map((w) => [w.state, w.voided, w.readClosed, w.contentHash === store.get(w.itemKey)!.contentHash]),
            outcomes: x.api.requests.filter((q) => q.path === '/v1/outcomes').flatMap((q) => (JSON.parse(q.raw) as { outcomes: Array<Record<string, string>> }).outcomes).map((o) => `${o['outcome']}:${o['basis']} for ruling ${nth(o['rulingId']!) + 1}`),
            observed: [second.outcomes.observed, third.outcomes.observed], rejected: [second.outcomes.rejected, third.outcomes.rejected],
          };
        } finally { store.close(); }
      } finally { await x.close(); if (r === x) r = undefined; }
    };
    const thisBuild = await story(false);
    const acrossTheMove = await story(true);
    // The story happened: two rulings, the first superseded by the second, and at least one outcome posted.
    expect(thisBuild.watches).toHaveLength(2);
    expect(thisBuild.watches[0]![1]).toBe(true);
    expect(thisBuild.outcomes.length).toBeGreaterThan(0);
    expect(acrossTheMove).toEqual(thisBuild);
  }, 120_000);

  it('GUARD (piece 5b, a leftover of the keyed-hash work): an outcome waiting for a SUPERSEDED ruling (made on the unkeyed content its item has since left) is owed: the status says so, and witnessing is not started until it is posted', async () => {
    const again: Pane = { ...CAM, messages: [...CAM.messages, { from: 'other', day: 'TODAY', time: '6:16 AM', text: 'Or the week after, if that is easier?' }] };
    r = await rig({ scenario: { pages: pagesOf([CAM], [rowOf(CAM)]) }, config: on, api: { witness: {}, ...OLD_LEDGER, outcomes: {} } });
    await oldBuild(() => r!.run(M4, at(0)));
    toOldStore(r);
    upgradeLedger(r);
    // The other person writes again: the row's content changes, so its hash is keyed from here on, and a second ruling is made.
    r.scenario = { ...r.scenario, pages: pagesOf([again], [rowOf(again)]) };
    r.config = { ...r.config, reads: { ...r.config.reads, maxThreads: 0 }, draft: { ...r.config.draft, enabled: false } };
    expect((await r.run(M4, at(1))).items.changed).toBe(1);
    const old = await withStore(r, (s) => s.watches('all')[0]!);
    expect([old.state, old.contentHash === hashColumns(r)[0]!.content_hash]).toEqual(['watching', false]);
    // No ROW is on an unkeyed hash, and nothing a row owes is left. The first ruling is still watched, under an id made from the unkeyed hash.
    await withStore(r, (s) => expect(s.contentHashStatus()).toMatchObject({ unkeyed: 0, owed: 0, watched: 0, supersededOwed: 0, supersededWatched: 1 }));
    const watched = (await cli(r, ['content-hash', 'status'])).out;
    expect(watched).toMatch(/1 ruling\(s\) of that sort \(made on content their item no longer has\) owe nothing now and are still watched for an outcome/);
    expect(watched).toContain('see the line(s) above for what still holds one');
    expect(watched).not.toContain('nothing in this data folder can be matched against a guessed text');
    // An outcome is observed for that ruling and waits to be posted: it names the ruling's id.
    const id = { rulingId: old.rulingId, outcome: 'replied', basis: 'thread' };
    await withStore(r, (s) => {
      s.addObs({ ...id, itemKey: old.itemKey, observedAt: '2026-12-01T17:00:00Z' });
      expect(s.contentHashStatus()).toMatchObject({ unkeyed: 0, owed: 0, supersededOwed: 1, supersededWatched: 0 });
    });
    const owed = (await cli(r, ['content-hash', 'status'])).out;
    expect(owed).toMatch(/1 outcome\(s\) are waiting to be posted for a ruling made on content its item no longer has/);
    expect(owed).toContain('Run sweeps until nothing above is owed, and only then turn witnessing on');
    // Witnessing is turned on: refused, with the count. Nothing is read or sent and no journal is made.
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: true } };
    const before = r.api.requests.length;
    const hello = await cli(r, ['hello']);
    expect([hello.code, hello.err]).toEqual([3, `refused: ${witnessUnkeyedOwedLine(1)}\n`]);
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan']);
    expect(Journal.state(r.config.dataDir)).toBe('missing');
    expect(r.api.receipts).toEqual([]);
    // Posted, it is owed no more, and witnessing starts.
    await withStore(r, (s) => { s.setObsState(id, 'posted'); expect(s.contentHashStatus()).toMatchObject({ supersededOwed: 0, supersededWatched: 1 }); });
    const started = await cli(r, ['hello']);
    expect([started.code, started.err]).toEqual([0, '']);
    expect(Journal.state(r.config.dataDir)).toBe('ok');
  });

  it('GUARD (piece 5b): a superseded ruling of an item first read by THIS build is not counted: its id was never made from an unkeyed hash', async () => {
    const again: Pane = { ...CAM, messages: [...CAM.messages, { from: 'other', day: 'TODAY', time: '6:16 AM', text: 'Or the week after, if that is easier?' }] };
    r = await rig({ scenario: { pages: pagesOf([CAM], [rowOf(CAM)]) }, config: { ...on, reads: { ...on.reads, maxThreads: 0 }, draft: { enabled: false } }, api: { outcomes: {} } });
    await r.run(M4, at(0));
    r.scenario = { ...r.scenario, pages: pagesOf([again], [rowOf(again)]) };
    expect((await r.run(M4, at(1))).items.changed).toBe(1);
    await withStore(r, (s) => {
      const watches = s.watches('all');
      expect(watches.map((w) => w.state)).toEqual(['watching', 'watching']);
      expect(watches[0]!.contentHash === s.get(watches[0]!.itemKey)!.contentHash).toBe(false);
      s.addObs({ rulingId: watches[0]!.rulingId, outcome: 'replied', basis: 'thread', itemKey: watches[0]!.itemKey, observedAt: '2026-12-01T17:00:00Z' });
      expect(s.contentHashStatus()).toMatchObject({ unkeyed: 0, owed: 0, watched: 0, supersededOwed: 0, supersededWatched: 0 });
    });
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('nothing in this data folder can be matched against a guessed text by a content hash');
  });
});

// ── Witnessing: no unkeyed row is sent as an observation ────────────────────────────

sdescribe('witnessing: a row first read before the keyed build is never sent as an observation', () => {
  const witnessedOld = async (o: { config?: Record<string, unknown>; api?: Record<string, unknown> } = {}) => rig({ config: { ...ON, ...o.config }, api: { witness: {}, ...OLD_LEDGER, ...o.api } });
  /** Everything a witnessed re-send must be: taken (never refused), with the word, and keyed. */
  const allKeyed = (x: Rig, from: number, n: number) => {
    const digests = digestsOf(x, from);
    expect(digests).toHaveLength(n);
    for (const d of digests) { expect(d.contentKeyed).toBe(true); expect(guessable().has(d.contentHash)).toBe(false); }
    expect(x.api.witnessRefused).not.toContain('CONTENT_HASH_UNKEYED');
    return digests;
  };

  it('a witnessing sweep of this build: every observation carries the word, in the request, in the journal and on the ledger', async () => {
    r = await rig({ config: ON, api: { witness: {} } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    allKeyed(r, 0, 10);
    const entries = posts(journalOf(r), '/v1/items').flatMap((p) => p.entries);
    expect(entries).toHaveLength(10);
    for (const e of entries) expect(e.type === 'item' && e.contentKeyed).toBe(true);
    expect(r.api.observations.map((o) => o.contentKeyed)).toEqual(Array.from({ length: 10 }, () => true));
    expect(receiptsChainBreak(journalOf(r))).toBeNull();
  });

  it('GUARD: the fake ledger has the real one\'s gate: a witnessed observation without the word is refused whole, and an unchanged item without it is not', async () => {
    r = await rig({ config: ON, api: { witness: {} } });
    await r.run();
    const hello = async () => (await (await fetch(`${r!.api.url}/v1/receipts`, { method: 'POST', headers: { authorization: `Bearer ${r!.token}` }, body: JSON.stringify({ witness: { post: crypto.randomUUID(), after: r!.api.receipts.at(-1)!.hash, edgeAt: '2026-12-01T10:00:00Z' } }) })).json() as { receipt: string }).receipt;
    const post = async (items: unknown[]) => fetch(`${r!.api.url}/v1/items`, { method: 'POST', headers: { authorization: `Bearer ${r!.token}` }, body: JSON.stringify({ items, witness: { post: crypto.randomUUID(), after: await hello(), edgeAt: '2026-12-01T10:00:00Z' } }) });
    const [d] = digestsOf(r);
    const { contentKeyed: _word, ...unmarked } = d!;
    const observed = r.api.observations.length;
    // The same content, no word: nothing is written, so nothing is refused.
    expect((await post([unmarked])).status).toBe(200);
    // Changed content, no word: refused whole, with the marked item beside it.
    const res = await post([{ ...unmarked, contentHash: 'c'.repeat(64) }, digestsOf(r)[1]]);
    expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([409, 'CONTENT_HASH_UNKEYED']);
    // A new item, no word: refused.
    expect((await post([{ ...unmarked, externalRef: 'another-made-up-ref', nonce: 'd'.repeat(64) }])).status).toBe(409);
    expect(r.api.observations).toHaveLength(observed);
    // With the word, the change is taken.
    expect((await post([{ ...d!, contentHash: 'c'.repeat(64) }])).status).toBe(200);
    expect(r.api.observations.at(-1)).toMatchObject({ observation: 2, contentKeyed: true });
  });

  it('GUARD: witnessing is NOT started while unkeyed items still owe a post: the sweep is refused with the count and the cure, nothing is read or sent and no journal is made; with the person\'s own override it starts, and the rulings go under receipts', async () => {
    let refused = 0;
    r = await rig({ api: { witness: {}, ...OLD_LEDGER, rulings400: () => (refused++ === 0 ? { code: 'BAD_REQUEST', message: 'invalid body at: rulings.0.reason' } : null) } });
    const first = await oldBuild(() => r!.run());
    expect(first.rulings).toBe(0);
    toOldStore(r);
    upgradeLedger(r);
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('7 of the unkeyed still owe the ledger a post');
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: true } };
    let before = r.api.requests.length;
    const calls = r.log().length;
    const no = await r.run();
    expect(no.status).toBe('refused');
    expect(no.stops).toEqual([witnessUnkeyedOwedLine(7)]);
    expect(witnessUnkeyedOwedLine(7)).toMatch(/NOT started: 7 item\(s\).*content-hash status.*0 owed.*witness\.startWithUnkeyedOwed/);
    // Before the hello, before any page: the plan and the pack only. No journal was started.
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs']);
    expect(r.log().length).toBe(calls);
    expect(Journal.state(r.config.dataDir)).toBe('missing');
    expect(r.api.receipts).toEqual([]);
    // `hello` is refused the same way.
    const hello = await cli(r, ['hello']);
    expect([hello.code, hello.err]).toEqual([3, `refused: ${witnessUnkeyedOwedLine(7)}\n`]);
    expect(Journal.state(r.config.dataDir)).toBe('missing');
    // The person's own word that they accept it. `hello` takes it too: witnessing starts (a journal, one receipt).
    r.config = { ...r.config, witness: { enabled: true, startWithUnkeyedOwed: true, copyGuard: false } };
    const accepted = await cli(r, ['hello']);
    expect([accepted.code, accepted.err]).toEqual([0, '']);
    expect(accepted.out).toMatch(/^hello: receipt [0-9a-f]{12}… journaled \(1 held in all\)\n$/);
    expect(Journal.state(r.config.dataDir)).toBe('ok');
    before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts', 'POST /v1/rulings']);
    expect(rep.rulings).toBe(7);
    expect(r.api.witnessRefused).toEqual([]);
    expect(hashColumns(r).map((q) => q.hash_scheme)).toEqual(Array.from({ length: 10 }, () => 1));
    // The run record and the summary say how many, and the journal holds what was accepted: each ruling's entry carries its item's unkeyed hash.
    expect(rep.witness!.unkeyedOwed).toBe(7);
    expect(summary(rep)).toContain('7 item(s) on an unkeyed content hash still owed the ledger a post when this sweep began');
    const rulingEntries = posts(journalOf(r), '/v1/rulings').flatMap((p) => p.entries);
    expect(rulingEntries).toHaveLength(7);
    expect(rulingEntries.every((e) => e.type === 'ruling' && guessable().has(e.contentHash))).toBe(true);
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('0 of the unkeyed still owe the ledger a post');
    // With nothing owed the next sweep says nothing of it.
    expect((await r.run()).witness!.unkeyedOwed).toBeUndefined();
  });

  it('GUARD: once a journal exists the edge is never refused for this (it must not be wedged): unkeyed items that owe a post are counted in the run record, and the sweep goes on', async () => {
    // The old build witnessed (against a ledger before the gate) and kept its rulings: a journal exists, and seven unkeyed items owe a ruling.
    let refused = 0;
    r = await rig({ config: ON, api: { witness: {}, ...OLD_LEDGER, rulings400: () => (refused++ === 0 ? { code: 'BAD_REQUEST', message: 'invalid body at: rulings.0.reason' } : null) } });
    const first = await oldBuild(() => r!.run());
    expect(first.rulings).toBe(0);
    toOldStore(r);
    upgradeLedger(r);
    expect(Journal.state(r.config.dataDir)).toBe('ok');
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness!.unkeyedOwed).toBe(7);
    expect(rep.rulings).toBe(7);
  });

  it('GUARD: with nothing unkeyed owed, witnessing starts as it always did, on a store of the old build whose rows owe nothing', async () => {
    r = await rig({ api: { witness: {}, ...OLD_LEDGER } });
    await oldBuild(() => r!.run());
    toOldStore(r);
    upgradeLedger(r);
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: true } };
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness).toMatchObject({ requests: 1, receipts: 1 });
    expect(rep.witness!.unkeyedOwed).toBeUndefined();
    expect(hashColumns(r).map((q) => q.hash_scheme)).toEqual(Array.from({ length: 10 }, () => 1));
  });

  it('GUARD: after a restore of the ledger, the unkeyed items it lost are sent again RE-KEYED: the original nonces, no receipt, the word on each; their stored rulings and watches move to the new hash and are taken; no ruler runs', async () => {
    r = await witnessedOld();
    const x = r;
    await oldBuild(() => x.run());
    const nonces = digestsOf(x).map((d) => d.nonce);
    expect(digestsOf(x).every((d) => !('contentKeyed' in d) && guessable().has(d.contentHash))).toBe(true);
    expect(x.api.rulings).toHaveLength(7);
    toOldStore(x);
    upgradeLedger(x);
    const was = hashColumns(x);
    // Each ruling the ledger acknowledged is watched, as the outcome step keeps a watch: with the hash the ruling was made on.
    const watched = await withStore(x, (s) => posts(journalOf(x), '/v1/rulings').flatMap((p) => p.entries).map((e) => {
      if (e.type !== 'ruling' || e.rulingId === null) throw new Error('not a ruling with an id');
      const it = s.rawRows().map((q) => s.get(String(q['key']))!).find((i) => i.itemId === e.itemId)!;
      s.addWatch({ rulingId: e.rulingId, itemKey: it.key, itemId: e.itemId, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
        { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
      return { id: e.rulingId, key: it.key };
    }));
    expect(watched).toHaveLength(7);
    // Everything since the first hello is gone from the ledger; the operator ran the restore command.
    x.api.forget(x.api.receipts.length - 1);
    expect(x.api.observations).toHaveLength(0);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness!.recovery).toMatchObject({ items: 10, itemsGone: 0 });
    const digests = allKeyed(x, before, 10);
    expect(digests.map((d) => d.nonce)).toEqual(nonces);
    expect(digests.every((d) => d.after === null)).toBe(true);
    expect(x.api.observations.map((o) => [o.observation, o.contentKeyed])).toEqual(Array.from({ length: 10 }, () => [1, true]));
    // Never through the extractor or the ruler again: the stored rulings went back, on the new hash, and the ledger took each.
    expect([rep.callsByStep.extractor, rep.callsByStep.ruler]).toEqual([0, 0]);
    expect(x.api.rulings).toHaveLength(7);
    expect(rep.rejections).toEqual([]);
    for (const q of x.api.rulings as Array<{ contentHash: string }>) expect(digests.some((d) => d.contentHash === q.contentHash)).toBe(true);
    const now = hashColumns(x);
    expect(now.every((q, i) => q.hash_scheme === 2 && q.content_hash !== was[i]!.content_hash)).toBe(true);
    // The DM rows were re-keyed from this sweep's read of them (name and preview), so the next read is `unchanged`.
    const next = await x.run();
    expect(next.items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
    // Each watch followed its item's hash, and counts from the sweep its ruling was acknowledged in again, under the ruling's new id.
    await withStore(x, (s) => {
      const watches = s.watches('all');
      expect(watches).toHaveLength(watched.length);
      for (const w of watches) {
        expect(w.contentHash).toBe(s.get(w.itemKey)!.contentHash);
        expect(w.sweepId).toBe(rep.sweepId);
        expect(watched.some((o) => o.id === w.rulingId)).toBe(false);
      }
    });
    // Nothing guessable is left in the store's clear columns.
    expect(guessAttack(plantedItems(), { texts: [clearColumns(storeFile(x))] }).found).toBe(0);
  });

  it('GUARD: a restore the journal cannot account for (the journal was lost): every item goes again, and every unkeyed one goes re-keyed, with the word', async () => {
    r = await witnessedOld();
    const x = r;
    await oldBuild(() => x.run());
    const nonces = digestsOf(x).map((d) => d.nonce);
    toOldStore(x);
    upgradeLedger(x);
    // The journal is lost; the person says so; one quiet sweep under the new journal.
    const file = join(x.config.dataDir, JOURNAL_FILE);
    for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true });
    writeFileSync(file, 'this is not a journal '.repeat(400));
    expect((await cli(x, ['witness', 'gap', '--journal-lost'])).code).toBe(0);
    const quiet = await x.run();
    expect(quiet.status).toBe('ok');
    expect(hashColumns(x).map((q) => q.hash_scheme)).toEqual(Array.from({ length: 10 }, () => 1));
    // The ledger is restored to before any item.
    x.api.forget(x.api.receipts.length - 1);
    expect(x.api.observations).toHaveLength(0);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness).toMatchObject({ everything: { items: 10, left: 0 } });
    const digests = allKeyed(x, before, 10);
    expect(digests.map((d) => d.nonce)).toEqual(nonces);
    expect(x.api.observations).toHaveLength(10);
    expect(x.api.rulings).toHaveLength(7);
    expect([rep.callsByStep.ruler, rep.rejections]).toEqual([0, []]);
    expect(hashColumns(x).map((q) => q.hash_scheme)).toEqual(Array.from({ length: 10 }, () => 2));
  });

  it('GUARD: the cost said in the README: in such a pass an unkeyed item the ledger STILL holds is read by it as changed (observation 2), never refused, and its stored ruling is posted for the new observation', async () => {
    r = await witnessedOld();
    const x = r;
    await oldBuild(() => x.run());
    toOldStore(x);
    upgradeLedger(x);

    // Every item is put in line again by hand, as a pass does, with the ledger holding all of them.
    await withStore(x, (s) => { s.enableWitness(); expect(s.witnessRequeueAll('a made-up pass', 100)).toEqual({ requeued: 10, left: 0 }); });
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    allKeyed(x, before, 10);
    expect(x.api.observations.slice(10).map((o) => [o.observation, o.contentKeyed])).toEqual(Array.from({ length: 10 }, () => [2, true]));
    expect([rep.callsByStep.ruler, rep.rulings, rep.rejections]).toEqual([0, 7, []]);
  });

  it('GUARD: an unanswered items request of the old build is NOT sent again to a ledger that takes the word: its row is closed (EDGE_CONTENT_UNKEYED), and the sweep sends the items itself, re-keyed', async () => {
    r = await witnessedOld({ config: ONE_TRY, api: { failFirst: { '/v1/items': 1 } } });
    const x = r;
    const first = await oldBuild(() => x.run());
    expect(first.witness!.unanswered).toBe(1);
    const oldRaw = x.api.requests.find((q) => q.path === '/v1/items')!.raw;
    expect(oldRaw).not.toContain('contentKeyed');
    toOldStore(x);
    upgradeLedger(x);
    // The migration leaves these rows alone: each was in a journaled request (it has a nonce).
    await withStore(x, (s) => expect(s.contentHashStatus()).toMatchObject({ unkeyed: 10, owed: 10 }));
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness).toMatchObject({ closed: { [EDGE_CONTENT_UNKEYED]: 1 }, resent: 0, refused: {} });
    expect(posts(journalOf(x), '/v1/items')[0]!.answer).toMatchObject({ status: null, code: EDGE_CONTENT_UNKEYED, receipt: null });
    expect(x.api.requests.slice(before).some((q) => q.raw === oldRaw)).toBe(false);
    allKeyed(x, before, 10);
    expect(x.api.observations.map((o) => [o.observation, o.contentKeyed])).toEqual(Array.from({ length: 10 }, () => [1, true]));
    expect(rep.rulings).toBe(7);
    await withStore(x, (s) => expect(s.pendingCount()).toBe(0));
    // Re-keyed from this sweep's read: the next sweep finds nothing changed.
    expect((await x.run()).items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
  });

  it('GUARD: after a new sign-in, unkeyed rows never answered for are fixed to the new seat\'s receipt AND re-keyed', async () => {
    r = await witnessedOld({ config: ONE_TRY, api: { failFirst: { '/v1/items': 1 } } });
    const x = r;
    await oldBuild(() => x.run());
    toOldStore(x);
    upgradeLedger(x);
    await x.secrets.set(SECRET.seatToken, 'bst_test_token_second_seat_00000');
    const seatB = fakeSeatOf('Bearer bst_test_token_second_seat_00000');
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness).toMatchObject({ seatId: seatB, seatChanged: true, closed: { EDGE_SEAT_CHANGED: 1 }, resent: 0 });
    const digests = allKeyed(x, before, 10);
    const newReceipts = x.api.receipts.filter((q) => q.seatId === seatB).map((q) => q.hash);
    for (const d of digests) expect(newReceipts).toContain(d.after);
    expect(x.api.observations.every((o) => o.seatId === seatB && o.contentKeyed === true)).toBe(true);
  });

  it('GUARD: the session journals no observation without the word for a ledger that takes it (and does for one that does not)', async () => {
    r = await rig({ config: ON, api: { witness: {} } });
    const stub: WitnessStore = {
      witnessObservationOf: () => null, putPending: () => undefined, getPending: () => null, dropPending: () => undefined, dropPendingExcept: () => 0,
      witnessMeta: () => null, setWitnessMeta: () => undefined, witnessRequeueAll: () => ({ requeued: 0, left: 0 }), witnessRequeueByNonce: () => true, witnessDropLostAfters: () => 0,
      witnessRerule: () => true, witnessRehold: () => true, witnessWatchLost: () => true, witnessOutcomePending: () => true,
    };
    const item = (more: Record<string, unknown>) => ({ items: [{
      channel: 'linkedin', kind: 'invite', manifestHash: 'a'.repeat(64), externalRef: 'made-up', deepLink: 'https://www.linkedin.com/x', contentHash: 'b'.repeat(64), party: {}, receivedAt: '2026-12-01T10:00:00.000Z',
      triggerHits: [], firstOfKind: false, personWritten: false, spans: [], nonce: '1'.repeat(64), ...more,
    }] });
    const j = Journal.open(r.config.dataDir, { create: true })!;
    try {
      const strict = new WitnessSession({ journal: j, store: stub, now: () => new Date(), keyed: true });
      expect(() => strict.begin('/v1/items', item({}))).toThrow('a witnessed item must say its content hash is keyed');
      expect(j.rows()).toHaveLength(0);
      expect(strict.begin('/v1/items', item({ contentKeyed: true })).n).toBe(1);
      const lax = new WitnessSession({ journal: j, store: stub, now: () => new Date() });
      expect(lax.begin('/v1/items', item({})).n).toBe(2);
    } finally { j.close(); }
  });

  it('GUARD: if the ledger answers CONTENT_HASH_UNKEYED all the same, the sweep stops with its own line: the post is not sent again, nothing further is posted, and no ruler runs', async () => {
    r = await rig({ config: ON, api: { witness: {} } });
    let items = 0;
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const rep: SweepReport = await sweep({
      config: r.config, secrets: r.secrets, pack: linkedinPack, backupExclude: () => ({ status: 'excluded' }),
      fetch: async (url, init) => {
        if (new URL(String(url)).pathname === '/v1/items') {
          items++;
          return new Response(JSON.stringify({ code: 'CONTENT_HASH_UNKEYED', message: 'an item in a witnessed request does not say its content hash is keyed (contentKeyed); nothing was written. Update the edge' }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        return fetch(url, init);
      },
    });
    expect(rep.status).toBe('refused');
    expect(rep.stops.at(-1)).toBe(CONTENT_HASH_UNKEYED_LINE);
    expect(CONTENT_HASH_UNKEYED_LINE).toMatch(/CONTENT_HASH_UNKEYED.*not sent again.*content-hash status/);
    expect(items).toBe(1);
    expect(paths(r).filter((p) => ['POST /v1/holds', 'POST /v1/rulings'].includes(p))).toEqual([]);
    expect(rep.callsByStep.ruler).toBe(0);
    expect(rep.witness?.refused).toEqual({ CONTENT_HASH_UNKEYED: 1 });
    expect(posts(journalOf(r), '/v1/items')[0]!.answer).toMatchObject({ status: 409, code: 'CONTENT_HASH_UNKEYED', receipt: null, acks: [] });
    // The items are kept, in line: nothing of them was lost.
    expect(hashColumns(r).map((q) => q.state)).toEqual(Array.from({ length: 10 }, () => 'extracted'));
  });
});

// ── A new seat on the same store ────────────────────────────────────────────────────

sdescribe('a new seat on the same store', () => {
  it.each([[true, 'duplicate'], [false, 'unchanged']] as const)('GUARD: the store key is the same, so the hash is: an item sent again under a new seat is answered as the SAME content (witnessing %s: `%s`), never `changed`', async (witnessing, status) => {
    r = await rig({ config: witnessing ? ON : {}, api: witnessing ? { witness: {} } : {} });
    await r.run();
    const first = digestsOf(r);
    const key = await withStore(r, (s) => { const k = s.keysInState('done')[0]!; s.forgetPosted(k); return k; });
    await r.secrets.set(SECRET.seatToken, 'bst_test_token_second_seat_00000');
    const before = r.api.requests.length;
    const statuses: string[] = [];
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const rep = await sweep({
      config: r.config, secrets: r.secrets, pack: linkedinPack, backupExclude: () => ({ status: 'excluded' }),
      fetch: async (url, init) => {
        const res = await fetch(url, init);
        if (new URL(String(url)).pathname === '/v1/items') statuses.push(...((await res.clone().json()) as { items: Array<{ status: string }> }).items.map((i) => i.status));
        return res;
      },
    });
    expect(rep.status).toBe('ok');
    const again = digestsOf(r, before);
    expect(again).toHaveLength(1);
    expect(`linkedin|${again[0]!.externalRef}`).toBe(key);
    expect(again[0]!.contentHash).toBe(first.find((d) => d.externalRef === again[0]!.externalRef)!.contentHash);
    expect(statuses).toEqual([status]);
    if (witnessing) expect(r.api.observations).toHaveLength(10);
  });
});

// ── The status command ──────────────────────────────────────────────────────────────

sdescribe('bantuo-edge content-hash status', () => {
  const never = (): never => { throw new Error('the status command must not ask for a secret'); };
  const HOUR_AGO = { now: () => new Date(Date.now() - 3600e3) };
  /** What the command says of the settled logs written before `before` (null: all of them). */
  const settledOf = (x: Rig, before: string | null) => {
    const old = settledBefore(x.config.dataDir, before === null ? null : new Date(before));
    return { files: old.files, until: old.newest === null ? null : new Date(old.newest.getTime() + x.config.retentionDays * 86400e3).toISOString().slice(0, 10) };
  };

  it('GUARD: reads only: no keychain, no request, no lock, and a store made before the keyed hash is NOT migrated by it; it says which settled logs still hold unkeyed hashes, and until when', async () => {
    r = await rig({ api: OLD_LEDGER });
    // No store yet.
    const none = await cli(r, ['content-hash', 'status'], never);
    expect([none.code, none.out]).toEqual([0, contentHashStatusText(null)]);
    expect(existsSync(storeFile(r))).toBe(false);
    let refused = 0;
    r.api.opts = { ...r.api.opts, rulings400: () => (refused++ === 0 ? { code: 'BAD_REQUEST', message: 'invalid body at: rulings.0.reason' } : null) };
    await oldBuild(() => r!.run(undefined, HOUR_AGO));
    toOldStore(r);
    const requests = r.api.requests.length;
    const fileBefore = createHash('sha256').update(readFileSync(storeFile(r))).digest('hex');
    const res = await cli(r, ['content-hash', 'status'], never);
    expect(res.code).toBe(0);
    expect(res.err).toBe('');
    // Ten rows, all unkeyed; the seven with a ruling to post are owed (the three held ones owe nothing). No keyed build
    // has opened this store, so every settled log in the folder is from before the keyed hash: one, the old sweep's.
    const allSettled = settledOf(r, null);
    expect(allSettled.files).toBe(1);
    expect(res.out).toBe(contentHashStatusText(counts({ items: 10, keyed: 0, unkeyed: 10, owed: 7, watched: 0 }), allSettled));
    expect(res.out).toContain('Run sweeps until this says 0 owed, and only then turn witnessing on');
    expect(res.out).toContain(`1 settled log(s) in this data folder were written before this store's hashes were keyed`);
    expect(res.out).toContain(`deleted by the first sweep after ${allSettled.until} (retentionDays)`);
    expect(contentHashStatus(storeFile(r))).toMatchObject({ items: 10, keyed: 0, unkeyed: 10, owed: 7, watched: 0, keyedSince: null, scrubOwed: false });
    // The store was not written: the file is byte for byte what it was, with no scheme column; nothing was sent.
    expect(createHash('sha256').update(readFileSync(storeFile(r))).digest('hex')).toBe(fileBefore);
    expect(hashColumns(r).every((q) => q.hash_scheme === null)).toBe(true);
    expect(r.api.requests.length).toBe(requests);
    // It prints counts and nothing of an item.
    for (const q of hashColumns(r)) { expect(res.out).not.toContain(q.content_hash); expect(res.out).not.toContain(q.key); }
    // The settled log of the old sweep does hold the unkeyed hashes, in the clear: that is what the line is about.
    const settledText = rawBytes(join(r.config.dataDir, 'settled')).map((f) => f.bytes.toString('utf8')).join('\n');
    expect(hashColumns(r).every((q) => settledText.includes(q.content_hash))).toBe(true);
    // A sweep of this build posts the kept rulings: 0 owed. The old sweep's settled log is still there, and still said;
    // this sweep's own is not counted (it was written after the store's hashes were keyed).
    upgradeLedger(r);
    await r.run();
    const since = contentHashStatus(storeFile(r))!.keyedSince;
    expect(since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(settledOf(r, null).files).toBe(2);
    expect(settledOf(r, since)).toEqual(allSettled);
    const after = await cli(r, ['content-hash', 'status'], never);
    expect(after.out).toBe(contentHashStatusText(counts({ items: 10, keyed: 0, unkeyed: 10, owed: 0, watched: 0 }), allSettled));
    // The retention deletes the old log (it is the person's record until then; the migration does not): then the line goes.
    rmSync(join(r.config.dataDir, 'settled', readdirSync(join(r.config.dataDir, 'settled')).sort()[0]!));
    expect((await cli(r, ['content-hash', 'status'], never)).out).not.toContain('settled log');
  });

  it('GUARD: "0" is not claimed while a settled log from before the keyed hash is left, or while replaced bytes are still in the file: the last line says which', () => {
    const none = counts({ items: 10, keyed: 10, unkeyed: 0, owed: 0, watched: 0 });
    const clean = 'nothing in this data folder can be matched against a guessed text by a content hash';
    expect(contentHashStatusText(none)).toContain(clean);
    expect(contentHashStatusText(none, { files: 2, until: '2027-03-01' })).not.toContain(clean);
    expect(contentHashStatusText(none, { files: 2, until: '2027-03-01' })).toContain('see the line(s) above for what still holds one');
    expect(contentHashStatusText({ ...none, scrubOwed: true })).not.toContain(clean);
    expect(contentHashStatusText({ ...none, scrubOwed: true })).toContain('has not been done yet (the file was busy)');
  });

  it('GUARD: an outcome waiting to be posted for an unkeyed item is owed (it names a ruling id made from the unkeyed hash); posted, it is not', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    toOldStore(r);
    await withStore(r, (s) => {
      expect(s.contentHashStatus()).toMatchObject({ unkeyed: 10, owed: 0, watched: 0 });
      const it = s.get(s.keysInState('done')[0]!)!;
      const id = { rulingId: 'e'.repeat(64), outcome: 'replied', basis: 'list' };
      s.addWatch({ rulingId: id.rulingId, itemKey: it.key, itemId: it.itemId!, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'earlier', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
        { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
      // Watched, nothing to send yet.
      expect(s.contentHashStatus()).toMatchObject({ owed: 0, watched: 1 });
      s.addObs({ ...id, itemKey: it.key, observedAt: '2026-12-01T10:00:00Z' });
      expect(s.contentHashStatus()).toMatchObject({ owed: 1, watched: 0 });
      s.setObsState(id, 'posted');
      expect(s.contentHashStatus()).toMatchObject({ owed: 0, watched: 1 });
    });
  });

  it('the words: a store of keyed rows; the usage line; a file that is no store', async () => {
    r = await rig();
    await r.run();
    const res = await cli(r, ['content-hash', 'status'], never);
    expect(res.out).toBe(contentHashStatusText(counts({ items: 10, keyed: 10, unkeyed: 0, owed: 0, watched: 0 })));
    expect(res.out).toContain('nothing in this data folder can be matched against a guessed text by a content hash');
    expect(USAGE).toContain('content-hash status');
    expect((await cli(r, ['content-hash'], never)).code).toBe(64);
    expect((await cli(r, ['content-hash', 'status', '--force'], never)).code).toBe(64);
    writeFileSync(storeFile(r), 'this is not a store '.repeat(300));
    for (const ext of ['-wal', '-shm']) rmSync(`${storeFile(r)}${ext}`, { force: true });
    const bad = await cli(r, ['content-hash', 'status'], never);
    expect([bad.code, bad.out]).toEqual([1, '']);
    expect(bad.err).toContain('the store could not be read');
  });
});

// ── The store's files hold no replaced hash ─────────────────────────────────────────

sdescribe('a replaced unkeyed hash is gone from the BYTES of the store\'s files, not only from its rows', () => {
  const KINDS = linkedinPack.manifest.kinds.map((k) => k.kind);
  /** The store's own files (the database, its write-ahead file, its index) and the journal's. */
  const storeFiles = (x: Rig) => rawBytes(x.config.dataDir, (f) => /\/(store\.sqlite|witness\.db)(-wal|-shm)?$/.test(f));
  const itemKeysOf = (x: Rig) => hashColumns(x).map((q) => q.key);
  const attack = (x: Rig, files = storeFiles(x)) => rawGuessAttack(plantedItems(), files, { kinds: KINDS, itemKeys: itemKeysOf(x) }).found;

  it('GUARD: after the migration re-keyed every row (none was ever answered for), no unkeyed form of any item is anywhere in the store\'s files, while the store is open and after it is closed', async () => {
    r = await rig({ config: ONE_TRY, api: { ...OLD_LEDGER, failFirst: { '/v1/items': 1 } } });
    await oldBuild(() => r!.run());
    toOldStore(r);
    // The old build's store: all ten, as plain as can be.
    expect(attack(r)).toBe(10);
    const s = new Store(storeFile(r), await storeKey(r.secrets));
    try {
      expect(s.contentHashStatus()).toMatchObject({ keyed: 10, unkeyed: 0, scrubOwed: false });
      // Open, with its write-ahead file beside it: nothing.
      expect(storeFiles(r).map((f) => f.file.replace(/^.*\//, ''))).toContain('store.sqlite-wal');
      expect(attack(r)).toBe(0);
    } finally { s.close(); }
    expect(attack(r)).toBe(0);
    // And after two more sweeps of this build.
    upgradeLedger(r);
    await r.run();
    await r.run();
    expect(attack(r)).toBe(0);
  });

  it('GUARD: after rows were re-keyed to be sent again under witnessing (a restore of the ledger), no unkeyed form of any item is in the store\'s files', async () => {
    r = await rig({ config: ON, api: { witness: {}, ...OLD_LEDGER } });
    await oldBuild(() => r!.run());
    toOldStore(r);
    upgradeLedger(r);
    // Rows the ledger holds keep their unkeyed hash: the store holds all ten, as before.
    await withStore(r, (s) => expect(s.contentHashStatus()).toMatchObject({ unkeyed: 10 }));
    const store = (x: Rig) => rawBytes(x.config.dataDir, (f) => /\/store\.sqlite(-wal|-shm)?$/.test(f));
    expect(attack(r, store(r))).toBe(10);
    r.api.forget(r.api.receipts.length - 1);
    const rep = await r.run();
    expect(rep.witness!.recovery).toMatchObject({ items: 10 });
    expect(hashColumns(r).map((q) => q.hash_scheme)).toEqual(Array.from({ length: 10 }, () => 2));
    expect(attack(r, store(r))).toBe(0);
    await withStore(r, (s) => expect(s.contentHashStatus().scrubOwed).toBe(false));
    // The JOURNAL is another matter, and is said in the README: it was started by the old build, which witnessed, and
    // its rows are a record that is never rewritten. The old build's entries still hold the ten unkeyed hashes.
    expect(attack(r, rawBytes(r.config.dataDir, (f) => /\/witness\.db(-wal|-shm)?$/.test(f)))).toBe(10);
  });

  it('GUARD: a re-key is folded into the database file at once: with the store still OPEN, the row\'s old hash is in no byte of the store\'s files', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    toOldStore(r);
    const s = new Store(storeFile(r), await storeKey(r.secrets));
    try {
      expect(s.contentHashStatus()).toMatchObject({ unkeyed: 10 });
      const store = () => rawBytes(r!.config.dataDir, (f) => /\/store\.sqlite(-wal|-shm)?$/.test(f));
      for (const q of hashColumns(r)) {
        expect(store().some((f) => f.bytes.includes(Buffer.from(q.content_hash)))).toBe(true);
        expect(s.rekey(q.key)).toBe(true);
        expect(store().some((f) => f.bytes.includes(Buffer.from(q.content_hash)))).toBe(false);
      }
      expect(attack(r)).toBe(0);
    } finally { s.close(); }
    expect(attack(r)).toBe(0);
  });

  it('GUARD: a row on its unkeyed hash whose content CHANGES: the old hash is gone from the row and from the bytes of the store\'s files (no rebuild is needed for it: this build\'s own rewrites zero what they free)', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    toOldStore(r);
    upgradeLedger(r);
    await r.run();
    expect(attack(r)).toBe(10);
    changeOne(r, 'Glad');
    const rep = await r.run();
    expect(rep.items.changed).toBe(1);
    expect(hashColumns(r).filter((q) => q.hash_scheme === 2)).toHaveLength(1);
    // The changed item's OLD text is no longer findable; the nine others still are (they are on their unkeyed hash).
    expect(attack(r)).toBe(9);
    await withStore(r, (s) => expect(s.contentHashStatus().scrubOwed).toBe(false));
  });

  it('GUARD: what an EARLIER build left in the file\'s unused space (the hash of a row it deleted) is rebuilt away by the migration, even when the migration re-keys no row', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    // The old build had watched a ruling made on an earlier text of an item, and its retention deleted the watch.
    const gone = unkeyedItemContentHash({ kind: 'dm', body: 'An earlier text of a row, made up and long since replaced.' });
    await oldBuild(() => withStore(r!, (s) => {
      const it = s.get(s.keysInState('done')[0]!)!;
      s.addWatch({ rulingId: 'd'.repeat(64), itemKey: it.key, itemId: it.itemId!, kind: it.kind, manifestHash: it.manifestHash, contentHash: gone, sweepId: 'earlier', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
        { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
    }));
    toOldStore(r);
    // As the old build opened and deleted: a plain connection, which does not zero what it frees.
    const db = new DatabaseSync(storeFile(r)); registerStoreBuild(db);
    try { db.exec('pragma secure_delete = off; delete from outcome_watch; pragma wal_checkpoint(truncate);'); } finally { db.close(); }
    const holds = () => storeFiles(r!).some((f) => f.bytes.includes(Buffer.from(gone)));
    // The row is deleted and its bytes are still in the file: this is what the old build left.
    expect(holds()).toBe(true);
    // This build opens the store. Every row is one the ledger holds: none is re-keyed. The file is rebuilt all the same, once.
    await withStore(r, (s) => { expect(s.contentHashStatus()).toMatchObject({ keyed: 0, unkeyed: 10, scrubOwed: false }); expect(s.watches('all')).toEqual([]); });
    expect(holds()).toBe(false);
  });

  it('GUARD: an unkeyed row this build DELETES (the retention) leaves no bytes behind: the connection zeroes what it frees', async () => {
    r = await rig({ api: OLD_LEDGER });
    await oldBuild(() => r!.run());
    toOldStore(r);
    upgradeLedger(r);
    await r.run();
    expect(attack(r)).toBe(10);
    await withStore(r, (s) => { expect(s.purge(new Date(Date.now() + 86400e3))).toBe(10); expect(s.scrubOwed()).toBe(false); });
    expect(hashColumns(r)).toEqual([]);
    expect(rawGuessAttack(plantedItems(), storeFiles(r), { kinds: KINDS, itemKeys: [] }).found).toBe(0);
  });
});

// ── An older build run on the store again ───────────────────────────────────────────

sdescribe('a build from before the keyed hash, run on a store this build has keyed (never to be done; the store catches it)', () => {
  /** The statement the build before the keyed hash runs for a row it reads as changed (its `Store.upsert`), word for word. */
  const OLD_UPDATE = `update item set kind = ?, deep_link = ?, thread_ref = ?, manifest_hash = ?, party_key = ?, party_enc = ?,
        body_enc = ?, content_hash = ?, flags = ?, received_at = ?, last_seen = ?, state = 'new', item_id = null,
        extract_enc = null, ruling_enc = null where key = ?`;
  /** And for a row it has not seen before. */
  const OLD_INSERT = `insert into item (key, channel, kind, external_ref, deep_link, thread_ref, manifest_hash, party_key,
      party_enc, body_enc, content_hash, received_at, first_seen, last_seen, state, item_id, flags)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', null, ?)`;

  it('GUARD: its unkeyed hash written into a keyed row puts the row back to scheme 1 there and then (never a keyed word on an unkeyed hash), a row it inserts is scheme 1, and the next sweep of this build says how many; this build\'s own writes are never taken for it', async () => {
    r = await rig();
    await r.run();
    // This build's own writes, of every kind: a changed row, a re-key. None is counted.
    changeOne(r, 'Glad');
    await r.run();
    await withStore(r, (s) => { expect(s.takeUnkeyedWrites()).toBe(0); expect(s.contentHashStatus()).toMatchObject({ keyed: 10, unkeyed: 0 }); });
    // The old build opens the store (it does, without error) and reads every keyed row as changed: for three of them it
    // writes what it would, with its own statements.
    const rows = await withStore(r, (s) => s.rawRows().slice(0, 3).map((q) => ({ row: q, item: s.get(String(q['key']))! })));
    const t = new Date().toISOString();
    const db = new DatabaseSync(storeFile(r)); registerStoreBuild(db);
    try {
      for (const { row, item } of rows) {
        db.prepare(OLD_UPDATE).run(item.kind, item.deepLink, item.threadRef, item.manifestHash, item.partyKey, row['party_enc'] as Uint8Array, row['body_enc'] as Uint8Array,
          unkeyedItemContentHash({ kind: item.kind, body: item.body }), String(row['flags']), t, t, item.key);
      }
      const one = rows[0]!;
      db.prepare(OLD_INSERT).run('linkedin|made-up-new', 'linkedin', one.item.kind, 'made-up-new', one.item.deepLink, null, one.item.manifestHash, one.item.partyKey, one.row['party_enc'] as Uint8Array, one.row['body_enc'] as Uint8Array,
        'f'.repeat(64), t, t, t, String(one.row['flags']));
    } finally { db.close(); }
    // Already, before this build opens the store again: the three rows and the new one say scheme 1.
    const cols = hashColumns(r);
    expect(cols.filter((q) => q.hash_scheme === 1).map((q) => q.key).sort()).toEqual([...rows.map((x) => x.item.key), 'linkedin|made-up-new'].sort());
    for (const { item } of rows) expect(guessable().has(cols.find((q) => q.key === item.key)!.content_hash) || cols.find((q) => q.key === item.key)!.content_hash === unkeyedItemContentHash({ kind: item.kind, body: item.body })).toBe(true);
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('11 item(s) in the store. 7 keyed under this machine\'s key; 4 not keyed');
    const db2 = new DatabaseSync(storeFile(r)); registerStoreBuild(db2);
    try { db2.prepare('delete from item where key = ?').run('linkedin|made-up-new'); } finally { db2.close(); }
    // The next sweep of this build says so, once, and sends no keyed word on any of the three.
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.notices).toContain(unkeyedWritesNotice(3));
    expect(unkeyedWritesNotice(3)).toMatch(/wrote 3 unkeyed content hash\(es\) over keyed ones.*Do not run an older build/);
    expect(summary(rep)).toContain('note: a build of the edge from before the keyed content hash was run on this store');
    for (const d of digestsOf(r, before)) if (rows.some((x) => `linkedin|${d.externalRef}` === x.item.key) && guessable().has(d.contentHash)) expect('contentKeyed' in d).toBe(false);
    expect((await r.run()).notices).not.toContain(unkeyedWritesNotice(3));
  });
});

sdescribe('after an older build wrote to the store, this build rebuilds the file', () => {
  it('GUARD: an unkeyed hash an older build wrote into a row and then left behind in the file\'s unused space (it deleted the row) is taken out by this build\'s next open', async () => {
    r = await rig();
    await r.run();
    const row = await withStore(r, (s) => { const q = s.rawRows()[0]!; return { q, item: s.get(String(q['key']))! }; });
    const written = unkeyedItemContentHash({ kind: row.item.kind, body: row.item.body });
    const t = new Date().toISOString();
    // The older build: a plain connection (it does not zero what it frees). It reads the keyed row as changed and
    // writes its unkeyed hash; later its retention deletes the row.
    const db = new DatabaseSync(storeFile(r)); registerStoreBuild(db);
    try {
      db.exec('pragma secure_delete = off');
      db.prepare(`update item set kind = ?, deep_link = ?, thread_ref = ?, manifest_hash = ?, party_key = ?, party_enc = ?,
        body_enc = ?, content_hash = ?, flags = ?, received_at = ?, last_seen = ?, state = 'new', item_id = null,
        extract_enc = null, ruling_enc = null where key = ?`).run(row.item.kind, row.item.deepLink, row.item.threadRef, row.item.manifestHash, row.item.partyKey, row.q['party_enc'] as Uint8Array, row.q['body_enc'] as Uint8Array,
        written, String(row.q['flags']), t, t, row.item.key);
      db.prepare('delete from item where key = ?').run(row.item.key);
      db.exec('pragma wal_checkpoint(truncate)');
    } finally { db.close(); }
    const files = () => rawBytes(r!.config.dataDir, (f) => /\/store\.sqlite(-wal|-shm)?$/.test(f));
    const holds = () => files().some((f) => f.bytes.includes(Buffer.from(written)));
    // No row holds it, and its bytes are still in the file; the store's trigger has said a rebuild is owed.
    expect(clearColumns(storeFile(r))).not.toContain(written);
    expect(holds()).toBe(true);
    expect(contentHashStatus(storeFile(r))).toMatchObject({ scrubOwed: true });
    expect((await cli(r, ['content-hash', 'status'])).out).toContain('has not been done yet');
    // This build opens the store: rebuilt, once.
    await withStore(r, (s) => { expect(s.scrubOwed()).toBe(false); expect(s.takeUnkeyedWrites()).toBe(1); });
    expect(holds()).toBe(false);
    expect(contentHashStatus(storeFile(r))).toMatchObject({ scrubOwed: false });
  });
});

// ── The guessing test ───────────────────────────────────────────────────────────────

sdescribe('the guessing test: someone who holds the kinds and the texts, and no key', () => {
  const KINDS = linkedinPack.manifest.kinds.map((k) => k.kind);
  /**
   * A planted sweep with witnessing on, threads read, then one more sweep; a watch is kept for every ruling the ledger
   * acknowledged (as the outcome step keeps one: with the item's hash). The attacker gets every request body, the
   * receipts export and the store's clear columns; and, as bytes, EVERY FILE under the data folder (the store with its
   * write-ahead file, the journal, the settled logs, the run records, the cached plan).
   */
  async function surfaces(x: Rig) {
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.threadsRead).toBe(2);
    await withStore(x, (s) => {
      for (const [rulingId, itemId] of x.api.rulingIds) {
        const it = s.rawRows().map((q) => s.get(String(q['key']))!).find((i) => i.itemId === itemId)!;
        s.addWatch({ rulingId, itemKey: it.key, itemId, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: rep.sweepId, postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
          { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
      }
    });
    await x.run();
    const store = clearColumns(storeFile(x));
    // The three clear hash columns are all in what the attacker reads.
    for (const col of ['content_hash', 'read_for']) expect(store).toContain(`"${col}":"`);
    expect(store.split('"content_hash":"').length - 1).toBe(10 + 7);
    expect(store.split('"read_for":"').length - 1).toBe(2);
    const files = rawBytes(x.config.dataDir);
    const names = files.map((f) => f.file.slice(x.config.dataDir.length + 1));
    for (const part of ['store.sqlite', 'witness.db', 'settled/', 'runs/', 'plan.json']) expect(names.some((n) => n.startsWith(part))).toBe(true);
    const raw = rawGuessAttack(plantedItems(), files, { kinds: KINDS, itemKeys: hashColumns(x).map((q) => q.key) });
    return { requests: x.api.requests.map((q) => q.raw), receipts: journalOf(x), store, raw, files: names };
  }
  const witnessedRig = () => rig({ config: { ...ON, reads: { maxPages: 3, maxThreads: 3 } }, api: { witness: {} } });

  it('GUARD: with the hash turned back to the unkeyed one (the edge before this change) it finds 10 of 10, on each surface; with the keyed hash it finds 0 of 10, on any, and 0 of 10 in the raw bytes of every file in the data folder under a wider family of hashes', async () => {
    const guesses = plantedItems();
    expect(guesses).toHaveLength(10);

    // BEFORE: the same sweep, the same ledger, the same attack; only the hash is the one the edge made before.
    r = await witnessedRig();
    const was = await oldBuild(() => surfaces(r!));
    const before = {
      all: guessAttack(guesses, { texts: [...was.requests, was.store], receipts: was.receipts }),
      requests: guessAttack(guesses, { texts: was.requests }),
      receipts: guessAttack(guesses, { texts: [], receipts: was.receipts }),
      store: guessAttack(guesses, { texts: [was.store] }),
    };
    // Each of the ten is found by its hash and by its item digest; the seven that were ruled also by their ruling's id.
    expect(before.all).toEqual({ found: 10, by: { hash: 10, rulingId: 7, itemDigest: 10 } });
    expect(before.requests).toEqual({ found: 10, by: { hash: 10, rulingId: 0, itemDigest: 0 } });
    expect(before.receipts).toEqual({ found: 10, by: { hash: 10, rulingId: 7, itemDigest: 10 } });
    // (The store holds ruling ids and no tuple hash, and requests carry no ruling id: there the hash itself is what gives an item away.)
    expect(before.store).toEqual({ found: 10, by: { hash: 10, rulingId: 0, itemDigest: 0 } });
    // In the raw bytes: all ten, in the store, the journal and the settled logs.
    expect(was.raw.found).toBe(10);
    for (const part of ['store.sqlite', 'witness.db', 'settled/']) expect(was.raw.files.some((f) => f.slice(r!.config.dataDir.length + 1).startsWith(part))).toBe(true);
    await r.close();

    // NOW.
    r = await witnessedRig();
    const now = await surfaces(r);
    const none = { found: 0, by: { hash: 0, rulingId: 0, itemDigest: 0 } };
    expect(guessAttack(guesses, { texts: [...now.requests, now.store], receipts: now.receipts })).toEqual(none);
    expect(guessAttack(guesses, { texts: now.requests })).toEqual(none);
    expect(guessAttack(guesses, { texts: [], receipts: now.receipts })).toEqual(none);
    expect(guessAttack(guesses, { texts: [now.store] })).toEqual(none);
    expect(now.raw).toEqual({ found: 0, files: [] });
    // The attack is not blind to this run: given the hashes the store holds (which take the key), it finds every item again.
    const held = await withStore(r, (s) => s.rawRows().map((q) => s.get(String(q['key']))!.contentHash));
    expect(held.every((h) => [...now.requests, now.store, JSON.stringify(now.receipts)].join('\n').includes(h))).toBe(true);
    // And the wider family is not blind either: it holds the unkeyed forms the old build made (seen above), and the
    // keyed construction under a key that was never set.
    const zero = new Store(':memory:', Buffer.alloc(32));
    try {
      const g = guesses[0]!;
      const needles = rawNeedles(g, { kinds: KINDS, itemKeys: ['linkedin|some-ref'] });
      expect(needles.some((n) => n.equals(Buffer.from(zero.keyedHash('linkedin|some-ref', g))))).toBe(true);
      expect(needles.some((n) => n.equals(Buffer.from(unkeyedItemContentHash(g))))).toBe(true);
    } finally { zero.close(); }
  }, 180_000);
});
