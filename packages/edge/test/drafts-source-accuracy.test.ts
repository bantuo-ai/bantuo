import { describe, expect, it } from 'vitest';
import { CAPS, type DraftMark } from '@bantuo/core';
import { cutExcerpt } from '../src/excerpt.ts';
import {
  CLAIM_SOURCE_RATIO, commentDraftInput, corpusOf, draftFromAnswer, factCheck, isDenial, pointedLine, POINT_MIN_SHARED, wordKey, type FactCorpus,
} from '../src/draft.ts';

// Draft source accuracy (12/11). The founder's first real draft replied to a comment on his own post
// and showed "No source" on two phrases that plainly came from the comment. The comment below is
// his own public comment, used with his leave; the commenter is `madeup-commenter`, and no name or
// link is kept. The draft is a stand-in written to hold the three marked phrases as they were.

const COMMENT = 'Same lesson from shipping a support automation: the moment it could issue a refund or close a ticket with no click in between, error rates started compounding. 95% per step across five chained steps is about 77% end to end, and that math is what forces the written rules you describe, not the label on the box.';
const DRAFT = 'Refunds and ticket closes are exactly where it bites. Five chained steps at 95% each is about 77% end to end, and that is the part people skip when they argue about the label on the box.';
const STEPS = 'Five chained steps at 95% each is about 77% end to end';
/** The comment's two sentences: what is sent and shown, whole (PR #12189 review: never a fragment of one). */
const S1 = 'Same lesson from shipping a support automation: the moment it could issue a refund or close a ticket with no click in between, error rates started compounding.';
const S2 = '95% per step across five chained steps is about 77% end to end, and that math is what forces the written rules you describe, not the label on the box.';
const item = { kind: 'comment', body: COMMENT, party: { name: 'madeup-commenter' } };
const prep = () => commentDraftInput(item, null, 6000);

type Claim = { quote: string; source: string | null };
const markOf = (draft: string, marks: readonly DraftMark[], quote: string) => {
  const at = draft.indexOf(quote);
  return marks.find((m) => m.start <= at && at + quote.length <= m.end);
};
const kindOf = (draft: string, claims: Claim[], corpus: FactCorpus, quote: string) => markOf(draft, factCheck(draft, claims, corpus).marks, quote)?.source;

describe('the case of 12/11: a comment on the founder\'s own post', () => {
  it('the fixture is the comment as it was: 310 characters, the last phrase past the 280-character excerpt', () => {
    expect(COMMENT.length).toBe(310);
    expect(COMMENT.indexOf('the label on the box')).toBe(289);
    expect(cutExcerpt(COMMENT)!.includes('the label on the box')).toBe(false);
  });

  it('hypothesis 1, rejected: the drafter is given the whole comment, and the check runs on the whole comment, not the excerpt', () => {
    const { input, corpus } = prep();
    expect(input.body).toBe(COMMENT);
    expect(corpus.messages).toEqual([{ text: COMMENT, by: 'other', shown: true, latest: true }]);
  });

  it('before the fix, the causes: a turning word around the phrase ("not", "no") and a plural ("refunds" for "refund")', () => {
    // Every natural line around "the label on the box" holds "not" (and the whole comment "no" too); the claim does not.
    // The named source rule refuses a turning word that only the source has, so these are `none` on the named path.
    // What the fix adds is the pointed line, so each is `span` now: the whole sentence, which shows the "not".
    for (const source of ['not the label on the box', 'that math is what forces the written rules you describe, not the label on the box.', COMMENT, null]) {
      const s = kindOf(DRAFT, [{ quote: 'the label on the box', source }], prep().corpus, 'the label on the box');
      expect(s, String(source)).toEqual({ kind: 'span', text: S2, by: 'other' });
    }
    // "issue a refund or close a ticket" is a verbatim quote; "refunds", "closes" against "refund", "close" shared one word in three.
    const s = kindOf(DRAFT, [{ quote: 'Refunds and ticket closes', source: 'issue a refund or close a ticket' }], prep().corpus, 'Refunds and ticket closes');
    expect(s).toEqual({ kind: 'span', text: S1, by: 'other' });
  });

  it('all three marks are sourced or pointed: none shows "No source"', () => {
    const claims: Claim[] = [
      { quote: 'Refunds and ticket closes', source: 'issue a refund or close a ticket' },
      { quote: STEPS, source: '95% per step across five chained steps is about 77% end to end' },
      { quote: 'the label on the box', source: 'not the label on the box' },
    ];
    const res = draftFromAnswer({ wants: 'To compare notes on chained-step error rates.', stands: 'They commented on the post; nothing is open.', draft: DRAFT, claims }, prep().corpus);
    expect(res.dropped).toBeNull();
    const marks = res.draftMarks!;
    expect(marks.filter((m) => m.source.kind === 'none')).toEqual([]);
    expect(res.check!.unsourced).toBe(0);
    expect(res.check!.pointedByCode).toBe(2);
    // The token claim keeps its named source, by the token rules, exactly as before.
    // Its quote is sent as the whole sentence it came from (PR #12189).
    expect(markOf(DRAFT, marks, STEPS)!.source).toEqual({ kind: 'span', text: S2, by: 'other' });
    for (const q of ['Refunds and ticket closes', 'the label on the box']) expect(markOf(DRAFT, marks, q)!.source.kind, q).toBe('span');
  });
});

describe('a named source longer than a quote may be is sent as the stretch that holds the claim', () => {
  const LONG = `${'The first part of this message talks about onboarding and a new hire in the warehouse team. '.repeat(3)}After that, the escalation path goes through the regional manager first.`;
  it('GUARD: the quote sent holds the claim\'s words, not the first 280 characters of the source', () => {
    expect(LONG.length).toBeGreaterThan(CAPS.span);
    const draft = 'Good to know the escalation path goes through the regional manager.';
    const claim = 'the escalation path goes through the regional manager';
    const check = factCheck(draft, [{ quote: claim, source: LONG }], corpusOf([], LONG));
    expect(check.pointedByCode).toBe(0);
    const s = markOf(draft, check.marks, claim)?.source;
    expect(s?.kind).toBe('span');
    const text = s!.kind === 'span' ? s!.text : '';
    expect(text.length).toBeLessThanOrEqual(CAPS.span);
    expect(text).toContain('escalation path goes through the regional manager');
  });
});

describe('the pointed line: what it finds, and the guards that keep it to a pointer', () => {
  const corpus = () => prep().corpus;
  const named = (draft: string, quote: string, source: string | null, c: FactCorpus = corpus()) => kindOf(draft, [{ quote, source }], c, quote)?.kind;

  it('light normalisation: plural and verb endings only', () => {
    expect(['refunds', 'refund', 'refunded', 'refunding'].map(wordKey)).toEqual(['refund', 'refund', 'refund', 'refund']);
    expect(['close', 'closes', 'closed', 'closing'].map(wordKey)).toEqual(['clos', 'clos', 'clos', 'clos']);
    expect(['ticket', 'tickets', 'boxes', 'box', 'shipping', 'ship', 'replies', 'replied', 'reply'].map(wordKey))
      .toEqual(['ticket', 'ticket', 'box', 'box', 'ship', 'ship', 'reply', 'reply', 'reply']);
    expect(['status', 'process', 'analysis', '日本'].map(wordKey)).toEqual(['status', 'process', 'analysis', '日本']);
  });

  it('SABOTAGE (token rule): an invented number is `none`, named or not; the line is never a token\'s source', () => {
    const draft = 'Five chained steps at 90% each is about 59% end to end.';
    const q = 'Five chained steps at 90% each is about 59% end to end';
    expect(named(draft, q, '95% per step across five chained steps is about 77% end to end')).toBe('none');
    expect(named(draft, q, null)).toBe('none');
    expect(factCheck(draft, [], corpus()).marks.map((m) => m.source.kind)).toEqual(['none', 'none']);
  });

  it('SABOTAGE (token rule): an invented link is `none`, even in a sentence that shares every other word', () => {
    const draft = 'The written rules you describe are at madeup.example/rules for anyone.';
    const q = 'The written rules you describe are at madeup.example/rules';
    expect(named(draft, q, 'that math is what forces the written rules you describe')).toBe('none');
    expect(named(draft, q, null)).toBe('none');
  });

  it('SABOTAGE (token rule): a claim that holds a date is never pointed', () => {
    const draft = 'The written rules came on Thursday.';
    expect(named(draft, 'The written rules came on Thursday', null)).toBe('none');
  });

  it('SABOTAGE (the person): a claim in the first person keeps the named-source rule only', () => {
    const draft = 'We shipped refunds and ticket closes with no click in between.';
    const q = 'We shipped refunds and ticket closes';
    expect(named(draft, q, null)).toBe('none');
    // Without "We" the same words point to the comment's line: the first-person rule is what stops it.
    expect(pointedLine('shipped refunds and ticket closes', [COMMENT])).toBeDefined();
    expect(pointedLine(q, [COMMENT])).toBeUndefined();
    expect(pointedLine('my team ships refunds and ticket closes', [COMMENT])).toBeUndefined();
  });

  it('SABOTAGE (share what it says): an unrelated claim points to nothing', () => {
    const draft = 'Pricing tiers decide the outcome for most buyers.';
    expect(named(draft, 'Pricing tiers decide the outcome for most buyers', null)).toBe('none');
  });

  it(`SABOTAGE (share what it says): one shared word is not enough; at least ${POINT_MIN_SHARED}`, () => {
    expect(named('The ticket queue is long.', 'The ticket queue', null)).toBe('none');
    expect(pointedLine('the ticket queue', [COMMENT])).toBeUndefined();
  });

  it('SABOTAGE (turning word): one the line has INSIDE the shared stretch refuses it; outside, the line is shown whole', () => {
    const msg = 'Sadly the report will not be ready, and the venue is booked.';
    const c = corpusOf([], msg);
    expect(named('The report will be ready.', 'The report will be ready', null, c)).toBe('none');
    // Outside the stretch: pointed, and the line on the card holds the turning word.
    expect(pointedLine('the label on the box', [COMMENT])).toBe(S2);
  });

  it('SABOTAGE (share what it says): at least half of the claim\'s content words must be in the line', () => {
    // Two shared ("refund", "ticket") of five: not pointed, though two is the floor.
    expect(pointedLine('refunds, tickets, invoices, payroll and audits', [COMMENT])).toBeUndefined();
    expect(pointedLine('refunds and tickets', [COMMENT])).toBeDefined();
  });

  it('SABOTAGE (turning word): one only the claim has refuses the line', () => {
    expect(named('Error rates never compounded.', 'Error rates never compounded', null)).toBe('none');
  });

  it('SABOTAGE (whose words): only the other person\'s SHOWN messages are looked in, never the person\'s own, never an unshown one', () => {
    const draft = 'They argue about the label on the box.';
    const own = corpusOf([COMMENT], null);
    expect(named(draft, 'the label on the box', null, own)).toBe('none');
    const unshown: FactCorpus = { messages: [{ text: COMMENT, by: 'other', shown: false }] };
    expect(named(draft, 'the label on the box', null, unshown)).toBe('none');
  });

  it(`SABOTAGE (how much a line supports): a claim more than ${CLAIM_SOURCE_RATIO} times the line is not pointed`, () => {
    // Only "label" and "box": every word shared, so only the length decides.
    const claim = 'the label on the box, the label on the box, the label on the box';
    expect(claim.length).toBeGreaterThan(CLAIM_SOURCE_RATIO * 'not the label on the box.'.length);
    expect(pointedLine(claim, ['not the label on the box.'])).toBeUndefined();
    expect(pointedLine('the label on the box, the label', ['not the label on the box.'])).toBe('not the label on the box.');
  });
});

describe('PR #12189 review, round 1: a shown line never drops the words that turn it round', () => {
  const NEGATING = /\b(?:not|no|nobody|never|wrong|false|untrue)\b/i;
  const pointedFor = (claim: string, line: string) => kindOf(`${claim}.`, [{ quote: claim, source: null }], corpusOf([], line), claim);

  it('F1 (the ledger reviewer\'s lines): "The refund was approved" is never pointed to an agreeing fragment; the line shown holds the negation', () => {
    for (const line of ['Not true: the refund was approved.', 'The refund was approved, said nobody ever.', 'Wrong - the refund was approved? No.']) {
      const s = pointedFor('The refund was approved', line);
      // Shown whole (a sentence: split only at sentence ends and line breaks), so its negating word is in front of the person.
      if (s?.kind === 'span') expect(s.text, line).toMatch(NEGATING);
    }
    expect(pointedFor('The refund was approved', 'Not true: the refund was approved.')).toEqual({ kind: 'span', text: 'Not true: the refund was approved.', by: 'other' });
    expect(pointedFor('The refund was approved', 'The refund was approved, said nobody ever.')).toEqual({ kind: 'span', text: 'The refund was approved, said nobody ever.', by: 'other' });
    // Round 2 (N1): its "No." is a short sentence right after it: refused, not pointed.
    expect(pointedFor('The refund was approved', 'Wrong - the refund was approved? No.')).toEqual({ kind: 'none' });
  });

  it('SABOTAGE (sentence ends only): "Rules first, tools second." is pointed to whole, never to "tools second."', () => {
    expect(pointedLine('tools come second', ['Rules first, tools second.'])).toBe('Rules first, tools second.');
  });

  it('SABOTAGE (hidden negation): a sentence over 280 characters is shown as a window, and refused when the window drops its "not"', () => {
    const filler = 'and it went through the usual queue of steps with the regional team checking each one along the way '.repeat(3);
    const sentence = `Not at all, ${filler}before the refund was approved for the account in the end.`;
    expect(sentence.length).toBeGreaterThan(CAPS.span);
    expect(pointedLine('the refund was approved for the account', [sentence])).toBeUndefined();
    // Without the "Not" at its far end the same window is pointed to.
    const plain = `Yes indeed, ${filler}before the refund was approved for the account in the end.`;
    const line = pointedLine('the refund was approved for the account', [plain]);
    expect(line).toBeDefined();
    expect(line!.length).toBeLessThanOrEqual(CAPS.span);
    expect(line).toContain('the refund was approved for the account');
  });

  it('SABOTAGE (the new negating words): "false", "wrong" and "untrue" inside the shared stretch refuse the line', () => {
    for (const w of ['false', 'wrong', 'untrue', 'nope', 'nah']) {
      expect(pointedLine('the refund was approved by finance', [`The refund was ${w}, approved by finance.`]), w).toBeUndefined();
    }
    expect(pointedLine('the refund was approved by finance', ['The refund was approved by finance.'])).toBe('The refund was approved by finance.');
    // Outside the stretch it is allowed, and shown (the reviewer's "It is false that the refund was approved.").
    expect(pointedLine('the refund was approved', ['It is false that the refund was approved.'])).toBe('It is false that the refund was approved.');
  });

  it('SABOTAGE (F2, number words in the claim): "two thousand" is not "twenty thousand", "three weeks" not "thirteen weeks"', () => {
    expect(pointedFor('the fee is two thousand dollars', 'Yes, the fee is twenty thousand dollars.')?.kind).toBe('none');
    expect(pointedFor('shipping takes three weeks', 'Right now shipping takes thirteen weeks.')?.kind).toBe('none');
    expect(pointedLine('the fee is twenty thousand dollars', ['Yes, the fee is twenty thousand dollars.'])).toBe('Yes, the fee is twenty thousand dollars.');
    // A number word of the claim that the line does not have at all (three of four words shared otherwise).
    expect(pointedLine('shipping takes three weeks', ['Right now shipping takes weeks.'])).toBeUndefined();
    expect(pointedLine('shipping takes weeks', ['Right now shipping takes weeks.'])).toBe('Right now shipping takes weeks.');
  });

  it('SABOTAGE (F2, number words in the line\'s stretch): one the claim lacks refuses it', () => {
    expect(pointedLine('the fee is a thousand dollars', ['Yes, the fee is twenty thousand dollars.'])).toBeUndefined();
  });

  it('SABOTAGE (named source, whole sentence): «use agents for refunds this year» is sent with the "not" of its sentence', () => {
    const msg = 'We are not going to use agents for refunds this year. The rest is fine.';
    const draft = 'Good to hear you use agents for refunds this year.';
    const claim = 'you use agents for refunds this year';
    const s = kindOf(draft, [{ quote: claim, source: 'use agents for refunds this year' }], corpusOf([], msg), claim);
    expect(s).toEqual({ kind: 'span', text: 'We are not going to use agents for refunds this year.', by: 'other' });
  });

  it('SABOTAGE (named source, hidden negation): a window of a long sentence that would drop its "not" is not sent', () => {
    const filler = 'with the regional team checking each step of the queue along the way as they always do there '.repeat(3);
    const msg = `We are not, ${filler}going to use agents for refunds this year.`;
    expect(msg.length).toBeGreaterThan(CAPS.span);
    const draft = 'Good to hear you use agents for refunds this year.';
    const claim = 'you use agents for refunds this year';
    expect(kindOf(draft, [{ quote: claim, source: 'use agents for refunds this year' }], corpusOf([], msg), claim)).toEqual({ kind: 'none' });
    // The same long sentence without the "not": sent as a window that holds the quote.
    const ok = kindOf(draft, [{ quote: claim, source: 'use agents for refunds this year' }], corpusOf([], msg.replace('We are not,', 'We are,')), claim);
    expect(ok?.kind).toBe('span');
    expect(ok!.kind === 'span' && ok!.text.length <= CAPS.span && ok!.text.includes('use agents for refunds this year')).toBe(true);
  });

  it('a token the mark is widened over is checked against the quote, not against the wider sentence sent', () => {
    // The claim cuts "1500 USD" ("the fee is 15"): the mark is widened over the token, and keeps a source only if the QUOTE has it.
    const own = ['The fee is 1500 USD by Friday as agreed.'];
    const draft = 'As agreed, the fee is 1500 USD by Friday.';
    const held = factCheck(draft, [{ quote: 'the fee is 15', source: 'The fee is 1500 USD by Friday as agreed' }], corpusOf(own, null));
    expect(held.marks[0]!.source.kind).toBe('span');
    expect(draft.slice(held.marks[0]!.start, held.marks[0]!.end)).toBe('the fee is 1500 USD');
    // The quote lacks the token; the sentence sent for it has it. Still `none`.
    const cut = factCheck(draft, [{ quote: 'the fee is 15', source: 'by Friday as agreed' }], corpusOf(own, null));
    expect(draft.slice(cut.marks[0]!.start, cut.marks[0]!.end)).toBe('the fee is 1500 USD');
    expect(cut.marks[0]!.source.kind).toBe('none');
  });
});

describe('PR #12189 review, round 2: a short neighbour that negates, and text the drafter never saw', () => {
  const CLAIM = 'The refund was approved';
  const fallback = (line: string) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: null }], corpusOf([], line), CLAIM);
  const named = (line: string) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: 'The refund was approved' }], corpusOf([], line), CLAIM);
  // Round 4 (the coordinator settled the direction): only the neighbour AFTER the line can deny it. Round 2's two
  // "before" cases ("Not true. The refund was approved.", "Wrong" on the line above) now point: they assert it.
  const NEGATED = ['The refund was approved? No.', 'The refund was approved\nNot true.'];
  const BEFORE = [['Not true. The refund was approved.', 'The refund was approved.'], ['Wrong\nthe refund was approved', 'the refund was approved']] as const;

  it('SABOTAGE (N1, code-found line): a denial in the sentence or line AFTER refuses the pointer', () => {
    for (const line of NEGATED) expect(fallback(line), JSON.stringify(line)).toEqual({ kind: 'none' });
  });

  it('SABOTAGE (N1, drafter-named source): the same neighbours refuse the named source', () => {
    for (const line of NEGATED) expect(named(line), JSON.stringify(line)).toEqual({ kind: 'none' });
  });

  it('round 4: a denial BEFORE the line does not deny it (it answers what came before it); code-found and named point', () => {
    for (const [text, shown] of BEFORE) {
      expect(fallback(text), JSON.stringify(text)).toEqual({ kind: 'span', text: shown, by: 'other' });
      expect(named(text), JSON.stringify(text)).toEqual({ kind: 'span', text: shown, by: 'other' });
    }
  });

  it('N1 refuses only a neighbour that DENIES (round 3: `isDenial`): one that does not, or a longer one, leaves the pointer', () => {
    expect(fallback('Thanks for asking. The refund was approved.')).toEqual({ kind: 'span', text: 'The refund was approved.', by: 'other' });
    expect(named('Good news. The refund was approved.')).toEqual({ kind: 'span', text: 'The refund was approved.', by: 'other' });
    // Stated limit: a neighbour with any word off the denial lists is not read as a denial.
    expect(fallback('The refund was approved. That is what they say, and it is not the whole story.')?.kind).toBe('span');
  });

  it('SABOTAGE (N2): a quote found only in a message the drafter was NOT shown is sent as the quote alone, never widened', () => {
    const unshown = 'The refund was approved because the private case code is ZX-991 and the account is closed.';
    const draft = 'The refund was approved.';
    const corpus: FactCorpus = { messages: [{ text: unshown, by: 'other', shown: false }, { text: 'Thanks for the update.', by: 'other', shown: true, latest: true }] };
    const s = kindOf(draft, [{ quote: CLAIM, source: 'The refund was approved' }], corpus, CLAIM);
    expect(s).toEqual({ kind: 'span', text: 'The refund was approved', by: 'other' });
    // Shown, the same message is widened to its sentence.
    const seen: FactCorpus = { messages: [{ text: unshown, by: 'other', shown: true, latest: true }] };
    expect(kindOf(draft, [{ quote: CLAIM, source: 'The refund was approved' }], seen, CLAIM)).toEqual({ kind: 'span', text: unshown, by: 'other' });
  });

  it('SABOTAGE (N2): when the quote stands in a shown AND an unshown message, the shown one is the one widened', () => {
    const unshown = 'The refund was approved because the private case code is ZX-991.';
    const shown = 'The refund was approved for the order, good to hear.';
    const corpus: FactCorpus = { messages: [{ text: unshown, by: 'other', shown: false }, { text: shown, by: 'other', shown: true, latest: true }] };
    const s = kindOf('The refund was approved.', [{ quote: CLAIM, source: 'The refund was approved' }], corpus, CLAIM);
    expect(s).toEqual({ kind: 'span', text: shown, by: 'other' });
  });
});

describe('PR #12189 review, round 3: one rule for a denial, in a sentence, a line or a message of its own', () => {
  const CLAIM = 'The refund was approved';
  const LINE = 'The refund was approved.';
  const named = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: 'The refund was approved' }], corpus, CLAIM);
  const fallback = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: null }], corpus, CLAIM);
  const one = (text: string): FactCorpus => ({ messages: [{ text, by: 'other', shown: true, latest: true }] });
  const DENIALS = ['No.', 'Not.', '*not', 'Not true.', 'Wrong.', 'No way.', 'Said nobody ever.', 'Nope.', 'Nah.'];
  const FILLERS = ['No worries!', 'Not sure.', 'No rush.', 'No pressure at all.', 'Only curious.', 'Not urgent though.'];

  it('`isDenial`: the denials are denials, the fillers are not', () => {
    for (const d of DENIALS) expect(isDenial(d, CLAIM), d).toBe(true);
    for (const f of [...FILLERS, 'Thanks for asking.', '🙂', '']) expect(isDenial(f, CLAIM), f).toBe(false);
    // A denying word the claim has itself is no denial of it.
    expect(isDenial('Not.', 'The refund was not approved')).toBe(false);
  });

  it('SABOTAGE (denial, in the same message): a denial AFTER refuses, code-found and named alike', () => {
    for (const d of DENIALS) {
      for (const text of [`${LINE} ${d}`, `${LINE}\n${d}`]) {
        expect(fallback(one(text)), `fallback ${JSON.stringify(text)}`).toEqual({ kind: 'none' });
        expect(named(one(text)), `named ${JSON.stringify(text)}`).toEqual({ kind: 'none' });
      }
    }
  });

  it('SABOTAGE (direction, round 4): the same denial BEFORE the line lets it through, code-found and named alike', () => {
    for (const d of DENIALS) {
      // "*not" with no full stop before the line is the SAME sentence ("*not The refund was approved."): shown whole, "not" and all (round 1).
      if (!/[.!?]$/u.test(d)) { expect(fallback(one(`${d} ${LINE}`))).toEqual({ kind: 'span', text: `${d} ${LINE}`, by: 'other' }); continue; }
      for (const text of [`${d} ${LINE}`, `${d}\n${LINE}`]) {
        expect(fallback(one(text)), `fallback ${JSON.stringify(text)}`).toEqual({ kind: 'span', text: LINE, by: 'other' });
        expect(named(one(text)), `named ${JSON.stringify(text)}`).toEqual({ kind: 'span', text: LINE, by: 'other' });
      }
    }
    // The honest reviewer's: a friendly answer, then a question.
    for (const f of ['Not at all!', 'Not really.', 'No way!']) {
      expect(fallback(one(`${f} ${LINE}`)), f).toEqual({ kind: 'span', text: LINE, by: 'other' });
      expect(named(one(`${f} ${LINE}`)), f).toEqual({ kind: 'span', text: LINE, by: 'other' });
    }
  });

  it('SABOTAGE (filler, in the same message): a neighbour that is not a denial lets the pointer through, code-found and named alike', () => {
    for (const f of FILLERS) {
      for (const text of [`${f} ${LINE}`, `${LINE} ${f}`, `${f}\n${LINE}`, `${LINE}\n${f}`]) {
        expect(fallback(one(text)), `fallback ${JSON.stringify(text)}`).toEqual({ kind: 'span', text: LINE, by: 'other' });
        expect(named(one(text)), `named ${JSON.stringify(text)}`).toEqual({ kind: 'span', text: LINE, by: 'other' });
      }
    }
  });

  it('SABOTAGE (denial as its own message): the other person\'s NEXT message denies it; their message BEFORE does not (round 4)', () => {
    for (const d of DENIALS) {
      const after: FactCorpus = { messages: [{ text: LINE, by: 'other', shown: true }, { text: d, by: 'other', shown: true, latest: true }] };
      const before: FactCorpus = { messages: [{ text: d, by: 'other', shown: true }, { text: LINE, by: 'other', shown: true, latest: true }] };
      expect(fallback(after), `fallback ${d} after`).toEqual({ kind: 'none' });
      expect(named(after), `named ${d} after`).toEqual({ kind: 'none' });
      expect(fallback(before), `fallback ${d} before`).toEqual({ kind: 'span', text: LINE, by: 'other' });
      expect(named(before), `named ${d} before`).toEqual({ kind: 'span', text: LINE, by: 'other' });
    }
    // The ledger reviewer's two: "Not." as the next message, and a "*not" correction after a line with no full stop.
    expect(fallback({ messages: [{ text: 'the refund was approved', by: 'other', shown: true }, { text: '*not', by: 'other', shown: true, latest: true }] })).toEqual({ kind: 'none' });
  });

  it('a filler as its own message, or a denial the PERSON wrote in between, leaves the pointer', () => {
    for (const f of FILLERS) {
      const c: FactCorpus = { messages: [{ text: LINE, by: 'other', shown: true }, { text: f, by: 'other', shown: true, latest: true }] };
      expect(fallback(c), f).toEqual({ kind: 'span', text: LINE, by: 'other' });
      expect(named(c), f).toEqual({ kind: 'span', text: LINE, by: 'other' });
    }
    // The person's own "No." answers something else: it is not the other person denying their own line.
    const c: FactCorpus = { messages: [{ text: LINE, by: 'other', shown: true }, { text: 'No.', by: 'self', shown: true }] };
    expect(fallback(c)).toEqual({ kind: 'span', text: LINE, by: 'other' });
    const first: FactCorpus = { messages: [{ text: 'No.', by: 'self', shown: true }, { text: LINE, by: 'other', shown: true, latest: true }] };
    expect(fallback(first)).toEqual({ kind: 'span', text: LINE, by: 'other' });
  });

  it('SABOTAGE (no-word neighbours are passed over): "X. 🙂 No.", an emoji line, and an emoji message do not hide a denial', () => {
    expect(fallback(one(`${LINE}\n🙂\nNo.`))).toEqual({ kind: 'none' });
    expect(named(one(`${LINE}\n🙂\nNo.`))).toEqual({ kind: 'none' });
    const c: FactCorpus = { messages: [{ text: LINE, by: 'other', shown: true }, { text: '🙂', by: 'other', shown: true }, { text: 'Not.', by: 'other', shown: true, latest: true }] };
    expect(fallback(c)).toEqual({ kind: 'none' });
    expect(named(c)).toEqual({ kind: 'none' });
  });

  it('the honest reviewer\'s probe: a question echoed with "No worries!" or "Not urgent though." next to it keeps its source', () => {
    const Q = 'How do you handle hallucinated citations in client deliverables?';
    const claim = 'how you handle hallucinated citations in client deliverables';
    const draft = `Good question on ${claim}.`;
    for (const t of [`No worries! ${Q}`, `${Q} Not urgent though.`, `${Q} No pressure at all.`]) {
      for (const source of [Q, null]) {
        const s = kindOf(draft, [{ quote: claim, source }], one(t), claim);
        expect(s, `${t} / ${String(source)}`).toEqual({ kind: 'span', text: Q, by: 'other' });
      }
    }
    expect(kindOf(draft, [{ quote: claim, source: Q }], one(`${Q} Not true.`), claim)).toEqual({ kind: 'none' });
  });
});

describe('PR #12189 review, round 4: a denial that repeats the claim, and denials in other languages', () => {
  const CLAIM = 'The refund was approved';
  const LINE = 'The refund was approved.';
  const named = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: 'The refund was approved' }], corpus, CLAIM);
  const fallback = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: null }], corpus, CLAIM);
  const one = (text: string): FactCorpus => ({ messages: [{ text, by: 'other', shown: true, latest: true }] });
  const next = (text: string): FactCorpus => ({ messages: [{ text: LINE, by: 'other', shown: true }, { text, by: 'other', shown: true, latest: true }] });
  const both = (c: FactCorpus) => [fallback(c), named(c)];

  it('SABOTAGE (the claim\'s own words): "Not approved." or "*not approved" after the line refuses it', () => {
    for (const d of ['Not approved.', '*not approved', 'No, not approved.', 'Refund not approved.']) {
      expect(isDenial(d, CLAIM), d).toBe(true);
      expect(both(one(`${LINE} ${d}`)), d).toEqual([{ kind: 'none' }, { kind: 'none' }]);
      expect(both(next(d)), d).toEqual([{ kind: 'none' }, { kind: 'none' }]);
    }
    // A denying word the claim lacks is still needed: the claim's words alone deny nothing.
    expect(isDenial('Approved.', CLAIM)).toBe(false);
    expect(isDenial('Not approved.', 'The refund was not approved')).toBe(false);
    // And a word off every list still makes it no denial.
    expect(isDenial('Not approved yet.', CLAIM)).toBe(false);
  });

  const DENIALS = ['Nein.', 'Non.', 'Nee.', 'Nej.', '不', '不是', '没有', '沒有', '不对', '不對', 'いいえ', '違う', 'ちがう', '아니', '아니요', 'lol no', 'nooo', 'Nvm.', 'jk', 'Just kidding.'];
  const NOT_DENIALS = ['nonprofit', 'Casino.', 'Piano.', 'Canon.', 'Non-profit work.', 'Neeraj here.', '不对称的设计很好', '不是我做的', '没有问题', '違うと思う', '아니면 내일', 'lol', 'Just checking in.', 'Kidding aside, it went fine.'];

  it('SABOTAGE (other languages and informal forms): each is a denial AFTER the line, in the message and as its own message', () => {
    for (const d of DENIALS) {
      expect(isDenial(d, CLAIM), d).toBe(true);
      expect(both(one(`${LINE} ${d}`)), `same message ${d}`).toEqual([{ kind: 'none' }, { kind: 'none' }]);
      expect(both(one(`${LINE}\n${d}`)), `next line ${d}`).toEqual([{ kind: 'none' }, { kind: 'none' }]);
      expect(both(next(d)), `next message ${d}`).toEqual([{ kind: 'none' }, { kind: 'none' }]);
    }
    // Full-width sentence ends need no space after them.
    expect(both(one(`${LINE} 不对。`))).toEqual([{ kind: 'none' }, { kind: 'none' }]);
    expect(both(one('The refund was approved。不对。'))).toEqual([{ kind: 'none' }, { kind: 'none' }]);
  });

  it('the same denials BEFORE the line let it through (round 4 direction)', () => {
    for (const d of DENIALS) {
      const c: FactCorpus = { messages: [{ text: d, by: 'other', shown: true }, { text: LINE, by: 'other', shown: true, latest: true }] };
      expect(both(c), d).toEqual([{ kind: 'span', text: LINE, by: 'other' }, { kind: 'span', text: LINE, by: 'other' }]);
    }
  });

  it('SABOTAGE (whole words and whole neighbours only): "non" in "nonprofit", 不 inside longer text, and the like are no denial', () => {
    for (const t of NOT_DENIALS) {
      expect(isDenial(t, CLAIM), t).toBe(false);
      expect(both(next(t)), t).toEqual([{ kind: 'span', text: LINE, by: 'other' }, { kind: 'span', text: LINE, by: 'other' }]);
    }
  });
});

describe('follow-up of PR #12189: Chinese denials with a sentence-final particle, and short ones', () => {
  const CLAIM = 'The refund was approved';
  const LINE = 'The refund was approved.';
  const named = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: 'The refund was approved' }], corpus, CLAIM);
  const fallback = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: null }], corpus, CLAIM);
  const both = (c: FactCorpus) => [fallback(c), named(c)];
  const one = (text: string): FactCorpus => ({ messages: [{ text, by: 'other', shown: true, latest: true }] });
  const next = (text: string): FactCorpus => ({ messages: [{ text: LINE, by: 'other', shown: true }, { text, by: 'other', shown: true, latest: true }] });
  const prev = (text: string): FactCorpus => ({ messages: [{ text, by: 'other', shown: true }, { text: LINE, by: 'other', shown: true, latest: true }] });
  const NONE = [{ kind: 'none' }, { kind: 'none' }];
  const POINTED = [{ kind: 'span', text: LINE, by: 'other' }, { kind: 'span', text: LINE, by: 'other' }];
  // The ledger reviewer's four, the new short forms (simplified and traditional), and particles on each.
  const DENIALS = ['不是啦', '不对啊', '没', '错了', '沒', '錯', '錯了', '不行', '错', '不對呀', '沒有哦', '不是吧', '不行嘛', '错了呢', '不是啦啊'];
  // Answers, not denials: they stay pointed.
  const CONTROLS = ['不客气', '没问题', '不用谢', '没关系', '不错', '没事', '不客氣', '沒問題', '沒關係', '沒事', '不錯呀', '没事啦'];

  it('SABOTAGE (particles and short forms): each refuses the line before it, in the message, on the next line and as its own message', () => {
    for (const d of DENIALS) {
      expect(isDenial(d, CLAIM), d).toBe(true);
      expect(both(one(`${LINE} ${d}`)), `same message ${d}`).toEqual(NONE);
      expect(both(one(`${LINE}\n${d}`)), `next line ${d}`).toEqual(NONE);
      expect(both(one(`${LINE} ${d}。`)), `with 。 ${d}`).toEqual(NONE);
      expect(both(next(d)), `next message ${d}`).toEqual(NONE);
    }
  });

  it('the same denials BEFORE the line let it through (a denial answers what came before it)', () => {
    for (const d of DENIALS) expect(both(prev(d)), d).toEqual(POINTED);
  });

  it('SABOTAGE (controls): 不客气, 没问题, 不用谢, 没关系, 不错, 没事 stay pointed, after the line and as the next message', () => {
    for (const t of CONTROLS) {
      expect(isDenial(t, CLAIM), t).toBe(false);
      expect(both(next(t)), `next message ${t}`).toEqual(POINTED);
      expect(both(one(`${LINE}\n${t}`)), `next line ${t}`).toEqual(POINTED);
    }
    // A particle alone is no denial.
    for (const t of ['啊', '吧', '呢']) expect(isDenial(t, CLAIM), t).toBe(false);
  });
});

describe('follow-up of PR #12189, round 1: zh-TW particles (the founder\'s first locale), and 不不不 / 没了', () => {
  const CLAIM = 'The refund was approved';
  const LINE = 'The refund was approved.';
  const named = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: 'The refund was approved' }], corpus, CLAIM);
  const fallback = (corpus: FactCorpus) => kindOf(`${CLAIM}.`, [{ quote: CLAIM, source: null }], corpus, CLAIM);
  const both = (c: FactCorpus) => [fallback(c), named(c)];
  const one = (text: string): FactCorpus => ({ messages: [{ text, by: 'other', shown: true, latest: true }] });
  const next = (text: string): FactCorpus => ({ messages: [{ text: LINE, by: 'other', shown: true }, { text, by: 'other', shown: true, latest: true }] });
  const prev = (text: string): FactCorpus => ({ messages: [{ text, by: 'other', shown: true }, { text: LINE, by: 'other', shown: true, latest: true }] });
  const NONE = [{ kind: 'none' }, { kind: 'none' }];
  const POINTED = [{ kind: 'span', text: LINE, by: 'other' }, { kind: 'span', text: LINE, by: 'other' }];
  // The ledger reviewer's four, each new particle, the polite "不是的", and the optional 不不不 / 没了.
  const DENIALS = ['不是喔', '沒有喔', '不對喔', '不是耶', '不是囉', '不對欸', '不是的', '沒有的', '错了喔', '不是的喔', '不不不', '不不', '没了', '沒了', '沒了喔'];
  // The coordinator's controls with the new particles, and the honest reviewer's named ones: none is a denial.
  const CONTROLS = ['不是嗎', '不是吗', '没错', '沒錯', '不錯喔', '沒事', '對啊', '好啊', '是的', '不客氣喔', '没错', '不错哦', '没事啦', '不行了我要笑死', '對的', '好的喔', '沒事的'];

  it('SABOTAGE (zh-TW particles): each refuses the line before it, in the message, on the next line and as its own message', () => {
    for (const d of DENIALS) {
      expect(isDenial(d, CLAIM), d).toBe(true);
      expect(both(one(`${LINE} ${d}`)), `same message ${d}`).toEqual(NONE);
      expect(both(one(`${LINE}\n${d}`)), `next line ${d}`).toEqual(NONE);
      expect(both(one(`${LINE} ${d}。`)), `with 。 ${d}`).toEqual(NONE);
      expect(both(next(d)), `next message ${d}`).toEqual(NONE);
    }
  });

  it('the same denials BEFORE the line let it through', () => {
    for (const d of DENIALS) expect(both(prev(d)), d).toEqual(POINTED);
  });

  it('SABOTAGE (嗎/吗 stay out, and the controls stay pointed): 不是嗎, 没错, 不錯喔, 沒事, 對啊, 好啊, 是的, 不客氣喔...', () => {
    for (const t of CONTROLS) {
      expect(isDenial(t, CLAIM), t).toBe(false);
      expect(both(next(t)), `next message ${t}`).toEqual(POINTED);
      expect(both(one(`${LINE}\n${t}`)), `next line ${t}`).toEqual(POINTED);
    }
  });
});
