import { describe, expect, it } from 'vitest';
import { drawU, idem, isDrawn, rateCounts, rulingId, witnessItemEntry, witnessOutcomeDigest, witnessRulingDigest, type ChainedEvent, type Hex256, type ReceiptsEntry, type ReceiptsFile } from '@bantuo/core';
import { exitCode, formatReport, verifyText, type Report } from '../src/report.ts';
import { WITNESS_CURABLE, WITNESS_GAP_NOTHING_LOST, WITNESS_LIMITS, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_COUNTS, WITNESS_PARTIAL_MEANING, WITNESS_TIMES_COMPARED } from '../src/witness.ts';
import { at, contentOf, DAY, DM_REPLY, DM_SKIP, export3, PERSON, SEAT, SEED_1, SEED_2, Story, TH } from './p5-fixture.ts';
import { forgedAtWrite, nonceOf, receiptsFile, SEAT_B, sentOf, wItemOf, Witnessed, wRidOf, type Draft, type PostDraft } from './f7-fixture.ts';

/**
 * The edge as witness, piece 5d: a gap in the edge's own record (the ONE stretch a `gap` row
 * excuses, `WITNESS_GAP`), step 7h (the edge's clock against the log's times: `CLOCKS_DIFFER`,
 * `TIME_OUTSIDE_EDGE_WINDOW`, `EPOCH_TURN_NOT_WITNESSED`, and two more forms of `DRAW_DODGED`),
 * and what the reviews of 5b and 5c carried here: the item-level draw dodge, a hold no file
 * vouches for standing before a ruling, a request that names a receipt no row holds, and the
 * week a thing not taken is placed in. Times never FAIL a log. Every log and file is built
 * with core's own functions (`f7-fixture.ts`); every id, hash and time is made up. Every test
 * marked GUARD was run with its guard taken out on purpose and seen to fail (the table is in the PR).
 */

const verify = (events: ChainedEvent[], files: readonly ReceiptsFile[], allInstalls = false): Report =>
  verifyText(JSON.stringify(export3(events)), { receiptsTexts: files.map((f) => JSON.stringify(f)), ...(allInstalls ? { allInstalls: true } : {}) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const lines7 = (r: Report) => (c7(r).detail ?? '').split('\n');
const sent = (r: Report) => c7(r).witness!.sent!;
const times = (r: Report) => c7(r).witness!.times!;
const dm = (r: Report) => r.measures!.kinds.find((k) => k.kind === 'dm' && k.tupleHash === TH)!.silent;
const noFail = (r: Report) => { expect(failed(r)).toEqual([]); expect(r.checks.filter((x) => x.status === 'fail')).toEqual([]); };

const rulingEntry = (n: number, decisionType: string): ReceiptsEntry => {
  const rid = rulingId(wItemOf(n), 1, contentOf(n), TH);
  return {
    type: 'ruling', digest: witnessRulingDigest({ rulingId: rid, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9, edgeChecks: [], hasDraft: false }),
    itemId: wItemOf(n), observation: 1, rulingId: rid, contentHash: contentOf(n) as string, tupleHash: TH as string, decisionType, answer: 'settle', edgeChecks: [],
  };
};
const outcomeEntry = (n: number, outcome: string, basis: string, observedAt: string): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: wRidOf(n), outcome, basis, observedAt } as never), itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, observedAt,
});
/** The entry an edge makes for item n it is about to send (never written to the log here). */
const itemEntry = (w: Witnessed, n: number) => witnessItemEntry(sentOf(w.itemPayload(n, 'dm', w.newest)), nonceOf(n), w.newest);
const GAP = (w: Witnessed): Draft => ({ kind: 'gap', at: at(w.s.t), lastReceipt: w.newest, answer: null });
const RESTORED = (t: string) => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: t, idempotency_key: idem.logRestored(1), payload: { n: 1 } }) as const;
const LOST = 'cd'.repeat(32);

/** Minutes from the story's start (Monday 09:00 UTC) to the next Monday 00:00 UTC: when the story's week 2 may turn. */
const MON = 7 * DAY - 9 * 60;
/** A witnessed week in epoch 2 (vouched for): a hello, and one `dm` ruled, so the record holds a ruling of the kind and its tuple. */
function week() {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  w.rule(w.pick(false), DM_SKIP);
  return w;
}
const turned = (w: Witnessed) => { w.s.turn(); w.hello(); };
const later = (w: Witnessed, minutes: number) => { w.s.tick(minutes); w.hello(); };
/** The ledger turns the week where the story stands (the close with its seed, the next opening). */
const turnHere = (w: Witnessed) => { w.s.close().open(w.s.next, w.s.rate); };
function pickBoth(first: boolean, second: boolean, from: number): number {
  for (let n = from; ; n++) if (isDrawn(drawU(SEED_1, wRidOf(n)), 200) === first && isDrawn(drawU(SEED_2, wRidOf(n)), 200) === second) return n;
}
/** The edge's clock ran `minutes` BEHIND the log's for these rows: what it wrote down as sent and answered is that much earlier. */
const edgeBehind = (rows: readonly Draft[], minutes: number) => {
  const back = (t: string) => new Date(Date.parse(t) - minutes * 60_000).toISOString().replace('.000Z', 'Z');
  for (const row of rows) {
    if (row.kind !== 'post') continue;
    row.sentAt = back(row.sentAt);
    if (row.answer !== null) row.answer = { ...row.answer, at: back(row.answer.at) };
  }
};
/** The record is put back to what it was at `mark` (its data folder restored from a backup): the rows since are gone from it. */
const mark = (w: Witnessed) => ({ rows: w.rows.length, answers: w.answers, order: w.order, newest: w.newest });
const putBack = (w: Witnessed, m: ReturnType<typeof mark>) => { w.rows = w.rows.slice(0, m.rows); w.answers = m.answers; w.order = m.order; w.newest = m.newest; };

// ── Section 7: a gap in the edge's own record ────────────────────────────────────────────────

describe('a gap in the edge\'s own record: one row excuses one stretch, and the stretch is priced', () => {
  /** The edge sends a ruling the seed draws and its matching outcome; then its data folder is put back to before both. */
  function forgot(declare: 'at-once' | 'late' | 'never') {
    const w = week();
    const m = mark(w);
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.outcome(n, 'replied', 'thread', ['reply']);
    putBack(w, m);
    if (declare === 'late') w.hello();
    if (declare !== 'never') w.rows.push(GAP(w));
    w.hello();
    turned(w);
    return { w, n };
  }

  it('GUARD (the final code, and the price): the stretch the record forgot is excused (`WITNESS_GAP`, for good), whether the person said so before the edge went on or after; and a match that rests on it is not counted as a match', () => {
    for (const declare of ['at-once', 'late'] as const) {
      const { w } = forgot(declare);
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(partials(r), declare).toEqual({ WITNESS_GAP: 3 });
      expect(c7(r), declare).toMatchObject({ status: 'partial', code: 'WITNESS_GAP', witness: { gap: { rows: 1, sites: 1, events: 3, receipts: 3 }, counts: { seatEventsInGap: 3 } } });
      // The ruling written in the gap matched. Nothing vouches for the ruling or its outcome: out of the headline, a miss in the lower bound.
      expect(dm(r), declare).toMatchObject({ matches: 0, misses: 0, unvouchedMatches: 1 });
      expect(rateCounts(dm(r)), declare).toEqual({ matches: 0, misses: 0, drawn: 1, unscored: 1 });
      expect({ exit: exitCode(r, false), allowed: exitCode(r, true) }, declare).toEqual({ exit: 3, allowed: 0 });
      expect(lines7(r)[0], declare).toMatch(/^WITNESS_GAP at row \d of the receipts file \(3 events\): the receipts file says its own record has a gap \(your own word, bantuo-edge witness gap/);
      expect(lines7(r)[0], declare).toContain('There is nothing for you to do: the rows are gone, so this stays said');
      expect(lines7(r).some((l) => l === 'The gap your record declares (1 gap row): 1 stretch of this log excused, holding 3 events and 3 receipts in your edge\'s seat\'s name that the record has no row for. Nothing vouches for them.'), declare).toBe(true);
      // What no count can show is said, in the finding and among the counts.
      expect(lines7(r)[0], declare).toContain('a ledger that saw your edge come back with an older record could have written the stretch again without the silent checks it had missed. Such misses are in no count below, and nothing in your record can bring them back');
      expect(lines7(r).some((l) => l === 'For the weeks that stretch touches, the matched figure below is not vouched for: a silent check the ledger missed there and left out when it wrote the stretch again is in no count, and cannot be recovered from your record.'), declare).toBe(true);
    }
    // Without the person's word the same stretch is a failure, with the remedy in the sentence.
    const none = verify(forgot('never').w.events(), [forgot('never').w.file()]);
    expect(new Set(failed(none))).toEqual(new Set(['SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [ruling]', 'SEAT_EVENT_NOT_SENT [outcome]', 'SEAT_EVENT_NOT_SENT [receipt]']));
    expect(lines7(none)[0]).toContain('run: bantuo-edge witness gap; then a sweep; then export both files again');
  });

  it('GUARD (an outcome in the gap): a ruling the record DOES hold, whose matching outcome stands only in the forgotten stretch, is not counted as a match either', () => {
    const build = (gap: boolean) => {
      const w = week();
      const n = w.pick(true);
      expect(w.rule(n, DM_REPLY).silent).toBe(true);
      const m = mark(w);
      w.outcome(n, 'replied', 'thread', ['reply']);
      if (gap) { putBack(w, m); w.rows.push(GAP(w)); }
      w.hello();
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    expect(dm(build(false))).toMatchObject({ matches: 1 });
    const r = build(true);
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1 });
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
  });

  it('GUARD (one row, one stretch): something in the seat\'s name that the record has no row for OUTSIDE the stretch FAILS, gap row or not: before the stretch, and after it', () => {
    for (const where of ['before', 'after'] as const) {
      const w = new Witnessed(new Story().warm().open(SEED_1));
      w.hello();
      // What a ledger writes in the seat's name, by no request of the edge.
      const forged = new Witnessed(w.s, { seat: SEAT, base: 700 });
      if (where === 'before') forged.rule(forged.pick(false), DM_SKIP);
      w.rule(w.pick(false), DM_SKIP);
      const m = mark(w);
      w.rule(w.pick(false), DM_SKIP);
      putBack(w, m);
      w.rows.push(GAP(w));
      w.hello();
      if (where === 'after') { forged.rule(forged.pick(false), DM_SKIP); w.hello(); }
      const r = verify(w.events(), [w.file()]);
      expect(c7(r).status, where).toBe('fail');
      expect(failed(r), where).toEqual(['SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [ruling]', 'SEAT_EVENT_NOT_SENT [receipt]', 'SEAT_EVENT_NOT_SENT [receipt]']);
      // The stretch itself is still excused, and said.
      expect(partials(r), where).toEqual({ WITNESS_GAP: 2 });
      expect(exitCode(r, true), where).toBe(1);
    }
  });

  it('GUARD (one row, one stretch): two stretches the record forgot and ONE gap row: the later is excused and the earlier FAILS; a row for each excuses both', () => {
    const build = (rows: 1 | 2) => {
      const w = week();
      let m = mark(w);
      w.rule(w.pick(false), DM_SKIP);
      putBack(w, m);
      if (rows === 2) w.rows.push(GAP(w));
      w.hello();
      m = mark(w);
      w.rule(w.pick(false), DM_SKIP);
      putBack(w, m);
      w.rows.push(GAP(w));
      w.hello();
      return verify(w.events(), [w.file()]);
    };
    const one = build(1);
    expect(failed(one)).toEqual(['SEAT_EVENT_NOT_SENT [item]', 'SEAT_EVENT_NOT_SENT [ruling]', 'SEAT_EVENT_NOT_SENT [receipt]', 'SEAT_EVENT_NOT_SENT [receipt]']);
    expect(c7(one).witness!.gap).toEqual({ rows: 1, sites: 1, events: 2, receipts: 2 });
    const two = build(2);
    noFail(two);
    expect(c7(two).witness!.gap).toEqual({ rows: 2, sites: 2, events: 4, receipts: 4 });
    expect(partials(two)).toEqual({ WITNESS_GAP: 4 });
  });

  it('a gap row over a record that forgot nothing excuses nothing, and is still said (the person\'s word that rows may be missing)', () => {
    const w = week();
    w.rows.push(GAP(w));
    w.hello();
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 0 });
    expect(c7(r).witness!.gap).toEqual({ rows: 1, sites: 0, events: 0, receipts: 0 });
    // Nothing was lost that this log shows, so nothing is said of a stretch written again or of a figure not vouched for.
    expect(lines7(r)[0]).toBe(`WITNESS_GAP at row 4 of the receipts file (0 events): ${WITNESS_GAP_NOTHING_LOST}`);
    expect(WITNESS_GAP_NOTHING_LOST).toContain('nothing was lost that this log shows, and the row excuses nothing. It stays said because the word cannot be taken back');
    for (const l of lines7(r)) { expect(l).not.toContain('written the stretch again'); expect(l).not.toContain('not vouched for'); expect(l).not.toContain('the ledger\'s own word'); }
  });

  it('GUARD (`journalLost` is the FIRST row or the file is not used): the word that a journal was lost, anywhere else, makes the file unusable', () => {
    const w = week();
    const lost: Draft = { kind: 'gap', at: at(w.s.t), lastReceipt: null, journalLost: true, answer: null };
    const first = verify(w.events(), [receiptsFile([lost, ...w.rows])]);
    expect(partials(first)).not.toHaveProperty('RECEIPTS_FILE_DAMAGED');
    const r = verify(w.events(), [receiptsFile([...w.rows, lost])]);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_FILE_DAMAGED' });
    expect(c7(r).witness!.partials![0]).toMatchObject({ code: 'RECEIPTS_FILE_DAMAGED', row: w.rows.length + 1, why: 'journal-lost-not-first' });
    expect(c7(r).witness!.counts).toBeUndefined();
  });
});

// ── Carried: a request that named a receipt no row of the record holds ───────────────────────

describe('a request that named a receipt no row holds and the log lacks: excused only where a restore marker stands, and only once the edge is back', () => {
  /** A hello; then the edge's newest receipt is one no row holds and the log lacks; it sends an item naming it. `marker`: where the ledger's restore marker stands. */
  const build = (marker: 'at' | 'before-the-earlier-rows' | 'after-the-request' | 'unmet') => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    const mk = () => { w.s.push(RESTORED(w.s.tick())); };
    if (marker === 'before-the-earlier-rows') mk();
    w.hello();
    if (marker === 'at' || marker === 'unmet') mk();
    w.newest = LOST;
    const n = w.pick(false);
    if (marker === 'unmet') w.ghost('/v1/items', [itemEntry(w, n)]);
    else w.item(n, 'dm', { eventHasNoAfter: true, receipt: { unknownAfter: LOST }, answer: { unknownAfter: true, ...(marker === 'at' ? { restoredSince: true } : {}) } });
    if (marker === 'after-the-request') { mk(); w.hello({ answer: { restoredSince: true } }); }
    return verify(w.events(), [w.file()]);
  };

  it('GUARD: the marker stands where the request\'s own place puts the loss, and the edge has been answered since: excused, PARTIAL `LOG_RESTORED`', () => {
    const r = build('at');
    noFail(r);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'LOG_RESTORED' });
  });

  it('GUARD (the marker\'s position): a marker ANYWHERE else in the log excuses nothing: before a receipt the record was given earlier, or after the request\'s own receipt, the named receipt was removed: FAIL', () => {
    for (const where of ['before-the-earlier-rows', 'after-the-request'] as const) {
      const r = build(where);
      expect(c7(r).status, where).toBe('fail');
      expect(failed(r), where).toContain('RECEIPT_NOT_IN_LOG [sent-after]');
    }
  });

  it('GUARD (met): the marker stands there and nothing of the record stands after it: the restore is not met yet, a FAILURE with its remedy first, not a pass', () => {
    const r = build('unmet');
    expect(failed(r)).toEqual(['RECEIPT_AFTER_HEAD [restore-not-yet-met]']);
    expect(lines7(r)[0]).toContain('FIRST TRY THIS: run one sweep on the computer that runs your edge');
    // What that request carried is in neither count yet.
    expect(sent(r)).toMatchObject({ waiting: 0, notTaken: 0, afterLogEnd: 1 });
  });
});

// ── Carried: the item-level draw dodge ───────────────────────────────────────────────────────

describe('`DRAW_DODGED`, the item: an item held across a week\'s turn so that its ruling is first sent under another seed', () => {
  /** Item n first sent an hour into week 2; `how` the ledger answered; the item and its ruling are recorded in week 3. */
  const build = (first: boolean, second: boolean, how: 'ghost' | 'none' | 'ruling-too') => {
    const w = week();
    const n = pickBoth(first, second, 110_000);
    w.s.tick(60);
    if (how === 'none') w.request('/v1/items', () => ({ entries: [itemEntry(w, n)], acks: [{ ack: 'none' }] }));
    else w.ghost('/v1/items', [itemEntry(w, n)]);
    if (how === 'ruling-too') w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    w.s.turn();
    w.hello();
    w.item(n, 'dm');
    const { silent } = w.ruling(n, DM_REPLY);
    if (silent) w.outcome(n, 'replied', 'thread', ['reply']);
    turned(w);
    return { r: verify(w.events(), [w.file()]), silent };
  };

  it('GUARD: not answered in the first week, or answered at once with a receipt and no word for it; recorded in the next; the FIRST week\'s seed draws its ruling: one miss, once', () => {
    for (const how of ['ghost', 'none'] as const) {
      const { r } = build(true, false, how);
      noFail(r);
      expect(partials(r), how).toEqual({ DRAW_DODGED: 1 });
      expect(sent(r).priced, how).toMatchObject({ itemsDodged: 1, drawDodged: 0, misses: 0 });
      expect(dm(r), how).toMatchObject({ witnessMisses: 1, dodgedMisses: 1, lostToTiming: 0, matches: 0, misses: 0 });
      expect(rateCounts(dm(r)), how).toMatchObject({ misses: 1, drawn: 1 });
      expect(exitCode(r, false), how).toBe(3);
      expect(lines7(r)[0], how).toContain('1 item your edge first sent in one week, and the ledger did not take then, stands in this log in a LATER week; the first week\'s seed draws the ruling on it');
      expect(lines7(r)[0], how).not.toContain('a ruling your edge first sent in one week');
      expect(lines7(r).some((l) => l.startsWith('Items not taken when your edge first sent them and recorded in a later week, whose ruling the first week\'s seed draws: 1.')), how).toBe(true);
    }
  });

  it('GUARD (what it is not): the first week\'s seed does not draw the ruling: nothing. The later week\'s seed draws it and the log holds its silent check: scored as it is, no charge', () => {
    const none = build(false, false, 'ghost').r;
    expect(partials(none)).toEqual({});
    expect(c7(none).status).toBe('pass');
    const drawn = build(true, true, 'ghost');
    expect(drawn.silent).toBe(true);
    expect(partials(drawn.r)).toEqual({});
    expect(dm(drawn.r)).toMatchObject({ matches: 1 });
    expect(JSON.stringify(drawn.r.measures)).not.toContain('witnessMisses');
  });

  it('GUARD (once): the item AND its ruling were both held back across the turn: one miss, by the ruling\'s own rule, not two', () => {
    const { r } = build(true, false, 'ruling-too');
    expect(partials(r)).toEqual({ DRAW_DODGED: 1 });
    expect(sent(r).priced).toMatchObject({ drawDodged: 1 });
    expect(sent(r).priced.itemsDodged).toBeUndefined();
    expect(dm(r)).toMatchObject({ witnessMisses: 1, dodgedMisses: 1 });
  });

  it('GUARD (honest, a lost answer): the first request LANDED in the first week and its answer was lost; sent again the next week the ledger says it already holds it: the item stands in the week it was sent in, so nothing was dodged', () => {
    const w = week();
    const n = pickBoth(true, false, 120_000);
    w.s.tick(60);
    w.item(n, 'dm', { lost: true });
    w.s.turn();
    w.hello();
    w.request('/v1/items', () => ({ entries: [itemEntry(w, n)], acks: [{ ack: 'known', status: 'unchanged', itemId: wItemOf(n), observation: 1 }] }));
    w.ruling(n, DM_REPLY);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
  });

  it('GUARD (honest, a slow clock): an edge 20 minutes slow sweeps 5 minutes after the turn and is answered at once. By its own clock the item was sent in the week before; nothing was dodged', () => {
    const w = week();
    const n = pickBoth(true, false, 125_000);
    // The ledger turns the week at its first write after Monday 00:00 (were the turn written hours into the Monday, the
    // sending would be the new week's by the Monday rule alone, and this test would hold with its guard taken out).
    w.s.t = MON - 1;
    turnHere(w);
    w.s.tick(5);
    const from = w.rows.length;
    w.hello();
    w.item(n, 'dm');
    // (The ruling is sent by a later sweep, in the week it stands in, so only the ITEM's first sending reads as the week before.)
    edgeBehind(w.rows.slice(from), 20);
    later(w, 60);
    expect(w.ruling(n, DM_REPLY).silent).toBe(false);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).not.toHaveProperty('DRAW_DODGED');
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
  });
});

// ── Carried: a hold no file vouches for, before a ruling ─────────────────────────────────────

describe('a hold in the name of a seat no file knows, standing before a ruling, does not take the ruling out of every count', () => {
  const build = (drawn: boolean, o: { both?: boolean } = {}) => {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    const n = pickBoth(drawn, false, 130_000);
    a.item(n, 'dm');
    b.hello();
    b.hold(n);
    // A ruling on a held item is never drawn: the ledger shows it on a card.
    const rate = a.s.rate;
    a.s.rate = 0;
    a.ruling(n, DM_REPLY, { card: false });
    a.s.rate = rate;
    turned(a);
    return verify(a.events(), o.both === true ? [a.file(), b.file()] : [a.file()]);
  };

  it('GUARD: the week\'s seed draws the ruling: one drawn check that was never scored (a miss in the lower bound, in no headline figure); one the seed does not draw is nothing', () => {
    const r = build(true);
    noFail(r);
    expect(partials(r)).toEqual({ SEAT_NOT_WITNESSED: 1 });
    expect(sent(r).priced).toMatchObject({ heldByUnwitnessed: 1 });
    expect(dm(r)).toMatchObject({ matches: 0, misses: 0, witnessUnscored: 1 });
    expect(rateCounts(dm(r))).toEqual({ matches: 0, misses: 0, drawn: 1, unscored: 1 });
    expect(formatReport(r)).toContain('1 the seed draws that was never drawn because a hold no receipts file vouches for stood on the item (in no match, miss or headline rate; each counted as missed in the lower bound), ');
    expect(lines7(r).some((l) => l.startsWith('Rulings the week\'s seed draws that were never drawn because a hold no receipts file given here vouches for stood on the item before the ruling: 1.') && l.includes('give that install\'s receipts file as well'))).toBe(true);
    const not = build(false);
    expect(sent(not).priced.heldByUnwitnessed).toBeUndefined();
    expect(JSON.stringify(not.measures)).not.toContain('witnessUnscored');
  });

  it('GUARD (honest, two installs): with the other install\'s file the hold is vouched for, and nothing is counted', () => {
    const both = build(true, { both: true });
    noFail(both);
    expect(partials(both)).toEqual({});
    expect(c7(both).status).toBe('pass');
    expect(JSON.stringify(both.measures)).not.toContain('witnessUnscored');
  });
});

// ── Carried: which week a thing not taken is placed in ───────────────────────────────────────

describe('7i places a thing by the Monday turn, not by where the ledger wrote the turn', () => {
  it('GUARD (the late-turn re-roll): a week left open past Monday, a ruling first sent on the Tuesday and never taken, the turn written on the Thursday. EITHER week\'s seed that draws it charges it', () => {
    const build = (first: boolean, second: boolean) => {
      const w = week();
      const n = pickBoth(first, second, 150_000);
      w.s.tick(60);
      w.item(n, 'dm');
      w.s.t = MON + DAY;
      w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      w.s.t = MON + 3 * DAY;
      turnHere(w);
      w.hello();
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    // By the log's own turn the ruling was sent in week 2, whose seed does not draw it; by the Monday it is week 3's, whose seed does.
    const r = build(false, true);
    noFail(r);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(sent(r).priced).toMatchObject({ misses: 1, notDrawn: 0 });
    expect(dm(r)).toMatchObject({ witnessMisses: 1 });
    expect(sent(build(true, false)).priced).toMatchObject({ misses: 1 });
    expect(sent(build(false, false)).priced).toMatchObject({ misses: 0, notDrawn: 1 });
  });

  it('GUARD (honest, the ledger was down on Monday morning): a ruling first sent on Monday at 08:00, the turn written at noon when the ledger came back, the ruling recorded then. It was sent in the week it stands in: not a dodge', () => {
    const w = week();
    const n = pickBoth(true, false, 160_000);
    w.s.tick(60);
    w.item(n, 'dm');
    w.s.t = MON + 8 * 60;
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    w.s.t = MON + 12 * 60;
    turnHere(w);
    w.hello();
    expect(w.ruling(n, DM_REPLY).silent).toBe(false);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(c7(r).status).toBe('pass');
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
  });
});

// ── Section 6, step 7h: the edge's clock against the log's times ─────────────────────────────

describe('7h: the edge\'s clock against the log\'s times. Nothing here fails a log', () => {
  /** A ruling the seed draws, matched; the week turned. */
  function matchedWeek() {
    const w = week();
    const n = w.pick(true);
    w.item(n, 'dm');
    const { row } = w.ruling(n, DM_REPLY);
    w.outcome(n, 'replied', 'thread', ['reply']);
    turned(w);
    return { w, n, row };
  }

  it('GUARD (a steady difference): half an hour is a note and a pass; two hours is PARTIAL `CLOCKS_DIFFER`, curable, with what to do; neither changes a count', () => {
    const plain = (() => { const { w } = matchedWeek(); return verify(w.events(), [w.file()]); })();
    expect(c7(plain).status).toBe('pass');
    expect(c7(plain).witness!.times).toBeUndefined();
    const off = (minutes: number) => { const { w } = matchedWeek(); edgeBehind(w.rows, minutes); return verify(w.events(), [w.file()]); };
    const half = off(30);
    noFail(half);
    expect(c7(half).status).toBe('pass');
    expect(times(half)).toMatchObject({ offsetMinutes: 30, outside: 0 });
    expect(lines7(half).some((l) => l === 'Your edge\'s clock and the times this log gives its receipts differ steadily by 30 minutes (the log\'s times are later). That difference was taken out before this verifier read which week or which day anything was sent in. Not a finding.')).toBe(true);
    const two = off(120);
    noFail(two);
    expect(partials(two)).toEqual({ CLOCKS_DIFFER: 120 });
    expect(c7(two)).toMatchObject({ status: 'partial', code: 'CLOCKS_DIFFER' });
    expect(lines7(two)[0]).toMatch(/^WHAT YOU CAN DO: CLOCKS_DIFFER \(120 minutes\): the clock of the computer that runs your edge and the times this log gives its receipts differ steadily by more than an hour/);
    expect(lines7(two)[0]).toContain('let the computer set its clock itself');
    expect({ exit: exitCode(two, false), allowed: exitCode(two, true) }).toEqual({ exit: 3, allowed: 0 });
    for (const r of [half, two]) expect(JSON.stringify(r.measures)).toBe(JSON.stringify(plain.measures));
    // An edge whose clock runs AHEAD is said the other way round.
    const ahead = off(-45);
    expect(times(ahead).offsetMinutes).toBeLessThan(-40);
    expect(lines7(ahead).some((l) => l.includes('minutes (the log\'s times are earlier)'))).toBe(true);
  });

  it('GUARD (the difference is taken out before a week is read): an edge two hours slow sends a ruling an hour after the turn, and the ledger never takes it. By its raw clock that was the week before, whose seed draws it; it is the week it was sent in, whose seed does not', () => {
    const w = week();
    const n = pickBoth(true, false, 170_000);
    w.s.turn();
    w.s.tick(60);
    w.item(n, 'dm');
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    later(w, DAY + 5);
    turned(w);
    edgeBehind(w.rows, 120);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1, CLOCKS_DIFFER: 120 });
    expect(sent(r).priced).toMatchObject({ misses: 0, notDrawn: 1 });
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
  });

  it('GUARD (rule 1, and its price): ONE request whose receipt the log dates three hours outside its own time, fitting neither neighbour: PARTIAL `TIME_OUTSIDE_EDGE_WINDOW`, and a match on the ruling it wrote is not counted as a match', () => {
    const { w, row } = matchedWeek();
    edgeBehind([row], 180);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({ TIME_OUTSIDE_EDGE_WINDOW: 1 });
    expect(times(r)).toMatchObject({ outside: 1, outsideAlone: 1, outsideRulings: 1, largestStepMinutes: 180, offsetMinutes: 0 });
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(lines7(r).some((l) => l.startsWith('Requests whose receipt this log dates more than ten minutes outside the request\'s own time (from when your edge sent it to when it had the answer): 1, the furthest by about 3 hours. 0 of them fit the request before or after') && l.includes('1 fits neither (TIME_OUTSIDE_EDGE_WINDOW): a match on a silent check of a ruling that request wrote is not counted as a match (1 ruling).'))).toBe(true);
    expect(exitCode(r, false)).toBe(3);
    // The last line of what the check shows no longer says the times were not compared.
    expect(lines7(r).at(-1)).toBe(WITNESS_TIMES_COMPARED);
    const plain = (() => { const m = matchedWeek(); return verify(m.w.events(), [m.w.file()]); })();
    expect(lines7(plain).at(-1)).toBe(WITNESS_LIMITS.at(-1));
  });

  it('GUARD (rule 3, a week left open): the ledger answers the edge on the Tuesday without having turned the week. `EPOCH_TURN_NOT_WITNESSED`, and each ruling written there is read with the NEXT week\'s seed too', () => {
    const build = (first: boolean, second: boolean, o: { honest?: boolean } = {}) => {
      const w = week();
      const n = pickBoth(first, second, 180_000);
      w.s.t = MON + DAY;
      if (o.honest === true) turnHere(w);
      w.item(n, 'dm');
      const { silent } = w.ruling(n, DM_REPLY);
      if (o.honest !== true) { w.s.t = MON + 3 * DAY; turnHere(w); }
      w.hello();
      if (silent) w.outcome(n, 'replied', 'thread', ['reply']);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    // Not drawn by the week it was written into; drawn by the week it belongs to: one miss in the rate.
    const miss = build(false, true);
    noFail(miss);
    expect(partials(miss)).toEqual({ EPOCH_TURN_NOT_WITNESSED: 2 });
    expect(times(miss)).toMatchObject({ turnRequests: 2, turn: { misses: 1, unvouched: 0, notYet: 0, noCharge: 0 } });
    expect(dm(miss)).toMatchObject({ witnessMisses: 1, turnMisses: 1 });
    expect(formatReport(miss)).toContain('1 recorded in a week the ledger turned late or early by your edge\'s clock, that the seed of the week it belongs to draws, each counted as missed in the rate, ');
    expect(formatReport(miss)).not.toContain('not taken by the ledger, that the week\'s seed draws');
    expect(lines7(miss).some((l) => l.startsWith('Requests your edge sent more than ten minutes after a Monday 00:00 UTC that stand in this log before that week was closed: 2.'))).toBe(true);
    // Drawn by the week it was written into and matched; the week it belongs to does not draw it: not counted as a match.
    const match = build(true, false);
    noFail(match);
    expect(times(match).turn).toEqual({ misses: 0, unvouched: 1, notYet: 0, noCharge: 0 });
    expect(dm(match)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    // Both draw it: the check is what it would have been. Neither: nothing to charge. Still said.
    expect(dm(build(true, true))).toMatchObject({ matches: 1 });
    const neither = build(false, false);
    expect(partials(neither)).toEqual({ EPOCH_TURN_NOT_WITNESSED: 2 });
    expect(JSON.stringify(neither.measures)).not.toContain('witnessMisses');
    // An honest ledger turns the week before it writes anything else: nothing to say.
    const honest = build(false, true, { honest: true });
    expect(partials(honest)).toEqual({});
    expect(c7(honest).witness!.times).toBeUndefined();
  });

  it('GUARD (rule 3, weeks turned too fast): two weeks opened between two receipts the edge was given ten minutes apart. `EPOCH_TURN_NOT_WITNESSED`; a match on a check drawn in those weeks is not counted as a match, and a miss stays a miss', () => {
    const w = week();
    for (let i = 0; i < 6; i++) later(w, 1);
    const from = w.rows.length;
    // The ledger dates two turns a week apart each; the edge's clock says ten minutes passed.
    w.s.turn();
    w.s.turn();
    w.hello();
    const seed = w.s.seed;
    const pick = (drawn: boolean) => { for (let n = 190_000; ; n++) if (isDrawn(drawU(seed, wRidOf(n)), 200) === drawn && !w.rows.some((x) => x.kind === 'post' && x.entries.some((e) => e.type === 'item' && e.nonce === nonceOf(n)))) return n; };
    const good = pick(true);
    expect(w.rule(good, DM_REPLY).silent).toBe(true);
    w.outcome(good, 'replied', 'thread', ['reply']);
    const bad = (() => { for (let n = good + 1; ; n++) if (isDrawn(drawU(seed, wRidOf(n)), 200)) return n; })();
    expect(w.rule(bad, DM_SKIP).silent).toBe(true);
    w.outcome(bad, 'replied', 'thread', ['reply']);
    turned(w);
    edgeBehind(w.rows.slice(from), 14 * DAY - 10);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    // (The requests after the two turns were also sent, by the edge's clock, days before the Monday those weeks opened on.)
    expect(partials(r)['EPOCH_TURN_NOT_WITNESSED']).toBeGreaterThanOrEqual(1);
    expect(times(r)).toMatchObject({ tooFast: 1, tooFastChecks: 2 });
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(lines7(r).some((l) => l.startsWith('Weeks turned faster than a week can turn (two opened between two receipts your edge was given less than six days apart): 1 time.'))).toBe(true);
  });

  it('GUARD (rule 4, an outcome delayed past the 30 days): first sent on day 5 and not taken; recorded on day 35, so the log leaves the check out as late. It differs from the ruling: a MISS. It agrees: no credit. First sent after the 30 days: left out, rightly', () => {
    const build = (type: string, firstSentAfterDays: number) => {
      const w = week();
      const n = w.pick(true);
      expect(w.rule(n, type).silent).toBe(true);
      const sendFirst = () => { w.ghost('/v1/outcomes', [outcomeEntry(n, 'replied', 'thread', at(w.s.t))]); };
      if (firstSentAfterDays < 7) { w.s.tick(firstSentAfterDays * DAY); sendFirst(); }
      for (let i = 0; i < 5; i++) { turned(w); if (i === 4 && firstSentAfterDays >= 7) sendFirst(); }
      w.outcome(n, 'replied', 'thread', ['reply']);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    const differs = build(DM_SKIP, 5);
    noFail(differs);
    expect(partials(differs)).toEqual({ TIME_OUTSIDE_EDGE_WINDOW: 1 });
    expect(times(differs).lateOutcomes).toEqual({ differ: 1, agree: 0, cannotTell: 0 });
    expect(dm(differs)).toMatchObject({ matches: 0, misses: 1, lateOutcomeMisses: 1, leftOutLate: 0 });
    expect(formatReport(differs)).toContain('1 missed (1 of them is a check this log left out as late, whose differing outcome your edge first sent inside the 30 days)');
    const agrees = build(DM_REPLY, 5);
    expect(times(agrees).lateOutcomes).toEqual({ differ: 0, agree: 1, cannotTell: 0 });
    expect(dm(agrees)).toMatchObject({ matches: 0, misses: 0, leftOutLate: 1 });
    const late = build(DM_SKIP, 35);
    expect(partials(late)).toEqual({});
    expect(dm(late)).toMatchObject({ misses: 0, leftOutLate: 1 });
  });

  it('GUARD (rule 2): a ruling the edge sent 30 hours after its item, dated an hour after it by the log, drawn and matched: not counted as a match. One sent an hour after its item and dated 25 hours after it, that the seed draws: said, and already a miss in the log\'s own count', () => {
    // The reverse: dated on time.
    const a = week();
    const n = a.pick(true);
    for (let i = 0; i < 6; i++) later(a, 1);
    a.item(n, 'dm');
    const from = a.rows.length;
    a.s.tick(60);
    expect(a.ruling(n, DM_REPLY).silent).toBe(true);
    a.outcome(n, 'replied', 'thread', ['reply']);
    // By the edge's own record the ruling (and what followed) was sent 29 hours later than the log dates it.
    edgeBehind(a.rows.slice(from), -29 * 60);
    turned(a);
    const onTime = verify(a.events(), [a.file()]);
    noFail(onTime);
    expect(partials(onTime)).toMatchObject({ DRAW_DODGED: 1 });
    expect(times(onTime)).toMatchObject({ datedOnTime: 1, datedLate: 0 });
    expect(dm(onTime)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(lines7(onTime).some((l) => l.startsWith('DRAW_DODGED at seq') && l.includes('1 ruling stands in this log dated less than 24 hours after its item, and so could be checked silently, though your edge sent the two more than 24 hours apart'))).toBe(true);
    // Dated late.
    const b = week();
    const m = b.pick(true);
    for (let i = 0; i < 6; i++) later(b, 1);
    b.item(m, 'dm');
    const cut = b.rows.length;
    b.s.tick(25 * 60);
    expect(b.ruling(m, DM_REPLY).silent).toBe(false);
    edgeBehind(b.rows.slice(cut), 24 * 60);
    turned(b);
    const datedLate = verify(b.events(), [b.file()]);
    noFail(datedLate);
    // The log's own count has it already and nothing else changes: a line with the everyday cause, not a finding.
    expect(partials(datedLate)).not.toHaveProperty('DRAW_DODGED');
    expect(lines7(datedLate).some((l) => l.startsWith('Rulings your edge first sent less than 24 hours after their item, that this log holds dated more than 24 hours after it, and that the week\'s seed draws: 1. The everyday cause: your edge could not reach the ledger for more than a day between sending an item and its ruling.') && l.endsWith('nothing else changes. Not a finding.'))).toBe(true);
    expect(times(datedLate)).toMatchObject({ datedLate: 1, datedOnTime: 0 });
    expect(dm(datedLate)).toMatchObject({ lostToTiming: 1 });
    expect(JSON.stringify(datedLate.measures)).not.toContain('witnessMisses');
  });
});

// ── The fix round: a week opened early, and what a clock leaves behind ───────────────────────

describe('the fix round: a week opened EARLY by the edge\'s clock (a ledger that jumps its own clock ahead)', () => {
  /**
   * Thursday of week 2: the edge sends an item and its ruling. `jump`: the ledger sets its own clock to the next Monday
   * 01:00, turns the week by those dates, and records both in week 3. `before`, `after`: how many other requests the record
   * holds before the jump and after it (which side of it most of the record is on).
   */
  const build = (first: boolean, second: boolean, o: { jump: boolean; before: number; after: number }) => {
    const w = week();
    for (let i = 0; i < o.before; i++) later(w, 1);
    const n = pickBoth(first, second, 200_000);
    w.s.t = 3 * DAY;
    const real = w.s.t;
    const from = w.rows.length;
    w.s.t = MON + 60;
    turnHere(w);
    w.item(n, 'dm');
    const { silent } = w.ruling(n, DM_REPLY);
    if (silent) w.outcome(n, 'replied', 'thread', ['reply']);
    for (let i = 0; i < o.after; i++) later(w, 1);
    turned(w);
    // With the jump, the edge's own clock still says Thursday for all of this. Without it, the edge really sent it on the Monday.
    if (o.jump) edgeBehind(w.rows.slice(from), MON + 60 - real);
    return verify(w.events(), [w.file()]);
  };

  it('GUARD (T1): the week\'s own seed draws the ruling and the next one does not; the ledger jumps four days ahead and records it in the next week. Read with the seed of the week BEFORE too: one miss in the rate. With most of the record before the jump, and with most of it after', () => {
    for (const o of [{ jump: true, before: 8, after: 0 }, { jump: true, before: 0, after: 14 }]) {
      const r = build(true, false, o);
      noFail(r);
      expect(partials(r), JSON.stringify(o)).toHaveProperty('EPOCH_TURN_NOT_WITNESSED');
      expect(times(r).earlyRequests, JSON.stringify(o)).toBeGreaterThanOrEqual(2);
      expect(times(r).turn, JSON.stringify(o)).toMatchObject({ misses: 1 });
      expect(dm(r), JSON.stringify(o)).toMatchObject({ witnessMisses: 1, turnMisses: 1 });
      expect(rateCounts(dm(r)), JSON.stringify(o)).toMatchObject({ misses: 1, drawn: 1 });
      expect(lines7(r).some((l) => l.startsWith('Requests your edge sent more than ten minutes BEFORE a week\'s Monday 00:00 UTC, by its own clock, that stand in this log AFTER that week was opened, and that were not simply on their way across the turn (the log dates the receipt outside the request\'s own time, or dates the week\'s opening later than your edge had the answer):') && l.includes('so a clock difference that begins at the turn does not explain it')), JSON.stringify(o)).toBe(true);
      expect(exitCode(r, false)).toBe(3);
    }
    // With most of the record after the jump the whole-record difference follows the ledger's clock: said, and it hides nothing.
    expect(partials(build(true, false, { jump: true, before: 0, after: 14 }))).toHaveProperty('CLOCKS_DIFFER');
  });

  it('GUARD (T1, either seed): drawn only by the week it was moved into, and matched: not counted as a match. Drawn by both: as it is. By neither: nothing to charge. And an honest ledger that turns the week on the Monday: nothing to say', () => {
    const moved = build(false, true, { jump: true, before: 8, after: 0 });
    noFail(moved);
    expect(times(moved).turn).toMatchObject({ misses: 0, unvouched: 1 });
    expect(dm(moved)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(dm(build(true, true, { jump: true, before: 8, after: 0 }))).toMatchObject({ matches: 1 });
    expect(JSON.stringify(build(false, false, { jump: true, before: 8, after: 0 }).measures)).not.toContain('witnessMisses');
    const honest = build(true, false, { jump: false, before: 8, after: 0 });
    expect(partials(honest)).toEqual({});
    expect(c7(honest).status).toBe('pass');
    expect(c7(honest).witness!.times).toBeUndefined();
  });

  /** An honest week's turn right at Monday 00:00, with a ruling half an hour before it and one five minutes after. */
  const aroundTheTurn = () => {
    const w = week();
    for (let i = 0; i < 4; i++) later(w, 1);
    w.s.t = MON - 30;
    w.rule(pickBoth(true, false, 210_000), DM_REPLY);
    w.s.t = MON - 1;
    turnHere(w);
    w.s.tick(5);
    w.rule(pickBoth(true, false, 220_000), DM_REPLY);
    turned(w);
    return w;
  };

  it('GUARD (honest clocks): an edge twenty minutes slow, and one three hours fast, THROUGHOUT, sweeping just before and just after a turn: no week was opened early or left open, and nothing is charged', () => {
    const plain = (() => { const w = aroundTheTurn(); return verify(w.events(), [w.file()]); })();
    expect(c7(plain).status).toBe('pass');
    for (const behind of [20, -180]) {
      const w = aroundTheTurn();
      edgeBehind(w.rows, behind);
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(partials(r), String(behind)).not.toHaveProperty('EPOCH_TURN_NOT_WITNESSED');
      expect(times(r), String(behind)).toMatchObject({ turnRequests: 0, earlyRequests: 0, outside: 0 });
      expect(JSON.stringify(r.measures), String(behind)).toBe(JSON.stringify(plain.measures));
    }
  });

  it('GUARD (honest, an answer lost across the turn; an edge three hours fast throughout): a request first sent an hour before Monday that only reached the ledger when it was sent again an hour after it was not "sent before the Monday": read by when it was LAST sent, and not read at all where the record has no such time', () => {
    const build = (how: 'resent' | 'resent-no-time' | 'first-sending') => {
      const w = week();
      const n = pickBoth(true, false, 230_000);
      const first = at(MON - 60);
      w.s.t = MON + 60;
      turnHere(w);
      const row = w.item(n, 'dm');
      turned(w);
      // The edge's clock is three hours fast for the whole record (so no request "shows the clocks agree").
      edgeBehind(w.rows, -180);
      row.sentAt = at(MON - 60 + 180);
      expect(Date.parse(row.sentAt) - Date.parse(first)).toBe(180 * 60_000);
      if (how !== 'first-sending') row.answer = { ...row.answer!, resent: true, ...(how === 'resent' ? { lastSentAt: at(MON + 61 + 180) } : {}) };
      return verify(w.events(), [w.file()]);
    };
    for (const how of ['resent', 'resent-no-time'] as const) {
      const r = build(how);
      noFail(r);
      expect(Object.keys(partials(r)), how).toEqual(['CLOCKS_DIFFER']);
      expect(times(r), how).toMatchObject({ earlyRequests: 0, turnRequests: 0 });
    }
    // The same row WITHOUT the word that it was sent again reads as what it then is: sent an hour before the Monday, and
    // dated by the log outside its own time: written into a week opened early.
    expect(partials(build('first-sending'))).toHaveProperty('EPOCH_TURN_NOT_WITNESSED');
  });

  it('GUARD (H1, honest, in flight across the turn): a request sent 20 minutes, or 2 hours, before Monday 00:00 that lands just after it (the ledger turns the week while it handles it) is not a week opened early: check 7 passes, exit 0', () => {
    for (const before of [20, 120]) {
      const w = week();
      for (let i = 0; i < 4; i++) later(w, 1);
      w.s.t = MON - before;
      w.request('/v1/receipts', () => { w.s.t = MON; turnHere(w); return { entries: [], acks: [] }; });
      w.rule(pickBoth(true, false, 240_000), DM_REPLY);
      turned(w);
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(partials(r), String(before)).toEqual({});
      expect(c7(r).status, String(before)).toBe('pass');
      expect(c7(r).witness!.times, String(before)).toBeUndefined();
      expect(exitCode(r, false), String(before)).toBe(0);
    }
  });

  it('GUARD (H1, honest, a clock corrected on the Sunday evening): three hours fast, three hours slow or forty minutes fast for days; set right at 22:00 on the Sunday; sweeps then, at Monday 00:20 and at 03:00. No week was opened early or left open, and nothing is charged', () => {
    for (const off of [-180, 180, -40]) {
      const w = week();
      for (let i = 0; i < 8; i++) later(w, 6 * 60);
      const old = w.rows.length;
      // The clock is set right. A sweep on the Sunday at 22:00, in the old week.
      w.s.t = MON - 120;
      w.rule(pickBoth(true, false, 250_000), DM_REPLY);
      // Monday 00:20: the ledger turns the week at this first write. Then 03:00.
      w.s.t = MON + 19;
      turnHere(w);
      w.rule(pickBoth(true, false, 260_000), DM_REPLY);
      w.s.t = MON + 180;
      w.rule(pickBoth(true, false, 270_000), DM_REPLY);
      turned(w);
      const plain = verify(w.events(), [w.file()]);
      edgeBehind(w.rows.slice(0, old), off);
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(partials(r), String(off)).not.toHaveProperty('EPOCH_TURN_NOT_WITNESSED');
      expect(times(r), String(off)).toMatchObject({ earlyRequests: 0, turnRequests: 0, outsideAlone: 0 });
      // Most of this record was written with the old clock: three hours is `CLOCKS_DIFFER` (curable) and nothing else; forty minutes is a line.
      expect(Object.keys(partials(r)), String(off)).toEqual(Math.abs(off) > 60 ? ['CLOCKS_DIFFER'] : []);
      if (Math.abs(off) <= 60) expect(exitCode(r, false), String(off)).toBe(0);
      expect(JSON.stringify(r.measures), String(off)).toBe(JSON.stringify(plain.measures));
    }
  });

  it('GUARD (H1, honest): a laptop asleep across two Mondays; and a sweep whose request is sent a minute before Monday and handled after the turn: nothing to say, exit 0', () => {
    const asleep = week();
    asleep.s.t = MON + 9 * DAY;
    turnHere(asleep);
    asleep.rule(pickBoth(true, false, 280_000), DM_REPLY);
    turned(asleep);
    const across = week();
    across.s.t = MON - 1;
    across.request('/v1/receipts', () => { turnHere(across); return { entries: [], acks: [] }; });
    turned(across);
    for (const w of [asleep, across]) {
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(partials(r)).toEqual({});
      expect(exitCode(r, false)).toBe(0);
    }
  });

  it('GUARD (T2, T3: the early turn where the edge has no answer of its own to show it): the ledger jumps four days ahead, opens the next week and records a ruling there that the old week\'s seed draws; it never answers the request, or answers only when the edge sends it again on its own Monday. Charged all the same, as a ruling not taken when first sent (`DRAW_DODGED`)', () => {
    for (const how of ['never-answered', 'answered-on-resend'] as const) {
      const w = week();
      for (let i = 0; i < 8; i++) later(w, 1);
      const n = pickBoth(true, false, 290_000);
      w.s.t = 3 * DAY;
      const real = w.s.t;
      const from = w.rows.length;
      w.s.t = MON + 60;
      turnHere(w);
      w.item(n, 'dm');
      const { row } = w.ruling(n, DM_REPLY, { lost: how === 'never-answered' });
      turned(w);
      edgeBehind(w.rows.slice(from), MON + 60 - real);
      // Answered only when the edge sent it again, on the Monday by its own clock.
      if (how === 'answered-on-resend') row.answer = { ...row.answer!, at: at(MON + 5), resent: true, lastSentAt: at(MON + 5) };
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(partials(r), how).toHaveProperty('DRAW_DODGED');
      expect(dm(r), how).toMatchObject({ witnessMisses: 1 });
      expect(rateCounts(dm(r)), how).toMatchObject({ misses: 1, drawn: 1 });
    }
  });

  it('GUARD (the ledger dates the receipt back inside the edge\'s own time): a week opened four days early, the request\'s receipt dated as the edge\'s clock has it. The OPENING is still dated days after the edge had the answer, so the request was not "on its way across the turn": charged', () => {
    const w = week();
    for (let i = 0; i < 8; i++) later(w, 1);
    const n = pickBoth(true, false, 300_000);
    w.s.t = 3 * DAY;
    const real = w.s.t;
    const from = w.rows.length;
    w.s.t = MON + 60;
    turnHere(w);
    w.item(n, 'dm');
    w.ruling(n, DM_REPLY);
    const to = w.rows.length;
    turned(w);
    edgeBehind(w.rows.slice(from), MON + 60 - real);
    const stated = export3(w.events());
    // Each receipt of those two requests is dated, in the log, by the edge's own clock (the rest of the log is as the ledger dated it).
    const posts = new Map(w.rows.slice(from, to).map((x) => [(x as PostDraft).post, (x as PostDraft).answer!.at]));
    const forged = forgedAtWrite(PERSON, w.events(), w.file(), (recs) => { for (const rec of recs) if (rec.type === 'receipt.issued' && posts.has(rec.payload['post'] as string)) rec.at = posts.get(rec.payload['post'] as string)!; });
    // Such a log dates a receipt BEFORE the opening that stands before it. The log's own rule refuses a time that goes back
    // (core will not even fold it), so it fails without check 7 ...
    expect(() => export3(forged.events)).toThrow(/is before the time of the event before it/);
    const r = verifyText(JSON.stringify({ ...stated, events: forged.events }), { receiptsTexts: [JSON.stringify(forged.file)] });
    expect(r.checks.some((x) => x.status === 'fail')).toBe(true);
    // ... and check 7, read on its own, still says the week was opened early: the two requests are not taken as "on their way".
    expect(partials(r)).toHaveProperty('EPOCH_TURN_NOT_WITNESSED');
    expect(times(r).earlyRequests).toBeGreaterThanOrEqual(2);
  });

  it('GUARD (M2, a clock that was corrected): the first sweeps were made with a clock two hours slow, the rest with the right one. One line, not a finding; check 7 passes and nothing is charged', () => {
    const w = week();
    const n = w.pick(true);
    w.item(n, 'dm');
    w.ruling(n, DM_REPLY);
    w.outcome(n, 'replied', 'thread', ['reply']);
    const old = w.rows.length;
    for (let i = 0; i < 10; i++) later(w, 30);
    turned(w);
    const plain = verify(w.events(), [w.file()]);
    edgeBehind(w.rows.slice(0, old), 120);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(c7(r).status).toBe('pass');
    expect(times(r)).toMatchObject({ outside: old, outsideAlone: 0, outsideRulings: 0, offsetMinutes: 0 });
    expect(lines7(r).some((l) => l.includes(`: ${old}, the furthest by about 2 hours. ${old} of them fit the request before or after`) && l.endsWith('not a finding, and nothing is charged for them.'))).toBe(true);
    expect(JSON.stringify(r.measures)).toBe(JSON.stringify(plain.measures));
    expect(exitCode(r, false)).toBe(0);
    expect(WITNESS_PARTIAL_MEANING.CLOCKS_DIFFER).toContain('What stays after that: one line that counts the requests made with the old clock (a line, not a finding, and it charges nothing)');
  });
});

// ── The codes and the words ──────────────────────────────────────────────────────────────────

describe('the codes of piece 5d', () => {
  it('GUARD: the interim code is gone; the final ones are in the closed lists, each with fixed words that say what happened; only `CLOCKS_DIFFER` is the person\'s to cure', () => {
    expect(WITNESS_PARTIAL_CODES as readonly string[]).not.toContain('GAP_NOT_CHECKED');
    for (const code of ['WITNESS_GAP', 'CLOCKS_DIFFER', 'TIME_OUTSIDE_EDGE_WINDOW', 'EPOCH_TURN_NOT_WITNESSED'] as const) {
      expect(WITNESS_PARTIAL_CODES).toContain(code);
      expect(WITNESS_PARTIAL_MEANING[code].length).toBeGreaterThan(200);
      expect(WITNESS_PARTIAL_COUNTS[code].length).toBeGreaterThan(3);
    }
    expect(WITNESS_CURABLE).toContain('CLOCKS_DIFFER');
    for (const code of ['WITNESS_GAP', 'TIME_OUTSIDE_EDGE_WINDOW', 'EPOCH_TURN_NOT_WITNESSED'] as const) expect(WITNESS_CURABLE).not.toContain(code);
    for (const code of ['CLOCKS_DIFFER', 'TIME_OUTSIDE_EDGE_WINDOW', 'EPOCH_TURN_NOT_WITNESSED'] as const) expect(WITNESS_PARTIAL_MEANING[code]).toContain('Nothing fails because of it');
    expect(SEAT_B).not.toBe(SEAT);
  });
});
