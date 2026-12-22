import { DRAFT_FORBIDDEN } from '@bantuo/core';
import { INVISIBLE, screenText } from './screen.ts';

/**
 * The checks on the campaign guidance the person writes in `draft.campaign.stages` (see `campaign.ts`). Apart from
 * `campaign.ts` so the config can use them without importing the drafter (which imports the config).
 */

/** The line that ends the campaign guidance in the drafter's prompt (a guidance text may not hold it, nor the input fence). */
export const CAMPAIGN_END = 'END OF CAMPAIGN GUIDANCE';
/** The most characters one stage's guidance may have. */
export const CAMPAIGN_GUIDANCE_MAX = 2_000;
/** The drafter's input fence, the notes' end line, this block's end line and a re-draft note's end line, as `draft.ts`, `draft-rules.ts` and `redraft.ts` write them (a test holds them equal). */
export const FENCE_LINES = ['DRAFT INPUT (JSON):', 'END OF STANDING NOTES', CAMPAIGN_END, "END OF THE PERSON'S NOTE"] as const;

/** Why a guidance text is refused by the config (words; never its text), or null when it is fine. */
export function guidanceProblem(text: string): string | null {
  if (text.trim() === '') return 'empty';
  if (text.length > CAMPAIGN_GUIDANCE_MAX) return `over ${CAMPAIGN_GUIDANCE_MAX} characters`;
  if (DRAFT_FORBIDDEN.test(text.replace(/\r?\n/g, ' ').replace(/\t/g, ' ')) || INVISIBLE.test(text)) return 'not plain text (a control or invisible character)';
  const fences = FENCE_LINES.map((f) => f.toLowerCase());
  if (text.split(/\r?\n/).some((l) => { const t = screenText(l).trim().toLowerCase(); return fences.some((f) => t.includes(f)); })) return 'holds a line the prompt uses as a fence';
  return null;
}
