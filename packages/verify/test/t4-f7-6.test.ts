import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { idem, WITNESS_HELLO_ROUTE, witnessRulingDigest, type ChainedEvent, type Hex256, type PackManifest, type ReceiptsEntry, type ReceiptsFile } from '@bantuo/core';
import { CUT_CLOCKS_ALLOWANCE_DAYS, CUT_FRESH_DAYS, cutEdgeProblem, longestDueDaysOf } from '../src/cut.ts';
import { parseExport, SUPPORTED_FORMAT_VERSIONS } from '../src/export-file.ts';
import { parseReceipts } from '../src/receipts-file.ts';
import { exitCode, formatReport, VERIFIER_VERSION, verifyText, type Report } from '../src/report.ts';
import { FINDING_CODES } from '../src/walk.ts';
import { WITNESS_FAIL_CODES, WITNESS_FAIL_MEANING, WITNESS_FAIL_WHY_MEANING, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_MEANING } from '../src/witness.ts';
import { at, contentOf, DAY, DM_REPLY, DM_SKIP, export3, MANIFEST, PERSON, SEED_1, Story, TH } from './p5-fixture.ts';
import { draftsOf, forgedLater, receiptsFile, SEAT_B, wItemOf, Witnessed, wRidOf, type Draft, type PostDraft } from './f7-fixture.ts';
import { cutExport, writtenAt, type CutOptions } from './f7-6-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The edge as witness, piece 6, the verifier's part (0.15.0): THE CUT EXPORT (export format 5;
 * design `2026-12-09-t4-f7-piece-6-design.md`, the founder's decisions of 12/7).
 *   - the format: format 4 plus `cut`, which must name the file's last event;
 *   - every time read at the cut (`--now` set aside); a file that does not end at a week's
 *     edge fails check 3 (`CUT_NOT_AT_WEEK_EDGE`);
 *   - check 7's set-aside rule, row by row (A to H of the design), with the guard against a
 *     stretch written again and the gap row it yields to; a restore near the cut;
 *   - the age of a cut, on the edge's clock alone: fresh by, held for, unanswered for;
 *     `CUT_NOT_BOUNDED` (check 1), `CUT_HELD_BACK` and `CUT_TOO_OLD` (check 7);
 *   - what the report says first, and the lower bound before the headline.
 * NO LEDGER WRITES A CUT EXPORT YET (the next piece, behind a switch that is off): every cut
 * file here is made by the test-only cutter of `f7-6-fixture.ts` from a log built with core's
 * own functions, and every receipts file is the journal an honest edge would hold for that
 * log, with `exportedAt` set beside it. Every id, hash and time is made up. Every test marked
 * GUARD was run with its guard taken out on purpose and seen to fail (the table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
type Opts = { files?: readonly ReceiptsFile[]; now?: string; manifests?: PackManifest[]; allInstalls?: boolean };
const verify = (x: object, o: Opts = {}): Report => verifyText(JSON.stringify(x), neverGotReceipt({
  ...(o.files !== undefined && o.files.length > 0 ? { receiptsTexts: o.files.map((f) => JSON.stringify(f)) } : {}),
  ...(o.now !== undefined ? { now: o.now } : {}), ...(o.manifests !== undefined ? { manifestsText: JSON.stringify(o.manifests) } : {}), ...(o.allInstalls ? { allInstalls: true } : {}),
}));
const check = (r: Report, id: number) => r.checks.find((c) => c.id === id)!;
const c7 = (r: Report) => check(r, 7);
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const fails = (r: Report) => r.checks.filter((x) => x.status === 'fail').map((x) => [x.id, x.code]);
const dm = (r: Report) => r.measures!.kinds.find((k) => k.kind === 'dm' && k.tupleHash === TH)!.silent;
const lead = (r: Report) => formatReport(r).split('\n').filter((l) => l.startsWith('cut  '));
const age = (r: Report) => r.cut!.age!;
const GAP = (w: Witnessed): Draft => ({ kind: 'gap', at: at(w.s.t), lastReceipt: w.newest, answer: null });
const RETIRED = (w: Witnessed): Draft => ({ kind: 'retired', at: at(w.s.t), lastReceipt: w.newest, answer: null } as Draft);
const rulingEntry = (n: number, decisionType: string): ReceiptsEntry => ({
  type: 'ruling', digest: witnessRulingDigest({ rulingId: wRidOf(n), decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9, edgeChecks: [], hasDraft: false }),
  itemId: wItemOf(n), observation: 1, rulingId: wRidOf(n), contentHash: contentOf(n), tupleHash: TH as string, decisionType, answer: 'settle', edgeChecks: [],
});

/**
 * THE STORY most tests start from. Week 2 (vouched for): a hello, a shown `dm`, a silent `dm` that matched. The week
 * turns; the edge says hello: THE CUT, the last receipt before week 3's first ruling. Then week 3, which the ledger keeps
 * from the person: a silent check (hidden), and a day later one more hello. `before`: what else week 2 holds.
 */
function story(before: (w: Witnessed) => void = () => {}) {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  w.rule(w.pick(false), DM_SKIP);
  const match = w.pick(true);
  expect(w.rule(match, DM_REPLY).silent).toBe(true);
  w.outcome(match, 'replied', 'thread', ['reply']);
  before(w);
  w.s.turn();
  w.hello();
  const cut = w.events().at(-1)!.seq;
  /** The story's minute at the cut, and the rows the record held then. */
  const cutT = w.s.t;
  const rowsAtCut = w.rows.length;
  w.s.tick(60);
  const hidden = w.pick(true);
  expect(w.rule(hidden, DM_REPLY).silent).toBe(true);
  w.s.tick(DAY);
  w.hello();
  return { w, cut, cutT, rowsAtCut, match, hidden };
}
/** The cut file of a story and the receipts file written `days` after the cut, verified. */
const told = (s: ReturnType<typeof story>, days: number, o: Opts & CutOptions = {}) =>
  verify(cutExport(s.w.events(), s.cut, o), { ...o, files: [writtenAt(s.w.file(), at(s.cutT + days * DAY)), ...(o.files ?? [])] });

// ── The format ───────────────────────────────────────────────────────────────────────────────

describe('format 5: format 4 plus `cut`, which names the file\'s last event', () => {
  it('the version is 0.17.0, format 5 is read, and the new codes are in the closed lists with fixed words', () => {
    expect(VERIFIER_VERSION).toBe('0.23.0');
    expect([...SUPPORTED_FORMAT_VERSIONS]).toEqual([1, 2, 3, 4, 5]);
    expect(FINDING_CODES as readonly string[]).toContain('CUT_NOT_AT_WEEK_EDGE');
    expect(WITNESS_FAIL_CODES as readonly string[]).toContain('CUT_TOO_OLD');
    expect(WITNESS_PARTIAL_CODES as readonly string[]).toEqual(expect.arrayContaining(['CUT_HELD_BACK', 'CUT_NOT_BOUNDED']));
    expect(WITNESS_PARTIAL_MEANING.CUT_HELD_BACK).toMatch(/^this export is CUT.*FIRST: download the export again/);
    // Fix rounds 2 and 3 of 6f (H3): the short meaning names no date the card must have opened before, and an open card does not by itself clear the ledger.
    expect(WITNESS_PARTIAL_MEANING.CUT_HELD_BACK).toContain('Look at your queue for an OPEN spot-check card, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open: look there too): it may have opened weeks after the receipt was given, so its own date does not matter. Answer or decline every open one and export again. If none is open, or the export still ends before that receipt after you have answered or declined every open one, the ledger is withholding more than its rules allow');
    expect(WITNESS_PARTIAL_MEANING.CUT_HELD_BACK).not.toMatch(/opened before|Only if no such card is open/);
    expect(longestDueDaysOf()).toBe(14);
    expect(CUT_FRESH_DAYS).toBe(54);
  });

  it('GUARD (the longest a published card stays open is the pack\'s own number): the verifier\'s pinned number is the largest `dueDays` the pack declares (0.3.0 keeps the due days of 0.2.0)', async () => {
    const real = await vi.importActual<typeof import('../src/manifest-list.ts')>('../src/manifest-list.ts');
    // The pack's source, read as text (the verifier does not depend on the packs package).
    const src = readFileSync(new URL('../../packs/src/linkedin/manifest.ts', import.meta.url), 'utf8');
    const published = src.slice(src.indexOf('export const LINKEDIN_MANIFEST_0_3_0'), src.indexOf('export const LINKEDIN_OUTCOMES'));
    const due = [...published.matchAll(/dueDays: (\d+),/g)].map((m) => Number(m[1]));
    expect(due.length).toBeGreaterThan(0);
    // X 0.1.0 (on the list since 0.23.0): its kinds' due days never widen the number.
    const xSrc = readFileSync(new URL('../../packs/src/x/manifest.ts', import.meta.url), 'utf8');
    due.push(...[...xSrc.matchAll(/dueDays: (\d+),/g)].map((m) => Number(m[1])));
    expect(due.length).toBeGreaterThan(1);
    expect(real.ACCEPTED_LONGEST_DUE_DAYS).toBe(Math.max(...due));
    // A manifest that declares no due days gets core's default (7), which never widens the published 14.
    expect(longestDueDaysOf([{ ...MANIFEST, kinds: MANIFEST.kinds.map(({ dueDays: _d, answers: _a, ...k }) => k) }])).toBe(14);
  });

  it('GUARD (`cut` equals the last event): a file whose `cut` names another event, another hash or another time is refused, and so is a format-5 file with no `cut` or no event', () => {
    const s = story();
    const good = cutExport(s.w.events(), s.cut);
    expect(parseExport(JSON.stringify(good))).toMatchObject({ ok: true, file: { formatVersion: 5, cut: { seq: s.cut } } });
    for (const cut of [{ seq: s.cut - 1 }, { hash: h('another event') }, { at: at(s.cutT + 5) }]) {
      const r = verify(cutExport(s.w.events(), s.cut, { cut }));
      expect(r).toMatchObject({ ok: false, checks: [], problem: 'not a readable export: a cut export (format 5) must name its own last event as its cut, and this one does not' });
      expect(exitCode(r, true)).toBe(1);
    }
    const { cut: _c, ...noCut } = good;
    expect(verify(noCut).problem).toMatch(/^not a readable export \(formats 1, 2, 3, 4, 5\): cut: /);
    expect(verify({ ...good, events: [] }).problem).toMatch(/must name its own last event/);
    // A whole export has no place for the key, and a format this verifier does not read is still named as newer.
    expect(verify({ ...export3(s.w.events()), cut: good.cut }).problem).toMatch(/^not a readable export \(formats 1, 2, 3, 4, 5\): <root>: Unrecognized key/);
    expect(verify({ ...good, formatVersion: 6 }).problem).toBe('a newer export (format 6): this verifier reads formats 1, 2, 3, 4, 5. Update the verifier');
  });

  it('GUARD (the tables are those of the events in the file): a cut file that carries the ledger\'s stored tables, with the row of a hidden check, fails check 2', () => {
    const s = story();
    const r = verify(cutExport(s.w.events(), s.cut, { foldsOf: s.w.events() }));
    expect(check(r, 2)).toMatchObject({ status: 'fail' });
    // (The rows of week 3 and of its hidden check are in the tables and not in the events of the file.)
    expect(check(r, 2).detail).toMatch(/^\d+ row\(s\) differ; first: /);
    expect(check(verify(cutExport(s.w.events(), s.cut)), 2).status).toBe('pass');
  });
});

// ── An honest cut ────────────────────────────────────────────────────────────────────────────

describe('an honest cut file with the edge\'s receipts file', () => {
  it('GUARD (the everyday run): it passes (exit 0); the first lines say it is cut, where it ends and how old; the receipts after the cut are set aside and counted; week 2\'s match is in the counts and the hidden week is in none', () => {
    const s = story();
    const r = told(s, 2);
    expect(fails(r)).toEqual([]);
    expect(r.checks.filter((x) => x.status === 'partial').map((x) => [x.id, x.code])).toEqual([]);
    expect([r.ok, exitCode(r, false)]).toEqual([true, 0]);
    expect(r.cut).toMatchObject({ seq: s.cut, age: { stage: 'fresh', freshDays: 54, failDays: 68, files: [{ file: 1, state: 'used', fresh: true, freshByDays: 2, receiptsAfterCut: 3, heldDays: 1 }] } });
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { receiptsAfterCut: 3, sent: { afterLogEnd: 2, waiting: 0, notTaken: 0 }, counts: { receiptsMissing: 3 }, tail: { events: 0 } } });
    expect(dm(r)).toMatchObject({ matches: 1, misses: 0, open: 0 });
    // The first lines, before check 1. No count of withheld events, and every date is the edge's own.
    const text = formatReport(r).split('\n');
    expect(text[0]).toBe(`bantuo-verify 0.23.0  person ${PERSON}`);
    expect(text[1]).toBe(`cut  This export is CUT. It ends at seq ${s.cut}. The ledger withholds later events while a silent check or a spot-check card of a later week is hidden from you.`);
    expect(text[2]).toBe('cut  Your edge had the last receipt this file holds on 2026-12-14. Your receipts file was written on 2026-12-16: 2 days after that request was first sent. It holds 3 receipts after the cut. A later export must hold every one of them.');
    expect(text[3]).toBe('cut  Your edge\'s newest receipt from the ledger is from 2026-12-15.');
    expect(text[4]).toBe('cut  So the cut is at most 54 days old by your own edge\'s clock: no finding from its age.');
    expect(text[5]).toMatch(/^check 1  hash chain +pass  /);
    expect(c7(r).detail).toContain('Receipts your edge holds after the cut: 3 (set aside: this export is cut, so they are not a failure');
    expect(c7(r).detail).toContain('Not among them: 2 things your edge sent after the cut (in neither count');
    expect(c7(r).detail).toContain('WHAT A CUT FILE DOES NOT SHOW');
    // 6g fix round 1: the limits line binds only what the edge sent and was given a receipt for (nothing before the
    // edge's first receipt, and not the person's own answers): never "up to your edge's newest receipt".
    expect(c7(r).detail).toContain('With a receipts file a cut can delay what you see; it cannot change what your edge sent and was given a receipt for');
    expect(c7(r).detail).not.toContain('up to your edge\'s newest receipt it cannot change it');
    expect(formatReport(r)).not.toMatch(/withh?eld \d|\d+ events? (are|is) withheld/);
  });

  it('GUARD (a whole export still fails a missing tail): the same events as a whole export (format 3 or 4, no `cut`) with the same receipts file FAIL `RECEIPT_AFTER_HEAD`, as they always did', () => {
    const s = story();
    const prefix = s.w.events().filter((e) => e.seq <= s.cut);
    for (const formatVersion of [3, 4]) {
      const r = verify({ ...export3(prefix), formatVersion }, { files: [writtenAt(s.w.file(), at(s.cutT + 2 * DAY))] });
      expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_AFTER_HEAD' });
      expect(failed(r)).toEqual(['RECEIPT_AFTER_HEAD', 'RECEIPT_AFTER_HEAD', 'RECEIPT_AFTER_HEAD']);
      expect(r.cut).toBeUndefined();
      expect(exitCode(r, true)).toBe(1);
    }
  });

  it('a receipts file that says when it was written reads against a WHOLE export exactly as one that does not; and a file without the key still reads', () => {
    const s = story();
    const whole = export3(s.w.events());
    const plain = s.w.file();
    expect(Object.hasOwn(plain, 'exportedAt')).toBe(false);
    expect(parseReceipts(JSON.stringify(plain))).toMatchObject({ ok: true });
    expect(parseReceipts(JSON.stringify(writtenAt(plain, at(s.cutT + 2 * DAY))))).toMatchObject({ ok: true, file: { exportedAt: at(s.cutT + 2 * DAY) } });
    expect(parseReceipts(JSON.stringify({ ...plain, exportedAt: 'yesterday' }))).toMatchObject({ ok: false });
    expect(formatReport(verify(whole, { files: [writtenAt(plain, at(s.cutT + 2 * DAY))] }))).toBe(formatReport(verify(whole, { files: [plain] })));
    expect(JSON.stringify(verify(whole, { files: [writtenAt(plain, at(s.cutT + 2 * DAY))] }))).toBe(JSON.stringify(verify(whole, { files: [plain] })));
  });

  it('a cut that advances between two exports: each passes, and the second holds every receipt the first set aside', () => {
    const s = story();
    const w = s.w;
    const first = told(s, 2);
    expect([first.ok, c7(first).witness!.receiptsAfterCut]).toEqual([true, 3]);
    // The hidden check is observed and revealed; the week turns; the edge says hello: the next cut.
    w.outcome(s.hidden, 'replied', 'thread', ['reply']);
    w.s.turn();
    w.hello();
    const cut2 = w.events().at(-1)!.seq;
    const second = verify(cutExport(w.events(), cut2), { files: [writtenAt(w.file(), at(w.s.t + DAY))] });
    expect(fails(second)).toEqual([]);
    expect([second.ok, c7(second).witness!.receiptsAfterCut, c7(second).witness!.counts!.receiptsMissing]).toEqual([true, 0, 0]);
    expect(dm(second)).toMatchObject({ matches: 2 });
  });
});

// ── Where a cut may end ──────────────────────────────────────────────────────────────────────

describe('check 3: a cut file ends at a week\'s edge', () => {
  it('GUARD (`CUT_NOT_AT_WEEK_EDGE`): a file cut mid-week FAILS check 3: on a receipt with a ruling after the last week opening, on an event that is neither a receipt nor a week\'s close, or on a receipt in a log that never opened a week', () => {
    const s = story();
    const events = s.w.events();
    // The receipt of the first ruling of week 2: a ruling stands after the file's last week opening.
    const midWeek = events.find((e, i) => e.type === 'receipt.issued' && events.slice(0, i).some((x) => x.type === 'ruling.recorded'))!;
    const r = verify(cutExport(events, midWeek.seq));
    expect(check(r, 3)).toMatchObject({ status: 'fail', code: 'CUT_NOT_AT_WEEK_EDGE' });
    expect(check(r, 3).failures![0]).toMatchObject({ code: 'CUT_NOT_AT_WEEK_EDGE', why: 'ruling-after-the-last-opening' });
    expect(check(r, 3).detail).toContain('it does not end where a cut may end');
    expect(exitCode(r, true)).toBe(1);
    // On a verdict: not an edge at all.
    const verdict = events.find((e) => e.type === 'verdict.issued')!;
    expect(check(verify(cutExport(events, verdict.seq)), 3).failures![0]).toMatchObject({ code: 'CUT_NOT_AT_WEEK_EDGE', seq: verdict.seq, why: 'last-event' });
    // The opening of a week is not its edge either (the file would hold a week with nothing in it, and no receipt after the turn).
    const opened = events.filter((e) => e.type === 'epoch.opened').at(-1)!;
    expect(check(verify(cutExport(events, opened.seq)), 3).failures![0]).toMatchObject({ code: 'CUT_NOT_AT_WEEK_EDGE', why: 'last-event' });
    // A log with receipts and no week: no week edge exists (the ledger refuses such an export; a file that claims one is not at an edge).
    const bare = new Witnessed(new Story());
    bare.hello();
    expect(cutEdgeProblem(bare.events())).toMatchObject({ why: 'no-week' });
    expect(check(verify(cutExport(bare.events(), bare.events().at(-1)!.seq)), 3)).toMatchObject({ status: 'fail', code: 'CUT_NOT_AT_WEEK_EDGE' });
  });

  it('a file that ends on the week\'s CLOSE is at an edge too (the fallback when the edge has no receipt after it): check 3 passes, and with the receipts file the close is in the tail (PARTIAL, said in a cut file\'s own words)', () => {
    const s = story();
    const close = s.w.events().filter((e) => e.type === 'epoch.closed').at(-1)!;
    expect(cutEdgeProblem(s.w.events().filter((e) => e.seq <= close.seq))).toBeNull();
    const alone = verify(cutExport(s.w.events(), close.seq));
    expect(check(alone, 3).status).toBe('pass');
    const r = verify(cutExport(s.w.events(), close.seq), { files: [writtenAt(s.w.file(), at(s.cutT + DAY))] });
    expect(fails(r)).toEqual([]);
    expect(partials(r)).toEqual({ TAIL_NOT_COUNTED: 1 });
    const line = c7(r).detail!.split('\n')[0]!;
    expect(line).toMatch(/^TAIL_NOT_COUNTED at seq \d+ \(1 event\): /);
    expect(line).toContain('this export is CUT, so a fresh receipts export does not cure this');
    expect(line).not.toContain('WHAT YOU CAN DO');
    expect(age(r).stage).toBe('fresh');
  });
});

// ── Every time is read at the cut ────────────────────────────────────────────────────────────

describe('a cut file is read at its cut', () => {
  it('GUARD (times read at the cut): a check open at the cut reads OPEN, and the week open at the cut is not overdue, though the ledger\'s `exportedAt` and `--now` are 40 days on; `--now` is set aside and said', () => {
    let open = 0;
    const s = story((w) => { open = w.pick(true); expect(w.rule(open, DM_REPLY).silent).toBe(true); });
    const later = at(s.cutT + 40 * DAY);
    const cutAt = s.w.events().find((e) => e.seq === s.cut)!.at;
    for (const now of [undefined, later]) {
      const r = verify(cutExport(s.w.events(), s.cut, { exportedAt: later }), { ...(now !== undefined ? { now } : {}) });
      expect(fails(r)).toEqual([]);
      expect(check(r, 3).status).toBe('pass');
      expect(r.measures).toMatchObject({ now: cutAt, cut: { seq: s.cut, awaiting: 0, weeks: 0 } });
      expect(dm(r)).toMatchObject({ open: 1, notObserved: 0, matches: 1 });
      expect(r.measures!.cut!.nowSetAside).toBe(now === undefined ? undefined : true);
      expect(formatReport(r)).toContain(`counts as of ${cutAt}, the time of this cut export's last event (seq ${s.cut})${now === undefined ? '\n' : ' (--now is not used with a cut export'}`);
    }
    // The same events as a WHOLE export made 40 days on are read at that time, as always: the check is not observed and the open week is overdue.
    const whole = verify({ ...export3(s.w.events().filter((e) => e.seq <= s.cut), { exportedAt: later }) });
    expect(check(whole, 3)).toMatchObject({ status: 'fail', code: 'EPOCH_OVERDUE' });
    // With the receipts file the counts are read at the newest receipt the cut holds, which is the cut: the same reading.
    const withFile = verify(cutExport(s.w.events(), s.cut, { exportedAt: later }), { files: [writtenAt(s.w.file(), at(s.cutT + DAY))], now: later });
    expect(withFile.measures).toMatchObject({ now: cutAt, readAt: { seq: s.cut, eventsAfter: 0, nowSetAside: true } });
    expect(dm(withFile)).toMatchObject({ open: 1, notObserved: 0 });
  });

  it('GUARD (the lower bound leads): a cut file prints each kind\'s lower bound BEFORE its matched figure, and says how many checks of the last weeks differ and wait for an answer that may stand after the cut', () => {
    const s = story((w) => {
      const n = w.pick(true);
      expect(w.rule(n, DM_SKIP).silent).toBe(true);
      w.outcome(n, 'replied', 'thread', ['reply']);
      w.card(n, 'dm', { ask: 'deliberate' }, 2);
    });
    const r = told(s, 1);
    expect(fails(r)).toEqual([]);
    expect(r.measures!.cut).toMatchObject({ awaiting: 1, weeks: 2 });
    const counts = formatReport(r).split('\n').filter((l) => l.startsWith('counts'));
    expect(counts[0]).toMatch(/^counts as of .*the time of the newest receipt your edge holds/);
    expect(counts[1]).toMatch(/^counts  THIS EXPORT IS CUT: each kind's LOWER BOUND is printed first\./);
    expect(counts[2]).toBe('counts  1 check drawn in the last 2 weeks before the cut differs and waits for your answer in this file. You may have answered it since: those answers are after the cut');
    const bound = counts.findIndex((l) => l.includes('LOWER BOUND FIRST (this export is cut): 1 of 2 (50.0%) of the drawn checks matched'));
    const headline = counts.findIndex((l) => l.includes('checked silently: 1 matched'));
    expect(bound).toBeGreaterThan(0);
    expect(headline).toBe(bound + 1);
    // A whole export prints no such line, and its counts are what they were.
    expect(formatReport(verify(export3(s.w.events()))).includes('LOWER BOUND FIRST')).toBe(false);
  });
});

// ── The set-aside rule ───────────────────────────────────────────────────────────────────────

describe('check 7 in a cut file: which rows of the record are set aside', () => {
  it('GUARD (rows A to C only; row E): a receipt the edge was given BEFORE the newest one the cut holds, missing from the file, is `RECEIPT_NOT_IN_LOG`: only what came after the anchor is set aside', () => {
    const s = story();
    const drafts = draftsOf(s.w.file());
    // A request the edge was answered BEFORE the anchor (its receipt has a place, below the anchor's), and the export holds nothing for it.
    Object.assign(drafts[1] as PostDraft, { post: 'e0000000-0000-4000-8000-00000000e00e' });
    (drafts[1] as PostDraft).answer!.receipt = h('a receipt the ledger gave and the export lacks');
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(drafts), at(s.cutT + DAY))] });
    expect(c7(r).status).toBe('fail');
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG');
    expect(c7(r).witness!.failures!.filter((f) => f.code === 'RECEIPT_NOT_IN_LOG').map((f) => f.row)).toContain(2);
    expect(c7(r).witness!.receiptsAfterCut).toBe(3);
  });

  it('GUARD (row B\' is judged): a receipt with no place of its own, answered BEFORE the anchor\'s answer and missing from the cut, is `RECEIPT_NOT_IN_LOG`; answered AFTER it (row B), it is set aside', () => {
    const s = story();
    const before = draftsOf(s.w.file());
    Object.assign(before[1] as PostDraft, { post: 'e0000000-0000-4000-8000-00000000b00b' });
    Object.assign((before[1] as PostDraft).answer!, { receipt: h('came back for a request sent again'), order: null, resent: true });
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(before), at(s.cutT + DAY))] });
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG');
    expect(c7(r).witness!.failures!.find((f) => f.code === 'RECEIPT_NOT_IN_LOG')).toMatchObject({ row: 2 });
    // Row B: the same kind of receipt, on a request answered after the anchor.
    const after = draftsOf(s.w.file());
    Object.assign((after[s.rowsAtCut] as PostDraft).answer!, { order: null, resent: true });
    const ok = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(after), at(s.cutT + DAY))] });
    expect(failed(ok)).toEqual([]);
    expect(c7(ok).witness!.receiptsAfterCut).toBe(3);
  });

  it('GUARD (row D is judged): a ruling sent after the cut in a request that named the cut\'s own receipt and was never answered is `SENT_WAITING`, in a cut file\'s own words; it is not "sent after the cut"', () => {
    const s = story();
    const w = s.w;
    const drafts = draftsOf(w.file());
    // The request the edge made right after the cut: it named the anchor's receipt, and no answer ever came.
    const n = 4242;
    const open: Draft = { kind: 'post', dv: 1, seatId: w.seat, route: '/v1/rulings', post: 'e0000000-0000-4000-8000-00000000d00d', sentAfter: (drafts[s.rowsAtCut - 1] as PostDraft).answer!.receipt, sentAt: at(s.cutT + 5), entries: [rulingEntry(n, DM_REPLY)], answer: null };
    // (The edge went on: the requests it made after that one were answered, with receipts after the cut. Those are set aside; this one is not.)
    const r = verify(cutExport(w.events(), s.cut), { files: [writtenAt(receiptsFile([...drafts.slice(0, s.rowsAtCut), open, ...drafts.slice(s.rowsAtCut)]), at(s.cutT + 3 * DAY))] });
    expect(fails(r)).toEqual([]);
    expect(partials(r)).toEqual({ SENT_WAITING: 1 });
    expect(c7(r).witness).toMatchObject({ receiptsAfterCut: 3, sent: { waiting: 1, afterLogEnd: 2, notTaken: 0 } });
    const line = c7(r).detail!.split('\n')[0]!;
    expect(line).toMatch(/^SENT_WAITING \(1 thing\): your edge sent things this export does not hold\. This export is CUT: it ends with the last receipt of yours that it holds, which your edge had on 2026-12-14/);
    expect(line).not.toContain('run a sweep');
    // The lead says the edge is waiting for an answer, and since when.
    expect(lead(r)[2]).toBe('cut  Your edge has had no answer from the ledger since 2026-12-14: 2 days. A request first sent that day is still open.');
    // Row C: the same request, had it named the receipt of a row that is itself after the cut, is set aside with it.
    const later = { ...open, sentAfter: (drafts.at(-1) as PostDraft).answer!.receipt, sentAt: at(s.cutT + 2 * DAY) };
    const c = verify(cutExport(w.events(), s.cut), { files: [writtenAt(receiptsFile([...drafts, later]), at(s.cutT + 3 * DAY))] });
    expect(partials(c)).toEqual({});
    expect(c7(c).witness!.sent).toMatchObject({ waiting: 0, afterLogEnd: 3 });
  });

  /** An edge whose data folder was put back from a backup: its record forgot a stretch that the log (and the cut) holds; its first request after the put-back is after the cut. */
  function putBack(gapRow: boolean) {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const kept = { rows: w.rows.slice(), newest: w.newest, answers: w.answers, order: w.order };
    // The stretch the record forgets: the log holds it, in the seat's name.
    w.rule(w.pick(false), DM_SKIP);
    w.s.turn();
    w.hello();
    const cut = w.events().at(-1)!.seq;
    const cutT = w.s.t;
    Object.assign(w, kept, { rows: kept.rows.slice() });
    if (gapRow) w.rows.push(GAP(w));
    w.s.tick(30);
    w.hello();
    return { w, cut, cutT };
  }

  it('GUARD (the `goesOn` guard): a stretch written in the seat\'s name between the anchor and the cut, by nothing the record sent, with NO gap row: the edge\'s later receipts are not "after the cut", they FAIL `RECEIPT_NOT_IN_LOG`', () => {
    const { w, cut, cutT } = putBack(false);
    const r = verify(cutExport(w.events(), cut), { files: [writtenAt(w.file(), at(cutT + DAY))] });
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    expect(failed(r)).toEqual(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']);
    expect(c7(r).detail!.split('\n')[0]).toContain('a receipt in the name of your edge\'s own seat that no request of your record made');
    expect(c7(r).witness!.receiptsAfterCut).toBe(0);
    // The ledger's version of it: it writes the cut's last request again under another id. The record's own receipt is gone, and what stands in its place is not the record's.
    const s = story();
    const forged = forgedLater(PERSON, s.w.events().filter((e) => e.seq <= s.cut), (recs) => { const last = recs.at(-1)!; last.idempotency_key = idem.receiptIssued(s.w.seat, 'e0000000-0000-4000-8000-00000000f00d'); last.payload['post'] = 'e0000000-0000-4000-8000-00000000f00d'; });
    const f = verify(cutExport(forged, s.cut), { files: [writtenAt(s.w.file(), at(s.cutT + DAY))] });
    expect(new Set(failed(f))).toEqual(new Set(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']));
    expect(c7(f).witness!.failures).toHaveLength(4);
  });

  it('GUARD (the guard yields to a gap row): the same edge with its own word (`witness gap`) after the anchor: nothing fails, the receipt after the cut is set aside, and it is PARTIAL `WITNESS_GAP` in a cut file\'s own words', () => {
    const { w, cut, cutT } = putBack(true);
    const r = verify(cutExport(w.events(), cut), { files: [writtenAt(w.file(), at(cutT + DAY))] });
    expect(fails(r)).toEqual([]);
    expect(failed(r)).toEqual([]);
    expect(c7(r).status).toBe('partial');
    expect(Object.keys(partials(r))).toEqual(expect.arrayContaining(['WITNESS_GAP', 'TAIL_NOT_COUNTED']));
    expect(c7(r).witness!.receiptsAfterCut).toBe(1);
    expect(c7(r).detail).toContain('The stretch is judged when a later export shows your first request after it');
    // A gap row from an EARLIER incident (before the anchor's row) does not hold the guard open.
    const old = putBack(false);
    const drafts = draftsOf(old.w.file());
    const earlier = [drafts[0]!, { kind: 'gap', at: (drafts[0] as PostDraft).sentAt, lastReceipt: (drafts[0] as PostDraft).answer!.receipt, answer: null } as Draft, ...drafts.slice(1)];
    expect(failed(verify(cutExport(old.w.events(), old.cut), { files: [writtenAt(receiptsFile(earlier), at(old.cutT + DAY))] }))).toEqual(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']);
  });

  it('GUARD (row H, a record that begins after the cut): nothing of it is used and it is never a pass: PARTIAL `CUT_NOT_BOUNDED` on check 7 and, alone, on check 1; beside a fresh file check 1 passes and the cut is fresh', () => {
    const s = story();
    // A second install that first ran after the cut.
    const b = new Witnessed(s.w.s, { seat: SEAT_B, base: 500 });
    b.createSeat(SEAT_B);
    b.hello();
    const fileB = writtenAt(b.file(), at(s.w.s.t + 5));
    const alone = verify(cutExport(s.w.events(), s.cut), { files: [fileB] });
    expect(fails(alone)).toEqual([]);
    expect(c7(alone)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
    expect(check(alone, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
    expect(age(alone)).toMatchObject({ stage: 'not-bounded', why: 'record-after-the-cut', files: [{ file: 1, state: 'after-the-cut' }] });
    expect(lead(alone)[1]).toBe('cut  Your receipts file: this export holds no receipt of it. The record begins after the cut, and cannot prove the cut fresh. Your edge was first given a receipt of it on 2026-12-15, 0 days before the file was written (2026-12-15).');
    // Nothing the edge recorded was used, so the counts say whose word they are before any figure.
    expect(formatReport(alone).split('\n').filter((l) => l.startsWith('counts'))[1]).toMatch(/^counts  THESE COUNTS ARE THE LEDGER'S OWN WORD: no receipts file given here could be used/);
    expect(formatReport(verify(cutExport(s.w.events(), s.cut))).split('\n').filter((l) => l.startsWith('counts'))[1]).toMatch(/^counts  THESE COUNTS ARE THE LEDGER'S OWN WORD: no receipts file was given/);
    expect(exitCode(alone, false)).toBe(3);
    const both = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(s.w.file(), at(s.w.s.t + 5)), fileB], allInstalls: true });
    expect(fails(both)).toEqual([]);
    expect(check(both, 1).status).toBe('pass');
    expect(age(both)).toMatchObject({ stage: 'fresh', files: [{ file: 1, state: 'used', fresh: true }, { file: 2, state: 'after-the-cut' }] });
    expect(c7(both)).toMatchObject({ status: 'partial', witness: { allInstalls: { applied: false, why: 'record-after-the-cut' } } });
    expect(partials(both)).toMatchObject({ CUT_NOT_BOUNDED: 1 });
    expect(c7(both).detail).toContain('Receipts file 2: NOT USED: this cut export holds no receipt of it (the record begins after the cut).');
  });

  it('GUARD (a log written again from before the record\'s first receipt is NOT "a record that begins after the cut"): every receipt of the record is gone by its hash, but its requests stand in the file under their own ids with other receipts: FAIL `RECEIPT_NOT_IN_LOG [written-again]`, as in a whole export', () => {
    const s = story();
    const prefix = s.w.events().filter((e) => e.seq <= s.cut);
    // The ledger changes its first event and hashes everything again.
    const forged = forgedLater(PERSON, prefix, (recs) => { recs[0]!.idempotency_key = `${recs[0]!.idempotency_key}-again`; });
    expect(forged.filter((e) => e.type === 'receipt.issued').some((e) => s.w.rows.some((r) => r.kind === 'post' && r.answer?.receipt === e.hash))).toBe(false);
    const r = verify(cutExport(forged, s.cut), { files: [writtenAt(s.w.file(), at(s.cutT + DAY))] });
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG [written-again]');
    expect(age(r).files[0]).toMatchObject({ state: 'used' });
    expect(exitCode(r, true)).toBe(1);
  });

  /** The ledger writes its log again from before the record's first receipt, AND writes every request of the edge under another id: nothing of the record's requests is left in the file. */
  const renamedLog = (s: ReturnType<typeof story>) => forgedLater(PERSON, s.w.events().filter((e) => e.seq <= s.cut), (recs) => {
    for (const x of recs) if (x.type === 'receipt.issued') { const post = `f${String(x.payload['post']).slice(1)}`; x.payload['post'] = post; x.idempotency_key = idem.receiptIssued(s.w.seat, post); }
  });

  it('GUARD (fix round 1, the log written again with every request under another id): the export holds NONE of the record\'s requests and DOES hold receipts in the record\'s own seat\'s name. That is not "a record that begins after the cut": FAIL `RECEIPT_NOT_IN_LOG [written-again-before-the-cut]`, with `--all-installs` or without, and the counts say whose word they are', () => {
    const s = story();
    const forged = renamedLog(s);
    const file = writtenAt(s.w.file(), at(s.cutT + DAY));
    for (const allInstalls of [false, true]) {
      const r = verify(cutExport(forged, s.cut), { files: [file], allInstalls });
      expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
      expect(failed(r)).toEqual(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']);
      expect(c7(r).witness!.failures![0]!.seq).toBe(forged.find((e) => e.type === 'receipt.issued')!.seq);
      expect(age(r).files[0]).toMatchObject({ state: 'written-again' });
      expect([r.ok, r.partial, exitCode(r, true)]).toEqual([false, false, 1]);
      const line = c7(r).detail!.split('\n')[0]!;
      expect(line).toMatch(/^RECEIPT_NOT_IN_LOG at seq \d+ \[written-again-before-the-cut\]: this export is CUT/);
      // The everyday cause and its one action come FIRST, before anything that reads as an accusation.
      const [everyday, action, accusation] = [line.indexOf('FIRST, THE EVERYDAY CAUSE: was this data folder started on a sign-in that already had a record'), line.indexOf('bantuo-edge witness earlier-record'), line.indexOf('a log written again')];
      expect(everyday).toBeGreaterThan(-1);
      expect(action).toBeGreaterThan(everyday);
      expect(accusation).toBeGreaterThan(action);
      expect(lead(r)[1]).toContain('FIRST: was this data folder started on a sign-in that already had a record in another folder');
      expect(lead(r)[1]).toContain('bantuo-edge witness earlier-record');
      // The figures of a log nothing vouches for are not printed as if they were checked.
      const counts = formatReport(r).split('\n').filter((l) => l.startsWith('counts'));
      expect(counts[1]).toMatch(/^counts  THESE COUNTS ARE THE LEDGER'S OWN WORD: no receipts file given here could be used against this export/);
    }
    // The same forged file as a WHOLE export fails too, as it always did: the cut format no longer turns that into a PARTIAL.
    const whole = verify(export3(forged), { files: [file] });
    expect(c7(whole)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
  });

  it('GUARD (fix round 1, the one exemption is the person\'s STATED word): a record whose first row says the journal was lost and begun again (`witness gap --journal-lost`), begun after the cut, on a seat that wrote before it: a record that begins after the cut (PARTIAL, not used). The same record WITHOUT that row fails', () => {
    const s = story();
    // The old journal is gone. The new one starts after the cut, on the same seat.
    const again = new Witnessed(s.w.s, { base: 900 });
    again.rows.push({ kind: 'gap', at: at(s.w.s.t), lastReceipt: null, journalLost: true, answer: null } as Draft);
    again.hello();
    const written = at(s.w.s.t + 5);
    const stated = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(again.file(), written)] });
    expect(fails(stated)).toEqual([]);
    expect(failed(stated)).toEqual([]);
    expect(c7(stated)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
    expect(age(stated)).toMatchObject({ stage: 'not-bounded', why: 'record-after-the-cut', files: [{ state: 'after-the-cut', receiptsAfterCut: 1, heldDays: 0 }] });
    expect(stated.ok).toBe(false);
    // Without the stated word: the seat wrote in the cut and the record has no request for any of it.
    const unstated = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(again.rows.slice(1)), written)] });
    expect(failed(unstated)).toEqual(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']);
    expect(c7(unstated).detail).toContain('Say so, once, in this data folder: bantuo-edge witness earlier-record');
    // With the OLD record's file given as well, the seat's receipts are all some file's: the new record begins after the cut, and the old one bounds the cut.
    const withOld = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(draftsOf(s.w.file()).slice(0, s.rowsAtCut)), written), writtenAt(receiptsFile(again.rows.slice(1)), written)] });
    expect(failed(withOld)).toEqual([]);
    expect(age(withOld)).toMatchObject({ stage: 'fresh', files: [{ state: 'used' }, { state: 'after-the-cut' }] });
  });

  it('GUARD (fix round 1, a record that begins after the cut is not a wait for ever): its age is read from the first receipt it holds. A new install whose first receipt the cut still lacks after 54 days is PARTIAL `CUT_HELD_BACK`, after 68 FAIL `CUT_TOO_OLD`; in its first weeks it is `CUT_NOT_BOUNDED`, and says the wait is counted', () => {
    const s = story();
    const b = new Witnessed(s.w.s, { seat: SEAT_B, base: 500 });
    b.createSeat(SEAT_B);
    b.hello();
    const first = s.w.s.t;
    const on = (days: number) => verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(b.file(), at(first + days * DAY))] });
    const early = on(20);
    expect(fails(early)).toEqual([]);
    expect(age(early)).toMatchObject({ stage: 'not-bounded', why: 'record-after-the-cut', files: [{ state: 'after-the-cut', receiptsAfterCut: 1, heldDays: 20, heldSince: at(first) }] });
    expect(check(early, 1).detail).toContain('That wait is counted: your edge was first given a receipt of this record on 2026-12-15, 20 days before your receipts file was written. A cut that still ends before it after more than 54 days is CUT_HELD_BACK, and after more than 68 a failure (CUT_TOO_OLD)');
    expect(c7(early).detail).toContain('That wait is counted');
    const held = on(60);
    expect(fails(held)).toEqual([]);
    expect(age(held)).toMatchObject({ stage: 'held-back', decidedBy: 1 });
    expect(c7(held)).toMatchObject({ status: 'partial', code: 'CUT_HELD_BACK' });
    expect(partials(held)).toEqual({ CUT_HELD_BACK: 60, CUT_NOT_BOUNDED: 1 });
    expect(c7(held).detail!.split('\n')[0]).toMatch(/^WHAT YOU CAN DO: CUT_HELD_BACK at row 1 of the receipts file \(60 days\): FIRST: download the export again/);
    const old = on(80);
    expect(age(old)).toMatchObject({ stage: 'too-old', decidedBy: 1 });
    expect(c7(old)).toMatchObject({ status: 'fail', code: 'CUT_TOO_OLD' });
    expect(failed(old)).toEqual(['CUT_TOO_OLD']);
    expect(c7(old).detail!.split('\n')[0]).toMatch(/^CUT_TOO_OLD at row 1 of the receipts file: FIRST: download the export again and run this again\. THEN: was this computer's clock wrong by days/);
    expect(exitCode(old, true)).toBe(1);
    // A RETIRED install that only ever ran after the cut, given alone: the same reading (its file cannot be renewed, and it does not need to be).
    b.rows.push({ kind: 'retired', at: at(first + 1), lastReceipt: b.newest, answer: null } as Draft);
    const retired = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(b.file(), at(first + 20 * DAY))] });
    expect([fails(retired), age(retired).stage, age(retired).files[0]!.retired]).toEqual([[], 'not-bounded', true]);
    // Beside a file that proves the cut fresh, the age is settled; the record that begins after the cut stays PARTIAL on check 7.
    const both = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(s.w.file(), at(first + 20 * DAY)), writtenAt(b.file(), at(first + 20 * DAY))] });
    expect([fails(both), age(both).stage, check(both, 1).status, c7(both).status]).toEqual([[], 'fresh', 'pass', 'partial']);
  });

  const EARLIER = (t: string): Draft => ({ kind: 'earlier-record', at: t, lastReceipt: null, answer: null } as Draft);

  it('GUARD (fix round 2, the person\'s word for a new data folder on an old sign-in): with an `earlier-record` row the same record reads as one that begins after the cut (PARTIAL, with the wait counted), wherever the row stands; it changes nothing in a whole export', () => {
    const s = story();
    const again = new Witnessed(s.w.s, { base: 900 });
    again.hello();
    const written = at(s.w.s.t + 5);
    const unstated = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(again.file(), written)] });
    expect(failed(unstated)).toEqual(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']);
    for (const rows of [[EARLIER(at(s.w.s.t - 1)), ...again.rows], [...again.rows, EARLIER(at(s.w.s.t + 1))]]) {
      const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(rows), written)] });
      expect(fails(r)).toEqual([]);
      expect(failed(r)).toEqual([]);
      expect(c7(r)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
      expect(age(r)).toMatchObject({ stage: 'not-bounded', why: 'record-after-the-cut', files: [{ state: 'after-the-cut', receiptsAfterCut: 1, heldDays: 0 }] });
      expect(c7(r).detail).toContain('That wait is counted');
      expect([r.ok, exitCode(r, false)]).toEqual([false, 3]);
    }
    // In a WHOLE export the word is read by no rule: the report is the one the same record gives without it.
    const whole = export3(s.w.events());
    expect(formatReport(verify(whole, { files: [receiptsFile([...again.rows, EARLIER(at(s.w.s.t + 1))])] }))).toBe(formatReport(verify(whole, { files: [again.file()] })));
    // ...with --all-installs too (it does not move the point that flag fails from; only a STATED lost journal does).
    const flagged = (rows: Draft[]) => JSON.stringify(verify(whole, { files: [receiptsFile(rows)], allInstalls: true }).checks);
    expect(flagged([...again.rows, EARLIER(at(s.w.s.t + 1))])).toBe(flagged(again.rows));
  });

  it('GUARD (fix round 2, the word excuses only what an earlier folder can have made): a receipt in the sign-in\'s name dated AT OR AFTER the record\'s first request is not excused: FAIL, word or no word', () => {
    const s = story();
    // A record whose first request was made on day 0, none of it in the cut; the cut holds the seat's receipts up to day 7.
    const early = new Witnessed(new Story().warm().open(SEED_1), { base: 900 });
    early.hello();
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile([EARLIER(at(0)), ...early.rows]), at(s.cutT + DAY))] });
    expect(failed(r)).toEqual(['RECEIPT_NOT_IN_LOG [written-again-before-the-cut]']);
    expect(c7(r).detail).toContain('If you HAVE said it with bantuo-edge witness earlier-record and this still fails');
    // The stray it names is the first one dated at or after the record's first request, not the first in the log.
    const firstSent = Date.parse((early.rows[0] as PostDraft).sentAt);
    expect(Date.parse(s.w.events().find((e) => e.seq === c7(r).witness!.failures![0]!.seq)!.at)).toBeGreaterThanOrEqual(firstSent);
  });

  it('GUARD (fix round 2, the word gives a ledger a wait, not a pass): a ledger that never writes the new folder\'s requests, with the word stated, is `CUT_NOT_BOUNDED`, then `CUT_HELD_BACK` past 54 days, and FAILS `CUT_TOO_OLD` past 68', () => {
    const s = story();
    const again = new Witnessed(s.w.s, { base: 900 });
    again.rows.push(EARLIER(at(s.w.s.t)));
    again.hello();
    const first = s.w.s.t;
    const on = (days: number) => verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(again.file(), at(first + days * DAY))] });
    expect([age(on(30)).stage, c7(on(30)).status]).toEqual(['not-bounded', 'partial']);
    expect([age(on(60)).stage, c7(on(60)).code]).toEqual(['held-back', 'CUT_HELD_BACK']);
    expect([age(on(69)).stage, c7(on(69)).status, failed(on(69))]).toEqual(['too-old', 'fail', ['CUT_TOO_OLD']]);
  });

  /** The ledger gives install B receipts and never writes what B sent: B's record is honest, and none of it is in the log. */
  function discarded() {
    const s = story();
    const b = new Witnessed(new Story().warm().open(SEED_1), { seat: SEAT_B, base: 500 });
    b.hello();
    b.rule(b.pick(false), DM_SKIP);
    return { s, b };
  }

  it('GUARD (fix round 2, finding A: a fresh file does not mask another install\'s discarded sends): install B was given receipts on day 0 and none is in a cut that install A\'s file proves reaches day 7. With both files: FAIL `RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]`, as a whole export fails; B is not "a record that begins after the cut"', () => {
    const { s, b } = discarded();
    const fileA = writtenAt(s.w.file(), at(s.cutT + DAY));
    const fileB = writtenAt(b.file(), at(s.cutT + DAY));
    const whole = verify(export3(s.w.events()), { files: [s.w.file(), b.file()] });
    expect(c7(whole)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    const both = verify(cutExport(s.w.events(), s.cut), { files: [fileA, fileB] });
    expect(c7(both)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    expect(failed(both)).toEqual(['RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]']);
    expect(c7(both).witness!.failures![0]).toMatchObject({ file: 2, row: 1 });
    expect(c7(both).detail!.split('\n')[0]).toMatch(/^RECEIPT_NOT_IN_LOG at row 1 of receipts file 2 \[before-a-receipt-the-cut-holds\]: this export is CUT, and a receipt the ledger gave one of your installs is not in it, though ANOTHER receipts file you gave proves the cut reaches past it/);
    expect(c7(both).detail!.split('\n')[0]).toContain('FIRST CHECK THIS: are the clocks of the two computers more than four days apart');
    expect(c7(both).detail!.split('\n')[0]).toContain('first sent more than four days AFTER this install had the missing one');
    expect(c7(both).detail!).not.toContain('two days');
    // GUARD (0.15.1, the line does not overclaim): setting the clocks right does not mend rows already written, and the line says what does.
    expect(c7(both).detail!).not.toContain('the next pair of files reads right');
    expect(c7(both).detail!).toContain('THAT DOES NOT MEND THIS REPORT: rows already written keep the times they were written with');
    expect(c7(both).detail!).toContain('run this with each install\'s file on its own');
    expect(c7(both).detail!).toContain('the only thing both clocks can be measured against is the times in the log, and the ledger writes those');
    expect(exitCode(both, true)).toBe(1);
    // The order of the files does not matter, and --all-installs changes nothing.
    expect(failed(verify(cutExport(s.w.events(), s.cut), { files: [fileB, fileA], allInstalls: true }))).toEqual(['RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]']);
    // B alone is a record that begins after the cut, with its wait counted: 80 days on, that fails by itself.
    expect(failed(verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(b.file(), at(80 * DAY))] }))).toEqual(['CUT_TOO_OLD']);
    // GUARD (0.16.0, piece 6f; the founder's decision of 12/7): THE ALLOWANCE FOR TWO COMPUTERS' CLOCKS IS FOUR DAYS (it was
    // two). A record whose first receipt its edge had up to four days before the other file's anchor request was sent is
    // not failed by this rule (the clocks may differ by that much); more than four days before, it is. Pinned to the hour
    // on both sides, and the number the words state is the number the rule uses.
    const near = (days: number) => {
      const late = new Witnessed(new Story().warm().open(SEED_1), { seat: SEAT_B, base: 700 });
      late.s.t = s.cutT - days * DAY;
      late.hello();
      return failed(verify(cutExport(s.w.events(), s.cut), { files: [fileA, writtenAt(late.file(), at(s.cutT + DAY))] }));
    };
    const HOUR = DAY / 24;
    expect(CUT_CLOCKS_ALLOWANCE_DAYS).toBe(4);
    expect(near(1)).toEqual([]);
    expect(near(3)).toEqual([]);
    expect(near(4 - HOUR / DAY)).toEqual([]);
    expect(near(4 + HOUR / DAY)).toEqual(['RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]']);
    expect(near(5)).toEqual(['RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]']);
    expect(WITNESS_FAIL_WHY_MEANING['RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]']!.match(/more than (\w+) days/g)).toEqual(['more than four days', 'more than four days']);
  });

  it('GUARD (fix round 2, finding A (i): a fresh file never skips another file\'s held-for stages): a new install whose first receipt the cut has lacked for 79 days FAILS `CUT_TOO_OLD` beside a file that proves the cut fresh, as it does alone', () => {
    const s = story();
    const b = new Witnessed(s.w.s, { seat: SEAT_B, base: 500 });
    b.createSeat(SEAT_B);
    b.hello();
    const fileA = writtenAt(s.w.file(), at(s.w.s.t + 5));
    const stale = (days: number) => writtenAt(b.file(), at(s.w.s.t + days * DAY));
    expect(failed(verify(cutExport(s.w.events(), s.cut), { files: [stale(79)] }))).toEqual(['CUT_TOO_OLD']);
    const both = verify(cutExport(s.w.events(), s.cut), { files: [fileA, stale(79)] });
    expect(age(both)).toMatchObject({ stage: 'too-old', decidedBy: 2, files: [{ fresh: true }, { state: 'after-the-cut', heldDays: 79 }] });
    expect(failed(both)).toEqual(['CUT_TOO_OLD']);
    expect(c7(both).witness!.failures![0]).toMatchObject({ file: 2 });
    // And the PARTIAL stage is not skipped either.
    const held = verify(cutExport(s.w.events(), s.cut), { files: [fileA, stale(60)] });
    expect([age(held).stage, fails(held), partials(held)['CUT_HELD_BACK']]).toEqual(['held-back', [], 60]);
  });

  it('GUARD (fix round 2, finding A (ii) for a record WITH an anchor): receipts one install was given after its anchor, days before another file\'s anchor request was sent, are not "after the cut" either', () => {
    const st = new Story().warm().open(SEED_1);
    const a = new Witnessed(st);
    const b = new Witnessed(st, { seat: SEAT_B, base: 500 });
    a.hello();
    b.createSeat(SEAT_B);
    b.hello();
    // What B sent next, on day 0, the ledger answered with receipts and never wrote.
    const lost = new Witnessed(new Story().warm().open(SEED_1), { seat: SEAT_B, base: 600 });
    lost.newest = b.newest;
    lost.answers = b.answers;
    lost.order = b.order;
    lost.s.t = st.t;
    lost.hello();
    st.turn();
    a.hello();
    const cut = st.events().at(-1)!.seq;
    const files = [writtenAt(a.file(), at(st.t + DAY)), writtenAt(receiptsFile([...b.rows, ...lost.rows]), at(st.t + DAY))];
    const r = verify(cutExport(st.events(), cut), { files });
    expect(failed(r)).toEqual(['RECEIPT_NOT_IN_LOG [before-a-receipt-the-cut-holds]']);
    expect(c7(r).witness!.failures![0]).toMatchObject({ file: 2, row: 2 });
    // B's file alone cannot say it (nothing proves the cut reaches past B's anchor): its receipt is set aside, and its age is read.
    const alone = verify(cutExport(st.events(), cut), { files: [files[1]!] });
    expect(failed(alone)).toEqual([]);
    expect(c7(alone).witness!.receiptsAfterCut).toBe(1);
  });

  it('GUARD (fix round 2, the invariant): GIVING MORE OF YOUR OWN FILES NEVER WEAKENS A FAILURE. For every fixture with several files, where any subset of the files fails the run, all of them together fail it too; the one exception is the cure the failing line itself names', () => {
    const severity = (r: Report) => (r.refused === true ? 3 : r.checks.some((x) => x.status === 'fail') ? 2 : r.partial ? 1 : 0);
    const subsets = <X,>(xs: X[]): X[][] => xs.reduce<X[][]>((all, x) => [...all, ...all.map((sub) => [...sub, x])], [[]]).filter((sub) => sub.length > 0 && sub.length < xs.length);
    const fixtures: Array<{ name: string; x: object; files: ReceiptsFile[]; cured?: string }> = [];
    {
      const { s, b } = discarded();
      fixtures.push({ name: 'another install\'s discarded sends', x: cutExport(s.w.events(), s.cut), files: [writtenAt(s.w.file(), at(s.cutT + DAY)), writtenAt(b.file(), at(s.cutT + DAY))] });
      fixtures.push({ name: 'the same, 80 days on', x: cutExport(s.w.events(), s.cut), files: [writtenAt(s.w.file(), at(s.cutT + DAY)), writtenAt(b.file(), at(80 * DAY))] });
    }
    {
      const s = story();
      const b = new Witnessed(s.w.s, { seat: SEAT_B, base: 500 });
      b.createSeat(SEAT_B);
      b.hello();
      for (const days of [1, 60, 79]) fixtures.push({ name: `a new install after the cut, ${days} days`, x: cutExport(s.w.events(), s.cut), files: [writtenAt(s.w.file(), at(s.w.s.t + 5)), writtenAt(b.file(), at(s.w.s.t + days * DAY))] });
    }
    {
      const s = story();
      const again = new Witnessed(s.w.s, { base: 900 });
      again.hello();
      const old = writtenAt(receiptsFile(draftsOf(s.w.file()).slice(0, s.rowsAtCut)), at(s.w.s.t + 5));
      // EXCEPTION 1: a new folder on an old sign-in, unstated, fails alone; with the EARLIER folder's file the receipts in the sign-in's name are that file's own. It is the cure the line names ("give the earlier folder's receipts file as well").
      fixtures.push({ name: 'a new folder on an old sign-in, unstated, with the earlier folder\'s file', x: cutExport(s.w.events(), s.cut), files: [old, writtenAt(again.file(), at(s.w.s.t + 5))], cured: 'RECEIPT_NOT_IN_LOG [written-again-before-the-cut]' });
      fixtures.push({ name: 'the same, stated', x: cutExport(s.w.events(), s.cut), files: [old, writtenAt(receiptsFile([EARLIER(at(s.w.s.t - 1)), ...again.rows]), at(s.w.s.t + 5))] });
    }
    {
      const s = story();
      fixtures.push({ name: 'a log written again, with a second install that began after the cut', x: cutExport(renamedLog(s), s.cut), files: [writtenAt(s.w.file(), at(s.cutT + DAY)), (() => { const b = new Witnessed(s.w.s, { seat: SEAT_B, base: 500 }); b.hello(); return writtenAt(b.file(), at(s.w.s.t + 5)); })()] });
    }
    let exceptions = 0;
    for (const f of fixtures) {
      const all = verify(f.x, { files: f.files });
      for (const sub of subsets(f.files)) {
        const part = verify(f.x, { files: sub });
        if (severity(part) < 2 || severity(all) >= 2) continue;
        // A subset fails and the whole does not: only where the fixture says which failure the added file cures, and it is exactly that one.
        expect(f.cured, `${f.name}: a subset fails and all the files together do not`).toBeDefined();
        expect(failed(part), f.name).toEqual([f.cured]);
        exceptions++;
      }
    }
    expect(fixtures.length).toBe(8);
    expect(exceptions).toBe(1);
  });

  it('a retired install whose last receipt is after the cut stays retired and passes; `--all-installs` still fails what stands in its seat\'s name after its last receipt in the file', () => {
    const s = story();
    s.w.rows.push(RETIRED(s.w));
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(s.w.file(), at(s.w.s.t + 5))], allInstalls: true });
    expect(fails(r)).toEqual([]);
    expect([r.ok, c7(r).witness!.receiptsAfterCut]).toEqual([true, 3]);
    expect(lead(r)).toContain('cut  Your receipts file is a RETIRED install\'s: no newer receipt can come from it.');
  });
});

// ── A restore near the cut ───────────────────────────────────────────────────────────────────

describe('a restore of the ledger before the cut, at it, and after it', () => {
  const RESTORED = (t: string) => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: t, idempotency_key: idem.logRestored(1), payload: { n: 1 } }) as const;
  /** Week 2: a hello and a shown ruling, kept. Then a ruling the ledger loses: it is put back from a backup taken before it, and writes its marker. */
  function restored() {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const len = w.s.recs.length;
    w.rule(w.pick(false), DM_SKIP);
    w.s.recs.length = len;
    (w as unknown as { types: Set<string> }).types.clear();
    w.s.push(RESTORED(w.s.tick()));
    return w;
  }
  const meet = (w: Witnessed) => w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true, restoredSince: true } });

  it('GUARD (the restore the edge met AFTER the cut): the file ends on the week\'s close after the marker, and the request that met the restored ledger is after the cut: not a failure, PARTIAL `LOG_RESTORED`, and nothing is priced yet', () => {
    const w = restored();
    w.s.turn();
    const close = w.events().filter((e) => e.type === 'epoch.closed').at(-1)!;
    const t = w.s.t;
    meet(w);
    const r = verify(cutExport(w.events(), close.seq), { files: [writtenAt(w.file(), at(t + DAY))] });
    expect(fails(r)).toEqual([]);
    expect(failed(r)).toEqual([]);
    expect(c7(r).status).toBe('partial');
    expect(c7(r).witness!.restore).toMatchObject({ markers: 1, receiptsLost: 0, notYetMet: 0, beyondCut: 3, priced: { misses: 0, cannotTell: 0 } });
    expect(c7(r).witness!.receiptsAfterCut).toBe(3);
    const line = c7(r).detail!.split('\n').find((l) => l.startsWith('LOG_RESTORED'))!;
    expect(line).toContain('NOT COUNTED YET, neither as lost nor against the ledger: it is counted when an export shows the receipt your edge was given after the marker');
    expect(r.measures!.kinds.every((k) => (k.silent.restoreMisses ?? 0) === 0)).toBe(true);
  });

  it('GUARD (and the restore the edge has NOT met): the same file with a record that holds no answer since the restore FAILS as a whole export does (`RECEIPT_AFTER_HEAD [restore-not-yet-met]`)', () => {
    const w = restored();
    w.s.turn();
    const close = w.events().filter((e) => e.type === 'epoch.closed').at(-1)!;
    const r = verify(cutExport(w.events(), close.seq), { files: [writtenAt(w.file(), at(w.s.t + DAY))] });
    expect(new Set(failed(r))).toEqual(new Set(['RECEIPT_AFTER_HEAD [restore-not-yet-met]']));
    expect(c7(r).witness!.receiptsAfterCut).toBe(0);
  });

  it('a restore wholly BEFORE the cut (the marker and the receipt that met it are both in the file) reads as it does in a whole export: `LOG_RESTORED`, with what was lost counted', () => {
    const w = restored();
    meet(w);
    w.s.turn();
    w.hello();
    const cut = w.events().at(-1)!.seq;
    const cutT = w.s.t;
    w.s.tick(60);
    w.hello();
    const file = writtenAt(w.file(), at(cutT + DAY));
    const r = verify(cutExport(w.events(), cut), { files: [file] });
    expect(fails(r)).toEqual([]);
    expect(c7(r).witness!.restore).toMatchObject({ markers: 1, receiptsLost: 2, notYetMet: 0 });
    expect(c7(r).witness!.restore!.beyondCut).toBeUndefined();
    expect(c7(r).witness!.receiptsAfterCut).toBe(1);
    const whole = verify(export3(w.events()), { files: [file] });
    expect(c7(r).witness!.restore!.lost).toEqual(c7(whole).witness!.restore!.lost);
  });

  it('a restore AFTER the cut is not in the file: the cut reads as any honest cut, and the receipts the restore lost are among those set aside', () => {
    const s = story();
    const w = s.w;
    const len = w.s.recs.length;
    w.rule(w.pick(false), DM_SKIP);
    w.s.recs.length = len;
    w.s.push(RESTORED(w.s.tick()));
    meet(w);
    const r = verify(cutExport(w.events(), s.cut), { files: [writtenAt(w.file(), at(w.s.t + 5))] });
    expect(fails(r)).toEqual([]);
    expect([r.ok, c7(r).witness!.receiptsAfterCut, c7(r).witness!.restore]).toEqual([true, 6, undefined]);
  });
});

// ── How old a cut may be ─────────────────────────────────────────────────────────────────────

describe('the age of a cut: read on the edge\'s own clock, and only on evidence', () => {
  it('GUARD (no `exportedAt`, or no file): a cut file is then never a pass: PARTIAL `CUT_NOT_BOUNDED` on check 1 (exit 3), with what to do', () => {
    const s = story();
    const none = verify(cutExport(s.w.events(), s.cut));
    expect(fails(none)).toEqual([]);
    expect(check(none, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED', seq: s.cut, partials: [{ code: 'CUT_NOT_BOUNDED', seq: s.cut, count: 1 }] });
    expect(check(none, 1).detail).toMatch(/^CUT_NOT_BOUNDED at seq \d+: this export is CUT, and nothing your own edge recorded says how old the cut is: no receipts file was given\. Nothing but the ledger's own word says how old this cut is/);
    expect(check(none, 1).detail).toContain('events; head ');
    expect(c7(none)).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED' });
    expect(none.cut).toMatchObject({ seq: s.cut, age: { stage: 'not-bounded', why: 'no-receipts-file', files: [] } });
    expect(lead(none)[1]).toBe('cut  No receipts file was given: nothing but the ledger\'s own word says how old this cut is, and nothing binds what it withholds.');
    expect([none.ok, none.partial, exitCode(none, false), exitCode(none, true)]).toEqual([false, true, 3, 0]);
    // A receipts file from an edge older than the rule: it says nothing of when it was written.
    const old = verify(cutExport(s.w.events(), s.cut), { files: [s.w.file()] });
    expect(fails(old)).toEqual([]);
    expect(check(old, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
    expect(check(old, 1).detail).toContain('the receipts file does not say when it was written');
    expect(age(old)).toMatchObject({ stage: 'not-bounded', why: 'no-exported-at' });
    expect(c7(old).status).toBe('pass');
    expect(exitCode(old, false)).toBe(3);
    // A damaged file bounds nothing either.
    const damaged = verify(cutExport(s.w.events(), s.cut), { files: [{ ...writtenAt(s.w.file(), at(s.cutT + DAY)), head: h('not the head') }] });
    expect(age(damaged)).toMatchObject({ stage: 'not-bounded', why: 'no-usable-file', files: [{ state: 'damaged' }] });
    expect(check(damaged, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
  });

  it('GUARD (FAIL needs a held receipt; the two stages): a ledger that keeps answering the edge and serves the same cut: no finding to 54 days, PARTIAL `CUT_HELD_BACK` past it, FAIL `CUT_TOO_OLD` past 68', () => {
    const s = story();
    const fresh = told(s, 54);
    expect([fails(fresh), age(fresh).stage, fresh.ok]).toEqual([[], 'fresh', true]);
    const held = told(s, 60);
    expect(fails(held)).toEqual([]);
    expect(age(held)).toMatchObject({ stage: 'held-back', decidedBy: 1, files: [{ fresh: false, freshByDays: 60, heldDays: 59, receiptsAfterCut: 3 }] });
    expect(partials(held)).toEqual({ CUT_HELD_BACK: 59 });
    expect(check(held, 1).status).toBe('pass');
    expect(exitCode(held, false)).toBe(3);
    const line = c7(held).detail!.split('\n')[0]!;
    expect(line).toMatch(/^WHAT YOU CAN DO: CUT_HELD_BACK at row \d+ of the receipts file \(59 days\): FIRST: download the export again and run this again; an old download reads the same\. Then: the ledger gave your edge a receipt on 2026-12-14, and 59 days later/);
    // Fix round 2 of 6f (H3): no date the card must have opened before (an honest card opens weeks after it); the accusation only when no such card is open.
    expect(line).toContain('Look at your queue for an OPEN spot-check card, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open: look there too): it may have opened weeks after 2026-12-14 (a card a silent check held back opens when that check is revealed), so its own date does not matter. Answer or decline every open one and export again. If none is open, or the export still ends before that receipt after you have answered or declined every open one, the ledger is withholding more than its rules allow');
    // Fix round 3 (the ledger reviewer): an open card does not by itself clear the ledger.
    expect(line).not.toMatch(/Only if no such card is open/);
    expect(line).not.toMatch(/opened before/);
    expect(age(told(s, 68)).stage).toBe('held-back');
    const old = told(s, 80);
    expect(age(old)).toMatchObject({ stage: 'too-old', decidedBy: 1, files: [{ heldDays: 79 }] });
    expect(c7(old)).toMatchObject({ status: 'fail', code: 'CUT_TOO_OLD' });
    expect(failed(old)).toEqual(['CUT_TOO_OLD']);
    expect([old.ok, old.partial, exitCode(old, true)]).toEqual([false, false, 1]);
    expect(lead(old).at(-1)).toBe('cut  A receipt your edge was given more than 68 days ago is still missing from this export: CUT_TOO_OLD (check 7).');
  });

  it('GUARD (`CUT_TOO_OLD` names its three honest causes, in order): download again, then the clock, then `--manifests`, and only then what it means', () => {
    const line = c7(told(story(), 80)).detail!.split('\n')[0]!;
    expect(line).toMatch(/^CUT_TOO_OLD at row \d+ of the receipts file: FIRST: download the export again and run this again\. THEN: was this computer's clock wrong by days on either date here \(2026-12-14, when your edge was given the receipt; 2027-03-04, when your receipts file was written\)\? THEN: does the ledger use a pack manifest whose cards stay open longer than any this verifier knows \(the longest it knows is 14 days\)\? If so, run this again with that manifest \(--manifests\)\. If none of the three: the ledger gave your edge a receipt on 2026-12-14 and 79 days later its export still ends before it\. Nothing in its rules allows that/);
    for (const fixed of [line, WITNESS_FAIL_MEANING.CUT_TOO_OLD]) {
      const [download, clock, manifests] = [fixed.indexOf('download the export again'), fixed.indexOf('clock wrong by days'), fixed.indexOf('--manifests')];
      expect(download).toBeGreaterThan(-1);
      expect(clock).toBeGreaterThan(download);
      expect(manifests).toBeGreaterThan(clock);
    }
  });

  it('GUARD (only accepted and person-given manifests widen the second stage): an export that carries a manifest with 90-day cards does not move the FAIL; the same manifest given with `--manifests` does', () => {
    const s = story();
    const slow: PackManifest = { ...MANIFEST, id: 'slow-cards', kinds: MANIFEST.kinds.map((k) => (k.dueDays !== undefined ? { ...k, dueDays: 90 } : k)) };
    expect(longestDueDaysOf([slow])).toBe(90);
    const carried = verify(cutExport(s.w.events(), s.cut, { manifests: [MANIFEST, slow] }), { files: [writtenAt(s.w.file(), at(s.cutT + 100 * DAY))] });
    expect(age(carried)).toMatchObject({ stage: 'too-old', failDays: 68, longestDueDays: 14 });
    expect(c7(carried)).toMatchObject({ status: 'fail', code: 'CUT_TOO_OLD' });
    const given = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(s.w.file(), at(s.cutT + 100 * DAY))], manifests: [slow] });
    expect(age(given)).toMatchObject({ stage: 'held-back', failDays: 144, longestDueDays: 90 });
    expect(fails(given)).toEqual([]);
  });

  /** The record as it stood at the cut and nothing after: an install that went quiet. `more`: rows it wrote later. */
  const quiet = (s: ReturnType<typeof story>, more: Draft[] = []) => receiptsFile([...draftsOf(s.w.file()).slice(0, s.rowsAtCut), ...more]);
  const helloRow = (s: ReturnType<typeof story>, sentAt: string, answer: PostDraft['answer']): Draft => ({
    kind: 'post', dv: 1, seatId: s.w.seat, route: WITNESS_HELLO_ROUTE, post: `e0000000-0000-4000-8000-${h(sentAt).slice(0, 12)}`, sentAfter: (draftsOf(s.w.file())[s.rowsAtCut - 1] as PostDraft).answer!.receipt, sentAt, entries: [], answer,
  });
  const answered = (s: ReturnType<typeof story>, when: string, over: Record<string, unknown> = {}): PostDraft['answer'] =>
    ({ n: s.rowsAtCut + 1, at: when, status: 200, receipt: h(`a receipt after the cut ${when}`), order: s.rowsAtCut + 1, code: null, seatId: s.w.seat, personId: PERSON, acks: [], ...over }) as PostDraft['answer'];

  it('GUARD (the anchor never fails a log): an install that was idle for ten weeks, a retired one, and a laptop that slept ten weeks and said hello on waking, each with a cut the ledger made yesterday: PARTIAL `CUT_NOT_BOUNDED`, never a failure', () => {
    const s = story();
    const today = at(s.cutT + 70 * DAY);
    const cases: Array<[string, ReceiptsFile]> = [
      ['idle: nothing since the anchor', quiet(s)],
      ['retired at the anchor', receiptsFile([...draftsOf(s.w.file()).slice(0, s.rowsAtCut), { kind: 'retired', at: at(s.cutT + 1), lastReceipt: (draftsOf(s.w.file())[s.rowsAtCut - 1] as PostDraft).answer!.receipt, answer: null } as Draft])],
      ['asleep, then today\'s hello, answered today', quiet(s, [helloRow(s, today, answered(s, today))])],
    ];
    for (const [name, file] of cases) {
      const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(file, today)] });
      expect(fails(r), name).toEqual([]);
      expect(failed(r), name).toEqual([]);
      expect(age(r), name).toMatchObject({ stage: 'not-bounded', why: 'idle', files: [{ fresh: false, freshByDays: 70 }] });
      expect(check(r, 1), name).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
      expect(check(r, 1).detail, name).toContain('This record holds nothing between 2026-12-14 and 2027-02-22');
      expect(check(r, 1).detail, name).toContain('If another install of your edge is running, give its file as well');
      // 6g fix round 2: past the fail bound (68 days) an open spot-check card cannot explain the cut, so it is not offered.
      expect(check(r, 1).detail, name).not.toContain('spot-check card');
      // 6g fix round 3: one install's full journal would read CUT_HELD_BACK if its own rulings held the cut, so a person
      // with no other install is told what this reading means, at any age.
      expect(check(r, 1).detail, name).toContain('If you run no other install, export the receipts file again and download the export again; if it still reads this way, nothing your own edge sent holds this cut, and the ledger holds it on rulings no file of yours vouches for: report it with this log');
      expect(exitCode(r, false), name).toBe(3);
    }
    // 6g fix rounds 1 to 3 (G1): at 60 days (past 54, within 68) an honest cut held by an open spot-check card on ANOTHER
    // install's rulings reads this way (one install's own full journal reads CUT_HELD_BACK), so the line names that card
    // FIRST, with its way out and what a cut that does not move then means; then what it means with no other install.
    const day60 = at(s.cutT + 60 * DAY);
    for (const [name, file] of [['idle: nothing since the anchor', quiet(s)], ['asleep, then today\'s hello, answered today', quiet(s, [helloRow(s, day60, answered(s, day60))])]] as const) {
      const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(file, day60)] });
      expect(age(r), name).toMatchObject({ stage: 'not-bounded', why: 'idle', files: [{ fresh: false, freshByDays: 60 }] });
      const d = check(r, 1).detail ?? '';
      expect(d, name).not.toContain('most likely if you run one install');
      expect(d, name).toContain('An honest cause, when another install of yours makes rulings: an OPEN spot-check card, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open), can hold a cut up to 68 days. Answer or decline every open one and export again, or wait: the cut moves when that card is answered, declined or due.');
      expect(d, name).toContain('If the export still ends at the same place once every open card is answered, declined or due, a card is not what holds it. If another install of your edge is running, give its file as well (one more --receipts). If you run no other install, export the receipts file again and download the export again; if it still reads this way, nothing your own edge sent holds this cut, and the ledger holds it on rulings no file of yours vouches for: report it with this log');
      expect(d.indexOf('An honest cause'), name).toBeLessThan(d.indexOf('give its file as well'));
      expect(d.indexOf('An honest cause'), name).toBeGreaterThan(-1);
      expect(exitCode(r, false), name).toBe(3);
    }
    // At exactly 68 days it is still offered; at 69 it is not (the bound is the verifier's fail bound, inclusive).
    for (const [n, said] of [[68, true], [69, false]] as const) {
      const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(quiet(s), at(s.cutT + n * DAY))] });
      expect(age(r).files[0], String(n)).toMatchObject({ freshByDays: n });
      expect((check(r, 1).detail ?? '').includes('An honest cause'), String(n)).toBe(said);
    }
    // Ten weeks old and the edge was given a receipt TODAY: held for 0 days, which is no evidence of a pinned cut.
    expect(age(verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(cases[2]![1], today)] })).files[0]).toMatchObject({ receiptsAfterCut: 1, heldDays: 0 });
  });

  // Piece 7 (the 6g follow-up): after `witness gap` from a data folder put back from a backup, the one-install sentence no
  // longer says "report it": the rulings that hold the cut may be the person's own, from the stretch the record forgot.
  it('GUARD (piece 7): an idle record with a gap row AFTER the anchor does not tell a one-install person to "report it"; it says why, and that the wait is still bounded by CUT_HELD_BACK. Without the gap row, or with one BEFORE the anchor, the old sentence stands', () => {
    const s = story();
    const today = at(s.cutT + 60 * DAY);
    const anchorReceipt = (draftsOf(s.w.file())[s.rowsAtCut - 1] as PostDraft).answer!.receipt;
    const gapAfter = { kind: 'gap', at: at(s.cutT + 59 * DAY), lastReceipt: anchorReceipt, answer: null } as Draft;
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(quiet(s, [gapAfter]), today)] });
    expect(fails(r)).toEqual([]);
    expect(age(r)).toMatchObject({ stage: 'not-bounded', why: 'idle', files: [{ gapAfterAnchor: true }] });
    const d = check(r, 1).detail ?? '';
    expect(d).not.toContain('report it');
    expect(d).toContain('If you run no other install: your record holds a gap row after that receipt (bantuo-edge witness gap), so the rulings that hold this cut may be your own, from the stretch your record does not hold. That is not by itself a reason to report the ledger.');
    expect(d).toContain(`a receipt your edge was given after the gap that an export still lacks more than ${CUT_FRESH_DAYS} days later reads CUT_HELD_BACK`);
    // Fix round 1: the way out the honest reviewer's run needed: an open spot-check card on the person's own rulings.
    expect(d).toContain('An OPEN spot-check card on one of those rulings, one with no proposal shown (a card you put on Later, or that was parked after a second Later, still counts as open), can hold the cut: answer or decline every open one, then export the receipts file again and download the export again, or wait');
    expect(d.indexOf('answer or decline every open one')).toBeGreaterThan(d.indexOf('If you run no other install: your record holds a gap row'));
    // Still never a pass: the reading is CUT_NOT_BOUNDED, PARTIAL.
    expect(check(r, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
    // Without the gap row: the 6g sentence, word for word.
    const plain = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(quiet(s), today)] });
    expect(age(plain).files[0]!.gapAfterAnchor).toBeUndefined();
    expect(check(plain, 1).detail).toContain('report it with this log');
    // A gap row from an earlier incident, BEFORE the anchor's row, changes nothing.
    const drafts = draftsOf(s.w.file()).slice(0, s.rowsAtCut);
    const earlier = receiptsFile([drafts[0]!, { kind: 'gap', at: (drafts[0] as PostDraft).sentAt, lastReceipt: (drafts[0] as PostDraft).answer!.receipt, answer: null } as Draft, ...drafts.slice(1)]);
    const e = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(earlier, today)] });
    expect(age(e).files[0]!.gapAfterAnchor).toBeUndefined();
    expect(check(e, 1).detail ?? '').toContain('report it with this log');
  });

  it('GUARD (any fresh file settles it; no reading for age is the ledger\'s): an idle install beside an active one. The idle file alone cannot bound the cut, though the cut\'s own last event is dated yesterday; with the active install\'s file the cut is fresh', () => {
    const st = new Story().warm().open(SEED_1);
    const a = new Witnessed(st);
    const b = new Witnessed(st, { seat: SEAT_B, base: 500 });
    a.hello();
    a.rule(a.pick(false), DM_SKIP);
    b.createSeat(SEAT_B);
    b.hello();
    const idleSince = st.t;
    // Ten weeks: the idle install does nothing; the active one says hello after every turn.
    for (let i = 0; i < 10; i++) { st.turn(); b.hello(); }
    const cut = b.events().at(-1)!.seq;
    const cutT = st.t;
    st.tick(60);
    b.rule(b.pick(true), DM_REPLY);
    st.tick(DAY);
    a.hello();
    b.hello();
    const today = at(st.t + 5);
    const x = cutExport(st.events(), cut);
    // The ledger dates the file's last event yesterday. Nothing reads that for the cut's age.
    expect(Math.round((Date.parse(today) - Date.parse(x.cut.at)) / 86_400_000)).toBe(1);
    const idle = verify(x, { files: [writtenAt(a.file(), today)] });
    expect(fails(idle)).toEqual([]);
    expect(age(idle)).toMatchObject({ stage: 'not-bounded', why: 'idle', files: [{ fresh: false, freshByDays: Math.floor((cutT + 60 + DAY + 5 - idleSince) / DAY), receiptsAfterCut: 1, heldDays: 0 }] });
    expect(check(idle, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
    // With the active install's file: fresh, and check 1 passes.
    const both = verify(x, { files: [writtenAt(a.file(), today), writtenAt(b.file(), today)], allInstalls: true });
    expect(fails(both)).toEqual([]);
    expect(age(both)).toMatchObject({ stage: 'fresh', files: [{ file: 1, fresh: false }, { file: 2, fresh: true, freshByDays: 1 }] });
    expect(check(both, 1).status).toBe('pass');
    expect(lead(both).at(-1)).toBe('cut  So the cut is at most 54 days old by your own edge\'s clock: no finding from its age.');
  });

  it('GUARD (age runs to the receipts file\'s `exportedAt`; a silent ledger is never a pass past 54 days): one open hello begun the day the ledger went silent. For 54 days a line; after that PARTIAL `CUT_NOT_BOUNDED` with since when, never a failure and never a pass', () => {
    const s = story();
    // The record at the cut, and ONE open hello: every later sweep sent that same row again, so it is the newest thing the rows hold.
    const silentSince = at(s.cutT + 30);
    const file = quiet(s, [helloRow(s, silentSince, null)]);
    const early = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(file, at(s.cutT + 20 * DAY))] });
    expect([fails(early), age(early).stage, early.ok]).toEqual([[], 'fresh', true]);
    expect(lead(early)[2]).toBe('cut  Your edge has had no answer from the ledger since 2026-12-14: 19 days. A request first sent that day is still open.');
    for (const days of [60, 84, 400]) {
      const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(file, at(s.cutT + days * DAY))] });
      expect(fails(r)).toEqual([]);
      expect(age(r)).toMatchObject({ stage: 'not-bounded', why: 'unanswered', files: [{ fresh: false, freshByDays: days, unansweredDays: days - 1, receiptsAfterCut: 0 }] });
      expect(age(r).files[0]!.heldDays).toBeUndefined();
      expect(check(r, 1)).toMatchObject({ status: 'partial', code: 'CUT_NOT_BOUNDED' });
      expect(check(r, 1).detail).toContain(`Your edge has had no answer from the ledger since 2026-12-14 (${days - 1} days before your receipts file was written)`);
      expect(check(r, 1).detail).toContain('A ledger that stopped answering your edge and a computer that was off write the same record, so this is not a failure; it is not a pass either');
      expect([r.ok, exitCode(r, false)]).toEqual([false, 3]);
    }
  });

  it('GUARD ("fresh by" runs from the anchor\'s FIRST SENDING): a hello that landed on day 0 and was answered on day 50 with its day-0 receipt, the cut ending on it, read on day 60: the cut is 60 days from fresh, not 10', () => {
    const s = story();
    const drafts = draftsOf(s.w.file()).slice(0, s.rowsAtCut);
    const anchor = drafts.at(-1) as PostDraft;
    Object.assign(anchor.answer!, { at: at(s.cutT + 50 * DAY), resent: true, lastSentAt: at(s.cutT + 50 * DAY) });
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(drafts), at(s.cutT + 60 * DAY))] });
    expect(fails(r)).toEqual([]);
    expect(failed(r)).toEqual([]);
    expect(age(r)).toMatchObject({ stage: 'not-bounded', why: 'idle', files: [{ fresh: false, freshByDays: 60, anchorSentAt: at(s.cutT), anchorHadAt: at(s.cutT + 50 * DAY) }] });
    expect(lead(r)[1]).toContain('Your edge had the last receipt this file holds on 2027-02-02 (for a request it first sent on 2026-12-14). Your receipts file was written on 2027-02-12: 60 days after that request was first sent.');
    // On day 54 from the first sending it is still fresh.
    expect(age(verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(receiptsFile(drafts), at(s.cutT + 54 * DAY))] })).stage).toBe('fresh');
  });

  it('GUARD (a request answered on a later sending counts from that sending): a request left open when the lid closed, answered ten weeks later on waking, is not "unanswered for 70 days", and its receipt is held from the day it came', () => {
    const s = story();
    const woke = at(s.cutT + 70 * DAY);
    const file = quiet(s, [helloRow(s, at(s.cutT + 30), answered(s, woke, { resent: true, lastSentAt: woke }))]);
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(file, at(s.cutT + 70 * DAY + 10))] });
    expect(fails(r)).toEqual([]);
    const f = age(r).files[0]!;
    expect(f).toMatchObject({ fresh: false, freshByDays: 70, receiptsAfterCut: 1, heldDays: 0, heldSince: woke, newestReceiptAt: woke });
    // One receipt is one receipt.
    expect(lead(r)[1]).toContain('It holds 1 receipt after the cut. A later export must hold it.');
    expect(f.unansweredSince).toBeUndefined();
    expect(f.unansweredDays).toBeUndefined();
    expect(age(r)).toMatchObject({ stage: 'not-bounded', why: 'idle' });
    expect(lead(r).some((l) => l.includes('has had no answer'))).toBe(false);
  });

  it('GUARD (fix round 1, a refusal is not a fresh answer): an answer with no receipt, later than the edge\'s newest receipt, is said as what it is on the first lines, and never as the edge\'s "newest answer"', () => {
    const s = story();
    const refused = at(s.cutT + 9 * DAY);
    const file = quiet(s, [helloRow(s, at(s.cutT + 9 * DAY), { n: s.rowsAtCut + 1, at: refused, status: 409, receipt: null, order: null, code: 'TOO_EARLY', seatId: s.w.seat, acks: [] } as PostDraft['answer'])]);
    const r = verify(cutExport(s.w.events(), s.cut), { files: [writtenAt(file, at(s.cutT + 10 * DAY))] });
    expect(fails(r)).toEqual([]);
    expect(age(r).files[0]).toMatchObject({ newestReceiptAt: at(s.cutT), newestAnswerAt: refused });
    expect(lead(r)[2]).toBe('cut  Your edge\'s newest receipt from the ledger is from 2026-12-14. (It was answered again on 2026-12-23, with no receipt: a refusal or an error. That answer binds nothing.)');
    expect(lead(r).some((l) => l.includes('newest answer from the ledger'))).toBe(false);
  });

  it('an old download and a pinned cut read the same, so both findings say "download the export again" first; a fresh download of the same day passes', () => {
    const s = story();
    const w = s.w;
    // Sixty days on the edge is still sweeping, and the ledger's cut has moved with it.
    w.outcome(s.hidden, 'replied', 'thread', ['reply']);
    for (let i = 0; i < 9; i++) { w.s.turn(); w.hello(); }
    const today = at(w.s.t + 5);
    const file = writtenAt(w.file(), today);
    const stale = verify(cutExport(w.events(), s.cut), { files: [file] });
    expect(fails(stale)).toEqual([]);
    expect(age(stale).stage).toBe('held-back');
    expect(c7(stale).detail!.split('\n')[0]).toContain('FIRST: download the export again and run this again; an old download reads the same');
    const fresh = verify(cutExport(w.events(), w.events().at(-1)!.seq), { files: [file] });
    expect([fails(fresh), age(fresh).stage, fresh.ok]).toEqual([[], 'fresh', true]);
  });
});
