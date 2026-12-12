import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KILL_SWITCH_OFF, ReceiptsFile, receiptsChainBreak, type ReceiptsRow } from '@bantuo/core';
import { Journal } from '../src/journal.ts';
import { rig, type Rig } from './harness.ts';

/**
 * The plan reads in the edge's journal (0.20.0; the review of #12257): every sweep that journals writes what its plan said
 * of the kill switch, placed after the newest receipt it held, and only when that CHANGED. Every GUARD was run with its
 * guard taken out on purpose and seen to fail (the sabotage table is in the PR).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

type Plan = Extract<ReceiptsRow, { kind: 'plan' }>;
const witnessed = async () => rig({ config: { witness: { enabled: true } }, api: { witness: {} } });
const journalOf = (x: Rig) => {
  const j = Journal.open(x.config.dataDir, { readOnly: true })!;
  try { return j.export(); } finally { j.close(); }
};
const plans = (f: ReceiptsFile) => f.rows.filter((x): x is Plan => x.kind === 'plan');
const newestReceipt = (f: ReceiptsFile, before: number) => f.rows.filter((x) => x.kind === 'post' && x.n < before && x.answer?.receipt).at(-1);
const stopped = { person: false, channels: { ...KILL_SWITCH_OFF.channels, linkedin: true } };

describe('the edge journals its plan reads', () => {
  it('GUARD: a journal started by a sweep gets that sweep\'s read, as it was when read (no receipt held yet, though the hello went first)', async () => {
    r = await witnessed();
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    const f = journalOf(r);
    expect(plans(f)).toHaveLength(1);
    expect(plans(f)[0]).toMatchObject({ kind: 'plan', channel: 'linkedin', saw: 'running', lastReceipt: null, answer: null, ackLink: null });
    expect(receiptsChainBreak(ReceiptsFile.parse(f))).toBeNull();
  });

  it('GUARD: a row only on a change (what the plan says, or the newest receipt held): each sweep after one that sent writes one; a stop and a resume each write one, placed after the newest receipt', async () => {
    r = await witnessed();
    await r.run();
    const one = journalOf(r).rows.length;
    await r.run();
    // The first sweep's receipts are new since its plan row: the second sweep's read is journaled, placed after them.
    const two = journalOf(r);
    expect(plans(two)).toHaveLength(2);
    expect(plans(two)[1]).toMatchObject({ saw: 'running', lastReceipt: newestReceipt(two, plans(two)[1]!.n)!.answer!.receipt });
    // The person stops LinkedIn: the next sweep reads the stop, journals it, and sends nothing.
    r.api.opts.killSwitch = stopped;
    const before = r.api.requests.length;
    const halt = await r.run();
    expect(halt.status).toBe('kill-switch');
    expect(r.api.requests.slice(before).map((q) => `${q.method} ${q.path}`)).toEqual(['GET /v1/sweep/plan']);
    const f = journalOf(r);
    const stop = plans(f).at(-1)!;
    expect(stop.saw).toBe('stopped');
    expect(stop.n).toBe(f.rows.length); // the newest row: nothing was sent after the read
    expect(stop.lastReceipt).toBe(newestReceipt(f, stop.n)!.answer!.receipt);
    expect(f.rows.length).toBeGreaterThan(one);
    // Still stopped, and nothing was sent (no new receipt): no new row.
    const stillRows = journalOf(r).rows.length;
    await r.run();
    expect(journalOf(r).rows).toHaveLength(stillRows);
    // Resumed: one row, `running`, then the sweep's own requests after it.
    r.api.opts.killSwitch = KILL_SWITCH_OFF;
    expect((await r.run()).status).toBe('ok');
    const g = journalOf(r);
    expect(plans(g).map((p) => p.saw)).toEqual(['running', 'running', 'stopped', 'running']);
    expect(g.rows[plans(g).at(-1)!.n]).toMatchObject({ kind: 'post', route: '/v1/receipts' });
    expect(receiptsChainBreak(ReceiptsFile.parse(g))).toBeNull();
  });

  it('GUARD (the silent ledger, pinned): sweeps against a ledger that answers no hello add one plan read the first time (the receipts before it are new), then no row of any kind', async () => {
    r = await witnessed();
    await r.run();
    r.api.opts.failFirst = { '/v1/receipts': 1_000_000 };
    await r.run();
    const first = journalOf(r).rows;
    for (let i = 0; i < 3; i++) await r.run();
    expect(journalOf(r).rows).toEqual(first);
  });

  it('a sweep with witnessing off journals nothing (there is no journal)', async () => {
    r = await rig({ api: { killSwitch: stopped } });
    expect((await r.run()).status).toBe('kill-switch');
    expect(Journal.exists(r.config.dataDir)).toBe(false);
  });
});

describe('the journal itself', () => {
  it('GUARD (the copy guard): a plan row is a read, not an act: the row before a run is still the person\'s word after it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bantuo-plan-'));
    const j = Journal.open(dir, { create: true })!;
    try {
      j.gap('2026-12-11T10:00:00Z');
      expect(j.plan('2026-12-11T10:01:00Z', 'linkedin', 'running')).toBe(2);
      expect(j.kindBefore(null)).toBe('gap');
      expect(j.kindBefore(3)).toBe('gap');
      // Unchanged: nothing is written.
      expect(j.plan('2026-12-11T10:02:00Z', 'linkedin', 'running')).toBeNull();
      expect(j.plan('2026-12-11T10:02:00Z', 'linkedin', 'stopped')).toBe(3);
      expect(j.lastPlanSaw('linkedin')).toBe('stopped');
      expect(j.lastPlanSaw('email')).toBeNull();
    } finally { j.close(); }
  });
});
