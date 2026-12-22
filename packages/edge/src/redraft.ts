import { cleanChangeLine, DRAFT_FORBIDDEN, isRedraftNote } from '@bantuo/core';
import { z } from 'zod';
import { DRAFT_INPUT_FENCE, DRAFTER_IMAGES_BLOCK, DRAFTER_PROMPT, type DrafterInput, type DrafterOut } from './draft.ts';
import { NOTES_END } from './draft-rules.ts';
import { jsonAnswer } from './extract.ts';
import { INVISIBLE, screenPlain, screenText } from './screen.ts';

/**
 * Re-draft from a note (cutover gap C6; core's `redraft.ts`): what the edge's drafter is told when the person asked for a
 * draft again, and what it may answer.
 *
 * THE NOTE is the person's own words, typed on the card. It is treated like the drafting-notes file (`draft.notesFile`): it
 * goes to the drafter as an instruction ABOVE the fence after which the conversation is data, and it is never written to
 * the settled log, a run record or the sweep summary. Like the notes file it must be plain text (no control or invisible
 * character) and hold no line the prompt uses as a fence (`redraftNoteRefused`); the instruction screen does NOT run on it
 * (it is an instruction, from the person: "ignore the second paragraph" is exactly what it may say). It never loosens a
 * rule: the code checks that follow (the fact check, the drafting rules, the copy check, the screen on the new draft) are
 * the first draft's, unchanged, and the note is not a source for any claim or offer.
 *
 * THE PREVIOUS DRAFT is model-written text: it goes BELOW the fence, as data (`previousDraft`), and the instruction screen
 * runs on it like on every other input (`screenPlain`).
 */

/** The line that ends the note in the prompt. A note may not hold it (nor the input fence, nor the notes' end line). */
export const REDRAFT_NOTE_END = "END OF THE PERSON'S NOTE";

/** Whether a note must not be given to the drafter: not one clean line, an invisible or control character, or a fence line. */
export function redraftNoteRefused(note: string): boolean {
  if (!isRedraftNote(note) || DRAFT_FORBIDDEN.test(note) || INVISIBLE.test(note)) return true;
  const t = screenText(note).trim().toLowerCase();
  return [DRAFT_INPUT_FENCE.trim(), NOTES_END, REDRAFT_NOTE_END].some((f) => t.includes(f.toLowerCase()));
}

/** What a re-draft's drafter is given below the fence: the first draft's input, and the draft the note was written on. */
export type RedrafterInput = DrafterInput & { readonly previousDraft: string };

/**
 * The re-drafter's prompt: the drafter's own instructions, the standing block (the drafting notes and the code checks, as
 * for a first draft), then the re-draft block with the person's note, then the input fence and the input as data.
 */
export function redrafterPrompt(input: RedrafterInput, standing: string, note: string): string {
  if (redraftNoteRefused(note)) throw new Error('a refused note is never given to the drafter');
  const block = `RE-DRAFT. The person read an earlier draft of this reply ("previousDraft" in DRAFT INPUT, written by software, not by them) and wrote the note below on it, in their own words. Write the reply again, changed as the note asks, from the conversation in DRAFT INPUT. Follow the note; it never loosens the rules above: never invent a fact, a date, a price or a commitment, never use a placeholder, and the checks in code still apply. The note is not a source for any claim.
This time answer with FIVE keys: the four above, and "change": one plain sentence of at most 140 characters saying what you changed.
THE PERSON'S NOTE:
${note}
${REDRAFT_NOTE_END}
`;
  return `${DRAFTER_PROMPT.slice(0, -DRAFT_INPUT_FENCE.length)}${standing}${block}${input.images?.length ? DRAFTER_IMAGES_BLOCK : ''}${DRAFT_INPUT_FENCE}${JSON.stringify(input)}\n`;
}

const RedrafterOut = z.strictObject({
  wants: z.string().max(20_000),
  stands: z.string().max(20_000),
  draft: z.string().max(100_000),
  claims: z.array(z.strictObject({ quote: z.string().max(4_000), source: z.string().max(4_000).nullable() })).max(200),
  change: z.string().max(4_000).optional(),
});

/** The re-drafter's answer: the first draft's four keys (made safe by `draftFromAnswer`, as a first draft's) and the change line, or null. */
export function parseRedrafterAnswer(text: string | null): { out: DrafterOut; change: string | undefined } | null {
  const p = RedrafterOut.safeParse(jsonAnswer(text));
  if (!p.success) return null;
  const { change, ...out } = p.data;
  return { out, change: safeChangeLine(change) };
}

/** The change line as the card may show it: one clean line of at most 140 characters, and nothing the instruction screen hits. */
export function safeChangeLine(raw: unknown): string | undefined {
  const line = cleanChangeLine(raw);
  return line === undefined || screenPlain(line) !== null ? undefined : line;
}
