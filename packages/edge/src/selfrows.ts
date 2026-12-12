import type { RawItem } from '@bantuo/packs';
import { onSkipList, type SkipList } from './draft.ts';

/**
 * "You:" rows, bounded (founder decision 12/11, the fix round of #12253). A read DM row whose
 * preview starts "You:" comes from the pack as an item carrying `seenUnder`: every ref its
 * conversation may already be stored under. It is made an item here (and so a card) only when
 * ALL hold:
 *   - no item is stored under its own ref, nor under any ref in `seenUnder`, and none of them is
 *     a row the first sweep remembered (`seen`): Bantuo has never seen the conversation. (A
 *     conversation it knows has its `replied` outcome from the list, as before: no card);
 *   - the first sweep of this build has passed (`baselineDone`): that sweep counts the "You:"
 *     rows already on the list, remembers them, and cards none;
 *   - fewer than `SELF_CARDS_MAX` were carded so far this sweep. The rest wait: they are not
 *     stored, so a later sweep sees them again.
 * 12/12: and its person is not on the cutover skip file (`consoleSkip`; matched as the draft skip matches: by profile where
 * known, else by name, with `skipNameKey`'s normalisation). A skip-file person's row is counted (`console`), not carded, and
 * remembered: once the person leaves the file the conversation is one Bantuo has seen, so it is never carded later.
 * A "You:" row whose own item is already stored (a card made in an earlier sweep) passes through
 * only while unchanged (a touch, never a new card); changed, it is a known conversation.
 *
 * Budget: a carded row costs the extractor and the ruler (2 model calls; a draft only when the
 * ruling is not `settle`, and a settle cannot stand on it: `SENDER_UNVERIFIED`), so the cap
 * bounds them to 6 calls a sweep. They are worked after every other new item (`selfLast`), so a
 * budget that runs out takes them first; one not reached stays new for the next sweep.
 */
export const SELF_CARDS_MAX = 3;

export interface SelfRowsCtx {
  /** Whether an item is stored under this ref (any state). */
  readonly stored: (ref: string) => boolean;
  /** Whether the first sweep remembered this ref. */
  readonly seen: (ref: string) => boolean;
  /** Whether this row would upsert as unchanged against its own stored item. */
  readonly unchanged: (raw: RawItem) => boolean;
  readonly baselineDone: boolean;
  /** "You:" rows carded so far in this sweep (earlier reads). */
  readonly cardedSoFar: number;
  /**
   * 12/12 (founder decision): whether the row's person is on the cutover skip file (`draft.skipFile`: the roster and cell
   * people the console handles until 1/4). Absent when the file is not configured, or could not be read: then nothing changes.
   */
  readonly consoleSkip?: (raw: RawItem) => boolean;
}

export interface SelfRowsResult {
  /** The read's items to go on with: every other item in its place, then the "You:" rows kept. */
  readonly items: RawItem[];
  readonly carded: number; readonly known: number; readonly baseline: number; readonly overCap: number;
  /**
   * On the cutover skip file: counted, never carded, and REMEMBERED like a first-sweep row (12/12, fix round of #12280): the
   * console has the thread, so after the cutover, when the person leaves the file, the conversation is known and no card comes.
   */
  readonly console: number;
  /** The refs the first sweep remembers. */
  readonly remember: string[];
}

/**
 * 12/12: whether a "You:" row's person is on the cutover skip file, matched exactly as the draft skip matches (`onSkipList`):
 * by the row's profile where it has one, else by its name (`skipNameKey`). A list row shows no profile link today, so in
 * practice the name decides.
 */
export function selfRowOnSkipList(list: SkipList, raw: RawItem): boolean {
  return onSkipList(list, { names: [raw.party.name], profiles: [raw.party.profileUrl] });
}

export const isSelfRow = (it: RawItem): boolean => it.seenUnder !== undefined;

export function boundSelfRows(items: readonly RawItem[], c: SelfRowsCtx): SelfRowsResult {
  const others = items.filter((it) => !isSelfRow(it));
  const kept: RawItem[] = [];
  const remember: string[] = [];
  let carded = 0, known = 0, baseline = 0, overCap = 0, onConsole = 0;
  for (const it of items.filter(isSelfRow)) {
    const own = it.externalRef;
    if (c.stored(own)) {
      if (c.unchanged(it)) kept.push(it); else known++;
      continue;
    }
    if (c.seen(own) || it.seenUnder!.some((r) => c.stored(r) || c.seen(r))) { known++; continue; }
    // 12/12: the console handles this person's threads until the cutover: a card would be a duplicate.
    if (c.consoleSkip?.(it) === true) { onConsole++; remember.push(own); continue; }
    if (!c.baselineDone) { baseline++; remember.push(own); continue; }
    if (c.cardedSoFar + carded >= SELF_CARDS_MAX) { overCap++; continue; }
    carded++;
    kept.push(it);
  }
  return { items: [...others, ...kept], carded, known, baseline, overCap, console: onConsole, remember };
}
