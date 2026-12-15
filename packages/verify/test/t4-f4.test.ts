import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { idem, itemIdOf, manifestHash, rulingId, type EventRecord, type Hex256, type PackManifest } from '@bantuo/core';
import { CHAIN_LIMITS, guarded } from '../src/checks.ts';
import { duplicateKey } from '../src/export-file.ts';
import { exitCode, formatReport, resultLine, verifyText, type VerifyOptions } from '../src/report.ts';
import { ACCEPTED_IN_TESTS } from './accepted.ts';
import { statedRate,
  at, cardOf, chain, contentOf, DAY, DM_REPLY, DM_SKIP, export3, goodStory, INVITE_ACCEPT, INVITE_IGNORE, itemKeyOf, itemOf, MANIFEST, MANIFEST_HASH,
  nextSeedOf, PERSON, ridOf, SEAT, SEED_1, SEED_2, statedMeasures, Story, TH,
  senderOf,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The second look of 12/4, batch F4: "the verifier must not take the ledger's word". Each
 * FORGERY below is an export a dishonest ledger could write and that verified before 12/4
 * (the review built each one). Every event is chained again after the edit, so every hash
 * is right and check 1's hashing cannot object: only the named check can. Every test marked
 * GUARD was run with its guard taken out on purpose and seen to fail (the list is in the PR).
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number, opts: VerifyOptions = {}) => verify(x, opts).checks.find((c) => c.id === id)!;
const statuses = (x: unknown, opts: VerifyOptions = {}) => Object.fromEntries(verify(x, opts).checks.filter((c) => c.status !== 'not-in-this-version').map((c) => [c.id, c.status]));
const codes = (x: unknown, id: number) => (check(x, id).failures ?? []).map((f) => f.code);
const seqOf = (events: ReturnType<typeof chain>, type: string, n?: number) =>
  events.find((e) => e.type === type && (n === undefined || e.payload['rulingId'] === ridOf(n) || (e.payload['rulingId'] === undefined && e.payload['itemId'] === itemOf(n))))!.seq;
const rateOf = (x: unknown, kind: string, opts: VerifyOptions = {}) => verify(x, opts).measures!.kinds.find((k) => k.kind === kind)!;
afterEach(() => { ACCEPTED_IN_TESTS.clear(); ACCEPTED_IN_TESTS.add(MANIFEST_HASH); });

/** `n` silent `dm` rulings in the open epoch. `match`: each replied to (a match); otherwise ruled `skip` and replied to (a mismatch). */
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

// ── The honest log, first ────────────────────────────────────────────────────────────────

describe('an honest log still verifies, and says what a pass does not prove (V2, V8)', () => {
  const { s } = goodStory();
  const x = export3(s.events());

  it('every implemented check passes; none is partial; the last line says so; exit 0', () => {
    const r = verify(x);
    expect(statuses(x)).toEqual({ 1: 'pass', 2: 'pass', 3: 'pass', 8: 'pass', 9: 'pass', 10: 'pass', 11: 'pass' });
    expect(r).toMatchObject({ ok: true, partial: false });
    expect(formatReport(r).trimEnd().split('\n').at(-1)).toBe('result: every implemented check passes');
    expect(exitCode(r, false)).toBe(0);
  });

  it('V2: check 1\'s line says plainly that it proves internal consistency and NOT that nothing was removed or rewritten', () => {
    const line = check(x, 1).detail!;
    expect(line).toContain(CHAIN_LIMITS);
    expect(CHAIN_LIMITS).toMatch(/internally consistent/);
    expect(CHAIN_LIMITS).toMatch(/does NOT prove that nothing was removed or rewritten/);
    expect(CHAIN_LIMITS).toMatch(/able to recompute the hashes/);
    // Piece 7: the end says the log in hand holds no receipt; it no longer says check 7 does not exist (it shipped in 0.12.0).
    expect(CHAIN_LIMITS).toMatch(/This log holds no receipt, so nothing held outside the ledger binds it: check 7 needs a log whose ledger gives your edge receipts, and your edge's receipts file$/);
    expect(CHAIN_LIMITS).not.toMatch(/not in this version|until head receipts/);
    // The words the old line used are gone: they read as if only a cut-off tail could pass.
    expect(CHAIN_LIMITS).not.toMatch(/detects edits, insertions and deletions/);
  });

  it('V5: the report prints each manifest the log\'s items name: id, version, hash, and whether this verifier accepts it', () => {
    const r = verify(x);
    expect(r.manifests).toEqual([{ hash: MANIFEST_HASH, id: MANIFEST.id, version: MANIFEST.version, accepted: true, observations: 6 }]);
    expect(formatReport(r)).toContain(`manifest  ${MANIFEST.id} ${MANIFEST.version}  ${MANIFEST_HASH}  on this verifier's list  (6 item observations)`);
  });

  it('V1: the checks of the open epoch 2 are in no match or miss; the line says so', () => {
    expect(check(x, 3)).toMatchObject({ status: 'pass', pending: 2 });
    expect(check(x, 3).detail).toContain('its checks are in no match, miss or rate until it closes');
    // Third round (R1): the scored checks of epoch 1 are left out (the first epoch is never vouched for), and the line says which epoch and why.
    expect(formatReport(verify(x))).toMatch(/0 matched, 0 missed, 0 waiting for the epoch to close \(in no match, miss or rate\), 1 left out: epoch not vouched for/);
    expect(check(x, 3).detail).toContain('LEFT OUT of every match, miss and rate, for good: epoch 1 (the first epoch: nothing before it committed its seed)');
  });
});

// ── FORGERY 1: an unclosed epoch with a rate ─────────────────────────────────────────────

describe('FORGERY: an epoch that is never closed, with 25 chosen "checks" and a rate (V1)', () => {
  // Third round (R1): in epoch 2 (`warm`), so that what keeps them out is the open epoch and not the first-epoch rule.
  const s = new Story().warm().open(SEED_1);
  silentChecks(s, 25);
  const events = s.events();
  const soon = at(s.t + 1);

  it('GUARD: no check of an unclosed epoch is a match: 25 wait, 0 matched, and no rate is printed', () => {
    const k = rateOf(export3(events), 'dm');
    expect(k.silent).toMatchObject({ matches: 0, misses: 0, waitingForEpoch: 25 });
    expect(k.rate).toMatchObject({ shown: false, scored: 0 });
    expect(formatReport(verify(export3(events)))).toContain('0 matched, 0 missed, 25 waiting for the epoch to close');
    expect(formatReport(verify(export3(events)))).not.toMatch(/rate \d/);
  });

  it('GUARD: stated counts that call them matches, and a stated rate, fail check 2', () => {
    const honest = statedMeasures(events, soon);
    expect(check(export3(events, { measures: honest }), 2).status).toBe('pass');
    const forged = structuredClone(honest) as { now: string; kinds: Array<{ tupleHash: string; silent: { matches: number; waitingForEpoch: number } }> };
    forged.kinds[0]!.silent.matches = 25;
    forged.kinds[0]!.silent.waitingForEpoch = 0;
    expect(check(export3(events, { measures: forged }), 2)).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
    const rate = statedRate(honest.kinds[0]!.tupleHash, 25, 25);
    expect(check(export3(events, { measures: { ...honest, rates: [rate] } }), 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED' });
  });

  it('GUARD: the same log exported 25 days after the epoch opened fails check 3: EPOCH_OVERDUE (the export\'s own time)', () => {
    expect(check(export3(events), 3).status).toBe('pass'); // a minute after its last event: the epoch may still be open
    // The epoch opened on Monday 2026-12-07: it is overdue from Monday 2026-12-21 00:00 UTC.
    expect(check(export3(events, { exportedAt: '2026-12-20T23:59:59Z' }), 3).status).toBe('pass');
    const c = check(export3(events, { exportedAt: '2026-12-21T00:00:00Z' }), 3);
    expect(c).toMatchObject({ status: 'fail', code: 'EPOCH_OVERDUE', seq: events.filter((e) => e.type === 'epoch.opened')[1]!.seq, failures: [{ why: 'at-export' }] });
    expect(check(export3(events, { exportedAt: at(25 * DAY) }), 3)).toMatchObject({ status: 'fail', code: 'EPOCH_OVERDUE' });
    expect(verify(export3(events, { exportedAt: at(25 * DAY) }))).toMatchObject({ ok: false, partial: false });
  });

  it('GUARD: an EVENT at or past the second Monday, with the epoch still open, fails at that event; the close itself may come that late', () => {
    const late = new Story().open(SEED_1);
    silentChecks(late, 2);
    late.t = 14 * DAY; // Monday 2026-12-21 09:00
    const n = late.pick(false);
    late.rule(n, DM_REPLY);
    const ev = late.events();
    expect(check(export3(ev), 3)).toMatchObject({ status: 'fail', code: 'EPOCH_OVERDUE', seq: seqOf(ev, 'item.observed', n), failures: [{ seqs: [seqOf(ev, 'epoch.opened')] }] });
    // An honest ledger that was idle for a fortnight closes the epoch FIRST, at its next write: that verifies.
    const idle = new Story().open(SEED_1);
    silentChecks(idle, 2);
    idle.t = 14 * DAY;
    idle.close().open(SEED_2, 200, { tick: 0 });
    idle.rule(idle.pick(false), DM_REPLY);
    expect(verify(export3(idle.events())).ok).toBe(true);
  });
});

// ── FORGERY 2: many epochs in minutes (ground seeds) ─────────────────────────────────────

describe('FORGERY: ten epochs in ten minutes, to try seeds until the draws fall where wanted (V4)', () => {
  it('GUARD: an epoch closed in the week it opened in fails check 3 at the close (EPOCH_CLOSED_EARLY), and core refuses the log (check 2)', () => {
    const s = new Story();
    let seed: string = SEED_1;
    for (let i = 0; i < 10; i++) {
      s.open(seed, 200, { tick: i === 0 ? 1 : 0 });
      s.rule(s.pick(false), DM_REPLY);
      seed = s.next;
      s.close(s.seed, { early: true });
    }
    const events = s.events();
    const firstClose = seqOf(events, 'epoch.closed');
    const x = export3(events.slice(0, 5), { exportedAt: at(s.t + 1) });
    const forged = { ...x, events };
    expect(check(forged, 1).status).toBe('pass');
    expect(check(forged, 3)).toMatchObject({ status: 'fail', code: 'EPOCH_CLOSED_EARLY', seq: firstClose });
    expect(check(forged, 2)).toMatchObject({ status: 'fail', seq: firstClose, detail: expect.stringContaining('closes in the week it opened in') });
  });

  it('GUARD: an epoch that opens with a seed made AFTER the last one opened (not the committed one) fails: SEED_NOT_COMMITTED', () => {
    const s = new Story().open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    s.tick(7 * DAY);
    const fresh = nextSeedOf(SEED_2); // any seed but the one epoch 1 committed to (SEED_2)
    s.close().open(fresh, 200, { tick: 0 });
    const events = s.events();
    const x = { ...export3(events.slice(0, 3)), events, exportedAt: at(s.t + 1) };
    const second = events.filter((e) => e.type === 'epoch.opened')[1]!.seq;
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'SEED_NOT_COMMITTED', seq: second, failures: [{ seqs: [seqOf(events, 'epoch.opened')] }, { code: 'FOLD_STOPPED' }] });
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: second, detail: expect.stringContaining('not the one epoch 1 committed to') });
    // With the committed seed the same log verifies.
    const honest = new Story().open(SEED_1);
    honest.rule(honest.pick(false), DM_REPLY);
    honest.turn();
    expect(verify(export3(honest.events())).ok).toBe(true);
  });

  it('GUARD: epochs that skip a number fail: EPOCH_NOT_CONSECUTIVE', () => {
    const s = new Story().open(SEED_1);
    const recs = s.recs.map((r) => (r.type === 'epoch.opened' ? { ...r, idempotency_key: idem.epochOpened(2), payload: { ...r.payload, epoch: 2 } } : r));
    const events = chain(recs);
    expect(check({ ...export3(s.events()), events }, 3)).toMatchObject({ status: 'fail', code: 'EPOCH_NOT_CONSECUTIVE' });
  });
});

// ── FORGERY 3 and 4: event times that go back ────────────────────────────────────────────

describe('FORGERY: a back-dated outcome, and a ruling dated 25 hours late (V3)', () => {
  it('GUARD: an outcome dated before the events around it fails check 1 at that event (time-goes-back), and check 2', () => {
    const { s, silentInvite } = goodStory();
    const recs = [...s.recs];
    const i = recs.findIndex((r) => r.type === 'outcome.observed' && r.payload['rulingId'] === ridOf(silentInvite));
    // Dated back to just after its ruling, though the log wrote it later (after the other outcomes).
    const back = recs[recs.findIndex((r) => r.type === 'ruling.recorded' && r.payload['rulingId'] === ridOf(silentInvite)) + 2]!.at;
    recs[i] = { ...recs[i]!, at: back, payload: { ...recs[i]!.payload, observedAt: back } };
    const events = chain(recs);
    const x = { ...export3(s.events()), events };
    expect(check(x, 1)).toMatchObject({ status: 'fail', seq: events[i]!.seq, code: 'time-goes-back', detail: expect.stringContaining('dated before the event before it') });
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: events[i]!.seq, detail: expect.stringContaining('before the time of the event before it') });
    expect(verify(x)).toMatchObject({ ok: false, partial: false });
  });

  it('GUARD: a ruling dated 25 hours after its item (so it is "late" and needs no draw), with the next events at their true times, fails check 1 at the next event', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, DM_REPLY).silent).toBe(true);
    const recs = s.recs.filter((r) => r.type !== 'check.drawn');
    const i = recs.findIndex((r) => r.type === 'ruling.recorded');
    const late = new Date(Date.parse(recs[i]!.at) + 25 * 3600_000).toISOString().replace('.000Z', 'Z');
    recs[i] = { ...recs[i]!, at: late };
    recs[i + 1] = { ...recs[i + 1]!, payload: { ...recs[i + 1]!.payload, verdict: 'card', reason: 'shadow', showsRuling: true } };
    const events = chain(recs);
    const x = { ...export3(events.slice(0, 2)), events, exportedAt: at(2 * DAY) };
    expect(check(x, 1)).toMatchObject({ status: 'fail', seq: events[i + 1]!.seq, code: 'time-goes-back' });
    // Dated late all the way down (the verdict too), the log is in order, and the ruling is simply a late one: no draw is due.
    recs[i + 1] = { ...recs[i + 1]!, at: late };
    const all = chain(recs);
    expect(check({ ...export3(all), exportedAt: at(2 * DAY) }, 1).status).toBe('pass');
  });

  it('events of one time are in order: a ruling, its draw and its verdict share a time', () => {
    const { s } = goodStory();
    const draw = s.recs.findIndex((r) => r.type === 'check.drawn');
    expect(s.recs[draw - 1]!.at).toBe(s.recs[draw]!.at);
    expect(s.recs[draw + 1]!.at).toBe(s.recs[draw]!.at);
    expect(check(export3(s.events()), 1).status).toBe('pass');
  });
});

// ── FORGERY 5: a ruling between two epochs ───────────────────────────────────────────────

describe('FORGERY: a ruling placed between two epochs, where no seed draws it (V4, V7)', () => {
  /** Epoch 1 closes; a `kind` item is ruled with no epoch open; then epoch 2 opens. */
  const between = (decisionType: string) => {
    const s = new Story().open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    s.tick(7 * DAY);
    s.close();
    const { epoch, rate } = s;
    s.epoch = 0; // the fixture draws only inside an epoch
    const n = s.pick(true);
    s.rule(n, decisionType);
    s.epoch = epoch;
    s.rate = rate;
    s.open(SEED_2);
    return { s, n, events: s.events() };
  };

  it('GUARD: the event after the close is not the next opening (EPOCH_OPEN_NOT_ADJACENT), the ruling is outside any epoch (RULING_OUTSIDE_EPOCH), and core refuses the log', () => {
    const { n, events } = between(DM_REPLY);
    const x = { ...export3(events.slice(0, 3)), events, exportedAt: at(8 * DAY) };
    const closed = seqOf(events, 'epoch.closed');
    const c = check(x, 3);
    expect(c).toMatchObject({ status: 'fail', code: 'EPOCH_OPEN_NOT_ADJACENT', seq: events.find((e) => e.seq > closed)!.seq });
    expect(codes(x, 3)).toContain('RULING_OUTSIDE_EPOCH');
    expect(c.failures!.find((f) => f.code === 'RULING_OUTSIDE_EPOCH')!.seq).toBe(seqOf(events, 'ruling.recorded', n));
    expect(check(x, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('an epoch closed just before this event') });
  });

  it('a ruling of a kind no outcome can score (a follower) is not "outside an epoch": only the gap itself is named', () => {
    const { events } = between('linkedin.follower.follow');
    const x = { ...export3(events.slice(0, 3)), events, exportedAt: at(8 * DAY) };
    expect(codes(x, 3)).toContain('EPOCH_OPEN_NOT_ADJACENT');
    expect(codes(x, 3)).not.toContain('RULING_OUTSIDE_EPOCH');
  });

  it('GUARD: without its manifest a ruling outside an epoch cannot be told from one that could be drawn: it fails, saying so', () => {
    const { events } = between('linkedin.follower.follow');
    const x = { ...export3(events.slice(0, 3), { manifests: null }), events, exportedAt: at(8 * DAY) };
    expect(check(x, 3).failures!.find((f) => f.code === 'RULING_OUTSIDE_EPOCH')).toMatchObject({ why: 'manifest-missing' });
  });

  it('after an ABANDONED epoch the gap is explained: rulings with no epoch open are not a FAILURE, and the next epoch may open later; since the second round it is PARTIAL, never a pass', () => {
    const s = new Story().open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    s.abandon('seed-lost');
    const { epoch } = s;
    s.epoch = 0;
    s.rule(s.pick(true), DM_REPLY);
    s.epoch = epoch;
    const x = export3(s.events());
    // Second round (A1, A5): it was a pass. See `t4-f4-round2.test.ts` for the codes and the rates.
    expect(check(x, 3)).toMatchObject({ status: 'partial', unverifiable: 1 });
    expect(check(x, 3).failures).toBeUndefined();
    expect(check(x, 3).detail).toContain('1 ruling outside any epoch');
    s.open(s.next);
    expect(check(export3(s.events()), 3).status).toBe('partial');
  });

  it('rulings before the log\'s first epoch are not a finding: the sampler did not exist yet', () => {
    const s = new Story();
    s.rule(901, DM_REPLY); // no epoch yet: the fixture has no seed to pick by
    s.open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    expect(verify(export3(s.events())).ok).toBe(true);
  });

  it('V7: an epoch opened at rate 0 is said by name: nothing is drawn in it', () => {
    const s = new Story().open(SEED_1, 0);
    s.rule(s.pick(false), DM_REPLY);
    expect(check(export3(s.events()), 3).detail).toContain('1 epoch opened at rate 0: nothing is drawn in it');
  });
});

// ── FORGERY 6: a bad epoch, abandoned ────────────────────────────────────────────────────

describe('FORGERY: five misses, then the epoch is abandoned (V6, V8)', () => {
  const s = new Story().open(SEED_1);
  silentChecks(s, 5, false);
  s.abandon();
  const events = s.events();
  const x = export3(events);

  it('GUARD: check 3 is PARTIAL, not a pass: at the abandonment, EPOCH_ABANDONED and ABANDONED_WITH_DRAWN_CHECKS for 5 checks', () => {
    const c = check(x, 3);
    expect(c).toMatchObject({ status: 'partial', code: 'EPOCH_ABANDONED', seq: seqOf(events, 'epoch.abandoned'),
      partials: [{ code: 'EPOCH_ABANDONED', count: 1 }, { code: 'ABANDONED_WITH_DRAWN_CHECKS', count: 5, seq: seqOf(events, 'epoch.abandoned') }] });
    expect(c.detail).toContain('nobody can tell whether a bad week was dropped this way');
    expect(statuses(x)).toEqual({ 1: 'pass', 2: 'pass', 3: 'partial', 8: 'pass', 9: 'pass', 10: 'pass', 11: 'pass' });
  });

  it('GUARD: no rate for the kind it touched, whatever its other checks are; the counts say abandoned', () => {
    const k = rateOf(x, 'dm');
    expect(k.silent).toMatchObject({ matches: 0, misses: 0, leftOutAbandoned: 5 });
    // Last round: the five are counted as MISSED in the rate (5 scored, all misses: too few for a rate here), not left out of it.
    expect(k.rate).toMatchObject({ shown: false, scored: 5 });
    expect(formatReport(verify(x))).toContain('left out 0 held 0 voided 0 late, 5 abandoned, counted as missed in the rate');
  });

  it('GUARD (V8): the report prints PARTIAL in capitals, the last line is not "every implemented check passes", and the exit code is 3 unless --allow-partial', () => {
    const r = verify(x);
    expect(r).toMatchObject({ ok: false, partial: true });
    const text = formatReport(r);
    expect(text).toMatch(/check 3 {2}draws recompute from revealed seeds\s+PARTIAL at seq \d+/);
    const last = text.trimEnd().split('\n').at(-1)!;
    expect(last).toBe(resultLine(r));
    expect(last).toMatch(/^result: PARTIAL: no check failed, but check 3 cannot stand behind everything it looked at/);
    expect(last).toContain('This is not a pass');
    expect(text).not.toContain('every implemented check passes');
    expect(exitCode(r, false)).toBe(3);
    expect(exitCode(r, true)).toBe(0);
    // A failure is never softened by --allow-partial, and a full pass is 0 either way.
    expect(exitCode({ ok: false, partial: false }, true)).toBe(1);
    expect(exitCode({ ok: true, partial: false }, false)).toBe(0);
  });

  it('an epoch abandoned BEFORE any of its checks was scored is PARTIAL too (second round, A2: it was a pass), and still named as not verifiable', () => {
    const t = new Story().open(SEED_1);
    const k = t.pick(true);
    t.rule(k, DM_REPLY);
    t.abandon();
    const c = check(export3(t.events()), 3);
    expect(c).toMatchObject({ status: 'partial', unverifiable: 1 });
    expect(c.partials!.map((p) => p.code)).toEqual(['EPOCH_ABANDONED', 'ABANDONED_WITH_DRAWN_CHECKS']);
    expect(c.detail).toContain('epoch 1 not verifiable: abandoned (operator-stop)');
  });

  it('GUARD: a failure outranks partial: the same log with ANOTHER check failing (the export dated before its last event) is not "partial", and the report says FAILED', () => {
    const forged = { ...x, exportedAt: at(0) };
    expect(statuses(forged)).toMatchObject({ 2: 'fail', 3: 'partial' });
    const r = verify(forged);
    expect(r).toMatchObject({ ok: false, partial: false });
    expect(formatReport(r).trimEnd().split('\n').at(-1)).toBe('result: FAILED');
    expect(exitCode(r, true)).toBe(1);
  });
});

// ── FORGERY 7: a self-serving manifest ───────────────────────────────────────────────────

describe('FORGERY: a manifest in which one outcome matches every action, marked as listed by the ledger (V5)', () => {
  /** The fixture's manifest, with `accepted` matching every action of an invite: every check under it is a match. */
  const OWN: PackManifest = { ...MANIFEST, version: '9.9.9', kinds: MANIFEST.kinds.map((k) => (k.kind === 'invite'
    ? { ...k, outcomes: [{ outcome: 'accepted', bases: ['connections' as const], actions: ['accept', 'ignore', 'leave'] }, { outcome: 'gone', bases: ['connections' as const], actions: ['ignore'] }] } : k)) };
  const OWN_HASH = manifestHash(OWN);
  /** Five silent invites ruled `ignore` and then accepted: mismatches under the published manifest, matches under the ledger's own. */
  const story = (hash: string, actions: string[]) => {
    const s = new Story().open(SEED_1);
    for (let i = 0; i < 5; i++) {
      const n = s.pick(true);
      s.rule(n, INVITE_IGNORE, { item: { manifestHash: hash } });
      s.outcome(n, 'accepted', 'connections', actions);
    }
    s.turn();
    return s.events();
  };

  it('under the manifest the verifier knows, the five are mismatches (awaiting an answer); nothing is partial', () => {
    const x = export3(story(MANIFEST_HASH, ['accept']));
    expect(statuses(x)[8]).toBe('pass');
    expect(rateOf(x, 'invite').silent).toMatchObject({ matches: 0, awaitingAnswer: 5 });
  });

  it('GUARD: under the ledger\'s own manifest they are "5 matched"; check 8 is PARTIAL, there is no rate for the kind, and the manifest is printed as NOT on the list', () => {
    const x = export3(story(OWN_HASH, ['accept', 'ignore', 'leave']), { manifests: [OWN] });
    // Second round (A6): check 3 is PARTIAL as well: the items stood under that manifest while an epoch drew.
    expect(statuses(x)).toEqual({ 1: 'pass', 2: 'pass', 3: 'partial', 8: 'partial', 9: 'pass', 10: 'pass', 11: 'pass' });
    expect(check(x, 3)).toMatchObject({ code: 'UNLISTED_MANIFEST_IN_DRAWING_EPOCH', partials: [{ count: 5 }] });
    const c = check(x, 8);
    expect(c).toMatchObject({ status: 'partial', code: 'SCORED_UNDER_UNLISTED_MANIFEST', partials: [{ code: 'SCORED_UNDER_UNLISTED_MANIFEST', count: 5 }] });
    expect(c.detail).toContain('what counts as a match was the ledger\'s own word');
    const k = rateOf(x, 'invite');
    // Third round: the five "matches" are not even printed as matches: the epoch is left out for this kind (A6, per epoch).
    expect(k.silent).toMatchObject({ matches: 0, leftOutEpoch: 5 });
    expect(k.rate).toMatchObject({ shown: false, reason: 'manifest-not-on-list' });
    const r = verify(x);
    expect(r).toMatchObject({ ok: false, partial: true });
    expect(r.manifests).toEqual([{ hash: OWN_HASH, id: OWN.id, version: '9.9.9', accepted: false, observations: 5 }]);
    const text = formatReport(r);
    expect(text).toContain(`manifest  ${OWN.id} 9.9.9  ${OWN_HASH}  NOT on this verifier's list  (5 item observations)`);
    expect(text).toContain('no rate: a check of this kind was scored under a manifest that is not on this verifier\'s list');
    expect(text.trimEnd().split('\n').at(-1)).toMatch(/^result: PARTIAL: no check failed, but check 3, 8 /);
  });

  it('GUARD: 20 such "matches" and a noise floor would have printed a rate: the verifier prints none', () => {
    const s = new Story().open(SEED_1);
    for (let i = 0; i < 20; i++) {
      const n = s.pick(true);
      s.rule(n, INVITE_IGNORE, { item: { manifestHash: OWN_HASH } });
      s.outcome(n, 'accepted', 'connections', ['accept', 'ignore', 'leave']);
    }
    s.turn();
    const k = rateOf(export3(s.events(), { manifests: [OWN] }), 'invite');
    expect(k.silent).toMatchObject({ matches: 0, leftOutEpoch: 20 });
    expect(k.rate).toEqual({ shown: false, reason: 'manifest-not-on-list', scored: 0, needed: 20 });
  });

  it('GUARD: under a manifest the verifier accepts, an item that does not say `manifestListed` while an epoch that draws is open fails check 3 (LISTED_FLAG_MISSING)', () => {
    const s = new Story().open(SEED_1);
    s.listed = false;
    const n = s.pick(true);
    expect(s.rule(n, DM_REPLY).silent).toBe(false); // the ledger left the flag out, so "nothing was due a draw"
    const events = s.events();
    expect(check(export3(events), 3)).toMatchObject({ status: 'fail', code: 'LISTED_FLAG_MISSING', seq: seqOf(events, 'item.observed', n), failures: [{ seqs: [seqOf(events, 'epoch.opened')] }] });
    // In an epoch that draws nothing (rate 0), and before any epoch, the flag is not required.
    const zero = new Story().open(SEED_1, 0);
    zero.listed = false;
    zero.rule(zero.pick(false), DM_REPLY);
    expect(check(export3(zero.events()), 3).status).toBe('pass');
    const none = new Story();
    none.listed = false;
    none.rule(901, DM_REPLY);
    expect(verify(export3(none.events())).ok).toBe(true);
  });

  it('the list the verifier SHIPS is the published LinkedIn manifests the ledger lists (0.2.0, 0.3.0, and 0.4.0 since 0.18.0) and X 0.1.0 (since 0.23.0), by the hashes `@bantuo/packs` pins', async () => {
    const real = await vi.importActual<typeof import('../src/manifest-list.ts')>('../src/manifest-list.ts');
    // Third round (R5): 0.4.0 joined it only in the change that put it on the ledger's list (cutover piece B6, 0.18.0; a test
    // in the ledger's package holds the two lists together).
    expect(real.ACCEPTED_MANIFESTS.map((m) => `${m.id} ${m.version}`)).toEqual(['pack-linkedin 0.2.0', 'pack-linkedin 0.3.0', 'pack-linkedin 0.4.0', 'pack-x 0.1.0']);
    // The pack's own pinned hashes, read as text (the verifier does not depend on the packs package). Since B6 the plain
    // constant is 0.4.0's (the manifest the pack registers) and 0.3.0's has its own literal.
    const src = readFileSync(new URL('../../packs/src/linkedin/manifest.ts', import.meta.url), 'utf8');
    const pinned = (name: string) => new RegExp(`export const ${name} = '([0-9a-f]{64})';`).exec(src)![1]!;
    const xSrc = readFileSync(new URL('../../packs/src/x/manifest.ts', import.meta.url), 'utf8');
    const xPinned = /export const X_MANIFEST_HASH_0_1_0 = '([0-9a-f]{64})';/.exec(xSrc)![1]!;
    expect(real.ACCEPTED_MANIFESTS.map((m) => m.hash)).toEqual([pinned('LINKEDIN_MANIFEST_HASH_0_2_0'), pinned('LINKEDIN_MANIFEST_HASH_0_3_0'), pinned('LINKEDIN_MANIFEST_HASH'), xPinned]);
    for (const m of real.ACCEPTED_MANIFESTS) expect(real.isAcceptedManifest(m.hash)).toBe(true);
    // No made-up manifest is on it: the fixture's is accepted only because the test setup adds it.
    expect(real.isAcceptedManifest(MANIFEST_HASH)).toBe(false);
    expect(real.isAcceptedManifest(OWN_HASH)).toBe(false);
  });
});

// ── FORGERY 8: `now` before the last event ───────────────────────────────────────────────

describe('FORGERY: a time for "now" before the log\'s last event, to hide a later, lower replay report (V12)', () => {
  /** 20 silent matches, the week turned, then two replay reports: 90% on day 10 and 70% on day 17. */
  const run = (runId: string, agreeAB: number, minutes: number): EventRecord => ({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(minutes + 1), idempotency_key: idem.replay(runId), content_hash: null,
    payload: { runId, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH, items: 20, agreeAB, agreePersonA: 12, agreePersonB: 13, personReplied: 15, started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(minutes), seatId: SEAT } });
  const s = new Story().warm().open(SEED_1); // third round (R1): epoch 2, so the checks count
  silentChecks(s, 20);
  s.turn();
  const events = chain([...s.recs, run('9a9b9c9d-1e2f-4a3b-8c4d-000000000001', 18, 10 * DAY), run('9a9b9c9d-1e2f-4a3b-8c4d-000000000002', 14, 17 * DAY)]);
  const between = at(12 * DAY);

  it('read at the log\'s end, the floor holds BOTH reports (32 of 40) and the rate is printed beside it', () => {
    const k = rateOf(export3(events), 'dm');
    expect(k.rate).toMatchObject({ shown: true, ratePct: 100, noisePct: 80, floorAgreeAB: 32, floorItems: 40, floorRuns: 2 });
  });

  it('GUARD: --now before the last event fails check 2 (NOW_BEFORE_LAST_EVENT), and no counts are printed at that time', () => {
    const r = verify(export3(events), { now: between });
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', code: 'NOW_BEFORE_LAST_EVENT', seq: events.at(-1)!.seq });
    expect(r.measures).toBeUndefined();
    expect(formatReport(r)).not.toMatch(/rate \d/);
    expect(r.ok).toBe(false);
    // At or after the last event it is read.
    expect(verify(export3(events), { now: events.at(-1)!.at }).checks.find((c) => c.id === 2)!.status).toBe('pass');
  });

  it('GUARD: an export dated before its own last event fails check 2 (EXPORTED_BEFORE_LAST_EVENT)', () => {
    expect(check(export3(events, { exportedAt: between }), 2)).toMatchObject({ status: 'fail', code: 'EXPORTED_BEFORE_LAST_EVENT' });
    expect(verify(export3(events, { exportedAt: between })).measures).toBeUndefined();
  });

  it('GUARD: stated counts read at a time before the last event fail check 2 (MEASURES_NOW_BEFORE_LAST_EVENT), also with a rate beside the hidden 90%', () => {
    const m = statedMeasures(events, between);
    const rate = statedRate(TH, 20, 20, 18, 20);
    expect(check(export3(events, { measures: m }), 2)).toMatchObject({ status: 'fail', code: 'MEASURES_NOW_BEFORE_LAST_EVENT' });
    expect(check(export3(events, { measures: { ...m, rates: [rate] } }), 2)).toMatchObject({ status: 'fail', code: 'MEASURES_NOW_BEFORE_LAST_EVENT' });
  });
});

// ── FORGERY 9: a seat the log never created ──────────────────────────────────────────────

describe('FORGERY: rulings and outcomes from a seat the log never created, or revoked (V11)', () => {
  it('GUARD: without the seat\'s `seat.created` the log does not fold: check 2 fails at the first seat event, and nothing after it is checked', () => {
    const { s } = goodStory();
    const events = chain(s.recs.filter((r) => r.type !== 'seat.created'));
    const x = { ...export3(s.events()), events };
    const first = events.find((e) => e.actor_kind === 'seat')!.seq;
    expect(check(x, 1).status).toBe('pass');
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: first, detail: expect.stringContaining('which the log never created') });
    for (const id of [3, 8, 9, 10]) expect(check(x, id), `check ${id}`).toMatchObject({ status: 'fail', code: 'FOLD_STOPPED', seq: first });
  });

  it('GUARD: an outcome written by a seat after it was revoked fails check 2 at the outcome', () => {
    const { s, shownInvite } = goodStory();
    const recs = [...s.recs];
    const i = recs.findIndex((r) => r.type === 'outcome.observed' && r.payload['rulingId'] === ridOf(shownInvite));
    recs.splice(i, 0, { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, type: 'seat.revoked', at: recs[i - 1]!.at, idempotency_key: idem.seatRevoked(SEAT as never), content_hash: null, payload: { seatId: SEAT, reason: 'person' } });
    const events = chain(recs);
    const x = { ...export3(s.events()), events };
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: events[i + 1]!.seq, detail: expect.stringContaining('after it was revoked') });
  });

  it('GUARD: a seat without `outcomes:write` cannot have written an outcome', () => {
    const { s } = goodStory();
    const recs = s.recs.map((r) => (r.type === 'seat.created' ? { ...r, payload: { ...r.payload, scopes: ['items:write', 'rulings:write', 'holds:write'] } } : r));
    const events = chain(recs);
    expect(check({ ...export3(s.events()), events }, 2)).toMatchObject({ status: 'fail', seq: seqOf(events, 'outcome.observed'), detail: expect.stringContaining('does not hold the scope for it') });
  });
});

// ── V10: the item id ─────────────────────────────────────────────────────────────────────

describe('V10: an item first observed after the log\'s first epoch has the id its first observation\'s key gives', () => {
  const observed = (itemId: string, key: string, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: t, idempotency_key: key, content_hash: 'a'.repeat(64) as Hex256,
    payload: { itemId, channel: 'linkedin', kind: 'follower', contentHash: contentOf(900), receivedAt: t, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH, manifestListed: true } });
  const RANDOM = '0b1c2d3e-4f5a-4b6c-8d7e-8f9a0b1c2d3e';

  it('GUARD: an id the ledger chose freely fails check 3 (ITEM_ID_NOT_DERIVED) at the item; the derived id passes', () => {
    const s = new Story().open(SEED_1);
    const key = itemKeyOf(900);
    s.push(observed(RANDOM, key, s.tick()));
    const events = s.events();
    expect(check(export3(events), 3)).toMatchObject({ status: 'fail', code: 'ITEM_ID_NOT_DERIVED', seq: events.at(-1)!.seq, failures: [{ seqs: [seqOf(events, 'epoch.opened')] }] });
    const t = new Story().open(SEED_1);
    t.push(observed(itemIdOf(PERSON, key), key, t.tick()));
    expect(verify(export3(t.events())).ok).toBe(true);
    expect(itemOf(900)).toBe(itemIdOf(PERSON, key));
  });

  it('an item observed BEFORE the first epoch keeps the id it was given, and so does its later observation', () => {
    const s = new Story();
    s.push(observed(RANDOM, itemKeyOf(900), s.tick()));
    s.open(SEED_1);
    s.push({ ...observed(RANDOM, idem.itemChanged(RANDOM as never, 2), s.tick()), payload: { ...observed(RANDOM, '', at(0)).payload, contentHash: contentOf(901), receivedAt: at(s.t) } });
    expect(verify(export3(s.events())).ok).toBe(true);
  });
});

// ── V14: a key that stands twice ─────────────────────────────────────────────────────────

describe('V14: a key that stands twice in one object makes a file unreadable', () => {
  const { s } = goodStory();
  const text = JSON.stringify(export3(s.events()));

  it('GUARD: two `exportedAt`, or two `events`, at the top of the file are refused (JSON.parse would keep the last and say nothing)', () => {
    expect(verifyText(text, neverGotReceipt()).ok).toBe(true);
    const twice = text.replace('"exportedAt":', '"exportedAt":"2020-01-01T00:00:00Z","exportedAt":');
    expect(JSON.parse(twice).exportedAt).toBe(JSON.parse(text).exportedAt); // what a parser alone would have read
    expect(verifyText(twice)).toMatchObject({ ok: false, checks: [], problem: 'not a readable export: "exportedAt" stands twice in one object' });
    const events = text.replace('"events":', '"events":[],"events":');
    expect(verifyText(events)).toMatchObject({ ok: false, problem: expect.stringContaining('"events" stands twice') });
  });

  it('GUARD: at any depth, and written with an escape: a payload with two `rulingId` keys is refused', () => {
    const nested = text.replace('"verdict":', '"verdict":"held","verdict":');
    expect(verifyText(nested)).toMatchObject({ ok: false, problem: expect.stringContaining('"verdict" stands twice') });
    const escaped = text.replace('"verdict":', '"\\u0076erdict":"held","verdict":');
    expect(verifyText(escaped)).toMatchObject({ ok: false, problem: expect.stringContaining('"verdict" stands twice') });
  });

  it('duplicateKey: the same key in two different objects, a key that equals a value, and a brace inside a string are not duplicates', () => {
    expect(duplicateKey('{"a":1,"b":{"a":2},"c":[{"a":3},{"a":4}]}')).toBeNull();
    expect(duplicateKey('{"a":"a","b":"a"}')).toBeNull();
    expect(duplicateKey('{"a":"{\\"a\\":1,\\"a\\":2}","b":"x,y"}')).toBeNull();
    expect(duplicateKey('{"a":[1,2,{"x":1}],"b":{}}')).toBeNull();
    expect(duplicateKey('{"a":1,"a":2}')).toBe('a');
    expect(duplicateKey('{"a":{"b":1,"c":2,"b":3}}')).toBe('b');
    expect(duplicateKey('[{"k":1},{"k":1,"k":2}]')).toBe('k');
    expect(duplicateKey('{"a\\"b":1,"a\\"b":2}')).toBe('a"b');
  });

  it('a key that is not a plain identifier is not printed; a --manifests file is held to the same rule', () => {
    const odd = text.replace('"exportedAt":', '"a b<c>":1,"a b<c>":2,"exportedAt":');
    expect(verifyText(odd).problem).toBe('not a readable export: a key stands twice in one object');
    const manifests = JSON.stringify([MANIFEST]).replace('"version":', '"version":"0.0.1","version":');
    expect(verifyText(text, { manifestsText: manifests })).toMatchObject({ ok: false, problem: expect.stringContaining('"version" stands twice') });
  });
});

// ── V16: guards that had no failing test ─────────────────────────────────────────────────

describe('V16: the walk names what core then refuses, and a check that throws is never a pass', () => {
  it('GUARD (SILENT_WITHOUT_DRAW): a silent verdict on a ruling that was not drawn is named at the verdict', () => {
    const { s, shownDm } = goodStory();
    const recs = [...s.recs];
    const i = recs.findIndex((r) => r.type === 'verdict.issued' && r.payload['rulingId'] === ridOf(shownDm));
    recs[i] = { ...recs[i]!, payload: { ...recs[i]!.payload, verdict: 'silent', reason: 'spot-check', showsRuling: false } };
    const events = chain(recs);
    expect(check({ ...export3(s.events()), events }, 3)).toMatchObject({ status: 'fail', code: 'SILENT_WITHOUT_DRAW', seq: events[i]!.seq, failures: [{ code: 'SILENT_WITHOUT_DRAW' }, { code: 'FOLD_STOPPED' }] });
  });

  it('GUARD (SILENT_VERDICT_MISSING): a drawn ruling of a closed epoch with no verdict at all is named at its draw', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    s.rule(n, DM_REPLY);
    s.turn();
    const recs = s.recs.filter((r) => !(r.type === 'verdict.issued' && r.payload['rulingId'] === ridOf(n)));
    const events = chain(recs);
    const x = export3(events);
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'SILENT_VERDICT_MISSING', seq: seqOf(events, 'check.drawn', n), failures: [{ seqs: [seqOf(events, 'ruling.recorded', n)] }] });
  });

  it('GUARD (DRAW_IN_OTHER_EPOCH): a draw that names another epoch than the one its ruling was recorded in is named at the draw', () => {
    const { s, silentDm } = goodStory();
    const recs = [...s.recs];
    const i = recs.findIndex((r) => r.type === 'check.drawn' && r.payload['rulingId'] === ridOf(silentDm));
    recs[i] = { ...recs[i]!, payload: { ...recs[i]!.payload, epoch: 2 } };
    const events = chain(recs);
    expect(check({ ...export3(s.events()), events }, 3)).toMatchObject({ status: 'fail', code: 'DRAW_IN_OTHER_EPOCH', seq: events[i]!.seq, failures: [{ seqs: [events[i - 1]!.seq] }, { code: 'FOLD_STOPPED' }] });
  });

  it('GUARD (UNKNOWN_ITEM): an outcome that names another item than its ruling\'s is named at the outcome', () => {
    const { s, shownInvite, shownDm } = goodStory();
    const recs = [...s.recs];
    const i = recs.findIndex((r) => r.type === 'outcome.observed' && r.payload['rulingId'] === ridOf(shownInvite));
    recs[i] = { ...recs[i]!, payload: { ...recs[i]!.payload, itemId: itemOf(shownDm) } };
    const events = chain(recs);
    expect(check({ ...export3(s.events()), events }, 8)).toMatchObject({ status: 'fail', code: 'UNKNOWN_ITEM', seq: events[i]!.seq, failures: [{ code: 'UNKNOWN_ITEM' }, { code: 'FOLD_STOPPED' }] });
  });

  it('GUARD (the trigger guard is sticky): an item whose FIRST observation counted a trigger hit is never adapted, though its latest observation counts none', () => {
    /** Eight shown invites the evidence said to accept and the person ignored, then a ninth item observed TWICE. */
    const build = (firstHits: number) => {
      const s = new Story().open(SEED_1);
      const key = { patternKey: 'accept-n0-m1', evidenceAction: 'accept' };
      for (let i = 0; i < 8; i++) {
        const n = s.pick(false);
        s.rule(n, INVITE_ACCEPT, { verdict: { ...key, shownAction: 'accept', shapedBy: 'evidence' } });
        s.acted(n, 'ignored', 'ignore', false);
      }
      const n = 700;
      const item = (observation: number, hits: number, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: t,
        idempotency_key: observation === 1 ? itemKeyOf(n) : idem.itemChanged(itemOf(n), observation), content_hash: 'b'.repeat(64) as Hex256,
        payload: { itemId: itemOf(n), channel: 'linkedin', kind: 'invite', contentHash: contentOf(n + observation), receivedAt: t, firstOfKind: false, personWritten: false, triggerHitCount: hits,
          spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH, manifestListed: true, patternFields: { mutuals: 'yes', sender: senderOf(n) } } });
      s.push(item(1, firstHits, s.tick()));
      s.push(item(2, 0, s.tick()));
      const t = s.tick();
      const rid = rulingId(itemOf(n), 2, contentOf(n + 2), TH);
      s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(itemOf(n), 2, contentOf(n + 2), TH), content_hash: 'c'.repeat(64) as Hex256,
        payload: { rulingId: rid, itemId: itemOf(n), observation: 2, decisionType: INVITE_ACCEPT, answer: 'settle', basisKind: 'quote', confidence: 0.9, contentHash: contentOf(n + 2), tupleHash: TH, edgeChecks: [], hasDraft: false, seatId: SEAT } });
      s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:verdicts', type: 'verdict.issued', at: t, idempotency_key: idem.verdict(rid as never), content_hash: null,
        payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: true, ...key, shownAction: 'ignore', shapedBy: 'choices' } });
      s.push({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:cards', type: 'card.opened', at: s.tick(), idempotency_key: idem.cardOpened(itemOf(n), 1), content_hash: null,
        payload: { cardId: cardOf(n), itemId: itemOf(n), n: 1, kind: 'invite', rulingId: rid, held: false, holdId: null, dueAt: at(s.t + 14 * DAY) } });
      return export3(s.events());
    };
    // No trigger ever: the window of eight contrary choices adapts the ninth card, and that verifies.
    expect(check(build(0), 10).status).toBe('pass');
    const x = build(1);
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'GUARD_ADAPTED', failures: [{ why: 'trigger' }] });
  });

  it('GUARD: a check that throws is a FAILED check with the error\'s name, never a pass and never a crash', () => {
    const c = guarded(3, 'draws recompute from revealed seeds', () => { throw new RangeError('secret text from a file'); });
    expect(c).toEqual({ id: 3, name: 'draws recompute from revealed seeds', status: 'fail', detail: 'the check could not run: RangeError' });
    expect(JSON.stringify(c)).not.toContain('secret');
    expect(guarded(1, 'x', () => ({ id: 1, name: 'x', status: 'pass' }))).toEqual({ id: 1, name: 'x', status: 'pass' });
  });
});
