import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { linkedin } from '@bantuo/packs';
import { CORPUS_KIND, CORPUS_MANIFEST, corpusRoot, deleteExpiredCorpora } from '../src/captures.ts';
import { main } from '../src/cli.ts';
import { cutPoints, scheduleCuts, simulate } from '../src/simulate.ts';
import { NO_RULES, rig, type Rig } from './harness.ts';

// 12/13 (founder): `simulate` runs the edge's offline pipeline (extractor, ruler, drafter) over a kept thread corpus, cut
// at each message of the other person the person answered, and sets the draft beside what he actually sent. Every page
// here is synthetic; every name, text, slug and thread id is made up (`madeup-`, `.example`).

const L = linkedin;
type Pane = Parameters<typeof L.plantedThreadSearch>[0];
const pane = (name: string, n: number, messages: Pane['messages']): Pane => ({
  participant: name, slug: `madeup-${name.toLowerCase().replace(/[^a-z]+/g, '-')}-s${n}`, headline: `Madeup role ${n} at Contoso Example`, threadId: `2-bWFkZXVwLXNpbXVsYXRl${n}`, messages,
});

const ADA_ACTUAL_1 = 'The morning sweep wrote it. I can send the exact ledger line tonight.';
const ADA_ACTUAL_2a = 'Sent it over just now.';
const ADA_ACTUAL_2b = 'Tell me if the depot copy differs from it.';
/** Ada: other, you, other, you, you, other (open). Cut points 0, 2 and 5. */
const ADA = pane('Ada Madeup', 1, [
  { from: 'other', day: 'NOV 30', time: '4:44 PM', text: 'Which of your sweeps wrote the ledger line for the eleventh?' },
  { from: 'self', day: 'NOV 30', time: '6:06 PM', text: ADA_ACTUAL_1 },
  { from: 'other', day: 'DEC 1', time: '3:33 AM', text: 'Please do, before our review at the depot.' },
  { from: 'self', day: 'DEC 1', time: '9:15 AM', text: ADA_ACTUAL_2a },
  { from: 'self', day: 'DEC 1', time: '9:16 AM', text: ADA_ACTUAL_2b },
  { from: 'other', day: 'DEC 2', time: '1:01 PM', text: 'They match. Shall we close the orchard item then?' },
]);
const BEN_ACTUAL = 'Yes, the second half is still open to change until Friday.';
/** Ben: other, other, you, other (open). Cut points 1 and 3 (message 0 is followed by the other person again). */
const BEN = pane('Ben Invented', 2, [
  { from: 'other', day: 'NOV 20', time: '1:11 PM', text: 'Got it, thank you for the granary notes.' },
  { from: 'other', day: 'NOV 20', time: '1:12 PM', text: 'Is the second half still open to change?' },
  { from: 'self', day: 'NOV 20', time: '2:12 PM', text: BEN_ACTUAL },
  { from: 'other', day: 'NOV 21', time: '8:08 AM', text: 'Thanks, I will send our edits on Thursday.' },
]);

const NOW = new Date(2026, 11, 13, 10, 0, 0);
const KEEP = '2026-12-20';

function writeCorpus(dir: string, panes: Pane[], how: 'row' | 'name' = 'row'): void {
  mkdirSync(dir, { recursive: true });
  panes.forEach((p, i) => {
    const last = p.messages[p.messages.length - 1]!;
    const page = {
      kind: 'bantuo-thread-corpus-page', version: 1, index: i + 1, pageId: `thread-search:ref-${i + 1}`, readAt: NOW.toISOString(),
      target: { itemRef: `ref-${i + 1}`, sender: p.participant, preview: how === 'name' ? '' : last.text.split('\n')[0]!, selfProfile: L.PLANTED_SELF.slug, bound: false },
      ...(how === 'name' ? { byName: true } : {}),
      read: { ...L.plantedThreadSearch(p), links: L.plantedThreadSearch(p).links ?? null, navigateResult: L.plantedThreadSearch(p).navigateResult ?? null }, structureReads: 1,
    };
    writeFileSync(join(dir, `${String(i + 1).padStart(3, '0')}.json`), JSON.stringify(page));
  });
  writeFileSync(join(dir, CORPUS_MANIFEST), JSON.stringify({ kind: CORPUS_KIND, version: 1, created: NOW.toISOString(), keepUntil: KEEP, expiresAt: new Date(2026, 11, 21).toISOString(), conversations: panes.length }));
}

/** What must never be on standard output: every name, text, slug, headline and id of the planted panes. */
const SECRETS = (panes: Pane[]) => panes.flatMap((p) => [p.participant, p.slug, p.headline, p.threadId, ...p.messages.map((m) => m.text)])
  .concat(['madeup-', 'Contoso', L.PLANTED_SELF.name, L.PLANTED_SELF.slug, 'FAKE-DRAFT']);

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const setup = async () => {
  r = await rig({ config: { draft: { enabled: true, rules: NO_RULES } } });
  writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
  // Where `capture-threads` keeps a corpus: under the data folder's corpus root (the folder it excludes from backups).
  const corpus = join(corpusRoot(r.config.dataDir), 'threads-20261213T100000Z-madeup');
  writeCorpus(corpus, [ADA, BEN]);
  return { rig: r, corpus };
};

describe('simulate: cut points', () => {
  it('takes the other person\'s message whose next message is the person\'s own, and the open turn; --turns last takes the newest only', () => {
    const sp = (s: string) => [...s].map((c) => ({ speaker: c === 'o' ? 'other' as const : 'self' as const }));
    expect(cutPoints(sp('ososso'))).toEqual([0, 2, 5]);
    expect(cutPoints(sp('ooso'))).toEqual([1, 3]);
    expect(cutPoints(sp('oos'))).toEqual([1]);
    expect(cutPoints(sp('sss'))).toEqual([]);
    expect(cutPoints(sp('ososso'), 'last')).toEqual([5]);
  });
  it('runs each conversation newest first, round-robin, so a limit spreads over conversations', () => {
    expect(scheduleCuts([[0, 2, 5], [1, 3]])).toEqual([{ c: 0, k: 5 }, { c: 1, k: 3 }, { c: 0, k: 2 }, { c: 1, k: 1 }, { c: 0, k: 0 }]);
  });
});

describe('simulate: the offline pipeline over a planted corpus', () => {
  it('runs extractor, ruler and drafter per cut point; the report holds the ruling, the draft and the actual next message; nothing reaches the plane', async () => {
    const { rig: g, corpus } = await setup();
    const rep = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW });
    expect(rep.status).toBe('ok');
    expect(rep.conversations).toBe(2);
    expect(rep.cutPoints).toBe(5);
    expect(rep.ran).toBe(5);
    expect(rep.rows.map((x) => [x.conversation, x.k])).toEqual([[1, 5], [2, 3], [1, 2], [2, 1], [1, 0]]);
    // The actual next messages: the person's own run after k.
    const at = (c: number, k: number) => rep.rows.find((x) => x.conversation === c && x.k === k)!;
    expect(at(1, 2).actual.map((m) => m.text)).toEqual([ADA_ACTUAL_2a, ADA_ACTUAL_2b]);
    expect(at(1, 0).actual.map((m) => m.text)).toEqual([ADA_ACTUAL_1]);
    expect(at(2, 1).actual.map((m) => m.text)).toEqual([BEN_ACTUAL]);
    expect(at(1, 5).actual).toEqual([]);
    // The model saw the conversation up to k and nothing after it.
    expect(at(1, 2).messages).toHaveLength(3);
    const drafters = g.log().filter((e) => e.kind === 'drafter');
    expect(drafters.length).toBe(rep.drafts);
    expect(rep.drafts).toBeGreaterThan(0);
    const cut0 = drafters.find((e) => e.prompt!.includes('Which of your sweeps') && !e.prompt!.includes('Please do'))!;
    expect(cut0.prompt).not.toContain(ADA_ACTUAL_1);
    // Every step is the sweep's own locked-down command line (the ruler on the frozen rules server).
    const ruler = g.log().find((e) => e.kind === 'ruler')!;
    expect(ruler.args).toContain('--strict-mcp-config');
    expect(ruler.args![ruler.args!.indexOf('--mcp-config') + 1]).toMatch(/mcp-rules-replay\.json$/);
    // Nothing to the plane.
    expect(g.api.requests).toHaveLength(0);
    // The report: private, and holding the ruling, the draft and the actual reply.
    const file = rep.out!;
    expect(dirname(file)).toBe(corpus);
    expect(basename(file)).toMatch(/^simulate-.+\.html$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const html = readFileSync(file, 'utf8');
    expect(html).toContain('Ruling:');
    expect(html).toContain('FAKE-DRAFT');
    expect(html).toContain(ADA_ACTUAL_2b);
    expect(html).toContain(BEN_ACTUAL);
    expect(html).toMatch(/Draft vs actual:<\/b> (as-written|edited|rewritten)-like/);
    expect(Object.values(rep.diff).reduce((a, b) => a + (b ?? 0), 0)).toBe(rep.rows.filter((x) => x.draft && x.actual.length).length);
    // No store was opened or written.
    expect(readdirSync(g.config.dataDir)).toEqual(['corpus']);
    expect(readdirSync(corpusRoot(g.config.dataDir))).toEqual([basename(corpus)]);
  });

  it('the report lives inside the corpus folder, so it is deleted with the corpus at its keep-until date (review of #12601)', async () => {
    const { rig: g, corpus } = await setup();
    const rep = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, limit: 1 });
    expect(existsSync(rep.out!)).toBe(true);
    // The report does not count as a conversation, and a second run reads the corpus as before.
    const again = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, limit: 0 });
    expect(again.conversations).toBe(2);
    // Before the date nothing goes; after it the corpus goes, report and all.
    expect(deleteExpiredCorpora(g.config.dataDir, NOW)).toEqual([]);
    expect(deleteExpiredCorpora(g.config.dataDir, new Date(2026, 11, 21, 0, 0, 1))).toEqual([corpus]);
    expect(existsSync(rep.out!)).toBe(false);
    expect(existsSync(again.out!)).toBe(false);
  });

  it('reads a --names corpus (history: no list row; the person or the other side wrote last) as replay-threads does, not as a plain read', async () => {
    r = await rig({ config: { draft: { enabled: true, rules: NO_RULES } } });
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const corpus = join(corpusRoot(r.config.dataDir), 'threads-20261213T100000Z-madeup-names');
    /** Cy: other, you (the person wrote last). Cut point 0. */
    const CY = pane('Cy Fictiva', 3, [
      { from: 'other', day: 'NOV 10', time: '9:09 AM', text: 'Could you share the silo checklist with our team?' },
      { from: 'self', day: 'NOV 10', time: '11:11 AM', text: 'Attached it here, the second page is the new one.' },
    ]);
    writeCorpus(corpus, [ADA, BEN, CY], 'name');
    const rep = await simulate({ config: r.config, corpusDir: corpus, now: () => NOW, limit: 0 });
    expect(rep.status).toBe('ok');
    expect(rep.unread).toEqual({});
    expect(rep.cutPoints).toBe(6);
  });

  it('--limit bounds the cut points and so the model calls; --turns last takes one per conversation', async () => {
    const { rig: g, corpus } = await setup();
    const rep = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, limit: 2 });
    expect(rep.ran).toBe(2);
    expect(rep.overLimit).toBe(3);
    expect(rep.modelCalls).toBeLessThanOrEqual(8);
    const last = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, turns: 'last' });
    expect(last.rows.map((x) => [x.conversation, x.k])).toEqual([[1, 5], [2, 3]]);
  });

  it('an extractor answer that does not fit the schema is tried once more, as the sweep does; two in a row skip the cut point', async () => {
    const { rig: g, corpus } = await setup();
    const when = 'Shall we close the orchard item';
    g.scenario = { ...g.scenario, extractor: { cases: [{ when, nth: 1, raw: 'not an answer' }] } };
    writeFileSync(join(g.dir, 'scenario.json'), JSON.stringify(g.scenario));
    const once = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, limit: 1 });
    expect(once.skipped).toEqual({});
    expect(once.errors).toEqual({ 'extractor:EXTRACT_INVALID': 1 });
    expect(once.drafts).toBe(1);
    g.scenario = { ...g.scenario, extractor: { cases: [{ when, raw: 'not an answer' }] } };
    writeFileSync(join(g.dir, 'scenario.json'), JSON.stringify(g.scenario));
    const twice = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, limit: 1 });
    expect(twice.skipped).toEqual({ extractFailed: 1 });
    expect(twice.errors).toEqual({ 'extractor:EXTRACT_INVALID': 2 });
  });

  it('a ruling that wants no reply makes no draft, and says so', async () => {
    const { rig: g, corpus } = await setup();
    g.scenario = { ...g.scenario, ruler: { decisionTypes: { dm: 'linkedin.dm.skip' } } };
    writeFileSync(join(g.dir, 'scenario.json'), JSON.stringify(g.scenario));
    const rep = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW });
    expect(rep.drafts).toBe(0);
    expect(rep.dropped.notReply).toBe(5);
    expect(g.log().filter((e) => e.kind === 'drafter')).toHaveLength(0);
  });

  it('the CLI prints counts only: no name, message, slug or draft text', async () => {
    const { rig: g, corpus } = await setup();
    const file = join(g.dir, 'edge-config.json');
    writeFileSync(file, JSON.stringify(g.config));
    let out = '', err = '';
    const code = await main(['simulate', corpus, '--limit', '3', '--config', file], { out: (s) => { out += s; }, err: (s) => { err += s; }, now: () => NOW });
    expect(err).toBe('');
    expect(code).toBe(0);
    expect(out).toContain('simulate: ok');
    expect(out).toMatch(/cut points: 5; run 3; over --limit 2/);
    expect(out).toContain('sent to the plane: nothing');
    for (const s of SECRETS([ADA, BEN])) expect(out, s).not.toContain(s);
    expect(g.api.requests).toHaveLength(0);
    // A bad option is a usage error, and runs nothing.
    const bad = await main(['simulate', corpus, '--turns', 'some', '--config', file], { out: () => {}, err: () => {}, now: () => NOW });
    expect(bad).toBe(64);
    // There is no --out: the report goes only inside the corpus folder.
    const out2 = await main(['simulate', corpus, '--out', join(g.dir, 'elsewhere.html'), '--config', file], { out: () => {}, err: () => {}, now: () => NOW });
    expect(out2).toBe(64);
    expect(existsSync(join(g.dir, 'elsewhere.html'))).toBe(false);
  });

  it('refuses a corpus past its keep-until date, and runs nothing', async () => {
    const { rig: g, corpus } = await setup();
    const rep = await simulate({ config: g.config, corpusDir: corpus, now: () => new Date(2027, 0, 5) });
    expect(rep.status).toBe('refused');
    expect(g.log()).toHaveLength(0);
  });
});

describe('simulate: campaign context (12/19)', () => {
  const INVITE = 'https://example.org/join';
  const campaign = { markers: ['Placeholdr'], inviteLinks: [INVITE], ownLinks: [], optInPhrases: ['count me in'], stages: { invited: 'SIM-INVITED-8K Answer first.', optedIn: 'SIM-OPTED-8K Give the link again.' } };
  /** Cara: you (invite), other, you (actual, link again), other, you (actual, no link), other (open). */
  const CARA = pane('Cara Madeup', 3, [
    { from: 'self', day: 'NOV 30', time: '4:44 PM', text: `Here is the list: ${INVITE}?c=ca1`, url: `${INVITE}?c=ca1` },
    { from: 'other', day: 'NOV 30', time: '6:06 PM', text: 'count me in' },
    { from: 'self', day: 'DEC 1', time: '9:15 AM', text: `Great, the link again: ${INVITE}?c=ca1`, url: `${INVITE}?c=ca1` },
    { from: 'other', day: 'DEC 1', time: '9:30 AM', text: 'Done, signed.' },
    { from: 'self', day: 'DEC 1', time: '9:45 AM', text: 'Thanks!' },
    { from: 'other', day: 'DEC 2', time: '1:01 PM', text: 'When does it start?' },
  ]);

  it('--campaign-only runs only answered cut points the campaign places; counts by stage and link agreement', async () => {
    r = await rig({ config: { draft: { enabled: true, rules: NO_RULES, campaign } }, scenario: { drafter: { draft: `Welcome. Your link: ${INVITE}?c=ca1`, claims: [], wants: 'w', stands: 's' } } });
    writeFileSync(join(r.dir, 'scenario.json'), JSON.stringify(r.scenario));
    const corpus = join(corpusRoot(r.config.dataDir), 'threads-20261213T100000Z-madeup');
    writeCorpus(corpus, [ADA, CARA]);
    const rep = await simulate({ config: r.config, corpusDir: corpus, now: () => NOW, campaignOnly: true });
    // Ada has no campaign; Cara's open turn has no actual reply; at cut point 3 he had already sent the link again after her
    // opt-in, so the stage is done (review of #13004, S1): only cut point 1 runs.
    expect(rep.rows.map((x) => [x.conversation, x.k])).toEqual([[2, 1]]);
    expect(rep.rows.every((x) => x.stage === 'optedIn')).toBe(true);
    expect(rep.campaign!.stages).toEqual({ optedIn: 1 });
    const c = rep.campaign!.drafts['optedIn']!;
    expect(c).toMatchObject({ drafts: 1, draftInvite: 1, actualInvite: 1, bothInvite: 1, sameInvite: 1 });
    const prompts = r.log().filter((e) => e.kind === 'drafter').map((e) => e.prompt!);
    expect(prompts.every((p) => p.includes('SIM-OPTED-8K'))).toBe(true);
  });

  it('--campaign-only without draft.campaign is refused, and runs nothing', async () => {
    const { rig: g, corpus } = await setup();
    const rep = await simulate({ config: g.config, corpusDir: corpus, now: () => NOW, campaignOnly: true });
    expect(rep.status).toBe('refused');
    expect(rep.modelCalls).toBe(0);
  });
});
