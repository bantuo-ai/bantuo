import { describe, expect, it } from 'vitest';
import { canonicalize, CanonicalJsonError } from '../src/canonical.ts';

describe('canonical JSON (RFC 8785)', () => {
  it('sorts keys by UTF-16 code units (the RFC 8785 3.2.3 example)', () => {
    const input = {
      '€': 'Euro Sign',
      '\r': 'Carriage Return',
      'דּ': 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '😀': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      'ö': 'Latin Small Letter O With Diaeresis',
    };
    // Compared as text: JSON.parse would move the integer-like key "1" to the front.
    const order = ['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'] as const;
    const expected = `{${order.map((k) => `${JSON.stringify(k)}:${JSON.stringify(input[k])}`).join(',')}}`;
    expect(canonicalize(input)).toBe(expected);
  });

  it('serializes numbers the ECMAScript way', () => {
    expect(canonicalize([1e30, 4.5, 2e-3, 0.000001, 1e-7, -0, 0, 333333333.3333333, 1e21])).toBe(
      '[1e+30,4.5,0.002,0.000001,1e-7,0,0,333333333.3333333,1e+21]',
    );
  });

  it('nests and leaves array order alone', () => {
    expect(canonicalize({ b: [3, 1, { z: 1, a: null }], a: true })).toBe('{"a":true,"b":[3,1,{"a":null,"z":1}]}');
  });

  it('escapes strings minimally and keeps non-ASCII as UTF-8 text', () => {
    expect(canonicalize('é "q" \\ \n \u0007 😀')).toBe('"é \\"q\\" \\\\ \\n \\u0007 😀"');
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
    ['undefined', undefined],
    ['bigint', 10n],
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['lone high surrogate', '\ud83d'],
    ['lone low surrogate', 'a\ude00'],
    ['class instance', new Date(0)],
    ['undefined inside an object', { a: undefined }],
  ])('refuses %s instead of dropping it', (_name, value) => {
    expect(() => canonicalize(value)).toThrow(CanonicalJsonError);
  });

  it('refuses a cycle', () => {
    const a: Record<string, unknown> = {};
    a['self'] = a;
    expect(() => canonicalize(a)).toThrow(/cycle/);
  });

  it('allows the same object twice when it is not a cycle', () => {
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });
});
