import { CAPS } from './wire.ts';

/**
 * The span check (design, "Basis validator"), shared by the edge and the verifier.
 *
 * A span is valid only when its text is exactly the body's text between its offsets.
 * Offsets are UTF-16 code units, as JavaScript strings index them (`body.slice(start,
 * end)`), not bytes and not code points: a character outside the Basic Multilingual
 * Plane (most emoji) counts as two. Another implementation must count the same way.
 *
 * Returns null when the span is valid, else the failure code a ruling's `edgeChecks`
 * carries:
 *   - `SPAN_TOO_LONG`: the text is longer than CAPS.span (280) code units;
 *   - `SPAN_NOT_IN_BODY`: anything else: offsets that are not integers, negative or past
 *     the body's end, `end <= start`, a length other than `end - start`, or text that is
 *     not the body's text at those offsets (one character off fails).
 *
 * Pure: no I/O and no normalization (no trimming, no case or Unicode folding).
 */
export type SpanCheckCode = 'SPAN_NOT_IN_BODY' | 'SPAN_TOO_LONG';

export interface SpanLike {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export function checkSpan(body: string, span: SpanLike): SpanCheckCode | null {
  const { text, start, end } = span;
  if (text.length > CAPS.span) return 'SPAN_TOO_LONG';
  if (!Number.isInteger(start) || !Number.isInteger(end)) return 'SPAN_NOT_IN_BODY';
  if (start < 0 || end <= start || end > body.length) return 'SPAN_NOT_IN_BODY';
  if (end - start !== text.length) return 'SPAN_NOT_IN_BODY';
  if (body.slice(start, end) !== text) return 'SPAN_NOT_IN_BODY';
  return null;
}
