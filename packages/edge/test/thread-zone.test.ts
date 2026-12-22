import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { linkedin, linkedinPack, type ChannelPack, type PageRead, type ThreadMessage } from '@bantuo/packs';
import { main, threadZoneStatusText } from '../src/cli.ts';
import { shownAt } from '../src/outcome.ts';
import { storeKey } from '../src/secrets.ts';
import { dayCandidates, itemKey, Store } from '../src/store.ts';
import { instantOf, knownZone, moveShown, setUnknownThreadZone, threadZoneStatus } from '../src/thread-zone.ts';
import { rig, type Rig, type Scenario } from './harness.ts';

// Founder decision of 12/19 (option b): a thread keeps the time zone of the reads that stored it, and a read in another
// zone first moves what is held to that zone. Every name, time and text here is made up. Each guard has a test that
// fails when the guard is taken out on purpose (the PR says which were checked that way).

const PT = 'America/Los_Angeles';
const TPE = 'Asia/Taipei';
const KEY = Buffer.alloc(32, 7);
/** The vitest config pins the zone to Pacific; a test that moves it puts it back. */
afterEach(() => { process.env.TZ = PT; });
const inZone = (z: string) => { process.env.TZ = z; };

describe('thread-zone: a shown day and time moved from one zone to another', () => {
  it('moves a 12-hour time across the date line, keeping its form', () => {
    expect(moveShown('d:2026-12-13', '9:41 AM', PT, TPE)).toEqual({ day: 'Dec 14, 2026', time: '1:41 AM' });
    expect(moveShown('d:2026-12-13', '11:30pm', PT, TPE)).toEqual({ day: 'Dec 14, 2026', time: '3:30pm' });
    expect(moveShown('d:2026-12-14', '1:41 AM', TPE, PT)).toEqual({ day: 'Dec 13, 2026', time: '9:41 AM' });
  });
  it('moves a 24-hour time, keeping its padding', () => {
    expect(moveShown('d:2026-12-13', '21:05', PT, TPE)).toEqual({ day: 'Dec 14, 2026', time: '13:05' });
    expect(moveShown('d:2026-12-13', '09:05', PT, TPE)).toEqual({ day: 'Dec 14, 2026', time: '01:05' });
  });
  it('a day it cannot tell, a time in another form, or an hour the old zone never showed: null', () => {
    expect(moveShown('none', '9:41 AM', PT, TPE)).toBeNull();
    expect(moveShown('raw:last week', '9:41 AM', PT, TPE)).toBeNull();
    expect(moveShown('d:2026-12-13', '9h41', PT, TPE)).toBeNull();
    expect(moveShown('d:2026-12-13', '13:41 PM', PT, TPE)).toBeNull();
    // Clocks went forward in Pacific at 2:00 on 2026-03-08: 2:30 was never shown.
    expect(instantOf({ y: 2026, mo: 3, d: 8, h: 2, mi: 30 }, PT)).toBeNull();
    expect(moveShown('d:2026-03-08', '2:30 AM', PT, TPE)).toBeNull();
  });
  it('a wall time shown twice (clocks going back) is the earlier, in a zone far ahead of UTC too', () => {
    expect(instantOf({ y: 2026, mo: 11, d: 1, h: 1, mi: 30 }, PT)).toBe(Date.UTC(2026, 10, 1, 8, 30));
    // Auckland goes from UTC+13 to UTC+12 at 3:00 on 2026-04-05: 2:30 is shown twice; the first at 13:30 UTC the day before.
    expect(instantOf({ y: 2026, mo: 4, d: 5, h: 2, mi: 30 }, 'Pacific/Auckland')).toBe(Date.UTC(2026, 3, 4, 13, 30));
    // Chatham (UTC+13:45 to +12:45 at 3:45 on 2026-04-05): 2:30 was shown.
    expect(instantOf({ y: 2026, mo: 4, d: 5, h: 2, mi: 30 }, 'Pacific/Chatham')).not.toBeNull();
  });
  it('knows a zone by its IANA name only', () => {
    expect(knownZone(TPE)).toBe(true);
    expect(knownZone('Not/AZone')).toBe(false);
    expect(knownZone('')).toBe(false);
  });
});

/** A thread read, as a pack gives it. */
const read = (messages: ThreadMessage[], startMissing: boolean) => ({ threadId: 't-1', participant: 'Ada Madeup', participantHref: 'https://www.linkedin.com/in/madeup-ada-z1/', messages, startMissing });
// Stored on 12/13, 10:00 Pacific. 12/12 4:44 PM PT is 12/13 8:44 AM in Taipei; 12/13 9:05 AM PT is 12/14 1:05 AM.
const AT_PT = new Date(Date.UTC(2026, 11, 13, 18, 0));
const IN_PT: ThreadMessage[] = [
  { speaker: 'other', day: 'YESTERDAY', time: '4:44 PM', text: 'Which sweep wrote the line for the eleventh?' },
  { speaker: 'self', day: 'TODAY', time: '9:05 AM', text: 'The morning one. I can send it.' },
];
// Read an hour later in Taipei (12/14 3:00 AM there): the same two, on Taipei's clock, and one new.
const AT_TPE = new Date(AT_PT.getTime() + 3600e3);
const IN_TPE: ThreadMessage[] = [
  { speaker: 'other', day: 'YESTERDAY', time: '8:44 AM', text: 'Which sweep wrote the line for the eleventh?' },
  { speaker: 'self', day: 'TODAY', time: '1:05 AM', text: 'The morning one. I can send it.' },
  { speaker: 'other', day: 'TODAY', time: '2:50 AM', text: 'Thanks, before Thursday please.' },
];

describe('dayCandidates (review of #12992)', () => {
  it('GUARD: steps by calendar day, so the day clocks go forward on is not skipped', () => {
    inZone(PT);
    // From 2027-03-13 23:30 PT: 2027-03-14 is 23 hours long.
    const from = new Date(2027, 2, 13, 23, 30).getTime();
    const got = dayCandidates('TODAY', from, new Date(2027, 2, 17, 12).getTime());
    expect(got).toEqual(['d:2027-03-13', 'd:2027-03-14', 'd:2027-03-15', 'd:2027-03-16', 'd:2027-03-17', 'd:2027-03-18']);
  });
});

describe('Store.mergeThread: a read in another zone than the thread\'s', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });
  const fileStore = () => { dir = mkdtempSync(join(tmpdir(), 'bantuo-zone-')); return join(dir, 'store.sqlite'); };

  it('GUARD: a partial read joins what is held after it is moved: one message added, no gap mark, nothing stored twice', () => {
    const s = new Store(':memory:', KEY);
    try {
      inZone(PT);
      expect(s.mergeThread('k', read(IN_PT, false), AT_PT, PT)).toEqual({ added: 2, total: 2 });
      inZone(TPE);
      expect(s.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE)).toEqual({ added: 1, total: 3, zoneMoved: { moved: 2, kept: 0 } });
      const th = s.getThread('k')!;
      expect(th.messages.map((m) => [m.ord, m.gapBefore, m.day, m.time])).toEqual([
        [0, false, 'Dec 13, 2026', '8:44 AM'], [1, false, 'Dec 14, 2026', '1:05 AM'], [2, false, 'TODAY', '2:50 AM'],
      ]);
      expect(th.startMissing).toBe(false);
      // A second read in the same zone moves nothing.
      expect(s.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE)).toEqual({ added: 0, total: 3 });
    } finally { s.close(); }
  });

  it('GUARD (review of #13004, S3): a message\'s own typed links are kept with it, and follow it when it is moved', () => {
    const s = new Store(':memory:', KEY);
    try {
      inZone(PT);
      const withLink = (ms: ThreadMessage[]) => ms.map((m, i) => (i === 1 ? { ...m, links: ['https://example.org/join?c=z1'] } : m));
      s.mergeThread('k', read(withLink(IN_PT), false), AT_PT, PT);
      expect(s.getThread('k')!.messages[1]!.links).toEqual(['https://example.org/join?c=z1']);
      inZone(TPE);
      s.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE);
      const th = s.getThread('k')!;
      expect(th.messages.map((m) => m.links ?? null)).toEqual([null, ['https://example.org/join?c=z1'], null]);
    } finally { s.close(); }
  });

  it('GUARD: a whole read in the new zone continues what is held instead of replacing it (no re-summary of the old)', () => {
    const s = new Store(':memory:', KEY);
    try {
      inZone(PT);
      s.mergeThread('k', read(IN_PT, false), AT_PT, PT);
      s.setThreadSummary('k', 'a summary', AT_PT);
      inZone(TPE);
      expect(s.mergeThread('k', read(IN_TPE, false), AT_TPE, TPE)).toEqual({ added: 1, total: 3, zoneMoved: { moved: 2, kept: 0 } });
      expect(s.getThread('k')!.messages.map((m) => m.ord)).toEqual([0, 1, 2]);
    } finally { s.close(); }
  });

  it('GUARD: a moved message\'s shown time still says when it was sent; the screen\'s hit on it follows it', () => {
    const s = new Store(':memory:', KEY);
    try {
      inZone(PT);
      s.mergeThread('k', read(IN_PT, false), AT_PT, PT);
      const before = s.getThread('k')!.messages[0]!;
      s.addThreadScreenHits('k', [before.hash]);
      inZone(TPE);
      s.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE);
      const m = s.getThread('k')!.messages[0]!;
      expect(m.hash).not.toBe(before.hash);
      expect(shownAt(m, AT_TPE, { hash: m.hash, hashAt: (x, at) => s.threadMessageHash(x, at) })).toBe(Date.UTC(2026, 11, 13, 0, 44));
      expect(s.threadScreenHits('k').has(m.hash)).toBe(true);
    } finally { s.close(); }
  });

  it('a message with no day header is kept as it was and counted; the others are moved', () => {
    const s = new Store(':memory:', KEY);
    try {
      inZone(PT);
      const noDay: ThreadMessage = { speaker: 'other', time: '7:07 AM', text: 'No header above this one.' };
      s.mergeThread('k', read([noDay, ...IN_PT], false), AT_PT, PT);
      inZone(TPE);
      expect(s.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE)).toMatchObject({ added: 1, zoneMoved: { moved: 2, kept: 1 } });
      expect(s.getThread('k')!.messages[0]).toMatchObject({ time: '7:07 AM', gapBefore: false });
    } finally { s.close(); }
  });

  it('a thread stored before the zone was kept is not moved until its zone is set; `set-unknown` sets only those', () => {
    const file = fileStore();
    inZone(PT);
    const s1 = new Store(file, KEY);
    s1.mergeThread('k', read(IN_PT, false), AT_PT, PT);
    s1.mergeThread('j', { ...read(IN_PT, false), threadId: 't-2' }, AT_PT, PT);
    s1.close();
    const db = new DatabaseSync(file);
    db.prepare(`update thread set zone = null where item_key = 'k'`).run();
    db.close();
    expect(threadZoneStatus(file)).toEqual([{ zone: null, threads: 1 }, { zone: PT, threads: 1 }]);
    expect(setUnknownThreadZone(file, PT)).toBe(1);
    expect(setUnknownThreadZone(file, PT)).toBe(0);
    expect(() => setUnknownThreadZone(file, 'Not/AZone')).toThrow(/not a known time zone/);
    expect(threadZoneStatus(file)).toEqual([{ zone: PT, threads: 2 }]);
    inZone(TPE);
    const s2 = new Store(file, KEY);
    try {
      expect(s2.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE)).toMatchObject({ added: 1, zoneMoved: { moved: 2 } });
    } finally { s2.close(); }
    expect(threadZoneStatus(file)).toEqual([{ zone: PT, threads: 1 }, { zone: TPE, threads: 1 }]);
  });

  it('GUARD (review of #12992): what names a moved message by its hash follows it: the outcome watch\'s anchor and the ruling\'s `draftFor`', () => {
    const s = new Store(':memory:', KEY);
    try {
      inZone(PT);
      const key = itemKey('linkedin', 'thread-z1');
      s.upsert('linkedin', 'ab'.repeat(32), {
        kind: 'dm', externalRef: 'thread-z1', body: 'Ada Madeup\n\nMade-up preview', party: { name: 'Ada Madeup' }, deepLink: 'https://www.linkedin.com/messaging/', personWritten: true,
      } as never, () => ({ triggerHits: [], firstOfKind: false, personWritten: true }), AT_PT);
      s.mergeThread(key, read(IN_PT, false), AT_PT, PT);
      const last = s.getThread(key)!.messages[1]!;
      s.setRuling(key, { ruling: { contentHash: s.get(key)!.contentHash, decisionType: 'dm.reply' } as never, claudeCodeVersion: null, draftFor: { hash: last.hash, time: last.time } });
      s.addWatch({
        rulingId: '11'.repeat(32), itemKey: key, itemId: '00000000-0000-4000-8000-000000000001', kind: 'dm', manifestHash: 'ab'.repeat(32), contentHash: 'aa'.repeat(32), sweepId: 'earlier',
        postedAt: AT_PT.toISOString(), dueAt: null, firstSeen: AT_PT.toISOString(), partyRef: null, layout: null, textKeyed: false,
      }, { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: last.hash });
      inZone(TPE);
      s.mergeThread(key, read(IN_TPE.slice(0, 2), true), AT_TPE, TPE);
      const moved = s.getThread(key)!.messages[1]!;
      expect(moved.hash).not.toBe(last.hash);
      expect(s.snapshot('11'.repeat(32))!.anchorMessage).toBe(moved.hash);
      expect(s.get(key)!.ruling!.draftFor).toEqual({ hash: moved.hash, time: '1:05 AM' });
    } finally { s.close(); }
  });

  it('GUARD (review of #12992): a thread with no zone keeps none after a partial read that does not join (its old messages are on a clock not known); a whole read gives it the zone', () => {
    const file = fileStore();
    inZone(PT);
    const s1 = new Store(file, KEY);
    s1.mergeThread('k', read(IN_PT, false), AT_PT, PT);
    s1.close();
    const db = new DatabaseSync(file);
    db.prepare('update thread set zone = null').run();
    db.close();
    inZone(TPE);
    const s2 = new Store(file, KEY);
    try {
      const got = s2.mergeThread('k', read(IN_TPE, true), AT_TPE, TPE);
      expect(got.zoneMoved).toBeUndefined();
      expect(got.added).toBe(3);
    } finally { s2.close(); }
    expect(threadZoneStatus(file)).toEqual([{ zone: null, threads: 1 }]);
    const s3 = new Store(file, KEY);
    try { s3.mergeThread('k', read(IN_TPE, false), AT_TPE, TPE); } finally { s3.close(); }
    expect(threadZoneStatus(file)).toEqual([{ zone: TPE, threads: 1 }]);
  });

  it('the status text says counts and zone names only', () => {
    expect(threadZoneStatusText(null, TPE)).toBe(`thread zones: no thread held. This machine is on ${TPE}.\n`);
    const t = threadZoneStatusText([{ zone: null, threads: 1 }, { zone: PT, threads: 2 }, { zone: TPE, threads: 3 }], TPE);
    expect(t).toContain('1 thread(s) stored before the zone was kept');
    expect(t).toContain(`2 thread(s) in ${PT}: moved to this zone on their next read`);
    expect(t).toContain(`3 thread(s) in ${TPE}\n`);
  });
});

// ── End to end, with the fake claude ────────────────────────────────────────────────

const L = linkedin;
type Pane = Parameters<typeof L.plantedThreadSearch>[0];
type Row = { name: string; date: string; preview: string; unread?: boolean };
function listRead(rows: Row[]): PageRead {
  const text = L.framed('', L.URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${L.PLANTED_FOOTER}`);
  let n = 1;
  const links = [L.node(0, 'main', n++), L.node(1, 'heading', n++, 'Messaging'), L.node(1, 'list', n++), ...rows.flatMap((x) => [
    L.node(2, 'listitem', n++), L.node(3, 'button', n++), L.node(4, 'generic', n++, x.name), L.node(4, 'generic', n++, x.date), L.node(4, 'generic', n++, L.cut(x.preview)),
    ...(x.unread ? [L.node(4, 'generic', n++, 'Unread messages')] : []),
  ])].join('\n');
  return { pageText: text, links, navigateResult: `Navigated to ${L.URLS.messaging}` };
}
const MSG: ChannelPack = { ...linkedinPack, startPages: () => [L.START_PAGES[2]!] };
const rowOf = (p: Pane): Row => { const last = p.messages[p.messages.length - 1]!; return { name: p.participant, date: last.time, preview: last.text, unread: true }; };
const pagesOf = (p: Pane): NonNullable<Scenario['pages']> => ({ [L.URLS.messaging]: listRead([rowOf(p)]), [L.URLS.threadSearch(p.participant)]: L.plantedThreadSearch(p) });
const paneOf = (ms: ThreadMessage[], card: boolean): Pane => ({
  participant: 'Ada Madeup', slug: 'madeup-ada-z1', headline: 'Works at Example 1', threadId: '2-dGhyZWFkLXox',
  messages: ms.map((m) => ({ from: m.speaker, day: m.day!, time: m.time, text: m.text })), ...(card ? {} : { card: false }),
});
const ADA_URL = L.URLS.threadSearch('Ada Madeup');
const readersOf = (rig: Rig, url: string) => rig.log().filter((e) => e.kind === 'reader' && e.prompt!.includes(`exactly this url: ${url}`));

describe('sweep: thread reads across a zone change', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });

  it('GUARD: a partial read after the machine moved zone adds only the new message, reports the move, and marks no gap', async () => {
    inZone(PT);
    // The first read ends on the other person's message (a reply owed), as the list row says.
    r = await rig({ scenario: { pages: pagesOf(paneOf(IN_PT.slice(0, 1), true)) }, config: { reads: { maxPages: 3, maxThreads: 4 } } });
    const first = await r.run(MSG, { now: () => AT_PT });
    expect(first.threadsRead).toBe(1);
    inZone(TPE);
    r.scenario = { ...r.scenario, pages: pagesOf(paneOf(IN_TPE, false)) };
    const second = await r.run(MSG, { now: () => AT_TPE });
    expect(second.threadsRead).toBe(1);
    expect(second.threadMessagesAdded).toBe(2);
    expect(second.threadZoneMoves).toEqual({ threads: 1, moved: 1, kept: 0 });
    const store = new Store(join(r.config.dataDir, 'store.sqlite'), await storeKey(r.secrets));
    try {
      const key = store.rawRows().map((x) => String(x['key']))[0]!;
      expect(store.getThread(key)!.messages.map((m) => m.gapBefore)).toEqual([false, false, false]);
    } finally { store.close(); }
  });

  it('GUARD: a thread read during which the machine changed zone stores nothing (`thread_day_changed`)', async () => {
    inZone(PT);
    r = await rig({ scenario: { pages: pagesOf(paneOf(IN_PT.slice(0, 1), true)) }, config: { reads: { maxPages: 3, maxThreads: 4 } } });
    const rr = r;
    // The zone moves once the thread's reader has started: the read began on one clock and is parsed on another.
    const rep = await r.run(MSG, { now: () => { if (readersOf(rr, ADA_URL).length >= 1) inZone(TPE); return AT_PT; } });
    expect(readersOf(r, ADA_URL)).toHaveLength(1);
    expect(rep.threadRefused).toEqual({ thread_day_changed: 1 });
    expect(rep.threadsRead).toBe(0);
  });

  it('`thread-zone status` and `thread-zone set-unknown <zone>` from the command line; a zone it does not know, or none, is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bantuo-zone-cli-'));
    try {
      const file = join(dir, 'data', 'store.sqlite');
      inZone(PT);
      const s = new Store(file, KEY);
      s.mergeThread('k', read(IN_PT, false), AT_PT, PT);
      s.close();
      const db = new DatabaseSync(file);
      db.prepare('update thread set zone = null').run();
      db.close();
      const cfg = join(dir, 'edge-config.json');
      writeFileSync(cfg, JSON.stringify({ planeUrl: 'https://ledger.example', dataDir: join(dir, 'data'), pacing: { command: ['a'], threadCommand: ['b'] }, checkpointStopFile: join(dir, 'stop'), checkpointReportCommand: ['c'], budget: { maxModelCalls: 1 } }));
      const out: string[] = [];
      const io = { out: (x: string) => { out.push(x); }, err: (x: string) => { out.push(x); }, secrets: () => { throw new Error('no secret is needed'); } };
      expect(await main(['thread-zone', 'set-unknown', 'Not/AZone', '--config', cfg], io)).toBe(64);
      expect(await main(['thread-zone', 'set-unknown', '--config', cfg], io)).toBe(64);
      expect(threadZoneStatus(file)).toEqual([{ zone: null, threads: 1 }]);
      out.length = 0;
      expect(await main(['thread-zone', 'status', '--config', cfg], io)).toBe(0);
      expect(out.join('')).toContain('1 thread(s) stored before the zone was kept');
      out.length = 0;
      expect(await main(['thread-zone', 'set-unknown', PT, '--config', cfg], io)).toBe(0);
      expect(out.join('')).toBe(`1 thread(s) with no zone set to ${PT}. A read in another zone now moves their messages to it.\n`);
      expect(threadZoneStatus(file)).toEqual([{ zone: PT, threads: 1 }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
