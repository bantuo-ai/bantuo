import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifyText } from '../src/report.ts';
import { chained, exportFile, records } from './fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt());
const check = (x: unknown, id: number) => verify(x).checks.find((c) => c.id === id)!;

/** Flip one character of a string (one nibble of one byte for hex). */
const flip = (s: string, at = 5) => s.slice(0, at) + (s[at] === '0' ? '1' : '0') + s.slice(at + 1);

describe('a good export', () => {
  it('passes checks 1 and 2, has nothing to check in 3 and 8 to 10, and reports 4 to 7 as not in this version', () => {
    const r = verify(exportFile());
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([
      [1, 'pass'], [2, 'pass'], [3, 'pass'],
      [4, 'not-in-this-version'], [5, 'not-in-this-version'], [6, 'not-in-this-version'], [7, 'not-in-this-version'],
      [8, 'pass'], [9, 'pass'], [10, 'pass'], [11, 'pass'],
    ]);
    // A log written before the sampler has no epoch, outcome, silent ruling or pattern key: the lines say so.
    expect(r.checks.filter((c) => [3, 8, 9, 10].includes(c.id)).map((c) => c.detail)).toEqual([
      'no epoch in this log: nothing to redraw', '0 outcomes', '0 silent rulings, 0 card events naming one', '0 verdicts with a pattern key',
    ]);
  });

  it('an empty log verifies', () => {
    expect(verify(exportFile([])).ok).toBe(true);
  });
});

describe('check 1: one changed byte fails at that seq (P4.1)', () => {
  it('a flipped byte in a payload hash', () => {
    const x = exportFile();
    const ev = x.events[4]!;
    x.events[4] = { ...ev, payload: { ...ev.payload, tupleHash: flip(ev.payload['tupleHash'] as string) } };
    expect(check(x, 1)).toMatchObject({ status: 'fail', seq: ev.seq, detail: 'hash-mismatch' });
    expect(verify(x).ok).toBe(false);
  });

  it('a changed timestamp, a changed actor, a flipped content hash', () => {
    for (const [i, change] of [
      [2, (e: any) => ({ ...e, at: '2026-12-01T09:00:02.001Z' })],
      [6, (e: any) => ({ ...e, actor_id: 'plane:other' })],
      [8, (e: any) => ({ ...e, content_hash: flip(e.content_hash) })],
    ] as const) {
      const x = exportFile();
      const seq = x.events[i]!.seq;
      x.events[i] = change(x.events[i]);
      expect(check(x, 1)).toMatchObject({ status: 'fail', seq });
    }
  });

  it('a deleted event fails at the one after it', () => {
    const x = exportFile();
    const next = x.events[4]!.seq;
    x.events.splice(3, 1);
    expect(check(x, 1)).toMatchObject({ status: 'fail', seq: next, detail: 'prev-hash-mismatch' });
  });

  it('a genesis that does not belong to the person fails', () => {
    const x = exportFile();
    expect(check({ ...x, genesis: flip(x.genesis) }, 1)).toMatchObject({ status: 'fail', detail: expect.stringContaining('genesis') });
  });
});

describe('check 2: folds recompute (P4.2)', () => {
  it('a changed fold value fails at the seq of that row', () => {
    const x = exportFile();
    const [key, row] = Object.entries(x.folds.items)[1]!;
    x.folds.items[key] = { ...row, duplicates: row.duplicates + 1 };
    expect(check(x, 1).status).toBe('pass');
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: row.lastSeq, detail: expect.stringContaining(`items.${key}: differs`) });
    expect(verify(x).ok).toBe(false);
  });

  it('a voided ruling shown as standing fails', () => {
    const x = exportFile();
    const voided = Object.values(x.folds.rulings).find((r) => r.voided)!;
    x.folds.rulings[voided.rulingId] = { ...voided, voided: false };
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: voided.lastSeq });
  });

  it('a row missing from the export, and a row the events never made, both fail', () => {
    const x = exportFile();
    const seatKey = Object.keys(x.folds.seats)[0]!;
    delete x.folds.seats[seatKey];
    expect(check(x, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('missing from the export') });
    const y = exportFile();
    y.folds.decisionTypes['email.newsletter.archive'] = { ...Object.values(y.folds.decisionTypes)[0]!, decisionType: 'email.newsletter.archive' };
    expect(check(y, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('not in the events') });
  });

  it('events that cannot fold fail at that seq, even when the chain is whole', () => {
    const recs = records();
    recs[5] = { ...recs[5]!, type: 'planted.result' }; // a reserved type, chained correctly
    const x = { ...exportFile(), events: chained(recs) }; // folds from the good export
    expect(check(x, 1).status).toBe('pass');
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: x.events[5]!.seq, detail: expect.stringContaining('RESERVED_EVENT_TYPE') });
  });
});

describe('a file this version cannot read is reported, never guessed at', () => {
  it.each([
    ['not JSON', '{'],
    ['another format version', JSON.stringify({ ...exportFile(), formatVersion: 5 })],
    ['format 4 without its tables', JSON.stringify({ ...exportFile(), formatVersion: 4 })],
    ['format 3 without its tables', JSON.stringify({ ...exportFile(), formatVersion: 3 })],
    ['another vocabulary version', JSON.stringify({ ...exportFile(), vocabularyVersion: 10 })],
    ['vocabulary version 0', JSON.stringify({ ...exportFile(), vocabularyVersion: 0 })],
    ['an unknown field', JSON.stringify({ ...exportFile(), extra: 1 })],
    ['content in an event', JSON.stringify({ ...exportFile(), events: exportFile().events.map((e, i) => (i === 1 ? { ...e, content: 'hi' } : e)) })],
  ])('%s', (_n, text) => {
    const r = verifyText(text);
    expect(r).toMatchObject({ ok: false, checks: [] });
    expect(r.problem).toBeTruthy();
  });
});

describe('the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bantuo-verify-'));
  const run = (x: unknown, ...flags: string[]) => {
    const f = join(dir, `x${Math.random()}.json`);
    writeFileSync(f, typeof x === 'string' ? x : JSON.stringify(x));
    return spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', new URL('../src/cli.ts', import.meta.url).pathname, f, ...flags], { encoding: 'utf8' });
  };

  it('exits 0 with one line per check on a good export', () => {
    const r = run(exportFile(), '--no-receipts');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/check 1 {2}hash chain\s+pass/);
    expect(r.stdout).toMatch(/check 7 .*nothing to check {2}\(this log holds no receipt/);
    expect(r.stdout).toMatch(/check 6 .*not in this version/);
  });

  it('exits 1 and names the seq on a tampered export', () => {
    const x = exportFile();
    x.events[3] = { ...x.events[3]!, actor_id: 'plane:x' };
    const r = run(x);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`FAIL at seq ${x.events[3]!.seq}`);
  });

  it('--json prints the report', () => {
    const r = run(exportFile(), '--json', '--no-receipts');
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, checks: [{ id: 1, status: 'pass' }, { id: 2, status: 'pass' }, { id: 3 }, {}, {}, {}, {}, { id: 8 }, { id: 9 }, { id: 10 }, { id: 11 }] });
  });

  it('exits 2 on usage and on an unreadable file', () => {
    expect(spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', new URL('../src/cli.ts', import.meta.url).pathname], { encoding: 'utf8' }).status).toBe(2);
    expect(spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', new URL('../src/cli.ts', import.meta.url).pathname, join(dir, 'nope.json')], { encoding: 'utf8' }).status).toBe(2);
  });
});

describe('it is offline and independent of the hosted ledger (P3.5)', () => {
  const srcDir = new URL('../src/', import.meta.url);
  const sources = readdirSync(srcDir).map((f) => readFileSync(new URL(f, srcDir), 'utf8')).join('\n');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };

  it('imports nothing from the plane', () => {
    expect(sources).not.toMatch(/from\s+['"][^'"]*plane/);
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@bantuo/core', 'zod']);
  });

  it('uses no network module and no fetch', () => {
    expect(sources).not.toMatch(/['"](node:)?(http|https|http2|net|tls|dns|dgram|undici)['"]/);
    expect(sources).not.toMatch(/\bfetch\s*\(|WebSocket|XMLHttpRequest/);
  });

  it('verifies with the network unavailable', () => {
    const real = globalThis.fetch;
    globalThis.fetch = (() => { throw new Error('network used'); }) as typeof fetch;
    try {
      expect(verify(exportFile()).ok).toBe(true);
    } finally {
      globalThis.fetch = real;
    }
  });
});
