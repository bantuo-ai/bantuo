/**
 * Whether a token, or a quoted stretch, stands WHOLE in a text (T4 second look, 12/4: D1f and
 * D2f). One rule, used by the edge's fact check (`findToken`, and a declared source) and by
 * the plane's card (`standsWhole`), so the two cannot drift.
 *
 * It decides the only standing on a card that is not a warning ("matches your own earlier
 * message"), so it is strict: when in doubt the answer is no. A no costs one warning.
 *
 * Both texts are given as they read (the caller takes out invisible characters and
 * normalises compatibility forms and white space first). Pure: no I/O.
 */

const WORD = /^[\p{L}\p{N}\p{M}]$/u;
const ALNUM = /^[\p{L}\p{N}]$/u;
const NUMERAL = /^\p{Nd}$/u;
const CURRENCY = /^\p{Sc}$/u;
/**
 * What joins two numbers into one longer number, a time or a date. A single space, a no-break
 * space, a narrow no-break space or an apostrophe between two digits is a join too (review of
 * F1, finding 3): `1 500 USD` and `1'500 CHF` are one amount, and `+1 415 555 0100` one number.
 */
const NUMBER_JOIN = /^[.,:/٫٬\-\u2013\u2014\u2212\u00B7_ \u00A0\u202F\u2009'’]$/;
/**
 * Characters that are INSIDE a quoted stretch's token: a quote whose end touches one, with a
 * letter or digit beyond it, was cut out of a longer word, number or address. The apostrophes
 * are here so that `t worry` is not a quote of `don't worry`.
 */
const INSIDE = /^[.\-_@/+:?#=&%~。'’]$/;
/** What may stand between white space and the START of an address: opening brackets and quote marks. */
const OPENER = /^[([{<'"«“‘‹¿¡]$/;
/** What may stand between the END of an address and white space: closing brackets, quote marks and the sentence's own punctuation. */
const CLOSER = /^[)\]}>'"»”’›.,;:!?…。、，！？；：]$/;
const SPACE = /^\s$/u;
/**
 * What follows a number and makes it another amount, time or date (second review of F1,
 * finding 4): a word of magnitude after a space or a hyphen (`$500 million`, `$500-million`,
 * `500 Millionen`, `5 MM`, `3 grand`), `am` or `pm` (`10:30 pm`), a percent sign right
 * after it (`50%`), or a comma and a year (`March 12, 2027`).
 */
const AFTER_NUMBER = new RegExp(
  `^(?:[ \u00A0\u202F\u2009\\-\u2013\u2014\u2212](?:millions?|millionen|milliarden?|billions?|trillions?|thousands?|hundreds?|lakhs?|crores?|grand|k|m|mm|bn|mn|mil|mio|mrd|tsd|a\\.?m\\.?|p\\.?m\\.?)(?![\\p{L}\\p{N}])|[%٪‰]|,[ \u00A0\u202F\u2009]?\\p{Nd}{4}(?!\\p{Nd}))`, 'iu');
/** A minus sign or a dash right before a number or a currency sign is a part of the amount (`−500 USD`, `-$500`). */
const SIGN = /^[\-\u2010\u2011\u2013\u2014\u2212]$/;
/**
 * What stands before a number and makes it the end of a longer one written in groups: a digit,
 * then a closing bracket or a dash, with or without a space on either side (`555-0100` out of
 * `(415) 555-0100` or `415 - 555-0100`).
 */
const GROUP_BEFORE = /\p{Nd}\s?[)\]\-\u2013\u2014\u2212\u00B7_]\s?$/u;
/** A token longer than this is never matched as whole: no token a draft holds is, and the rules below are not made for one. */
export const TOKEN_MAX = 512;
/** A run of 16 or more letters and digits that has both: an identifier (a wallet address, a key), compared exactly. */
const LONG_ID = /(?=[\p{L}\p{N}]*\p{L})(?=[\p{L}\p{N}]*\p{N})[\p{L}\p{N}]{16,}/u;

const charBefore = (s: string, i: number): string => {
  if (i <= 0) return '';
  const lo = s.charCodeAt(i - 1);
  return i >= 2 && lo >= 0xdc00 && lo <= 0xdfff ? String.fromCodePoint(s.codePointAt(i - 2)!) : s[i - 1]!;
};
const charAt = (s: string, i: number): string => (i < s.length ? String.fromCodePoint(s.codePointAt(i)!) : '');

/**
 * The longest run of characters inside an address that is walked. A longer run is read as
 * joined to a letter beyond it (the answer is then "not whole"): the walk is bounded, so a
 * long run of dots cannot make a check slow, and when in doubt the answer is no.
 */
export const INSIDE_RUN_MAX = 64;
/** The character beyond the run of address-inside characters that ends at `i` (going left), or a letter when the run is too long to walk. */
function beyondLeft(hay: string, i: number): string {
  let b = i;
  while (b > 0 && INSIDE.test(hay[b - 1]!)) { if (i - b >= INSIDE_RUN_MAX) return 'x'; b--; }
  return charBefore(hay, b);
}
/** The same, going right from `i`. */
function beyondRight(hay: string, i: number): string {
  let a = i;
  while (a < hay.length && INSIDE.test(hay[a]!)) { if (a - i >= INSIDE_RUN_MAX) return 'x'; a++; }
  return charAt(hay, a);
}

/**
 * Whether an address token at `[at, end)` is delimited (review of F1, finding 1). An address
 * goes on until white space, whatever the characters: `o'brien@firm.example`,
 * `pay.example/inv;ref=77`, `wiki.example/Foo(bar)` and `my–pay.example` are each one address,
 * and no list of "characters inside an address" is ever complete. So the rule is stated the
 * other way round: between the token and the white space (or the text's end) on each side
 * there may be nothing but what a sentence puts around an address: opening brackets and
 * quote marks before it, closing ones and sentence punctuation after it (`see
 * (pay.example/inv).` holds `pay.example/inv`; so does `"pay.example/inv",`). Anything else
 * there, and the token is a part of a longer address. More than INSIDE_RUN_MAX such
 * characters: not delimited.
 */
function addressDelimited(hay: string, at: number, end: number): boolean {
  let b = at;
  while (b > 0 && !SPACE.test(hay[b - 1]!)) {
    if (at - b >= INSIDE_RUN_MAX || !OPENER.test(hay[b - 1]!)) return false;
    b--;
  }
  let a = end;
  while (a < hay.length && !SPACE.test(hay[a]!)) {
    if (a - end >= INSIDE_RUN_MAX || !CLOSER.test(hay[a]!)) return false;
    a++;
  }
  return true;
}

/** Lower case, one UTF-16 unit at a time, so the copy has the length of the text and an index into one is an index into the other. */
function foldUnits(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const l = s[i]!.toLowerCase();
    out += l.length === 1 ? l : s[i]!;
  }
  return out;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Whether a token is an address by its shape: it holds an `@` (an email address, a handle),
 * starts with a scheme or `www.`, is an IP address, or holds a host name (a letter or digit, a
 * dot, two or more letters). Decided here from the token alone, not from the caller's own
 * kinds: the edge and the plane name their kinds differently.
 */
export function isAddressToken(token: string): boolean {
  return token.includes('@') || SCHEME.test(token) || /^www[.。]/i.test(token)
    || /^\d{1,3}(?:\.\d{1,3}){3}(?![\p{L}\p{N}])/u.test(token) || /[\p{L}\p{N}][.。]\p{L}{2,}/u.test(token);
}

/** Where an address's path, query or fragment starts (after its host), or -1. From there on, upper and lower case differ. */
function pathStart(token: string): number {
  const from = SCHEME.exec(token)?.[0].length ?? 0;
  const at = token.slice(from).search(/[/?#]/);
  return at < 0 ? -1 : from + at;
}

/**
 * Where `token` stands in `hay` as a WHOLE token, or -1. The index is into `hay`.
 *
 * Any token:
 *   - where it starts with a letter or a digit, the character before it is neither; and the
 *     same at its end (`5` is not in `2025` or `5K`; `$500` is not in `$5000`);
 *   - a combining mark right after it makes its last letter another letter: not the token;
 *   - where it starts or ends with a digit it is not a part of a longer number, time or date:
 *     not joined to another digit by `.`, `,`, `:`, `/`, `-`, one space (plain, no-break or
 *     narrow) or an apostrophe (`30` is not in `10:30`; `500 USD` is not in `1 500 USD` or
 *     `1'500 USD`; `555 0100` is not in `415 555 0100`); and where it ends with a digit, no
 *     word follows that makes it another amount or time (`$500` is not in `$500 million`,
 *     `$500-million` or `500 Millionen`; `10:30` is not in `10:30 pm`), nor a percent sign,
 *     nor a comma and a year (`March 12` is not in `March 12, 2027`); where it starts with a
 *     digit or a currency sign, no minus or dash stands right before it (`$500` is not in
 *     `-$500`), and no group of a longer number (`555-0100` is not in `(415) 555-0100`);
 *   - a token of more than TOKEN_MAX characters is never whole;
 *   - upper and lower case are the same, except in a token that holds 16 or more letters and
 *     digits in one run with both (a wallet address, a key): that token is compared exactly.
 * An address (`isAddressToken`), also:
 *   - it is delimited (`addressDelimited`): between it and the white space on each side there
 *     is nothing but opening brackets and quote marks (before) or closing ones and sentence
 *     punctuation (after). So `pay.example` is not in `my-pay.example`, `my–pay.example` or
 *     `evil,pay.example`; `brien@firm.example` is not in `o'brien@firm.example`; `@bob` is not
 *     in `rob@bob`; `example.com` is not in `example.com/pay` or `https://example.com`;
 *     `pay.example/inv` is not in `pay.example/inv;ref=77`. And `see (example.com).` and
 *     `at pay.example/inv,` hold their address;
 *   - its path, query and fragment are compared exactly: `short.example/3abcde` is not
 *     `short.example/3AbCdE`. Its scheme and host are not case-sensitive.
 */
export function findWholeToken(hay: string, token: string): number {
  if (token === '' || token.length > TOKEN_MAX) return -1;
  const h = foldUnits(hay);
  const t = foldUnits(token);
  const address = isAddressToken(token);
  // A long identifier is compared exactly, all of it (finding 9); an address from its path on.
  const exactFrom = LONG_ID.test(token) ? 0 : address ? pathStart(token) : -1;
  const first = charAt(token, 0);
  const last = charBefore(token, token.length);
  for (let at = h.indexOf(t); at >= 0; at = h.indexOf(t, at + 1)) {
    const end = at + token.length;
    if (exactFrom >= 0 && hay.slice(at + exactFrom, end) !== token.slice(exactFrom)) continue;
    const before = charBefore(hay, at);
    const after = charAt(hay, end);
    if (address && !addressDelimited(hay, at, end)) continue;
    const edgeL = !ALNUM.test(first) || !ALNUM.test(before);
    const edgeR = (!ALNUM.test(last) || !ALNUM.test(after)) && !/^\p{M}$/u.test(after);
    const partL = NUMERAL.test(first) && ((NUMBER_JOIN.test(before) && NUMERAL.test(charBefore(hay, at - before.length))) || GROUP_BEFORE.test(hay.slice(Math.max(0, at - 4), at)));
    const partR = NUMERAL.test(last) && ((NUMBER_JOIN.test(after) && NUMERAL.test(charAt(hay, end + after.length))) || AFTER_NUMBER.test(hay.slice(end, end + 16)));
    // A sign right before the number, or before its currency sign, is a part of the amount.
    const signed = (NUMERAL.test(first) || CURRENCY.test(first)) && SIGN.test(before);
    if (edgeL && edgeR && !partL && !partR && !signed) return at;
  }
  return -1;
}

/** Whether `token` stands in `hay` as a whole token (`findWholeToken`). */
export const standsWholeToken = (hay: string, token: string): boolean => findWholeToken(hay, token) >= 0;

const TOKEN_EDGE = (ch: string) => WORD.test(ch) || INSIDE.test(ch) || CURRENCY.test(ch);

/**
 * Whether `quote` stands in `hay` word for word, starting and ending on a token boundary:
 * a quote that starts or ends in the middle of a word, a number or an address is not a quote
 * of the text (`500 USD` is not quoted from `1500 USD`; `write to alice@firm.example` is not quoted
 * from `write to alice@firm.example.test`). Case and every character must match.
 *
 * An end of the quote is inside a token when the quote's own character there is a letter, a
 * digit, a currency sign or one of the characters inside an address, and the text goes on
 * with a letter, a digit, a combining mark, a currency sign or `%`, or with characters
 * inside an address and then a letter or digit.
 */
export function standsAsQuote(hay: string, quote: string): boolean {
  if (quote === '') return false;
  const first = charAt(quote, 0);
  const last = charBefore(quote, quote.length);
  for (let at = hay.indexOf(quote); at >= 0; at = hay.indexOf(quote, at + 1)) {
    const end = at + quote.length;
    let cutL = false;
    if (TOKEN_EDGE(first)) {
      const before = charBefore(hay, at);
      cutL = WORD.test(before) || CURRENCY.test(before) || WORD.test(beyondLeft(hay, at));
    }
    let cutR = false;
    if (TOKEN_EDGE(last)) {
      const after = charAt(hay, end);
      cutR = WORD.test(after) || CURRENCY.test(after) || after === '%' || WORD.test(beyondRight(hay, end));
    }
    if (!cutL && !cutR) return true;
  }
  return false;
}
