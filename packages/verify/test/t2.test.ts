import { describe, expect, it } from 'vitest';
import { FOLD_NAMES } from '@bantuo/core';
import { verifyText } from '../src/report.ts';
import { checkFolds } from '../src/checks.ts';
import { parseExport } from '../src/export-file.ts';
import { chained, exportFile, exportFileV1, recordsWithHold } from './fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/** T2 (roadmap P2.7): the holds fold, added to export format 1 without a version bump. */

const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt());
const check2 = (x: unknown) => verify(x).checks.find((c) => c.id === 2)!;

/** An export as T1 wrote it: no holds table at all. */
function t1Export() {
  const x = exportFile();
  const { holds: _h, cards: _c, checks: _k, ...folds } = x.folds;
  return { ...x, formatVersion: 1, folds };
}

describe('holds in the export', () => {
  it('check 2 compares every fold core defines, holds included', () => {
    expect(FOLD_NAMES).toContain('holds');
    const parsed = parseExport(JSON.stringify(exportFile(chained(recordsWithHold()))));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(checkFolds(parsed.file).detail).toContain('1 holds');
  });

  it('an export made before holds existed (no holds table) still verifies', () => {
    const x = t1Export();
    expect('holds' in x.folds).toBe(false);
    const r = verify(x);
    expect(r.ok).toBe(true);
    expect(r.checks.slice(0, 2).map((c) => c.status)).toEqual(['pass', 'pass']);
  });

  it('an export with a hold passes checks 1 and 2', () => {
    const r = verify(exportFile(chained(recordsWithHold())));
    expect(r.ok).toBe(true);
  });

  it('dropping the holds table while the events raise a hold fails check 2 at the hold\'s seq', () => {
    const events = chained(recordsWithHold());
    const x = exportFileV1(events); // format 1: the holds table is optional there
    const { holds: _h, ...folds } = x.folds;
    const c = check2({ ...x, folds });
    expect(c).toMatchObject({ status: 'fail', seq: events.at(-1)!.seq });
    expect(c.detail).toContain('missing from the export');
  });

  it('a hold row the events never made fails check 2', () => {
    const x = exportFile();
    const itemId = Object.keys(x.folds.items)[0]!;
    x.folds.holds[itemId] = { holdId: itemId, itemId, n: 1, reason: 'instruction', raisedBy: itemId, open: true, releasedSeq: null, raisedSeq: 1, lastSeq: 1 };
    expect(check2(x)).toMatchObject({ status: 'fail', seq: 1 });
  });

  it('a changed hold row fails check 2', () => {
    const x = exportFile(chained(recordsWithHold()));
    const [k, row] = Object.entries(x.folds.holds)[0]!;
    x.folds.holds[k] = { ...row, reason: 'trigger' };
    expect(check2(x).status).toBe('fail');
  });

  it('an unknown fold table is still refused (the folds object stays strict)', () => {
    const x = exportFile();
    const r = verify({ ...x, folds: { ...x.folds, releases: {} } });
    expect(r.ok).toBe(false);
  });
});
