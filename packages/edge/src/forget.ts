import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { RefMaker } from '@bantuo/packs';
import { capturesRoot, corpusRoot } from './captures.ts';
import { settledRoot, SETTLED_FILE_MODE } from './settled-log.ts';
import { itemKey, type Store } from './store.ts';
import { X_ANSWERED_FILE } from './x-read.ts';

/**
 * Per-party keys P4, the edge's half: `bantuo-edge forget`. The plane goes first: the person erases one party there, with
 * a passkey, and gets the erased items' ids. Those ids are given to this command, which takes that party's items out of
 * this machine's own copy.
 *
 * THE GUARD: the ids are checked against the plane's own list of erased items (`GET /v1/erased`), and one id it does not
 * list stops the whole command before anything is changed. So a mistyped id never removes someone who was not erased.
 *
 * What goes: the items and every row kept per item, the party's sender pin, the entries that name them in the settled logs
 * and the run records, their entry in the answered-posts file, the kept conversations (corpus) and diagnostic captures
 * that hold them, and the store copies the key upgrade made. What stays instead: one keyed tombstone per item, so a later
 * read of the same conversation or post is not stored again. A LinkedIn conversation has several refs (its own, the one of
 * its "You:" row, its thread's): each gets a tombstone (`dmFamilyRefs`).
 *
 * ORDER: files first, the store last. The store holds what the files are searched for, so a run that stops half way can be
 * run again and finds everything it had left.
 */
export const ERASED_ROUTE = '/v1/erased';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A name shorter than this is not searched for in kept pages: it would match every page. Two characters are a whole name in
 * Chinese, Japanese or Korean, so there two are enough. */
export const FORGET_NAME_MIN = 3;
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const longEnough = (name: string) => [...name.trim()].length >= (NO_SPACES.test(name) ? 2 : FORGET_NAME_MIN);

/** A name however it was typed (`capture-threads --names`). Only a tombstone is made of it. */
export const foldedNameRef = (ref: RefMaker, name: string): string => ref('dm-name-folded', fold(name.trim()));
/** Every ref the messaging list may give one conversation (`messaging-2026-12s.ts`; a same-name group is known by its first slot, which is one of these). */
export function dmFamilyRefs(ref: RefMaker, dm: { names: readonly string[]; threads: readonly string[] }): string[] {
  return [...dm.names.flatMap((n) => [ref('dm-list', n), ref('dm-list-self', n), foldedNameRef(ref, n)]), ...dm.threads.flatMap((t) => [`dm:${t}`, `dm-self:${t}`])];
}

export class ForgetRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'ForgetRefused'; this.code = code; }
}

/** Ids as pasted from the queue page: separated by spaces, commas or lines, each once. */
export function parseItemIds(args: readonly string[]): string[] {
  const ids = [...new Set(args.flatMap((a) => a.split(/[\s,]+/)).filter(Boolean).map((s) => s.toLowerCase()))];
  const bad = ids.filter((i) => !UUID.test(i)).length;
  if (ids.length === 0) throw new ForgetRefused('NO_IDS', 'give the item ids the erase returned');
  if (bad > 0) throw new ForgetRefused('BAD_ID', `${bad} of ${ids.length} is not an item id`);
  return ids;
}

/** The plane's list, read strictly: an answer of any other shape is no list, never an empty one. */
export function erasedIdsFrom(body: unknown): Set<string> {
  const ids = (body as { itemIds?: unknown } | null)?.itemIds;
  if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string' && UUID.test(i))) throw new ForgetRefused('BAD_ANSWER', 'the plane\'s list of erased items could not be read');
  return new Set(ids as string[]);
}

export interface ForgetPlan {
  readonly ids: number;
  /** Items of these ids in the store, and ids the store holds nothing under. */
  readonly items: number;
  readonly notHeld: number;
  readonly settledFiles: number;
  readonly runFiles: number;
  readonly corpusFiles: number;
  readonly captureFiles: number;
  readonly storeCopies: number;
  /** Copies a release left (`store.sqlite.pre-*`): the pruner's, counted and left. */
  readonly releaseCopies: number;
  /** Files that could not be read or written, and links (never followed): nobody can say what they hold. As paths in the data folder. */
  readonly failed: readonly string[];
  /** Names too short to search kept pages for. */
  readonly namesNotSearched: number;
}

const has = (text: string, needles: readonly string[]) => needles.some((n) => text.includes(n));
/** One JSON value without what names a needle: a list loses the whole entry, a text becomes null, an object loses the key. */
export function without(v: unknown, needles: readonly string[]): unknown {
  if (typeof v === 'string') return has(v, needles) ? null : v;
  if (Array.isArray(v)) return v.filter((x) => !has(JSON.stringify(x) ?? '', needles));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !has(k, needles)).map(([k, x]) => [k, without(x, needles)]));
  return v;
}
/** What a path IS, a link never followed. Anything but a folder, a file or a link (a pipe, a socket) is `other`: the edge makes none. */
const what = (f: string): 'dir' | 'file' | 'link' | 'other' | 'none' => {
  try { const s = lstatSync(f); return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other'; } catch { return 'none'; }
};
const TMP = /\.forget-[0-9a-f]{16}\.tmp$/;
/** Rewritten whole beside the file, then put in its place: a stop leaves the old file or the new one. */
function replace(file: string, text: string) {
  // A new name each time, and `wx`: never written through something already there. One a stop left is removed at the next run.
  const tmp = `${file}.forget-${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: SETTLED_FILE_MODE, flag: 'wx' });
  chmodSync(tmp, SETTLED_FILE_MODE);
  renameSync(tmp, file);
}
/** A name as a whole word: "Ian" is not in "Italian". A digit is no letter: a page's text can run into the time beside it. Scripts written without spaces have no word ends, so there any place counts. */
function hasWord(text: string, name: string): boolean {
  for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
    const [a, b] = [[...text.slice(Math.max(0, i - 2), i)].at(-1) ?? '', [...text.slice(i + name.length, i + name.length + 2)][0] ?? ''];
    const letter = (c: string) => /\p{L}/u.test(c) && !NO_SPACES.test(c);
    if (!(letter(a) && !NO_SPACES.test(name[0]!)) && !(letter(b) && !NO_SPACES.test(name.at(-1)!))) return true;
  }
  return false;
}
const unescapeHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
/** Every text of a JSON value, for a search a JSON escape cannot hide a name from. */
function texts(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v !== null && typeof v === 'object') return Object.entries(v).map(([k, x]) => `${Array.isArray(v) ? '' : k}\n${texts(x)}`).join('\n');
  return '';
}

/**
 * Take the items out of the data folder, or (`apply` false) say what would go and change nothing. The caller holds the
 * sweep lock and has checked every id against the plane's list.
 */
export function forgetItems(store: Store, dataDir: string, ids: readonly string[], o: { apply: boolean; now: Date; ref: RefMaker }): ForgetPlan {
  const held = store.forgetTargets(ids);
  if (store.pendingNames([...ids, ...held.refs])) throw new ForgetRefused('REQUEST_OPEN', 'a request with one of these items is still waiting for the plane\'s answer. Run a sweep with witnessing on (`witness.enabled`), then this again');
  const failed = new Set<string>();
  const fail = (f: string) => { failed.add(relative(dataDir, f) || '.'); };
  /** What is in a folder. One that cannot be read is a failure, never an empty one. */
  const names = (dir: string) => { try { return readdirSync(dir).sort(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') fail(dir); return []; } };
  // A needle too short to be a ref or a thread id would match lines that have nothing to do with the item.
  const refs = [...ids, ...held.refs, ...held.threads, ...held.threads.map(encodeURIComponent)].filter((n) => n.length >= 8);
  const threads = held.threads.map(fold);
  // An address, a profile link and a member id are found anywhere; a name and a handle as a word (also in an encoded link).
  const hard = held.people.filter((p) => p.length >= 5).map((p) => fold(p.trim()));
  const people = held.names.filter(longEnough).map((p) => fold(p.trim()));
  const namedIn = (text: string) => {
    const t = fold(text), plain = t.replace(/%[0-9a-f]{2}/g, ' ');
    return has(t, threads) || has(t, hard) || people.some((p) => hasWord(t, p) || hasWord(plain, p));
  };

  /** Files whose lines or value name an item: rewritten without it. */
  const rewrite = (files: string[], next: (text: string) => string): number => {
    let n = 0;
    for (const f of files) {
      try {
        const text = readFileSync(f, 'utf8');
        if (!has(text, refs)) continue;
        n++;
        if (o.apply) replace(f, next(text));
      } catch { fail(f); }
    }
    return n;
  };
  /** One JSON document. What cannot be parsed but names an item is emptied: a record is worth less than the erase. */
  const json = (text: string) => { try { return `${JSON.stringify(without(JSON.parse(text), refs), null, 2)}\n`; } catch { return ''; } };
  const lines = (text: string) => text.split('\n').map((l) => {
    if (l === '' || !has(l, refs)) return l;
    try { return JSON.stringify(without(JSON.parse(l), refs)); } catch { return null; }
  }).filter((l): l is string => l !== null).join('\n');

  /** The regular files of one real folder. A link in the way is a failure (what it points at is not ours to change, and nobody searched it). */
  const real = (f: string, kind: 'dir' | 'file') => { const w = what(f); if (w === 'link') fail(f); return w === kind; };
  const cleanTmp = (dir: string) => { if (o.apply) for (const f of names(dir).filter((x) => TMP.test(x))) { try { rmSync(join(dir, f), { force: true }); } catch { fail(join(dir, f)); } } };
  cleanTmp(dataDir);
  const inDir = (dir: string, ext: RegExp) => {
    if (!real(dir, 'dir')) return [];
    cleanTmp(dir);
    return names(dir).filter((f) => ext.test(f)).map((f) => join(dir, f)).filter((f) => real(f, 'file'));
  };
  const settledFiles = rewrite(inDir(settledRoot(dataDir), /\.jsonl$/), lines);
  const runFiles = rewrite([...inDir(join(dataDir, 'runs'), /\.json$/), ...[join(dataDir, X_ANSWERED_FILE)].filter((f) => real(f, 'file'))], json);

  /** Kept pages that hold the party anywhere (a conversation list names many people): the page goes. */
  const pages = (root: string): number => {
    let n = 0;
    if ((people.length === 0 && threads.length === 0 && hard.length === 0) || !real(root, 'dir')) return n;
    for (const d of names(root)) {
      const before = n;
      for (const f of inDir(join(root, d), /\.json$/)) {
        try {
          const raw = readFileSync(f, 'utf8');
          let text = raw;
          try { text = texts(JSON.parse(raw)); } catch { /* searched as it is */ }
          if (!namedIn(text)) continue;
          n++;
          if (o.apply) rmSync(f, { force: true });
        } catch { fail(f); }
      }
      // `simulate`'s reports quote the conversations of their folder: one that names the person goes, and all of them when a page went.
      const pageWent = n > before;
      for (const f of inDir(join(root, d), /^simulate-.*\.html$/)) {
        try {
          if (!pageWent && !namedIn(unescapeHtml(readFileSync(f, 'utf8')))) continue;
          n++;
          if (o.apply) rmSync(f, { force: true });
        } catch { fail(f); }
      }
    }
    return n;
  };
  const corpusFiles = pages(corpusRoot(dataDir));
  const captureFiles = pages(capturesRoot(dataDir));

  const copies = names(dataDir).filter((f) => /^store\.pre-subkeys-.*\.sqlite$/.test(f)).map((f) => join(dataDir, f)).filter((f) => real(f, 'file'));
  if (o.apply) for (const f of copies) for (const x of [f, `${f}-wal`, `${f}-shm`]) { try { rmSync(x, { force: true }); } catch { fail(x); } }
  const releaseCopies = names(dataDir).filter((f) => /^store\.sqlite\.pre-/.test(f)).length;

  // Last, and only when every file was dealt with: the store holds what the files are searched for.
  if (o.apply && failed.size === 0) store.forget(held.keys, o.now, dmFamilyRefs(o.ref, held.dm).map((r) => itemKey('linkedin', r)));
  return { ids: ids.length, items: held.keys.length, notHeld: held.notHeld, settledFiles, runFiles, corpusFiles, captureFiles, storeCopies: copies.length, releaseCopies, failed: [...failed], namesNotSearched: held.names.filter((p) => !longEnough(p)).length };
}

export function forgetText(p: ForgetPlan, applied: boolean): string {
  const verb = applied ? 'removed' : 'would be removed';
  return [
    `${p.items} item(s) and everything kept with them ${applied && p.failed.length > 0 ? 'NOT removed yet' : verb}, for ${p.ids} id(s) the plane erased`,
    `  settled logs cleaned: ${p.settledFiles}; run records and answered posts cleaned: ${p.runFiles}`,
    `  kept conversations ${verb}: ${p.corpusFiles}; captures ${verb}: ${p.captureFiles} (every page that names the person, also another person's)`,
    `  store copies of the key upgrade ${verb}: ${p.storeCopies}`,
    ...(p.notHeld > 0 ? [`  ${p.notHeld} id(s) are not in this store: they were removed before, aged out, or changed since they were last sent. Run this again after the next sweep`] : []),
    ...(p.releaseCopies > 0 ? [`  ${p.releaseCopies} store copy(ies) made at releases still hold what they held: they are deleted 30 days after they were made, the newest one is kept`] : []),
    ...(p.namesNotSearched > 0 ? [`  ${p.namesNotSearched} name(s) are too short to search kept pages for: look through corpus/ and captures/ yourself`] : []),
    ...(p.failed.length > 0 ? [`  ${p.failed.length} file(s) COULD NOT be read or changed, or are links (never followed)${applied ? ', so the store was left as it is. Fix or move them and run this again' : ''}:`, ...p.failed.map((f) => `    ${f}`)] : []),
    ...(applied ? [] : ['Nothing was changed. Run it without --check to do it.']),
    '',
  ].join('\n');
}
