import { describe, expect, it } from 'vitest';
import { EDGE_CHECK_CODES, eligible, S1_ESCALATION_CODES, s1Escalations, validateEvent } from '../src/index.ts';
import { story } from './fixtures.ts';

/**
 * GAP-194, flag now (founder ruling 2026-12-11, amended): a settle on a first-of-kind or
 * person-written item is FLAGGED (a muted note on its card), never changed, until
 * S1. Every test marked GUARD was run against its guard broken on purpose and seen to fail.
 */
describe('GAP-194 flag now: s1Escalations', () => {
  it('flags a settle on a first-of-kind item, a person-written item, or both, in that order', () => {
    expect(s1Escalations({ firstOfKind: true, personWritten: false }, 'settle')).toEqual(['FIRST_OF_KIND']);
    expect(s1Escalations({ firstOfKind: false, personWritten: true }, 'settle')).toEqual(['PERSON_WRITTEN']);
    expect(s1Escalations({ firstOfKind: true, personWritten: true }, 'settle')).toEqual(['FIRST_OF_KIND', 'PERSON_WRITTEN']);
  });

  it('GUARD: nothing to escalate without a settle, or on an item that is neither', () => {
    for (const a of ['needs-you', 'your-call', 'null']) expect(s1Escalations({ firstOfKind: true, personWritten: true }, a)).toEqual([]);
    expect(s1Escalations({ firstOfKind: false, personWritten: false }, 'settle')).toEqual([]);
  });

  it('GUARD: fails closed: a missing or non-boolean flag counts as set', () => {
    expect(s1Escalations({}, 'settle')).toEqual(['FIRST_OF_KIND', 'PERSON_WRITTEN']);
    expect(s1Escalations({ firstOfKind: 'false', personWritten: 0 }, 'settle')).toEqual(['FIRST_OF_KIND', 'PERSON_WRITTEN']);
  });
});

describe('GAP-194 flag now: no change to the vocabulary, eligibility or folds', () => {
  it('GUARD: the codes are not edge-check codes (an edge check means "never silent" to every reader)', () => {
    for (const c of S1_ESCALATION_CODES) expect(EDGE_CHECK_CODES as readonly string[]).not.toContain(c);
  });

  it('GUARD: ruling.recorded takes no new field and no new edge-check code: either is refused, so nothing writes one', () => {
    const rec = story().find((r) => r.type === 'ruling.recorded')!;
    const with_ = (over: Record<string, unknown>) => ({ ...rec, payload: { ...rec.payload, ...over } });
    expect(() => validateEvent(rec)).not.toThrow();
    expect(() => validateEvent(with_({ edgeChecks: ['PERSON_WRITTEN'] }))).toThrow();
    expect(() => validateEvent(with_({ escalations: ['PERSON_WRITTEN'] }))).toThrow();
  });

  it('eligibility reads no item flag: the same input is eligible whatever the item is', () => {
    const input = {
      planted: false, held: false, inView: false, killSwitch: false, answer: 'settle', edgeChecks: 0,
      observedAt: '2026-12-01T09:00:00.000Z', rulingAt: '2026-12-01T09:01:00.000Z', anchored: true, listed: true, action: 'reply',
      outcomes: [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }],
    };
    expect(eligible(input)).toEqual({ eligible: true });
    // The flag the card shows for a person-written DM is non-empty, and the ruling is still eligible.
    expect(s1Escalations({ firstOfKind: true, personWritten: true }, input.answer)).toHaveLength(2);
  });
});
