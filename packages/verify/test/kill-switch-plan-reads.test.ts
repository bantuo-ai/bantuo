import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { idem, type ChainedEvent, type EventRecord, type ReceiptsFile } from '@bantuo/core';
import { formatReport, verifyText, type Report } from '../src/report.ts';
import { DM_REPLY, export3, PERSON, SEED_1, Story } from './p5-fixture.ts';
import { draftsOf, receiptsFile, SEAT_B, Witnessed } from './f7-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The plan reads (0.20.0; the review of #12257). With a receipts file whose edge journals each plan read (`plan` rows), the
 * kill-switch rules of check 3 are exact: no grace, no tenth, no count of windows. Every GUARD was run with its rule taken
 * out on purpose and seen to fail (the sabotage table is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex');
const person = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;
const ROW3 = { verdict: 'card', reason: 'killswitch', showsRuling: false };
let flips = 0;
const on = (w: Witnessed, scope = 'linkedin'): EventRecord => {
  const n = ++flips;
  w.s.killSwitch = true;
  return w.s.push({ ...person, type: 'killswitch.on', at: w.s.tick(), idempotency_key: idem.killSwitch(scope, n), payload: { scope, n } });
};
const off = (w: Witnessed, scope = 'linkedin'): EventRecord => {
  const n = ++flips;
  w.s.killSwitch = false;
  return w.s.push({ ...person, type: 'killswitch.off', at: w.s.tick(), idempotency_key: idem.killSwitch(scope, n), payload: { scope, n, actHash: h(`act ${n}`), assertionHash: h(`assertion ${n}`) } });
};
const verify = (events: ChainedEvent[], file: ReceiptsFile | null): Report =>
  verifyText(JSON.stringify(export3(events)), file === null ? neverGotReceipt() : { receiptsText: JSON.stringify(file) });
const c3 = (r: Report) => r.checks.find((c) => c.id === 3)!;
const ksCodes = (r: Report) => [...(c3(r).partials ?? []).map((p) => p.code), ...(c3(r).failures ?? []).map((f) => f.code)].filter((c) => c.startsWith('KILL_SWITCH'));

/**
 * How plan reads are journaled. `every`: each read. `edge`: as the edge does (`Journal.plan`, #12269 fix round 1): when what
 * the plan says changed, or the newest receipt held changed, since the last plan row. `changeOnly`: only when what the plan
 * says changed (the rule before that fix round).
 */
let mode: 'every' | 'edge' | 'changeOnly' = 'every';
let last: { saw: string; receipt: string | null } | null = null;
function read(w: Witnessed, saw: 'running' | 'stopped') {
  if (mode === 'changeOnly' && last?.saw === saw) return;
  if (mode === 'edge' && last?.saw === saw && last.receipt === w.newest) return;
  last = { saw, receipt: w.newest };
  w.planRead(saw);
}
/** One ruling on a new item, sent in one sweep: drawn by the seed or not, under the story's switch (row 3) or not. */
function rule(w: Witnessed, drawn: boolean) {
  const n = w.pick(drawn);
  w.item(n, 'dm');
  w.ruling(n, DM_REPLY, w.s.killSwitch ? { verdict: ROW3 } : {});
}
/** An ordinary sweep: the plan read, the hello, `k` rulings the seed draws and `k` it does not. */
function sweep(w: Witnessed, k = 2, saw: 'running' | 'stopped' = 'running') {
  w.s.tick(180);
  read(w, saw);
  if (saw === 'stopped') return; // an edge that knows the switch stops at its plan read: nothing is sent
  w.hello();
  for (let i = 0; i < k; i++) { rule(w, true); rule(w, false); }
}
/** A week that starts in a vouched epoch and ends with its turn. */
function week(body: (w: Witnessed) => void, o: { mode?: typeof mode } = {}): Witnessed {
  flips = 0;
  mode = o.mode ?? 'every';
  last = null;
  const w = new Witnessed(new Story().warm().open(SEED_1));
  body(w);
  w.s.turn();
  return w;
}

/** The person stops during a sweep (its plan read said running: it is in flight), the next sweep sees the stop, the person resumes. */
function honestStop(w: Witnessed) {
  w.s.tick(180);
  read(w, 'running');
  w.hello();
  rule(w, true);
  on(w);
  rule(w, true); // in flight: the sweep read its plan before the stop
  rule(w, false);
  sweep(w, 0, 'stopped'); // the next sweep sees the stop and sends nothing
  off(w);
}

describe('the plan reads: honest stops pass, exactly', () => {
  it('GUARD: two honest stops in one week, each catching a sweep in flight, pass check 3; without plan reads the old rule reads them as PARTIAL', () => {
    const w = week((x) => { sweep(x); honestStop(x); sweep(x); sweep(x); honestStop(x); for (let i = 0; i < 4; i++) sweep(x); });
    const r = verify(w.events(), w.file());
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(ksCodes(r)).toEqual([]);
    expect(c3(r).status).toBe('pass');
    expect(r.killSwitch!.planReads).toBeGreaterThan(0);
    expect(r.killSwitch!.windows.map((x) => x.seen)).toEqual([true, true]);
    expect(r.killSwitch!.windows.every((x) => (x.keptDraws ?? 0) >= 1)).toBe(true);
    expect(formatReport(r)).toMatch(/plan reads? in your receipts file\(s\): each stop is placed against what your edge was told, so no grace is used/);
    expect(formatReport(r)).toMatch(/seen by a plan read, 1 drawn ruling kept out of the sample/);
    // The header names no grace when plan reads are used (the honest reviewer, #12269); without them it does.
    expect(formatReport(r)).toMatch(/^kill switch  2 windows \(a stop the log says you made\)$/m);
    expect(formatReport(r)).not.toMatch(/allowed 60 minutes/);
    expect(formatReport(verify(w.events(), null))).toMatch(/allowed 60 minutes/);
    // The false alarm the plan reads close: the same log with no receipts file.
    expect(ksCodes(verify(w.events(), null))).toContain('KILL_SWITCH_WINDOWS_REPEATED');
  });
});

describe('the plan reads, journaled as the edge writes them', () => {
  it('GUARD: two honest stops in one week, each catching a sweep in flight, pass, with the edge\'s rule and with changes only', () => {
    for (const m of ['edge', 'changeOnly'] as const) {
      const w = week((x) => { sweep(x); honestStop(x); sweep(x); sweep(x); honestStop(x); for (let i = 0; i < 4; i++) sweep(x); }, { mode: m });
      const r = verify(w.events(), w.file());
      expect(ksCodes(r), m).toEqual([]);
      expect(c3(r).status, m).toBe('pass');
      expect(r.killSwitch!.windows.map((x) => x.seen), m).toEqual([true, true]);
    }
  });

  /** The ledger writes a stop after a sweep, then keeps telling the edge "running" for three more sweeps. */
  const keepsSayingRunning = (m: typeof mode) => week((x) => {
    sweep(x);
    on(x); // in the log; the plan never says so
    sweep(x); sweep(x); sweep(x);
  }, { mode: m });

  it('GUARD (#12269 fix round 1): a ledger that keeps telling the edge "running" while its log says stopped: with the edge\'s rule, a read placed after the stop is contradicted: FAIL', () => {
    const r = verify(keepsSayingRunning('edge').events(), keepsSayingRunning('edge').file());
    expect(c3(r).status).toBe('fail');
    expect(c3(r).failures!.map((f) => f.code)).toContain('KILL_SWITCH_PLAN_CONTRADICTS_LOG');
  });

  it('the same ledger against a journal of changes only: no read is placed after the stop, so it is only PARTIAL (why the receipt rule was added)', () => {
    const w = keepsSayingRunning('changeOnly');
    const r = verify(w.events(), w.file());
    expect(ksCodes(r)).toEqual(['KILL_SWITCH_WINDOW_UNSEEN']);
    expect(c3(r).status).toBe('partial');
  });
});

describe('mixed installs (#12269 fix round 1): an install that journals no plan read keeps the old rules', () => {
  it('GUARD: install A journals plan reads and sees each stop; install B journals none and writes into stops opened around its sweeps: KILL_SWITCH_KEPT_DRAWS and KILL_SWITCH_WINDOWS_REPEATED, over B alone', () => {
    flips = 0;
    mode = 'every';
    last = null;
    const s = new Story().warm().open(SEED_1);
    const a = new Witnessed(s);
    const b = new Witnessed(s, { seat: SEAT_B, base: 500 }).createSeat(SEAT_B);
    for (let k = 0; k < 4; k++) { a.s.tick(60); a.hello(); rule(a, true); rule(a, false); }
    for (let k = 0; k < 6; k++) {
      s.tick(180);
      on(a);
      a.planRead('stopped'); // A sees the stop and sends nothing
      b.hello();
      rule(b, true); // B, with no plan reads, writes into the stop
      off(a);
    }
    s.turn();
    const r = verifyText(JSON.stringify(export3(s.events())), { receiptsTexts: [JSON.stringify(a.file()), JSON.stringify(b.file())] });
    const codes = ksCodes(r);
    expect(codes).toContain('KILL_SWITCH_KEPT_DRAWS');
    expect(codes).toContain('KILL_SWITCH_WINDOWS_REPEATED');
    // A saw every stop: none is unseen, and A's own writes are not charged.
    expect(codes).not.toContain('KILL_SWITCH_WINDOW_UNSEEN');
    expect(r.killSwitch!.windows.every((x) => x.seen === true)).toBe(true);
    expect(c3(r).partials!.find((p) => p.code === 'KILL_SWITCH_KEPT_DRAWS')!.count).toBe(6);
  });

  it('one install with plan reads and nothing else: neither old rule is used', () => {
    const w = week((x) => { sweep(x); honestStop(x); sweep(x); honestStop(x); sweep(x); });
    const codes = ksCodes(verify(w.events(), w.file()));
    expect(codes).not.toContain('KILL_SWITCH_KEPT_DRAWS');
    expect(codes).not.toContain('KILL_SWITCH_WINDOWS_REPEATED');
  });
});

describe('the plan reads: the ledger residual and the toggle', () => {
  it('GUARD (unseen): one short window the ledger wrote around one drawn ruling, inside a sweep told "running": KILL_SWITCH_WINDOW_UNSEEN, PARTIAL; the old rules alone pass it', () => {
    const w = week((x) => {
      for (let i = 0; i < 3; i++) sweep(x);
      x.s.tick(180);
      x.planRead('running');
      x.hello();
      rule(x, false);
      on(x); // written by the ledger, not the person: the plan said running
      rule(x, true);
      off(x);
      rule(x, false);
      for (let i = 0; i < 3; i++) sweep(x);
    });
    const r = verify(w.events(), w.file());
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(c3(r).status).toBe('partial');
    expect(ksCodes(r)).toEqual(['KILL_SWITCH_WINDOW_UNSEEN']);
    expect(c3(r).detail).toMatch(/KILL_SWITCH_WINDOW_UNSEEN at seq \d+ \(1 ruling\): a stop kept rulings the seeds draw out of the sample, and no plan read your edge journaled saw that stop while it stood/);
    expect(r.killSwitch!.windows[0]).toMatchObject({ seen: false, keptDraws: 1 });
    // The residual: one window, one drawn ruling, writes inside the grace. Without plan reads nothing is said.
    expect(ksCodes(verify(w.events(), null))).toEqual([]);
  });

  it('GUARD (unseen): a stop around every sweep, the edge told "running" each time: still PARTIAL, window by window', () => {
    const w = week((x) => {
      for (let i = 0; i < 6; i++) {
        x.s.tick(180);
        x.planRead('running');
        on(x);
        x.hello();
        rule(x, true); rule(x, false);
        off(x);
      }
    });
    const r = verify(w.events(), w.file());
    expect(c3(r).status).toBe('partial');
    expect(ksCodes(r)).toEqual(['KILL_SWITCH_WINDOW_UNSEEN']);
    const unseen = c3(r).partials!.find((p) => p.code === 'KILL_SWITCH_WINDOW_UNSEEN')!;
    expect(unseen.count).toBe(6);
    expect(r.killSwitch!.windows.every((x) => x.seen === false)).toBe(true);
  });

  it('GUARD (contradiction): a plan read that said "running" while the log\'s stop stood through its whole interval: KILL_SWITCH_PLAN_CONTRADICTS_LOG, FAIL', () => {
    const w = week((x) => {
      sweep(x);
      x.s.tick(180);
      x.planRead('running');
      x.hello();
      on(x);
      rule(x, true); // in flight: its receipt stands after the stop
      sweep(x, 1, 'running'); // the next read, after that receipt, is told running while the stop still stands
      off(x);
    });
    const r = verify(w.events(), w.file());
    expect(c3(r).status).toBe('fail');
    expect(c3(r).failures!.map((f) => f.code)).toContain('KILL_SWITCH_PLAN_CONTRADICTS_LOG');
    expect(c3(r).failures!.find((f) => f.code === 'KILL_SWITCH_PLAN_CONTRADICTS_LOG')!.why).toMatch(/said linkedin was running while the stop at seq \d+ stood/);
  });

  it('GUARD (contradiction): a plan read that said "stopped" when no stop in the log could have stood: FAIL', () => {
    const w = week((x) => { sweep(x); sweep(x, 0, 'stopped'); sweep(x); });
    // The log holds a stop elsewhere, so the kill-switch rules run at all.
    on(w); off(w);
    const r = verify(w.events(), w.file());
    expect(c3(r).failures!.find((f) => f.code === 'KILL_SWITCH_PLAN_CONTRADICTS_LOG')!.why).toMatch(/said linkedin was stopped, and no stop in the log stood then/);
  });

  it('GUARD (late write): a sweep that wrote after its own plan read said "stopped": KILL_SWITCH_SEAT_WRITES, PARTIAL, with no grace', () => {
    const w = week((x) => {
      sweep(x);
      on(x);
      x.s.tick(5);
      x.planRead('stopped');
      x.hello();
      rule(x, false); // an edge that ignores what it read
      off(x);
      sweep(x);
    });
    const r = verify(w.events(), w.file());
    expect(ksCodes(r)).toEqual(['KILL_SWITCH_SEAT_WRITES']);
    expect(c3(r).partials!.find((p) => p.code === 'KILL_SWITCH_SEAT_WRITES')!.count).toBe(2);
  });
});

describe('an older edge: no plan reads, the rules as before', () => {
  it('a receipts file with no plan row reads exactly as with no file at all (the old rules, and no plan-read words)', () => {
    const w = week((x) => { sweep(x); honestStop(x); sweep(x); honestStop(x); sweep(x); });
    const noPlans = receiptsFile(draftsOf(w.file()).filter((d) => d.kind !== 'plan'));
    const r = verify(w.events(), noPlans);
    expect(r.killSwitch!.planReads).toBeUndefined();
    expect(r.killSwitch!.windows.every((x) => x.seen === undefined)).toBe(true);
    expect(ksCodes(r)).toEqual(ksCodes(verify(w.events(), null)));
    expect(ksCodes(r)).toContain('KILL_SWITCH_WINDOWS_REPEATED');
    expect(formatReport(r)).not.toMatch(/^kill switch  \d+ plan reads? in your receipts file/m);
    expect(formatReport(r)).not.toMatch(/seen by (a|no) plan read/);
  });
});
