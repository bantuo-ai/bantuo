import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { linkedin as L, linkedinPack, type ChannelPack, type PageRead } from '@bantuo/packs';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.ts';
import { erasedIdsFrom, forgetItems, forgetText, parseItemIds, without } from '../src/forget.ts';
import { acquireSweepLock } from '../src/lock.ts';
import { storeKey } from '../src/secrets.ts';
import { PER_ITEM_TABLES, Store } from '../src/store.ts';
import { rig, type Rig } from './harness.ts';

/** Per-party keys P4: `bantuo-edge forget`. Every name, id and text is made up. */
type Pane = Parameters<typeof L.plantedThreadSearch>[0];
const MSG: ChannelPack = { ...linkedinPack, startPages: () => [L.START_PAGES[2]!] };
const pane = (participant: string, slug: string, threadId: string, text: string): Pane => ({ participant, slug, headline: 'Works at Example 1', threadId, messages: [{ from: 'other', day: 'TODAY', time: '9:05 AM', text }] });
const ADA = pane('Ada Madeup', 'ACoAAMadeUpMemberIdForTestsAda3456789ab', '2-dGhyZWFkLWE=', 'Which sweep wrote the line for the eleventh?');
const ADA2 = { ...ADA, messages: [...ADA.messages, { from: 'other' as const, day: 'TODAY', time: '9:25 AM', text: 'Never mind, I found the eleventh myself.' }] };
const BEN = pane('Ben Sample', 'ACoAAMadeUpMemberIdForTestsBen3456789cd', '2-dGhyZWFkLWI=', 'Is the format written down anywhere?');
const NOW = new Date(Date.UTC(2026, 11, 13, 18, 0));
const at = (h: number) => () => new Date(NOW.getTime() + h * 3600e3);
function pages(panes: Pane[], you: readonly string[] = []): Record<string, PageRead> {
  // `you`: conversations whose row shows the person's own message last, read.
  const rows = panes.map((p) => ({ name: p.participant, date: p.messages.at(-1)!.time, preview: `${you.includes(p.participant) ? 'You: ' : ''}${p.messages.at(-1)!.text}`, read: you.includes(p.participant) }));
  const text = L.framed('', L.URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date}\n\n${x.preview}\n\n1`).join('\n\n')}`);
  let n = 1;
  const links = [L.node(0, 'main', n++), L.node(1, 'heading', n++, 'Messaging'), L.node(1, 'list', n++), ...rows.flatMap((x) => [
    L.node(2, 'listitem', n++), L.node(3, 'button', n++), L.node(4, 'generic', n++, x.name), L.node(4, 'generic', n++, x.date), L.node(4, 'generic', n++, L.cut(x.preview)), ...(x.read ? [] : [L.node(4, 'generic', n++, 'Unread messages')])])].join('\n');
  return { [L.URLS.messaging]: { pageText: text, links, navigateResult: `Navigated to ${L.URLS.messaging}` }, ...Object.fromEntries(panes.map((p) => [L.URLS.threadSearch(p.participant), L.plantedThreadSearch(p)])) };
}

let r: Rig;
afterEach(async () => { await r.close(); });
const data = (...p: string[]) => join(r.config.dataDir, ...p);
const withStore = async <T>(fn: (s: Store) => T): Promise<T> => { const s = new Store(data('store.sqlite'), await storeKey(r.secrets)); try { return fn(s); } finally { s.close(); } };
const idOf = (name: string) => withStore((s) => { const it = s.rawRows().map((x) => s.get(String(x['key']))!).find((x) => x.party.name === name); return it?.itemId ?? null; });
async function forget(args: string[], h = 1): Promise<{ code: number; out: string }> {
  const file = join(r.dir, 'edge-config.json');
  // The config as a file: what `rig` parsed.
  writeFileSync(file, JSON.stringify(r.config));
  let out = '';
  const code = await main(['forget', ...args, '--config', file], { out: (s) => { out += s; }, err: (s) => { out += s; }, secrets: () => r.secrets, now: at(h) });
  return { code, out };
}
const everyFile = (dir: string): string => readdirSync(dir, { withFileTypes: true }).map((d) => (d.isDirectory() ? everyFile(join(dir, d.name)) : readFileSync(join(dir, d.name), 'latin1'))).join('\n');
/** One sweep that stores and posts both conversations, then kept pages and copies as the other commands leave them. */
async function start(): Promise<{ ada: string; ben: string }> {
  r = await rig({ scenario: { pages: pages([ADA, BEN]) }, config: { reads: { maxPages: 3, maxThreads: 4 } }, api: { erased: [] } });
  await r.run(MSG, { now: () => NOW });
  mkdirSync(data('corpus', 'threads-1'), { recursive: true });
  mkdirSync(data('captures', '20261213T170000Z-abcdef'), { recursive: true });
  writeFileSync(data('corpus', 'threads-1', '001.json'), JSON.stringify({ read: { pageText: 'a page of ADA  Madeup' } }));
  writeFileSync(data('corpus', 'threads-1', '002.json'), JSON.stringify({ read: { pageText: 'a page of Ben Sample' } }));
  writeFileSync(data('captures', '20261213T170000Z-abcdef', 'p.json'), JSON.stringify({ links: ADA.threadId }));
  writeFileSync(data('store.pre-subkeys-2026.sqlite'), 'copy');
  writeFileSync(data('store.sqlite.pre-abc'), 'copy');
  const [ada, ben] = [(await idOf('Ada Madeup'))!, (await idOf('Ben Sample'))!];
  expect(ada).toMatch(/-/); expect(ben).toMatch(/-/);
  r.api.opts.erased = [ada];
  return { ada, ben };
}

describe('bantuo-edge forget', () => {
  it('GUARD: --check changes nothing; then the person is gone from the store, the logs and the kept pages, and nobody else is', async () => {
    const { ada, ben } = await start();
    const adaRef = await withStore((s) => s.forgetTargets([ada]).refs[0]!);
    const logs = () => everyFile(data('settled')) + everyFile(data('runs'));
    expect(logs()).toContain(adaRef);
    expect(logs()).toContain(ADA.threadId);
    const before = await withStore((s) => s.perItemRowCounts());

    const check = await forget(['--check', ada]);
    expect(check.code, check.out).toBe(0);
    expect(check.out).toContain('1 item(s) and everything kept with them would be removed');
    expect(check.out).not.toContain('Ada');
    expect(await withStore((s) => s.perItemRowCounts())).toEqual(before);
    expect(existsSync(data('corpus', 'threads-1', '001.json'))).toBe(true);
    expect(existsSync(data('store.pre-subkeys-2026.sqlite'))).toBe(true);
    expect(logs()).toContain(adaRef);

    const done = await forget([ada], 2);
    expect(done.code, done.out).toBe(0);
    expect(await idOf('Ada Madeup')).toBeNull();
    expect(await idOf('Ben Sample')).toBe(ben);
    for (const n of [ada, adaRef, ADA.threadId, encodeURIComponent(ADA.threadId)]) expect(logs(), n).not.toContain(n);
    expect(logs()).toContain(ben);
    expect(readdirSync(data('corpus', 'threads-1'))).toEqual(['002.json']);
    expect(readdirSync(data('captures', '20261213T170000Z-abcdef'))).toEqual([]);
    expect(existsSync(data('store.pre-subkeys-2026.sqlite'))).toBe(false);
    expect(existsSync(data('store.sqlite.pre-abc'))).toBe(true);
    expect(done.out).toContain('1 store copy(ies) made at releases');
    // No row of the item in any table: Ben's rows are what is left.
    await withStore((s) => { for (const t of PER_ITEM_TABLES) expect((s as unknown as { db: { prepare(q: string): { all(): Array<{ item_key: string }> } } }).db.prepare(`select item_key from ${t}`).all().every((x) => !x.item_key.includes(adaRef)), t).toBe(true); });
    // Every settled line is still a line of JSON.
    for (const f of readdirSync(data('settled'))) for (const l of readFileSync(data('settled', f), 'utf8').split('\n').filter(Boolean)) expect(() => JSON.parse(l)).not.toThrow();
    // Again: nothing left to do, and no error.
    expect(await forget([ada], 3)).toMatchObject({ code: 0, out: expect.stringContaining('1 id(s) are not in this store') });
  });

  it('GUARD: the tombstone: the same conversation read again, with a new message, is not stored, not opened and not sent', async () => {
    const { ada } = await start();
    expect((await forget([ada])).code).toBe(0);
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN]) };
    const [reqs, reads] = [r.api.requests.length, r.log().length];
    const rep = await r.run(MSG, { now: at(4) });
    expect(rep.forgotten).toBe(1);
    expect(await idOf('Ada Madeup')).toBeNull();
    expect(r.api.requests.slice(reqs).map((q) => q.raw).join()).not.toMatch(/Ada|Never mind/);
    expect(r.log().slice(reads).some((e) => e.kind === 'reader' && e.prompt!.includes(L.URLS.threadSearch('Ada Madeup')))).toBe(false);
  });

  it('GUARD: one id the plane did not erase stops everything; so do no list, a list of another shape and a malformed id', async () => {
    const { ada, ben } = await start();
    const bytes = () => readFileSync(data('corpus', 'threads-1', '001.json'), 'utf8');
    const refused = async (args: string[], code: string) => {
      const x = await forget(args);
      expect(x.code).not.toBe(0);
      expect(x.out).toContain(code);
      expect(x.out).toContain('Nothing was removed');
      expect(await idOf('Ada Madeup')).toBe(ada);
      expect(bytes()).toContain('ADA');
    };
    await refused([ada, ben], 'NOT_ERASED');
    await refused([ada, 'nonsense'], 'BAD_ID');
    await refused([], 'NO_IDS');
    r.api.opts = { ...r.api.opts, erased: undefined } as never;
    await refused([ada], 'NO_LIST');
    expect(() => erasedIdsFrom({ itemIds: [ada, 5] })).toThrow(/could not be read/);
    expect(() => erasedIdsFrom({})).toThrow(/could not be read/);
  });

  it('GUARD: the conversation comes back under another of its refs: the person answered it ("You:"), or the other way round', async () => {
    const { ada } = await start();
    await withStore((s) => s.setSelfBaselineDone(NOW));
    expect((await forget([ada])).code).toBe(0);
    const reqs = r.api.requests.length;
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN], ['Ada Madeup']) };
    const rep = await r.run(MSG, { now: at(4) });
    expect(rep.selfRows.carded).toBe(0);
    expect(rep.forgotten).toBe(1);
    expect(await idOf('Ada Madeup')).toBeNull();
    expect(r.api.requests.slice(reqs).map((q) => q.raw).join()).not.toMatch(/Ada|Never mind/);
  });
  it('GUARD: forgotten from a "You:" row, then they write: not stored', async () => {
    r = await rig({ scenario: { pages: pages([BEN]) }, config: { reads: { maxPages: 3, maxThreads: 4 } }, api: { erased: [] } });
    await r.run(MSG, { now: () => NOW });
    await withStore((s) => s.setSelfBaselineDone(NOW));
    r.scenario = { ...r.scenario, pages: pages([ADA, BEN], ['Ada Madeup']) };
    expect((await r.run(MSG, { now: at(1) })).selfRows.carded).toBe(1);
    const ada = (await idOf('Ada Madeup'))!;
    r.api.opts.erased = [ada];
    expect((await forget([ada], 2)).code).toBe(0);
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN]) };
    const rep = await r.run(MSG, { now: at(5) });
    expect(rep.forgotten).toBe(1);
    expect(await idOf('Ada Madeup')).toBeNull();
  });

  it('GUARD: two rows of the same name: neither is stored (which one is the forgotten person is a guess), and the summary says so', async () => {
    const { ada } = await start();
    expect((await forget([ada])).code).toBe(0);
    const other = pane('Ada Madeup', 'ACoAAMadeUpMemberIdForTestsOth3456789ef', '2-dGhyZWFkLWM=', 'Hello, we have not met.');
    r.scenario = { ...r.scenario, pages: pages([other, ADA, BEN]) };
    const reqs = r.api.requests.length;
    const rep = await r.run(MSG, { now: at(4) });
    expect(rep.forgotten).toBe(2);
    expect(await idOf('Ada Madeup')).toBeNull();
    expect(r.api.requests.slice(reqs).map((q) => q.raw).join()).not.toMatch(/Ada|eleventh/);
  });

  it('GUARD: nothing outside the data folder is touched through a link, and the odd file does not block the command for good', async () => {
    const { ada } = await start();
    const out = join(r.dir, 'out'); mkdirSync(out);
    writeFileSync(join(out, 'notes.json'), JSON.stringify({ t: 'Ada Madeup' }));
    symlinkSync(out, data('corpus', 'evil'));
    const x = await forget([ada]);
    expect([x.code, existsSync(join(out, 'notes.json'))]).toEqual([1, true]);
    expect(x.out).toContain(join('corpus', 'evil'));
    unlinkSync(data('corpus', 'evil'));
    // What the edge never makes, but a rerun must not trip over: folders with a file's name, and a record nested too deep to walk.
    mkdirSync(data('corpus', 'threads-1', 'x.json')); mkdirSync(data('store.pre-subkeys-z.sqlite'));
    writeFileSync(data('runs', 'deep.json'), `${'['.repeat(100_000)}"${ada}"${']'.repeat(100_000)}`);
    writeFileSync(data('settled', `a.jsonl.forget-${'0'.repeat(16)}.tmp`), 'left by a stop');
    const y = await forget([ada], 2);
    expect(y.code, y.out).toBe(0);
    expect(readFileSync(data('runs', 'deep.json'), 'utf8')).not.toContain(ada);
    expect(readdirSync(data('settled')).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(await idOf('Ada Madeup')).toBeNull();
  });

  it('GUARD: kept pages: a two-character name counts where it is a whole name; "Ada" is not in "Adam"; the reports of simulate go too', async () => {
    const { ada } = await start();
    const put = (f: string, t: string) => { writeFileSync(data('corpus', 'threads-1', f), t); return f; };
    put('simulate-1.html', '<p>quotes the page that goes</p>');
    mkdirSync(data('corpus', 'threads-2'));
    writeFileSync(data('corpus', 'threads-2', 'simulate-2.html'), '<p>O&#39;Ada Madeup &amp; co</p>');
    writeFileSync(data('corpus', 'threads-2', 'simulate-3.html'), '<p>Ada Madeupson</p>');
    put('003.json', JSON.stringify({ t: 'Ada Madeupson, somebody else' }));
    expect((await forget([ada])).code).toBe(0);
    expect(readdirSync(data('corpus', 'threads-1'))).toEqual(['002.json', '003.json']);
    expect(readdirSync(data('corpus', 'threads-2'))).toEqual(['simulate-3.html']);
  });
  it('a two-character Chinese name is searched for; a two-letter Latin one is not, and that is said', async () => {
    const { ada, ben } = await start();
    writeFileSync(data('captures', '20261213T170000Z-abcdef', 'q.json'), JSON.stringify({ t: '今天王偉說' }));
    writeFileSync(data('corpus', 'threads-1', 'simulate-9.html'), '<p>Mo D&#39;Example</p>');
    const plan = await withStore((s) => {
      const f = s.forgetTargets([ada, ben]);
      const fake = Object.assign(Object.create(s) as Store, { forgetTargets: () => ({ ...f, names: ['王偉', 'Al', "Mo D'Example"], people: [], threads: [] }) });
      return forgetItems(fake, r.config.dataDir, [ada], { apply: false, now: NOW, ref: () => 'x' });
    });
    expect([plan.captureFiles, plan.namesNotSearched, plan.corpusFiles]).toEqual([1, 1, 1]); // the report shows the name escaped
    expect(forgetText(plan, false)).toContain('too short to search');
  });

  it('GUARD: a plane restored from before the person\'s first item cannot list them; what it refused as erased can be forgotten', async () => {
    const { ada, ben } = await start();
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN]) };
    expect((await r.run(MSG, { now: at(2) })).partyRefused).toEqual({ ERASED: 1 });
    r.api.opts.erased = [];
    expect((await forget([ben], 3)).out).toContain('NOT_ERASED');
    expect((await forget(['--refused', ben], 3)).code).not.toBe(0);
    const seen = await forget(['--check', '--refused'], 3);
    expect(seen.out).toMatch(/items the plane refused as erased:\n  [0-9a-f-]{36}\n/);
    expect((await forget(['--refused'], 3)).code).toBe(0);
    expect([await idOf('Ada Madeup'), await idOf('Ben Sample')]).toEqual([null, ben]);
    expect((await forget(['--refused'], 4)).out).toContain('NONE_REFUSED');
    void ada;
  });

  it('GUARD: another process reading the store: the old bytes are still owed, and it is said', async () => {
    const { ada } = await start();
    const reader = new DatabaseSync(data('store.sqlite'), { readOnly: true });
    reader.exec('begin'); reader.prepare('select count(*) from item').get();
    try {
      const x = await forget([ada]);
      expect(x.code).toBe(0);
      expect(x.out).toContain('the store file is busy');
    } finally { reader.exec('rollback'); reader.close(); }
    await withStore(() => undefined);
    expect(await withStore((s) => s.scrubOwed())).toBe(false);
  });

  it('GUARD: capture-threads neither opens nor keeps a forgotten person, from the list or by name; without the store key it reads nothing', async () => {
    const { ada } = await start();
    expect((await forget([ada])).code).toBe(0);
    r.scenario = { ...r.scenario, pages: pages([ADA, BEN], ['Ada Madeup', 'Ben Sample']) };
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const file = join(r.dir, 'edge-config.json');
    writeFileSync(join(r.dir, 'names.txt'), 'Ada Madeup\nBen Sample\n');
    writeFileSync(join(r.dir, 'lower.txt'), 'ada madeup\n');
    const cap = async (args: string[], secrets = r.secrets) => {
      let out = '';
      await main(['capture-threads', '--attended', '--keep-until', '2026-12-20', ...args, '--config', file], { out: (s) => { out += s; }, err: (s) => { out += s; }, secrets: () => secrets, now: at(2), backupExclude: () => ({ status: 'excluded' }) });
      return out;
    };
    const opened = () => r.log().filter((e) => e.kind === 'reader' && e.prompt!.includes(L.URLS.threadSearch('Ada Madeup'))).length;
    const before = opened();
    for (const args of [[], ['--names', join(r.dir, 'names.txt')], ['--names', join(r.dir, 'lower.txt')]]) expect(await cap(args)).toContain('a person you had forgotten');
    expect(opened()).toBe(before);
    const n = r.log().length;
    expect(await cap([], { get: async () => null, set: async () => undefined } as never)).toContain('could not say who was forgotten');
    expect(r.log().length).toBe(n);
  });

  it('GUARD: a member id in an encoded link, a name that runs into the time, a Thai name inside Thai text: found', async () => {
    const { ada } = await start();
    const f = data('captures', '20261213T170000Z-abcdef', 'q.json');
    const found = async (t: string, over: object) => {
      writeFileSync(f, JSON.stringify({ t }));
      return withStore((s) => {
        const base = { ...s.forgetTargets([ada]), names: [], people: [], threads: [], ...over };
        return forgetItems(Object.assign(Object.create(s) as Store, { forgetTargets: () => base }), r.config.dataDir, [ada], { apply: false, now: NOW, ref: () => 'x' }).captureFiles;
      });
    };
    expect(await found('x%2Fin%2FACoAAMadeUp12345%2F', { people: ['ACoAAMadeUp12345'] })).toBe(1);
    expect(await found('mail%3Cada@example.com%3E', { people: ['ada@example.com'] })).toBe(1);
    expect(await found('https%3A%2F%2Fx.com%2Fada_m%2Fstatus', { names: ['ada_m'] })).toBe(1);
    expect(await found('Ada Madeup9:05 AM', { names: ['Ada Madeup'] })).toBe(1);
    expect(await found('วันนี้สมชายพูดว่า', { names: ['สมชาย'] })).toBe(1);
    expect(await found('An Italian place', { names: ['Ian'] })).toBe(0);
  });

  it('GUARD: a folder that cannot be read is a failure, never an empty one; a temp file left in the data folder goes', async () => {
    const { ada } = await start();
    const left = data(`x-answered.json.forget-${'a'.repeat(16)}.tmp`);
    writeFileSync(left, 'x');
    mkdirSync(data('corpus', 'threads-3')); writeFileSync(data('corpus', 'threads-3', '1.json'), '"Ada Madeup"'); chmodSync(data('corpus', 'threads-3'), 0o000);
    try {
      const x = await forget([ada]);
      expect(x.code).toBe(1);
      expect(x.out).toContain(join('corpus', 'threads-3'));
      expect(await idOf('Ada Madeup')).toBe(ada);
    } finally { chmodSync(data('corpus', 'threads-3'), 0o700); }
    expect((await forget([ada], 2)).code).toBe(0);
    expect([existsSync(left), existsSync(data('corpus', 'threads-3', '1.json'))]).toEqual([false, false]);
  });

  it('GUARD: a forgotten person under a new name is known by the conversation, before anything of it is sent', async () => {
    const { ada } = await start();
    expect((await forget([ada])).code).toBe(0);
    r.scenario = { ...r.scenario, pages: pages([{ ...ADA2, participant: 'Ada Madeup PhD' }, BEN]) };
    const reqs = r.api.requests.length;
    const rep = await r.run(MSG, { now: at(4) });
    expect(rep.forgotten).toBe(1);
    expect(await idOf('Ada Madeup PhD')).toBeNull();
    expect(r.api.requests.slice(reqs).map((q) => q.raw).join()).not.toMatch(/Ada|Never mind/);
  });

  it('GUARD: --refused takes only what the plane still refuses: not an item it took later, nor one another item\'s answer named', async () => {
    const { ada, ben } = await start();
    await withStore((s) => {
      const key = s.forgetTargets([ada]).keys[0]!;
      s.noteErasedSaid(ada);
      expect([s.erasedSaid(), s.idOfAnother(key, ada), s.idOfAnother(key, ben)]).toEqual([[ada], false, true]);
    });
    r.api.opts.erased = [];
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN]) };
    await r.run(MSG, { now: at(2) }); // taken
    expect((await forget(['--refused'], 3)).out).toContain('NONE_REFUSED');
    expect(await idOf('Ada Madeup')).toBe(ada);
  });
  it.each([['another item\'s id', 'ben'], ['no id at all', 'linkedin']])('GUARD: a refusal that names %s is not believed', async (_, says) => {
    const { ada, ben } = await start();
    r.api.opts = { ...r.api.opts, erasedAs: says === 'ben' ? ben : says } as never;
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN]) };
    expect((await r.run(MSG, { now: at(2) })).partyRefused).toEqual({ ERASED: 1 });
    expect((await forget(['--refused'], 3)).out).toContain('NONE_REFUSED');
    expect(await idOf('Ben Sample')).toBe(ben);
    void ada;
  });

  it('GUARD: while a sweep holds the lock nothing is removed', async () => {
    const { ada } = await start();
    const lock = acquireSweepLock(r.config.dataDir, at(1)());
    expect(lock.ok).toBe(true);
    try { expect((await forget([ada])).code).not.toBe(0); } finally { if (lock.ok) lock.release(); }
    expect(await idOf('Ada Madeup')).toBe(ada);
  });

  it('GUARD: a row that changed after it was sent has lost its id; the plane\'s ERASED gives it back, and forget then finds it', async () => {
    const { ada } = await start();
    r.scenario = { ...r.scenario, pages: pages([ADA2, BEN]) };
    const rep = await r.run(MSG, { now: at(2) });
    expect(rep.partyRefused).toEqual({ ERASED: 1 });
    expect(await idOf('Ada Madeup')).toBe(ada);
    const done = await forget([ada], 3);
    expect(done.out).toContain('1 item(s) and everything kept with them removed');
    expect(await idOf('Ada Madeup')).toBeNull();
  });

  it('GUARD: a file that cannot be cleaned leaves the store as it was, so the command can be run again', async () => {
    const { ada } = await start();
    const f = readdirSync(data('settled')).find((x) => readFileSync(data('settled', x), 'utf8').includes(ada))!;
    // The log is a link: what it points at is not ours to change, and it was not cleaned.
    const outside = join(r.dir, 'outside.jsonl');
    renameSync(data('settled', f), outside); symlinkSync(outside, data('settled', f));
    const was = readFileSync(outside, 'utf8');
    const x = await forget([ada]);
    expect(x.code).toBe(1);
    expect(x.out).toContain('COULD NOT');
    expect(x.out).toContain(join('settled', f)); // which one
    expect(readFileSync(outside, 'utf8')).toBe(was);
    expect(await idOf('Ada Madeup')).toBe(ada);
  });

  it('GUARD: while a request naming the item still waits for its answer, nothing is removed: a resend would put the item back', async () => {
    const { ada } = await start();
    await withStore((s) => { s.enableWitness(); s.putPending('p1', 1, '/v1/rulings', { rulings: [{ itemId: ada }] }, NOW.toISOString()); });
    const x = await forget([ada]);
    expect(x.out).toContain('REQUEST_OPEN');
    expect(await idOf('Ada Madeup')).toBe(ada);
    await withStore((s) => s.dropPending('p1'));
    expect((await forget([ada])).code).toBe(0);
  });

  it('GUARD: a tombstone still holds after the store\'s keys are upgraded (it is made under a key the upgrade leaves alone)', async () => {
    const { ada } = await start();
    const key = await withStore((s) => s.forgetTargets([ada]).keys[0]!);
    expect((await forget([ada])).code).toBe(0);
    expect(await withStore((s) => s.isForgotten(key))).toBe(true);
    const db = new DatabaseSync(data('store.sqlite'));
    db.exec(`update store_meta set v = '1' where k = 'key_scheme'`); db.close();
    expect(await withStore((s) => [s.keyScheme(), s.isForgotten(key)])).toEqual([1, true]);
  });

  it('ids are read as they are pasted; a list loses the entry that names an item, whole', async () => {
    r = await rig();
    const [a, b] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
    expect(parseItemIds([`${a}\n${b},`, a.toUpperCase()])).toEqual([a, b]);
    expect(without({ items: [{ id: a, spans: ['x'] }, { id: b }], n: 1, [a]: 2, url: `x/${a}` }, [a])).toEqual({ items: [{ id: b }], n: 1, url: null });
  });
});
