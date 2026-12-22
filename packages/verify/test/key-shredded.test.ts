import { describe, expect, it } from 'vitest';
import { idem, type EventRecord } from '@bantuo/core';
import { verifyText } from '../src/report.ts';
import { neverGotReceipt } from './no-receipts.ts';
import { DM_REPLY, export3, PERSON, SEED_1, Story } from './p5-fixture.ts';

/** 0.24.0: the verifier reads vocabulary version 9, `key.shredded` (one third party's key destroyed). It moves nothing. */
const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt({}));
const KEY = '7c1f0a52-3b7e-4d0c-9a55-0f2f6f1b2c3d';
const H = 'a'.repeat(64);
const shred = (s: Story, over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}): EventRecord => s.push({
  person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null, type: 'key.shredded', at: s.tick(),
  idempotency_key: idem.keyShredded(KEY), payload: { keyId: KEY, what: 'party', actHash: H, assertionHash: H, ...payload }, ...over,
} as EventRecord);
const story = () => { const s = new Story().open(SEED_1); s.rule(s.pick(false), DM_REPLY); return s; };

describe('vocabulary 9: key.shredded', () => {
  it('a log that holds one states version 9 and verifies; every check says what it said without it', () => {
    const plain = verify(export3(story().events()));
    const s = story();
    shred(s);
    const x = export3(s.events());
    expect(x.vocabularyVersion).toBe(9);
    const r = verify(x);
    expect(r.checks.find((c) => c.id === 2)!.status).toBe('pass');
    expect(r.checks.map((c) => [c.id, c.status])).toEqual(plain.checks.map((c) => [c.id, c.status]));
  });

  it('GUARD: a file that states version 8 and holds one is refused by name', () => {
    const s = story();
    shred(s);
    expect(verify(export3(s.events(), { vocabularyVersion: 8 }))).toMatchObject({ ok: false, checks: [], problem: 'not a readable export: it states vocabulary version 8 and holds an event of version 9' });
  });

  it('GUARD: a ledger that destroys a key on its own word, in a log never restored, fails check 2', () => {
    const s = story();
    const before = export3(s.events());
    shred(s, { actor_kind: 'plane', actor_id: 'plane:erase' }, { actHash: null, assertionHash: null });
    const r = verify({ ...before, vocabularyVersion: 9, events: s.events() });
    expect(r.checks.find((c) => c.id === 2)!.status).toBe('fail');
  });
});
