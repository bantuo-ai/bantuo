import { CAPS } from '@bantuo/core';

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
