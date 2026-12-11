import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkedin, linkedinPack } from '@bantuo/packs';
import { captureFileName, capturesRoot, listCaptures } from '../src/captures.ts';
import { settledRoot } from '../src/settled-log.ts';
import { codeChecks, pageFields } from '../src/checks.ts';
import { main, summary } from '../src/cli.ts';
import { parseConfig } from '../src/config.ts';
import { rig, type Rig } from './harness.ts';

/**
 * Two founder calls of 2026-12-02, tested with the fake claude and the fake plane:
 *   - DMs from READ messaging rows where the other person spoke last;
 *   - diagnostic capture (`sweep --capture`): the pages a sweep read, kept on this machine only,
 *     owner-only, deleted after 48 hours, never sent.
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const posts = (rig: Rig, path: string) => rig.api.requests.filter((q) => q.method === 'POST' && q.path === path);
const items = (rig: Rig) => posts(rig, '/v1/items').flatMap((q) => JSON.parse(q.raw).items as Array<Record<string, unknown>>);
const mode = (p: string) => statSync(p).mode & 0o777;
const settledText = (rig: Rig) => {
  const dir = join(rig.config.dataDir, 'settled');
  return existsSync(dir) ? readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n') : '';
};
const runRecords = (rig: Rig) => {
  const dir = join(rig.config.dataDir, 'runs');
  return readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
};

describe('DMs from read rows where the other person spoke last (founder call, 12/2)', () => {
  it('a read row where the other person wrote last is posted as a dm item with fields unread no, last-speaker other', async () => {
    r = await rig();
    await r.run();
    const dms = items(r).filter((i) => i['kind'] === 'dm');
    const withFields = dms.filter((i) => i['fields'] !== undefined) as Array<{ fields: Record<string, string> }>;
    // Gray, Indigo (unread, ruled), Lane (read, other last); Jules is held, so its digest is bare.
    expect(withFields.map((i) => [i.fields['unread'], i.fields['last-speaker']]).sort()).toEqual([['no', 'other'], ['yes', 'other'], ['yes', 'other']]);
    const held = dms.filter((i) => i['fields'] === undefined);
    expect(held).toHaveLength(1);
    // The ruler gets the page fields with the extractor's.
    const rulerPrompts = r.log().filter((e) => e.kind === 'ruler').map((e) => e.prompt!);
    expect(rulerPrompts.filter((p) => p.includes('"unread":"no","last-speaker":"other"'))).toHaveLength(1);
  });

  it('page fields leave the machine only as segment keys with short-word values, at most eight', () => {
    const raw = { kind: 'dm', externalRef: 'r', body: 'b', party: { name: 'A' }, deepLink: 'https://x.example/', personWritten: true };
    expect(pageFields({ ...raw, fields: { unread: 'no', 'last-speaker': 'other' } })).toEqual({ unread: 'no', 'last-speaker': 'other' });
    expect(pageFields({ ...raw, fields: { Unread: 'no', 'a b': 'x', note: 'Hello there, a sentence', long: 'x'.repeat(33), ok: 'yes' } })).toEqual({ ok: 'yes' });
    expect(Object.keys(pageFields({ ...raw, fields: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, 'v'])) }))).toHaveLength(8);
    expect(codeChecks({ ...raw, fields: { unread: 'yes' } }, [], false).pageFields).toEqual({ unread: 'yes' });
    expect(codeChecks(raw, [], false)).not.toHaveProperty('pageFields');
  });

  it('a read row whose speaker cannot be told is no item; the run record and summary count it as speaker_unknown', async () => {
    r = await rig();
    const m = linkedin.URLS.messaging;
    const read = linkedin.PLANTED_PAGES[m]!;
    const lane = 'Thanks for the walkthrough. One more question when you have a minute: how long do you keep the settled log?';
    r.scenario.pages![m] = { ...read, pageText: read.pageText.replace(lane, 'You reacted to a message'), links: read.links!.replace(`"${lane.slice(0, 100)}"`, '"You reacted to a message"') };
    const rep = await r.run();
    expect(rep.undetermined).toEqual([{ page: 'messaging', section: 'messaging', code: 'speaker_unknown', count: 1 }]);
    expect(rep.parseAmbiguous).toEqual([]);
    expect(rep.layoutDrift).toEqual([]);
    expect(items(r).filter((i) => i['kind'] === 'dm')).toHaveLength(3);
    expect(summary(rep)).toContain('read, not items (could not tell): messaging speaker_unknown 1');
    expect(JSON.stringify(r.api.requests)).not.toContain('speaker_unknown');
  });

  it('a messaging row element out of shape is skipped alone; the run record and summary count it by code, never sent', async () => {
    r = await rig();
    const m = linkedin.URLS.messaging;
    const read = linkedin.PLANTED_PAGES[m]!;
    // Lane's row with no date, in the text and the structure alike.
    r.scenario.pages![m] = { ...read, pageText: read.pageText.replace('\n\nNov 22\n\n', '\n\nActive now\n\n'), links: read.links!.replace('"Nov 22"', '"Active now"') };
    const rep = await r.run();
    expect(rep.itemSkipped).toEqual([{ page: 'messaging', section: 'messaging', code: 'item_shape', count: 1 }]);
    expect(rep.parseAmbiguous).toEqual([]);
    expect(rep.layoutDrift).toEqual([]);
    expect(items(r).filter((i) => i['kind'] === 'dm')).toHaveLength(3);
    expect(summary(rep)).toContain('items skipped (did not fit; the rest of the section read): messaging item_shape 1');
    expect(JSON.stringify(r.api.requests)).not.toContain('item_shape');
    // A sweep with nothing skipped says nothing about it.
    const other = await rig();
    try {
      const clean = await other.run();
      expect(clean.itemSkipped).toEqual([]);
      expect(summary(clean)).not.toContain('items skipped');
    } finally { await other.close(); }
  });

  it('every row skipped: the summary says the layout may have changed (items-skipped drift), never sent', async () => {
    r = await rig();
    const m = linkedin.URLS.messaging;
    const read = linkedin.PLANTED_PAGES[m]!;
    // Every date line reads differently in the text than in its node: no row can be located.
    r.scenario.pages![m] = { ...read, pageText: read.pageText.replace(/\n\n(9:10 AM|Nov \d\d)\n\n/g, '\n\n$1 (edited)\n\n') };
    const rep = await r.run();
    expect(rep.itemSkipped).toEqual([{ page: 'messaging', section: 'messaging', code: 'item_text_not_found', count: 6 }]);
    expect(rep.layoutDrift.map((d) => [d.page, d.layout, d.reason])).toEqual([['messaging', 'messaging@2026-12s', 'items-skipped']]);
    expect(items(r).filter((i) => i['kind'] === 'dm')).toHaveLength(0);
    expect(summary(rep)).toContain('LinkedIn layout may have changed on messaging (messaging@2026-12s recognized, but 6 item(s) skipped against 0 read: item_text_not_found 6)');
    expect(JSON.stringify(r.api.requests)).not.toContain('item_text_not_found');
  });

  it('text rows the structure does not list are not read: no items from them, no count, nothing sent', async () => {
    r = await rig();
    const m = linkedin.URLS.messaging;
    const read = linkedin.PLANTED_PAGES[m]!;
    // Two rows in the page text that the structure does not list (read_page stopped short, 12/2).
    const extra = ['Tail Example', 'Nov 10', 'zq-tail-preview-one', 'Tail Sample', 'Nov 9', 'zq-tail-preview-two'].join('\n\n');
    r.scenario.pages![m] = { ...read, pageText: read.pageText.replace('\n\nMore inboxes\n\n', `\n\n${extra}\n\nMore inboxes\n\n`) };
    const rep = await r.run();
    expect(rep.itemSkipped).toEqual([]);
    expect(rep.parseAmbiguous).toEqual([]);
    expect(rep.layoutDrift).toEqual([]);
    expect(items(r).filter((i) => i['kind'] === 'dm')).toHaveLength(4);
    const sent = JSON.stringify(r.api.requests);
    expect(sent).not.toContain('zq-tail-preview');
    expect(sent).not.toContain('Tail Example');
  });
});

describe('diagnostic capture (sweep --capture, founder call 12/2)', () => {
  /** A made-up marker in parts of each page that no item body holds: the footer, the navigate result, the structure. */
  const MARK = 'zq-capture-sentinel-7731';
  const marked = (rig: Rig) => {
    for (const url of [linkedin.URLS.invitations, linkedin.URLS.notifications, linkedin.URLS.messaging]) {
      const p = linkedin.PLANTED_PAGES[url]!;
      rig.scenario.pages![url] = {
        pageText: p.pageText.replace('LinkedIn Corporation © 2026', `LinkedIn Corporation © 2026 ${MARK}`),
        navigateResult: `${p.navigateResult} ${MARK}`,
        ...(p.links ? { links: `${p.links}\n${MARK}` } : {}),
      };
    }
  };

  it('is off by default: a sweep keeps no page, and the run record has no capture', async () => {
    r = await rig();
    const rep = await r.run();
    expect(rep.capture).toBeUndefined();
    expect(existsSync(capturesRoot(r.config.dataDir))).toBe(false);
    expect(summary(rep)).not.toMatch(/captur/i);
  });

  it('cannot be turned on by the config: the config schema refuses any capture key', () => {
    const base = { planeUrl: 'http://127.0.0.1:8787', pacing: { command: ['x'], threadCommand: ['x'] }, checkpointStopFile: '/tmp/x', checkpointReportCommand: ['x'], budget: { maxModelCalls: 1 } };
    expect(() => parseConfig(base)).not.toThrow();
    for (const key of ['capture', 'captures', 'diagnosticCapture']) expect(() => parseConfig({ ...base, [key]: true })).toThrow();
  });

  it('keeps each page read as JSON in <dataDir>/captures/<sweepId>/<pageId>.json, folders 0700, files 0600, with a README', async () => {
    r = await rig();
    marked(r);
    const rep = await r.run(linkedinPack, { capture: true, now: () => new Date('2026-12-02T08:30:00Z') });
    const dir = join(capturesRoot(r.config.dataDir), rep.sweepId);
    expect(rep.capture).toEqual({ dir, pages: 3, backup: 'excluded' });
    // F15: the captures folder is excluded from backups once, when the capture is made.
    // M5: and the settled folder, at the start of every sweep.
    expect(r.excluded).toEqual([join(r.config.dataDir, 'runs'), settledRoot(r.config.dataDir), capturesRoot(r.config.dataDir)]);
    expect(mode(capturesRoot(r.config.dataDir))).toBe(0o700);
    expect(mode(dir)).toBe(0o700);
    expect(readdirSync(dir).sort()).toEqual(['README.txt', 'invitations.json', 'messaging.json', 'notifications.json']);
    for (const f of readdirSync(dir)) expect(mode(join(dir, f))).toBe(0o600);
    for (const page of linkedin.START_PAGES) {
      const got = JSON.parse(readFileSync(join(dir, captureFileName(page.id)), 'utf8'));
      const want = r.scenario.pages![page.url]!;
      expect(got).toEqual({ pageId: page.id, pageText: want.pageText, navigateResult: want.navigateResult, links: want.links ?? null });
    }
    const readme = readFileSync(join(dir, 'README.txt'), 'utf8');
    expect(readme).toContain('only on this machine');
    expect(readme).toContain('48 hours');
    expect(readme).toContain('bantuo-edge captures --delete');
    expect(readme).toContain('2026-12-04T08:30:00.000Z');
    expect(readme).toContain('excluded from Time Machine');
    expect(readme).toContain('sends its text to the model API');
    // The sweep itself ran as usual.
    expect(rep.rulings).toBe(7);
    expect(summary(rep)).toContain(`CAPTURED 3 page read(s) to ${dir} (this machine only, never sent; deleted by the first sweep or captures listing after 48 hours`);
    expect(summary(rep)).not.toContain('Time Machine');
  });

  it('the folder is owner-only whatever the umask', async () => {
    r = await rig();
    const old = process.umask(0o000);
    try {
      const rep = await r.run(linkedinPack, { capture: true });
      expect(mode(rep.capture!.dir)).toBe(0o700);
      for (const f of readdirSync(rep.capture!.dir)) expect(mode(join(rep.capture!.dir, f))).toBe(0o600);
    } finally { process.umask(old); }
  });

  it('a captures folder that already exists with wider permissions is made owner-only', async () => {
    r = await rig();
    mkdirSync(capturesRoot(r.config.dataDir), { recursive: true, mode: 0o755 });
    chmodSync(capturesRoot(r.config.dataDir), 0o755);
    await r.run(linkedinPack, { capture: true });
    expect(mode(capturesRoot(r.config.dataDir))).toBe(0o700);
  });

  it('is never sent: nothing from a capture is in any request to the plane, in the settled log or in the run record, which holds only its path and count', async () => {
    r = await rig();
    marked(r);
    const rep = await r.run(linkedinPack, { capture: true });
    const dir = rep.capture!.dir;
    const captured = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(captured).toContain(MARK); // the marker is in every capture...
    expect(captured.split(MARK).length - 1).toBeGreaterThanOrEqual(8);
    const sent = r.api.requests.map((q) => `${q.path}\n${q.raw}`).join('\n');
    const settled = settledText(r);
    const record = runRecords(r);
    expect(sent.length).toBeGreaterThan(1000);
    expect(settled.length).toBeGreaterThan(1000);
    for (const where of [sent, settled, record]) {
      expect(where).not.toContain(MARK); // ...and nowhere else
      expect(where).not.toContain('Suggestions for you'); // page chrome no item holds
      expect(where).not.toContain('Jump to active conversation details');
    }
    for (const where of [sent, settled]) {
      expect(where).not.toContain(dir);
      expect(where).not.toContain('captures');
    }
    const saved = JSON.parse(readFileSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8'));
    expect(saved.capture).toEqual({ dir, pages: 3, backup: 'excluded' });
  });

  it('a capture sweep sends exactly what the same sweep without capture sends', async () => {
    r = await rig();
    const t = new Date('2026-12-02T10:00:00Z');
    await r.run(linkedinPack, { now: () => t, capture: true });
    const ids = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
    const withCapture = r.api.requests.map((q) => ids(`${q.method} ${q.path} ${q.raw}`));
    // The same machine (store key) and the same pages, read fresh into an empty store and plane.
    const r2 = await rig();
    try {
      await r2.secrets.set('store-key', (await r.secrets.get('store-key'))!);
      await r2.run(linkedinPack, { now: () => t });
      expect(r2.api.requests.map((q) => ids(`${q.method} ${q.path} ${q.raw}`))).toEqual(withCapture);
      expect(withCapture.length).toBeGreaterThan(4);
    } finally { await r2.close(); }
  });

  it('expires: the first sweep that starts more than 48 hours later deletes it, and says so', async () => {
    r = await rig();
    const t0 = new Date('2026-12-02T08:00:00Z');
    const first = await r.run(linkedinPack, { now: () => t0, capture: true });
    const dir = first.capture!.dir;
    const at47 = await r.run(linkedinPack, { now: () => new Date(t0.getTime() + 47 * 3600e3) });
    expect(at47.capturesDeleted).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    const at49 = await r.run(linkedinPack, { now: () => new Date(t0.getTime() + 49 * 3600e3) });
    expect(at49.capturesDeleted).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
    expect(summary(at49)).toContain(`deleted 1 diagnostic capture folder(s) older than 48 hours: ${dir}`);
  });

  it('expired captures are deleted even by a sweep that refuses to start (the checkpoint stop file)', async () => {
    r = await rig();
    const t0 = new Date('2026-12-02T08:00:00Z');
    const first = await r.run(linkedinPack, { now: () => t0, capture: true });
    mkdirSync(join(r.dir, 'stop'), { recursive: true });
    writeFileSync(r.config.checkpointStopFile, 'held\n');
    const later = await r.run(linkedinPack, { now: () => new Date(t0.getTime() + 72 * 3600e3) });
    expect(later.status).toBe('refused');
    expect(later.capturesDeleted).toEqual([first.capture!.dir]);
    expect(existsSync(first.capture!.dir)).toBe(false);
  });

  it('a capture of this sweep is never deleted by this sweep, and a fresh one by the next', async () => {
    r = await rig();
    const t0 = new Date('2026-12-02T08:00:00Z');
    const a = await r.run(linkedinPack, { now: () => t0, capture: true });
    const b = await r.run(linkedinPack, { now: () => new Date(t0.getTime() + 3600e3), capture: true });
    expect(b.capturesDeleted).toEqual([]);
    expect(listCaptures(r.config.dataDir, new Date(t0.getTime() + 2 * 3600e3)).map((c) => [c.path, c.pages])).toEqual([[a.capture!.dir, 3], [b.capture!.dir, 3]]);
  });
});

describe('the CLI: sweep --capture, captures, captures --delete', () => {
  const cli = async (rig: Rig, argv: string[], now?: Date) => {
    const file = join(rig.dir, 'edge-config.json');
    writeFileSync(file, JSON.stringify(rig.config));
    writeFileSync(join(rig.dir, 'scenario.json'), JSON.stringify(rig.scenario));
    let out = '', err = '';
    const code = await main([...argv, '--config', file], {
      out: (s) => { out += s; }, err: (s) => { err += s; }, secrets: () => rig.secrets, backupExclude: () => ({ status: 'excluded' }), ...(now ? { now: () => now } : {}),
    });
    return { code, out, err };
  };

  it('sweep --capture captures and says where; sweep alone does not', async () => {
    r = await rig();
    const plain = await cli(r, ['sweep']);
    expect(plain.code).toBe(0);
    expect(plain.out).not.toMatch(/captur/i);
    expect(existsSync(capturesRoot(r.config.dataDir))).toBe(false);
    const cap = await cli(r, ['sweep', '--capture']);
    expect(cap.code).toBe(0);
    expect(cap.out).toMatch(/CAPTURED 3 page read\(s\) to \S+\/captures\/\S+ \(this machine only, never sent/);
    expect(listCaptures(r.config.dataDir, new Date())).toHaveLength(1);
  });

  it('the plugin command (what a schedule or /bantuo:sweep runs) never passes --capture', () => {
    const cmd = readFileSync(new URL('../commands/sweep.md', import.meta.url), 'utf8');
    expect(cmd).toMatch(/cli\.js" sweep`/);
    expect(cmd).not.toContain('--capture');
  });

  it('--capture is refused on every other command, and unknown flags are refused', async () => {
    r = await rig();
    for (const argv of [['settled', '--capture'], ['captures', '--capture'], ['sweep', '--delete'], ['sweep', '--captures'], ['capture']]) {
      const res = await cli(r, argv);
      expect(res.code).toBe(64);
      expect(res.err).toContain('usage');
    }
    expect(r.api.requests).toEqual([]);
  });

  it('captures lists path, age and page count, never content; captures --delete deletes them all now', async () => {
    r = await rig();
    const t0 = new Date('2026-12-02T08:00:00Z');
    const rep = await r.run(linkedinPack, { now: () => t0, capture: true });
    const empty = await cli(r, ['captures', '--delete'], new Date(t0.getTime() + 3600e3));
    expect(empty.out).toContain('deleted 1 capture folder(s)');
    expect(existsSync(rep.capture!.dir)).toBe(false);
    expect((await cli(r, ['captures'])).out).toBe('no captures\n');

    const again = await r.run(linkedinPack, { now: () => t0, capture: true });
    const listed = await cli(r, ['captures'], new Date(t0.getTime() + 90 * 60e3));
    expect(listed.code).toBe(0);
    expect(listed.out).toBe(`${again.capture!.dir}  age 1.5h  pages 3\n`);
    for (const p of Object.values(linkedin.PLANTED_PAGES)) expect(listed.out).not.toContain(p.pageText.slice(-40));
    const del = await cli(r, ['captures', '--delete']);
    expect(del.out).toBe(`deleted 1 capture folder(s):\n  ${again.capture!.dir}\n`);
    expect(readdirSync(capturesRoot(r.config.dataDir))).toEqual([]);
  });

  it('F15: listing captures also deletes those older than 48 hours, and says so', async () => {
    r = await rig();
    const t0 = new Date('2026-12-02T08:00:00Z');
    const old = await r.run(linkedinPack, { now: () => t0, capture: true });
    const fresh = await r.run(linkedinPack, { now: () => new Date(t0.getTime() + 47 * 3600e3), capture: true });
    const listed = await cli(r, ['captures'], new Date(t0.getTime() + 49 * 3600e3));
    expect(listed.code).toBe(0);
    expect(listed.out).toBe(`deleted 1 capture folder(s) older than 48 hours:\n  ${old.capture!.dir}\n${fresh.capture!.dir}  age 2.0h  pages 3\n`);
    expect(existsSync(old.capture!.dir)).toBe(false);
    expect(existsSync(fresh.capture!.dir)).toBe(true);
  });

  it('F15: a folder that could not be excluded from backups is recorded and warned about; the sweep still runs', async () => {
    r = await rig();
    const rep = await r.run(linkedinPack, { capture: true, backupExclude: () => ({ status: 'failed', detail: 'tmutil: exit 1' }) });
    expect(rep.capture).toMatchObject({ pages: 3, backup: 'failed', backupError: 'tmutil: exit 1' });
    expect(rep.rulings).toBe(7);
    expect(summary(rep)).toContain('WARNING: the captures folder could not be excluded from Time Machine (tmutil: exit 1)');
    const off = await r.run(linkedinPack, { capture: true, backupExclude: () => ({ status: 'not-macos' }) });
    expect(off.capture).toMatchObject({ pages: 3, backup: 'not-macos' });
    expect(off.capture!.backupError).toBeUndefined();
    expect(summary(off)).not.toContain('Time Machine');
  });

  it('F15: the real excluder runs tmutil with no shell, on macOS only', () => {
    const src = readFileSync(new URL('../src/captures.ts', import.meta.url), 'utf8');
    expect(src).toContain("execFileSync('/usr/bin/tmutil', ['addexclusion', dir]");
    expect(src).not.toMatch(/\bexecSync\(|shell:\s*true/);
    expect(src).toContain("if (process.platform !== 'darwin') return { status: 'not-macos' };");
  });
});
