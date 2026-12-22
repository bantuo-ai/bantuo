import { z } from 'zod';
import { HEX256 } from './hash.ts';
import { UUID } from './ids.ts';
import {
  CAPS, checkContextNote, checkDraft, checkDraftMarks, checkMarkSources, cleanMarkSourceText, ContextNote, DraftMark, DISPLAY_TEXT_FORBIDDEN,
  MAX_COMBINING_MARKS, Witness, type DraftCheckCode,
} from './wire.ts';

/**
 * Re-draft from a note (cutover gap C6; design unit 13, piece 2, "Re-draft from a note"; vocabulary version 7).
 *
 * The person reads a draft on its card and writes a few words on it ("shorter, drop the second question"). The plane
 * records `draft.redraft_requested` (a PERSON event) with the note in the event's content, encrypted like every content
 * part: never in the payload, so never in the export in plain text. The edge reads the open requests on its next sweep
 * (`GET /v1/redrafts`, the seat's `rulings:write` scope), drafts again from the item, the previous draft and the note,
 * under every guard the first draft had, and posts the answer (`POST /v1/redrafts`): `draft.redrafted`, a SEAT event,
 * journaled and receipted like every locked seat write. Its content (the new draft, its marks, its context note and a
 * change line) is encrypted like a ruling's draft. A re-draft that could not be made is answered too, with a closed code
 * and no content, so the card stops waiting.
 *
 * VERSIONS. A card's draft is version 1 (the ruling's own draft). A request names the version the note was written on
 * and its number on the card (`request`, from 1: the key); its answer names the same two, and when it carries a draft the
 * card's draft is that version plus one. One open request per card at a time, and at most `REDRAFTS_PER_CARD_MAX`
 * requests per card, made or not. The card fold keeps the count
 * (`CardRow.redraft`), so the verifier can redo every rule from the log.
 *
 * WHAT IT DOES NOT TOUCH: no ruling, verdict, check, draw, epoch or rate. A re-draft is never a ruling: the card's ruling
 * and its draft class (the outcome's `draftClass`, read at the edge) are unchanged by it, except that the edge compares a
 * sent reply with the NEWEST version the card showed.
 */

/** The most re-drafts one card may ask for (founder question C6-Q3; a starting value). Each is one drafter run. */
export const REDRAFTS_PER_CARD_MAX = 3;
/** The highest version a card's draft can reach: the ruling's draft and one per request. */
export const REDRAFT_VERSION_MAX = REDRAFTS_PER_CARD_MAX + 1;
/** The longest note (the person's own words, content): the card's note cap. */
export const REDRAFT_NOTE_MAX = CAPS.note;
/** The longest change line (the drafter's words, content): one line, the reason's cap. */
export const REDRAFT_CHANGE_MAX = CAPS.reason;
/** The most re-drafts one post may carry, and the most open requests the ledger lists at once. */
export const REDRAFTS_PER_POST = 20;

/**
 * How a re-draft request was answered. `drafted`: a new version. Every other word is why none was made, each the edge's
 * own skip code of a first draft (`DraftSkip`) where one fits. A reason that may pass by the next sweep (the model budget,
 * the agent steps stopped, the drafting-notes file unreadable) is NOT answered: the request stays open.
 *   - `held`: the item is held on this machine;  `doNotEngage`: the party is on the do-not-engage list;
 *   - `list`: the party is on the cutover skip file (another drafter has them), or the file could not be read;
 *   - `noThread`: no usable stored conversation (a dm);  `stale`: the conversation has a newer message than the draft answers;
 *   - `inputScreened`: the instruction screen hit what the drafter would be given (the conversation, or the previous draft);
 *   - `noteRefused`: the note is not plain text, or holds a line the prompt uses as a fence;
 *   - `screened`, `overCap`, `overMarks`, `copied`, `rules`: the new draft was dropped, as a first draft is;
 *   - `failed`: the drafter failed or answered unusably twice;
 *   - `unknownItem`: this machine no longer holds the item (it was purged).
 */
export const REDRAFT_RESULTS = [
  'drafted', 'held', 'doNotEngage', 'list', 'noThread', 'stale', 'inputScreened', 'noteRefused', 'screened', 'overCap', 'overMarks', 'copied', 'rules',
  'failed', 'unknownItem',
] as const;
export type RedraftResult = (typeof REDRAFT_RESULTS)[number];

const MARK_RUN_OVER = new RegExp(`\\p{M}{${MAX_COMBINING_MARKS + 1},}`, 'u');
const NOT_CANONICAL_SPACE = /[^\S ]| {2,}|^ | $/u;

/** One line of display text as `cleanMarkSourceText` makes it, cut to `max`. Undefined: nothing left. */
function oneLine(raw: unknown, max: number): string | undefined {
  const line = cleanMarkSourceText(raw);
  if (line === undefined) return undefined;
  let out = '';
  for (const ch of line) { if (out.length + ch.length > max) break; out += ch; }
  out = out.trim();
  return out === '' ? undefined : out;
}

/** Whether a string is one canonical line of display text of 1 to `max` characters (what `oneLine` would not change). */
function isOneLine(s: string, max: number): boolean {
  return s.length >= 1 && s.length <= max && !DISPLAY_TEXT_FORBIDDEN.test(s) && !MARK_RUN_OVER.test(s) && !NOT_CANONICAL_SPACE.test(s);
}

/** The person's note as the plane stores it: one line of display text (newlines and runs of space become one space), at most `REDRAFT_NOTE_MAX`. */
export const cleanRedraftNote = (raw: unknown): string | undefined => oneLine(raw, REDRAFT_NOTE_MAX);
export const isRedraftNote = (s: string): boolean => isOneLine(s, REDRAFT_NOTE_MAX);
/** The drafter's change line as the edge sends it: one line, at most `REDRAFT_CHANGE_MAX`. */
export const cleanChangeLine = (raw: unknown): string | undefined => oneLine(raw, REDRAFT_CHANGE_MAX);
export const isChangeLine = (s: string): boolean => isOneLine(s, REDRAFT_CHANGE_MAX);

const uuid = z.string().regex(UUID);
const hex256 = z.string().regex(HEX256);
const version = z.int().min(1).max(REDRAFTS_PER_CARD_MAX);
const request = z.int().min(1).max(REDRAFTS_PER_CARD_MAX);

/**
 * One open request, as the ledger gives it to the seat (`GET /v1/redrafts`): the card, its item and ruling, the version
 * the note was written on, the note (the person's own words) and that version's draft (the edge's own earlier text, as the
 * ledger stored it). Strict: an edge refuses anything else.
 */
export const RedraftRequest = z.strictObject({
  cardId: uuid,
  itemId: uuid,
  rulingId: hex256,
  version,
  request,
  note: z.string().refine(isRedraftNote),
  draft: z.string().min(1).max(CAPS.draft),
});
export type RedraftRequest = z.infer<typeof RedraftRequest>;
export const RedraftRequests = z.strictObject({ redrafts: z.array(RedraftRequest).max(REDRAFTS_PER_POST) });

/**
 * One answer, as the edge posts it. `result` is `drafted` exactly when `draft` is there. The draft parts are checked by
 * core's own rules for a ruling's draft (each issue's message is its `DraftCheckCode`); `change` is one line.
 */
export const Redraft = z.strictObject({
  cardId: uuid,
  itemId: uuid,
  rulingId: hex256,
  version,
  request,
  result: z.enum(REDRAFT_RESULTS),
  draft: z.string().min(1).max(CAPS.draft).optional(),
  draftMarks: z.array(DraftMark).max(CAPS.draftMarks).optional(),
  contextNote: ContextNote.optional(),
  change: z.string().optional(),
}).superRefine((r, ctx) => {
  const issue = (message: string, path: PropertyKey[]) => ctx.addIssue({ code: 'custom', message, path });
  if ((r.result === 'drafted') !== (r.draft !== undefined)) issue('a re-draft carries a draft exactly when its result is drafted', ['draft']);
  if (r.result !== 'drafted') {
    for (const k of ['draftMarks', 'contextNote', 'change'] as const) if (r[k] !== undefined) issue('no draft parts on a re-draft that was not made', [k]);
  }
  if (r.draft !== undefined) {
    const bad = checkDraft(r.draft);
    if (bad) issue(bad.code, ['draft']);
  }
  if (r.contextNote !== undefined) {
    const bad = checkContextNote(r.contextNote);
    if (bad) issue(bad.code, ['contextNote', bad.part]);
  }
  if (r.draftMarks !== undefined) {
    const src = checkMarkSources(r.draftMarks);
    if (src) issue(src.code, ['draftMarks', src.index, 'source', 'text']);
    if (r.draft === undefined) issue('MARKS_WITHOUT_DRAFT' satisfies DraftCheckCode, ['draftMarks']);
    else {
      const bad = checkDraftMarks(r.draft, r.draftMarks);
      if (bad) issue(bad.code, ['draftMarks', bad.index]);
    }
  }
  if (r.change !== undefined && !isChangeLine(r.change)) issue('the change line is one line of at most 140 characters', ['change']);
});
export type Redraft = z.infer<typeof Redraft>;

export const RedraftsPost = z.strictObject({ redrafts: z.array(Redraft).min(1).max(REDRAFTS_PER_POST), witness: Witness.optional() });
export type RedraftsPost = z.infer<typeof RedraftsPost>;
/** The post on a ledger that issues no receipts: `witness` is an unknown key there, as on every other route. */
export const RedraftsPostUnwitnessed = RedraftsPost.omit({ witness: true });

/** Why the ledger refuses one re-draft (nothing written for it). */
export const REDRAFT_REJECT_CODES = ['UNKNOWN_CARD', 'NOT_ASKED', 'CARD_CLOSED', 'RULING_CHANGED', 'DRAFT_ON_HELD_ITEM', 'DRAFT_UNDER_KILL_SWITCH',
  // P0 of the party-keys plan (12/20): the card's content failed its log check on the plane.
  'CONTENT_UNREADABLE'] as const;
export type RedraftRejectCode = (typeof REDRAFT_REJECT_CODES)[number];

/** The payload facts of a re-draft as `draft.redrafted` holds them, made from the answer as posted (the seat aside). Shared by the ledger, the edge's journal and the verifier. */
export function redraftFacts(r: Pick<Redraft, 'cardId' | 'itemId' | 'rulingId' | 'version' | 'request' | 'result' | 'draftMarks' | 'contextNote'>) {
  return {
    cardId: r.cardId, itemId: r.itemId, rulingId: r.rulingId, version: r.version, request: r.request, result: r.result,
    ...(r.contextNote !== undefined ? { hasContextNote: true as const } : {}),
    ...(r.draftMarks !== undefined ? { unsourcedMarks: r.draftMarks.filter((m) => m.source.kind === 'none').length } : {}),
  };
}

/** What `draft.redrafted` stores as content: the new draft and its parts. Only for a re-draft that was made. */
export function redraftContent(r: Redraft): { draft: string; draftMarks?: DraftMark[]; contextNote?: ContextNote; change?: string } | undefined {
  if (r.draft === undefined) return undefined;
  return {
    draft: r.draft, ...(r.draftMarks !== undefined ? { draftMarks: r.draftMarks } : {}), ...(r.contextNote !== undefined ? { contextNote: r.contextNote } : {}),
    ...(r.change !== undefined ? { change: r.change } : {}),
  };
}
