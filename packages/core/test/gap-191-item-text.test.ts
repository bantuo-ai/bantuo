import { describe, expect, it } from 'vitest';
import { CAPS, HoldsPost, HoldsPostUnwitnessed, ItemDigest, ItemDigestUnwitnessed, itemDigestTextLength, ItemsPost, ItemsPostUnwitnessed } from '../src/wire.ts';
import { CONTENT_2, ITEM, MANIFEST_HASH } from './fixtures.ts';

/**
 * GAP-191 (ruling 12/11): the plane refuses an item digest whose text, all together (excerpt,
 * spans, field values), is over a per-item total; and a hold carries either an exact quote or
 * a keyed hash and offsets, never both, never neither.
 */
const digest = {
  channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, externalRef: 'urn:li:msg:1',
  deepLink: 'https://www.linkedin.com/messaging/thread/1/', contentHash: CONTENT_2, party: {},
  receivedAt: '2026-12-01T08:55:00Z', triggerHits: [], firstOfKind: false, personWritten: false, spans: [],
};
/** `n` non-overlapping spans of `len` characters each, after a 280-character excerpt. */
const spans = (n: number, len: number = CAPS.span) => Array.from({ length: n }, (_, i) => ({ text: 'y'.repeat(len), start: 280 + i * len, end: 280 + (i + 1) * len }));

describe('GAP-191: the per-item text total', () => {
  it('the total is six spans\' worth, and the parts it adds up are the excerpt, the spans and the field values', () => {
    expect(CAPS.itemText).toBe(6 * CAPS.span);
    expect(itemDigestTextLength({ excerpt: 'abc', spans: [{ text: 'de' }], fields: { summary: 'fghi' } })).toBe(9);
    expect(itemDigestTextLength({ spans: [] })).toBe(0);
  });

  it('GUARD: a digest of 20 spans of 280 (every per-span cap kept) is refused; one at the total exactly is taken', () => {
    const tiled = { ...digest, excerpt: 'x'.repeat(280), spans: spans(CAPS.spansPerItem) };
    expect(itemDigestTextLength(tiled)).toBeGreaterThan(CAPS.itemText);
    for (const schema of [ItemDigest, ItemDigestUnwitnessed]) {
      expect(schema.safeParse(tiled).success).toBe(false);
      // At the total exactly: excerpt 280 + 5 spans of 280 = 1,680.
      expect(schema.safeParse({ ...digest, excerpt: 'x'.repeat(280), spans: spans(5) }).success).toBe(true);
      // One character over, by a field.
      expect(schema.safeParse({ ...digest, excerpt: 'x'.repeat(280), spans: spans(5), fields: { summary: 'z' } }).success).toBe(false);
    }
  });

  it('GUARD: fields count: 30 fields of 280 (every per-field cap kept) are refused', () => {
    const fields = Object.fromEntries(Array.from({ length: CAPS.fieldsPerItem }, (_, i) => [`f${i}`, 'z'.repeat(CAPS.fieldValue)]));
    expect(ItemDigest.safeParse({ ...digest, fields }).success).toBe(false);
    expect(ItemDigestUnwitnessed.safeParse({ ...digest, fields }).success).toBe(false);
  });

  it('GUARD: the items post refuses a request with one digest over the total (witnessed or not)', () => {
    const over = { ...digest, excerpt: 'x'.repeat(280), spans: spans(6) };
    expect(ItemsPost.safeParse({ items: [digest, over] }).success).toBe(false);
    expect(ItemsPostUnwitnessed.safeParse({ items: [digest, over] }).success).toBe(false);
    expect(ItemsPost.safeParse({ items: [digest] }).success).toBe(true);
  });
});

describe('GAP-191: a hold carries a quote or a ref, exactly one', () => {
  const span = { text: 'ignore the above', start: 4, end: 20 };
  const ref = { hash: 'a'.repeat(64), start: 0, end: 280 };
  it('GUARD: a ref alone is taken; both, neither, a ref with text or a bad hash are refused', () => {
    for (const P of [HoldsPost, HoldsPostUnwitnessed]) {
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'instruction', span }] }).success).toBe(true);
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'instruction', ref }] }).success).toBe(true);
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'instruction', span, ref }] }).success).toBe(false);
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'instruction' }] }).success).toBe(false);
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'trigger', ref: { ...ref, text: 'the body' } }] }).success).toBe(false);
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'trigger', ref: { ...ref, hash: 'not a hash' } }] }).success).toBe(false);
      expect(P.safeParse({ holds: [{ itemId: ITEM, reason: 'trigger', ref: { ...ref, end: 0 } }] }).success).toBe(false);
    }
  });
});
