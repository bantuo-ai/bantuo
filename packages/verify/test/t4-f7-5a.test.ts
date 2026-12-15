import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { drawU, idem, isDrawn, itemIdOf2, rulingId, witnessItemEntry, witnessOutcomeDigest, witnessRulingDigest, type ChainedEvent, type Hex256, type ReceiptsEntry, type ReceiptsFile } from '@bantuo/core';
import { exitCode, formatReport, verifyText, type Report } from '../src/report.ts';
import { ALL_INSTALLS_NOT_APPLIED, anchoringByPosition, checkWitness, WITNESS_FAIL_CODES, WITNESS_FAIL_MEANING, WITNESS_LIMITS, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_MEANING, type Anchoring } from '../src/witness.ts';
import { walk } from '../src/walk.ts';
import { at, contentOf, DM_REPLY, DM_SKIP, export3, itemKeyOf, itemOf, MANIFEST_HASH, PERSON, SEAT, SEED_1, Story, TH } from './p5-fixture.ts';
import { draftsOf, nonceOf, receiptsFile, SEAT_B, sentOf, wItemOf, Witnessed, wRidOf, type Draft, type PostDraft } from './f7-fixture.ts';

/**
 * The edge as witness, piece 5a: several receipts files (one per install of the edge), the
 * person's word `--all-installs`, and step 7g (anchoring against the record). Every log and
 * every file is built with core's own functions (`f7-fixture.ts`); every id, hash and time is
 * made up. Every test marked GUARD was run with its guard taken out on purpose and seen to
 * fail (the table is in the PR).
 *
 * THE MADE-UP SEAT. A dishonest ledger invents a seat ("B") and writes events in its name AT
 * THE TIME, while the edge ("A") is given receipts over them. Nothing A sent differs from
 * what the log holds, so steps 7b to 7f pass. What is left is that A's file does not know
 * seat B: PARTIAL without the person's word, FAIL with it.
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const SEAT_C = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
const OTHER = 'ab'.repeat(32);
const text = (events: ChainedEvent[]) => JSON.stringify(export3(events));
const verify = (events: ChainedEvent[], files: readonly ReceiptsFile[], allInstalls = false): Report =>
  verifyText(text(events), { receiptsTexts: files.map((f) => JSON.stringify(f)), ...(allInstalls ? { allInstalls: true } : {}) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const lines7 = (r: Report) => (c7(r).detail ?? '').split('\n');
const seatEv = (seatId: string) => ({ person_id: PERSON, actor_kind: 'seat', actor_id: seatId } as const);

/** Install A has said hello; the ledger has created seat B; `b` writes in seat B's name on the same log. */
function twoSeats() {
  const a = new Witnessed(new Story().warm().open(SEED_1));
  a.hello();
  a.createSeat(SEAT_B);
  const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
  return { a, b };
}
/** What `Witnessed.ruling` needs to know of an item another install observed (its own map is private). */
const knows = (w: Witnessed, n: number) => { (w as unknown as { observedAt: Map<number, string> }).observedAt.set(n, w.events().find((e) => e.type === 'item.observed' && e.payload['itemId'] === wItemOf(n))!.payload['receivedAt'] as string); };
const rulingEntry = (n: number, decisionType: string): ReceiptsEntry => ({
  type: 'ruling', digest: witnessRulingDigest({ rulingId: wRidOf(n), decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9, edgeChecks: [], hasDraft: false }),
  itemId: wItemOf(n), observation: 1, rulingId: wRidOf(n), contentHash: contentOf(n), tupleHash: TH, decisionType, answer: 'settle', edgeChecks: [],
});
const outcomeEntry = (n: number, outcome: string, basis: string, observedAt: string): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: wRidOf(n), outcome, basis, observedAt } as never), itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, observedAt,
});
/** Install `w` sends item `n` (first sent by another seat): the ledger writes ONE `item.duplicate` and answers with the id it holds. */
const sendsDuplicate = (w: Witnessed, n: number, nonce: number) => w.request('/v1/items', (after) => {
  w.s.push({ ...seatEv(w.seat), content_hash: null, type: 'item.duplicate', at: w.s.tick(), idempotency_key: idem.itemDuplicate(w.seat as never, wItemOf(n) as never, 1), payload: { itemId: wItemOf(n), seatId: w.seat, contentHash: contentOf(n) } });
  return { entries: [{ type: 'item', digest: OTHER, nonce: nonceOf(nonce), contentHash: contentOf(n), manifestHash: MANIFEST_HASH, receivedAt: at(w.s.t), after }], acks: [{ ack: 'duplicate', status: 'duplicate', itemId: wItemOf(n), observation: 1, adopted: true }] };
});

/**
 * Two honest installs of one person's edge on one ledger: A rules a dm and sees its reply; B (another computer) reads the
 * same inbox, so the ledger answers its copy of the dm `duplicate` and its ruling on it `known`; B also rules an item of its own.
 */
function twoInstalls() {
  const { a, b } = twoSeats();
  const dm = a.pick(true);
  a.rule(dm, DM_REPLY);
  b.hello();
  sendsDuplicate(b, dm, 9000);
  b.request('/v1/rulings', () => ({ entries: [rulingEntry(dm, DM_REPLY)], acks: [{ ack: 'known', status: 'duplicate', rulingId: wRidOf(dm) }] }));
  const own = b.pick(false);
  b.rule(own, DM_SKIP);
  a.outcome(dm, 'replied', 'thread', ['reply']);
  a.hello();
  b.hello();
  return { a, b, dm, own };
}

describe('several receipts files: one per install of the edge', () => {
  it('GUARD (honest): two installs, both files, and the person\'s word: check 7 passes, and the report says what each file covered', () => {
    const { a, b } = twoInstalls();
    const r = verify(a.events(), [a.file(), b.file()], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'pass' });
    const w = c7(r).witness!;
    expect(w.counts).toMatchObject({ rows: a.rows.length + b.rows.length, receiptsMissing: 0, seatEventsOtherSeats: 0, restOnUnwitnessed: 0, entriesKnown: 2 });
    expect(w.files).toEqual([
      { file: 1, usable: true, seats: 1, rows: a.rows.length, rowsInLog: a.rows.length, receiptsMissing: 0, firstSeq: expect.any(Number), newestSeq: expect.any(Number) },
      { file: 2, usable: true, seats: 1, rows: b.rows.length, rowsInLog: b.rows.length, receiptsMissing: 0, firstSeq: expect.any(Number), newestSeq: expect.any(Number) },
    ]);
    const firstReceipt = a.events().find((e) => e.type === 'receipt.issued')!.seq;
    expect(w.allInstalls).toEqual({ applied: true, fromSeq: firstReceipt });
    expect(lines7(r)).toContain('Receipts files given: 2.');
    expect(lines7(r).some((l) => l.startsWith(`Receipts file 2: ${b.rows.length} requests, ${b.rows.length} with a receipt in this log, from seq `))).toBe(true);
    expect(lines7(r).some((l) => l.startsWith('You said (--all-installs) that these files are every install') && l.includes(`fails from seq ${firstReceipt} on`) && l.endsWith('Events by a seat no file knows: 0.'))).toBe(true);
  });

  it('GUARD (honest): both files and no word: pass. What the ledger said it "already held" is borne out by the other install\'s file, whichever file is given first', () => {
    const { a, b } = twoInstalls();
    for (const files of [[a.file(), b.file()], [b.file(), a.file()]]) {
      const r = verify(a.events(), files);
      expect(c7(r)).toMatchObject({ status: 'pass', witness: { counts: { restOnUnwitnessed: 0, entriesKnown: 2, seatEventsOtherSeats: 0 } } });
      expect(c7(r).witness!.allInstalls).toBeUndefined();
      expect(c7(r).detail).not.toContain('Resting on');
    }
  });

  it('GUARD (honest, one file missing): no word: PARTIAL `SEAT_NOT_WITNESSED`, with the counts. With the word: FAIL `SEAT_NOT_IN_ANY_FILE`, and the honest cause is said first', () => {
    const { a, b } = twoInstalls();
    const aEvents = a.events().filter((e) => e.actor_kind === 'seat' && e.actor_id === SEAT).length;
    const without = verify(a.events(), [b.file()]);
    expect(failed(without)).toEqual([]);
    expect(c7(without)).toMatchObject({ status: 'partial', code: 'SEAT_NOT_WITNESSED' });
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: aEvents });
    // B's `duplicate` and `known` rest on A's observation and A's ruling, which no file given here vouches for.
    expect(c7(without).witness!.counts).toMatchObject({ restOnUnwitnessed: 2, seatEventsOtherSeats: aEvents });
    expect(exitCode(without, false)).toBe(3);
    const withWord = verify(a.events(), [b.file()], true);
    expect(c7(withWord)).toMatchObject({ status: 'fail', code: 'SEAT_NOT_IN_ANY_FILE' });
    expect(c7(withWord).witness!.failureCount).toBe(aEvents);
    expect(new Set(failed(withWord))).toEqual(new Set(['SEAT_NOT_IN_ANY_FILE [item]', 'SEAT_NOT_IN_ANY_FILE [ruling]', 'SEAT_NOT_IN_ANY_FILE [outcome]']));
    expect(exitCode(withWord, true)).toBe(1);
    // The first line of the detail: the everyday cause and what to do, before what it means otherwise.
    const first = lines7(withWord)[0]!;
    const cause = first.indexOf('FIRST CHECK THIS: have you run the edge anywhere else');
    const noFlag = first.indexOf('run this again WITHOUT --all-installs');
    const accusation = first.indexOf('the ledger wrote events in the name of a seat your edge never had');
    expect(cause).toBeGreaterThan(0);
    expect(noFlag).toBeGreaterThan(cause);
    expect(accusation).toBeGreaterThan(noFlag);
    expect(WITNESS_FAIL_MEANING.SEAT_NOT_IN_ANY_FILE).toContain('If that install is gone and its record with it (a lost laptop; a data folder that was deleted, so that the edge started over with a new sign-in and there is no journal to say was lost), you cannot say "all": run this again WITHOUT --all-installs');
    // B4: the whole data folder lost is named among the places an install may have been.
    expect(WITNESS_FAIL_MEANING.SEAT_NOT_IN_ANY_FILE).toContain('or THIS computer before its data folder was lost or replaced');
    expect(partials(withWord)).not.toHaveProperty('SEAT_NOT_WITNESSED');
  });

  it('GUARD (7a per file): a damaged file is unused and said so; the other file is still checked; and while one is damaged the word fails nothing', () => {
    const { a, b } = twoInstalls();
    const cut = { ...b.file(), rows: b.file().rows.slice(0, -1) };
    const r = verify(a.events(), [a.file(), cut], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_FILE_DAMAGED' });
    const w = c7(r).witness!;
    expect(w.partials![0]).toEqual({ code: 'RECEIPTS_FILE_DAMAGED', count: 1, file: 2, row: b.rows.length - 1, why: 'head' });
    expect(w.files![1]).toEqual({ file: 2, usable: false, damaged: { row: b.rows.length - 1, why: 'head' } });
    expect(w.files![0]).toMatchObject({ file: 1, usable: true, rows: a.rows.length });
    expect(w.allInstalls).toEqual({ applied: false, why: 'damaged-file' });
    // Seat B's events read as a seat no file knows: PARTIAL, not a failure, for as long as B's file is damaged.
    expect(partials(r)).toHaveProperty('SEAT_NOT_WITNESSED');
    expect(lines7(r)[0]).toContain('RECEIPTS_FILE_DAMAGED at row');
    expect(lines7(r)[0]).toContain('of receipts file 2 (1 file): a receipts file does not follow its own chain');
    expect(lines7(r)).toContain(`Receipts file 2: NOT USED: it does not follow its own chain at row ${b.rows.length - 1} [head].`);
    expect(lines7(r).some((l) => l.includes(`That word could fail nothing in this run: ${ALL_INSTALLS_NOT_APPLIED['damaged-file']}`))).toBe(true);
    // A's own file is still held to the log: a receipt of A's that the log lacks fails, damaged neighbour or not.
    const rows = draftsOf(a.file());
    (rows[1] as PostDraft).answer!.receipt = OTHER;
    expect((c7(verify(a.events(), [receiptsFile(rows), cut])).witness!.failures ?? []).map((f) => [f.code, f.file, f.row])).toContainEqual(['RECEIPT_NOT_IN_LOG', 1, 2]);
    // Every file damaged: nothing is used, as with one file.
    const both = verify(a.events(), [{ ...a.file(), head: OTHER }, cut], true);
    expect(c7(both)).toMatchObject({ status: 'partial', code: 'RECEIPTS_FILE_DAMAGED', witness: { allInstalls: { applied: false, why: 'damaged-file' } } });
    expect(c7(both).witness!.counts).toBeUndefined();
    expect(c7(both).detail).toContain(`RECEIPTS_FILE_DAMAGED at row ${a.rows.length} of receipts file 1 [head]; at row ${b.rows.length - 1} of receipts file 2 [head]`);
  });

  it('GUARD (every file names the log\'s person; one record once): refused before any check, exit 2, and the refusal says which file', () => {
    const { a, b } = twoInstalls();
    const stranger = verify(a.events(), [a.file(), receiptsFile(b.rows, { personId: '9d6f1a2b-4c5d-4e6f-8a7b-9c0d1e2f3a4b' })]);
    expect(stranger).toMatchObject({ refused: true, checks: [], problem: 'receipts file 2: the receipts file is another person\'s: its person is not the person of this export' });
    expect(exitCode(stranger, true)).toBe(2);
    const unreadable = verifyText(text(a.events()), { receiptsTexts: [JSON.stringify(a.file()), '{'] });
    expect(unreadable).toMatchObject({ refused: true, problem: 'receipts file 2: the receipts file is not JSON' });
    // The same file twice, in either way of giving it.
    const twice = verify(a.events(), [a.file(), b.file(), a.file()]);
    expect(twice).toMatchObject({ refused: true, checks: [] });
    expect(twice.problem).toContain('receipts files 1 and 3 are the same record');
    expect(verifyText(text(a.events()), { receiptsText: JSON.stringify(a.file()), receiptsTexts: [JSON.stringify(a.file())] })).toMatchObject({ refused: true });
    // An older export of the same install beside its newest: each request would be counted and claimed twice.
    const older = receiptsFile(a.rows.slice(0, 3));
    expect(older.head).not.toBe(a.file().head);
    expect(verify(a.events(), [older, a.file()]).problem).toContain('receipts files 1 and 2 are the same record');
    expect(formatReport(twice)).toContain('result: NOT VERIFIED');
  });

  it('GUARD (a finding about a row says which file): a receipt of file 2 that the log lacks is reported "of receipts file 2"', () => {
    const { a, b } = twoInstalls();
    const rows = draftsOf(b.file());
    const row = rows.findIndex((x) => x.kind === 'post' && x.route === '/v1/rulings');
    (rows[row] as PostDraft).answer!.receipt = OTHER;
    const r = verify(a.events(), [a.file(), receiptsFile(rows)]);
    expect(c7(r).witness!.failures![0]).toMatchObject({ code: 'RECEIPT_NOT_IN_LOG', file: 2, row: row + 1 });
    expect(lines7(r)[0]).toContain(`RECEIPT_NOT_IN_LOG at row ${row + 1} of receipts file 2`);
    expect(c7(r).witness!.files![1]).toMatchObject({ file: 2, receiptsMissing: 1 });
    expect(c7(r).witness!.files![0]).toMatchObject({ file: 1, receiptsMissing: 0 });
  });

  it('GUARD (each file its own range): a seat\'s event is covered by a file that NAMES the seat, not by another file whose range happens to span it', () => {
    const { a, b } = twoInstalls();
    // A's file was exported early (its first three requests: the hello, the item, the ruling); B's goes on to the end of the log.
    const early = receiptsFile(a.rows.slice(0, 3));
    const later = a.events().filter((e) => e.actor_kind === 'seat' && e.actor_id === SEAT).length - 2;
    expect(later).toBe(1);
    const r = verify(a.events(), [early, b.file()]);
    expect(failed(r)).toEqual([]);
    // Piece 5e: after A's newest receipt and BEFORE B's: in the counts (B's receipt binds it), not vouched for, and curable.
    expect(partials(r)).toEqual({ RECORD_ENDS_EARLY: 1 });
    expect(c7(r).witness!.counts).toMatchObject({ seatEventsAfterNewest: 1, seatEventsAfterAFilesNewest: 1, seatEventsOtherSeats: 0 });
    // Inside A's own range, an event of seat A that A did not send FAILS, whatever B's file covers.
    const rows = draftsOf(a.file());
    (rows[2] as PostDraft).entries = [];
    (rows[2] as PostDraft).answer!.acks = [];
    expect(failed(verify(a.events(), [receiptsFile(rows), b.file()]))).toEqual(['SEAT_EVENT_NOT_SENT [ruling]']);
  });

  it('GUARD (a copied token: one seat in two files): the seat is covered by the UNION of the two files, and each event by the file that sent it', () => {
    const one = new Witnessed(new Story().warm().open(SEED_1));
    const two = new Witnessed(one.s, { seat: SEAT, base: 500 });
    one.hello();
    one.rule(one.pick(false), DM_SKIP);
    two.hello();
    two.rule(two.pick(false), DM_SKIP);
    one.rule(one.pick(true), DM_REPLY);
    two.rule(two.pick(false), DM_SKIP);
    two.hello();
    const both = verify(one.events(), [one.file(), two.file()], true);
    expect(failed(both)).toEqual([]);
    expect(c7(both)).toMatchObject({ status: 'pass', witness: { counts: { seatEventsCovered: 8, seatEventsOtherSeats: 0, seatEventsAfterNewest: 0 } } });
    // One file alone: the other copy's events are in the same seat's name, inside this file's range, and nothing it sent.
    const alone = verify(one.events(), [one.file()]);
    expect(c7(alone).status).toBe('fail');
    expect(new Set(failed(alone))).toEqual(new Set(['SEAT_EVENT_NOT_SENT [receipt]', 'SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [ruling]']));
    // The second copy's last sweep stands after the first copy's newest receipt, and is covered by the second file.
    expect(c7(verify(one.events(), [two.file()])).witness!.counts).toMatchObject({ seatEventsBeforeRecord: 2 });
  });

  it('GUARD (honest): a seat change inside one install (two seats, one file), with the word: pass', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.rule(w.pick(true), DM_REPLY);
    w.createSeat(SEAT_B);
    w.seat = SEAT_B;
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const r = verify(w.events(), [w.file()], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { files: [{ file: 1, usable: true, seats: 2 }], allInstalls: { applied: true }, counts: { seatEventsOtherSeats: 0, seatEventsCovered: 4 } } });
    expect(lines7(r).some((l) => l.includes('it names 2 seats.'))).toBe(true);
  });

  it('GUARD (honest): an open hello sent again under a new seat (two receipts in the log, one post id), with the word: pass', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    // The hello lands under seat A and its answer is lost; the person signs the edge in again; the open hello goes again as it was.
    const open = w.hello({ lost: true });
    w.createSeat(SEAT_B);
    w.s.push({ person_id: PERSON, actor_kind: 'plane', content_hash: null, type: 'receipt.issued', actor_id: 'plane:receipts', at: w.s.tick(), idempotency_key: idem.receiptIssued(SEAT_B, open.post), payload: { seatId: SEAT_B, post: open.post, nonce: h('second receipt') } });
    const receipt = w.events().at(-1)!.hash;
    open.answer = { n: ++w.answers, at: at(w.s.t), status: 200, receipt, order: ++w.order, code: null, seatId: SEAT_B, personId: PERSON, resent: true, lastSentAt: at(w.s.t), acks: [] };
    w.newest = receipt;
    w.seat = SEAT_B;
    w.rule(w.pick(false), DM_SKIP);
    expect(w.events().filter((e) => e.type === 'receipt.issued' && e.payload['post'] === open.post).map((e) => e.payload['seatId'])).toEqual([SEAT, SEAT_B]);
    const r = verify(w.events(), [w.file()], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { files: [{ seats: 2 }], counts: { seatEventsOtherSeats: 0 } } });
  });

  it('GUARD (honest): the keyed-hash upgrade (old unkeyed observations from before witnessing, then the item changes under its old id), with the word: pass', () => {
    const s = new Story().warm().open(SEED_1);
    const old = s.pick(false);
    s.rule(old, DM_SKIP);
    const w = new Witnessed(s);
    w.hello();
    // The upgraded edge sends the old item with a nonce and a keyed hash: the ledger knows it under its OLD id and writes observation 2.
    w.request('/v1/items', (after) => {
      const receivedAt = w.s.tick();
      const payload = { itemId: itemOf(old), channel: 'linkedin', kind: 'dm', contentHash: h('the keyed hash of the same text'), receivedAt, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1,
        seatId: SEAT, manifestHash: MANIFEST_HASH, manifestListed: true, ...(after !== null ? { after } : {}), contentKeyed: true };
      w.s.push({ ...seatEv(SEAT), type: 'item.observed', at: receivedAt, idempotency_key: idem.itemChanged(itemOf(old) as never, 2), payload, content_hash: h('changed cipher') });
      return { entries: [witnessItemEntry(sentOf(payload), nonceOf(4242), after)], acks: [{ ack: 'recorded', status: 'changed', itemId: itemOf(old), observation: 2, adopted: true }] };
    });
    w.rule(w.pick(false), DM_SKIP);
    expect(itemOf(old)).not.toBe(itemIdOf2(PERSON, nonceOf(4242)));
    const r = verify(w.events(), [w.file()], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { allInstalls: { applied: true }, counts: { seatEventsBeforeWitness: 2 } } });
    expect(r.contentHashes).toMatchObject({ observations: { keyed: 2, unkeyed: 1 } });
  });
});

describe('--all-installs: point F, and when the word cannot be applied', () => {
  /** An install whose record was lost (seat A, with its events and receipts in the log), then a new install (seat B) whose file says so in its first row. */
  function lostThenNew() {
    const { a, b } = twoSeats();
    a.rule(a.pick(false), DM_SKIP);
    b.rows.push({ kind: 'gap', at: at(b.s.t), lastReceipt: null, journalLost: true, answer: null } as Draft);
    b.hello();
    b.rule(b.pick(false), DM_SKIP);
    return { a, b };
  }
  /** Seat C: a seat the ledger made up, writing one item in its name where the story stands. */
  const madeUp = (w: Witnessed, n: number, create = true) => {
    if (create) w.createSeat(SEAT_C);
    w.s.tick();
    const payload: Record<string, unknown> = { ...w.itemPayload(n, 'dm', null), seatId: SEAT_C };
    w.s.push({ ...seatEv(SEAT_C), type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: itemKeyOf(n), payload, content_hash: h(`item cipher ${n}`) });
  };

  it('GUARD (a record that SAYS it begins late): events of an unknown seat before F are PARTIAL (they may be the lost record\'s); from F on they FAIL', () => {
    const { a, b } = lostThenNew();
    const honest = verify(a.events(), [b.file()], true);
    expect(failed(honest)).toEqual([]);
    expect(c7(honest)).toMatchObject({ status: 'partial', code: 'SEAT_NOT_WITNESSED' });
    const firstOfB = a.events().find((e) => e.type === 'receipt.issued' && e.payload['seatId'] === SEAT_B)!.seq;
    expect(c7(honest).witness!.allInstalls).toEqual({ applied: true, fromSeq: firstOfB, lateStart: true });
    expect(c7(honest).witness!.files).toMatchObject([{ file: 1, lateStart: 'stated', firstSeq: firstOfB }]);
    expect(lines7(honest).some((l) => l.includes(`fails from seq ${firstOfB} on (not from this log's first receipt: a file says its record was lost and begun again`))).toBe(true);
    // After F the same word bites: a made-up seat's event stands after the new record's first receipt.
    madeUp(b, 3100);
    b.hello();
    const forged = verify(a.events(), [b.file()], true);
    expect(failed(forged)).toEqual(['SEAT_NOT_IN_ANY_FILE [item]']);
    expect(partials(forged)).toEqual({ SEAT_NOT_WITNESSED: 2 });
    // Without the row that says so, F is the log's first receipt and seat A's events fail too.
    const unsaid = verify(a.events(), [receiptsFile(b.rows.filter((x) => x.kind !== 'gap'))], true);
    expect(c7(unsaid).witness!.allInstalls).toEqual({ applied: true, fromSeq: a.events().find((e) => e.type === 'receipt.issued')!.seq });
    expect(failed(unsaid)).toEqual(['SEAT_NOT_IN_ANY_FILE [item]', 'SEAT_NOT_IN_ANY_FILE [ruling]', 'SEAT_NOT_IN_ANY_FILE [item]']);
  });

  it('GUARD (the founder, 12/6: a record that only SHOWS it begins late does NOT move F): the log holds its seat\'s receipts before its first row; that is said on the file\'s line, and an unknown seat fails from the log\'s first receipt all the same', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    madeUp(w, 3200);
    // The journal is lost here and begun again (the seat is kept); nothing in the new file says so.
    w.rows = []; w.answers = 0; w.order = 0;
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const r = verify(w.events(), [w.file()], true);
    // The made-up seat wrote BEFORE this file's first receipt and after the log's first: with the word it fails. A late
    // start the LOG shows is something the ledger could arrange; only the person's stated word excuses that stretch.
    expect(failed(r)).toEqual(['SEAT_NOT_IN_ANY_FILE [item]']);
    expect(c7(r).witness!.files).toMatchObject([{ lateStart: 'shown' }]);
    expect(c7(r).witness!.allInstalls).toEqual({ applied: true, fromSeq: w.events().find((e) => e.type === 'receipt.issued')!.seq });
    expect(lines7(r).some((l) => l.includes('Its record begins after this log first names its seat.'))).toBe(true);
    expect(lines7(r).some((l) => l.includes('not from this log\'s first receipt'))).toBe(false);
    // What the file's own seat wrote before its record began is not a failure: it is not witnessed, and says so.
    expect(partials(r)).toMatchObject({ WITNESS_STARTS_LATE: 2 });
    // Without the word: PARTIAL, as ever.
    const without = verify(w.events(), [w.file()]);
    expect(failed(without)).toEqual([]);
    expect(partials(without)).toMatchObject({ SEAT_NOT_WITNESSED: 1, WITNESS_STARTS_LATE: 2 });
    // The person SAYS the journal was lost (the new record's first row): now F is that record's first receipt, and the
    // unknown seat before it is PARTIAL again (it may be the lost record's).
    const stated = receiptsFile([{ kind: 'gap', at: at(w.s.t), lastReceipt: null, journalLost: true, answer: null } as Draft, ...w.rows]);
    const said = verify(w.events(), [stated], true);
    expect(failed(said)).toEqual([]);
    expect(c7(said).witness!.allInstalls).toMatchObject({ applied: true, lateStart: true });
    expect(c7(said).witness!.files).toMatchObject([{ lateStart: 'stated' }]);
    // The same made-up seat writes again after the new record's first receipt: that fails either way.
    madeUp(w, 3201, false);
    w.hello();
    expect(failed(verify(w.events(), [receiptsFile([{ kind: 'gap', at: at(w.s.t), lastReceipt: null, journalLost: true, answer: null } as Draft, ...w.rows])], true))).toEqual(['SEAT_NOT_IN_ANY_FILE [item]']);
  });

  it('GUARD (`lateStarts`, the half that reads seat EVENTS): something written in a file\'s seat\'s name before its first receipt, with no receipt of that seat anywhere before it, still shows that the record begins late', () => {
    // Seat A says hello and rules; the ledger creates seat B, and writes ONE item in seat B's name with no receipt for it
    // (no request of seat B made it). Then install B starts: its first receipt stands after that item.
    const { a, b } = twoSeats();
    a.rule(a.pick(false), DM_SKIP);
    const n = 3300;
    b.s.tick();
    const payload: Record<string, unknown> = { ...b.itemPayload(n, 'dm', null) };
    b.s.push({ ...seatEv(SEAT_B), type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: itemKeyOf(n), payload, content_hash: h(`item cipher ${n}`) });
    b.hello();
    b.rule(b.pick(false), DM_SKIP);
    a.hello();
    const events = a.events();
    // No receipt of seat B stands before B's first row: only the event shows the late start.
    const firstOfB = events.find((e) => e.type === 'receipt.issued' && e.payload['seatId'] === SEAT_B)!.seq;
    expect(events.filter((e) => e.type === 'receipt.issued' && e.payload['seatId'] === SEAT_B && e.seq < firstOfB)).toEqual([]);
    const r = verify(events, [a.file(), b.file()]);
    expect(failed(r)).toEqual([]);
    expect(c7(r).witness!.files).toMatchObject([{ file: 1 }, { file: 2, lateStart: 'shown', firstSeq: firstOfB }]);
    expect(c7(r).witness!.files![0]).not.toHaveProperty('lateStart');
    expect(partials(r)).toEqual({ WITNESS_STARTS_LATE: 1 });
    expect(lines7(r).some((l) => l.startsWith('Receipts file 2: ') && l.endsWith('Its record begins after this log first names its seat.'))).toBe(true);
  });

  it('GUARD (no F): a file says its record was lost and holds no receipt in this log yet: the word fails nothing, and the report says why and what to do', () => {
    const { a } = twoSeats();
    a.rule(a.pick(false), DM_SKIP);
    const fresh = receiptsFile([{ kind: 'gap', at: at(a.s.t), lastReceipt: null, journalLost: true, answer: null } as Draft]);
    const r = verify(a.events(), [fresh], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r).status).toBe('partial');
    expect(c7(r).witness!.allInstalls).toEqual({ applied: false, why: 'lost-record-not-in-log' });
    expect(lines7(r).some((l) => l.includes(ALL_INSTALLS_NOT_APPLIED['lost-record-not-in-log']))).toBe(true);
  });

  it('GUARD (before witnessing): an unknown seat\'s events before the log\'s first receipt never fail, word or not', () => {
    const s = new Story().warm().open(SEED_1);
    s.push({ person_id: PERSON, actor_kind: 'plane', content_hash: null, type: 'seat.created', actor_id: 'plane:exchange', at: at(s.t), idempotency_key: idem.seatCreated('jti-b'), payload: { seatId: SEAT_B, scopes: ['items:write', 'rulings:write', 'holds:write', 'outcomes:write'], expiresAt: '2028-06-01T09:00:00Z' } });
    s.rule(s.pick(false), DM_SKIP);
    const w = new Witnessed(s, { seat: SEAT_B, base: 500 });
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const r = verify(w.events(), [w.file()], true);
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { counts: { seatEventsBeforeWitness: 2, seatEventsOtherSeats: 0 } } });
  });

  it('GUARD (the word needs a file): `--all-installs` with no receipts file is refused before any check', () => {
    const { a } = twoInstalls();
    const r = verifyText(text(a.events()), { allInstalls: true });
    expect(r).toMatchObject({ refused: true, checks: [] });
    expect(r.problem).toContain('no receipts file was given');
    expect(exitCode(r, true)).toBe(2);
  });
});

describe('the made-up seat: PARTIAL without the person\'s word, FAIL with it', () => {
  /** Each forgery, judged twice over the same log and the same single file. */
  const judged = (events: ChainedEvent[], file: ReceiptsFile) => {
    const without = verify(events, [file]);
    const withWord = verify(events, [file], true);
    expect(failed(without), 'without the word nothing fails').toEqual([]);
    expect(c7(without).status).toBe('partial');
    expect(partials(without)).toHaveProperty('SEAT_NOT_WITNESSED');
    expect(exitCode(without, false)).toBe(3);
    expect(c7(withWord)).toMatchObject({ status: 'fail', code: 'SEAT_NOT_IN_ANY_FILE' });
    expect(exitCode(withWord, true)).toBe(1);
    return { without, withWord };
  };

  it('GUARD (i, inflated matches): seat B writes 20 rulings the seed draws and 20 outcomes that agree with them', () => {
    const { a, b } = twoSeats();
    a.rule(a.pick(false), DM_SKIP);
    b.hello();
    for (let i = 0; i < 20; i++) {
      const n = b.pick(true);
      expect(b.rule(n, DM_REPLY).silent).toBe(true);
      b.outcome(n, 'replied', 'thread', ['reply']);
    }
    a.hello();
    const events = a.events();
    expect(events.filter((e) => e.type === 'check.drawn')).toHaveLength(20);
    const { without, withWord } = judged(events, a.file());
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: 60 });
    expect(c7(without).witness!.counts).toMatchObject({ seatEventsOtherSeats: 60, seatEventsCovered: 2 });
    expect(lines7(without).some((l) => l.includes('60 by a seat it does not know'))).toBe(true);
    expect(c7(withWord).witness!.failureCount).toBe(60);
    // The 20 checks wait for their week to close here, so nothing is a match yet. Once it has, piece 5b takes them out of
    // the matches (`t4-f7-5b.test.ts`: "inflated matches by a seat no file knows").
    const drawn = without.measures!.kinds.reduce((n, k) => n + k.silent.matches + k.silent.waitingForEpoch, 0);
    expect(drawn).toBe(20);
  });

  it('GUARD (ii, the item-id grind): seat B "posted first", so the edge\'s item is answered `duplicate` under an id its nonce did not make, and the drawn check escapes', () => {
    const build = (firstBy: 'made-up' | 'own') => {
      const { a } = twoSeats();
      const n = a.pick(true);
      // The id the ledger wants: one under which the ruling is NOT drawn.
      let m = 9100;
      while (isDrawn(drawU(a.s.seed, rulingId(wItemOf(m), 1, contentOf(n), TH)), a.s.rate)) m++;
      a.request('/v1/items', (after) => {
        a.s.tick();
        const mine = a.itemPayload(n, 'dm', after);
        const theirs: Record<string, unknown> = { ...mine, itemId: wItemOf(m), seatId: firstBy === 'own' ? SEAT : SEAT_B, nonce: nonceOf(m) };
        delete theirs['after'];
        a.s.push({ ...seatEv(theirs['seatId'] as string), type: 'item.observed', at: mine['receivedAt'] as string, idempotency_key: itemKeyOf(n), payload: theirs, content_hash: h(`item cipher ${n}`) });
        if (firstBy === 'own') {
          // In the edge's own seat's name, closed by a receipt of its own so that it reads as an earlier request of that seat.
          const post = 'e0000000-0000-4000-8000-00000000f0f0';
          a.s.push({ person_id: PERSON, actor_kind: 'plane', content_hash: null, type: 'receipt.issued', actor_id: 'plane:receipts', at: a.s.tick(), idempotency_key: idem.receiptIssued(SEAT, post), payload: { seatId: SEAT, post, nonce: h('a receipt nobody asked for') } });
          return { entries: [witnessItemEntry(sentOf(mine), nonceOf(n), after)], acks: [{ ack: 'known', status: 'unchanged', itemId: wItemOf(m), observation: 1, adopted: true }] };
        }
        a.s.push({ ...seatEv(SEAT), content_hash: null, type: 'item.duplicate', at: a.s.tick(), idempotency_key: idem.itemDuplicate(SEAT as never, wItemOf(m) as never, 1), payload: { itemId: wItemOf(m), seatId: SEAT, contentHash: contentOf(n) } });
        return { entries: [witnessItemEntry(sentOf(mine), nonceOf(n), after)], acks: [{ ack: 'duplicate', status: 'duplicate', itemId: wItemOf(m), observation: 1, adopted: true }] };
      });
      expect(isDrawn(drawU(a.s.seed, wRidOf(n)), a.s.rate)).toBe(true);
      return a;
    };
    const a = build('made-up');
    const { without, withWord } = judged(a.events(), a.file());
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: 1, ADOPTED_ITEM_UNWITNESSED: 1 });
    expect(c7(without).witness!.counts).toMatchObject({ restOnUnwitnessed: 1 });
    expect(lines7(without).some((l) => l.startsWith('ADOPTED_ITEM_UNWITNESSED at seq') && l.includes(WITNESS_PARTIAL_MEANING.ADOPTED_ITEM_UNWITNESSED))).toBe(true);
    expect(failed(withWord)).toEqual(['SEAT_NOT_IN_ANY_FILE [item]', 'SEAT_NOT_IN_ANY_FILE [adopted-item]']);
    expect(partials(withWord)).not.toHaveProperty('ADOPTED_ITEM_UNWITNESSED');
    // Written in the edge's OWN seat's name: a failure with the word or without it.
    const own = build('own');
    for (const all of [false, true]) {
      const r = verify(own.events(), [own.file()], all);
      expect(failed(r)).toEqual(['SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [receipt]', 'ITEM_ADOPTED_NOT_OLDER']);
      expect(c7(r).witness!.failures![2]).toMatchObject({ row: 2, seq: own.events().find((e) => e.type === 'item.observed')!.seq });
      expect(c7(r).detail).toContain(`ALSO ITEM_ADOPTED_NOT_OLDER: ${WITNESS_FAIL_MEANING.ITEM_ADOPTED_NOT_OLDER}`);
    }
  });

  it('GUARD (ii, the honest look-alikes): an adopted id whose item was in the log BEFORE the request left is nothing; two installs at the same moment are honest with both files; a record that declares a gap is held back', () => {
    // Older: seat B's item stands before the receipt A's request named.
    const older = twoSeats();
    older.b.hello();
    const k = older.b.pick(false);
    older.b.item(k, 'dm');
    older.a.hello();
    sendsDuplicate(older.a, k, 9200);
    const o = verify(older.a.events(), [older.a.file()]);
    expect(partials(o)).toEqual({ SEAT_NOT_WITNESSED: 1 });
    // At the same moment: B's item lands after A's newest receipt and before A's request does.
    const race = twoSeats();
    race.b.hello();
    const j = race.b.pick(false);
    race.b.item(j, 'dm');
    sendsDuplicate(race.a, j, 9201);
    race.b.hello();
    const alone = verify(race.a.events(), [race.a.file()]);
    expect(partials(alone)).toEqual({ SEAT_NOT_WITNESSED: 1, ADOPTED_ITEM_UNWITNESSED: 1 });
    const both = verify(race.a.events(), [race.a.file(), race.b.file()], true);
    expect(failed(both)).toEqual([]);
    expect(c7(both).status).toBe('pass');
    // The edge's data folder was put back from a backup (its nonce for the item is gone) and the person said so: held back, not failed.
    const { a } = twoSeats();
    const n = a.pick(false);
    a.item(n, 'dm');
    // The record is put back to before that request: its row is gone, and so is the nonce the edge made for the item.
    a.rows.pop();
    a.answers--; a.order--;
    a.newest = (a.rows.at(-1) as PostDraft).answer!.receipt;
    a.request('/v1/items', (after) => ({ entries: [{ type: 'item', digest: OTHER, nonce: nonceOf(9300), contentHash: contentOf(n), manifestHash: MANIFEST_HASH, receivedAt: at(a.s.t), after }], acks: [{ ack: 'known', status: 'unchanged', itemId: wItemOf(n), observation: 1, adopted: true }] }));
    expect(failed(verify(a.events(), [a.file()]))).toEqual(['SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [receipt]', 'ITEM_ADOPTED_NOT_OLDER']);
    a.rows.push({ kind: 'gap', at: at(a.s.t), lastReceipt: a.newest, answer: null } as Draft);
    a.hello();
    const declared = verify(a.events(), [a.file()]);
    expect(failed(declared)).toEqual([]);
    expect(partials(declared)).toEqual({ WITNESS_GAP: 1 });
    // The `known` rests on an event in the file's own seat's name that its record has no row for: counted, and said in those words.
    expect(c7(declared).witness!.counts).toMatchObject({ restOnUnwitnessed: 1 });
    expect(lines7(declared).some((l) => l.startsWith('Resting on something this file does not vouch for (an event of a seat it does not know, or one in its own seat\'s name that its record has no row for): 1 "already held" answers'))).toBe(true);
    // Resting on ANOTHER seat's event, the line is the one it always was.
    expect(lines7(o).some((l) => l.startsWith('Resting on a seat this file does not witness (counted, not judged: that needs every install\'s file): 1 "already held" answers'))).toBe(true);
  });

  it('GUARD (iii, a miss turned into a match): the edge ruled "skip"; the ledger answers `known` because seat B "had ruled" the item as a reply', () => {
    const { a, b } = twoSeats();
    const n = a.pick(true);
    a.item(n, 'dm');
    b.hello();
    knows(b, n);
    expect(b.ruling(n, DM_REPLY).silent).toBe(true);
    b.outcome(n, 'replied', 'thread', ['reply']);
    a.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_SKIP)], acks: [{ ack: 'known', status: 'duplicate', rulingId: wRidOf(n) }] }));
    const { without, withWord } = judged(a.events(), a.file());
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: 2 });
    expect(c7(without).witness!.counts).toMatchObject({ restOnUnwitnessed: 1, entriesKnown: 1 });
    expect(lines7(without).some((l) => l.includes('1 "already held" answers, 0 holds raised.'))).toBe(true);
    expect(failed(withWord)).toEqual(['SEAT_NOT_IN_ANY_FILE [ruling]', 'SEAT_NOT_IN_ANY_FILE [outcome]']);
  });

  it('GUARD (iv, `stale`): seat B "posted a newer observation", so what the edge sends of the item is answered `stale` and never recorded', () => {
    const { a, b } = twoSeats();
    const n = a.pick(false);
    a.item(n, 'dm');
    b.hello();
    b.request('/v1/items', (after) => {
      const receivedAt = b.s.tick(30);
      const payload = { itemId: wItemOf(n), channel: 'linkedin', kind: 'dm', contentHash: h('what seat B says the item became'), receivedAt, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1,
        seatId: SEAT_B, manifestHash: MANIFEST_HASH, manifestListed: true, ...(after !== null ? { after } : {}), contentKeyed: true };
      b.s.push({ ...seatEv(SEAT_B), type: 'item.observed', at: receivedAt, idempotency_key: idem.itemChanged(wItemOf(n) as never, 2), payload, content_hash: h('seat B cipher') });
      return { entries: [witnessItemEntry(sentOf(payload), nonceOf(9400), after)], acks: [{ ack: 'recorded', status: 'changed', itemId: wItemOf(n), observation: 2, adopted: true }] };
    });
    const earlier = at(a.s.t - 10);
    a.request('/v1/items', (after) => ({ entries: [{ type: 'item', digest: OTHER, nonce: nonceOf(n), contentHash: h('what the edge really read'), manifestHash: MANIFEST_HASH, receivedAt: earlier, after, contentKeyed: true }],
      acks: [{ ack: 'stale', status: 'stale', itemId: wItemOf(n), observation: 2 }] }));
    const { without, withWord } = judged(a.events(), a.file());
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: 1 });
    expect(c7(without).witness!.counts).toMatchObject({ restOnUnwitnessed: 1, entriesKnown: 1 });
    expect(failed(withWord)).toEqual(['SEAT_NOT_IN_ANY_FILE [item]']);
  });

  it('GUARD (v, a hold that removes a drawn check): seat B raises a hold on an item whose ruling the seed draws, before the ruling arrives', () => {
    const { a, b } = twoSeats();
    const n = a.pick(true);
    a.item(n, 'dm');
    b.hello();
    b.hold(n);
    // The ledger now shows the ruling instead of checking it silently (the item is held): the fixture is told so by its rate.
    const rate = a.s.rate;
    a.s.rate = 0;
    expect(a.ruling(n, DM_REPLY, { card: false }).silent).toBe(false);
    a.s.rate = rate;
    const { without, withWord } = judged(a.events(), a.file());
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: 1 });
    expect(c7(without).witness!.counts).toMatchObject({ holdsByUnwitnessedSeats: 1 });
    expect(lines7(without).some((l) => l.includes('0 "already held" answers, 1 hold raised.'))).toBe(true);
    expect(failed(withWord)).toEqual(['SEAT_NOT_IN_ANY_FILE [hold]']);
  });

  it('GUARD (vi, a withheld outcome): the ledger does not take the edge\'s outcome, seat B writes the same outcome, and the edge\'s resend is answered `known`', () => {
    const { a, b } = twoSeats();
    const n = a.pick(true);
    expect(a.rule(n, DM_REPLY).silent).toBe(true);
    const sent = outcomeEntry(n, 'replied', 'thread', at(a.s.t));
    a.ghost('/v1/outcomes', [sent], { status: 503, code: 'UNAVAILABLE' });
    b.hello();
    b.outcome(n, 'replied', 'thread', ['reply']);
    a.request('/v1/outcomes', () => ({ entries: [sent], acks: [{ ack: 'known', status: 'replayed' }] }));
    const { without, withWord } = judged(a.events(), a.file());
    expect(partials(without)).toEqual({ SEAT_NOT_WITNESSED: 1 });
    expect(c7(without).witness!.counts).toMatchObject({ restOnUnwitnessed: 1, unrecorded: { outcome: 0 } });
    expect(failed(withWord)).toEqual(['SEAT_NOT_IN_ANY_FILE [outcome]']);
  });
});

describe('7g (a): each ruling\'s anchoring, worked out again from where the events stand', () => {
  const walked = (events: ChainedEvent[]) => walk(PERSON, events, { manifests: new Map(), exportedAt: at(0) }).anchoring;
  /** A hello, an item, then the week turns `turns` times before the ruling: once is anchored (the opening before committed the seed), twice is not. */
  const turned = (turns: number) => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    const n = w.pick(false);
    w.item(n, 'dm');
    for (let i = 0; i < turns; i++) w.s.turn();
    w.ruling(n, DM_SKIP);
    return w;
  };

  it('GUARD: the position\'s word is the fold\'s word for every ruling: anchored after one turn of the week, unanchored after two, and nothing said before the first receipt', () => {
    for (const [turns, unanchored] of [[0, false], [1, false], [2, true]] as const) {
      const w = turned(turns);
      const events = w.events();
      const fold = walked(events);
      const here = [...anchoringByPosition(events).values()];
      expect(here).toEqual([{ unanchored, afterEpoch: 2 }]);
      expect([...fold.values()]).toEqual(here);
      expect(failed(verify(events, [w.file()]))).toEqual([]);
    }
    // Before any receipt the fold says nothing of anchoring, and neither does the position.
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(false), DM_SKIP);
    expect([...anchoringByPosition(s.events()).values()]).toEqual([{ unanchored: false, afterEpoch: null }]);
    expect([...walked(s.events()).values()]).toEqual([{ unanchored: false, afterEpoch: null }]);
  });

  it('GUARD: a fold row that says otherwise than the position FAILS `ANCHOR_DIFFERS`, for a ruling of the record and for no other', () => {
    const w = turned(2);
    const events = w.events();
    const x = { personId: PERSON, events };
    const rid = String(events.find((e) => e.type === 'ruling.recorded')!.payload['rulingId']);
    const fold = walked(events);
    const codes = (anchoring: ReadonlyMap<string, Anchoring>, file = w.file()) => (checkWitness(x, file, { anchoring }).witness?.failures ?? []).map((f) => `${f.code} [${f.why}]`);
    expect(codes(fold)).toEqual([]);
    // The fold calls an unanchored ruling anchored (it could then be drawn): the position disagrees.
    expect(codes(new Map([[rid, { unanchored: false, afterEpoch: 2 }]]))).toEqual(['ANCHOR_DIFFERS [unanchored]']);
    expect(codes(new Map([[rid, { unanchored: true, afterEpoch: 3 }]]))).toEqual(['ANCHOR_DIFFERS [after-epoch]']);
    const r = checkWitness(x, w.file(), { anchoring: new Map([[rid, { unanchored: false, afterEpoch: 2 }]]) });
    expect(r).toMatchObject({ status: 'fail', code: 'ANCHOR_DIFFERS', seq: events.find((e) => e.type === 'ruling.recorded')!.seq });
    expect(r.detail).toContain(WITNESS_FAIL_MEANING.ANCHOR_DIFFERS);
    // A ruling the record did not send is not this step's: with the ruling's row out of the file, nothing is compared.
    const rows = draftsOf(w.file()).filter((d) => !(d.kind === 'post' && d.route === '/v1/rulings'));
    const bare = (checkWitness(x, receiptsFile(rows.map((d, i) => (d.kind === 'post' && d.answer ? { ...d, answer: { ...d.answer, n: i + 1, order: i + 1 } } : d))), { anchoring: new Map([[rid, { unanchored: false, afterEpoch: 2 }]]) }).witness?.failures ?? []).map((f) => f.code);
    expect(bare).not.toContain('ANCHOR_DIFFERS');
    // Without the fold's rows (the walk did not run) the step is not run at all.
    expect((checkWitness(x, w.file()).witness?.failures ?? [])).toEqual([]);
  });

  it('GUARD: an observation that names a receipt of ANOTHER seat anchors nothing, by position as in the fold', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.createSeat(SEAT_B);
    w.seat = SEAT_B;
    const n = w.pick(false);
    w.item(n, 'dm', { eventHasNoAfter: true });
    w.ruling(n, DM_SKIP);
    const events = w.events();
    expect([...anchoringByPosition(events).values()]).toEqual([{ unanchored: true, afterEpoch: null }]);
    expect([...walked(events).values()]).toEqual([{ unanchored: true, afterEpoch: null }]);
    // The same event relabelled with the other seat's receipt: the position still does not take it as an anchor.
    const relabelled = events.map((e) => (e.type === 'item.observed' ? { ...e, payload: { ...e.payload, after: events.find((r) => r.type === 'receipt.issued')!.hash } } : e));
    expect([...anchoringByPosition(relabelled).values()]).toEqual([{ unanchored: true, afterEpoch: null }]);
  });
});

describe('the keyed-hash count and the real command, with several files', () => {
  it('GUARD: the receipts-file line counts each item once ACROSS the files, and says how many files it counted', () => {
    const { a, b } = twoInstalls();
    // Install B's own copy of an item A also sent, under the same nonce (a copied data folder): one item, counted once.
    const shared = (draftsOf(a.file())[1] as PostDraft).entries[0]!;
    const { contentKeyed: _marker, ...unmarked } = shared as Extract<ReceiptsEntry, { type: 'item' }>;
    b.ghost('/v1/items', [shared, { ...unmarked, nonce: nonceOf(9500), digest: OTHER }]);
    const one = verify(a.events(), [a.file()]);
    const two = verify(a.events(), [a.file(), b.file()]);
    expect(one.contentHashes!.receiptsFile).toEqual({ keyed: 1, unkeyed: 0 });
    expect(one.contentHashes).not.toHaveProperty('receiptsFiles');
    // A's one item; B's duplicate of it (its own nonce), B's own item, and the unmarked one: the shared entry is not counted again.
    expect(two.contentHashes!.receiptsFile).toMatchObject({ keyed: 2, unkeyed: 2 });
    expect(two.contentHashes!.receiptsFiles).toBe(2);
    expect(formatReport(two)).toContain('Content hashes in your receipts files (2 counted, each item once across them; what your edge sent;');
    expect(formatReport(one)).toContain('Content hashes in your receipts file (what your edge sent;');
    // A damaged file is counted for nothing, here as in check 7.
    const cut = { ...b.file(), head: OTHER };
    expect(verify(a.events(), [a.file(), cut]).contentHashes).toMatchObject({ receiptsFile: { keyed: 1, unkeyed: 0 }, receiptsFiles: 1 });
  });

  const dir = mkdtempSync(join(tmpdir(), 'bantuo-verify-f7-5a-'));
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  const put = (x: unknown) => { const f = join(dir, `x${Math.random()}.json`); writeFileSync(f, typeof x === 'string' ? x : JSON.stringify(x)); return f; };
  const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8' });
  const line7 = (out: string) => out.split('\n').find((l) => l.startsWith('check 7'))!;

  it('GUARD (`src/cli.ts`): `--receipts` twice and `--all-installs`: check 7 passes with both files; with one it FAILS (exit 1); the word with no file is a usage error (exit 2)', () => {
    const { a, b } = twoInstalls();
    const log = put(export3(a.events()));
    const both = run(log, '--receipts', put(a.file()), '--receipts', put(b.file()), '--all-installs');
    expect(line7(both.stdout)).toMatch(/^check 7 {2}receipts and events match\s+pass$/);
    expect(both.stdout).toContain('\n    - Receipts files given: 2.\n');
    expect(both.stdout).toContain('\n    - You said (--all-installs) that these files are every install of the edge you have run on this ledger.');
    const json = JSON.parse(run(log, '--receipts', put(a.file()), '--receipts', put(b.file()), '--all-installs', '--json').stdout) as Report;
    expect(c7(json)).toMatchObject({ status: 'pass', witness: { allInstalls: { applied: true }, files: [{ file: 1 }, { file: 2 }] } });
    const one = run(log, '--receipts', put(b.file()), '--all-installs', '--allow-partial');
    expect(one.status).toBe(1);
    expect(line7(one.stdout)).toContain('FAIL at seq');
    expect(one.stdout).toContain('SEAT_NOT_IN_ANY_FILE at seq');
    expect(run(log, '--receipts', put(b.file()), '--allow-partial').status).toBe(0);
    expect(run(log, '--receipts', put(b.file())).status).toBe(3);
    const bare = run(log, '--all-installs');
    expect(bare.status).toBe(2);
    expect(bare.stdout).toBe('');
    expect(bare.stderr).toContain('--all-installs says the receipts files given are every install of your edge: give at least one with --receipts');
    expect(bare.stderr).toContain('[--receipts <receipts.json>]... [--all-installs]');
  }, 30_000); // 12/14: 5.7 s under the parallel gate (default 5 s)
});

describe('one file and no word: what it always was', () => {
  it('GUARD: the new codes are in the closed lists, and the report no longer says anchoring is unchecked (step 7g checks it)', () => {
    expect(WITNESS_FAIL_CODES).toEqual(expect.arrayContaining(['SEAT_NOT_IN_ANY_FILE', 'ITEM_ADOPTED_NOT_OLDER', 'ANCHOR_DIFFERS']));
    expect(WITNESS_PARTIAL_CODES).toContain('ADOPTED_ITEM_UNWITNESSED');
    expect(WITNESS_LIMITS.join('\n')).not.toContain('anchoring');
    // Piece 5e: the clock IS compared (step 7h, piece 5d); the line that said it was not is gone.
    expect(WITNESS_LIMITS.join('\n')).not.toContain('NOT CHECKED IN THIS VERSION');
    expect(WITNESS_LIMITS.at(-1)).toBe('THE TIMES: "more than a day" and "which week" above are read from the times your edge\'s own record states. They were compared with the times this log gives the same requests (step 7h), and nothing was found to say.');
  });

  it('GUARD: the report of a single file has no key and no line about files or the word', () => {
    const { a } = twoInstalls();
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.rule(w.pick(true), DM_REPLY);
    for (const [events, file] of [[w.events(), w.file()], [a.events(), a.file()]] as const) {
      const r = verifyText(text(events), { receiptsText: JSON.stringify(file) });
      expect(c7(r).witness).not.toHaveProperty('files');
      expect(c7(r).witness).not.toHaveProperty('allInstalls');
      expect(JSON.stringify(r)).not.toContain('"file":1');
      expect(c7(r).detail).not.toContain('Receipts files given');
      expect(c7(r).detail).not.toContain('--all-installs)');
      expect(c7(r).detail).toContain('Requests in the receipts file: ');
      // The same file through the list: the same report, byte for byte.
      expect(JSON.stringify(verifyText(text(events), { receiptsTexts: [JSON.stringify(file)] }))).toBe(JSON.stringify(r));
    }
  });
});
