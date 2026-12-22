import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReceiptsFile, receiptsChainBreak, type ReceiptsRow } from '@bantuo/core';
import { main } from '../src/cli.ts';
import { Journal } from '../src/journal.ts';
import { acquireSweepLock } from '../src/lock.ts';
import { rig, type Rig } from './harness.ts';

/**
 * The edge as witness, piece 6b: THE RECEIPTS FILE SAYS WHEN IT WAS WRITTEN (`exportedAt`, the
 * edge's own clock; the founder's decision 4 of 12/7). The verifier measures the age of a CUT
 * export to that time, because it is the only thing in the file that moves while a ledger is
 * silent: against a ledger that does not answer a hello, every sweep sends the same open hello
 * again and the journal gets no new row. (Against a ledger that answers NO write, a sweep stops
 * even earlier, at registering the pack, and journals nothing: the real-ledger test of that is
 * the ledger package's `f7-6-cut-age.suite.ts`.) So the key is written on EVERY `receipts export`, whatever
 * the hello came to. It is file-level: under neither chain of the journal. The ledger is the
 * edge's fake (`fake-api.ts`); every id, hash and text is made up. Every test marked GUARD was
 * run with its guard taken out on purpose and seen to fail (the table is in the PR).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

type Post = Extract<ReceiptsRow, { kind: 'post' }>;
const witnessed = async () => rig({ config: { witness: { enabled: true }, post: { tries: 1, backoffMs: 0 } }, api: { witness: {} } });
const journalOf = (x: Rig): ReceiptsFile => {
  const j = Journal.open(x.config.dataDir, { readOnly: true })!;
  try { return j.export(); } finally { j.close(); }
};
const cli = async (x: Rig, argv: string[], now?: Date) => {
  const out: string[] = []; const err: string[] = [];
  const cfgFile = join(x.dir, 'edge-config.json');
  writeFileSync(cfgFile, JSON.stringify(x.config));
  const code = await main([...argv, '--config', cfgFile], { out: (s) => out.push(s), err: (s) => err.push(s), secrets: () => x.secrets, ...(now !== undefined ? { now: () => now } : {}) });
  return { code, out: out.join(''), err: err.join('') };
};
const WHEN = new Date('2027-03-04T05:06:07.890Z');
/** The file a command wrote on standard output: read by core's own schema, and following its own chains. */
const fileOf = (text: string): ReceiptsFile => {
  const f = ReceiptsFile.parse(JSON.parse(text));
  expect(receiptsChainBreak(f)).toBeNull();
  return f;
};

describe('`receipts export` says when the file was written (`exportedAt`)', () => {
  it('GUARD (a hello that was answered): the file states the edge\'s own time of the export, in whole seconds, and it is the time of that hello\'s row', async () => {
    r = await witnessed();
    await r.run();
    const e = await cli(r, ['receipts', 'export'], WHEN);
    expect(e.code).toBe(0);
    const f = fileOf(e.out);
    expect(f.exportedAt).toBe('2027-03-04T05:06:07Z');
    expect((f.rows.at(-1) as Post).sentAt).toBe('2027-03-04T05:06:07Z');
  });

  it('GUARD (every way the hello can fail to happen): `--no-hello`, a ledger that does not answer, a sweep that holds the lock, a retired install and witnessing off each still write `exportedAt`', async () => {
    r = await witnessed();
    await r.run();
    const rows = journalOf(r).rows.length;
    // `--no-hello`: nothing is sent, and the file still says when it was written.
    const n = r.api.requests.length;
    const noHello = await cli(r, ['receipts', 'export', '--no-hello'], WHEN);
    expect(r.api.requests).toHaveLength(n);
    expect(fileOf(noHello.out)).toMatchObject({ exportedAt: '2027-03-04T05:06:07Z' });
    expect(fileOf(noHello.out).rows).toHaveLength(rows);
    // A sweep holds the lock: no hello, the file all the same.
    const lock = acquireSweepLock(r.config.dataDir, new Date());
    if (!lock.ok) throw new Error('lock');
    try { expect(fileOf((await cli(r, ['receipts', 'export'], WHEN)).out)).toMatchObject({ exportedAt: '2027-03-04T05:06:07Z' }); } finally { lock.release(); }
    // The ledger does not answer: the plan cannot be had, so no hello is sent at all.
    r.api.opts.down = true;
    const down = await cli(r, ['receipts', 'export'], WHEN);
    expect(down.err).toMatch(/^the ledger did not answer/);
    expect(fileOf(down.out)).toMatchObject({ exportedAt: '2027-03-04T05:06:07Z' });
    r.api.opts.down = false;
    // With `--out` the key is in the file on disk.
    const out = join(r.dir, 'receipts.json');
    expect((await cli(r, ['receipts', 'export', '--no-hello', '--out', out], WHEN)).code).toBe(0);
    expect(fileOf(readFileSync(out, 'utf8')).exportedAt).toBe('2027-03-04T05:06:07Z');
    // Witnessing off: the command reads only, and still says when.
    const on = r.config;
    r.config = { ...r.config, witness: { ...r.config.witness, enabled: false } };
    expect(fileOf((await cli(r, ['receipts', 'export'], WHEN)).out).exportedAt).toBe('2027-03-04T05:06:07Z');
    r.config = on;
    // A retired install: nothing is sent, nothing is added, and the file says both that it is retired and when it was written.
    expect((await cli(r, ['witness', 'retire', '--no-hello'])).code).toBe(0);
    const retired = fileOf((await cli(r, ['receipts', 'export'], WHEN)).out);
    expect(retired).toMatchObject({ retired: true, exportedAt: '2027-03-04T05:06:07Z' });
  });

  it('GUARD (file-level, outside the chains): two exports of one journal differ in `exportedAt` and in nothing else, and the journal\'s own export (no time given) has no such key', async () => {
    r = await witnessed();
    await r.run();
    const journal = journalOf(r);
    expect(Object.hasOwn(journal, 'exportedAt')).toBe(false);
    const a = fileOf((await cli(r, ['receipts', 'export', '--no-hello'], WHEN)).out);
    const b = fileOf((await cli(r, ['receipts', 'export', '--no-hello'], new Date('2027-05-06T07:08:09Z'))).out);
    expect(b.exportedAt).toBe('2027-05-06T07:08:09Z');
    const { exportedAt: _a, ...restA } = a;
    const { exportedAt: _b, ...restB } = b;
    expect(restA).toEqual(restB);
    expect(restA).toEqual(JSON.parse(JSON.stringify(journal)));
    expect([a.head, a.ackHead]).toEqual([journal.head, journal.ackHead]);
  });

  it('GUARD (the silent ledger: why the key exists): against a ledger that has stopped answering hellos, a sweep and an export weeks apart leave ONE open hello dated the day it was first sent, and only `exportedAt` moves', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r).rows.length;
    const beforeRows = journalOf(r).rows;
    // The ledger still hands out the plan and never answers a hello: the sweep's hello stays open.
    r.api.opts.failFirst = { '/v1/receipts': 1_000_000 };
    const day0 = new Date('2027-01-06T10:00:00Z');
    await r.run(undefined, { now: () => day0 });
    const first = fileOf((await cli(r, ['receipts', 'export'], day0)).out);
    // Six weeks on: another sweep, another export. The ledger is still silent.
    const day42 = new Date('2027-02-17T10:00:00Z');
    await r.run(undefined, { now: () => day42 });
    const later = fileOf((await cli(r, ['receipts', 'export'], day42)).out);
    const open = (f: ReceiptsFile) => f.rows.filter((x): x is Post => x.kind === 'post' && x.answer === null);
    // ONE open hello, dated the first day of the silence; the sweep and the export six weeks on sent that row again and added none.
    // GAP-193(e) (#12269 fix round 1): the first sweep of the silence also journals ONE plan read (the receipts of the sweep
    // before it are new since the last plan row). After that a silent ledger adds no row of ANY kind: `later` is `first`.
    const plansIn = (rows: readonly { kind: string }[]) => rows.filter((x) => x.kind === 'plan').length;
    expect(first.rows).toHaveLength(before + 2);
    expect(first.rows.length - plansIn(first.rows)).toBe(beforeRows.length - plansIn(beforeRows) + 1);
    expect(plansIn(first.rows)).toBe(plansIn(beforeRows) + 1);
    expect(later.rows).toHaveLength(first.rows.length);
    expect(later.rows).toEqual(first.rows);
    expect(open(later).map((row) => [row.route, row.sentAt])).toEqual([['/v1/receipts', '2027-01-06T10:00:00Z']]);
    const newestTime = (f: ReceiptsFile) => f.rows.flatMap((x) => (x.kind === 'post' ? [x.sentAt, ...(x.answer ? [x.answer.at] : [])] : [x.at])).sort().at(-1)!;
    // Nothing in the rows is later than the first day of the silence: the rows cannot say that the person looked on day 42.
    expect(newestTime(later).slice(0, 10) <= '2027-01-06').toBe(true);
    expect([first.exportedAt, later.exportedAt]).toEqual(['2027-01-06T10:00:00Z', '2027-02-17T10:00:00Z']);
  });
});

/**
 * Piece 6, fix round 2: THE PERSON'S WORD THAT THIS DATA FOLDER WAS STARTED ON A SIGN-IN THAT HAD AN EARLIER RECORD
 * (`bantuo-edge witness earlier-record`). One journal row, anywhere, written by the person and by nothing else. What the
 * verifier does with it is the verifier's (one reading of a cut export); here: that it can be said, when, and that it
 * changes nothing the edge does.
 */
describe('`witness earlier-record`: this data folder was started on a sign-in that had an earlier record', () => {
  it('GUARD (it can be said BEFORE the first sweep, in a folder with no journal): the journal is started with that row, the warning is said first, and the first sweep then witnesses as any other', async () => {
    r = await witnessed();
    const n = r.api.requests.length;
    const e = await cli(r, ['witness', 'earlier-record'], WHEN);
    expect(e.code).toBe(0);
    // GUARD (piece 6e): the warning's FIRST words are the one thing to do before saying the word: an older verifier refuses the whole file, and the word cannot be taken back.
    expect(e.out).toMatch(/^FIRST: update the verifier to 0\.15\.0 or later \(the first line of every report names its version\)\. An older verifier cannot read a receipts file that holds this word/);
    expect(e.out).toContain('\nYOU ARE SAYING: this data folder was started on a sign-in that ALREADY HAD a record');
    expect(e.out).toContain('It cannot be taken back');
    expect(e.out).toMatch(/journal row 1: this data folder was started on a sign-in that had an earlier record\./);
    // Nothing was sent.
    expect(r.api.requests).toHaveLength(n);
    expect(journalOf(r).rows).toEqual([expect.objectContaining({ n: 1, kind: 'earlier-record', at: '2027-03-04T05:06:07Z', lastReceipt: null, answer: null, ackLink: null })]);
    expect((await r.run()).status).toBe('ok');
    const f = fileOf((await cli(r, ['receipts', 'export', '--no-hello'])).out);
    expect(f.rows[0]!.kind).toBe('earlier-record');
    expect(f.rows.filter((x) => x.kind === 'post' && x.answer?.receipt != null).length).toBeGreaterThan(0);
    expect(f.personId).not.toBeNull();
  });

  it('GUARD (and at any time after; once): said after sweeps it is the journal\'s next row and names the newest receipt; said again it writes nothing; the sweep goes on; the command takes no flag', async () => {
    r = await witnessed();
    await r.run();
    const before = journalOf(r);
    const e = await cli(r, ['witness', 'earlier-record'], WHEN);
    expect(e.code).toBe(0);
    const after = journalOf(r);
    expect(after.rows).toHaveLength(before.rows.length + 1);
    const newest = before.rows.filter((x): x is Post => x.kind === 'post' && x.answer?.receipt != null).sort((a, b) => (a.answer!.order ?? 0) - (b.answer!.order ?? 0)).at(-1)!.answer!.receipt;
    expect(after.rows.at(-1)).toMatchObject({ kind: 'earlier-record', lastReceipt: newest });
    expect(receiptsChainBreak(after)).toBeNull();
    const again = await cli(r, ['witness', 'earlier-record'], WHEN);
    expect([again.code, again.out]).toEqual([0, 'this journal already says that its sign-in had an earlier record. Nothing was written.\n']);
    expect(journalOf(r).rows).toHaveLength(after.rows.length);
    // The edge goes on as before: the row is not the journal's end.
    expect((await r.run()).status).toBe('ok');
    expect(journalOf(r).rows.length).toBeGreaterThan(after.rows.length);
    expect((await cli(r, ['witness', 'earlier-record', '--journal-lost'])).code).toBe(64);
  });

  it('GUARD: a retired journal takes no such row', async () => {
    r = await witnessed();
    await r.run();
    expect((await cli(r, ['witness', 'retire', '--no-hello'])).code).toBe(0);
    const rows = journalOf(r).rows.length;
    const e = await cli(r, ['witness', 'earlier-record']);
    expect(e.code).toBe(1);
    expect(e.err).toMatch(/Nothing was written/);
    expect(journalOf(r).rows).toHaveLength(rows);
  });
});

