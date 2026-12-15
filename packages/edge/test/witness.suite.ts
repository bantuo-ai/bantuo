import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  itemIdOf2, itemPatternFields, ReceiptsFile, receiptsChainBreak, rulingId as coreRulingId, tupleHash,
  witnessItemDigest, witnessRulingDigest, witnessRulingFacts, type Hex256, type ItemDigest, type ItemId, type ReceiptsRow, type Ruling,
} from '@bantuo/core';
import { linkedin, linkedinPack } from '@bantuo/packs';
import type { PlaneClient, Reply } from '../src/api.ts';
import { main, summary } from '../src/cli.ts';
import { Journal, JOURNAL_FILE, receiptsText } from '../src/journal.ts';
import { acquireSweepLock, unlockSweepLock } from '../src/lock.ts';
import { SECRET, storeKey } from '../src/secrets.ts';
import { Store, WITNESS_LOST_SWEEP } from '../src/store.ts';
import { EXIT, sweep, type SweepReport } from '../src/sweep.ts';
import {
  OPEN_ROW_MAX_MS, PROBES_MAX, REQUEUE_PER_SWEEP, stillOpen, WITNESS_AFTER_UNKNOWN_LINE, WITNESS_JOURNAL_LOST_LINE, WITNESS_NOT_ISSUED_NOTICE, WITNESS_OFF_NOTICE, WITNESS_REQUIRED_LINE, WITNESS_STOPPED_LINE,
  WitnessSession, type WitnessStore,
} from '../src/witness.ts';
import { FAKE_PERSON, fakeSeatOf } from './fake-api.ts';
import { plantedBodies, plantedItems, rig, type Rig } from './harness.ts';
import { AT, fingerprint, fixedRig } from './witness-helpers.ts';
import { sdescribe } from './shard.ts';

/**
 * The edge as witness, piece 3: the journal of receipts, behind `witness.enabled` (default
 * off). The ledger here is the edge's fake, which follows the real ledger's witness rules
 * (`fake-api.ts`); the same sweeps run against the REAL ledger's code in the ledger's tests.
 * Every id, hash and text is made up. Every test marked GUARD was run with its guard taken
 * out on purpose and seen to fail (the table is in the PR).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const ON = { witness: { enabled: true } };
const ONE_TRY = { post: { tries: 1, backoffMs: 0 } };
type Post = Extract<ReceiptsRow, { kind: 'post' }>;
const journalOf = (x: Rig) => {
  const j = Journal.open(x.config.dataDir, { readOnly: true })!;
  try { return j.export(); } finally { j.close(); }
};
const posts = (f: ReceiptsFile, route?: string) => f.rows.filter((x): x is Post => x.kind === 'post' && (route === undefined || x.route === route));
const sent = (x: Rig, path: string, from = 0) => x.api.requests.slice(from).filter((q) => q.method === 'POST' && q.path === path).map((q) => JSON.parse(q.raw) as Record<string, any>);
const paths = (x: Rig, from = 0) => x.api.requests.slice(from).map((q) => `${q.method} ${q.path}`);
const witnessed = async (o: { config?: Record<string, unknown>; api?: Record<string, unknown> } = {}) => rig({ config: { ...ON, ...o.config }, api: { witness: {}, ...o.api } });
const storeOf = async (x: Rig) => { const s = new Store(join(x.config.dataDir, 'store.sqlite'), await storeKey(x.secrets)); s.enableWitness(); return s; };
const seatOf = (x: Rig) => fakeSeatOf(`Bearer ${x.token}`);
const digestsOf = (x: Rig, from = 0) => sent(x, '/v1/items', from).flatMap((b) => b['items'] as ItemDigest[]);
/** `now`: the CLI's clock, pinned (the export's `exportedAt` is stamped from it; unpinned, two runs can straddle a second). */
const cli = async (x: Rig, argv: string[], now?: Date) => {
  const out: string[] = []; const err: string[] = [];
  const cfgFile = join(x.dir, 'edge-config.json');
  writeFileSync(cfgFile, JSON.stringify(x.config));
  const code = await main([...argv, '--config', cfgFile], { out: (s) => out.push(s), err: (s) => err.push(s), secrets: () => x.secrets, ...(now ? { now: () => now } : {}) });
  return { code, out: out.join(''), err: err.join('') };
};
/** A sweep whose requests go through `via` (to look at one, change its answer, or lose it). */
const sweepVia = async (x: Rig, via: typeof fetch): Promise<SweepReport> => {
  writeFileSync(join(x.dir, 'scenario.json'), JSON.stringify(x.scenario));
  return sweep({ config: x.config, secrets: x.secrets, pack: linkedinPack, fetch: via, backupExclude: () => ({ status: 'excluded' }) });
};
const pathOf = (url: Parameters<typeof fetch>[0]) => new URL(String(url)).pathname;
/** A later sweep that has something new to post: one invitation's text changes (and its content hash with it). */
const changeOne = (x: Rig, word: string) => {
  const url = linkedin.URLS.invitations;
  x.scenario.pages![url] = { ...linkedin.PLANTED_PAGES[url]!, pageText: linkedin.PLANTED_PAGES[url]!.pageText.replace('Happy to share what we tried', `${word} to share what we tried`) };
};
const receiptOfRow = (f: ReceiptsFile, route: string, i = 0) => posts(f, route).at(i)!.answer!.receipt!;

sdescribe('a witnessing sweep', () => {
  it('GUARD: hello first; every request journaled and answered with a receipt; and a sweep with nothing new sends ONE witnessed request, the hello', async () => {
    r = await witnessed();
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.stops).toEqual([]);
    // The hello is the first locked request, before any page was read.
    expect(paths(r).slice(0, 3)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    const f = journalOf(r);
    expect(receiptsChainBreak(f)).toBeNull();
    expect(f.personId).toBe(FAKE_PERSON);
    expect(f.seats).toEqual([seatOf(r)]);
    const rows = posts(f);
    expect(rows.map((x) => x.route)).toEqual(['/v1/receipts', '/v1/items', '/v1/holds', '/v1/rulings']);
    // Every journaled request has its receipt, and they are the ledger's, in the ledger's order.
    expect(rows.map((x) => x.answer!.receipt)).toEqual(r.api.receipts.map((x) => x.hash));
    expect(rows.map((x) => x.post)).toEqual(r.api.receipts.map((x) => x.post));
    // Each answer has its place among the answers and in the ledger's order; each row its digest version.
    expect(rows.map((x) => [x.answer!.n, x.answer!.order, x.dv])).toEqual([[1, 1, 1], [2, 2, 1], [3, 3, 1], [4, 4, 1]]);
    // `after` on each request is the newest receipt held when it was sent: the one before it. The first names none.
    expect(rows.map((x) => x.sentAfter)).toEqual([null, ...rows.slice(0, -1).map((x) => x.answer!.receipt)]);
    // What went on the wire is what the journal says.
    for (const path of ['/v1/items', '/v1/holds', '/v1/rulings']) {
      for (const b of sent(r, path)) {
        const row = rows.find((x) => x.post === b['witness'].post)!;
        expect(row.route).toBe(path);
        expect(b['witness']).toEqual({ post: row.post, after: row.sentAfter, edgeAt: row.sentAt });
      }
    }
    // The first hello ever has no seat to believe in; every other row has the seat.
    expect(rows.map((x) => x.seatId)).toEqual([null, seatOf(r), seatOf(r), seatOf(r)]);
    expect(rep.witness).toMatchObject({ hello: rows[0]!.answer!.receipt, requests: 4, receipts: 4, held: 4, adopted: 0, unanswered: 0, refused: {}, probes: 0 });
    expect(summary(rep)).toContain(`witness: hello ${rows[0]!.answer!.receipt!.slice(0, 12)}`);
    // The next sweep, nothing new: the plan, the pack, and ONE hello. No second hello, no question.
    const before = r.api.requests.length;
    const again = await r.run();
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    const hello = posts(journalOf(r)).at(-1)!;
    // It names the newest receipt, and its row carries the seat the edge believed it had.
    expect(hello).toMatchObject({ route: '/v1/receipts', sentAfter: rows.at(-1)!.answer!.receipt, seatId: seatOf(r) });
    expect(hello.probe).toBeUndefined();
    expect(again.witness).toMatchObject({ requests: 1, receipts: 1, held: 5, probes: 0 });
  });

  it('GUARD: each new item gets its own 32-byte nonce, its id is itemIdOf2, and its entry has the digest (with core\'s pattern facts), the manifest and the time', async () => {
    r = await witnessed({ config: { outcomes: { enabled: true } }, api: { outcomes: {} } });
    await r.run();
    const digests = digestsOf(r);
    expect(digests).toHaveLength(10);
    const nonces = digests.map((d) => d.nonce!);
    expect(new Set(nonces).size).toBe(10);
    for (const n of nonces) expect(n).toMatch(/^[0-9a-f]{64}$/);
    const f = journalOf(r);
    const entries = posts(f, '/v1/items').flatMap((x) => x.entries.map((e, i) => ({ e, a: x.answer!.acks[i]! })));
    expect(entries).toHaveLength(10);
    let withFacts = 0;
    entries.forEach(({ e, a }, i) => {
      const d = digests[i]!;
      if (e.type !== 'item') throw new Error('not an item entry');
      expect(e).toMatchObject({ nonce: d.nonce, contentHash: d.contentHash, manifestHash: d.manifestHash, receivedAt: d.receivedAt, after: d.after });
      expect(a).toMatchObject({ ack: 'recorded', status: 'new', itemId: itemIdOf2(FAKE_PERSON, d.nonce!), observation: 1 });
      expect(a.adopted).toBeUndefined();
      // The receipt each item was sent after is the hello's: one this seat held, fixed with the nonce, sent explicitly.
      expect(d.after).toBe(receiptOfRow(f, '/v1/receipts'));
      if (itemPatternFields(d).patternFields) withFacts++;
      expect(e.digest).toBe(witnessItemDigest({ ...d, triggerHitCount: d.triggerHits.length, spanCount: d.spans.length }, d.nonce!, d.after!));
    });
    expect(withFacts).toBeGreaterThan(0);
    // The ledger made the same ids, and wrote the receipt each observation named.
    expect(r.api.observations.map((o) => o.itemId).sort()).toEqual(nonces.map((n) => itemIdOf2(FAKE_PERSON, n)).sort());
    expect(r.api.observations.every((o) => o.after !== null)).toBe(true);
    // The nonce is on the item row, so a later send reuses it.
    const s = await storeOf(r);
    try { for (const d of digests) expect(s.witnessOf(`linkedin|${d.externalRef}`)).toMatchObject({ nonce: d.nonce, after: d.after, resend: false, observation: 1 }); } finally { s.close(); }
  });

  it('GUARD: a ruling\'s entry carries clear fields only, and the ruling id the edge made is the ledger\'s', async () => {
    r = await witnessed();
    await r.run();
    const f = journalOf(r);
    const rulings = sent(r, '/v1/rulings').flatMap((b) => b['rulings'] as Ruling[]);
    const entries = posts(f, '/v1/rulings').flatMap((x) => x.entries.map((e, i) => ({ e, a: x.answer!.acks[i]! })));
    expect(entries).toHaveLength(7);
    entries.forEach(({ e, a }, i) => {
      const sentRuling = rulings[i]!;
      if (e.type !== 'ruling') throw new Error('not a ruling entry');
      const rid = coreRulingId(sentRuling.itemId as ItemId, 1, sentRuling.contentHash as Hex256, tupleHash(sentRuling.tuple));
      expect(e).toMatchObject({ itemId: sentRuling.itemId, observation: 1, rulingId: rid, contentHash: sentRuling.contentHash, tupleHash: tupleHash(sentRuling.tuple), decisionType: sentRuling.decisionType, answer: sentRuling.answer });
      const { itemId: _i, ...rest } = sentRuling;
      expect(e.digest).toBe(witnessRulingDigest({ rulingId: rid, ...witnessRulingFacts(rest) }));
      expect(a).toEqual({ ack: 'recorded', status: 'recorded', rulingId: rid });
      expect(Object.keys(e).sort()).toEqual(['answer', 'contentHash', 'decisionType', 'digest', 'edgeChecks', 'itemId', 'observation', 'rulingId', 'tupleHash', 'type']);
    });
    const holds = posts(f, '/v1/holds').flatMap((x) => x.entries);
    expect(holds).toHaveLength(3);
    for (const h of holds) expect(Object.keys(h).sort()).toEqual(['digest', 'itemId', 'reason', 'type']);
  });

  it('GUARD: the journal and its export hold no text: no body, span, name, reference, link, reason or sender bucket', async () => {
    r = await witnessed({ config: { outcomes: { enabled: true } }, api: { outcomes: {} } });
    await r.run();
    const dir = r.config.dataDir;
    const raw = readdirSync(dir).filter((n) => n.startsWith(JOURNAL_FILE)).map((n) => readFileSync(join(dir, n)).toString('latin1')).join('\n');
    const text = receiptsText(journalOf(r));
    const digests = digestsOf(r);
    const rulings = sent(r, '/v1/rulings').flatMap((b) => b['rulings'] as Ruling[]);
    const secrets = [
      ...plantedBodies(), ...plantedItems().flatMap((i) => [i.externalRef, i.deepLink, i.party.name ?? '', i.party.handle ?? '']),
      ...digests.flatMap((d) => [d.externalRef, d.deepLink, d.excerpt ?? '', d.party.name ?? '', ...d.spans.map((s) => s.text), ...Object.values(d.fields ?? {})]),
      ...rulings.flatMap((x) => [x.reason, x.basis && 'span' in x.basis ? x.basis.span.text : '']),
    ].filter((s) => s.length >= 6);
    expect(secrets.length).toBeGreaterThan(30);
    for (const s of secrets) { expect(raw).not.toContain(s); expect(text).not.toContain(s); }
    // The sender bucket (a pattern fact) is inside an item's digest only, and an item entry has its seven keys and no more.
    expect(digests.some((d) => d.patternFields?.sender !== undefined)).toBe(true);
    expect(text).not.toMatch(/"sender"|"patternFields"|"externalRef"|"party"|"spans"/);
    for (const row of posts(journalOf(r), '/v1/items')) for (const e of row.entries) expect(Object.keys(e).sort()).toEqual(['after', 'channel', 'contentHash', 'contentKeyed', 'digest', 'kind', 'manifestHash', 'nonce', 'receivedAt', 'type']);
  });

  it('GUARD: witness.db is plain SQLite, readable by its owner only, and is made only when witnessing is first used', async () => {
    r = await witnessed({ api: { witness: { noCapability: true } } });
    const rep = await r.run();
    // On, against a ledger that issues no receipts: nothing is witnessed and no journal is started.
    expect(existsSync(join(r.config.dataDir, JOURNAL_FILE))).toBe(false);
    expect(rep.notices).toContain(WITNESS_NOT_ISSUED_NOTICE);
    expect(rep.witness).toBeUndefined();
    expect(JSON.stringify(r.api.requests)).not.toMatch(/"witness"|"nonce"|\/v1\/receipts/);
    r.api.opts = { witness: {} };
    await r.run();
    const file = join(r.config.dataDir, JOURNAL_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file).subarray(0, 15).toString()).toBe('SQLite format 3');
    // Plain: the rows are readable with no key.
    const db = new DatabaseSync(file, { readOnly: true });
    expect((db.prepare('select count(*) as n from row').get() as { n: number }).n).toBeGreaterThan(0);
    db.close();
    for (const n of readdirSync(r.config.dataDir).filter((x) => x.startsWith(JOURNAL_FILE))) expect(statSync(join(r.config.dataDir, n)).mode & 0o077).toBe(0);
  });

  it('GUARD: the row is in the journal BEFORE the request leaves the machine', async () => {
    r = await witnessed();
    const x = r;
    const seen: Array<{ inJournal: boolean; answered: boolean }> = [];
    let noted: string | null = 'not asked';
    const key = await storeKey(x.secrets);
    const rep = await sweepVia(x, async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) as { witness?: { post: string } } : {};
      if (body.witness && seen.length === 0) {
        // While the FIRST hello is on its way: the store already says this edge journals (a process that ends here
        // leaves "witnessed, and a journal", never a journal the store knows nothing of).
        const st = new Store(join(x.config.dataDir, 'store.sqlite'), key);
        noted = st.witnessed() ? st.witnessMeta('journaled') : null;
        st.close();
      }
      if (body.witness) {
        const j = Journal.open(x.config.dataDir, { readOnly: true })!;
        const row = j.rows().find((q) => q.kind === 'post' && q.post === body.witness!.post);
        j.close();
        seen.push({ inJournal: row !== undefined, answered: row?.answer != null });
      }
      return fetch(url, init);
    });
    expect(rep.status).toBe('ok');
    expect(seen.length).toBe(4);
    expect(seen.every((s) => s.inJournal && !s.answered)).toBe(true);
    expect(noted).toBe('1');
  });

  it('GUARD: changed content is a new observation: it is sent after THIS sweep\'s receipt, with the same nonce', async () => {
    r = await witnessed();
    await r.run();
    const first = digestsOf(r);
    changeOne(r, 'Glad');
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.items.changed).toBe(1);
    const [d] = digestsOf(r, before);
    const f = journalOf(r);
    const hello2 = posts(f, '/v1/receipts').at(-1)!.answer!.receipt;
    expect(d!.nonce).toBe(first.find((x) => x.externalRef === d!.externalRef)!.nonce);
    // Not the receipt its first observation was sent after (that one is on the row until the content changes).
    expect(d!.after).toBe(hello2);
    expect(d!.after).not.toBe(first[0]!.after);
    expect(posts(f, '/v1/items').at(-1)!.answer!.acks[0]).toMatchObject({ ack: 'recorded', status: 'changed', observation: 2 });
    expect(r.api.observations.at(-1)).toMatchObject({ observation: 2, after: hello2 });
  });
});

sdescribe('the capability gate and the refusals', () => {
  it('GUARD: witness fields are sent only when the switch is on AND the plan says the ledger issues receipts; off against such a ledger, one line says so', async () => {
    r = await rig({ api: { witness: {} } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness).toBeUndefined();
    expect(JSON.stringify(r.api.requests)).not.toMatch(/"witness"|"nonce"|\/v1\/receipts/);
    expect(existsSync(join(r.config.dataDir, JOURNAL_FILE))).toBe(false);
    expect(rep.notices).toEqual([WITNESS_OFF_NOTICE]);
    expect(summary(rep)).toContain('witness.enabled is off');
    await r.close();
    // The same sweep against a ledger that does not say so: no line.
    r = await rig();
    expect((await r.run()).notices).toEqual([]);
  });

  it('GUARD: on, against a ledger without the flag, the sweep is byte for byte the sweep with the switch off', async () => {
    r = await fixedRig();
    const off = await r.run(undefined, { now: () => AT });
    const offPrint = await fingerprint(r, off);
    await r.close();
    r = await fixedRig({ ...ON }, { witness: { noCapability: true } });
    const on = await r.run(undefined, { now: () => AT });
    const onPrint = await fingerprint(r, on);
    expect(onPrint.requests).toBe(offPrint.requests);
    expect(onPrint.files).toEqual(offPrint.files);
    expect(onPrint.schema).toBe(offPrint.schema);
    // The run record and the output differ by the one notice, and by nothing else.
    const strip = (s: string) => s.split('\n').filter((l) => !l.includes('this ledger does not issue receipts')).join('\n');
    expect(strip(onPrint.printed)).toBe(offPrint.printed);
    const onRecord = JSON.parse(onPrint.record) as SweepReport;
    expect(onRecord.notices).toContain(WITNESS_NOT_ISSUED_NOTICE);
    expect({ ...onRecord, notices: onRecord.notices.filter((n) => n !== WITNESS_NOT_ISSUED_NOTICE) }).toEqual(JSON.parse(offPrint.record));
  });

  it('GUARD: a journal that is not empty and a plan without the flag: refused in preflight, nothing read, nothing posted', async () => {
    r = await witnessed();
    await r.run();
    const before = r.api.requests.length;
    const calls = r.log().length;
    r.api.opts = { witness: { noCapability: true } };
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(EXIT[rep.status]).toBe(3);
    expect(rep.stops).toEqual([WITNESS_STOPPED_LINE]);
    expect(rep.pagesRead).toEqual([]);
    expect(rep.modelCalls).toBe(0);
    expect(r.log().length).toBe(calls);
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs']);
  });

  it('GUARD: WITNESS_AFTER_UNKNOWN stops in preflight; never a retry with after null, never a new journal', async () => {
    r = await witnessed();
    await r.run();
    const held = journalOf(r);
    const newest = posts(held).at(-1)!.answer!.receipt;
    // The ledger loses its last receipts and does NOT say so (no marker).
    r.api.forget(2, false);
    const before = r.api.requests.length;
    const calls = r.log().length;
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(rep.stops).toEqual([WITNESS_AFTER_UNKNOWN_LINE]);
    expect(rep.stops[0]).toMatch(/does not hold the newest receipt this edge was given.*Ask the operator/);
    // The two ways on, neither of them the edge's.
    expect(rep.stops[0]).toMatch(/the operator writes a restore marker.*you sign in again/);
    expect(rep.pagesRead).toEqual([]);
    expect(rep.modelCalls).toBe(0);
    expect(r.log().length).toBe(calls);
    // One hello, naming the newest receipt. Not sent again, and never with null.
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    expect(sent(r, '/v1/receipts', before)[0]!['witness'].after).toBe(newest);
    // The same journal: every earlier row is there, and the refused hello is its newest row.
    const now = journalOf(r);
    expect(now.rows.slice(0, held.rows.length)).toEqual(held.rows);
    // GAP-193(e) (#12269 fix round 1): this sweep's plan read first (the receipts held are new since the last plan row), then the refused hello.
    expect(now.rows).toHaveLength(held.rows.length + 2);
    expect(now.rows[held.rows.length]).toMatchObject({ kind: 'plan', saw: 'running', lastReceipt: newest });
    expect(now.rows.at(-1)).toMatchObject({ kind: 'post', route: '/v1/receipts', sentAfter: newest, answer: { status: 409, code: 'WITNESS_AFTER_UNKNOWN', receipt: null, order: null } });
    expect(receiptsChainBreak(now)).toBeNull();
    // And again: still refused, still naming it.
    const again = await r.run();
    expect(again.status).toBe('refused');
    expect(JSON.parse(r.api.requests.at(-1)!.raw).witness.after).toBe(newest);
  });

  it('GUARD: with witnessing off, a ledger that requires it stops the sweep with the line that says what to turn on', async () => {
    // The ledger's log has a receipt (another, newer edge of the person said hello), and this edge does not witness.
    r = await rig({ api: { witness: {} } });
    r.api.receipts.push({ hash: 'a'.repeat(64), seatId: fakeSeatOf('another edge'), post: 'x', path: '/v1/receipts', mac: '', seq: 1 });
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(EXIT[rep.status]).toBe(3);
    expect(rep.stops.at(-1)).toBe(WITNESS_REQUIRED_LINE);
    expect(rep.stops.at(-1)).toMatch(/requires a witnessing edge.*[Tt]urn witness\.enabled on/);
    // It stopped at the first refusal: one items post, no hold, no ruling, and no ruler ran.
    expect(r.api.requests.filter((q) => q.path === '/v1/items')).toHaveLength(1);
    expect(r.api.requests.filter((q) => ['/v1/holds', '/v1/rulings', '/v1/receipts'].includes(q.path))).toEqual([]);
    expect(rep.callsByStep.ruler).toBe(0);
    expect(rep.witness).toBeUndefined();
    expect(existsSync(join(r.config.dataDir, JOURNAL_FILE))).toBe(false);
  });

  it('GUARD: a refused nonce is a bug: the sweep stops, says so, and does not send the item again in a loop', async () => {
    r = await witnessed();
    let items = 0;
    const rep = await sweepVia(r, async (url, init) => {
      if (pathOf(url) === '/v1/items') {
        items++;
        return new Response(JSON.stringify({ code: 'WITNESS_NONCE_REUSED', message: 'an item nonce was used for another item; nothing was written' }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      return fetch(url, init);
    });
    expect(rep.status).toBe('refused');
    expect(rep.stops.at(-1)).toMatch(/refused an item's nonce \(WITNESS_NONCE_REUSED\).*not something to send again/);
    expect(items).toBe(1);
    expect(rep.callsByStep.ruler).toBe(0);
    expect(rep.witness?.refused).toEqual({ WITNESS_NONCE_REUSED: 1 });
    expect(posts(journalOf(r), '/v1/items')[0]!.answer).toMatchObject({ status: 409, code: 'WITNESS_NONCE_REUSED', receipt: null, acks: [] });
  });

  it('GUARD: a hello answered for another person than the journal\'s is refused: one journal, one person', async () => {
    r = await witnessed();
    await r.run();
    const j = Journal.open(r.config.dataDir)!;
    j.setPersonId('99999999-9999-4999-8999-999999999999');
    j.close();
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(rep.stops[0]).toMatch(/another person than the one this edge's journal/);
    expect(rep.pagesRead).toEqual([]);
  });

  it.each(['receipt', 'seatId', 'personId'])('GUARD: a hello answered without its %s is no hello: the sweep reads nothing, as with the ledger away', async (missing) => {
    r = await witnessed();
    const calls = r.log().length;
    const rep = await sweepVia(r, async (url, init) => {
      const res = await fetch(url, init);
      if (pathOf(url) !== '/v1/receipts') return res;
      const body = await res.json() as Record<string, unknown>;
      delete body[missing];
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    expect(rep.mode).toBe('offline');
    expect(rep.offlineReason).toMatch(/without a receipt, a person or a seat/);
    expect(rep.pagesRead).toEqual([]);
    expect(rep.modelCalls).toBe(0);
    expect(r.log().length).toBe(calls);
    expect(r.api.requests.filter((q) => q.path === '/v1/items')).toEqual([]);
  });

  it('GUARD: the lock is checked before the witness preflight: a sweep whose lock was taken away sends no hello and writes no journal', async () => {
    r = await witnessed();
    const x = r;
    const rep = await sweepVia(x, async (url, init) => {
      // While the pack is being registered (the request before the hello), the lock is removed by hand.
      if (pathOf(url) === '/v1/packs') unlockSweepLock(x.config.dataDir, new Date(), { force: true });
      return fetch(url, init);
    });
    expect(rep.status).toBe('lock-lost');
    expect(x.api.requests.filter((q) => q.path === '/v1/receipts')).toEqual([]);
    expect(existsSync(join(x.config.dataDir, JOURNAL_FILE))).toBe(false);
  });
});

sdescribe('a journal that is gone, empty or not a journal', () => {
  const broken: Array<[string, (file: string) => void]> = [
    ['deleted', (file) => { for (const ext of ['', '-wal', '-shm']) rmSync(`${file}${ext}`, { force: true }); }],
    ['cut to zero bytes', (file) => { for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true }); truncateSync(file, 0); }],
    ['overwritten with something that is no database', (file) => { for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true }); writeFileSync(file, 'this is not a journal '.repeat(400)); }],
    ['missing its last rows', (file) => { const db = new DatabaseSync(file); db.exec('delete from row where n > 2'); db.close(); }],
    // (GAP-193(e): by the first answered row after row 1, not by number: a journal also holds plan rows, which have no answer.)
    ['with an answer taken out of a row', (file) => { const db = new DatabaseSync(file); db.exec('update row set answer = null, ack_link = null where n = (select min(n) from row where answer is not null and n > 1)'); db.close(); }],
  ];

  it.each(broken)('GUARD: %s: the sweep is REFUSED with a line and a run record; no hello with after null, no new journal', async (_what, damage) => {
    r = await witnessed();
    await r.run();
    const file = join(r.config.dataDir, JOURNAL_FILE);
    damage(file);
    const before = r.api.requests.length;
    const calls = r.log().length;
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(rep.stops).toEqual([WITNESS_JOURNAL_LOST_LINE]);
    expect(rep.stops[0]).toMatch(/does not start a new journal by itself.*witness gap --journal-lost/);
    expect(existsSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`))).toBe(true);
    expect(rep.pagesRead).toEqual([]);
    expect(r.log().length).toBe(calls);
    // Not one witnessed request: above all no hello that names no receipt.
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs']);
    // The same with a ledger that no longer says it issues receipts: the lost journal is not taken for "never witnessed".
    r.api.opts = { witness: { noCapability: true } };
    const again = await r.run();
    expect(again.status).toBe('refused');
    expect(again.stops).toEqual([WITNESS_JOURNAL_LOST_LINE]);
    expect(r.api.requests.filter((q) => q.path === '/v1/items')).toHaveLength(1);
  });

  it('GUARD: witness gap --journal-lost is the one way on: a NEW journal whose first row says the old one was lost; refused while a readable journal is there', async () => {
    r = await witnessed();
    await r.run();
    // A journal that is there and readable is never replaced.
    const no = await cli(r, ['witness', 'gap', '--journal-lost']);
    expect(no.code).toBe(1);
    expect(no.err).toMatch(/is there and can be read: it is not lost/);
    const whole = journalOf(r);
    const file = join(r.config.dataDir, JOURNAL_FILE);
    writeFileSync(file, 'this is not a journal '.repeat(400));
    for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true });
    expect((await r.run()).status).toBe('refused');
    // The plain gap cannot help: it has no journal to add to.
    const plain = await cli(r, ['witness', 'gap']);
    expect(plain.code).toBe(1);
    expect(plain.err).toMatch(/cannot be read.*--journal-lost/);
    // (Its write-ahead file, when one is left beside it, is kept with it.)
    writeFileSync(`${file}-wal`, 'left over');
    const yes = await cli(r, ['witness', 'gap', '--journal-lost']);
    expect(yes.code).toBe(0);
    expect(readdirSync(r.config.dataDir).some((n) => n.startsWith(`${JOURNAL_FILE}.lost-`) && n.endsWith('-wal'))).toBe(true);
    // What stood there was kept under another name, not deleted.
    expect(readdirSync(r.config.dataDir).some((n) => n.startsWith(`${JOURNAL_FILE}.lost-`))).toBe(true);
    // An edge whose store never witnessed has lost nothing: refused, and no journal is made.
    const fresh = await rig({ config: { ...ON } });
    try {
      const never = await cli(fresh, ['witness', 'gap', '--journal-lost']);
      expect(never.code).toBe(1);
      expect(never.err).toMatch(/does not show that it ever witnessed/);
      expect(existsSync(join(fresh.config.dataDir, JOURNAL_FILE))).toBe(false);
      await fresh.run();
      expect((await cli(fresh, ['witness', 'gap', '--journal-lost'])).code).toBe(1);
      expect(existsSync(join(fresh.config.dataDir, JOURNAL_FILE))).toBe(false);
    } finally { await fresh.close(); }
    const f = journalOf(r);
    expect(f.rows).toEqual([expect.objectContaining({ n: 1, kind: 'gap', journalLost: true, lastReceipt: null })]);
    expect(receiptsChainBreak(f)).toBeNull();
    // The next sweep goes on: its hello names no receipt (the new journal holds none), and the ledger takes it.
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(sent(r, '/v1/receipts', before)[0]!['witness'].after).toBeNull();
    expect(journalOf(r).rows.length).toBeGreaterThan(1);
    expect(whole.rows.length).toBeGreaterThan(1);
  });
});

sdescribe('post ids, retries and requests with no answer', () => {
  it('GUARD: one post id per request; a retry is the same bytes under the same id and gets the first receipt, which is still the newest', async () => {
    r = await witnessed({ api: { loseAnswer: { '/v1/items': 1 } } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const items = r.api.requests.filter((q) => q.path === '/v1/items');
    expect(items).toHaveLength(2);
    expect(items[1]!.raw).toBe(items[0]!.raw);
    const f = journalOf(r);
    expect(posts(f, '/v1/items')).toHaveLength(1);
    expect(r.api.receipts.filter((x) => x.path === '/v1/items')).toHaveLength(1);
    const row = posts(f, '/v1/items')[0]!;
    // The ledger said so itself (`replayed`); the request named the newest receipt, so its receipt is the newest in turn.
    expect(row.answer).toMatchObject({ receipt: r.api.receipts.find((x) => x.path === '/v1/items')!.hash, replayed: true, order: 2 });
    expect(posts(f, '/v1/holds')[0]!.sentAfter).toBe(row.answer!.receipt);
    expect(r.api.observations).toHaveLength(10);
    const ids = posts(f).map((x) => x.post);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('GUARD: a request answered WITNESS_POST_REUSED goes once more under a NEW post id, as a new row; a second refusal is the answer', async () => {
    r = await witnessed({ api: { reuseFirst: { '/v1/items': 1 } } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const rows = posts(journalOf(r), '/v1/items');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.answer).toMatchObject({ status: 409, code: 'WITNESS_POST_REUSED', receipt: null, acks: [] });
    expect(rows[1]!.answer!.receipt).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[1]!.post).not.toBe(rows[0]!.post);
    expect(rows[1]!.sentAfter).toBe(rows[0]!.sentAfter);
    expect(rep.witness!.refused).toEqual({ WITNESS_POST_REUSED: 1 });
    await r.close();
    r = await witnessed({ api: { reuseFirst: { '/v1/items': 5 } } });
    const rep2 = await r.run();
    expect(r.api.requests.filter((q) => q.path === '/v1/items')).toHaveLength(2);
    expect(posts(journalOf(r), '/v1/items')).toHaveLength(2);
    expect(rep2.stops.some((s) => s.includes('posting items failed') && s.includes('WITNESS_POST_REUSED'))).toBe(true);
  });

  it('GUARD: the process dies after the send and before the answer: the next sweep sends the same bytes under the same post id (after its hello), and the ledger writes nothing twice', async () => {
    r = await witnessed({ config: ONE_TRY, api: { loseAnswer: { '/v1/items': 1 } } });
    const first = await r.run();
    expect(first.stops.some((s) => s.includes('posting items failed'))).toBe(true);
    expect(first.witness!.unanswered).toBe(1);
    const open = posts(journalOf(r), '/v1/items');
    expect(open).toHaveLength(1);
    expect(open[0]!.answer).toBeNull();
    expect(open[0]!.ackLink).toBeNull();
    const firstRaw = r.api.requests.find((q) => q.path === '/v1/items')!.raw;
    const took = r.api.receipts.find((x) => x.path === '/v1/items')!;
    expect(r.api.observations).toHaveLength(10);
    // The exact body waits sealed in the store, under the number of its row: not in the journal, not in the clear.
    const s = await storeOf(r);
    expect(s.pendingPosts().map((p) => [p.post, p.n])).toEqual([[open[0]!.post, open[0]!.n]]);
    s.close();
    for (const body of plantedBodies()) expect(readFileSync(join(r.config.dataDir, 'store.sqlite')).toString('latin1')).not.toContain(body.slice(0, 40));
    const before = r.api.requests.length;
    const second = await r.run();
    expect(second.status).toBe('ok');
    // After the hello (the ledger's word on a restore is heard first), before the sweep's own work: the same bytes, answered with the FIRST receipt.
    expect(paths(r, before).slice(0, 4)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts', 'POST /v1/items']);
    expect(r.api.requests.slice(before).find((q) => q.path === '/v1/items')!.raw).toBe(firstRaw);
    const f = journalOf(r);
    const row = posts(f, '/v1/items')[0]!;
    expect(row.post).toBe(open[0]!.post);
    // An old receipt, come back late: it has no place in the ledger's order and is not the newest (the hello's is).
    expect(row.answer).toMatchObject({ receipt: took.hash, replayed: true, resent: true, order: null });
    expect(row.answer!.lastSentAt).toMatch(/Z$/);
    expect(row.answer!.acks.every((a) => a.ack === 'known' && a.status === 'unchanged')).toBe(true);
    expect(second.witness).toMatchObject({ resent: 1, closed: {} });
    expect(r.api.observations).toHaveLength(10);
    expect(r.api.receipts.filter((x) => x.post === row.post)).toHaveLength(1);
    // The sweep then carried on from the store: the items are posted (already known), held and ruled.
    expect(second.rulings).toBe(7);
    const s2 = await storeOf(r);
    expect(s2.pendingCount()).toBe(0);
    s2.close();
    expect(receiptsChainBreak(f)).toBeNull();
  });

  it('GUARD: the process dies before the send: the row is there, and the next sweep\'s re-send is the ledger\'s first sight of it', async () => {
    r = await witnessed({ config: ONE_TRY, api: { failFirst: { '/v1/items': 1 } } });
    await r.run();
    expect(posts(journalOf(r), '/v1/items')[0]!.answer).toBeNull();
    expect(r.api.observations).toHaveLength(0);
    const second = await r.run();
    expect(second.status).toBe('ok');
    const row = posts(journalOf(r), '/v1/items')[0]!;
    expect(row.answer!.acks.every((a) => a.ack === 'recorded' && a.status === 'new')).toBe(true);
    expect(row.answer!.replayed).toBeUndefined();
    expect(row.answer!.receipt).toBe(r.api.receipts.find((x) => x.post === row.post)!.hash);
    expect(r.api.observations).toHaveLength(10);
    for (const e of row.entries) if (e.type === 'item') expect(r.api.observations.some((o) => o.itemId === itemIdOf2(FAKE_PERSON, e.nonce))).toBe(true);
    expect(second.rulings).toBe(7);
  });

  it('GUARD: a request the ledger HAD taken, and will not replay (it would now write): the row is completed with the receipt the refusal names, its entries "landed", never "refused"', async () => {
    r = await witnessed({ config: ONE_TRY, api: { loseAnswer: { '/v1/items': 1 } } });
    await r.run();
    const open = posts(journalOf(r), '/v1/items')[0]!;
    const took = r.api.receipts.find((x) => x.post === open.post)!;
    // The ledger's log moves under the request: another seat changed one of the items, so the same bytes would now write.
    const [key, held] = [...r.api.items.entries()][0]!;
    r.api.items.set(key, { ...held, contentHash: 'c'.repeat(64) });
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const rows = posts(journalOf(r), '/v1/items');
    expect(rows[0]!.answer).toMatchObject({ status: 409, code: 'WITNESS_POST_REUSED', receipt: took.hash, resent: true });
    expect(rows[0]!.answer!.acks).toEqual(rows[0]!.entries.map(() => ({ ack: 'landed' })));
    expect(rep.witness).toMatchObject({ landed: 1, refused: {} });
    expect(summary(rep)).toContain('1 earlier request(s) the ledger had taken after all');
    // Sent once as it was; what was still due went as the sweep's own request, under its own id.
    const items = sent(r, '/v1/items', before);
    expect(items.map((b) => b['witness'].post)).toEqual([rows[0]!.post, rows[1]!.post]);
    expect(receiptsChainBreak(journalOf(r))).toBeNull();
  });

  it('GUARD: a row whose kept body is gone is closed, never guessed at', async () => {
    r = await witnessed({ config: ONE_TRY, api: { failFirst: { '/v1/items': 1 } } });
    await r.run();
    const s = await storeOf(r);
    s.dropPending(posts(journalOf(r), '/v1/items')[0]!.post);
    s.close();
    const rep2 = await r.run();
    expect(posts(journalOf(r), '/v1/items')[0]!.answer).toMatchObject({ status: null, code: 'EDGE_NO_BODY', receipt: null });
    expect(rep2.witness!.closed).toEqual({ EDGE_NO_BODY: 1 });
    // What it carried was still due: the sweep sent it itself.
    expect(rep2.rulings).toBe(7);
  });

  it('GUARD: a route that never answers does not take the edge offline: its open row waits (never given up, never multiplied), and the sweep goes on', async () => {
    r = await witnessed({ config: ONE_TRY, api: { failFirst: { '/v1/rulings': 999 } } });
    const first = await r.run();
    expect(first.stops.some((s) => s.includes('posting rulings failed'))).toBe(true);
    const open = posts(journalOf(r), '/v1/rulings');
    expect(open).toHaveLength(1);
    expect(open[0]!.answer).toBeNull();
    // Five more sweeps against a ledger whose rulings route answers 503 every time.
    for (let i = 0; i < 5; i++) {
      const before = r.api.requests.length;
      const rep = await r.run();
      // Online, and reading: the hello is answered and the pages are read as on any day.
      expect([rep.status, rep.mode]).toEqual(['ok', 'online']);
      expect(rep.pagesRead).toHaveLength(3);
      // The open row is sent again, once, AFTER the hello; nothing new goes to that route.
      expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts', 'POST /v1/rulings']);
      expect(sent(r, '/v1/rulings', before)[0]!['witness'].post).toBe(open[0]!.post);
      expect(rep.witness).toMatchObject({ resent: 1, closed: {}, waiting: ['/v1/rulings'] });
      expect(rep.stops.some((s) => s.includes('posting rulings failed') && s.includes('still has no answer'))).toBe(true);
    }
    // Still ONE open row, still open: not closed after any number of sweeps, and not one more a sweep.
    const rows = posts(journalOf(r), '/v1/rulings');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.answer).toBeNull();
    // The route answers again: the same request lands, as it was.
    r.api.opts = { witness: {} };
    const back = await r.run();
    expect(back.status).toBe('ok');
    expect(back.witness!.waiting).toBeUndefined();
    expect(posts(journalOf(r), '/v1/rulings')[0]!.answer!.acks.every((a) => a.ack === 'recorded')).toBe(true);
    expect(r.api.rulings).toHaveLength(7);
  });

  it('GUARD: an open row that is not a hello waits fourteen days and no longer: then it is closed (EDGE_TIMED_OUT), its route is free, and the sweep sends what is due', async () => {
    r = await witnessed({ config: ONE_TRY, api: { failFirst: { '/v1/rulings': 999 } } });
    await r.run();
    const open = posts(journalOf(r), '/v1/rulings')[0]!;
    expect(OPEN_ROW_MAX_MS).toBe(14 * 86_400_000);
    const at = (days: number) => ({ now: () => new Date(Date.parse(open.sentAt) + days * 86_400_000) });
    // Thirteen days on: it still waits (and is sent again).
    const waiting = await r.run(undefined, at(13));
    expect(waiting.witness).toMatchObject({ closed: {}, waiting: ['/v1/rulings'], resent: 1 });
    expect(posts(journalOf(r), '/v1/rulings')[0]!.answer).toBeNull();
    // Fifteen days on: closed without sending, and the route is free: the sweep's own rulings post goes (and the ledger, back, takes it).
    r.api.opts = { witness: {} };
    const before = r.api.requests.length;
    const done = await r.run(undefined, at(15));
    expect(posts(journalOf(r), '/v1/rulings')[0]!.answer).toMatchObject({ status: null, code: 'EDGE_TIMED_OUT', receipt: null });
    expect(done.witness).toMatchObject({ closed: { EDGE_TIMED_OUT: 1 }, resent: 0 });
    expect(done.witness!.waiting).toBeUndefined();
    const own = sent(r, '/v1/rulings', before);
    expect(own).toHaveLength(1);
    expect(own[0]!['witness'].post).not.toBe(open.post);
    expect(r.api.rulings).toHaveLength(7);
  });

  it('GUARD: while the outcomes route waits, a pending outcome is not counted against: it does not drift toward being parked or given up', async () => {
    r = await witnessed({ config: { ...ONE_TRY, outcomes: { enabled: true } }, api: { outcomes: {} } });
    const x = r;
    await x.run();
    const s = await storeOf(x);
    const ruled = posts(journalOf(x), '/v1/rulings')[0]!.entries[0]!;
    if (ruled.type !== 'ruling') throw new Error('not a ruling');
    const it = digestsOf(x).map((d) => s.get(`linkedin|${d.externalRef}`)!).find((i) => i.itemId === ruled.itemId)!;
    s.addWatch({ rulingId: ruled.rulingId!, itemKey: it.key, itemId: it.itemId!, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
      { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
    s.addObs({ rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list', itemKey: it.key, observedAt: '2026-12-01T10:00:00Z' });
    s.close();
    x.api.opts = { witness: {}, outcomes: {}, failFirst: { '/v1/outcomes': 999 } };
    for (let i = 0; i < 6; i++) {
      const rep = await x.run();
      expect(rep.status).toBe('ok');
      if (i > 0) expect(rep.witness).toMatchObject({ waiting: ['/v1/outcomes'] });
    }
    expect(posts(journalOf(x), '/v1/outcomes')).toHaveLength(1);
    const s2 = await storeOf(x);
    try {
      // Still pending, with nothing counted against it: no try, no "kept", no "early".
      expect(s2.obs({ rulingId: ruled.rulingId! })[0]).toMatchObject({ state: 'pending', tries: 0, kept: 0, early: 0 });
    } finally { s2.close(); }
    // The route answers again: it is posted.
    x.api.opts = { witness: {}, outcomes: {} };
    await x.run();
    const s3 = await storeOf(x);
    try { expect(s3.obs({ rulingId: ruled.rulingId! })[0]!.state).not.toBe('pending'); } finally { s3.close(); }
  });

  it('GUARD: an unanswered hello is settled before any new hello, however long it takes: there is never a second open hello, and never a new one in its place', async () => {
    r = await witnessed({ config: ONE_TRY });
    await r.run();
    r.api.opts = { witness: {}, failFirst: { '/v1/receipts': 99 } };
    const calls = r.log().length;
    const off = await r.run();
    expect(off.mode).toBe('offline');
    expect(off.offlineReason).toMatch(/did not answer the hello/);
    expect(off.pagesRead).toEqual([]);
    expect(r.log().length).toBe(calls);
    const f = journalOf(r);
    const open = f.rows.at(-1)!;
    expect(open).toMatchObject({ route: '/v1/receipts', answer: null });
    // Still away, sweep after sweep: the SAME hello is sent again each time (its post id), no new row is written, and it
    // is never given up. Not even when its kept body is gone: a hello is its witness fields, and the row holds them.
    const firstBytes = r.api.requests.filter((q) => q.path === '/v1/receipts').at(-1)!.raw;
    const st = await storeOf(r);
    st.dropPending((open as Post).post);
    st.close();
    for (let i = 0; i < 5; i++) {
      const before = r.api.requests.length;
      const still = await r.run();
      expect(still.mode).toBe('offline');
      expect(still.offlineReason).toMatch(/did not answer a hello of an earlier sweep/);
      expect(sent(r, '/v1/receipts', before).map((b) => b['witness'].post)).toEqual([(open as Post).post]);
      expect(r.api.requests.at(-1)!.raw).toBe(firstBytes);
      expect(still.witness!.closed).toEqual({});
    }
    expect(journalOf(r).rows).toHaveLength(f.rows.length);
    expect(journalOf(r).rows.at(-1)!.answer).toBeNull();
    // Nor after any length of time: the fourteen days of other rows are not a hello's.
    const muchLater = await r.run(undefined, { now: () => new Date(Date.now() + 40 * 86_400_000) });
    expect(muchLater.witness!.closed).toEqual({});
    expect(journalOf(r).rows.at(-1)!.answer).toBeNull();
    expect(JSON.parse(r.api.requests.at(-1)!.raw).witness.post).toBe((open as Post).post);
    // Back: the old hello first, as it was; then this sweep's own, naming the receipt the old one got.
    r.api.opts = { witness: {} };
    const n = r.api.requests.length;
    const back = await r.run();
    expect(back.status).toBe('ok');
    const hellos = sent(r, '/v1/receipts', n);
    expect(hellos.map((b) => b['witness'].post)[0]).toBe((open as Post).post);
    const rows = posts(journalOf(r), '/v1/receipts');
    const old = rows.find((x) => x.post === (open as Post).post)!;
    expect(old.answer!.receipt).toMatch(/^[0-9a-f]{64}$/);
    expect(hellos[1]!['witness'].after).toBe(old.answer!.receipt);
    expect(journalOf(r).rows.every((x) => x.kind !== 'post' || x.answer !== null)).toBe(true);
  });

  it('GUARD: a kept body that belongs to no open row is removed, and kept bodies go by the retention like everything sealed', async () => {
    r = await witnessed({ config: ONE_TRY, api: { failFirst: { '/v1/items': 1 } } });
    await r.run();
    const open = posts(journalOf(r), '/v1/items')[0]!;
    const s = await storeOf(r);
    // The process ended between a body and its row: a body with no row.
    s.putPending('33333333-3333-4333-8333-333333333333', 99, '/v1/holds', { holds: [] }, new Date().toISOString());
    expect(s.pendingCount()).toBe(2);
    s.close();
    r.api.opts = { witness: {}, failFirst: { '/v1/items': 99 } };
    const waited = await r.run();
    expect(waited.witness).toMatchObject({ waiting: ['/v1/items'] });
    const s2 = await storeOf(r);
    expect(s2.pendingPosts().map((p) => p.post)).toEqual([open.post]);
    // Older than the retention: gone with the items of that age.
    s2.putPending('44444444-4444-4444-8444-444444444444', 98, '/v1/holds', { holds: [] }, '2020-01-01T00:00:00.000Z');
    s2.purge(new Date(Date.now() - 90 * 86_400_000));
    expect(s2.pendingPosts().map((p) => p.post)).toEqual([open.post]);
    s2.close();
  });
});

sdescribe('the session, by itself', () => {
  const tmp = async () => { r = await witnessed(); return r; };
  const stubStore = (calls: string[] = []): WitnessStore => ({
    witnessObservationOf: () => null, putPending: () => undefined, getPending: () => null, dropPending: () => undefined, dropPendingExcept: () => 0,
    witnessMeta: () => null, setWitnessMeta: () => undefined, witnessRequeueAll: () => ({ requeued: 0, left: 0 }),
    witnessRequeueByNonce: (n) => { calls.push(`item ${n.slice(0, 2)}`); return true; }, witnessDropLostAfters: () => 0,
    witnessRerule: () => { calls.push('ruling'); return true; }, witnessRehold: () => { calls.push('hold'); return true; }, witnessWatchLost: () => true,
    witnessOutcomePending: () => { calls.push('outcome'); return true; },
  });
  const ok = (body: Record<string, unknown>): Reply => ({ ok: true, status: 200, body });
  const fail = (status: number | null, code = ''): Reply => ({ ok: false, status, body: code ? { code } : null, error: 'x' });
  const hex = (c: string) => c.repeat(64);
  const itemBody = (n: number) => ({ items: Array.from({ length: n }, (_, i) => ({
    channel: 'linkedin', kind: 'invite', manifestHash: hex('a'), externalRef: `made-up-${i}`, deepLink: 'https://www.linkedin.com/x', contentHash: hex('b'), party: {}, receivedAt: '2026-12-01T10:00:00.000Z',
    triggerHits: [], firstOfKind: false, personWritten: false, spans: [], nonce: hex(String(i + 1)),
  })) });

  it('GUARD: a receipt that comes back for a request sent again does NOT become the newest, unless that request named the newest', async () => {
    const x = await tmp();
    const j = Journal.open(x.config.dataDir, { create: true })!;
    const s = new WitnessSession({ journal: j, store: stubStore(), now: () => new Date() });
    try {
      const a = s.begin('/v1/receipts', {});
      s.answered(a.n, ok({ receipt: hex('1'), personId: FAKE_PERSON, seatId: seatOf(x) }));
      // An items post that gets no answer; then the next sweep's hello does.
      const b = s.begin('/v1/items', itemBody(1));
      s.answered(b.n, fail(null));
      const c = s.begin('/v1/receipts', {});
      s.answered(c.n, ok({ receipt: hex('3'), personId: FAKE_PERSON, seatId: seatOf(x) }));
      expect(s.newestReceipt()).toBe(hex('3'));
      // Its answer comes late, to the same bytes sent again: the ledger's FIRST receipt for it, from before the hello's.
      s.answered(b.n, ok({ items: [{ itemId: itemIdOf2(FAKE_PERSON, hex('1')), status: 'unchanged', observation: 1 }], receipt: hex('2'), replayed: true }), { resend: true });
      expect(s.newestReceipt()).toBe(hex('3'));
      const rows = j.rows() as Post[];
      expect(rows[1]!.answer).toMatchObject({ receipt: hex('2'), order: null, replayed: true, resent: true, n: 3 });
      expect([rows[0]!.answer!.order, rows[2]!.answer!.order]).toEqual([1, 2]);
      // So the next request names the hello's receipt, not the late one.
      expect(s.begin('/v1/holds', { holds: [] }).witness.after).toBe(hex('3'));
      // A replayed receipt for a request that named the newest IS the newest (it stands after it).
      const d = s.begin('/v1/receipts', {});
      s.answered(d.n, ok({ receipt: hex('4'), replayed: true, personId: FAKE_PERSON, seatId: seatOf(x) }), { resend: true });
      // (`d` named the newest when it was sent only if nothing came between: the open `holds` row holds no receipt.)
      expect(s.newestReceipt()).toBe(hex('4'));
      expect(receiptsChainBreak(j.export())).toBeNull();
    } finally { j.close(); }
  });

  it('GUARD: an items answer with another count than the request names no entry; a 501 is an answer (the row is closed), a 503 is not (it stays open)', async () => {
    const x = await tmp();
    const j = Journal.open(x.config.dataDir, { create: true })!;
    const s = new WitnessSession({ journal: j, store: stubStore(), now: () => new Date() });
    try {
      s.answered(s.begin('/v1/receipts', {}).n, ok({ receipt: hex('1'), personId: FAKE_PERSON, seatId: seatOf(x) }));
      const a = s.begin('/v1/items', itemBody(2));
      s.answered(a.n, ok({ items: [{ itemId: itemIdOf2(FAKE_PERSON, hex('1')), status: 'new', observation: 1 }], receipt: hex('2') }));
      expect((j.row(a.n) as Post).answer!.acks).toEqual([{ ack: 'none' }, { ack: 'none' }]);
      const b = s.begin('/v1/outcomes', { outcomes: [] });
      s.answered(b.n, fail(503, 'UNAVAILABLE'));
      expect(j.row(b.n)!.answer).toBeNull();
      const c = s.begin('/v1/holds', { holds: [] });
      s.answered(c.n, fail(501, 'NOT_IN_T1'));
      expect(j.row(c.n)!.answer).toMatchObject({ status: 501, code: 'NOT_IN_T1', receipt: null });
      expect([stillOpen(null), stillOpen(429), stillOpen(500), stillOpen(503), stillOpen(501), stillOpen(409), stillOpen(400)]).toEqual([true, true, true, true, false, false, false]);
    } finally { j.close(); }
  });

  it('GUARD: the search asks at most as many questions as it is allowed, and concludes nothing when it runs out', async () => {
    const x = await tmp();
    const j = Journal.open(x.config.dataDir, { create: true })!;
    const s = new WitnessSession({ journal: j, store: stubStore(), now: () => new Date(), probesMax: 2 });
    try {
      for (let i = 1; i <= 9; i++) s.answered(s.begin('/v1/receipts', {}).n, ok({ receipt: hex(String(i)), personId: FAKE_PERSON, seatId: seatOf(x), ...(i === 9 ? { unknownAfter: true } : {}) }));
      const owed = j.restoreOwed()!;
      expect(owed).toEqual({ seen: 9, lost: hex('8') });
      let asked = 0;
      const client = { post: async () => { asked++; return ok({}); } } as unknown as PlaneClient;
      expect(await s.searchRestore(client, owed)).toBe(false);
      expect(asked).toBe(2);
      expect(j.rows().some((q) => q.kind === 'restore')).toBe(false);
      expect(j.restoreOwed()).toEqual(owed);
    } finally { j.close(); }
  });

  it('GUARD: a receipt with no known place is not asked about when the answer follows: lost when the receipt its request named is lost, held when a held receipt\'s request named it', async () => {
    const x = await tmp();
    const j = Journal.open(x.config.dataDir, { create: true })!;
    const s = new WitnessSession({ journal: j, store: stubStore(), now: () => new Date() });
    try {
      const row = (sentAfter: string | null, receipt: string, first: boolean, more: Record<string, unknown> = {}) => {
        const n = j.begin({ seatId: seatOf(x), route: '/v1/receipts', post: `00000000-0000-4000-8000-${receipt.slice(0, 12)}`, sentAfter, sentAt: '2026-12-01T10:00:00Z', entries: [] });
        j.answer(n, { at: '2026-12-01T10:00:01Z', status: 200, receipt, code: null, seatId: seatOf(x), acks: [], ...more }, { first });
      };
      // Placed, in the ledger's order: 1, 2, 3, 4, a. With no known place: b (its request named 1; the request of 2 named b)
      // and c (its request named 1; no request named it).
      row(null, hex('1'), true);
      row(hex('1'), hex('2'), true);
      row(hex('1'), hex('b'), false, { replayed: true });
      row(hex('2'), hex('3'), true);
      row(hex('3'), hex('4'), true);
      row(hex('4'), hex('a'), true);
      row(hex('1'), hex('c'), false, { replayed: true });
      // And d: its request named 3.
      row(hex('3'), hex('d'), false, { replayed: true });
      // The request that got 2 is made to have named b (as a request sent while b was the newest it knew would).
      (j as unknown as { db: DatabaseSync }).db.exec(`update row set sent = replace(sent, '"sentAfter":"${hex('1')}","sentAt":"2026-12-01T10:00:00Z","entries":[]', '"sentAfter":"${hex('b')}","sentAt":"2026-12-01T10:00:00Z","entries":[]') where n = 2`);
      const rows = j.rows() as Post[];
      expect(rows[1]!.sentAfter).toBe(hex('b'));
      expect(rows.filter((q) => q.answer!.order === null).map((q) => q.answer!.receipt)).toEqual([hex('b'), hex('c'), hex('d')]);
      // The ledger says it was restored: the newest receipt (a) is one it does not hold.
      const newest = j.newestReceipt()!;
      row(newest, hex('f'), true, { unknownAfter: true });
      const owed = j.restoreOwed()!;
      // The ledger holds p1 and p2 only.
      const held = new Set([hex('1'), hex('2')]);
      const asked: string[] = [];
      const client = { post: async (_p: string, _b: unknown, _n: unknown, _f: unknown, w: { after: string }) => { asked.push(w.after); return held.has(w.after) ? ok({}) : fail(409, 'WITNESS_AFTER_UNKNOWN'); } } as unknown as PlaneClient;
      expect(await s.searchRestore(client, owed)).toBe(true);
      // u2 was not asked about: p2, whose request named it, is held. Only u3 had to be asked.
      expect(asked).not.toContain(hex('b'));
      expect(asked.filter((a) => a === hex('c'))).toHaveLength(1);
      const note = j.rows().filter((q) => q.kind === 'restore')[0]!;
      expect(note).toMatchObject({ lastHeld: hex('2') });
      expect(j.goneIn(note.n)).not.toContain(hex('b'));
      expect(j.goneIn(note.n)).toContain(hex('c'));
      expect(j.goneIn(note.n)).toContain(hex('3'));
      // d was not asked about either: the receipt its request named (3) is lost, so it is.
      expect(asked).not.toContain(hex('d'));
      expect(j.goneIn(note.n)).toContain(hex('d'));
    } finally { j.close(); }
  });

  it('GUARD: a row completed from the refusal of its post id keeps what the refusal says of the receipt: a restore is not missed because the first answer was lost', async () => {
    const x = await tmp();
    const j = Journal.open(x.config.dataDir, { create: true })!;
    const s = new WitnessSession({ journal: j, store: stubStore(), now: () => new Date() });
    try {
      s.answered(s.begin('/v1/receipts', {}).n, ok({ receipt: hex('1'), personId: FAKE_PERSON, seatId: seatOf(x) }));
      const a = s.begin('/v1/holds', { holds: [] });
      s.answered(a.n, fail(null));
      expect(j.restoreOwed()).toBeNull();
      s.answered(a.n, { ok: false, status: 409, body: { code: 'WITNESS_POST_REUSED', receipt: hex('2'), unknownAfter: true, restoredSince: true }, error: 'x' }, { resend: true });
      expect((j.row(a.n) as Post).answer).toMatchObject({ status: 409, code: 'WITNESS_POST_REUSED', receipt: hex('2'), unknownAfter: true, restoredSince: true, resent: true });
      // And it is owed, as for any answer that says so.
      expect(j.restoreOwed()).toEqual({ seen: (j.row(a.n) as Post).answer!.n, lost: hex('1') });
      // One that says `restoredSince` alone: owed too, with nothing named as lost.
      const b = s.begin('/v1/holds', { holds: [] });
      s.answered(b.n, { ok: false, status: 409, body: { code: 'WITNESS_POST_REUSED', receipt: hex('3'), restoredSince: true }, error: 'x' }, { resend: true });
      expect(j.restoreOwed()).toMatchObject({ lost: null });
    } finally { j.close(); }
  });

  it('GUARD: what the ledger had refused, called stale or not named is not sent again after a restore; an item in two lost rows is one item', async () => {
    const x = await tmp();
    const calls: string[] = [];
    const j = Journal.open(x.config.dataDir, { create: true })!;
    const s = new WitnessSession({ journal: j, store: stubStore(calls), now: () => new Date() });
    try {
      s.answered(s.begin('/v1/receipts', {}).n, ok({ receipt: hex('1'), personId: FAKE_PERSON, seatId: seatOf(x) }));
      const id = (i: number) => itemIdOf2(FAKE_PERSON, hex(String(i)));
      // Four items: taken, stale, not named (the answer's count is short for the next post), and taken again later (changed).
      const a = s.begin('/v1/items', itemBody(2));
      s.answered(a.n, ok({ items: [{ itemId: id(1), status: 'new', observation: 1 }, { itemId: id(2), status: 'stale', observation: 3 }], receipt: hex('2') }));
      const b = s.begin('/v1/items', itemBody(1));
      s.answered(b.n, ok({ items: [{ itemId: id(1), status: 'changed', observation: 2 }], receipt: hex('3') }));
      const c = s.begin('/v1/holds', { holds: [{ itemId: id(1), reason: 'trigger', span: { text: 'x', start: 0, end: 1 } }, { itemId: id(2), reason: 'trigger', span: { text: 'x', start: 0, end: 1 } }] });
      s.answered(c.n, ok({ holds: [{ itemId: id(1), status: 'raised' }, { itemId: id(2), status: 'rejected', code: 'UNKNOWN_ITEM' }], receipt: hex('4') }));
      const d = s.begin('/v1/items', itemBody(2));
      s.answered(d.n, ok({ items: [{ itemId: id(1), status: 'unchanged', observation: 2 }], receipt: hex('5') }));
      // The ledger lost everything after the hello.
      j.restore('2026-12-01T10:00:00Z', { seen: 99, lost: hex('5'), lastHeld: hex('1'), gone: [hex('2'), hex('3'), hex('4'), hex('5')] });
      s.applyRestores();
      // Item 1 once (it is in two lost rows), its hold; not the stale item, not the refused hold, not the unnamed entries.
      expect(calls).toEqual(['item 11', 'hold']);
      expect(s.block().recovery).toMatchObject({ lostReceipts: 4, items: 1, holds: 1 });
    } finally { j.close(); }
  });
});

sdescribe('what the store remembers of a restore', () => {
  it('GUARD: "applied" is kept by the restore row\'s own link: a new journal\'s restore, at the same row number as one of the journal that was lost, is still applied', async () => {
    r = await witnessed();
    const x = r;
    const meta = new Map<string, string>();
    const calls: string[] = [];
    const store: WitnessStore = {
      witnessObservationOf: () => null, putPending: () => undefined, getPending: () => null, dropPending: () => undefined, dropPendingExcept: () => 0,
      witnessMeta: (k) => meta.get(k) ?? null, setWitnessMeta: (k, v) => { meta.set(k, v); }, witnessRequeueAll: () => ({ requeued: 0, left: 0 }),
      witnessRequeueByNonce: () => { calls.push('item'); return true; }, witnessDropLostAfters: () => 0, witnessRerule: () => true, witnessRehold: () => true, witnessWatchLost: () => true, witnessOutcomePending: () => true,
    };
    const one = (dir: string, receipt: string) => {
      const j = Journal.open(dir, { create: true })!;
      const s = new WitnessSession({ journal: j, store, now: () => new Date() });
      try {
        const a = s.begin('/v1/items', { items: [{ channel: 'linkedin', kind: 'invite', manifestHash: 'a'.repeat(64), externalRef: 'made-up', deepLink: 'https://www.linkedin.com/x', contentHash: 'b'.repeat(64), party: {}, receivedAt: '2026-12-01T10:00:00.000Z', triggerHits: [], firstOfKind: false, personWritten: false, spans: [], nonce: 'c'.repeat(64) }] });
        s.answered(a.n, { ok: true, status: 200, body: { items: [{ itemId: itemIdOf2(FAKE_PERSON, 'c'.repeat(64)), status: 'new', observation: 1 }], receipt } });
        // The restore row is row 2 in both journals.
        expect(j.restore('2026-12-01T10:00:00Z', { seen: 1, lost: receipt, lastHeld: null, gone: [receipt] })).toBe(2);
        s.applyRestores();
        // And once only for one row.
        s.applyRestores();
      } finally { j.close(); }
    };
    one(join(x.dir, 'journal-a'), '1'.repeat(64));
    expect(calls).toEqual(['item']);
    // The journal was lost; a new one, in which another restore is again row 2. The store is the same store.
    one(join(x.dir, 'journal-b'), '2'.repeat(64));
    expect(calls).toEqual(['item', 'item']);
  });
});

sdescribe('adopted items, a new seat, and a sweep that does not witness', () => {
  it('GUARD: an item the ledger already knew under another id is journaled as adopted, and nothing fails', async () => {
    r = await witnessed();
    await r.run();
    const firstIds = r.api.observations.map((o) => o.itemId).sort();
    const firstRef = digestsOf(r)[0]!.externalRef;
    // The item store is lost; the journal (another file) is not. The store no longer says the edge witnessed: every item is new to it.
    for (const f of ['store.sqlite', 'store.sqlite-wal', 'store.sqlite-shm']) rmSync(join(r.config.dataDir, f), { force: true });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness!.adopted).toBe(10);
    expect(summary(rep)).toContain('10 item(s) the ledger already knew under another id');
    const row = posts(journalOf(r), '/v1/items').at(-1)!;
    row.entries.forEach((e, i) => {
      const a = row.answer!.acks[i]!;
      if (e.type !== 'item') throw new Error('not an item');
      expect(a).toMatchObject({ ack: 'known', status: 'unchanged', adopted: true });
      expect(a.itemId).not.toBe(itemIdOf2(FAKE_PERSON, e.nonce));
      expect(firstIds).toContain(a.itemId);
    });
    expect(r.api.observations.map((o) => o.itemId).sort()).toEqual(firstIds);
    const s = await storeOf(r);
    try { expect(firstIds).toContain(s.get(`linkedin|${firstRef}`)!.itemId); } finally { s.close(); }
  });

  it('GUARD: after a new sign-in the same journal goes on under the new seat, and an item never answered for is fixed to a receipt of the NEW seat', async () => {
    r = await witnessed({ config: ONE_TRY, api: { failFirst: { '/v1/items': 1 } } });
    await r.run();
    const seatA = seatOf(r);
    const s = await storeOf(r);
    const firstRef = digestsOf(r)[0]!.externalRef;
    const was = s.witnessOf(`linkedin|${firstRef}`);
    s.close();
    expect(was.afterSeat).toBe(seatA);
    const oldReceipts = r.api.receipts.filter((x) => x.seatId === seatA).map((x) => x.hash);
    expect(oldReceipts).toContain(was.after);
    // The person signs in again: another token, another seat.
    await r.secrets.set(SECRET.seatToken, 'bst_test_token_second_seat_00000');
    const seatB = fakeSeatOf('Bearer bst_test_token_second_seat_00000');
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness).toMatchObject({ seatId: seatB, seatChanged: true, closed: { EDGE_SEAT_CHANGED: 1 }, resent: 0 });
    const f = journalOf(r);
    expect(f.seats).toEqual([seatA, seatB]);
    expect(receiptsChainBreak(f)).toBeNull();
    // The old seat's open row is closed, not sent under the new seat: the hello is the first witnessed request.
    expect(posts(f, '/v1/items')[0]!.answer).toMatchObject({ status: null, code: 'EDGE_SEAT_CHANGED' });
    expect(paths(r, before).slice(0, 3)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    // The new seat's hello row carries the seat the edge believed it had (the old one); its answer says the new one.
    expect(posts(f, '/v1/receipts').at(-1)).toMatchObject({ seatId: seatA, answer: { seatId: seatB } });
    const digests = digestsOf(r, before);
    const newReceipts = r.api.receipts.filter((x) => x.seatId === seatB).map((x) => x.hash);
    expect(digests).toHaveLength(10);
    for (const d of digests) { expect(newReceipts).toContain(d.after); expect(oldReceipts).not.toContain(d.after); }
    expect(digests.find((d) => d.externalRef === firstRef)!.nonce).toBe(was.nonce);
    expect(r.api.observations).toHaveLength(10);
    expect(r.api.observations.every((o) => o.seatId === seatB && o.after !== null && newReceipts.includes(o.after))).toBe(true);
  });

  it('GUARD: content that changes in a sweep that does not witness still resets what the item row held for the witness', async () => {
    r = await witnessed();
    await r.run();
    const s = await storeOf(r);
    // The invitation `changeOne` changes: the one whose text holds the sentence it replaces.
    const ref = digestsOf(r).find((d) => s.get(`linkedin|${d.externalRef}`)!.body.includes('Happy to share what we tried'))!.externalRef;
    // As after a restore: the row says "send again with no receipt".
    const nonce = s.witnessOf(`linkedin|${ref}`).nonce!;
    expect(s.witnessRequeueByNonce(nonce)).toBe(true);
    s.setPosted(`linkedin|${ref}`, itemIdOf2(FAKE_PERSON, nonce));
    s.setState(`linkedin|${ref}`, 'done');
    expect(s.witnessOf(`linkedin|${ref}`)).toMatchObject({ resend: true });
    s.close();
    // The switch is turned off, and the item's content changes. (The ledger then refuses the post; the row is what matters.)
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: false } };
    changeOne(r, 'Glad');
    const rep = await r.run();
    expect(rep.items.changed).toBe(1);
    const s2 = await storeOf(r);
    try { expect(s2.witnessOf(`linkedin|${ref}`)).toEqual({ nonce, after: null, afterSeat: null, resend: false, observation: null }); } finally { s2.close(); }
    // So when the switch is on again, the new observation goes with a receipt, not with none.
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: true } };
    const before = r.api.requests.length;
    await r.run();
    const d = digestsOf(r, before).find((x) => x.externalRef === ref)!;
    expect(d.after).toMatch(/^[0-9a-f]{64}$/);
  });
});

sdescribe('a ledger restored from a backup', () => {
  it('GUARD: the hello\'s answer says so; the lost items are sent again with their ORIGINAL nonce and an explicit after null, and never pass the ruler again', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    const f0 = journalOf(x);
    const nonces = posts(f0, '/v1/items')[0]!.entries.map((e) => (e.type === 'item' ? e.nonce : ''));
    const newest = posts(f0).at(-1)!.answer!.receipt!;
    // Everything since the first hello is gone: the items, the holds, the rulings. The operator ran the restore command.
    x.api.forget(x.api.receipts.length - 1);
    expect(x.api.observations).toHaveLength(0);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    // The hello names the lost receipt (taken: the ledger's log says it was restored), and its ANSWER says so.
    const hellos = sent(x, '/v1/receipts', before).map((b) => b['witness'] as { after: string | null });
    expect(hellos[0]!.after).toBe(newest);
    const f = journalOf(x);
    const flagged = posts(f, '/v1/receipts').find((q) => q.answer?.unknownAfter === true)!;
    expect(flagged).toMatchObject({ sentAfter: newest });
    expect(flagged.probe).toBeUndefined();
    // Then the search: questions about receipts it holds, each marked as a question; none names null.
    const probes = posts(f).filter((q) => q.probe === true);
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.length).toBeLessThanOrEqual(Math.ceil(Math.log2(posts(f0).length)) + 1);
    expect(hellos.every((h) => h.after !== null)).toBe(true);
    expect(rep.witness!.probes).toBe(probes.length);
    // The items again: the same nonces, each with `after: null` said outright (the key is there, and it is null).
    const digests = sent(x, '/v1/items', before).flatMap((b) => b['items'] as Array<Record<string, unknown>>);
    expect(digests.map((d) => d['nonce'])).toEqual(nonces);
    for (const d of digests) { expect('after' in d).toBe(true); expect(d['after']).toBeNull(); }
    expect(x.api.observations.map((o) => o.itemId)).toEqual(nonces.map((n) => itemIdOf2(FAKE_PERSON, n)));
    expect(x.api.observations.every((o) => o.after === null)).toBe(true);
    // NO extractor or ruler ran again: the stored rulings went back as they were.
    expect(rep.callsByStep.extractor).toBe(0);
    expect(rep.callsByStep.ruler).toBe(0);
    expect(x.api.rulings).toHaveLength(7);
    expect(x.api.holds.size).toBe(3);
    expect(rep.witness!.recovery).toMatchObject({ lostReceipts: 3, items: 10, itemsGone: 0, rulings: 0, holds: 0 });
    expect(summary(rep)).toContain('THE LEDGER WAS RESTORED FROM A BACKUP');
    // The journal's own note: which answer said so, what was lost, the newest receipt the ledger still holds, how many are gone.
    expect(f.rows.filter((q) => q.kind === 'restore')).toEqual([expect.objectContaining({ seen: flagged.answer!.n, lost: newest, lastHeld: posts(f0)[0]!.answer!.receipt, lostReceipts: 3 })]);
    expect(receiptsChainBreak(f)).toBeNull();
    // Once: the next sweep sends one hello and nothing again.
    const n = x.api.requests.length;
    const next = await x.run();
    expect(next.witness!.recovery).toBeUndefined();
    expect(paths(x, n)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    expect(x.api.rulings).toHaveLength(7);
  });

  it('GUARD: only what the journal shows as lost is sent again: a ruling whose item survived goes alone, and what survived whole is left', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    const f0 = journalOf(x);
    expect(posts(f0).at(-1)!.route).toBe('/v1/rulings');
    x.api.forget(1);
    expect(x.api.rulings).toHaveLength(0);
    expect(x.api.observations).toHaveLength(10);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(sent(x, '/v1/items', before)).toEqual([]);
    expect(sent(x, '/v1/holds', before)).toEqual([]);
    expect(sent(x, '/v1/rulings', before)).toHaveLength(1);
    expect(rep.callsByStep.ruler).toBe(0);
    expect(x.api.rulings).toHaveLength(7);
    expect(rep.witness!.recovery).toMatchObject({ lostReceipts: 1, items: 0, rulings: 7, holds: 0 });
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toEqual([expect.objectContaining({ lastHeld: receiptOfRow(f0, '/v1/holds'), lostReceipts: 1 })]);
    const again = posts(journalOf(x), '/v1/rulings').at(-1)!;
    expect(again.entries.map((e) => (e.type === 'ruling' ? e.rulingId : null))).toEqual(posts(f0, '/v1/rulings')[0]!.entries.map((e) => (e.type === 'ruling' ? e.rulingId : null)));
    expect(again.answer!.acks.every((a) => a.ack === 'recorded')).toBe(true);
  });

  it('GUARD: a second restore is searched among the receipts the first did not lose: the right last receipt, the right count, nothing sent twice', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    const f0 = journalOf(x);
    // The first restore loses the items, the holds and the rulings (three receipts); the edge puts them back.
    x.api.forget(x.api.receipts.length - 1);
    const one = await x.run();
    expect(one.witness!.recovery).toMatchObject({ lostReceipts: 3, items: 10 });
    const f1 = journalOf(x);
    expect(posts(f1).at(-1)!.route).toBe('/v1/rulings');
    const keptLast = posts(f1).at(-2)!.answer!.receipt;
    // The second restore loses ONE receipt: the rulings post the edge had just sent again.
    x.api.forget(1);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    const marks = journalOf(x).rows.filter((q) => q.kind === 'restore');
    expect(marks).toHaveLength(2);
    // Not "the first hello" and not four: the receipt just before the lost one, and one. (The three receipts the first
    // restore lost stand, in the journal, between the first hello and everything since: asked about again, the ledger
    // says "lost" again, and the search would settle on the first hello.)
    expect(marks[1]).toMatchObject({ lastHeld: keptLast, lostReceipts: 1 });
    expect(marks[1]!.kind === 'restore' && marks[1]!.lastHeld).not.toBe(posts(f0)[0]!.answer!.receipt);
    expect(rep.witness!.recovery).toMatchObject({ lostReceipts: 1, items: 0, rulings: 7 });
    expect(sent(x, '/v1/items', before)).toEqual([]);
    expect(sent(x, '/v1/rulings', before).flatMap((b) => b['rulings'])).toHaveLength(7);
    // No question was asked about a receipt the first restore had already lost.
    const gone1 = new Set(posts(f0).slice(1).map((q) => q.answer!.receipt));
    for (const b of sent(x, '/v1/receipts', before)) expect(gone1.has(b['witness'].after)).toBe(false);
  });

  it('GUARD: an item that had changed before the restore comes back as observation 1; its ruling has another id, and what was watched for the lost one moves to it; the item counts once', async () => {
    r = await witnessed({ config: { outcomes: { enabled: true } }, api: { outcomes: {} } });
    const x = r;
    // Under 0.3.0 (registered until cutover piece B6), so no sweep watches the ruling by itself and the watch, snapshot and
    // observation below are the ones planted. Under 0.4.0 the second sweep already watches the lost ruling (an invite: no
    // draft), the planted snapshot is not written over it, and the move carries the real one (the same rule, other data).
    const M3 = { ...linkedinPack, manifest: linkedin.LINKEDIN_MANIFEST_0_3_0 };
    await x.run(M3);
    changeOne(x, 'Glad');
    const second = await x.run(M3);
    expect(second.items.changed).toBe(1);
    const f0 = journalOf(x);
    const changedRow = posts(f0, '/v1/items').at(-1)!;
    expect(changedRow.answer!.acks[0]).toMatchObject({ status: 'changed', observation: 2 });
    const lostRuling = posts(f0, '/v1/rulings').at(-1)!;
    const oldId = lostRuling.answer!.acks[0]!.rulingId!;
    const itemId = changedRow.answer!.acks[0]!.itemId!;
    expect(lostRuling.entries[0]).toMatchObject({ itemId, observation: 2 });
    const s0 = await storeOf(x);
    const it = digestsOf(x).map((d) => s0.get(`linkedin|${d.externalRef}`)!).find((i) => i.itemId === itemId)!;
    s0.addWatch({ rulingId: oldId, itemKey: it.key, itemId, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
      { draft: 'a made-up draft', threadId: null, profile: null, anchor: null, anchorMessage: null });
    s0.addObs({ rulingId: oldId, outcome: 'accepted', basis: 'connections', itemKey: it.key, observedAt: '2026-12-01T10:00:00Z' });
    s0.close();
    // The ledger forgets everything after its very first receipt: it has never seen the item at all.
    x.api.forget(x.api.receipts.length - 1);
    const rep = await x.run(M3);
    expect(rep.status).toBe('ok');
    // The item is in two lost rows (first sent, then changed): it is ONE item.
    expect(rep.witness!.recovery).toMatchObject({ items: 10 });
    const obs = x.api.observations.filter((o) => o.itemId === itemId);
    expect(obs).toEqual([expect.objectContaining({ observation: 1, after: null })]);
    const newRuling = posts(journalOf(x), '/v1/rulings').at(-1)!;
    const i = newRuling.entries.findIndex((e) => e.type === 'ruling' && e.itemId === itemId);
    const e = newRuling.entries[i]!;
    if (e.type !== 'ruling') throw new Error('not a ruling');
    expect(e.observation).toBe(1);
    expect(e.rulingId).not.toBe(oldId);
    expect(newRuling.answer!.acks[i]).toMatchObject({ ack: 'recorded', rulingId: e.rulingId });
    expect(rep.callsByStep.ruler).toBe(0);
    const s = await storeOf(x);
    try {
      const all = s.watches('all');
      expect(all.some((w) => w.rulingId === oldId)).toBe(false);
      expect(all.find((w) => w.rulingId === e.rulingId)).toMatchObject({ itemKey: it.key, sweepId: rep.sweepId });
      expect(s.snapshot(e.rulingId!)).toMatchObject({ draft: 'a made-up draft' });
      expect(s.snapshot(oldId)).toBeNull();
      expect(s.obs({ rulingId: e.rulingId! })).toHaveLength(1);
      expect(s.obs({ rulingId: oldId })).toEqual([]);
      expect(all.filter((w) => w.sweepId === WITNESS_LOST_SWEEP).every((w) => w.voided)).toBe(true);
    } finally { s.close(); }
  });

  it('GUARD: a lost outcome goes back to pending, and one whose ruling was lost waits until the ruling is back', async () => {
    r = await witnessed({ config: { outcomes: { enabled: true } }, api: { outcomes: {} } });
    const x = r;
    await x.run();
    const s = await storeOf(x);
    const ruled = posts(journalOf(x), '/v1/rulings')[0]!.entries[0]!;
    if (ruled.type !== 'ruling') throw new Error('not a ruling');
    const it = digestsOf(x).map((d) => s.get(`linkedin|${d.externalRef}`)!).find((i) => i.itemId === ruled.itemId)!;
    s.addWatch({ rulingId: ruled.rulingId!, itemKey: it.key, itemId: it.itemId!, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
      { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
    s.addObs({ rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list', itemKey: it.key, observedAt: '2026-12-01T10:00:00Z' });
    s.setObsState({ rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list' }, 'posted');
    s.close();
    // The journal says the ledger took that outcome, in a request it then lost with everything else.
    const j = Journal.open(x.config.dataDir)!;
    const n = j.begin({ seatId: seatOf(x), route: '/v1/outcomes', post: '22222222-2222-4222-8222-222222222222', sentAfter: j.newestReceipt(), sentAt: '2026-12-01T10:00:00Z', entries: [{ type: 'outcome', digest: 'd'.repeat(64), itemId: it.itemId!, rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list', observedAt: '2026-12-01T10:00:00Z' }] });
    const fakeReceipt = 'e'.repeat(64);
    j.answer(n, { at: '2026-12-01T10:00:01Z', status: 200, receipt: fakeReceipt, code: null, seatId: seatOf(x), acks: [{ ack: 'recorded', status: 'recorded' }] });
    j.close();
    x.api.receipts.push({ hash: fakeReceipt, seatId: seatOf(x), post: '22222222-2222-4222-8222-222222222222', path: '/v1/outcomes', mac: '', seq: 9_999 });
    (x.api as unknown as { snapshots: Array<() => void> }).snapshots.push(() => undefined);
    x.api.forget(x.api.receipts.length - 1);
    const rep = await x.run();
    expect(rep.witness!.recovery).toMatchObject({ outcomes: 1 });
    const s2 = await storeOf(x);
    try {
      // Its ruling was lost too and came back in this sweep: the outcome was NOT posted in it (it would have been refused for good), and is still pending.
      expect(x.api.outcomes).toHaveLength(0);
      expect(s2.obs({ rulingId: ruled.rulingId! })[0]).toMatchObject({ state: 'pending' });
      expect(s2.watches('all').find((q) => q.rulingId === ruled.rulingId)!.sweepId).toBe(rep.sweepId);
    } finally { s2.close(); }
  });

  it('GUARD: an item not yet answered for, whose receipt the ledger lost, goes with no receipt', async () => {
    r = await witnessed({ config: ONE_TRY });
    const x = r;
    await x.run();
    // A changed item whose post gets no answer, and whose kept body is then lost with it: the row will be closed, not sent again.
    changeOne(x, 'Glad');
    x.api.opts = { witness: {}, failFirst: { '/v1/items': 1 } };
    await x.run();
    const f0 = journalOf(x);
    const open = posts(f0, '/v1/items').at(-1)!;
    expect(open.answer).toBeNull();
    const hello2 = posts(f0, '/v1/receipts').at(-1)!.answer!.receipt;
    const s = await storeOf(x);
    s.dropPending(open.post);
    const ref = digestsOf(x).at(-1)!.externalRef;
    expect(s.witnessOf(`linkedin|${ref}`)).toMatchObject({ after: hello2, resend: false });
    s.close();
    // The ledger loses that hello's receipt (its newest), and says it was restored.
    x.api.forget(1);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness!.recovery).toMatchObject({ lostReceipts: 1, unsent: 1 });
    const d = sent(x, '/v1/items', before).flatMap((b) => b['items'] as Array<Record<string, unknown>>);
    expect(d).toHaveLength(1);
    // Not the lost receipt (the ledger would refuse the whole post), and not this sweep's: none, said outright.
    expect('after' in d[0]!).toBe(true);
    expect(d[0]!['after']).toBeNull();
    expect(x.api.observations.at(-1)).toMatchObject({ observation: 2, after: null });
  });

  it('GUARD: the answer that said so is in the journal: a search the ledger stops answering is taken up by the next sweep, and nothing is read meanwhile', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    changeOne(x, 'Keen');
    await x.run();
    x.api.forget(x.api.receipts.length - 2);
    // The hello is answered; then the ledger goes away.
    let hellos = 0;
    const calls = x.log().length;
    const cut = await sweepVia(x, async (url, init) => (pathOf(url) === '/v1/receipts' && ++hellos > 1 ? new Response('{}', { status: 503 }) : fetch(url, init)));
    expect(cut.mode).toBe('offline');
    expect(cut.pagesRead).toEqual([]);
    expect(x.log().length).toBe(calls);
    expect(cut.witness!.recoveryOwed).toBe(true);
    expect(summary(cut)).toContain('the search for what it still holds is not finished');
    // No `restore` row yet: what is owed stands on the hello's answer alone.
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toEqual([]);
    expect(posts(journalOf(x)).filter((q) => q.answer?.unknownAfter === true)).toHaveLength(1);
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(rep.witness!.recovery!.items).toBeGreaterThan(0);
    expect(rep.witness!.recoveryOwed).toBeUndefined();
    const marks = journalOf(x).rows.filter((q) => q.kind === 'restore');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ lastHeld: posts(journalOf(x))[1]!.answer!.receipt });
  });

  it('GUARD: the ledger took the first hello after its restore, the answer was lost, and the ledger was away for sweeps after: THAT hello is sent again until answered, the restore is learned from it, and the edge is not refused for ever', async () => {
    r = await witnessed({ config: ONE_TRY });
    const x = r;
    await x.run();
    const f0 = journalOf(x);
    x.api.forget(x.api.receipts.length - 1);
    // The hello lands on the ledger (its first request since the restore: taken), and the answer never arrives.
    x.api.opts = { witness: {}, loseAnswer: { '/v1/receipts': 1 } };
    const lost = await x.run();
    expect(lost.mode).toBe('offline');
    const open = journalOf(x).rows.at(-1) as Post;
    expect(open).toMatchObject({ route: '/v1/receipts', answer: null, sentAfter: posts(f0).at(-1)!.answer!.receipt });
    const committed = x.api.receipts.at(-1)!;
    expect(committed.post).toBe(open.post);
    // (A NEW hello naming the lost receipt would now be refused: the seat has a receipt after the restore.)
    // The ledger then does not answer hellos for four more sweeps: the open hello is sent each time and never given up.
    x.api.opts = { witness: {}, failFirst: { '/v1/receipts': 999 } };
    for (let i = 0; i < 4; i++) { const away = await x.run(); expect(away.mode).toBe('offline'); expect(away.witness!.closed).toEqual({}); }
    expect((journalOf(x).rows.at(-1) as Post).answer).toBeNull();
    x.api.opts = { witness: {} };
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    expect(x.api.witnessRefused.filter((c) => c === 'WITNESS_AFTER_UNKNOWN' ).length).toBeLessThanOrEqual(rep.witness!.probes);
    const hellos = sent(x, '/v1/receipts', before);
    // First the open hello, as it was; its answer is the ledger's first receipt for it, and says the ledger was restored.
    expect(hellos[0]!['witness'].post).toBe(open.post);
    const f = journalOf(x);
    const old = posts(f).find((q) => q.post === open.post)!;
    expect(old.answer).toMatchObject({ receipt: committed.hash, replayed: true, unknownAfter: true, restoredSince: true, resent: true });
    // It named the newest receipt, so its receipt is the newest: this sweep's own hello names it, and is taken.
    expect(hellos[1]!['witness'].after).toBe(committed.hash);
    expect(rep.witness!.recovery).toMatchObject({ items: 10 });
    expect(x.api.rulings).toHaveLength(7);
    expect(f.rows.filter((q) => q.kind === 'restore')).toEqual([expect.objectContaining({ seen: old.answer!.n, lastHeld: posts(f0)[0]!.answer!.receipt })]);
  });
});

sdescribe('a restore the request\'s own receipt does not show', () => {
  it('GUARD: the hello goes before any open row: an open outcomes row sent again cannot move the newest receipt and hide a restore that lost a later one', async () => {
    r = await witnessed({ config: { ...ONE_TRY, outcomes: { enabled: true } }, api: { outcomes: {} } });
    const x = r;
    await x.run();
    // An outcome waits for a ruling of the first sweep.
    const s = await storeOf(x);
    const ruled = posts(journalOf(x), '/v1/rulings')[0]!.entries[0]!;
    if (ruled.type !== 'ruling') throw new Error('not a ruling');
    const it = digestsOf(x).map((d) => s.get(`linkedin|${d.externalRef}`)!).find((i) => i.itemId === ruled.itemId)!;
    s.addWatch({ rulingId: ruled.rulingId!, itemKey: it.key, itemId: it.itemId!, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
      { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
    s.addObs({ rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list', itemKey: it.key, observedAt: '2026-12-01T10:00:00Z' });
    s.close();
    // The second sweep: the outcomes post lands and its answer is lost (the row stays open); the rulings post after it is answered.
    changeOne(x, 'Glad');
    x.api.opts = { witness: {}, outcomes: {}, loseAnswer: { '/v1/outcomes': 1 } };
    const second = await x.run();
    expect(second.rulings).toBe(1);
    const f0 = journalOf(x);
    expect(posts(f0, '/v1/outcomes').at(-1)!.answer).toBeNull();
    expect(posts(f0).at(-1)!.route).toBe('/v1/rulings');
    const newest = posts(f0).at(-1)!.answer!.receipt;
    // The ledger is restored to just before that rulings post: the outcomes post's own receipt SURVIVES.
    x.api.forget(1);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    const order = paths(x, before);
    // The hello first, naming the lost rulings receipt: the ledger says it was restored. Only then the open outcomes row.
    expect(order.indexOf('POST /v1/receipts')).toBeLessThan(order.indexOf('POST /v1/outcomes'));
    expect(sent(x, '/v1/receipts', before)[0]!['witness'].after).toBe(newest);
    const f = journalOf(x);
    expect(posts(f, '/v1/receipts').some((q) => q.answer?.unknownAfter === true && q.sentAfter === newest)).toBe(true);
    expect(rep.witness!.recovery).toMatchObject({ lostReceipts: 1, rulings: 1 });
    expect(x.api.rulings).toHaveLength(8);
    // The open row was settled too: the ledger's first receipt for it, come back late, and not the newest.
    expect(posts(f, '/v1/outcomes').find((q) => q.post === posts(f0, '/v1/outcomes').at(-1)!.post)!.answer).toMatchObject({ replayed: true, resent: true, order: null });
  });

  it('GUARD: the ledger says `restoredSince` and the request named a receipt it HOLDS: nothing before that receipt can be lost, so no question is asked and nothing is sent again', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    const led = x.api as unknown as { seq: number };
    const newest = posts(journalOf(x)).at(-1)!.answer!.receipt;
    // The operator wrote a marker (a restore that lost nothing this edge holds).
    x.api.markers.push(++led.seq);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    const f = journalOf(x);
    const hello = posts(f, '/v1/receipts').find((q) => q.answer?.restoredSince === true)!;
    expect(hello.answer!.unknownAfter).toBeUndefined();
    // One hello, no question: the note is written at once, with nothing lost and the named receipt as the newest held.
    expect(paths(x, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    expect(rep.witness!.probes).toBe(0);
    expect(f.rows.filter((q) => q.kind === 'restore')).toEqual([expect.objectContaining({ seen: hello.answer!.n, lost: null, lastHeld: newest, lostReceipts: 0 })]);
    expect(rep.witness!.recovery).toMatchObject({ lostReceipts: 0, items: 0, rulings: 0 });
    // The quiet case: a gap in the journal long ago, sweeps since, then a new sign-in on a log that has a marker. The
    // hello names a receipt given AFTER the gap, and the ledger holds it: no search, and NOT everything again.
    expect((await cli(x, ['witness', 'gap'])).code).toBe(0);
    expect((await x.run()).witness!.everything).toBeUndefined();
    await x.secrets.set(SECRET.seatToken, 'bst_test_token_second_seat_00000');
    const n = x.api.requests.length;
    const signedIn = await x.run();
    expect(signedIn.status).toBe('ok');
    expect(posts(journalOf(x), '/v1/receipts').at(-1)!.answer).toMatchObject({ restoredSince: true });
    expect(paths(x, n)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs', 'POST /v1/receipts']);
    expect(signedIn.witness).toMatchObject({ probes: 0, seatChanged: true });
    expect(signedIn.witness!.everything).toBeUndefined();
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toHaveLength(2);
  });

  it('GUARD: a hundred receipts with no known place: the search asks at most forty questions a sweep, goes on from its own journaled questions, and finishes in three sweeps with the right note', async () => {
    r = await witnessed({ config: { reads: { maxPages: 0 } } });
    const x = r;
    await x.run();
    // (A second hello, so the first one's receipt is no longer the newest: a late answer that names it gets no place.)
    await x.run();
    const led = x.api as unknown as { seq: number; snapshots: Array<() => void> };
    // A hundred requests of the past whose answers came late (each named the first hello): their receipts have no place in
    // the ledger's order. The ledger holds ninety of them; ten it lost.
    const first = posts(journalOf(x))[0]!.answer!.receipt!;
    const j = Journal.open(x.config.dataDir)!;
    const lateOnes: string[] = [];
    for (let i = 0; i < 100; i++) {
      const receipt = i.toString(16).padStart(2, '0').repeat(32);
      const post = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const n = j.begin({ seatId: seatOf(x), route: '/v1/holds', post, sentAfter: first, sentAt: '2026-12-01T10:00:00Z', entries: [] });
      j.answer(n, { at: '2026-12-01T10:00:01Z', status: 200, receipt, code: null, seatId: seatOf(x), replayed: true, resent: true, acks: [] }, { first: false });
      lateOnes.push(receipt);
      if (i % 10 !== 0) { x.api.receipts.push({ hash: receipt, seatId: seatOf(x), post, path: '/v1/holds', mac: '', seq: ++led.seq }); led.snapshots.push(() => undefined); }
    }
    expect((j.rows().at(-1) as Post).answer!.order).toBeNull();
    j.close();
    x.api.markers.push(++led.seq);
    expect(PROBES_MAX).toBe(40);
    // Sweep 1: the hello's answer says the ledger was restored; forty questions; not finished, so nothing is read.
    const one = await x.run();
    expect([one.mode, one.witness!.probes, one.witness!.recoveryOwed]).toEqual(['offline', 40, true]);
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toEqual([]);
    // Sweep 2: forty MORE (not the same forty again).
    const two = await x.run();
    expect([two.mode, two.witness!.probes, two.witness!.recoveryOwed]).toEqual(['offline', 40, true]);
    // Sweep 3: the last twenty, and the note.
    const three = await x.run();
    expect([three.status, three.mode, three.witness!.probes]).toEqual(['ok', 'online', 20]);
    expect(three.witness!.recoveryOwed).toBeUndefined();
    const f = journalOf(x);
    const probes = posts(f).filter((q) => q.probe === true);
    // Each of the hundred was asked about exactly once, over the three sweeps.
    expect(probes.map((q) => q.sentAfter).sort()).toEqual([...lateOnes].sort());
    // The right note: the ten the ledger lost, and no other; every placed receipt held.
    const note = f.rows.filter((q) => q.kind === 'restore');
    expect(note).toHaveLength(1);
    expect(note[0]).toMatchObject({ lost: null, lostReceipts: 10 });
    const jr = Journal.open(x.config.dataDir, { readOnly: true })!;
    try { expect(jr.goneIn(note[0]!.n).sort()).toEqual(lateOnes.filter((_, i) => i % 10 === 0).sort()); } finally { jr.close(); }
    // And it is over: the next sweep asks nothing.
    const four = await x.run();
    expect(four.witness!.probes).toBe(0);
    // Nor does a new seat's first hello on this log (the ledger says `restoredSince` again): each of the ninety was asked
    // about by a question the ledger answered with a receipt it still holds, so each is known held without asking.
    await x.secrets.set(SECRET.seatToken, 'bst_test_token_second_seat_00000');
    const five = await x.run();
    expect(posts(journalOf(x), '/v1/receipts').at(-1)!.answer).toMatchObject({ restoredSince: true });
    expect(five.witness).toMatchObject({ probes: 0, seatChanged: true });
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore').at(-1)).toMatchObject({ lostReceipts: 0 });
  });

  it('GUARD: a restore after the journal was lost: the new journal cannot say what the ledger lost, so every item the store holds a nonce for goes again (with its posted outcomes), a bounded number a sweep; and AGAIN for a later restore', async () => {
    r = await witnessed({ config: { outcomes: { enabled: true } }, api: { outcomes: {} } });
    const x = r;
    await x.run();
    const nonces = digestsOf(x).map((d) => d.nonce);
    // An outcome the ledger had taken for a ruling of that sweep.
    const s0 = await storeOf(x);
    const ruled = posts(journalOf(x), '/v1/rulings')[0]!.entries[0]!;
    if (ruled.type !== 'ruling') throw new Error('not a ruling');
    const it = digestsOf(x).map((d) => s0.get(`linkedin|${d.externalRef}`)!).find((i) => i.itemId === ruled.itemId)!;
    s0.addWatch({ rulingId: ruled.rulingId!, itemKey: it.key, itemId: it.itemId!, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep', postedAt: new Date().toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false },
      { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
    s0.addObs({ rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list', itemKey: it.key, observedAt: '2026-12-01T10:00:00Z' });
    s0.setObsState({ rulingId: ruled.rulingId!, outcome: 'replied', basis: 'list' }, 'posted');
    s0.close();
    const loseJournal = async () => {
      const file = join(x.config.dataDir, JOURNAL_FILE);
      for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true });
      writeFileSync(file, 'this is not a journal '.repeat(400));
      expect((await cli(x, ['witness', 'gap', '--journal-lost'])).code).toBe(0);
      const quiet = await x.run();
      expect(quiet.status).toBe('ok');
      expect(quiet.witness!.recovery).toBeUndefined();
    };
    /** The ledger is restored to before any item; the next sweep must put all ten back. */
    const restoreAndRecover = async () => {
      x.api.forget(x.api.receipts.length - 1);
      expect(x.api.observations).toHaveLength(0);
      const before = x.api.requests.length;
      const rep = await x.run();
      expect(rep.status).toBe('ok');
      expect(rep.witness).toMatchObject({ everything: { items: 10, left: 0 } });
      const again = sent(x, '/v1/items', before).flatMap((b) => b['items'] as Array<Record<string, unknown>>);
      expect(again.map((d) => d['nonce'])).toEqual(nonces);
      expect(again.every((d) => d['after'] === null)).toBe(true);
      expect(x.api.observations).toHaveLength(10);
      expect(x.api.rulings).toHaveLength(7);
      expect(rep.callsByStep.ruler).toBe(0);
      return rep;
    };
    await loseJournal();
    const first = await restoreAndRecover();
    // Detected (the hello's answer), noted, and APPLIED: "applied" is not a row number of the journal that was lost.
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toHaveLength(1);
    // The outcome went back to pending with its item, and waits for its ruling to be acknowledged again (it was, in this sweep).
    const s1 = await storeOf(x);
    try {
      expect(s1.obs({ rulingId: ruled.rulingId! })[0]).toMatchObject({ state: 'pending' });
      expect(s1.watches('all').find((q) => q.rulingId === ruled.rulingId)!.sweepId).toBe(first.sweepId);
    } finally { s1.close(); }
    // The whole thing a SECOND time (the journal lost again, the ledger restored again): everything goes again. The
    // first pass left its mark on every item; the second is another pass.
    await loseJournal();
    await restoreAndRecover();
    // Bounded and resumable: a call takes at most what it is given, the next goes on with the rest, and a pass does not take an item twice.
    expect(REQUEUE_PER_SWEEP).toBe(200);
    const s = await storeOf(x);
    try {
      expect(s.witnessRequeueAll('a made-up pass', 3)).toEqual({ requeued: 3, left: 7 });
      expect(s.witnessRequeueAll('a made-up pass', 100)).toEqual({ requeued: 7, left: 0 });
      expect(s.witnessRequeueAll('a made-up pass', 100)).toEqual({ requeued: 0, left: 0 });
      expect(s.witnessRequeueAll('another pass', 100)).toEqual({ requeued: 10, left: 0 });
    } finally { s.close(); }
  });
});

sdescribe('a restore the journal cannot account for: after a gap, everything goes again unless the journal covers it', () => {
  it('GUARD: the journal was lost and the ledger restored BEFORE the new journal\'s first hello: that hello names no receipt, and everything goes again', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    const nonces = digestsOf(x).map((d) => d.nonce);
    const file = join(x.config.dataDir, JOURNAL_FILE);
    for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true });
    writeFileSync(file, 'this is not a journal '.repeat(400));
    expect((await cli(x, ['witness', 'gap', '--journal-lost'])).code).toBe(0);
    // No sweep in between: the ledger is restored to before any item, and says so.
    x.api.forget(x.api.receipts.length - 1);
    expect([x.api.observations.length, x.api.rulings.length]).toEqual([0, 0]);
    const before = x.api.requests.length;
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    // The hello named nothing; the ledger said `restoredSince` and no more.
    const hello = posts(journalOf(x), '/v1/receipts')[0]!;
    expect(hello).toMatchObject({ sentAfter: null, answer: { restoredSince: true } });
    expect(hello.answer!.unknownAfter).toBeUndefined();
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toEqual([expect.objectContaining({ lost: null, lostReceipts: 0 })]);
    // The journal knows of nothing it could have lost, and the store holds ten items: all go again.
    expect(rep.witness).toMatchObject({ everything: { items: 10, left: 0 }, probes: 0 });
    expect(sent(x, '/v1/items', before).flatMap((b) => b['items'] as Array<Record<string, unknown>>).map((d) => d['nonce'])).toEqual(nonces);
    expect([x.api.observations.length, x.api.rulings.length, x.api.holds.size]).toEqual([10, 7, 3]);
    expect(rep.callsByStep.ruler).toBe(0);
  });

  it('GUARD: the journal was put back from an OLDER copy (and `witness gap` run), and the ledger restored to a point after that copy: the hello names a receipt from BEFORE the gap, held; what was sent since is what the journal does not know, and everything goes again', async () => {
    r = await witnessed();
    const x = r;
    await x.run();
    const file = join(x.config.dataDir, JOURNAL_FILE);
    const old = readFileSync(file);
    const oldNewest = posts(journalOf(x)).at(-1)!.answer!.receipt;
    // GAP-193(e): the older copy's rows, by number (it holds a plan row too, so its posts are not rows 1 to 4).
    const oldRows = journalOf(x).rows.length;
    // Work the older copy does not know of: an item changes and is ruled again.
    changeOne(x, 'Glad');
    const second = await x.run();
    expect([second.items.changed, second.rulings]).toEqual([1, 1]);
    expect([x.api.observations.length, x.api.rulings.length]).toEqual([11, 8]);
    const sinceCopy = x.api.receipts.length - posts(ReceiptsFile.parse(journalOf(x))).filter((q) => q.answer?.receipt && q.n <= oldRows).length;
    // The data folder's journal is put back from the older copy, and the person says so.
    for (const ext of ['-wal', '-shm']) rmSync(`${file}${ext}`, { force: true });
    writeFileSync(file, old);
    expect((await cli(x, ['witness', 'gap'])).code).toBe(0);
    expect(posts(journalOf(x)).at(-1)!.answer!.receipt).toBe(oldNewest);
    // The ledger is restored to where that copy ends: it lost the second sweep's work, and says it was restored.
    x.api.forget(sinceCopy);
    expect([x.api.observations.length, x.api.rulings.length]).toEqual([10, 7]);
    const rep = await x.run();
    expect(rep.status).toBe('ok');
    // The hello named the copy's newest receipt, which the ledger holds: `restoredSince` alone, nothing the journal can call lost.
    const hello = posts(journalOf(x), '/v1/receipts').at(-1)!;
    expect(hello).toMatchObject({ sentAfter: oldNewest, answer: { restoredSince: true } });
    expect(hello.answer!.unknownAfter).toBeUndefined();
    expect(journalOf(x).rows.filter((q) => q.kind === 'restore')).toEqual([expect.objectContaining({ lost: null, lostReceipts: 0, lastHeld: oldNewest })]);
    // That receipt is from BEFORE the gap: the pass runs, and the ledger has the lost observation and ruling back.
    expect(rep.witness).toMatchObject({ everything: { items: 10, left: 0 } });
    expect([x.api.observations.length, x.api.rulings.length]).toEqual([11, 8]);
    expect(rep.callsByStep.ruler).toBe(0);
    // And then it is quiet: a later sweep, and a later marker with a hello that names a receipt given after the gap.
    const led = x.api as unknown as { seq: number };
    x.api.markers.push(++led.seq);
    const n = x.api.requests.length;
    const later = await x.run();
    expect(posts(journalOf(x), '/v1/receipts').at(-1)!.answer).toMatchObject({ restoredSince: true });
    expect(later.witness!.everything).toBeUndefined();
    expect(sent(x, '/v1/items', n)).toEqual([]);
  });
});

sdescribe('the commands', () => {
  it('GUARD: receipts export writes the whole journal, the same bytes for the same journal, 0600, and the file passes core\'s schema and chains', async () => {
    r = await witnessed({ config: { outcomes: { enabled: true } }, api: { outcomes: {} } });
    await r.run();
    // (Piece 5e: with witnessing on the export says hello first, which adds a row. `--no-hello` reads only: `witness-5e.test.ts`.)
    // The clock is PINNED (GAP-212): `exportedAt` is stamped to the second, so two runs on a real clock can straddle a
    // second and differ in that key alone. Pinned, the whole file must be byte-equal, `exportedAt` included.
    const at = new Date('2026-12-11T10:20:30.456Z');
    const a = await cli(r, ['receipts', 'export', '--no-hello'], at);
    const b = await cli(r, ['receipts', 'export', '--no-hello'], at);
    expect(a.code).toBe(0);
    expect(a.out).toBe(b.out);
    expect(JSON.parse(a.out)).toHaveProperty('exportedAt', '2026-12-11T10:20:30Z');
    expect(a.out.endsWith('}\n')).toBe(true);
    const file = ReceiptsFile.parse(JSON.parse(a.out));
    expect(file).toMatchObject({ format: 'bantuo-receipts', version: 1, personId: FAKE_PERSON });
    expect(receiptsChainBreak(file)).toBeNull();
    expect(file.rows.map((x) => x.n)).toEqual(file.rows.map((_, i) => i + 1));
    expect(file.head).toBe(file.rows.at(-1)!.link);
    expect(file.ackHead).toBe(file.rows.at(-1)!.ackLink);
    const out = join(r.dir, 'receipts.json');
    const c = await cli(r, ['receipts', 'export', '--no-hello', '--out', out], at);
    expect(c.code).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(a.out);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(ReceiptsFile.safeParse({ ...JSON.parse(a.out), note: 'x' }).success).toBe(false);
  });

  it('GUARD: receipts export works while a sweep is writing the journal, and shows only what was written whole', async () => {
    r = await witnessed();
    await r.run();
    const before = (await cli(r, ['receipts', 'export'])).out;
    // A writer in the middle of a row, holding the strongest lock a writer takes. (A journal that is not in WAL mode keeps
    // every reader out for as long as that lasts.)
    const db = new DatabaseSync(join(r.config.dataDir, JOURNAL_FILE));
    db.exec('begin exclusive');
    db.prepare('insert into row (n, kind, sent, link) values (?, ?, ?, ?)').run(999, 'gap', '{"n":999,"kind":"gap"}', 'f'.repeat(64));
    try {
      const during = await cli(r, ['receipts', 'export']);
      expect(during.code).toBe(0);
      // (Since piece 6b each export also says when it was written, `exportedAt`: the one key that differs between two exports of one journal.)
      const rows = (text: string) => { const { exportedAt: _at, ...rest } = JSON.parse(text) as Record<string, unknown>; return rest; };
      expect(rows(during.out)).toEqual(rows(before));
      expect(JSON.parse(during.out)).toHaveProperty('exportedAt');
    } finally { db.exec('rollback'); db.close(); }
  });

  it('receipts export with no journal, or one that cannot be read, says so and writes nothing', async () => {
    r = await rig();
    const a = await cli(r, ['receipts', 'export']);
    expect(a.code).toBe(1);
    expect(a.out).toBe('');
    expect(a.err).toMatch(/no journal of receipts/);
    expect((await cli(r, ['receipts'])).code).toBe(64);
    expect((await cli(r, ['witness', 'export'])).code).toBe(64);
    expect((await cli(r, ['receipts', 'export', '--journal-lost'])).code).toBe(64);
    mkdirSync(r.config.dataDir, { recursive: true });
    writeFileSync(join(r.config.dataDir, JOURNAL_FILE), 'not a journal '.repeat(500));
    const bad = await cli(r, ['receipts', 'export']);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/cannot be read/);
  });

  it('GUARD: witness gap appends a chained row with the time and the newest receipt before it; refused when the journal is empty or missing', async () => {
    r = await witnessed();
    const none = await cli(r, ['witness', 'gap']);
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/nothing a gap could be in/);
    expect(existsSync(join(r.config.dataDir, JOURNAL_FILE))).toBe(false);
    const j = Journal.open(r.config.dataDir, { create: true })!;
    j.close();
    expect((await cli(r, ['witness', 'gap'])).code).toBe(1);
    expect(journalOf(r).rows).toEqual([]);
    await r.run();
    const before = journalOf(r);
    const g = await cli(r, ['witness', 'gap']);
    expect(g.code).toBe(0);
    expect(g.out).toMatch(/a gap.*as a gap in this record: PARTIAL, not a failure/);
    // Piece 5d: said BEFORE the row is written: the word cannot be taken back, and the log is PARTIAL for good from then on.
    expect(g.out).toContain('It cannot be taken back');
    expect(g.out).toContain('PARTIAL (WITNESS_GAP), never a full pass');
    expect(g.out.indexOf('BEFORE THIS IS WRITTEN')).toBe(0);
    expect(g.out.indexOf('It cannot be taken back')).toBeLessThan(g.out.indexOf('journal row'));
    const f = journalOf(r);
    expect(f.rows).toHaveLength(before.rows.length + 1);
    const row = f.rows.at(-1)!;
    expect(row).toMatchObject({ kind: 'gap', n: before.rows.length + 1, lastReceipt: posts(before).at(-1)!.answer!.receipt, answer: null, ackLink: null });
    expect(row.kind === 'gap' && row.journalLost).toBeUndefined();
    expect(row.kind === 'gap' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(row.at)).toBe(true);
    expect(receiptsChainBreak(f)).toBeNull();
    // The journal goes on after it: the next sweep's hello names the same newest receipt.
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    // (GAP-193(e): the sweep's plan read may come first; the first REQUEST after the gap is the hello.)
    expect(journalOf(r).rows.slice(f.rows.length).find((x) => x.kind !== 'plan')).toMatchObject({ kind: 'post', route: '/v1/receipts', sentAfter: posts(before).at(-1)!.answer!.receipt });
  });

  it('GUARD: witness gap and hello take the sweep lock: refused while a sweep holds it', async () => {
    r = await witnessed();
    await r.run();
    const lock = acquireSweepLock(r.config.dataDir, new Date());
    if (!lock.ok) throw new Error('lock');
    try {
      const n = journalOf(r).rows.length;
      expect((await cli(r, ['witness', 'gap'])).code).toBe(75);
      expect((await cli(r, ['witness', 'gap', '--journal-lost'])).code).toBe(75);
      expect((await cli(r, ['hello'])).code).toBe(75);
      expect(journalOf(r).rows).toHaveLength(n);
      // The export only reads: it is not refused.
      expect((await cli(r, ['receipts', 'export'])).code).toBe(0);
    } finally { lock.release(); }
  });

  it('hello journals one receipt and reads nothing; off, it sends nothing', async () => {
    r = await witnessed();
    const a = await cli(r, ['hello']);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/^hello: receipt [0-9a-f]{12}… journaled \(1 held in all\)\n$/);
    expect(r.api.requests.map((q) => q.path)).toEqual(['/v1/sweep/plan', '/v1/receipts']);
    expect(r.log()).toEqual([]);
    const b = await cli(r, ['hello']);
    expect(b.out).toMatch(/2 held in all/);
    expect(receiptsChainBreak(journalOf(r))).toBeNull();
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: false } };
    const n = r.api.requests.length;
    const off = await cli(r, ['hello']);
    expect(off.code).toBe(1);
    expect(off.err).toMatch(/witness\.enabled is off/);
    expect(r.api.requests).toHaveLength(n);
  });
});
