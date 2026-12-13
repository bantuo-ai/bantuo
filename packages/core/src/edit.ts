import { draftClassOf, replyDistance } from './outcome.ts';
import { CAPS, checkDraft, cleanDraft, DRAFT_FORBIDDEN, type DraftClass } from './wire.ts';

/**
 * Edit on the card (cutover gap C7; the console's "approve edited"; design unit 13, piece 1, "Edits that teach": "In the
 * card, before copying: the plane diffs them when the card is acted"). Vocabulary version 7, beside the re-draft events.
 *
 * The person edits the card's draft on the card and saves it. The plane compares the saved text with the draft the card
 * shows (its newest version) and records `draft.edited`. The actor is the PLANE (it made the comparison), its `source` is
 * `card`, and the payload holds ids, the draft version, the edit's number on the card, and the class and distance
 * (core's `replyDistance`, the outcome's own measure). The edited text is CONTENT, encrypted, and only when it differs
 * from the draft (`as-written` has none: "back to the draft"). So the card shows the person's edit after a reload, and the
 * text is never in a payload, the export or the request log.
 *
 * THE EDGE NEVER RECEIVES IT. The edge's outcome step keeps classing the sent reply against the draft the card showed, so
 * `outcome.observed.draftClass` stays a measure of the DRAFTER (C8: "the share of drafts sent as written or lightly
 * edited"). An edit saved here and sent unchanged reads there as `edited`, which is true: the drafter's draft was edited.
 * This event says WHERE: on the card, before copying.
 *
 * The verifier cannot recompute the class (it has no text): the class and the distance are the ledger's word. The fold
 * holds that they agree with each other (`draftClassOf`), that content comes exactly when the class is not `as-written`,
 * and that the edit is of the version the card shows.
 */

/** The most edits one card may save (a starting value; each is one small event). */
export const EDITS_PER_CARD_MAX = 20;
/** Where an edit was made. Only `card` is built; `channel` (an edit seen by the edge's reconcile) is design piece 1, not built. */
export const EDIT_SOURCES = ['card'] as const;

/**
 * The person's edited text as the plane stores it: cleaned like a draft (`cleanDraft`: line ends, hidden characters taken
 * out), and refused (undefined) when it is longer than a draft may be, empty, or still not a clean draft. Never cut: an
 * edit cut short could say something the person did not write.
 */
export function cleanEditedText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const uncut = raw.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(new RegExp(DRAFT_FORBIDDEN.source, 'gu'), '');
  if (uncut.length > CAPS.draft) return undefined;
  const text = cleanDraft(raw);
  return text !== undefined && text.trim() !== '' && checkDraft(text) === null ? text : undefined;
}

/**
 * The class and distance of an edit against the draft the card shows: `replyDistance`, as an outcome is classed. Null
 * when neither has a token to compare (no class can be said).
 */
export function editClassOf(draft: string, edited: string): { draftClass: DraftClass; distancePct: number } | null {
  return replyDistance(draft, edited);
}

/** Whether a class and a distance agree (the outcome's own rule). */
export function editClassAgrees(draftClass: DraftClass, distancePct: number): boolean {
  return Number.isInteger(distancePct) && distancePct >= 0 && distancePct <= 100 && draftClassOf(distancePct) === draftClass;
}
