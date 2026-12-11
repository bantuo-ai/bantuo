import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { join } from 'node:path';

/**
 * One sweep at a time per data folder (second look of 12/4, E6; changed twice the same day
 * after the reviews of #11524). Two sweeps over one store (the schedule's and an attended one,
 * or two attended) each read the pages, each take pacing slots and each post; the second can
 * observe an outcome from a state the first is half-way through writing. So a sweep takes an
 * exclusive lock file in its data folder before it touches anything there, and gives it back
 * when it ends. Everything that reads a page or writes the store runs inside `sweep()`: the
 * CLI's `sweep`, `sweep --capture` and the baseline replay (a step of the sweep; it has no
 * entry of its own). The CLI's `captures` commands, which delete in the data folder, take it too.
 *
 * The file is made with `O_EXCL` (`wx`): of two processes, one makes it. It holds the holder's
 * pid, that PROCESS's start time (as `ps` gives it), when the lock was taken and a random
 * token. It is written once and NEVER rewritten.
 *
 * WHO holds a lock is a process, and a lock that can be read is stale only when that process
 * is provably gone:
 *   - `dead-pid`     its pid names no running process (killed, the machine restarted);
 *   - `pid-reused`   its pid names a running process whose start time is not the one in the
 *                    lock: another process got the number.
 * NOTHING ELSE makes a readable lock stale: not its age (a sweep that slept with the machine,
 * or ran long, is still running), and not its dates (a `startedAt` after the reader's clock is
 * a clock that moved, and says nothing about the process: third round, A). If the start time
 * of a live pid cannot be read, the lock is held.
 *
 * PROGRESS. The holder says it is at work at each page read by writing a BEAT file beside the
 * lock, named by its token (`sweep.lock.beat-<token>`). Only the holder writes that name, so a
 * beat never overwrites anything of another sweep, whatever happens to the lock meanwhile
 * (third round, C: an earlier build rewrote the lock itself by check-then-rename, which could
 * replace a new holder's lock made in between). Each beat first checks that the lock still
 * carries the holder's token and says so: a sweep whose lock was removed (`unlock --force`) or
 * taken notices at its next check and stops (`lock-lost`). The checks: before each page read,
 * each model step, each post and each store-writing stage, and again as soon as each reader
 * or model step RETURNS, before its result is stored or posted (a result that came back to a
 * sweep without its lock is discarded).
 * What remains (wording corrected after the reviews of #11524): the checks are points, not a
 * hold. A sweep whose lock is forced away goes on to the end of what it is doing: the REST OF
 * ITS CURRENT STEP (a reader or model step can run for minutes; nothing looks at the lock
 * while it runs, and a reader in it goes on reading its page), and, when the lock goes after
 * a check instead, the store writes and the post that follow that check up to the next one.
 * For that long there is no lock to stop a second sweep started meanwhile, and both may write
 * the store. The window needs a forced unlock to open at all. It is narrowed by the check
 * after each step; it is not closed.
 *
 * The beat is written to a temp file of the holder's own name (`sweep.lock.beat-<token>.tmp`)
 * and renamed. That temp file is never opened through a link: whatever is left at its path is
 * unlinked first (a symlink goes as a link, its target is not touched), and the file is then
 * made exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`, mode 0600). If it cannot be made that
 * way, the beat is skipped: a missed beat only makes the holder look quieter than it is.
 *
 * A holder that is alive and has read no page for a long time may be hung: that is SAID (the
 * refusal's message gives how long the lock has been held and how long since its last beat),
 * never acted on. Nothing here ends a process. A hung sweep is cleared by the person: end the
 * process, or `bantuo-edge unlock --force` (`unlockSweepLock`).
 *
 * A path that cannot be read as a lock AT ALL (not valid JSON of a lock, a directory, a
 * symlink, which is never followed) is held while it is fresh, by ITS OWN mtime (`lstat`), and
 * stale once that is older than `LOCK_STALE_MS` (`unreadable-old`). Never a guess that it is
 * safe to go on, and never refused for ever.
 *
 * Taking over is a rename of the stale path, which only one process can do; the taker then
 * checks that what it moved away IS the stale thing it looked at, and puts it back if another
 * sweep had taken the lock in between. Release removes the file only while it still holds this
 * sweep's token.
 */

export const LOCK_FILE = 'sweep.lock';
/**
 * How old (by its own mtime) a path that cannot be read as a lock must be before it is taken
 * over; and how long a live holder may go without a beat before a refusal's message says it
 * may be hung. Never a limit on a live holder's lock.
 */
export const LOCK_STALE_MS = 6 * 3600e3;
/** An empty `sweep.lock.stale-*` folder left by a takeover is removed once it is this old. */
export const STALE_ASIDE_MS = 24 * 3600e3;
/** The code of a command that did not run because a sweep holds the lock. */
export const SWEEP_LOCKED = 'SWEEP_LOCKED';
/** The code of a sweep that stopped because its lock was removed or taken while it ran. */
export const SWEEP_LOCK_LOST = 'SWEEP_LOCK_LOST';

export interface LockHolder {
  readonly pid: number;
  /** The holder process's start time as `ps -o lstart=` prints it (C locale, UTC), or null when it could not be read. */
  readonly procStart: string | null;
  readonly startedAt: string;
  readonly token: string;
}

export type StaleReason = 'dead-pid' | 'pid-reused' | 'unreadable-old';

export interface LockDeps {
  readonly alive?: (pid: number) => boolean;
  /** A process's start time, or null when it cannot be read. */
  readonly procStart?: (pid: number) => string | null;
  readonly pid?: number;
  /** Test seam: called after a stale lock was looked at and before it is moved away. */
  readonly beforeTakeover?: () => void;
}

/** What a refusal knows of the holder: `refreshedAt` is its last beat (the lock's own time before the first); `identified` is whether the lock holds the process's start time. */
export interface HolderInfo { readonly pid: number; readonly startedAt: string; readonly refreshedAt: string; readonly identified: boolean }
export type HeldLock = { readonly ok: false; readonly code: typeof SWEEP_LOCKED; readonly file: string; /** The holder, when the file could be read as a lock. */ readonly holder?: HolderInfo };
export type SweepLock =
  | {
    readonly ok: true; readonly file: string; /** A stale lock was taken over: why. */ readonly tookOver?: StaleReason;
    /**
     * Say that the holder is at work (called before each page read, model step, post and store-writing stage, and after each step returns), and learn whether
     * the lock is still this holder's: FALSE when the lock file is gone or carries another token. Never throws.
     */
    readonly refresh: (at: Date) => boolean;
    readonly release: () => void;
  }
  | HeldLock;

/** Whether a pid names a running process (`EPERM`: it does, under another user). */
export function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * When a process started, as `ps` says it, in one form whatever the caller's locale and zone
 * (the schedule and a terminal may differ in both). Null: no such process, or `ps` could not
 * be run. Two different processes that had the same pid do not share this (to the second).
 */
export function processStart(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  for (const bin of ['/bin/ps', 'ps']) {
    try {
      const r = spawnSync(bin, ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env['PATH'] ?? '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' } });
      if (r.error) continue;
      const out = (r.stdout ?? '').trim().replace(/\s+/g, ' ');
      return r.status === 0 && out !== '' && out.length <= 64 ? out : null;
    } catch { /* try the next */ }
  }
  return null;
}

function parseHolder(text: string): LockHolder | null {
  try {
    const o = JSON.parse(text) as Partial<LockHolder> | null;
    if (!o || typeof o !== 'object' || typeof o.pid !== 'number' || typeof o.startedAt !== 'string' || typeof o.token !== 'string') return null;
    if (!Number.isSafeInteger(o.pid) || o.pid <= 0 || !Number.isFinite(Date.parse(o.startedAt)) || !/^[0-9a-f]{16,64}$/.test(o.token)) return null;
    const procStart = typeof o.procStart === 'string' && o.procStart !== '' ? o.procStart : null;
    return { pid: o.pid, procStart, startedAt: o.startedAt, token: o.token };
  } catch { return null; }
}

/**
 * Why a readable lock is stale, or null when it is held. Only the holder PROCESS decides: gone,
 * or another process under its pid. Never the lock's age, never its dates.
 */
export function staleHolder(h: Pick<LockHolder, 'pid' | 'procStart'>, alive: (pid: number) => boolean = pidAlive, procStart: (pid: number) => string | null = processStart): 'dead-pid' | 'pid-reused' | null {
  if (!alive(h.pid)) return 'dead-pid';
  const current = procStart(h.pid);
  // The start time in the lock or the live one could not be read: nothing proves another process. Held.
  if (h.procStart === null || current === null) return null;
  return current === h.procStart ? null : 'pid-reused';
}

/** What stands at the lock's path, without following a symlink. */
type Seen =
  | { readonly kind: 'none' }
  | { readonly kind: 'lock'; readonly text: string; readonly holder: LockHolder }
  /** Not a lock: not a regular file, not readable, not valid. `text` when it is a regular file that was read. */
  | { readonly kind: 'unreadable'; readonly text?: string; readonly ino: number; readonly mtimeMs: number; readonly isDir: boolean };

function look(file: string): Seen {
  let st: Stats;
  try { st = lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'none' }; throw e; }
  const other = (text?: string): Seen => ({ kind: 'unreadable', ...(text !== undefined ? { text } : {}), ino: st.ino, mtimeMs: st.mtimeMs, isDir: st.isDirectory() });
  if (!st.isFile()) return other();
  let text: string;
  try {
    // Never through a symlink put there between the two calls.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  } catch { return other(); }
  const holder = parseHolder(text);
  // Third round, A: whatever parses as a lock IS a lock, whatever its dates. Its holder process decides, nothing else.
  return holder ? { kind: 'lock', text, holder } : other(text);
}

/** Why what stands at the path is stale, or null when it is held. A readable lock: by its holder process ONLY. Anything else: by its own age. */
function staleSeen(seen: Exclude<Seen, { kind: 'none' }>, deps: Pick<LockDeps, 'alive' | 'procStart'>): StaleReason | null {
  if (seen.kind === 'lock') return staleHolder(seen.holder, deps.alive ?? pidAlive, deps.procStart ?? processStart);
  return Date.now() - seen.mtimeMs > LOCK_STALE_MS ? 'unreadable-old' : null;
}

const beatFile = (file: string, token: string) => `${file}.beat-${token}`;

/** The holder's last beat: the time in its beat file, or the lock's own time when there is none (or it cannot be read). */
function lastBeat(file: string, h: LockHolder): string {
  try {
    const t = readFileSync(beatFile(file, h.token), 'utf8').trim();
    return Number.isFinite(Date.parse(t)) && t.length <= 40 ? new Date(Date.parse(t)).toISOString() : h.startedAt;
  } catch { return h.startedAt; }
}

const infoOf = (file: string, h: LockHolder): HolderInfo => ({ pid: h.pid, startedAt: h.startedAt, refreshedAt: lastBeat(file, h), identified: h.procStart !== null });

/**
 * Move a stale path away and remove it. True when it is gone and was the thing looked at. False:
 * something else stood there by then (another sweep's fresh lock), which was put back.
 */
function clearStale(file: string, seen: Exclude<Seen, { kind: 'none' }>, token: string, beforeTakeover?: () => void): boolean {
  beforeTakeover?.();
  const aside = `${file}.stale-${token}`;
  try { renameSync(file, aside); } catch { return false; }
  let same = false;
  try {
    const st = lstatSync(aside);
    same = seen.text !== undefined ? st.isFile() && readFileSync(aside, 'utf8') === seen.text : st.ino === (seen as { ino: number }).ino && !st.isFile();
  } catch { same = false; }
  if (!same) {
    // Another sweep took the lock between the look and the rename: it is theirs. Put it back unless a third is there already.
    try { linkSync(aside, file); unlinkSync(aside); } catch {
      try { if (!existsSync(file)) renameSync(aside, file); else unlinkSync(aside); } catch { /* left aside: nothing is deleted by guess */ }
    }
    return false;
  }
  try {
    // A symlink is removed as a link (its target is never touched); a directory only when it is empty (else it stays aside).
    if (seen.kind === 'unreadable' && seen.isDir) rmdirSync(aside); else unlinkSync(aside);
  } catch { /* stays aside, out of the lock's way */ }
  // The stale holder's beat goes with its lock.
  if (seen.kind === 'lock') { try { unlinkSync(beatFile(file, seen.holder.token)); } catch { /* none */ } }
  return true;
}

/**
 * What a new holder tidies in the data folder, holding the lock: beats of other tokens (their
 * holders are gone: this sweep has the lock), and `sweep.lock.stale-*` FOLDERS that are empty
 * and older than a day (a takeover of a folder at the lock's path that could not be removed
 * then). A folder with content is never touched. Never throws.
 */
function tidy(dataDir: string, file: string, token: string): void {
  let names: string[];
  try { names = readdirSync(dataDir); } catch { return; }
  for (const name of names) {
    const path = join(dataDir, name);
    try {
      if (name.startsWith(`${LOCK_FILE}.beat-`) && path !== beatFile(file, token)) { if (lstatSync(path).isFile()) unlinkSync(path); continue; }
      if (!name.startsWith(`${LOCK_FILE}.stale-`)) continue;
      const st = lstatSync(path);
      // `rmdir` removes an EMPTY folder only: one with content fails here and stays.
      if (st.isDirectory() && Date.now() - st.mtimeMs > STALE_ASIDE_MS) rmdirSync(path);
    } catch { /* left as it is */ }
  }
}

/** The data folder's mode (GAP-195): only its owner may enter it. */
export const DATA_DIR_MODE = 0o700;

/**
 * Take every group and other bit off a folder; the owner's bits are left as they are (a folder its owner made read-only
 * stays read-only: this tightens, it never widens). Never throws: a folder it cannot change is left.
 */
export function tightenDir(dir: string): void {
  try {
    const m = statSync(dir).mode & 0o777;
    if ((m & 0o077) !== 0) chmodSync(dir, m & 0o700);
  } catch { /* left as it is */ }
}

/**
 * Take the sweep lock of a data folder, or say who holds it. Never throws for a held lock;
 * throws only when the folder cannot be written at all (as the sweep's own first write would).
 */
export function acquireSweepLock(dataDir: string, now: Date, deps: LockDeps = {}): SweepLock {
  // GAP-195: the data folder (the store, the settled logs, the run records) is its owner's only: 0700, an existing one tightened.
  mkdirSync(dataDir, { recursive: true, mode: DATA_DIR_MODE });
  tightenDir(dataDir);
  const file = join(dataDir, LOCK_FILE);
  const pid = deps.pid ?? process.pid;
  const mine: LockHolder = { pid, procStart: (deps.procStart ?? processStart)(pid), startedAt: now.toISOString(), token: randomBytes(16).toString('hex') };
  const beat = beatFile(file, mine.token);
  const make = (): boolean => {
    let fd: number;
    try { fd = openSync(file, 'wx', 0o600); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
    try { writeSync(fd, `${JSON.stringify(mine)}\n`); } finally { closeSync(fd); }
    return true;
  };
  const isMine = (): boolean => { try { const s = look(file); return s.kind === 'lock' && s.holder.token === mine.token; } catch { return false; } };
  const release = () => {
    try { unlinkSync(beat); } catch { /* none written */ }
    try { if (isMine()) unlinkSync(file); } catch { /* gone already */ }
  };
  const refresh = (at: Date): boolean => {
    // The lock is not ours any more: say so, and write nothing.
    if (!isMine()) return false;
    try {
      // Only this holder writes this name (it holds the token), so nothing of another sweep can be overwritten.
      // NEVER through a link (follow-up to the reviews of #11524): a symlink planted at the temp path got the timestamp
      // written into its target. Whatever is left there is unlinked (a link goes as a link), and the file is then made
      // exclusively without following: if something stands there all the same, the open fails and this beat is skipped.
      const tmp = `${beat}.tmp`;
      try { unlinkSync(tmp); } catch { /* nothing there, or not something unlink removes: the exclusive open decides */ }
      const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeSync(fd, `${at.toISOString()}\n`); } finally { closeSync(fd); }
      renameSync(tmp, beat);
    } catch { /* a beat that fails changes nothing: the lock stands as it was */ }
    // Again after the write: a lock removed or taken meanwhile is noticed now, not at the next beat.
    return isMine();
  };
  const got = (tookOver?: StaleReason): SweepLock => { tidy(dataDir, file, mine.token); return { ok: true, file, ...(tookOver ? { tookOver } : {}), refresh, release }; };
  if (make()) return got();

  const seen = look(file);
  // Released between the two calls: one more try, and no more.
  if (seen.kind === 'none') return make() ? got() : { ok: false, code: SWEEP_LOCKED, file };
  const held: HeldLock = { ok: false, code: SWEEP_LOCKED, file, ...(seen.kind === 'lock' ? { holder: infoOf(file, seen.holder) } : {}) };
  const why = staleSeen(seen, deps);
  if (why === null) return held;
  if (!clearStale(file, seen, mine.token, deps.beforeTakeover)) return held;
  return make() ? got(why) : held;
}

const span = (ms: number): string => {
  const min = Math.max(0, Math.floor(ms / 60_000));
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
};

/**
 * The one line a refused command prints (the sweep's `stop`, the CLI's error): who holds the
 * lock, for how long, and how long since the holder's last beat. A holder silent for more
 * than `LOCK_STALE_MS` may be hung: the line says so and what the person can do. A lock that
 * holds no process start time (`ps` could not be read when it was made) cannot tell its
 * holder from another program that got the pid since: the line then never says to end that
 * process (third round, D). Counts and times only.
 */
export function lockedMessage(lock: HeldLock, now: Date, what = 'this sweep read nothing, posted nothing and changed nothing'): string {
  const h = lock.holder;
  if (!h) return `${SWEEP_LOCKED}: something holds this data folder's lock and it could not be read as a lock; ${what}. A file that cannot be read is taken over once it is six hours old; \`bantuo-edge unlock\` says what it is`;
  const heldMs = now.getTime() - Date.parse(h.startedAt);
  const quietMs = now.getTime() - Date.parse(h.refreshedAt);
  const hung = quietMs > LOCK_STALE_MS;
  const head = `${SWEEP_LOCKED}: another sweep holds this data folder's lock (pid ${h.pid}, held for ${span(heldMs)} since ${h.startedAt}, last page read ${span(quietMs)} ago); ${what}. `;
  if (!h.identified) {
    return head + `${hung ? 'THE HOLDER HAS READ NO PAGE FOR OVER SIX HOURS AND MAY BE HUNG, OR GONE. ' : ''}This lock recorded no process start time, so pid ${h.pid} may by now belong to ANOTHER PROGRAM: do not end a process on this lock's word. `
      + 'If a sweep is running, wait for it; if none is, `bantuo-edge unlock --force` removes the lock';
  }
  return head + (hung
    ? 'THE HOLDER HAS READ NO PAGE FOR OVER SIX HOURS AND MAY BE HUNG. It is not ended and its lock is not taken while its process is alive: end that process yourself, or run `bantuo-edge unlock --force`'
    : 'Run it again when that one has ended; a lock whose process is gone is taken over by the next sweep');
}

/** The line that says a running sweep's lock is no longer its own (the sweep's `stop` line). */
export const LOCK_LOST_MESSAGE = `${SWEEP_LOCK_LOST}: this sweep's lock on the data folder was removed or taken while it ran (\`bantuo-edge unlock --force\`, or another sweep took it); it stopped at once: no further page was read, nothing more was posted, and what it had not yet stored is left for the next sweep`;

export type UnlockResult =
  | { readonly status: 'none' }
  | { readonly status: 'removed'; readonly why: StaleReason | 'forced' }
  | { readonly status: 'held'; readonly lock: HeldLock; /** `alive`: the holder's process is running. `fresh`: the path is not a lock and is not old. */ readonly why: 'alive' | 'fresh' };

/**
 * Remove the sweep lock by hand (`bantuo-edge unlock`). Without `force`: only a lock that is
 * stale by the rules above, or a path that cannot be read as a lock and is old. A lock whose
 * holder process is ALIVE is refused: the sweep is running, or hung, and this never ends a
 * process. With `force` it is removed whatever it says (the person has looked): a sweep that
 * is still running notices at its next check and stops (`lock-lost`): that is at the end of
 * the step it is in, which can be minutes away (see the header).
 */
export function unlockSweepLock(dataDir: string, _now: Date, opts: { readonly force?: boolean } & Pick<LockDeps, 'alive' | 'procStart'> = {}): UnlockResult {
  const file = join(dataDir, LOCK_FILE);
  const seen = look(file);
  if (seen.kind === 'none') return { status: 'none' };
  const why = staleSeen(seen, opts);
  if (why === null && opts.force !== true) {
    const lock: HeldLock = { ok: false, code: SWEEP_LOCKED, file, ...(seen.kind === 'lock' ? { holder: infoOf(file, seen.holder) } : {}) };
    return { status: 'held', lock, why: seen.kind === 'lock' ? 'alive' : 'fresh' };
  }
  if (!clearStale(file, seen, randomBytes(16).toString('hex'))) return look(file).kind === 'none' ? { status: 'none' } : { status: 'held', lock: { ok: false, code: SWEEP_LOCKED, file }, why: 'fresh' };
  return { status: 'removed', why: why ?? 'forced' };
}
