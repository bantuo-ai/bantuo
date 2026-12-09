import { appendFileSync, chmodSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { excludeFromBackups, mkdirPrivate, sweepIdTime, type BackupExcluder, type BackupExclusion } from './captures.ts';

/**
 * The settled log (roadmap P3.11; design: "each listed in the settled log so the builder
 * can check it"). Two JSON lines per request the edge sends to the plane, per sweep, in a
 * file the person can read (`<dataDir>/settled/<sweepId>.jsonl`): a `sent` line holding the
 * exact body, written BEFORE the request goes out, then an `outcome` line with its status
 * (security review F8b). A body that may have left the machine is always listed, even when
 * no answer came or the process died mid-request. The seat token is never written.
 *
 * T4 P2.7: every conversation the sweep opens is listed too, as a `local` line (`thread-opened`,
 * the page's id, never a name).
 *
 * What text is in here, in the clear (review of the edge drafter, M5). It is exactly what each
 * request body held:
 *   - always: for an item that is not held, its digest (the party line, the fields, the capped
 *     spans, the 280-character excerpt); for a held item, the hold's span;
 *   - with drafting OFF (the default): nothing of a thread. No message, no summary, no quote;
 *   - with drafting ON: for a ruling that carries a draft, the draft (model text made from the
 *     conversation), the context note and the marks' quoted sources (words of the conversation,
 *     at most 280 characters each and 1,200 per ruling). Nothing else of a thread.
 *
 * So the folder is kept as the diagnostic captures are: 0700, each file 0600 (set on what is
 * already there when a sweep starts); files older than `retentionDays` (the store's own
 * limit, 90 days at most) are deleted when a sweep starts; and on macOS the folder is excluded
 * from Time Machine (`tmutil addexclusion`, the captures' code), so a backup keeps no copy
 * past that. An exclusion that fails is a warning in the run record and the summary, not a stop.
 */

export const SETTLED_DIR_MODE = 0o700;
export const SETTLED_FILE_MODE = 0o600;

export function settledRoot(dataDir: string): string {
  return join(dataDir, 'settled');
}

export interface SettledPrepared {
  /** Settled files deleted: older than the cutoff. */
  readonly purged: number;
  readonly backup: BackupExclusion;
}

/**
 * Before a sweep writes its settled log (M5): the folder exists and is 0700, every file in it
 * is 0600, files older than `cutoff` are deleted (a file's age is its sweep id's time, else
 * its modification time), and the folder is excluded from backups. Never throws for a file
 * it cannot tighten or delete: that file is left and the sweep goes on.
 */
export function prepareSettled(dataDir: string, cutoff: Date, exclude: BackupExcluder = excludeFromBackups): SettledPrepared {
  const dir = settledRoot(dataDir);
  mkdirPrivate(dir);
  let purged = 0;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      const st = statSync(file);
      if (!st.isFile()) continue;
      const made = sweepIdTime(name.replace(/\.jsonl$/, '')) ?? st.mtime;
      if (made.getTime() < cutoff.getTime()) { rmSync(file, { force: true }); purged++; continue; }
      chmodSync(file, SETTLED_FILE_MODE);
    } catch { /* left as it is */ }
  }
  return { purged, backup: exclude(dir) };
}

export interface SettledLine {
  readonly at: string;
  readonly sweepId: string;
  /** `sent`: written before the request goes out, with the body. `outcome`: after, with the status. */
  readonly phase: 'sent' | 'outcome' | 'local';
  /** `LOCAL` on a `local` line: nothing was sent; the line records something the sweep did on this machine. */
  readonly method: 'GET' | 'POST' | 'LOCAL';
  readonly path: string;
  readonly attempt: number;
  /** The HTTP status (`outcome`), or null when the request did not get an answer (and always on `sent`). */
  readonly status: number | null;
  /** The exact JSON body sent (`sent` on a POST); null otherwise. */
  readonly body: unknown;
  /** Why no answer came (`outcome`). */
  readonly error?: string;
  /** Local annotations that did not leave the machine, e.g. the Claude Code version per ruling. */
  readonly note?: Record<string, unknown>;
}

export class SettledLog {
  readonly file: string;
  readonly sweepId: string;
  private readonly now: () => Date;
  constructor(dataDir: string, sweepId: string, now: () => Date = () => new Date()) {
    this.sweepId = sweepId;
    this.now = now;
    const dir = settledRoot(dataDir);
    mkdirPrivate(dir);
    this.file = join(dir, `${sweepId}.jsonl`);
  }
  /**
   * A line for something that did not leave the machine but that the person should be able to
   * check here: a conversation the sweep opened (T4 P2.7). The page's id only, never a name.
   */
  local(what: string, note: Record<string, unknown>) {
    this.append({ phase: 'local', method: 'LOCAL', path: what, attempt: 0, status: null, body: null, note });
  }
  /** The file is made by its first line, readable by its owner only (0600). */
  append(l: Omit<SettledLine, 'at' | 'sweepId'>) {
    appendFileSync(this.file, `${JSON.stringify({ at: this.now().toISOString(), sweepId: this.sweepId, ...l })}\n`, { mode: SETTLED_FILE_MODE });
  }
}

/**
 * The settled logs written before a time (null: all of them): how many, and the newest one's
 * time (a file's time is its sweep id's, else its modification time, as for the retention).
 * For `content-hash status`: a log from before the store's hashes were keyed holds the
 * unkeyed hashes (and the spans) of what that sweep sent, until the retention deletes it.
 */
export function settledBefore(dataDir: string, before: Date | null): { files: number; newest: Date | null } {
  let files = 0;
  let newest: Date | null = null;
  let names: string[] = [];
  try { names = readdirSync(settledRoot(dataDir)); } catch { return { files, newest }; }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    try {
      const st = statSync(join(settledRoot(dataDir), name));
      if (!st.isFile()) continue;
      const made = sweepIdTime(name.replace(/\.jsonl$/, '')) ?? st.mtime;
      if (before !== null && made.getTime() >= before.getTime()) continue;
      files++;
      if (newest === null || made.getTime() > newest.getTime()) newest = made;
    } catch { /* not counted */ }
  }
  return { files, newest };
}

export function readSettled(file: string): SettledLine[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as SettledLine);
}

/** The newest settled log in a data folder, or null. Sweep ids sort by time. */
export function latestSettled(dataDir: string): string | null {
  try {
    const files = readdirSync(settledRoot(dataDir)).filter((f) => f.endsWith('.jsonl')).sort();
    return files.length ? join(settledRoot(dataDir), files[files.length - 1]!) : null;
  } catch { return null; }
}
