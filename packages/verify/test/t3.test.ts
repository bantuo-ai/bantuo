import { describe, expect, it } from 'vitest';
import { FOLD_NAMES } from '@bantuo/core';
import { verifyText } from '../src/report.ts';
import { parseExport, upgradeV1Hold } from '../src/export-file.ts';
import { CARD, chained, exportFile, exportFileV1, recordsT3, recordsWithHold } from './fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/** T3 (roadmap P5.8): check 2 recomputes the new folds (cards, checks, holds released) from an export. */

const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt());
const check2 = (x: unknown) => verify(x).checks.find((c) => c.id === 2)!;

describe('check 2 over the T3 folds', () => {
  it('compares cards and checks', () => {
    expect(FOLD_NAMES).toEqual(expect.arrayContaining(['cards', 'checks']));
  });

  it('a format-2 export with a released hold, a card and an answered check passes checks 1 and 2', () => {
    const r = verify(exportFile(chained(recordsT3())));
    expect(r.ok).toBe(true);
    expect(r.checks[1]!.detail).toContain('1 cards');
    expect(r.checks[1]!.detail).toContain('1 checks');
  });

  it('a changed card row fails check 2 at the seq that last changed it', () => {
    const events = chained(recordsT3());
    const x = exportFile(events);
    x.folds.cards[CARD] = { ...x.folds.cards[CARD]!, state: 'open', action: null };
    expect(check2(x)).toMatchObject({ status: 'fail', seq: events.at(-1)!.seq });
  });

  it('a changed check row (a mismatch shown as a match) fails check 2', () => {
    const x = exportFile(chained(recordsT3()));
    const [k, row] = Object.entries(x.folds.checks)[0]!;
    x.folds.checks[k] = { ...row, outcome: 'mismatch' };
    expect(check2(x).status).toBe('fail');
  });

  it('a hold shown as still open after its release fails check 2', () => {
    const x = exportFile(chained(recordsT3()));
    const [k, row] = Object.entries(x.folds.holds).find(([, r]) => r.releasedSeq !== null)!;
    x.folds.holds[k] = { ...row, open: true, releasedSeq: null };
    expect(check2(x).status).toBe('fail');
  });

  it('a card row the events never made fails check 2', () => {
    const x = exportFile(chained(recordsWithHold()));
    x.folds.cards[CARD] = { cardId: CARD } as never;
    expect(check2(x)).toMatchObject({ status: 'fail', detail: expect.stringContaining('not in the events') });
  });

  it('an export whose events answer a check the card never asked fails check 2 at that event (the fold refuses it)', () => {
    const recs = recordsT3();
    const i = recs.findIndex((r) => r.type === 'check.answered');
    recs[i] = { ...recs[i]!, payload: { ...recs[i]!.payload, outcome: 'mismatch' } };
    const events = chained(recs);
    const r = verify({ ...exportFile(chained(recordsT3())), events });
    expect(r.checks[0]!.status).toBe('pass');
    expect(r.checks[1]).toMatchObject({ status: 'fail', seq: events[i]!.seq });
  });

  it('a format-2 export without the cards or checks table is refused', () => {
    const x = exportFile(chained(recordsT3()));
    const { cards: _c, ...noCards } = x.folds;
    expect(parseExport(JSON.stringify({ ...x, folds: noCards })).ok).toBe(false);
    const { checks: _k, ...noChecks } = x.folds;
    expect(parseExport(JSON.stringify({ ...x, folds: noChecks })).ok).toBe(false);
    // Even an export with no card or check events must carry the (empty) tables.
    const plain = exportFile();
    const { cards: _c2, checks: _k2, ...t2Folds } = plain.folds;
    expect(verify({ ...plain, folds: t2Folds })).toMatchObject({ ok: false, problem: expect.stringContaining('cards') });
  });
});

describe('format 1 (T2) exports still verify', () => {
  it('a T2 export, hold rows in their T2 shape, passes checks 1 and 2', () => {
    const x = exportFileV1();
    expect(Object.values(x.folds.holds)[0]).not.toHaveProperty('n');
    const r = verify(x);
    expect(r.ok).toBe(true);
  });

  it('the upgrade is a fixed rule: hold 1, not released; a row already in the T3 shape is kept', () => {
    expect(upgradeV1Hold({ holdId: 'h', open: true })).toEqual({ holdId: 'h', open: true, n: 1, releasedSeq: null });
    const t3row = { holdId: 'h', n: 2, releasedSeq: 9 };
    expect(upgradeV1Hold(t3row)).toBe(t3row);
  });

  it('the upgrade keeps what the row says: a T2 hold row shown as closed still fails check 2', () => {
    const x = exportFileV1();
    const [k, row] = Object.entries(x.folds.holds)[0]!;
    x.folds.holds[k] = { ...row, open: false };
    expect(check2(x).status).toBe('fail');
  });

  it('a tampered T2 hold row still fails check 2 after the upgrade', () => {
    const x = exportFileV1();
    const [k, row] = Object.entries(x.folds.holds)[0]!;
    x.folds.holds[k] = { ...row, reason: 'trigger' };
    expect(check2(x).status).toBe('fail');
  });

  it('a format-1 file cannot hide T3 events: its card rows are empty, so a card event fails check 2', () => {
    const x = exportFileV1(chained(recordsT3()));
    const c = check2(x);
    expect(c.status).toBe('fail');
    expect(c.detail).toMatch(/row\(s\) differ/);
  });

  it('format 1 still refuses unknown fold tables', () => {
    const x = exportFileV1();
    const p = parseExport(JSON.stringify({ ...x, folds: { ...x.folds, cards: {} } }));
    expect(p.ok).toBe(false);
  });
});
