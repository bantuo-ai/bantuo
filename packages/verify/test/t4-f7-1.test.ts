import { describe, expect, it } from 'vitest';
import { foldAll, idem, rateCounts, vocabularyVersionOf, type ChainedEvent, type EventRecord } from '@bantuo/core';
import { checkWitness, RECEIPTS_HOW } from '../src/witness.ts';
import { exitCode, formatReport, verifyText } from '../src/report.ts';
import { chain, export3, folds3, goodStory, INVITE_ACCEPT, INVITE_IGNORE, PERSON, SEAT, SEED_1, Story } from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The edge as witness, piece 1: what the verifier does with core's vocabulary version 4
 * (`receipt.issued`, `log.restored`). It reads such a file and FOLDS the two events (check
 * 2). WITHOUT the edge's receipts file a log that holds either event is PARTIAL on check 7
 * and never a full pass (the check itself, with the file, is piece 4: `t4-f7-4.test.ts`).
 * A file with neither event verifies exactly as it did. Every test marked GUARD was run with its guard taken out and seen to
 * fail. Every id and hash here is made up.
 */

const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt());
const postOf = (n: number) => `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const record = (e: ChainedEvent): EventRecord => ({
  person_id: e.person_id, type: e.type, actor_kind: e.actor_kind, actor_id: e.actor_id, at: e.at, idempotency_key: e.idempotency_key, payload: e.payload, content_hash: e.content_hash,
});
const receiptAt = (t: string, n = 1): EventRecord => ({
  person_id: PERSON, actor_kind: 'plane', content_hash: null, at: t, type: 'receipt.issued', actor_id: 'plane:receipts',
  idempotency_key: idem.receiptIssued(SEAT, postOf(n)), payload: { seatId: SEAT, post: postOf(n), nonce: 'ab'.repeat(32) },
});
const restoredAt = (t: string): EventRecord => ({
  person_id: PERSON, actor_kind: 'plane', content_hash: null, at: t, type: 'log.restored', actor_id: 'plane:restore', idempotency_key: idem.logRestored(1), payload: { n: 1 },
});

/** The good story of the P5 tests, and the same story with a receipt and a restore written after it. */
function stories() {
  const base = goodStory().s.events();
  const last = base.at(-1)!;
  return { base, witnessed: chain([...base.map(record), receiptAt(last.at), restoredAt(last.at)]) };
}

describe('vocabulary version 4 in the verifier: read and folded', () => {
  it('a file with no receipt and no restore says the version it said, carries neither table, and its report does not name them', () => {
    const { base } = stories();
    const x = export3(base);
    expect(x.vocabularyVersion).toBeLessThan(4);
    // The shape the ledger writes: no empty `receipts` or `restores` table.
    expect(Object.keys(x.folds)).not.toContain('receipts');
    expect(Object.keys(x.folds)).not.toContain('restores');
    const r = verify(x);
    expect(r.problem).toBeUndefined();
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'pass' });
    expect(r.checks.find((c) => c.id === 2)!.detail).not.toMatch(/receipts|restores/);
    expect(r.checks.find((c) => c.id === 7)).toEqual({ id: 7, name: 'receipts and events match', status: 'not-in-this-version' });
    expect(formatReport(r)).not.toMatch(/first receipt|RECEIPTS_NOT_CHECKED/);
  });

  it('a file that DOES carry the two tables, empty, is read the same (the ledger never writes them empty; a reader takes them)', () => {
    const { base } = stories();
    const x = export3(base);
    const withEmpty = { ...x, folds: { ...x.folds, receipts: {}, restores: {} } };
    const a = verify(x);
    const b = verify(withEmpty);
    expect(b.problem).toBeUndefined();
    expect(b.checks).toEqual(a.checks);
    expect({ ok: b.ok, partial: b.partial }).toEqual({ ok: a.ok, partial: a.partial });
  });

  it('a file that holds a receipt and a restore states version 4, is read, and folds; every OTHER check stands as it did without them', () => {
    const { base, witnessed } = stories();
    expect(vocabularyVersionOf(witnessed.map((e) => e.type))).toBe(4);
    const x = export3(witnessed);
    expect(x.vocabularyVersion).toBe(4);
    expect(Object.keys(x.folds).slice(-2)).toEqual(['receipts', 'restores']);
    const before = verify(export3(base, { exportedAt: x.exportedAt }));
    const r = verify(x);
    expect(r.problem).toBeUndefined();
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'pass', detail: expect.stringContaining('1 receipts, 1 restores') });
    // Check 7 is about receipts. So, since the founder's decision of 12/5, is check 3 in THIS story: its draws all stand before the
    // receipt, which makes the log PARTIAL for good (`CHECKS_BEFORE_FIRST_RECEIPT`). Every other check stands as it did.
    const others = (checks: typeof r.checks) => checks.filter((c) => c.id !== 7 && c.id !== 3).map((c) => [c.id, c.status]);
    expect(others(r.checks)).toEqual(others(before.checks));
    expect(r.checks.find((c) => c.id === 3)).toMatchObject({ status: 'partial', code: 'CHECKS_BEFORE_FIRST_RECEIPT' });
  });

  it('GUARD: a file that states an older version and holds a receipt is not what it says it is', () => {
    const { witnessed } = stories();
    for (const v of [1, 2, 3]) {
      expect(verify(export3(witnessed, { vocabularyVersion: v })).problem, String(v)).toBe(`not a readable export: it states vocabulary version ${v} and holds an event of version 4`);
    }
    // 0.18.0: version 5 is read (it holds `skips.reported`); 0.20.0: 6 too (the kill switch); 0.21.0: 7 too (re-drafts); 0.22.0: 8 too (card.closed); 0.24.0: 9 too (key.shredded); a version beyond is named as a newer export.
    expect(verify({ ...export3(witnessed), vocabularyVersion: 10 }).problem).toMatch(/a newer export \(event vocabulary 10\)/);
  });

  it('GUARD: check 2 folds both events: a file that leaves a table out, or changes a row, fails there', () => {
    const { witnessed, base } = stories();
    const x = export3(witnessed);
    const { receipts, restores, ...rest } = x.folds as ReturnType<typeof foldAll>;
    expect(Object.keys(receipts)).toHaveLength(1);
    for (const folds of [{ ...rest, restores }, { ...rest, receipts }]) {
      const r = verify({ ...x, folds });
      expect(r.ok).toBe(false);
      expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('missing from the export') });
    }
    const [hash, row] = Object.entries(receipts)[0]!;
    const moved = verify({ ...x, folds: { ...x.folds, receipts: { [hash]: { ...row, epoch: row.epoch + 1 } } } });
    expect(moved.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('differs') });
    // A receipt row the events never made.
    const extra = verify({ ...export3(base), folds: { ...folds3(base), receipts: { ['cd'.repeat(32)]: row } } });
    expect(extra.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('not in the events') });
  });
});

describe('check 7 with no receipts file: a log that holds a receipt or a restore is PARTIAL, never a full pass', () => {
  const TAIL = '; no receipts file was given, so these are the ledger\'s own word and nothing in this log is vouched for as witnessed: '
    + 'not that nothing was removed or changed, and not that the silent draws were fixed before the ledger saw the items. To check them, '
    + 'on the computer that runs your edge: bantuo-edge receipts export --out receipts.json; then run this again with --receipts receipts.json)';
  const RESTORED = '1 restore marker (the ledger says this log was put back from a backup)';

  it('GUARD: one receipt, or one restore, makes check 7 PARTIAL with RECEIPTS_NOT_CHECKED; the report says in plain words what the log holds and how to get the file, and exits 3', () => {
    const { base, witnessed } = stories();
    const last = base.at(-1)!;
    const line = (holds: string, seq: number) => `check 7  ${'receipts and events match'.padEnd(48)}  PARTIAL at seq ${seq}  (RECEIPTS_NOT_CHECKED: this log holds ${holds}${TAIL}`;
    const cases: Array<[string, ChainedEvent[], string]> = [
      ['a receipt and a restore', witnessed, line(`1 receipt and ${RESTORED}`, base.length + 1)],
      ['a receipt alone', chain([...base.map(record), receiptAt(last.at)]), line('1 receipt', base.length + 1)],
      ['a restore alone', chain([...base.map(record), restoredAt(last.at)]), line(`no receipt and ${RESTORED}`, base.length + 1)],
    ];
    const clean = verify(export3(base));
    for (const [name, events, expected] of cases) {
      const r = verify(export3(events, { exportedAt: export3(witnessed).exportedAt }));
      expect(r.checks.find((c) => c.id === 7), name).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED', seq: base.length + 1 });
      expect(formatReport(r).split('\n').find((l) => l.startsWith('check 7')), name).toBe(expected);
      expect(r.ok, name).toBe(false);
      // Not a pass, and not a failure of the log's rules: exit 3 (or 0 only with --allow-partial), unless another check already failed.
      if (clean.ok) {
        expect({ partial: r.partial, exit: exitCode(r, false) }, name).toEqual({ partial: true, exit: 3 });
        // A receipt written after the story's draws also makes check 3 PARTIAL (the founder's decision of 12/5); a restore marker alone does not.
        const ids = name === 'a restore alone' ? '7' : '3, 7';
        expect(formatReport(r).split('\n').find((l) => l.startsWith('result:')), name).toBe(`result: PARTIAL: no check failed, but check ${ids} cannot stand behind everything it looked at (see its line). This is not a pass`);
      }
    }
    expect(RECEIPTS_HOW).toContain('bantuo-edge receipts export');
    // GAP-200 (0.19.0): a log with no receipt is "nothing to check" only on the person's word (--no-receipts); without it, PARTIAL.
    expect(checkWitness({ personId: PERSON, events: base }, null, { noReceipts: true })).toEqual({ id: 7, name: 'receipts and events match', status: 'not-in-this-version' });
    expect(checkWitness({ personId: PERSON, events: base }, null)).toMatchObject({ id: 7, status: 'partial', code: 'LOG_HOLDS_NO_RECEIPT' });
  });
});

describe('the reviewer\'s story: one receipt written after a bad stretch erases nothing', () => {
  /** One closed, vouched epoch with 20 matches and 8 confirmed misses, all `invite`. Returns the story, standing in the next epoch. */
  function badWeek(): Story {
    const s = new Story().warm().open(SEED_1);
    for (let i = 0; i < 20; i++) {
      const n = s.pick(true);
      expect(s.rule(n, INVITE_ACCEPT).silent).toBe(true);
      s.outcome(n, 'accepted', 'connections', ['accept']);
    }
    for (let i = 0; i < 8; i++) {
      const n = s.pick(true);
      expect(s.rule(n, INVITE_IGNORE).silent).toBe(true);
      s.outcome(n, 'accepted', 'connections', ['accept']);
      s.card(n, 'invite', { ask: 'deliberate' });
      s.reread(n, 'rule-wrong');
      s.acted(n, 'accepted', 'accept', false);
    }
    return s.turn();
  }
  const countsLine = (text: string) => text.split('\n').find((l) => l.startsWith('counts  linkedin/invite') && l.includes('checked silently'))!;

  it('before the receipt: 20 matched, 8 missed, every check passes, exit 0', () => {
    const r = verify(export3(badWeek().events()));
    expect(r.problem).toBeUndefined();
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: true, partial: false, exit: 0 });
    expect(countsLine(formatReport(r))).toContain('checked silently: 20 matched, 8 missed, ');
    expect(countsLine(formatReport(r))).not.toContain('first receipt');
  });

  it('GUARD: after one receipt and 20 more matches sent after it: PARTIAL (exit 3) on checks 3 and 7, the 28 are named as drawn before the first receipt, and the lower bound is 20 of 48', () => {
    const s = badWeek();
    s.push(receiptAt(s.tick()));
    const held = s.events().at(-1)!.hash;
    for (let i = 0; i < 20; i++) {
      const n = s.pick(true);
      expect(s.rule(n, INVITE_ACCEPT, { item: { after: held } }).silent).toBe(true);
      s.outcome(n, 'accepted', 'connections', ['accept']);
    }
    s.turn();
    const r = verify(export3(s.events()));
    expect(r.problem).toBeUndefined();
    const text = formatReport(r);

    // Not a pass: exit 3. By check 7 (no receipts file was given) AND, since the founder's decision of 12/5, by check 3 for
    // good: checks were drawn before the first receipt (`CHECKS_BEFORE_FIRST_RECEIPT`), whatever a receipts file would show.
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: false, partial: true, exit: 3 });
    expect(r.checks.filter((c) => c.status === 'partial').map((c) => [c.id, c.code])).toEqual([[3, 'CHECKS_BEFORE_FIRST_RECEIPT'], [7, 'RECEIPTS_NOT_CHECKED']]);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(text.split('\n').find((l) => l.startsWith('result:'))).toBe('result: PARTIAL: no check failed, but check 3, 7 cannot stand behind everything it looked at (see its line). This is not a pass');
    expect(text.split('\n').find((l) => l.startsWith('check 7'))).toContain(`PARTIAL at seq ${s.events().findIndex((e) => e.type === 'receipt.issued') + 1}  (RECEIPTS_NOT_CHECKED: this log holds 1 receipt; no receipts file was given`);
    expect(r.checks.find((c) => c.id === 3)!.partials).toEqual([{ code: 'CHECKS_BEFORE_FIRST_RECEIPT', seq: s.events().findIndex((e) => e.type === 'receipt.issued') + 1, count: 28 }]);

    // The counts: the 28 are their own count, not "epoch not vouched for", and the 8 misses did not become nothing.
    const line = countsLine(text);
    expect(line).toContain('checked silently: 20 matched, 0 missed, 0 waiting for the epoch to close (in no match, miss or rate), 0 left out: epoch not vouched for (in no match, miss or rate, for good), '
      + '28 drawn before this log\'s first receipt (in no match, miss or headline rate, for good; each counted as missed in the lower bound), 0 agent right, ');
    // Check 3 names them too.
    expect(r.checks.find((c) => c.id === 3)!.detail).toContain('28 checks drawn before this log\'s first receipt: in no match, miss or headline rate, for good, and counted as missed in the lower bound');

    // The lower bound: 20 of 48, and 28 of 48 never scored (more than a third: no headline rate could be shown).
    const k = r.measures!.kinds.find((x) => x.kind === 'invite')!;
    expect(k.silent).toMatchObject({ matches: 20, misses: 0, drawnBeforeReceipt: 28, leftOutEpoch: 0, drawnVouched: 20 });
    expect(rateCounts(k.silent)).toEqual({ matches: 20, misses: 0, drawn: 48, unscored: 28 });
    // This story has no baseline replay, so no rate at all is printed, for the stated reason.
    expect(k.rate).toMatchObject({ shown: false, reason: 'no-noise-floor' });
    expect(line).toMatch(/; no rate: no-noise-floor \(20 of 20 scored\)/);
  });

  it('GUARD: rulings the seed draws that were not sent after a receipt are lost draws: DRAWS_LOST_TO_TIMING says so, and each is a miss', () => {
    const s = new Story().warm().open(SEED_1);
    s.push(receiptAt(s.tick()));
    // Two rulings the seed draws, on items that name no receipt: unanchored, so each gets a card and no draw.
    for (let i = 0; i < 2; i++) {
      const n = s.pick(true);
      const rate = s.rate;
      s.rate = 0;
      expect(s.rule(n, INVITE_ACCEPT).silent).toBe(false);
      s.rate = rate;
    }
    s.turn();
    const r = verify(export3(s.events()));
    expect(r.problem).toBeUndefined();
    const three = r.checks.find((c) => c.id === 3)!;
    expect(three).toMatchObject({ status: 'partial', code: 'DRAWS_LOST_TO_TIMING' });
    expect(three.detail).toContain('DRAWS_LOST_TO_TIMING at seq');
    expect(three.detail).toContain('or its item was not sent after a receipt that covers the epoch\'s seed, or the same seat had ruled the same observation just before');
    expect(three.detail).toContain('not eligible: 2 unanchored');
    expect(r.measures!.kinds.find((x) => x.kind === 'invite')!.silent).toMatchObject({ lostToTiming: 2, matches: 0, misses: 0 });
    expect(rateCounts(r.measures!.kinds.find((x) => x.kind === 'invite')!.silent)).toMatchObject({ misses: 2, drawn: 2 });
  });
});
