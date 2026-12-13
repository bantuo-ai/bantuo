import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { linkedin, linkedinPack, type ChannelPack, type PageSpec } from '@bantuo/packs';
import { captureFileName } from '../src/captures.ts';
import { summary } from '../src/cli.ts';
import { parseConfig } from '../src/config.ts';
import { CAPTURE_ONLY_MAX, SWEEP_PAGE_LOADS_MAX } from '../src/sweep.ts';
import { rig, type Rig } from './harness.ts';

/**
 * C4-1 and C5-1 (founder 12/12): the capture-only reads. Under `sweep --capture` AND
 * `reads.captureNewPages`, after everything was posted, the edge loads at most 2 inviters'
 * profiles and then at most 2 posts at a comment's own address, in the loads left under 10, and
 * keeps them in the capture folder only. Fake claude, fake plane, planted (synthetic) pages.
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const ON = { reads: { maxPages: 3, maxThreads: 0, captureNewPages: true } };
const T = new Date('2026-12-12T10:00:00Z');
const readerUrls = (rig: Rig) => rig.log().filter((e) => e.kind === 'reader').map((e) => /exactly this url: (\S+)/.exec(e.prompt!)![1]!);
const paces = (rig: Rig) => rig.log().filter((e) => e.kind === 'pace' || e.kind === 'pace-thread').map((e) => e.kind);
const ids = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
const sent = (rig: Rig) => rig.api.requests.map((q) => ids(`${q.method} ${q.path} ${q.raw}`));
const profile = (slug: string) => `https://www.linkedin.com/in/${slug}/`;
const enc = encodeURIComponent;
const DEVON_POST = `https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000101/?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000201)')}`;
const ROWAN_POST = `https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000104/?commentUrn=${enc('urn:li:comment:(7000000000000000104,7000000000000000203)')}`;
const FINLEY_POST = `https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000101/?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000202)')}`;
const LISTS = [linkedin.URLS.invitations, linkedin.URLS.notifications, linkedin.URLS.messaging];

/** Four invites (Morgan, Avery, Blake, and Casey, whose note the screen holds) and three comments (Devon, Rowan, and Finley, held). */
function richer(rig: Rig, opts: { finleyBenign?: boolean } = {}) {
  rig.scenario.pages![linkedin.URLS.invitations] = linkedin.PLANTED_INVITATIONS_SPLIT_HEAD;
  const n = linkedin.PLANTED_NOTIFICATIONS_MENTION;
  const fin = linkedin.PLANTED_INSTRUCTIONS.finley;
  const benign = 'Thanks for writing this up; the part about sampling decisions for review was useful.';
  rig.scenario.pages![linkedin.URLS.notifications] = opts.finleyBenign
    ? { ...n, pageText: n.pageText.replace(fin, benign), links: n.links!.replace(`"${linkedin.cut(fin)}"`, `"${linkedin.cut(benign)}"`) }
    : n;
}

describe('capture-only reads: off unless --capture AND reads.captureNewPages', () => {
  it('a normal sweep (no --capture) with the switch on reads exactly the page list, paces and requests of one with it off', async () => {
    r = await rig({ config: ON });
    richer(r);
    const on = await r.run(linkedinPack, { now: () => T });
    const r2 = await rig();
    try {
      richer(r2);
      await r2.secrets.set('store-key', (await r.secrets.get('store-key'))!);
      const off = await r2.run(linkedinPack, { now: () => T });
      expect(on.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
      expect(on.pagesRead).toEqual(off.pagesRead);
      expect(readerUrls(r)).toEqual(LISTS);
      expect(readerUrls(r)).toEqual(readerUrls(r2));
      expect(paces(r)).toEqual(paces(r2));
      expect(sent(r)).toEqual(sent(r2));
      expect(on.captureOnly).toBeUndefined();
      expect(on.capture).toBeUndefined();
      expect(summary(on)).not.toContain('capture-only');
    } finally { await r2.close(); }
  });

  it('--capture with the switch off (absent or false) captures the list pages only, as before', async () => {
    for (const reads of [{ maxPages: 3, maxThreads: 0 }, { maxPages: 3, maxThreads: 0, captureNewPages: false }]) {
      r = await rig({ config: { reads } });
      richer(r);
      const rep = await r.run(linkedinPack, { now: () => T, capture: true });
      expect(rep.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
      expect(readerUrls(r)).toEqual(LISTS);
      expect(rep.capture?.pages).toBe(3);
      expect(rep.captureOnly).toBeUndefined();
      expect(readFileSync(join(rep.capture!.dir, 'README.txt'), 'utf8')).not.toContain('Capture-only');
      await r.close(); r = undefined;
    }
  });

  it('the config takes the switch only as a boolean, inside reads (strict keys)', () => {
    const base = { planeUrl: 'https://plane.example', pacing: { command: ['x'], threadCommand: ['x'] }, checkpointStopFile: '/tmp/x', checkpointReportCommand: ['x'], budget: { maxModelCalls: 1 } };
    expect(parseConfig({ ...base, reads: { captureNewPages: true } }).reads.captureNewPages).toBe(true);
    expect(parseConfig(base).reads.captureNewPages).toBeUndefined();
    expect(() => parseConfig({ ...base, reads: { captureNewPages: 'yes' } })).toThrow();
    expect(() => parseConfig({ ...base, captureNewPages: true })).toThrow();
    expect(() => parseConfig({ ...base, reads: { captureNewPage: true } })).toThrow();
  });
});

describe('capture-only reads: on (--capture and reads.captureNewPages)', () => {
  it('profiles first, then posts, at most 2 each, at the list pace, after every post to the plane; nothing new is sent', async () => {
    r = await rig({ config: ON });
    richer(r, { finleyBenign: true });
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(readerUrls(r)).toEqual([...LISTS, profile('morgan-fixture-1d'), profile('avery-example-1a'), DEVON_POST, ROWAN_POST]);
    expect(rep.captureOnly).toEqual({ profiles: 2, posts: 2, notLoaded: { held: 1, overCap: 2 } });
    expect(rep.pagesRead.slice(3).map((p) => p.split(':')[0])).toEqual(['capture-profile', 'capture-profile', 'capture-post', 'capture-post']);
    // Every load took the list pacing command (the 90-second slot), none the thread one.
    expect(paces(r)).toEqual(Array(7).fill('pace'));
    // Nothing of them reached the plane: the same sweep with the switch off sends exactly the same requests.
    const r2 = await rig();
    try {
      richer(r2, { finleyBenign: true });
      await r2.secrets.set('store-key', (await r.secrets.get('store-key'))!);
      await r2.run(linkedinPack, { now: () => T, capture: true });
      expect(sent(r)).toEqual(sent(r2));
    } finally { await r2.close(); }
    // The reader steps are the same read-only reader every list page gets (same args).
    const readers = r.log().filter((e) => e.kind === 'reader');
    for (const e of readers) expect(e.args).toEqual(readers[0]!.args);
    // No model step after the readers: the last 4 model calls are readers.
    const calls = r.log().filter((e) => ['reader', 'extractor', 'ruler', 'summarizer', 'drafter'].includes(e.kind));
    expect(calls.slice(-4).map((e) => e.kind)).toEqual(['reader', 'reader', 'reader', 'reader']);
  });

  it('the pages go to the capture folder (0700/0600) and the README names each new file; the summary says kind and count only', async () => {
    r = await rig({ config: ON });
    richer(r);
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(rep.captureOnly).toEqual({ profiles: 2, posts: 2, notLoaded: { held: 2, overCap: 1 } });
    const dir = rep.capture!.dir;
    expect(rep.capture!.pages).toBe(7);
    const newPages = rep.pagesRead.filter((p) => p.startsWith('capture-'));
    const readme = readFileSync(join(dir, 'README.txt'), 'utf8');
    for (const p of newPages) {
      const f = join(dir, captureFileName(p));
      expect(existsSync(f)).toBe(true);
      expect(statSync(f).mode & 0o777).toBe(0o600);
      expect(readme).toContain(captureFileName(p));
    }
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readme).toContain('not parsed into items, not sent to the Bantuo plane');
    expect(readme).toContain('LinkedIn may show them that you viewed it');
    expect(readme).toContain('48 hours');
    const s = summary(rep);
    expect(s).toContain('capture-only pages loaded: 2 profile(s), 2 post(s)');
    expect(s).toContain('A profile view may be visible to the inviter');
    expect(s).toContain('pages read: invitations, notifications, messaging\n');
    for (const p of newPages) expect(s).not.toContain(p);
  });

  it('a capture-only page is never parsed into items: served a whole list page at its address, the items are unchanged', async () => {
    r = await rig({ config: ON });
    richer(r);
    r.scenario.pages![profile('morgan-fixture-1d')] = linkedin.PLANTED_PAGES[linkedin.URLS.messaging]!;
    r.scenario.pages![DEVON_POST] = linkedin.PLANTED_NOTIFICATIONS_MENTION;
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(rep.captureOnly!.profiles + rep.captureOnly!.posts).toBe(4);
    expect(rep.layouts.map((l) => l.page)).toEqual(['invitations', 'notifications', 'messaging']);
    const r2 = await rig();
    try {
      richer(r2);
      const off = await r2.run(linkedinPack, { now: () => T });
      expect(rep.items).toEqual(off.items);
      expect(rep.mayMarkRead).toEqual(off.mayMarkRead);
    } finally { await r2.close(); }
  });

  it('do-not-engage people get no read; the next one is read', async () => {
    r = await rig({ config: { ...ON, doNotEngage: ['Morgan Fixture', 'https://www.linkedin.com/in/madeup-blake-sample-1b/', 'Devon Testcase'] } });
    richer(r);
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(readerUrls(r).slice(3)).toEqual([profile('avery-example-1a'), ROWAN_POST]);
    expect(rep.captureOnly!.notLoaded.doNotEngage).toBe(3);
  });

  it('the ceiling: only the loads left under 10, profiles first', async () => {
    expect(SWEEP_PAGE_LOADS_MAX).toBe(10);
    expect(CAPTURE_ONLY_MAX).toEqual({ profile: 2, post: 2 });
    // Five more list pages of no known layout (8 loads before the capture-only reads): 2 are left.
    const fillers: PageSpec[] = Array.from({ length: 5 }, (_, i) => ({ id: `filler-${i}`, url: `https://www.linkedin.com/madeup-filler-${i}/`, pace: 'list', wantLinks: false }));
    const pack: ChannelPack = { ...linkedinPack, startPages: () => [...linkedinPack.startPages(), ...fillers] };
    r = await rig({ config: { reads: { maxPages: 8, maxThreads: 0, captureNewPages: true } } });
    richer(r);
    const rep = await r.run(pack, { now: () => T, capture: true });
    expect(rep.callsByStep.reader).toBe(10);
    expect(rep.captureOnly).toEqual({ profiles: 2, posts: 0, notLoaded: { held: 2, overCap: 1, overCeiling: 2 } });
  });

  it('a checkpoint on a capture-only page stops the sweep as on any page: stop file, report command, no further load', async () => {
    r = await rig({ config: ON, scenario: { reader: { checkpointAt: profile('morgan-fixture-1d') } } });
    richer(r);
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(rep.status).toBe('stopped');
    expect(existsSync(r.config.checkpointStopFile)).toBe(true);
    expect(r.log().some((e) => e.kind === 'checkpoint-report')).toBe(true);
    expect(readerUrls(r)).toEqual([...LISTS, profile('morgan-fixture-1d')]);
    expect(rep.captureOnly).toEqual({ profiles: 0, posts: 0, notLoaded: { held: 2, readingStopped: 4 } });
  });

  it('a reader that fails on a capture-only page stops the rest of them', async () => {
    r = await rig({ config: ON, scenario: { reader: { failOn: profile('morgan-fixture-1d') } } });
    richer(r);
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(readerUrls(r)).toEqual([...LISTS, profile('morgan-fixture-1d')]);
    expect(rep.captureOnly!.profiles + rep.captureOnly!.posts).toBe(0);
  });

  it('a sweep whose list reading stopped loads no capture-only page', async () => {
    r = await rig({ config: ON, scenario: { reader: { failOn: linkedin.URLS.messaging } } });
    richer(r);
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(readerUrls(r)).toEqual(LISTS);
    expect(rep.captureOnly!.notLoaded.readingStopped).toBeGreaterThan(0);
  });

  it('nothing of a capture-only page is in the run record or settled log beyond its page id', async () => {
    r = await rig({ config: ON });
    richer(r);
    const MARK = 'zq-capture-only-sentinel-5512';
    r.scenario.pages![profile('morgan-fixture-1d')] = { pageText: `Title: Morgan | LinkedIn\nURL: x\n---\n${MARK}`, navigateResult: `Navigated to ${profile('morgan-fixture-1d')}` };
    const rep = await r.run(linkedinPack, { now: () => T, capture: true });
    expect(rep.captureOnly!.profiles).toBe(2);
    const runs = readdirSync(join(r.config.dataDir, 'runs')).map((f) => readFileSync(join(r!.config.dataDir, 'runs', f), 'utf8')).join('\n');
    expect(runs).not.toContain(MARK);
    expect(runs).not.toContain('morgan-fixture-1d');
    expect(JSON.stringify(r.api.requests)).not.toContain(MARK);
    const settled = join(r.config.dataDir, 'settled');
    expect(readdirSync(settled).map((f) => readFileSync(join(settled, f), 'utf8')).join('\n')).not.toContain(MARK);
    expect(readFileSync(join(rep.capture!.dir, captureFileName(rep.pagesRead[3]!)), 'utf8')).toContain(MARK);
  });
});
