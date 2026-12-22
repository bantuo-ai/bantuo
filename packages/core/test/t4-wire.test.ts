import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CAPS, checkContextNote, checkDraftMarks, cleanContextNote, ContextNote, DISPLAY_TEXT_FORBIDDEN, DRAFT_CHECK_CODES, DraftMark,
  draftCheckCodeOf, Ruling, RulingsPost, unsourcedClaims,
} from '../src/wire.ts';
import { EVENTS, EVENT_TYPES_SINCE, VOCABULARY_VERSION } from '../src/events.ts';
import { validateEvent } from '../src/record.ts';
import { eventHash } from '../src/chain.ts';
import { lintVocabulary } from '../src/payload-lint.ts';
import { foldAll } from '../src/folds/index.ts';
import { canonicalize } from '../src/canonical.ts';
import { CONTENT_1, ITEM, story, TUPLE } from './fixtures.ts';

/**
 * T4 P3.1 (the wire for the context note and the draft's source marks) and the two counts
 * the ruling event gains. Each guard has a case that fails when the guard is removed.
 */

const span = (n: number) => ({ text: 'x'.repeat(n), start: 0, end: n });

function ruling(over: Record<string, unknown> = {}) {
  return {
    itemId: ITEM, contentHash: CONTENT_1, decisionType: 'linkedin.dm.archive', answer: 'settle',
    wouldBe: 'archive', basis: { kind: 'quote', span: span(20) }, reason: 'they asked for a time',
    confidence: 0.9, tuple: TUPLE, edgeChecks: [], ...over,
  };
}

const DRAFT = 'Thursday at 3pm works. The price is $400.';
const none = (start: number, end: number) => ({ start, end, source: { kind: 'none' } });
const quoted = (start: number, end: number, text = 'does Thursday at 3 work?') => ({ start, end, source: { kind: 'span', text } });
const NOTE = { stands: 'Dana asked for a call this week.', wants: 'A time on Thursday.' };

/** The draft check code a ruling is refused with, and where; null when it parses. */
function refusal(over: Record<string, unknown>) {
  const p = Ruling.safeParse(ruling(over));
  if (p.success) return null;
  // A shape or cap failure (the schema's own) is reported first; else the draft check code.
  const shape = p.error.issues.find((i) => draftCheckCodeOf([i]) === null);
  if (shape) return `schema at ${shape.path.join('.')}`;
  const c = draftCheckCodeOf(p.error.issues)!;
  return `${c.code} at ${c.path.join('.')}`;
}

describe('the wire stays backward compatible', () => {
  it('a ruling without the new fields parses exactly as before, and comes back without them', () => {
    const p = Ruling.parse(ruling({ draft: DRAFT }));
    expect(p).toEqual(ruling({ draft: DRAFT }));
    expect(Object.keys(Ruling.parse(ruling()))).not.toContain('contextNote');
    expect(Object.keys(Ruling.parse(ruling()))).not.toContain('draftMarks');
  });

  it('a ruling with all three parses, and a post of them does', () => {
    const full = ruling({ draft: DRAFT, contextNote: NOTE, draftMarks: [quoted(0, 15), none(31, 35)] });
    expect(refusal(full)).toBeNull();
    expect(RulingsPost.safeParse({ rulings: [full, ruling()] }).success).toBe(true);
  });

  it('the new objects are strict: an unknown field is refused', () => {
    expect(refusal({ contextNote: { ...NOTE, thread: 'the whole thread' } })).toBe('schema at contextNote');
    expect(refusal({ draft: DRAFT, draftMarks: [{ ...none(0, 5), claim: 'x' }] })).toBe('schema at draftMarks.0');
    expect(refusal({ draft: DRAFT, draftMarks: [{ start: 0, end: 5, source: { kind: 'none', text: 'x' } }] })).toBe('schema at draftMarks.0.source');
    expect(refusal({ draft: DRAFT, draftMarks: [{ start: 0, end: 5, source: { kind: 'rule', rule: 'a@1' } }] })).toBe('schema at draftMarks.0.source.kind');
  });
});

describe('the context note', () => {
  it(`the two parts together may be ${CAPS.contextNote} characters, and not one more`, () => {
    expect(CAPS.contextNote).toBe(600);
    expect(refusal({ contextNote: { stands: 's'.repeat(400), wants: 'w'.repeat(200) } })).toBeNull();
    expect(refusal({ contextNote: { stands: 's'.repeat(599), wants: 'w' } })).toBeNull();
    expect(refusal({ contextNote: { stands: 's'.repeat(400), wants: 'w'.repeat(201) } })).toBe('CONTEXT_NOTE_TOO_LONG at contextNote.wants');
    // Each part alone under the cap is not enough: the cap is on the sum.
    expect(refusal({ contextNote: { stands: 's'.repeat(600), wants: 'w'.repeat(600) } })).toBe('CONTEXT_NOTE_TOO_LONG at contextNote.wants');
    expect(refusal({ contextNote: { stands: 's'.repeat(601), wants: 'w' } })).toBe('schema at contextNote.stands');
  });

  it('each part is there and not empty', () => {
    expect(refusal({ contextNote: { stands: '', wants: 'w' } })).toBe('schema at contextNote.stands');
    expect(refusal({ contextNote: { stands: 's', wants: '   ' } })).toBe('schema at contextNote.wants');
    expect(refusal({ contextNote: { stands: 's' } })).toBe('schema at contextNote.wants');
    expect(refusal({ contextNote: 'Dana asked for a call' })).toBe('schema at contextNote');
  });

  it.each([
    ['a newline', 'line one\nline two'],
    ['a NUL', 'a\u0000b'],
    ['a right-to-left override', 'safe ‮txet neddih'],
    ['a bidi isolate', 'a⁦b⁩'],
    ['a zero-width space', 'pay​pal'],
    ['a line separator', 'a b'],
  ])('a part holding %s is refused, in either part', (_, text) => {
    expect(DISPLAY_TEXT_FORBIDDEN.test(text)).toBe(true);
    expect(refusal({ contextNote: { stands: text, wants: 'w' } })).toBe('CONTEXT_NOTE_FORBIDDEN_CHARACTER at contextNote.stands');
    expect(refusal({ contextNote: { stands: 's', wants: text } })).toBe('CONTEXT_NOTE_FORBIDDEN_CHARACTER at contextNote.wants');
    expect(checkContextNote({ stands: 's', wants: text })?.code).toBe('CONTEXT_NOTE_FORBIDDEN_CHARACTER');
  });

  it('cleanContextNote makes any model text a note the schema accepts: forbidden characters become spaces, white space is collapsed', () => {
    const c = cleanContextNote({ stands: '  Dana‮ asked\n\nfor a​ call\t ', wants: 'A time on Thursday.' })!;
    expect(c).toEqual({ stands: 'Dana asked for a call', wants: 'A time on Thursday.' });
    expect(ContextNote.parse(c)).toEqual(c);
    expect(checkContextNote(c)).toBeNull();
  });

  it('cleanContextNote cuts the two to the cap together, on code-point boundaries, keeping room for both', () => {
    const long = cleanContextNote({ stands: 's'.repeat(2000), wants: 'w'.repeat(2000) })!;
    expect([long.stands.length, long.wants.length]).toEqual([300, 300]);
    // A short `stands` leaves its room to `wants`, and the other way round.
    expect(cleanContextNote({ stands: 'short', wants: 'w'.repeat(2000) })!.wants.length).toBe(595);
    expect(cleanContextNote({ stands: 's'.repeat(2000), wants: 'short' })!.stands.length).toBe(595);
    // An emoji (two code units) is kept whole or dropped whole.
    const emoji = cleanContextNote({ stands: `${'s'.repeat(299)}😀😀`, wants: 'w'.repeat(300) })!;
    expect(emoji.stands).toBe('s'.repeat(299));
    for (const n of [long, emoji]) expect(refusal({ contextNote: n })).toBeNull();
  });

  it('cleanContextNote gives no note when either part has nothing left', () => {
    expect(cleanContextNote(undefined)).toBeUndefined();
    expect(cleanContextNote({ stands: ' \n​ ', wants: 'w' })).toBeUndefined();
    expect(cleanContextNote({ stands: 's', wants: '' })).toBeUndefined();
  });
});

describe('the draft\'s source marks', () => {
  it('marks in range, in order and apart pass; a mark may begin where the one before it ends', () => {
    expect(refusal({ draft: DRAFT, draftMarks: [] })).toBeNull();
    expect(refusal({ draft: DRAFT, draftMarks: [quoted(0, 15), none(15, 21), none(31, DRAFT.length)] })).toBeNull();
    expect(checkDraftMarks(DRAFT, [quoted(0, 15), none(15, 21)])).toBeNull();
  });

  it('marks without a draft are refused', () => {
    expect(refusal({ draftMarks: [] })).toBe('MARKS_WITHOUT_DRAFT at draftMarks');
    expect(refusal({ draftMarks: [none(0, 5)] })).toBe('MARKS_WITHOUT_DRAFT at draftMarks');
    // A draft of the wrong type is a shape failure; the marks check is not run against it.
    expect(refusal({ draft: 5, draftMarks: [none(0, 1)] })).toBe('schema at draft');
  });

  it('a mark past the draft\'s end, empty, or backwards is refused', () => {
    expect(refusal({ draft: DRAFT, draftMarks: [none(0, DRAFT.length)] })).toBeNull();
    expect(refusal({ draft: DRAFT, draftMarks: [none(0, DRAFT.length + 1)] })).toBe('MARK_OUT_OF_RANGE at draftMarks.0');
    expect(refusal({ draft: DRAFT, draftMarks: [none(0, 5), none(40, 400)] })).toBe('MARK_OUT_OF_RANGE at draftMarks.1');
    expect(refusal({ draft: DRAFT, draftMarks: [none(5, 5)] })).toBe('MARK_OUT_OF_RANGE at draftMarks.0');
    expect(refusal({ draft: DRAFT, draftMarks: [none(9, 5)] })).toBe('MARK_OUT_OF_RANGE at draftMarks.0');
    expect(refusal({ draft: '', draftMarks: [none(0, 1)] })).toBe('MARK_OUT_OF_RANGE at draftMarks.0');
    // The shape holds the rest: offsets are whole numbers, not negative.
    expect(refusal({ draft: DRAFT, draftMarks: [none(-1, 5)] })).toBe('schema at draftMarks.0.start');
    expect(refusal({ draft: DRAFT, draftMarks: [none(0.5, 5)] })).toBe('schema at draftMarks.0.start');
    expect(checkDraftMarks(DRAFT, [{ start: 0.5, end: 5 }])?.code).toBe('MARK_OUT_OF_RANGE');
  });

  it('overlapping marks are refused', () => {
    expect(refusal({ draft: DRAFT, draftMarks: [none(0, 10), none(9, 15)] })).toBe('MARK_OVERLAP at draftMarks.1');
    expect(refusal({ draft: DRAFT, draftMarks: [none(0, 10), none(0, 10)] })).toBe('MARK_OVERLAP at draftMarks.1');
    expect(refusal({ draft: DRAFT, draftMarks: [none(0, 20), none(5, 8)] })).toBe('MARK_OVERLAP at draftMarks.1');
  });

  it('marks out of order are refused, even when they do not overlap', () => {
    expect(refusal({ draft: DRAFT, draftMarks: [none(20, 25), none(0, 5)] })).toBe('MARKS_NOT_SORTED at draftMarks.1');
  });

  it('a mark that splits a character outside the BMP is refused', () => {
    const d = 'ok 😀 see you'; // the emoji is code units 3 and 4
    expect(refusal({ draft: d, draftMarks: [none(3, 5)] })).toBeNull();
    expect(refusal({ draft: d, draftMarks: [none(0, 4)] })).toBe('MARK_SPLITS_CHARACTER at draftMarks.0');
    expect(refusal({ draft: d, draftMarks: [none(4, 8)] })).toBe('MARK_SPLITS_CHARACTER at draftMarks.0');
  });

  it(`at most ${CAPS.draftMarks} marks`, () => {
    expect(CAPS.draftMarks).toBe(40);
    const d = 'ab'.repeat(CAPS.draftMarks + 1);
    const marks = (n: number) => Array.from({ length: n }, (_, i) => none(2 * i, 2 * i + 1));
    expect(refusal({ draft: d, draftMarks: marks(CAPS.draftMarks) })).toBeNull();
    expect(refusal({ draft: d, draftMarks: marks(CAPS.draftMarks + 1) })).toBe('schema at draftMarks');
  });

  it(`a mark's quoted source is a span: 1 to ${CAPS.span} characters`, () => {
    expect(refusal({ draft: DRAFT, draftMarks: [quoted(0, 5, 'q'.repeat(CAPS.span))] })).toBeNull();
    expect(refusal({ draft: DRAFT, draftMarks: [quoted(0, 5, 'q'.repeat(CAPS.span + 1))] })).toBe('schema at draftMarks.0.source.text');
    expect(refusal({ draft: DRAFT, draftMarks: [quoted(0, 5, '')] })).toBe('schema at draftMarks.0.source.text');
    expect(DraftMark.safeParse({ start: 0, end: 5, source: { kind: 'span' } }).success).toBe(false);
  });

  it('a mark with no source may say why (`why`: offer, founder 12/14); optional, a fixed word only, never on a span', () => {
    const p = DraftMark.safeParse({ start: 0, end: 5, source: { kind: 'none', why: 'offer' } });
    expect(p.success && p.data.source).toEqual({ kind: 'none', why: 'offer' });
    expect(refusal({ draft: DRAFT, draftMarks: [{ start: 0, end: 5, source: { kind: 'none', why: 'offer' } }] })).toBeNull();
    for (const bad of [{ why: 'free text' }, { why: '' }, { why: null }, { why: 1 }]) expect(DraftMark.safeParse({ start: 0, end: 5, source: { kind: 'none', ...bad } }).success, JSON.stringify(bad)).toBe(false);
    expect(DraftMark.safeParse({ start: 0, end: 5, source: { kind: 'span', text: 'q', why: 'offer' } }).success).toBe(false);
    // Absent, a mark is exactly what it was: it parses to the same object (stored and hashed as before).
    const plain = DraftMark.safeParse({ start: 0, end: 5, source: { kind: 'none' } });
    expect(plain.success && plain.data.source).toEqual({ kind: 'none' });
  });

  it('a span source may say whose words it quotes (`by`: self or other); optional, and absent it changes nothing (M4)', () => {
    const src = { kind: 'span', text: 'does Thursday at 3 work?' };
    for (const by of ['self', 'other']) {
      const p = DraftMark.safeParse({ start: 0, end: 5, source: { ...src, by } });
      expect(p.success && p.data.source).toEqual({ ...src, by });
      expect(refusal({ draft: DRAFT, draftMarks: [{ start: 0, end: 5, source: { ...src, by } }] })).toBeNull();
    }
    // Any other value, and any other key, is still refused: the object is strict.
    for (const bad of [{ by: 'model' }, { by: '' }, { by: null }, { by: 1 }, { from: 'self' }]) expect(DraftMark.safeParse({ start: 0, end: 5, source: { ...src, ...bad } }).success, JSON.stringify(bad)).toBe(false);
    // `none` takes no `by`.
    expect(DraftMark.safeParse({ start: 0, end: 5, source: { kind: 'none', by: 'self' } }).success).toBe(false);
    // An old payload (no `by`) parses to exactly itself: no key is added, so what is stored and hashed is byte-identical.
    const old = { start: 0, end: 5, source: src };
    expect(JSON.stringify(DraftMark.parse(old))).toBe(JSON.stringify(old));
    const whole = ruling({ draft: DRAFT, draftMarks: [old] });
    expect(JSON.stringify(Ruling.parse(whole))).toBe(JSON.stringify(whole));
  });

  it('unsourcedClaims returns the marked text of the claims with no source, in order (A3: the draft is kept)', () => {
    const marks = [quoted(0, 15), none(31, 35), none(36, 40)].map((m) => DraftMark.parse(m));
    expect(unsourcedClaims(DRAFT, marks)).toEqual(['is $', '400.'].map((_, i) => DRAFT.slice(marks[i + 1]!.start, marks[i + 1]!.end)));
    expect(unsourcedClaims(DRAFT, marks)).toEqual([DRAFT.slice(31, 35), DRAFT.slice(36, 40)]);
    expect(unsourcedClaims(DRAFT, [marks[0]!])).toEqual([]);
    expect(unsourcedClaims(DRAFT, [])).toEqual([]);
  });
});

describe('no draft without a ruling', () => {
  it('a `null` answer carrying a draft, a note or marks is refused, each by name', () => {
    const base = { answer: 'null', basis: null };
    expect(refusal(base)).toBeNull();
    expect(refusal({ ...base, draft: DRAFT })).toBe('DRAFT_WITHOUT_RULING at draft');
    expect(refusal({ ...base, contextNote: NOTE })).toBe('DRAFT_WITHOUT_RULING at contextNote');
    expect(refusal({ ...base, draft: DRAFT, draftMarks: [] })).toBe('DRAFT_WITHOUT_RULING at draft');
    const p = Ruling.safeParse(ruling({ ...base, draft: DRAFT, contextNote: NOTE, draftMarks: [] }));
    expect(p.success ? [] : p.error.issues.map((i) => `${i.message} ${i.path.join('.')}`)).toEqual([
      'DRAFT_WITHOUT_RULING draft', 'DRAFT_WITHOUT_RULING contextNote', 'DRAFT_WITHOUT_RULING draftMarks',
    ]);
    // Every other answer may carry them.
    for (const answer of ['settle', 'needs-you', 'your-call']) expect(refusal({ answer, draft: DRAFT, contextNote: NOTE, draftMarks: [] })).toBeNull();
  });

  it('a refusal\'s message is its code, never content; a schema failure has no draft check code', () => {
    const secret = 'SECRET-NOTE-TEXT‮';
    const p = Ruling.safeParse(ruling({ contextNote: { stands: secret, wants: 'w' } }));
    expect(p.success).toBe(false);
    if (!p.success) {
      expect(p.error.issues.map((i) => i.message)).toEqual(['CONTEXT_NOTE_FORBIDDEN_CHARACTER']);
      expect(JSON.stringify(p.error.issues)).not.toContain('SECRET-NOTE-TEXT');
    }
    const q = Ruling.safeParse(ruling({ reason: 'r'.repeat(CAPS.reason + 1) }));
    expect(q.success ? 'parsed' : draftCheckCodeOf(q.error.issues)).toBeNull();
    // A custom issue whose message is not one of the codes is not mistaken for one.
    expect(draftCheckCodeOf([{ code: 'custom', message: 'span end must be after start', path: [] }])).toBeNull();
    expect(draftCheckCodeOf([{ code: 'too_big', message: 'MARK_OVERLAP', path: [] }])).toBeNull();
    expect(new Set(DRAFT_CHECK_CODES).size).toBe(DRAFT_CHECK_CODES.length);
  });
});

describe('the ruling event: hasContextNote and unsourcedMarks', () => {
  const rec = () => story().find((r) => r.type === 'ruling.recorded')!;
  const withPayload = (over: Record<string, unknown>) => ({ ...rec(), payload: { ...rec().payload, ...over } });

  it('the vocabulary gained no name in T4 (version 2 is one later name), the payload lints clean, and the draft events stay reserved', () => {
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect(EVENT_TYPES_SINCE).toEqual({ 2: ['epoch.abandoned'], 3: ['adapt.started', 'adapt.stopped'], 4: ['receipt.issued', 'log.restored'], 5: ['skips.reported'], 6: ['killswitch.on', 'killswitch.off'], 7: ['draft.redraft_requested', 'draft.redrafted', 'draft.edited'], 8: ['card.closed'], 9: ['key.shredded'] });
    expect(lintVocabulary()).toEqual([]);
    for (const t of ['draft.replaced'] as const) {
      expect(EVENTS[t].payload, t).toBeNull();
    }
  });

  it('an event written before T4 (neither field) validates and comes back byte for byte: its hash cannot move', () => {
    const before = rec();
    expect(Object.keys(before.payload)).not.toContain('hasContextNote');
    const after = validateEvent(before);
    expect(canonicalize(after.payload)).toBe(canonicalize(before.payload));
    expect(eventHash('0'.repeat(64) as never, after)).toBe(eventHash('0'.repeat(64) as never, before));
    // The checked-in chain vectors (made before T4) hold this very payload.
    const vectors = JSON.parse(readFileSync(new URL('./vectors/chain-v1.json', import.meta.url), 'utf8')) as { events: Array<{ type: string; payload: Record<string, unknown> }> };
    const v = vectors.events.find((e) => e.type === 'ruling.recorded')!;
    expect(canonicalize(v.payload)).toBe(canonicalize(before.payload));
  });

  it('accepts the new fields, and only in their one form', () => {
    expect(() => validateEvent(withPayload({ hasDraft: true, hasContextNote: true, unsourcedMarks: 2 }))).not.toThrow();
    expect(() => validateEvent(withPayload({ hasDraft: true, unsourcedMarks: 0 }))).not.toThrow();
    expect(() => validateEvent(withPayload({ hasDraft: true, unsourcedMarks: CAPS.draftMarks }))).not.toThrow();
    const bad = (over: Record<string, unknown>) => expect(() => validateEvent(withPayload(over)), JSON.stringify(over)).toThrow(expect.objectContaining({ code: 'BAD_PAYLOAD' }));
    bad({ hasContextNote: false }); // "no note" has one spelling: the field left out
    bad({ hasContextNote: 'yes' });
    bad({ unsourcedMarks: -1 });
    bad({ unsourcedMarks: 1.5 });
    bad({ unsourcedMarks: CAPS.draftMarks + 1 });
    bad({ unsourcedMarks: '2' });
    bad({ contextNote: 'Dana asked for a call' }); // content never rides in a payload
    bad({ draftMarks: [] });
  });

  it('the folds do not read the new fields: a story folds to the same state with or without them', () => {
    const plain = story().map((r, i) => ({ ...validateEvent(r), seq: i + 1, prev_hash: '0'.repeat(64), hash: '0'.repeat(64) }));
    const marked = plain.map((e) => (e.type === 'ruling.recorded' ? { ...e, payload: { ...e.payload, hasDraft: true, hasContextNote: true, unsourcedMarks: 1 } } : e));
    expect(canonicalize(foldAll(marked as never))).toBe(canonicalize(foldAll(plain as never)));
  });
});
