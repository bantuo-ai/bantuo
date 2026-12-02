import type { PageRead, PageSpec, ParseResult, RefMaker } from '../../types.ts';

/**
 * One layout of one LinkedIn page, as the site showed it at one time. LinkedIn changes its
 * layout now and then; a fix is a NEW layout module (its markers, its rules, a synthetic
 * fixture in its shape), registered next to the old ones, which stay registered and tested.
 *
 * A layout holds only what is specific to it. The fail-closed checks, the structure
 * witness, body-is-a-slice and keyed refs are shared (`../text.ts`). Parser rules change only
 * through reviewed code in this package: never from configuration the plane sends.
 */
export interface PageLayout {
  /** `<page>@<yyyy-mm>`: the page and when LinkedIn showed this layout. */
  readonly id: string;
  /** The `PageSpec.id` this layout reads. */
  readonly page: string;
  /** Whether a page read shows this layout's markers (cheap; the parse still checks everything). */
  recognize(read: PageRead): boolean;
  /** The page's items, or the section dropped as `parse_ambiguous`. */
  parse(page: PageSpec, read: PageRead, now: Date, ref: RefMaker): ParseResult;
}
