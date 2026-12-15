import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { linkedin, linkedinPack, type ChannelPack, type PageRead } from '@bantuo/packs';
import { main } from '../src/cli.ts';
import { CORPUS_KEEP_MAX_DAYS, corpusRoot, deleteExpiredCorpora, listCorpora, parseKeepUntil } from '../src/captures.ts';
import { captureThreads, captureThreadsSummary, CORPUS_MAX_CAP, CORPUS_MAX_CAP_NAMES, namesFromFile, replayCorpus, replayExit, replayTable, type CaptureThreadsReport } from '../src/corpus.ts';
import { acquireSweepLock, LOCK_FILE } from '../src/lock.ts';
import { rig, type Rig, type Scenario } from './harness.ts';

// 12/13 (founder): `capture-threads` keeps a batch of PAST conversations on this machine until a
// chosen date, and `replay-threads` runs the current reader over them. Every page here is
// synthetic; every name, text, slug, headline and thread id is made up (`madeup-`, `.example`).
// Each guard has a test that fails when the guard is broken on purpose (the PR body lists them).

const L = linkedin;
type Pane = Parameters<typeof L.plantedThreadSearch>[0];
const MESSAGING_ONLY: ChannelPack = { ...linkedinPack, startPages: () => [L.START_PAGES[2]!] };

type Row = { name: string; date: string; preview: string; unread?: boolean };
/** A messaging list in the live shape (rows with no link); an unread row carries the structure's marker and a count line. */
function listRead(rows: Row[]): PageRead {
  const text = L.framed('', L.URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${L.PLANTED_FOOTER}`);
  let n = 1;
  const links = [L.node(0, 'main', n++), L.node(1, 'heading', n++, 'Messaging'), L.node(1, 'list', n++), ...rows.flatMap((x) => [
    L.node(2, 'listitem', n++), L.node(3, 'button', n++), L.node(4, 'generic', n++, x.name), L.node(4, 'generic', n++, x.date), L.node(4, 'generic', n++, L.cut(x.preview)),
    ...(x.unread ? [L.node(4, 'generic', n++, 'Unread messages')] : []),
  ])].join('\n');
  return { pageText: text, links, navigateResult: `Navigated to ${L.URLS.messaging}` };
}
const pane = (name: string, n: number, messages: Pane['messages'], more: Partial<Pane> = {}): Pane => ({
  participant: name, slug: `madeup-${name.toLowerCase().replace(/[^a-z]+/g, '-')}-c${n}`, headline: `Madeup role ${n} at Contoso Example`, threadId: `2-bWFkZXVwLWNvcnB1cy${n}`, messages, ...more,
});
/** The row a pane shows on the list: its newest message as the preview, read unless said. */
const rowOf = (p: Pane, unread = false): Row => {
  const last = p.messages[p.messages.length - 1]!;
  return { name: p.participant, date: last.time, preview: `${last.from === 'self' ? 'You: ' : ''}${last.text.split('\n')[0]!}`, unread };
};
const pagesOf = (panes: Pane[], rows: Row[]): NonNullable<Scenario['pages']> => ({
  [L.URLS.messaging]: listRead(rows),
  ...Object.fromEntries(panes.map((p) => [L.URLS.threadSearch(p.participant), L.plantedThreadSearch(p)])),
});

const ADA = pane('Ada Madeup', 1, [
  { from: 'other', day: 'NOV 30', time: '4:44 PM', text: 'Which of your sweeps wrote the ledger line for the eleventh?' },
  { from: 'self', day: 'NOV 30', time: '6:06 PM', text: 'The morning one. I can send the exact line.' },
  { from: 'other', day: 'DEC 1', time: '3:33 AM', text: 'Please do, before our review on Thursday at the depot.' },
]);
const BEN = pane('Ben Invented', 2, [{ from: 'other', day: 'TODAY', time: '2:22 AM', text: 'Got it, thank you. Is the second half still open to change?' }]);
const CAM = pane('Cam Fictional', 3, [
  { from: 'other', day: 'NOV 20', time: '1:11 PM', text: 'Could we move the walkthrough to next week please?' },
  { from: 'self', day: 'NOV 20', time: '2:12 PM', text: 'Yes, Tuesday works for the walkthrough.' },
]);
const DEE = pane('Dee Fabricado', 4, [{ from: 'other', day: 'NOV 18', time: '9:09 AM', text: 'Sending the quarterly numbers for the lighthouse project.' }]);
const EVE = pane('Eve Placeholder', 5, [
  { from: 'self', day: 'NOV 10', time: '8:08 AM', text: 'Thanks for the intro to the harbor team.' },
  { from: 'other', day: 'NOV 11', time: '7:07 PM', text: 'Glad to help. They liked the orchard pilot a lot.' },
]);
/** A real group conversation: a third speaker. The pane parser refuses it by design (`thread_group`). */
const GIL = pane('Gil Sampleton', 6, [
  { from: 'other', day: 'NOV 5', time: '5:05 PM', text: 'Adding a colleague to this thread about the granary audit.' },
  { from: { name: 'Hal Thirdparty', slug: 'madeup-hal-thirdparty-c7' }, day: 'NOV 5', time: '5:15 PM', text: 'Hello both, happy to join the granary audit.' },
  { from: 'other', day: 'NOV 6', time: '6:16 AM', text: 'Great, the granary audit notes are attached below.' },
]);

/** The list: Ada read, Ben UNREAD, Cam read with your own message last, Dee read and on the do-not-engage list, Eve read. */
const LIST: Row[] = [rowOf(ADA), rowOf(BEN, true), rowOf(CAM), rowOf(DEE), rowOf(EVE)];
const SCENARIO: Scenario = { pages: pagesOf([ADA, BEN, CAM, DEE, EVE], LIST) };
const DNE = { doNotEngage: ['Dee Fabricado'] };

const NOW = new Date(2026, 11, 13, 10, 0, 0);
const day = (offsetDays: number) => { const d = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + offsetDays); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const KEEP = day(10);

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const capture = (rig: Rig, o: { keepUntil?: string; max?: number; offset?: number; attended?: boolean; now?: Date } = {}): Promise<CaptureThreadsReport> => {
  writeFileSync(join(rig.dir, 'scenario.json'), JSON.stringify(rig.scenario));
  return captureThreads({
    config: rig.config, pack: MESSAGING_ONLY, keepUntil: 'keepUntil' in o ? o.keepUntil : KEEP, max: o.max, offset: o.offset,
    attended: o.attended ?? true, now: () => o.now ?? NOW, backupExclude: (d) => { rig.excluded.push(d); return { status: 'excluded' }; },
  });
};
const cli = async (rig: Rig, argv0: string[], o: { attended?: boolean; now?: Date } = {}) => {
  // `capture-threads` gets `--attended` unless the test says the run is unattended.
  const argv = argv0[0] === 'capture-threads' && o.attended !== false ? [...argv0, '--attended'] : argv0;
  const file = join(rig.dir, 'edge-config.json');
  writeFileSync(file, JSON.stringify(rig.config));
  writeFileSync(join(rig.dir, 'scenario.json'), JSON.stringify(rig.scenario));
  let out = '', err = '';
  const code = await main([...argv, '--config', file], {
    out: (s) => { out += s; }, err: (s) => { err += s; }, secrets: () => rig.secrets, backupExclude: () => ({ status: 'excluded' }),
    now: () => o.now ?? NOW,
  });
  return { code, out, err };
};
const readers = (rig: Rig) => rig.log().filter((e) => e.kind === 'reader');
const threadUrls = (rig: Rig) => readers(rig).map((e) => /exactly this url: (\S+)/.exec(e.prompt!)![1]!).filter((u) => u.includes('searchTerm='));
const corpusFiles = (dir: string) => readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort();
const savedSenders = (dir: string) => corpusFiles(dir).map((f) => (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { target: { sender: string } }).target.sender);

/** Every file under a folder, by path relative to it, with its bytes' hash (lock files left out: they come and go). */
function snapshot(root: string, skip: (rel: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(root, p);
      if (skip(rel)) continue;
      if (statSync(p).isDirectory()) walk(p);
      else out[rel] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

describe('capture-threads: which rows are opened', () => {
  it('opens only rows the list shows as READ, offered a thread page by the pack, and not on the do-not-engage list, in list order', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r);
    expect(rep.status).toBe('ok');
    // Ben's row is UNREAD: never opened (a "Seen" receipt). Cam's ends with your own message (12/13): opened as an outcome read is, in list order.
    expect(threadUrls(r)).toEqual([L.URLS.threadSearch(ADA.participant), L.URLS.threadSearch(CAM.participant), L.URLS.threadSearch(EVE.participant)]);
    expect(threadUrls(r)).not.toContain(L.URLS.threadSearch(BEN.participant));
    expect(rep).toMatchObject({ listRows: 5, conversations: 5, unreadRows: 1, opened: 3, saved: 3, selfLastOpened: 1, selfLastSaved: 1 });
    expect(rep.skipped).toEqual({ unread: 1, doNotEngage: 1 });
    expect(savedSenders(rep.dir!)).toEqual([ADA.participant, CAM.participant, EVE.participant]);
  });

  it('a "You:" row is saved with the outcome read\'s target (expect self, no binding), marked for replay; the summary counts it apart', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r);
    const cam = JSON.parse(readFileSync(join(rep.dir!, '002.json'), 'utf8')) as { target: Record<string, unknown>; outcomeUnbound?: boolean };
    expect(cam.target).toMatchObject({ sender: CAM.participant, expect: 'self', preview: rowOf(CAM).preview, selfProfile: L.PLANTED_SELF.slug });
    expect(cam.target['boundThreadId']).toBeUndefined();
    expect(cam.target['anchor']).toBeUndefined();
    expect(cam.outcomeUnbound).toBe(true);
    const ada = JSON.parse(readFileSync(join(rep.dir!, '001.json'), 'utf8')) as { target: Record<string, unknown>; outcomeUnbound?: boolean };
    expect(ada.target['expect']).toBeUndefined();
    expect(ada.outcomeUnbound).toBeUndefined();
    expect(captureThreadsSummary(rep)).toContain('you wrote last ("You: " rows, opened as an outcome read): opened 1, saved 1');
    // The same address and pacing a sweep's outcome read uses for the row: the list's own outcome-read offer.
    expect(r.log().filter((e) => e.kind.startsWith('pace')).map((e) => e.kind)).toEqual(['pace', 'pace', 'pace', 'pace']);
  });

  it('a "You:" row the list offers no outcome read for (a name another row shows) is not opened', async () => {
    const CAM2 = { ...CAM, slug: 'madeup-cam-two-c9', threadId: '2-bWFkZXVwLWNvcnB1cz9' };
    r = await rig({ scenario: { pages: pagesOf([ADA, CAM], [rowOf(ADA), rowOf(CAM), rowOf(CAM2)]) } });
    const rep = await capture(r);
    expect(threadUrls(r)).toEqual([L.URLS.threadSearch(ADA.participant)]);
    expect(rep).toMatchObject({ listRows: 3, selfLastOpened: 0, selfLastSaved: 0 });
  });

  it('a list with no unread row (the normal state right after a sweep) opens its rows as read', async () => {
    r = await rig({ scenario: { pages: pagesOf([ADA, EVE], [rowOf(ADA), rowOf(EVE)]) } });
    const rep = await capture(r);
    expect(rep.status).not.toBe('refused');
    expect(threadUrls(r)).toEqual([L.URLS.threadSearch(ADA.participant), L.URLS.threadSearch(EVE.participant)]);
    expect(rep).toMatchObject({ unreadRows: 0, opened: 2, saved: 2 });
  });

  it('--offset skips the first eligible rows and --max caps the rest, in list order', async () => {
    const FAY = pane('Fay Notreal', 8, [{ from: 'other', day: 'NOV 2', time: '2:02 PM', text: 'The windmill survey is done, results inside.' }]);
    r = await rig({ scenario: { pages: pagesOf([ADA, BEN, EVE, FAY], [rowOf(ADA), rowOf(BEN, true), rowOf(EVE), rowOf(FAY)]) } });
    const rep = await capture(r, { offset: 1, max: 1 });
    expect(threadUrls(r)).toEqual([L.URLS.threadSearch(EVE.participant)]);
    expect(rep.skipped).toEqual({ unread: 1, beforeOffset: 1, overMax: 1 });
  });

  it('a pane whose profile is on the do-not-engage list (listed by profile only, which the row cannot show) is opened but not kept', async () => {
    r = await rig({ scenario: { pages: pagesOf([ADA, BEN], [rowOf(ADA), rowOf(BEN, true)]) }, config: { doNotEngage: [`https://www.linkedin.com/in/${ADA.slug}/`] } });
    const rep = await capture(r);
    expect(rep.opened).toBe(1);
    expect(rep.saved).toBe(0);
    expect(rep.skipped).toMatchObject({ doNotEngageInPane: 1 });
    expect(existsSync(corpusRoot(r.config.dataDir))).toBe(false);
  });
});

describe('capture-threads: the sweep\'s own thread read', () => {
  it('the conversation is opened with exactly the reader prompt, address and pacing a sweep uses for it', async () => {
    const pages = { pages: pagesOf([ADA, BEN], [rowOf(ADA), rowOf(BEN, true)]) };
    r = await rig({ scenario: pages, config: { reads: { maxPages: 3, maxThreads: 4 } } });
    await r.run(MESSAGING_ONLY);
    const sweepPrompt = readers(r).find((e) => e.prompt!.includes('searchTerm=Ada'))!.prompt;
    const sweepPaces = r.log().filter((e) => e.kind.startsWith('pace')).map((e) => e.kind);
    await r.close();
    r = await rig({ scenario: pages });
    await capture(r);
    const capPrompt = readers(r).find((e) => e.prompt!.includes('searchTerm=Ada'))!.prompt;
    expect(capPrompt).toBe(sweepPrompt);
    // The list and each conversation take the list pacing command, as in a sweep (a thread-search page is paced `list`).
    expect(r.log().filter((e) => e.kind.startsWith('pace')).map((e) => e.kind)).toEqual(['pace', 'pace']);
    expect(sweepPaces.slice(0, 1)).toEqual(['pace']);
  });

  it('a browser pin stop says which pin rule broke (12/14: the history batch stopped on BROWSER_PIN with no cause shown)', async () => {
    r = await rig({ scenario: { ...SCENARIO, reader: { selectError: true } }, config: DNE });
    const rep = await capture(r);
    expect(rep.stops).toEqual(['reader refused or killed (BROWSER_PIN: select_browser failed for the pinned device): no further page is read']);
  });

  it('a checkpoint on a conversation page writes the stop file and stops, exactly as a sweep does (exit 2)', async () => {
    r = await rig({ scenario: { ...SCENARIO, reader: { checkpointAt: L.URLS.threadSearch(ADA.participant) } }, config: DNE });
    const res = await cli(r, ['capture-threads', '--keep-until', KEEP]);
    expect(res.code).toBe(2);
    expect(res.out).toContain('capture-threads: stopped');
    expect(readFileSync(r.config.checkpointStopFile, 'utf8')).toMatch(/checkpoint/);
    expect(threadUrls(r)).toEqual([L.URLS.threadSearch(ADA.participant)]); // nothing after the wall
    expect(r.log().some((e) => e.kind === 'checkpoint-report')).toBe(true);
    expect(existsSync(corpusRoot(r.config.dataDir))).toBe(false); // the wall page is not kept
    // And a run with the stop file present reads nothing at all.
    const again = await cli(r, ['capture-threads', '--keep-until', KEEP]);
    expect(again.code).toBe(3);
    expect(again.out).toContain('checkpoint stop file present');
  });
});

describe('capture-threads: the corpus folder', () => {
  it('is 0700 with 0600 files, a README saying what it holds, that it never leaves the machine and its keep-until date; excluded from backups', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r);
    const dir = rep.dir!;
    expect(dir.startsWith(join(r.config.dataDir, 'corpus', 'threads-'))).toBe(true);
    expect(statSync(corpusRoot(r.config.dataDir)).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of readdirSync(dir)) expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['001.json', '002.json', '003.json', 'README.txt', 'corpus.json']);
    const readme = readFileSync(join(dir, 'README.txt'), 'utf8');
    expect(readme).toContain('NEVER leaves this machine');
    expect(readme).toContain(`Kept until ${KEEP}`);
    expect(readme).toContain('other people\'s names');
    expect(JSON.parse(readFileSync(join(dir, 'corpus.json'), 'utf8'))).toMatchObject({ kind: 'bantuo-thread-corpus', keepUntil: KEEP, conversations: 3 });
    const page = JSON.parse(readFileSync(join(dir, '001.json'), 'utf8')) as { target: Record<string, unknown>; read: { links: string } };
    expect(page.target).toMatchObject({ sender: ADA.participant, selfProfile: L.PLANTED_SELF.slug, bound: false });
    expect(page.read.links).toContain(ADA.slug);
    expect(r.excluded).toContain(corpusRoot(r.config.dataDir));
  });
});

describe('capture-threads: nothing leaves, nothing changes', () => {
  it('asks and posts nothing to the plane and leaves the store and every other file of the data folder byte for byte as they were', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    await r.run(MESSAGING_ONLY); // a store, a settled log, a run record, a plan
    const before = snapshot(r.config.dataDir, (rel) => rel === LOCK_FILE || rel.startsWith(`${LOCK_FILE}.`));
    expect(Object.keys(before).some((k) => k.startsWith('store.sqlite'))).toBe(true);
    const requests = r.api.requests.length;
    const rep = await capture(r);
    expect(rep.saved).toBe(3);
    expect(r.api.requests.length).toBe(requests);
    const after = snapshot(r.config.dataDir, (rel) => rel === LOCK_FILE || rel.startsWith(`${LOCK_FILE}.`) || rel === 'corpus' || rel.startsWith('corpus/'));
    expect(after).toEqual(before);
    // The lock was released.
    expect(existsSync(join(r.config.dataDir, LOCK_FILE))).toBe(false);
  });

  it('on a fresh data folder: no store, no journal, no settled log, no run record is made', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    await capture(r);
    expect(r.api.requests).toEqual([]);
    expect(readdirSync(r.config.dataDir).filter((f) => !f.startsWith(LOCK_FILE)).sort()).toEqual(['corpus']);
  });
});

describe('capture-threads: attended only, and never beside a sweep', () => {
  it('refuses a run without --attended before anything (the config is not even read): no reader, no lock, no folder (exit 3)', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const res = await cli(r, ['capture-threads', '--keep-until', KEEP], { attended: false });
    expect(res.code).toBe(3);
    expect(res.err).toContain('attended only');
    expect(r.log()).toEqual([]);
    expect(existsSync(r.config.dataDir)).toBe(false);
    // Before the config: a config path that does not exist is never opened.
    const noConfig = await main(['capture-threads', '--keep-until', KEEP, '--config', join(r.dir, 'missing.json')], { out: () => undefined, err: () => undefined });
    expect(noConfig).toBe(3);
    const direct = await capture(r, { attended: false });
    expect(direct.status).toBe('refused');
    expect(r.log()).toEqual([]);
  });

  it('refuses while a sweep holds the lock (exit 75): nothing read', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    mkdirSync(r.config.dataDir, { recursive: true });
    const held = acquireSweepLock(r.config.dataDir, NOW);
    expect(held.ok).toBe(true);
    try {
      const res = await cli(r, ['capture-threads', '--keep-until', KEEP]);
      expect(res.code).toBe(75);
      expect(res.out).toContain('nothing was read');
      expect(r.log()).toEqual([]);
    } finally { if (held.ok) held.release(); }
  });
});

describe('capture-threads: --keep-until is required and capped; --max is capped', () => {
  it('parseKeepUntil: required, a real date, today at the earliest, at most 30 days ahead', () => {
    expect(parseKeepUntil(undefined, NOW)).toMatchObject({ ok: false, why: expect.stringContaining('required') });
    expect(parseKeepUntil('2026-02-30', NOW).ok).toBe(false);
    expect(parseKeepUntil('12/23/2026', NOW).ok).toBe(false);
    expect(parseKeepUntil(day(-1), NOW)).toMatchObject({ ok: false, why: expect.stringContaining('past') });
    expect(parseKeepUntil(day(0), NOW).ok).toBe(true);
    expect(parseKeepUntil(day(CORPUS_KEEP_MAX_DAYS), NOW).ok).toBe(true);
    expect(parseKeepUntil(day(CORPUS_KEEP_MAX_DAYS + 1), NOW)).toMatchObject({ ok: false, why: expect.stringContaining('30 days') });
  });

  it('the CLI refuses a missing, past or too-far date and a --max over the cap with a usage error, before reading anything', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    for (const argv of [
      ['capture-threads'], ['capture-threads', '--keep-until', day(-1)], ['capture-threads', '--keep-until', day(31)],
      ['capture-threads', '--keep-until', KEEP, '--max', String(CORPUS_MAX_CAP + 1)], ['capture-threads', '--keep-until', KEEP, '--max', '0'],
      ['capture-threads', '--keep-until', KEEP, '--offset', '-1'],
    ]) {
      const res = await cli(r, argv);
      expect(res.code, argv.join(' ')).toBe(64);
    }
    expect(r.log()).toEqual([]);
    const ok = await cli(r, ['capture-threads', '--keep-until', day(CORPUS_KEEP_MAX_DAYS), '--max', String(CORPUS_MAX_CAP)]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('saved: 3');
    expect(ok.out).toContain('sent to the plane: nothing');
  });
});

describe('the corpus is deleted after its keep-until date', () => {
  it('by the first sweep after that date, not before; the 48-hour captures are untouched by it', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r, { keepUntil: day(2) });
    const dir = rep.dir!;
    // The last moment of the keep-until day: kept.
    const lastDay = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + 2, 23, 59, 0);
    const kept = await r.run(MESSAGING_ONLY, { now: () => lastDay });
    expect(kept.corporaDeleted).toBeUndefined();
    expect(existsSync(dir)).toBe(true);
    const after = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + 3, 0, 1, 0);
    const gone = await r.run(MESSAGING_ONLY, { now: () => after });
    expect(gone.corporaDeleted).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  it('by the `captures` listing after that date, which lists it (no content) before', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r, { keepUntil: day(1) });
    const listed = await cli(r, ['captures']);
    expect(listed.out).toContain(`${rep.dir!}  thread corpus  kept until ${day(1)}`);
    expect(listed.out).not.toContain(ADA.participant);
    const later = await cli(r, ['captures'], { now: new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + 2, 0, 1) });
    expect(later.out).toContain('deleted 1 thread corpus folder(s) past their keep-until date');
    expect(existsSync(rep.dir!)).toBe(false);
  });

  it('a corpus whose manifest is missing, broken or names a date past the cap is held to the cap from when it was made', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r);
    const made = listCorpora(r.config.dataDir)[0]!.created;
    writeFileSync(join(rep.dir!, 'corpus.json'), JSON.stringify({ kind: 'bantuo-thread-corpus', keepUntil: '2099-01-01' }));
    expect(listCorpora(r.config.dataDir)[0]!.expiresAt.getTime()).toBe(made.getTime() + (CORPUS_KEEP_MAX_DAYS + 1) * 86400e3);
    rmSync(join(rep.dir!, 'corpus.json'));
    const capEnd = new Date(made.getTime() + (CORPUS_KEEP_MAX_DAYS + 1) * 86400e3);
    expect(deleteExpiredCorpora(r.config.dataDir, new Date(capEnd.getTime() - 1000))).toEqual([]);
    expect(deleteExpiredCorpora(r.config.dataDir, capEnd)).toEqual([rep.dir]);
  });
});

describe('replay-threads: the current reader over a corpus, with no content in its output', () => {
  /** Every made-up value the corpus holds that must never be printed. */
  const SECRETS = (panes: Pane[]) => panes.flatMap((p) => [
    p.participant, p.slug, p.headline, p.threadId, L.URLS.threadSearch(p.participant), ...p.messages.flatMap((m) => [m.text, ...(typeof m.from === 'object' ? [m.from.name, m.from.slug] : [])]),
  ]).concat(['linkedin.com', 'madeup-', 'Contoso', L.PLANTED_SELF.name, L.PLANTED_SELF.slug]);

  it('prints one row per conversation by index: ok with counts, a group refusal is NOT assumed by design (12/13) and exits 1; no name, text, address, headline or id', async () => {
    r = await rig({ scenario: { pages: pagesOf([ADA, BEN, EVE, GIL], [rowOf(ADA), rowOf(BEN, true), rowOf(EVE), rowOf(GIL)]) } });
    const rep = await capture(r);
    expect(rep.saved).toBe(3);
    let out = '';
    const res = await main(['replay-threads', rep.dir!], { out: (s) => { out += s; }, err: (s) => { out += s; }, now: () => NOW });
    expect(res).toBe(1);
    expect(out).toMatch(/^\s+1\s+row\s+ok\s+-\s+3\s+2\s+them\s+-$/m);
    expect(out).toMatch(/^\s+2\s+row\s+ok\s+-\s+2\s+2\s+them\s+-$/m);
    expect(out).toMatch(/^\s+3\s+row\s+refused\s+thread_group\s+-\s+-\s+-\s+a speaker who is neither the participant nor the person$/m);
    expect(out).toContain('totals: ok 2, thread_group 1');
    expect(out).not.toContain('thread_group 1 (by design)');
    for (const s of SECRETS([ADA, BEN, EVE, GIL])) expect(out, s).not.toContain(s);
  });

  it('a "You:" row replays as an outcome read (via you, last you), offline with the binding taken from the page; exit 0', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r);
    let out = '';
    const res = await main(['replay-threads', rep.dir!], { out: (s) => { out += s; }, err: (s) => { out += s; }, now: () => NOW });
    expect(out).toMatch(/^\s+2\s+you\s+ok\s+-\s+2\s+2\s+you\s+-$/m);
    expect(res).toBe(0);
    for (const s of SECRETS([ADA, CAM, EVE])) expect(out, s).not.toContain(s);
    // The reader's own checks still run: a "You:" page whose newest message is the other person's is refused.
    const res2 = replayCorpus(rep.dir!, NOW, (read, target, ref) => L.parseThreadPane(read, { ...target, preview: 'You: something else entirely' }, ref));
    if ('error' in res2) throw new Error(res2.error);
    expect(res2.rows[1]).toMatchObject({ via: 'you', ok: false, code: 'thread_row_mismatch' });
  });

  it('a refusal that is not by design makes it exit 1; a reason the allowlist does not hold is withheld', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r);
    const res = replayCorpus(rep.dir!, NOW, () => ({ ok: false, code: 'thread_ambiguous', reason: `a message from ${ADA.participant} at ${ADA.slug}` }));
    if ('error' in res) throw new Error(res.error);
    expect(replayExit(res.rows)).toBe(1);
    const table = replayTable(res.rows, res.keepUntil);
    expect(table).toContain('(reason withheld)');
    expect(table).toContain('exit 1');
    for (const s of SECRETS([ADA, EVE])) expect(table, s).not.toContain(s);
  });

  it('a page the current reader cannot read (the pane left out of the text) is a fault: exit 1', async () => {
    const late = { ...L.plantedThreadSearch({ ...ADA, noPaneText: true }) };
    r = await rig({ scenario: { pages: { ...pagesOf([BEN], [rowOf(ADA), rowOf(BEN, true)]), [L.URLS.threadSearch(ADA.participant)]: late } } });
    const rep = await capture(r);
    let out = '';
    const code = await main(['replay-threads', rep.dir!], { out: (s) => { out += s; }, err: (s) => { out += s; }, now: () => NOW });
    expect(code).toBe(1);
    expect(out).toContain('thread_no_text');
    for (const s of SECRETS([ADA, BEN])) expect(out, s).not.toContain(s);
  });

  it('refuses a folder that is not a corpus, or a corpus past its keep-until date', async () => {
    r = await rig({ scenario: SCENARIO, config: DNE });
    const rep = await capture(r, { keepUntil: day(1) });
    const err: string[] = [];
    expect(await main(['replay-threads', r.dir], { out: () => undefined, err: (s) => err.push(s), now: () => NOW })).toBe(1);
    expect(await main(['replay-threads', rep.dir!], { out: () => undefined, err: (s) => err.push(s), now: () => new Date(NOW.getTime() + 3 * 86400e3) })).toBe(1);
    expect(err.join('')).toContain('past its keep-until date');
    expect(await main(['replay-threads'], { out: () => undefined, err: () => undefined })).toBe(64);
  });
});

describe('capture-threads --names: history, each named conversation by the sweep\'s thread-search page', () => {
  const KAI = pane('Kai Historic', 9, [
    { from: 'self', day: 'OCT 2', time: '9:19 AM', text: 'Following up on the canal survey from last spring.' },
    { from: 'other', day: 'OCT 3', time: '10:10 AM', text: 'Thanks, the canal survey is still on our list for next year.' },
  ]);
  /** The search opened someone else's conversation: the name finds none. */
  const IVY = pane('Ivy Notfound', 10, [{ from: 'other', day: 'OCT 1', time: '1:01 PM', text: 'A conversation of somebody else entirely here.' }], { titled: { name: 'Other Madeupperson', slug: 'madeup-other-c11' } });
  /** The search's list shows the name on two rows: several conversations. */
  const JO = pane('Jo Several', 12, [{ from: 'other', day: 'OCT 1', time: '2:02 PM', text: 'One of two conversations under this one name.' }], { moreRows: [{ name: 'Jo Several', date: 'Sep 9', preview: 'The other conversation under the name' }] });
  const NAMES = ['# made-up names, one per line', ADA.participant, '', CAM.participant, BEN.participant, 'Dee Fabricado', IVY.participant, JO.participant, ADA.participant, 'Al', KAI.participant];
  const names = () => namesFromFile(NAMES.join('\n'));
  const PAGES: Scenario = { pages: { ...pagesOf([ADA, BEN, CAM, IVY, JO, KAI], [rowOf(ADA), rowOf(BEN, true), rowOf(CAM)]) } };

  it('opens each name once in the file\'s order; skips unsearchable, do-not-engage, unread, not found and several; saves byName targets', async () => {
    r = await rig({ scenario: PAGES, config: DNE });
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const rep = await captureThreads({
      config: r.config, pack: MESSAGING_ONLY, keepUntil: KEEP, names: names(), attended: true, now: () => NOW, backupExclude: () => ({ status: 'excluded' }),
    });
    expect(rep.status).toBe('ok');
    expect(threadUrls(r)).toEqual([ADA, CAM, IVY, JO, KAI].map((p) => L.URLS.threadSearch(p.participant)));
    expect(rep).toMatchObject({ namesGiven: 9, opened: 5, saved: 3, namesOffList: 3 });
    expect(rep.skipped).toEqual({ nameRepeated: 1, nameNotSearchable: 1, doNotEngage: 1, unread: 1, nameNotFound: 1, nameSeveral: 1 });
    expect(savedSenders(rep.dir!)).toEqual([ADA.participant, CAM.participant, KAI.participant]);
    const kai = JSON.parse(readFileSync(join(rep.dir!, '003.json'), 'utf8')) as { target: Record<string, unknown>; byName?: boolean };
    expect(kai.byName).toBe(true);
    expect(kai.target).toMatchObject({ sender: KAI.participant, preview: '', selfProfile: L.PLANTED_SELF.slug, bound: false });
    // The summary: counts only, never a name.
    const text = captureThreadsSummary(rep);
    expect(text).toContain('by name (--names): 9 name(s) given');
    expect(text).toContain('opened with read state unknown (not among the list\'s rows): 3 (if any was unread');
    for (const n of NAMES.filter((x) => x !== '' && !x.startsWith('#'))) expect(text, n).not.toContain(n);

    // Replay: whichever side wrote last, through the full reader; no content printed.
    let out = '';
    const code = await main(['replay-threads', rep.dir!], { out: (s) => { out += s; }, err: (s) => { out += s; }, now: () => NOW });
    expect(out).toMatch(/^\s+1\s+name\s+ok\s+-\s+3\s+2\s+them\s+-$/m);
    expect(out).toMatch(/^\s+2\s+name\s+ok\s+-\s+2\s+2\s+you\s+-$/m);
    expect(out).toMatch(/^\s+3\s+name\s+ok\s+-\s+2\s+2\s+them\s+-$/m);
    expect(code).toBe(0);
    for (const n of [ADA.participant, CAM.participant, KAI.participant, KAI.slug, KAI.threadId, ...KAI.messages.map((m) => m.text)]) expect(out, n).not.toContain(n);
  });

  it('a by-name page whose pane the reader cannot read is still kept, and replay says why (the corpus is for reader faults)', async () => {
    const late = L.plantedThreadSearch({ ...KAI, noPaneText: true });
    r = await rig({ scenario: { pages: { ...pagesOf([ADA], [rowOf(ADA)]), [L.URLS.threadSearch(KAI.participant)]: late } } });
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const rep = await captureThreads({ config: r.config, pack: MESSAGING_ONLY, keepUntil: KEEP, names: [KAI.participant], attended: true, now: () => NOW, backupExclude: () => ({ status: 'excluded' }) });
    expect(rep.saved).toBe(1);
    const res = replayCorpus(rep.dir!, NOW);
    if ('error' in res) throw new Error(res.error);
    expect(res.rows[0]).toMatchObject({ via: 'name', ok: false, code: 'thread_no_text' });
  });

  it('the CLI: --names reads the file (never printing it), --max goes to 200 with it and stays at 30 without; an unreadable file is a usage error', async () => {
    r = await rig({ scenario: PAGES, config: DNE });
    const file = join(r.dir, 'names.txt');
    writeFileSync(file, `${names().join('\n')}\n`);
    expect((await cli(r, ['capture-threads', '--keep-until', KEEP, '--max', String(CORPUS_MAX_CAP + 1)])).code).toBe(64);
    expect((await cli(r, ['capture-threads', '--keep-until', KEEP, '--names', file, '--max', String(CORPUS_MAX_CAP_NAMES + 1)])).code).toBe(64);
    const missing = await cli(r, ['capture-threads', '--keep-until', KEEP, '--names', join(r.dir, 'missing.txt')]);
    expect(missing.code).toBe(64);
    expect(missing.err).toContain('--names file cannot be read');
    expect(r.log()).toEqual([]);
    const ok = await cli(r, ['capture-threads', '--keep-until', KEEP, '--names', file, '--max', String(CORPUS_MAX_CAP_NAMES)]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('saved: 3');
    for (const n of names()) expect(ok.out + ok.err, n).not.toContain(n);
  });
});
