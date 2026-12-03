import { describe, expect, it } from 'vitest';
import { ItemDigest } from '@bantuo/core';
import { cutExcerpt, partyDigest } from '../src/excerpt.ts';

describe('the blind excerpt (T3 P4.1): the first 280 characters, cut by code', () => {
  it('cuts at 280 UTF-16 units, keeps a short body whole, and gives none for an empty or blank start', () => {
    expect(cutExcerpt('a'.repeat(1000))).toBe('a'.repeat(280));
    expect(cutExcerpt('Hello  there\n')).toBe('Hello  there\n'); // no trimming or folding inside the cut
    expect(cutExcerpt('')).toBeUndefined();
    expect(cutExcerpt(' \n\t ')).toBeUndefined();
    expect(cutExcerpt('x'.repeat(280))).toBe('x'.repeat(280));
    expect(cutExcerpt('x'.repeat(281))).toBe('x'.repeat(280));
  });

  it('never splits a surrogate pair: an astral character at the cap is dropped whole', () => {
    const ex = cutExcerpt(`${'a'.repeat(279)}😀tail`)!;
    expect(ex).toBe('a'.repeat(279));
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(ex)).toBe(false);
    const e2 = cutExcerpt('😀'.repeat(200))!;
    expect(e2.length).toBe(280);
    expect(Array.from(e2)).toHaveLength(140);
    expect(lone.test(e2)).toBe(false);
    // Odd offset: one BMP character first, then emoji: the last pair does not fit and is dropped whole.
    const e3 = cutExcerpt(`a${'😀'.repeat(200)}`)!;
    expect(e3.length).toBe(279);
    expect(lone.test(e3)).toBe(false);
  });

  it('is always within the schema\'s cap', () => {
    for (const body of [`${'b'.repeat(279)}😀`, '😀'.repeat(500), `a${'😀'.repeat(500)}`, 'é'.repeat(400)]) {
      expect(ItemDigest.shape.excerpt.safeParse(cutExcerpt(body)).success).toBe(true);
    }
  });
});

describe('the party line (T3, 12/3): name, handle, and a profile URL only on a declared host', () => {
  const LI = ['www.linkedin.com'];
  it('sends the name (trimmed, cut on a code point at 200), the handle when it fits, nothing for a blank name', () => {
    expect(partyDigest({ name: '  Avery Example ' }, LI)).toEqual({ name: 'Avery Example' });
    expect(partyDigest({}, LI)).toEqual({});
    expect(partyDigest({ name: '   ' }, LI)).toEqual({});
    const long = partyDigest({ name: `${'n'.repeat(199)}😀` }, LI).name!;
    expect(long).toBe('n'.repeat(199));
    expect(partyDigest({ name: 'x'.repeat(500) }, LI).name).toHaveLength(200);
    expect(partyDigest({ name: 'A', handle: 'avery' }, LI)).toEqual({ name: 'A', handle: 'avery' });
    expect(partyDigest({ handle: 'h'.repeat(129) }, LI)).toEqual({});
    // Bidi overrides, isolates, newlines and zero-width characters never reach the plane (review 12/3).
    expect(partyDigest({ name: 'Avery\u202e\n\u2066Example\u200b' }, LI)).toEqual({ name: 'Avery Example' });
    expect(partyDigest({ name: '\u202e\n' }, LI)).toEqual({});
    for (const p of [{ name: 'A' }, { name: 'x'.repeat(500), handle: 'h' }]) expect(ItemDigest.shape.party.safeParse(partyDigest(p, LI)).success).toBe(true);
  });

  it('keeps a profile URL only when it is https on a declared host; anything else is omitted, never sent', () => {
    const ok = 'https://www.linkedin.com/pub/avery-example/';
    expect(partyDigest({ name: 'A', profileUrl: ok }, LI)).toEqual({ name: 'A', profileUrl: ok });
    for (const bad of [
      'http://www.linkedin.com/pub/a/', 'https://evil.example/pub/a/', 'https://www.linkedin.com.evil.example/pub/a/',
      'https://www.linkedin.com:444/pub/a/', 'https:\\\\evil.example/x',
      'https://www.linkedin.com/pub/a\t/', 'javascript:alert(1)', `https://www.linkedin.com/${'a'.repeat(600)}`,
    ]) expect(partyDigest({ name: 'A', profileUrl: bad }, LI), bad).toEqual({ name: 'A' });
    // Credentials, on a reserved example host.
    expect(partyDigest({ name: 'A', profileUrl: 'https://u:p@www.example.com/x' }, ['www.example.com'])).toEqual({ name: 'A' });
    expect(partyDigest({ name: 'A', profileUrl: 'https://www.example.com/x' }, ['www.example.com'])).toEqual({ name: 'A', profileUrl: 'https://www.example.com/x' });
    expect(partyDigest({ name: 'A', profileUrl: ok }, []), 'a pack with no hosts sends no profile URL').toEqual({ name: 'A' });
  });
});
