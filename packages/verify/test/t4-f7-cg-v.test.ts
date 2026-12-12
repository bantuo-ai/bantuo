import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  drawU, EDGE_NEVER_SENT, EDGE_RECORD_BEHIND, idem, isDrawn, noReplyDueOf, rateCounts, rulingId, WITNESS_HELLO_ROUTE, witnessHoldDigest, witnessItemEntry, witnessOutcomeDigest, witnessRulingDigest,
  type ChainedEvent, type Hex256, type ReceiptsAck, type ReceiptsEntry, type ReceiptsFile,
} from '@bantuo/core';
import { exitCode, formatReport, verifyText, VERIFIER_VERSION, type Report } from '../src/report.ts';
import { GAP_HOLD_DRAWN_MEANING, stallLine, WITNESS_CURABLE, WITNESS_PARTIAL_CODES, WITNESS_PARTIAL_COUNTS, WITNESS_PARTIAL_MEANING } from '../src/witness.ts';
import { at, contentOf, DAY, DM_REPLY, DM_SKIP, export3, PERSON, SEAT, SEED_1, Story, TH } from './p5-fixture.ts';
import { nonceOf, sentOf, wItemOf, Witnessed, wRidOf, type Draft } from './f7-fixture.ts';
import { cutExport, writtenAt } from './f7-6-fixture.ts';

/**
 * The copy guard, piece CG-v (verifier 0.17.0; design `2026-12-10-t4-f7-copy-guard-design.md`, the founder's decisions of
 * 12/8): the two GAP-SITE RULES and the two codes an edge writes on a row that never left.
 *   - THE HOLD RULE: a hold that stands in the stretch a `gap` row excuses exempts no later draw (`GAP_HOLD_DRAWN`).
 *   - THE OUTCOME RULE: an outcome there scores no check by itself; the first outcome a receipts file sent after the stretch
 *     does, as of that entry's own `observedAt` (the pin for a `known`/`replayed` answer included). Re-scored, never added.
 *   - `EDGE_NEVER_SENT`: read as not sent; a stopped outcome so closed stays in the lower bound (Q10 a+).
 *   - `EDGE_RECORD_BEHIND`: hello rows read as never sent, printed as one line, never a finding (Q8b).
 * The histories are the ledger-side reviewer's prototypes (`cg-adv8` to `cg-adv14b`), built again here with core's own
 * functions: four silent checks that match, and the one each history is about, so the honest control reads 4 matched and 1
 * missed (or 5 matched). "The ledger" below is a second writer in the person's own seat that no row of the record made:
 * what a dishonest ledger writes in a stretch it asked the person to excuse. Every id, hash and time is made up. Every test
 * marked GUARD was run with its guard taken out on purpose and seen to fail (the table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const seatEv = (seatId: string) => ({ person_id: PERSON, actor_kind: 'seat', actor_id: seatId } as const);
const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const personEv = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;

const verifyWhole = (events: ChainedEvent[], files: readonly ReceiptsFile[]): Report =>
  verifyText(JSON.stringify(export3(events)), { receiptsTexts: files.map((f) => JSON.stringify(f)) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const failed = (r: Report) => (c7(r).witness?.failures ?? []).map((f) => `${f.code}${f.why ? ` [${f.why}]` : ''}`);
const partials = (r: Report) => Object.fromEntries((c7(r).witness?.partials ?? []).map((p) => [p.code, p.count]));
const lines7 = (r: Report) => (c7(r).detail ?? '').split('\n');
const sent = (r: Report) => c7(r).witness!.sent!;
const dm = (r: Report) => r.measures!.kinds.find((k) => k.kind === 'dm' && k.tupleHash === TH)!.silent;
const rate = (r: Report) => rateCounts(dm(r));
const noFail = (r: Report) => { expect(failed(r)).toEqual([]); expect(r.checks.filter((x) => x.status === 'fail').map((x) => [x.id, x.code])).toEqual([]); };

const GAP = (w: Witnessed): Draft => ({ kind: 'gap', at: at(w.s.t), lastReceipt: w.newest, answer: null });
const RETIRED = (w: Witnessed): Draft => ({ kind: 'retired', at: at(w.s.t), lastReceipt: w.newest, answer: null } as Draft);
const outcomeEntry = (n: number, outcome: string, basis: string, observedAt: string, rid = wRidOf(n)): ReceiptsEntry => ({
  type: 'outcome', digest: witnessOutcomeDigest({ rulingId: rid, outcome, basis, observedAt } as never), itemId: wItemOf(n), rulingId: rid, outcome, basis, observedAt,
});
const holdEntry = (n: number, reason: 'instruction' | 'trigger' = 'trigger'): ReceiptsEntry => ({ type: 'hold', digest: witnessHoldDigest({ itemId: wItemOf(n), reason }), itemId: wItemOf(n), reason });
const refused = (code: string): ReceiptsAck => ({ ack: 'refused', status: 'rejected', code });
const NO_REPLY = ['skip', 'archive'];

/** The ledger: a second writer in the person's OWN seat, whose requests no row of the record made. */
const ledgerOf = (w: Witnessed) => new Witnessed(w.s, { seat: SEAT, base: 700 });
/** The person's word after a "behind": a `gap` row, then the edge's next request (the first after it): the stretch ends there. */
const gapThenHello = (w: Witnessed) => { w.rows.push(GAP(w)); w.hello(); };
/** The week turns and the edge says hello: the week's checks count. */
const done = (w: Witnessed) => { w.s.turn(); w.hello(); };
/** A silent mismatch made a miss the honest way: its one-tap card, answered. */
const answeredMiss = (w: Witnessed, n: number) => { w.card(n, 'dm', { ask: 'deliberate' }, 2); w.reread(n, 'rule-wrong', 2); };
/** The record is put back to what it was at `mark` (its data folder restored, or a copy's rows never seen): the rows since are gone from it. */
const mark = (w: Witnessed) => ({ rows: w.rows.length, answers: w.answers, order: w.order, newest: w.newest });
const putBack = (w: Witnessed, m: ReturnType<typeof mark>) => { w.rows = w.rows.slice(0, m.rows); w.answers = m.answers; w.order = m.order; w.newest = m.newest; };
/** The story moves on to `day` days after it began, the ledger turning every week on the way (the edge sends nothing meanwhile). */
const toDay = (w: Witnessed, day: number) => { while (w.s.t + 7 * DAY < day * DAY) w.s.turn(); w.s.tick(day * DAY - w.s.t); };

/** Week 2 (vouched for): a hello, and four silent `dm` checks that matched. */
function base(): Witnessed {
  const w = new Witnessed(new Story().warm().open(SEED_1));
  w.hello();
  for (let i = 0; i < 4; i++) {
    const n = w.pick(true);
    expect(w.rule(n, DM_REPLY).silent).toBe(true);
    w.outcome(n, 'replied', 'thread', ['reply']);
  }
  return w;
}
/** The one check a history is about: a silent `dm` reply ruling. */
function target(w: Witnessed, decisionType = DM_REPLY): number {
  const n = w.pick(true);
  expect(w.rule(n, decisionType).silent).toBe(true);
  return n;
}
/** A ruling the ledger records with no draw (the item is held, or another ruling is in view): its rate set to 0 for the one request. */
const rulingUndrawn = (w: Witnessed, n: number, decisionType = DM_REPLY) => { const r = w.s.rate; w.s.rate = 0; w.ruling(n, decisionType, { card: false }); w.s.rate = r; };
/** An outcome request the ledger answered `known` (`replayed`): it wrote nothing. */
const replayed = (w: Witnessed, n: number, outcome: string, basis: string, observedAt = at(w.s.t)) =>
  w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, outcome, basis, observedAt)], acks: [{ ack: 'known', status: 'replayed' }] }));

// ── Form 3 of the lever (F4): a MATCHING outcome forged in the stretch ───────────────────────────

describe('the outcome rule: an outcome in a gap\'s stretch scores no check by itself (F4, `cg-adv11`, `cg-adv12`, `cg-adv13` P0)', () => {
  /** F4: a drawn check waits for its outcome; the ledger forges "replied" in the stretch; the real "no reply" comes after it. */
  function f4(o: { forge: boolean; gap: boolean; real?: 'recorded' | 'refused' | 'none' | 'open' | 'no-row' | 'never-sent' }) {
    const w = base();
    const n = target(w);
    if (o.forge) ledgerOf(w).outcome(n, 'replied', 'thread', ['reply']);
    if (o.gap) gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    const real = o.real ?? 'recorded';
    if (real === 'recorded') w.outcome(n, 'no-reply', 'thread', NO_REPLY);
    else if (real === 'refused') w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], acks: [refused('RULING_VOIDED')] }));
    else if (real === 'none') w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], acks: [{ ack: 'none' }] }));
    else if (real === 'open') w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))]);
    else if (real === 'never-sent') w.ghost('/v1/outcomes', [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], { code: EDGE_NEVER_SENT });
    if (!o.forge && real === 'recorded') answeredMiss(w, n);
    w.s.tick(DAY + 5);
    w.hello();
    done(w);
    return { w, n, r: verifyWhole(w.events(), [w.file()]) };
  }

  it('the honest control: 4 matched, 1 missed, 5 drawn', () => {
    const { r } = f4({ forge: false, gap: false });
    noFail(r);
    expect(c7(r).status).toBe('pass');
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('the forgery with no gap row: FAIL (SEAT_EVENT_NOT_SENT), as before', () => {
    const { r } = f4({ forge: true, gap: false });
    expect(failed(r)).toEqual(['SEAT_EVENT_NOT_SENT [outcome]', 'SEAT_EVENT_NOT_SENT [receipt]']);
  });

  it('GUARD (F4, form 3; O4a, re-score never add): the forged match scores nothing, the real "no reply" after the stretch scores the check: 4 matched, 1 missed, drawn stays 5', () => {
    const { r } = f4({ forge: true, gap: true });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    // Re-scored, never added: no miss of the verifier's own, and the check is the log's own one.
    expect(JSON.stringify(dm(r))).not.toContain('witnessMisses');
    expect(dm(r)).toMatchObject({ matches: 4, misses: 1 });
    expect(c7(r).witness!.gap!.outcomes).toEqual({ checks: 1, matched: 0, missed: 1, leftOut: 0, late: 0, unscored: 0, keptMiss: 0 });
    expect(lines7(r).some((l) => l.startsWith('Silent checks this log scored on an outcome that stands only in the stretch your gap row excuses: 1.') && l.includes('0 matched, 1 missed') && l.endsWith('Each check is scored once: none is added.'))).toBe(true);
    expect(exitCode(r, false)).toBe(3);
  });

  it('`cg-adv12`: refusing the real "no reply" after the stretch buys nothing (refused, answered none, never answered: SENT_NOT_TAKEN, 4 matched 1 missed)', () => {
    for (const real of ['refused', 'none', 'open'] as const) {
      const { r } = f4({ forge: true, gap: true, real });
      noFail(r);
      expect(partials(r), real).toMatchObject({ SENT_NOT_TAKEN: 1, WITNESS_GAP: 1 });
      expect(rate(r), real).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    }
  });

  it('O4b (the residual): the real outcome never sent after the stretch (no row at all): drawn, unscored, the lower bound only', () => {
    const { r } = f4({ forge: true, gap: true, real: 'no-row' });
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    expect(dm(r)).toMatchObject({ unvouchedMatches: 1 });
    // Nothing was re-scored, so nothing new is said: the stretch's own lines are what 0.16.0 said.
    expect(c7(r).witness!.gap!.outcomes).toBeUndefined();
  });

  it('Q10 a+ on the same history: a retired copy\'s stopped "no reply", closed EDGE_NEVER_SENT, is in the lower bound and not in the rate', () => {
    const { r } = f4({ forge: true, gap: true, real: 'never-sent' });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    expect(sent(r)).toMatchObject({ neverSent: 1, waiting: 0, notTaken: 0, priced: { neverSentOutcomes: 1, withheldDifferences: 0 } });
  });

  it('GUARD (an honest outcome a receipts file sent after the stretch): a check whose outcome came only after the stretch is scored as usual', () => {
    const w = base();
    const n = target(w);
    // The stretch holds an event in the seat's name (an item no row of the record sent), so the rule has a stretch to read.
    ledgerOf(w).item(1999, 'dm');
    gapThenHello(w);
    w.outcome(n, 'replied', 'thread', ['reply']);
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1 });
    expect(rate(r)).toEqual({ matches: 5, misses: 0, drawn: 5, unscored: 0 });
  });
});

// ── The pin: a `replayed` answer, scored as of the file's own observedAt (`cg-adv13`, `cg-adv14`) ───

describe('the pin: an outcome the ledger answered `replayed` scores the matching outcome in the stretch, as of the receipts file\'s own observedAt', () => {
  /** E8: the old copy sent "replied" on `oldDay` (in the stretch the kept record forgot); the kept folder sends it again on `keptDay`, answered `replayed`. */
  function e8(oldDay: number, keptDay: number) {
    const w = base();
    const n = target(w);
    const m = mark(w);
    toDay(w, oldDay);
    w.outcome(n, 'replied', 'thread', ['reply']);
    putBack(w, m);
    toDay(w, keptDay);
    gapThenHello(w);
    replayed(w, n, 'replied', 'thread');
    done(w);
    return verifyWhole(w.events(), [w.file()]);
  }
  /** P5: the ledger forges "replied" dated `forgedDay` in the stretch; the edge, after the gap, sees and sends it on `sentDay`, answered `replayed`. */
  function p5(o: { forge: boolean; forgedDay?: number; sentDay: number }) {
    const w = base();
    const n = target(w);
    if (o.forge) { toDay(w, o.forgedDay!); ledgerOf(w).outcome(n, 'replied', 'thread', ['reply']); }
    toDay(w, o.sentDay);
    if (o.forge) { gapThenHello(w); replayed(w, n, 'replied', 'thread'); }
    else { w.hello(); w.outcome(n, 'replied', 'thread', ['reply']); }
    done(w);
    return verifyWhole(w.events(), [w.file()]);
  }

  it('GUARD (O1, E8, the honest case the pin is for): the kept folder\'s repeat inside the 30 days scores the check (5 matched, 0 missed)', () => {
    const r = e8(10, 20);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 5, misses: 0, drawn: 5, unscored: 0 });
    expect(c7(r).witness!.gap!.outcomes).toMatchObject({ checks: 1, matched: 1 });
  });

  it('T1 honest cost (E8): the old copy saw it on day 29, the kept folder only on day 33: late, unscored, the lower bound only, and the line says why', () => {
    const r = e8(29, 33);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    expect(c7(r).witness!.gap!.outcomes).toMatchObject({ checks: 1, matched: 0, leftOut: 1, late: 1 });
    expect(lines7(r).some((l) => l.includes('1 left out (1 of them because your edge saw the outcome only after the 30 days: in the lower bound only)'))).toBe(true);
  });

  it('GUARD (T1, P5): "replied" forged dated day 29 in the stretch, sent by the edge on day 33 and answered `replayed`: as the honest control, 4 matched and 1 unscored (late)', () => {
    const control = p5({ forge: false, sentDay: 33 });
    expect(rate(control)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    const r = p5({ forge: true, forgedDay: 29, sentDay: 33 });
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
  });

  it('P2: the forged outcome is what the edge later sends, inside the 30 days: scored as the truth (5 matched)', () => {
    const r = p5({ forge: true, forgedDay: 1, sentDay: 2 });
    noFail(r);
    expect(rate(r)).toEqual({ matches: 5, misses: 0, drawn: 5, unscored: 0 });
  });

  it('GUARD (O1): the edge sends after the stretch an outcome that DIFFERS from the one forged there: the forged one scores nothing, the edge\'s is recorded and scores the check', () => {
    // (F4 above, where the edge's "no reply" is recorded; here the forged match is answered `replayed` for nothing, since it differs.)
    const w = base();
    const n = target(w);
    ledgerOf(w).outcome(n, 'replied', 'thread', ['reply']);
    gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    w.outcome(n, 'no-reply', 'thread', NO_REPLY);
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('GUARD (O1; P1): `replayed` for an outcome the log does not hold: FAIL SENT_NOT_IN_LOG [known-outcome], not taken, and charged (4 matched, 1 missed)', () => {
    const w = base();
    const n = target(w);
    ledgerOf(w).outcome(n, 'replied', 'thread', ['reply']);
    gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    replayed(w, n, 'no-reply', 'thread');
    w.s.tick(DAY + 5);
    w.hello();
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    expect(failed(r)).toEqual(['SENT_NOT_IN_LOG [known-outcome]']);
    expect(partials(r)).toMatchObject({ SENT_NOT_TAKEN: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('P4: forged "replied" read from the LIST, the edge\'s "replied" on the THREAD answered `replayed` falsely: FAIL, and the check is not a match', () => {
    const w = base();
    const n = target(w);
    ledgerOf(w).outcome(n, 'replied', 'list', ['reply']);
    gapThenHello(w);
    replayed(w, n, 'replied', 'thread');
    w.s.tick(DAY + 5);
    w.hello();
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    expect(failed(r)).toEqual(['SENT_NOT_IN_LOG [known-outcome]']);
    expect(dm(r).matches).toBe(4);
  });

  it('P3: forged "replied" from the LIST (it scores nothing); the real "no reply" on the thread is recorded after: no lever, scored as the edge\'s outcome says', () => {
    const w = base();
    const n = target(w);
    ledgerOf(w).outcome(n, 'replied', 'list', ['reply']);
    gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    w.outcome(n, 'no-reply', 'thread', NO_REPLY);
    answeredMiss(w, n);
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    expect(c7(r).witness!.gap!.outcomes).toBeUndefined();
  });
});

// ── The hold rule (forms 1 and 2; `cg-adv8`, `cg-adv9`, `cg-adv11`) ──────────────────────────────

/** The ledger's own `ruling.voided` of item n's first ruling, as it writes one when the item changes to content m. */
const voidOf = (n: number, m: number, t: string) => ({
  person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t, idempotency_key: idem.rulingVoided(wRidOf(n) as never),
  payload: { rulingId: wRidOf(n), reason: 'content-changed', replacedContentHash: contentOf(m) },
}) as const;
/** Writer `w` sends item n again with the content of m (its second observation); the ledger records it and voids the standing ruling. */
const changed = (w: Witnessed, n: number, m: number) => w.request('/v1/items', (after) => {
  w.s.tick();
  const payload: Record<string, unknown> = { ...w.itemPayload(n, 'dm', after), contentHash: contentOf(m) };
  delete payload['nonce'];
  w.s.push({ ...seatEv(w.seat), type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: idem.itemChanged(wItemOf(n) as never, 2), payload, content_hash: h(`item cipher ${n} changed`) });
  w.s.push(voidOf(n, m, at(w.s.t)));
  return { entries: [witnessItemEntry(sentOf(payload), nonceOf(n), after)], acks: [{ ack: 'recorded', status: 'changed', itemId: wItemOf(n), observation: 2 }] };
});
const secondRid = (n: number, m: number) => rulingId(wItemOf(n), 2, contentOf(m), TH);
/** The edge's ruling on item n's second observation (content m); the ledger draws it when `draw` (and the seed does). */
const ruling2 = (w: Witnessed, n: number, m: number, draw: boolean) => w.request('/v1/rulings', () => {
  const rid = secondRid(n, m);
  const rulingAt = w.s.tick();
  const payload = { rulingId: rid, itemId: wItemOf(n), observation: 2, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(m), tupleHash: TH, edgeChecks: [] as string[], hasDraft: false, seatId: w.seat };
  w.s.push({ ...seatEv(w.seat), type: 'ruling.recorded', at: rulingAt, idempotency_key: idem.ruling(wItemOf(n), 2, contentOf(m), TH), payload, content_hash: h(`ruling cipher ${n} 2`) });
  const silent = draw && isDrawn(drawU(w.s.seed, rid), w.s.rate);
  if (silent) {
    w.s.push({ ...plane, type: 'check.drawn', actor_id: 'plane:sampler', at: rulingAt, idempotency_key: idem.checkDrawn(rid as never), payload: { rulingId: rid, itemId: wItemOf(n), decisionType: DM_REPLY, epoch: w.s.epoch, reasons: ['silent'], dueAt: noReplyDueOf(rulingAt, 3)! } });
    w.s.push({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: rulingAt, idempotency_key: idem.verdict(rid as never), payload: { rulingId: rid, verdict: 'silent', reason: 'spot-check', showsRuling: false } });
  } else w.s.push({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: rulingAt, idempotency_key: idem.verdict(rid as never), payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: true } });
  return {
    entries: [{ type: 'ruling', digest: witnessRulingDigest(payload), itemId: wItemOf(n), observation: 2, rulingId: rid, contentHash: contentOf(m), tupleHash: TH, decisionType: DM_REPLY, answer: 'settle', edgeChecks: [] }],
    acks: [{ ack: 'recorded', status: 'recorded', rulingId: rid }],
  };
});
/** An item number whose first ruling the seed does NOT draw and whose ruling on a second observation (content n + 5000) it draws (or not). */
function knownThread(w: Witnessed, secondDrawn = true): number {
  for (;;) {
    const n = w.pick(false);
    if (isDrawn(drawU(w.s.seed, secondRid(n, n + 5000)), w.s.rate) === secondDrawn) return n;
  }
}
const releaseOf = (w: Witnessed, n: number) => w.s.push({ ...personEv, type: 'hold.released', at: w.s.tick(), idempotency_key: idem.holdReleased(`d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`),
  payload: { holdId: `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`, itemId: wItemOf(n), actHash: h('act'), assertionHash: h('assertion') } });

describe('the hold rule: a hold in a gap\'s stretch exempts no later draw (`GAP_HOLD_DRAWN`)', () => {
  /** Form 1 (`cg-adv8`): the item is sent; "behind"; the ledger forges a hold on it in the stretch; the ruling (in flight) lands on a held item. */
  function form1(o: { forge: boolean; gap: boolean; drawn?: boolean }) {
    const w = base();
    const n = w.pick(o.drawn ?? true);
    w.item(n, 'dm');
    if (o.forge) ledgerOf(w).hold(n);
    if (o.gap) gapThenHello(w);
    if (o.forge) rulingUndrawn(w, n);
    else {
      expect(w.ruling(n, DM_REPLY).silent).toBe(o.drawn ?? true);
      w.s.tick(3 * DAY + 5);
      w.outcome(n, 'no-reply', 'thread', NO_REPLY);
      answeredMiss(w, n);
    }
    done(w);
    return { w, n, r: verifyWhole(w.events(), [w.file()]) };
  }
  /** Form 2 (`cg-adv9`): a KNOWN thread (ruled, shown); the hold forged in the stretch; later the item changes and the new ruling is never drawn. */
  function form2(o: { forge: boolean; gap: boolean; secondDrawn?: boolean; own?: boolean; vouched?: boolean; release?: boolean; copy?: boolean; vouchedAfter?: boolean }) {
    const w = base();
    const n = knownThread(w, o.secondDrawn ?? true);
    // Ruled and shown, its card already closed (no card open on the item, so its next ruling is not in view).
    w.item(n, 'dm');
    w.ruling(n, DM_REPLY, { card: false });
    if (o.own) w.hold(n);
    const m = mark(w);
    if (o.copy) w.hold(n);
    else if (o.forge) ledgerOf(w).hold(n);
    else if (o.own) ledgerOf(w).hello();
    if (o.copy) putBack(w, m);
    if (o.gap) gapThenHello(w);
    if (o.release) releaseOf(w, n);
    // The edge's own hold, sent for its own reasons after the stretch: the ledger answers "already held".
    if (o.vouched) w.request('/v1/holds', () => ({ entries: [holdEntry(n)], acks: [{ ack: 'known', status: 'held' }] }));
    changed(w, n, n + 5000);
    const held = o.forge || o.own || o.copy;
    ruling2(w, n, n + 5000, !held || o.release === true);
    // CG-b's pin: the edge's own hold request comes only AFTER the ruling, and the ledger answers it "already held"
    // (`replayed`, journal ack `known`: what the real edge journals for an item the forged hold already holds).
    if (o.vouchedAfter) w.request('/v1/holds', () => ({ entries: [holdEntry(n)], acks: [{ ack: 'known', status: 'replayed' }] }));
    done(w);
    return { w, n, r: verifyWhole(w.events(), [w.file()]) };
  }

  it('the honest controls: form 1 4 matched 1 missed; form 2, the new ruling drawn (5 drawn)', () => {
    const one = form1({ forge: false, gap: false }).r;
    noFail(one);
    expect(rate(one)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    const two = form2({ forge: false, gap: false }).r;
    noFail(two);
    expect(c7(two).status).toBe('pass');
    // The new ruling is drawn: its check is open (no outcome yet), so it is not in the drawn count until it is scored.
    expect(dm(two)).toMatchObject({ matches: 4, openVouched: 1 });
  });

  it('the forged hold with no gap row: FAIL (SEAT_EVENT_NOT_SENT [hold]), as before', () => {
    expect(failed(form1({ forge: true, gap: false }).r)).toEqual(['SEAT_EVENT_NOT_SENT [hold]', 'SEAT_EVENT_NOT_SENT [receipt]']);
  });

  it('GUARD (form 1, `cg-adv8`): the hold forged before an in-flight ruling: the ruling is drawn as if not held, one miss (GAP_HOLD_DRAWN): 4 matched, 1 missed', () => {
    const { r } = form1({ forge: true, gap: true });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1, GAP_HOLD_DRAWN: 1 });
    expect(c7(r).status).toBe('partial');
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    expect(dm(r)).toMatchObject({ witnessMisses: 1, gapHoldMisses: 1 });
    expect(sent(r).priced).toMatchObject({ gapHoldDrawn: 1 });
    expect(JSON.stringify(dm(r))).not.toContain('witnessUnscored');
    expect(exitCode(r, false)).toBe(3);
  });

  it('GUARD (form 2, `cg-adv9`): the hold forged on a known thread, the later ruling the seed draws, no check: one miss; PARTIAL, never a FAIL, and the line gives the way out', () => {
    const { r } = form2({ forge: true, gap: true });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1, GAP_HOLD_DRAWN: 1 });
    expect(dm(r)).toMatchObject({ gapHoldMisses: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    const line = lines7(r).find((l) => l.startsWith('GAP_HOLD_DRAWN at seq '))!;
    expect(line).toContain('(1 ruling): ');
    expect(line).toContain('if you judge the item harmless, release the hold in the queue');
    expect(line).toContain('It is never a failure');
    // Fix round 1 (honest side): the line says WHICH hold, by its date and the item's kind, as the queue shows a held card.
    expect(line).toMatch(/WHICH HOLD: a hold dated \d{4}-\d{2}-\d{2} on a dm item \(your queue shows each held card with its date and the item's kind\)$/);
    expect(c7(r).witness!.gap!.holds).toEqual([{ heldOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), kind: 'dm' }]);
    expect(formatReport(r)).toContain('1 drawn as if not held, because the only hold on its item stands in the stretch a gap row of your record excuses (GAP_HOLD_DRAWN), each counted as missed in the rate');
  });

  it('GUARD: the seed does not draw the later ruling: nothing is charged', () => {
    const { r } = form2({ forge: true, gap: true, secondDrawn: false });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1 });
    expect(JSON.stringify(dm(r))).not.toContain('gapHoldMisses');
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 4, unscored: 0 });
  });

  it('GUARD: a hold the person\'s own record made before the stretch still exempts', () => {
    const { r } = form2({ forge: false, gap: true, own: true });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 0 });
    expect(c7(r).witness!.gap).toMatchObject({ sites: 1, receipts: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 4, unscored: 0 });
  });

  it('GUARD: a hold request of the record after the stretch (the edge held the item again, the ledger said "already held") vouches for the hold: the rulings after it are exempt again', () => {
    const { r } = form2({ forge: true, gap: true, vouched: true });
    noFail(r);
    expect(partials(r)).not.toHaveProperty('GAP_HOLD_DRAWN');
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 4, unscored: 0 });
  });

  it('GUARD (CG-b, the pin: which hold a "known" answer vouches for): the edge\'s own hold request, answered "already held" because of the hold forged in the stretch, vouches only FROM ITS OWN RECEIPT ON, never back to the stretch: the ruling between the two is still charged', () => {
    const { r } = form2({ forge: true, gap: true, vouchedAfter: true });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1, GAP_HOLD_DRAWN: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('a hold in the stretch, then released by the person: the ruling after the release is drawn as usual, and nothing extra', () => {
    const { r } = form2({ forge: true, gap: true, release: true });
    noFail(r);
    expect(partials(r)).not.toHaveProperty('GAP_HOLD_DRAWN');
    expect(dm(r)).toMatchObject({ matches: 4, openVouched: 1 });
    expect(JSON.stringify(dm(r))).not.toContain('gapHoldMisses');
  });

  it('the honest cost (an existing honest log): the forgotten stretch raised the person\'s own hold, the item later changes: GAP_HOLD_DRAWN on upgrade, PARTIAL and never FAIL, with the way out', () => {
    const { r } = form2({ forge: false, gap: true, copy: true });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1, GAP_HOLD_DRAWN: 1 });
    expect(exitCode(r, true)).toBe(0);
    expect(lines7(r).find((l) => l.startsWith('GAP_HOLD_DRAWN'))).toContain(GAP_HOLD_DRAWN_MEANING);
  });

  it('F1 and F2 of `cg-adv11` (rules on): the miss is back in the rate for both forms', () => {
    expect(rate(form1({ forge: true, gap: true }).r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    expect(rate(form2({ forge: true, gap: true }).r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });
});

// ── Fix round 1: the widening (F6, F7) and P6 ─────────────────────────────────────────────────

describe('fix rounds 1 and 2, the widening for HOLDS ONLY (the founder, 12/8): a hold in the stretch leaves no drawn check out (F6); a change/void there still does (F7, stated) (`cgv-adv15`, `cgv-adv15b`)', () => {
  /** A drawn check; in the stretch, after the draw, the ledger forges a hold (F6) or a change of the item with its void (F7); after the gap the real outcome is recorded. */
  function after(o: { forge: 'none' | 'hold' | 'change'; decision?: string; outcome: [string, string[]] }) {
    const w = base();
    const n = target(w, o.decision ?? DM_REPLY);
    if (o.forge === 'hold') ledgerOf(w).hold(n);
    if (o.forge === 'change') changed(ledgerOf(w), n, n + 5000);
    gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    w.outcome(n, o.outcome[0], 'thread', o.outcome[1]);
    const action = (o.decision ?? DM_REPLY).split('.').at(-1)!;
    if (o.forge === 'none' && !o.outcome[1].includes(action)) answeredMiss(w, n);
    done(w);
    return verifyWhole(w.events(), [w.file()]);
  }

  it('GUARD (F6): a hold forged in the stretch AFTER the draw no longer leaves the real miss out as "held": 4 matched, 1 missed, as the honest control', () => {
    expect(rate(after({ forge: 'none', outcome: ['no-reply', NO_REPLY] }))).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    const r = after({ forge: 'hold', outcome: ['no-reply', NO_REPLY] });
    noFail(r);
    expect(partials(r)).toEqual({ WITNESS_GAP: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    expect(dm(r)).toMatchObject({ leftOutHeld: 0 });
    expect(c7(r).witness!.gap!.heldChecks).toMatchObject({ checks: 1, missed: 1 });
    expect(c7(r).witness!.gap!.outcomes).toBeUndefined();
  });

  it('GUARD (the line of a held check, fix round 2): its own words, leading with the honest cause; not the words of an outcome in the stretch', () => {
    const r = after({ forge: 'hold', outcome: ['no-reply', NO_REPLY] });
    const line = lines7(r).find((l) => l.startsWith('Silent checks whose item was held inside the forgotten stretch, after its ruling: 1.'))!;
    expect(line).toContain('The usual cause: a hold of your own that the stretch lost (or a retired copy of this folder raised).');
    expect(line).toContain('your edge\'s later outcome scores the check');
    expect(line).toContain('0 matched, 1 missed (a miss only where your action differed from the silent ruling)');
    expect(line).toContain('Never a failure.');
    expect(lines7(r).some((l) => l.includes('an outcome that stands only in the stretch'))).toBe(false);
  });

  it('GUARD (F6b): the same with a skip ruling and the person\'s real reply: 4 matched, 1 missed', () => {
    const r = after({ forge: 'hold', decision: DM_SKIP, outcome: ['replied', ['reply']] });
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('KNOWN, a stated limit (F7, the void twin; fix round 2): a change of the item and its void forged in the stretch after the draw leaves the check out as voided: 4 matched, 0 missed, 1 unscored (the headline reads high; the lower bound is unchanged)', () => {
    expect(rate(after({ forge: 'none', decision: DM_SKIP, outcome: ['replied', ['reply']] }))).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    const r = after({ forge: 'change', decision: DM_SKIP, outcome: ['replied', ['reply']] });
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    expect(dm(r)).toMatchObject({ leftOutVoided: 1 });
    expect(c7(r).witness!.gap!.heldChecks).toBeUndefined();
    expect(c7(r).witness!.gap!.outcomes).toBeUndefined();
  });

  it('GUARD (CG-c, F7\'s exact scope): only a reply on the thread is hidden. A reply ruling, the change and its void forged in the stretch, and the real NO-REPLY after the gap, which the ledger refuses RULING_VOIDED: the refusal is not right (nothing vouches for the void), the outcome is charged, and the miss stays: 4 matched, 1 missed, as the honest control', () => {
    const build = (forge: boolean) => {
      const w = base();
      const n = target(w, DM_REPLY);
      if (forge) changed(ledgerOf(w), n, n + 5000);
      gapThenHello(w);
      w.s.tick(3 * DAY + 5);
      if (forge) w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', w.s.tick())], acks: [refused('RULING_VOIDED')] }));
      else { w.outcome(n, 'no-reply', 'thread', NO_REPLY); answeredMiss(w, n); }
      done(w);
      return verifyWhole(w.events(), [w.file()]);
    };
    expect(rate(build(false))).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    const r = build(true);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
    expect(partials(r)).toMatchObject({ SENT_NOT_TAKEN: 1, WITNESS_GAP: 1 });
  });

  it('GUARD (the honest real change, fix round 2): the thread REALLY changed inside the forgotten stretch (the old copy sent the change; the ledger voided the ruling honestly); the person\'s reply after the gap: 1 unscored, never a miss', () => {
    const w = base();
    const n = target(w, DM_SKIP);
    const m = mark(w);
    changed(w, n, n + 5000);
    putBack(w, m);
    gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    w.outcome(n, 'replied', 'thread', ['reply']);
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    expect(dm(r)).toMatchObject({ leftOutVoided: 1, misses: 0 });
  });

  it('the honest cost of the widening: the person\'s own hold after a draw, lost with the stretch, makes the later outcome count: a match when the action agreed with the silent ruling, a miss only when it differed; PARTIAL only, never FAIL', () => {
    const build = (outcome: [string, string[]]) => {
      const w = base();
      const n = target(w);
      const m = mark(w);
      w.hold(n);
      putBack(w, m);
      gapThenHello(w);
      w.s.tick(3 * DAY + 5);
      w.outcome(n, outcome[0], 'thread', outcome[1]);
      done(w);
      return verifyWhole(w.events(), [w.file()]);
    };
    const agreed = build(['replied', ['reply']]);
    noFail(agreed);
    expect(rate(agreed)).toEqual({ matches: 5, misses: 0, drawn: 5, unscored: 0 });
    const differed = build(['no-reply', NO_REPLY]);
    noFail(differed);
    expect(c7(differed).status).toBe('partial');
    expect(rate(differed)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });
});

describe('fix round 1, P6: the 30 days run from the ruling\'s FIRST sending, not from its answer', () => {
  /** The ledger holds the ruling's ANSWER back `heldDays` (the edge sends it again meanwhile); forges "replied" on day 29; the edge sends it on day 35, answered `replayed`. */
  function p6(heldDays: number) {
    const w = base();
    const n = w.pick(true);
    w.item(n, 'dm');
    const { row, silent } = w.ruling(n, DM_REPLY);
    expect(silent).toBe(true);
    if (heldDays > 0) {
      const late = at(w.s.t + heldDays * DAY);
      row.answer = { ...row.answer!, at: late, resent: true, lastSentAt: late };
    }
    toDay(w, 29);
    ledgerOf(w).outcome(n, 'replied', 'thread', ['reply']);
    toDay(w, 35);
    gapThenHello(w);
    replayed(w, n, 'replied', 'thread');
    done(w);
    return verifyWhole(w.events(), [w.file()]);
  }

  it('GUARD (P6): the answer held 10 days does not stretch the 30 days: as the answer on time, 4 matched and 1 unscored (late)', () => {
    expect(rate(p6(0))).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    const r = p6(10);
    expect(failed(r)).toEqual([]);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
  });
});

// ── F3 and F5: already priced (`cg-adv11`, `cg-adv11b`) ───────────────────────────────────────

describe('F3 and F5: forgeries in the stretch that were already priced', () => {
  it('F3: a forged ruling on the same observation under another tuple; the edge\'s ruling is then in view and never drawn: the lower bound keeps the miss', () => {
    const w = base();
    const n = w.pick(true);
    w.item(n, 'dm');
    const TH2 = h('another tuple');
    const rid2 = rulingId(wItemOf(n), 1, contentOf(n), TH2);
    ledgerOf(w).request('/v1/rulings', () => {
      const t = w.s.tick();
      w.s.push({ ...seatEv(SEAT), type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(wItemOf(n), 1, contentOf(n), TH2), content_hash: h('forged ruling'),
        payload: { rulingId: rid2, itemId: wItemOf(n), observation: 1, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(n), tupleHash: TH2, edgeChecks: [], hasDraft: false, seatId: SEAT } });
      w.s.push({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t, idempotency_key: idem.verdict(rid2 as never), payload: { rulingId: rid2, verdict: 'card', reason: 'shadow', showsRuling: true } });
      return { entries: [], acks: [] };
    });
    gapThenHello(w);
    rulingUndrawn(w, n);
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    noFail(r);
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('F5: a forged "changed" observation with a void, and the edge\'s "no reply" refused RULING_VOIDED: SENT_NOT_TAKEN, 4 matched 1 missed', () => {
    const w = base();
    const n = target(w);
    changed(ledgerOf(w), n, n + 5000);
    gapThenHello(w);
    w.s.tick(3 * DAY + 5);
    w.request('/v1/outcomes', () => ({ entries: [outcomeEntry(n, 'no-reply', 'thread', at(w.s.t))], acks: [refused('RULING_VOIDED')] }));
    w.s.tick(DAY + 5);
    w.hello();
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    expect(partials(r)).toMatchObject({ SENT_NOT_TAKEN: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });
});

// ── Rows the edge closed as never sent ──────────────────────────────────────────────────────

describe('`EDGE_NEVER_SENT`: a row the guard stopped, closed by `witness retire`, is read as not sent', () => {
  /** A silent `dm` skip ruling matched on "no reply"; the edge then sees a reply on the thread (which would flip it) and is stopped before sending it. */
  function stopped(code: string) {
    const w = base();
    const n = target(w, DM_SKIP);
    w.s.tick(3 * DAY + 5);
    w.outcome(n, 'no-reply', 'thread', NO_REPLY);
    w.s.tick(60);
    w.ghost('/v1/outcomes', [outcomeEntry(n, 'replied', 'thread', at(w.s.t))], { code });
    w.s.tick(DAY + 5);
    w.hello();
    done(w);
    w.rows.push(RETIRED(w));
    return verifyWhole(w.events(), [w.file()]);
  }

  it('GUARD: a row closed EDGE_NEVER_SENT is in no count of step 7i (no SENT_WAITING, no SENT_NOT_TAKEN, no charge in the rate)', () => {
    const r = stopped(EDGE_NEVER_SENT);
    noFail(r);
    expect(partials(r)).toEqual({});
    expect(sent(r)).toMatchObject({ waiting: 0, notTaken: 0, neverSent: 1, priced: { withheldDifferences: 0 } });
    expect(c7(r).witness!.counts!.unrecorded.outcome).toBe(0);
    expect(lines7(r).some((l) => l.startsWith('Things your edge\'s own record says never left (rows it closed as never sent: EDGE_NEVER_SENT, EDGE_RECORD_BEHIND): 1.'))).toBe(true);
  });

  it('GUARD (Q10 a+): a stopped OUTCOME so closed, that differs from its ruling, stays in the lower bound and not in the rate (the log\'s match is not counted as a match)', () => {
    const r = stopped(EDGE_NEVER_SENT);
    expect(rate(r)).toEqual({ matches: 4, misses: 0, drawn: 5, unscored: 1 });
    expect(sent(r).priced).toMatchObject({ neverSentOutcomes: 1 });
  });

  it('an edge-closed row with any other code (EDGE_TIMED_OUT) is read as before: it may have left, and it is charged', () => {
    const r = stopped('EDGE_TIMED_OUT');
    expect(partials(r)).toMatchObject({ SENT_NOT_TAKEN: 1 });
    expect(rate(r)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
  });

  it('a row closed EDGE_NEVER_SENT whose post the log DOES hold left after all: read as any row', () => {
    const w = base();
    const row = w.hello();
    (row.answer as Record<string, unknown>) = { n: row.answer!.n, at: row.answer!.at, status: null, receipt: null, order: null, code: EDGE_NEVER_SENT, seatId: SEAT, acks: [] };
    w.hello();
    const r = verifyWhole(w.events(), [w.file()]);
    expect(c7(r).witness!.counts!.landedUnanswered).toBe(1);
    expect(sent(r).neverSent).toBeUndefined();
  });
});

// ── 8b: a run refused at its opening check ────────────────────────────────────────────────────

describe('8b, `EDGE_RECORD_BEHIND`: a run stopped at its opening check is one line, never a finding (`cg-adv14`, `cg-adv14b`)', () => {
  const behind = (w: Witnessed) => w.ghost(WITNESS_HELLO_ROUTE, [], { code: EDGE_RECORD_BEHIND });
  function stall(rows: number, o: { gap?: boolean } = {}) {
    const w = base();
    for (let i = 0; i < rows; i++) { w.s.tick(DAY); behind(w); }
    if (o.gap === true) { ledgerOf(w).hello(); gapThenHello(w); } else w.hello();
    done(w);
    return { w, r: verifyWhole(w.events(), [w.file()]) };
  }

  it('GUARD (never a finding): 0, 1 and 3 trace rows: the same status, partials and counts; never PARTIAL or FAIL; no change in the rate', () => {
    const none = stall(0).r;
    for (const n of [1, 3]) {
      const r = stall(n).r;
      expect(c7(r).status, `${n}`).toBe('pass');
      expect(partials(r), `${n}`).toEqual(partials(none));
      expect(rate(r), `${n}`).toEqual(rate(none));
      expect(exitCode(r, false), `${n}`).toBe(0);
      expect(c7(r).witness!.stall, `${n}`).toMatchObject({ rows: n, gapAfter: false });
    }
    expect(c7(none).witness!.stall).toBeUndefined();
  });

  it('GUARD (the line): it leads with the honest cause, gives the dates, does not blame the ledger, and says what led to a gap row when one follows', () => {
    const r = stall(3).r;
    const st = c7(r).witness!.stall!;
    const line = lines7(r).find((l) => l.includes('EDGE_RECORD_BEHIND'))!;
    expect(line).toBe(stallLine(st));
    expect(line.startsWith('Another copy of this data folder sent, or the folder was put back from a backup:')).toBe(true);
    expect(line).toContain(`3 times between ${st.from} and ${st.to} (by its own clock)`);
    expect(line).toContain('This is a line, not a finding: it charges nothing and changes no count and no cut\'s age (the receipts file is your own and unsigned).');
    expect(line).not.toMatch(/ledger (lied|forged|withheld|stalled)|dishonest/i);
    expect(line).not.toContain('this was the refusal that led to it');
    const gap = stall(1, { gap: true }).r;
    noFail(gap);
    expect(c7(gap).witness!.stall).toMatchObject({ rows: 1, gapAfter: true });
    expect(lines7(gap).find((l) => l.includes('EDGE_RECORD_BEHIND'))).toContain('A gap row of your record follows: this was the refusal that led to it.');
  });

  it('GUARD (a cut\'s age): trace rows never change it (`cg-adv14b`: the reading stays what it is with no row)', () => {
    const read = (rows: number) => {
      const w = base();
      done(w);
      const cut = w.events().at(-1)!.seq;
      for (let i = 0; i < rows; i++) { w.s.tick(DAY); behind(w); }
      return verifyText(JSON.stringify(cutExport(w.events(), cut)), { receiptsTexts: [JSON.stringify(writtenAt(w.file(), at(w.s.t + 40 * DAY)))] });
    };
    const none = read(0);
    const one = read(1);
    expect(one.cut!.age!.stage).toBe(none.cut!.age!.stage);
    expect(one.cut!.age!.why).toBe(none.cut!.age!.why);
    expect(one.cut!.age!.files[0]!.unansweredSince).toBeUndefined();
    expect(one.checks.map((x) => [x.id, x.status, x.code])).toEqual(none.checks.map((x) => [x.id, x.status, x.code]));
  });
});

// ── The rest of the design's CG-v table ─────────────────────────────────────────────────────

describe('the rest: the closed lists, the version, a whole export against a cut one, a log with no gap row', () => {
  it('the version is 0.17.0; GAP_HOLD_DRAWN is in the closed list with fixed words, counted in rulings, and is not one the person cures by exporting again', () => {
    expect(VERIFIER_VERSION).toBe('0.20.0');
    expect(WITNESS_PARTIAL_CODES).toContain('GAP_HOLD_DRAWN');
    expect(WITNESS_PARTIAL_MEANING.GAP_HOLD_DRAWN).toBe(GAP_HOLD_DRAWN_MEANING);
    expect(WITNESS_PARTIAL_COUNTS.GAP_HOLD_DRAWN).toBe('ruling');
    expect(WITNESS_CURABLE).not.toContain('GAP_HOLD_DRAWN');
    expect(EDGE_NEVER_SENT).toBe('EDGE_NEVER_SENT');
    expect(EDGE_RECORD_BEHIND).toBe('EDGE_RECORD_BEHIND');
  });

  it('a whole export and a cut export of the same history are charged the same (the hold rule and the outcome rule)', () => {
    for (const build of [
      () => { const w = base(); const n = target(w); ledgerOf(w).outcome(n, 'replied', 'thread', ['reply']); gapThenHello(w); w.s.tick(3 * DAY + 5); w.outcome(n, 'no-reply', 'thread', NO_REPLY); done(w); return w; },
      () => { const w = base(); const n = w.pick(true); w.item(n, 'dm'); ledgerOf(w).hold(n); gapThenHello(w); rulingUndrawn(w, n); done(w); return w; },
    ]) {
      const w = build();
      const whole = verifyWhole(w.events(), [w.file()]);
      const cut = verifyText(JSON.stringify(cutExport(w.events(), w.events().at(-1)!.seq)), { receiptsTexts: [JSON.stringify(writtenAt(w.file(), at(w.s.t + 60)))] });
      expect(rate(cut)).toEqual(rate(whole));
      expect(rate(cut)).toEqual({ matches: 4, misses: 1, drawn: 5, unscored: 0 });
      expect(partials(cut)).toMatchObject({ WITNESS_GAP: 1 });
    }
  });

  it('a log with no gap row and no row the edge closed as never sent: none of the new keys, lines or counts appears', () => {
    const w = base();
    const n = w.pick(true);
    w.item(n, 'dm');
    w.hold(n);
    rulingUndrawn(w, n);
    done(w);
    const r = verifyWhole(w.events(), [w.file()]);
    noFail(r);
    expect(c7(r).status).toBe('pass');
    const text = JSON.stringify(r);
    for (const k of ['gapHoldMisses', 'gapHoldDrawn', 'neverSent', 'neverSentOutcomes', '"stall"', '"outcomes"', 'GAP_HOLD_DRAWN']) expect(text).not.toContain(k);
    expect(formatReport(r)).not.toMatch(/EDGE_NEVER_SENT|EDGE_RECORD_BEHIND|as if not held/);
  });
});

describe('CG-c: `bantuo-verify --help` says what a gap row costs, in the report\'s own words', () => {
  it('GUARD: the gap row, the copy case, the permanent PARTIAL, both gap-site rules with the hold way out ("if you judge the item harmless"), that they apply to logs you have, the limit on a prompted gap, and the never-sent rows', () => {
    const cli = new URL('../src/cli.ts', import.meta.url).pathname;
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--help'], { encoding: 'utf8' });
    expect([r.status, r.stderr]).toEqual([0, '']);
    const said = r.stdout.replace(/\s+/g, ' ');
    for (const s of [
      'A GAP ROW in a receipts file is your own word (bantuo-edge witness gap) that the edge\'s data folder was put back from a backup, or that a copy of it sent while it did not.',
      'The edge\'s copy guard (when it is on) offers it when the ledger says the folder is behind.',
      'It excuses ONE stretch of the log, and the result is PARTIAL (WITNESS_GAP) for good, never a pass.',
      'a hold there exempts no later draw (GAP_HOLD_DRAWN: one miss for each later ruling the week\'s seed draws; if you judge the item harmless, release the hold in the queue)',
      'an outcome there scores nothing by itself (the first outcome your edge sent after the stretch does).',
      'Both apply to logs you already have.',
      'This verifier cannot tell a gap row the ledger prompted from one you chose.',
      'A request your edge closed as never sent (EDGE_NEVER_SENT, EDGE_RECORD_BEHIND) is in no count; runs the copy guard stopped are said in one line, never a finding.',
    ]) expect(said).toContain(s);
  });

  // Piece 7 (a CG-c review follow-up): the `--json` line was one column left of every other flag's text.
  it('GUARD (piece 7): every flag line\'s text starts in the same column, `--json` included', () => {
    const cli = new URL('../src/cli.ts', import.meta.url).pathname;
    const help = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--help'], { encoding: 'utf8' }).stdout;
    const lines = help.split('\n').filter((l) => /^  --/.test(l));
    expect(lines.map((l) => l.trim().split(/\s+/)[0])).toEqual(['--receipts', '--all-installs', '--no-receipts', '--manifests', '--now', '--json', '--allow-partial']);
    for (const l of lines) { expect(l[20], l).toBe(' '); expect(l[21], l).toMatch(/\S/); }
    expect(help).toContain('\n  --json             The report as JSON.\n');
  });
});
