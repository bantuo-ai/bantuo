import { describe, expect, it } from 'vitest';
import { EVENTS } from '../src/events.ts';
import { CARD_PROOFS_PER_POST, CARD_PROOFS_ROUTE, CardProofsPost, X_REPLY_URL } from '../src/wire.ts';
import { itemOf } from './p5-fixtures.ts';

/**
 * Reply proof (12/16): `POST /v1/cards/proof`, a card note on the plane (NOT a ledger event). The edge sends, per X item he
 * answered on X himself, the plane's item id, the link to HIS OWN reply and an edited flag. Nothing else. Every handle and
 * id here is made up.
 */

const URL_OK = 'https://x.com/madeup_self/status/1800000000000000001';
const one = (over: Record<string, unknown> = {}) => ({ proofs: [{ itemId: itemOf(1), url: URL_OK, edited: false, ...over }] });
const ok = (b: unknown) => CardProofsPost.safeParse(b).success;

describe('the reply proof body (core wire)', () => {
  it('a card note, not an event: no event type, and its own route', () => {
    expect(CARD_PROOFS_ROUTE).toBe('/v1/cards/proof');
    expect(Object.keys(EVENTS).some((t) => /proof/.test(t))).toBe(false);
  });

  it('takes the item id, the link to his reply and the edited flag', () => {
    expect(ok(one())).toBe(true);
    expect(ok(one({ edited: true }))).toBe(true);
    expect(ok(one({ url: 'https://x.com/a/status/1' }))).toBe(true);
    expect(ok(one({ url: `https://x.com/${'a'.repeat(15)}/status/${'9'.repeat(20)}` }))).toBe(true);
  });

  it('GUARD: strict: no other key rides in, in the post or in a proof', () => {
    expect(ok(one({ text: 'his reply' }))).toBe(false);
    expect(ok(one({ statusId: '1800000000000000001' }))).toBe(false);
    expect(ok(one({ handle: 'madeup_other' }))).toBe(false);
    expect(ok({ ...one(), witness: {} })).toBe(false);
    expect(ok(one({ edited: 'yes' }))).toBe(false);
    expect(ok(one({ itemId: 'not-an-id' }))).toBe(false);
    expect(ok({ proofs: [{ itemId: itemOf(1), url: URL_OK }] })).toBe(false);
  });

  it('GUARD: the link is x.com/<handle>/status/<id> and nothing else', () => {
    const bad = [
      'http://x.com/madeup_self/status/1800000000000000001',
      'https://twitter.com/madeup_self/status/1800000000000000001',
      'https://x.com.example.com/madeup_self/status/1800000000000000001',
      'https://evil.example/x.com/madeup_self/status/1800000000000000001',
      'https://www.x.com/madeup_self/status/1800000000000000001',
      `${URL_OK}?s=20`,
      `${URL_OK}#reply`,
      `${URL_OK}/`,
      `${URL_OK}/photo/1`,
      'https://x.com/madeup_self/status/18000000000000000x1',
      'https://x.com/madeup_self/status/0180000000000000001',
      `https://x.com/madeup_self/status/${'9'.repeat(21)}`,
      `https://x.com/${'a'.repeat(16)}/status/1800000000000000001`,
      'https://x.com//status/1800000000000000001',
      'https://x.com/madeup_a-b/status/1800000000000000001',
      'https://x.com/madeup_self/statuses/1800000000000000001',
      'https://x.com/i/web/status/1800000000000000001',
      `${URL_OK}\n`,
      ` ${URL_OK}`,
      'https://user:@x.com/madeup_self/status/1800000000000000001',
    ];
    for (const url of bad) {
      expect(X_REPLY_URL.test(url), url).toBe(false);
      expect(ok(one({ url })), url).toBe(false);
    }
  });

  it('GUARD: each item once; at least one; at most one post\'s worth', () => {
    expect(ok({ proofs: [one().proofs[0], one({ edited: true }).proofs[0]] })).toBe(false);
    expect(ok({ proofs: [] })).toBe(false);
    const many = (n: number) => ({ proofs: Array.from({ length: n }, (_, i) => ({ itemId: itemOf(i + 1), url: URL_OK, edited: false })) });
    expect(ok(many(CARD_PROOFS_PER_POST))).toBe(true);
    expect(ok(many(CARD_PROOFS_PER_POST + 1))).toBe(false);
  });
});
