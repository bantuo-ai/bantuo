import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  drawU, idem, isDrawn, rateCounts, receiptsChainBreak, rulingId, witnessHoldDigest, witnessItemEntry, witnessOutcomeDigest, witnessRulingDigest,
  type ChainedEvent, type Hex256, type ReceiptsEntry, type ReceiptsFile,
} from '@bantuo/core';
import { exitCode, formatReport, RECORD_DIVERGED, SAME_RECORD_TWICE, verifyText, type Report } from '../src/report.ts';
import { SENT_NOT_TAKEN_AFTER_MS, WITNESS_CURABLE, WITNESS_FAIL_CODES, WITNESS_FAIL_MEANING, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_MEANING } from '../src/witness.ts';
import { at, contentOf, DAY, DM_REPLY, DM_SKIP, export3, itemKeyOf, itemOf, PERSON, ridOf, SEAT, SEED_1, SEED_2, statedMeasures, Story, TH } from './p5-fixture.ts';
import { draftsOf, nonceOf, receiptsFile, SEAT_B, sentOf, wItemOf, Witnessed, wRidOf, type Draft, type PostDraft } from './f7-fixture.ts';

/**
 * The edge as witness, piece 5b: step 7i (what the edge sent and the log does not hold:
 * rightly refused, waiting, not taken), the PRICE of what was not taken and of what no file
 * vouches for (core's `MeasuresInput.witness`, fed by check 7), a retired install, the start
 * point of `--all-installs`, the clear kind on an item entry, the copied data folder, and
 * the wording. Every log and file is built with core's own functions (`f7-fixture.ts`);
 * every id, hash and time is made up. Every test marked GUARD was run with its guard taken
 * out on purpose and seen to fail (the table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const text = (events: ChainedEvent[], o: Parameters<typeof export3>[1] = {}) => JSON.stringify(export3(events, o));
const verify = (events: ChainedEvent[], files: readonly ReceiptsFile[], allInstalls = false): Report =>
  verifyText(text(events), { receiptsTexts: files.map((f) => JSON.stringify(f)), ...(allInstalls ? { allInstalls: true } : {}) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const lines7 = (r: Report) => (c7(r).detail ?? '').split('\n');
const sent = (r: Report) => c7(r).witness!.sent!;
const dm = (r: Report) => r.measures!.kinds.find((k) => k.kind === 'dm' && k.tupleHash === TH)!.silent;
const seatEv = (seatId: string) => ({ person_id: PERSON, actor_kind: 'seat', actor_id: seatId } as const);
const refused = (code: string) => ({ ack: 'refused' as const, status: 'rejected', code });

const rulingEntry = (n: number, decisionType: string, over: Partial<Extract<ReceiptsEntry, { type: 'ruling' }>> = {}): ReceiptsEntry => {
  const e = { answer: 'settle', edgeChecks: [] as string[], contentHash: contentOf(n) as string, tupleHash: TH as string, ...over };
  const rid = over.rulingId !== undefined ? over.rulingId : rulingId(wItemOf(n), 1, e.contentHash as Hex256, e.tupleHash as Hex256);
  return {
    type: 'ruling', digest: witnessRulingDigest({ rulingId: rid, decisionType, answer: e.answer, basisKind: 'quote', confidence: 0.9, edgeChecks: e.edgeChecks, hasDraft: false }),
    itemId: wItemOf(n), observation: 1, rulingId: rid, contentHash: e.contentHash, tupleHash: e.tupleHash, decisionType, answer: e.answer, edgeChecks: e.edgeChecks,
  };
};
const outcomeEntry = (n: number, outcome: string, basis: string, observedAt: string): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: wRidOf(n), outcome, basis, observedAt } as never), itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, observedAt,
});
const holdEntry = (n: number): ReceiptsEntry => ({ type: 'hold', digest: witnessHoldDigest({ itemId: wItemOf(n), reason: 'trigger' }), itemId: wItemOf(n), reason: 'trigger' });
/** The entry an edge makes for item n it is about to send (never written to the log here). */
const itemEntry = (w: Witnessed, n: number, kind = 'dm') => witnessItemEntry(sentOf(w.itemPayload(n, kind, w.newest)), nonceOf(n), w.newest);

/** A witnessed week in epoch 2 (vouched for): a hello, and one `dm` ruled, so the record holds a ruling of the kind and its tuple. */
function week() {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  w.rule(w.pick(false), DM_SKIP);
  return w;
}
/** The ledger answers this edge again, `minutes` later (a sweep's hello). */
const later = (w: Witnessed, minutes: number) => { w.s.tick(minutes); w.hello(); };
/** The week turns (epoch 2 closes with its seed, epoch 3 opens), and the edge sweeps again. */
const turned = (w: Witnessed) => { w.s.turn(); w.hello(); };
/** An item number from `from` on whose ruling SEED_1 draws (or not) and SEED_2 draws (or not). */
function pickBoth(first: boolean, second: boolean, from: number): number {
  for (let n = from; ; n++) if (isDrawn(drawU(SEED_1, wRidOf(n)), 200) === first && isDrawn(drawU(SEED_2, wRidOf(n)), 200) === second) return n;
}

// ── 7i: the three states ─────────────────────────────────────────────────────────────────────

describe('7i: what the edge sent and the log does not hold is rightly refused, waiting, or not taken', () => {
  it('GUARD (rightly refused): a refusal this verifier works out again from the log is a count, not a finding: check 7 passes, however long ago it was', () => {
    const w = week();
    const n = w.pick(false);
    w.item(n, 'dm');
    const skip = w.pick(false);
    w.rule(skip, DM_SKIP);
    w.s.tick(5);
    w.request('/v1/rulings', () => ({
      entries: [
        rulingEntry(7001, DM_REPLY),                                           // an item the log never held
        rulingEntry(n, DM_REPLY, { contentHash: contentOf(n + 1) }),           // the item is on other content
        rulingEntry(n, 'linkedin.dm.accept'),                                  // a type its kind does not have
      ],
      acks: [refused('UNKNOWN_ITEM'), refused('STALE_CONTENT'), refused('TYPE_NOT_IN_MANIFEST')],
    }));
    // A `no-reply` before the ruling's own due time (3 days for a dm), an outcome on a ruling the log never held, a hold on an item it never held.
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(skip, 'no-reply', 'thread', at(w.s.t)), outcomeEntry(7002, 'replied', 'thread', at(w.s.t))], acks: [refused('OUTCOME_BEFORE_DUE'), refused('UNKNOWN_ITEM')] }));
    w.request('/v1/holds', () => ({ entries: [holdEntry(7003)], acks: [refused('UNKNOWN_ITEM')] }));
    later(w, 3 * DAY);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(c7(r).status).toBe('pass');
    expect(sent(r)).toMatchObject({ rightlyRefused: 6, waiting: 0, notTaken: 0, afterLogEnd: 0 });
    expect(c7(r).witness!.counts!.unrecorded).toEqual({ item: 0, ruling: 3, outcome: 2, hold: 1, replay: 0 });
    expect(lines7(r).some((l) => l.includes('): 6 (3 rulings, 2 outcomes, 1 hold). Of them: 6 rightly refused (this verifier worked the ledger\'s refusal out again from the log and got the same: not a finding), 0 waiting (SENT_WAITING), 0 not taken'))).toBe(true);
    expect({ ok: r.ok, exit: exitCode(r, false) }).toEqual({ ok: true, exit: 0 });
  });

  it('GUARD (the refusal must be the one the log gives): a code that does not follow from the log is not "rightly refused"', () => {
    const cases: Array<[string, (w: Witnessed, n: number) => void]> = [
      ['STALE_CONTENT for a ruling on the content the item has', (w, n) => { w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [refused('STALE_CONTENT')] })); }],
      ['UNKNOWN_ITEM for an item the log holds', (w, n) => { w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [refused('UNKNOWN_ITEM')] })); }],
      ['a code this verifier does not work out', (w, n) => { w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [refused('WOULD_BE_NOT_AN_ACTION')] })); }],
      ['a refusal of the whole request', (w, n) => { w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)], { status: 409, code: 'UNKNOWN_ITEM' }); }],
      ['an answer that did not name it', (w, n) => { w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [{ ack: 'none' }] })); }],
    ];
    for (const [name, send] of cases) {
      const w = week();
      const n = w.pick(false);
      w.item(n, 'dm');
      send(w, n);
      const r = verify(w.events(), [w.file()]);
      expect(sent(r), name).toMatchObject({ rightlyRefused: 0, waiting: 1, notTaken: 0 });
      expect(c7(r), name).toMatchObject({ status: 'partial', code: 'SENT_WAITING' });
    }
    // An outcome refused as "before due" when it was due: the ruling is 4 days old.
    const w = week();
    const skip = w.pick(false);
    w.rule(skip, DM_SKIP);
    w.s.tick(4 * DAY);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(skip, 'no-reply', 'thread', at(w.s.t))], acks: [refused('OUTCOME_BEFORE_DUE')] }));
    expect(sent(verify(w.events(), [w.file()]))).toMatchObject({ rightlyRefused: 0, waiting: 1 });
  });

  it('GUARD (waiting, W1): nothing shows the ledger answered this edge a day later: PARTIAL `SENT_WAITING`, said first under WHAT YOU CAN DO, with the everyday causes and the cure', () => {
    const w = week();
    const n = w.pick(true);
    w.item(n, 'dm');
    // Never answered (the ledger could not be reached); then sent again an hour later, still unanswered. One thing, however many requests.
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    w.s.tick(60);
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'SENT_WAITING' });
    expect(partials(r)).toEqual({ SENT_WAITING: 1 });
    expect(sent(r)).toMatchObject({ rightlyRefused: 0, waiting: 1, notTaken: 0 });
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: false, partial: true, exit: 3 });
    const first = lines7(r)[0]!;
    expect(first.startsWith('WHAT YOU CAN DO: SENT_WAITING (1 thing): your edge sent things this log does not hold yet. Everyday causes: the ledger could not be reached')).toBe(true);
    for (const said of ['the ledger said it was too early and will take them tomorrow', 'this log was exported before your edge\'s last sweep', 'What to do: run a sweep, export the receipts file, then the log, and run this again', 'If the ledger keeps answering your edge for a day and still does not hold them, they are counted against the ledger']) expect(first).toContain(said);
    // Nothing is priced while it waits: the counts are the log's.
    expect(c7(r).witness!.sent!.priced).toMatchObject({ misses: 0, notYet: 0, notDrawn: 0 });
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
    // The cure: the next sweep gets it recorded. Then it is no finding at all.
    w.ruling(n, DM_REPLY);
    const cured = verify(w.events(), [w.file()]);
    expect(c7(cured).status).toBe('pass');
    expect(sent(cured)).toMatchObject({ waiting: 0, notTaken: 0 });
  });

  it('GUARD (not taken: 24 hours, and a LATER answer): a receipt of a request sent exactly a day after is not later; one sent a minute past it is, and then it is `SENT_NOT_TAKEN`, for good', () => {
    expect(SENT_NOT_TAKEN_AFTER_MS).toBe(24 * 3_600_000);
    const build = (minutes: number) => {
      const w = week();
      const n = w.pick(false);
      w.item(n, 'dm');
      w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      later(w, minutes);
      return verify(w.events(), [w.file()]);
    };
    expect(partials(build(DAY))).toEqual({ SENT_WAITING: 1 });
    const r = build(DAY + 1);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'SENT_NOT_TAKEN' });
    expect(sent(r)).toMatchObject({ waiting: 0, notTaken: 1, notTakenByKind: { ruling: 1 } });
    expect(exitCode(r, false)).toBe(3);
    // Not under "WHAT YOU CAN DO": there is nothing the person can do about it.
    const line = lines7(r).find((l) => l.includes('SENT_NOT_TAKEN ('))!;
    expect(line.startsWith('SENT_NOT_TAKEN (1 thing): your edge sent things, the ledger went on answering your edge for more than a day')).toBe(true);
    // B2: it is not final while a later sweep can still get the thing recorded, and the line says what to do.
    expect(line).not.toContain('nothing for you to do');
    expect(line).toContain('If a later sweep gets them recorded, this goes away and so does the charge: run a sweep, export the receipts file, then the log, and run this again');
    // W1: and the other honest cause, with its cure.
    expect(line).toContain('or, if another install of yours changed the item (so that what this one sent was refused as out of date), give that install\'s receipts file as well');
    expect(WITNESS_CURABLE).toContain('SENT_WAITING');
    expect(WITNESS_CURABLE).not.toContain('SENT_NOT_TAKEN');
  });

  it('GUARD (what you can do comes first): a line the person can cure leads check 7\'s detail, whichever step found it first', () => {
    const w = week();
    const n = w.pick(false);
    w.item(n, 'dm');
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    later(w, DAY + 5);
    // The file as it stood before a last item: the log holds an event after the file's newest receipt (a tail).
    const stale = receiptsFile([...w.rows]);
    w.item(w.pick(false), 'dm');
    const r = verify(w.events(), [stale]);
    // Step 7i (not taken) runs before the step that finds the tail; the tail's line is the one the person can act on.
    expect(c7(r).partials).toEqual([{ code: 'TAIL_NOT_COUNTED', seq: expect.any(Number), count: 1 }, { code: 'SENT_NOT_TAKEN', count: 1 }]);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'TAIL_NOT_COUNTED' });
    expect(lines7(r)[0]!.startsWith('WHAT YOU CAN DO: TAIL_NOT_COUNTED at seq')).toBe(true);
    expect(lines7(r)[1]!.startsWith('SENT_NOT_TAKEN (1 thing)')).toBe(true);
  });

  it('GUARD ("this edge"): another install\'s later receipt does not make a thing not taken; and with both, what can be cured is said before what cannot', () => {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    b.hello();
    const n = a.pick(false);
    a.item(n, 'dm');
    a.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    // Install B goes on for days; install A never comes back.
    later(b, 3 * DAY);
    const r = verify(a.events(), [a.file(), b.file()]);
    expect(partials(r)).toEqual({ SENT_WAITING: 1 });
    // Then A comes back too, and a second thing of A's waits: one not taken, one waiting; the curable line leads.
    a.hello();
    const m = a.pick(false);
    a.item(m, 'dm');
    a.ghost('/v1/rulings', [rulingEntry(m, DM_REPLY)]);
    const both = verify(a.events(), [a.file(), b.file()]);
    expect(c7(both).partials).toEqual([{ code: 'SENT_WAITING', count: 1 }, { code: 'SENT_NOT_TAKEN', count: 1 }]);
    expect(lines7(both)[0]!.startsWith('WHAT YOU CAN DO: SENT_WAITING')).toBe(true);
    expect(lines7(both)[1]!.startsWith('SENT_NOT_TAKEN')).toBe(true);
  });

  it('GUARD (W2, a stale export): what was sent after the log ends is in neither count, and no line is raised for it', () => {
    const w = week();
    const early = w.events();
    // A later sweep the log's export did not see: a hello, an item and its ruling (recorded then), and an outcome still unanswered.
    w.s.tick(60);
    w.hello();
    const n = w.pick(false);
    w.rule(n, DM_SKIP);
    w.ghost('/v1/outcomes', [outcomeEntry(n, 'replied', 'thread', at(w.s.t))]);
    const r = verify(early, [w.file()]);
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_AFTER_HEAD' });
    expect(new Set(failed(r))).toEqual(new Set(['RECEIPT_AFTER_HEAD']));
    expect(sent(r)).toMatchObject({ afterLogEnd: 3, rightlyRefused: 0, waiting: 0, notTaken: 0 });
    expect(c7(r).witness!.counts!.unrecorded).toEqual({ item: 0, ruling: 0, outcome: 0, hold: 0, replay: 0 });
    expect(partials(r)).toEqual({});
    expect(c7(r).detail).not.toContain('SENT_WAITING');
    expect(lines7(r).some((l) => l.includes('): 0. Not among them: 3 things your edge sent after this log ends (in neither count: export the log again).'))).toBe(true);
    // With something that WAS sent before the log's end and is not in it, the line stands for that one thing alone.
    const w2 = week();
    const m = w2.pick(false);
    w2.item(m, 'dm');
    w2.ghost('/v1/rulings', [rulingEntry(m, DM_REPLY)]);
    const cut = w2.events();
    w2.s.tick(60);
    w2.hello();
    w2.ghost('/v1/outcomes', [outcomeEntry(m, 'replied', 'thread', at(w2.s.t))]);
    const mixed = verify(cut, [w2.file()]);
    expect(sent(mixed)).toMatchObject({ afterLogEnd: 1, waiting: 1 });
    expect(partials(mixed)).toEqual({ SENT_WAITING: 1 });
  });
});

// ── The price ────────────────────────────────────────────────────────────────────────────────

describe('what was not taken is priced in the counts the report prints', () => {
  /** A ruling on a recorded item, sent and never taken while the ledger went on answering; then the week turns. */
  const rulingNotTaken = (drawn: boolean, over: Partial<Extract<ReceiptsEntry, { type: 'ruling' }>> = {}) => {
    const w = week();
    const n = w.pick(drawn);
    w.item(n, 'dm');
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY, over)]);
    later(w, DAY + 5);
    return { w, n };
  };

  it('GUARD (a ruling the seed draws, never taken): ONE MISS in the rate of its kind and tuple once its week has closed; before that it is "not yet"', () => {
    const { w } = rulingNotTaken(true);
    const open = verify(w.events(), [w.file()]);
    expect(sent(open).priced).toMatchObject({ misses: 0, notYet: 1, notDrawn: 0 });
    expect(JSON.stringify(open.measures)).not.toContain('witnessMisses');
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(sent(r).priced).toMatchObject({ misses: 1, notYet: 0, notDrawn: 0, cannotTell: 0 });
    expect(dm(r)).toMatchObject({ matches: 0, misses: 0, witnessMisses: 1 });
    expect(rateCounts(dm(r))).toEqual({ matches: 0, misses: 1, drawn: 1, unscored: 0 });
    expect(formatReport(r)).toContain('0 matched, 0 missed, 1 sent by your edge, not taken by the ledger, that the week\'s seed draws (or whose week was abandoned), each counted as missed in the rate, ');
    expect(lines7(r).some((l) => l.startsWith('What was not taken costs the ledger this, in the counts below: 1 counted as missed in the rate (1 ruling or item the week\'s seed draws, or sent in a week the ledger then abandoned); '))).toBe(true);
    // B2: recorded by a later sweep, it is no finding and no charge.
    const { w: again, n } = rulingNotTaken(true);
    again.ruling(n, DM_REPLY, { card: false });
    turned(again);
    const cured = verify(again.events(), [again.file()]);
    expect(partials(cured)).not.toHaveProperty('SENT_NOT_TAKEN');
    expect(sent(cured)).toMatchObject({ notTaken: 0, priced: { misses: 0 } });
  });

  it('GUARD (no charge where there would have been no check): a ruling the seed does not draw, one that does not settle, one with a failed edge check, one on a held item, and one already in view', () => {
    const cases: Array<[string, () => Witnessed]> = [
      ['not drawn', () => rulingNotTaken(false).w],
      ['does not settle', () => rulingNotTaken(true, { answer: 'null' }).w],
      ['a failed edge check', () => rulingNotTaken(true, { edgeChecks: ['QUOTE_NOT_FOUND'] }).w],
      ['a held item', () => { const w = week(); const n = w.pick(true); w.item(n, 'dm'); w.hold(n); w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]); later(w, DAY + 5); return w; }],
      // In view: the log already holds a ruling on that observation (under the story's tuple); this one, under another tuple, would not have been drawn.
      ['an observation already ruled', () => {
        const w = week();
        const other = h('another tuple');
        let n = 40_000;
        while (!isDrawn(drawU(SEED_1, rulingId(wItemOf(n), 1, contentOf(n), other)), 200) || isDrawn(drawU(SEED_1, wRidOf(n)), 200)) n++;
        w.rule(n, DM_SKIP);
        w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY, { tupleHash: other })]);
        later(w, DAY + 5);
        return w;
      }],
      // A week no rate counts (the log's first epoch: nothing before it committed its seed): its checks are in no rate, and neither is this.
      ['a week that is not vouched for', () => {
        const w = new Witnessed(new Story().open(SEED_1));
        w.hello();
        const n = w.pick(true);
        w.item(n, 'dm');
        w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
        later(w, DAY + 5);
        return w;
      }],
    ];
    for (const [name, build] of cases) {
      const w = build();
      turned(w);
      const r = verify(w.events(), [w.file()]);
      expect(partials(r), name).toEqual({ SENT_NOT_TAKEN: 1 });
      expect(sent(r).priced, name).toMatchObject({ misses: 0, notDrawn: 1, notYet: 0 });
      expect(JSON.stringify(r.measures), name).not.toContain('witnessMisses');
    }
  });

  it('GUARD (an item, by its clear kind): an item never taken is charged as the ruling it would have had, under the tuple the record\'s nearest ruling of that kind used; without the kind it cannot be placed', () => {
    const build = (strip: boolean) => {
      const w = week();
      const n = w.pick(true);
      const e = itemEntry(w, n);
      expect(e).toMatchObject({ channel: 'linkedin', kind: 'dm' });
      if (strip) { delete (e as { channel?: string }).channel; delete (e as { kind?: string }).kind; }
      // The item, and the ruling the edge then sent for it (refused: the ledger "does not know the item").
      w.ghost('/v1/items', [e]);
      w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [refused('UNKNOWN_ITEM')] }));
      later(w, DAY + 5);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    const r = build(false);
    expect(failed(r)).toEqual([]);
    // The ruling was rightly refused (the log does not hold the item); the item carries the charge, once.
    expect(sent(r)).toMatchObject({ rightlyRefused: 1, notTaken: 1, notTakenByKind: { item: 1, ruling: 0 } });
    expect(sent(r).priced).toMatchObject({ misses: 1, cannotTell: 0 });
    expect(dm(r).witnessMisses).toBe(1);
    const old = build(true);
    expect(sent(old).priced).toMatchObject({ misses: 0, cannotTell: 1 });
    expect(JSON.stringify(old.measures)).not.toContain('witnessMisses');
  });

  it('GUARD (an item and its ruling both not taken): charged once, not twice', () => {
    const w = week();
    const n = w.pick(true);
    w.ghost('/v1/items', [itemEntry(w, n)]);
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    later(w, DAY + 5);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(sent(r)).toMatchObject({ notTaken: 2, notTakenByKind: { item: 1, ruling: 1 } });
    expect(sent(r).priced.misses).toBe(1);
    expect(dm(r).witnessMisses).toBe(1);
  });

  /** A silent `dm` reply ruling; three days on, the edge reads the thread and sends an outcome the ledger never takes. */
  const outcomeNotTaken = (outcome: string) => {
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.s.tick(3 * DAY + 5);
    w.ghost('/v1/outcomes', [outcomeEntry(n, outcome, 'thread', at(w.s.t))]);
    later(w, DAY + 5);
    turned(w);
    return { w, n };
  };

  it('GUARD (the founder\'s option B): an outcome that DIFFERS from its ruling, not taken, makes its check a miss in the rate; one that AGREES gets no credit', () => {
    const differs = outcomeNotTaken('no-reply');
    const r = verify(differs.w.events(), [differs.w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(sent(r).priced).toMatchObject({ withheldDifferences: 1, outcomesAgree: 0 });
    // The log leaves the check open (in no number). The verifier's counts have it as a miss.
    expect(dm(r)).toMatchObject({ matches: 0, misses: 1, withheldMisses: 1, open: 0 });
    expect(rateCounts(dm(r))).toEqual({ matches: 0, misses: 1, drawn: 1, unscored: 0 });
    expect(formatReport(r)).toContain('0 matched, 1 missed (1 of them is a check whose differing outcome your edge sent and the ledger did not take), ');
    const agrees = outcomeNotTaken('replied');
    const a = verify(agrees.w.events(), [agrees.w.file()]);
    expect(sent(a).priced).toMatchObject({ withheldDifferences: 0, outcomesAgree: 1 });
    expect(dm(a)).toMatchObject({ matches: 0, misses: 0, open: 1 });
    expect(JSON.stringify(a.measures)).not.toContain('withheldMisses');
  });

  it('GUARD (check 2 is the ledger\'s own reading): the export\'s stated counts are compared WITHOUT the price, so an honest ledger\'s export still passes check 2 while the report prints the verifier\'s counts', () => {
    const { w } = outcomeNotTaken('no-reply');
    const events = w.events();
    const now = events.at(-1)!.at;
    const r = verifyText(text(events, { measures: statedMeasures(events, now), exportedAt: now }), { receiptsText: JSON.stringify(w.file()) });
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'pass' });
    expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
  });

  it('GUARD (a hold not taken): a match on a silent check of that item is not counted as a match; it stays in the lower bound as a miss', () => {
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.outcome(n, 'replied', 'thread', ['reply']);
    w.ghost('/v1/holds', [holdEntry(n)]);
    later(w, DAY + 5);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(sent(r).priced).toMatchObject({ holds: 1, unvouchedRulings: 1 });
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(rateCounts(dm(r))).toEqual({ matches: 0, misses: 0, drawn: 1, unscored: 1 });
    expect(formatReport(r)).toContain('1 that would be a match and rests on something no receipts file vouches for (in no match or headline rate; each counted as missed in the lower bound), ');
  });

  it('GUARD (`DRAW_DODGED`): a ruling first sent in one week and recorded in the next, which the FIRST week\'s seed draws, is one miss, once; one that seed does not draw is nothing', () => {
    const build = (first: boolean, second: boolean) => {
      const w = week();
      const n = pickBoth(first, second, 20_000);
      // An hour into the week: clear of its turn by more than the slack, so there is no doubt which week it was sent in.
      w.s.tick(60);
      w.item(n, 'dm');
      // Sent in week 2 and never answered; the week turns; the same ruling is recorded in week 3.
      w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      w.s.turn();
      w.hello();
      expect(w.ruling(n, DM_REPLY).silent).toBe(false);
      w.s.turn();
      w.hello();
      return verify(w.events(), [w.file()]);
    };
    const r = build(true, false);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ DRAW_DODGED: 1 });
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'DRAW_DODGED' });
    expect(sent(r).priced).toMatchObject({ drawDodged: 1, misses: 0 });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, lostToTiming: 0 });
    // Drawn by BOTH weeks' seeds: the fold charges it as dated late in week 3. The verifier's charge takes its place: once.
    const both = build(true, true);
    expect(sent(both).priced.drawDodged).toBe(1);
    expect(dm(both)).toMatchObject({ witnessMisses: 1, lostToTiming: 0 });
    expect(rateCounts(dm(both))).toMatchObject({ misses: 1, drawn: 1 });
    // Not drawn by the first week's seed: nothing (the second week's reading is the fold's own).
    const none = build(false, false);
    expect(partials(none)).toEqual({});
    expect(c7(none).status).toBe('pass');
  });

  it('GUARD (`DRAW_DODGED`, what it is not): a ruling recorded in the week it was sent in; one sent within ten minutes of the turn into the week it stands in; and one on an item held before it was recorded', () => {
    const n = pickBoth(true, false, 30_000);
    // Sent and recorded in the SAME week, a day late (the fold's own "dated late", which the seed draws: its charge, not this one).
    const same = week();
    same.s.tick(60);
    same.item(n, 'dm');
    same.s.tick(DAY + 60);
    expect(same.ruling(n, DM_REPLY).silent).toBe(false);
    turned(same);
    const late = verify(same.events(), [same.file()]);
    expect(partials(late)).toEqual({});
    expect(dm(late)).toMatchObject({ lostToTiming: 1 });
    expect(JSON.stringify(late.measures)).not.toContain('witnessMisses');
    // First sent five minutes before the week turned, recorded just after: the edge's clock may put the sending in either week.
    const near = week();
    near.s.tick(60);
    near.item(n, 'dm');
    near.s.tick(7 * DAY - 70);
    near.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    near.s.tick(4);
    near.s.close().open(near.s.next, near.s.rate);
    near.hello();
    expect(near.ruling(n, DM_REPLY).silent).toBe(false);
    turned(near);
    const turn = near.events().filter((e) => e.type === 'epoch.closed').at(-2)!;
    const firstSent = (near.rows.find((x) => x.kind === 'post' && x.route === '/v1/rulings' && x.answer === null) as PostDraft).sentAt;
    expect(Date.parse(turn.at) - Date.parse(firstSent)).toBeLessThan(10 * 60_000);
    expect(Date.parse(turn.at) - Date.parse(firstSent)).toBeGreaterThan(0);
    expect(partials(verify(near.events(), [near.file()]))).toEqual({});
    // Held before the ruling was recorded: a ruling on a held item is never drawn.
    const held = week();
    held.s.tick(60);
    held.item(n, 'dm');
    held.hold(n);
    held.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    held.s.turn();
    held.hello();
    held.ruling(n, DM_REPLY, { card: false });
    turned(held);
    expect(partials(verify(held.events(), [held.file()]))).not.toHaveProperty('DRAW_DODGED');
  });

  it('GUARD (an outcome that would have been left out anyway): a differing outcome first sent 30 days or more after its check was drawn is not charged: the check would not have been scored on it', () => {
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    for (let i = 0; i < 5; i++) w.s.turn();
    w.hello();
    w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))]);
    later(w, DAY + 5);
    const r = verify(w.events(), [w.file()]);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(sent(r).priced).toMatchObject({ withheldDifferences: 0, outcomesNoCheck: 1 });
    expect(dm(r)).toMatchObject({ misses: 0, notObserved: 1 });
    expect(JSON.stringify(r.measures)).not.toContain('withheldMisses');
  });

  it('GUARD (no file, no price): the same log without a receipts file has the log\'s own counts, with none of the three keys', () => {
    const { w } = outcomeNotTaken('no-reply');
    const r = verifyText(text(w.events()));
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED' });
    expect(dm(r)).toMatchObject({ matches: 0, misses: 0, open: 1 });
    for (const key of ['witnessMisses', 'unvouchedMatches', 'withheldMisses']) expect(JSON.stringify(r)).not.toContain(key);
  });
});

describe('what no receipts file vouches for is priced: a match that rests on it is not a match', () => {
  /** Install A; a seat B the files may or may not know, which writes 20 drawn rulings and 20 agreeing outcomes; then the week turns. */
  function inflated() {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    b.hello();
    for (let i = 0; i < 20; i++) {
      const n = b.pick(true);
      expect(b.rule(n, DM_REPLY).silent).toBe(true);
      b.outcome(n, 'replied', 'thread', ['reply']);
    }
    a.s.turn();
    a.hello();
    b.hello();
    return { a, b };
  }

  it('GUARD (inflated matches by a seat no file knows): without the person\'s word the 20 matches leave the headline and count as misses in the lower bound; with the second file they are 20 matches', () => {
    const { a, b } = inflated();
    const one = verify(a.events(), [a.file()]);
    expect(failed(one)).toEqual([]);
    expect(c7(one)).toMatchObject({ status: 'partial', code: 'SEAT_NOT_WITNESSED' });
    expect(sent(one).priced.unvouchedRulings).toBe(20);
    expect(dm(one)).toMatchObject({ matches: 0, misses: 0, unvouchedMatches: 20, drawnVouched: 20 });
    expect(rateCounts(dm(one))).toEqual({ matches: 0, misses: 0, drawn: 20, unscored: 20 });
    expect(lines7(one)[0]!.startsWith('WHAT YOU CAN DO: SEAT_NOT_WITNESSED')).toBe(true);
    expect(lines7(one)[0]).toContain('is not counted as a match in the counts below');
    expect(lines7(one).some((l) => l.startsWith('Rulings that rest on something no receipts file given here vouches for') && l.includes('): 20. A match on a silent check of one is not counted as a match'))).toBe(true);
    // The honest history: a second install whose file was not given. Given, the matches count.
    const two = verify(a.events(), [a.file(), b.file()]);
    expect(c7(two).status).toBe('pass');
    expect(dm(two)).toMatchObject({ matches: 20, misses: 0 });
    expect(JSON.stringify(two.measures)).not.toContain('unvouchedMatches');
  });

  it('GUARD (a ruling written by a seat no file knows, on an item the edge itself sent): the match rests on that seat\'s ruling and outcome, and is not counted', () => {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    b.hello();
    const n = a.pick(true);
    a.item(n, 'dm');
    (b as unknown as { observedAt: Map<number, string> }).observedAt.set(n, a.events().find((e) => e.type === 'item.observed' && e.payload['itemId'] === wItemOf(n))!.payload['receivedAt'] as string);
    expect(b.ruling(n, DM_REPLY).silent).toBe(true);
    b.outcome(n, 'replied', 'thread', ['reply']);
    a.s.turn();
    a.hello();
    b.hello();
    const one = verify(a.events(), [a.file()]);
    expect(failed(one)).toEqual([]);
    expect(sent(one).priced.unvouchedRulings).toBe(1);
    expect(dm(one)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(dm(verify(a.events(), [a.file(), b.file()]))).toMatchObject({ matches: 1 });
  });

  it('GUARD (first observation unclaimed): the edge\'s OWN ruling on an item a seat no file knows sent first is unvouched too: the item\'s id, which decides the draw, was fixed by something nobody witnessed', () => {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    b.hello();
    const n = a.pick(true);
    b.item(n, 'dm');
    // A sends the same item: the ledger writes one `item.duplicate` and answers with the id it holds. Then A rules it, silently, and it matches.
    a.request('/v1/items', (after) => {
      a.s.push({ ...seatEv(SEAT), content_hash: null, type: 'item.duplicate', at: a.s.tick(), idempotency_key: idem.itemDuplicate(SEAT as never, wItemOf(n) as never, 1), payload: { itemId: wItemOf(n), seatId: SEAT, contentHash: contentOf(n) } });
      return { entries: [{ ...itemEntry(a, 9000), contentHash: contentOf(n), after }], acks: [{ ack: 'duplicate', status: 'duplicate', itemId: wItemOf(n), observation: 1, adopted: true }] };
    });
    (a as unknown as { observedAt: Map<number, string> }).observedAt.set(n, a.events().find((e) => e.type === 'item.observed' && e.payload['itemId'] === wItemOf(n))!.payload['receivedAt'] as string);
    expect(a.ruling(n, DM_REPLY).silent).toBe(true);
    a.outcome(n, 'replied', 'thread', ['reply']);
    a.s.turn();
    a.hello();
    b.hello();
    const one = verify(a.events(), [a.file()]);
    expect(failed(one)).toEqual([]);
    expect(sent(one).priced.unvouchedRulings).toBe(1);
    expect(dm(one)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    const two = verify(a.events(), [a.file(), b.file()]);
    expect(dm(two)).toMatchObject({ matches: 1 });
    expect(sent(two).priced.unvouchedRulings).toBe(0);
  });

  it('GUARD (a record that begins late): what the file\'s own seat wrote before its first receipt is priced the same way', () => {
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.outcome(n, 'replied', 'thread', ['reply']);
    // The journal is lost here and begun again; the person says so.
    w.rows = [{ kind: 'gap', at: at(w.s.t), lastReceipt: null, journalLost: true, answer: null } as Draft]; w.answers = 0; w.order = 0;
    w.hello();
    w.s.turn();
    w.hello();
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toHaveProperty('WITNESS_STARTS_LATE');
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
  });
});

/** The edge's clock is `minutes` behind what the story's rows say: every row from `from` on is put back by that much. */
const edgeBehind = (w: Witnessed, from: number, minutes: number) => {
  const back = (t: string) => new Date(Date.parse(t) - minutes * 60_000).toISOString().replace('.000Z', 'Z');
  for (const row of w.rows.slice(from)) {
    if (row.kind !== 'post') continue;
    row.sentAt = back(row.sentAt);
    if (row.answer !== null) row.answer = { ...row.answer, at: back(row.answer.at) };
  }
};

// ── The fix round after the two reviews of this piece ────────────────────────────────────────

describe('the fix round: a refusal is "right" only on facts the ledger does not write alone', () => {
  /** The ledger's own `ruling.voided` for item n's ruling, as it writes one when the item's content changes to that of item m. */
  const voidOf = (n: number, m: number, t: string, rid: string = wRidOf(n)) => ({
    person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t, idempotency_key: idem.rulingVoided(rid as never),
    payload: { rulingId: rid, reason: 'content-changed', replacedContentHash: contentOf(m) },
  }) as const;
  /** Seat `w` sends item n again with other content (its second observation); the ledger records it and voids the standing ruling, as an honest one does. */
  /** `voids: false`: the ledger records the change and does NOT void (which an honest one never does). `item`, `rid`: an item from before witnessing, under the id its key made. */
  const changed = (w: Witnessed, n: number, m: number, o: { voids?: boolean; item?: string; rid?: string } = {}) => w.request('/v1/items', (after) => {
    w.s.tick();
    const itemId = o.item ?? wItemOf(n);
    const payload: Record<string, unknown> = { ...w.itemPayload(n, 'dm', after), itemId, contentHash: contentOf(m) };
    delete payload['nonce'];
    w.s.push({ ...seatEv(w.seat), type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: idem.itemChanged(itemId as never, 2), payload, content_hash: h(`item cipher ${n} changed`) });
    if (o.voids !== false) w.s.push(voidOf(n, m, at(w.s.t), o.rid));
    return { entries: [witnessItemEntry(sentOf(payload), nonceOf(n), after)], acks: [{ ack: 'recorded', status: 'changed', itemId, observation: 2, ...(o.item !== undefined ? { adopted: true as const } : {}) }] };
  });
  /** A silent `dm` reply ruling; three days on the edge reads the thread: nobody replied (the opposite of the ruling). */
  const silentReply = () => {
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.s.tick(3 * DAY + 5);
    return { w, n };
  };
  const refusedVoided = (w: Witnessed, n: number) => w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], acks: [refused('RULING_VOIDED')] }));
  const charged = (w: Witnessed) => {
    later(w, DAY + 5);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    return r;
  };

  it('GUARD (A1, the bare void): a `ruling.voided` with no vouched change of the item behind it does not make a withheld outcome "rightly refused", written before the refusal or after it; the differing outcome is charged', () => {
    for (const when of ['before', 'after'] as const) {
      const { w, n } = silentReply();
      if (when === 'before') w.s.push(voidOf(n, n + 1, at(w.s.t)));
      refusedVoided(w, n);
      if (when === 'after') w.s.push(voidOf(n, n + 1, w.s.tick()));
      const r = charged(w);
      expect(partials(r), when).toEqual({ SENT_NOT_TAKEN: 1 });
      expect(sent(r), when).toMatchObject({ rightlyRefused: 0, notTaken: 1, priced: { withheldDifferences: 1, outcomesNoCheck: 0 } });
      expect(dm(r), when).toMatchObject({ matches: 0, misses: 1, withheldMisses: 1 });
      // 0.14.0, the walk's rule on voids: a bare void is a FAILURE of the log itself now (check 8), with a receipts file or without one.
      expect(r.checks.find((c) => c.id === 8), when).toMatchObject({ status: 'fail', code: 'VOID_NOT_AT_CHANGE' });
      expect(exitCode(r, false), when).toBe(1);
    }
  });

  it('GUARD (A1, the reviewer\'s second form): an outcome the ledger never answered, and a bare void: not "left out anyway", so it is charged', () => {
    const { w, n } = silentReply();
    w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))]);
    w.s.push(voidOf(n, n + 1, w.s.tick()));
    const r = charged(w);
    expect(sent(r).priced).toMatchObject({ withheldDifferences: 1, outcomesNoCheck: 0 });
    expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
  });

  it('GUARD (A1, honest): the item really changed (the edge sent the change itself) and the ledger voided the ruling: the refusal is right, check 7 passes, and nothing is charged', () => {
    const { w, n } = silentReply();
    changed(w, n, n + 1);
    refusedVoided(w, n);
    const r = charged(w);
    expect(c7(r).status).toBe('pass');
    expect(sent(r)).toMatchObject({ rightlyRefused: 1, notTaken: 0, priced: { withheldDifferences: 0 } });
    expect(JSON.stringify(r.measures)).not.toContain('withheldMisses');
    // The void must stand BEFORE the request that was refused: the same change written after the refusal explains nothing.
    const late = silentReply();
    refusedVoided(late.w, late.n);
    changed(late.w, late.n, late.n + 1);
    expect(sent(charged(late.w))).toMatchObject({ rightlyRefused: 0, notTaken: 1 });
  });

  it('GUARD (A1 and C2, a change nobody vouches for): the "change" stands in the name of a seat no file knows. The void behind it is not a void, a `STALE_CONTENT` on it is not right, and a match on that item is not counted', () => {
    const made = () => {
      const { w, n } = silentReply();
      w.createSeat(SEAT_B);
      const b = new Witnessed(w.s, { seat: SEAT_B, base: 500 });
      b.hello();
      return { w, n, b };
    };
    // The made-up seat "changes" the item; the ledger voids the ruling and refuses the edge's differing outcome.
    const voided = made();
    changed(voided.b, voided.n, voided.n + 1);
    refusedVoided(voided.w, voided.n);
    const r = charged(voided.w);
    expect(sent(r)).toMatchObject({ rightlyRefused: 0, notTaken: 1, priced: { withheldDifferences: 1 } });
    expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
    // With that seat's own file (a real second install), the same history is an honest change: rightly refused.
    const both = verify(voided.w.events(), [voided.w.file(), voided.b.file()]);
    expect(sent(both)).toMatchObject({ rightlyRefused: 1, notTaken: 0 });
    // The edge's own NEW ruling on the old content is refused `STALE_CONTENT` on the strength of the made-up change.
    const stale = made();
    changed(stale.b, stale.n, stale.n + 1);
    stale.w.request('/v1/rulings', () => ({ entries: [rulingEntry(stale.n, DM_SKIP, { tupleHash: h('another tuple') })], acks: [refused('STALE_CONTENT')] }));
    expect(sent(verify(stale.w.events(), [stale.w.file()]))).toMatchObject({ rightlyRefused: 0, waiting: 1 });
    expect(sent(verify(stale.w.events(), [stale.w.file(), stale.b.file()]))).toMatchObject({ rightlyRefused: 1, waiting: 0 });
    // And a check that MATCHED before the made-up change rests on that item all the same: not counted as a match.
    const matched = week();
    const m = matched.pick(true);
    expect(matched.rule(m, DM_REPLY).silent).toBe(true);
    matched.outcome(m, 'replied', 'thread', ['reply']);
    matched.createSeat(SEAT_B);
    const b = new Witnessed(matched.s, { seat: SEAT_B, base: 500 });
    b.hello();
    changed(b, m, m + 1);
    turned(matched);
    const priced = verify(matched.events(), [matched.file()]);
    expect(failed(priced)).toEqual([]);
    expect(sent(priced).priced.unvouchedRulings).toBe(1);
    expect(dm(priced)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
  });

  it('GUARD (X6, a late void behind a real change): the item really changed (the edge\'s own observation), the ledger did NOT void then, and writes the void only when a differing outcome arrives. A void outside the request that recorded the change is not a void: charged', () => {
    const { w, n } = silentReply();
    changed(w, n, n + 1, { voids: false });
    w.hello();
    // The differing outcome arrives; only now does the ledger void the ruling, and refuse.
    w.s.push(voidOf(n, n + 1, w.s.tick()));
    refusedVoided(w, n);
    const r = charged(w);
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(sent(r)).toMatchObject({ rightlyRefused: 0, notTaken: 1, priced: { withheldDifferences: 1, outcomesNoCheck: 0 } });
    expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
  });

  it('GUARD (X6, the honest histories keep passing): a void in the request that recorded the change, after a new sign-in; on a ruling the edge never saw answered; and on a ruling from before witnessing', () => {
    // A new sign-in (another seat, the same install and file) sends the change.
    const seat = silentReply();
    seat.w.createSeat(SEAT_B);
    seat.w.seat = SEAT_B;
    seat.w.hello();
    changed(seat.w, seat.n, seat.n + 1);
    refusedVoided(seat.w, seat.n);
    const afterSeat = charged(seat.w);
    expect(c7(afterSeat).status).toBe('pass');
    expect(sent(afterSeat)).toMatchObject({ rightlyRefused: 1, notTaken: 0 });
    // The ruling's own answer never reached the edge (the row is open; its receipt is found by the request's id).
    const lost = week();
    const n = lost.pick(true);
    lost.item(n, 'dm');
    expect(lost.ruling(n, DM_REPLY, { lost: true }).silent).toBe(true);
    lost.s.tick(3 * DAY + 5);
    changed(lost, n, n + 1);
    refusedVoided(lost, n);
    const recovered = charged(lost);
    expect(c7(recovered).status).toBe('pass');
    expect(sent(recovered)).toMatchObject({ rightlyRefused: 1, notTaken: 0 });
    // A ruling made BEFORE witnessing, voided by a change the edge sends under witnessing.
    const s = new Story().warm().open(SEED_1);
    const m = s.pick(true);
    s.rule(m, DM_REPLY);
    const w = new Witnessed(s);
    w.hello();
    w.s.tick(3 * DAY + 5);
    changed(w, m, m + 1, { item: itemOf(m), rid: ridOf(m) });
    w.request('/v1/outcomes', () => ({
      entries: [{ type: 'outcome', digest: witnessOutcomeDigest({ rulingId: ridOf(m), outcome: 'no-reply', basis: 'thread', observedAt: at(w.s.t) } as never), itemId: itemOf(m), rulingId: ridOf(m), outcome: 'no-reply', basis: 'thread', observedAt: at(w.s.t) }],
      acks: [refused('RULING_VOIDED')],
    }));
    const old = charged(w);
    expect(sent(old)).toMatchObject({ rightlyRefused: 1, waiting: 0, notTaken: 0 });
    expect(partials(old)).not.toHaveProperty('SENT_NOT_TAKEN');
  });

  it('GUARD (X3, a delayed answer does not widen the window): the ledger records a drawn ruling at once and holds its answer a day; an outcome the edge observed in that day is not "before its ruling"', () => {
    const w = week();
    const n = w.pick(true);
    w.item(n, 'dm');
    const { row, silent } = w.ruling(n, DM_SKIP);
    expect(silent).toBe(true);
    // The answer reaches the edge a day after the request left. The log shows the ruling written by that request itself.
    row.answer = { ...row.answer!, at: at(w.s.t + DAY) };
    w.s.tick(4 * 60);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'replied', 'thread', at(w.s.t))], acks: [refused('OUTCOME_BEFORE_RULING')] }));
    later(w, 2 * DAY);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(sent(r)).toMatchObject({ rightlyRefused: 0, notTaken: 1, priced: { withheldDifferences: 1 } });
    expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
    expect(exitCode(r, false)).toBe(3);
  });

  it('GUARD (X3, a ruling that went twice): first sent and not taken, recorded a day later when it went again. The stretch is as long as the ledger made it, so a time-based refusal must be right at BOTH its ends', () => {
    const w = week();
    const n = w.pick(false);
    w.item(n, 'dm');
    w.ghost('/v1/rulings', [rulingEntry(n, DM_SKIP)]);
    const seen = at(w.s.t + 4 * 60);
    w.s.tick(DAY - 60);
    w.ruling(n, DM_SKIP);
    // An outcome the edge observed four hours after it FIRST sent the ruling: before the late end, after the early one.
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'replied', 'thread', seen)], acks: [refused('OUTCOME_BEFORE_RULING')] }));
    expect(sent(verify(w.events(), [w.file()]))).toMatchObject({ rightlyRefused: 0, waiting: 1 });
    // One observed before the ruling was ever sent is before it at both ends: rightly refused.
    const early = week();
    const m = early.pick(false);
    early.item(m, 'dm');
    const before = at(early.s.t - 30);
    early.ghost('/v1/rulings', [rulingEntry(m, DM_SKIP)]);
    early.s.tick(DAY - 60);
    early.ruling(m, DM_SKIP);
    early.request('/v1/outcomes', () => ({ entries: [outcomeEntry(m, 'replied', 'thread', before)], acks: [refused('OUTCOME_BEFORE_RULING')] }));
    expect(sent(verify(early.events(), [early.file()]))).toMatchObject({ rightlyRefused: 1, waiting: 0 });
  });

  it('GUARD (X3, honest): an edge whose clock is 20 minutes slow throughout sees an outcome a minute after its ruling; the ledger, by its own clock, refuses it as before the ruling. Within the slack of the first sending: rightly refused, exit 0', () => {
    const w = week();
    const n = w.pick(false);
    w.rule(n, DM_SKIP);
    w.s.tick(1);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'replied', 'thread', at(w.s.t - 20))], acks: [refused('OUTCOME_BEFORE_RULING')] }));
    edgeBehind(w, 0, 20);
    const r = verify(w.events(), [w.file()]);
    expect(c7(r).status).toBe('pass');
    expect(sent(r)).toMatchObject({ rightlyRefused: 1, waiting: 0, notTaken: 0 });
    expect(exitCode(r, false)).toBe(0);
  });

  it('GUARD (X3, honest): a ruling whose answer never reached the edge still has a time, the first sending\'s own (the log shows that request wrote it): a `no-reply` a minute before it is due is rightly refused', () => {
    const w = week();
    const n = w.pick(false);
    w.item(n, 'dm');
    w.ruling(n, DM_SKIP, { lost: true });
    w.s.tick(3 * DAY - 2);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], acks: [refused('OUTCOME_BEFORE_DUE')] }));
    const r = verify(w.events(), [w.file()]);
    expect(c7(r).status).toBe('pass');
    expect(sent(r)).toMatchObject({ rightlyRefused: 1, waiting: 0 });
  });

  it('GUARD (a hold nobody vouches for): a seat no file knows "holds" the item after the draw; the edge\'s differing outcome is not "left out anyway", and is charged. Held by the edge itself, it is left out', () => {
    for (const by of ['made-up', 'own'] as const) {
      const { w, n } = silentReply();
      if (by === 'made-up') {
        w.createSeat(SEAT_B);
        const b = new Witnessed(w.s, { seat: SEAT_B, base: 500 });
        b.hello();
        b.hold(n);
      } else w.hold(n);
      w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))]);
      const r = charged(w);
      expect(sent(r).priced, by).toMatchObject(by === 'made-up' ? { withheldDifferences: 1, outcomesNoCheck: 0 } : { withheldDifferences: 0, outcomesNoCheck: 1 });
      expect(dm(r), by).toMatchObject(by === 'made-up' ? { misses: 1, withheldMisses: 1, leftOutHeld: 0 } : { misses: 0, leftOutHeld: 1 });
    }
  });

  it('GUARD (A2, the ledger\'s clock jumps): a drawn ruling is DATED 20 hours ahead by the ledger, and the edge\'s differing outcome, observed four hours after the edge had the ruling\'s answer, is refused "before its ruling". By the edge\'s own times that is not right: charged', () => {
    const w = week();
    const n = w.pick(true);
    w.item(n, 'dm');
    // From here the ledger's clock runs 20 hours ahead of the edge's.
    w.s.tick(20 * 60);
    const from = w.rows.length;
    expect(w.ruling(n, DM_SKIP).silent).toBe(true);
    w.s.tick(4 * 60);
    const observedAt = at(w.s.t - 20 * 60);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'replied', 'thread', observedAt)], acks: [refused('OUTCOME_BEFORE_RULING')] }));
    later(w, DAY + 5);
    turned(w);
    edgeBehind(w, from, 20 * 60);
    // The ledger's own dates bear the refusal out: the outcome is dated before the ruling's event.
    const ruled = w.events().find((e) => e.type === 'ruling.recorded' && e.payload['rulingId'] === wRidOf(n))!;
    expect(Date.parse(observedAt)).toBeLessThan(Date.parse(ruled.at));
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    // (Piece 5d: the jump is said in a line. The four requests before it fit one another, so they are not a finding of their own.)
    expect(partials(r)).toEqual({ SENT_NOT_TAKEN: 1 });
    expect(c7(r).witness!.times).toMatchObject({ outside: 4, outsideAlone: 0 });
    expect(sent(r)).toMatchObject({ rightlyRefused: 0, notTaken: 1, priced: { withheldDifferences: 1 } });
    expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
  });

  it('GUARD (A2, honest): a `no-reply` sent a minute before the ruling\'s due time is refused as too early: rightly, so the run passes that day; sent again the next day it is recorded, and the run passes again', () => {
    const w = week();
    const n = w.pick(false);
    w.rule(n, DM_SKIP);
    w.s.tick(3 * DAY - 2);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], acks: [refused('OUTCOME_BEFORE_DUE')] }));
    const first = verify(w.events(), [w.file()]);
    expect(c7(first).status).toBe('pass');
    expect(sent(first)).toMatchObject({ rightlyRefused: 1, waiting: 0, notTaken: 0 });
    expect(exitCode(first, false)).toBe(0);
    w.s.tick(DAY);
    w.outcome(n, 'no-reply', 'thread', ['skip', 'archive']);
    const second = verify(w.events(), [w.file()]);
    expect(c7(second).status).toBe('pass');
    expect(sent(second)).toMatchObject({ rightlyRefused: 0, waiting: 0, notTaken: 0 });
    expect(exitCode(second, false)).toBe(0);
    // A ruling the record has no answered request for (another install's, or from before the record): its time is not
    // known on the edge's clock, so a time-based refusal of its outcome is not "right"; it waits.
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    b.hello();
    const m = b.pick(false);
    b.rule(m, DM_SKIP);
    a.s.tick(3 * DAY - 2);
    a.request('/v1/outcomes', () => ({ entries: [outcomeEntry(m, 'no-reply', 'thread', at(a.s.t))], acks: [refused('OUTCOME_BEFORE_DUE')] }));
    b.hello();
    expect(sent(verify(a.events(), [a.file()]))).toMatchObject({ rightlyRefused: 0, waiting: 1 });
    expect(sent(verify(a.events(), [a.file(), b.file()]))).toMatchObject({ rightlyRefused: 1, waiting: 0 });
  });
});

describe('the fix round: `DRAW_DODGED` charges a delay, not a clock', () => {
  it('GUARD (B1a, an edge 20 minutes slow that sweeps 5 minutes after the week turns): the request was answered at once, so nothing was dodged, whatever week the edge\'s clock puts the sending in', () => {
    const w = week();
    const n = pickBoth(true, false, 50_000);
    w.s.turn();
    w.s.tick(5);
    const from = w.rows.length;
    w.hello();
    w.item(n, 'dm');
    expect(w.ruling(n, DM_REPLY).silent).toBe(false);
    edgeBehind(w, from, 20);
    w.s.turn();
    w.hello();
    // By the edge's clock the ruling was sent 15 minutes BEFORE the turn: in the week whose seed draws it.
    const sentAt = (w.rows.find((row) => row.kind === 'post' && row.route === '/v1/rulings' && row.entries.some((e) => e.type === 'ruling' && e.rulingId === wRidOf(n))) as PostDraft).sentAt;
    const turn = w.events().filter((e) => e.type === 'epoch.closed').at(-2)!;
    expect(Date.parse(turn.at) - Date.parse(sentAt)).toBeGreaterThan(10 * 60_000);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    // (Piece 5d: a clock twenty minutes off for three requests is SAID, in a line; it is not a finding and charges
    // nothing: the three fit one another, so it reads as a clock that was wrong for a while.)
    expect(partials(r)).toEqual({});
    expect(c7(r).status).toBe('pass');
    expect(lines7(r).some((l) => l.includes('3 of them fit the request before or after (what a computer clock that was wrong for a while, or was corrected, leaves behind): not a finding, and nothing is charged for them.'))).toBe(true);
    expect(c7(r).witness!.times).toMatchObject({ outside: 3, outsideAlone: 0, outsideRulings: 0, largestStepMinutes: 19, offsetMinutes: 0 });
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
    expect(JSON.stringify(r.measures)).not.toContain('unvouchedMatches');
  });

  it('GUARD (B1b, in view): a ruling the ledger did not take at first, recorded a week later on an item that by then had a card open, would not have been drawn where it stands: no charge', () => {
    const build = (card: boolean) => {
      const w = week();
      const n = pickBoth(true, false, 60_000);
      w.s.tick(60);
      w.item(n, 'dm');
      w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      w.s.turn();
      w.hello();
      // The edge rules the observation under ANOTHER tuple first (recorded, shown on a card): the item is in view from then on.
      if (card) {
        const other = h('another tuple');
        const rid = rulingId(wItemOf(n), 1, contentOf(n), other);
        w.request('/v1/rulings', () => {
          const t = w.s.tick();
          const payload = { rulingId: rid, itemId: wItemOf(n), observation: 1, decisionType: DM_SKIP, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(n), tupleHash: other, edgeChecks: [] as string[], hasDraft: false, seatId: SEAT };
          w.s.push({ ...seatEv(SEAT), type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(wItemOf(n), 1, contentOf(n), other), payload, content_hash: h(`ruling cipher other ${n}`) });
          w.s.push({ person_id: PERSON, actor_kind: 'plane', content_hash: null, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t, idempotency_key: idem.verdict(rid as never), payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: true } });
          return { entries: [rulingEntry(n, DM_SKIP, { tupleHash: other })], acks: [{ ack: 'recorded', status: 'recorded', rulingId: rid }] };
        });
      }
      w.ruling(n, DM_REPLY, { card: false });
      w.s.turn();
      w.hello();
      return verify(w.events(), [w.file()]);
    };
    expect(partials(build(false))).toEqual({ DRAW_DODGED: 1 });
    const inView = build(true);
    expect(failed(inView)).toEqual([]);
    expect(partials(inView)).toEqual({});
    expect(JSON.stringify(inView.measures)).not.toContain('witnessMisses');
  });

  // What the edge as built does (edge/src/sweep.ts): a ruling the answer does NOT NAME keeps its state and goes again in the
  // next sweep (:1677-1678: only named answers are handled); one answered `rejected` with a code that is not a draft
  // refusal is set done and never sent again (:1687-1688). So the first form below is what a ledger can get the built
  // edge to do; the verifier holds for both, since another build of the edge may send again after a refusal too.
  it('GUARD (X4, a receipt and no word): the first sending is answered at once, with its own receipt, and the ruling is NOT recorded (`none`, or a refusal nobody can work out). It is recorded when it goes again, a week later, under a seed that does not draw it: a dodge', () => {
    for (const ack of [{ ack: 'none' as const }, refused('WOULD_BE_NOT_AN_ACTION')]) {
      const w = week();
      const n = pickBoth(true, false, 80_000);
      w.s.tick(60);
      w.item(n, 'dm');
      w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [ack] }));
      w.s.turn();
      w.hello();
      expect(w.ruling(n, DM_REPLY).silent).toBe(false);
      w.s.turn();
      w.hello();
      const r = verify(w.events(), [w.file()]);
      expect(failed(r), ack.ack).toEqual([]);
      expect(partials(r), ack.ack).toEqual({ DRAW_DODGED: 1 });
      expect(dm(r), ack.ack).toMatchObject({ witnessMisses: 1, dodgedMisses: 1 });
      expect(exitCode(r, false), ack.ack).toBe(3);
    }
  });

  it('GUARD (B1c, its own words): the counts line does not say "not taken by the ledger" of a ruling the ledger took a week late', () => {
    const w = week();
    const n = pickBoth(true, false, 70_000);
    w.s.tick(60);
    w.item(n, 'dm');
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    w.s.turn();
    w.hello();
    w.ruling(n, DM_REPLY);
    w.s.turn();
    w.hello();
    const r = verify(w.events(), [w.file()]);
    expect(dm(r)).toMatchObject({ witnessMisses: 1, dodgedMisses: 1 });
    const text = formatReport(r);
    expect(text).toContain('1 not taken when your edge first sent it and recorded in a later week, that the first week\'s seed draws, each counted as missed in the rate, ');
    expect(text).not.toContain('not taken by the ledger, that the week\'s seed draws');
    expect(lines7(r).some((l) => l.startsWith('DRAW_DODGED at seq') && l.includes('and the ledger did not take then'))).toBe(true);
  });
});

describe('the fix round: a week the ledger abandons', () => {
  it('GUARD (C1): a settling ruling sent in a week the ledger then abandons, and never taken, is a miss whatever its seed would have said: the seed is never revealed', () => {
    const build = (abandon: boolean) => {
      const w = week();
      const n = w.pick(false);
      w.item(n, 'dm');
      w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      later(w, DAY + 5);
      if (abandon) { w.s.abandon(); w.s.open(w.s.next); w.hello(); } else turned(w);
      return verify(w.events(), [w.file()]);
    };
    // The seed does not draw it: in a week that closed, no charge.
    expect(sent(build(false)).priced).toMatchObject({ misses: 0, notDrawn: 1 });
    const r = build(true);
    expect(failed(r)).toEqual([]);
    expect(sent(r).priced).toMatchObject({ misses: 1, notDrawn: 0, notYet: 0 });
    expect(dm(r).witnessMisses).toBe(1);
    expect(rateCounts(dm(r))).toMatchObject({ misses: 1, drawn: 1 });
  });
});

// ── A retired install ────────────────────────────────────────────────────────────────────────

describe('a retired install (the founder, 12/6)', () => {
  const retiredRow = (w: Witnessed): Draft => ({ kind: 'retired', at: at(w.s.t), lastReceipt: w.newest, answer: null } as Draft);
  /** Install A sweeps and is retired; install B (another seat) goes on. `after`: what the log then holds in seat A's name. */
  function story(after?: (a: Witnessed) => void) {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    b.hello();
    const fileA = receiptsFile([...a.rows, retiredRow(a)]);
    after?.(a);
    b.rule(b.pick(false), DM_SKIP);
    b.hello();
    return { a, b, fileA };
  }

  it('GUARD (honest): a retired install\'s file beside the live one, with the person\'s word: check 7 passes, and the report says the install is retired', () => {
    const { a, b, fileA } = story();
    expect(fileA.retired).toBe(true);
    expect(receiptsChainBreak(fileA)).toBeNull();
    const r = verify(a.events(), [fileA, b.file()], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r).status).toBe('pass');
    expect(c7(r).witness!.files).toMatchObject([{ file: 1, retired: true }, { file: 2 }]);
    expect(c7(r).witness!.files![1]).not.toHaveProperty('retired');
    expect(lines7(r).some((l) => l.startsWith('Receipts file 1: ') && l.endsWith('Its record says this install is RETIRED (its last row is your own word: it sends nothing more).'))).toBe(true);
  });

  it('GUARD: with the word, anything in the retired install\'s seat\'s name after its last receipt FAILS `SEAT_EVENT_AFTER_RETIREMENT` (the event and its receipt); without the word it is the tail it always was', () => {
    const { a, b, fileA } = story((x) => { x.item(x.pick(false), 'dm'); });
    const r = verify(a.events(), [fileA, b.file()], true);
    expect(failed(r)).toEqual(['SEAT_EVENT_AFTER_RETIREMENT [item]', 'SEAT_EVENT_AFTER_RETIREMENT [receipt]']);
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'SEAT_EVENT_AFTER_RETIREMENT' });
    expect(exitCode(r, true)).toBe(1);
    const first = lines7(r)[0]!;
    expect(first).toContain(WITNESS_FAIL_MEANING.SEAT_EVENT_AFTER_RETIREMENT);
    // The honest cause first, and what the flag rests on, plainly.
    expect(first.indexOf('FIRST CHECK THIS: was the same sign-in used on another computer')).toBeGreaterThan(0);
    expect(first.indexOf('FIRST CHECK THIS')).toBeLessThan(first.indexOf('the ledger wrote in the name of a seat whose edge had stopped'));
    expect(first).toContain('the receipts file is your own and unsigned');
    expect(WITNESS_FAIL_CODES).toContain('SEAT_EVENT_AFTER_RETIREMENT');
    const without = verify(a.events(), [fileA, b.file()]);
    expect(failed(without)).toEqual([]);
    expect(partials(without)).toEqual({ RECORD_ENDS_EARLY: 1 });
  });

  it('GUARD: a file that is NOT retired keeps its tail: the same events after a live install\'s newest receipt are PARTIAL with the word', () => {
    const { a, b } = story((x) => { x.item(x.pick(false), 'dm'); });
    // The live file as it stood before that last item: an export made before the install's last sweep.
    const stale = receiptsFile(a.rows.slice(0, -1));
    const r = verify(a.events(), [stale, b.file()], true);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ RECORD_ENDS_EARLY: 1 });
  });

  it('GUARD (a copied sign-in): a seat a retired file AND a live file name is not finished: what the live copy sent after the retirement passes, with the word', () => {
    const a = week();
    const fileA = receiptsFile([...a.rows, retiredRow(a)]);
    // The same seat on another computer (the token was copied): its own journal, its own post ids.
    const copy = new Witnessed(a.s, { seat: SEAT, base: 700 });
    copy.hello();
    copy.rule(copy.pick(false), DM_SKIP);
    copy.hello();
    const r = verify(a.events(), [fileA, copy.file()], true);
    expect(failed(r)).toEqual([]);
    expect(c7(r).status).toBe('pass');
    // And what stands after the newest receipt of BOTH files is the live copy's tail (its file was exported before its last
    // sweep), not a retired install's: PARTIAL. It fails only when EVERY file that names the seat is retired.
    const stale = receiptsFile(copy.rows.slice(0, -1));
    copy.item(copy.pick(false), 'dm');
    const tail = verify(a.events(), [fileA, stale], true);
    expect(failed(tail)).toEqual([]);
    expect(partials(tail)).toEqual({ TAIL_NOT_COUNTED: 1 });
  });

  it('GUARD (what the flag cannot do): the `retired` row is in the chain, so a file with it moved or cut off is DAMAGED and unused; a file written again WITHOUT it reads as a live install (PARTIAL, never a pass)', () => {
    const { a, b, fileA } = story((x) => { x.item(x.pick(false), 'dm'); });
    // The row taken out, the links left as they were: the file no longer comes to its head.
    const { retired: _word, ...rest } = fileA;
    const cut = { ...rest, rows: fileA.rows.slice(0, -1) } as ReceiptsFile;
    const damaged = verify(a.events(), [cut, b.file()], true);
    expect(partials(damaged)).toHaveProperty('RECEIPTS_FILE_DAMAGED');
    expect(c7(damaged).witness!.files![0]).toMatchObject({ usable: false, damaged: { why: 'head' } });
    // The word kept and the row gone, or the row there and the word gone: damaged too.
    expect(c7(verify(a.events(), [{ ...fileA, rows: fileA.rows.slice(0, -1), head: fileA.rows.at(-2)!.link } as ReceiptsFile, b.file()], true)).witness!.files![0]).toMatchObject({ usable: false, damaged: { why: 'retired' } });
    expect(c7(verify(a.events(), [rest as ReceiptsFile, b.file()], true)).witness!.files![0]).toMatchObject({ usable: false, damaged: { why: 'retired' } });
    // Written again without the row by someone who holds the file (the chain is unkeyed): a live install's file. The events
    // after its newest receipt are then the tail: PARTIAL. Dropping the flag never turns a failure into a pass.
    const rewritten = receiptsFile(draftsOf(fileA).slice(0, -1));
    const live = verify(a.events(), [rewritten, b.file()], true);
    expect(failed(live)).toEqual([]);
    expect(c7(live).status).toBe('partial');
    expect(partials(live)).toEqual({ RECORD_ENDS_EARLY: 1 });
  });
});

// ── The clear kind, the copied data folder, the help ─────────────────────────────────────────

describe('an item entry\'s clear channel and kind', () => {
  it('GUARD: read, and held to the event: an entry whose clear kind is not the kind inside its own digest FAILS `SENT_DIFFERS [clear-kind]`; a file written before the two keys reads as it did', () => {
    const w = week();
    w.rule(w.pick(false), DM_SKIP);
    expect(c7(verify(w.events(), [w.file()])).status).toBe('pass');
    const edit = (fn: (e: Extract<ReceiptsEntry, { type: 'item' }>) => void) => {
      const rows = draftsOf(w.file());
      for (const row of rows) if (row.kind === 'post') for (const e of (row as PostDraft).entries) if (e.type === 'item') fn(e);
      return verify(w.events(), [receiptsFile(rows)]);
    };
    expect(failed(edit((e) => { e.kind = 'invite'; }))).toEqual(['SENT_DIFFERS [clear-kind]', 'SENT_DIFFERS [clear-kind]']);
    expect(failed(edit((e) => { e.channel = 'email'; }))).toEqual(['SENT_DIFFERS [clear-kind]', 'SENT_DIFFERS [clear-kind]']);
    const old = edit((e) => { delete e.channel; delete e.kind; });
    expect(failed(old)).toEqual([]);
    expect(c7(old).status).toBe('pass');
  });
});

describe('a copied data folder: two records that began as one', () => {
  it('GUARD: refused before any check, and the refusal names the cause and what to do; two exports of ONE record keep the message they had', () => {
    const w = week();
    const shared = [...w.rows];
    w.hello();
    const one = receiptsFile(w.rows);
    // The copy: the same first rows, then its own.
    const other = receiptsFile([...shared, { ...(w.rows.at(-1) as PostDraft), post: '4a4b4c4d-4e4f-4a4b-8c4d-4e4f4a4b4c4d', answer: null }]);
    const r = verify(w.events(), [one, other], true);
    expect(r).toMatchObject({ refused: true, checks: [] });
    expect(r.problem).toBe(`receipts files 1 and 2 ${RECORD_DIVERGED}`);
    for (const said of ['began as ONE record and then went separate ways', 'the edge\'s data folder was copied to another computer', 'bantuo-edge witness retire', 'without --all-installs', 'SEAT_EVENT_NOT_SENT']) expect(r.problem).toContain(said);
    // B3: the path that ends honestly in PARTIAL is named, before the one that fails.
    const p = r.problem!;
    expect(p).toContain('On the copy you KEEP, say that its record has a gap: bantuo-edge witness gap; then run one sweep there and export its receipts file again');
    // Fix round 2 of piece 5e: a copy is retired WITHOUT a last hello, and the refusal says so.
    expect(p).toContain('bantuo-edge witness retire --no-hello; without --no-hello the retiring copy says one more hello');
    expect(p).toContain('check 7 is then PARTIAL (WITNESS_GAP): not a pass, and not a failure');
    expect(p.indexOf('WITNESS_GAP')).toBeLessThan(p.indexOf('SEAT_EVENT_NOT_SENT'));
    // Piece 5d: a gap row excuses ONE stretch. The message says so, and what is left when the two copies took turns.
    expect(p).toContain('The gap row excuses ONE stretch of it');
    expect(p).toContain('run this with no receipts file');
    // The fix round of 5d: and the way that keeps witnessing what comes after (run end to end in the plane's f7-5d test).
    expect(p).toContain('retire BOTH copies (each with bantuo-edge witness retire --no-hello, and BEFORE the new folder\'s first sweep) and start again in a NEW, empty data folder with the same sign-in');
    expect(exitCode(r, true)).toBe(2);
    // An older export of the same record (a prefix), and the same file twice: one record, the message it always had.
    for (const pair of [[receiptsFile(shared), one], [one, receiptsFile(shared)], [one, one]]) {
      const same = verify(w.events(), pair);
      expect(same.problem).toBe(`receipts files 1 and 2 ${SAME_RECORD_TWICE}`);
    }
  });
});

describe('the command: `--help`, and the codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bantuo-verify-f7-5b-'));
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8' });

  it('GUARD: `--help` explains `--receipts` and `--all-installs` in the report\'s own words, on standard output, exit 0; an unknown flag is still a usage error', () => {
    for (const flag of ['--help', '-h']) {
      const r = run(flag);
      expect([r.status, r.stderr]).toEqual([0, '']);
      for (const said of [
        'usage: bantuo-verify <export.json>', '--receipts <file>', 'bantuo-edge receipts export --out receipts.json', 'Give it ONCE FOR EACH INSTALL', 'export the receipts file FIRST',
        '--all-installs', 'EVERY install of the edge', 'Do NOT pass it if an install is gone', 'RETIRED', 'when a file says its journal was lost and begun again', 'proves nothing to others', 'Exit codes: 0',
      ]) expect(r.stdout).toContain(said);
    }
    // Asked for beside other arguments, it is still the help and nothing is read.
    expect(run(join(dir, 'nope.json'), '--help').status).toBe(0);
    const bad = run('--nope');
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toContain('bantuo-verify --help');
  });

  it('GUARD: the interim code is gone and the final ones are in the closed lists, each with fixed words', () => {
    expect(WITNESS_PARTIAL_CODES as readonly string[]).not.toContain('UNRECORDED_NOT_CHECKED');
    for (const code of ['SENT_WAITING', 'SENT_NOT_TAKEN', 'DRAW_DODGED'] as const) {
      expect(WITNESS_PARTIAL_CODES).toContain(code);
      expect(WITNESS_PARTIAL_MEANING[code].length).toBeGreaterThan(80);
    }
    expect(WITNESS_CURABLE).toEqual(['RECEIPTS_FILE_DAMAGED', 'SENT_WAITING', 'TAIL_NOT_COUNTED', 'RECORD_ENDS_EARLY', 'SEAT_NOT_WITNESSED', 'CLOCKS_DIFFER']);
    // Piece 5e: the last interim code is gone too.
    expect(WITNESS_PARTIAL_CODES as readonly string[]).not.toContain('TAIL_NOT_WITNESSED');
    writeFileSync(join(dir, 'x.json'), '{}');
  });
});
