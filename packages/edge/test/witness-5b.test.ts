import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReceiptsFile, receiptsChainBreak, witnessItemDigest, type ItemDigest, type ReceiptsRow } from '@bantuo/core';
import { main, USAGE } from '../src/cli.ts';
import { Journal, JournalRetired } from '../src/journal.ts';
import { acquireSweepLock } from '../src/lock.ts';
import { WITNESS_RETIRED_LINE } from '../src/witness.ts';
import { rig, type Rig } from './harness.ts';

/**
 * The edge as witness, piece 5b, the edge's part: an item's channel and kind in the clear on
 * its journal entry, and a retired install (`bantuo-edge witness retire`). The ledger is the
 * edge's fake (`fake-api.ts`). Every id, hash and text is made up. Every test marked GUARD
 * was run with its guard taken out on purpose and seen to fail (the table is in the PR).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

type Post = Extract<ReceiptsRow, { kind: 'post' }>;
const witnessed = async () => rig({ config: { witness: { enabled: true } }, api: { witness: {} } });
const journalOf = (x: Rig): ReceiptsFile => {
  const j = Journal.open(x.config.dataDir, { readOnly: true })!;
  try { return j.export(); } finally { j.close(); }
};
const posts = (f: ReceiptsFile, route?: string) => f.rows.filter((x): x is Post => x.kind === 'post' && (route === undefined || x.route === route));
const paths = (x: Rig, from = 0) => x.api.requests.slice(from).map((q) => `${q.method} ${q.path}`);
const cli = async (x: Rig, argv: string[]) => {
  const out: string[] = []; const err: string[] = [];
  const cfgFile = join(x.dir, 'edge-config.json');
  writeFileSync(cfgFile, JSON.stringify(x.config));
  const code = await main([...argv, '--config', cfgFile], { out: (s) => out.push(s), err: (s) => err.push(s), secrets: () => x.secrets });
  return { code, out: out.join(''), err: err.join('') };
};

describe('an item\'s journal entry says its channel and kind in the clear', () => {
  it('GUARD: each item entry carries the channel and kind of the digest that was sent, which are the ones inside its own digest', async () => {
    r = await witnessed();
    await r.run();
    const sent = r.api.requests.filter((q) => q.method === 'POST' && q.path === '/v1/items').flatMap((q) => (JSON.parse(q.raw) as { items: ItemDigest[] }).items);
    const entries = posts(journalOf(r), '/v1/items').flatMap((p) => p.entries);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries).toHaveLength(sent.length);
    entries.forEach((e, i) => {
      if (e.type !== 'item') throw new Error('not an item entry');
      const d = sent[i]!;
      expect([e.channel, e.kind]).toEqual([d.channel, d.kind]);
      // Inside the digest: made again from the clear words of the ENTRY, it is the entry's digest; with another kind it is not.
      const facts = { ...d, channel: e.channel as ItemDigest['channel'], kind: e.kind!, triggerHitCount: d.triggerHits.length, spanCount: d.spans.length };
      expect(witnessItemDigest(facts, e.nonce, e.after)).toBe(e.digest);
      expect(witnessItemDigest({ ...facts, kind: e.kind === 'dm' ? 'invite' : 'dm' }, e.nonce, e.after)).not.toBe(e.digest);
    });
    expect(new Set(entries.map((e) => (e.type === 'item' ? e.kind : null))).size).toBeGreaterThan(1);
  });
});

describe('bantuo-edge witness retire: the person\'s word that this install is finished', () => {
  it('GUARD: it adds the LAST row, naming the newest receipt; the export says `retired` and follows its chains; a second time writes nothing', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    expect(before.retired).toBeUndefined();
    const requests = r.api.requests.length;
    const done = await cli(r, ['witness', 'retire']);
    expect([done.code, done.err]).toEqual([0, '']);
    // (Fix round of piece 5e: with witnessing on, `witness retire` says a last hello first, so the retired file's newest
    // receipt stands after everything the ledger has written so far: `witness-5e.test.ts`. One plan request, one hello.)
    expect(done.out).toMatch(/^a last hello: receipt [0-9a-f]{12}… journaled[^\n]*\njournal row \d+: this install is retired\./);
    expect(done.out).toContain('bantuo-edge receipts export --out receipts.json');
    expect(r.api.requests.slice(requests).map((q) => `${q.method} ${q.path}`)).toEqual(['GET /v1/sweep/plan', 'POST /v1/receipts']);
    const f = journalOf(r);
    expect(f.rows).toHaveLength(before.rows.length + 2);
    expect(f.rows.at(-1)).toMatchObject({ kind: 'retired', n: before.rows.length + 2, lastReceipt: posts(f).at(-1)!.answer!.receipt, answer: null, ackLink: null });
    expect(posts(f).at(-1)!.answer!.receipt).not.toBe(posts(before).at(-1)!.answer!.receipt);
    expect(f.retired).toBe(true);
    expect(receiptsChainBreak(f)).toBeNull();
    expect(ReceiptsFile.safeParse(JSON.parse(JSON.stringify(f))).success).toBe(true);
    const again = await cli(r, ['witness', 'retire']);
    expect([again.code, again.out]).toEqual([0, 'this install is already retired: the journal\'s last row says so. Nothing was written.\n']);
    expect(journalOf(r).rows).toHaveLength(f.rows.length);
    expect(USAGE).toContain('witness retire');
  });

  it('GUARD: a retired install sends nothing more: a sweep and a hello are refused before any request of theirs, and nothing is added to the journal', async () => {
    r = await witnessed();
    await r.run();
    expect((await cli(r, ['witness', 'retire'])).code).toBe(0);
    const rows = journalOf(r).rows.length;
    const before = r.api.requests.length;
    const calls = r.log().length;
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(rep.stops).toEqual([WITNESS_RETIRED_LINE]);
    // The plan and the pack, as for every refusal of the preflight: no hello, no page read, no model call.
    expect(paths(r, before)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs']);
    expect(r.log().length).toBe(calls);
    const hello = await cli(r, ['hello']);
    expect([hello.code, hello.err]).toEqual([3, `refused: ${WITNESS_RETIRED_LINE}\n`]);
    const gap = await cli(r, ['witness', 'gap']);
    expect(gap.code).toBe(1);
    expect(gap.err).toMatch(/says this install is retired.*Nothing was written/);
    expect(journalOf(r).rows).toHaveLength(rows);
    expect(journalOf(r).rows.at(-1)!.kind).toBe('retired');
    expect(WITNESS_RETIRED_LINE).toMatch(/cannot be taken back.*a new data folder/);
    // With `witness.enabled` turned OFF the retired folder does not sweep either: no page read, no model call, nothing posted.
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: false } };
    const from = r.api.requests.length;
    const off = await r.run();
    expect([off.status, off.stops]).toEqual(['refused', [WITNESS_RETIRED_LINE]]);
    expect(paths(r, from)).toEqual(['GET /v1/sweep/plan', 'POST /v1/packs']);
    expect(r.log().length).toBe(calls);
    expect(journalOf(r).rows).toHaveLength(rows);
  });

  it('GUARD: the journal itself refuses a row or an answer after the retired row, whoever asks', async () => {
    r = await witnessed();
    await r.run();
    const j = Journal.open(r.config.dataDir)!;
    try {
      // A request left open (no answer), then the install is retired.
      const open = j.begin({ seatId: null, route: '/v1/receipts', post: '3a3b3c3d-3e3f-4a3b-8c3d-3e3f3a3b3c3d', sentAfter: j.newestReceipt(), sentAt: '2026-12-06T10:00:00Z', entries: [] });
      const n = j.retire('2026-12-06T10:00:01Z');
      expect(j.isRetired()).toBe(true);
      expect(() => j.gap('2026-12-06T10:00:02Z')).toThrow(JournalRetired);
      expect(() => j.begin({ seatId: null, route: '/v1/receipts', post: '4a4b4c4d-4e4f-4a4b-8c4d-4e4f4a4b4c4d', sentAfter: null, sentAt: '2026-12-06T10:00:02Z', entries: [] })).toThrow(JournalRetired);
      expect(() => j.retire('2026-12-06T10:00:02Z')).toThrow(JournalRetired);
      expect(() => j.answer(open, { at: '2026-12-06T10:00:02Z', status: 200, receipt: 'ab'.repeat(32), code: null, seatId: null, acks: [] })).toThrow(JournalRetired);
      expect(j.count()).toBe(n);
      expect(j.row(open)).toMatchObject({ answer: null });
      expect(receiptsChainBreak(j.export())).toBeNull();
    } finally { j.close(); }
  });

  it('GUARD: refused when there is no journal (the install never witnessed); and it takes the sweep lock', async () => {
    r = await witnessed();
    const none = await cli(r, ['witness', 'retire']);
    expect(none.code).toBe(1);
    expect(none.err).toMatch(/never witnessed, so there is nothing to retire/);
    expect(Journal.exists(r.config.dataDir)).toBe(false);
    // Nor an empty one (a journal file with no row: nothing was ever journaled).
    Journal.open(r.config.dataDir, { create: true })!.close();
    expect((await cli(r, ['witness', 'retire'])).code).toBe(1);
    const empty = Journal.open(r.config.dataDir, { readOnly: true })!;
    try { expect(empty.count()).toBe(0); } finally { empty.close(); }
    await r.run();
    const lock = acquireSweepLock(r.config.dataDir, new Date());
    if (!lock.ok) throw new Error('lock');
    try {
      expect((await cli(r, ['witness', 'retire'])).code).toBe(75);
      expect(journalOf(r).rows.at(-1)!.kind).toBe('post');
    } finally { lock.release(); }
    // Not a third word, and no flag.
    expect((await cli(r, ['witness'])).code).toBe(64);
    expect((await cli(r, ['witness', 'retired'])).code).toBe(64);
    expect((await cli(r, ['witness', 'retire', '--journal-lost'])).code).toBe(64);
  });
});
