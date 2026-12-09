import { describe, expect, it } from 'vitest';
import { CAPS, checkMarkSources, DRAFT_CHECK_CODES, findWholeToken, INSIDE_RUN_MAX, isAddressToken, Ruling, TOKEN_MAX, standsAsQuote, standsWholeToken } from '../src/index.ts';
import { CONTENT_1, ITEM, TUPLE } from './fixtures.ts';

function ruling(over: Record<string, unknown> = {}) {
  return {
    itemId: ITEM, contentHash: CONTENT_1, decisionType: 'linkedin.dm.archive', answer: 'settle',
    wouldBe: 'archive', basis: { kind: 'quote', span: { text: 'x'.repeat(20), start: 0, end: 20 } }, reason: 'they asked for a time',
    confidence: 0.9, tuple: TUPLE, edgeChecks: [], ...over,
  };
}

// T4 second look (12/4), batch F1: the one whole-token rule the edge's fact check and the plane's
// card both use (D1f, D2f), and the summed cap on a draft's quoted sources (D8f). Every name,
// address and number here is made up.

describe('D2f: a link, an email address, a handle or a host name is not a part of a longer one', () => {
  it('GUARD: the characters inside an address are not edges', () => {
    const cases: Array<[hay: string, token: string]> = [
      ['pay at my-paypal.example now', 'paypal.example'],
      ['pay at my.paypal.example now', 'paypal.example'],
      ['pay at my_paypal.example now', 'paypal.example'],
      ['write to alice@firm.example.test today', 'alice@firm.example'],
      ['write to big.alice@firm.example today', 'alice@firm.example'],
      ['write to rob+alice@firm.example today', 'alice@firm.example'],
      ['it is example.com/pay', 'example.com'],
      ['it is https://example.com', 'example.com'],
      ['it is example.com?next=a', 'example.com'],
      ['it is example.com#a', 'example.com'],
      ['it is example.com:8080', 'example.com'],
      ['it is go=example.com', 'example.com'],
      ['mail rob@bob today', '@bob'],
      ['ping @bob.smith today', '@bob'],
      ['ping @bob-smith today', '@bob'],
    ];
    for (const [hay, token] of cases) {
      expect(isAddressToken(token), token).toBe(true);
      expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(false);
    }
  });

  it('GUARD: a path is compared exactly; a scheme and a host are not case-sensitive', () => {
    expect(standsWholeToken('see short.example/3AbCdE', 'short.example/3abcde')).toBe(false);
    expect(standsWholeToken('see short.example/3abcde', 'short.example/3abcde')).toBe(true);
    expect(standsWholeToken('see SHORT.Example/3abcde', 'short.example/3abcde')).toBe(true);
    expect(standsWholeToken('see https://example.com/Pay?To=A', 'https://example.com/pay?to=a')).toBe(false);
    expect(standsWholeToken('see HTTPS://Example.com/pay?to=a', 'https://example.com/pay?to=a')).toBe(true);
    expect(standsWholeToken('see example.com/a#Top', 'example.com/a#top')).toBe(false);
  });

  it('an address that stands whole is found, whatever sentence punctuation follows it', () => {
    const cases: Array<[string, string]> = [
      ['see example.com.', 'example.com'], ['see example.com, then', 'example.com'], ['is it example.com?', 'example.com'],
      ['(example.com)', 'example.com'], ['See EXAMPLE.COM today', 'example.com'], ['write to <alice@firm.example>', 'alice@firm.example'],
      ['write to alice@firm.example.', 'alice@firm.example'], ['ping @bob.', '@bob'], ['- example.com/pay', 'example.com/pay'],
    ];
    for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(true);
  });

  it('a token that is not an address keeps the rule it had', () => {
    expect(isAddressToken('$500')).toBe(false);
    expect(isAddressToken('30.5')).toBe(false);
    expect(isAddressToken('Thursday')).toBe(false);
    expect(findWholeToken('We meet on THURSDAY at noon', 'Thursday')).toBe(11);
    expect(findWholeToken('about 5k seats', '5K')).toBe(6);
    expect(standsWholeToken('pay $5000', '$500')).toBe(false);
    expect(standsWholeToken('pay $500.', '$500')).toBe(true);
    expect(standsWholeToken('at 10:30', '30')).toBe(false);
    expect(standsWholeToken('1,300 left', '300')).toBe(false);
    expect(standsWholeToken('in 2025', '5')).toBe(false);
    expect(standsWholeToken('at 10:30 in room 30', '30')).toBe(true);
    expect(standsWholeToken('next-Thursday works', 'Thursday')).toBe(true);
    expect(standsWholeToken('anything', '')).toBe(false);
    // An IP address is an address: its path is exact and it is not a part of a longer host.
    expect(isAddressToken('192.0.2.7/pay')).toBe(true);
    expect(standsWholeToken('go to 192.0.2.7/Pay', '192.0.2.7/pay')).toBe(false);
  });

  it('GUARD: a combining mark right after the token makes it another token', () => {
    expect(standsWholeToken('see example.coḿ now', 'example.com')).toBe(false);
    expect(standsWholeToken('on Thursdaý then', 'Thursday')).toBe(false);
  });
});

describe('the walk over the characters inside an address is bounded', () => {
  it('GUARD: a run longer than INSIDE_RUN_MAX is not walked; the answer is then "not whole", and a long run of dots costs nothing', () => {
    const run = (n: number) => '.'.repeat(n);
    // An address: at most INSIDE_RUN_MAX closing characters after it, or opening ones before it.
    expect(standsWholeToken(`see example.com${run(INSIDE_RUN_MAX)}`, 'example.com')).toBe(true);
    expect(standsWholeToken(`see example.com${run(INSIDE_RUN_MAX + 1)}`, 'example.com')).toBe(false);
    expect(standsWholeToken(`see ${'('.repeat(INSIDE_RUN_MAX)}example.com`, 'example.com')).toBe(true);
    expect(standsWholeToken(`see ${'('.repeat(INSIDE_RUN_MAX + 1)}example.com`, 'example.com')).toBe(false);
    // A quote: the same bound on the walk over the characters inside a token.
    expect(standsAsQuote(`see ${run(INSIDE_RUN_MAX)}example.com for it`, 'example.com for it')).toBe(true);
    expect(standsAsQuote(`see ${run(INSIDE_RUN_MAX + 1)}example.com for it`, 'example.com for it')).toBe(false);
    expect(standsAsQuote(`see example.com for it${run(INSIDE_RUN_MAX + 1)}`, 'see example.com for it')).toBe(false);
    // 200,000 dots and a quote of twelve: every place is tried, none is walked further than the bound.
    const t0 = performance.now();
    expect(standsAsQuote(run(200_000), run(12))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

// The review of F1 (PR #11519), findings 1, 3 and 9.
describe('review 1: an address goes on until white space, whatever the characters', () => {
  it('GUARD: a token that is a part of a longer address is not whole, whatever joins the two', () => {
    const cases: Array<[hay: string, token: string]> = [
      ["Write to o'brien@firm.example for it", 'brien@firm.example'],
      ['Write to o’brien@firm.example for it', 'brien@firm.example'],
      ['Write to a!b@firm.example for it', 'b@firm.example'],
      ['Write to a*b@firm.example for it', 'b@firm.example'],
      ['Write to a$b@firm.example for it', 'b@firm.example'],
      ['It is pay.example/inv;ref=77 now', 'pay.example/inv'],
      ['It is evil,pay.example/x now', 'pay.example/x'],
      ['It is wiki.example/Foo(bar) now', 'wiki.example/Foo'],
      ['It is docs.example/a,b now', 'docs.example/a'],
      ['It is docs.example/a!b now', 'docs.example/a'],
      ['It is docs.example/a*b now', 'docs.example/a'],
      ['It is docs.example/a$b now', 'docs.example/a'],
      ["It is docs.example/a'b now", 'docs.example/a'],
      ['It is my–pay.example now', 'pay.example'], // en dash
      ['It is my—pay.example now', 'pay.example'], // em dash
      ['It is my‐pay.example now', 'pay.example'], // hyphen U+2010
      ['It is my‑pay.example now', 'pay.example'], // non-breaking hyphen
      ['It is my−pay.example now', 'pay.example'], // minus sign
      ['It is (my)pay.example now', 'pay.example'],
      ['It is pay.example/inv.html now', 'pay.example/inv'],
    ];
    for (const [hay, token] of cases) {
      expect(isAddressToken(token), token).toBe(true);
      expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(false);
    }
  });

  it('the other direction: the exact address is whole with the sentence\'s own punctuation, brackets and quote marks around it', () => {
    const cases: Array<[hay: string, token: string]> = [
      ['The page is at pay.example/inv.', 'pay.example/inv'],
      ['The page is at pay.example/inv, then', 'pay.example/inv'],
      ['The page is at pay.example/inv; then', 'pay.example/inv'],
      ['Is it at pay.example/inv?', 'pay.example/inv'],
      ['Yes (pay.example/inv).', 'pay.example/inv'],
      ['Yes "pay.example/inv", then', 'pay.example/inv'],
      ["Yes 'pay.example/inv' then", 'pay.example/inv'],
      ['Yes [pay.example/inv]: then', 'pay.example/inv'],
      ["Write to o'brien@firm.example.", "o'brien@firm.example"],
      ['pay.example/inv', 'pay.example/inv'],
    ];
    for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(true);
  });
});

describe('review 3: a number is not a part of a longer number written with spaces or apostrophes', () => {
  const NBSP = '\u00A0';
  const NNBSP = '\u202F';

  it('GUARD: a space, a no-break space, a narrow no-break space or an apostrophe between two digits joins them, at both edges', () => {
    const cases: Array<[hay: string, token: string]> = [
      ['I can do 1 500 USD', '500 USD'], [`I can do 1${NBSP}500 USD`, '500 USD'], [`I can do 1${NNBSP}500 USD`, '500 USD'],
      ["I can do 1'500 CHF", '500 CHF'], ['I can do 1’500 CHF', '500 CHF'],
      ['call +1 415 555 0100 today', '555 0100'], ['call +1 415 555 0100 today', '415 555'],
      ['use GB29 6016 1331 9268 19 please', 'GB29 6016 1331 9268'],
      ['about 1 500 of them', '1'], ["about 1'500 of them", '1'],
    ];
    for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(false);
  });

  it('GUARD: a number is not whole when a word follows that makes it another amount or time', () => {
    const cases: Array<[hay: string, token: string]> = [
      ['the fund is $500 million now', '$500'], ['about 3 billion of them', '3'], ['it is 20 thousand', '20'], ['about 5 k of them', '5'],
      ['about 5 m of them', '5'], ['about 5 bn of them', '5'], ['it is 12 lakh', '12'], ['it is 3 crore', '3'],
      ['we meet at 10:30 pm then', '10:30'], ['we meet at 10:30 PM.', '10:30'], ['we meet at 9 a.m. then', '9'], [`we meet at 10:30${NBSP}pm`, '10:30'],
    ];
    for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(false);
  });

  it('the whole number, with its own groups and its word, is whole; a word that only starts like one is not one', () => {
    const cases: Array<[hay: string, token: string]> = [
      ['I can do 1 500 USD then', '1 500 USD'], ["I can do 1'500 CHF then", "1'500 CHF"], ['call +1 415 555 0100 today', '+1 415 555 0100'],
      ['the fund is $500 million now', '$500 million'], ['we meet at 10:30 pm then', '10:30 pm'], ['we meet at 10:30 then', '10:30'],
      ['I have 5 minutes', '5'], ['about 5 kilos', '5'], ['room 30 is free', '30'], ['pay $500 by Friday', '$500'],
    ];
    for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(true);
  });
});

describe('review 9: a long identifier is compared exactly', () => {
  it('GUARD: 16 or more letters and digits in one run, with both: upper and lower case differ', () => {
    const id = 'Qm7Xk2Lp9Zr4Tn8Vb3Wd';
    expect(standsWholeToken(`send it to ${id} today`, id)).toBe(true);
    expect(standsWholeToken(`send it to ${id.toLowerCase()} today`, id)).toBe(false);
    expect(standsWholeToken(`send it to ${id} today`, id.toUpperCase())).toBe(false);
    // Shorter, or letters only: case-blind as every other token.
    expect(standsWholeToken('code Ab3Cd5Ef7 today', 'ab3cd5ef7')).toBe(true);
    expect(standsWholeToken('on THURSDAYAFTERNOONSHARP then', 'thursdayafternoonsharp')).toBe(true);
  });
});

describe('D1f: a quote starts and ends on a token boundary', () => {
  it('GUARD: a quote cut out of the middle of a number, a word or an address is not a quote', () => {
    const cases: Array<[hay: string, quote: string]> = [
      ['The fee is 1500 USD by Friday.', '500 USD by Friday'],
      ['Write to alice@firm.example.test for the form.', 'Write to alice@firm.example'],
      ['It costs US$500 a month.', '500 a month'],
      ['It costs $500 a month.', '500 a month'],
      ['We meet at 10:30 on site.', 'We meet at 10'],
      ['We keep 10% of it.', 'We keep 10'],
      ['We keep 105 of it.', 'We keep 10'],
      ['The agreement is signed.', 'agreement is sign'],
      ['The disagreement is noted.', 'agreement is noted'],
      ['See my-paypal.example for it.', 'paypal.example for it'],
    ];
    for (const [hay, quote] of cases) {
      expect(hay.includes(quote), quote).toBe(true);
      expect(standsAsQuote(hay, quote), `${quote} in ${hay}`).toBe(false);
    }
  });

  it('a quote of whole words is one, with or without the sentence\'s punctuation', () => {
    expect(standsAsQuote('The fee is 1500 USD by Friday.', '1500 USD by Friday')).toBe(true);
    expect(standsAsQuote('The fee is 1500 USD by Friday.', '1500 USD by Friday.')).toBe(true);
    expect(standsAsQuote('The evening one. I can send it.', 'The evening one')).toBe(true);
    expect(standsAsQuote('Write to alice@firm.example. Thanks', 'Write to alice@firm.example')).toBe(true);
    expect(standsAsQuote('(the second half) is open', 'the second half')).toBe(true);
    expect(standsAsQuote('at 10:30 we met; we meet at 10 again', 'we meet at 10')).toBe(true); // a later place stands
    expect(standsAsQuote('anything', '')).toBe(false);
    expect(standsAsQuote('The fee is set', 'the fee')).toBe(false); // case is part of a quote
  });

  it('GUARD: an apostrophe is inside a word: the end of a contraction is not a quote of it', () => {
    expect(standsAsQuote("Please don't worry about it", 't worry about it')).toBe(false);
    expect(standsAsQuote('Please don’t worry about it', 't worry about it')).toBe(false);
    expect(standsAsQuote("It is the client's page for now", 'It is the client')).toBe(false);
    expect(standsAsQuote("She said 'do not worry about it' twice", 'do not worry about it')).toBe(true);
  });
});

describe('D8f: the quoted sources of one draft\'s marks have a summed cap, in core', () => {
  const DRAFT = 'x'.repeat(40);
  const marks = (lengths: number[]) => lengths.map((n, i) => ({ start: i * 2, end: i * 2 + 1, source: { kind: 'span' as const, text: 's'.repeat(n) } }));

  it('GUARD: over CAPS.markSourceChars together is refused, with its own code; exactly the cap is taken', () => {
    expect(CAPS.markSourceChars).toBe(1200);
    expect(DRAFT_CHECK_CODES).toContain('MARK_SOURCES_TOO_LONG');
    const fits = marks([280, 280, 280, 280, 80]);
    const over = marks([280, 280, 280, 280, 81]);
    expect(checkMarkSources(fits)).toBeNull();
    expect(checkMarkSources(over)).toEqual({ code: 'MARK_SOURCES_TOO_LONG', index: 4 });
    expect(Ruling.safeParse(ruling({ draft: DRAFT, draftMarks: fits })).success).toBe(true);
    const p = Ruling.safeParse(ruling({ draft: DRAFT, draftMarks: over }));
    expect(p.success).toBe(false);
    expect(p.error!.issues.map((i) => i.message)).toContain('MARK_SOURCES_TOO_LONG');
  });

  it('marks with no source count for nothing', () => {
    const none = Array.from({ length: 10 }, (_, i) => ({ start: i * 2, end: i * 2 + 1, source: { kind: 'none' as const } }));
    expect(checkMarkSources([...none, ...marks([280, 280, 280, 280]).map((m, i) => ({ ...m, start: 20 + i * 2, end: 21 + i * 2 }))])).toBeNull();
  });
});

// The second review of F1 (PR #11519, round three), findings 4 and 5.
describe('second review 4: what stands around a number', () => {
  const EN = '\u2013';
  const EM = '\u2014';
  const MINUS = '\u2212';
  const none = (cases: Array<[string, string]>) => { for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(false); };

  it('GUARD: a word of magnitude after a hyphen or a dash, in other spellings and languages, and in the plural', () => {
    none([
      ['the fund is $500-million now', '$500'], [`the fund is $500${EN}million now`, '$500'], ['es sind 500 Millionen Euro', '500'], ['es sind 4 Mrd Euro', '4'],
      ['es sind 4 Mio Euro', '4'], ['about 5 MM of it', '5'], ['about 2 mil of it', '2'], ['about 3 grand for it', '3'], ['about 20 thousands of them', '20'],
      ['about 7 millions of them', '7'], ['about 2 lakhs of it', '2'],
    ]);
  });

  it('GUARD: an en dash, an em dash, a minus sign, a middle dot or an underscore between two digits joins them', () => {
    none([[`from 1${EN}500 of them`, '1'], [`from 1${EM}500 of them`, '1'], [`from 1${MINUS}500 of them`, '1'], ['about 1·500 USD of it', '500 USD'], ['about 1_500 USD of it', '500 USD'], ['about 1·500 of it', '1']]);
  });

  it('GUARD: a minus sign or a dash right before a number, or before its currency sign, is a part of the amount', () => {
    none([[`it is ${MINUS}500 USD now`, '500 USD'], ['it is -500 USD now', '500 USD'], ['it is -$500 now', '$500'], [`it is ${EN}$500 now`, '$500'], [`it is ${MINUS}$500 now`, '$500']]);
  });

  it('GUARD: a percent sign right after a number is a part of it', () => {
    none([['about 50% of it', '50'], ['about 50٪ of it', '50'], ['about 5‰ of it', '5']]);
  });

  it('GUARD: a date is not the start of a date with its year', () => {
    none([['on March 12, 2027 then', 'March 12'], ['on March 12,2027 then', 'March 12']]);
  });

  it('GUARD: a number is not the last groups of a longer number written with brackets or spaced dashes', () => {
    none([['call +1 (415) 555-0100 now', '555-0100'], ['call [415] 555-0100 now', '555-0100'], ['call 415 - 555-0100 now', '555-0100'], [`call 415 ${EN} 555-0100 now`, '555-0100']]);
  });

  it('the whole of each, and what only looks like one, is whole', () => {
    const cases: Array<[string, string]> = [
      ['on March 12, then we talk', 'March 12'], ['on March 12, 2027 then', 'March 12, 2027'], ['call 555-0100 now', '555-0100'], ['call +1 (415) 555-0100 now', '+1 (415) 555-0100'],
      ['pay $500 - no more', '$500'], ['about 50 of it', '50'], ['pay 500 USD - yes', '500 USD'], ['Room (B) 30 people', '30'], ['the fund is $500-million now', '$500-million'],
      ['about 50% of it', '50%'], ['it is 5 miles away', '5'], ['pay $500, 20 at a time', '$500'],
    ];
    for (const [hay, token] of cases) expect(standsWholeToken(hay, token), `${token} in ${hay}`).toBe(true);
  });
});

describe('second review 5: a very long token is never whole, and costs nothing', () => {
  it(`GUARD: over ${TOKEN_MAX} characters: not matched, at once`, () => {
    const at = 'a1'.repeat(TOKEN_MAX / 2);
    const over = `${at}a`;
    expect([at.length, over.length]).toEqual([TOKEN_MAX, TOKEN_MAX + 1]);
    expect(standsWholeToken(`send ${at} now`, at)).toBe(true);
    expect(standsWholeToken(`send ${over} now`, over)).toBe(false);
    // 200,000 letters took 27.8 seconds in the rule for long identifiers.
    const long = 'a'.repeat(200_000);
    const t0 = performance.now();
    expect(findWholeToken(`send ${long} now`, long)).toBe(-1);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});
