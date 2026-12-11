import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { drawU, idem, isDrawn, manifestHash, type EventRecord, type Hex256, type PackManifest } from '@bantuo/core';
import { DRAW_LIMITS, PARTIAL_COUNTS } from '../src/checks.ts';
import { exitCode, formatReport, verifyText, type VerifyOptions } from '../src/report.ts';
import { PARTIAL_CODES } from '../src/walk.ts';
import { ACCEPTED_IN_TESTS } from './accepted.ts';
import { statedRate,
  at, chain, contentOf, DAY, DM_REPLY, DM_SKIP, export3, INVITE_ACCEPT, INVITE_IGNORE, itemKeyOf, itemOf, MANIFEST, MANIFEST_HASH, PERSON, ridOf, SEAT, SEED_1,
  statedMeasures, Story, TH,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The second round of 12/4 on batch F4, after two reviews. The framing: a verifier cannot
 * by itself catch a ledger that holds every seed and key and
 * can hash a log again from the start; that needs an anchor OUTSIDE the ledger (a head
 * receipt held by the edge, and an edge commitment to items: batch F7, not built). So this
 * round does three things, and these tests hold each:
 *   (a) the cheap routes are PARTIAL with no rate (every FORGERY below was "NOT caught");
 *   (b) what a pass does not prove is said on the line of the check itself;
 *   (c) an honest log from before the sampler does not fail.
 * (12/5, F7 piece 4: the verifier now reads the edge's receipts file. With it BOTH forgeries
 * below fail check 7: `t4-f7-4.test.ts`, "the forgeries earlier pieces pinned". The pins
 * below are about a log with NO receipt, which nothing outside the ledger witnesses: there
 * they still pass, and must, since such a log reads byte for byte as it did.)
 * Two forgeries stay open by design until F7. They are PINNED here: the tests show today's
 * behaviour (a pass), so nobody reads the silence as "caught".
 * Every test marked GUARD was run with its guard taken out on purpose and seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number, opts: VerifyOptions = {}) => verify(x, opts).checks.find((c) => c.id === id)!;
const statuses = (x: unknown) => Object.fromEntries(verify(x).checks.filter((c) => c.status !== 'not-in-this-version').map((c) => [c.id, c.status]));
const partialsOf = (x: unknown, id = 3) => Object.fromEntries((check(x, id).partials ?? []).map((p) => [p.code, p.count]));
const rateOf = (x: unknown, kind: string) => verify(x).measures!.kinds.find((k) => k.kind === kind)!.rate;
const seqOf = (events: ReturnType<typeof chain>, type: string, nth = 0) => events.filter((e) => e.type === type)[nth]!.seq;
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
/** Weeks on, as an honest ledger turns them. */
const weeks = (s: Story, n: number) => { for (let i = 0; i < n; i++) s.turn(); return s; };

// The abandon-hop, the withheld outcomes, the week at rate 0 and the abandonment with no epoch after it are in
// `t4-f4-round3.test.ts`: the third round replaced their rule (no rate for 90 days, or for a kind for good) with
// "left out by epoch", and they are told there under it.

// ── A6 ───────────────────────────────────────────────────────────────────────────────────

describe('FORGERY (A6): items moved under a manifest the verifier does not know, with the listed flag left out, so they are never drawn', () => {
  const OWN: PackManifest = { ...MANIFEST, version: '9.9.8' };
  const OWN_HASH = manifestHash(OWN);
  const story = (decisionType: string, rate = 200) => {
    const s = new Story().open(SEED_1, rate);
    s.listed = false;
    const n = s.pick(rate > 0);
    const r = s.rule(n, decisionType, { item: { manifestHash: OWN_HASH } });
    return { s, n, silent: r.silent };
  };

  it('GUARD: check 3 is PARTIAL (UNLISTED_MANIFEST_IN_DRAWING_EPOCH) at the item; it was a pass', () => {
    const { s, silent } = story(INVITE_IGNORE);
    expect(silent).toBe(false); // the seed draws it; the ledger left the flag out, so "no draw was due"
    const events = s.events();
    const x = export3(events, { manifests: [OWN] });
    expect(statuses(x)).toEqual({ 1: 'pass', 2: 'pass', 3: 'partial', 8: 'pass', 9: 'pass', 10: 'pass', 11: 'pass' });
    expect(check(x, 3)).toMatchObject({ status: 'partial', code: 'UNLISTED_MANIFEST_IN_DRAWING_EPOCH', seq: seqOf(events, 'item.observed') });
    expect(partialsOf(x)).toEqual({ UNLISTED_MANIFEST_IN_DRAWING_EPOCH: 1 });
    expect(formatReport(verify(x))).toContain('NOT on this verifier\'s list');
  });

  it('GUARD (12/5, G1; S-1 after the review of F6): what it costs is ONE miss for the ruling the seed draws on the unlisted item; the matches of the kind, in that epoch and in others, count as what they are', () => {
    const story = (parked: boolean) => {
      const s = new Story().warm().open(SEED_1);
      const a = s.pick(true);
      s.rule(a, INVITE_ACCEPT);
      s.outcome(a, 'accepted', 'connections', ['accept']);
      if (parked) { s.listed = false; s.rule(s.pick(true), INVITE_IGNORE, { item: { manifestHash: OWN_HASH } }); s.listed = true; }
      s.turn();
      const b = s.pick(true);
      s.rule(b, INVITE_ACCEPT);
      s.outcome(b, 'accepted', 'connections', ['accept']);
      s.turn();
      return verify(export3(s.events(), { manifests: [MANIFEST, OWN] })).measures!.kinds.find((k) => k.kind === 'invite')!.silent;
    };
    expect(story(false)).toMatchObject({ matches: 2, leftOutEpoch: 0, lostToTiming: 0 });
    expect(story(true)).toMatchObject({ matches: 2, leftOutEpoch: 0, lostToTiming: 1 });
  });

  it('GUARD: without the manifest in the file the kind cannot be shown to be undrawable: it counts', () => {
    const { s } = story('linkedin.follower.follow');
    expect(partialsOf(export3(s.events(), { manifests: null }))).toEqual({ UNLISTED_MANIFEST_IN_DRAWING_EPOCH: 1 });
  });

  it('not partial: a kind no outcome can score (a follower, with its manifest in the file); an epoch at rate 0; a manifest on the list', () => {
    expect(check(export3(story('linkedin.follower.follow').s.events(), { manifests: [OWN] }), 3).status).toBe('pass');
    expect(check(export3(story(INVITE_IGNORE, 0).s.events(), { manifests: [OWN] }), 3).status).toBe('pass');
    ACCEPTED_IN_TESTS.add(OWN_HASH);
    const listed = new Story().open(SEED_1);
    listed.rule(listed.pick(false), INVITE_IGNORE, { item: { manifestHash: OWN_HASH } });
    expect(check(export3(listed.events(), { manifests: [OWN] }), 3).status).toBe('pass');
  });
});

describe('A10: check 8 is PARTIAL when EITHER manifest of a scored check is not on the list: the one at the ruling, or the one the item names at the outcome', () => {
  const OWN: PackManifest = { ...MANIFEST, version: '9.9.7' };
  const OWN_HASH = manifestHash(OWN);
  /**
   * A silent invite ruled under `first`, observed again under `second` (changed content, no void), then accepted: a scored
   * check with two manifests. NO LEDGER WRITES THIS: a change voids the ruling in the same request, and a voided ruling is
   * never scored. From 0.14.0 the walk's rule on voids FAILS such a log on check 8 (`CHANGE_NOT_VOIDED`), and a failure
   * outranks PARTIAL inside one check; the rule this block holds is still applied (the kind gets no rate), and that is
   * what is asserted now.
   */
  const story = (first: string, second: string) => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, INVITE_ACCEPT, { item: { manifestHash: first } }).silent).toBe(true);
    const item = s.recs.find((r) => r.type === 'item.observed' && r.payload['itemId'] === itemOf(n))!;
    const t = s.tick();
    s.push({ ...item, at: t, idempotency_key: `${itemKeyOf(n)}:again`, payload: { ...item.payload, contentHash: contentOf(n + 5000), receivedAt: t, manifestHash: second } });
    s.outcome(n, 'accepted', 'connections', ['accept']);
    s.turn();
    return export3(s.events(), { manifests: [MANIFEST, OWN] });
  };

  it('GUARD: unlisted at the RULING, listed at the outcome', () => {
    const x = story(OWN_HASH, MANIFEST_HASH);
    expect(check(x, 8)).toMatchObject({ status: 'fail', code: 'CHANGE_NOT_VOIDED' });
    expect(rateOf(x, 'invite')).toMatchObject({ shown: false, reason: 'manifest-not-on-list' });
  });

  it('GUARD: listed at the ruling, unlisted at the OUTCOME', () => {
    const x = story(MANIFEST_HASH, OWN_HASH);
    expect(check(x, 8)).toMatchObject({ status: 'fail', code: 'CHANGE_NOT_VOIDED' });
    expect(rateOf(x, 'invite')).toMatchObject({ shown: false, reason: 'manifest-not-on-list' });
  });

  it('listed at both: the kind keeps its rate (check 8 fails only by the rule on voids: this log changes an item and voids nothing)', () => {
    const x = story(MANIFEST_HASH, MANIFEST_HASH);
    expect(check(x, 8)).toMatchObject({ status: 'fail', code: 'CHANGE_NOT_VOIDED', failureCount: 1 });
    expect(rateOf(x, 'invite')).not.toMatchObject({ reason: 'manifest-not-on-list' });
  });
});

describe('A10: inside ONE check a finding outranks PARTIAL', () => {
  it('GUARD: an abandonment (partial) and epochs that skip a number (a failure) in the same log: check 3 FAILS with the failure\'s code', () => {
    const s = new Story().open(SEED_1);
    s.abandon('seed-lost');
    s.epoch++; // skips epoch 2
    s.open(GROUND);
    const events = s.events();
    const c = check({ ...export3(events.slice(0, 3)), events }, 3);
    expect(c.status).toBe('fail');
    expect(c.failures!.map((f) => f.code)).toContain('EPOCH_NOT_CONSECUTIVE');
    expect(c.partials).toBeUndefined();
  });
});

// ── A9 ───────────────────────────────────────────────────────────────────────────────────

describe('FORGERY (A9): the file states a rate for a kind this verifier gives none', () => {
  const run = (runId: string, agreeAB: number, minutes: number): EventRecord => ({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(minutes + 1), idempotency_key: idem.replay(runId), content_hash: null,
    payload: { runId, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH, items: 20, agreeAB, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(minutes), seatId: SEAT } });
  /** 20 silent matches in epoch 2, the week turned, and a replay report (70%). `own`: one more `dm` item of that epoch under a manifest the verifier does not know. */
  const OWN: PackManifest = { ...MANIFEST, version: '9.9.6' };
  const file = (own: boolean) => {
    const s = new Story().warm().open(SEED_1);
    // First in the epoch, so that the kind's newest ruling (which names the manifest its noise floor is read under) is a listed one.
    if (own) { s.listed = false; s.rule(s.pick(true), DM_SKIP, { item: { manifestHash: manifestHash(OWN) } }); s.listed = true; }
    silentChecks(s, 20);
    s.turn();
    const events = chain([...s.recs, run('9a9b9c9d-1e2f-4a3b-8c4d-000000000011', 14, 10 * DAY)]);
    const now = at(11 * DAY);
    const honest = statedMeasures(events, now);
    const rates = [statedRate(honest.kinds.find((k) => k.kind === 'dm')!.tupleHash, 20, 20)];
    const manifests = [MANIFEST, OWN];
    return { plain: export3(events, { exportedAt: now, measures: honest, manifests }), withRate: export3(events, { exportedAt: now, measures: { ...honest, rates }, manifests }) };
  };

  it('with nothing partial the stated rate is the rate of the counts: check 2 passes, and the report prints it', () => {
    const { withRate } = file(false);
    expect(check(withRate, 2).status).toBe('pass');
    expect(rateOf(withRate, 'dm')).toMatchObject({ shown: true, ratePct: 100, noisePct: 70, matches: 20, scored: 20, standing: 'above-floor' });
  });

  it('GUARD (12/5, G1; S-1): the same file with a ruling the seed draws on an item under an unlisted manifest in the epoch: one more miss (20 of 21), the stated 20 of 20 FAILS check 2, and without the rate check 2 passes', () => {
    const { plain, withRate } = file(true);
    // The ruling the seed draws on the unlisted item itself is lost: one miss. 20 of 21.
    expect(rateOf(plain, 'dm')).toMatchObject({ shown: true, matches: 20, scored: 21, standing: 'above-floor' });
    expect(check(plain, 2).status).toBe('pass');
    const c = check(withRate, 2);
    expect(c).toMatchObject({ status: 'fail', code: 'RATE_DIFFERS' });
    const r = verify(withRate);
    expect(r).toMatchObject({ ok: false, partial: false });
    expect(exitCode(r, true)).toBe(1);
  });
});

// ── A3: what a pass of check 3 does not prove ────────────────────────────────────────────

describe('A3: check 3 says on its own line what it does not prove', () => {
  it('a pass, and a PARTIAL, of a log with an epoch carry the standing sentence; a log with no epoch has nothing to say it about', () => {
    const s = new Story().open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    const pass = check(export3(s.events()), 3);
    expect(pass.status).toBe('pass');
    expect(pass.detail!.endsWith(DRAW_LIMITS)).toBe(true);
    expect(DRAW_LIMITS).toContain('item ids are chosen by the ledger, so which items are drawn is not yet bound (that needs a commitment from the edge)');
    expect(DRAW_LIMITS).toContain('without a head receipt held outside the ledger (check 7) a seed is not proven to be older than the rulings of its week');
    // Third round (R3): and the times are the ledger's word.
    expect(DRAW_LIMITS).toContain('Event times are the ledger\'s own word too, and they decide which rulings can be drawn');
    s.abandon();
    expect(check(export3(s.events()), 3).detail!.endsWith(DRAW_LIMITS)).toBe(true);
    const none = new Story();
    none.rule(901, DM_REPLY);
    expect(check(export3(none.events()), 3).detail).toBe('no epoch in this log: nothing to redraw');
  });

  it('every partial code has its meaning and what it counts', () => {
    expect(Object.keys(PARTIAL_COUNTS).sort()).toEqual([...PARTIAL_CODES].sort());
  });
});

// ── OPEN BY DESIGN UNTIL F7: pinned, not caught ──────────────────────────────────────────

describe('PINNED, NOT CAUGHT (open until batch F7: an edge commitment to items, and head receipts)', () => {
  it('PIN (item-id grind): the ledger tries item keys until the items it wants checked are drawn and the others are not. Today this PASSES', () => {
    // An item's id is derived from its first observation's key (V10), and the ledger chooses that
    // key. So it can try keys until the ruling id falls on the side of the draw it wants. Here the
    // "good" items are the ones the seed draws and the "bad" ones are the ones it does not: the
    // fixture's `pick` IS that search. Nothing in a file can tell this from an honest log. What
    // would: the edge committing to an item before the ledger sees it (F7). When F7 lands this
    // test must change: it pins today's behaviour so the gap is not read as closed.
    const s = new Story().warm().open(SEED_1); // epoch 2, which is vouched for: so that the grind is what is shown
    for (let i = 0; i < 5; i++) { const good = s.pick(true); s.rule(good, DM_REPLY); s.outcome(good, 'replied', 'thread', ['reply']); }
    for (let i = 0; i < 5; i++) { const bad = s.pick(false); s.rule(bad, DM_SKIP); s.outcome(bad, 'replied', 'thread', ['reply']); }
    s.turn();
    const x = export3(s.events());
    expect(verify(x)).toMatchObject({ ok: true, partial: false });
    expect(verify(x).measures!.kinds.find((k) => k.kind === 'dm')!.silent).toMatchObject({ matches: 5, misses: 0 });
    // The one thing the verifier does about it today: it says so on the line.
    expect(check(x, 3).detail).toContain('which items are drawn is not yet bound');
  });

  it('PIN (every seed ground at export): the ledger makes the log again from the start, trying seeds until the draws fall where it wants. Today this PASSES', () => {
    // The ledger holds every seed and can hash the whole log again. Given the rulings it already
    // has, it tries seeds for epoch 1 until exactly the three it likes are drawn, then writes the
    // log as if that seed had been committed first. Every commitment in the file is consistent.
    // What would catch it: a head receipt held outside the ledger from before the rulings (check
    // 7, F7). When F7 lands this test must change.
    const good = [1, 2, 3];
    const bad = [4, 5, 6];
    let seed = '' as Hex256;
    for (let i = 0; ; i++) {
      seed = i.toString(16).padStart(64, '0') as Hex256;
      if (good.every((n) => isDrawn(drawU(seed, ridOf(n)), 200)) && bad.every((n) => !isDrawn(drawU(seed, ridOf(n)), 200))) break;
    }
    const s = new Story().warm(seed).open(seed); // epoch 2: the ground seed is "committed" by an epoch 1 the ledger wrote with it
    for (const n of good) { s.rule(n, DM_REPLY); s.outcome(n, 'replied', 'thread', ['reply']); }
    for (const n of bad) { s.rule(n, DM_SKIP); s.outcome(n, 'replied', 'thread', ['reply']); }
    s.turn();
    const x = export3(s.events());
    expect(verify(x)).toMatchObject({ ok: true, partial: false });
    expect(verify(x).measures!.kinds.find((k) => k.kind === 'dm')!.silent).toMatchObject({ matches: 3, misses: 0 });
    expect(check(x, 3).detail).toContain('a seed is not proven to be older than the rulings of its week');
  });
});

// ── A7: an honest log from before the sampler ────────────────────────────────────────────

describe('A7: an honest older log (no epoch) with a 3 ms back-step and an event from a seat just revoked PASSES, with a note', () => {
  const old = () => {
    const s = new Story();
    s.rule(901, DM_REPLY);
    s.rule(902, DM_REPLY);
    return s;
  };
  const backStep = (recs: EventRecord[]) => {
    // The second item was written by a request that landed 3 ms before the event the ledger chained before it.
    const i = recs.findIndex((r) => r.type === 'item.observed' && r.payload['itemId'] === itemOf(902));
    const t = new Date(Date.parse(recs[i - 1]!.at) - 3).toISOString();
    return recs.map((r, j) => (j === i ? { ...r, at: t, payload: { ...r.payload, receivedAt: t } } : r));
  };
  const revoke = (t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:exchange', content_hash: null, type: 'seat.revoked', at: t,
    idempotency_key: idem.seatRevoked(SEAT as never), payload: { seatId: SEAT, reason: 'replaced' } });

  it('GUARD: the back-step is a NOTE on check 1 (how many, the largest step), not a failure; every check passes', () => {
    const x = export3(chain(backStep(old().recs)));
    const r = verify(x);
    expect(r).toMatchObject({ ok: true, partial: false });
    expect(check(x, 1).detail).toContain('NOTE: 1 event is dated before the event before it, all before the log\'s first epoch (largest step 3.000 ms): allowed there up to 5 seconds, refused from the first epoch on');
    expect(exitCode(r, false)).toBe(0);
    // An honest log with no back-step has no note.
    expect(check(export3(old().events()), 1).detail).not.toContain('NOTE');
  });

  it('GUARD: an item posted by a seat just after it was revoked is a NOTE on check 2, not a failure', () => {
    const s = old();
    s.push(revoke(s.tick()));
    s.rule(903, DM_REPLY); // the request was authenticated before the revocation and written after it
    const x = export3(s.events());
    const r = verify(x);
    expect(r).toMatchObject({ ok: true, partial: false });
    // The item and its ruling: two events of the revoked seat.
    expect(check(x, 2).detail).toContain('NOTE: 2 events before the log\'s first epoch were written by a seat that was revoked, expired, never created or without the scope: allowed there, refused from the first epoch on');
    expect(check(export3(old().events()), 2).detail).not.toContain('NOTE');
  });

  it('GUARD: both rules hold from the log\'s first epoch on: the same back-step and the same dead seat AFTER an `epoch.opened` fail', () => {
    const s = old();
    s.open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    const recs = s.recs.map((r, j, all) => (j === all.length - 1 ? { ...r, at: new Date(Date.parse(all[j - 1]!.at) - 3).toISOString() } : r));
    const stepped = chain(recs);
    expect(check({ ...export3(s.events()), events: stepped }, 1)).toMatchObject({ status: 'fail', code: 'time-goes-back', seq: stepped.at(-1)!.seq });
    const t = old();
    t.open(SEED_1);
    t.push(revoke(t.tick()));
    t.rule(t.pick(false), DM_REPLY);
    const dead = t.events();
    const forged = { ...export3(dead.slice(0, 3), { exportedAt: at(t.t + 1) }), events: dead };
    expect(check(forged, 2)).toMatchObject({ status: 'fail' });
    expect(check(forged, 2).detail).toContain('after it was revoked');
  });
});

// ── Through the real command: the exit code ──────────────────────────────────────────────

describe('the real command (`src/cli.ts`, the list the verifier ships): exit codes for this round\'s forgeries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bantuo-verify-f4r2-'));
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  let n = 0;
  const run = (x: unknown, ...flags: string[]) => {
    const f = join(dir, `x${++n}.json`);
    writeFileSync(f, JSON.stringify(x));
    return spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, f, ...flags], { encoding: 'utf8' });
  };
  // Logs with epochs and NO items: nothing here depends on which manifests the shipped list holds.
  const honest = () => export3(new Story().open(SEED_1).turn().events());
  const hop = () => {
    const s = new Story().open(SEED_1);
    s.abandon('seed-lost');
    s.open(s.next);
    s.abandon('seed-lost');
    s.open(GROUND);
    return export3(s.events());
  };

  it('the control: epochs that open and close as they should exit 0', () => {
    const r = run(honest(), '--no-receipts');
    expect(r.stdout).toContain('result: every implemented check passes');
    expect(r.status).toBe(0);
  });

  it('GUARD: the abandon-hop exits 3 and prints PARTIAL with its codes; --allow-partial exits 0 and still prints PARTIAL', () => {
    const r = run(hop());
    expect(r.status).toBe(3);
    expect(r.stdout).toMatch(/check 3 {2}draws recompute from revealed seeds\s+PARTIAL at seq \d+/);
    for (const code of ['EPOCH_ABANDONED', 'OPENED_AFTER_ABANDONMENT', 'SEED_CHAIN_RESTARTED']) expect(r.stdout).toContain(code);
    expect(r.stdout).toContain('result: PARTIAL');
    const allowed = run(hop(), '--allow-partial');
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toContain('result: PARTIAL');
  });

  it('GUARD: a week at rate 0 after sampling began exits 3 (RATE_ZERO_AFTER_SAMPLING)', () => {
    const r = run(export3(new Story().open(SEED_1).turn(0).events()));
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('RATE_ZERO_AFTER_SAMPLING');
  });

  it('GUARD: an abandonment with nothing after it exits 3 (EPOCH_ABANDONED)', () => {
    const s = new Story().open(SEED_1);
    s.abandon();
    const r = run(export3(s.events()));
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('EPOCH_ABANDONED');
  });

  it('GUARD: a stated rate for a kind the verifier gives no rate exits 1 (check 2 fails), with or without --allow-partial', () => {
    // The fixture's manifest is not on the shipped list, so its `dm` kind has no rate here (UNLISTED_MANIFEST_IN_DRAWING_EPOCH).
    const s = new Story().open(SEED_1);
    silentChecks(s, 2);
    s.turn();
    const events = s.events();
    const now = at(s.t + 1);
    const honestCounts = statedMeasures(events, now);
    const rates = [statedRate(honestCounts.kinds[0]!.tupleHash, 20, 20)];
    const partial = run(export3(events, { exportedAt: now, measures: honestCounts }));
    expect(partial.status).toBe(3);
    expect(partial.stdout).toContain('UNLISTED_MANIFEST_IN_DRAWING_EPOCH');
    const r = run(export3(events, { exportedAt: now, measures: { ...honestCounts, rates } }), '--allow-partial');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/check 2 {2}folds recompute\s+FAIL/);
    expect(r.stdout).toContain('RATE_NOT_ALLOWED');
    expect(r.stdout).toContain('result: FAILED');
  });
});
