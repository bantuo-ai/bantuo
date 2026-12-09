import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { COPY_GUARD_ROUTE, EDGE_NEVER_SENT, WITNESS_HELLO_ROUTE } from '@bantuo/core';
import { parseConfig } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { COPY_GUARD_NOT_OFFERED_NOTICE, copyGuardBehindLine } from '../src/witness.ts';
import { rig, type Rig } from './harness.ts';

/**
 * F7 copy guard, piece CG-b, the edge's own tests (the end-to-end ones, against the real ledger, are in
 * `plane/test/f7-cg-b-edge.test.ts`): the switch, the journal's part, and the drafted message. Every id is made up.
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const BASE = { planeUrl: 'https://ledger.example', pacing: { command: ['a'], threadCommand: ['b'] }, checkpointStopFile: '/tmp/x', checkpointReportCommand: ['c'], budget: { maxModelCalls: 1 } };
const paths = (x: Rig) => x.api.requests.map((q) => `${q.method} ${q.path}`);

describe('the switch', () => {
  it('witness.copyGuard is off by default (a config that never heard of it parses with it off)', () => {
    expect(parseConfig(BASE).witness.copyGuard).toBe(false);
    expect(parseConfig({ ...BASE, witness: { enabled: true } }).witness.copyGuard).toBe(false);
  });

  it('off, with witnessing on: nothing is asked, and the run record has no copyGuard key and no copy-guard notice', async () => {
    r = await rig({ config: { witness: { enabled: true } }, api: { witness: {} } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(paths(r)).not.toContain(`GET ${COPY_GUARD_ROUTE}`);
    expect(rep.witness).not.toHaveProperty('copyGuard');
    expect(rep.notices.some((n) => n.includes('copy guard'))).toBe(false);
  });

  it('Q6: on, against a ledger whose plan does not offer it: nothing is asked, the sweep goes on, with the notice', async () => {
    r = await rig({ config: { witness: { enabled: true, copyGuard: true } }, api: { witness: {} } });
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(paths(r)).not.toContain(`GET ${COPY_GUARD_ROUTE}`);
    expect(rep.notices).toContain(COPY_GUARD_NOT_OFFERED_NOTICE);
  });
});

describe('the journal\'s part', () => {
  it('holdsPost matches open and answered rows; kindBefore looks past the request\'s own row; a stopped mark goes with the answer; closeStopped closes only stopped rows, EDGE_NEVER_SENT', async () => {
    r = await rig();
    const j = Journal.open(r.config.dataDir, { create: true })!;
    try {
      const at = '2026-12-14T10:00:00Z';
      const p1 = randomUUID(); const p2 = randomUUID(); const p3 = randomUUID();
      const n1 = j.begin({ seatId: null, route: WITNESS_HELLO_ROUTE, post: p1, sentAfter: null, sentAt: at, entries: [] });
      j.answer(n1, { at, status: 200, receipt: 'a'.repeat(64), code: null, seatId: null, acks: [] });
      j.gap(at);
      expect(j.kindBefore(null)).toBe('gap');
      const n2 = j.begin({ seatId: null, route: WITNESS_HELLO_ROUTE, post: p2, sentAfter: 'a'.repeat(64), sentAt: at, entries: [] });
      expect(j.kindBefore(n2)).toBe('gap');
      expect(j.kindBefore(null)).toBe('post');
      expect([j.holdsPost(p1), j.holdsPost(p2), j.holdsPost(randomUUID())]).toEqual([true, true, false]);
      const n3 = j.begin({ seatId: null, route: '/v1/outcomes', post: p3, sentAfter: 'a'.repeat(64), sentAt: at, entries: [] });
      j.markStopped(n2); j.markStopped(n3);
      j.answer(n2, { at, status: 200, receipt: 'b'.repeat(64), code: null, seatId: null, acks: [] });
      expect([j.isStopped(n2), j.isStopped(n3)]).toEqual([false, true]);
      expect(j.closeStopped(at)).toBe(1);
      const row = j.row(n3)!;
      expect(row.kind === 'post' && row.answer).toMatchObject({ code: EDGE_NEVER_SENT, status: null, receipt: null, acks: [] });
      expect(j.stoppedOpen()).toEqual([]);
    } finally { j.close(); }
  });
});

describe('the message (design section 3; the final words are pinned in witness-cg-c.test.ts)', () => {
  it('leads with the situations in the design\'s order, names the post id, and states the permanent PARTIAL and the hold way out before any gap is written', () => {
    const post = randomUUID();
    const s = copyGuardBehindLine(post);
    expect(s.startsWith('This data folder is behind (EDGE_RECORD_BEHIND), so nothing new was sent.')).toBe(true);
    expect(s).toContain(`post id ${post}, and this folder has no record of it`);
    const at = ['1. You set up a new computer', '2. You put this folder back from a backup', '3. You reinstalled', '4. You run two data folders', '5. None of these', 'Before you write `witness gap`'].map((x) => s.indexOf(x));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(s).toContain('reads PARTIAL (`WITNESS_GAP`), never a full pass');
    expect(s).toContain('if you judge the item harmless');
  });
});
