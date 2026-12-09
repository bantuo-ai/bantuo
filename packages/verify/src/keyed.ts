import { receiptsChainBreak, type ChainedEvent, type ReceiptsFile } from '@bantuo/core';

/**
 * The keyed content hash, counted. An item's `contentHash` is a hash of its text. An edge
 * that keys it (under a key only the edge holds) says so on the observation
 * (`item.observed.contentKeyed`, only ever `true`). An observation without the marker, and
 * every one written before the marker existed, holds an UNKEYED hash: someone who can guess
 * the item's text can hash the guess and find it in the log.
 *
 * This is a count and a sentence, never a finding: it changes no check, no status and no
 * exit code. It is printed only for a log that holds a marked observation or a receipt
 * (`receipt.issued`), so a log from before both reads as it always did. The marker is the
 * edge's word: nothing here, and nothing a ledger can do, shows that a marked hash is really
 * keyed. (The one finding about the marker is check 7's `UNKEYED_UNDER_RECEIPT`.)
 */
export interface KeyedCount {
  keyed: number;
  unkeyed: number;
  /** The day (UTC, `YYYY-MM-DD`) of the last one that is not keyed; absent when every one is. */
  lastUnkeyed?: string;
}

export interface ContentHashReport {
  /** The log's `item.observed` events, by whether each says `contentKeyed`. The day is the event's own (the ledger's time). */
  observations: KeyedCount;
  /**
   * With a receipts file that follows its own chains: the items the edge recorded sending, each once however many requests
   * carried it, by whether the entry says `contentKeyed`. The day is that of the last request that carried one (the edge's clock).
   * With several files: over every file that follows its own chains, each item once across them.
   */
  receiptsFile?: KeyedCount;
  /** Only when several receipts files were given: how many of them were counted in `receiptsFile`. */
  receiptsFiles?: number;
}

const dayOf = (t: string) => t.slice(0, 10);

/** The log's observations, counted. */
export function countObservations(events: readonly Pick<ChainedEvent, 'type' | 'at' | 'payload'>[]): KeyedCount {
  const n: KeyedCount = { keyed: 0, unkeyed: 0 };
  for (const e of events) {
    if (e.type !== 'item.observed') continue;
    if (e.payload['contentKeyed'] === true) n.keyed++;
    else { n.unkeyed++; n.lastUnkeyed = dayOf(e.at); }
  }
  return n;
}

/**
 * The item entries of a receipts file, counted: one item (its nonce and content hash) once. Several files (one per install
 * of the edge): one item once ACROSS them, and the day is the latest among them, whatever order the files were given in.
 */
export function countItemEntries(file: Pick<ReceiptsFile, 'rows'> | ReadonlyArray<Pick<ReceiptsFile, 'rows'>>): KeyedCount {
  const n: KeyedCount = { keyed: 0, unkeyed: 0 };
  const seen = new Set<string>();
  const files = Array.isArray(file) ? file as ReadonlyArray<Pick<ReceiptsFile, 'rows'>> : [file as Pick<ReceiptsFile, 'rows'>];
  const one = files.length === 1;
  for (const f of files) for (const row of f.rows) {
    if (row.kind !== 'post') continue;
    for (const e of row.entries) {
      if (e.type !== 'item') continue;
      const key = `${e.nonce}\n${e.contentHash}`;
      const again = seen.has(key);
      seen.add(key);
      if (e.contentKeyed === true) { if (!again) n.keyed++; continue; }
      if (!again) n.unkeyed++;
      const day = dayOf(row.sentAt);
      // One file: the day of the last such request in the file's own order (as it always was). Several: the latest day.
      if (one || n.lastUnkeyed === undefined || day > n.lastUnkeyed) n.lastUnkeyed = day;
    }
  }
  return n;
}

/**
 * The count for one run, or null when nothing is printed: the log holds neither a marked
 * observation nor a receipt. A receipts file is counted only when it follows its own chains
 * (a damaged file is used for nothing, here as in check 7).
 */
export function contentHashReport(events: readonly ChainedEvent[], file: ReceiptsFile | readonly ReceiptsFile[] | null = null): ContentHashReport | null {
  const observations = countObservations(events);
  if (observations.keyed === 0 && !events.some((e) => e.type === 'receipt.issued')) return null;
  const given: readonly ReceiptsFile[] = file === null ? [] : Array.isArray(file) ? file as readonly ReceiptsFile[] : [file as ReceiptsFile];
  const usable = given.filter((f) => { try { return receiptsChainBreak(f) === null; } catch { return false; } });
  if (usable.length === 0) return { observations };
  return { observations, receiptsFile: countItemEntries(usable), ...(given.length > 1 ? { receiptsFiles: usable.length } : {}) };
}

/** What an unkeyed hash gives away, in fixed words: of the log, and of the receipts file. */
export const UNKEYED_MEANS = 'someone who can guess an item\'s text can confirm from this log that it arrived and how it was ruled';
export const UNKEYED_MEANS_IN_FILE = 'someone who holds that file and can guess an item\'s text can confirm from it that your edge sent the item';

/** What the file's line counts, said on it: the two lines need not add up to the same items. */
export const FILE_COUNTS_WHAT = 'what your edge sent; the log may hold an older observation of the same item';

interface Words { one: string; many: string; keyedHow: string; lastHow: string; means: string; none: string }

function sentence(n: KeyedCount, w: Words): string {
  const is = (k: number) => (k === 1 ? 'is' : 'are');
  const things = (k: number) => (k === 1 ? w.one : w.many);
  if (n.keyed === 0 && n.unkeyed === 0) return w.none;
  const keyed = n.keyed === 0 ? `No ${w.one} is ${w.keyedHow}.` : `${n.keyed} ${things(n.keyed)} ${is(n.keyed)} ${w.keyedHow}.`;
  if (n.unkeyed === 0) return `${keyed} None is left unkeyed.`;
  return `${keyed} ${n.unkeyed} ${is(n.unkeyed)} not (${w.lastHow} ${n.lastUnkeyed}): for ${n.unkeyed === 1 ? 'that one' : 'those'}, ${w.means}.`;
}

/** The report's lines: one for the log, and one for the receipts file when it was counted. */
export function contentHashLines(r: ContentHashReport): string[] {
  return [
    `Content hashes: ${sentence(r.observations, { one: 'observation', many: 'observations', keyedHow: 'keyed by your edge', lastHow: 'the last on', means: UNKEYED_MEANS, none: 'There is no observation.' })}`,
    ...(r.receiptsFile
      ? [`Content hashes in your receipts file${r.receiptsFiles !== undefined ? `s (${r.receiptsFiles} counted, each item once across them; ` : ' ('}${FILE_COUNTS_WHAT}): ${sentence(r.receiptsFile, { one: 'item your edge sent', many: 'items your edge sent', keyedHow: 'keyed', lastHow: 'the last sent on', means: UNKEYED_MEANS_IN_FILE, none: r.receiptsFiles !== undefined ? 'Your receipts files record no item.' : 'Your receipts file records no item.' })}`]
      : []),
  ];
}
