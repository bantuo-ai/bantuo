import { afterEach, describe, expect, it } from 'vitest';
import { drawU, idem, isDrawn, LOST_DRAWS_MAX_SHARE_PCT, LOST_DRAWS_MIN, manifestHash, type EventRecord, type Hex256, type PackManifest } from '@bantuo/core';
import { exitCode, formatReport, resultLine, verifyText, type VerifyOptions } from '../src/report.ts';
import { PARTIAL_CODES } from '../src/walk.ts';
import { ACCEPTED_IN_TESTS } from './accepted.ts';
import { statedRate,
  at, chain, DAY, DM_REPLY, DM_SKIP, export3, INVITE_ACCEPT, itemOf, MANIFEST, MANIFEST_HASH, PERSON, ridOf, SEAT, SEED_1, Story, TH,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The third round of 12/4 on batch F4 (R1 to R7). What is left out is left out BY EPOCH,
 * never by time and never as a kind's whole rate: an epoch is vouched for only when its
 * seed was committed by an epoch before it that then closed normally, at the same rate
 * (core's `epochTaint`). So an honest operator who turns the sampler on, changes the rate
 * once, or reseeds after a lost seed loses the checks of one or two weeks and keeps the
 * rate; and a ledger that hops over abandoned epochs gets no rate from the epoch it landed
 * on, however long it waits. The FORGERY tests show the first; the HONEST tests show the
 * second, with the lines the report prints. Every test marked GUARD was run with its guard
 * taken out on purpose and seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number) => verify(x).checks.find((c) => c.id === id)!;
const partialsOf = (x: unknown, id = 3) => Object.fromEntries((check(x, id).partials ?? []).map((p) => [p.code, p.count]));
const kindOf = (x: unknown, kind: string) => verify(x).measures!.kinds.find((k) => k.kind === kind)!;
/** The report's first line for a kind: its silent counts and its rate. */
const countsLine = (x: unknown, kind: string) => formatReport(verify(x)).split('\n').find((l) => l.startsWith(`counts  linkedin/${kind} `) && l.includes('checked silently'))!;
const lastLine = (x: unknown) => formatReport(verify(x)).trimEnd().split('\n').at(-1)!;
afterEach(() => { ACCEPTED_IN_TESTS.clear(); ACCEPTED_IN_TESTS.add(MANIFEST_HASH); });

const GROUND = 'ab'.repeat(32) as Hex256;
/** `n` silent `dm` rulings in the open epoch, each replied to: matches when ruled `reply`, mismatches when ruled `skip`. */
function silentChecks(s: Story, n: number, match = true): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const k = s.pick(true);
    s.rule(k, match ? DM_REPLY : DM_SKIP);
    s.outcome(k, 'replied', 'thread', ['reply']);
    out.push(k);
  }
  return out;
}
const weeks = (s: Story, n: number) => { for (let i = 0; i < n; i++) s.turn(); return s; };
/** A replay report of 70% over 20 turns, a day after the story stands, and the export a day after that. */
function withFloor(s: Story): ReturnType<typeof export3> {
  const minutes = s.t + DAY;
  const run: EventRecord = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(minutes + 1), idempotency_key: idem.replay('9a9b9c9d-1e2f-4a3b-8c4d-0000000000aa'), content_hash: null,
    payload: { runId: '9a9b9c9d-1e2f-4a3b-8c4d-0000000000aa', channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH, items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(minutes), seatId: SEAT } };
  return export3(chain([...s.recs, run]), { exportedAt: at(minutes + DAY) });
}
const RATE = 'rate: matched 20 of 20 (100.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor (margin 19.4 points)';

// ── FORGERIES ────────────────────────────────────────────────────────────────────────────

describe('FORGERY: the abandon-hop, then 13 weeks of waiting (R1: left out by epoch, so waiting buys nothing)', () => {
  const hop = () => {
    const s = new Story().open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    s.abandon('seed-lost');
    s.open(s.next);
    s.abandon('seed-lost');
    s.open(GROUND); // epoch 3: a seed made on the spot
    silentChecks(s, 20);
    return s;
  };

  it('GUARD: the 20 "matches" of the epoch the hop landed on are left out, 91 days later too: no match, no rate, and the line names the epochs', () => {
    const s = weeks(hop(), 13); // the log ends 91 days after the hop
    s.rule(s.pick(false), DM_REPLY);
    const x = withFloor(s);
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 0, misses: 0, leftOutEpoch: 20 });
    expect(kindOf(x, 'dm').rate).toMatchObject({ shown: false, scored: 0 });
    expect(formatReport(verify(x))).not.toMatch(/rate \d/);
    expect(check(x, 3).status).toBe('partial');
    expect(partialsOf(x)).toEqual({ EPOCH_ABANDONED: 2, OPENED_AFTER_ABANDONMENT: 2, SEED_CHAIN_RESTARTED: 1 });
    expect(check(x, 3).detail).toContain('LEFT OUT of every match, miss and rate, for good: epoch 1 (abandoned: its drawn checks are counted as missed), epoch 2 (abandoned: its drawn checks are counted as missed), epoch 3 (it follows an abandoned epoch)');
    expect(exitCode(verify(x), false)).toBe(3);
  });

  it('GUARD: what it costs is THOSE epochs, not the kind: 20 checks in a later epoch that IS vouched for print a rate, beside the 20 left out', () => {
    const s = hop();
    s.turn(); // epoch 4: its seed was committed by epoch 3, which closed normally
    silentChecks(s, 20);
    s.turn();
    const x = withFloor(s);
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 20, leftOutEpoch: 20 });
    expect(countsLine(x, 'dm')).toContain('20 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 20 left out: epoch not vouched for (in no match, miss or rate, for good)');
    expect(countsLine(x, 'dm')).toContain(RATE);
    expect(check(x, 3).status).toBe('partial'); // the abandonments stay said, for good
  });
});

describe('FORGERY: a first epoch opened against a queue of rulings the ledger already knows (R1a)', () => {
  it('GUARD: every check of epoch 1 is left out; there is no rate until an epoch that is vouched for has checks', () => {
    const s = new Story().open(SEED_1);
    silentChecks(s, 20); // "known before the epoch opened, written after it": nothing in a file tells
    s.turn();
    const x = withFloor(s);
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 0, misses: 0, leftOutEpoch: 20 });
    expect(kindOf(x, 'dm').rate).toMatchObject({ shown: false, scored: 0 });
    expect(countsLine(x, 'dm')).toContain('0 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 20 left out: epoch not vouched for');
    // Not partial: every honest log has a first epoch. It is said on the line.
    expect(check(x, 3).status).toBe('pass');
    expect(check(x, 3).detail).toContain('LEFT OUT of every match, miss and rate, for good: epoch 1 (the first epoch: nothing before it committed its seed)');
    expect(verify(x).ok).toBe(true);
  });
});

describe('FORGERY: a bad week\'s outcomes withheld, the epoch abandoned, the outcomes written afterwards (the V6 cheat)', () => {
  /** Epoch 2: 20 matches, closed. Epoch 3: 5 drawn checks whose outcomes are held back; abandoned; then the 5 misses are written. Epoch 4 follows. */
  const story = () => {
    const s = new Story().warm().open(SEED_1);
    silentChecks(s, 20);
    s.turn();
    const ks = Array.from({ length: 5 }, () => s.pick(true));
    for (const k of ks) s.rule(k, DM_SKIP);
    s.abandon();
    for (const k of ks) s.outcome(k, 'replied', 'thread', ['reply']);
    s.open(s.next);
    return s;
  };

  it('GUARD: PARTIAL (ABANDONED_WITH_DRAWN_CHECKS, 5 checks); the 5 are COUNTED AS MISSED in the rate: 20 of 25 is 80.0%, not the 100.0% of the weeks that were kept', () => {
    const x = withFloor(story());
    expect(check(x, 3).status).toBe('partial');
    expect(partialsOf(x)).toEqual({ EPOCH_ABANDONED: 1, ABANDONED_WITH_DRAWN_CHECKS: 5, OPENED_AFTER_ABANDONMENT: 1 });
    expect(check(x, 3).detail).toContain('the rate counts each of them as MISSED, for good, whatever its outcome was');
    expect(check(x, 3).detail).toContain('epoch 3 (abandoned: its drawn checks are counted as missed)');
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 20, misses: 0, awaitingAnswer: 0, leftOutAbandoned: 5 });
    expect(kindOf(x, 'dm').rate).toMatchObject({ shown: true, ratePct: 80, noisePct: 70, matches: 20, scored: 25, standing: 'not-distinguishable' });
    expect(countsLine(x, 'dm')).toContain('left out 0 held 0 voided 0 late, 5 abandoned, counted as missed in the rate, ');
    expect(countsLine(x, 'dm')).toContain('rate: matched 20 of 25 (80.0%); agent against agent 14 of 20 (70.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 10.0 points above (margin 21.5 points); lower bound 20 of 25 (80.0%)');
    expect(formatReport(verify(x))).not.toContain('(100.0%)');
  });

  it('GUARD: a file that states the flattering rate (100%) fails check 2; the rate with the 5 as misses (80%) is the one that recomputes', () => {
    const x = withFloor(story());
    const kinds = verify(x).measures!.kinds.map(({ rate: _r, ...k }) => k);
    const rate = (scored: number) => ({ ...x, measures: { now: x.exportedAt, kinds, rates: [statedRate(kindOf(x, 'dm').tupleHash, 20, scored)] } });
    expect(verify(rate(25)).checks.find((c) => c.id === 2)!.status).toBe('pass');
    expect(verify(rate(20)).checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
  });
});

describe('FORGERY: a week at rate 0 in the middle of sampling; an abandonment with no epoch after it', () => {
  it('GUARD: RATE_ZERO_AFTER_SAMPLING is PARTIAL; the epoch where the rate comes back is left out (changed rate), and that alone is not partial', () => {
    const s = new Story().warm().open(SEED_1);
    silentChecks(s, 2);
    s.turn(0);
    s.rule(s.pick(false), DM_SKIP);
    s.turn(200);
    silentChecks(s, 3);
    s.turn();
    const x = export3(s.events());
    expect(check(x, 3)).toMatchObject({ status: 'partial', code: 'RATE_ZERO_AFTER_SAMPLING' });
    // 12/5 (G3): to 0 and back is two changes of rate: that is PARTIAL too.
    expect(partialsOf(x)).toEqual({ RATE_ZERO_AFTER_SAMPLING: 1, RATE_CHANGED_MORE_THAN_ONCE: 2 });
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 2, leftOutEpoch: 3 });
    expect(check(x, 3).detail).toContain('epoch 3 (it opened at a changed rate), epoch 4 (it opened at a changed rate)');
    // Epochs at 0 before the first epoch that draws: the sampler was not on yet. Not partial.
    const t = new Story().open(SEED_1, 0);
    t.turn(0);
    t.turn(200);
    expect(check(export3(t.events()), 3).status).toBe('pass');
  });

  it('GUARD: rulings after an abandonment with no epoch open are PARTIAL, however long after (0.9.0 excused them for ever)', () => {
    const s = new Story().open(SEED_1);
    s.abandon('seed-lost');
    s.epoch = 0; // the fixture draws only inside an epoch
    s.rule(s.pick(true), DM_REPLY);
    s.tick(200 * DAY);
    s.rule(s.pick(true), DM_REPLY);
    const x = export3(s.events());
    expect(check(x, 3)).toMatchObject({ status: 'partial', unverifiable: 0 });
    expect(partialsOf(x)).toEqual({ EPOCH_ABANDONED: 1, RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH: 2 });
    // A kind nothing can score (a follower) in the gap is not counted.
    const t = new Story().open(SEED_1);
    t.abandon('seed-lost');
    t.epoch = 0;
    t.rule(700, 'linkedin.follower.follow');
    expect(partialsOf(export3(t.events()))).toEqual({ EPOCH_ABANDONED: 1 });
  });
});

describe('FORGERY (R2): rulings dated more than 24 hours after their items, so the seed\'s draws are "not eligible"', () => {
  /** Epoch 2: `late` rulings the seed draws, each dated 25 hours after its item, and `honest` silent matches. */
  const story = (late: number, honest: number) => {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < late; i++) expect(s.rule(s.pick(true), DM_SKIP, { lateMinutes: 25 * 60 }).silent).toBe(false);
    silentChecks(s, honest);
    s.tick(7 * DAY);
    s.close().open(s.next);
    return export3(s.events());
  };

  it('GUARD (12/5, G1; S-1): 3 of the 8 rulings the seed draws were "late": PARTIAL (DRAWS_LOST_TO_TIMING); each lost ruling is a MISS, and the 5 checks of the week count as what they are (the week is not left out, and not turned into misses)', () => {
    const x = story(3, 5);
    expect(check(x, 3)).toMatchObject({ status: 'partial', code: 'DRAWS_LOST_TO_TIMING' });
    expect(partialsOf(x)).toEqual({ DRAWS_LOST_TO_TIMING: 3 });
    expect(check(x, 3).detail).toContain('of 8 rulings the seeds draw, not eligible: 3 late');
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 5, leftOutEpoch: 0, lostToTiming: 3 });
    expect(countsLine(x, 'dm')).toContain('5 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 0 left out: epoch not vouched for');
    expect(countsLine(x, 'dm')).toContain('3 rulings the seed draws that were never drawn (dated late, not listed, or after another ruling on the same observation), each counted as missed in the rate');
    expect(lastLine(x)).toMatch(/^result: PARTIAL: no check failed, but check 3 /);
  });

  it('GUARD (12/5, G2): the threshold (at least 2, and MORE than a tenth of what the seed draws) only decides PARTIAL: under it each lost ruling still counts as a miss', () => {
    expect([LOST_DRAWS_MIN, LOST_DRAWS_MAX_SHARE_PCT]).toEqual([2, 10]);
    const one = story(1, 4); // 1 of 5: under the minimum
    expect(check(one, 3).status).toBe('pass');
    expect(check(one, 3).detail).toContain('of 5 rulings the seeds draw, not eligible: 1 late');
    expect(kindOf(one, 'dm').silent).toMatchObject({ matches: 4, leftOutEpoch: 0, lostToTiming: 1 });
    const tenth = story(2, 18); // 2 of 20: exactly a tenth, not more
    expect(check(tenth, 3).status).toBe('pass');
    // The forgery of 12/4: staying at exactly a tenth passed in full, and printed 18 of 18. Now the two lost rulings are two misses.
    expect(kindOf(tenth, 'dm').silent).toMatchObject({ matches: 18, lostToTiming: 2 });
    const over = story(2, 17); // 2 of 19
    expect(partialsOf(over)).toEqual({ DRAWS_LOST_TO_TIMING: 2 });
    expect(kindOf(over, 'dm').silent).toMatchObject({ matches: 17, leftOutEpoch: 0, lostToTiming: 2 });
    // An honest epoch says so too.
    expect(check(story(0, 3), 3).detail).toContain('of 3 rulings the seeds draw, none was not eligible');
  });

  it('GUARD: 20 matches in a week with 3 late-dated rulings the seed draws: the rate printed is 20 of 23, and a file that states the flattering counts or rate fails check 2', () => {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < 3; i++) s.rule(s.pick(true), DM_SKIP, { lateMinutes: 25 * 60 });
    silentChecks(s, 20);
    s.tick(7 * DAY);
    s.close().open(s.next);
    const x = withFloor(s);
    expect(countsLine(x, 'dm')).toContain('rate: matched 20 of 23 (87.0%); agent against agent 14 of 20 (70.0%) over 1 run; not distinguishable from the agent\'s own noise at this sample size, 17.0 points above (margin 20.9 points)');
    expect(countsLine(x, 'dm')).not.toContain('matched 20 of 20');
    const th = kindOf(x, 'dm').tupleHash;
    const honest = verify(x, {}).measures!.kinds.map(({ rate: _r, noFloor: _n, ...k }) => k);
    // The honest counts with the honest rate recompute.
    expect(verify({ ...x, measures: { now: x.exportedAt, kinds: honest, rates: [statedRate(th, 20, 23)] } }).checks.find((k) => k.id === 2)!.status).toBe('pass');
    // The flattering rate beside the honest counts; and the flattering counts.
    expect(verify({ ...x, measures: { now: x.exportedAt, kinds: honest, rates: [statedRate(th, 20, 20)] } }).checks.find((k) => k.id === 2)).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    const flattering = honest.map((k) => ({ ...k, silent: { ...k.silent, lostToTiming: 0 } }));
    expect(verify({ ...x, measures: { now: x.exportedAt, kinds: flattering, rates: [statedRate(th, 20, 20)] } }).checks.find((k) => k.id === 2)).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
  });
});

describe('FORGERY (R2): a backlog parked without the listed flag before the epoch, and ruled inside it', () => {
  it('GUARD: the seed draws them and they are "not listed": DRAWS_LOST_TO_TIMING, the epoch is left out for the kind', () => {
    // Two items observed BEFORE the log's first epoch, without `manifestListed` (the fixture's manifest is on the verifier's
    // list), and ruled inside it. (Between two epochs nothing can be observed: a close and the next opening are adjacent. And
    // inside an epoch that draws, an item without the flag fails at once: LISTED_FLAG_MISSING.) So a parked backlog always
    // lands in an epoch that is left out anyway; the lost draws are still counted and said.
    const scratch = new Story();
    scratch.listed = false;
    const picks: number[] = [];
    for (let n = 5000; picks.length < 2; n++) if (isDrawn(drawU(SEED_1, ridOf(n)), 200)) picks.push(n);
    for (const n of picks) scratch.rule(n, DM_SKIP);
    const of = (n: number, type: string) => scratch.recs.find((r) => r.type === type && (r.payload['itemId'] === itemOf(n)))!;
    const s = new Story();
    s.push({ ...scratch.recs.find((r) => r.type === 'type.created')!, at: at(s.t) });
    for (const n of picks) { const t = s.tick(); s.push({ ...of(n, 'item.observed'), at: t, payload: { ...of(n, 'item.observed').payload, receivedAt: t } }); }
    s.open(SEED_1);
    for (const n of picks) {
      const t = s.tick();
      s.push({ ...of(n, 'ruling.recorded'), at: t });
      s.push({ ...scratch.recs.find((r) => r.type === 'verdict.issued' && r.payload['rulingId'] === ridOf(n))!, at: t });
    }
    silentChecks(s, 5);
    s.tick(7 * DAY);
    s.close().open(s.next);
    const x = export3(s.events());
    expect(verify(x).checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(partialsOf(x)).toEqual({ DRAWS_LOST_TO_TIMING: 2 });
    expect(check(x, 3).detail).toContain('of 7 rulings the seeds draw, not eligible: 2 unlisted');
    expect(kindOf(x, 'dm').silent).toMatchObject({ matches: 0, leftOutEpoch: 5 });
  });
});

describe('FORGERY (R4): items dated a day ahead before the sampler starts, so that later rulings are "in time" or "late" as wanted', () => {
  it('GUARD: before the first epoch a back-step of more than 5 seconds FAILS check 1 at that event; 5 seconds is a note', () => {
    const story = (stepMs: number) => {
      const s = new Story();
      s.rule(901, DM_REPLY);
      const recs = [...s.recs];
      const last = recs.at(-1)!;
      recs.push({ ...last, type: 'seat.revoked', actor_kind: 'plane', actor_id: 'plane:exchange', idempotency_key: idem.seatRevoked(SEAT as never), payload: { seatId: SEAT, reason: 'replaced' }, at: new Date(Date.parse(last.at) - stepMs).toISOString() });
      return chain(recs);
    };
    const far = story(DAY * 60_000);
    expect(check({ ...export3(far.slice(0, -1)), events: far }, 1)).toMatchObject({ status: 'fail', code: 'time-goes-back', seq: far.at(-1)!.seq });
    const just = story(5001);
    expect(check({ ...export3(just.slice(0, -1)), events: just }, 1).status).toBe('fail');
    const ok = story(5000);
    const c = check({ ...export3(ok.slice(0, -1)), events: ok }, 1);
    expect(c.status).toBe('pass');
    expect(c.detail).toContain('(largest step 5000.000 ms): allowed there up to 5 seconds, refused from the first epoch on');
  });
});

// ── HONEST STORIES: what the report prints ───────────────────────────────────────────────

describe('HONEST: the sampler is turned on at 100 in a thousand', () => {
  it('the first week\'s checks are left out and said; from the second week on they count, and the rate is printed; nothing is partial; exit 0', () => {
    const s = new Story().open(SEED_1, 100);
    silentChecks(s, 3);
    s.turn();
    silentChecks(s, 20);
    s.turn();
    const x = withFloor(s);
    expect(countsLine(x, 'dm')).toContain('checked silently: 20 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 3 left out: epoch not vouched for (in no match, miss or rate, for good)');
    expect(countsLine(x, 'dm')).toContain(RATE);
    expect(check(x, 3).status).toBe('pass');
    expect(check(x, 3).detail).toContain('LEFT OUT of every match, miss and rate, for good: epoch 1 (the first epoch: nothing before it committed its seed)');
    expect(lastLine(x)).toBe('result: every implemented check passes');
    expect(exitCode(verify(x), false)).toBe(0);
  });
});

describe('HONEST: the rate is lowered once, from 200 to 100', () => {
  it('the week that opens at the new rate is left out and said; the weeks before and after count; the rate is printed; NOT partial; exit 0', () => {
    const s = new Story().warm().open(SEED_1);
    silentChecks(s, 20);
    s.turn(100); // epoch 3: the changed rate
    silentChecks(s, 2);
    s.turn(100); // epoch 4: the same rate again
    silentChecks(s, 1);
    s.turn(100);
    const x = withFloor(s);
    expect(countsLine(x, 'dm')).toContain('checked silently: 21 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 2 left out: epoch not vouched for (in no match, miss or rate, for good)');
    expect(countsLine(x, 'dm')).toContain(RATE.replace('20 of 20', '21 of 21').replace('margin 19.4', 'margin 19.0'));
    expect(check(x, 3)).toMatchObject({ status: 'pass' });
    expect(check(x, 3).partials).toBeUndefined();
    expect(check(x, 3).detail).toContain('epoch 1 (the first epoch: nothing before it committed its seed), epoch 3 (it opened at a changed rate)');
    expect(lastLine(x)).toBe('result: every implemented check passes');
    expect(exitCode(verify(x), false)).toBe(0);
  });
});

describe('HONEST: a seed is lost in the third week and the operator reseeds', () => {
  /** Epoch 2: 20 matches. Epoch 3: `drawn` checks, then the seed is lost: abandoned, and a new chain (epoch 4, 1 match, left out). Epoch 5: 1 match. */
  const story = (drawn: number) => {
    const s = new Story().warm().open(SEED_1);
    silentChecks(s, 20);
    s.turn();
    silentChecks(s, drawn);
    if (drawn === 0) s.rule(s.pick(false), DM_REPLY);
    s.abandon('seed-lost');
    s.open(GROUND);
    silentChecks(s, 1);
    s.turn();
    silentChecks(s, 1);
    s.turn();
    return withFloor(s);
  };

  it('WITH drawn checks in the lost week: PARTIAL (exit 3); the rate is printed with those checks as misses (21 of 23: 91.3%); the week after is left out', () => {
    const x = story(2);
    expect(countsLine(x, 'dm')).toContain('checked silently: 21 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 1 left out: epoch not vouched for (in no match, miss or rate, for good)');
    expect(countsLine(x, 'dm')).toContain('left out 0 held 0 voided 0 late, 2 abandoned, counted as missed in the rate, ');
    expect(countsLine(x, 'dm')).toContain('rate: matched 21 of 23 (91.3%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor');
    expect(check(x, 3).status).toBe('partial');
    expect(partialsOf(x)).toEqual({ EPOCH_ABANDONED: 1, ABANDONED_WITH_DRAWN_CHECKS: 2, SEED_CHAIN_RESTARTED: 1, OPENED_AFTER_ABANDONMENT: 1 });
    expect(check(x, 3).detail).toContain('epoch 1 (the first epoch: nothing before it committed its seed), epoch 3 (abandoned: its drawn checks are counted as missed), epoch 4 (it follows an abandoned epoch)');
    expect(lastLine(x)).toBe(resultLine(verify(x)));
    expect(lastLine(x)).toMatch(/^result: PARTIAL: no check failed, but check 3 cannot stand behind everything it looked at/);
    expect(exitCode(verify(x), false)).toBe(3);
    expect(exitCode(verify(x), true)).toBe(0);
  });

  it('WITHOUT a drawn check in the lost week: PARTIAL (EPOCH_ABANDONED), and the rate is not touched: 21 of 21, 100.0%', () => {
    const x = story(0);
    expect(countsLine(x, 'dm')).toContain('checked silently: 21 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 1 left out: epoch not vouched for (in no match, miss or rate, for good)');
    expect(countsLine(x, 'dm')).toContain('left out 0 held 0 voided 0 late, 0 abandoned, counted as missed in the rate, ');
    expect(countsLine(x, 'dm')).toContain('rate: matched 21 of 21 (100.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor');
    expect(check(x, 3).status).toBe('partial');
    expect(partialsOf(x)).toEqual({ EPOCH_ABANDONED: 1, SEED_CHAIN_RESTARTED: 1, OPENED_AFTER_ABANDONMENT: 1 });
    expect(exitCode(verify(x), false)).toBe(3);
  });
});

describe('HONEST: the pack manifest is upgraded in the middle of a week, and weeks pass with nothing written', () => {
  it('a manifest upgrade mid-epoch (both versions on the list): every check passes, both manifests are printed, the checks count', () => {
    const NEXT: PackManifest = { ...MANIFEST, version: '0.4.1' };
    ACCEPTED_IN_TESTS.add(manifestHash(NEXT));
    const s = new Story().warm().open(SEED_1);
    silentChecks(s, 2);
    for (let i = 0; i < 2; i++) { const k = s.pick(true); s.rule(k, DM_REPLY, { item: { manifestHash: manifestHash(NEXT) } }); s.outcome(k, 'replied', 'thread', ['reply']); }
    s.turn();
    const x = export3(s.events(), { manifests: [MANIFEST, NEXT] });
    expect(verify(x)).toMatchObject({ ok: true, partial: false });
    expect(countsLine(x, 'dm')).toContain('checked silently: 4 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 0 left out: epoch not vouched for');
    const text = formatReport(verify(x));
    expect(text).toContain(`manifest  linkedin 0.4.0  ${MANIFEST_HASH}  on this verifier's list  (2 item observations)`);
    expect(text).toContain(`manifest  linkedin 0.4.1  ${manifestHash(NEXT)}  on this verifier's list  (2 item observations)`);
    expect(lastLine(x)).toBe('result: every implemented check passes');
  });

  it('three idle weeks: the next write closes the epoch first; nothing is overdue, nothing is left out but the first epoch, the checks count', () => {
    const s = new Story().warm().open(SEED_1);
    silentChecks(s, 2);
    s.tick(24 * DAY); // nobody writes for more than three weeks
    s.close().open(s.next);
    s.rule(s.pick(false), INVITE_ACCEPT);
    const x = export3(s.events());
    expect(verify(x)).toMatchObject({ ok: true, partial: false });
    expect(countsLine(x, 'dm')).toContain('checked silently: 2 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 0 left out: epoch not vouched for');
    expect(check(x, 3).detail).toContain('LEFT OUT of every match, miss and rate, for good: epoch 1 (the first epoch: nothing before it committed its seed)');
    expect(lastLine(x)).toBe('result: every implemented check passes');
  });
});

describe('the partial codes of this version', () => {
  it('a changed rate is no longer one; lost draws are', () => {
    expect(PARTIAL_CODES).not.toContain('SAMPLE_RATE_CHANGED');
    expect(PARTIAL_CODES).toContain('DRAWS_LOST_TO_TIMING');
  });
});
