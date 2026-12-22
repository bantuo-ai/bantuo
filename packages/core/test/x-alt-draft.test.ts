import { describe, expect, it } from 'vitest';
import { CAPS, draftCheckCodeOf, Ruling, sameDraftText } from '../src/wire.ts';
import { CONTENT_1, ITEM, TUPLE } from './fixtures.ts';

/**
 * X parity (12/16): a ruling's alternate draft (`altDraft`, `altDraftMarks`). Checked by the draft's own rules on its own
 * text and marks, and three of its own: never without a draft, never without its marks, never the draft again.
 */

function ruling(over: Record<string, unknown> = {}) {
  return {
    itemId: ITEM, contentHash: CONTENT_1, decisionType: 'x.reply.reply', answer: 'settle', wouldBe: 'reply', basis: null,
    reason: 'a direct question', confidence: 0.9, tuple: TUPLE, edgeChecks: [], draft: 'Yes, it runs offline.', draftMarks: [], ...over,
  };
}
const codes = (over: Record<string, unknown>) => {
  const p = Ruling.safeParse(ruling(over));
  return p.success ? [] : p.error.issues.map((i) => `${draftCheckCodeOf([i])?.code ?? 'schema'} at ${i.path.join('.')}`);
};

describe('one quote cap per ruling: the draft\'s and the alternate\'s marks together (review of #12932)', () => {
  // Three marks of 200 quoted characters each on each side: 600 + 600 = the cap of 1,200.
  const marks = (c: string, extra = 0) => [0, 1, 2].map((i) => ({ start: i * 2, end: i * 2 + 1, source: { kind: 'span', text: c.repeat(200 + (i === 2 ? extra : 0)) } }));
  const DRAFT = 'abcdefgh';
  it('GUARD: 1,200 characters split across both is taken; one more is refused at the alternate', () => {
    expect(CAPS.markSourceChars).toBe(1200);
    const both = (extra: number) => codes({ draft: DRAFT, draftMarks: marks('d'), altDraft: 'ijklmnop', altDraftMarks: marks('a', extra) });
    expect(both(0)).toEqual([]);
    expect(both(1)).toEqual(['MARK_SOURCES_TOO_LONG at altDraftMarks.2.source.text']);
    // Each side alone is well under the cap.
    expect(codes({ draft: DRAFT, draftMarks: marks('d', 1) })).toEqual([]);
  });
});

describe('Ruling.altDraft', () => {
  it('absent: the ruling is what it was; present with its marks beside a draft: taken', () => {
    expect(codes({})).toEqual([]);
    expect(codes({ altDraft: 'Which part do you want to see first?', altDraftMarks: [] })).toEqual([]);
    expect(codes({ altDraft: 'It took 42 seconds.', altDraftMarks: [{ start: 11, end: 13, source: { kind: 'none' } }] })).toEqual([]);
  });
  it('GUARD: never without its marks (an alternate goes only with its claims checked), nor marks without it', () => {
    expect(codes({ altDraft: 'A second take?' })).toEqual(['ALT_WITHOUT_MARKS at altDraft']);
    expect(codes({ altDraftMarks: [] })).toEqual(['ALT_WITHOUT_MARKS at altDraftMarks']);
  });
  it('GUARD: never without a draft, never on a null answer', () => {
    expect(codes({ draft: undefined, draftMarks: undefined, altDraft: 'A second take?', altDraftMarks: [] })).toEqual(['ALT_WITHOUT_DRAFT at altDraft']);
    expect(codes({ answer: 'null', draft: undefined, draftMarks: undefined, altDraft: 'A?', altDraftMarks: [] })).toContain('DRAFT_WITHOUT_RULING at altDraft');
  });
  it('GUARD: not the draft again (case and white space aside)', () => {
    expect(codes({ altDraft: '  YES,  it runs\noffline. ', altDraftMarks: [] })).toEqual(['ALT_SAME_AS_DRAFT at altDraft']);
    expect(sameDraftText('a  b', 'A b')).toBe(true);
    expect(sameDraftText('a b', 'a b c')).toBe(false);
  });
  it('GUARD: the draft\'s own rules on its own text and marks: forbidden characters, the cap, marks that do not fit', () => {
    expect(codes({ altDraft: 'Hidden‮text', altDraftMarks: [] })).toEqual(['DRAFT_FORBIDDEN_CHARACTER at altDraft']);
    expect(codes({ altDraft: 'x'.repeat(CAPS.draft + 1), altDraftMarks: [] })).toEqual(['schema at altDraft']);
    expect(codes({ altDraft: 'Short.', altDraftMarks: [{ start: 2, end: 99, source: { kind: 'none' } }] })).toEqual(['MARK_OUT_OF_RANGE at altDraftMarks.0']);
    expect(codes({ altDraft: 'Short.', altDraftMarks: [{ start: 0, end: 5, source: { kind: 'span', text: 'x'.repeat(CAPS.markSourceChars + 1) } }] })[0]).toMatch(/at altDraftMarks/);
  });
});
