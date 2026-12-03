/**
 * Cut a string to at most `maxUnits` UTF-16 code units (the unit JavaScript strings, the
 * schemas' caps and the span offsets count) on a code-point boundary: a character outside
 * the Basic Multilingual Plane (most emoji) is kept whole or dropped whole, never split
 * into a lone surrogate. Nothing is trimmed or normalized. Shared by the edge's excerpt
 * (T3 P4.1) and the plane's pages (a list entry's short excerpt).
 */
export function cutCodePoints(s: string, maxUnits: number): string {
  let out = '';
  // `for…of` walks code points: a surrogate pair comes as one two-unit string.
  for (const ch of s) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}
