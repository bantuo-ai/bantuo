import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linkedin, linkedinPack, type ChannelPack, type PageRead } from '@bantuo/packs';
import { summary as cliSummary } from '../src/cli.ts';
import { pageFromStream, probeFromStream, readerPrompt, structureFirst } from '../src/sweep.ts';
import { rig, type Rig, type Scenario } from './harness.ts';

// 12/12, the thread-pane-text fix. Every DM thread read since 12/11 ended `thread_no_text`: the
// reader took the page text right after the navigate, when the site had rendered the narrowed
// list but not yet the opened conversation's pane; the structure, read one call later, held the
// whole pane. A thread-search page is now read STRUCTURE FIRST, then its text. Under
// `sweep --capture` the reader also takes the early text (the old order) as a probe, so one
// attended capture shows both. Every page here is synthetic; every name and text made up.

const L = linkedin;
type Pane = Parameters<typeof L.plantedThreadSearch>[0];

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

/** The 12/11 shape: a title headline and messages longer than the structure's 100-character cut, the opening card, two messages. */
const NOVA: Pane = {
  participant: 'Nova Placeholder', slug: 'madeup-nova-placeholder-p1', threadId: '2-ZmFrZS1wYW5lLXRleHQ=',
  headline: 'Head of platform operations at Contoso Example, building agent tooling for finance teams across three regions',
  messages: [
    { from: 'self', day: 'MONDAY', time: '9:19 AM', text: `Thanks for connecting. ${'We keep one ledger line per decision, with the rule that made it. '.repeat(2)}Would that format fit your audit?` },
    { from: 'other', day: 'TODAY', time: '7:07 AM', text: `Yes, it would. ${'Our auditors ask for the rule and the evidence next to each decision. '.repeat(3)}Can we talk on Thursday?` },
  ],
};
/** A marker only the early text holds: it must never leave the capture file. */
const EARLY_MARKER = 'EARLY-TEXT-ONLY-7f3a';
/** The page as the live site served it: before the pane renders, the text has the narrowed list's row and no pane. */
const latePane = (p: Pane) => {
  const full = L.plantedThreadSearch(p);
  const early = L.plantedThreadSearch({ ...p, noPaneText: true }).pageText.replace('More inboxes', `More inboxes\n\n${EARLY_MARKER}`);
  return { ...full, earlyText: early };
};
const pages = (p: Pane): NonNullable<Scenario['pages']> => ({ [L.URLS.messaging]: listRead([rowOf(p)]), [L.URLS.threadSearch(p.participant)]: latePane(p) });
const threadsOn = { reads: { maxPages: 3, maxThreads: 4 } };
const threadReaders = (rig: Rig) => rig.log().filter((e) => e.kind === 'reader' && e.prompt!.includes('searchTerm='));
const browserReads = (rig: Rig) => rig.execs().filter((e) => /get_page_text|read_page/.test(e.tool)).map((e) => e.tool.replace(/^mcp__claude-in-chrome__/, ''));

describe('a thread-search page is read structure first (12/12)', () => {
  const thread = L.threadSearchPage('dm-list:00', 'Nova Placeholder', 'Yes, it would.');
  const list = L.START_PAGES[2]!;

  it('the thread page asks for read_page before get_page_text; a list page keeps the old order; no probe without capture', () => {
    expect(structureFirst(thread)).toBe(true);
    expect(structureFirst(list)).toBe(false);
    const p = readerPrompt(thread, 'dev');
    expect(p.indexOf('read_page')).toBeGreaterThan(0);
    expect(p.indexOf('read_page')).toBeLessThan(p.indexOf('get_page_text'));
    expect(p.match(/get_page_text/g)).toHaveLength(1);
    expect(p).not.toMatch(/get_page_text again/);
    const lp = readerPrompt(list, 'dev');
    expect(lp.indexOf('get_page_text')).toBeLessThan(lp.indexOf('read_page'));
    // The probe asks for one more text, BEFORE the structure, on thread pages only.
    const probe = readerPrompt(thread, 'dev', { probe: true });
    expect(probe.match(/get_page_text/g)).toHaveLength(2);
    expect(probe.indexOf('get_page_text')).toBeLessThan(probe.indexOf('read_page'));
    expect(probe.lastIndexOf('get_page_text')).toBeGreaterThan(probe.indexOf('read_page'));
    expect(readerPrompt(list, 'dev', { probe: true })).toBe(lp);
  });

  const roles = linkedinPack.readerRoles;
  const res = (uses: Array<[string, string, unknown]>, results: Array<[string, string, boolean?]>) => ({
    ok: true as const, text: 'done', toolUses: uses.map(([id, name, input]) => ({ id, name, input })),
    toolResults: new Map(results.map(([id, text, isError]) => [id, { text, isError: isError === true }])),
  }) as never;
  const nav: [string, string, unknown] = ['n', roles.navigate, { url: 'u', tabId: 1 }];

  it('only a text read AFTER the structure counts on such a page; a list page still takes the last text', () => {
    const before = res([nav, ['g', roles.getPageText, { tabId: 1 }], ['p', roles.readPage, { tabId: 1 }]], [['n', 'Navigated'], ['g', 'early'], ['p', 'links']]);
    expect(pageFromStream(before, roles, { textAfterLinks: true })).toBeNull();
    expect(pageFromStream(before, roles)?.pageText).toBe('early');
    const both = res([nav, ['g', roles.getPageText, { tabId: 1 }], ['p', roles.readPage, { tabId: 1 }], ['h', roles.getPageText, { tabId: 1 }]], [['n', 'Navigated'], ['g', 'early'], ['p', 'links'], ['h', 'late']]);
    expect(pageFromStream(both, roles, { textAfterLinks: true })).toEqual({ pageText: 'late', links: 'links', navigateResult: 'Navigated' });
    expect(probeFromStream(both, roles)).toEqual({ textBeforeLinks: 'early' });
    // No structure at all: no text counts.
    const noLinks = res([nav, ['g', roles.getPageText, { tabId: 1 }]], [['n', 'Navigated'], ['g', 'early']]);
    expect(pageFromStream(noLinks, roles, { textAfterLinks: true })).toBeNull();
    expect(probeFromStream(noLinks, roles)).toEqual({});
    // A text after a FAILED structure read does not count either; a text on another tab never.
    const failed = res([nav, ['p', roles.readPage, { tabId: 1 }], ['h', roles.getPageText, { tabId: 1 }]], [['n', 'Navigated'], ['p', 'boom', true], ['h', 'late']]);
    expect(pageFromStream(failed, roles, { textAfterLinks: true })).toBeNull();
    const other = res([nav, ['p', roles.readPage, { tabId: 1 }], ['h', roles.getPageText, { tabId: 2 }]], [['n', 'Navigated'], ['p', 'links'], ['h', 'gmail']]);
    expect(pageFromStream(other, roles, { textAfterLinks: true })).toBeNull();
  });

  it('end to end, a pane that renders late is read whole: structure, then text; no probe and no probe record without --capture', async () => {
    r = await rig({ scenario: { pages: pages(NOVA) }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY);
    expect(rep.threadRefused).toEqual({});
    expect(rep.threadsRead).toBe(1);
    expect(rep.threadProbes).toBeUndefined();
    expect(threadReaders(r).every((e) => !/get_page_text again/.test(e.prompt!))).toBe(true);
    // The list page: text, then structure. The thread page: structure, then text, and one text only.
    expect(browserReads(r)).toEqual(['get_page_text', 'read_page', 'read_page', 'get_page_text']);
    expect(cliSummary(rep)).not.toContain('thread probe');
    expect(existsSync(join(r.config.dataDir, 'captures'))).toBe(false);
  });

  it('under --capture the early text is kept in the capture file as a probe, its verdict is a code in the run record, and it reaches nothing else', async () => {
    r = await rig({ scenario: { pages: pages(NOVA) }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY, { capture: true });
    expect(rep.threadsRead).toBe(1);
    expect(rep.threadProbes).toEqual([{ page: rep.threadsOpened[0], read: 'ok', textBeforeLinks: 'thread_no_text' }]);
    expect(cliSummary(rep)).toContain('thread probe (text after the structure / text before it): ok / thread_no_text');
    expect(browserReads(r)).toEqual(['get_page_text', 'read_page', 'get_page_text', 'read_page', 'get_page_text']);
    const dir = rep.capture!.dir;
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    const recs = files.map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { pageId: string; pageText: string; probes?: { textBeforeLinks: string | null } });
    const th = recs.find((x) => x.pageId.startsWith('thread-search:'))!;
    expect(th.probes?.textBeforeLinks).toContain(EARLY_MARKER);
    expect(th.pageText).not.toContain(EARLY_MARKER);
    expect(th.pageText).toContain('Can we talk on Thursday?');
    // The list page has no probe field.
    expect(recs.find((x) => x.pageId === 'messaging')).not.toHaveProperty('probes');
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toContain('probes.textBeforeLinks');
    // The early text went nowhere but the capture file: not to the plane, not into the run record, not to any model step.
    expect(JSON.stringify(r.api.requests)).not.toContain(EARLY_MARKER);
    const runs = join(r.config.dataDir, 'runs');
    expect(readdirSync(runs).map((f) => readFileSync(join(runs, f), 'utf8')).join('\n')).not.toContain(EARLY_MARKER);
    expect(r.log().filter((e) => e.kind !== 'reader').some((e) => (e.prompt ?? '').includes(EARLY_MARKER))).toBe(false);
  });

  it('a reader that reads the text before the structure only (the old order) gets no page text: the thread is not read from it', async () => {
    r = await rig({ scenario: { pages: pages(NOVA), reader: { onlyOn: L.URLS.threadSearch(NOVA.participant), textFirst: true } }, config: threadsOn });
    const rep = await r.run(MESSAGING_ONLY);
    expect(rep.threadsRead).toBe(0);
    expect(rep.refusals.map((x) => [x.page, x.code])).toEqual([[expect.stringMatching(/^thread-search:/), 'NO_PAGE_TEXT']]);
    expect(browserReads(r).slice(2)).toEqual(['get_page_text', 'read_page']);
  });
});
