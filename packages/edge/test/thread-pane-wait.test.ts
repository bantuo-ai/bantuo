import { afterEach, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkedin, linkedinPack, type ChannelPack, type PageRead } from '@bantuo/packs';
import { summary as cliSummary } from '../src/cli.ts';
import { PANE_CUE, PANE_MARKER, readerPrompt, readerWatch, THREAD_STRUCTURE_READS_MAX } from '../src/sweep.ts';
import type { ToolUse } from '../src/step-runner.ts';
import { rig, type Rig, type Scenario } from './harness.ts';

// 12/12, fix round 2: the bounded wait. With the structure read first (#12390), the first live
// thread read came back `thread_no_pane`: the STRUCTURE was now taken before the pane rendered.
// The reader has no sleep tool, so it reads the structure again while the open conversation is
// not in it, at most THREAD_STRUCTURE_READS_MAX times; the edge refuses one more, and the parse
// still decides. Every page here is synthetic; every name and text made up.

const L = linkedin;
type Pane = Parameters<typeof L.plantedThreadSearch>[0];
const C = (t: string) => `mcp__claude-in-chrome__${t}`;

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const MESSAGING_ONLY: ChannelPack = { ...linkedinPack, startPages: () => [L.START_PAGES[2]!] };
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
const rowOf = (p: Pane): Row => { const last = p.messages[p.messages.length - 1]!; return { name: p.participant, date: last.time, preview: last.text.split('\n')[0]!, unread: true }; };

const OLA: Pane = {
  participant: 'Ola Fabricated', slug: 'madeup-ola-fabricated-w1', threadId: '2-ZmFrZS1wYW5lLXdhaXQ=', headline: 'Finance systems lead at Northwind Example',
  messages: [
    { from: 'self', day: 'MONDAY', time: '8:18 AM', text: 'Happy to share the ledger format we use.' },
    { from: 'other', day: 'TODAY', time: '6:16 AM', text: 'Thanks. Could you send it before the review on Friday?' },
  ],
};
/** The structure before the pane renders: the heading and the narrowed list, nothing from the conversation. */
function withoutPane(links: string): string {
  const ls = links.split('\n');
  const cut = ls.findIndex((l) => /^\s*button "Back" /.test(l));
  return `${ls.slice(0, cut).join('\n')}\n\nViewport: 1500x720`;
}
/** The conversation page as the live site served it on 12/12: the pane shows in the structure only after `after` reads. */
const latePane = (p: Pane, after: number) => {
  const full = L.plantedThreadSearch(p);
  return { ...full, earlyText: L.plantedThreadSearch({ ...p, noPaneText: true }).pageText, lateLinks: withoutPane(full.links!), paneAfterReads: after };
};
const pages = (p: Pane, after: number): NonNullable<Scenario['pages']> => ({ [L.URLS.messaging]: listRead([rowOf(p)]), [L.URLS.threadSearch(p.participant)]: latePane(p, after) });
const threadsOn = { reads: { maxPages: 3, maxThreads: 4 } };
const threadUrl = L.URLS.threadSearch(OLA.participant);
/** The thread reader's browser reads, in the order they ran (the list page's two come first). */
const threadReads = (rig: Rig) => rig.execs().filter((e) => /get_page_text|read_page/.test(e.tool)).map((e) => e.tool.replace(/^mcp__claude-in-chrome__/, '')).slice(2);

describe('the bounded wait for a pane that renders late (12/12, fix round 2)', () => {
  const thread = L.threadSearchPage('dm-list:00', OLA.participant, 'Thanks.');
  const list = L.START_PAGES[2]!;

  it('the fixtures: the late structure shows no pane and no marker; the full one shows both', () => {
    const full = L.plantedThreadSearch(OLA).links!;
    expect(linkedinPack.threadPaneShown!(withoutPane(full))).toBe(false);
    expect(linkedinPack.threadPaneShown!(full)).toBe(true);
    expect(withoutPane(full).toLowerCase()).not.toContain(PANE_MARKER);
    expect(full.toLowerCase()).toContain(PANE_MARKER);
  });

  it('L1: the cue is a BUTTON line only: the late structure has none, the full one has the actions buttons (the fixture form)', () => {
    const full = L.plantedThreadSearch(OLA).links!;
    expect(PANE_CUE.test(withoutPane(full))).toBe(false);
    expect(PANE_CUE.test(full)).toBe(true);
    // The same words in a text node, a link or a row's preview are no cue.
    expect(PANE_CUE.test('  generic "Could you send the message actions list?" [ref_9]')).toBe(false);
    expect(PANE_CUE.test('    link "message actions" [ref_9] href="/in/x/"')).toBe(false);
    expect(PANE_CUE.test('      button "Open message actions" [ref_9] type="button"')).toBe(true);
    expect(readerPrompt(thread, 'dev')).toContain('no button line whose name contains the words "message actions"');
  });

  it('L1: a same-name row whose preview holds the words does not end the wait: the reader waits for the pane and the thread is read', async () => {
    const said: Pane = { ...OLA, messages: [OLA.messages[0]!, { from: 'other', day: 'TODAY', time: '6:16 AM', text: 'Could you send the message actions list before Friday?' }] };
    const late = latePane(said, 2);
    // The late structure holds the words in the row's preview, and no pane.
    expect(late.lateLinks.toLowerCase()).toContain(PANE_MARKER);
    expect(linkedinPack.threadPaneShown!(late.lateLinks)).toBe(false);
    r = await rig({ scenario: { pages: pages(said, 2) }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY);
    expect(threadReads(r)).toEqual(['read_page', 'read_page', 'read_page', 'get_page_text']);
    expect(rep.threadRefused).toEqual({});
    expect(rep.threadsRead).toBe(1);
    expect(rep.threadStructureReads).toEqual([{ page: rep.threadsOpened[0], reads: 3, pane: 'shown' }]);
  });

  it('the thread prompt says to read the structure again while the marker is missing, at most 3 times; a list page is not told so', () => {
    expect(THREAD_STRUCTURE_READS_MAX).toBe(3);
    const p = readerPrompt(thread, 'dev');
    expect(p).toContain(`no button line whose name contains the words "${PANE_MARKER}"`);
    expect(p).toContain('call read_page again with the same tabId');
    expect(p).toContain(`at most ${THREAD_STRUCTURE_READS_MAX} times in all`);
    // The wait comes after the first structure read and before the text.
    expect(p.indexOf('at most')).toBeGreaterThan(p.indexOf('read_page'));
    expect(p.indexOf('at most')).toBeLessThan(p.lastIndexOf('get_page_text'));
    expect(readerPrompt(list, 'dev')).not.toContain('again');
  });

  it('the cap is hard: the edge refuses a fourth read_page on a conversation page, and only there', () => {
    const u = (id: string, name: string, input: unknown): ToolUse => ({ id, name, input });
    const w = readerWatch(thread, linkedinPack.readerRoles);
    expect(w.use(u('n', C('navigate'), { url: thread.url, tabId: 1 }))).toBeNull();
    expect(w.result('n', { text: 'ok', isError: false })).toBeNull();
    for (let i = 0; i < THREAD_STRUCTURE_READS_MAX; i++) expect(w.use(u(`p${i}`, C('read_page'), { tabId: 1 }))).toBeNull();
    expect(w.use(u('p9', C('read_page'), { tabId: 1 }))).toMatchObject({ code: 'READER_RULE', detail: 'more than 3 read_page calls on a conversation page' });
    // Text reads are not counted against it.
    const w2 = readerWatch(thread, linkedinPack.readerRoles);
    w2.use(u('n', C('navigate'), { url: thread.url, tabId: 1 }));
    w2.result('n', { text: 'ok', isError: false });
    for (let i = 0; i < 3; i++) expect(w2.use(u(`g${i}`, C('get_page_text'), { tabId: 1 }))).toBeNull();
    // A list page: no such cap (its prompt asks for one structure read; nothing changed there).
    const wl = readerWatch(list, linkedinPack.readerRoles);
    wl.use(u('n', C('navigate'), { url: list.url, tabId: 1 }));
    wl.result('n', { text: 'ok', isError: false });
    for (let i = 0; i < 5; i++) expect(wl.use(u(`p${i}`, C('read_page'), { tabId: 1 }))).toBeNull();
  });

  for (const after of [0, 1, 2]) {
    it(`a pane that shows on structure read ${after + 1}: the reader stops there, reads the text after it, and the thread is read whole`, async () => {
      r = await rig({ scenario: { pages: pages(OLA, after) }, config: threadsOn });
      const rep = await r.run(MESSAGING_ONLY);
      expect(rep.threadRefused).toEqual({});
      expect(rep.threadsRead).toBe(1);
      expect(threadReads(r)).toEqual([...Array(after + 1).fill('read_page'), 'get_page_text']);
      expect(rep.threadStructureReads).toEqual([{ page: rep.threadsOpened[0], reads: after + 1, pane: 'shown' }]);
      expect(cliSummary(rep)).toContain(`thread pane wait (structure reads until the pane showed, at most 3; pane): ${after + 1} shown`);
    });
  }

  it('a pane that never shows: three structure reads, no fourth, then the text; the thread fails closed as thread_no_pane', async () => {
    r = await rig({ scenario: { pages: pages(OLA, 99) }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY);
    expect(threadReads(r)).toEqual(['read_page', 'read_page', 'read_page', 'get_page_text']);
    expect(rep.threadsRead).toBe(0);
    expect(rep.threadRefused).toEqual({ thread_no_pane: 1 });
    expect(rep.threadStructureReads).toEqual([{ page: rep.threadsOpened[0], reads: 3, pane: 'missing' }]);
  });

  it('a reader that reads the structure past the cap is stopped before the call runs; that thread is not read, and only that thread', async () => {
    r = await rig({ scenario: { pages: pages(OLA, 99), reader: { onlyOn: threadUrl, extraStructureReads: 1 } }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY);
    // The fourth read_page never ran: the permission relay refused it.
    expect(threadReads(r)).toEqual(['read_page', 'read_page', 'read_page']);
    expect(rep.threadsRead).toBe(0);
    expect(rep.threadPageFailures).toBe(1);
    // A killed reader that had read other people's text keeps no detail; the code says what stopped it.
    expect(rep.refusals.map((x) => x.code)).toEqual(['READER_RULE']);
    expect(rep.stops.some((s) => s.includes('READER_RULE') && s.includes('that thread is not read this sweep'))).toBe(true);
    expect(rep.threadStructureReads).toBeUndefined();
  });

  it('under --capture the capture file says how many structure reads the wait took; the probe is unchanged', async () => {
    r = await rig({ scenario: { pages: pages(OLA, 2) }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY, { capture: true });
    expect(rep.threadsRead).toBe(1);
    // The probe's early text, then the wait's three structure reads, then the text.
    expect(threadReads(r)).toEqual(['get_page_text', 'read_page', 'read_page', 'read_page', 'get_page_text']);
    expect(rep.threadProbes).toEqual([{ page: rep.threadsOpened[0], read: 'ok', textBeforeLinks: 'thread_no_text' }]);
    const dir = rep.capture!.dir;
    const recs = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { pageId: string; probes?: { structureReads?: number } });
    expect(recs.find((x) => x.pageId.startsWith('thread-search:'))!.probes?.structureReads).toBe(3);
    expect(recs.find((x) => x.pageId === 'messaging')).not.toHaveProperty('probes');
  });
});
