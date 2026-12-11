import { z } from 'zod';
import { UUID } from './ids.ts';
import { TIMESTAMP, WHOLE_SECOND, Witness } from './wire.ts';

/**
 * The queue skip line (cutover piece B1, "queue skip line"; founder, 12/10): what a sweep could
 * NOT make an item of, as codes and counts, so the person sees it on the queue page and not only
 * in the edge's local sweep log. A pack skips an element of a page that does not fit its reader
 * (`itemSkipped`: a row of the wrong shape, a card with no own link, ...) and reads the rest of
 * the section. At cutover a skipped DM is a missed reply: the person must be told.
 *
 * WHAT IT HOLDS, and nothing else: the sweep's run id (a uuid the edge makes per sweep), the
 * edge's clock when the sweep ended (whole seconds), the sections the sweep read, the sections
 * it meant to read and did not reach (`notRead`: reading stopped, the reader failed, no pacing
 * slot), and per section and code how many elements were skipped.
 *
 * THE CODES (widened 12/10 by the founder, before 0.18.0 was ever published, so there is one
 * verifier release): a pack's per-element codes (`item_*`); `section_unread`, a whole section
 * dropped because its page fitted no known layout or its section did not fit (`parse_ambiguous`),
 * counted exactly 1 per section (any other count is refused: `skipsFormProblem`); `speaker_unknown`, rows read but not made items because who spoke last
 * could not be told; `duplicate_ref`, items dropped because two of one read shared a ref; and
 * `other` for anything else. COUNTS ARE THE EDGE'S WORD: an edge changed for the purpose can
 * report any counts (within the caps) and the ledger cannot check them (founder, 12/10, decision 4). Sections and codes are CLOSED lists in this
 * file; counts are whole numbers with a cap. No text, no name, no id of an item, no page address,
 * no length. A page whose id is not one of the sections (a pack's own page, a thread page whose
 * id holds an item ref) is reported as `thread` or `other`, never by its id: the edge maps it.
 *
 * ONE FORM PER REPORT. `read` and `notRead` are each in the order of `SKIP_SECTIONS` with no
 * repeat, and share no section; `skips` is in the order of `(SKIP_SECTIONS, SKIP_CODES)` with no
 * repeated pair and no zero count, and every skip's section is in `read`. A report that says the same thing can be written one way only, so
 * the order of a list cannot carry anything.
 *
 * WHAT IT DOES NOT TOUCH: no item, ruling, card, check, draw, epoch or rate. It is written by the
 * seat, at the end of every sweep (zero skips included: "none skipped" is said, not implied), so
 * its presence and its time say nothing about any draw. The fold keeps no row of it; the queue
 * page reads the newest one from the log.
 */

/** The sections a report may name: the LinkedIn pack's list pages, any thread page, and anything else. */
export const SKIP_SECTIONS = ['invitations', 'notifications', 'messaging', 'connections', 'followers', 'thread', 'other'] as const;
export type SkipSection = (typeof SKIP_SECTIONS)[number];
/** The codes a report may name: a pack's per-element skip codes (`ItemSkipCode`), the three the edge adds (see the header), and anything else. */
export const SKIP_CODES = [
  'item_shape', 'item_no_link', 'item_link_ambiguous', 'item_text_not_found', 'item_text_not_unique',
  'section_unread', 'speaker_unknown', 'duplicate_ref', 'other',
] as const;
export type SkipCode = (typeof SKIP_CODES)[number];
/** The most one row may count (a list page shows a few dozen rows; the edge caps a larger count here). */
export const SKIP_COUNT_MAX = 1000;

/** How far ahead of the ledger's clock a report's `at` may be (the outcome's and the replay's slack). */
export const SKIPS_FUTURE_SLACK_MS = 5 * 60 * 1000;
/** How far behind the ledger's clock a report's `at` may be: a report the edge journaled and sends again on a later sweep (the witness's 14 days, with room). */
export const SKIPS_AT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const sectionIdx = (s: string) => (SKIP_SECTIONS as readonly string[]).indexOf(s);
const codeIdx = (c: string) => (SKIP_CODES as readonly string[]).indexOf(c);

export const SkipRow = z.strictObject({
  section: z.enum(SKIP_SECTIONS),
  code: z.enum(SKIP_CODES),
  count: z.int().min(1).max(SKIP_COUNT_MAX),
});
export type SkipRow = z.infer<typeof SkipRow>;

/**
 * What is wrong with the shape of a report's lists, or null: the one form (see the header).
 * Shared by the wire, the event's schema and the verifier.
 */
export function skipsFormProblem(r: { readonly read: readonly string[]; readonly notRead: readonly string[]; readonly skips: readonly { section: string; code: string; count: number }[] }): string | null {
  for (let i = 1; i < r.read.length; i++) if (!(sectionIdx(r.read[i - 1]!) < sectionIdx(r.read[i]!))) return 'read is not in section order without repeats';
  for (let i = 1; i < r.notRead.length; i++) if (!(sectionIdx(r.notRead[i - 1]!) < sectionIdx(r.notRead[i]!))) return 'notRead is not in section order without repeats';
  if (r.notRead.some((s) => r.read.includes(s))) return 'a section is both read and not read';
  for (let i = 1; i < r.skips.length; i++) {
    const a = r.skips[i - 1]!, b = r.skips[i]!;
    const before = sectionIdx(a.section) < sectionIdx(b.section) || (a.section === b.section && codeIdx(a.code) < codeIdx(b.code));
    if (!before) return 'skips are not in section and code order without repeats';
  }
  if (r.skips.some((s) => !r.read.includes(s.section))) return 'a skip names a section the sweep did not read';
  // L2 (the ledger reviewer, 12/10): a whole section is unread once, or not at all. Any other count would be a field no
  // reader shows (about 10 bits a row), so it is refused here: by the wire, the event's schema, the ledger and the verifier.
  if (r.skips.some((s) => s.code === 'section_unread' && s.count !== 1)) return 'section_unread counts 1: a section is unread once';
  return null;
}

const listsOf = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

/** The report as the edge posts it. Strict: an unknown key is refused, so nothing can ride along. */
export const SkipsReport = listsOf({
  /** The sweep's run id, made by the edge: the ledger's key for the report. */
  runId: z.string().regex(UUID),
  /** The edge's clock when the sweep ended, in whole seconds. */
  at: z.string().regex(TIMESTAMP).regex(WHOLE_SECOND),
  read: z.array(z.enum(SKIP_SECTIONS)).max(SKIP_SECTIONS.length),
  /** The sections the sweep meant to read (its start pages, within `reads.maxPages`) and did not reach. */
  notRead: z.array(z.enum(SKIP_SECTIONS)).max(SKIP_SECTIONS.length),
  skips: z.array(SkipRow).max(SKIP_SECTIONS.length * SKIP_CODES.length),
}).refine((r) => skipsFormProblem(r) === null, { message: 'not the one form of a skips report', path: ['skips'] });
export type SkipsReport = z.infer<typeof SkipsReport>;

export const SkipsPost = z.strictObject({ skips: SkipsReport, witness: Witness.optional() });
export type SkipsPost = z.infer<typeof SkipsPost>;
/** The post on a ledger that issues no receipts: `witness` is an unknown key there, as on every other route. */
export const SkipsPostUnwitnessed = SkipsPost.omit({ witness: true });

/** Why the ledger refuses a report whose time it cannot take. Null: taken. */
export type SkipsRejectCode = 'SKIPS_IN_FUTURE' | 'SKIPS_TOO_OLD';
export function skipsTimeRefusal(at: string, now: string): SkipsRejectCode | null {
  const a = Date.parse(at), n = Date.parse(now);
  if (Number.isNaN(a) || Number.isNaN(n) || a > n + SKIPS_FUTURE_SLACK_MS) return 'SKIPS_IN_FUTURE';
  if (a < n - SKIPS_AT_MAX_AGE_MS) return 'SKIPS_TOO_OLD';
  return null;
}

/**
 * The section a page id is reported under: its own name when it is one of `SKIP_SECTIONS`
 * (`thread` and `other` excepted: a pack cannot claim them), `thread` for a thread page
 * (`thread-search:<ref>`: the ref is NEVER reported), else `other`.
 */
export function skipSectionOf(pageId: string): SkipSection {
  if (pageId.startsWith('thread-search:')) return 'thread';
  const i = sectionIdx(pageId);
  return i >= 0 && pageId !== 'thread' && pageId !== 'other' ? SKIP_SECTIONS[i]! : 'other';
}
/**
 * The code a pack's per-element skip code is reported under: itself when it is one of the pack codes (`item_*`), else
 * `other`. A pack cannot claim the edge's own three codes, or `other`: those come only from the edge's own records.
 */
export function skipCodeOf(code: string): SkipCode {
  const i = codeIdx(code);
  return i >= 0 && code.startsWith('item_') ? SKIP_CODES[i]! : 'other';
}

/** What a sweep's own record says, as `skipsReportOf` takes it: page ids and codes, never text. */
export interface SweepSkips {
  /** The pages it meant to read (its start pages within its page cap). */
  readonly planned: readonly string[];
  /** The pages it read. */
  readonly read: readonly string[];
  /** Elements skipped one by one (a pack's `itemSkipped`). */
  readonly itemSkipped: readonly { page: string; code: string; count: number }[];
  /** Rows read that made no item because a fact could not be told (`undetermined`, e.g. `speaker_unknown`). */
  readonly undetermined: readonly { page: string; code: string; count: number }[];
  /** Items dropped because two of one read shared a ref (`duplicateRef`). */
  readonly duplicateRef: readonly { page: string; count: number }[];
  /** Pages whose section was dropped whole: no layout fitted it, or its section did not fit (`parse_ambiguous`). Each counts 1. */
  readonly sectionsDropped: readonly string[];
}

/**
 * The one form of a report, made from what a sweep read and skipped (page ids and codes as the
 * sweep's own record has them). Pages map to sections and codes to codes (above); the edge's own
 * three codes are given here, from their own records; counts of one section and code are added
 * and capped at `SKIP_COUNT_MAX`; a count of 0 or less is left out; every skipped section is also
 * read; a planned section that was not read is `notRead`.
 */
export function skipsReportOf(runId: string, at: string, s: SweepSkips): SkipsReport {
  const read = new Set<SkipSection>(s.read.map(skipSectionOf));
  const skipped = [
    ...s.itemSkipped.map((x) => ({ page: x.page, code: skipCodeOf(x.code), count: x.count })),
    // An undetermined row's code is its own only when it is `speaker_unknown`; a pack's item code here is `other`.
    ...s.undetermined.map((x) => ({ page: x.page, code: x.code === 'speaker_unknown' ? 'speaker_unknown' as const : 'other' as const, count: x.count })),
    ...s.duplicateRef.map((x) => ({ page: x.page, code: 'duplicate_ref' as const, count: x.count })),
  ];
  const sums = new Map<string, number>();
  for (const x of skipped) {
    if (!(Number.isInteger(x.count) && x.count > 0)) continue;
    const section = skipSectionOf(x.page);
    read.add(section);
    const k = `${section}\n${x.code}`;
    sums.set(k, (sums.get(k) ?? 0) + x.count);
  }
  // F1 (the ledger reviewer, 12/11): a dropped section is counted once per SECTION, not per page. Two dropped pages can map
  // to one section (two thread pages, or two pack pages mapped to `other`); summing them gave `section_unread` 2, which the
  // one-form rule refuses, and the whole sweep's report was lost. So each page is mapped first, and the row is set to 1.
  for (const section of new Set(s.sectionsDropped.map(skipSectionOf))) {
    read.add(section);
    sums.set(`${section}\nsection_unread`, 1);
  }
  const skips = [...sums].map(([k, n]) => { const [section, code] = k.split('\n') as [SkipSection, SkipCode]; return { section, code, count: Math.min(n, SKIP_COUNT_MAX) }; })
    .sort((a, b) => sectionIdx(a.section) - sectionIdx(b.section) || codeIdx(a.code) - codeIdx(b.code));
  const notRead = [...new Set(s.planned.map(skipSectionOf))].filter((x) => !read.has(x));
  const order = (a: SkipSection, b: SkipSection) => sectionIdx(a) - sectionIdx(b);
  return { runId, at, read: [...read].sort(order), notRead: notRead.sort(order), skips };
}
