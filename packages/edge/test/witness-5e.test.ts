import { chmodSync, cpSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReceiptsFile, receiptsChainBreak, type ReceiptsRow } from '@bantuo/core';
import { EXPORT_HELLO, main, RETIRE_NO_HELLO, RETIRE_WITHOUT_HELLO, USAGE } from '../src/cli.ts';
import { Journal } from '../src/journal.ts';
import { acquireSweepLock } from '../src/lock.ts';
import { SECRET, type SecretStore } from '../src/secrets.ts';
import { rig, type Rig } from './harness.ts';

/**
 * The edge as witness, piece 5e, the edge's part: `bantuo-edge receipts export` SAYS HELLO
 * FIRST, so the file's newest receipt is from the moment of the export (the verifier counts
 * nothing that stands in the log after the newest receipt the file holds). `--no-hello`, a
 * sweep that holds the lock, witnessing off and a retired install each leave the command
 * reading only, as it did. The ledger is the edge's fake (`fake-api.ts`). Every id, hash and
 * text is made up. Every test marked GUARD was run with its guard taken out on purpose and
 * seen to fail (the table is in the PR).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

type Post = Extract<ReceiptsRow, { kind: 'post' }>;
const witnessed = async () => rig({ config: { witness: { enabled: true }, post: { tries: 1, backoffMs: 0 } }, api: { witness: {} } });
const journalOf = (x: Rig): ReceiptsFile => {
  const j = Journal.open(x.config.dataDir, { readOnly: true })!;
  try { return j.export(); } finally { j.close(); }
};
const posts = (f: ReceiptsFile) => f.rows.filter((x): x is Post => x.kind === 'post');
const paths = (x: Rig, from = 0) => x.api.requests.slice(from).map((q) => `${q.method} ${q.path}`);
const cli = async (x: Rig, argv: string[], secrets: SecretStore = x.secrets) => {
  const out: string[] = []; const err: string[] = [];
  const cfgFile = join(x.dir, 'edge-config.json');
  writeFileSync(cfgFile, JSON.stringify(x.config));
  const code = await main([...argv, '--config', cfgFile], { out: (s) => out.push(s), err: (s) => err.push(s), secrets: () => secrets });
  return { code, out: out.join(''), err: err.join('') };
};
const newestReceipt = (f: ReceiptsFile) => posts(f).filter((p) => p.answer?.receipt != null).sort((a, b) => (a.answer!.order ?? 0) - (b.answer!.order ?? 0)).at(-1)!.answer!.receipt;

describe('receipts export says hello first', () => {
  it('GUARD: with witnessing on, the export sends one hello (the plan, then the hello: nothing else, no page read) and the file it writes ends with that hello and its receipt; standard output is the file alone', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const n = r.api.requests.length;
    const calls = r.log().length;
    const e = await cli(r, ['receipts', 'export']);
    expect(e.code).toBe(0);
    expect(paths(r, n)).toEqual(['GET /v1/sweep/plan', 'POST /v1/receipts']);
    expect(r.log()).toHaveLength(calls);
    const file = ReceiptsFile.parse(JSON.parse(e.out));
    expect(receiptsChainBreak(file)).toBeNull();
    expect(file.rows).toHaveLength(before.rows.length + 1);
    const last = file.rows.at(-1)!;
    expect(last).toMatchObject({ kind: 'post', route: '/v1/receipts', sentAfter: newestReceipt(before) });
    expect((last as Post).answer!.receipt).toMatch(/^[0-9a-f]{64}$/);
    expect(newestReceipt(file)).toBe((last as Post).answer!.receipt);
    expect(newestReceipt(file)).not.toBe(newestReceipt(before));
    // What is said of the hello goes to standard error: standard output is the file, and nothing else.
    expect(e.err).toMatch(/^hello: receipt [0-9a-f]{12}… journaled \(\d+ held in all\)\. Now export your log, and let no sweep run in between/);
    expect(e.err).toContain('TAIL_NOT_COUNTED');
    // And the one case in which the hello must not be made is said with it (fix round, F1).
    expect(e.err.endsWith(`${EXPORT_HELLO.next}\n${EXPORT_HELLO.copy}\n`)).toBe(true);
    expect(e.err).toContain('On a copy, always: bantuo-edge receipts export --no-hello');
    // With --out: the same hello, said on standard output before the line that names the file (0600).
    const out = join(r.dir, 'receipts.json');
    const m = r.api.requests.length;
    const f = await cli(r, ['receipts', 'export', '--out', out]);
    expect(f.code).toBe(0);
    expect(f.err).toBe('');
    expect(paths(r, m)).toEqual(['GET /v1/sweep/plan', 'POST /v1/receipts']);
    expect(f.out).toMatch(/^hello: receipt [0-9a-f]{12}… journaled[^\n]*\nIf this data folder is a COPY[^\n]*\nreceipts written to /);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(ReceiptsFile.parse(JSON.parse(readFileSync(out, 'utf8'))).rows).toHaveLength(before.rows.length + 2);
  });

  it('GUARD: `--no-hello` sends nothing and reads only: the same bytes as the journal held, and it says that no hello was sent', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const n = r.api.requests.length;
    const e = await cli(r, ['receipts', 'export', '--no-hello']);
    expect(e.code).toBe(0);
    expect(r.api.requests).toHaveLength(n);
    // (Since piece 6b the file also says when it was written, `exportedAt`: a key of the file, of no row and under neither chain.)
    expect(JSON.parse(e.out)).toEqual({ ...JSON.parse(JSON.stringify(before)), exportedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) });
    expect(journalOf(r).rows).toHaveLength(before.rows.length);
    expect(e.err).toBe(`${EXPORT_HELLO.skipped}\n`);
    expect(e.err).toContain('no hello was sent (--no-hello)');
    expect(USAGE).toContain('receipts export [--out <file>] [--no-hello]');
    // The flag belongs to this command only.
    expect((await cli(r, ['hello', '--no-hello'])).code).toBe(64);
  });

  it('GUARD: with witnessing OFF the export sends nothing and says nothing: the command is what it was, flag or no flag', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: false } };
    const n = r.api.requests.length;
    for (const argv of [['receipts', 'export'], ['receipts', 'export', '--no-hello']]) {
      const e = await cli(r, argv);
      expect(e.code).toBe(0);
      expect(e.err).toBe('');
      expect(JSON.parse(e.out)).toEqual({ ...JSON.parse(JSON.stringify(before)), exportedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) });
    }
    expect(r.api.requests).toHaveLength(n);
    expect(journalOf(r).rows).toHaveLength(before.rows.length);
  });

  it('GUARD: a RETIRED install sends nothing and says nothing: its journal takes no row, and the file it writes says it is retired', async () => {
    r = await witnessed();
    await r.run();
    expect((await cli(r, ['witness', 'retire'])).code).toBe(0);
    const before = journalOf(r);
    const n = r.api.requests.length;
    const e = await cli(r, ['receipts', 'export']);
    expect(e.code).toBe(0);
    expect(e.err).toBe('');
    expect(r.api.requests).toHaveLength(n);
    const file = ReceiptsFile.parse(JSON.parse(e.out));
    expect(file.retired).toBe(true);
    expect(file.rows).toHaveLength(before.rows.length);
  });

  it('GUARD: while a sweep holds the lock the export does not wait and does not send: it writes what the journal holds and says no hello was sent', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const lock = acquireSweepLock(r.config.dataDir, new Date());
    if (!lock.ok) throw new Error('lock');
    try {
      const n = r.api.requests.length;
      const e = await cli(r, ['receipts', 'export']);
      expect(e.code).toBe(0);
      expect(r.api.requests).toHaveLength(n);
      expect(e.err).toBe(`${EXPORT_HELLO.locked}\n`);
      expect(ReceiptsFile.parse(JSON.parse(e.out)).rows).toHaveLength(before.rows.length);
    } finally { lock.release(); }
    // The export released nothing it did not take, and takes the lock itself the next time.
    const again = await cli(r, ['receipts', 'export']);
    expect(again.err).toMatch(/^hello: receipt/);
  });

  it('GUARD: whatever the hello comes to, the file is written: a ledger that cannot be reached, or no seat token, is said, and the exit code is 0', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    r.api.opts.down = true;
    const down = await cli(r, ['receipts', 'export']);
    expect(down.code).toBe(0);
    expect(down.err).toMatch(/^the ledger did not answer \([^)]*\): no hello was sent\. The file was written without a new receipt/);
    expect(ReceiptsFile.parse(JSON.parse(down.out)).rows).toHaveLength(before.rows.length);
    r.api.opts.down = false;
    // A keychain that holds the store's key and no seat token.
    const rig0 = r;
    const none = await cli(r, ['receipts', 'export'], { get: async (k) => (k === SECRET.seatToken ? null : rig0.secrets.get(k)), set: (k, v) => rig0.secrets.set(k, v) });
    expect(none.code).toBe(0);
    expect(none.err).toBe(`no seat token in the keychain: no hello was sent. ${EXPORT_HELLO.without}\n`);
    expect(receiptsChainBreak(ReceiptsFile.parse(JSON.parse(none.out)))).toBeNull();
  });

  it('with no journal the command is what it was: exit 1, nothing sent, with witnessing on or off', async () => {
    r = await witnessed();
    const e = await cli(r, ['receipts', 'export']);
    expect(e.code).toBe(1);
    expect(e.out).toBe('');
    expect(e.err).toMatch(/no journal of receipts/);
    expect(r.api.requests).toHaveLength(0);
  });
});

describe('the fix round after the two reviews of piece 5e', () => {
  it('GUARD (F1, a COPY of the data folder): `receipts export --no-hello` on the copy sends nothing and writes the copy\'s journal as it is, so the live folder\'s record still holds every receipt the ledger gave its seat', async () => {
    r = await witnessed();
    await r.run();
    const live = r.config;
    const copyDir = join(r.dir, 'copy-of-data');
    cpSync(live.dataDir, copyDir, { recursive: true });
    const n = r.api.requests.length;
    r.config = { ...live, dataDir: copyDir };
    const e = await cli(r, ['receipts', 'export', '--no-hello']);
    expect(e.code).toBe(0);
    expect(r.api.requests).toHaveLength(n);
    expect(e.err).toBe(`${EXPORT_HELLO.skipped}\n`);
    r.config = live;
    // Every receipt the fake ledger gave is one the live journal holds: nothing stands in the seat's name that it has no row for.
    const held = new Set(posts(journalOf(r)).map((p) => p.answer?.receipt).filter((x) => x != null));
    expect(r.api.receipts.every((x) => held.has(x.hash))).toBe(true);
    // PINNED (what the flag is for): WITHOUT it the copy says hello, and the ledger then holds a receipt the live journal lacks.
    r.config = { ...live, dataDir: copyDir };
    const bad = await cli(r, ['receipts', 'export']);
    expect(bad.err).toMatch(/^hello: receipt/);
    r.config = live;
    expect(r.api.receipts.filter((x) => !held.has(x.hash))).toHaveLength(1);
  });

  it('GUARD (F2, a data folder that cannot be written): the sweep lock cannot be taken, and the export still writes the file (exit 0) and says why no hello was sent', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const n = r.api.requests.length;
    chmodSync(r.config.dataDir, 0o500);
    try {
      const e = await cli(r, ['receipts', 'export']);
      expect(e.code).toBe(0);
      expect(r.api.requests).toHaveLength(n);
      expect(e.err).toMatch(/^the hello could not be made \(.*(EACCES|EPERM|read-?only).*\)\. The file was written without a new receipt/i);
      expect(ReceiptsFile.parse(JSON.parse(e.out)).rows).toHaveLength(before.rows.length);
    } finally { chmodSync(r.config.dataDir, 0o700); }
  });

  it('GUARD (F3, `witness retire` says hello first): the retired journal ends with that hello and then the retired row, which names the hello\'s receipt; nothing is sent after it', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const n = r.api.requests.length;
    const done = await cli(r, ['witness', 'retire']);
    expect(done.code).toBe(0);
    expect(paths(r, n)).toEqual(['GET /v1/sweep/plan', 'POST /v1/receipts']);
    expect(done.out).toMatch(/^a last hello: receipt [0-9a-f]{12}… journaled \(\d+ held in all\), so this install's newest receipt stands after everything the ledger has written so far\. \(If this data folder is a COPY[^\n]*\njournal row \d+: this install is retired\./);
    const f = journalOf(r);
    expect(f.rows).toHaveLength(before.rows.length + 2);
    const hello = f.rows.at(-2) as Post;
    expect(hello).toMatchObject({ kind: 'post', route: '/v1/receipts', sentAfter: newestReceipt(before) });
    expect(f.rows.at(-1)).toMatchObject({ kind: 'retired', lastReceipt: hello.answer!.receipt });
    expect(f.retired).toBe(true);
    expect(receiptsChainBreak(f)).toBeNull();
    // The newest receipt the ledger gave this seat is the one the retired row names.
    expect(r.api.receipts.at(-1)!.hash).toBe(hello.answer!.receipt);
    const m = r.api.requests.length;
    expect((await cli(r, ['receipts', 'export'])).code).toBe(0);
    expect((await cli(r, ['hello'])).code).not.toBe(0);
    expect(r.api.requests.filter((q, i) => i >= m && q.method === 'POST')).toEqual([]);
  });

  it('GUARD (F3, the hello cannot be made): the install is retired all the same, the reason and what it costs are said, and the retired row names the newest receipt the journal holds; with witnessing off no hello is tried', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    r.api.opts.down = true;
    const done = await cli(r, ['witness', 'retire']);
    expect(done.code).toBe(0);
    expect(done.out).toMatch(/^NO LAST HELLO could be made \(the ledger did not answer: [^)]*\)\. This install is retired all the same/);
    expect(done.out).toContain(RETIRE_WITHOUT_HELLO);
    const f = journalOf(r);
    expect(f.rows.at(-1)).toMatchObject({ kind: 'retired', lastReceipt: newestReceipt(before) });
    expect(receiptsChainBreak(f)).toBeNull();
    await r.close();
    r = await witnessed();
    await r.run();
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: false } };
    const n = r.api.requests.length;
    const off = await cli(r, ['witness', 'retire']);
    expect(off.code).toBe(0);
    expect(off.out).toMatch(/^journal row \d+: this install is retired\./);
    expect(r.api.requests).toHaveLength(n);
  });
});

describe('fix round 2: `witness retire --no-hello`, for a copy of a data folder', () => {
  it('GUARD: with the flag nothing is sent: the retired row is the journal\'s next row and names the newest receipt it held (the mark of piece 5b, exactly), and the command says what the flag is for; the flag belongs to `witness retire` and `receipts export` only', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const n = r.api.requests.length;
    const done = await cli(r, ['witness', 'retire', '--no-hello']);
    expect([done.code, done.err]).toEqual([0, '']);
    expect(r.api.requests).toHaveLength(n);
    expect(done.out.startsWith(`${RETIRE_NO_HELLO}\njournal row ${before.rows.length + 1}: this install is retired.`)).toBe(true);
    expect(RETIRE_NO_HELLO).toContain('the right way to retire a COPY of a data folder');
    const f = journalOf(r);
    expect(f.rows).toHaveLength(before.rows.length + 1);
    expect(f.rows.at(-1)).toMatchObject({ kind: 'retired', n: before.rows.length + 1, lastReceipt: newestReceipt(before), answer: null, ackLink: null });
    expect(f.retired).toBe(true);
    expect(receiptsChainBreak(f)).toBeNull();
    expect(r.api.receipts.at(-1)!.hash).toBe(newestReceipt(before));
    expect(USAGE).toContain('witness retire [--no-hello]');
    expect((await cli(r, ['witness', 'gap', '--no-hello'])).code).toBe(64);
    // What the export and the retire say of a copy name the flag.
    expect(EXPORT_HELLO.copy).toContain('retire the COPY with bantuo-edge witness retire --no-hello');
  });
});
