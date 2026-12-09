import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * `bantuo-edge content-hash status` opens the store READ-ONLY. A test of what the command
 * leaves behind cannot tell (a read-write open that writes nothing leaves the same file), so
 * this one watches the open itself: every database the edge opens in this file goes through
 * the recorder below, with the options it was opened with.
 */
const opened = vi.hoisted(() => ({ calls: [] as Array<{ file: string; options: unknown }> }));
vi.mock('node:sqlite', async (orig) => {
  const real = await orig<typeof import('node:sqlite')>();
  class Recorded extends real.DatabaseSync {
    constructor(file: string, options?: Record<string, unknown>) {
      opened.calls.push({ file, options });
      if (options === undefined) super(file); else super(file, options as never);
    }
  }
  return { ...real, DatabaseSync: Recorded };
});

const { main } = await import('../src/cli.ts');
const { contentHashStatus, Store } = await import('../src/store.ts');

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; opened.calls.length = 0; });

describe('content-hash status opens the store read-only', () => {
  it('GUARD: the one database the command opens is the store, with `readOnly: true`; a sweep\'s own open is recorded too, without it (the recorder sees both)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'bantuo-status-open-'));
    const file = join(dir, 'data', 'store.sqlite');
    new Store(file, Buffer.alloc(32, 2)).close();
    expect(opened.calls).toEqual([{ file, options: undefined }]);
    opened.calls.length = 0;
    expect(contentHashStatus(file)).toMatchObject({ items: 0, keyed: 0, unkeyed: 0, owed: 0 });
    expect(opened.calls).toEqual([{ file, options: { readOnly: true } }]);
    // Through the command line, the same.
    opened.calls.length = 0;
    const cfg = join(dir, 'edge-config.json');
    writeFileSync(cfg, JSON.stringify({ planeUrl: 'https://ledger.example', dataDir: join(dir, 'data'), pacing: { command: ['a'], threadCommand: ['b'] }, checkpointStopFile: join(dir, 'stop'), checkpointReportCommand: ['c'], budget: { maxModelCalls: 1 } }));
    const out: string[] = [];
    const code = await main(['content-hash', 'status', '--config', cfg], { out: (s) => out.push(s), err: (s) => out.push(s), secrets: () => { throw new Error('no secret is needed'); } });
    expect(code).toBe(0);
    expect(out.join('')).toContain('content hashes: 0 item(s) in the store');
    expect(opened.calls).toEqual([{ file, options: { readOnly: true } }]);
  });
});
