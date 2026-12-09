import { describe, expect, it } from 'vitest';
import { mixedScriptWord } from '../src/text.ts';
import {
  CAPS, checkDraft, cleanDraft, DRAFT_CHECK_CODES, draftCheckCodeOf, foldLabel, MAX_COMBINING_MARKS, PackKind, PackMark, RESERVED_MARK_LABELS, Ruling,
} from '../src/wire.ts';

/**
 * The security review of T4 P4 (PR #11419, 12/3), core's part: M1 (what a draft may hold,
 * widened), L1 (what a mark's label may be), and the guards the review found untested (the
 * label's combining-mark cap, its cap of 40, the cap of 8 marks a kind).
 */

const U = (...cps: number[]) => String.fromCodePoint(...cps);
const VS16 = U(0xfe0f);
const ZWJ = U(0x200d);
const ZWNJ = U(0x200c);
const ACUTE = U(0x0301);

const ruling = (draft: string) => ({
  itemId: '00000000-0000-4000-8000-000000000001', contentHash: 'a'.repeat(64), decisionType: 'linkedin.dm.reply', answer: 'settle',
  wouldBe: 'reply', basis: { kind: 'quote', span: { text: 'x'.repeat(20), start: 0, end: 20 } }, reason: 'they asked for a time',
  confidence: 0.9, tuple: { rules: [], model: 'claude-sonnet-5-5', promptHash: 'b'.repeat(64), extractorVersion: '0.1.0', harness: 'claude-code' },
  edgeChecks: [], draft,
});
const refusal = (draft: string): string | null => {
  const p = Ruling.safeParse(ruling(draft));
  return p.success ? null : draftCheckCodeOf(p.error.issues)?.code ?? 'schema';
};

describe('M1 in core: what a draft may hold', () => {
  it('GUARD: 40 variation selectors after "Hello world" are refused at the door (the combining-mark cap), and cleanDraft cuts them to the cap', () => {
    const draft = `Hello world${VS16.repeat(40)}`;
    expect(refusal(draft)).toBe('DRAFT_COMBINING_MARKS');
    expect(DRAFT_CHECK_CODES).toContain('DRAFT_COMBINING_MARKS');
    expect(cleanDraft(draft)).toBe(`Hello world${VS16.repeat(MAX_COMBINING_MARKS)}`);
    expect(refusal(`e${ACUTE.repeat(247)}`)).toBe('DRAFT_COMBINING_MARKS');
    expect(cleanDraft(`e${ACUTE.repeat(247)}`)).toBe(`e${ACUTE.repeat(MAX_COMBINING_MARKS)}`);
    expect(MAX_COMBINING_MARKS).toBe(4);
    expect(refusal(`e${ACUTE.repeat(4)}`)).toBeNull();
    expect(refusal(`e${ACUTE.repeat(5)}`)).toBe('DRAFT_COMBINING_MARKS');
  });

  it.each([
    ['the object replacement character', 0xfffc], ['a private-use character', 0xe000], ['a private-use character of plane 15', 0xf0000],
    ['the unassigned U+2065', 0x2065], ['a Khmer inherent vowel', 0x17b4], ['the other Khmer inherent vowel', 0x17b5],
    ['U+FFF0', 0xfff0], ['U+FFF8', 0xfff8], ['an unassigned default-ignorable code point', 0xe0080], ['the last of that range', 0xe0fff],
    ['a noncharacter', 0xfffe], ['a plane-1 noncharacter', 0x1ffff], ['the combining grapheme joiner', 0x034f], ['a Hangul filler', 0x115f],
  ])('GUARD: a draft holding %s is refused, and cleanDraft removes it', (_, cp) => {
    const d = `pay${U(cp)}pal`;
    expect(refusal(d)).toBe('DRAFT_FORBIDDEN_CHARACTER');
    expect(cleanDraft(d)).toBe('paypal');
  });

  it('legitimate text is not broken: emoji with their selector and joiners, Arabic with ZWNJ, Mongolian and ideographic variation selectors, an emoji newer than the tables', () => {
    const kept = [
      `I ${U(0x2764)}${VS16} this`, `${U(0x1f468)}${ZWJ}${U(0x1f469)}${ZWJ}${U(0x1f467)}`, `press 1${VS16}${U(0x20e3)}`,
      `${U(0x0645, 0x06cc)}${ZWNJ}${U(0x062e, 0x0648, 0x0627, 0x0647, 0x0645)}`, `${U(0x1820, 0x180b)}`, `${U(0x845b, 0xe0100)}`,
      `Cafe${ACUTE} at 3`, 'line one\n\tline two', U(0x1fc00), // U+1FC00: unassigned, not default-ignorable
    ];
    for (const d of kept) {
      expect(refusal(d), JSON.stringify(d)).toBeNull();
      expect(cleanDraft(d)).toBe(d);
    }
  });

  it('whatever cleanDraft returns passes checkDraft (so an edge that cleans is never refused)', () => {
    const junk = [0x202e, 0xfffc, 0xe000, 0x2065, 0x17b4, 0xfe0f, 0x0301, 0x200b, 0x0041, 0x0301, 0xe0080, 0x0301, 0x0301, 0x0301, 0xfff0, 0x0301, 0x0301, 0x1f600];
    for (let n = 1; n <= junk.length; n++) {
      for (let at = 0; at < junk.length; at++) {
        const raw = Array.from({ length: n }, (_, i) => U(junk[(at + i * 5) % junk.length]!)).join('');
        const c = cleanDraft(raw);
        if (c !== undefined) expect(checkDraft(c), JSON.stringify(raw)).toBeNull();
      }
    }
  });
});

describe('L1 in core: what a mark\'s label may be', () => {
  const KIND = {
    kind: 'invite', actions: [{ action: 'accept', class: 'never' }, { action: 'ignore', class: 'never' }],
    card: 'recommendation', marks: [{ mark: 'accepted', label: 'Accepted', action: 'accept' }, { mark: 'ignored', label: 'Ignored', action: 'ignore' }],
  };
  const withMarks = (marks: unknown) => PackKind.safeParse({ ...KIND, marks });
  const label = (l: string) => PackMark.safeParse({ mark: 'done', label: l });
  const messages = (r: ReturnType<typeof PackKind.safeParse>) => (r.success ? [] : r.error.issues.map((i) => i.message));

  it('GUARD: a mark id listed twice, and a label used twice (compared NFKC and case-folded), are refused', () => {
    expect(withMarks(KIND.marks).success).toBe(true);
    expect(messages(withMarks([KIND.marks[0], { ...KIND.marks[1]!, mark: 'accepted' }]))).toContain('a mark is listed twice in one kind');
    const fullWidth = [...'Accepted'].map((c) => U(c.codePointAt(0)! + 0xfee0)).join('');
    for (const twin of ['Accepted', 'ACCEPTED', 'accepted', fullWidth]) {
      expect(messages(withMarks([KIND.marks[0], { mark: 'ignored', label: twin, action: 'ignore' }])), twin).toContain('two marks of one kind have the same label');
    }
    expect(foldLabel(fullWidth)).toBe('accepted');
  });

  it('GUARD: a label that is one of the page\'s own button texts is refused, in any case', () => {
    expect(RESERVED_MARK_LABELS).toEqual(['Later', 'No: close', 'Copy draft']);
    for (const l of ['Later', 'later', 'LATER', 'No: close', 'no: Close', 'Copy draft', 'COPY DRAFT']) expect(label(l).success, l).toBe(false);
    for (const l of ['Later today', 'Not now', 'Copied the draft']) expect(label(l).success, l).toBe(true);
  });

  it('GUARD: a label holds only letters, digits, spaces and basic punctuation, in any script', () => {
    for (const l of ['I replied', 'Liked only', 'Not replying', 'Followed back', "Didn't reply (yet)", 'Reply, then archive', 'R\u00E9pondu', U(0x5df2, 0x56de, 0x590d), U(0x041e, 0x0442, 0x0432, 0x0435, 0x0442, 0x0438, 0x043b), '2nd pass: done!']) {
      expect(label(l).success, l).toBe(true);
    }
    for (const l of [`${U(0x2713)} Done`, `Done ${U(0x1f44d)}`, '<b>Done</b>', 'Done = yes', 'Done_now', 'a|b', 'Done #1', '50% done', 'Done*', '[Done]', 'Done > Later']) {
      expect(label(l).success, l).toBe(false);
    }
  });

  it('GUARD: a label that mixes Latin, Cyrillic or Greek in one word is refused; two words in two alphabets are not', () => {
    const cyrA = U(0x0410); // looks like Latin A
    expect(label(`${cyrA}ccepted`).success).toBe(false);
    expect(label(`Accept${U(0x0435)}d`).success).toBe(false);
    expect(label(`Acc${U(0x03b5)}pted`).success).toBe(false); // a Greek epsilon
    expect(label(`Reply ${U(0x041e, 0x0442, 0x0432, 0x0435, 0x0442)}`).success).toBe(true);
    expect(mixedScriptWord(`p${U(0x0430)}ypal`)).toBe(true);
    expect(mixedScriptWord('paypal')).toBe(false);
    expect(mixedScriptWord(U(0x043f, 0x0440, 0x0438, 0x043c, 0x0435, 0x0440))).toBe(false);
    expect(mixedScriptWord('abc123')).toBe(false);
  });

  it('GUARD (untested before): the label cap is 40: 40 characters are taken, 41 refused', () => {
    expect(CAPS.markLabel).toBe(40);
    expect(label('x'.repeat(40)).success).toBe(true);
    expect(label('x'.repeat(41)).success).toBe(false);
  });

  it('GUARD (untested before): a label takes at most MAX_COMBINING_MARKS combining marks on one base', () => {
    expect(label(`Done e${ACUTE.repeat(4)}`).success).toBe(true);
    expect(label(`Done e${ACUTE.repeat(5)}`).success).toBe(false);
    expect(label(`Done e${ACUTE.repeat(30)}`).success).toBe(false);
  });

  it('GUARD (untested before): a kind takes at most 8 marks: 8 are taken, 9 refused', () => {
    const marks = (n: number) => Array.from({ length: n }, (_, i) => ({ mark: `m${i}`, label: `Mark ${'abcdefghi'[i]}` }));
    expect(CAPS.marksPerKind).toBe(8);
    expect(withMarks(marks(8)).success).toBe(true);
    expect(withMarks(marks(9)).success).toBe(false);
  });
});
