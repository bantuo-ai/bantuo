import { describe, expect, it } from 'vitest';
import { idem, type EventRecord } from '@bantuo/core';
import { verifyText, type VerifyOptions } from '../src/report.ts';
import { neverGotReceipt } from './no-receipts.ts';
import { cardOf, DM_REPLY, export3, itemOf, PERSON, ridOf, SEAT, SEED_1, Story } from './p5-fixture.ts';

/**
 * 0.22.0 (12/14): the verifier reads vocabulary version 8, `card.closed` (the plane's close of an open card whose item the
 * person answered in the channel by hand). Check 2 folds it with core's reducer; nothing else in the verifier changed.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));

const closeOf = (s: Story, n: number, over: Record<string, unknown> = {}): EventRecord => s.push({
  person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:cards', content_hash: null, type: 'card.closed', at: s.tick(),
  idempotency_key: idem.cardClosed(cardOf(n)),
  payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), reason: 'answered-in-channel', checkDropped: false, seatId: SEAT, ...over },
});

describe('vocabulary 8: card.closed', () => {
  it('a log that holds a close states version 8, and verifies: check 2 folds it, no check fails', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY, { item: { channel: 'x' } });
    closeOf(s, n);
    const x = export3(s.events());
    expect(x.vocabularyVersion).toBe(8);
    const r = verify(x);
    expect(r.checks.length).toBeGreaterThan(0);
    expect(r.checks.find((c) => c.id === 2)!.status).toBe('pass');
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
  });

  it('GUARD: a file that states version 7 and holds a close is refused by name', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY, { item: { channel: 'x' } });
    closeOf(s, n);
    expect(verify(export3(s.events(), { vocabularyVersion: 7 }))).toMatchObject({
      ok: false, checks: [], problem: 'not a readable export: it states vocabulary version 7 and holds an event of version 8',
    });
  });

  it('GUARD: a close the reducer refuses (a card the person already marked done) fails check 2', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY, { item: { channel: 'x' } });
    s.acted(n, 'replied', 'reply', true);
    const before = export3(s.events());
    closeOf(s, n);
    // A dishonest ledger's file: the close is in the log, the folds are those of the log without it.
    const r = verify({ ...before, vocabularyVersion: 8, events: s.events() });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 2)!.status).toBe('fail');
  });

  it('GUARD (review of #12740): a ledger that closes a LinkedIn card fails check 2 (the v8 rule: X items only)', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY);
    const before = export3(s.events());
    closeOf(s, n);
    const r = verify({ ...before, vocabularyVersion: 8, events: s.events() });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 2)!.status).toBe('fail');
  });
});
