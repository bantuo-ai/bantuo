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

const SCRIPT_OF: ReadonlyArray<[string, RegExp]> = [
  ['Latin', /\p{Script=Latin}/u], ['Cyrillic', /\p{Script=Cyrillic}/u], ['Greek', /\p{Script=Greek}/u],
];

/**
 * Whether one word mixes the Latin, Cyrillic and Greek alphabets (T4 P4 review, L1 and L4):
 * `p\u0430ypal` reads as "paypal" and is not. These three share most of their look-alike
 * letters, so a word that mixes any two of them is the simple, common case of a spoofed
 * word. A deliberately simple check: it knows nothing of other look-alikes (a Latin `l`
 * for a digit `1`, Armenian or Cherokee letters) and it is not a confusables table. Shared
 * by the manifest's mark labels (refused) and the card's own scan (said in words).
 */
export function mixedScriptWord(word: string): boolean {
  let seen: string | null = null;
  for (const ch of word) {
    const script = SCRIPT_OF.find(([, re]) => re.test(ch))?.[0];
    if (script === undefined) continue;
    if (seen !== null && seen !== script) return true;
    seen = script;
  }
  return false;
}
