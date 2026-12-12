import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { idem, type EventRecord } from '@bantuo/core';
import { formatReport, verifyText, type VerifyOptions } from '../src/report.ts';
import { KILL_SWITCH_GRACE_MS } from '../src/killswitch.ts';
import { DM_REPLY, export3, PERSON, SEED_1, Story } from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * GAP-193(e), the verifier's part (0.20.0): it reads vocabulary 6 and the kill switch from the log. Check 3 recomputes
 * every draw with the switch the log says was on; check 2 folds the switch and holds a ruling under it to the verdict
 * table's row 3 and to no draw. Every GUARD was run with its guard taken out on purpose and seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number) => verify(x).checks.find((c) => c.id === id)!;
const h = (s: string) => createHash('sha256').update(s).digest('hex');
const person = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;

const on = (s: Story, scope: string, n: number): EventRecord => s.push({ ...person, type: 'killswitch.on', at: s.tick(), idempotency_key: idem.killSwitch(scope, n), payload: { scope, n } });
const off = (s: Story, scope: string, n: number): EventRecord => s.push({ ...person, type: 'killswitch.off', at: s.tick(), idempotency_key: idem.killSwitch(scope, n),
  payload: { scope, n, actHash: h(`act ${n}`), assertionHash: h(`assertion ${n}`) } });
const ROW3 = { reason: 'killswitch', showsRuling: false };
/** A file for a log core refuses to fold: its tables are a short honest prefix's (a ledger that lies states some tables). */
const unfoldable = (s: Story) => {
  const events = s.events();
  const last = events.at(-1)!.at;
  return { ...export3(events.slice(0, 1), { exportedAt: new Date(Date.parse(last) + 60_000).toISOString().replace('.000Z', 'Z') }), events, vocabularyVersion: 6 };
};

/**
 * Epoch 2 (vouched) opens; the switch goes on; two rulings the seed DRAWS are recorded under it (one sweep's in flight); it
 * goes off; one more is drawn, then the week's ordinary sweeps (20 more draws: an honest stop keeps out a small share of a
 * week, F2); the week turns.
 */
function switched(): { s: Story; under: number[]; afterOff: number } {
  const s = new Story().warm().open(SEED_1);
  on(s, 'linkedin', 1);
  s.killSwitch = true;
  const under = [s.pick(true), s.pick(true)];
  for (const n of under) expect(s.rule(n, DM_REPLY, { verdict: ROW3 }).silent).toBe(false);
  off(s, 'linkedin', 2);
  s.killSwitch = false;
  const afterOff = s.pick(true);
  expect(s.rule(afterOff, DM_REPLY).silent).toBe(true);
  for (let i = 0; i < 20; i++) s.rule(s.pick(true), DM_REPLY);
  s.turn();
  return { s, under, afterOff };
}

describe('a log with a kill switch (vocabulary 6)', () => {
  it('an honest ledger\'s log verifies: the switch is folded (check 2) and the draws it kept out are not missing (check 3)', () => {
    const { s } = switched();
    const x = export3(s.events());
    expect(x.vocabularyVersion).toBe(6);
    expect(Object.keys((x.folds as { killSwitches?: object }).killSwitches ?? {})).toEqual(['linkedin']);
    const r = verify(x);
    expect(r.problem).toBeUndefined();
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(check(x, 3).status).not.toBe('fail');
  });

  it('GUARD (check 3 reads the switch): the same rulings would be DRAW_MISSING if the log had no switch', () => {
    // A ledger that skipped the draws with no switch in the log: the verdicts say shadow, the switch events are gone.
    const s = new Story().warm().open(SEED_1);
    s.killSwitch = true; // the ledger behaves as if a switch were on ...
    const ns = [s.pick(true), s.pick(true)];
    for (const n of ns) s.rule(n, DM_REPLY);
    s.turn(); // ... but the log holds no `killswitch.on`
    const c = check(export3(s.events()), 3);
    expect(c.status).toBe('fail');
    expect(c.detail).toMatch(/DRAW_MISSING/);
  });

  it('GUARD (check 2): a draw under the switch, a shown verdict, or the reason killswitch with no switch all fail', () => {
    // A draw of a ruling recorded under the switch.
    const a = new Story().warm().open(SEED_1);
    on(a, 'person', 1);
    a.rule(a.pick(true), DM_REPLY); // killSwitch flag left false: the story draws it
    expect(check(unfoldable(a), 2)).toMatchObject({ status: 'fail', detail: expect.stringMatching(/kill switch/) });
    // A ruling under the switch shown on a card for the reason shadow.
    const b = new Story().warm().open(SEED_1);
    on(b, 'person', 1);
    b.killSwitch = true;
    b.rule(b.pick(false), DM_REPLY);
    expect(check(unfoldable(b), 2)).toMatchObject({ status: 'fail', detail: expect.stringMatching(/recorded under a kill switch/) });
    // The reason killswitch on a ruling no switch covered.
    const c = new Story().warm().open(SEED_1);
    c.rule(c.pick(false), DM_REPLY, { verdict: ROW3 });
    expect(check(unfoldable(c), 2)).toMatchObject({ status: 'fail', detail: expect.stringMatching(/no kill switch covered/) });
  });

  it('GUARD (check 2): a file that leaves the kill-switch table out, or changes its row, fails', () => {
    const { s } = switched();
    const x = export3(s.events());
    const { killSwitches, ...rest } = x.folds as unknown as Record<string, Record<string, Record<string, unknown>>>;
    expect(check({ ...x, folds: rest }, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('killSwitches.linkedin') });
    const forged = { ...x, folds: { ...rest, killSwitches: { linkedin: { ...killSwitches!['linkedin']!, on: true } } } };
    expect(check(forged, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('killSwitches.linkedin') });
  });

  it('a file that states vocabulary 5 and holds a switch is not what it says it is', () => {
    const { s } = switched();
    expect(verify(export3(s.events(), { vocabularyVersion: 5 })).problem).toBe('not a readable export: it states vocabulary version 5 and holds an event of version 6');
  });
});

describe('fix round 1 (F1): the report lists every window, and seat writes past the grace are PARTIAL', () => {
  it('an honest log: the window is listed with what a seat wrote inside it (in the grace), and check 3 is not PARTIAL for it', () => {
    const { s, under } = switched();
    const r = verify(export3(s.events()));
    expect(r.killSwitch).toBeDefined();
    expect(r.killSwitch!.graceMinutes).toBe(KILL_SWITCH_GRACE_MS / 60_000);
    expect(r.killSwitch!.windows).toHaveLength(1);
    const w = r.killSwitch!.windows[0]!;
    expect(w).toMatchObject({ scope: 'linkedin', items: under.length, rulings: under.length, afterGrace: 0 });
    expect(w.offSeq).not.toBeNull();
    expect(r.killSwitch!.seatWritesAfterGrace).toBe(0);
    expect(check(export3(s.events()), 3).status).toBe('pass');
    const text = formatReport(r);
    expect(text).toMatch(/^kill switch  1 window /m);
    expect(text).toMatch(/^kill switch  linkedin: on at seq \d+ .*, off at seq \d+ .*; written by a seat inside it: 2 items, 2 rulings$/m);
  });

  it('GUARD: a seat that kept writing past the grace (a plan that said "off", or an edge from before the switch): check 3 is PARTIAL, and the window says how many', () => {
    const s = new Story().warm().open(SEED_1);
    on(s, 'person', 1);
    s.killSwitch = true;
    s.rule(s.pick(false), DM_REPLY, { verdict: ROW3 }); // in flight: inside the grace
    s.tick(KILL_SWITCH_GRACE_MS / 60_000 + 1);
    s.rule(s.pick(false), DM_REPLY, { verdict: ROW3 });
    s.rule(s.pick(true), DM_REPLY, { verdict: ROW3 }); // one the seed draws: kept out of the sample by the window
    s.turn();
    const x = export3(s.events());
    const r = verify(x);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    const c3 = r.checks.find((c) => c.id === 3)!;
    expect(c3.status).toBe('partial');
    expect(c3.code).toBe('KILL_SWITCH_SEAT_WRITES');
    expect(c3.detail).toMatch(/KILL_SWITCH_SEAT_WRITES at seq \d+ \(4 seat writes\)/);
    expect(r.ok).toBe(false);
    expect(r.partial).toBe(true);
    expect(r.killSwitch!.windows[0]).toMatchObject({ scope: 'person', offSeq: null, items: 3, rulings: 3, afterGrace: 4 });
    expect(formatReport(r)).toMatch(/still on at the end of the file; written by a seat inside it: 3 items, 3 rulings; 4 of them more than 60 minutes after it went on/);
  });

  it('a seat write on a channel the window does not cover is not counted', () => {
    const s = new Story().warm().open(SEED_1);
    on(s, 'email', 1);
    s.tick(KILL_SWITCH_GRACE_MS / 60_000 + 5);
    s.rule(s.pick(false), DM_REPLY);
    s.turn();
    const r = verify(export3(s.events()));
    expect(r.killSwitch!.windows[0]).toMatchObject({ scope: 'email', items: 0, rulings: 0, afterGrace: 0 });
    expect(r.checks.find((c) => c.id === 3)!.status).toBe('pass');
  });

  it('off is off: a log with no switch has no killSwitch in its report and no kill switch line', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(false), DM_REPLY);
    s.turn();
    const r = verify(export3(s.events()));
    expect('killSwitch' in r).toBe(false);
    expect(formatReport(r)).not.toMatch(/kill switch/);
  });
});

describe('fix round 2 (F2): a stop opened and closed around every sweep is PARTIAL; one honest stop is not', () => {
  /** A week of `sweeps` sweeps, each ruling `per` items the seed draws; `toggled`: the ledger opens a stop just before each sweep and closes it just after. */
  function week(sweeps: number, per: number, toggled: boolean): Story {
    const s = new Story().warm().open(SEED_1);
    let n = 0;
    for (let k = 0; k < sweeps; k++) {
      if (toggled) { on(s, 'linkedin', 2 * n + 1); s.killSwitch = true; }
      for (let i = 0; i < per; i++) s.rule(s.pick(true), DM_REPLY, toggled ? { verdict: ROW3 } : {});
      if (toggled) { off(s, 'linkedin', 2 * n + 2); s.killSwitch = false; n++; }
      s.tick(180);
    }
    s.turn();
    return s;
  }
  const codes = (x: unknown) => (verify(x).checks.find((c) => c.id === 3)!.partials ?? []).map((p) => p.code);

  it('the ordinary week, no stop: check 3 passes', () => {
    expect(check(export3(week(6, 4, false).events()), 3).status).toBe('pass');
  });

  it('one honest stop (one sweep in flight, once) in an ordinary week: neither rule fires', () => {
    const { s } = switched();
    const x = export3(s.events());
    expect(codes(x)).toEqual([]);
    expect(check(x, 3).status).toBe('pass');
    expect(verify(x).killSwitch!.repeated).toEqual([]);
  });

  it('GUARD (a): every ruling kept out by a stop around every sweep: KILL_SWITCH_KEPT_DRAWS, PARTIAL, with the count', () => {
    const x = export3(week(6, 4, true).events());
    const r = verify(x);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    const c3 = r.checks.find((c) => c.id === 3)!;
    expect(c3.status).toBe('partial');
    expect(c3.detail).toMatch(/KILL_SWITCH_KEPT_DRAWS at seq \d+ \(24 rulings\): more than a tenth of the rulings the seeds draw were not eligible because a kill switch/);
    // No write is past a grace: F1 alone would have passed this log.
    expect(codes(x)).not.toContain('KILL_SWITCH_SEAT_WRITES');
  });

  it('GUARD (b): more than one stop window with seat writes in one epoch: KILL_SWITCH_WINDOWS_REPEATED, PARTIAL, and said plainly', () => {
    const x = export3(week(6, 4, true).events());
    const r = verify(x);
    expect(codes(x)).toContain('KILL_SWITCH_WINDOWS_REPEATED');
    expect(r.checks.find((c) => c.id === 3)!.detail).toMatch(/KILL_SWITCH_WINDOWS_REPEATED at seq \d+ \(6 windows\): more than one stop window in one epoch holds writes from your edge/);
    expect(r.killSwitch!.repeated).toEqual([expect.objectContaining({ windows: 6 })]);
    expect(formatReport(r)).toMatch(/^kill switch  KILL_SWITCH_WINDOWS_REPEATED: epoch \d+ has 6 stop windows that a seat wrote into/m);
  });

  it('GUARD (b) alone: two stops in a week, each with one in-flight ruling the seed does NOT draw (so (a) cannot fire): still PARTIAL', () => {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < 20; i++) s.rule(s.pick(true), DM_REPLY);
    for (const k of [1, 3]) {
      on(s, 'linkedin', k); s.killSwitch = true;
      s.rule(s.pick(false), DM_REPLY, { verdict: ROW3 });
      off(s, 'linkedin', k + 1); s.killSwitch = false;
    }
    s.turn();
    const x = export3(s.events());
    expect(codes(x)).toEqual(['KILL_SWITCH_WINDOWS_REPEATED']);
  });
});
