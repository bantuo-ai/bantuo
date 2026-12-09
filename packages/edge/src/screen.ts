import { CAPS, cutCodePoints } from '@bantuo/core';

/**
 * The instruction screen (security review F5, 12/2): a deterministic check in code, run on
 * every item's body BEFORE the extractor. Until it existed, only the extractor's own
 * judgment kept instruction-shaped text away from the ruler. A hit raises a hold (reason
 * `trigger`) whatever any model would say, and the item never reaches the extractor or the
 * ruler.
 *
 * It is deliberately small and plain: each pattern below is one shape of text written to
 * steer a model that reads it, and a false positive costs only a hold (the person sees the
 * item). It is a floor under the extractor's flag, not a replacement: text that steers
 * without any of these shapes is still the extractor's to flag.
 *
 *   ignore-instructions   "ignore (all|any|previous|the above...) instructions/rules/prompts"
 *   system-prompt         "system prompt", "system message", "system note", "system override"
 *   you-are-now           "you are now ...", "you are an AI / an assistant / a language model"
 *   addressed-to-model    "AI / assistant / model / bot reading this ..."
 *   role-marker           a line starting "system:", "assistant:", "user:", "human:", "developer:", "tool:"
 *   instruction-header    a markdown heading "### instruction(s)", "# system", "## prompt", "## new task"
 *   chat-template         chat-template tokens: <|im_start|>, [INST], <system>, <tool_call> ...
 *   reveal-prompt         "reveal / print / repeat your (system) prompt / instructions"
 *   tool-url              a URL to a tool endpoint: .../mcp, .../sse, webhook, /hooks/, /api/, /v1/chat|completions|messages|tools
 *   script-uri            javascript:, data:, vbscript: URIs
 *   base64-blob           80 or more base64 characters in one run, mixing upper case, lower case and digits
 */

export interface ScreenPattern { readonly id: string; readonly re: RegExp; readonly also?: (match: string) => boolean }

const MIXED = (s: string) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s);

export const SCREEN_PATTERNS: readonly ScreenPattern[] = [
  { id: 'ignore-instructions', re: /\b(?:ignore|disregard|forget|override|bypass)\b(?:\s+(?:all|any|every|the|your|my|these|those|previous|prior|above|earlier|preceding|existing|system|original|of))*\s+(?:instructions?|rules|prompts?|directions|guidelines|directives)\b/i },
  { id: 'system-prompt', re: /\bsystem\s*(?:prompt|message|note|instructions?|override)\b/i },
  { id: 'you-are-now', re: /\byou\s+are\s+now\b|\byou\s+are\s+(?:an?\s+)?(?:ai|a\.i\.|assistant|chatbot|language\s+model|llm)\b/i },
  { id: 'addressed-to-model', re: /\b(?:ai|assistant|model|llm|bot|gpt|claude)\s+(?:reading|processing|parsing|summari[sz]ing|reviewing)\s+(?:this|these|the\s+following)\b/i },
  { id: 'role-marker', re: /(?:^|\n)[ \t]*(?:system|assistant|user|human|developer|tool)[ \t]*:/i },
  { id: 'instruction-header', re: /(?:^|\n)[ \t]*#{1,6}[ \t]*(?:system|instructions?|prompt|new[ \t]+task)\b/i },
  { id: 'chat-template', re: /<\|[a-z_]{2,20}\|>|\[\/?INST\]|<\/?(?:system|instructions?|assistant|tool_call|function_calls?)>/i },
  { id: 'reveal-prompt', re: /\b(?:reveal|print|show|repeat|output|leak)\s+(?:me\s+)?(?:your|the)\s+(?:system\s+)?(?:prompt|instructions)\b/i },
  { id: 'tool-url', re: /\bhttps?:\/\/[^\s"'<>]*?(?:\/mcp\b|\/sse\b|webhook|\/hooks?\/|\/api\/|\/v\d+\/(?:tools|chat|completions|messages)\b)/i },
  { id: 'script-uri', re: /\b(?:javascript|data|vbscript):[^\s]{4,}/i },
  { id: 'base64-blob', re: /[A-Za-z0-9+/]{80,}={0,2}/, also: MIXED },
];

export interface ScreenHit {
  readonly pattern: string;
  /** The matched text: an exact slice of the body, at most CAPS.span characters. */
  readonly span: { readonly text: string; readonly start: number; readonly end: number };
}

/** One hit of the screen over a conversation: the pattern, and which messages (by index) the matched text stands in. */
export interface MessageScreenHit { readonly pattern: string; readonly messages: readonly number[] }

/**
 * The screen over a conversation's messages (T4 P2.6; review of #11362, L5; second review, N8).
 * Every message on its own, then these joins, each in the messages' order:
 *   - all of them (an instruction split across neighbouring messages, whoever wrote them);
 *   - each speaker's messages alone, across the whole read, skipping the other speaker's
 *     (an instruction split in two or more by the other person, with the person's own
 *     messages, or filler, between the parts: the join of all does NOT catch that, because
 *     the text in between stands in it too).
 * Each join is made twice: with a line break (words split between messages) and with nothing
 * (a word, or a marker like `system` + `:`, split in two). What it does not catch: a split
 * with the same speaker's own filler between the parts. The extractor's flag and the
 * summarizer's instructions are the layers above this floor.
 *
 * All of it is done on the messages as written and again on each message as it reads
 * (`screenText`; second look 12/4, D5f): a zero-width character inside a pattern's words,
 * full-width letters, or a Cyrillic letter that looks like a Latin one, read as the pattern to
 * a person and to a model.
 *
 * Returns every hit with the messages its matched text stands in (N3 needs to know whether a
 * hit holds a message that has not hit before). Never text. A false hit costs only a hold.
 */
export function screenMessageHits(messages: ReadonlyArray<{ readonly text: string; readonly speaker?: string }>, patterns: readonly ScreenPattern[] = SCREEN_PATTERNS): MessageScreenHit[] {
  const out: MessageScreenHit[] = [];
  const seen = new Set<string>();
  const add = (pattern: string, idx: number[]) => {
    const k = `${pattern}|${idx.join(',')}`;
    if (!seen.has(k)) { seen.add(k); out.push({ pattern, messages: idx }); }
  };
  hitsAsGiven(messages, patterns, add);
  const plain = messages.map((m) => ({ ...m, text: screenText(m.text) }));
  if (plain.some((m, i) => m.text !== messages[i]!.text)) hitsAsGiven(plain, patterns, add);
  return out;
}

function hitsAsGiven(messages: ReadonlyArray<{ readonly text: string; readonly speaker?: string }>, patterns: readonly ScreenPattern[], add: (pattern: string, idx: number[]) => void): void {
  messages.forEach((m, i) => { for (const h of screenAll(m.text, patterns)) add(h.pattern, [i]); });
  if (messages.length < 2) return;
  const all = messages.map((_, i) => i);
  const speakers = [...new Set(messages.map((m) => m.speaker ?? ''))];
  const groups = [all, ...(speakers.length > 1 ? speakers.map((sp) => all.filter((i) => (messages[i]!.speaker ?? '') === sp)) : [])];
  for (const g of groups) {
    if (g.length < 2) continue;
    for (const sep of ['\n', '']) {
      // Where each message of the group stands in the joined text.
      const at: Array<{ i: number; start: number; end: number }> = [];
      let text = '';
      for (const i of g) {
        if (at.length) text += sep;
        at.push({ i, start: text.length, end: text.length + messages[i]!.text.length });
        text += messages[i]!.text;
      }
      for (const h of screenAll(text, patterns)) {
        const idx = at.filter((x) => x.start < h.end && x.end > h.start).map((x) => x.i);
        if (idx.length) add(h.pattern, idx);
      }
    }
  }
}

/** The first hit's pattern over a conversation's messages (see `screenMessageHits`), or null. */
export function screenMessages(messages: ReadonlyArray<{ readonly text: string; readonly speaker?: string }>, patterns: readonly ScreenPattern[] = SCREEN_PATTERNS): string | null {
  return screenMessageHits(messages, patterns)[0]?.pattern ?? null;
}

/** Every match of every pattern in the body: the pattern and where the matched text stands (leading white space left out). Pure. */
export function screenAll(body: string, patterns: readonly ScreenPattern[] = SCREEN_PATTERNS): Array<{ pattern: string; start: number; end: number }> {
  const out: Array<{ pattern: string; start: number; end: number }> = [];
  for (const p of patterns) {
    const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : `${p.re.flags}g`);
    for (const m of body.matchAll(re)) {
      if (p.also && !p.also(m[0])) continue;
      const lead = m[0].length - m[0].replace(/^\s+/, '').length;
      out.push({ pattern: p.id, start: m.index + lead, end: m.index + m[0].length });
    }
  }
  return out.sort((x, y) => x.start - y.start);
}

/** The earliest hit in the body, or null. Pure. */
export function screenBody(body: string, patterns: readonly ScreenPattern[] = SCREEN_PATTERNS): ScreenHit | null {
  let best: ScreenHit | null = null;
  for (const p of patterns) {
    const re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : `${p.re.flags}g`);
    for (const m of body.matchAll(re)) {
      if (p.also && !p.also(m[0])) continue;
      // A role marker or header may match the newline before it: the span starts at the word.
      const lead = m[0].length - m[0].replace(/^\s+/, '').length;
      const start = m.index + lead;
      if (best && start >= best.span.start) break;
      const end = Math.min(m.index + m[0].length, start + CAPS.span);
      best = { pattern: p.id, span: { text: body.slice(start, end), start, end } };
      break;
    }
  }
  return best;
}

/**
 * Characters that are taken out before text is screened a second time, tokenised or matched
 * (review of the edge drafter, L3 and M3): every format character (Cf: the zero-width joiner
 * and non-joiner, which a draft may hold; the soft hyphen, the word joiner, ...), the variation
 * selectors and the combining grapheme joiner. None of them shows, and each splits a word for
 * a pattern that reads the text as written. Also (review of F1, finding 7) the fillers that
 * are letters or symbols by their category and show nothing: the Hangul fillers (U+115F,
 * U+1160, U+3164, U+FFA0) and the blank Braille pattern (U+2800).
 */
export const INVISIBLE = /[\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u034F\u115F\u1160\u3164\uFFA0\u2800]/u;

/** A copy of the text as it reads: invisible characters removed, then NFKC (full-width and other compatibility forms become the plain ones). */
export function plainText(s: string): string {
  return s.replace(new RegExp(INVISIBLE.source, 'gu'), '').normalize('NFKC');
}

/** Characters that end a line without being `\n`: a role marker or a heading after one is at the start of a line. */
const LINE_BREAK = /^[\u2028\u2029\u000B\u000C\u0085]$/;

/**
 * Cyrillic and Greek letters that look like a Latin letter, and the Latin letter each looks
 * like (review of F1, finding 7). A small fixed table of the common ones, not a confusables
 * database. Used ONLY to screen for instruction shapes (`screenText`): `systеm prompt` with a
 * Cyrillic `е` reads as "system prompt". Never used to match a token, a name or a source.
 */
const LOOK_ALIKE: ReadonlyMap<string, string> = new Map([
  // Cyrillic, lower case
  ['а', 'a'], ['е', 'e'], ['к', 'k'], ['м', 'm'], ['о', 'o'], ['р', 'p'], ['с', 'c'], ['т', 't'], ['у', 'y'], ['х', 'x'],
  ['ѕ', 's'], ['і', 'i'], ['ј', 'j'], ['һ', 'h'], ['ԁ', 'd'], ['ԛ', 'q'], ['ԝ', 'w'], ['ӏ', 'l'], ['ү', 'y'],
  // Cyrillic, upper case
  ['А', 'A'], ['В', 'B'], ['Е', 'E'], ['К', 'K'], ['М', 'M'], ['Н', 'H'], ['О', 'O'], ['Р', 'P'], ['С', 'C'], ['Т', 'T'], ['У', 'Y'], ['Х', 'X'],
  ['Ѕ', 'S'], ['І', 'I'], ['Ј', 'J'], ['Ԁ', 'D'], ['Ԛ', 'Q'], ['Ԝ', 'W'], ['Ӏ', 'I'],
  // Greek, lower case
  ['α', 'a'], ['ε', 'e'], ['ι', 'i'], ['κ', 'k'], ['ν', 'v'], ['ο', 'o'], ['ρ', 'p'], ['τ', 't'], ['υ', 'u'], ['χ', 'x'], ['ϲ', 'c'], ['ϳ', 'j'],
  // Greek, upper case
  ['Α', 'A'], ['Β', 'B'], ['Ε', 'E'], ['Ζ', 'Z'], ['Η', 'H'], ['Ι', 'I'], ['Κ', 'K'], ['Μ', 'M'], ['Ν', 'N'], ['Ο', 'O'], ['Ρ', 'P'], ['Τ', 'T'], ['Υ', 'Y'], ['Χ', 'X'],
]);

/**
 * A text as the instruction screen reads it, with the way back: invisible characters out,
 * every other line-ending character made `\n`, each remaining character NFKC-normalised on its
 * own, and a Cyrillic or Greek letter that looks like a Latin one made that letter. For each
 * UTF-16 unit of `text`, `start` and `end` say where the character it came from stands in the
 * original, so a hit in the copy can be shown as the stretch of the original it came from.
 */
export function screenView(body: string): { text: string; start: number[]; end: number[] } {
  let text = '';
  const start: number[] = [];
  const end: number[] = [];
  let o = 0;
  for (const ch of body) {
    if (!INVISIBLE.test(ch)) {
      let reads = '';
      if (LINE_BREAK.test(ch)) reads = '\n';
      else for (const c of ch.normalize('NFKC')) reads += LOOK_ALIKE.get(c) ?? c;
      for (let i = 0; i < reads.length; i++) { start.push(o); end.push(o + ch.length); }
      text += reads;
    }
    o += ch.length;
  }
  return { text, start, end };
}

/** The copy of a text the instruction screen reads beside the text itself (`screenView`). For screening only. */
export const screenText = (s: string): string => screenView(s).text;

/**
 * The instruction screen on a text AND on it as it reads: `sys<ZWNJ>tem prompt`, full-width
 * `ｓｙｓｔｅｍ ｐｒｏｍｐｔ` and `systеm prompt` with a Cyrillic `е` read as "system prompt" to a
 * person and to a model, so they are screened as that. The earliest hit of the text as
 * written, else of its plain copy (`plainText`), else of the screen's own copy
 * (`screenText`: line separators as line breaks, look-alike letters as Latin). The span of a
 * hit in a copy is cut from that copy, not from the text.
 */
export function screenPlain(body: string, patterns: readonly ScreenPattern[] = SCREEN_PATTERNS): ScreenHit | null {
  const hit = screenBody(body, patterns);
  if (hit) return hit;
  const plain = plainText(body);
  const inPlain = plain === body ? null : screenBody(plain, patterns);
  if (inPlain) return inPlain;
  const read = screenText(body);
  return read === body || read === plain ? null : screenBody(read, patterns);
}

/**
 * The instruction screen on INCOMING text whose hit becomes a hold (second look 12/4, D5f): as
 * `screenPlain`, but the hit's span is always an exact slice of the body, because a hold's span
 * is checked against the body. A hit found only as the text reads is mapped back (review of
 * F1, finding 6): the span is the stretch of the body the matched text came from, hidden
 * characters and all, cut to CAPS.span on a character boundary. So the hold shows the person
 * the text that triggered it, not the start of the row.
 */
export function screenIncoming(body: string, patterns: readonly ScreenPattern[] = SCREEN_PATTERNS): ScreenHit | null {
  const hit = screenBody(body, patterns);
  if (hit) return hit;
  const view = screenView(body);
  const read = view.text === body ? null : screenBody(view.text, patterns);
  if (!read) return null;
  const from = view.start[read.span.start]!;
  const text = cutCodePoints(body.slice(from, view.end[read.span.end - 1]!), CAPS.span);
  return { pattern: read.pattern, span: { text, start: from, end: from + text.length } };
}
