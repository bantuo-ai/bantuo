import { afterEach, describe, expect, it } from 'vitest';
import { KILL_SWITCH_OFF } from '@bantuo/core';
import { linkedin } from '@bantuo/packs';
import { DRAFT_REFUSAL_CODES, EXIT } from '../src/sweep.ts';
import { summary } from '../src/cli.ts';
import { rig, type Rig } from './harness.ts';

/**
 * GAP-193(e), the edge's part: the sweep reads the kill switch from the plan before anything else, every sweep, and
 * stops when it covers its channel or cannot be read (core's `planKillSwitch`). Every GUARD was run with its guard taken
 * out on purpose and seen to fail.
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const on = (over: { person?: boolean; linkedin?: boolean; email?: boolean }) => ({
  person: over.person ?? false, channels: { ...KILL_SWITCH_OFF.channels, ...(over.linkedin ? { linkedin: true } : {}), ...(over.email ? { email: true } : {}) },
});

/** What a stopped sweep did: it asked for the plan and nothing else, ran no model or reader step, posted nothing. */
function expectStoppedAtThePlan(rig: Rig, rep: Awaited<ReturnType<Rig['run']>>, status: 'kill-switch' | 'refused' = 'kill-switch') {
  expect(rep.status).toBe(status);
  expect(rep.modelCalls).toBe(0);
  expect(rep.pagesRead).toEqual([]);
  expect(rep.rulings).toBe(0);
  expect(rig.log()).toEqual([]);
  expect(rig.api.requests.map((q) => `${q.method} ${q.path}`)).toEqual(['GET /v1/sweep/plan']);
  expect(rig.api.items.size).toBe(0);
  expect(rig.api.rulings).toHaveLength(0);
}

describe('the sweep honours the kill switch', () => {
  it('GUARD: the person\'s switch (every channel): reads nothing, rules nothing, drafts nothing, posts nothing', async () => {
    r = await rig({ api: { killSwitch: on({ person: true }) } });
    const rep = await r.run();
    expectStoppedAtThePlan(r, rep);
    expect(rep.stops).toEqual([]);
    expect(rep.killSwitch).toEqual({ scope: 'person', line: 'Bantuo is stopped on every channel (your kill switch): this sweep read nothing and ruled nothing on LinkedIn. Resume it in the queue (takes your passkey)' });
  });

  it('GUARD (fix round 1, the runner): the person\'s stop is its own status, exit 0, and says neither "refused:" nor "stop:"', async () => {
    r = await rig({ api: { killSwitch: on({ linkedin: true }) } });
    const rep = await r.run();
    expect(EXIT[rep.status]).toBe(0);
    const text = summary(rep);
    expect(text.split('\n')[0]).toBe(`sweep ${rep.sweepId}: stopped (kill switch)`);
    expect(text).toContain('\n  kill switch: Bantuo is stopped on LinkedIn (your kill switch): this sweep read nothing and ruled nothing on LinkedIn.');
    // The founder's runner (`~/.bantuo/bin/run-sweep.sh`) raises "Needs a look" on these two; a stop the person made is neither.
    expect(text).not.toMatch(/refused:/);
    expect(text).not.toMatch(/^  stop:/m);
  });

  it('GUARD: the channel\'s own switch stops that channel', async () => {
    r = await rig({ api: { killSwitch: on({ linkedin: true }) } });
    const rep = await r.run();
    expectStoppedAtThePlan(r, rep);
    expect(rep.killSwitch?.scope).toBe('linkedin');
  });

  it('another channel\'s switch does not stop this one', async () => {
    r = await rig({ api: { killSwitch: on({ email: true }) } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
    expect(rep.items.new).toBe(linkedin.PLANTED_CASES.length);
  });

  it('GUARD: a plan whose kill switch it cannot read stops the sweep (fail closed)', async () => {
    for (const bad of [undefined, null, { person: false }, { person: 'no', channels: KILL_SWITCH_OFF.channels }]) {
      r = await rig({ api: { killSwitch: bad } });
      const rep = await r.run();
      // Not the person's stop: a refusal (exit 3), so the runner raises it.
      expectStoppedAtThePlan(r, rep, 'refused');
      expect(rep.stops[0]).toMatch(/^kill switch: the sweep plan's kill switch could not be read/);
      expect(rep.killSwitch).toBeUndefined();
      await r.close();
      r = undefined;
    }
  });

  it('GUARD: it holds from the very next sweep, and lifts at the next sweep after it is turned off', async () => {
    r = await rig();
    expect((await r.run()).status).toBe('ok');
    const before = r.api.requests.length;
    r.api.opts.killSwitch = on({ person: true });
    const stopped = await r.run();
    expect(stopped.status).toBe('kill-switch');
    expect(stopped.modelCalls).toBe(0);
    expect(r.api.requests.slice(before).map((q) => `${q.method} ${q.path}`)).toEqual(['GET /v1/sweep/plan']);
    r.api.opts.killSwitch = KILL_SWITCH_OFF;
    const again = await r.run();
    expect(again.status).toBe('ok');
    expect(again.modelCalls).toBeGreaterThan(0);
  });

  it('a ruling the ledger refuses for its draft under a switch is sent again bare, like a draft on a held item', () => {
    expect(DRAFT_REFUSAL_CODES.has('DRAFT_UNDER_KILL_SWITCH')).toBe(true);
    expect(DRAFT_REFUSAL_CODES.has('DRAFT_ON_HELD_ITEM')).toBe(true);
  });
});
