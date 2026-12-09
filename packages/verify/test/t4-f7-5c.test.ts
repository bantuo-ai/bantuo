import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  drawU, idem, isDrawn, rateCounts, rulingId, witnessItemEntry, witnessOutcomeDigest, witnessRulingDigest,
  type ChainedEvent, type Hex256, type ReceiptsEntry, type ReceiptsFile,
} from '@bantuo/core';
import { exitCode, formatReport, verifyText, type Report } from '../src/report.ts';
import { WITNESS_CURABLE, WITNESS_FAIL_CODES, WITNESS_FAIL_WHY_MEANING, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_MEANING } from '../src/witness.ts';
import { at, contentOf, DAY, DM_REPLY, DM_SKIP, export3, itemKeyOf, PERSON, SEAT, SEED_1, SEED_2, Story, TH } from './p5-fixture.ts';
import { draftsOf, nonceOf, receiptsFile, SEAT_B, sentOf, wItemOf, Witnessed, wRidOf, type Draft, type PostDraft } from './f7-fixture.ts';

/**
 * The edge as witness, piece 5c: A LOG PUT BACK FROM A BACKUP. The excuse a restore marker
 * gives (position, both bounds of a receipt with no place, "the edge has met the restored
 * ledger", "a restore only loses"), the counting rule (a lost ruling is drawn again with a
 * seed the log committed to before a receipt the person holds; where it cannot be had, every
 * one is a miss; a ruling recorded again counts once), `LOG_RESTORED` as the final code, and
 * the failure when a marker stands where receipts are missing and the edge is not back.
 * Every log and file is built with core's own functions (`f7-fixture.ts`): a restore is the
 * log cut back to an exact prefix, the marker, and whatever the story then writes; the edge's
 * record keeps every row. Every id, hash and time is made up. Every test marked GUARD was run
 * with its guard taken out on purpose and seen to fail (the table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const verify = (events: ChainedEvent[], files: readonly ReceiptsFile[], allInstalls = false): Report =>
  verifyText(JSON.stringify(export3(events)), { receiptsTexts: files.map((f) => JSON.stringify(f)), ...(allInstalls ? { allInstalls: true } : {}) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const lines7 = (r: Report) => (c7(r).detail ?? '').split('\n');
const restored = (r: Report) => c7(r).witness!.restore!;
const sent = (r: Report) => c7(r).witness!.sent!;
const dm = (r: Report) => r.measures!.kinds.find((k) => k.kind === 'dm' && k.tupleHash === TH)!.silent;

const RESTORED = (t: string, n = 1) => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:restore', content_hash: null, type: 'log.restored', at: t, idempotency_key: idem.logRestored(n), payload: { n } }) as const;

/** A backup of the ledger: how long the log was, and where the story's week stood. */
type Backup = { len: number; epoch: number; seed: string; next: string; openedAt: string; rate: number };
const backup = (w: Witnessed): Backup => ({ len: w.s.recs.length, epoch: w.s.epoch, seed: w.s.seed, next: w.s.next, openedAt: w.s.openedAt, rate: w.s.rate });
/**
 * The ledger is put back from `b`: its log is the exact prefix it was then, and then (as `plane log restored` writes it)
 * the marker. The edge's record `w` keeps every row. `rewrite`: what a DISHONEST ledger writes between the cut and the marker.
 */
function restore(w: Witnessed, b: Backup, o: { n?: number; rewrite?: () => void } = {}): void {
  w.s.recs.length = b.len;
  Object.assign(w.s, { epoch: b.epoch, seed: b.seed, next: b.next, openedAt: b.openedAt, rate: b.rate });
  (w as unknown as { types: Set<string> }).types.clear();
  o.rewrite?.();
  w.s.push(RESTORED(w.s.tick(), o.n ?? 1));
}
/** The edge's first request after a restore: a hello that names its newest receipt, which the log lost. The ledger says so. */
const meet = (w: Witnessed) => w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true, restoredSince: true } });
/** The edge sends a lost item again: its own nonce, and an item-level `after: null` (so its ruling can never be drawn). */
const resendItem = (w: Witnessed, n: number, kind = 'dm') => w.request('/v1/items', () => {
  w.s.tick();
  const payload = w.itemPayload(n, kind, null);
  w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: w.seat, type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: itemKeyOf(n), payload, content_hash: h(`item cipher ${n}`) });
  return { entries: [witnessItemEntry(sentOf(payload), nonceOf(n), null)], acks: [{ ack: 'recorded', status: 'new', itemId: wItemOf(n), observation: 1 }] };
});
/** The edge sends a lost ruling again. Its item names no receipt now, so an honest ledger never draws it: a card. */
const resendRuling = (w: Witnessed, n: number, type: string) => { const rate = w.s.rate; w.s.rate = 0; w.ruling(n, type); w.s.rate = rate; };
const putBack = (w: Witnessed, n: number, type: string) => { resendItem(w, n); resendRuling(w, n, type); };

const rulingEntry = (n: number, decisionType: string, over: Partial<Extract<ReceiptsEntry, { type: 'ruling' }>> = {}): ReceiptsEntry => {
  const e = { answer: 'settle', edgeChecks: [] as string[], contentHash: contentOf(n) as string, tupleHash: TH as string, ...over, observation: over.observation ?? 1 };
  const rid = over.rulingId !== undefined ? over.rulingId : rulingId(wItemOf(n), e.observation, e.contentHash as Hex256, e.tupleHash as Hex256);
  return {
    type: 'ruling', digest: witnessRulingDigest({ rulingId: rid, decisionType, answer: e.answer, basisKind: 'quote', confidence: 0.9, edgeChecks: e.edgeChecks, hasDraft: false }),
    itemId: wItemOf(n), observation: e.observation, rulingId: rid, contentHash: e.contentHash, tupleHash: e.tupleHash, decisionType, answer: e.answer, edgeChecks: e.edgeChecks,
  };
};
const outcomeEntry = (n: number, outcome: string, basis: string, observedAt: string): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: wRidOf(n), outcome, basis, observedAt } as never), itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, observedAt,
});
const recorded = { ack: 'recorded' as const, status: 'recorded' };

/** A witnessed week in epoch 2 (vouched for): a hello and one `dm` ruled, both kept; the backup is taken right after. */
function kept() {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  w.rule(w.pick(false), DM_SKIP);
  return { w, b: backup(w) };
}
/** The week turns (the open epoch closes with its seed, the next opens with the seed it was committed to), and the edge sweeps. */
const turned = (w: Witnessed) => { w.s.turn(); w.hello(); };
/** An item number from `from` on whose ruling SEED_1 draws (or not) and SEED_2 draws (or not), at 200 per mille. */
function pickBoth(first: boolean, second: boolean, from: number, rid: (n: number) => string = wRidOf): number {
  for (let n = from; ; n++) if (isDrawn(drawU(SEED_1, rid(n)), 200) === first && isDrawn(drawU(SEED_2, rid(n)), 200) === second) return n;
}

// ── An honest restore ────────────────────────────────────────────────────────────────────────

describe('an honest restore: excused where the marker stands, counted, never failed', () => {
  /** Lost after the backup: one ruling the week's seed draws and one it does not. Then the restore, the edge's hello, and everything sent again. */
  function honest(o: { recover?: boolean } = {}) {
    const { w, b } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    const u = w.pick(false);
    w.rule(u, DM_SKIP);
    restore(w, b);
    meet(w);
    if (o.recover !== false) { putBack(w, d, DM_REPLY); putBack(w, u, DM_SKIP); }
    return { w, d, u };
  }

  it('GUARD (the final code): PARTIAL LOG_RESTORED and nothing else; the receipts are excused, what was lost is back, and the one ruling the first week\'s seed draws is one miss, once', () => {
    const { w } = honest();
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(r.checks.filter((x) => x.status === 'fail')).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'LOG_RESTORED', witness: { counts: { receiptsMissing: 4 } } });
    expect(restored(r)).toMatchObject({
      markers: 1, receiptsLost: 4, lost: { item: 2, ruling: 2, outcome: 0, hold: 0, replay: 0 }, back: 4, notBack: { item: 0, ruling: 0, outcome: 0, hold: 0, replay: 0 },
      priced: { misses: 1, seedGone: 0, countedOnce: 2, notDrawn: 1, notYet: 0 },
    });
    // Nothing of it is "waiting" or "not taken": the ledger had said it held these, and they are counted here.
    expect(sent(r)).toMatchObject({ waiting: 0, notTaken: 0, rightlyRefused: 0 });
    expect(c7(r).witness!.counts!.unrecorded).toEqual({ item: 0, ruling: 0, outcome: 0, hold: 0, replay: 0 });
    // One miss, in the rate, by the pricing input 5b built; and the log's own charge for the second recording is left out.
    expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1, lostToTiming: 0, matches: 0, misses: 0 });
    expect(rateCounts(dm(r))).toMatchObject({ misses: 1, drawn: 1 });
    expect({ exit: exitCode(r, false), allowed: exitCode(r, true) }).toEqual({ exit: 3, allowed: 0 });
    const text = formatReport(r);
    expect(text).toContain('1 lost when the ledger was put back from a backup (the ledger had told your edge it held it), that the seed of the week your edge first sent it in draws or whose seed cannot be had from this log, each counted as missed in the rate');
    expect(text).not.toContain('sent by your edge, not taken by the ledger');
  });

  it('GUARD (the words): the line says what happened, what is back, the person\'s own answers with the two times, and that there is nothing more to do', () => {
    const { w } = honest();
    turned(w);
    const line = lines7(verify(w.events(), [w.file()])).find((l) => l.startsWith('LOG_RESTORED'))!;
    expect(line).toMatch(/^LOG_RESTORED at seq \d+ \(1 restore marker\): this log says it was put back from a backup\. 4 receipts your edge was given \(for requests it sent from 2026-12-07T\d\d:\d\d:00Z to 2026-12-07T\d\d:\d\d:00Z, by its own clock\) are not in this log, each missing exactly where a restore marker stands, and the ledger has answered your edge since/);
    expect(line).toContain('the ledger had told your edge it held 4 things (2 items, 2 rulings) that the backup did not hold: 4 are back in this log (your edge sent them again). 1 of them is counted against the ledger as missed');
    expect(line).toMatch(/Your own answers \(cards and quick checks\) are not in your edge's record, so nothing here can count them: any you gave between 2026-12-07T\d\d:\d\d:00Z and 2026-12-07T\d\d:\d\d:00Z may be gone with the backup\. If a card you had answered is open again, answer it again\./);
    expect(line).toContain('There is nothing more for you to do: your edge has sent again everything that was lost. A log with a restore marker is never a full pass: this stays said');
    expect(line).not.toContain('WHAT YOU CAN DO');
  });

  it('GUARD (not yet): before the week closes its seed is not in the log, so nothing is charged yet; when it closes, the drawn one is', () => {
    const { w } = honest();
    const open = verify(w.events(), [w.file()]);
    expect(failed(open)).toEqual([]);
    expect(restored(open).priced).toMatchObject({ misses: 0, notYet: 2, notDrawn: 0 });
    expect(dm(open).witnessMisses).toBeUndefined();
    turned(w);
    expect(restored(verify(w.events(), [w.file()])).priced).toMatchObject({ misses: 1, notYet: 0, notDrawn: 1 });
  });

  it('GUARD (the edge has not finished): what is not back yet is said with what to do, a lost ruling is charged by its draw all the same, and it is in neither count of step 7i', () => {
    const { w } = honest({ recover: false });
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(restored(r)).toMatchObject({ back: 0, notBack: { item: 2, ruling: 2 }, priced: { misses: 1, countedOnce: 0, notDrawn: 1 } });
    expect(sent(r)).toMatchObject({ waiting: 0, notTaken: 0 });
    const line = lines7(r).find((l) => l.startsWith('LOG_RESTORED'))!;
    expect(line).toContain('0 are back in this log (your edge sent them again), 4 are not (2 items, 2 rulings)');
    expect(line).toContain('WHAT YOU CAN DO: run a sweep, so that your edge sends again what is not back; then export the receipts file, then the log, and run this again');
    expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1 });
  });

  it('a marker and nothing of the edge missing: PARTIAL LOG_RESTORED, with no cost line', () => {
    const { w } = kept();
    w.s.push(RESTORED(w.s.tick()));
    w.hello({ answer: { restoredSince: true } });
    const r = verify(w.events(), [w.file()]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(restored(r)).toMatchObject({ receiptsLost: 0, back: 0, priced: { misses: 0 } });
    expect(lines7(r).some((l) => l.startsWith('What the restore costs'))).toBe(false);
    expect(lines7(r)[0]).toContain('No receipt your edge holds is missing because of it, so nothing your edge sent was lost');
  });

  it('GUARD (a log with no marker is what it was): no restore in the report, no line of it, and the 5b counts untouched', () => {
    const { w } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    w.outcome(d, 'replied', 'thread', ['reply']);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(c7(r).status).toBe('pass');
    expect(c7(r).witness!.restore).toBeUndefined();
    expect(c7(r).detail).not.toMatch(/restore|backup/i);
    expect(dm(r)).toMatchObject({ matches: 1 });
    expect(dm(r).restoreMisses).toBeUndefined();
  });
});

// ── The counting rule ────────────────────────────────────────────────────────────────────────

describe('the counting rule: the first draw decides, once, and only with a seed the person\'s receipts bind', () => {
  it('GUARD (counted once, across a week): a lost ruling recorded again a week later is charged by the FIRST week\'s seed; the charge the log itself makes for the second recording is left out', () => {
    const { w, b } = kept();
    const a = pickBoth(true, false, 3000);   // the first week's seed draws it, the second's does not
    const z = pickBoth(false, true, 4000);   // the reverse
    w.rule(a, DM_REPLY);
    w.rule(z, DM_REPLY);
    restore(w, b);
    w.s.turn();                              // the edge is away: the week turns before it is back
    meet(w);
    putBack(w, a, DM_REPLY);
    putBack(w, z, DM_REPLY);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r).priced).toMatchObject({ misses: 1, seedGone: 0, countedOnce: 2, notDrawn: 1 });
    // `z`, recorded again in the second week with no receipt behind its item, is what the fold calls unanchored and drawn: left out.
    expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1, lostToTiming: 0 });
    expect(rateCounts(dm(r))).toMatchObject({ misses: 1, drawn: 1 });
    expect(partials(r).DRAW_DODGED).toBeUndefined();
  });

  it('GUARD (the same ruling under another id): an item that had changed comes back as observation 1; the lost ruling and the one recorded again are one, charged once', () => {
    const second = (n: number) => rulingId(wItemOf(n), 2, contentOf(n), TH);
    let n = 5000;
    while (!(isDrawn(drawU(SEED_1, wRidOf(n)), 200) && isDrawn(drawU(SEED_1, second(n)), 200))) n++;
    const { w, b } = kept();
    w.item(n, 'dm');
    // The ruling the edge sent on the item's SECOND observation (its content is what the item has now).
    w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY, { observation: 2 })], acks: [{ ...recorded, rulingId: second(n) }] }));
    restore(w, b);
    meet(w);
    putBack(w, n, DM_REPLY);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r)).toMatchObject({ lost: { item: 1, ruling: 1 }, back: 1, notBack: { ruling: 1 }, priced: { misses: 1, countedOnce: 1 } });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, lostToTiming: 0 });
  });

  it('GUARD (a ruling recorded again WITH a silent check is scored as the log has it): the item survived, its ruling was lost and drawn again by the same seed', () => {
    const { w } = kept();
    const d = w.pick(true);
    w.item(d, 'dm');
    const b = backup(w);
    expect(w.ruling(d, DM_REPLY).silent).toBe(true);
    restore(w, b);
    meet(w);
    expect(w.ruling(d, DM_REPLY).silent).toBe(true);
    w.outcome(d, 'replied', 'thread', ['reply']);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r).priced).toMatchObject({ misses: 0, hasCheck: 1, countedOnce: 0 });
    expect(dm(r)).toMatchObject({ matches: 1, misses: 0 });
    expect(dm(r).witnessMisses).toBeUndefined();
  });

  it('GUARD (the first draw decides a match too): a lost ruling its week did NOT draw, recorded again across the week\'s turn and drawn by the next week\'s seed: a match on that second draw is not counted as a match', () => {
    const { w } = kept();
    const n = pickBoth(false, true, 9100);
    // Sunday night: the item is sent and kept; its ruling is sent an hour before the week turns, and lost.
    w.s.tick(6 * DAY + 13 * 60);
    w.hello();
    w.item(n, 'dm');
    const b = backup(w);
    expect(w.ruling(n, DM_REPLY).silent).toBe(false);
    restore(w, b);
    // Two hours on it is Monday: the week turns, and the ruling, sent again inside a day of its item, is drawn by the new seed.
    w.s.tick(2 * 60);
    w.s.close().open(w.s.next);
    meet(w);
    expect(w.ruling(n, DM_REPLY).silent).toBe(true);
    w.outcome(n, 'replied', 'thread', ['reply']);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r).priced).toMatchObject({ hasCheck: 1, misses: 0 });
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
  });

  it('GUARD (a restore does not launder a dodge): a ruling the ledger did not take in one week, recorded only in a stretch the restore then lost, is still charged by the FIRST week\'s seed', () => {
    const { w } = kept();
    const n = pickBoth(true, false, 9300);
    w.item(n, 'dm');
    // The first sending: answered at once, with a receipt, and no word for the ruling.
    w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY)], acks: [{ ack: 'none' }] }));
    turned(w);
    const b = backup(w);
    w.ruling(n, DM_REPLY);
    restore(w, b);
    meet(w);
    resendRuling(w, n, DM_REPLY);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r).priced).toMatchObject({ misses: 0, notDrawn: 1, countedOnce: 1 });
    expect(partials(r)).toMatchObject({ DRAW_DODGED: 1, LOG_RESTORED: 1 });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, dodgedMisses: 1, lostToTiming: 0 });
    expect(dm(r).restoreMisses).toBeUndefined();
  });

  it('GUARD (never eligible): a lost ruling that does not settle, or that failed an edge check, is never charged, whatever the seed', () => {
    const { w, b } = kept();
    const x = w.pick(true);
    const y = w.pick(true);
    w.rule(x, DM_REPLY, { ruling: { answer: 'need-more' } });
    w.rule(y, DM_REPLY, { ruling: { edgeChecks: ['QUOTE_NOT_FOUND'] } });
    restore(w, b);
    meet(w);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(restored(r).priced).toMatchObject({ misses: 0, notDrawn: 2 });
    expect(dm(r).witnessMisses).toBeUndefined();
  });

  describe('the seed cannot be had: every lost ruling that settles is a miss (the founder, 12/8, decision 5)', () => {
    /** Two lost rulings that settle (one the seed draws, one it does not) and one that does not settle. `after`: what the ledger does once restored. */
    const gone = (after: (w: Witnessed) => void) => {
      const { w, b } = kept();
      w.rule(w.pick(true), DM_REPLY);
      w.rule(w.pick(false), DM_SKIP);
      w.rule(w.pick(true), DM_REPLY, { ruling: { answer: 'need-more' } });
      restore(w, b);
      meet(w);
      after(w);
      w.hello();
      return verify(w.events(), [w.file()]);
    };

    it('GUARD: the week of the backup is ABANDONED after the restore (its seed is never revealed)', () => {
      const r = gone((w) => { w.s.abandon(); w.s.open(h('a new chain')); });
      expect(failed(r)).toEqual([]);
      expect(restored(r).priced).toMatchObject({ misses: 2, seedGone: 2, notDrawn: 1 });
      expect(dm(r)).toMatchObject({ witnessMisses: 2, restoreMisses: 2 });
      expect(lines7(r).some((l) => l.includes('and 2 because that seed cannot be had from this log'))).toBe(true);
    });

    it('GUARD: the week AFTER the backup\'s opens with another hash than the backup\'s week committed to (a new chain, after an abandonment): its seed is not used', () => {
      const chain = h('a new chain');
      let n = 8000;
      // The new chain's seed does not draw it: a ledger that could choose the seed afterwards would choose such a one.
      while (isDrawn(drawU(chain, wRidOf(n)), 200)) n++;
      const { w, b } = kept();
      w.s.turn();
      w.hello();
      w.rule(n, DM_SKIP);
      restore(w, b);
      w.s.tick(7 * DAY);
      w.s.abandon();
      w.s.open(chain);
      meet(w);
      turned(w);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(restored(r).priced).toMatchObject({ misses: 1, seedGone: 1, notDrawn: 0 });
    });

    it('GUARD: a ruling first sent later than the week after the backup\'s: its seed was made after the backup', () => {
      const { w, b } = kept();
      w.s.turn();
      w.s.turn();
      w.hello();
      const late = w.pick(false);
      w.rule(late, DM_SKIP);
      restore(w, b);
      w.s.turn();
      meet(w);
      turned(w);
      const r = verify(w.events(), [w.file()]);
      expect(restored(r).priced).toMatchObject({ misses: 1, seedGone: 1 });
    });

    it('GUARD (no receipt of the record survives before the marker): no seed is bound by a receipt the person holds, so the seed in the log is not used, even where it draws nothing', () => {
      const s = new Story().warm().open(SEED_1);
      const w = new Witnessed(s);
      const b = backup(w);
      w.hello();
      const u = w.pick(false);
      w.rule(u, DM_SKIP);
      restore(w, b);
      meet(w);
      putBack(w, u, DM_SKIP);
      turned(w);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
      expect(restored(r)).toMatchObject({ receiptsLost: 3, priced: { misses: 1, seedGone: 1, notDrawn: 0 } });
      expect(restored(r).keptUntil).toBeUndefined();
    });

    it('GUARD (any file the person gave binds it): the same restore, and another install\'s file holds a receipt from before the backup: the seed is used, and it draws nothing', () => {
      const s = new Story().warm().open(SEED_1);
      const other = new Witnessed(s, { seat: SEAT_B, base: 500 });
      other.createSeat(SEAT_B);
      other.hello();
      const w = new Witnessed(s);
      const b = backup(w);
      w.hello();
      const u = w.pick(false);
      w.rule(u, DM_SKIP);
      restore(w, b);
      meet(w);
      putBack(w, u, DM_SKIP);
      s.turn();
      w.hello();
      other.hello({ answer: { restoredSince: true } });
      const both = verify(w.events(), [w.file(), other.file()]);
      expect(failed(both)).toEqual([]);
      expect(restored(both).priced).toMatchObject({ misses: 0, seedGone: 0, notDrawn: 1 });
      // With this install's file alone nothing binds the seed: counted.
      expect(restored(verify(w.events(), [w.file()])).priced).toMatchObject({ misses: 1, seedGone: 1 });
    });
  });

  it('GUARD (the week after the backup\'s): its seed is the one the backup\'s week committed to, drawn at the rate the log had before the backup, whatever rate the ledger opens that week with afterwards', () => {
    let n = 6000;
    // Drawn by the second seed at 200 per mille, not at 100: a ledger that halves the rate after the restore un-draws nothing.
    while (!(isDrawn(drawU(SEED_2, wRidOf(n)), 200) && !isDrawn(drawU(SEED_2, wRidOf(n)), 100))) n++;
    const { w, b } = kept();
    w.s.turn();
    w.hello();
    w.rule(n, DM_REPLY);
    restore(w, b);
    // Restored a week later: the backup's week closes, and the next opens with the committed seed and ANOTHER rate (so it is in no rate).
    w.s.tick(7 * DAY);
    w.s.close().open(w.s.next, 100);
    meet(w);
    w.s.turn(100);
    w.hello();
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r).priced).toMatchObject({ misses: 1, seedGone: 0 });
    expect(dm(r)).toMatchObject({ witnessMisses: 1 });
  });

  it('GUARD (a re-roll through a late turn, the fix round): the ledger leaves the week open on Monday, draws that afternoon\'s rulings with the OLD seed, restores to just before them and only then turns the week. Either seed that draws a lost ruling charges it', () => {
    const lateTurn = (matches: boolean) => {
      const { w } = kept();
      // Monday afternoon, a week on: the old week is still open (it may be, until the Monday after).
      w.s.tick(7 * DAY + 5 * 60);
      w.hello();
      const b = backup(w);
      // Three rulings the OLD seed draws and the next one does not: drawn, as the log then stood.
      const missed = [0, 1, 2].map((i) => pickBoth(true, false, 20_000 + 1000 * i));
      for (const n of missed) expect(w.rule(n, DM_REPLY).silent).toBe(true);
      const matched = matches ? [0, 1, 2].map((i) => pickBoth(true, false, 30_000 + 1000 * i)) : [];
      for (const n of matched) { expect(w.rule(n, DM_REPLY).silent).toBe(true); w.outcome(n, 'replied', 'thread', ['reply']); }
      // The outcomes are bad. Back to just before those rulings, and NOW the week turns: the next seed draws none of them.
      restore(w, b);
      w.s.close().open(w.s.next);
      meet(w);
      for (const n of [...missed, ...matched]) putBack(w, n, DM_REPLY);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    const r = lateTurn(false);
    expect(failed(r)).toEqual([]);
    expect(restored(r).priced).toMatchObject({ misses: 3, seedGone: 0, notDrawn: 0 });
    expect(dm(r)).toMatchObject({ witnessMisses: 3, restoreMisses: 3, lostToTiming: 0 });
    expect(rateCounts(dm(r))).toMatchObject({ matches: 0, misses: 3, drawn: 3 });
    // With three matches in the lost stretch as well: their checks are gone with it, and each drawn ruling is a miss.
    const both = lateTurn(true);
    expect(failed(both)).toEqual([]);
    expect(restored(both).priced).toMatchObject({ misses: 6 });
    expect(rateCounts(dm(both))).toMatchObject({ matches: 0, misses: 6, drawn: 6 });
  });

  describe('a lost ruling is charged whatever stood on its item at the cut (the in-view rule was built, attacked and taken out)', () => {
    const second = (n: number) => rulingId(wItemOf(n), 2, contentOf(n), TH);
    /** An item whose first ruling the seed does not draw (so it has a card) and whose ruling on a second observation the seed DOES draw. */
    const cardThenDrawn = (from: number) => { let n = from; while (!(!isDrawn(drawU(SEED_1, wRidOf(n)), 200) && isDrawn(drawU(SEED_1, second(n)), 200))) n++; return n; };
    /** The lost ruling: on the item's second observation, recorded by the ledger and then lost. */
    const loseSecond = (w: Witnessed, n: number) => w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_REPLY, { observation: 2 })], acks: [{ ...recorded, rulingId: second(n) }] }));

    it('GUARD (an open card at the cut): the item has an open card, on an earlier ruling the edge itself sent, at the receipt the ledger restores to. The person answered it in the lost stretch, the item changed, the new ruling was drawn and missed: one miss', () => {
      const n = cardThenDrawn(40_000);
      const { w } = kept();
      w.rule(n, DM_SKIP);                       // not drawn: its card is open at the cut
      const b = backup(w);
      loseSecond(w, n);
      restore(w, b);
      meet(w);
      turned(w);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(restored(r).priced).toMatchObject({ misses: 1, seedGone: 0 });
      expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1 });
      expect(c7(r).detail).not.toMatch(/in view|open card|open hold/);
    });

    it('GUARD (an open hold at the cut): the edge raised a hold on the item, open at the receipt the ledger restores to (released in the lost stretch): one miss', () => {
      const n = cardThenDrawn(46_000);
      const { w } = kept();
      w.item(n, 'dm');
      w.hold(n);
      const b = backup(w);
      loseSecond(w, n);
      restore(w, b);
      meet(w);
      turned(w);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(restored(r).priced).toMatchObject({ misses: 1, seedGone: 0 });
      expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1 });
    });
  });

  it('GUARD (a log that has never opened a week draws nothing): no charge; once the log holds a week, a ruling lost before any was open is counted', () => {
    const lostBeforeAnyWeek = (opens: boolean) => {
      const w = new Witnessed(new Story());
      w.hello();
      const b = backup(w);
      w.rule(9001, DM_SKIP);
      restore(w, b);
      meet(w);
      if (opens) { w.s.open(SEED_1); w.hello(); }
      return verify(w.events(), [w.file()]);
    };
    const never = lostBeforeAnyWeek(false);
    expect(failed(never)).toEqual([]);
    expect(restored(never).priced).toMatchObject({ misses: 0, noRate: 1 });
    expect(restored(lostBeforeAnyWeek(true)).priced).toMatchObject({ misses: 1, seedGone: 1, noRate: 0 });
  });

  it('GUARD (outcomes): a lost outcome that DIFFERS from its ruling and is not back makes the surviving check a miss; one that agrees gets no credit; back, each is scored as it is', () => {
    const build = (outcome: 'replied' | 'no-reply', back: boolean) => {
      const { w } = kept();
      const d = w.pick(true);
      expect(w.rule(d, DM_REPLY).silent).toBe(true);
      const b = backup(w);
      w.outcome(d, outcome, 'thread', outcome === 'replied' ? ['reply'] : ['skip', 'archive']);
      restore(w, b);
      meet(w);
      if (back) w.outcome(d, outcome, 'thread', outcome === 'replied' ? ['reply'] : ['skip', 'archive']);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    const differs = build('no-reply', false);
    expect(failed(differs)).toEqual([]);
    expect(restored(differs)).toMatchObject({ lost: { outcome: 1 }, notBack: { outcome: 1 }, priced: { withheldDifferences: 1, outcomesAgree: 0 } });
    expect(dm(differs)).toMatchObject({ matches: 0, misses: 1, withheldMisses: 1 });
    expect(sent(differs)).toMatchObject({ waiting: 0, notTaken: 0 });
    expect(partials(differs).SENT_WAITING).toBeUndefined();
    const agrees = build('replied', false);
    expect(restored(agrees).priced).toMatchObject({ withheldDifferences: 0, outcomesAgree: 1 });
    expect(dm(agrees)).toMatchObject({ matches: 0, misses: 0 });
    const back = build('replied', true);
    expect(restored(back)).toMatchObject({ back: 1, notBack: { outcome: 0 }, priced: { withheldDifferences: 0, outcomesAgree: 0 } });
    expect(dm(back)).toMatchObject({ matches: 1, misses: 0 });
  });

  it('GUARD (a hold): a lost hold that is not back: a match on a silent check of that item is not counted as a match (it stays in the lower bound as a miss)', () => {
    const build = (back: boolean) => {
      const { w } = kept();
      const d = w.pick(true);
      w.rule(d, DM_REPLY);
      w.outcome(d, 'replied', 'thread', ['reply']);
      const b = backup(w);
      w.hold(d);
      restore(w, b);
      meet(w);
      if (back) w.hold(d);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    const gone = build(false);
    expect(failed(gone)).toEqual([]);
    expect(restored(gone)).toMatchObject({ lost: { hold: 1 }, notBack: { hold: 1 }, priced: { holds: 1 } });
    expect(dm(gone)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(restored(build(true))).toMatchObject({ lost: { hold: 1 }, back: 1, priced: { holds: 0 } });
  });

  it('GUARD (an item): a lost item that is not back, with no ruling of the record on it, is placed and drawn; an older version of an item that changed is not; a ruling on it is not charged twice', () => {
    const lostItem = (w: Witnessed, n: number, content: Hex256 = contentOf(n)) => w.request('/v1/items', (after) => {
      const payload = w.itemPayload(n, 'dm', after, { contentHash: content });
      return { entries: [witnessItemEntry(sentOf(payload), nonceOf(n), after)], acks: [{ ack: 'recorded', status: 'new', itemId: wItemOf(n), observation: 1 }] };
    });
    const once = kept();
    const d = once.w.pick(true);
    lostItem(once.w, d);
    restore(once.w, once.b);
    meet(once.w);
    turned(once.w);
    const r = verify(once.w.events(), [once.w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r)).toMatchObject({ lost: { item: 1 }, notBack: { item: 1 }, priced: { misses: 1 } });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1 });

    // The item changed: the record holds a later version. The older one's would-be ruling is drawn, the newer one's is not.
    const newer = (n: number) => h(`changed content of item ${n}`);
    let n = 7000;
    while (!(isDrawn(drawU(SEED_1, wRidOf(n)), 200) && !isDrawn(drawU(SEED_1, rulingId(wItemOf(n), 1, newer(n), TH)), 200))) n++;
    const changed = kept();
    lostItem(changed.w, n);
    changed.w.s.tick();
    lostItem(changed.w, n, newer(n));
    restore(changed.w, changed.b);
    meet(changed.w);
    turned(changed.w);
    expect(restored(verify(changed.w.events(), [changed.w.file()]))).toMatchObject({ lost: { item: 2 }, priced: { misses: 0, notDrawn: 2 } });

    // The item AND its ruling were lost: one charge, the ruling's.
    const both = kept();
    const x = both.w.pick(true);
    both.w.rule(x, DM_REPLY);
    restore(both.w, both.b);
    meet(both.w);
    turned(both.w);
    expect(restored(verify(both.w.events(), [both.w.file()])).priced).toMatchObject({ misses: 1 });
  });

  it('GUARD ("I do not know this item" is not right for an item the ledger lost): a ruling the edge sends on it, refused so, is not "rightly refused"', () => {
    const { w, b } = kept();
    const d = w.pick(true);
    w.item(d, 'dm');
    restore(w, b);
    meet(w);
    w.request('/v1/rulings', () => ({ entries: [rulingEntry(d, DM_REPLY)], acks: [{ ack: 'refused', status: 'rejected', code: 'UNKNOWN_ITEM' }] }));
    w.s.tick(2 * DAY);
    w.hello();
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(sent(r)).toMatchObject({ rightlyRefused: 0, notTaken: 1, notTakenByKind: { ruling: 1 }, priced: { misses: 1 } });
    // The item is not charged a second time: the ruling on it is.
    expect(restored(r)).toMatchObject({ notBack: { item: 1 }, priced: { misses: 0 } });
    expect(dm(r)).toMatchObject({ witnessMisses: 1 });
    expect(dm(r).restoreMisses).toBeUndefined();
  });

  it('GUARD (what the log still holds from before the marker was not lost): an outcome recorded before the backup, and only answered "already held" in a request the restore lost', () => {
    const { w } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    w.outcome(d, 'replied', 'thread', ['reply']);
    const b = backup(w);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(d, 'replied', 'thread', at(w.s.t))], acks: [{ ack: 'known', status: 'replayed' }] }));
    restore(w, b);
    meet(w);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(restored(r)).toMatchObject({ receiptsLost: 1, lost: { outcome: 0 }, back: 0, notBack: { outcome: 0 } });
    expect(dm(r)).toMatchObject({ matches: 1, misses: 0 });
  });

  it('GUARD (only what the ledger said it held is "lost"): a ruling the ledger never named in a request the restore lost stays in step 7i, waiting and then not taken', () => {
    const { w, b } = kept();
    const d = w.pick(true);
    w.item(d, 'dm');
    w.request('/v1/rulings', () => ({ entries: [rulingEntry(d, DM_REPLY)], acks: [{ ack: 'none' }] }));
    restore(w, b);
    meet(w);
    resendItem(w, d);
    const soon = verify(w.events(), [w.file()]);
    expect(restored(soon)).toMatchObject({ lost: { item: 1, ruling: 0 }, back: 1 });
    expect(sent(soon)).toMatchObject({ waiting: 1, notTaken: 0 });
    expect(partials(soon)).toEqual({ SENT_WAITING: 1, LOG_RESTORED: 1 });
    // What the person can cure is said first.
    expect(lines7(soon)[0]).toMatch(/^WHAT YOU CAN DO: SENT_WAITING/);
    expect(lines7(soon)[1]).toMatch(/^LOG_RESTORED/);
    w.s.tick(2 * DAY);
    w.hello();
    turned(w);
    const later = verify(w.events(), [w.file()]);
    expect(sent(later)).toMatchObject({ waiting: 0, notTaken: 1, priced: { misses: 1 } });
    expect(restored(later).priced.misses).toBe(0);
  });
});

// ── What a dishonest ledger does with a marker ───────────────────────────────────────────────

describe('a restore only loses, and only once the edge has met it', () => {
  it('GUARD (decision 2): a marker where receipts are missing and the edge not answered since: FAIL RECEIPT_AFTER_HEAD [restore-not-yet-met], the remedy first, exit 1 with --allow-partial too; after one sweep it is a restore', () => {
    const { w, b } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    restore(w, b);
    const r = verify(w.events(), [w.file()]);
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_AFTER_HEAD' });
    expect(failed(r)).toEqual(['RECEIPT_AFTER_HEAD [restore-not-yet-met]', 'RECEIPT_AFTER_HEAD [restore-not-yet-met]']);
    expect(lines7(r)[0]).toMatch(/^RECEIPT_AFTER_HEAD at row \d+ of the receipts file, seq \d+ \[restore-not-yet-met\]: this log says it was put back from a backup \(a restore marker\), your edge holds receipts that are not in it, and nothing in this log shows the ledger has answered your edge since the marker was written\./);
    expect(lines7(r)[0]).toContain('FIRST TRY THIS: run one sweep on the computer that runs your edge (it then learns what the ledger lost and sends it again), then export the receipts file FIRST (bantuo-edge receipts export --out receipts.json), then export the log, and run this again. It then reads as a restore (LOG_RESTORED), with what was lost counted');
    expect({ exit: exitCode(r, false), allowed: exitCode(r, true) }).toEqual({ exit: 1, allowed: 1 });
    // What those requests carried is in neither count yet: nothing is charged on a log that fails.
    expect(sent(r)).toMatchObject({ afterLogEnd: 2, waiting: 0, notTaken: 0 });
    expect(restored(r)).toMatchObject({ receiptsLost: 0, notYetMet: 2 });
    // The line beside the failure does not say "nothing is missing" (the fix round): it says not counted yet.
    const also = lines7(r).find((l) => l.startsWith('ALSO NOT VOUCHED FOR: LOG_RESTORED'))!;
    expect(also).toContain('2 receipts your edge holds are missing where a restore marker stands, and the ledger has not answered your edge since the marker: what those requests carried is NOT COUNTED YET');
    expect(also).not.toContain('No receipt your edge holds is missing');
    expect(also).not.toContain('nothing your edge sent was lost');
    // The marker need not be the log's last event: what others wrote after it is not the edge meeting the restore.
    const other = new Witnessed(w.s, { seat: SEAT_B, base: 500 });
    other.createSeat(SEAT_B);
    other.hello();
    expect(failed(verify(w.events(), [w.file()]))).toContain('RECEIPT_AFTER_HEAD [restore-not-yet-met]');
    // One sweep: the edge is answered, and it is a restore, counted.
    meet(w);
    turned(w);
    const after = verify(w.events(), [w.file()]);
    expect(failed(after)).toEqual([]);
    expect(partials(after)).toMatchObject({ LOG_RESTORED: 1 });
    expect(restored(after)).toMatchObject({ receiptsLost: 2, priced: { misses: 1 } });
  });

  it('GUARD (each record meets it itself): two installs, both lost receipts, one has swept since: the other\'s file still fails, by name', () => {
    const s = new Story().warm().open(SEED_1);
    const a = new Witnessed(s);
    const z = new Witnessed(s, { seat: SEAT_B, base: 500 });
    z.createSeat(SEAT_B);
    a.hello();
    z.hello();
    const b = backup(a);
    a.rule(a.pick(false), DM_SKIP);
    z.rule(z.pick(false), DM_SKIP);
    restore(a, b);
    meet(a);
    const r = verify(a.events(), [a.file(), z.file()]);
    expect(c7(r).status).toBe('fail');
    expect(new Set(failed(r))).toEqual(new Set(['RECEIPT_AFTER_HEAD [restore-not-yet-met]']));
    expect(c7(r).witness!.failures!.every((f) => f.file === 2)).toBe(true);
    meet(z);
    expect(failed(verify(a.events(), [a.file(), z.file()]))).toEqual([]);
  });

  it('GUARD (rule a): the lost requests written again before the marker, under other post ids: FAIL RECEIPT_NOT_IN_LOG [written-again-before-the-marker], said once', () => {
    const { w, b } = kept();
    w.rule(w.pick(true), DM_REPLY);
    const forger = new Witnessed(w.s, { seat: SEAT, base: 700 });
    restore(w, b, { rewrite: () => { forger.rule(forger.pick(false), DM_REPLY); } });
    meet(w);
    const r = verify(w.events(), [w.file()]);
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'RECEIPT_NOT_IN_LOG' });
    // Two seat events and two receipts, each failed by the restore's own rule and by nothing else.
    expect(failed(r)).toEqual(new Array(4).fill('RECEIPT_NOT_IN_LOG [written-again-before-the-marker]'));
    expect(lines7(r)[0]).toContain('A backup only loses what came after it: it cannot hold a request your edge never made. So that stretch was not lost: it was written again. FIRST CHECK THIS: is the same sign-in used by another install of the edge, or by a copy of this data folder?');
    expect(exitCode(r, true)).toBe(1);
  });

  it('GUARD (rule a, and a gap the record itself declares): what the seat wrote and the record forgot (its data folder was put back) is held back as WITNESS_GAP, as everywhere; without the person\'s word it fails', () => {
    const build = (declared: boolean) => {
      const { w } = kept();
      // The edge sent this, and its record no longer has the rows (the data folder was put back from an older copy).
      const forgotten = new Witnessed(w.s, { seat: SEAT, base: 700 });
      forgotten.rule(forgotten.pick(false), DM_SKIP);
      const b = backup(w);
      w.rule(w.pick(false), DM_SKIP);
      restore(w, b);
      if (declared) w.rows.push({ kind: 'gap', at: at(w.s.t), lastReceipt: w.newest, answer: null });
      meet(w);
      return verify(w.events(), [w.file()]);
    };
    const said = build(true);
    expect(failed(said)).toEqual([]);
    expect(Object.keys(partials(said)).sort()).toEqual(['LOG_RESTORED', 'WITNESS_GAP']);
    expect(new Set(failed(build(false)))).toEqual(new Set(['RECEIPT_NOT_IN_LOG [written-again-before-the-marker]']));
  });

  it('GUARD (rule b): no receipt of the record survives before the marker, and the seat writes after it before the edge\'s own first request: FAIL [written-again-after-the-marker]', () => {
    const s = new Story().warm().open(SEED_1);
    const w = new Witnessed(s);
    const b = backup(w);
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    restore(w, b);
    const forger = new Witnessed(s, { seat: SEAT, base: 700 });
    forger.hello();
    // (The edge's own hello is then not its seat's first receipt after the marker, and an honest answer does not say it is.)
    w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true } });
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual(['RECEIPT_NOT_IN_LOG [written-again-after-the-marker]']);
    expect(lines7(r)[0]).toContain('between the marker and the first receipt your edge was given after it, the log holds something written in your edge\'s seat\'s name that your edge has no record of sending');
  });

  it('GUARD (rule c): a receipt with no place of its own (`order: null`) is not excused by a marker at the end: every placed receipt that answered a later request stands before that marker', () => {
    const LOST = h('a receipt the log never held');
    const build = (marker: 'at-the-loss' | 'end') => {
      const w = new Witnessed(new Story().warm().open(SEED_1));
      w.hello();
      if (marker === 'at-the-loss') w.s.push(RESTORED(w.s.tick()));
      w.hello(marker === 'at-the-loss' ? { answer: { restoredSince: true } } : {});
      w.hello();
      if (marker === 'end') { w.s.push(RESTORED(w.s.tick())); w.hello({ answer: { restoredSince: true } }); }
      const rows = draftsOf(w.file()) as PostDraft[];
      // A request sent again, answered second: its receipt has no place, only "after the first hello's".
      const again: PostDraft = { ...structuredClone(rows[0]!), post: 'e0000000-0000-4000-8000-000000000099', sentAfter: rows[0]!.answer!.receipt, answer: { ...rows[0]!.answer!, receipt: LOST, order: null, resent: true, lastSentAt: rows[0]!.sentAt } };
      rows.splice(1, 0, again);
      rows.forEach((x, i) => { x.answer!.n = i + 1; });
      return verify(w.events(), [receiptsFile(rows as Draft[])]);
    };
    const honest = build('at-the-loss');
    expect(failed(honest)).toEqual([]);
    expect(partials(honest)).toEqual({ LOG_RESTORED: 1 });
    const end = build('end');
    expect(c7(end).status).toBe('fail');
    expect(failed(end)).toEqual(['RECEIPT_NOT_IN_LOG [not-at-the-restore]']);
  });

  it('GUARD (a restore to drop a drawn miss): the ledger cuts the stretch, marks it, and never takes the ruling again: it is priced, not dropped', () => {
    // What the log would have said: the ruling drawn, its outcome a difference.
    const { w, b } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    w.outcome(d, 'no-reply', 'thread', ['skip', 'archive']);
    restore(w, b);
    meet(w);
    // The edge sends all three again; the ledger names none of them.
    w.request('/v1/items', (after) => ({ entries: [witnessItemEntry(sentOf(w.itemPayload(d, 'dm', null)), nonceOf(d), null)], acks: [{ ack: 'none' }] }));
    w.request('/v1/rulings', () => ({ entries: [rulingEntry(d, DM_REPLY)], acks: [{ ack: 'none' }] }));
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(d, 'no-reply', 'thread', at(w.s.t))], acks: [{ ack: 'none' }] }));
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(restored(r)).toMatchObject({ lost: { item: 1, ruling: 1, outcome: 1 }, back: 0, priced: { misses: 1, outcomesNoCheck: 1 } });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, restoreMisses: 1 });
    expect(rateCounts(dm(r))).toMatchObject({ matches: 0, misses: 1, drawn: 1 });
    expect(exitCode(r, false)).toBe(3);
  });
});

// ── Two restores, and the rules of 5a and 5b ─────────────────────────────────────────────────

describe('two restores; and --all-installs, a retired install, a stated lost journal, another install', () => {
  it('GUARD (two restores): each lost stretch is excused at its own marker; a ruling lost twice is charged once', () => {
    // The second backup is taken after the first restore was put right.
    const one = kept();
    const d = one.w.pick(true);
    one.w.rule(d, DM_REPLY);
    restore(one.w, one.b);
    meet(one.w);
    putBack(one.w, d, DM_REPLY);
    const b2 = backup(one.w);
    const x = one.w.pick(true);
    one.w.rule(x, DM_REPLY);
    restore(one.w, b2, { n: 2 });
    meet(one.w);
    putBack(one.w, x, DM_REPLY);
    turned(one.w);
    const r = verify(one.w.events(), [one.w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 2 });
    expect(restored(r)).toMatchObject({ markers: 2, receiptsLost: 4, lost: { item: 2, ruling: 2 }, back: 4, priced: { misses: 2, countedOnce: 2 } });
    expect(dm(r)).toMatchObject({ witnessMisses: 2, lostToTiming: 0 });

    // The second restore goes back to the FIRST backup: what the edge had put back is lost again. One ruling, one charge.
    const two = kept();
    const e = two.w.pick(true);
    two.w.rule(e, DM_REPLY);
    restore(two.w, two.b);
    meet(two.w);
    putBack(two.w, e, DM_REPLY);
    restore(two.w, two.b);
    meet(two.w);
    putBack(two.w, e, DM_REPLY);
    turned(two.w);
    const again = verify(two.w.events(), [two.w.file()]);
    expect(failed(again)).toEqual([]);
    expect(restored(again)).toMatchObject({ markers: 1, receiptsLost: 5, lost: { item: 1, ruling: 1 }, back: 2, priced: { misses: 1, countedOnce: 1 } });
    expect(dm(again)).toMatchObject({ witnessMisses: 1, lostToTiming: 0 });
  });

  it('--all-installs over an honest restore: still PARTIAL LOG_RESTORED, nothing fails', () => {
    const { w, b } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    restore(w, b);
    meet(w);
    putBack(w, d, DM_REPLY);
    turned(w);
    const r = verify(w.events(), [w.file()], true);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(c7(r).witness!.allInstalls).toMatchObject({ applied: true });
  });

  it('a retired install whose newest receipts the restore lost can never meet it: FAIL, and the line says what to do about a retired install', () => {
    const { w, b } = kept();
    w.rule(w.pick(false), DM_SKIP);
    const newest = w.newest;
    restore(w, b);
    const rows: Draft[] = [...draftsOf(w.file()), { kind: 'retired', at: at(w.s.t), lastReceipt: newest, answer: null }];
    const r = verify(w.events(), [receiptsFile(rows)]);
    expect(failed(r)).toContain('RECEIPT_AFTER_HEAD [restore-not-yet-met]');
    expect(lines7(r)[0]).toContain('If the install this file is from is retired and can never sweep again, run this again without that file (and without --all-installs)');
  });

  it('a record that STATES its journal was lost (its first row), then an honest restore: PARTIAL, nothing fails', () => {
    const { w, b } = kept();
    const d = w.pick(true);
    w.rule(d, DM_REPLY);
    restore(w, b);
    meet(w);
    putBack(w, d, DM_REPLY);
    turned(w);
    const rows: Draft[] = [{ kind: 'gap', at: at(0), lastReceipt: null, journalLost: true, answer: null }, ...draftsOf(w.file())];
    const r = verify(w.events(), [receiptsFile(rows)], true);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toEqual({ LOG_RESTORED: 1 });
    expect(restored(r).priced).toMatchObject({ misses: 1, countedOnce: 1 });
  });

  it('GUARD (another install whose file is not given): what its seat wrote before and after the marker is not this record\'s, so the restore\'s rule fails nothing; it is not witnessed, as before', () => {
    const s = new Story().warm().open(SEED_1);
    const w = new Witnessed(s);
    const other = new Witnessed(s, { seat: SEAT_B, base: 500 });
    other.createSeat(SEAT_B);
    w.hello();
    w.rule(w.pick(false), DM_SKIP);
    const b = backup(w);
    w.rule(w.pick(false), DM_SKIP);
    restore(w, b, { rewrite: () => { other.hello(); other.rule(other.pick(false), DM_SKIP); } });
    other.hello({ answer: { restoredSince: true } });
    meet(w);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(Object.keys(partials(r)).sort()).toEqual(['LOG_RESTORED', 'SEAT_NOT_WITNESSED']);
    // With the person's word that the files are every install, that seat fails, as it did before this piece.
    expect(new Set(failed(verify(w.events(), [w.file()], true)))).toEqual(new Set(['SEAT_NOT_IN_ANY_FILE [item]', 'SEAT_NOT_IN_ANY_FILE [ruling]']));
  });
});

// ── The words ────────────────────────────────────────────────────────────────────────────────

describe('codes and wording', () => {
  it('LOG_RESTORED is the final code, said for good; the interim code is gone; each failure with a sentence of its own names a code that exists and says what to do first', () => {
    expect(WITNESS_PARTIAL_CODES).toContain('LOG_RESTORED');
    expect(WITNESS_PARTIAL_CODES as readonly string[]).not.toContain('RESTORE_NOT_CHECKED');
    expect(WITNESS_CURABLE).not.toContain('LOG_RESTORED');
    expect(WITNESS_PARTIAL_MEANING.LOG_RESTORED).toContain('A log with a restore marker is never a full pass');
    for (const [key, text] of Object.entries(WITNESS_FAIL_WHY_MEANING)) {
      const m = /^([A-Z_]+) \[([a-z-]+)\]$/.exec(key)!;
      expect(WITNESS_FAIL_CODES as readonly string[], key).toContain(m[1]);
      expect(text, key).toMatch(/FIRST (TRY|CHECK) THIS: /);
      expect(text, key).not.toMatch(/\bnext version\b/);
    }
  });
});
