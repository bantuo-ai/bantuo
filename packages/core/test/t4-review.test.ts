import { describe, expect, it } from 'vitest';
import {
  CAPS, checkContextNote, checkDraft, checkMarkSources, cleanContextNote, cleanDraft, cleanMarkSourceText, ContextNote,
  DISPLAY_TEXT_FORBIDDEN, DRAFT_CHECK_CODES, DRAFT_FORBIDDEN, draftCheckCodeOf, MAX_COMBINING_MARKS, Ruling,
} from '../src/wire.ts';
import { validateEvent } from '../src/record.ts';
import { lintVocabulary } from '../src/payload-lint.ts';
import { foldAll } from '../src/folds/index.ts';
import { CONTENT_1, ITEM, story, t3Story, TUPLE } from './fixtures.ts';

/**
 * The security review of T4 P3a (PR #11373, 12/3): M2 (what a draft and a mark's source may
 * hold), L3 (the note's rule), L4 (the cleaners take anything), L5 (a strict payload failure
 * names its keys), L6 (the event refuses what the wire refuses). Every character here is
 * written as an escape: none is in this file raw.
 */

function ruling(over: Record<string, unknown> = {}) {
  return {
    itemId: ITEM, contentHash: CONTENT_1, decisionType: 'linkedin.dm.archive', answer: 'settle',
    wouldBe: 'archive', basis: { kind: 'quote', span: { text: 'x'.repeat(20), start: 0, end: 20 } }, reason: 'they asked for a time',
    confidence: 0.9, tuple: TUPLE, edgeChecks: [], ...over,
  };
}

/** The first draft check code a ruling is refused with, and where; `schema` for a shape failure; null when it parses. */
function refusal(over: Record<string, unknown>) {
  const p = Ruling.safeParse(ruling(over));
  if (p.success) return null;
  const c = draftCheckCodeOf(p.error.issues);
  return c ? `${c.code} at ${c.path.join('.')}` : 'schema';
}

const cp = (n: number) => String.fromCodePoint(n);
const LONE_HIGH = String.fromCharCode(0xd83d);
const LONE_LOW = String.fromCharCode(0xde00);

describe('M2: what a draft may hold', () => {
  const FORBIDDEN: Array<[string, string]> = [
    ['NUL', '\u0000'], ['a bell', '\u0007'], ['a vertical tab', '\u000b'], ['a form feed', '\u000c'],
    ['a carriage return', '\r'], ['an escape', '\u001b'], ['DEL', '\u007f'], ['a C1 control', '\u0085'], ['the last C1', '\u009f'],
    ['LRE', '\u202a'], ['RLE', '\u202b'], ['PDF', '\u202c'], ['LRO', '\u202d'], ['RLO', '\u202e'],
    ['LRI', '\u2066'], ['RLI', '\u2067'], ['FSI', '\u2068'], ['PDI', '\u2069'],
    ['LRM', '\u200e'], ['RLM', '\u200f'], ['the Arabic letter mark', '\u061c'],
    ['a tag character', cp(0xe0041)], ['the tag block\'s first', cp(0xe0000)], ['the cancel tag', cp(0xe007f)],
    ['a lone high surrogate', LONE_HIGH], ['a lone low surrogate', LONE_LOW],
    ['a byte order mark', '\ufeff'], ['a line separator', '\u2028'], ['a paragraph separator', '\u2029'],
    ['a zero-width space', '\u200b'], ['a word joiner', '\u2060'], ['a soft hyphen', '\u00ad'],
    ['a Hangul filler', '\u3164'], ['a blank Braille pattern', '\u2800'],
  ];

  it.each(FORBIDDEN)('a draft holding %s is refused, by code, at the door\'s schema', (_, ch) => {
    for (const d of [`${ch}Thursday works.`, `Thursday${ch} works.`, `Thursday works.${ch}`]) {
      expect(checkDraft(d)).toEqual({ code: 'DRAFT_FORBIDDEN_CHARACTER' });
      expect(refusal({ draft: d })).toBe('DRAFT_FORBIDDEN_CHARACTER at draft');
    }
  });

  it('a draft keeps its lines, tabs, emoji joined by ZWJ, ZWNJ, variation selectors and non-Latin text', () => {
    const family = `\u{1F468}\u200d\u{1F469}\u200d\u{1F467}`;
    const ok = [
      'Hi Dana,\n\nThursday at 3pm works.\n\tSee you then.',
      `Great ${family} news`, // ZWJ
      '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', // Persian, with ZWNJ
      'I \u2764\ufe0f this', // a variation selector
      `\u845b${cp(0xe0100)}`, // an ideographic variation selector (not the tag block)
      '\u6728\u66dc\u65e5\u306e\u5348\u5f8c3\u6642', 'caf\u00e9, na\u00efve', 'non\u00a0breaking',
      '\u{1F600}',
    ];
    for (const d of ok) {
      expect(checkDraft(d), JSON.stringify(d)).toBeNull();
      expect(refusal({ draft: d }), JSON.stringify(d)).toBeNull();
    }
  });

  it('the refusal carries the code and the path only, never the draft', () => {
    const p = Ruling.safeParse(ruling({ draft: 'SECRET-DRAFT-TEXT\u202e' }));
    expect(p.success).toBe(false);
    if (!p.success) {
      expect(p.error.issues.map((i) => i.message)).toEqual(['DRAFT_FORBIDDEN_CHARACTER']);
      expect(JSON.stringify(p.error.issues)).not.toContain('SECRET-DRAFT-TEXT');
    }
    expect(DRAFT_CHECK_CODES).toContain('DRAFT_FORBIDDEN_CHARACTER');
    expect(DRAFT_CHECK_CODES).toContain('MARK_SOURCE_FORBIDDEN_CHARACTER');
    expect(new Set(DRAFT_CHECK_CODES).size).toBe(DRAFT_CHECK_CODES.length);
  });

  it('cleanDraft: CRLF and CR become LF, separators become LF, the rest is removed, and the result always validates', () => {
    expect(cleanDraft('one\r\ntwo\rthree\u2028four\u2029five')).toBe('one\ntwo\nthree\nfour\nfive');
    expect(cleanDraft('safe \u202etxet\u202c neddih\u200b\u0000')).toBe('safe txet neddih');
    expect(cleanDraft(`a${LONE_HIGH}b${LONE_LOW}c\u{1F600}`)).toBe('abc\u{1F600}');
    // What a draft may hold is kept as it is: nothing is trimmed, ZWJ and tabs stay.
    const kept = ' Hi\n\tthere \u{1F468}\u200d\u{1F469} ';
    expect(cleanDraft(kept)).toBe(kept);
    // Cut on a code-point boundary at the cap.
    const long = cleanDraft(`${'d'.repeat(CAPS.draft - 1)}\u{1F600}\u{1F600}`)!;
    expect(long).toBe('d'.repeat(CAPS.draft - 1));
    for (const [, ch] of FORBIDDEN) {
      const c = cleanDraft(`a${ch}b${ch}`)!;
      expect(checkDraft(c), JSON.stringify(ch)).toBeNull();
      expect(refusal({ draft: c })).toBeNull();
    }
  });

  it('cleanDraft gives no draft for anything that is not text, or when nothing is left (L4)', () => {
    for (const junk of [undefined, null, 7, true, {}, [], ['a draft'], { draft: 'x' }, () => 'x', Symbol('d')]) {
      expect(cleanDraft(junk)).toBeUndefined();
    }
    expect(cleanDraft('')).toBeUndefined();
    expect(cleanDraft('\u200b\u202e\u0000')).toBeUndefined();
  });
});

describe('M2: a mark\'s quoted source is one line of display text', () => {
  const D = 'Thursday at 3pm works.';
  const mark = (text: string) => [{ start: 0, end: 8, source: { kind: 'span', text } }];

  it.each([
    ['a newline', 'line one\nline two'], ['a carriage return', 'a\rb'], ['a tab', 'a\tb'], ['NUL', 'a\u0000b'],
    ['a right-to-left override', 'safe \u202etxet'], ['a bidi isolate', 'a\u2066b\u2069'], ['a zero-width space', 'pay\u200bpal'],
    ['a zero-width joiner', 'a\u200db'], ['a line separator', 'a\u2028b'], ['a lone surrogate', `a${LONE_HIGH}b`],
    ['a private-use character', 'a\ue000b'], ['an unassigned code point', `a${cp(0x378)}b`], ['a Hangul filler', 'a\u3164b'],
    ['a tag character', `a${cp(0xe0041)}b`], ['five combining marks on a base', `a${'\u0301'.repeat(MAX_COMBINING_MARKS + 1)}`],
  ])('a source holding %s is refused', (_, text) => {
    expect(refusal({ draft: D, draftMarks: mark(text) })).toBe('MARK_SOURCE_FORBIDDEN_CHARACTER at draftMarks.0.source.text');
    expect(checkMarkSources(mark(text) as never)).toEqual({ code: 'MARK_SOURCE_FORBIDDEN_CHARACTER', index: 0 });
  });

  it('a plain quoted line passes, in any script; the second mark is named when it is the bad one', () => {
    for (const text of ['does Thursday at 3 work?', '\u6728\u66dc\u65e5\u306f\u3069\u3046\u3067\u3059\u304b', 'I \u2764\ufe0f it', `e${'\u0301'.repeat(MAX_COMBINING_MARKS)}`]) {
      expect(refusal({ draft: D, draftMarks: mark(text) }), text).toBeNull();
    }
    const two = [...mark('fine'), { start: 9, end: 11, source: { kind: 'span', text: 'a\nb' } }];
    expect(refusal({ draft: D, draftMarks: two })).toBe('MARK_SOURCE_FORBIDDEN_CHARACTER at draftMarks.1.source.text');
    expect(refusal({ draft: D, draftMarks: [{ start: 0, end: 8, source: { kind: 'none' } }] })).toBeNull();
  });

  it('cleanMarkSourceText makes a quote one clean line within the span cap, and takes anything', () => {
    expect(cleanMarkSourceText('  does\nThursday\u202e at\u200b 3 work?  ')).toBe('does Thursday at 3 work?');
    const long = cleanMarkSourceText(`${'q'.repeat(CAPS.span - 1)}\u{1F600}`)!;
    expect(long).toBe('q'.repeat(CAPS.span - 1));
    expect(refusal({ draft: D, draftMarks: mark(cleanMarkSourceText(`a\n${'\u0301'.repeat(9)}\ue000b${LONE_HIGH}`)!) })).toBeNull();
    for (const junk of [undefined, null, 7, {}, [], '', ' \n\u200b ']) expect(cleanMarkSourceText(junk)).toBeUndefined();
  });
});

describe('L3: the note\'s character rule', () => {
  const part = (text: string) => refusal({ contextNote: { stands: text, wants: 'w' } });

  it.each([
    ['a lone high surrogate', `a${LONE_HIGH}b`], ['a lone low surrogate', `a${LONE_LOW}b`],
    ['a private-use character', 'a\ue000b'], ['a supplementary private-use character', `a${cp(0xf0000)}b`],
    ['an unassigned code point', `a${cp(0x378)}b`], ['a noncharacter', 'a\uffffb'],
    ['a Hangul filler', 'a\u3164b'], ['a Hangul choseong filler', 'a\u115fb'], ['a Hangul jungseong filler', 'a\u1160b'],
    ['a blank Braille pattern', 'a\u2800b'], ['a halfwidth Hangul filler', 'a\uffa0b'],
    ['a tag character', `a${cp(0xe0041)}b`],
  ])('a part holding %s is refused, in either part', (_, text) => {
    expect(DISPLAY_TEXT_FORBIDDEN.test(text)).toBe(true);
    expect(part(text)).toBe('CONTEXT_NOTE_FORBIDDEN_CHARACTER at contextNote.stands');
    expect(refusal({ contextNote: { stands: 's', wants: text } })).toBe('CONTEXT_NOTE_FORBIDDEN_CHARACTER at contextNote.wants');
  });

  it('white space is canonical: only single spaces between words (what the cleaner would change is refused)', () => {
    expect(part('Dana asked for a call')).toBeNull();
    expect(part('Dana  asked')).toBe('CONTEXT_NOTE_WHITE_SPACE at contextNote.stands');
    expect(part('Dana\u00a0asked')).toBe('CONTEXT_NOTE_WHITE_SPACE at contextNote.stands');
    expect(part('Dana\u3000asked')).toBe('CONTEXT_NOTE_WHITE_SPACE at contextNote.stands');
    expect(part('Dana\u2003asked')).toBe('CONTEXT_NOTE_WHITE_SPACE at contextNote.stands');
    expect(refusal({ contextNote: { stands: 's', wants: 'a   b' } })).toBe('CONTEXT_NOTE_WHITE_SPACE at contextNote.wants');
    // The schema trims the ends (as before); the pure check, used on stored text, refuses them.
    expect(part('  Dana asked ')).toBeNull();
    expect(Ruling.parse(ruling({ contextNote: { stands: '  Dana asked ', wants: 'w' } })).contextNote!.stands).toBe('Dana asked');
    expect(checkContextNote({ stands: ' Dana', wants: 'w' })?.code).toBe('CONTEXT_NOTE_WHITE_SPACE');
    expect(checkContextNote({ stands: 'Dana ', wants: 'w' })?.code).toBe('CONTEXT_NOTE_WHITE_SPACE');
  });

  it(`at most ${MAX_COMBINING_MARKS} combining marks on a base character`, () => {
    expect(MAX_COMBINING_MARKS).toBe(4);
    expect(part(`Z${'\u0301'.repeat(4)}algo`)).toBeNull();
    expect(part(`Z${'\u0301'.repeat(5)}algo`)).toBe('CONTEXT_NOTE_COMBINING_MARKS at contextNote.stands');
    expect(part(`Z${'\u0301\u0489\u20dd\u0903\u0300'}`)).toBe('CONTEXT_NOTE_COMBINING_MARKS at contextNote.stands'); // Mn, Me, Mc mixed
    expect(part('cafe\u0301 na\u0131\u0308ve')).toBeNull();
  });

  it('cleanContextNote: the new characters become spaces, extra marks are dropped, and the result is canonical', () => {
    const c = cleanContextNote({
      stands: `Dana${LONE_HIGH}asked\ue000for\u3164a\u2800call${cp(0x378)}`,
      wants: `Z${'\u0301'.repeat(40)}algo\u00a0\u3000time`,
    })!;
    expect(c).toEqual({ stands: 'Dana asked for a call', wants: `Z${'\u0301'.repeat(4)}algo time` });
    expect(checkContextNote(c)).toBeNull();
  });

  it('fuzz: whatever goes in, what cleanContextNote returns always validates, and cleaning it again changes nothing', () => {
    // A fixed seed: the run is the same every time.
    let seed = 0x2545f491;
    const rnd = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed % n; };
    const ALPHABET = [
      'a', 'Z', ' ', '  ', '\n', '\t', '\r\n', '\u0000', '\u00a0', '\u3000', '\u2028', '\u200b', '\u200d', '\u202e', '\u2066',
      '\u0301', '\u0489', '\u0903', '\ufe0f', '\u3164', '\u115f', '\u2800', '\uffa0', '\ue000', '\uffff', '\ufeff',
      LONE_HIGH, LONE_LOW, cp(0x378), cp(0xe0041), cp(0xf0000), '\u{1F600}', '\u6728', '\u05d0', 'e\u0301',
    ];
    const text = () => Array.from({ length: rnd(900) }, () => ALPHABET[rnd(ALPHABET.length)]!).join('');
    let made = 0;
    for (let i = 0; i < 1500; i++) {
      const raw = { stands: text(), wants: text() };
      const c = cleanContextNote(raw);
      if (c === undefined) continue;
      made++;
      expect(checkContextNote(c), JSON.stringify(raw)).toBeNull();
      expect(ContextNote.parse(c)).toEqual(c);
      expect(refusal({ contextNote: c })).toBeNull();
      expect(cleanContextNote(c)).toEqual(c);
    }
    expect(made).toBeGreaterThan(1000);
    // The same property for the draft cleaner.
    for (let i = 0; i < 1500; i++) {
      const d = cleanDraft(text() + text() + text());
      if (d === undefined) continue;
      expect(checkDraft(d)).toBeNull();
      expect(d.length).toBeLessThanOrEqual(CAPS.draft);
      expect(cleanDraft(d)).toBe(d);
    }
  });
});

describe('L4: cleanContextNote takes anything a model may return', () => {
  it.each([
    ['nothing', undefined], ['null', null], ['a string', 'Dana asked for a call'], ['a number', 7], ['true', true],
    ['an array', ['s', 'w']], ['an empty object', {}], ['a function', () => ({ stands: 's', wants: 'w' })],
    ['a missing part', { stands: 's' }], ['a null part', { stands: 's', wants: null }], ['an undefined part', { stands: undefined, wants: 'w' }],
    ['a number part', { stands: 5, wants: 'w' }], ['an array part', { stands: ['s'], wants: 'w' }],
    ['an object part', { stands: { text: 's' }, wants: 'w' }], ['a boolean part', { stands: 's', wants: false }],
    ['a part with a toString', { stands: { toString: () => 's' }, wants: 'w' }],
  ])('%s: no note, and no throw', (_, junk) => {
    expect(() => cleanContextNote(junk)).not.toThrow();
    expect(cleanContextNote(junk)).toBeUndefined();
  });

  it('extra fields are left behind; two string parts still make a note', () => {
    expect(cleanContextNote({ stands: 's', wants: 'w', thread: 'the whole thread', n: 4 })).toEqual({ stands: 's', wants: 'w' });
    expect(cleanContextNote(Object.assign(Object.create(null) as object, { stands: 's', wants: 'w' }))).toEqual({ stands: 's', wants: 'w' });
  });
});

describe('L5: a strict payload failure names the keys it did not recognise', () => {
  const rec = () => story().find((r) => r.type === 'ruling.recorded')!;
  const refusalOf = (payload: Record<string, unknown>) => {
    try { validateEvent({ ...rec(), payload }); } catch (e) { return (e as Error).message; }
    return null;
  };

  it('the key is named, the value never is', () => {
    const m = refusalOf({ ...rec().payload, hasReplyPlan: 'SECRET-VALUE', sentiment: 3 })!;
    expect(m).toMatch(/^BAD_PAYLOAD: ruling\.recorded: /);
    expect(m).toContain('unrecognised key(s): hasReplyPlan, sentiment');
    expect(m).toContain('newer version');
    expect(m).not.toContain('SECRET-VALUE');
  });

  it('a key that is not a plain identifier is not printed, and a long list is cut', () => {
    const odd = refusalOf({ ...rec().payload, 'a key\nwith "text" in it': 1, ['k'.repeat(65)]: 1 })!;
    expect(odd).toContain('unrecognised key(s): <other>;');
    expect(odd).not.toContain('with');
    expect(odd).not.toContain('kkkk');
    const many = refusalOf({ ...rec().payload, ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`extra${i}`, i])) })!;
    expect(many).toContain('extra7, and 22 more');
    expect(many).not.toContain('extra8');
    expect(many.length).toBeLessThan(400);
  });

  it('any other failure reads as before', () => {
    expect(refusalOf({ ...rec().payload, confidence: 2 })).toBe('BAD_PAYLOAD: ruling.recorded: confidence');
    expect(refusalOf(rec().payload)).toBeNull();
  });

  it('a fold names the event (seq) and the key: this is what the verifier prints', () => {
    const events = story().map((r, i) => ({ ...r, seq: i + 1, prev_hash: '0'.repeat(64), hash: '0'.repeat(64) }));
    const i = events.findIndex((e) => e.type === 'ruling.recorded');
    events[i] = { ...events[i]!, payload: { ...events[i]!.payload, fromTheFuture: true } };
    expect(() => foldAll(events as never)).toThrow(new RegExp(`^seq ${i + 1}: BAD_PAYLOAD: ruling\\.recorded: .*unrecognised key\\(s\\): fromTheFuture`));
  });
});

describe('L6: the ruling event refuses what the wire refuses', () => {
  const rec = () => story().find((r) => r.type === 'ruling.recorded')!;
  const withPayload = (over: Record<string, unknown>) => ({ ...rec(), payload: { ...rec().payload, ...over } });
  const bad = (over: Record<string, unknown>) => expect(() => validateEvent(withPayload(over)), JSON.stringify(over)).toThrow(expect.objectContaining({ code: 'BAD_PAYLOAD' }));
  const ok = (over: Record<string, unknown>) => expect(() => validateEvent(withPayload(over)), JSON.stringify(over)).not.toThrow();

  it('unsourcedMarks needs a draft', () => {
    ok({ hasDraft: true, unsourcedMarks: 0 });
    ok({ hasDraft: true, unsourcedMarks: CAPS.draftMarks });
    bad({ hasDraft: false, unsourcedMarks: 0 });
    bad({ hasDraft: false, unsourcedMarks: 3 });
    bad({ hasDraft: true, unsourcedMarks: CAPS.draftMarks + 1 });
    bad({ hasDraft: true, unsourcedMarks: -1 });
  });

  it('a context note without a draft is allowed (decided: the draft may be dropped while the note is still useful)', () => {
    ok({ hasDraft: false, hasContextNote: true });
    ok({ hasDraft: true, hasContextNote: true, unsourcedMarks: 1 });
  });

  it('a null answer carries no note and no marks', () => {
    bad({ answer: 'null', basisKind: null, hasDraft: false, hasContextNote: true });
    bad({ answer: 'null', basisKind: null, hasDraft: true, unsourcedMarks: 0 });
    ok({ answer: 'null', basisKind: null, hasDraft: false });
  });

  it('every event written before the review still validates, and the vocabulary still lints clean', () => {
    for (const r of [...story(), ...t3Story()]) expect(() => validateEvent(r), r.type).not.toThrow();
    // Before T4 the wire allowed a draft on a null answer: such an event is still read.
    ok({ answer: 'null', basisKind: null, hasDraft: true });
    ok({ hasDraft: true });
    expect(lintVocabulary()).toEqual([]);
  });
});
