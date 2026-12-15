import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CaptureOnlyKind, PageRead } from '@bantuo/packs';

/**
 * Diagnostic capture (founder's call, 2026-12-02): for patching the pack when LinkedIn
 * changes a page layout, a sweep can keep the pages it read, on this machine only.
 *
 *   - On per run only: `bantuo-edge sweep --capture`. Never from the config (the config
 *     schema is strict and has no such key), never by default. A scheduled sweep must not pass
 *     the flag.
 *   - Each page read (`pageText`, `navigateResult`, `links`) is written as JSON to
 *     `<dataDir>/captures/<sweepId>/<pageId>.json`: folders 0700, files 0600, with a
 *     README.txt saying what the folder is and when it will be deleted.
 *   - Never sent anywhere: nothing here talks to the plane, and the run record holds only the
 *     folder's path and its page count.
 *   - Deleted once older than 48 hours by every sweep at its start and by every
 *     `bantuo-edge captures` listing (second security review, 12/2, F15), or all at once with
 *     `bantuo-edge captures --delete`.
 *   - Excluded from backups where possible (F15): on macOS the captures folder is marked with
 *     `tmutil addexclusion` (run without a shell) each time a capture is made, so Time Machine
 *     keeps no copy past the 48 hours. Best effort: a failure does not stop the sweep, and it
 *     is recorded in the run record and said in the summary. Other systems: not attempted.
 */

export const CAPTURE_TTL_MS = 48 * 3600e3;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export function capturesRoot(dataDir: string): string {
  return join(dataDir, 'captures');
}

/** A sweep id's time (`20261202T083400Z-ab12cd`), or null when the name is not one. */
export function sweepIdTime(name: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]{6}$/.exec(name);
  if (!m) return null;
  const t = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  return Number.isNaN(t) ? null : new Date(t);
}

/** A page id as a file name (`thread:<id>` has a colon). */
export function captureFileName(pageId: string): string {
  return `${pageId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'page'}.json`;
}

/** Whether the captures folder was excluded from backups: `excluded`, `failed` (with why), or `not-macos` (not attempted). */
export type BackupExclusion = { readonly status: 'excluded' } | { readonly status: 'not-macos' } | { readonly status: 'failed'; readonly detail: string };
export type BackupExcluder = (dir: string) => BackupExclusion;

/** Mark a folder excluded from Time Machine (macOS), via execFile with no shell. Never throws. */
export const excludeFromBackups: BackupExcluder = (dir) => {
  if (process.platform !== 'darwin') return { status: 'not-macos' };
  try {
    execFileSync('/usr/bin/tmutil', ['addexclusion', dir], { stdio: 'ignore', timeout: 15_000 });
    return { status: 'excluded' };
  } catch (e) {
    return { status: 'failed', detail: String((e as Error).message ?? e).replace(/\s+/g, ' ').slice(0, 200) };
  }
};

/** Make a folder only its owner can enter (0700), and set that mode on one that exists. */
export function mkdirPrivate(dir: string) {
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE); // the umask may have widened or narrowed what mkdir made
}

/** Write a file only its owner can read (0600). */
export function writePrivate(file: string, text: string) {
  writeFileSync(file, text, { mode: FILE_MODE });
  chmodSync(file, FILE_MODE);
}

/**
 * 12/12, the thread-pane-text probe (`sweep --capture` only, on a page read structure first):
 * the page text the reader took right after the navigate, before the structure, as every read
 * did before 12/12 (`null`: the reader returned none). `pageText` in the same file is the text
 * read after the structure, the one the parser used. Same privacy as the rest of the file.
 */
export interface CaptureProbes { readonly textBeforeLinks: string | null; /** Fix round 2: the `read_page` calls the bounded wait took (the structure kept is the last good one). */ readonly structureReads?: number }

/** A capture-only page kept in a capture folder (C4-1, C5-1): its file there and what it is. */
export interface CaptureOnlyFile { readonly file: string; readonly kind: CaptureOnlyKind }

/** The README's words for each capture-only kind. */
const CAPTURE_ONLY_WHAT: Record<CaptureOnlyKind, string> = {
  post: 'a post, loaded at one comment\'s own address (from its notification card\'s own link); it holds the post and every comment the page showed, by anyone',
  profile: 'an inviter\'s profile page, loaded from their invitation card\'s own profile link; LinkedIn may show them that you viewed it',
};

/** The README's section on the capture-only pages (C4-1, C5-1): empty when there are none. */
function captureOnlySection(files: readonly CaptureOnlyFile[]): string[] {
  if (!files.length) return [];
  return [
    'Capture-only pages (reads.captureNewPages, with --capture): pages Bantuo does not read in',
    'a normal sweep. They were loaded only to be kept here, to fit a parser that does not exist',
    'yet. They were not parsed into items, not sent to the Bantuo plane, and not shown to any',
    'model except the reader that loaded them:',
    ...files.map((f) => `  ${f.file}: ${CAPTURE_ONLY_WHAT[f.kind]}`),
    '',
  ];
}

export function captureReadme(sweepId: string, created: Date, captureOnly: readonly CaptureOnlyFile[] = []): string {
  const until = new Date(created.getTime() + CAPTURE_TTL_MS);
  return [
    'Bantuo edge: diagnostic capture',
    '',
    `Sweep ${sweepId} was run with --capture, so it kept the pages it read in this folder:`,
    'one JSON file per page, holding the page text, the page structure (when read) and the',
    'navigate result, exactly as the reader\'s tools returned them. They hold other people\'s',
    'names and messages. A conversation page also holds `probes.textBeforeLinks`: a second',
    'page text, read before the structure, kept only to compare with the first.',
    '',
    'They exist only on this machine, readable only by you, to fit the parsers to a changed',
    'LinkedIn layout. Nothing in this folder was sent to the Bantuo plane or anywhere else.',
    'On macOS this folder is excluded from Time Machine backups (tmutil addexclusion).',
    'Read the structure; never copy the content into code, fixtures or tickets. An agent asked',
    'to read a capture sends its text to the model API it runs on.',
    '',
    ...captureOnlySection(captureOnly),
    `This folder is deleted by the first sweep or \`bantuo-edge captures\` listing after`,
    `${until.toISOString()} (48 hours after it was made). To delete every capture now:`,
    'bantuo-edge captures --delete',
    '',
  ].join('\n');
}

/** One sweep's capture folder: made on the first page written. */
export class Capture {
  readonly root: string;
  readonly dir: string;
  pages = 0;
  /** Set when the folder is made: whether the captures folder was excluded from backups. */
  backup?: BackupExclusion;
  private made = false;
  /** The capture-only pages written so far (C4-1, C5-1): the README names each. */
  private readonly captureOnly: CaptureOnlyFile[] = [];
  private readonly sweepId: string;
  private readonly created: Date;
  private readonly exclude: BackupExcluder;
  constructor(dataDir: string, sweepId: string, created: Date, exclude: BackupExcluder = excludeFromBackups) {
    this.sweepId = sweepId;
    this.created = created;
    this.exclude = exclude;
    this.root = capturesRoot(dataDir);
    this.dir = join(this.root, sweepId);
  }
  /** Keep one page read. `captureOnly`: the page is a capture-only page (C4-1, C5-1), and the README is written again to name it. */
  write(pageId: string, read: PageRead, captureOnly?: CaptureOnlyKind, probes?: CaptureProbes) {
    if (!this.made) {
      mkdirPrivate(this.root);
      this.backup = this.exclude(this.root); // before any page is written into it
      mkdirPrivate(this.dir);
      writePrivate(join(this.dir, 'README.txt'), captureReadme(this.sweepId, this.created));
      this.made = true;
    }
    const rec = { pageId, pageText: read.pageText, navigateResult: read.navigateResult ?? null, links: read.links ?? null, ...(probes ? { probes } : {}) };
    const file = captureFileName(pageId);
    writePrivate(join(this.dir, file), `${JSON.stringify(rec, null, 2)}\n`);
    this.pages++;
    if (captureOnly !== undefined) {
      this.captureOnly.push({ file, kind: captureOnly });
      writePrivate(join(this.dir, 'README.txt'), captureReadme(this.sweepId, this.created, this.captureOnly));
    }
  }
}

export interface CaptureEntry {
  readonly path: string;
  /** When it was made: from the sweep id, else the folder's modification time. */
  readonly created: Date;
  readonly ageMs: number;
  readonly pages: number;
}

/** Every capture folder, oldest first. Names, times and counts only: no content is read. */
export function listCaptures(dataDir: string, now: Date): CaptureEntry[] {
  const root = capturesRoot(dataDir);
  if (!existsSync(root)) return [];
  const out: CaptureEntry[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    const created = sweepIdTime(name) ?? st.mtime;
    let pages = 0;
    if (st.isDirectory()) {
      try { pages = readdirSync(path).filter((f) => f.endsWith('.json')).length; } catch { /* unreadable: counted as 0 */ }
    }
    out.push({ path, created, ageMs: now.getTime() - created.getTime(), pages });
  }
  return out.sort((a, b) => a.created.getTime() - b.created.getTime());
}

/** Delete capture folders older than 48 hours. Returns the paths deleted. */
export function deleteExpiredCaptures(dataDir: string, now: Date): string[] {
  const gone: string[] = [];
  for (const c of listCaptures(dataDir, now)) {
    if (c.ageMs <= CAPTURE_TTL_MS) continue;
    rmSync(c.path, { recursive: true, force: true });
    gone.push(c.path);
  }
  return gone;
}

/** Delete every capture now. Returns the paths deleted. */
export function deleteAllCaptures(dataDir: string, now: Date): string[] {
  const all = listCaptures(dataDir, now).map((c) => c.path);
  for (const p of all) rmSync(p, { recursive: true, force: true });
  return all;
}

export function formatAge(ms: number): string {
  const h = Math.max(0, ms) / 3600e3;
  return h < 1 ? `${Math.round(h * 60)}m` : `${h.toFixed(1)}h`;
}

// ── The thread corpus (`bantuo-edge capture-threads`, founder 12/13) ─────────────────────────
//
// A batch of past conversations kept on this machine to replay the thread reader against
// (`replay-threads`), until a date the person chose (`--keep-until`, at most 30 days ahead).
// Same privacy as a capture (0700/0600, never sent, excluded from backups where possible); its
// own retention: deleted by the first sweep or `captures` listing after its keep-until date. A
// folder that cannot say its date (no manifest, a broken one, a date past the cap) is held to
// the cap from when it was made: never kept longer than that. The 48-hour captures are untouched.

/** The most days ahead `--keep-until` may name. */
export const CORPUS_KEEP_MAX_DAYS = 30;
const DAY_MS = 86400e3;

export function corpusRoot(dataDir: string): string {
  return join(dataDir, 'corpus');
}

/** The manifest file in a corpus folder. */
export const CORPUS_MANIFEST = 'corpus.json';
export const CORPUS_KIND = 'bantuo-thread-corpus';
export interface CorpusManifest {
  readonly kind: typeof CORPUS_KIND;
  readonly version: 1;
  readonly created: string;
  /** The date the person gave (`YYYY-MM-DD`, local calendar). */
  readonly keepUntil: string;
  /** When it is deleted: the local midnight that ends `keepUntil`. */
  readonly expiresAt: string;
  readonly conversations: number;
}

/** `YYYY-MM-DD` as the local midnight that ENDS that day, or null when it is no real date. */
export function endOfLocalDay(date: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const start = new Date(y, mo - 1, d);
  if (start.getFullYear() !== y || start.getMonth() !== mo - 1 || start.getDate() !== d) return null;
  return new Date(y, mo - 1, d + 1);
}

/**
 * `--keep-until`: REQUIRED (no default), a real `YYYY-MM-DD` date, today at the earliest and at
 * most `CORPUS_KEEP_MAX_DAYS` local calendar days ahead. A refusal says why.
 */
export function parseKeepUntil(value: string | undefined, now: Date): { ok: true; keepUntil: string; expiresAt: Date } | { ok: false; why: string } {
  if (value === undefined) return { ok: false, why: `--keep-until YYYY-MM-DD is required: the date until which the corpus is kept, at most ${CORPUS_KEEP_MAX_DAYS} days ahead. There is no default` };
  const expiresAt = endOfLocalDay(value);
  if (!expiresAt) return { ok: false, why: '--keep-until must be a real date written YYYY-MM-DD' };
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (expiresAt.getTime() <= today.getTime()) return { ok: false, why: '--keep-until is in the past' };
  const last = new Date(today.getFullYear(), today.getMonth(), today.getDate() + CORPUS_KEEP_MAX_DAYS + 1);
  if (expiresAt.getTime() > last.getTime()) return { ok: false, why: `--keep-until is more than ${CORPUS_KEEP_MAX_DAYS} days ahead` };
  return { ok: true, keepUntil: value, expiresAt };
}

export interface CorpusEntry {
  readonly path: string;
  readonly created: Date;
  /** When it is deleted: its keep-until's end, never later than `CORPUS_KEEP_MAX_DAYS` + 1 days after `created`. */
  readonly expiresAt: Date;
  /** The keep-until date its manifest says, or null when that could not be read. */
  readonly keepUntil: string | null;
  readonly conversations: number;
}

/** Every corpus folder, oldest first. Reads each manifest only: no conversation is read. */
export function listCorpora(dataDir: string): CorpusEntry[] {
  const root = corpusRoot(dataDir);
  if (!existsSync(root)) return [];
  const out: CorpusEntry[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    const created = (name.startsWith('threads-') ? sweepIdTime(name.slice('threads-'.length)) : null) ?? st.mtime;
    // The cap: whatever the manifest says, never kept past it.
    const cap = new Date(created.getTime() + (CORPUS_KEEP_MAX_DAYS + 1) * DAY_MS);
    let expiresAt = cap;
    let keepUntil: string | null = null;
    let conversations = 0;
    if (st.isDirectory()) {
      try {
        const m = JSON.parse(readFileSync(join(path, CORPUS_MANIFEST), 'utf8')) as Partial<CorpusManifest>;
        const end = typeof m.keepUntil === 'string' ? endOfLocalDay(m.keepUntil) : null;
        if (m.kind === CORPUS_KIND && end) { keepUntil = m.keepUntil!; expiresAt = end.getTime() < cap.getTime() ? end : cap; }
      } catch { /* no readable manifest: held to the cap */ }
      try { conversations = readdirSync(path).filter((f) => /^\d+\.json$/.test(f)).length; } catch { /* unreadable: 0 */ }
    }
    out.push({ path, created, expiresAt, keepUntil, conversations });
  }
  return out.sort((a, b) => a.created.getTime() - b.created.getTime());
}

/** Delete every corpus folder whose keep-until date (or cap) has passed. Returns the paths deleted. */
export function deleteExpiredCorpora(dataDir: string, now: Date): string[] {
  const gone: string[] = [];
  for (const c of listCorpora(dataDir)) {
    if (now.getTime() < c.expiresAt.getTime()) continue;
    rmSync(c.path, { recursive: true, force: true });
    gone.push(c.path);
  }
  return gone;
}
