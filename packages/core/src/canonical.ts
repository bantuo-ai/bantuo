/**
 * Canonical JSON (RFC 8785, the JSON Canonicalization Scheme) for values made of
 * objects, arrays, strings, finite numbers, booleans and null.
 *
 * - Object keys are sorted by their UTF-16 code units, as RFC 8785 section 3.2.3 says.
 * - Numbers use the ECMAScript number-to-string rules (what JSON.stringify does for a
 *   finite number), which is the RFC's serialization. -0 becomes 0.
 * - Strings use JSON.stringify's escaping, which matches RFC 8785 for well-formed text.
 *   A lone surrogate is refused rather than escaped: it has no canonical form.
 * - undefined, functions, symbols, bigints, NaN and Infinity are refused, never dropped,
 *   so a value cannot hash the same as a different value.
 */

export class CanonicalJsonError extends Error {
  readonly path: string;
  constructor(message: string, path: string) {
    super(`${message} at ${path || '<root>'}`);
    this.name = 'CanonicalJsonError';
    this.path = path;
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serialize(value: unknown, path: string, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError('non-finite number', path);
      return JSON.stringify(value);
    case 'string':
      if (LONE_SURROGATE.test(value)) throw new CanonicalJsonError('lone surrogate in string', path);
      return JSON.stringify(value);
    case 'object': {
      if (seen.has(value)) throw new CanonicalJsonError('cycle', path);
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return `[${value.map((v, i) => serialize(v, `${path}[${i}]`, seen)).join(',')}]`;
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          throw new CanonicalJsonError('not a plain object', path);
        }
        const keys = Object.keys(value).sort(compareUtf16);
        const parts: string[] = [];
        for (const key of keys) {
          if (LONE_SURROGATE.test(key)) throw new CanonicalJsonError('lone surrogate in key', path);
          const v = (value as Record<string, unknown>)[key];
          parts.push(`${JSON.stringify(key)}:${serialize(v, `${path}.${key}`, seen)}`);
        }
        return `{${parts.join(',')}}`;
      } finally {
        seen.delete(value);
      }
    }
    default:
      throw new CanonicalJsonError(`unsupported ${typeof value}`, path);
  }
}

/** Compare two strings by UTF-16 code units (not by code point, not by locale). */
function compareUtf16(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** The canonical JSON text of a value. Throws CanonicalJsonError on anything it cannot represent. */
export function canonicalize(value: unknown): string {
  return serialize(value, '', new Set());
}

/** The canonical JSON of a value as UTF-8 bytes, the form that is hashed. */
export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}
