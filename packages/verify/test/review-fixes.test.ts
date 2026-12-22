import { describe, expect, it } from 'vitest';
import { foldAll, genesisHash, link, type ChainedEvent, type Hex256 } from '@bantuo/core';
import { verifyText } from '../src/report.ts';
import { exportFile, format2Folds, PERSON, records } from './fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/** Tests for the findings of the 12/2 security review of this package. */

const text = () => JSON.stringify(exportFile());

describe('a hidden fold row cannot pass (finding 1, high)', () => {
  it('a row under "__proto__" in a fold table makes the file unreadable', () => {
    const t = text().replace('"verdicts":{', '"verdicts":{"__proto__":{"ffff":{"rulingId":"ffff","verdict":"settle"}},');
    const r = verifyText(t);
    expect(r.ok).toBe(false);
    expect(r.problem).toContain('__proto__');
  });

  it.each(['__proto__', 'constructor', 'prototype'])('"%s" anywhere, a payload included, is refused (finding 6)', (k) => {
    const t = text().replace('"payload":{', `"payload":{"${k}":null,`);
    expect(verifyText(t)).toMatchObject({ ok: false, checks: [] });
  });
});

describe('the verifier reports instead of crashing (findings 2, 3)', () => {
  it('a fold row named after an inherited property is a difference, not a crash', () => {
    const x = exportFile();
    (x.folds.seats as Record<string, unknown>)['toString'] = { seatId: 'x', lastSeq: 1 };
    const r = verifyText(JSON.stringify(x));
    expect(r.ok).toBe(false);
    expect(r.checks[1]).toMatchObject({ status: 'fail', detail: expect.stringContaining('seats.toString') });
  });

  it('a value that cannot be canonicalized in a fold row fails check 2 with a report', () => {
    const x = exportFile();
    const [k, row] = Object.entries(x.folds.seats)[0]!;
    x.folds.seats[k] = { ...row, revokedReason: '\ud800' };
    const r = verifyText(JSON.stringify(x));
    expect(r.ok).toBe(false);
    expect(r.checks[1]!.status).toBe('fail');
  });

  it('nesting deeper than the limit is refused, not a stack overflow', () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const t = text().replace('"revokedReason":null', `"revokedReason":${deep}`);
    expect(verifyText(t)).toMatchObject({ ok: false });
  });
});

describe('large exports fold in linear time (finding 4)', () => {
  it('20,000 items verify in a few seconds', () => {
    const base = records().slice(0, 1); // seat.created
    const seat = base[0]!.payload['seatId'] as string;
    const many = Array.from({ length: 20_000 }, (_, i) => ({
      person_id: PERSON, type: 'item.observed', actor_kind: 'seat' as const, actor_id: seat,
      at: '2026-12-01T09:00:00.000Z', idempotency_key: `item:linkedin:${i.toString(16).padStart(64, '0')}`,
      payload: { itemId: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`, channel: 'linkedin', kind: 'invite',
        contentHash: i.toString(16).padStart(64, 'a'), receivedAt: '2026-12-01T08:00:00.000Z', firstOfKind: false,
        personWritten: false, triggerHitCount: 0, spanCount: 0, seatId: seat, manifestHash: 'c'.repeat(64) },
      content_hash: i.toString(16).padStart(64, 'b') as Hex256,
    }));
    let prev = genesisHash(PERSON);
    const events: ChainedEvent[] = [...base, ...many].map((r, i) => { const e = link(prev, r, i + 1); prev = e.hash; return e; });
    const t0 = performance.now();
    const r = verifyText(JSON.stringify({ ...exportFile(), events, folds: format2Folds(events) }), neverGotReceipt());
    expect(r.ok).toBe(true);
    expect(performance.now() - t0).toBeLessThan(10_000);
    // 12/19: the default 5 s test timeout (building the 20,000 events included) killed it under the gate's five
    // packages at once, before the 10 s bound above on the verify itself could speak. That bound is the test.
  }, 30_000);
});

describe('check 1 says what it cannot see (finding 5)', () => {
  it('a pass states plainly what it proves (the log is internally consistent) and what it does not (that nothing was removed or rewritten)', () => {
    const r = verifyText(text());
    // Reworded 12/4 after the second look (V2): no new mechanism, the limit said in plain words.
    expect(r.checks[0]!.detail).toContain('internally consistent');
    expect(r.checks[0]!.detail).toContain('does NOT prove that nothing was removed or rewritten');
    // Piece 7: no longer "until head receipts (check 7) exist. They are not in this version" (check 7 shipped in 0.12.0).
    expect(r.checks[0]!.detail).toContain('This log holds no receipt, so nothing held outside the ledger binds it');
    expect(r.checks[0]!.detail).not.toContain('not in this version');
  });
});
