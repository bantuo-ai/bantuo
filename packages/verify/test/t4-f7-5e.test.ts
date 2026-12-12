import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { drawU, idem, isDrawn, manifestHash, rateCounts, rulingId, witnessHoldDigest, witnessItemEntry, witnessOutcomeDigest, witnessRulingDigest, type ChainedEvent, type EventRecord, type Hex256, type PackManifest, type ReceiptsEntry, type ReceiptsFile } from '@bantuo/core';
import { ANSWERS_SENTENCE } from '../src/answers.ts';
import { exitCode, formatReport, VERIFIER_VERSION, verifyText, type Report } from '../src/report.ts';
import { SENT_WAITING_RETIRED, TAIL_CURE, TAIL_RETIRED, WITNESS_CURABLE, WITNESS_LIMITS, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_COUNTS, WITNESS_PARTIAL_MEANING, WITNESS_TIMES_COMPARED } from '../src/witness.ts';
import { FINDING_CODES } from '../src/walk.ts';
import { at, cardOf, contentOf, DAY, DM_REPLY, DM_SKIP, export3, itemKeyOf, itemOf, MANIFEST, MANIFEST_HASH, PERSON, ridOf, SEAT, SEED_1, SEED_2, Story, TH } from './p5-fixture.ts';
import { draftsOf, forgedLater, nonceOf, receiptsFile, SEAT_B, sentOf, wCardOf, wItemOf, Witnessed, wRidOf, type Draft } from './f7-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The edge as witness, piece 5e, the last part of piece 5 (verifier 0.14.0):
 *   - THE TAIL (what stands after the newest receipt the receipts files hold) is in no count:
 *     the counts are read at that receipt, at its own time (`TAIL_NOT_COUNTED`, curable);
 *     `RECORD_ENDS_EARLY` for what stands after one file's newest receipt and before another's;
 *   - THE ANSWERS SUMMARY: the person's own answers as the log records them, week by week;
 *   - THE WALK'S RULE ON VOIDS (check 8, for every log): a void stands directly after the change
 *     of its item, and a change leaves no ruling standing;
 *   - carried from the reviews of 5d: a match selected into the sample behind a held answer; a
 *     changed item held across a week's turn; an outcome recorded by a seat no file knows; the
 *     count line under a needless gap; the stale "not checked in this version" line.
 * Every log and file is built with core's own functions (`f7-fixture.ts`, `p5-fixture.ts`);
 * every id, hash and time is made up. Every test marked GUARD was run with its guard taken out
 * on purpose and seen to fail (the table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
type Opts = { allInstalls?: boolean; exportedAt?: string; now?: string };
const verify = (events: ChainedEvent[], files: readonly ReceiptsFile[], o: Opts = {}): Report =>
  verifyText(JSON.stringify(export3(events, o.exportedAt !== undefined ? { exportedAt: o.exportedAt } : {})),
    neverGotReceipt({ ...(files.length > 0 ? { receiptsTexts: files.map((f) => JSON.stringify(f)) } : {}), ...(o.allInstalls ? { allInstalls: true } : {}), ...(o.now !== undefined ? { now: o.now } : {}) }));
const check = (r: Report, id: number) => r.checks.find((c) => c.id === id)!;
const c7 = (r: Report) => check(r, 7);
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const lines7 = (r: Report) => (c7(r).detail ?? '').split('\n');
const sent = (r: Report) => c7(r).witness!.sent!;
const dm = (r: Report) => r.measures!.kinds.find((k) => k.kind === 'dm' && k.tupleHash === TH)!.silent;
const noFail = (r: Report) => { expect(failed(r)).toEqual([]); expect(r.checks.filter((x) => x.status === 'fail').map((x) => [x.id, x.code])).toEqual([]); };
const answerLines = (r: Report) => formatReport(r).split('\n').filter((l) => l.startsWith('answers  '));

const person = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;
const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const rulingEntry = (n: number, decisionType: string, observation = 1, content: string = contentOf(n)): ReceiptsEntry => {
  const rid = rulingId(wItemOf(n), observation, content as Hex256, TH);
  return {
    type: 'ruling', digest: witnessRulingDigest({ rulingId: rid, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9, edgeChecks: [], hasDraft: false }),
    itemId: wItemOf(n), observation, rulingId: rid, contentHash: content, tupleHash: TH as string, decisionType, answer: 'settle', edgeChecks: [],
  };
};
const outcomeEntry = (n: number, outcome: string, basis: string, observedAt: string): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: wRidOf(n), outcome, basis, observedAt } as never), itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, observedAt,
});
const itemEntry = (w: Witnessed, n: number) => witnessItemEntry(sentOf(w.itemPayload(n, 'dm', w.newest)), nonceOf(n), w.newest);

/** Minutes from the story's start (Monday 09:00 UTC) to the next Monday 00:00 UTC: when the story's week 2 may turn. */
const MON = 7 * DAY - 9 * 60;
/** A witnessed week in epoch 2 (vouched for): a hello, and one `dm` ruled (shown on a card), so the record holds a ruling of the kind and its tuple. */
function week() {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  const shown = w.pick(false);
  w.rule(shown, DM_SKIP);
  return Object.assign(w, { shown });
}
const turned = (w: Witnessed) => { w.s.turn(); w.hello(); };
const later = (w: Witnessed, minutes: number) => { w.s.tick(minutes); w.hello(); };
const turnHere = (w: Witnessed) => { w.s.close().open(w.s.next, w.s.rate); };
function pickBoth(first: boolean, second: boolean, from: number, rid: (n: number) => string = wRidOf): number {
  for (let n = from; ; n++) if (isDrawn(drawU(SEED_1, rid(n)), 200) === first && isDrawn(drawU(SEED_2, rid(n)), 200) === second) return n;
}
/** A silent check on item n that DIFFERS (a `skip` ruling, then a reply), with its one-tap card open: it waits for the person's answer. */
function differs(w: Witnessed, n: number) {
  expect(w.rule(n, DM_SKIP).silent).toBe(true);
  w.outcome(n, 'replied', 'thread', ['reply']);
  w.card(n, 'dm', { ask: 'deliberate' }, 2);
}
const declined = (w: Witnessed, n: number): EventRecord => w.s.push({ ...person, type: 'card.declined', at: w.s.tick(), idempotency_key: idem.cardDeclined(wCardOf(n)), payload: { cardId: wCardOf(n), itemId: wItemOf(n) } });

// ── The tail ─────────────────────────────────────────────────────────────────────────────────

describe('the tail: what stands after the newest receipt the files hold is in no count', () => {
  /** A differing check waits for its answer; the week turns and the edge sweeps (the file is exported); THEN the person answers "rule wrong". */
  function answeredLate() {
    const w = week();
    const n = w.pick(true);
    differs(w, n);
    turned(w);
    const stale = w.file();
    w.reread(n, 'rule-wrong', 2);
    return { w, n, stale };
  }

  it('GUARD (the everyday tail, and its cure): an answer given after the edge\'s last receipt is in no count (`TAIL_NOT_COUNTED`, curable, exit 3); a fresh receipts export (its hello) and it is counted, and check 7 passes', () => {
    const { w, stale } = answeredLate();
    const r = verify(w.events(), [stale]);
    noFail(r);
    expect(partials(r)).toEqual({ TAIL_NOT_COUNTED: 1 });
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'TAIL_NOT_COUNTED', witness: { tail: { events: 1, moving: 1, yours: 1, seat: 0, turns: 0, ledgers: 0 } } });
    expect(c7(r).witness!.tail!.retiredOnly).toBeUndefined();
    // Read at the receipt: the check still waits for its answer. It is NOT the miss the tail says it is.
    expect(dm(r)).toMatchObject({ misses: 0, awaitingAnswer: 1 });
    expect(r.measures).toMatchObject({ now: c7(r).witness!.tail!.at.replace('.000Z', 'Z'), readAt: { seq: c7(r).witness!.tail!.seq, eventsAfter: 1 } });
    expect(exitCode(r, false)).toBe(3);
    // The line: what the tail holds by who wrote it, that none of it is counted, and the cure, first.
    expect(lines7(r)[0]).toMatch(/^WHAT YOU CAN DO: TAIL_NOT_COUNTED at seq \d+ \(1 event\): after the newest receipt your edge holds \(seq \d+, which this log dates 2026-\d\d-\d\dT[\d:]+Z\) this log holds 1 event that can move a count: 1 of your own \(answers to cards and quick checks\)\. /);
    expect(lines7(r)[0]).toContain('NONE OF THEM IS IN THE COUNTS BELOW');
    expect(lines7(r)[0]!.endsWith(`What to do: ${TAIL_CURE}`)).toBe(true);
    expect(formatReport(r)).toMatch(/\ncounts as of 2026-[^\n]*, the time of the newest receipt your edge holds \(seq \d+\): the 1 event that stands in this log after it is in no count below\n/);
    // With no file the log's own counts stand, as they always did (the ledger's word): the miss is there.
    expect(dm(verify(w.events(), []))).toMatchObject({ misses: 1, awaitingAnswer: 0 });
    // The cure: the edge says hello (what `receipts export` now does first), and the same log passes with the answer counted.
    w.hello();
    const cured = verify(w.events(), [w.file()]);
    noFail(cured);
    expect(c7(cured).status).toBe('pass');
    expect(c7(cured).witness!.tail).toMatchObject({ events: 0, moving: 0 });
    expect(dm(cured)).toMatchObject({ misses: 1, awaitingAnswer: 0 });
    expect(formatReport(cured)).toMatch(/\ncounts as of [^\n]*, the time of the newest receipt your edge holds \(seq \d+\): nothing stands in this log after it\n/);
  });

  it('GUARD (the forgery of the design\'s table: "rule wrong" answers cut from the tail): cut, the log reads exactly as it does uncut (the tail was in no count); once a receipt stands after them, cutting them FAILS', () => {
    const { w, stale } = answeredLate();
    const uncut = verify(w.events(), [stale]);
    const cutLog = forgedLater(PERSON, w.events(), (recs) => recs.filter((x) => x.type !== 'check.reread'));
    const cut = verify(cutLog, [stale]);
    // Nothing is gained by the cut: the same counts, with the file. (And nothing reads better with the file than without it:
    // without it the cut log shows the same waiting check.)
    expect(dm(cut)).toEqual(dm(uncut));
    expect(dm(verify(cutLog, []))).toMatchObject({ misses: 0, awaitingAnswer: 1 });
    // After the next hello the answer stands before a receipt the edge holds: cutting it is a failure.
    w.hello();
    const bound = verify(forgedLater(PERSON, w.events(), (recs) => recs.filter((x) => x.type !== 'check.reread')), [w.file()]);
    expect(c7(bound).status).toBe('fail');
    expect(failed(bound).every((f) => f.startsWith('RECEIPT_'))).toBe(true);
    expect(failed(bound).length).toBeGreaterThan(0);
  });

  it('GUARD (an empty tail is silent): events that can move no count (a receipt of another request, a seat created) after the newest receipt raise nothing', () => {
    const w = week();
    turned(w);
    const file = w.file();
    w.createSeat(SEAT_B);
    const r = verify(w.events(), [file]);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { tail: { events: 1, moving: 0 } } });
    expect(exitCode(r, false)).toBe(0);
  });

  it('GUARD (read at the receipt\'s own time): time that passes after the newest receipt ages nothing: a check still open then is open, whatever the export\'s own time or --now says', () => {
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    // Four weeks on (a sweep each Monday): the check is 28 days old at the edge's last receipt, and 31 when the export says it was made.
    for (let i = 0; i < 4; i++) turned(w);
    const exportedAt = at(w.s.t + 3 * DAY);
    // The log's own reading at the export's time (the ledger states that time): the check is past its 30 days.
    expect(dm(verify(w.events(), [], { exportedAt }))).toMatchObject({ open: 0, notObserved: 1 });
    const r = verify(w.events(), [w.file()], { exportedAt });
    noFail(r);
    expect(c7(r).status).toBe('pass');
    expect(dm(r)).toMatchObject({ open: 1, notObserved: 0 });
    expect(r.measures!.now).toBe(w.events().at(-1)!.at);
    // A --now later than that is set aside, and said.
    const now = verify(w.events(), [w.file()], { exportedAt, now: exportedAt });
    expect(dm(now)).toMatchObject({ open: 1, notObserved: 0 });
    expect(now.measures!.readAt).toMatchObject({ nowSetAside: true });
    expect(formatReport(now)).toContain('(--now is not used with a receipts file: no receipt of yours binds anything later than that)');
    expect(r.measures!.readAt!.nowSetAside).toBeUndefined();
  });

  it('GUARD (nothing in the tail decides a charge): a week that closes in the tail reveals its seed there; a ruling not taken that this seed draws is NOT charged yet, and is charged once a receipt stands after the close', () => {
    const w = week();
    const n = pickBoth(true, false, 300_000);
    w.s.tick(60);
    w.item(n, 'dm');
    w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    later(w, DAY + 5);
    const stale = w.file();
    w.s.turn();
    const r = verify(w.events(), [stale]);
    noFail(r);
    expect(partials(r)).toEqual({ TAIL_NOT_COUNTED: 2, SENT_NOT_TAKEN: 1 });
    expect(c7(r).witness!.tail).toMatchObject({ moving: 2, turns: 2 });
    expect(sent(r).priced).toMatchObject({ misses: 0, notYet: 1 });
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
    w.hello();
    const bound = verify(w.events(), [w.file()]);
    expect(sent(bound).priced).toMatchObject({ misses: 1, notYet: 0 });
    expect(dm(bound)).toMatchObject({ witnessMisses: 1 });
  });

  it('GUARD (nothing in the tail decides a charge, the restore): a ruling a restore lost, whose week closes only in the tail: its seed is not read from there, so it is not charged yet; with a receipt after the close it is', () => {
    const RESTORED = { ...plane, actor_id: 'plane:restore', type: 'log.restored', idempotency_key: idem.logRestored(1), payload: { n: 1 } } as const;
    const w = week();
    later(w, 5);
    // The backup is taken here. Lost after it: a ruling this week's seed draws.
    const len = w.s.recs.length;
    const n = w.pick(true);
    w.rule(n, DM_REPLY);
    w.s.recs.length = len;
    (w as unknown as { types: Set<string> }).types.clear();
    w.s.push({ ...RESTORED, at: w.s.tick() });
    w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true, restoredSince: true } });
    const stale = w.file();
    w.s.turn();
    const r = verify(w.events(), [stale]);
    expect(failed(r)).toEqual([]);
    expect(c7(r).witness!.restore!.priced).toMatchObject({ misses: 0, notYet: 1 });
    expect(JSON.stringify(r.measures)).not.toContain('restoreMisses');
    w.hello();
    const bound = verify(w.events(), [w.file()]);
    expect(failed(bound)).toEqual([]);
    expect(c7(bound).witness!.restore!.priced).toMatchObject({ misses: 1, notYet: 0 });
    expect(dm(bound)).toMatchObject({ restoreMisses: 1 });
  });

  it('GUARD (recorded only in the tail is not recorded yet): a ruling the ledger did not take for more than a day, and then wrote into the tail under the old request\'s id, is still NOT TAKEN and still charged; once a receipt stands after it, it is what the log then makes of it', () => {
    const w = week();
    const n = pickBoth(true, false, 310_000);
    w.s.tick(60);
    w.item(n, 'dm');
    const ghost = w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    later(w, DAY + 5);
    turned(w);
    const charged = verify(w.events(), [w.file()]);
    expect(sent(charged)).toMatchObject({ notTaken: 1, priced: { misses: 1 } });
    // The ledger now writes that ruling, and a receipt for the request's own id, after the newest receipt the edge holds.
    const t = w.s.tick();
    const payload = { rulingId: wRidOf(n), itemId: wItemOf(n), observation: 1, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(n), tupleHash: TH, edgeChecks: [] as string[], hasDraft: false, seatId: SEAT };
    w.s.push({ ...plane, actor_id: 'plane:rulings', type: 'type.created', at: t, idempotency_key: `type:${DM_REPLY}`, payload: { decisionType: DM_REPLY, state: 'shadow' } });
    w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(wItemOf(n) as never, 1, contentOf(n), TH), payload, content_hash: h('ruling cipher late') });
    w.s.push({ ...plane, actor_id: 'plane:verdicts', type: 'verdict.issued', at: t, idempotency_key: idem.verdict(wRidOf(n) as never), payload: { rulingId: wRidOf(n), verdict: 'card', reason: 'shadow', showsRuling: true } });
    w.s.push({ ...plane, actor_id: 'plane:receipts', type: 'receipt.issued', at: t, idempotency_key: idem.receiptIssued(SEAT, ghost.post), payload: { seatId: SEAT, post: ghost.post, nonce: h('ledger nonce late') } });
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toMatchObject({ TAIL_NOT_COUNTED: expect.any(Number), SENT_NOT_TAKEN: 1 });
    expect(sent(r)).toMatchObject({ notTaken: 1, onlyInTail: 1, priced: { misses: 1 } });
    expect(dm(r)).toMatchObject({ witnessMisses: 1 });
    expect(lines7(r).some((l) => l.includes('1 of them stands in this log only AFTER the newest receipt your edge holds: no receipt binds it yet, so it is read as not held'))).toBe(true);
  });

  it('GUARD (back only in the tail is not back yet): after a restore, a lost outcome that differs and stands again only after the newest receipt the edge holds is still counted as not back', () => {
    const RESTORED = { ...plane, actor_id: 'plane:restore', type: 'log.restored', idempotency_key: idem.logRestored(1), payload: { n: 1 } } as const;
    const w = week();
    const n = w.pick(true);
    expect(w.rule(n, DM_SKIP).silent).toBe(true);
    later(w, 5);
    const len = w.s.recs.length;
    w.outcome(n, 'replied', 'thread', ['reply']);
    w.s.recs.length = len;
    w.s.push({ ...RESTORED, at: w.s.tick() });
    w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true, restoredSince: true } });
    // Sent again; the request lands and the edge sees no answer: the outcome stands in the tail.
    w.outcome(n, 'replied', 'thread', ['reply'], {}, { lost: true });
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(c7(r).witness!.restore).toMatchObject({ lost: { outcome: 1 }, back: 0, notBack: { outcome: 1 }, priced: { withheldDifferences: 1 } });
    w.hello();
    const bound = verify(w.events(), [w.file()]);
    expect(c7(bound).witness!.restore).toMatchObject({ lost: { outcome: 1 }, back: 1, priced: { withheldDifferences: 0 } });
  });

  describe('what a ledger writes into the tail takes no charge away', () => {
    const seat = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT } as const;
    const receiptFor = (w: Witnessed, post: string) => w.s.push({ ...plane, actor_id: 'plane:receipts', type: 'receipt.issued', at: at(w.s.t), idempotency_key: idem.receiptIssued(SEAT, post), payload: { seatId: SEAT, post, nonce: h(`late nonce ${post}`) } });
    const holdEntry = (n: number): ReceiptsEntry => ({ type: 'hold', digest: witnessHoldDigest({ itemId: wItemOf(n), reason: 'trigger' }), itemId: wItemOf(n), reason: 'trigger' });
    const holdRaised = (w: Witnessed, n: number) => w.s.push({ ...seat, type: 'hold.raised', at: w.s.tick(), idempotency_key: idem.hold(wItemOf(n) as never, 1), content_hash: h(`hold cipher ${n}`),
      payload: { holdId: `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`, itemId: wItemOf(n), reason: 'trigger', raisedBy: SEAT } });
    /** A ruling the week's seed draws, sent and not taken while the ledger went on answering for a day; the week closes; the edge sweeps. One miss. */
    function notTaken(from: number) {
      const w = week();
      const n = pickBoth(true, false, from);
      w.s.tick(60);
      w.item(n, 'dm');
      w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      later(w, DAY + 5);
      turned(w);
      expect(sent(verify(w.events(), [w.file()])).priced).toMatchObject({ misses: 1 });
      return { w, n };
    }

    it('GUARD (a hold written in the tail): a hold on the item, in the seat\'s name, written after the newest receipt does not make the ruling "held, never drawn": still one miss', () => {
      const { w, n } = notTaken(320_000);
      holdRaised(w, n);
      const r = verify(w.events(), [w.file()]);
      noFail(r);
      expect(sent(r).priced).toMatchObject({ misses: 1, notDrawn: 0 });
      expect(dm(r)).toMatchObject({ witnessMisses: 1 });
    });

    it('GUARD (another manifest written in the tail): an observation of the item written after the newest receipt, under a manifest whose kind cannot be scored, does not make the ruling "could never be drawn": still one miss', () => {
      const { w, n } = notTaken(330_000);
      const NOSCORE: PackManifest = { ...MANIFEST, version: '9.9.5', kinds: MANIFEST.kinds.map((k) => (k.kind === 'dm' ? { ...k, outcomes: k.outcomes!.map((x) => ({ ...x, bases: ['list'] })) } : k)) };
      const t = w.s.tick();
      const payload: Record<string, unknown> = { ...w.itemPayload(n, 'dm', null), contentHash: h(`grown in the tail ${n}`), receivedAt: t, manifestHash: manifestHash(NOSCORE) };
      delete payload['nonce'];
      delete payload['manifestListed'];
      w.s.push({ ...seat, type: 'item.observed', at: t, idempotency_key: idem.itemChanged(wItemOf(n) as never, 2), payload, content_hash: h(`cipher tail ${n}`) });
      const run = () => verifyText(JSON.stringify(export3(w.events(), { manifests: [MANIFEST, NOSCORE] })), { receiptsTexts: [JSON.stringify(w.file())] });
      const r = run();
      expect(r.problem).toBeUndefined();
      expect(failed(r)).toEqual([]);
      expect(sent(r).priced).toMatchObject({ misses: 1, notDrawn: 0 });
    });

    it('GUARD (the item written in the tail): an ITEM not taken, then written into the tail under the old request\'s id, is placed as it was when it was not taken: the same ruling id, the same miss', () => {
      const w = week();
      // (An item whose ruling on its FIRST observation the week's seed draws, and on a second it would not.)
      let n = 340_000;
      const second = (k: number) => rulingId(wItemOf(k), 2, contentOf(k), TH);
      for (; ; n++) if (isDrawn(drawU(SEED_1, wRidOf(n)), 200) && !isDrawn(drawU(SEED_1, second(n)), 200) && !isDrawn(drawU(SEED_2, second(n)), 200) && !isDrawn(drawU(SEED_2, wRidOf(n)), 200)) break;
      w.s.tick(60);
      const ghost = w.ghost('/v1/items', [itemEntry(w, n)]);
      later(w, DAY + 5);
      turned(w);
      expect(sent(verify(w.events(), [w.file()])).priced).toMatchObject({ misses: 1 });
      const payload = w.itemPayload(n, 'dm', ghost.sentAfter);
      w.s.push({ ...seat, type: 'item.observed', at: w.s.tick(), idempotency_key: itemKeyOf(n), payload: { ...payload, receivedAt: (ghost.entries[0] as { receivedAt: string }).receivedAt }, content_hash: h(`item cipher ${n}`) });
      receiptFor(w, ghost.post);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(sent(r)).toMatchObject({ notTaken: 1, onlyInTail: 1, priced: { misses: 1 } });
    });

    it('GUARD (a hold of the edge\'s own, recorded in the tail): a differing outcome not taken is a miss; a hold the edge had sent, written into the tail under its old request\'s id, does not make the check "left out anyway"', () => {
      const w = week();
      const n = w.pick(true);
      expect(w.rule(n, DM_REPLY).silent).toBe(true);
      w.s.tick(3 * DAY + 5);
      const ghostHold = w.ghost('/v1/holds', [holdEntry(n)]);
      w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))]);
      later(w, DAY + 5);
      turned(w);
      expect(sent(verify(w.events(), [w.file()])).priced).toMatchObject({ withheldDifferences: 1 });
      holdRaised(w, n);
      receiptFor(w, ghostHold.post);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(sent(r).priced).toMatchObject({ withheldDifferences: 1, outcomesNoCheck: 0 });
      expect(dm(r)).toMatchObject({ misses: 1, withheldMisses: 1 });
    });

    it('GUARD (a void recorded in the tail): the same, for a change of the item the edge had sent: written into the tail with its void, it does not shield the check', () => {
      const w = week();
      const n = w.pick(true);
      expect(w.rule(n, DM_REPLY).silent).toBe(true);
      w.s.tick(3 * DAY + 5);
      const grown = h(`grown ${n}`);
      const changedPayload = (after: string | null) => { const p: Record<string, unknown> = { ...w.itemPayload(n, 'dm', after), contentHash: grown }; delete p['nonce']; return p; };
      const sentPayload = changedPayload(w.newest);
      const ghostItem = w.ghost('/v1/items', [witnessItemEntry(sentOf(sentPayload), nonceOf(n), w.newest)]);
      w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))]);
      later(w, DAY + 5);
      turned(w);
      expect(sent(verify(w.events(), [w.file()])).priced).toMatchObject({ withheldDifferences: 1 });
      // The change, as the edge sent it (the same facts, so the same digest), and its void, written now.
      const t = w.s.tick();
      w.s.push({ ...seat, type: 'item.observed', at: t, idempotency_key: idem.itemChanged(wItemOf(n) as never, 2), payload: sentPayload, content_hash: h(`item cipher ${n} grown`) });
      w.s.push({ ...plane, actor_id: 'plane:items', type: 'ruling.voided', at: t, idempotency_key: idem.rulingVoided(wRidOf(n) as never), payload: { rulingId: wRidOf(n), reason: 'content-changed', replacedContentHash: grown } });
      receiptFor(w, ghostItem.post);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(sent(r).priced).toMatchObject({ withheldDifferences: 1, outcomesNoCheck: 0 });
    });

    it('GUARD (an item a restore lost, written again in the tail): the ledger had held the item and lost it, so "I do not know this item" is not a refusal it can be right about; writing the item into the tail does not make it one', () => {
      const RESTORED = { ...plane, actor_id: 'plane:restore', type: 'log.restored', idempotency_key: idem.logRestored(1), payload: { n: 1 } } as const;
      const w = week();
      later(w, 5);
      const len = w.s.recs.length;
      const n = w.pick(false);
      w.item(n, 'dm');
      w.s.recs.length = len;
      w.s.push({ ...RESTORED, at: w.s.tick() });
      w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true, restoredSince: true } });
      w.request('/v1/rulings', () => ({ entries: [rulingEntry(n, DM_SKIP)], acks: [{ ack: 'refused', code: 'UNKNOWN_ITEM' }] }));
      later(w, DAY + 5);
      expect(sent(verify(w.events(), [w.file()]))).toMatchObject({ rightlyRefused: 0 });
      w.s.push({ ...seat, type: 'item.observed', at: w.s.tick(), idempotency_key: itemKeyOf(n), payload: w.itemPayload(n, 'dm', null), content_hash: h(`item cipher ${n}`) });
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(sent(r)).toMatchObject({ rightlyRefused: 0 });
    });

    it('GUARD (a dodge is not read off the tail): a ruling held across a turn and written into the tail is not yet a `DRAW_DODGED` (it is not recorded yet: waiting); once a receipt stands after it, it is', () => {
      const w = week();
      const n = pickBoth(true, false, 350_000);
      w.s.t = MON - 60;
      w.hello();
      w.item(n, 'dm');
      w.s.tick(20);
      const ghost = w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
      w.s.t = MON;
      turnHere(w);
      w.s.tick(5);
      w.hello();
      const t = w.s.tick();
      const payload = { rulingId: wRidOf(n), itemId: wItemOf(n), observation: 1, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(n), tupleHash: TH, edgeChecks: [] as string[], hasDraft: false, seatId: SEAT };
      w.s.push({ ...plane, actor_id: 'plane:rulings', type: 'type.created', at: t, idempotency_key: `type:${DM_REPLY}`, payload: { decisionType: DM_REPLY, state: 'shadow' } });
      w.s.push({ ...seat, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(wItemOf(n) as never, 1, contentOf(n), TH), payload, content_hash: h('ruling cipher late') });
      w.s.push({ ...plane, actor_id: 'plane:verdicts', type: 'verdict.issued', at: t, idempotency_key: idem.verdict(wRidOf(n) as never), payload: { rulingId: wRidOf(n), verdict: 'card', reason: 'shadow', showsRuling: true } });
      receiptFor(w, ghost.post);
      const r = verify(w.events(), [w.file()]);
      expect(failed(r)).toEqual([]);
      expect(partials(r)).not.toHaveProperty('DRAW_DODGED');
      expect(sent(r)).toMatchObject({ waiting: 1, onlyInTail: 1, priced: { drawDodged: 0 } });
      w.hello();
      const bound = verify(w.events(), [w.file()]);
      expect(partials(bound)).toMatchObject({ DRAW_DODGED: 1 });
      expect(sent(bound).priced).toMatchObject({ drawDodged: 1 });
    });
  });

  it('GUARD (a request the edge holds no receipt for): its receipt is not the newest the edge HOLDS, so what it wrote is in the tail; the receipt the edge does hold is where the counts are read', () => {
    const w = week();
    const n = w.pick(true);
    turned(w);
    const held = w.events().at(-1)!;
    w.item(n, 'dm', { lost: true });
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(c7(r).witness!.tail).toMatchObject({ seq: held.seq, seat: 1 });
    // Both curable, by the same sweep or hello: the item is in no count, and is read as not held yet.
    expect(partials(r)).toEqual({ SENT_WAITING: 1, TAIL_NOT_COUNTED: 1 });
    expect(sent(r)).toMatchObject({ waiting: 1, onlyInTail: 1 });
    expect(c7(r).witness!.counts).toMatchObject({ landedUnanswered: 1 });
  });

  it('GUARD (every file given is a retired install\'s): the tail can never be cured from that file, and the line says so instead of telling the person to export again', () => {
    const { w, stale } = answeredLate();
    const retired = receiptsFile([...draftsOf(stale), { kind: 'retired', at: at(w.s.t), lastReceipt: w.newest, answer: null } as Draft]);
    const r = verify(w.events(), [retired]);
    noFail(r);
    expect(partials(r)).toEqual({ TAIL_NOT_COUNTED: 1 });
    expect(c7(r).witness!.tail).toMatchObject({ retiredOnly: true });
    expect(lines7(r)[0]!.endsWith(`There is nothing for you to do: ${TAIL_RETIRED}`)).toBe(true);
    expect(lines7(r)[0]).not.toContain(TAIL_CURE);
  });
});

describe('the fix round after the two reviews of piece 5e', () => {
  const edgeBehind = (rows: readonly Draft[], minutes: number) => {
    const back = (t: string) => new Date(Date.parse(t) - minutes * 60_000).toISOString().replace('.000Z', 'Z');
    for (const row of rows) {
      if (row.kind !== 'post') continue;
      row.sentAt = back(row.sentAt);
      if (row.answer !== null) row.answer = { ...row.answer, at: back(row.answer.at) };
    }
  };
  const retiredFile = (w: Witnessed) => receiptsFile([...w.rows, { kind: 'retired', at: at(w.s.t), lastReceipt: w.newest, answer: null } as Draft]);

  it('GUARD (F3, a retired install\'s file alone): its lines do not tell the person to sweep or to export again. The tail, a thing still waiting, and the answers line each say what does work: a newer install\'s file', () => {
    const w = week();
    const n = w.pick(true);
    differs(w, n);
    turned(w);
    // Sent and never answered, then the install is retired; and the person answers a card afterwards.
    w.ghost('/v1/holds', [{ type: 'hold', digest: witnessHoldDigest({ itemId: wItemOf(n), reason: 'trigger' }), itemId: wItemOf(n), reason: 'trigger' }]);
    const file = retiredFile(w);
    w.reread(n, 'rule-wrong', 2);
    const r = verify(w.events(), [file]);
    noFail(r);
    expect(partials(r)).toEqual({ SENT_WAITING: 1, TAIL_NOT_COUNTED: 1 });
    const lines = lines7(r);
    expect(lines.some((l) => l.startsWith('WHAT YOU CAN DO'))).toBe(false);
    expect(lines[0]).toBe(`SENT_WAITING (1 thing): ${SENT_WAITING_RETIRED}`);
    expect(lines[0]).not.toContain('run a sweep');
    expect(lines[1]!.endsWith(`There is nothing for you to do: ${TAIL_RETIRED}`)).toBe(true);
    expect(r.answers).toMatchObject({ afterReceipt: 1, retiredOnly: true });
    const bound = answerLines(r).find((l) => l.includes('not yet bound, and in no count above'))!;
    expect(bound).toContain('Every receipts file you gave is from a RETIRED install, which can be given no newer receipt: give a newer install\'s receipts file as well');
    expect(bound).not.toContain('Export the receipts file again');
    // The same log with the file of a LIVE install keeps the advice a live install can follow.
    const live = verify(w.events(), [receiptsFile(draftsOf(file).slice(0, -1))]);
    expect(lines7(live)[0]!.startsWith('WHAT YOU CAN DO: SENT_WAITING')).toBe(true);
    expect(live.answers!.retiredOnly).toBeUndefined();
    expect(answerLines(live).some((l) => l.includes('Export the receipts file again (it says hello first)'))).toBe(true);
  });

  it('GUARD (F3, the ledger\'s side is as in 5b): a retired file whose last request was a hello: with --all-installs anything in that seat\'s name after it still FAILS `SEAT_EVENT_AFTER_RETIREMENT`; a last hello that landed with its answer lost is found by its own id and fails nothing', () => {
    const a = week();
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 800 });
    b.hello();
    a.hello();
    const fileA = retiredFile(a);
    b.hello();
    expect(failed(verify(a.events(), [fileA, b.file()], { allInstalls: true }))).toEqual([]);
    expect(c7(verify(a.events(), [fileA, b.file()], { allInstalls: true })).status).toBe('pass');
    // Written in the retired seat's name afterwards: a failure, as before this piece.
    const forged = new Witnessed(a.s, { seat: SEAT, base: 900 });
    forged.item(forged.pick(false), 'dm');
    b.hello();
    expect(failed(verify(a.events(), [fileA, b.file()], { allInstalls: true }))).toEqual(['SEAT_EVENT_AFTER_RETIREMENT [item]', 'SEAT_EVENT_AFTER_RETIREMENT [receipt]']);
    // The last hello landed and its answer never came: the row is open, the retired row names the receipt before it.
    const c = week();
    c.createSeat(SEAT_B);
    const d = new Witnessed(c.s, { seat: SEAT_B, base: 800 });
    d.hello();
    const before = c.newest;
    c.hello({ lost: true });
    const lostHello = receiptsFile([...c.rows, { kind: 'retired', at: at(c.s.t), lastReceipt: before, answer: null } as Draft]);
    d.hello();
    const r = verify(c.events(), [lostHello, d.file()], { allInstalls: true });
    expect(failed(r)).toEqual([]);
    expect(c7(r).witness!.counts).toMatchObject({ landedUnanswered: 1 });
  });

  it('GUARD (F5, a clock corrected between the last sweep and the export): the export\'s hello is the only request on the new clock. It wrote no ruling, so it is a LINE, not `TIME_OUTSIDE_EDGE_WINDOW`; and after later sweeps on the corrected clock it fits its neighbour', () => {
    const w = week();
    later(w, 60);
    later(w, 60);
    // Everything so far was sent with the edge's clock two hours slow; then the clock is put right, and the export says hello.
    edgeBehind(w.rows, 120);
    w.s.tick(30);
    w.hello();
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({ CLOCKS_DIFFER: 120 });
    expect(c7(r).witness!.times).toMatchObject({ outside: 1, outsideAlone: 1, outsideRulings: 0 });
    expect(lines7(r).some((l) => l.includes('1 fits neither, and wrote no ruling: nothing rests on it, so this is not a finding either.'))).toBe(true);
    expect(lines7(r).join('\n')).not.toContain('TIME_OUTSIDE_EDGE_WINDOW');
    // Two more sweeps on the corrected clock, one of them with a ruling: still no finding, nothing charged.
    later(w, 60);
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.outcome(n, 'replied', 'thread', ['reply']);
    turned(w);
    const on = verify(w.events(), [w.file()]);
    noFail(on);
    expect(partials(on)).not.toHaveProperty('TIME_OUTSIDE_EDGE_WINDOW');
    expect(c7(on).witness!.times).toMatchObject({ outsideAlone: 0, outsideRulings: 0 });
    expect(dm(on)).toMatchObject({ matches: 1 });
    expect(JSON.stringify(on.measures)).not.toContain('unvouchedMatches');
  });

  it('GUARD (wording): a tail that remains after a fresh pair of files is said to be the ledger\'s doing; and check 3\'s line no longer says the times are "not checked in this version", with a file or without one', () => {
    expect(TAIL_CURE).toContain('IF IT STILL SAYS THIS AFTER A FRESH PAIR OF FILES, it is not something you can cure: the ledger did not give your edge a receipt for that hello');
    expect(TAIL_CURE).toContain('That is the ledger\'s doing');
    const w = week();
    turned(w);
    const clause = 'this check does not compare them with your edge\'s clock. Check 7 does, and only with your edge\'s receipts file';
    for (const files of [[], [w.file()]]) {
      const text = formatReport(verify(w.events(), files));
      expect(check(verify(w.events(), files), 3).detail!.endsWith(clause)).toBe(true);
      expect(text).not.toContain('clock in this version');
    }
    // A log with no receipt: piece 7 reworded the end of its sentence. Check 7 has shipped, so "None of this is closed in
    // this version" was no longer true; it now says THIS log holds no receipt.
    const plain = new Story().warm().open(SEED_1);
    plain.rule(plain.pick(false), DM_SKIP);
    const d = check(verifyText(JSON.stringify(export3(plain.events()))), 3).detail!;
    expect(d.endsWith('This log holds no receipt, so none of this is closed for it. In a log whose ledger gives your edge receipts, part of it is, and only with your edge\'s receipts file (check 7)')).toBe(true);
    expect(d).not.toContain('in this version');
  });
});

describe('`RECORD_ENDS_EARLY`: after one file\'s newest receipt and before another\'s', () => {
  /** Two installs. A's file is exported; then A sends a ruling the seed draws and its matching outcome; then B sweeps, and the week turns. */
  function story() {
    const a = week();
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 500 });
    a.createSeat(SEAT_B);
    b.hello();
    const early = a.file();
    const n = a.pick(true);
    expect(a.rule(n, DM_REPLY).silent).toBe(true);
    a.outcome(n, 'replied', 'thread', ['reply']);
    a.s.turn();
    b.hello();
    return { a, b, early };
  }

  it('GUARD: such events ARE in the counts (the other file\'s receipt binds them) and nothing vouches for them: PARTIAL, curable, and a match that rests on one is not counted as a match; with that install\'s fresh file it is', () => {
    const { a, b, early } = story();
    const r = verify(a.events(), [early, b.file()]);
    noFail(r);
    expect(partials(r)).toEqual({ RECORD_ENDS_EARLY: 3 });
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECORD_ENDS_EARLY', witness: { counts: { seatEventsAfterNewest: 3, seatEventsAfterAFilesNewest: 3 } } });
    expect(lines7(r)[0]!.startsWith('WHAT YOU CAN DO: RECORD_ENDS_EARLY at seq')).toBe(true);
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(rateCounts(dm(r))).toEqual({ matches: 0, misses: 0, drawn: 1, unscored: 1 });
    // A's own fresh export (its hello stands after them): they are covered, sent, and the match counts.
    a.hello();
    const fresh = verify(a.events(), [a.file(), b.file()]);
    noFail(fresh);
    expect(c7(fresh).status).toBe('pass');
    expect(dm(fresh)).toMatchObject({ matches: 1 });
    expect(JSON.stringify(fresh.measures)).not.toContain('unvouchedMatches');
  });
});

// ── The answers summary ──────────────────────────────────────────────────────────────────────

describe('the answers summary: the person\'s own answers, as the log records them', () => {
  /** Week 2: one card declined, one quick check answered "rule wrong". Week 3: one quick check answered "exception". (`extra`: one more shown card, still open.) */
  function answered() {
    const w = week();
    const extra = shownAgain(w);
    const a = w.pick(true);
    const b = w.pick(true);
    differs(w, a);
    differs(w, b);
    declined(w, w.shown);
    w.reread(a, 'rule-wrong', 2);
    turned(w);
    w.reread(b, 'exception', 2);
    w.hello();
    return { w, a, b, extra };
  }

  it('GUARD: printed after the counts, one line a week with the picks and the dates, and then the fixed sentence; only with a receipts file whose receipt the log holds', () => {
    const { w } = answered();
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(r.answers).toMatchObject({ total: 3, afterReceipt: 0, inRestore: 0, waiting: { awaiting: 0, unanswered: 0 } });
    expect(r.answers!.weeks).toHaveLength(2);
    expect(r.answers!.weeks[0]).toMatchObject({ week: '2026-12-07', from: '2026-12-07', to: '2026-12-07', quick: { 'rule-wrong': 1, exception: 0, 'label-wrong': 0 }, declined: 1, acted: 0, deferred: 0, afterReceipt: 0 });
    expect(r.answers!.weeks[1]).toMatchObject({ week: '2026-12-14', quick: { 'rule-wrong': 0, exception: 1, 'label-wrong': 0 }, declined: 0 });
    expect(answerLines(r)).toEqual([
      'answers  week of 2026-12-07 (2026-12-07): quick checks answered 1 (rule-wrong 1); cards acted 0, deferred 0, declined 1; re-reads 0; blind answers 0; holds released 0',
      `answers  week of 2026-12-14 (${r.answers!.weeks[1]!.from}): quick checks answered 1 (exception 1); cards acted 0, deferred 0, declined 0; re-reads 0; blind answers 0; holds released 0`,
      `answers  ${ANSWERS_SENTENCE}`,
    ]);
    expect(ANSWERS_SENTENCE).toBe('Your own answers are recorded by the ledger. They are shown here so you can check them. Nothing proves you made them.');
    // After the counts, and under its own heading.
    const text = formatReport(r);
    expect(text.indexOf('\nyour own answers, as this log records them')).toBeGreaterThan(text.indexOf('\ncounts  linkedin/dm'));
    // With no receipts file: no summary at all (the report of such a run is what it was).
    const none = verify(w.events(), []);
    expect(none.answers).toBeUndefined();
    expect(formatReport(none)).not.toContain('answers  ');
    expect(formatReport(none)).not.toContain('your own answers');
  });

  it('GUARD (the tail mark): an answer after the edge\'s last receipt is marked "not yet bound", on its week\'s line and in a line of its own', () => {
    const { w, extra } = answered();
    const stale = w.file();
    declined(w, extra);
    const r = verify(w.events(), [stale]);
    expect(r.answers).toMatchObject({ total: 4, afterReceipt: 1 });
    expect(r.answers!.weeks[1]).toMatchObject({ declined: 1, afterReceipt: 1 });
    expect(answerLines(r)[1]!.endsWith('  [1 after your edge\'s last receipt: not yet bound]')).toBe(true);
    expect(answerLines(r)[2]).toMatch(/^answers  1 of these stands after your edge's last receipt: not yet bound, and in no count above\./);
    expect(answerLines(r)[0]).not.toContain('not yet bound');
  });

  it('GUARD (carried item l: an answer the ledger never wrote): the person answered "rule wrong" and the log does not hold it; nothing can fail, the check is out of the missed figure with the file or without it, and the summary lists it as waiting', () => {
    const { w } = answered();
    const honest = verify(w.events(), [w.file()]);
    expect(dm(honest)).toMatchObject({ misses: 2, awaitingAnswer: 0 });
    // Written at the time without the answer (the edge's receipts are over the log as the ledger wrote it).
    const w2 = week();
    const a = w2.pick(true);
    const b = w2.pick(true);
    differs(w2, a);
    differs(w2, b);
    declined(w2, w2.shown);
    turned(w2);
    w2.reread(b, 'exception', 2);
    w2.hello();
    const r = verify(w2.events(), [w2.file()]);
    noFail(r);
    // Not better with the file than without it: the same figures.
    expect(dm(r)).toMatchObject({ misses: 1, awaitingAnswer: 1 });
    expect(dm(verify(w2.events(), []))).toMatchObject({ misses: 1, awaitingAnswer: 1 });
    expect(r.answers!.waiting).toEqual({ awaiting: 1, unanswered: 0 });
    const line = answerLines(r).find((l) => l.startsWith('answers  quick checks waiting for your answer: 1; closed without an answer: 0.'))!;
    expect(line).toContain('If you DID answer one of these, this log does not hold your answer');
    expect(line).toContain('a check you called "rule wrong" is then missing from the missed figure');
    // The waiting check is in the lower bound as a miss: 0 matched of 2 drawn.
    expect(rateCounts(dm(r))).toMatchObject({ matches: 0, misses: 1, drawn: 2 });
  });

  it('PINNED LIMIT (an answer the person never gave): a "that was a slip" written at the time in the person\'s name passes every check; the summary shows it, and its fixed sentence says nothing proves who made it', () => {
    const w = week();
    const a = w.pick(true);
    differs(w, a);
    w.reread(a, 'label-wrong', 2);
    turned(w);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(c7(r).status).toBe('pass');
    expect(dm(r)).toMatchObject({ misses: 0, agentRight: 1 });
    expect(answerLines(r)[0]).toContain('quick checks answered 1 (label-wrong 1)');
    expect(answerLines(r).at(-1)).toBe(`answers  ${ANSWERS_SENTENCE}`);
  });

  it('GUARD (a holder of the file can only make it say LESS): the file cut back to an earlier receipt and linked again reads the later answers as not yet bound and counts none of them', () => {
    const { w } = answered();
    const whole = verify(w.events(), [w.file()]);
    const cut = receiptsFile(w.rows.slice(0, -2));
    const r = verify(w.events(), [cut]);
    noFail(r);
    expect(c7(r).status).toBe('partial');
    expect(partials(r)).toHaveProperty('TAIL_NOT_COUNTED');
    expect(r.answers!.afterReceipt).toBeGreaterThan(0);
    expect(dm(r).misses).toBeLessThanOrEqual(dm(whole).misses);
    expect(dm(r).matches).toBeLessThanOrEqual(dm(whole).matches);
  });
});

/** A second shown ruling's card, for a second declined card in one story. */
function shownAgain(w: Witnessed): number {
  const n = w.pick(false);
  w.rule(n, DM_SKIP);
  return n;
}

describe('the answers summary after a restore (carried item f)', () => {
  const RESTORED = (t: string) => ({ ...plane, actor_id: 'plane:restore', type: 'log.restored', at: t, idempotency_key: idem.logRestored(1), payload: { n: 1 } }) as const;

  it('GUARD: an answer the log holds between the last receipt kept and the first after the marker is marked as written when no receipt bound it; one before the kept receipt, and one after the edge met the restore, are not', () => {
    const w = week();
    const second = shownAgain(w);
    const third = shownAgain(w);
    declined(w, w.shown);
    later(w, 60);
    // The backup is taken here: the log is cut back to it. What the edge sent after it is lost.
    const len = w.s.recs.length;
    w.rule(w.pick(false), DM_SKIP);
    w.s.recs.length = len;
    (w as unknown as { types: Set<string> }).types.clear();
    // In the stretch, before the edge is back: an answer the restored ledger holds (the person's, given again; or the ledger's own).
    declined(w, second);
    w.s.push(RESTORED(w.s.tick()));
    w.hello({ receipt: { unknownAfter: w.newest }, answer: { unknownAfter: true, restoredSince: true } });
    declined(w, third);
    w.hello();
    const r = verify(w.events(), [w.file()]);
    expect(failed(r)).toEqual([]);
    expect(partials(r)).toHaveProperty('LOG_RESTORED');
    expect(r.answers).toMatchObject({ total: 3, inRestore: 1, afterReceipt: 0 });
    expect(answerLines(r)[0]!.endsWith('  [1 in the stretch of a restore: written when no receipt of yours bound them]')).toBe(true);
    expect(answerLines(r)[1]).toMatch(/^answers  1 of these stands in the stretch of a restore \(between the last receipt your edge holds from before a restore marker and the first it holds after it\)\. The restore lost whatever you answered in that time/);
  });
});

// ── The walk's rule on voids (check 8, every log) ────────────────────────────────────────────

describe('the rule on voids: a ruling is voided by a change of its item, at once, and by nothing else (no receipts file)', () => {
  const seat = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT } as const;
  /** Item n observed again with other content, as the ledger writes a change. */
  const changed = (s: Story, n: number, k = 2): string => {
    const content = h(`changed ${n} ${k}`);
    const t = s.tick();
    s.push({ ...seat, type: 'item.observed', at: t, idempotency_key: idem.itemChanged(itemOf(n), k), content_hash: h(`cipher ${n} ${k}`),
      payload: { itemId: itemOf(n), channel: 'linkedin', kind: 'dm', contentHash: content, receivedAt: t, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH, manifestListed: true } });
    return content;
  };
  const voidOf = (s: Story, rid: string, content: string, tick = 0) => s.push({ ...plane, actor_id: 'plane:items', type: 'ruling.voided', at: tick === 0 ? at(s.t) : s.tick(tick),
    idempotency_key: idem.rulingVoided(rid as never), payload: { rulingId: rid, reason: 'content-changed', replacedContentHash: content } });
  const cardUpdated = (s: Story, n: number) => s.push({ ...plane, actor_id: 'plane:cards', type: 'card.updated', at: at(s.t), idempotency_key: idem.cardUpdated(cardOf(n), 1),
    payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: null, held: false, holdId: null, reason: 'changed' } });
  const run = (s: Story) => verifyText(JSON.stringify(export3(s.events())));
  const c8 = (r: Report) => check(r, 8);
  const codes = (r: Report) => (c8(r).failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
  /** A silent ruling on a drawn item that matched (a reply to a `reply`). */
  const matched = (s: Story) => { const n = s.pick(true); expect(s.rule(n, DM_REPLY).silent).toBe(true); return n; };

  it('the codes are in the closed list, and the version is 0.14.0', () => {
    expect(FINDING_CODES).toEqual(expect.arrayContaining(['VOID_NOT_AT_CHANGE', 'CHANGE_NOT_VOIDED']));
    expect(VERIFIER_VERSION).toBe('0.20.0');
  });

  it('honest: a change voids every standing ruling at once (then the card is updated); a change of an item with no ruling voids nothing; a change that is the last thing in the log with its void: all pass', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_SKIP);
    const content = changed(s, n);
    voidOf(s, ridOf(n), content);
    cardUpdated(s, n);
    // An item with no ruling yet changes: nothing to void.
    const bare = s.pick(false);
    const t = s.tick();
    s.push({ ...seat, type: 'item.observed', at: t, idempotency_key: itemKeyOf(bare), content_hash: h('c'),
      payload: { itemId: itemOf(bare), channel: 'linkedin', kind: 'dm', contentHash: contentOf(bare), receivedAt: t, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH, manifestListed: true } });
    changed(s, bare);
    // And a change with its void at the very end of the log.
    const m = s.pick(false);
    s.rule(m, DM_SKIP);
    voidOf(s, ridOf(m), changed(s, m));
    const r = run(s);
    expect(r.checks.filter((x) => x.status === 'fail')).toEqual([]);
    expect(c8(r).status).toBe('pass');
  });

  it('GUARD (the bare void): a `ruling.voided` with no change of its item before it FAILS check 8, with no receipts file. (Before 0.14.0 it passed, and took a drawn check out of the matched and missed figures.)', () => {
    const s = new Story().warm().open(SEED_1);
    const n = matched(s);
    voidOf(s, ridOf(n), h('nothing changed'), 1);
    s.turn();
    const r = run(s);
    expect(c8(r)).toMatchObject({ status: 'fail', code: 'VOID_NOT_AT_CHANGE' });
    expect(codes(r)).toEqual(['VOID_NOT_AT_CHANGE [no-change-before-it]']);
    expect(c8(r).detail).toContain('a void anywhere else was written at a moment the ledger chose');
    expect(exitCode(r, true)).toBe(1);
  });

  it('GUARD (a void held back): the change is recorded, something else is written, and only THEN the void: both rules fail (the change left the ruling standing; the void is not at a change)', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_SKIP);
    const content = changed(s, n);
    s.rule(s.pick(false), DM_SKIP);
    voidOf(s, ridOf(n), content, 1);
    expect(codes(run(s))).toEqual(['CHANGE_NOT_VOIDED [one-ruling]', 'VOID_NOT_AT_CHANGE [no-change-before-it]']);
  });

  it('GUARD (the never-voided real change): the item changed and its ruling was left standing, so a later outcome still scores it: FAILS. And a SECOND change is no second moment to void: the first one already failed', () => {
    const s = new Story().warm().open(SEED_1);
    const n = matched(s);
    changed(s, n, 2);
    s.outcome(n, 'replied', 'thread', ['reply']);
    const once = run(s);
    expect(codes(once)).toEqual(['CHANGE_NOT_VOIDED [one-ruling]']);
    expect(c8(once).detail).toContain('a ruling made on content the item no longer has can still be scored');
    // The item changes again and the ledger voids now (having seen the outcome): the first change still fails.
    voidOf(s, ridOf(n), changed(s, n, 3));
    expect(codes(run(s))).toEqual(['CHANGE_NOT_VOIDED [one-ruling]']);
  });

  it('GUARD (the change at the end of the log): a change that is the log\'s last event, with a ruling left standing, fails too', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_SKIP);
    changed(s, n);
    expect(codes(run(s))).toEqual(['CHANGE_NOT_VOIDED [one-ruling]']);
  });

  it('GUARD (whose void, and of what): a void after a change of ANOTHER item, and a void that names other content than the change wrote, both fail', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_SKIP);
    const other = s.pick(false);
    s.rule(other, DM_SKIP);
    const content = changed(s, other);
    voidOf(s, ridOf(other), content);
    voidOf(s, ridOf(n), content);
    expect(codes(run(s))).toEqual(['VOID_NOT_AT_CHANGE [no-change-before-it]']);
    const s2 = new Story().warm().open(SEED_1);
    const k = s2.pick(false);
    s2.rule(k, DM_SKIP);
    changed(s2, k);
    voidOf(s2, ridOf(k), h('other content'));
    // (The ruling is then still standing when the next event comes: the change was not voided either.)
    expect(codes(run(s2))).toEqual(['CHANGE_NOT_VOIDED [one-ruling]', 'VOID_NOT_AT_CHANGE [names-other-content]']);
  });
});

// ── Carried from the reviews of 5d ───────────────────────────────────────────────────────────

describe('selected into the sample behind a held answer (the mirror of `DRAW_DODGED`)', () => {
  /**
   * Item n is taken on the Sunday evening. Its ruling is first sent twenty minutes later and NOT taken (`how`); the week
   * turns at midnight; the ruling is recorded an hour into the Monday, where the new week's seed draws it, and it matches.
   */
  const build = (first: boolean, second: boolean, how: 'ghost' | 'at-once') => {
    const w = week();
    const n = pickBoth(first, second, 400_000);
    w.s.t = MON - 60;
    w.hello();
    w.item(n, 'dm');
    w.s.tick(20);
    if (how === 'ghost') w.ghost('/v1/rulings', [rulingEntry(n, DM_REPLY)]);
    w.s.t = MON;
    turnHere(w);
    w.s.tick(how === 'ghost' ? 60 : 1);
    w.hello();
    const { silent } = w.ruling(n, DM_REPLY);
    if (silent) w.outcome(n, 'replied', 'thread', ['reply']);
    turned(w);
    return { r: verify(w.events(), [w.file()]), silent };
  };

  it('GUARD: held across the turn into a week whose seed draws it, where the first week\'s seed does not: the match is NOT counted as a match (it stays in the lower bound as a miss); a line, not a finding', () => {
    const { r, silent } = build(false, true, 'ghost');
    expect(silent).toBe(true);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(c7(r).status).toBe('pass');
    expect(sent(r).priced).toMatchObject({ selectedLater: 1, drawDodged: 0, misses: 0, unvouchedRulings: 1 });
    expect(dm(r)).toMatchObject({ matches: 0, misses: 0, unvouchedMatches: 1 });
    expect(rateCounts(dm(r))).toEqual({ matches: 0, misses: 0, drawn: 1, unscored: 1 });
    expect(lines7(r).some((l) => l.startsWith('Rulings not taken when your edge first sent them (or whose item was not), recorded in a later week WITH a silent check, that no seed of the week they were first sent in draws: 1.') && l.endsWith('Not a finding.'))).toBe(true);
  });

  it('GUARD (what it is not): the first week\'s seed draws it too: the match counts. And a ruling first sent after the turn (nothing was held): the match counts', () => {
    const both = build(true, true, 'ghost');
    expect(both.silent).toBe(true);
    expect(dm(both.r)).toMatchObject({ matches: 1 });
    expect(sent(both.r).priced.selectedLater).toBeUndefined();
    const prompt = build(false, true, 'at-once');
    expect(prompt.silent).toBe(true);
    noFail(prompt.r);
    expect(dm(prompt.r)).toMatchObject({ matches: 1 });
    expect(JSON.stringify(prompt.r.measures)).not.toContain('unvouchedMatches');
  });

  it('GUARD (the item, one step earlier): the ITEM was held across the turn, and its ruling has a silent check that the first week\'s seed does not draw: the match is not counted either', () => {
    const run = (first: boolean) => {
      const w = week();
      const n = pickBoth(first, true, 410_000);
      w.s.tick(60);
      w.ghost('/v1/items', [itemEntry(w, n)]);
      w.s.turn();
      w.hello();
      w.item(n, 'dm');
      expect(w.ruling(n, DM_REPLY).silent).toBe(true);
      w.outcome(n, 'replied', 'thread', ['reply']);
      turned(w);
      return verify(w.events(), [w.file()]);
    };
    const r = run(false);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(sent(r).priced).toMatchObject({ selectedLater: 1 });
    expect(dm(r)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(dm(run(true))).toMatchObject({ matches: 1 });
  });
});

describe('`DRAW_DODGED`, a CHANGED item held across a week\'s turn (carried item s)', () => {
  /** Item n is taken and ruled early in week 2. Its content changes; the changed version is first sent an hour later and not taken; it is recorded, and ruled, in week 3. */
  const build = (first: boolean) => {
    const w = week();
    let n = 500_000;
    const content = (k: number) => h(`grown ${k}`);
    const rid2 = (k: number) => rulingId(wItemOf(k), 2, content(k), TH);
    for (; ; n++) if (isDrawn(drawU(SEED_1, rid2(n)), 200) === first && !isDrawn(drawU(SEED_2, rid2(n)), 200) && !isDrawn(drawU(SEED_1, wRidOf(n)), 200)) break;
    w.rule(n, DM_SKIP);
    declined(w, n);
    w.s.tick(60);
    const changedEntry = () => { const payload: Record<string, unknown> = { ...w.itemPayload(n, 'dm', w.newest), contentHash: content(n) }; delete payload['nonce']; return { payload, entry: witnessItemEntry(sentOf(payload), nonceOf(n), w.newest) }; };
    w.ghost('/v1/items', [changedEntry().entry]);
    w.s.turn();
    w.hello();
    // Recorded in week 3: the changed observation, its void of the standing ruling, and then the ruling on it.
    w.request('/v1/items', (after) => {
      w.s.tick();
      const payload: Record<string, unknown> = { ...w.itemPayload(n, 'dm', after), contentHash: content(n) };
      delete payload['nonce'];
      w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: idem.itemChanged(wItemOf(n) as never, 2), payload, content_hash: h(`item cipher ${n} grown`) });
      w.s.push({ ...plane, actor_id: 'plane:items', type: 'ruling.voided', at: at(w.s.t), idempotency_key: idem.rulingVoided(wRidOf(n) as never), payload: { rulingId: wRidOf(n), reason: 'content-changed', replacedContentHash: content(n) } });
      return { entries: [witnessItemEntry(sentOf(payload), nonceOf(n), after)], acks: [{ ack: 'recorded', status: 'changed', itemId: wItemOf(n), observation: 2 }] };
    });
    w.request('/v1/rulings', () => {
      w.s.push({ ...plane, actor_id: 'plane:rulings', type: 'type.created', at: at(w.s.t), idempotency_key: `type:${DM_REPLY}`, payload: { decisionType: DM_REPLY, state: 'shadow' } });
      const t = w.s.tick();
      const payload = { rulingId: rid2(n), itemId: wItemOf(n), observation: 2, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: content(n), tupleHash: TH, edgeChecks: [] as string[], hasDraft: false, seatId: SEAT };
      w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(wItemOf(n) as never, 2, content(n), TH), payload, content_hash: h(`ruling cipher ${n} grown`) });
      w.s.push({ ...plane, actor_id: 'plane:verdicts', type: 'verdict.issued', at: t, idempotency_key: idem.verdict(rid2(n) as never), payload: { rulingId: rid2(n), verdict: 'card', reason: 'shadow', showsRuling: true } });
      return { entries: [rulingEntry(n, DM_REPLY, 2, content(n))], acks: [{ ack: 'recorded', status: 'recorded', rulingId: rid2(n) }] };
    });
    turned(w);
    return verify(w.events(), [w.file()]);
  };

  it('GUARD: the first week\'s seed draws the ruling on the changed version, and the log holds no silent check for it: one miss, once, as for a new item (pieces before 5e read first observations only)', () => {
    const r = build(true);
    noFail(r);
    expect(partials(r)).toEqual({ DRAW_DODGED: 1 });
    expect(sent(r).priced).toMatchObject({ itemsDodged: 1, drawDodged: 0 });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, dodgedMisses: 1 });
    expect(rateCounts(dm(r))).toMatchObject({ misses: 1, drawn: 1 });
  });

  it('what it is not: the first week\'s seed does not draw it: nothing', () => {
    const r = build(false);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(JSON.stringify(r.measures)).not.toContain('witnessMisses');
  });
});

describe('an outcome recorded by a seat no file knows (carried item o)', () => {
  /** The edge's ruling is drawn; its matching outcome is written in the name of another seat, whose file is given or not. */
  function story() {
    const a = week();
    const n = a.pick(true);
    expect(a.rule(n, DM_REPLY).silent).toBe(true);
    a.createSeat(SEAT_B);
    const b = new Witnessed(a.s, { seat: SEAT_B, base: 600 });
    b.hello();
    b.request('/v1/outcomes', () => {
      const observedAt = a.s.tick();
      const payload = { itemId: wItemOf(n), rulingId: wRidOf(n), outcome: 'replied', basis: 'thread', outcomeActions: ['reply'], observedAt, seatId: SEAT_B };
      a.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT_B, type: 'outcome.observed', at: observedAt, idempotency_key: idem.outcome(wRidOf(n), 'replied', 'thread'), content_hash: null, payload });
      return { entries: [outcomeEntry(n, 'replied', 'thread', observedAt)], acks: [{ ack: 'recorded', status: 'recorded' }] };
    });
    turned(a);
    return { a, b };
  }

  it('GUARD: without that seat\'s file the match rests on something no file vouches for: not counted as a match (PARTIAL `SEAT_NOT_WITNESSED`, as before, and now priced); with the file it counts', () => {
    const { a, b } = story();
    const one = verify(a.events(), [a.file()]);
    noFail(one);
    expect(partials(one)).toEqual({ SEAT_NOT_WITNESSED: 1 });
    expect(dm(one)).toMatchObject({ matches: 0, unvouchedMatches: 1 });
    expect(sent(one).priced.unvouchedRulings).toBe(1);
    expect(WITNESS_PARTIAL_MEANING.SEAT_NOT_WITNESSED).toContain('an outcome it recorded');
    const both = verify(a.events(), [a.file(), b.file()]);
    noFail(both);
    expect(dm(both)).toMatchObject({ matches: 1 });
    expect(JSON.stringify(both.measures)).not.toContain('unvouchedMatches');
  });
});

describe('wording carried from the reviews of 5d', () => {
  it('GUARD (a needless gap): a gap row that excuses nothing no longer ends "Nothing vouches for them" about zero events', () => {
    const w = week();
    w.rows.push({ kind: 'gap', at: at(w.s.t), lastReceipt: w.newest, answer: null });
    w.hello();
    turned(w);
    const r = verify(w.events(), [w.file()]);
    noFail(r);
    expect(c7(r).witness!.gap).toMatchObject({ rows: 1, sites: 0, events: 0 });
    const line = lines7(r).find((l) => l.startsWith('The gap your record declares'))!;
    expect(line).toBe('The gap your record declares (1 gap row): no stretch of this log is excused. This log holds nothing in your edge\'s seat\'s name that the record has no row for.');
    expect(lines7(r).join('\n')).not.toContain('Nothing vouches for them');
  });

  it('GUARD (the stale line): a run in which step 7h found nothing says the times WERE compared; "NOT CHECKED IN THIS VERSION" is gone from every report', () => {
    const w = week();
    turned(w);
    const r = verify(w.events(), [w.file()]);
    expect(c7(r).status).toBe('pass');
    expect(lines7(r).at(-1)).toBe('THE TIMES: "more than a day" and "which week" above are read from the times your edge\'s own record states. They were compared with the times this log gives the same requests (step 7h), and nothing was found to say.');
    expect(formatReport(r)).not.toContain('NOT CHECKED IN THIS VERSION');
    expect([...WITNESS_LIMITS, WITNESS_TIMES_COMPARED].join('\n')).not.toContain('NOT CHECKED IN THIS VERSION');
  });

  it('the final codes: `TAIL_NOT_COUNTED` and `RECORD_ENDS_EARLY` are in the closed lists, curable, each with fixed words; the interim `TAIL_NOT_WITNESSED` is gone', () => {
    for (const code of ['TAIL_NOT_COUNTED', 'RECORD_ENDS_EARLY'] as const) {
      expect(WITNESS_PARTIAL_CODES).toContain(code);
      expect(WITNESS_CURABLE).toContain(code);
      expect(WITNESS_PARTIAL_MEANING[code].length).toBeGreaterThan(80);
      expect(WITNESS_PARTIAL_COUNTS[code]).toBe('event');
    }
    expect(WITNESS_PARTIAL_CODES as readonly string[]).not.toContain('TAIL_NOT_WITNESSED');
    expect(JSON.stringify(WITNESS_PARTIAL_MEANING)).not.toContain('TAIL_NOT_WITNESSED');
  });
});
