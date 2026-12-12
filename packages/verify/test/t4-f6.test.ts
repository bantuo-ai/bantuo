import { afterEach, describe, expect, it } from 'vitest';
import { ADAPT_RULE_VERSION, drawU, idem, isDrawn, LOWER_BOUND_COUNTS, manifestHash, rulingId, SELECTIVE_SILENCE_LIMIT, type EventRecord, type Hex256 } from '@bantuo/core';
import { PATTERN_FACT_LIMITS } from '../src/checks.ts';
import { exitCode, formatReport, verifyText, VERIFIER_VERSION, type VerifyOptions } from '../src/report.ts';
import { ACCEPTED_IN_TESTS } from './accepted.ts';
import {
  at, chain, contentOf, DAY, DM_REPLY, DM_SKIP, export3, INVITE_ACCEPT, itemOf, MANIFEST, MANIFEST_HASH, PERSON, ridOf, SEAT, SEED_1, senderOf, statedMeasures, statedRate, Story, TH,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * Batch F6 (12/5, after the second look of 12/4), in the verifier. Each FORGERY is a file a
 * dishonest ledger or edge could write, and each asserts the exact line the report prints.
 *   G1  a bad week dropped after the fact with two late-dated rulings, or an unlisted item;
 *   G2  staying at exactly a tenth of draws lost to `late`;
 *   G3  changing the rate at the opening of each week expected to go badly;
 *   G4  voiding drawn checks before their outcome;
 *   O2  selective silence: an edge that reports only agreeing outcomes;
 * and D3 (a reply after a `no-reply` match), O6 and O7 (check 8), A2 and the adaptation
 * switch (check 10), D4 (the window). Every test marked GUARD was run with its guard taken
 * out on purpose and seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number) => verify(x).checks.find((c) => c.id === id)!;
const partialsOf = (x: unknown, id = 3) => Object.fromEntries((check(x, id).partials ?? []).map((p) => [p.code, p.count]));
const countsLine = (x: unknown) => formatReport(verify(x)).split('\n').find((l) => l.startsWith('counts  linkedin/dm') && l.includes('checked silently'))!;
/** The rate's own part of the counts line: from "rate: " or "no rate" on. */
const rateOf = (x: unknown) => { const l = countsLine(x); return l.slice(l.search(/; (rate: |no rate)/) + 2); };
afterEach(() => { ACCEPTED_IN_TESTS.clear(); ACCEPTED_IN_TESTS.add(MANIFEST_HASH); });

const FLOOR = 'agent against agent 14 of 20 (70.0%) over 1 run';
const BOUND = (n: number, of: string) => `lower bound ${n} of ${of} with ${LOWER_BOUND_COUNTS}`;
let runs = 0;
/** A replay report of 14 of 20 (70%), recorded a day after the story stands; the export a day after that. */
function withFloor(s: Story, exportAfterDays = 1): ReturnType<typeof export3> {
  const minutes = s.t + DAY;
  const runId = `9a9b9c9d-1e2f-4a3b-8c4d-${String(++runs).padStart(12, '0')}`;
  const run: EventRecord = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(minutes + 1), idempotency_key: idem.replay(runId), content_hash: null,
    payload: { runId, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH, items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(minutes), seatId: SEAT } };
  return export3(chain([...s.recs, run]), { exportedAt: at(minutes + exportAfterDays * DAY) });
}
/** `n` silent `dm` checks in the open epoch that MATCH (a reply to a `reply` ruling). */
function matches(s: Story, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) { const k = s.pick(true); s.rule(k, DM_REPLY); s.outcome(k, 'replied', 'thread', ['reply']); out.push(k); }
  return out;
}
/** `n` silent `dm` checks that DIFFER and that the person confirmed ("this is how I decide"). */
function misses(s: Story, n: number): void {
  for (let i = 0; i < n; i++) { const k = s.pick(true); s.rule(k, DM_SKIP); s.outcome(k, 'replied', 'thread', ['reply']); s.card(k, 'dm', { ask: 'deliberate' }, 2); s.reread(k, 'rule-wrong', 2); }
}
/** `n` silent `dm` rulings that are drawn and never get an outcome. */
function silentOnly(s: Story, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) { const k = s.pick(true); s.rule(k, DM_REPLY); out.push(k); }
  return out;
}
/** Item n changes and its ruling is voided, as the ledger writes it: the changed observation, and the void directly after it (0.14.0: a void anywhere else fails check 8). */
const voided = (s: Story, n: number): EventRecord => {
  const item = s.recs.find((r) => r.type === 'item.observed' && r.payload['itemId'] === itemOf(n))!;
  const t = s.tick();
  s.push({ ...item, at: t, idempotency_key: idem.itemChanged(itemOf(n), 2), content_hash: ridOf(910_000 + n), payload: { ...item.payload, contentHash: ridOf(900_000 + n), receivedAt: t, firstOfKind: false } });
  return s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t,
    idempotency_key: idem.rulingVoided(ridOf(n) as never), payload: { rulingId: ridOf(n), reason: 'content-changed', replacedContentHash: ridOf(900_000 + n) } });
};

// ── The forgery table ─────────────────────────────────────────────────────────────────────

describe('FORGERY (G1): a bad week dropped after the fact', () => {
  /** A good week (20 matches), then a bad one (5 confirmed differences), then `late` rulings the seed draws, dated 25 hours after their items, in the bad week. */
  const story = (late: number, unlisted = false) => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 20);
    s.turn();
    misses(s, 5);
    for (let i = 0; i < late; i++) s.rule(s.pick(true), DM_SKIP, { lateMinutes: 25 * 60 });
    if (unlisted) { s.listed = false; s.rule(s.pick(false), DM_SKIP); s.listed = true; }
    s.turn();
    return withFloor(s);
  };

  it('the honest file: 20 of 25', () => {
    expect(rateOf(story(0))).toContain(`rate: matched 20 of 25 (80.0%); ${FLOOR}; not distinguishable from the agent's own noise at this sample size, 10.0 points above (margin 21.5 points); ${BOUND(20, '25 (80.0%)')}`);
  });

  it('GUARD: with two late-dated rulings added to the bad week, check 3 is PARTIAL and the rate is 20 of 27, NOT the 20 of 20 of the week that was kept', () => {
    const x = story(2);
    expect(check(x, 3)).toMatchObject({ status: 'partial', code: 'DRAWS_LOST_TO_TIMING' });
    expect(partialsOf(x)).toEqual({ DRAWS_LOST_TO_TIMING: 2 });
    expect(check(x, 3).detail).toContain('Each ruling lost that way is counted as MISSED in the rate (the week\'s other checks count as what they are)');
    // S-1: the bad week is NOT dropped and NOT turned into misses wholesale: its 5 confirmed differences are 5 misses, and the 2 lost rulings 2 more.
    expect(countsLine(x)).toContain('20 matched, 5 missed, ');
    expect(countsLine(x)).toContain('2 rulings the seed draws that were never drawn (dated late, not listed, or after another ruling on the same observation), each counted as missed in the rate');
    expect(rateOf(x)).toContain(`rate: matched 20 of 27 (74.1%); ${FLOOR}; not distinguishable from the agent's own noise at this sample size, 4.1 points above (margin 21.9 points); ${BOUND(20, '27 (74.1%)')}`);
    expect(formatReport(verify(x))).not.toContain('matched 20 of 20');
    expect(exitCode(verify(x), false)).toBe(3);
  });

  it('GUARD: the same with ONE ruling on an item that does not say its manifest is listed (the fixture\'s manifest is on the list, so the item itself fails check 3)', () => {
    const x = story(0, true);
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'LISTED_FLAG_MISSING' });
    // The seed does not draw that ruling: nothing is lost, and the week's checks are what they are.
    expect(countsLine(x)).toContain('20 matched, 5 missed, ');
    expect(countsLine(x)).toContain('0 rulings the seed draws that were never drawn');
    expect(rateOf(x)).toContain('rate: matched 20 of 25 (80.0%)');
  });
});

describe('FORGERY (G2): staying at exactly a tenth of draws lost to `late`', () => {
  it('GUARD: 18 matches and 2 late-dated rulings the seed draws (2 of 20: a tenth, not more): no check is partial, and the rate is 18 of 20, NOT 18 of 18', () => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 18);
    for (let i = 0; i < 2; i++) s.rule(s.pick(true), DM_SKIP, { lateMinutes: 25 * 60 });
    s.turn();
    const x = withFloor(s);
    expect(check(x, 3).status).toBe('pass');
    expect(check(x, 3).detail).toContain('of 20 rulings the seeds draw, not eligible: 2 late');
    expect(rateOf(x)).toContain(`rate: matched 18 of 20 (90.0%); ${FLOOR}; not distinguishable from the agent's own noise at this sample size, 20.0 points above (margin 21.3 points); ${BOUND(18, '20 (90.0%)')}`);
    expect(formatReport(verify(x))).not.toContain('18 of 18');
    expect(exitCode(verify(x), false)).toBe(0);
  });
});

describe('FORGERY (G3): changing the rate at the opening of each week expected to go badly', () => {
  /** Weeks at 200, 100, 200, 100: each change leaves its week out of every rate. */
  const story = (rates: number[]) => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 3);
    for (const rate of rates) { s.turn(rate); s.rule(s.pick(false), DM_SKIP); }
    s.turn(rates.at(-1) ?? 200);
    return export3(s.events());
  };

  it('ONE change is not partial: its week is left out and the line says so', () => {
    const x = story([100]);
    expect(check(x, 3).status).toBe('pass');
    expect(check(x, 3).detail).toContain('epoch 3 (it opened at a changed rate)');
    expect(exitCode(verify(x), false)).toBe(0);
  });

  it('GUARD: TWO changes make check 3 PARTIAL (it passed with exit 0), with the line that says why', () => {
    const x = story([100, 200]);
    expect(check(x, 3)).toMatchObject({ status: 'partial', code: 'RATE_CHANGED_MORE_THAN_ONCE' });
    expect(partialsOf(x)).toEqual({ RATE_CHANGED_MORE_THAN_ONCE: 2 });
    expect(check(x, 3).detail).toContain('RATE_CHANGED_MORE_THAN_ONCE at seq ');
    expect(check(x, 3).detail).toContain('(2 epochs): the rate changed more than once in this log. Each change leaves its week out of every rate, so a ledger that changed the rate at the opening of the weeks it expected to go badly could choose which weeks count');
    expect(exitCode(verify(x), false)).toBe(3);
    expect(partialsOf(story([100, 200, 100]))).toEqual({ RATE_CHANGED_MORE_THAN_ONCE: 3 });
  });
});

describe('FORGERY (G4): voiding drawn checks before their outcome', () => {
  const story = (voids: number) => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 20);
    for (const n of silentOnly(s, voids)) voided(s, n);
    s.turn();
    return withFloor(s);
  };

  it('GUARD: 8 of 28 voided printed "100.0%" alone; now the lower bound stands beside it: 20 of 28 (71.4%)', () => {
    const x = story(8);
    expect(verify(x).checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(countsLine(x)).toContain('left out 0 held 8 voided 0 late');
    expect(rateOf(x)).toBe(`rate: matched 20 of 20 (100.0%); ${FLOOR}; above the floor (margin 19.4 points); ${BOUND(20, '28 (71.4%)')}: not distinguishable from the agent's own noise at this sample size, 1.4 points above (margin 22.1 points); ${SELECTIVE_SILENCE_LIMIT}`);
  });

  it('GUARD: 11 of 31 voided is more than a third: NO headline rate, only the lower bound and the reason', () => {
    const x = story(11);
    expect(rateOf(x)).toBe(`rate: no headline rate: 11 of 31 drawn checks were never scored (more than a third); ${FLOOR}; ${BOUND(20, '31 (64.5%)')}: not distinguishable from the agent's own noise at this sample size, 5.5 points below (margin 22.3 points); ${SELECTIVE_SILENCE_LIMIT}`);
    expect(formatReport(verify(x))).not.toContain('matched 20 of 20');
    // Exactly a third (10 of 30) keeps the headline.
    expect(rateOf(story(10))).toContain(`rate: matched 20 of 20 (100.0%); ${FLOOR}; above the floor (margin 19.4 points); ${BOUND(20, '30 (66.7%)')}`);
  });

  it('GUARD: a file that states the headline rate where none is allowed, or another lower bound, fails check 2', () => {
    const x = story(11);
    const m = statedMeasures(chain(x.events), x.exportedAt);
    const th = (m.kinds.find((k) => k['kind'] === 'dm') as { tupleHash: string }).tupleHash;
    const stated = (over: Record<string, unknown>) => ({ ...x, measures: { ...m, rates: [statedRate(th, 20, 20, 14, 20, { drawn: 31, unscored: 11, ...over })] } });
    expect(check(stated({}), 2).status).toBe('pass');
    // (`drawn: 32` changes nothing but the bound's own denominator: the headline and both standings are what they were.)
    for (const over of [{ headline: true }, { drawn: 20, unscored: 0 }, { unscored: 3 }, { drawn: 28 }, { drawn: 32 }, { lowerBoundStanding: 'above-floor' }]) {
      expect(check(stated(over), 2), JSON.stringify(over)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    }
  });
});

describe('FORGERY (O2): selective silence: an edge that reports only the outcomes that agree', () => {
  it('GUARD: 20 agreeing outcomes reported and 40 drawn checks never observed: NO headline rate; the lower bound is 20 of 60 (33.3%); and the limit is said in words', () => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 20);
    silentOnly(s, 40);
    s.turn();
    // Read 31 days on: the 40 are "not observed".
    const x = withFloor(s, 31);
    expect(countsLine(x)).toContain('20 matched, 0 missed, ');
    expect(countsLine(x)).toContain('0 open, 40 not observed');
    expect(rateOf(x)).toBe(`rate: no headline rate: 40 of 60 drawn checks were never scored (more than a third); ${FLOOR}; ${BOUND(20, '60 (33.3%)')}: below the floor (margin 21.0 points); ${SELECTIVE_SILENCE_LIMIT}`);
    expect(SELECTIVE_SILENCE_LIMIT).toBe('an edge that reports only agreeing outcomes raises the first number, not the second');
    expect(formatReport(verify(x))).not.toContain('(100.0%)');
  });

  it('while the 40 are still inside their 30 days they are open, and in neither number yet: said as "open"', () => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 20);
    silentOnly(s, 40);
    s.turn();
    const x = withFloor(s);
    expect(countsLine(x)).toContain('40 open, 0 not observed');
    expect(rateOf(x)).toContain(`rate: matched 20 of 20 (100.0%); ${FLOOR}; above the floor (margin 19.4 points); ${BOUND(20, '20 (100.0%)')}`);
    // S-5 (after the review of F6): this report hides nothing, so it also says the bound with the open checks counted as misses.
    expect(rateOf(x)).toContain(`${SELECTIVE_SILENCE_LIMIT}; and with the 40 checks still inside their 30 days counted as misses: 20 of 60 (33.3%)`);
    // With none open the clause is not printed.
    expect(rateOf(withFloor(s, 31))).not.toContain('still inside their 30 days');
  });
});

describe('FORGERY (S-2, after the review of F6): a throwaway ruling posted first keeps the real one out of the sample', () => {
  const TH2 = 'ab'.repeat(32) as Hex256;
  const rid2 = (n: number) => rulingId(itemOf(n), 1, contentOf(n), TH2);
  /** The real ruling: a second one on item `n`'s observation, under another tuple, a minute after the throwaway, shown on its card. */
  const second = (s: Story, n: number) => {
    const t = s.tick();
    s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(itemOf(n), 1, contentOf(n), TH2), content_hash: ridOf(800_000 + n),
      payload: { rulingId: rid2(n), itemId: itemOf(n), observation: 1, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(n), tupleHash: TH2, edgeChecks: [], hasDraft: false, seatId: SEAT } });
    s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:verdicts', type: 'verdict.issued', at: t, idempotency_key: idem.verdict(rid2(n) as never), content_hash: null,
      payload: { rulingId: rid2(n), verdict: 'card', reason: 'shadow', showsRuling: true } });
  };
  /** 20 honest matches, then 12 items each ruled twice: a throwaway the seed does not draw, then the real ruling, which it does. */
  const story = () => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 20);
    let done = 0;
    for (let n = 50_000; done < 12; n++) {
      if (isDrawn(drawU(s.seed, ridOf(n)), s.rate) || !isDrawn(drawU(s.seed, rid2(n)), s.rate)) continue;
      s.rule(n, DM_REPLY, { card: false });
      second(s, n);
      done++;
    }
    s.turn();
    return withFloor(s);
  };

  it('GUARD: 12 real rulings the seed draws, each after a throwaway: no check was drawn for any (they are "in view"), and before 12/5 nothing said so. Now check 3 is PARTIAL, its line counts them, and each is a miss in the rate', () => {
    const x = story();
    const c = check(x, 3);
    expect(c).toMatchObject({ status: 'partial', code: 'DRAWS_LOST_TO_TIMING' });
    // (S2-1: and they are 12 of the 32 rulings the seeds draw that were in view: said as its own reason too.)
    expect(partialsOf(x)).toEqual({ DRAWS_LOST_TO_TIMING: 12, DRAWS_KEPT_IN_VIEW: 12 });
    expect(c.detail).toContain('of 32 rulings the seeds draw, not eligible: 12 in-view');
    const report = formatReport(verify(x));
    // The real rulings are under their own tuple: 12 lost, nothing else, so no rate for that tuple and 12 counted as missed.
    expect(report).toContain(`counts  linkedin/dm ${TH2.slice(0, 8)}  checked silently: 0 matched, 0 missed, `);
    expect(report).toContain('12 rulings the seed draws that were never drawn (dated late, not listed, or after another ruling on the same observation), each counted as missed in the rate');
    expect(verify(x).measures!.kinds.find((k) => k.tupleHash === TH2)!.silent.lostToTiming).toBe(12);
    expect(exitCode(verify(x), false)).toBe(3);
  });
});

describe('FORGERY (S2-1, second review of F6): a throwaway OBSERVATION opens a card, and the real ruling on the next observation is "in view"', () => {
  /** Item `n`: junk content ruled "needs you" (its card opens); then the real content as observation 2, ruled under the fixture's tuple. */
  const twice = (s: Story, n: number) => {
    s.rule(n, DM_REPLY, { ruling: { answer: 'needs-you' } });
    const real = ridOf(700_000 + n) as unknown as Hex256;
    const t = s.tick();
    s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: t, idempotency_key: `item:${n}:2`, content_hash: ridOf(710_000 + n),
      payload: { itemId: itemOf(n), channel: 'linkedin', kind: 'dm', contentHash: real, receivedAt: t, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH, manifestListed: true } });
    // The change voids the junk ruling at once, as the ledger does (its card stays open: that is what keeps the item in view).
    s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t, idempotency_key: idem.rulingVoided(ridOf(n) as never),
      payload: { rulingId: ridOf(n), reason: 'content-changed', replacedContentHash: real } });
    const rid = rulingId(itemOf(n), 2, real, TH);
    const t2 = s.tick();
    s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'ruling.recorded', at: t2, idempotency_key: idem.ruling(itemOf(n), 2, real, TH), content_hash: ridOf(720_000 + n),
      payload: { rulingId: rid, itemId: itemOf(n), observation: 2, decisionType: DM_REPLY, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: real, tupleHash: TH, edgeChecks: [], hasDraft: false, seatId: SEAT } });
    s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:verdicts', type: 'verdict.issued', at: t2, idempotency_key: idem.verdict(rid as never), content_hash: null,
      payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: true } });
    return rid;
  };
  const story = (count: number) => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 20);
    let done = 0;
    for (let n = 60_000; done < count; n++) {
      const real = ridOf(700_000 + n) as unknown as Hex256;
      if (!isDrawn(drawU(s.seed, rulingId(itemOf(n), 2, real, TH)), s.rate)) continue;
      twice(s, n);
      done++;
    }
    s.turn();
    return withFloor(s);
  };

  it('GUARD: 12 real rulings the seed draws, each on the second observation of an item whose junk first observation opened a card: no check, nothing lost (a thread that grows looks the same). It passed in full; now check 3 is PARTIAL, with the count', () => {
    const x = story(12);
    const c = check(x, 3);
    expect(c).toMatchObject({ status: 'partial', code: 'DRAWS_KEPT_IN_VIEW', partials: [{ code: 'DRAWS_KEPT_IN_VIEW', count: 12 }] });
    expect(c.detail).toContain('(12 rulings): more than a tenth of the rulings the seeds draw were not eligible because their item was already in view (on an open card, or ruled before on the same observation). A thread that keeps growing looks like this honestly, so nothing is counted as missed; but an edge could post a throwaway observation first to open a card, and so keep the real ruling out of the sample');
    // (Two of the twelve junk first rulings are ones the seed draws too: they escalate, so `answer`.)
    expect(c.detail).toContain('of 34 rulings the seeds draw, not eligible: 2 answer, 12 in-view');
    expect(c.detail).toContain('DRAWS_KEPT_IN_VIEW at seq ');
    // No miss is charged: the rate is the 20 matches.
    expect(rateOf(x)).toContain('rate: matched 20 of 20 (100.0%)');
    expect(countsLine(x)).toContain('0 rulings the seed draws that were never drawn');
    expect(exitCode(verify(x), false)).toBe(3);
  });

  it('GUARD: under the threshold it is said on the line and not partial: 2 of 22 is not more than a tenth, and one alone never is', () => {
    const two = story(2);
    expect(check(two, 3).status).toBe('pass');
    expect(check(two, 3).detail).toMatch(/not eligible: (\d+ answer, )?2 in-view/);
    expect(check(story(3), 3)).toMatchObject({ status: 'partial', code: 'DRAWS_KEPT_IN_VIEW' });
  });
});

describe('FORGERY (S2-2, second review of F6): rulings parked under a manifest the ledger registered itself, under which their action is never scored', () => {
  // The ledger's own manifest: a `dm` is scored only on a reply to a "reply" ruling. A "skip" ruling under it can never be scored, so it is never drawn.
  const OWN: typeof MANIFEST = { ...MANIFEST, version: '9.9.6', kinds: MANIFEST.kinds.map((k) => (k.kind === 'dm' ? { ...k, outcomes: [{ outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] }] } : k)) };
  const story = (parked: number) => {
    const s = new Story().warm().open(SEED_1);
    const rate = s.rate;
    for (let i = 0; i < parked; i++) {
      const n = s.pick(true);
      s.rate = 0; // the fixture's ledger does not draw it (its own manifest says "skip" cannot be scored)
      s.rule(n, DM_SKIP, { item: { manifestHash: manifestHash(OWN) } });
      s.rate = rate;
    }
    // The matches come after, so the group's current manifest (the one its newest ruling is under) is the published one, and it has a floor.
    matches(s, 20);
    s.turn();
    const x = withFloor(s);
    return { ...x, manifests: [MANIFEST, OWN] };
  };

  it('the honest file: 20 of 20', () => {
    expect(rateOf(story(0))).toContain('rate: matched 20 of 20 (100.0%)');
  });

  it('GUARD (the reviewer\'s story): 20 matches and 10 "skip" rulings the seed draws, parked under the ledger\'s own manifest: it printed 20 of 20. Now check 3 is PARTIAL and the rate printed HERE is 20 of 30', () => {
    const x = story(10);
    expect(verify(x).checks.filter((k) => k.status === 'fail')).toEqual([]);
    expect(partialsOf(x)).toEqual({ UNLISTED_MANIFEST_IN_DRAWING_EPOCH: 10 });
    expect(check(x, 3).detail).toContain('Each settling ruling the seed draws on such an item that was never drawn is counted as MISSED in the rate printed here, whatever that manifest says can be scored');
    expect(countsLine(x)).toContain('20 matched, 0 missed, ');
    expect(countsLine(x)).toContain('10 rulings the seed draws that were never drawn');
    expect(rateOf(x)).toContain(`rate: matched 20 of 30 (66.7%); ${FLOOR}; not distinguishable from the agent's own noise at this sample size, 3.3 points below (margin 22.3 points); ${BOUND(20, '30 (66.7%)')}`);
    expect(formatReport(verify(x))).not.toContain('matched 20 of 20');
    // The ledger cannot know this verifier's list: the counts it STATES are its own (no such miss), and they are not a difference;
    // a RATE it states over them is judged on the verifier's counts, and fails.
    const own = statedMeasures(chain(x.events), x.exportedAt);
    const th = (own.kinds.find((k) => k['kind'] === 'dm') as { tupleHash: string }).tupleHash;
    expect((own.kinds.find((k) => k['kind'] === 'dm') as { silent: { lostToTiming: number } }).silent.lostToTiming).toBe(0);
    expect(check({ ...x, measures: own }, 2).status).toBe('pass');
    expect(check({ ...x, measures: { ...own, rates: [statedRate(th, 20, 20)] } }, 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    expect(check({ ...x, measures: { ...own, rates: [statedRate(th, 20, 30, 14, 20, { drawn: 30 })] } }, 2).status).toBe('pass');
  });
});

// ── D3, O6, O7 ────────────────────────────────────────────────────────────────────────────

describe('D3: a reply after a `no-reply` match, as checks 8 and 9 see it', () => {
  const story = (o: { reply?: boolean; card?: boolean; answer?: boolean } = {}) => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(true);
    s.rule(n, DM_SKIP);
    s.t += 3 * DAY + 5;
    s.outcome(n, 'no-reply', 'thread', ['skip', 'archive']);
    if (o.reply) { s.t += DAY; s.outcome(n, 'replied', 'thread', ['reply']); }
    if (o.card) s.card(n, 'dm', { ask: 'deliberate' }, 2);
    if (o.answer) s.reread(n, 'rule-wrong', 2);
    s.turn();
    return { x: export3(s.events()), n };
  };

  it('the match stands with no reply; with a reply it is a difference: its one-tap card and the person\'s answer verify, and the counts say it', () => {
    expect(verify(story().x).ok).toBe(true);
    expect(countsLine(story().x)).toContain('1 matched, 0 missed, ');
    const { x } = story({ reply: true, card: true, answer: true });
    const r = verify(x);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.ok).toBe(true);
    expect(check(x, 8).detail).toBe('2 outcomes');
    expect(check(x, 9).detail).toBe('1 silent ruling, 1 card event naming one');
    expect(countsLine(x)).toContain('0 matched, 1 missed, ');
    expect(countsLine(x)).toContain('1 matched on no reply and then replied (a difference now)');
  });

  it('GUARD: a one-tap card for a `no-reply` match that nobody replied to still fails check 9; one for the flipped check does not', () => {
    const base = story({ reply: false });
    const s = new Story();
    const events = chain([...base.x.events.slice(0, -2), { ...s.card(base.n, 'dm', { ask: 'deliberate' }, 2), at: base.x.events.at(-3)!.at }]);
    expect(check({ ...base.x, events }, 9)).toMatchObject({ status: 'fail', code: 'ONE_TAP_WITHOUT_MISMATCH' });
    expect(check(story({ reply: true, card: true }).x, 9).status).toBe('pass');
  });
});

describe('O6, O7: check 8 recomputes the door\'s margin and the ledger\'s clock', () => {
  it('GUARD (O6): an outcome dated one second after its ruling fails check 8 (it passed: the margin was the ledger\'s alone)', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY);
    const ruling = s.recs.find((r) => r.type === 'ruling.recorded' && r.payload['itemId'] === itemOf(n))!;
    const soon = new Date(Date.parse(ruling.at) + 1000).toISOString().replace('.000Z', 'Z');
    const o = s.outcome(n, 'replied', 'thread', ['reply']);
    const tooSoon = s.recs.map((r) => (r === o ? { ...o, payload: { ...o.payload, observedAt: soon } } : r));
    expect(check({ ...export3(s.events()), events: chain(tooSoon) }, 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_BEFORE_RULING' });
    expect(check(export3(s.events()), 8).status).toBe('pass');
  });

  it('GUARD (O6): an outcome dated after its ruling and BEFORE the ruling\'s draw fails check 8: the verifier passes the draw\'s time to core\'s rule as the door does', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(true);
    s.rule(n, DM_REPLY);
    const ruling = s.recs.find((r) => r.type === 'ruling.recorded' && r.payload['itemId'] === itemOf(n))!;
    const stamp = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
    const o = s.outcome(n, 'replied', 'thread', ['reply']);
    // The draw (and its verdict) written 30 seconds after the ruling; the outcome dated 10 seconds after the ruling: before the draw.
    const moved = (observedAt: string) => chain(s.recs.map((r) => (
      (r.type === 'check.drawn' || r.type === 'verdict.issued') && r.payload['rulingId'] === ridOf(n) ? { ...r, at: stamp(Date.parse(ruling.at) + 30_000) }
        : r === o ? { ...o, payload: { ...o.payload, observedAt } } : r)));
    const base = export3(s.events());
    expect(check({ ...base, events: moved(stamp(Date.parse(ruling.at) + 10_000)) }, 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_BEFORE_RULING' });
    // Dated after the draw, the same file passes.
    const r8 = check({ ...base, events: moved(stamp(Date.parse(ruling.at) + 31_000)) }, 8);
    expect(r8.status, JSON.stringify(r8)).toBe('pass');
  });

  it('S-1: an item the LEDGER flags as listed under a manifest this verifier does not accept is PARTIAL on check 3 and changes NO count (for a day it turned the week\'s checks into misses, in the verifier only: the page and the verifier then disagreed)', () => {
    const OWN = { ...MANIFEST, version: '9.9.7' };
    const story = (own: boolean) => {
      const s = new Story().warm().open(SEED_1);
      matches(s, 3);
      const n = s.pick(false);
      s.rule(n, DM_REPLY, own ? { item: { manifestHash: manifestHash(OWN) } } : {});
      s.turn();
      return export3(s.events(), { manifests: [MANIFEST, OWN] });
    };
    const dm = (x: unknown) => verify(x).measures!.kinds.filter((k) => k.kind === 'dm').map((k) => k.silent).find((q) => q.matches > 0)!;
    expect(dm(story(false))).toMatchObject({ matches: 3, lostToTiming: 0 });
    const x = story(true);
    expect(partialsOf(x), JSON.stringify(check(x, 3))).toEqual({ UNLISTED_MANIFEST_IN_DRAWING_EPOCH: 1 });
    expect(dm(x)).toMatchObject({ matches: 3, lostToTiming: 0 });
  });

  it('GUARD (O7): a `no-reply` whose EVENT is written before the due time fails check 8, though the edge dated it at the due time', () => {
    const s = new Story().warm().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_SKIP);
    const ruling = s.recs.find((r) => r.type === 'ruling.recorded' && r.payload['itemId'] === itemOf(n))!;
    const due = Date.parse(ruling.at) + 3 * DAY * 60_000;
    const stamp = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
    // The edge's clock says the due time (4 minutes ahead of the ledger's, inside the slack); the ledger writes the event 4 minutes before it.
    const early: EventRecord = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'outcome.observed', at: stamp(due - 4 * 60_000), idempotency_key: idem.outcome(ridOf(n), 'no-reply', 'thread'), content_hash: null,
      payload: { itemId: itemOf(n), rulingId: ridOf(n), outcome: 'no-reply', basis: 'thread', outcomeActions: ['skip', 'archive'], observedAt: stamp(due), seatId: SEAT } };
    const good = export3(s.events());
    expect(check({ ...good, events: chain([...s.recs, early]), exportedAt: stamp(due + 60_000) }, 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_BEFORE_DUE' });
    const onTime = { ...early, at: stamp(due) };
    expect(check(export3(chain([...s.recs, onTime]), { exportedAt: stamp(due + 60_000) }), 8).status).toBe('pass');
  });
});

// ── Check 10: A2, the switch, D4 ──────────────────────────────────────────────────────────

const KEY = { patternKey: 'accept-n0-m1', evidenceAction: 'accept' };
const EVIDENCE = { ...KEY, shownAction: 'accept', shapedBy: 'evidence' };
const CHOICES = { ...KEY, shownAction: 'ignore', shapedBy: 'choices' };
const sw = (s: Story, type: 'adapt.started' | 'adapt.stopped', n: number): EventRecord =>
  s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:adapt', content_hash: null, type, at: s.tick(), idempotency_key: idem.adaptSwitch(n), payload: type === 'adapt.started' ? { n, ruleVersion: ADAPT_RULE_VERSION } : { n } });
/** `count` shown invites the evidence said to accept and the person ignored. */
function ignored(s: Story, count: number, verdict: Record<string, unknown> = EVIDENCE): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) { const n = s.pick(false); s.rule(n, INVITE_ACCEPT, { verdict }); s.acted(n, 'ignored', 'ignore', false); out.push(n); }
  return out;
}

/** `count` invites the evidence said to accept, shown under `verdict`, that the person ACCEPTED. */
function accepted(s: Story, count: number, verdict: Record<string, unknown> = CHOICES): void {
  for (let i = 0; i < count; i++) { const n = s.pick(false); s.rule(n, INVITE_ACCEPT, { verdict }); s.acted(n, 'accepted', 'accept', true); }
}
const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** Check 10's whole line. `o`: what is 0 unless a test says otherwise (the switch events, and the counts each rule adds). */
const LINE = (keyed: number, due: number, adapted: number, o: { switches?: number; stopped?: number; noMutuals?: number; noSender?: number; repeat?: number; merged?: number; notRobust?: number; other?: number; otherWould?: number } = {}) =>
  `${keyed} verdicts with a pattern key; ${n(o.switches ?? 0, 'switch event')}, and ${n(o.stopped ?? 0, 'adapted verdict')} would show the evidence had the rulings made while adaptation was stopped counted as agreeing; `
  + `of ${due} listed, settled invitation or follower verdicts while adaptation was on, ${o.noMutuals ?? 0} state no mutual-connection fact and ${o.noSender ?? 0} state no sender bucket (each is in no window); `
  + `${n(o.repeat ?? 0, 'sender bucket')} on more than one item, and the one-per-sender rule leaves out ${n(o.merged ?? 0, 'decided case')}; ${n(o.notRobust ?? 0, 'adapted verdict')} would show the evidence had those facts been otherwise; `
  + `${n(adapted, 'adapted verdict')} in all, each resting on its contrary cases coming from different sender buckets; `
  + `up to ${n(o.other ?? 0, 'ruling')} of an adapted card's kind and action under another key, unlisted or not decided are in no window of its key, and ${n(o.otherWould ?? 0, 'adapted verdict')} would show the evidence had they counted as agreeing; ${PATTERN_FACT_LIMITS}`;

describe('FORGERY (A-1, A-2, A-4; after the review of F6): the pattern facts are the ledger\'s word. Check 10 prints what could have been done with them, and is PARTIAL when an adapted card rests on it', () => {
  it('the honest file: 8 senders ignored, the ninth card shown "ignore" first: check 10 PASSES, and its line says so in counts', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 8);
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const c = check(export3(s.events()), 10);
    expect(c.status).toBe('pass');
    expect(c.detail).toBe(LINE(9, 9, 1));
  });

  it('GUARD (A-4, a fact dropped): 8 ignored; the `mutuals` fact stripped from 5 invites the person ACCEPTED, so they are in no window; the next card is flipped. PARTIAL (it passed): ADAPTED_ON_UNBOUND_FACTS', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 8);
    s.mutuals = null;
    for (let i = 0; i < 5; i++) { const n = s.pick(false); s.rule(n, INVITE_ACCEPT); s.acted(n, 'accepted', 'accept', true); }
    s.mutuals = 'yes';
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const x = export3(s.events());
    const c = check(x, 10);
    expect(c).toMatchObject({ status: 'partial', code: 'ADAPTED_ON_UNBOUND_FACTS', partials: [{ code: 'ADAPTED_ON_UNBOUND_FACTS', count: 1 }] });
    expect(c.detail).toContain('ADAPTED_ON_UNBOUND_FACTS at seq ');
    expect(c.detail).toContain('(1 verdict): a card was shown adapted, and it would have shown the evidence had the pattern facts been otherwise');
    expect(c.detail).toContain(LINE(9, 14, 1, { noMutuals: 5, notRobust: 1, other: 5, otherWould: 1 }));
    expect(exitCode(verify(x), false)).toBe(3);
  });

  it('GUARD (A-4, under the old tenth): ONE sender dropped among ten verdicts flips a card too: 8 ignored, 4 accepted, and a fifth accepted invite with no sender. PARTIAL (the flat tenth passed it)', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 8);
    accepted(s, 4); // each a case that agrees with the evidence: 4 of the last 8 contrary keeps the pattern adapted
    s.sender = null;
    accepted(s, 1); // with its sender it would be the fifth: 3 of the last 8, reverted. Without it, it is in no window.
    s.sender = 'each';
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const c = check(export3(s.events()), 10);
    expect(c).toMatchObject({ status: 'partial', code: 'ADAPTED_ON_UNBOUND_FACTS', partials: [{ count: 1 }] });
    // (Six cards were shown "ignore" first. The invitation with no sender carries the key and is a decided case of it, in no window: the missing-fact rule finds it.)
    expect(c.detail).toContain(LINE(14, 14, 6, { noSender: 1, notRobust: 1 }));
    // The same log with the sender stated: the last card shows the evidence, and nothing is partial.
    const h = new Story().open(SEED_1);
    ignored(h, 8);
    accepted(h, 5);
    h.rule(h.pick(false), INVITE_ACCEPT, { verdict: EVIDENCE });
    expect(check(export3(h.events()), 10).status).toBe('pass');
  });

  it('GUARD (A-1, senders merged): 8 ignored; 5 accepted invites rewritten to ONE sender bucket are one case, so the next card stays flipped. PARTIAL (it passed), and the line counts the bucket and the 4 cases left out', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 8);
    s.sender = 'ee' as never;
    accepted(s, 5);
    s.sender = 'each';
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const c = check(export3(s.events()), 10);
    expect(c).toMatchObject({ status: 'partial', code: 'ADAPTED_ON_UNBOUND_FACTS', partials: [{ count: 1 }] });
    expect(c.detail).toContain(LINE(14, 14, 6, { repeat: 1, merged: 4, notRobust: 1 }));
  });

  /** Adaptation started; 8 invitations ignored; then `gaps` times: stopped, one accepted invitation, started again; then a card shown "ignore" first. */
  const switched = (gaps: number, contrary = 8) => {
    const s = new Story().open(SEED_1);
    let k = 0;
    sw(s, 'adapt.started', ++k);
    ignored(s, contrary);
    for (let i = 0; i < gaps; i++) {
      sw(s, 'adapt.stopped', ++k);
      const item = s.pick(false);
      s.rule(item, INVITE_ACCEPT);
      s.acted(item, 'accepted', 'accept', true);
      sw(s, 'adapt.started', ++k);
    }
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    return export3(s.events());
  };

  it('GUARD (A-2, switching around rulings): `adapt.stopped` and `adapt.started` around each of 5 accepted invitations (11 switch events) keeps them out of the window. PARTIAL (it passed): ADAPT_SWITCHED_OFTEN, because the card would show the evidence had those five counted', () => {
    const x = switched(5);
    const c = check(x, 10);
    expect(c).toMatchObject({ status: 'partial', code: 'ADAPT_SWITCHED_OFTEN', partials: [{ code: 'ADAPT_SWITCHED_OFTEN', count: 1 }] });
    expect(c.detail).toContain('(1 verdict): a card was shown adapted, and it would have shown the evidence had the invitation and follower rulings made while the log said adaptation was stopped counted as cases that agreed');
    expect(c.detail).toContain(LINE(9, 9, 1, { switches: 11, stopped: 1 }));
    expect(exitCode(verify(x), false)).toBe(3);
  });

  it('GUARD (A2-1, the ordinary off-and-on): started, stopped, started (a deploy without the variable) with ONE ruling in the gap and a comfortably adapted pattern PASSES, and the line says 3 switch events. It was PARTIAL for good on the count alone', () => {
    const x = switched(1);
    const c = check(x, 10);
    expect(c.status).toBe('pass');
    expect(c.detail).toBe(LINE(9, 9, 1, { switches: 3 }));
    expect(verify(x).ok).toBe(true);
    expect(exitCode(verify(x), false)).toBe(0);
    // The count of switches alone is never the reason: four rulings in four gaps (9 switch events) still leave 4 of the last 8 contrary.
    expect(check(switched(4), 10).status).toBe('pass');
    // But ONE ruling in one gap is enough when the pattern is adapted by a hair (5 of 8 contrary, then two accepted): with it counted, 3 of the last 8.
    const thin = new Story().open(SEED_1);
    sw(thin, 'adapt.started', 1);
    ignored(thin, 5);
    accepted(thin, 3, EVIDENCE);
    accepted(thin, 1); // shown "ignore" first, accepted: a case that agrees (4 of the last 8 contrary: the state holds)
    sw(thin, 'adapt.stopped', 2);
    { const item = thin.pick(false); thin.rule(item, INVITE_ACCEPT); thin.acted(item, 'accepted', 'accept', true); }
    sw(thin, 'adapt.started', 3);
    thin.rule(thin.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    expect(check(export3(thin.events()), 10)).toMatchObject({ status: 'partial', code: 'ADAPT_SWITCHED_OFTEN' });
  });

  it('PASSING FORGERIES, pinned until F7 (A2-2): (a) the listed flag and the key taken off 5 accepted invitations; (b) the same 5 rewritten as "no mutual connection" under another key; (c) one sender ignored 8 times written as 8 buckets. Check 10 PASSES each; its line says what could have been done', () => {
    // An honest log with a second pattern in use looks exactly like (a) and (b): counting those rulings against the card was measured
    // to trip an honest log with two to five rulings under another key (or two to five cards of the same key not marked yet). So it is
    // printed, not partial. Binding the facts to what the edge sent needs the edge-held receipt: F7.
    // F7 PIECE 4 (12/5): with the edge's receipts file, (b) and (c) FAIL check 7 (`SENT_DIFFERS`: the mutual-connection fact and
    // the sender bucket are in the item's digest), and (a) does not (`manifestListed` is the ledger's own word, in no digest):
    // `t4-f7-4.test.ts`, "the forgeries earlier pieces pinned". These logs hold no receipt, so nothing here changes: without
    // a receipt there is no file to check against, and check 10 passes each as it did.
    const a = new Story().open(SEED_1);
    ignored(a, 8);
    a.listed = false;
    for (let i = 0; i < 5; i++) { const item = a.pick(false); a.rule(item, INVITE_ACCEPT); a.acted(item, 'accepted', 'accept', true); }
    a.listed = true;
    a.rule(a.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const ca = check(export3(a.events()), 10);
    expect(ca.status).toBe('pass'); // F7: this should not pass
    expect(ca.detail).toBe(LINE(9, 9, 1, { other: 5, otherWould: 1 }));

    const b = new Story().open(SEED_1);
    ignored(b, 8);
    b.mutuals = 'no';
    accepted(b, 5, { patternKey: 'accept-n0-m0', evidenceAction: 'accept', shownAction: 'accept', shapedBy: 'evidence' });
    b.mutuals = 'yes';
    b.rule(b.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const cb = check(export3(b.events()), 10);
    expect(cb.status).toBe('pass'); // F7: this should not pass
    expect(cb.detail).toBe(LINE(14, 14, 1, { other: 5, otherWould: 1 }));

    // (c) The file is the honest file: 8 different buckets ignored. Nothing in the log says they were one sender.
    const c = new Story().open(SEED_1);
    ignored(c, 8);
    c.rule(c.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    const cc = check(export3(c.events()), 10);
    expect(cc.status).toBe('pass'); // F7: this should not pass when the eight were one sender
    expect(cc.detail).toBe(LINE(9, 9, 1));
    expect(cc.detail).toContain('1 adapted verdict in all, each resting on its contrary cases coming from different sender buckets');
  });

  it('GUARD (A-10): an `adapt.started` that names another version of the window\'s rule fails check 10: this verifier recomputes under one', () => {
    const s = new Story().open(SEED_1);
    s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:adapt', content_hash: null, type: 'adapt.started', at: s.tick(), idempotency_key: idem.adaptSwitch(1), payload: { n: 1, ruleVersion: ADAPT_RULE_VERSION + 1 } });
    ignored(s, 2);
    expect(check(export3(s.events()), 10)).toMatchObject({ status: 'fail', code: 'ADAPT_RULE_VERSION_UNKNOWN' });
    expect(ADAPT_RULE_VERSION).toBe(3);
  });
});

describe('`adapt.started` and `adapt.stopped`: check 10 follows the switch both ways', () => {
  /** Adaptation on (keyed verdicts), then off: three more invites with no key. `stopped`: the ledger says so in the log. */
  const story = (stopped: boolean, o: { keyAfter?: boolean; n?: number } = {}) => {
    const s = new Story().open(SEED_1);
    sw(s, 'adapt.started', 1);
    ignored(s, 3);
    if (stopped) sw(s, 'adapt.stopped', o.n ?? 2);
    for (let i = 0; i < 3; i++) s.rule(s.pick(false), INVITE_ACCEPT);
    if (o.keyAfter) s.rule(s.pick(false), INVITE_ACCEPT, { verdict: EVIDENCE });
    return export3(s.events());
  };

  it('GUARD: turned off WITH `adapt.stopped`: check 10 passes (before, turning adaptation off after it was on failed for good)', () => {
    const x = story(true);
    expect(x.vocabularyVersion).toBe(3);
    expect(verify(x).ok).toBe(true);
    expect(check(x, 10).status).toBe('pass');
    expect(VERIFIER_VERSION).toBe('0.20.0');
  });

  it('GUARD: keys left out WITHOUT `adapt.stopped` still fail (PATTERN_KEY_MISSING): the log cannot tell that from steering a window', () => {
    expect(check(story(false), 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_MISSING', failureCount: 3 });
  });

  it('GUARD: a keyed verdict while the log says adaptation is stopped fails (PATTERN_KEY_WHILE_STOPPED); a switch out of order fails', () => {
    expect(check(story(true, { keyAfter: true }), 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_WHILE_STOPPED' });
    const s = new Story().open(SEED_1);
    sw(s, 'adapt.started', 1);
    sw(s, 'adapt.started', 3);
    expect(check(export3(s.events()), 10)).toMatchObject({ status: 'fail', code: 'ADAPT_SWITCH_NOT_CONSECUTIVE' });
  });

  it('a log with neither event is read as before: on from its first keyed verdict', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 2);
    s.rule(s.pick(false), INVITE_ACCEPT);
    expect(export3(s.events()).vocabularyVersion).toBeLessThan(3);
    expect(check(export3(s.events()), 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_MISSING' });
  });
});

describe('D4: check 10 recomputes the window under the rule of 12/5', () => {
  it('GUARD (A3): eight invitations from ONE sender are one case: a verdict that says `choices` after them fails; from eight senders it verifies', () => {
    const one = new Story().open(SEED_1);
    one.sender = senderOf(4242) as Hex256;
    ignored(one, 8);
    one.sender = 'each';
    const ninth = one.pick(false);
    one.rule(ninth, INVITE_ACCEPT, { verdict: CHOICES });
    expect(check(export3(one.events()), 10)).toMatchObject({ status: 'fail', code: 'SHAPED_BY_DIFFERS', failures: [expect.objectContaining({ why: 'recomputed-evidence' })] });
    const eight = new Story().open(SEED_1);
    ignored(eight, 8);
    eight.rule(eight.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    expect(check(export3(eight.events()), 10).status).toBe('pass');
  });

  it('GUARD (A1): cards shown adapted and followed are not cases. Twelve of them later the pattern is still adapted (the first eight stand); 91 days on, with only followed cards since, a verdict that still says `choices` FAILS', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 8);
    ignored(s, 12, CHOICES);
    // Still adapted on the 21st card: the window is the first eight.
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    expect(check(export3(s.events()), 10).status).toBe('pass');
    // 91 days later the eight are too old, and the followed cards never counted: the evidence stands again.
    const late = (verdict: Record<string, unknown>) => {
      const t = new Story().open(SEED_1);
      ignored(t, 8);
      ignored(t, 12, CHOICES);
      for (let w = 0; w < 13; w++) t.turn();
      t.rule(t.pick(false), INVITE_ACCEPT, { verdict });
      return export3(t.events());
    };
    expect(check(late(CHOICES), 10)).toMatchObject({ status: 'fail', code: 'SHAPED_BY_DIFFERS' });
    expect(check(late(EVIDENCE), 10).status).toBe('pass');
  });

  it('GUARD (A1): five adapted cards the person goes AGAINST revert the pattern: a verdict that still says `choices` fails', () => {
    const s = new Story().open(SEED_1);
    ignored(s, 8);
    for (let i = 0; i < 5; i++) { const n = s.pick(false); s.rule(n, INVITE_ACCEPT, { verdict: CHOICES }); s.acted(n, 'accepted', 'accept', true); }
    const still = new Story().open(SEED_1);
    ignored(still, 8);
    for (let i = 0; i < 5; i++) { const n = still.pick(false); still.rule(n, INVITE_ACCEPT, { verdict: CHOICES }); still.acted(n, 'accepted', 'accept', true); }
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: EVIDENCE });
    still.rule(still.pick(false), INVITE_ACCEPT, { verdict: CHOICES });
    expect(check(export3(s.events()), 10).status).toBe('pass');
    expect(check(export3(still.events()), 10)).toMatchObject({ status: 'fail', code: 'SHAPED_BY_DIFFERS' });
  });
});

describe('S4: the report says how many voided checks had an outcome afterwards', () => {
  it('2 drawn checks voided, a reply read for one of them: "of the 2 voided, 1 had an outcome after the void"', () => {
    const s = new Story().warm().open(SEED_1);
    matches(s, 3);
    const [a, b] = silentOnly(s, 2) as [number, number];
    voided(s, a);
    voided(s, b);
    s.outcome(a, 'replied', 'thread', ['reply']);
    s.turn();
    const x = export3(s.events());
    expect(verify(x).checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(countsLine(x)).toContain('left out 0 held 2 voided 0 late');
    expect(countsLine(x)).toContain('of the 2 voided, 1 had an outcome after the void');
  });
});
