import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { epochMayCloseAt, idem, itemIdOf2, rulingId, witnessOutcomeDigest, witnessRulingDigest, type ChainedEvent, type ReceiptsEntry, type ReceiptsFile } from '@bantuo/core';
import { exitCode, formatReport, verifyText, type Report } from '../src/report.ts';
import { parseReceipts } from '../src/receipts-file.ts';
import { WITNESS_FAIL_CODES, WITNESS_FAIL_MEANING, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_COUNTS, WITNESS_PARTIAL_MEANING } from '../src/witness.ts';
import { at, contentOf, DAY, DM_REPLY, DM_SKIP, export3, INVITE_ACCEPT, INVITE_IGNORE, itemKeyOf, itemOf, MANIFEST_HASH, PERSON, SEAT, SEED_1, SEED_2, Story, TH } from './p5-fixture.ts';
import { draftsOf, forgedAtWrite, forgedLater, nonceOf, receiptsFile, SEAT_B, UNKEYED, wItemOf, Witnessed, wRidOf, type Draft, type PostDraft, type Rec } from './f7-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The edge as witness, piece 4: the verifier reads the edge's receipts file (`--receipts`)
 * and checks the ledger's log against it (check 7, steps 7a to 7f), and check 3 knows an
 * item id made from an edge's nonce. Every log and every file here is built with core's own
 * functions (`f7-fixture.ts`); every id, hash and time is made up. Every test marked GUARD
 * was run with its guard taken out on purpose and seen to fail (the table is in the PR).
 *
 * TWO KINDS OF FORGERY. A ledger that changes its log AFTER the edge was given receipts
 * (`forgedLater`) changes every hash after the change, and a receipt is a hash: the edge's
 * receipts are then not in the log, whatever was changed (7b). A ledger that writes
 * something else AT THE TIME, and gives the edge its receipts over that (`forgedAtWrite`),
 * keeps the receipts in step; what gives it away is that the edge recorded what it SENT
 * (7e, 7f). The second kind is what most tests below are about.
 */

const x3 = (events: ChainedEvent[], honest?: ChainedEvent[]) => { try { return export3(events); } catch { return { ...export3(honest!), events }; } };
const verify = (events: ChainedEvent[], file?: ReceiptsFile | null, honest?: ChainedEvent[]): Report =>
  verifyText(JSON.stringify(x3(events, honest)), file == null ? neverGotReceipt() : { receiptsText: JSON.stringify(file) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const c3 = (r: Report) => r.checks.find((c) => c.id === 3)!;
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const OTHER = 'ab'.repeat(32);
const LOST = 'cd'.repeat(32);

/** An honest witnessed week: a hello, then items, rulings (one silent), an outcome, a hold and a replay report. Rows 1 to 9. */
function base() {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  const dm = w.pick(true);
  w.rule(dm, DM_REPLY);
  const inv = w.pick(false);
  w.rule(inv, INVITE_ACCEPT);
  w.outcome(dm, 'replied', 'thread', ['reply']);
  const held = w.pick(false);
  w.item(held, 'dm');
  w.hold(held);
  w.replay();
  return { w, dm, inv, held };
}
const find = (recs: Rec[], type: string, n: number) => recs.find((r) => r.type === type && (r.payload['itemId'] === wItemOf(n) || r.payload['rulingId'] === wRidOf(n)))!;
/** The base story with one thing written falsely at the time. */
function atWrite(change: (recs: Rec[], b: ReturnType<typeof base>) => Rec[] | void) {
  const b = base();
  const honest = b.w.events();
  const f = forgedAtWrite(PERSON, honest, b.w.file(), (recs) => change(recs, b));
  return { r: verify(f.events, f.file, honest), ...f, honest };
}
/** The base story's record with one row edited and the file linked again (what the EDGE holds differs from what the log shows). */
function withRows(edit: (rows: Draft[], b: ReturnType<typeof base>) => void) {
  const b = base();
  const rows = draftsOf(b.w.file());
  edit(rows, b);
  return verify(b.w.events(), receiptsFile(rows));
}
const post = (rows: Draft[], i: number) => rows[i] as PostDraft;

describe('check 3: an item id made from an edge\'s nonce', () => {
  it('GUARD: an honest witnessed log passes check 3: every new item\'s id is itemIdOf2 of its nonce, not of its key', () => {
    const { w, dm } = base();
    const events = w.events();
    const first = events.find((e) => e.type === 'item.observed')!;
    expect(first.payload['itemId']).toBe(itemIdOf2(PERSON, nonceOf(dm)));
    expect(first.payload['itemId']).not.toBe(itemOf(dm));
    const r = verify(events);
    expect(c3(r)).toMatchObject({ status: 'pass' });
    expect(c3(r).detail).toContain('an item whose id an edge\'s nonce made was not named by the ledger');
  });

  it('GUARD: a first observation whose nonce does not give its id fails ITEM_ID_NOT_FROM_NONCE', () => {
    const { w, inv } = base();
    const forged = forgedLater(PERSON, w.events(), (recs) => { find(recs, 'item.observed', inv).payload['nonce'] = OTHER; });
    const r = verify(forged, null, w.events());
    expect(c3(r)).toMatchObject({ status: 'fail', code: 'ITEM_ID_NOT_FROM_NONCE' });
    expect(c3(r).detail).toContain('has an id that is not the one that nonce gives');
  });

  it('GUARD: one nonce on two items fails ITEM_NONCE_REUSED', () => {
    const { w, dm, inv } = base();
    const forged = forgedLater(PERSON, w.events(), (recs) => { find(recs, 'item.observed', inv).payload['nonce'] = nonceOf(dm); });
    const r = verify(forged, null, w.events());
    expect(c3(r).status).toBe('fail');
    expect(c3(r).failures!.map((f) => f.code)).toContain('ITEM_NONCE_REUSED');
    expect(c3(r).detail).toContain('a nonce makes exactly one item');
  });

  it('GUARD: an item with NO nonce keeps the rule it had, in a witnessed log too: the id its key gives passes, another fails ITEM_ID_NOT_DERIVED', () => {
    const s = new Story().warm().open(SEED_1);
    const w = new Witnessed(s);
    w.hello();
    const n = s.pick(false);
    s.rule(n, DM_SKIP, { item: { after: w.newest } });
    expect(c3(verify(s.events())).status).toBe('pass');
    const forged = forgedLater(PERSON, s.events(), (recs) => { recs.find((x) => x.type === 'item.observed')!.idempotency_key = itemKeyOf(n + 1); });
    expect(c3(verify(forged, null, s.events()))).toMatchObject({ status: 'fail', code: 'ITEM_ID_NOT_DERIVED' });
  });
});

describe('--receipts: the file is read strictly, and a file that cannot be used is refused (exit 2), which says nothing about the log', () => {
  const { w } = base();
  const good = w.file();
  const text = JSON.stringify(x3(w.events()));
  const run = (receiptsText: string) => verifyText(text, { receiptsText });

  it('core\'s own schema reads the fixture\'s file, and the verifier then runs every check', () => {
    expect(parseReceipts(JSON.stringify(good))).toMatchObject({ ok: true });
    const r = run(JSON.stringify(good));
    expect(r.refused).toBeUndefined();
    expect(r.checks).toHaveLength(11);
  });

  it('GUARD: not JSON, another format, another version, another digest version, an unknown key, a key twice: each is refused by name, exit 2, with no check run', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['not JSON', '{', /^the receipts file is not JSON$/],
      ['another format', JSON.stringify({ ...good, format: 'bantuo-export' }), /is not a receipts file: its format is not "bantuo-receipts"/],
      ['a list', '[]', /is not a receipts file/],
      ['version 2', JSON.stringify({ ...good, version: 2 }), /^the receipts file states version 2: this verifier reads version 1\. Update the verifier$/],
      ['no version', JSON.stringify({ ...good, version: 'one' }), /states version one this verifier does not print/],
      ['digest version 2', JSON.stringify({ ...good, rows: good.rows.map((x, i) => (i === 1 ? { ...x, dv: 2 } : x)) }), /holds a row whose digests are of version 2: this verifier recomputes version 1/],
      ['an unknown key at the top', JSON.stringify({ ...good, extra: 1 }), /^the receipts file holds a key this verifier does not know, at its top level: perhaps it was written by a newer edge\. Update the verifier$/],
      ['an unknown key in an answer', JSON.stringify({ ...good, rows: good.rows.map((x, i) => (i === 0 ? { ...x, answer: { ...x.answer, seq: 5 } } : x)) }), /holds a key this verifier does not know, at row 1 \(answer\): perhaps it was written by a newer edge\. Update the verifier$/],
      ['a receipt that is not a hash', JSON.stringify({ ...good, head: 'zz' }), /not readable \(version 1\) at head$/],
      ['a key twice', JSON.stringify(good).replace('"version":1', '"version":1,"version":1'), /a key stands twice in one object/],
    ];
    for (const [name, receipts, problem] of cases) {
      const r = run(receipts);
      expect(r.problem, name).toMatch(problem);
      expect({ refused: r.refused, file: 'receipts', ok: r.ok, partial: r.partial, checks: r.checks, exit: exitCode(r, false), allow: exitCode(r, true) }, name)
        .toEqual({ refused: true, file: r.refusedFile, ok: false, partial: false, checks: [], exit: 2, allow: 2 });
      expect(formatReport(r), name).toContain('result: NOT VERIFIED: the receipts file was refused, so no check was run. This says nothing about the log');
      expect(formatReport(r), name).not.toContain('FAILED');
    }
  });

  it('GUARD: a file for another person, or for no person, is refused (exit 2)', () => {
    const other = receiptsFile(draftsOf(good), { personId: '9d6f1a2b-4c5d-4e6f-8a7b-9c0d1e2f3a4b' });
    const a = run(JSON.stringify(other));
    expect(a).toMatchObject({ refused: true, refusedFile: 'receipts', problem: 'the receipts file is another person\'s: its person is not the person of this export', checks: [] });
    expect(exitCode(a, false)).toBe(2);
    const none = run(JSON.stringify(receiptsFile(draftsOf(good), { personId: null })));
    expect(none).toMatchObject({ refused: true, checks: [] });
    expect(none.problem).toContain('Run a sweep or `bantuo-edge hello`, then export the receipts file again');
    expect(none.problem).toContain('names no person');
  });

  it('an export that cannot be read is still exit 1, with or without a receipts file', () => {
    const r = verifyText('{', { receiptsText: JSON.stringify(good) });
    expect(r).toMatchObject({ problem: 'not JSON' });
    expect(r.refused).toBeUndefined();
    expect(exitCode(r, false)).toBe(1);
  });
});

describe('check 7 without a file, and with a file that has nothing to say', () => {
  it('GUARD: a log with no receipt, no restore marker and no nonce-made item: the JSON is what it always was; the line says the log holds no receipt, never "not in this version"', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(true), DM_REPLY);
    const r = verify(s.events());
    expect(c7(r)).toEqual({ id: 7, name: 'receipts and events match', status: 'not-in-this-version' });
    // 12/10: check 7 has been built since 0.12.0, so its line says what is true of THIS log (as piece 7 did for checks 1 and 3).
    const text = formatReport(r);
    expect(text).toContain(`check 7  ${'receipts and events match'.padEnd(48)}  nothing to check  (this log holds no receipt, so there is nothing to match: `
      + 'check 7 needs a log whose ledger gives your edge receipts, and your edge\'s receipts file)\n');
    expect(text).not.toMatch(/check 7 [^\n]*not in this version/);
    // Checks 4, 5 and 6 really are not built: their lines are unchanged.
    for (const [id, name] of [[4, 'every settle was allowed'], [5, 'nothing under the person\'s name settled'], [6, 'misses led to stretches, returns and resets']] as const) {
      const line = text.split('\n').find((l) => l.startsWith(`check ${id}  `));
      expect(line, name).toMatch(/ {2}not in this version$/);
    }
    expect({ ok: r.ok, exit: exitCode(r, false) }).toEqual({ ok: true, exit: 0 });
  });

  it('GUARD: a log with receipts and no file is PARTIAL RECEIPTS_NOT_CHECKED (exit 3), and the line says how to export the file', () => {
    const { w } = base();
    const r = verify(w.events());
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED', witness: { file: false, receipts: 9, restores: 0 } });
    expect(c7(r).detail).toBe('RECEIPTS_NOT_CHECKED: this log holds 9 receipts; no receipts file was given, so these are the ledger\'s own word and nothing in this log is vouched for as witnessed: '
      + 'not that nothing was removed or changed, and not that the silent draws were fixed before the ledger saw the items. To check them, on the computer that runs your edge: '
      + 'bantuo-edge receipts export --out receipts.json; then run this again with --receipts receipts.json');
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: false, partial: true, exit: 3 });
  });

  it('GUARD: a file that holds no receipt, on a log that holds none: the status it always had, and a sentence that says there is nothing to check', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(true), DM_REPLY);
    const empty = receiptsFile([]);
    const r = verify(s.events(), empty);
    expect(c7(r)).toEqual({ id: 7, name: 'receipts and events match', status: 'not-in-this-version', detail: 'a receipts file was given: it holds no receipt and this log holds none, so there is nothing to check it against' });
    expect(r.ok).toBe(true);
    // Its line keeps its own sentence, under the same status word as the no-file line.
    expect(formatReport(r)).toContain(`check 7  ${'receipts and events match'.padEnd(48)}  nothing to check  (a receipts file was given: it holds no receipt and this log holds none, so there is nothing to check it against)\n`);
  });

  it('GUARD: a file with no receipt on a log that DOES hold receipts is PARTIAL RECEIPTS_FILE_HOLDS_NONE, never a pass', () => {
    const { w } = base();
    const r = verify(w.events(), receiptsFile([]));
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'SEAT_NOT_WITNESSED' });
    expect(partials(r)).toEqual({ RECEIPTS_FILE_HOLDS_NONE: 9, SEAT_NOT_WITNESSED: 8 });
    expect(exitCode(r, false)).toBe(3);
  });

  it('GUARD (the ledger makes its log again without receipts): a file that holds receipts, on a log that holds none, FAILS RECEIPT_NOT_IN_LOG', () => {
    // The pinned forgery of the second look ("every seed ground at export"): the log is made again from the start. Without a
    // file it passes as it did; the edge's receipts are what it cannot make again.
    const { w } = base();
    const remade = new Story().warm().open(SEED_1);
    remade.rule(remade.pick(true), DM_REPLY);
    // GAP-200 (0.19.0): without a file it no longer passes. A log with no receipt is PARTIAL (LOG_HOLDS_NO_RECEIPT, exit 3):
    // only the person's word that their edge never got a receipt (--no-receipts) makes it "nothing to check" (exit 0).
    const bare = verifyText(JSON.stringify(x3(remade.events())));
    expect(c7(bare)).toMatchObject({ status: 'partial', code: 'LOG_HOLDS_NO_RECEIPT', partials: [{ code: 'LOG_HOLDS_NO_RECEIPT' }] });
    expect(c7(bare).detail).toContain('--no-receipts');
    expect({ ok: bare.ok, partial: bare.partial, exit: exitCode(bare, false) }).toEqual({ ok: false, partial: true, exit: 3 });
    expect(formatReport(bare).split('\n').find((l) => l.startsWith('check 7'))).toContain('PARTIAL  (LOG_HOLDS_NO_RECEIPT: ');
    const word = verifyText(JSON.stringify(x3(remade.events())), { noReceipts: true });
    expect(c7(word)).toEqual({ id: 7, name: 'receipts and events match', status: 'not-in-this-version' });
    expect({ ok: word.ok, exit: exitCode(word, false) }).toEqual({ ok: true, exit: 0 });
    // The word cannot stand beside a file: refused, no check run (exit 2).
    expect(verifyText(JSON.stringify(x3(remade.events())), { noReceipts: true, receiptsText: JSON.stringify(w.file()) })).toMatchObject({ refused: true, checks: [] });
    const r = verify(remade.events(), w.file());
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    expect(c7(r).witness!.failureCount).toBe(9);
    expect(c7(r).detail).toContain('This log holds no receipt at all.');
    expect(exitCode(r, false)).toBe(1);
  });

  it('GUARD: a log whose only trace of the witness is an item id made from a nonce (its receipts taken out) is still PARTIAL without a file', () => {
    const { w } = base();
    const stripped = forgedLater(PERSON, w.events(), (recs) => recs.filter((x) => x.type !== 'receipt.issued').map((x) => { delete x.payload['after']; return x; }));
    const r = verify(stripped);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED', witness: { receipts: 0, nonceItems: 3 } });
    expect(c7(r).detail).toContain('this log holds no receipt and 3 items whose id an edge\'s nonce made');
  });
});

describe('check 7 with the file: an honest log passes', () => {
  it('GUARD: every step holds: check 7 passes, every check passes, exit 0, and the line says what was looked at and what a pass does not prove', () => {
    const { w } = base();
    const r = verify(w.events(), w.file());
    expect(r.problem).toBeUndefined();
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { file: true, receipts: 9, counts: { rows: 9, rowsInLog: 9, receiptsMissing: 0, entriesMatched: 8, entriesKnown: 0, seatEventsCovered: 8, seatEventsAfterNewest: 0, seatEventsBeforeWitness: 0 } } });
    expect(c7(r).witness!.failures).toBeUndefined();
    expect(c7(r).witness!.partials).toBeUndefined();
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: true, partial: false, exit: 0 });
    // Check 7's findings are short lines under its own line, one count or one limit each.
    const text = formatReport(r);
    expect(text).toContain(`check 7  ${'receipts and events match'.padEnd(48)}  pass\n    - Requests in the receipts file: 9. With a receipt in this log: 9. Receipts of the file not in this log: 0.\n`
      + '    - Things your edge sent that stand in the log as sent: 8. That the ledger said it already held, and the log bears out: 0.\n'
      + '    - Things your edge sent that this log does not hold (refused, not named, or never answered): 0.\n');
    expect(text).toContain('\n    - IT DOES NOT SHOW that content under encryption (text, spans, the sender check\'s result, a draft) is what was sent: no digest covers it.\n');
    expect(text).toContain('\n    - IT DOES NOT SHOW anything about events after the newest receipt (they are in no count below), or about events before the log\'s first receipt (a check deleted before any receipt was ever issued cannot be caught).\n');
    expect(Math.max(...text.split('\n').filter((l) => l.startsWith('    - ')).map((l) => l.length))).toBeLessThan(330);
    expect(c7(r).partials).toBeUndefined();
    // Check 1's own limit now points at check 7 instead of saying receipts do not exist.
    expect(r.checks[0]!.detail).toContain('whether it still holds every receipt your edge was given is check 7\'s question');
    expect(r.checks[0]!.detail).not.toContain('They are not in this version');
  });

  it('every code has its fixed meaning, and a partial code what it counts', () => {
    expect(Object.keys(WITNESS_FAIL_MEANING).sort()).toEqual([...WITNESS_FAIL_CODES].sort());
    expect(Object.keys(WITNESS_PARTIAL_MEANING).sort()).toEqual([...WITNESS_PARTIAL_CODES].sort());
    expect(Object.keys(WITNESS_PARTIAL_COUNTS).sort()).toEqual([...WITNESS_PARTIAL_CODES].sort());
  });

  it('GUARD: events a seat wrote before the log\'s first receipt are counted and shown, and are not a failure (witnessing began later)', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(false), DM_SKIP);
    const w = new Witnessed(s);
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const r = verify(w.events(), w.file());
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { counts: { seatEventsBeforeWitness: 2, seatEventsCovered: 2 } } });
    expect(c7(r).detail).toContain('2 before this log\'s first receipt (from before witnessing: nothing vouches for them)');
  });
});

describe('7a: a file that does not follow its own chain is the file\'s fault', () => {
  it('GUARD: a row edited, cut or reordered without its links: PARTIAL RECEIPTS_FILE_DAMAGED, nothing of the file is used, and it is never a FAIL', () => {
    const { w } = base();
    const good = w.file();
    const damaged: Array<[string, ReceiptsFile, string]> = [
      ['a row\'s sent part edited', { ...good, rows: good.rows.map((x, i) => (i === 2 && x.kind === 'post' ? { ...x, sentAt: at(999) } : x)) }, 'link'],
      ['an answer edited', { ...good, rows: good.rows.map((x, i) => (i === 2 && x.kind === 'post' ? { ...x, answer: { ...x.answer!, status: 201 } } : x)) }, 'ackLink'],
      ['the last row cut off', { ...good, rows: good.rows.slice(0, -1) }, 'head'],
      ['an answer set back to null', { ...good, rows: good.rows.map((x, i) => (i === 3 ? { ...x, answer: null, ackLink: null } : x)) as ReceiptsFile['rows'] }, 'answers'],
      ['a row taken out', { ...good, rows: good.rows.filter((_, i) => i !== 4) }, 'number'],
    ];
    for (const [name, file, why] of damaged) {
      const r = verify(w.events(), file);
      expect(c7(r), name).toMatchObject({ status: 'partial', code: 'RECEIPTS_FILE_DAMAGED', witness: { partials: [{ code: 'RECEIPTS_FILE_DAMAGED', why }] } });
      expect(c7(r).witness!.failures, name).toBeUndefined();
      expect(c7(r).detail, name).toContain('This says nothing against the ledger');
      expect(exitCode(r, false), name).toBe(3);
    }
    // And over a log that WAS forged: still the file's fault, since nothing of a damaged file is evidence.
    const forged = forgedLater(PERSON, w.events(), (recs) => recs.slice(0, -3));
    const r = verify(forged, damaged[0]![1], w.events());
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_FILE_DAMAGED' });
  });
});

describe('7b: every receipt the record holds is in the log', () => {
  it('GUARD (forged later): anything changed after the edge was given a receipt moves every later receipt: RECEIPT_NOT_IN_LOG', () => {
    const { w, inv } = base();
    const honest = w.events();
    // The ledger changes one fact of one item, weeks later, and hashes the rest again.
    const forged = forgedLater(PERSON, honest, (recs) => { find(recs, 'item.observed', inv).payload['personWritten'] = true; });
    const r = verify(forged, w.file(), honest);
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    // Rows 1 to 3 stand before the change; rows 4 to 9 hold receipts the log no longer has.
    expect(c7(r).witness!.failures!.filter((f) => f.code === 'RECEIPT_NOT_IN_LOG').map((f) => f.row)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(c7(r).detail).toContain('Events were removed or rewritten after your edge was given it');
  });

  it('GUARD (a receipt removed at the time): the request\'s receipt is not in the log', () => {
    const { r } = atWrite((recs) => { recs.splice(recs.findIndex((x) => x.type === 'receipt.issued' && x.payload['post'] === 'e0000000-0000-4000-8000-000000000006'), 1); });
    expect(c7(r).status).toBe('fail');
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG');
    expect(c7(r).witness!.failures!.find((f) => f.code === 'RECEIPT_NOT_IN_LOG')).toMatchObject({ row: 6 });
  });

  it('GUARD: a receipt that stands in the log for ANOTHER request is not this row\'s receipt', () => {
    const r = withRows((rows) => { post(rows, 5).post = 'e0000000-0000-4000-8000-000000000099'; });
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG [another-request]');
    const seat = withRows((rows) => { post(rows, 5).seatId = SEAT_B; post(rows, 5).answer!.seatId = SEAT_B; });
    expect(failed(seat)).toContain('RECEIPT_NOT_IN_LOG [another-request]');
  });

  it('GUARD: a request that named a receipt (`sentAfter`) the log does not hold fails, though no row of the record received it', () => {
    const r = withRows((rows) => { post(rows, 3).sentAfter = LOST; });
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG [sent-after]');
  });

  it('GUARD: a restore marker at the end of the log over a receipt the edge holds, the edge not answered since: FAIL with the remedy first (piece 5c; it was held back); a marker with nothing missing is PARTIAL LOG_RESTORED, never a pass', () => {
    const { w } = base();
    w.s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: w.s.tick(), idempotency_key: idem.logRestored(1), payload: { n: 1 } });
    // The edge holds one more receipt, of a request the restore lost.
    const rows = draftsOf(w.file());
    rows.push({ ...structuredClone(post(rows, 0)), post: 'e0000000-0000-4000-8000-000000000050', sentAfter: w.newest, answer: { ...post(rows, 0).answer!, n: 10, order: 10, receipt: LOST } });
    const r = verify(w.events(), receiptsFile(rows));
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_AFTER_HEAD', witness: { counts: { receiptsMissing: 1 } } });
    expect(failed(r)).toEqual(['RECEIPT_AFTER_HEAD [restore-not-yet-met]']);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(c7(r).detail).toContain('FIRST TRY THIS: run one sweep on the computer that runs your edge');
    expect(c7(r).partials).toEqual([{ code: 'LOG_RESTORED', seq: expect.any(Number), count: 1 }]);
    expect(exitCode(r, false)).toBe(1);
    // A marker alone, with nothing of the edge missing: still never a full pass.
    const whole = verify(w.events(), w.file());
    expect(c7(whole)).toMatchObject({ status: 'partial', code: 'LOG_RESTORED' });
    expect(c7(whole).detail).toContain('No receipt your edge holds is missing because of it');
    expect(exitCode(whole, false)).toBe(3);
    // Without the marker the same file FAILS: the edge's own note of a restore (a `restore` row) excuses nothing.
    const noMarker = base();
    const rows2 = draftsOf(noMarker.w.file());
    rows2.push({ ...structuredClone(post(rows2, 0)), post: 'e0000000-0000-4000-8000-000000000050', sentAfter: noMarker.w.newest, answer: { ...post(rows2, 0).answer!, n: 10, order: 10, receipt: LOST } });
    rows2.push({ kind: 'restore', at: at(1), seen: 10, lost: LOST, lastHeld: noMarker.w.newest, lostReceipts: 1, answer: null });
    expect(c7(verify(noMarker.w.events(), receiptsFile(rows2))).status).toBe('fail');
  });

  it('a restore marker and no file: PARTIAL, and the words read sensibly with no receipt in the log', () => {
    const s = new Story().warm().open(SEED_1);
    s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: s.tick(), idempotency_key: idem.logRestored(1), payload: { n: 1 } });
    const r = verify(s.events());
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED' });
    expect(c7(r).detail).toContain('RECEIPTS_NOT_CHECKED: this log holds no receipt and 1 restore marker (the ledger says this log was put back from a backup); no receipts file was given');
  });
});

describe('7c and 7d: order, and the end of the log', () => {
  it('GUARD (two requests written in the other order): RECEIPT_ORDER', () => {
    // The outcome's request (row 6) and the next item's (row 7), each with its receipt, swapped at the time.
    const { r } = atWrite((recs) => {
      const start = (p: string) => recs.findIndex((x) => x.type === 'receipt.issued' && x.payload['post'] === p);
      const a = recs.slice(start('e0000000-0000-4000-8000-000000000005') + 1, start('e0000000-0000-4000-8000-000000000006') + 1);
      const b = recs.slice(start('e0000000-0000-4000-8000-000000000006') + 1, start('e0000000-0000-4000-8000-000000000007') + 1);
      recs.splice(start('e0000000-0000-4000-8000-000000000005') + 1, a.length + b.length, ...b, ...a);
      // The forger keeps event times in order.
      const t = recs.map((x) => x.at).sort();
      recs.forEach((x, i) => { x.at = t[i]!; if (x.type === 'item.observed') x.payload['receivedAt'] = t[i]!; });
    });
    expect(c7(r).status).toBe('fail');
    expect(failed(r).filter((f) => f.startsWith('RECEIPT_ORDER')).length).toBeGreaterThan(0);
  });

  it('GUARD: a row\'s receipt must stand after the receipt its request named, whatever the rows\' own order says', () => {
    const b = base();
    const last = post(draftsOf(b.w.file()), 8).answer!.receipt!;
    const r = withRows((rows) => { post(rows, 2).sentAfter = last; });
    expect(failed(r)).toContain('RECEIPT_ORDER [before-the-receipt-it-named]');
  });

  it('GUARD: the receipts the edge placed (`order`) stand in the log in that order; a receipt with no place is held only to its own `sentAfter`', () => {
    const swapped = withRows((rows) => { const a = post(rows, 4).answer!; const b = post(rows, 5).answer!; [a.order, b.order] = [b.order, a.order]; });
    expect(failed(swapped)).toContain('RECEIPT_ORDER [not-the-edges-order]');
    const twice = withRows((rows) => { post(rows, 5).answer!.order = post(rows, 4).answer!.order; });
    expect(failed(twice)).toContain('RECEIPT_ORDER [one-place-twice]');
    const unplaced = withRows((rows) => { post(rows, 5).answer!.order = null; });
    expect(c7(unplaced).status).toBe('pass');
  });

  it('GUARD (the tail cut off before the record\'s newest receipt): RECEIPT_AFTER_HEAD', () => {
    const { w } = base();
    const honest = w.events();
    const cut = honest.slice(0, honest.findIndex((e) => e.type === 'receipt.issued' && e.payload['post'] === 'e0000000-0000-4000-8000-000000000007') + 1);
    const r = verify(cut, w.file(), honest);
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_AFTER_HEAD' });
    expect(c7(r).witness!.failures!.map((f) => [f.code, f.row])).toEqual([['RECEIPT_AFTER_HEAD', 8], ['RECEIPT_AFTER_HEAD', 9]]);
    expect(c7(r).detail).toContain('this log ends before a receipt your edge holds');
  });

  it('GUARD: events a seat of the record wrote after its newest receipt are counted and make check 7 PARTIAL (TAIL_NOT_COUNTED, piece 5e: they are in no count): nothing vouches for them yet', () => {
    const { w } = base();
    const file = w.file();
    // Two more requests of the same edge after the file was exported.
    w.rule(w.pick(false), DM_SKIP);
    const r = verify(w.events(), file);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'TAIL_NOT_COUNTED', witness: { counts: { seatEventsAfterNewest: 2 }, tail: { seat: 2, yours: 0, turns: 0 } } });
    expect(Object.keys(partials(r))).toEqual(['TAIL_NOT_COUNTED']);
    expect(partials(r)['TAIL_NOT_COUNTED']).toBe(c7(r).witness!.tail!.moving);
    expect(c7(r).witness!.failures).toBeUndefined();
    expect(c7(r).detail).toContain('NONE OF THEM IS IN THE COUNTS BELOW');
    expect(c7(r).detail).toContain('What to do: on the computer that runs your edge, export the receipts file again (bantuo-edge receipts export --out receipts.json: it says hello to the ledger first');
    // With the file exported after them: a pass.
    expect(c7(verify(w.events(), w.file())).status).toBe('pass');
  });
});

describe('7e: what the edge sent is what the log holds', () => {
  const differs: Array<[string, (recs: Rec[], b: ReturnType<typeof base>) => void, string]> = [
    ['an item\'s manifest hash', (recs, b) => { find(recs, 'item.observed', b.inv).payload['manifestHash'] = OTHER; }, 'SENT_DIFFERS [item]'],
    ['an item\'s kind', (recs, b) => { find(recs, 'item.observed', b.held).payload['kind'] = 'invite'; }, 'SENT_DIFFERS [item]'],
    ['an item\'s pattern fact (the mutual-connection line)', (recs, b) => { (find(recs, 'item.observed', b.inv).payload['patternFields'] as Record<string, string>)['mutuals'] = 'no'; }, 'SENT_DIFFERS [item]'],
    ['an item\'s pattern fact (the sender bucket)', (recs, b) => { (find(recs, 'item.observed', b.inv).payload['patternFields'] as Record<string, string>)['sender'] = 'ff'; }, 'SENT_DIFFERS [item]'],
    ['an item\'s pattern facts taken off', (recs, b) => { delete find(recs, 'item.observed', b.inv).payload['patternFields']; }, 'SENT_DIFFERS [item]'],
    ['an item\'s content hash', (recs, b) => { find(recs, 'item.observed', b.held).payload['contentHash'] = OTHER; }, 'SENT_DIFFERS [item]'],
    ['an item\'s `personWritten`', (recs, b) => { find(recs, 'item.observed', b.inv).payload['personWritten'] = true; }, 'SENT_DIFFERS [item]'],
    ['a ruling\'s decision type', (recs, b) => { find(recs, 'ruling.recorded', b.inv).payload['decisionType'] = INVITE_IGNORE; }, 'SENT_DIFFERS [ruling]'],
    ['a ruling\'s answer', (recs, b) => { find(recs, 'ruling.recorded', b.inv).payload['answer'] = 'null'; }, 'SENT_DIFFERS [ruling]'],
    ['a ruling\'s confidence', (recs, b) => { find(recs, 'ruling.recorded', b.inv).payload['confidence'] = 0.2; }, 'SENT_DIFFERS [ruling]'],
    ['a ruling\'s tuple hash, the id left as it was', (recs, b) => { find(recs, 'ruling.recorded', b.inv).payload['tupleHash'] = OTHER; }, 'SENT_DIFFERS [ruling]'],
    ['a ruling\'s tuple hash, and the id made again from it', (recs, b) => {
      const e = find(recs, 'ruling.recorded', b.inv);
      e.payload['tupleHash'] = OTHER;
      e.payload['rulingId'] = rulingId(wItemOf(b.inv) as never, 1, contentOf(b.inv), OTHER as never);
    }, 'SENT_DIFFERS [ruling]'],
    ['an outcome\'s name', (recs, b) => { find(recs, 'outcome.observed', b.dm).payload['outcome'] = 'no-reply'; }, 'SENT_DIFFERS [outcome]'],
    ['an outcome\'s time', (recs, b) => { find(recs, 'outcome.observed', b.dm).payload['observedAt'] = at(3); }, 'SENT_DIFFERS [outcome]'],
    ['an outcome\'s draft class', (recs, b) => { find(recs, 'outcome.observed', b.dm).payload['draftClass'] = 'as-written'; }, 'SENT_DIFFERS [outcome]'],
    ['a hold\'s reason', (recs, b) => { find(recs, 'hold.raised', b.held).payload['reason'] = 'instruction'; }, 'SENT_DIFFERS [hold]'],
    ['a replay report\'s count', (recs) => { recs.find((x) => x.type === 'replay.run')!.payload['agreeAB'] = 19; }, 'SENT_DIFFERS [replay]'],
  ];
  it.each(differs)('GUARD (written falsely at the time): %s', (_name, change, want) => {
    const { r } = atWrite(change);
    expect(c7(r).status).toBe('fail');
    expect(failed(r)).toEqual([want]);
    expect(c7(r).detail).toContain('stands in this log with other facts than it was sent with');
  });

  const dropped: Array<[string, string, string]> = [
    ['an item', 'item.observed', 'SENT_NOT_IN_LOG [item]'], ['a hold', 'hold.raised', 'SENT_NOT_IN_LOG [hold]'], ['an outcome', 'outcome.observed', 'SENT_NOT_IN_LOG [outcome]'],
    ['a ruling', 'ruling.recorded', 'SENT_NOT_IN_LOG [ruling]'], ['a replay report', 'replay.run', 'SENT_NOT_IN_LOG [replay]'],
  ];
  it.each(dropped)('GUARD (never written, though the ledger answered "recorded"): %s', (_name, type, want) => {
    const { r } = atWrite((recs) => { recs.splice(recs.findLastIndex((x) => x.type === type), 1); });
    expect(c7(r).status).toBe('fail');
    expect(failed(r)).toEqual([want]);
  });

  it('GUARD (an event written EARLIER than the request that sent it): a request\'s events stand after the receipt it named, so an item moved up before that receipt is not its sending', () => {
    // The held item's observation (row 7's request) is written before the receipt of the request before it. Where an event
    // stands decides which week it is in, so the ledger may not place what the edge sent wherever it likes.
    const { r } = atWrite((recs, b) => {
      const e = find(recs, 'item.observed', b.held);
      const from = recs.indexOf(e);
      const to = recs.findIndex((x) => x.type === 'receipt.issued' && x.payload['post'] === 'e0000000-0000-4000-8000-000000000006');
      recs.splice(from, 1);
      recs.splice(to, 0, e);
      const t = recs.map((x) => x.at).sort();
      recs.forEach((x, i) => { x.at = t[i]!; });
    });
    expect(c7(r).status).toBe('fail');
    expect(failed(r).sort()).toEqual(['SEAT_EVENT_NOT_SENT [item]', 'SENT_NOT_IN_LOG [item]']);
  });

  it('GUARD: the nonce on a first observation is the edge\'s; another nonce, or none, is not what was sent (the ledger would be naming the item)', () => {
    // Another nonce: the fold then wants the id that nonce gives, so the ledger moves the id too.
    const moved = atWrite((recs, b) => { const e = find(recs, 'item.observed', b.held); e.payload['nonce'] = OTHER; e.payload['itemId'] = itemIdOf2(PERSON, OTHER); recs.splice(recs.findIndex((x) => x.type === 'hold.raised'), 1); });
    expect(failed(moved.r)).toContain('SENT_DIFFERS [nonce]');
    // No nonce: the id is then one the ledger chose (the old rule's, from a key).
    const none = atWrite((recs, b) => { const e = find(recs, 'item.observed', b.held); delete e.payload['nonce']; });
    expect(failed(none.r)).toEqual(['SENT_DIFFERS [nonce-dropped]']);
  });

  it('GUARD: `after` on the event is the one the edge sent; dropped with no excuse, or another receipt, FAILS', () => {
    const droppedAfter = atWrite((recs, b) => { delete find(recs, 'item.observed', b.inv).payload['after']; });
    expect(failed(droppedAfter.r)).toEqual(['SENT_DIFFERS [after-dropped]']);
    // Another receipt of the same seat (the first hello's): an older anchor than the edge held.
    const older = atWrite((recs, b) => { find(recs, 'item.observed', b.held).payload['after'] = b.w.events().find((e) => e.type === 'receipt.issued')!.hash; });
    expect(failed(older.r)).toEqual(['SENT_DIFFERS [after]']);
  });

  it('GUARD (excuse 2): an event with no `after` is excused when the edge\'s `after` is a receipt the log gave ANOTHER seat; and only then', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    // A new sign-in: the edge still holds seat A's receipt and names it; the ledger writes no `after` (it is not this seat's).
    w.createSeat(SEAT_B);
    w.seat = SEAT_B;
    const n = w.pick(false);
    w.item(n, 'dm', { eventHasNoAfter: true });
    const r = verify(w.events(), w.file());
    expect(c7(r).status).toBe('pass');
    expect(w.events().find((e) => e.type === 'item.observed')!.payload['after']).toBeUndefined();
    expect((w.file().rows[1] as { entries: Array<{ after: string | null }> }).entries[0]!.after).toBe(w.events().find((e) => e.type === 'receipt.issued')!.hash);
  });

  it('GUARD (the seat relabelled to reach that excuse): an event written under another seat is not the row\'s sending: SENT_NOT_IN_LOG', () => {
    // The ledger drops `after` from an observation and writes the event under seat B, so that the receipt the edge named reads as "another seat's".
    const { r } = atWrite((recs, b) => {
      const i = recs.findIndex((x) => x.type === 'seat.created');
      recs.splice(i + 1, 0, { ...recs[i]!, idempotency_key: idem.seatCreated('jti-b'), payload: { ...recs[i]!.payload, seatId: SEAT_B } });
      const e = find(recs, 'item.observed', b.inv);
      delete e.payload['after'];
      e.actor_id = SEAT_B;
      e.payload['seatId'] = SEAT_B;
    });
    expect(c7(r).status).toBe('fail');
    expect(failed(r)).toContain('SENT_NOT_IN_LOG [item]');
  });

  it('GUARD (excuse 1): an event with no `after` is excused when the edge\'s `after` is absent from the log AND the request\'s receipt is its seat\'s first after a restore marker; without the marker it FAILS', () => {
    const build = (marker: boolean) => {
      const w = new Witnessed(new Story().warm().open(SEED_1));
      w.hello();
      if (marker) w.s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: w.s.tick(), idempotency_key: idem.logRestored(1), payload: { n: 1 } });
      // The edge's newest receipt is one the log lost. It sends an item naming it; the ledger takes it and writes no `after`.
      w.newest = LOST;
      const n = w.pick(false);
      w.item(n, 'dm', { eventHasNoAfter: true, receipt: { unknownAfter: LOST }, answer: { unknownAfter: true, restoredSince: true } });
      return verify(w.events(), w.file());
    };
    const withMarker = build(true);
    expect(c7(withMarker).witness!.failures).toBeUndefined();
    expect(c7(withMarker)).toMatchObject({ status: 'partial', code: 'LOG_RESTORED' });
    expect(failed(build(false))).toEqual(expect.arrayContaining(['RECEIPT_NOT_IN_LOG [sent-after]', 'RESTORE_FLAG_FALSE [restored-since]', 'SENT_DIFFERS [after-dropped]']));
  });

  it('GUARD: a ruling the edge sent without knowing its observation (`rulingId: null`): the four clear fields are compared and the id recomputed', () => {
    const nulled = (rows: Draft[], b: ReturnType<typeof base>) => {
      const e = post(rows, 4).entries[0]!;
      if (e.type !== 'ruling') throw new Error('row 5 is the invite\'s ruling');
      const p = b.w.events().find((x) => x.type === 'ruling.recorded' && x.payload['rulingId'] === wRidOf(b.inv))!.payload;
      e.rulingId = null;
      e.observation = null;
      e.digest = witnessRulingDigest({ ...(p as never as Parameters<typeof witnessRulingDigest>[0]), rulingId: null });
      return e;
    };
    expect(c7(withRows((rows, b) => { nulled(rows, b); })).status).toBe('pass');
    // The edge ruled other content than the event says: nothing but the clear field shows it.
    expect(failed(withRows((rows, b) => { nulled(rows, b).contentHash = OTHER; }))).toEqual(['SENT_DIFFERS [ruling]']);
    expect(failed(withRows((rows, b) => { nulled(rows, b).tupleHash = OTHER; }))).toEqual(['SENT_DIFFERS [ruling]']);
    expect(failed(withRows((rows, b) => { nulled(rows, b).itemId = wItemOf(b.dm); }))).toEqual(['SENT_DIFFERS [ruling]']);
  });

  it('GUARD: an event whose ruling id is not the id of its own four fields is not what any edge sent', () => {
    const { r } = atWrite((recs, b) => { find(recs, 'ruling.recorded', b.inv).payload['observation'] = 2; });
    expect(failed(r)).toEqual(['SENT_DIFFERS [ruling]']);
    // Where the edge did not know the observation (`rulingId: null`, `observation: null`), ONLY the recomputed id shows it:
    // the digest is over the ruling's own facts, and the three clear fields the entry does state are what they were.
    const b = base();
    const rows = draftsOf(b.w.file());
    const e = post(rows, 4).entries[0]!;
    if (e.type !== 'ruling') throw new Error('row 5 is the invite\'s ruling');
    const p = b.w.events().find((x) => x.type === 'ruling.recorded' && x.payload['rulingId'] === wRidOf(b.inv))!.payload;
    e.rulingId = null;
    e.observation = null;
    e.digest = witnessRulingDigest({ ...(p as never as Parameters<typeof witnessRulingDigest>[0]), rulingId: null });
    const f = forgedAtWrite(PERSON, b.w.events(), receiptsFile(rows), (recs) => { find(recs, 'ruling.recorded', b.inv).payload['observation'] = 2; });
    expect(failed(verify(f.events, f.file, b.w.events()))).toEqual(['SENT_DIFFERS [ruling]']);
  });

  describe('the ledger\'s other words for an entry', () => {
    /** The base story, then seat A sends the `dm` item again and is told "unchanged" (nothing written). */
    const again = (ack: Record<string, unknown>, entry: Record<string, unknown> = {}) => {
      const b = base();
      const first = post(draftsOf(b.w.file()), 1).entries[0]!;
      b.w.request('/v1/items', () => ({ entries: [{ ...first, ...entry } as never], acks: [ack as never] }));
      return { r: verify(b.w.events(), b.w.file()), b };
    };

    it('GUARD (`known`): nothing was written, and the thing stands earlier in the log; a `known` for something the log never held FAILS', () => {
      const ok = again({ ack: 'known', status: 'unchanged', itemId: wItemOf(base().dm), observation: 1 });
      expect(c7(ok.r)).toMatchObject({ status: 'pass', witness: { counts: { entriesKnown: 1 } } });
      const never = again({ ack: 'known', status: 'unchanged', itemId: itemIdOf2(PERSON, OTHER), observation: 1 });
      expect(failed(never.r)).toEqual(['SENT_NOT_IN_LOG [known-item]']);
      const otherContent = again({ ack: 'known', status: 'unchanged', itemId: wItemOf(base().dm), observation: 1 }, { contentHash: OTHER });
      expect(failed(otherContent.r)).toEqual(['SENT_NOT_IN_LOG [known-item]']);
      // The other kinds of entry: an outcome and a ruling the ledger said it already held.
      const b = base();
      const rows = draftsOf(b.w.file());
      b.w.request('/v1/outcomes', () => ({ entries: [post(rows, 5).entries[0]!], acks: [{ ack: 'known', status: 'replayed' }] }));
      b.w.request('/v1/rulings', () => ({ entries: [post(rows, 4).entries[0]!], acks: [{ ack: 'known', status: 'replayed', rulingId: wRidOf(b.inv) }] }));
      b.w.request('/v1/rulings', () => ({ entries: [post(rows, 4).entries[0]!], acks: [{ ack: 'known', status: 'duplicate', rulingId: OTHER }] }));
      const r = verify(b.w.events(), b.w.file());
      expect(failed(r)).toEqual([]);
      expect(c7(r).witness!.counts).toMatchObject({ entriesKnown: 3 });
      const bad = base();
      const rows2 = draftsOf(bad.w.file());
      const o = post(rows2, 5).entries[0]!;
      bad.w.request('/v1/outcomes', () => ({ entries: [{ ...o, outcome: 'no-reply' } as never], acks: [{ ack: 'known', status: 'replayed' }] }));
      expect(failed(verify(bad.w.events(), bad.w.file()))).toEqual(['SENT_NOT_IN_LOG [known-outcome]']);
    });

    it('GUARD (`stale`): borne out by the item\'s last observation before the receipt: other content, received later; else it FAILS', () => {
      const dm = base().dm;
      const ok = again({ ack: 'stale', status: 'stale', itemId: wItemOf(dm), observation: 1 }, { contentHash: OTHER, receivedAt: at(-60) });
      expect(c7(ok.r).status).toBe('pass');
      // The ledger called "stale" something the edge received AFTER what the log holds: a way to refuse an item.
      const lied = again({ ack: 'stale', status: 'stale', itemId: wItemOf(dm), observation: 1 }, { contentHash: OTHER, receivedAt: at(100 * DAY) });
      expect(failed(lied.r)).toEqual(['SENT_NOT_IN_LOG [stale-item]']);
    });

    it('GUARD (`duplicate`): ONE `item.duplicate` of the row\'s seat, however many times the ledger says so; without it the answer FAILS', () => {
      const build = (write: boolean) => {
        const b = base();
        b.w.createSeat(SEAT_B);
        const other = new Witnessed(b.w.s, { seat: SEAT_B, base: 500 });
        other.hello();
        const dupe = (writes: boolean) => other.request('/v1/items', () => {
          if (writes) other.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT_B, content_hash: null, type: 'item.duplicate', at: other.s.tick(), idempotency_key: idem.itemDuplicate(SEAT_B as never, wItemOf(b.dm) as never, 1),
            payload: { itemId: wItemOf(b.dm), seatId: SEAT_B, contentHash: contentOf(b.dm) } });
          // B's own nonce for the item: the id the ledger answers is A's ("adopted").
          return { entries: [{ type: 'item', digest: OTHER, nonce: nonceOf(9000), contentHash: contentOf(b.dm), manifestHash: MANIFEST_HASH, receivedAt: at(1), after: other.newest }],
            acks: [{ ack: 'duplicate', status: 'duplicate', itemId: wItemOf(b.dm), observation: 1, adopted: true }] };
        });
        dupe(write);
        dupe(false);
        return verify(b.w.events(), other.file());
      };
      const ok = build(true);
      expect(failed(ok)).toEqual([]);
      expect(c7(ok).witness!.counts).toMatchObject({ entriesKnown: 2 });
      // (Seat A's events are another record's here: PARTIAL, not a failure.)
      expect(partials(ok)).toHaveProperty('SEAT_NOT_WITNESSED');
      expect(failed(build(false))).toEqual(['SENT_NOT_IN_LOG [duplicate-item]', 'SENT_NOT_IN_LOG [duplicate-item]']);
    });

    it('GUARD (`refused`, `none`): nothing written is nobody\'s failure here; but an event of the thing with other facts still is', () => {
      const b = base();
      const first = post(draftsOf(b.w.file()), 1).entries[0]!;
      b.w.request('/v1/items', () => ({ entries: [{ ...first, nonce: nonceOf(7000), digest: OTHER } as never, { ...first, nonce: nonceOf(7001), digest: OTHER } as never], acks: [{ ack: 'refused', status: 'rejected', code: 'ITEM_KIND_CHANGED' }, { ack: 'none' }] }));
      const r = verify(b.w.events(), b.w.file());
      expect(c7(r)).toMatchObject({ status: 'partial', code: 'SENT_WAITING', witness: { counts: { unrecorded: { item: 2, ruling: 0, outcome: 0, hold: 0, replay: 0 } } } });
      expect(failed(r)).toEqual([]);
    });
  });

  describe('a request the edge saw no answer to', () => {
    /** The base story, then a rulings post that LANDED and whose answer never came: the row is open, closed by the edge, or completed from a refusal. */
    const lost = (close?: (row: PostDraft, receipt: string) => void, change?: (recs: Rec[], n: number) => void) => {
      const b = base();
      const n = b.w.pick(false);
      b.w.item(n, 'dm');
      const { row } = b.w.ruling(n, DM_SKIP, { lost: true });
      const receipt = b.w.events().at(-1)!.hash;
      if (close) { close(row, receipt); }
      const honest = b.w.events();
      const f = change ? forgedAtWrite(PERSON, honest, b.w.file(), (recs) => change(recs, n)) : { events: honest, file: b.w.file() };
      return verify(f.events, f.file, honest);
    };
    const closed = (code: string) => (row: PostDraft) => { row.answer = { n: 11, at: at(50 * DAY), status: null, receipt: null, order: null, code, seatId: SEAT, acks: [] }; };
    const landed = (row: PostDraft, receipt: string) => { row.answer = { n: 11, at: at(50 * DAY), status: 409, receipt, order: null, code: 'WITNESS_POST_REUSED', seatId: SEAT, acks: [{ ack: 'landed' }] }; };

    it('GUARD: still open, closed by the edge (EDGE_TIMED_OUT, EDGE_NO_BODY, EDGE_SEAT_CHANGED), or `landed`: found by the request\'s own id, its events are accounted for, and check 7 passes', () => {
      for (const [name, close] of [['open', undefined], ['timed out', closed('EDGE_TIMED_OUT')], ['no body', closed('EDGE_NO_BODY')], ['seat changed', closed('EDGE_SEAT_CHANGED')], ['landed', landed]] as const) {
        const r = lost(close);
        // Piece 5e: a request whose receipt the edge does not HOLD (it saw no answer) stands after the newest receipt it
        // holds: what it wrote is accounted for, in no count yet (TAIL_NOT_COUNTED) and read as not held yet (SENT_WAITING);
        // both are cured by the next hello. Once the edge has learned the receipt (`landed`) it holds it, and the check passes.
        expect(failed(r), name).toEqual([]);
        expect(c7(r), name).toMatchObject({ status: name === 'landed' ? 'pass' : 'partial', witness: { counts: { rows: 11, rowsInLog: 11, landedUnanswered: name === 'landed' ? 0 : 1, seatEventsCovered: 10 } } });
        expect(Object.keys(partials(r)), name).toEqual(name === 'landed' ? [] : ['SENT_WAITING', 'TAIL_NOT_COUNTED']);
      }
    });

    it('GUARD: such a request is not "nothing written" by assumption: its event with other facts is SENT_DIFFERS, whatever the edge knew', () => {
      for (const close of [undefined, closed('EDGE_TIMED_OUT'), landed]) {
        expect(failed(lost(close, (recs, n) => { find(recs, 'ruling.recorded', n).payload['decisionType'] = DM_REPLY; }))).toEqual(['SENT_DIFFERS [ruling]']);
      }
    });

    it('GUARD: and its event may be absent with no failure (the edge never learned what the ledger did with it)', () => {
      for (const close of [undefined, closed('EDGE_TIMED_OUT'), landed]) {
        const r = lost(close, (recs, n) => { recs.splice(recs.findIndex((x) => x.type === 'ruling.recorded' && x.payload['rulingId'] === wRidOf(n)), 1); });
        expect(failed(r)).toEqual([]);
        expect(c7(r).witness!.counts).toMatchObject({ unrecorded: { ruling: 1 } });
        expect(partials(r)).toMatchObject({ SENT_WAITING: 1 });
        expect(Object.keys(partials(r)).filter((k) => k !== 'TAIL_NOT_COUNTED')).toEqual(['SENT_WAITING']);
      }
    });

    it('GUARD: a request refused whole (4xx) with nothing in the log for it is simply not there', () => {
      const b = base();
      const rows = draftsOf(b.w.file());
      rows.push({ ...structuredClone(post(rows, 4)), post: 'e0000000-0000-4000-8000-000000000060', sentAfter: b.w.newest, answer: { n: 10, at: at(1), status: 409, receipt: null, order: null, code: 'WITNESS_AFTER_UNKNOWN', seatId: SEAT, acks: [] } });
      expect(c7(verify(b.w.events(), receiptsFile(rows))).status).toBe('pass');
    });
  });
});

describe('7f: every event a seat of the record wrote, from its first receipt to its newest, was sent', () => {
  it('GUARD (a seat event the edge never sent, written at the time): SEAT_EVENT_NOT_SENT', () => {
    // An outcome that turns a shown invitation into "accepted", written in the seat's name inside another request.
    const { r } = atWrite((recs, b) => {
      const i = recs.findIndex((x) => x.type === 'hold.raised');
      recs.splice(i, 0, { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'outcome.observed', at: recs[i]!.at, idempotency_key: idem.outcome(wRidOf(b.inv), 'accepted', 'connections'),
        payload: { itemId: wItemOf(b.inv), rulingId: wRidOf(b.inv), outcome: 'accepted', basis: 'connections', outcomeActions: ['accept'], observedAt: recs[i]!.at, seatId: SEAT } });
    });
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'SEAT_EVENT_NOT_SENT' });
    expect(failed(r)).toEqual(['SEAT_EVENT_NOT_SENT [outcome]']);
    expect(c7(r).detail).toContain('that your edge has no record of sending');
  });

  it('GUARD (a whole request the edge never made, with its own receipt): the event AND the receipt are named', () => {
    const { r } = atWrite((recs, b) => {
      const i = recs.findIndex((x) => x.type === 'hold.raised') - 1;
      const t = recs[i]!.at;
      recs.splice(i + 1, 0,
        { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'outcome.observed', at: t, idempotency_key: idem.outcome(wRidOf(b.inv), 'accepted', 'connections'),
          payload: { itemId: wItemOf(b.inv), rulingId: wRidOf(b.inv), outcome: 'accepted', basis: 'connections', outcomeActions: ['accept'], observedAt: t, seatId: SEAT } },
        { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:receipts', content_hash: null, type: 'receipt.issued', at: t, idempotency_key: idem.receiptIssued(SEAT, 'e0000000-0000-4000-8000-000000000077'),
          payload: { seatId: SEAT, post: 'e0000000-0000-4000-8000-000000000077', nonce: OTHER } });
    });
    expect(failed(r).sort()).toEqual(['SEAT_EVENT_NOT_SENT [outcome]', 'SEAT_EVENT_NOT_SENT [receipt]']);
  });

  it('GUARD: a seat the record does not know (another install) is reported as not covered: PARTIAL SEAT_NOT_WITNESSED, not a failure', () => {
    const { w } = base();
    w.createSeat(SEAT_B);
    const other = new Witnessed(w.s, { seat: SEAT_B, base: 500 });
    other.hello();
    other.rule(other.pick(false), DM_SKIP);
    // Seat A's edge goes on after it (its record names its own newest receipt).
    w.hello();
    const r = verify(w.events(), w.file());
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'SEAT_NOT_WITNESSED', witness: { counts: { seatEventsOtherSeats: 2, seatEventsCovered: 8 } } });
    expect(c7(r).witness!.failures).toBeUndefined();
    expect(partials(r)).toEqual({ SEAT_NOT_WITNESSED: 2 });
  });

  it('GUARD: a record that starts later than the seat\'s receipts in the log (a lost journal): PARTIAL WITNESS_STARTS_LATE, with the count; not a failure', () => {
    const { w } = base();
    // The journal is lost; the person says so (`witness gap --journal-lost`), and a new one starts with that word as its first row.
    const fresh = new Witnessed(w.s, { base: 500 });
    fresh.rows.push({ kind: 'gap', at: at(w.s.t), lastReceipt: null, journalLost: true, answer: null });
    fresh.hello();
    fresh.rule(fresh.pick(false), DM_SKIP);
    const r = verify(w.events(), fresh.file());
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'WITNESS_STARTS_LATE', witness: { counts: { seatEventsBeforeRecord: 8, seatEventsCovered: 2 } } });
    expect(c7(r).witness!.failures).toBeUndefined();
    expect(partials(r)).toEqual({ WITNESS_STARTS_LATE: 8 });
  });

  it('GUARD: a `gap` row (the edge\'s own record put back from a backup): the stretch it bounds is PARTIAL WITNESS_GAP, not failed; the same events with no gap row FAIL', () => {
    const build = (gap: boolean) => {
      const { w } = base();
      // The record is rolled back to its first three rows; rows 4 to 9 are gone from it, and their events are in the log.
      const kept = post(w.rows, 2).answer!.receipt!;
      w.rows = w.rows.slice(0, 3);
      w.answers = 3;
      w.order = 3;
      w.newest = kept;
      if (gap) w.rows.push({ kind: 'gap', at: at(w.s.t), lastReceipt: kept, answer: null });
      w.hello();
      return verify(w.events(), w.file());
    };
    const r = build(true);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'WITNESS_GAP', witness: { counts: { seatEventsInGap: 6, seatEventsCovered: 2 } } });
    expect(c7(r).witness!.failures).toBeUndefined();
    expect(partials(r)).toEqual({ WITNESS_GAP: 6 });
    expect(c7(r).detail).toContain('That word excuses ONE stretch of this log and no more');
    expect(c7(r).witness!.gap).toEqual({ rows: 1, sites: 1, events: 6, receipts: 6 });
    // The person's word may come late (the edge went on before they said so): what stands before it is still held back, not failed.
    const late = (() => {
      const { w } = base();
      const kept = post(w.rows, 2).answer!.receipt!;
      w.rows = w.rows.slice(0, 3);
      w.answers = 3;
      w.order = 3;
      w.newest = kept;
      w.hello();
      w.rows.push({ kind: 'gap', at: at(w.s.t), lastReceipt: w.newest, answer: null });
      w.hello();
      return verify(w.events(), w.file());
    })();
    expect(c7(late)).toMatchObject({ status: 'partial', code: 'WITNESS_GAP', witness: { counts: { seatEventsInGap: 6 } } });
    expect(c7(late).witness!.failures).toBeUndefined();
    const none = build(false);
    expect(c7(none).status).toBe('fail');
    expect(new Set(failed(none))).toEqual(new Set(['SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [ruling]', 'SEAT_EVENT_NOT_SENT [outcome]', 'SEAT_EVENT_NOT_SENT [hold]', 'SEAT_EVENT_NOT_SENT [replay]', 'SEAT_EVENT_NOT_SENT [receipt]']));
  });
});

describe('the two words the ledger may say of a receipt', () => {
  it('GUARD: the record says the ledger said `unknownAfter` or `restoredSince`, and the log does not bear it out: RESTORE_FLAG_FALSE', () => {
    const a = withRows((rows) => { post(rows, 6).answer!.unknownAfter = true; });
    expect(failed(a)).toEqual(['RESTORE_FLAG_FALSE [unknown-after]']);
    expect(c7(a).detail).toContain('this log does not bear that out');
    const b = withRows((rows) => { post(rows, 6).answer!.restoredSince = true; });
    expect(failed(b)).toEqual(['RESTORE_FLAG_FALSE [restored-since]']);
  });

  it('GUARD: borne out by the log, both words pass (the log is PARTIAL for its marker); a record that lacks a word the log bears out is PARTIAL at most (RESTORE_FLAG_UNSAID)', () => {
    const build = (answer: Record<string, unknown>, marker = true, named: string = LOST) => {
      const w = new Witnessed(new Story().warm().open(SEED_1));
      w.hello();
      if (marker) w.s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: w.s.tick(), idempotency_key: idem.logRestored(1), payload: { n: 1 } });
      w.newest = LOST;
      w.hello({ receipt: { unknownAfter: named }, answer });
      w.hello();
      return verify(w.events(), w.file());
    };
    const said = build({ unknownAfter: true, restoredSince: true });
    expect(failed(said)).toEqual([]);
    expect(partials(said)).toEqual({ LOG_RESTORED: 1 });
    const unsaid = build({});
    expect(failed(unsaid)).toEqual([]);
    expect(partials(unsaid)).toEqual({ RESTORE_FLAG_UNSAID: 1, LOG_RESTORED: 1 });
    // The log names another lost receipt than the request did.
    expect(failed(build({ unknownAfter: true, restoredSince: true }, true, OTHER))).toEqual(['RESTORE_FLAG_FALSE [unknown-after-names-another]']);
    // `restoredSince` is a seat's FIRST receipt after a marker only: said of the next one too, it is false.
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: w.s.tick(), idempotency_key: idem.logRestored(1), payload: { n: 1 } });
    w.hello({ answer: { restoredSince: true } });
    w.hello({ answer: { restoredSince: true } });
    expect(failed(verify(w.events(), w.file()))).toEqual(['RESTORE_FLAG_FALSE [restored-since]']);
  });
});

describe('the founder\'s decision of 12/5: checks drawn before the first receipt make the log PARTIAL for good', () => {
  /** Epoch 2: 5 matched and 3 confirmed misses, all before any receipt. Then the first receipt, and 20 matches sent after it. */
  function erased() {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < 5; i++) { const k = s.pick(true); s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); }
    for (let i = 0; i < 3; i++) { const k = s.pick(true); s.rule(k, DM_SKIP); s.outcome(k, 'replied', 'thread', ['reply']); s.card(k, 'dm', { ask: 'deliberate' }, 2); s.reread(k, 'rule-wrong', 2); }
    s.turn();
    const w = new Witnessed(s);
    w.hello();
    for (let i = 0; i < 20; i++) { const k = w.pick(true); expect(w.rule(k, DM_REPLY).silent).toBe(true); w.outcome(k, 'replied', 'thread', ['reply']); }
    w.replay();
    w.s.turn();
    w.hello();
    return w;
  }

  it('GUARD: with the file, check 7 PASSES and the log is still PARTIAL (exit 3) by CHECKS_BEFORE_FIRST_RECEIPT; the headline 100% is pointed at its lower bound, 20 of 28 (71.4%)', () => {
    const w = erased();
    const r = verify(w.events(), w.file());
    expect(r.problem).toBeUndefined();
    expect(c7(r).status).toBe('pass');
    expect(c3(r)).toMatchObject({ status: 'partial', code: 'CHECKS_BEFORE_FIRST_RECEIPT', partials: [{ code: 'CHECKS_BEFORE_FIRST_RECEIPT', count: 8 }] });
    expect(r.checks.filter((c) => c.status === 'partial').map((c) => c.id)).toEqual([3]);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false), allow: exitCode(r, true) }).toEqual({ ok: false, partial: true, exit: 3, allow: 0 });
    const text = formatReport(r);
    expect(text).toContain('result: PARTIAL: no check failed, but check 3 cannot stand behind everything it looked at (see its line). This is not a pass');
    expect(c3(r).detail).toContain('CHECKS_BEFORE_FIRST_RECEIPT at seq');
    expect(c3(r).detail).toContain('(8 checks): checks were drawn before this log\'s first receipt, when nobody outside the ledger held a hash of the log');
    // All 8 stand in a closed, vouched epoch and none is still open, so the counts put all 8 in the lower bound, and a rate is printed.
    expect(c3(r).detail).toContain('None of them is in a match, a miss or a headline rate. 8 of them are counted as missed in a lower bound (printed with the rates below). Whatever check 7 says, this log is not a full pass');
    const k = r.measures!.kinds.find((x) => x.kind === 'dm')!;
    expect(k.silent).toMatchObject({ matches: 20, misses: 0, drawnBeforeReceipt: 8 });
    expect(k.rate).toMatchObject({ shown: true, headline: true, ratePct: 100 });
    const line = text.split('\n').find((l) => l.startsWith('counts  linkedin/dm') && l.includes('checked silently'))!;
    // The pointer stands BEFORE the headline figure, with the bound's own numbers.
    expect(line).toContain('; rate (READ WITH ITS LOWER BOUND, 20 of 28 (71.4%): the matched figure leaves out the 8 drawn before this log\'s first receipt, and the bound counts each of them as missed): matched 20 of 20 (100.0%); ');
    expect(line).toContain('lower bound 20 of 28 (71.4%)');
  });

  it('GUARD: without the file the same log is PARTIAL on checks 3 and 7', () => {
    const w = erased();
    const r = verify(w.events());
    expect(r.checks.filter((c) => c.status === 'partial').map((c) => [c.id, c.code])).toEqual([[3, 'CHECKS_BEFORE_FIRST_RECEIPT'], [7, 'RECEIPTS_NOT_CHECKED']]);
    expect(exitCode(r, false)).toBe(3);
  });

  it('a log witnessed before its first draw has no such check, and no such words', () => {
    const { w } = base();
    const r = verify(w.events(), w.file());
    expect(c3(r).status).toBe('pass');
    expect(formatReport(r)).not.toMatch(/CHECKS_BEFORE_FIRST_RECEIPT|READ WITH ITS LOWER BOUND/);
  });
});

describe('wording that names receipts is printed only for a log that holds one', () => {
  const PRE = 'in one epoch, for one kind, more than a tenth of the rulings the seed draws were never drawn because the ruling is dated more than 24 hours after its item, or its item does not say its manifest is listed, '
    + 'or the same seat had ruled the same observation just before; each is the ledger\'s or the edge\'s own doing. Each ruling lost that way is counted as MISSED in the rate (the week\'s other checks count as what they are)';

  it('GUARD: DRAWS_LOST_TO_TIMING in a log with NO receipt is the sentence it was before receipts existed', () => {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < 2; i++) s.rule(s.pick(true), DM_SKIP, { lateMinutes: 25 * 60 });
    s.turn();
    const r = verify(s.events());
    expect(c3(r)).toMatchObject({ status: 'partial', code: 'DRAWS_LOST_TO_TIMING' });
    expect(c3(r).detail).toContain(`(2 rulings): ${PRE}; `);
    expect(formatReport(r)).not.toMatch(/receipt that covers/);
    expect(formatReport(r)).toContain('rulings the seed draws that were never drawn (dated late, not listed, or after another ruling on the same observation), each counted as missed in the rate');
  });

  it('GUARD: in a log that holds a receipt the clause is there, and the counts line names the reason too', () => {
    const s = new Story().warm().open(SEED_1);
    const w = new Witnessed(s);
    w.hello();
    // Two rulings the seed draws on items that name no receipt: unanchored, so neither is drawn.
    for (let i = 0; i < 2; i++) { const n = s.pick(true); const rate = s.rate; s.rate = 0; s.rule(n, INVITE_ACCEPT); s.rate = rate; }
    s.turn();
    const r = verify(s.events());
    expect(c3(r).detail).toContain('or its item does not say its manifest is listed, or its item was not sent after a receipt that covers the epoch\'s seed, or the same seat had ruled the same observation just before');
    expect(c3(r).detail).not.toContain('(in a log that holds a receipt)');
    expect(formatReport(r)).toContain('2 rulings the seed draws that were never drawn (dated late, not sent after a receipt that covers the epoch\'s seed, not listed, or after another ruling on the same observation), each counted as missed in the rate');
    expect(r.measures!.witnessed).toBe(true);
  });
});

describe('the forgeries earlier pieces pinned "until F7", with a receipts file', () => {
  it('ITEM-ID GRIND (pinned in t4-f4-round2): in a witnessed log the id is the edge\'s nonce\'s; a ledger that names the item itself FAILS check 7 (SENT_DIFFERS), and check 3 if it keeps the edge\'s nonce', () => {
    // The ledger wants another id for the invitation (another ruling id, so another draw). It can write another nonce...
    const other = atWrite((recs, b) => {
      const id = itemIdOf2(PERSON, OTHER);
      for (const e of recs) if (e.payload['itemId'] === wItemOf(b.inv)) e.payload['itemId'] = id;
      find(recs, 'item.observed', b.inv); // (renamed above: found by the new id below)
      recs.find((x) => x.type === 'item.observed' && x.payload['itemId'] === id)!.payload['nonce'] = OTHER;
    });
    expect(c7(other.r).status).toBe('fail');
    expect(failed(other.r)).toContain('SENT_DIFFERS [nonce]');
    // ...or keep the edge's nonce under an id it does not give: then the log itself is wrong (check 3).
    const kept = atWrite((recs, b) => { for (const e of recs) if (e.payload['itemId'] === wItemOf(b.inv)) e.payload['itemId'] = itemIdOf2(PERSON, OTHER); });
    expect(c3(kept.r)).toMatchObject({ status: 'fail', code: 'ITEM_ID_NOT_FROM_NONCE' });
  });

  it('F6 (b) and (c) (pinned in t4-f6: an invitation rewritten as "no mutual connection"; one sender written as many buckets): the pattern facts are in the item\'s digest, so each FAILS check 7 with the file', () => {
    const b = atWrite((recs, s) => { (find(recs, 'item.observed', s.inv).payload['patternFields'] as Record<string, string>)['mutuals'] = 'no'; });
    expect(failed(b.r)).toEqual(['SENT_DIFFERS [item]']);
    const c = atWrite((recs, s) => { (find(recs, 'item.observed', s.inv).payload['patternFields'] as Record<string, string>)['sender'] = '7e'; });
    expect(failed(c.r)).toEqual(['SENT_DIFFERS [item]']);
    // Without the file neither is seen by check 7: the facts are the ledger's own word again.
    expect(c7(verify(b.events)).code).toBe('RECEIPTS_NOT_CHECKED');
  });

  it('PINNED, and how far it reaches: F6 (a), the listed flag taken off an item. `manifestListed` is the ledger\'s own word and is in no digest: check 7 PASSES. No DRAW that could count is lost this way (A3, below); what stays open is its use by adaptation', () => {
    // Where an epoch that draws is open, check 3 fails a missing flag (`LISTED_FLAG_MISSING`), and "A3" below works through
    // the one stretch where it does not (the ruling then falls in a week no rate counts, and is named as a lost draw). With
    // no epoch at all (adaptation on, the sampler off) nothing objects, with or without the receipts file: an unlisted
    // item's ruling is in no pattern window (check 10 prints the counts). Binding that needs a rule of its own.
    const w = new Witnessed(new Story());
    w.hello();
    const n = 4242;
    w.rule(n, INVITE_ACCEPT);
    const honest = w.events();
    expect(honest.find((e) => e.type === 'item.observed')!.payload['manifestListed']).toBe(true);
    const f = forgedAtWrite(PERSON, honest, w.file(), (recs) => { delete find(recs, 'item.observed', n).payload['manifestListed']; });
    const r = verify(f.events, f.file, honest);
    expect(c7(r).status).toBe('pass'); // the next piece: this should not pass
    expect(c3(r).status).toBe('pass');
  });
});

describe('an answer that came to a request SENT AGAIN', () => {
  it('GUARD: its words are the second time\'s ("unchanged", "replayed": `known`), and the event the first sending wrote stands in the request itself: accounted for there, and digest-checked there', () => {
    // An items post lands, the answer is lost; the next sweep says hello and sends the same bytes again. The ledger answers
    // with the first receipt and "unchanged". (The receipt then has no place in the edge's order: it names an older one.)
    const build = () => {
      const b = base();
      const n = b.w.pick(false);
      const row = b.w.item(n, 'dm', { lost: true });
      const receipt = b.w.events().at(-1)!.hash;
      b.w.hello();
      row.answer = { n: ++b.w.answers, at: at(b.w.s.t), status: 200, receipt, order: null, code: null, seatId: SEAT, replayed: true, resent: true, lastSentAt: at(b.w.s.t), acks: [{ ack: 'known', status: 'unchanged', itemId: wItemOf(n), observation: 1 }] };
      return { ...b, n };
    };
    const honest = build();
    const r = verify(honest.w.events(), honest.w.file());
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { counts: { entriesMatched: 9, entriesKnown: 0, seatEventsCovered: 9 } } });
    // Written falsely the first time, and called "unchanged" the second: still not what was sent.
    const b = build();
    const f = forgedAtWrite(PERSON, b.w.events(), b.w.file(), (recs) => { find(recs, 'item.observed', b.n).payload['kind'] = 'invite'; });
    expect(failed(verify(f.events, f.file, b.w.events()))).toEqual(['SENT_DIFFERS [item]']);
  });
});

describe('the real command (`src/cli.ts`): --receipts and its exit codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bantuo-verify-f7-4-'));
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  const put = (x: unknown) => { const f = join(dir, `x${Math.random()}.json`); writeFileSync(f, typeof x === 'string' ? x : JSON.stringify(x)); return f; };
  const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8' });
  const { w, inv } = base();
  const log = put(x3(w.events()));
  const line7 = (out: string) => out.split('\n').find((l) => l.startsWith('check 7'))!;

  it('GUARD: with the file, check 7 is run and passes; the JSON report carries what it found', () => {
    const r = run(log, '--receipts', put(w.file()));
    expect(line7(r.stdout)).toMatch(/^check 7 {2}receipts and events match\s+pass$/);
    expect(r.stdout).toContain('\n    - Requests in the receipts file: 9. With a receipt in this log: 9.');
    // (The shipped manifest list does not know this made-up manifest, which is check 3's and check 8's business, not check 7's.)
    expect([0, 3]).toContain(r.status);
    const j = JSON.parse(run(log, '--receipts', put(w.file()), '--json').stdout) as Report;
    expect(c7(j)).toMatchObject({ status: 'pass', witness: { file: true, receipts: 9, counts: { rows: 9 } } });
  });

  it('GUARD: without the file: PARTIAL, exit 3 (0 with --allow-partial)', () => {
    const r = run(log);
    expect(line7(r.stdout)).toContain('PARTIAL at seq');
    expect(line7(r.stdout)).toContain('RECEIPTS_NOT_CHECKED: this log holds 9 receipts');
    expect(r.status).toBe(3);
    expect(run(log, '--allow-partial').status).toBe(0);
  });

  it('GUARD (GAP-200): a log stripped of every receipt: exit 3 with no file, 0 only with --no-receipts, 1 with the file; --no-receipts beside --receipts is a usage error', () => {
    const remade = new Story().warm().open(SEED_1);
    remade.rule(remade.pick(true), DM_REPLY);
    const stripped = put(x3(remade.events()));
    const bare = run(stripped);
    expect(line7(bare.stdout)).toContain('PARTIAL  (LOG_HOLDS_NO_RECEIPT: ');
    expect(bare.status).toBe(3);
    const word = run(stripped, '--no-receipts');
    expect(line7(word.stdout)).toMatch(/nothing to check {2}\(this log holds no receipt/);
    // (The shipped manifest list does not know this made-up manifest, so checks 3 and 8 may be PARTIAL in the real command:
    // the exit is then 3 for THEIR reason, never check 7's. The exact 0 is asserted through verifyText above.)
    expect(bare.stdout.split('\n').find((l) => l.startsWith('result:'))).toMatch(/check [\d, ]*7 cannot stand behind/);
    expect(word.stdout.split('\n').find((l) => l.startsWith('result:'))).not.toMatch(/7 cannot stand behind/);
    expect([0, 3]).toContain(word.status);
    const withFile = run(stripped, '--receipts', put(w.file()));
    expect(line7(withFile.stdout)).toMatch(/FAIL/);
    expect(withFile.stdout).toContain('RECEIPT_NOT_IN_LOG');
    expect(withFile.status).toBe(1);
    expect(run(stripped, '--no-receipts', '--receipts', put(w.file())).status).toBe(2);
    expect(run('--help').stdout).toContain('--no-receipts      YOUR WORD that your edge has NEVER been given a receipt');
  });

  it('GUARD: a forged log with the file: FAIL, exit 1 (and --allow-partial does not soften it)', () => {
    const f = forgedAtWrite(PERSON, w.events(), w.file(), (recs) => { find(recs, 'item.observed', inv).payload['personWritten'] = true; });
    const forged = put(x3(f.events, w.events()));
    const r = run(forged, '--receipts', put(f.file));
    expect(line7(r.stdout)).toMatch(/FAIL at seq \d+$/);
    expect(r.stdout).toContain('\n    - SENT_DIFFERS at row 4 of the receipts file, seq');
    expect(r.stdout).toContain('result: FAILED');
    expect(r.status).toBe(1);
    expect(run(forged, '--receipts', put(f.file), '--allow-partial').status).toBe(1);
  });

  it('GUARD: a receipts file that is refused, cannot be read, or is given twice: exit 2, and never "FAILED"', () => {
    const refused = run(log, '--receipts', put({ ...w.file(), version: 2 }));
    expect(refused.status).toBe(2);
    expect(refused.stdout).toContain('cannot verify: the receipts file states version 2: this verifier reads version 1. Update the verifier');
    expect(refused.stdout).toContain('result: NOT VERIFIED');
    expect(refused.stdout).not.toContain('FAILED');
    expect(run(log, '--receipts', put({ ...w.file(), version: 2 }), '--allow-partial').status).toBe(2);
    expect(run(log, '--receipts', join(dir, 'nope.json')).status).toBe(2);
    expect(run(log, '--receipts').status).toBe(2);
    const twice = run(log, '--receipts', put(w.file()), '--receipts', put(w.file()));
    // Piece 5a: a second `--receipts` is another install's file, no longer a usage error. The SAME record twice is refused.
    expect(twice.status).toBe(2);
    expect(twice.stdout).toContain('cannot verify: receipts files 1 and 2 are the same record');
    expect(twice.stdout).toContain('result: NOT VERIFIED');
    expect(twice.stdout).not.toContain('FAILED');
  });
});

// ── The fix round after the two reviews of this piece ─────────────────────────────────────

const RESTORED = (t: string, n = 1) => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: t, idempotency_key: idem.logRestored(n), payload: { n } }) as const;
/** An outcome the edge observed for item n's ruling, as its entry (whether or not the log ever held it). */
const outcomeEntry = (n: number, outcome = 'accepted', basis = 'connections'): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: wRidOf(n) as never, outcome: outcome as never, basis: basis as never, observedAt: at(5) as never }), itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, observedAt: at(5),
});
/** A ruling the edge made on item n, as its entry. */
const rulingEntry = (n: number, decisionType = DM_SKIP): ReceiptsEntry => ({
  type: 'ruling', digest: OTHER, itemId: wItemOf(n), observation: 1, rulingId: wRidOf(n), contentHash: contentOf(n), tupleHash: TH, decisionType, answer: 'settle', edgeChecks: [],
});

describe('A1: what the edge sent and the log holds nowhere is counted, by kind, and is never a pass', () => {
  /** The base story, then `withheld` adds the edge's rows for things the ledger kept out of its log. */
  const withheld = (add: (b: ReturnType<typeof base>) => void) => { const b = base(); add(b); return verify(b.w.events(), b.w.file()); };
  const cases: Array<[string, (b: ReturnType<typeof base>) => void, Record<string, number>]> = [
    ['an outcome the ledger answered "refused" for', (b) => { b.w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(b.inv)], acks: [{ ack: 'refused', status: 'rejected', code: 'OUTCOME_BEFORE_DUE' }] })); }, { outcome: 1 }],
    ['an outcome whose answer did not name it (`none`), in a request that has its receipt', (b) => { b.w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(b.inv)], acks: [{ ack: 'none' }] })); }, { outcome: 1 }],
    ['an outcomes post the ledger never answered (the row is still open)', (b) => { b.w.ghost('/v1/outcomes', [outcomeEntry(b.inv)]); }, { outcome: 1 }],
    ['an outcomes post the edge gave up on (`EDGE_TIMED_OUT`) and the log holds nothing of', (b) => { b.w.ghost('/v1/outcomes', [outcomeEntry(b.inv)], { code: 'EDGE_TIMED_OUT' }); }, { outcome: 1 }],
    ['a request refused whole (4xx), with a ruling and an outcome in it', (b) => { b.w.ghost('/v1/rulings', [rulingEntry(b.held)], { status: 409, code: 'PERSON_BUSY' }); b.w.ghost('/v1/outcomes', [outcomeEntry(b.inv)], { status: 503, code: 'HTTP_503' }); }, { ruling: 1, outcome: 1 }],
    ['the rulings it would have counted as misses, each answered "refused"', (b) => { b.w.request('/v1/rulings', () => ({ entries: [rulingEntry(b.held), rulingEntry(7001), rulingEntry(7002)], acks: [1, 2, 3].map(() => ({ ack: 'refused' as const, status: 'rejected', code: 'STALE_CONTENT' })) })); }, { ruling: 3 }],
  ];
  it.each(cases)('GUARD: %s: PARTIAL SENT_WAITING (exit 3), counted on the line', (_name, add, want) => {
    const r = withheld(add);
    const n = Object.values(want).reduce((a, b) => a + b, 0);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'SENT_WAITING', witness: { counts: { unrecorded: { item: 0, ruling: 0, outcome: 0, hold: 0, replay: 0, ...want } } } });
    expect(partials(r)).toEqual({ SENT_WAITING: n });
    expect(c7(r).partials).toEqual([{ code: 'SENT_WAITING', count: n }]);
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: false, partial: true, exit: 3 });
    expect(formatReport(r)).toContain(`    - Things your edge sent that this log does not hold (refused, not named, or never answered): ${n} (`);
    expect(c7(r).detail).toContain('What to do: run a sweep, export the receipts file, then the log, and run this again');
  });

  it('GUARD: a thing is counted once, however many requests carried it; and one a LATER request got recorded is not counted at all', () => {
    // The outcome is sent three times and never taken.
    const thrice = withheld((b) => { for (let i = 0; i < 3; i++) b.w.ghost('/v1/outcomes', [outcomeEntry(b.inv)], { code: 'EDGE_TIMED_OUT' }); });
    expect(partials(thrice)).toEqual({ SENT_WAITING: 1 });
    // Refused first (too early), recorded later: an honest everyday case, and a pass.
    const later = withheld((b) => {
      const e = outcomeEntry(b.inv);
      b.w.request('/v1/outcomes', () => ({ entries: [e], acks: [{ ack: 'refused', status: 'rejected', code: 'OUTCOME_BEFORE_RULING' }] }));
      b.w.outcome(b.inv, 'accepted', 'connections', ['accept']);
    });
    expect(c7(later).status).toBe('pass');
  });
});

describe('A2: a restore marker explains only a receipt missing where the marker stands', () => {
  /** Three hellos in the log; the record holds a fourth receipt, `LOST`, between the first and the second. `marker`: where the log says it was restored. */
  const build = (marker: 'start' | 'at-the-loss' | 'end' | 'none') => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    if (marker === 'start') w.s.push(RESTORED(w.s.tick()));
    w.hello();
    if (marker === 'at-the-loss') w.s.push(RESTORED(w.s.tick()));
    // (An honest ledger says of a seat's first receipt after a marker that it is one.)
    w.hello(marker === 'at-the-loss' ? { answer: { restoredSince: true } } : {});
    w.hello();
    if (marker === 'end') w.s.push(RESTORED(w.s.tick()));
    const rows = draftsOf(w.file());
    const lost = structuredClone(post(rows, 0));
    lost.post = 'e0000000-0000-4000-8000-000000000099';
    lost.sentAfter = post(rows, 0).answer!.receipt;
    lost.answer = { ...lost.answer!, receipt: LOST };
    rows.splice(1, 0, lost);
    rows.forEach((x, i) => { const a = (x as PostDraft).answer!; a.n = i + 1; a.order = i + 1; });
    return verify(w.events(), receiptsFile(rows));
  };

  it('GUARD: the marker stands where the missing receipt was, and the edge was answered after it: excused (PARTIAL LOG_RESTORED), not failed', () => {
    const r = build('at-the-loss');
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
  });

  it('GUARD: the marker stands anywhere else (at the START, or at the end), with the receipts before and after the missing one all present: FAIL RECEIPT_NOT_IN_LOG', () => {
    for (const where of ['start', 'end'] as const) {
      const r = build(where);
      expect(c7(r).status, where).toBe('fail');
      expect(failed(r), where).toEqual(['RECEIPT_NOT_IN_LOG [not-at-the-restore]']);
      expect(exitCode(r, false), where).toBe(1);
    }
    expect(failed(build('none'))).toEqual(['RECEIPT_NOT_IN_LOG']);
  });

  it('GUARD: a log WRITTEN AGAIN is not a restore: a missing receipt whose request has ANOTHER receipt in the log, under the same seat, FAILS, marker or not', () => {
    const { w, inv } = base();
    const honest = w.events();
    // The ledger changes one fact, hashes the rest again, and writes a marker to make it look like a restore.
    const forged = forgedLater(PERSON, honest, (recs) => {
      const i = recs.indexOf(find(recs, 'item.observed', inv));
      recs[i]!.payload['personWritten'] = true;
      recs.splice(i, 0, { ...RESTORED(recs[i]!.at) });
    });
    const r = verify(forged, w.file(), honest);
    expect(c7(r).status).toBe('fail');
    expect(new Set(failed(r))).toEqual(new Set(['RECEIPT_NOT_IN_LOG [written-again]']));
    expect(c7(r).witness!.failureCount).toBe(6);
  });
});

describe('A3: the listed flag where an item is observed in one epoch and ruled in the next', () => {
  /**
   * An item observed at the very end of epoch 1 (opened at `firstRate`) and ruled, inside 24 hours, in epoch 2 (which draws).
   * `flag`: whether the item says `manifestListed`. `n`: how many such items.
   */
  const across = (firstRate: number, flag: boolean, n = 1) => {
    const s = new Story().open(SEED_1, firstRate);
    while (!epochMayCloseAt(s.openedAt, at(s.t + 1))) s.t += DAY;
    const items: Rec[] = [];
    const rest: Rec[] = [];
    const keep = { seed: s.seed, rate: s.rate, epoch: s.epoch, t: s.t };
    s.seed = SEED_2; s.rate = 200; s.epoch = 2; s.listed = flag;
    for (let i = 0; i < n; i++) {
      const before = s.recs.length;
      s.rule(s.pick(true), DM_REPLY);
      for (const r of s.recs.splice(before) as Rec[]) (r.type === 'item.observed' ? items : rest).push(r);
    }
    Object.assign(s, keep);
    for (const item of items) { item.at = at(s.t); item.payload['receivedAt'] = at(s.t); s.recs.push(item); }
    s.close().open(SEED_2, 200, { tick: 0 });
    for (const r of rest) { r.at = r.type === 'type.created' ? at(s.t) : r.type === 'ruling.recorded' || r.type === 'card.opened' ? s.tick() : at(s.t); s.recs.push(r); }
    s.turn();
    return verify(s.events());
  };

  it('GUARD (as before): observed while an epoch that draws is open, a missing flag FAILS at the item (LISTED_FLAG_MISSING), wherever its ruling falls', () => {
    expect(c3(across(200, true)).status).toBe('pass');
    expect(c3(across(200, false))).toMatchObject({ status: 'fail', code: 'LISTED_FLAG_MISSING' });
  });

  it('PINNED, and why it is not a failure: observed while NOTHING draws (a week at rate 0) and ruled in the next, drawing week. An honest ledger writes no flag there (it writes one only while the sampler or adaptation is on), so the ruling is a LOST DRAW, said by name; and that next week is in no rate anyway', () => {
    // Worked through: a ruling is within 24 hours of its item, so it falls in the item's own epoch or the next one. An item with
    // no flag that this rule does not fail was observed with no epoch open or in one at rate 0; the epoch after either is left
    // out of every match, miss and rate for good (the first epoch, a changed rate, or after an abandonment). So no check that
    // could count is lost this way. What IS lost is named on check 3's line, and two or more make the check PARTIAL.
    const one = across(0, false);
    expect(c3(one).status).toBe('pass');
    expect(c3(one).detail).toContain('of 1 ruling the seeds draw, not eligible: 1 unlisted');
    expect(c3(one).detail).toContain('epoch 2 (it opened at a changed rate)');
    const two = across(0, false, 2);
    expect(c3(two)).toMatchObject({ status: 'partial', code: 'DRAWS_LOST_TO_TIMING' });
    expect(c3(two).detail).toContain('not eligible: 2 unlisted');
    // With the flag, the same rulings are drawn.
    expect(c3(across(0, true, 2)).detail).toContain('of 2 rulings the seeds draw, none was not eligible');
  });
});

describe('A4: whose event, and whose receipt', () => {
  it('GUARD: an event whose payload names another seat than its own actor is not the row\'s sending (SENT_DIFFERS)', () => {
    const cases: Array<[string, string, (b: ReturnType<typeof base>) => number, string]> = [
      ['item.observed', 'seatId', (b) => b.inv, 'SENT_DIFFERS [item]'], ['ruling.recorded', 'seatId', (b) => b.inv, 'SENT_DIFFERS [ruling]'],
      ['outcome.observed', 'seatId', (b) => b.dm, 'SENT_DIFFERS [outcome]'], ['hold.raised', 'raisedBy', (b) => b.held, 'SENT_DIFFERS [hold]'],
    ];
    for (const [type, key, which, want] of cases) {
      const { r } = atWrite((recs, b) => { find(recs, type, which(b)).payload[key] = SEAT_B; });
      expect(failed(r), type).toEqual([want]);
    }
    const replay = atWrite((recs) => { recs.find((x) => x.type === 'replay.run')!.payload['seatId'] = SEAT_B; });
    expect(failed(replay.r)).toEqual(['SENT_DIFFERS [replay]']);
  });

  it('GUARD: where the answer names a seat, its receipt stands under THAT seat: the ledger cannot tell the edge "you are the other seat" and write the receipt under the old one', () => {
    // The hello's answer said seat B; the log's receipt for it is seat A's. (From there the edge would name seat A's receipts
    // as another seat's, and an observation with its `after` dropped would be excused.)
    const r = withRows((rows) => { post(rows, 0).answer!.seatId = SEAT_B; });
    expect(c7(r).status).toBe('fail');
    expect(failed(r)).toContain('RECEIPT_NOT_IN_LOG [another-request]');
  });
});

describe('B1: the log exported BEFORE the edge ran again (an everyday order)', () => {
  it('GUARD: every missing receipt of the record\'s tail is RECEIPT_AFTER_HEAD, one with no place of its own too; the line leads with the remedy, and never says "removed or rewritten"', () => {
    const b = base();
    const exported = b.w.events();
    // After the export: an items post whose answer was lost, a hello, and the lost answer coming back (a receipt with no place); then one more hello.
    const n = b.w.pick(false);
    const row = b.w.item(n, 'dm', { lost: true });
    const receipt = b.w.events().at(-1)!.hash;
    b.w.hello();
    row.answer = { n: ++b.w.answers, at: at(b.w.s.t), status: 200, receipt, order: null, code: null, seatId: SEAT, replayed: true, resent: true, lastSentAt: at(b.w.s.t), acks: [{ ack: 'known', status: 'unchanged', itemId: wItemOf(n), observation: 1 }] };
    b.w.hello();
    const r = verify(exported, b.w.file());
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_AFTER_HEAD' });
    expect(failed(r)).toEqual(['RECEIPT_AFTER_HEAD', 'RECEIPT_AFTER_HEAD', 'RECEIPT_AFTER_HEAD']);
    const first = c7(r).detail!.split('\n')[0]!;
    expect(first).toContain('RECEIPT_AFTER_HEAD at row 10 of the receipts file: this log ends before a receipt your edge holds. FIRST TRY THIS: your edge may simply have run after this log was exported, so let no sweep run, export the receipts file FIRST');
    expect(c7(r).detail).not.toContain('removed or rewritten');
    // Exported in the right order (the receipts file first, then the log), the same run is a pass.
    expect(c7(verify(b.w.events(), b.w.file())).status).toBe('pass');
  });

  it('GUARD: but a log that goes on with OTHER receipts was written again, not exported early', () => {
    const { w, inv } = base();
    const r = verify(forgedLater(PERSON, w.events(), (recs) => { find(recs, 'item.observed', inv).payload['personWritten'] = true; }), w.file(), w.events());
    expect(failed(r).every((f) => f.startsWith('RECEIPT_NOT_IN_LOG'))).toBe(true);
    expect(c7(r).detail).toContain('removed or rewritten');
  });

  it('GUARD: nor is a log that was cut and then went on with a request the record does not hold: its missing receipts are RECEIPT_NOT_IN_LOG, not "the log ends early"', () => {
    const { w } = base();
    const honest = w.events();
    const cut = honest.findIndex((e) => e.type === 'receipt.issued' && e.payload['post'] === 'e0000000-0000-4000-8000-000000000007');
    const forged = forgedLater(PERSON, honest, (recs) => [...recs.slice(0, cut + 1), { ...recs[cut]!, idempotency_key: idem.receiptIssued(SEAT, 'e0000000-0000-4000-8000-000000000088'), payload: { ...recs[cut]!.payload, post: 'e0000000-0000-4000-8000-000000000088' } }]);
    const r = verify(forged, w.file(), honest);
    expect(failed(r)).toEqual(['RECEIPT_NOT_IN_LOG', 'RECEIPT_NOT_IN_LOG']);
    expect(c7(r).detail).toContain('removed or rewritten');
  });

  it('B2: SEAT_EVENT_NOT_SENT says the honest cause and what to do', () => {
    const { r } = atWrite((recs, b) => {
      const i = recs.findIndex((x) => x.type === 'hold.raised');
      recs.splice(i, 0, { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, content_hash: null, type: 'outcome.observed', at: recs[i]!.at, idempotency_key: idem.outcome(wRidOf(b.inv), 'accepted', 'connections'),
        payload: { itemId: wItemOf(b.inv), rulingId: wRidOf(b.inv), outcome: 'accepted', basis: 'connections', outcomeActions: ['accept'], observedAt: recs[i]!.at, seatId: SEAT } });
    });
    expect(c7(r).detail).toContain('your edge\'s data folder was put back from a backup, so its record forgot what it sent. If so, run: bantuo-edge witness gap; then a sweep; then export both files again');
  });
});

describe('B3: the sentence of CHECKS_BEFORE_FIRST_RECEIPT says what the counts really do with those checks', () => {
  it('GUARD: drawn in an epoch that is not vouched for (the first): none is in a lower bound, and the sentence does not say one is; the log is PARTIAL all the same', () => {
    const s = new Story().open(SEED_1);
    for (let i = 0; i < 2; i++) { const k = s.pick(true); s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); }
    const w = new Witnessed(s);
    w.hello();
    s.turn();
    w.hello();
    const r = verify(w.events(), w.file());
    expect(c7(r).status).toBe('pass');
    expect(c3(r)).toMatchObject({ status: 'partial', code: 'CHECKS_BEFORE_FIRST_RECEIPT', partials: [{ code: 'CHECKS_BEFORE_FIRST_RECEIPT', count: 2 }] });
    expect(r.measures!.kinds.find((k) => k.kind === 'dm')!.silent.drawnBeforeReceipt).toBeUndefined();
    expect(c3(r).detail).toContain('(2 checks): checks were drawn before this log\'s first receipt');
    expect(c3(r).detail).toContain('None of them is in a match, a miss or a headline rate. None of them is counted in a lower bound; all 2 are in no rate at all (the epoch is not vouched for, or has not closed, or the check is still open). Whatever check 7 says, this log is not a full pass');
    expect(c3(r).detail).not.toMatch(/each rate below|LOWER BOUND of each/);
    expect(exitCode(r, false)).toBe(3);
  });

  it('GUARD: some in a vouched, closed epoch and some not: both numbers, and no rate is promised where none is printed', () => {
    const s = new Story().open(SEED_1);
    { const k = s.pick(true); s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); }
    s.turn();
    for (let i = 0; i < 3; i++) { const k = s.pick(true); s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); }
    s.turn();
    const w = new Witnessed(s);
    w.hello();
    const r = verify(w.events(), w.file());
    expect(c3(r).partials).toEqual([{ code: 'CHECKS_BEFORE_FIRST_RECEIPT', seq: expect.any(Number), count: 4 }]);
    expect(c3(r).detail).toContain('3 of them are counted as missed in a lower bound (no rate is printed for this log, so it is not shown); the other 1 is in no rate at all');
  });
});

describe('B4: guards a reviewer broke with no test failing', () => {
  /** The base story, then seat A sends the `dm` item again and is told what `ack` says. */
  const again = (ack: Record<string, unknown>, entry: Record<string, unknown> = {}) => {
    const b = base();
    const first = post(draftsOf(b.w.file()), 1).entries[0]!;
    b.w.request('/v1/items', () => ({ entries: [{ ...first, ...entry } as never], acks: [ack as never] }));
    return verify(b.w.events(), b.w.file());
  };

  it('GUARD (1): `stale` is other content received LATER; at the SAME time it is not borne out', () => {
    const b = base();
    const was = b.w.events().find((e) => e.type === 'item.observed' && e.payload['itemId'] === wItemOf(b.dm))!.payload['receivedAt'] as string;
    expect(failed(again({ ack: 'stale', status: 'stale', itemId: wItemOf(b.dm), observation: 1 }, { contentHash: OTHER, receivedAt: was }))).toEqual(['SENT_NOT_IN_LOG [stale-item]']);
  });

  it('GUARD (2): a request with no answer is found by its own id only under ITS seat: another seat\'s receipt for the same id is another seat\'s request', () => {
    const { w } = base();
    w.createSeat(SEAT_B);
    const other = new Witnessed(w.s, { seat: SEAT_B, base: 700 });
    other.hello();
    // Seat A's record holds an open request under the very id seat B's hello used.
    w.posts = 700;
    w.ghost('/v1/outcomes', [outcomeEntry(1234)]);
    const r = verify(w.events(), w.file());
    expect(c7(r).witness!.counts).toMatchObject({ rowsInLog: 9, landedUnanswered: 0, unrecorded: { outcome: 1 } });
  });

  it('GUARD (3): `duplicate` is borne out by an `item.duplicate` of the ROW\'S seat, not of another', () => {
    const b = base();
    b.w.createSeat(SEAT_B);
    const other = new Witnessed(b.w.s, { seat: SEAT_B, base: 500 });
    other.hello();
    other.request('/v1/items', () => {
      other.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT_B, content_hash: null, type: 'item.duplicate', at: other.s.tick(), idempotency_key: idem.itemDuplicate(SEAT_B as never, wItemOf(b.dm) as never, 1),
        payload: { itemId: wItemOf(b.dm), seatId: SEAT_B, contentHash: contentOf(b.dm) } });
      return { entries: [], acks: [] };
    });
    // Seat A is told "duplicate" for the same item and version, and has no `item.duplicate` of its own.
    b.w.newest = other.newest;
    b.w.request('/v1/items', (after) => ({ entries: [{ type: 'item', digest: OTHER, nonce: nonceOf(9100), contentHash: contentOf(b.dm), manifestHash: MANIFEST_HASH, receivedAt: at(1), after }],
      acks: [{ ack: 'duplicate', status: 'duplicate', itemId: wItemOf(b.dm), observation: 1 }] }));
    expect(failed(verify(b.w.events(), b.w.file()))).toContain('SENT_NOT_IN_LOG [duplicate-item]');
  });

  it('GUARD (4): a request\'s events stand after its seat\'s receipt before, whatever older receipt the request named', () => {
    // Two requests with lost answers, both naming the same receipt: an item, then its ruling. The ledger writes the ruling
    // BEFORE the item's receipt (inside the first request). The second request named a receipt older than that.
    const b = base();
    const n = b.w.pick(false);
    const first = b.w.item(n, 'dm', { lost: true });
    b.w.ruling(n, DM_SKIP, { lost: true, card: false });
    const honest = b.w.events();
    // (Piece 5e: both requests stand after the newest receipt the edge holds, so what they wrote is in no count yet.)
    expect(failed(verify(honest, b.w.file()))).toEqual([]);
    expect(Object.keys(partials(verify(honest, b.w.file())))).toEqual(['SENT_WAITING', 'TAIL_NOT_COUNTED']);
    const f = forgedAtWrite(PERSON, honest, b.w.file(), (recs) => {
      const e = find(recs, 'ruling.recorded', n);
      recs.splice(recs.indexOf(e), 1);
      recs.splice(recs.findIndex((x) => x.type === 'receipt.issued' && x.payload['post'] === first.post), 0, e);
      const t = recs.map((x) => x.at).sort();
      recs.forEach((x, i) => { x.at = t[i]!; });
    });
    expect(failed(verify(f.events, f.file, honest))).toEqual(['SEAT_EVENT_NOT_SENT [ruling]']);
  });

  it('GUARD (5): RESTORE_FLAG_UNSAID for each word on its own: the log records an unknown `after` and the record\'s answer says only `restoredSince`', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.s.push(RESTORED(w.s.tick()));
    w.newest = LOST;
    w.hello({ receipt: { unknownAfter: LOST }, answer: { restoredSince: true } });
    w.hello();
    const r = verify(w.events(), w.file());
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ RESTORE_FLAG_UNSAID: 1, LOG_RESTORED: 1 });
    // And the other word alone: a seat's first receipt after a marker, nothing unknown named, and the record's answer says nothing.
    const quiet = new Witnessed(new Story().warm().open(SEED_1));
    quiet.hello();
    quiet.s.push(RESTORED(quiet.s.tick()));
    quiet.hello();
    quiet.hello();
    expect(partials(verify(quiet.events(), quiet.file()))).toEqual({ RESTORE_FLAG_UNSAID: 1, LOG_RESTORED: 1 });
  });

  it('GUARD (6, 8, 10, 11): `known` is held to the log for every kind: an outcome by its name AND basis; a ruling only BEFORE the request\'s receipt; a hold; a replay report', () => {
    const b = base();
    const rows = draftsOf(b.w.file());
    const o = post(rows, 5).entries[0]!;
    if (o.type !== 'outcome') throw new Error('row 6 is the outcome');
    const known = (route: '/v1/outcomes' | '/v1/holds' | '/v1/replays', entry: ReceiptsEntry) => {
      const x = base();
      x.w.request(route, () => ({ entries: [entry], acks: [{ ack: 'known', status: 'replayed' }] }));
      return failed(verify(x.w.events(), x.w.file()));
    };
    expect(known('/v1/outcomes', o)).toEqual([]);
    expect(known('/v1/outcomes', { ...o, basis: 'list' })).toEqual(['SENT_NOT_IN_LOG [known-outcome]']);
    expect(known('/v1/holds', { type: 'hold', digest: OTHER, itemId: wItemOf(b.held), reason: 'trigger' })).toEqual([]);
    expect(known('/v1/holds', { type: 'hold', digest: OTHER, itemId: wItemOf(b.dm), reason: 'trigger' })).toEqual(['SENT_NOT_IN_LOG [known-hold]']);
    expect(known('/v1/replays', { type: 'replay', digest: OTHER, runId: '9a9b9c9d-1e2f-4a3b-8c4d-000000000001' })).toEqual([]);
    expect(known('/v1/replays', { type: 'replay', digest: OTHER, runId: '9a9b9c9d-1e2f-4a3b-8c4d-000000000077' })).toEqual(['SENT_NOT_IN_LOG [known-replay]']);
    // A ruling the ledger said it "already held" BEFORE the log holds it: the ruling stands after that request's receipt.
    const twin = new Witnessed(new Story());
    twin.hello();
    twin.item(5000, 'invite');
    const entry = twin.ruling(5000, INVITE_ACCEPT).row.entries[0]!;
    const w = new Witnessed(new Story());
    w.hello();
    w.item(5000, 'invite');
    w.request('/v1/rulings', () => ({ entries: [entry], acks: [{ ack: 'known', status: 'replayed', rulingId: wRidOf(5000) }] }));
    w.ruling(5000, INVITE_ACCEPT);
    expect(failed(verify(w.events(), w.file()))).toEqual(['SENT_NOT_IN_LOG [known-ruling]']);
  });

  it('GUARD (7): the observation an entry states is the event\'s', () => {
    const r = withRows((rows) => { const e = post(rows, 4).entries[0]!; if (e.type === 'ruling') e.observation = 2; });
    expect(failed(r)).toEqual(['SENT_DIFFERS [ruling]']);
  });

  it('GUARD (9): a receipt found by the request\'s own id is held to the order too: it stands after the receipt the request named', () => {
    const b = base();
    const row = b.w.item(b.w.pick(false), 'dm', { lost: true });
    const hello = b.w.hello();
    // The record says the lost request named the receipt of the hello that, in the log, came AFTER it.
    row.sentAfter = hello.answer!.receipt;
    const r = verify(b.w.events(), b.w.file());
    expect(failed(r)).toContain('RECEIPT_ORDER [before-the-receipt-it-named]');
  });
});

describe('A5: what rests on a seat the file does not witness is counted on the line', () => {
  it('"already held" answers borne out only by another seat\'s event, and holds another seat raised, are named with their counts (not judged: that needs every install\'s file)', () => {
    const b = base();
    b.w.createSeat(SEAT_B);
    const other = new Witnessed(b.w.s, { seat: SEAT_B, base: 500 });
    other.hello();
    // Seat B is told the first seat's `dm` item is a duplicate, and that a ruling on it is already held (seat A's).
    other.request('/v1/items', (after) => {
      other.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT_B, content_hash: null, type: 'item.duplicate', at: other.s.tick(), idempotency_key: idem.itemDuplicate(SEAT_B as never, wItemOf(b.dm) as never, 1),
        payload: { itemId: wItemOf(b.dm), seatId: SEAT_B, contentHash: contentOf(b.dm) } });
      return { entries: [{ type: 'item', digest: OTHER, nonce: nonceOf(9000), contentHash: contentOf(b.dm), manifestHash: MANIFEST_HASH, receivedAt: at(1), after }], acks: [{ ack: 'duplicate', status: 'duplicate', itemId: wItemOf(b.dm), observation: 1 }] };
    });
    other.request('/v1/rulings', () => ({ entries: [rulingEntry(b.dm, DM_REPLY)], acks: [{ ack: 'known', status: 'duplicate', rulingId: wRidOf(b.dm) }] }));
    const r = verify(b.w.events(), other.file());
    expect(failed(r)).toEqual([]);
    expect(c7(r).witness!.counts).toMatchObject({ entriesKnown: 2, restOnUnwitnessed: 2, holdsByUnwitnessedSeats: 1 });
    expect(formatReport(r)).toContain('    - Resting on a seat this file does not witness (counted, not judged: that needs every install\'s file): 2 "already held" answers, 1 hold raised.');
    // With nothing of the kind, the line is not printed.
    const own = base();
    expect(formatReport(verify(own.w.events(), own.w.file()))).not.toContain('Resting on a seat');
  });
});

describe('the keyed content hash marker (`contentKeyed`) on an item the edge sent', () => {
  /**
   * A witnessed log with one item that says its content hash is keyed, as an edge that keys it sends it, and one that
   * does not (the fixture marks every observation unless told otherwise). The second is what a ledger that issues
   * receipts refuses: 7e still matches it digest for digest, and check 7 names it (`UNKEYED_UNDER_RECEIPT`, t4-k4.test.ts).
   */
  const marked = () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    const a = w.pick(false);
    w.item(a, 'dm', { payload: { contentKeyed: true } });
    const b = w.pick(false);
    w.item(b, 'dm', { payload: UNKEYED });
    return { w, a, b };
  };

  it('GUARD: the reader takes the marker on an item entry (core\'s schema), the digest is recomputed with the event\'s, and both entries are matched (the marked one, and the one without); a truly unknown key is still refused as one', () => {
    const { w } = marked();
    const file = w.file();
    const entries = file.rows.flatMap((r) => (r.kind === 'post' ? r.entries : []));
    expect(entries.map((e) => (e.type === 'item' ? e.contentKeyed : null))).toEqual([true, undefined]);
    expect(parseReceipts(JSON.stringify(file))).toMatchObject({ ok: true });
    const r = verify(w.events(), file);
    expect(c7(r).witness).toMatchObject({ counts: { entriesMatched: 2 } });
    expect(c7(r).witness!.failures).toBeUndefined();
    // No step of 7a to 7f finds anything: the one reason this log is not a pass is the observation without the marker.
    expect((c7(r).partials ?? []).map((p) => p.code)).toEqual(['UNKEYED_UNDER_RECEIPT']);
    const odd = JSON.parse(JSON.stringify(file)) as { rows: Array<{ entries: Array<Record<string, unknown>> }> };
    odd.rows[1]!.entries[0]!['contentSalted'] = true;
    expect(parseReceipts(JSON.stringify(odd))).toEqual({ ok: false, problem: 'the receipts file holds a key this verifier does not know, at row 2 (entries 1): perhaps it was written by a newer edge. Update the verifier' });
  });

  it('GUARD (the ledger takes the marker OFF an observation the edge sent marked, or puts it ON one it sent without): SENT_DIFFERS [content-keyed]', () => {
    const strip = marked();
    const off = forgedAtWrite(PERSON, strip.w.events(), strip.w.file(), (recs) => { delete find(recs, 'item.observed', strip.a).payload['contentKeyed']; });
    expect(failed(verify(off.events, off.file, strip.w.events()))).toEqual(['SENT_DIFFERS [content-keyed]']);
    const add = marked();
    const on = forgedAtWrite(PERSON, add.w.events(), add.w.file(), (recs) => { find(recs, 'item.observed', add.b).payload['contentKeyed'] = true; });
    expect(failed(verify(on.events, on.file, add.w.events()))).toEqual(['SENT_DIFFERS [content-keyed]']);
  });

  it('GUARD: an entry whose clear word is not the one inside its own digest (it says "keyed", its digest and the event say not) is SENT_DIFFERS [content-keyed] too', () => {
    const { w } = marked();
    const rows = draftsOf(w.file());
    const e = post(rows, 2).entries[0]!;
    if (e.type !== 'item') throw new Error('row 3 is the unmarked item');
    e.contentKeyed = true;
    expect(failed(verify(w.events(), receiptsFile(rows)))).toEqual(['SENT_DIFFERS [content-keyed]']);
  });
});
