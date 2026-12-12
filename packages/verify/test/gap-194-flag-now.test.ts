import { describe, expect, it } from 'vitest';
import { verifyText, type VerifyOptions } from '../src/report.ts';
import { DAY, DM_REPLY, export3, INVITE_IGNORE, SEED_1, Story } from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * GAP-194, flag now (founder ruling 2026-12-11, amended). Every LinkedIn DM and comment is person-written, and an item from
 * a new party is first of its kind. The flag the card shows for them is derived from `item.observed` and changes nothing
 * the verifier recomputes: such a ruling is drawn exactly as any other, and check 3 agrees. GUARD: run against a verifier
 * that counts either flag as an edge check, and seen to fail.
 */
const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));

describe('GAP-194 flag now: the verifier recomputes the same draws for flagged items', () => {
  it('GUARD: a log whose rulings are all on first-of-kind, person-written items: the drawn ones are drawn, and check 3 passes', () => {
    const flagged = { item: { firstOfKind: true, personWritten: true } };
    const s = new Story().open(SEED_1);
    const silent = [s.rule(s.pick(true), DM_REPLY, flagged), s.rule(s.pick(true), INVITE_IGNORE, flagged)];
    const shown = [s.rule(s.pick(false), DM_REPLY, flagged), s.rule(s.pick(false), INVITE_IGNORE, flagged)];
    expect(silent.map((x) => x.silent)).toEqual([true, true]);
    expect(shown.map((x) => x.silent)).toEqual([false, false]);
    s.tick(7 * DAY);
    s.close();
    const events = s.events();
    expect(events.filter((e) => e.type === 'check.drawn')).toHaveLength(2);
    for (const e of events.filter((e) => e.type === 'item.observed')) expect(e.payload).toMatchObject({ firstOfKind: true, personWritten: true });
    const r = verify(export3(events));
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.checks.find((c) => c.id === 3)).toMatchObject({ status: 'pass' });
    expect(r.checks.find((c) => c.id === 3)!.detail).toContain('4 rulings, 2 draws');
  });
});
