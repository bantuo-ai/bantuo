import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkedinPack, type ChannelPack } from '@bantuo/packs';
import { capturesRoot, listCaptures } from '../src/captures.ts';
import { EXIT_LOCKED, main, summary as cliSummary } from '../src/cli.ts';
import { acquireSweepLock, LOCK_FILE, LOCK_LOST_MESSAGE, LOCK_STALE_MS, lockedMessage, pidAlive, processStart, STALE_ASIDE_MS, staleHolder, SWEEP_LOCK_LOST, SWEEP_LOCKED, unlockSweepLock, type HeldLock } from '../src/lock.ts';
import { EXIT } from '../src/sweep.ts';
import { rig, type Rig } from './harness.ts';

// Second look of 12/4, E6, and the review of #11524 (items 1, 2, 3, 7, 8): one sweep at a time per
// data folder. Units on the lock file, then the sweep and the CLI under it (the fake claude, the
// fake plane). Each guard here fails when it is taken out.

const NOW = new Date('2026-12-04T10:00:00.000Z');
const TOKEN = 'ab'.repeat(16);
/** This test process's start time, as the lock records it. */
const MY_START = processStart(process.pid);
type More = { procStart?: string | null; token?: string };
const holder = (pid: number, startedAt: Date, more: More = {}) =>
  `${JSON.stringify({ pid, procStart: more.procStart === undefined ? MY_START : more.procStart, startedAt: startedAt.toISOString(), token: more.token ?? TOKEN })}\n`;
/** The beat file a holder writes at each page read: beside the lock, named by the holder's token. */
const beatOf = (dataDir: string, token = TOKEN) => join(dataDir, `${LOCK_FILE}.beat-${token}`);
/** A pid that names no process: a child that has already ended. */
const deadPid = (): number => {
  const p = spawnSync(process.execPath, ['-e', '0']);
  expect(p.status).toBe(0);
  return p.pid;
};
const old = () => new Date(Date.now() - LOCK_STALE_MS - 60_000);

describe('the lock file (`acquireSweepLock`)', () => {
  let dir: string;
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const fresh = () => { dir = mkdtempSync(join(tmpdir(), 'bantuo-lock-test-')); return dir; };
  const lockOf = (d: string) => join(d, LOCK_FILE);

  it('the first takes it (pid, the process\'s start time, when taken, when last refreshed, a token); a second is told who holds it; released, it can be taken again', () => {
    const d = fresh();
    expect(MY_START).toEqual(expect.any(String));
    const a = acquireSweepLock(d, NOW);
    expect(a.ok).toBe(true);
    const text = readFileSync(lockOf(d), 'utf8');
    expect(JSON.parse(text)).toEqual({ pid: process.pid, procStart: MY_START, startedAt: NOW.toISOString(), token: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown });
    expect(lstatSync(lockOf(d)).mode & 0o777).toBe(0o600);
    const b = acquireSweepLock(d, new Date(NOW.getTime() + 60_000));
    expect(b).toEqual({ ok: false, code: SWEEP_LOCKED, file: lockOf(d), holder: { pid: process.pid, startedAt: NOW.toISOString(), refreshedAt: NOW.toISOString(), identified: true } });
    // The refused one changed nothing: the file is the holder's, byte for byte, and nothing else is in the folder.
    expect(readFileSync(lockOf(d), 'utf8')).toBe(text);
    expect(readdirSync(d)).toEqual([LOCK_FILE]);
    if (a.ok) a.release();
    expect(existsSync(lockOf(d))).toBe(false);
    const c = acquireSweepLock(d, NOW);
    expect(c.ok).toBe(true);
    if (c.ok) c.release();
  });

  it('GUARD (review 1): AGE never makes a live holder\'s lock stale: six hours and one second on, thirty days on, the same live process still holds it', () => {
    const d = fresh();
    const a = acquireSweepLock(d, NOW);
    expect(a.ok).toBe(true);
    const text = readFileSync(lockOf(d), 'utf8');
    for (const later of [LOCK_STALE_MS + 1000, 30 * 86400e3]) {
      expect(acquireSweepLock(d, new Date(NOW.getTime() + later)), String(later)).toMatchObject({ ok: false, code: SWEEP_LOCKED, holder: { pid: process.pid } });
      expect(readFileSync(lockOf(d), 'utf8')).toBe(text);
    }
    if (a.ok) a.release();
    // And a lock file that IS old on disk, of a live process: held.
    writeFileSync(lockOf(d), holder(process.pid, new Date(Date.now() - 30 * 86400e3)));
    utimesSync(lockOf(d), old(), old());
    expect(acquireSweepLock(d, new Date())).toMatchObject({ ok: false, holder: { pid: process.pid } });
  });

  it('STALE by pid: the holder\'s process is gone: taken over, and said so', () => {
    const d = fresh();
    writeFileSync(lockOf(d), holder(deadPid(), NOW, { procStart: 'Fri Dec 4 09:00:00 2026' }));
    const a = acquireSweepLock(d, NOW);
    expect(a).toMatchObject({ ok: true, tookOver: 'dead-pid' });
    expect(JSON.parse(readFileSync(lockOf(d), 'utf8'))).toMatchObject({ pid: process.pid });
    expect(readdirSync(d)).toEqual([LOCK_FILE]);
    if (a.ok) a.release();
  });

  it('STALE by pid reuse: a live process has the pid, but it started at another time than the lock says: taken over', () => {
    const d = fresh();
    writeFileSync(lockOf(d), holder(process.pid, NOW, { procStart: 'Mon Jan 1 00:00:00 2001' }));
    const a = acquireSweepLock(d, NOW);
    expect(a).toMatchObject({ ok: true, tookOver: 'pid-reused' });
    if (a.ok) a.release();
  });

  it('GUARD (review 1): a live pid whose start time cannot be read, or a lock that holds none, is HELD: nothing proves another process', () => {
    const d = fresh();
    writeFileSync(lockOf(d), holder(process.pid, NOW, { procStart: 'Mon Jan 1 00:00:00 2001' }));
    expect(acquireSweepLock(d, NOW, { procStart: () => null })).toMatchObject({ ok: false, code: SWEEP_LOCKED });
    writeFileSync(lockOf(d), holder(process.pid, NOW, { procStart: null }));
    expect(acquireSweepLock(d, NOW)).toMatchObject({ ok: false, code: SWEEP_LOCKED });
    // The rule itself.
    expect(staleHolder({ pid: 7, procStart: 'A' }, () => true, () => 'A')).toBeNull();
    expect(staleHolder({ pid: 7, procStart: 'A' }, () => true, () => 'B')).toBe('pid-reused');
    expect(staleHolder({ pid: 7, procStart: 'A' }, () => true, () => null)).toBeNull();
    expect(staleHolder({ pid: 7, procStart: null }, () => true, () => 'B')).toBeNull();
    expect(staleHolder({ pid: 7, procStart: 'A' }, () => false, () => 'A')).toBe('dead-pid');
  });

  it('a process\'s start time: the same on every read for this process, none for an ended one or for nonsense', () => {
    expect(processStart(process.pid)).toBe(MY_START);
    expect(MY_START).toMatch(/\d{4}$/);
    expect(processStart(deadPid())).toBeNull();
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(processStart(bad)).toBeNull();
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(deadPid())).toBe(false);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(pidAlive(bad)).toBe(false);
  });

  it('the holder\'s BEAT (third round, C): written beside the lock under the holder\'s own token, never into the lock; it says whether the lock is still the holder\'s', () => {
    const d = fresh();
    const a = acquireSweepLock(d, NOW);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    const text = readFileSync(lockOf(d), 'utf8');
    const token = (JSON.parse(text) as { token: string }).token;
    const at = new Date(NOW.getTime() + 90_000);
    expect(a.refresh(at)).toBe(true);
    // The lock file is written once and never again.
    expect(readFileSync(lockOf(d), 'utf8')).toBe(text);
    expect(readFileSync(beatOf(d, token), 'utf8')).toBe(`${at.toISOString()}\n`);
    expect(lstatSync(beatOf(d, token)).mode & 0o777).toBe(0o600);
    expect(readdirSync(d).sort()).toEqual([LOCK_FILE, `${LOCK_FILE}.beat-${token}`].sort());
    expect(acquireSweepLock(d, at)).toMatchObject({ ok: false, holder: { startedAt: NOW.toISOString(), refreshedAt: at.toISOString() } });
    // GUARD: the lock now carries another token (a forced unlock, then another sweep's start). The beat says so, and
    // NOTHING of the other sweep is written: its lock is byte for byte as it made it.
    const theirs = holder(process.pid, NOW, { token: 'cd'.repeat(16) });
    writeFileSync(lockOf(d), theirs);
    expect(a.refresh(new Date(NOW.getTime() + 120_000))).toBe(false);
    expect(readFileSync(lockOf(d), 'utf8')).toBe(theirs);
    expect(readFileSync(beatOf(d, token), 'utf8')).toBe(`${at.toISOString()}\n`);
    // GUARD: the lock is gone altogether: the same.
    rmSync(lockOf(d));
    expect(a.refresh(new Date(NOW.getTime() + 180_000))).toBe(false);
    expect(existsSync(lockOf(d))).toBe(false);
    // Release takes the holder's beat away and leaves another's lock alone.
    writeFileSync(lockOf(d), theirs);
    a.release();
    expect(readdirSync(d)).toEqual([LOCK_FILE]);
    expect(readFileSync(lockOf(d), 'utf8')).toBe(theirs);
  });

  it('a holder that is alive and has read no page for over six hours is NOT taken over; the refusal says how long, and that it may be hung', () => {
    const d = fresh();
    const started = new Date(NOW.getTime() - 8 * 3600e3 - 5 * 60_000);
    writeFileSync(lockOf(d), holder(process.pid, started));
    writeFileSync(beatOf(d), `${new Date(NOW.getTime() - 7 * 3600e3).toISOString()}\n`);
    const text = readFileSync(lockOf(d), 'utf8');
    const res = acquireSweepLock(d, NOW);
    expect(res.ok).toBe(false);
    expect(readFileSync(lockOf(d), 'utf8')).toBe(text);
    const msg = lockedMessage(res as HeldLock, NOW);
    expect(msg).toMatch(new RegExp(`^SWEEP_LOCKED: another sweep holds this data folder's lock \\(pid ${process.pid}, held for 8h 05m since ${started.toISOString().replace(/[.]/g, '\\.')}, last page read 7h 00m ago\\)`));
    expect(msg).toContain('MAY BE HUNG');
    expect(msg).toContain('end that process yourself, or run `bantuo-edge unlock --force`');
    // A holder that read a page three minutes ago: the same line, without the warning.
    const busy: HeldLock = { ok: false, code: SWEEP_LOCKED, file: lockOf(d), holder: { pid: 4242, startedAt: new Date(NOW.getTime() - 125 * 60_000).toISOString(), refreshedAt: new Date(NOW.getTime() - 3 * 60_000).toISOString(), identified: true } };
    expect(lockedMessage(busy, NOW)).toContain('(pid 4242, held for 2h 05m since ');
    expect(lockedMessage(busy, NOW)).toContain('last page read 3m ago');
    expect(lockedMessage(busy, NOW)).not.toContain('HUNG');
    expect(lockedMessage({ ok: false, code: SWEEP_LOCKED, file: lockOf(d) }, NOW)).toMatch(/^SWEEP_LOCKED: something holds this data folder's lock and it could not be read as a lock/);
  });

  it('GUARD (third round, D): a lock that holds NO process start time cannot tell its holder from another program under that pid: the refusal never says to end the process, and names `unlock --force`', () => {
    const d = fresh();
    for (const quiet of [3 * 60_000, 7 * 3600e3]) {
      writeFileSync(lockOf(d), holder(process.pid, new Date(NOW.getTime() - 8 * 3600e3), { procStart: null }));
      writeFileSync(beatOf(d), `${new Date(NOW.getTime() - quiet).toISOString()}\n`);
      const res = acquireSweepLock(d, NOW);
      expect(res).toMatchObject({ ok: false, holder: { pid: process.pid, identified: false } });
      const msg = lockedMessage(res as HeldLock, NOW);
      expect(msg, String(quiet)).not.toMatch(/end that process/i);
      expect(msg).toContain(`pid ${process.pid} may by now belong to ANOTHER PROGRAM: do not end a process on this lock's word`);
      expect(msg).toContain('`bantuo-edge unlock --force` removes the lock');
      expect(msg.includes('MAY BE HUNG')).toBe(quiet > LOCK_STALE_MS);
    }
  });

  it('GUARD: a file that cannot be read as a lock is HELD while it is fresh (never a guess that it is safe), and stale only by the file\'s own age', () => {
    const d = fresh();
    for (const junk of ['', 'not json', '{"pid":"12","startedAt":"x","token":"y"}', `{"pid":-4,"startedAt":"${NOW.toISOString()}","token":"${TOKEN}"}`, '[]', 'null']) {
      writeFileSync(lockOf(d), junk);
      expect(acquireSweepLock(d, NOW), JSON.stringify(junk)).toEqual({ ok: false, code: SWEEP_LOCKED, file: lockOf(d) });
      expect(readFileSync(lockOf(d), 'utf8')).toBe(junk);
    }
    utimesSync(lockOf(d), old(), old());
    const a = acquireSweepLock(d, NOW);
    expect(a).toMatchObject({ ok: true, tookOver: 'unreadable-old' });
    if (a.ok) a.release();
  });

  it('GUARD (third round, A): a lock that PARSES is judged by its holder process whatever its dates: dated after now, with a file seven hours old, a LIVE holder is still held; a dead one is taken over at once', () => {
    const d = fresh();
    // The reviewer's case: the holder took the lock with a clock eight hours ahead of this reader's; the file is old.
    const future = holder(process.pid, new Date(NOW.getTime() + 8 * 3600e3));
    writeFileSync(lockOf(d), future);
    expect(acquireSweepLock(d, NOW)).toMatchObject({ ok: false, code: SWEEP_LOCKED, holder: { pid: process.pid } });
    utimesSync(lockOf(d), old(), old());
    expect(acquireSweepLock(d, NOW)).toMatchObject({ ok: false, code: SWEEP_LOCKED, holder: { pid: process.pid } });
    expect(readFileSync(lockOf(d), 'utf8')).toBe(future);
    expect(unlockSweepLock(d, NOW)).toMatchObject({ status: 'held', why: 'alive' });
    // Dated a year ahead, its process gone: no date keeps it (it used to refuse every sweep until that date).
    writeFileSync(lockOf(d), holder(deadPid(), new Date(NOW.getTime() + 365 * 86400e3), { procStart: 'Fri Dec 4 09:00:00 2026' }));
    const a = acquireSweepLock(d, NOW);
    expect(a).toMatchObject({ ok: true, tookOver: 'dead-pid' });
    if (a.ok) a.release();
  });

  it('third round, E: a new holder tidies: an EMPTY `sweep.lock.stale-*` folder older than a day goes, and beats of other tokens; a fresh one, one with content and any other file stay', () => {
    const d = fresh();
    const long = new Date(Date.now() - STALE_ASIDE_MS - 60_000);
    const dirs = { oldEmpty: join(d, `${LOCK_FILE}.stale-aa`), freshEmpty: join(d, `${LOCK_FILE}.stale-bb`), oldFull: join(d, `${LOCK_FILE}.stale-cc`) };
    for (const p of Object.values(dirs)) mkdirSync(p);
    writeFileSync(join(dirs.oldFull, 'kept.txt'), 'x');
    utimesSync(dirs.oldEmpty, long, long);
    utimesSync(dirs.oldFull, long, long);
    writeFileSync(beatOf(d, 'ee'.repeat(16)), `${NOW.toISOString()}\n`);
    writeFileSync(join(d, 'store.sqlite'), 'not touched');
    const a = acquireSweepLock(d, NOW);
    expect(a.ok).toBe(true);
    expect(readdirSync(d).sort()).toEqual([LOCK_FILE, `${LOCK_FILE}.stale-bb`, `${LOCK_FILE}.stale-cc`, 'store.sqlite'].sort());
    expect(readFileSync(join(dirs.oldFull, 'kept.txt'), 'utf8')).toBe('x');
    if (a.ok) a.release();
    // A sweep that is REFUSED tidies nothing: the folder is the holder's.
    writeFileSync(lockOf(d), holder(process.pid, NOW));
    writeFileSync(beatOf(d), `${NOW.toISOString()}\n`);
    utimesSync(dirs.freshEmpty, long, long);
    expect(acquireSweepLock(d, NOW).ok).toBe(false);
    expect(existsSync(dirs.freshEmpty)).toBe(true);
    expect(existsSync(beatOf(d))).toBe(true);
  });

  it('review 2: a SYMLINK at the lock\'s path is never followed: held while fresh, removed as a link once old; its target is not read and not touched', () => {
    const d = fresh();
    // A target that would read as a dead holder's lock, were the link followed: a takeover at once.
    const target = join(d, 'elsewhere.json');
    const targetText = holder(deadPid(), NOW, { procStart: 'Fri Dec 4 09:00:00 2026' });
    writeFileSync(target, targetText);
    symlinkSync(target, lockOf(d));
    expect(acquireSweepLock(d, NOW)).toEqual({ ok: false, code: SWEEP_LOCKED, file: lockOf(d) });
    expect(lstatSync(lockOf(d)).isSymbolicLink()).toBe(true);
    lutimesSync(lockOf(d), old(), old());
    const a = acquireSweepLock(d, NOW);
    expect(a).toMatchObject({ ok: true, tookOver: 'unreadable-old' });
    expect(lstatSync(lockOf(d)).isFile()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(targetText);
    expect(readdirSync(d).sort()).toEqual(['elsewhere.json', LOCK_FILE].sort());
    if (a.ok) a.release();
    // A dangling one: the same (it used to refuse every sweep for ever).
    symlinkSync(join(d, 'no-such-file'), lockOf(d));
    expect(acquireSweepLock(d, NOW)).toMatchObject({ ok: false, code: SWEEP_LOCKED });
    lutimesSync(lockOf(d), old(), old());
    const b = acquireSweepLock(d, NOW);
    expect(b).toMatchObject({ ok: true, tookOver: 'unreadable-old' });
    if (b.ok) b.release();
  });

  it('review 2: a DIRECTORY at the lock\'s path: held while fresh; once old an empty one is removed, one with content is moved aside whole (nothing in it is deleted)', () => {
    const d = fresh();
    mkdirSync(lockOf(d));
    expect(acquireSweepLock(d, NOW)).toEqual({ ok: false, code: SWEEP_LOCKED, file: lockOf(d) });
    utimesSync(lockOf(d), old(), old());
    const a = acquireSweepLock(d, NOW);
    expect(a).toMatchObject({ ok: true, tookOver: 'unreadable-old' });
    expect(readdirSync(d)).toEqual([LOCK_FILE]);
    if (a.ok) a.release();
    mkdirSync(lockOf(d));
    writeFileSync(join(lockOf(d), 'kept.txt'), 'someone put this here');
    utimesSync(lockOf(d), old(), old());
    const b = acquireSweepLock(d, NOW);
    expect(b).toMatchObject({ ok: true, tookOver: 'unreadable-old' });
    const aside = readdirSync(d).filter((n) => n.startsWith(`${LOCK_FILE}.stale-`));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(d, aside[0]!, 'kept.txt'), 'utf8')).toBe('someone put this here');
    if (b.ok) b.release();
  });

  it('GUARD (review 8): a takeover that RACES a fresh lock: between the look at the stale lock and its removal another sweep took the lock. It is theirs: put back, untouched, and this one is refused', () => {
    const d = fresh();
    writeFileSync(lockOf(d), holder(deadPid(), NOW, { procStart: 'Fri Dec 4 09:00:00 2026' }));
    const theirs = holder(process.pid, NOW, { token: 'ef'.repeat(16) });
    let raced = 0;
    const res = acquireSweepLock(d, NOW, {
      // The other sweep: saw the same stale lock, removed it and made its own, all before this one's rename.
      beforeTakeover: () => { raced++; rmSync(lockOf(d)); writeFileSync(lockOf(d), theirs); },
    });
    expect(raced).toBe(1);
    expect(res).toMatchObject({ ok: false, code: SWEEP_LOCKED });
    expect(readFileSync(lockOf(d), 'utf8')).toBe(theirs);
    expect(readdirSync(d)).toEqual([LOCK_FILE]);
    // Without a race the same stale lock is taken over.
    writeFileSync(lockOf(d), holder(deadPid(), NOW, { procStart: 'Fri Dec 4 09:00:00 2026' }));
    const a = acquireSweepLock(d, NOW, { beforeTakeover: () => { raced++; } });
    expect(a).toMatchObject({ ok: true, tookOver: 'dead-pid' });
    if (a.ok) a.release();
  });

  it('GUARD: release removes the file only while it still holds this sweep\'s token', () => {
    const d = fresh();
    const a = acquireSweepLock(d, NOW);
    expect(a.ok).toBe(true);
    // As after a forced unlock and another sweep's start: the file is theirs now.
    const theirs = holder(process.pid, NOW, { token: 'cd'.repeat(16) });
    writeFileSync(lockOf(d), theirs);
    if (a.ok) a.release();
    expect(readFileSync(lockOf(d), 'utf8')).toBe(theirs);
  });

  describe('clearing a lock by hand (`unlockSweepLock`, `bantuo-edge unlock`): never ends a process', () => {
    it('no lock: nothing to do; a lock whose process is gone: removed', () => {
      const d = fresh();
      expect(unlockSweepLock(d, NOW)).toEqual({ status: 'none' });
      writeFileSync(lockOf(d), holder(deadPid(), NOW, { procStart: 'Fri Dec 4 09:00:00 2026' }));
      expect(unlockSweepLock(d, NOW)).toEqual({ status: 'removed', why: 'dead-pid' });
      expect(existsSync(lockOf(d))).toBe(false);
    });
    it('GUARD: a lock whose process is ALIVE is refused, however long it has been silent, and left as it is; with --force it is removed (and the process is not touched)', () => {
      const d = fresh();
      const text = holder(process.pid, new Date(NOW.getTime() - 9 * 3600e3));
      writeFileSync(lockOf(d), text);
      expect(unlockSweepLock(d, NOW)).toMatchObject({ status: 'held', why: 'alive', lock: { code: SWEEP_LOCKED, holder: { pid: process.pid } } });
      expect(readFileSync(lockOf(d), 'utf8')).toBe(text);
      expect(unlockSweepLock(d, NOW, { force: true })).toEqual({ status: 'removed', why: 'forced' });
      expect(existsSync(lockOf(d))).toBe(false);
      expect(pidAlive(process.pid)).toBe(true);
    });
    it('GUARD: a fresh path that is not a lock (a sweep may be writing it) is refused without --force; an old one is removed', () => {
      const d = fresh();
      writeFileSync(lockOf(d), '');
      expect(unlockSweepLock(d, NOW)).toMatchObject({ status: 'held', why: 'fresh' });
      expect(existsSync(lockOf(d))).toBe(true);
      utimesSync(lockOf(d), old(), old());
      expect(unlockSweepLock(d, NOW)).toEqual({ status: 'removed', why: 'unreadable-old' });
    });
  });
});

describe('the sweep under the lock', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const lockOf = (rig: Rig) => join(rig.config.dataDir, LOCK_FILE);
  const place = (rig: Rig, text: string) => { mkdirSync(rig.config.dataDir, { recursive: true }); writeFileSync(lockOf(rig), text); };
  const cli = async (rig: Rig, argv: string[]) => {
    const file = join(rig.dir, 'edge-config.json');
    writeFileSync(file, JSON.stringify(rig.config));
    writeFileSync(join(rig.dir, 'scenario.json'), JSON.stringify(rig.scenario));
    let out = '', err = '';
    const code = await main([...argv, '--config', file], { out: (s) => { out += s; }, err: (s) => { err += s; }, secrets: () => rig.secrets, backupExclude: () => ({ status: 'excluded' }) });
    return { code, out, err };
  };

  it('GUARD: while another sweep holds the folder, a sweep reads nothing, posts nothing and changes nothing but its own run record; also with --capture, and with the baseline replay and outcomes on. Its own status and exit code (review 3)', async () => {
    r = await rig({ config: { reads: { maxPages: 3, maxThreads: 4, connections: true }, outcomes: { enabled: true }, baseline: { enabled: true }, draft: { enabled: true } } });
    const started = new Date(Date.now() - 5 * 60_000);
    const text = holder(process.pid, started);
    place(r, text);
    const rep = await r.run(linkedinPack, { capture: true });
    expect(rep.status).toBe('locked');
    expect(EXIT[rep.status]).toBe(75);
    expect(rep.locked).toEqual({ code: SWEEP_LOCKED, pid: process.pid, since: started.toISOString(), lastPageAt: started.toISOString() });
    expect(rep.stops).toHaveLength(1);
    expect(rep.stops[0]).toMatch(/^SWEEP_LOCKED: another sweep holds this data folder's lock \(pid \d+, held for 5m since [^,]+, last page read 5m ago\); this sweep read nothing, posted nothing and changed nothing\. Run it again when that one has ended/);
    expect(cliSummary(rep)).toContain('stop: SWEEP_LOCKED: another sweep holds this data folder\'s lock');
    // Nothing ran: no pacing slot, no model process, no request to the plane.
    expect(r.log()).toEqual([]);
    expect(r.api.requests).toEqual([]);
    expect(rep.modelCalls).toBe(0);
    expect(rep.pagesRead).toEqual([]);
    expect(rep.baseline).toBeUndefined();
    expect(rep.capture).toBeUndefined();
    // Nothing in the data folder but the other sweep's lock, untouched, and this sweep's run record.
    expect(readFileSync(lockOf(r), 'utf8')).toBe(text);
    expect(readdirSync(r.config.dataDir).sort()).toEqual(['runs', LOCK_FILE].sort());
    expect(readdirSync(join(r.config.dataDir, 'runs'))).toEqual([`${rep.sweepId}.json`]);
    expect(JSON.parse(readFileSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8'))).toMatchObject({ status: 'locked', locked: { code: SWEEP_LOCKED } });
    // The lock goes: the same sweep runs.
    rmSync(lockOf(r));
    const next = await r.run();
    expect(next.status).toBe('ok');
    expect(next.locked).toBeUndefined();
    expect(next.pagesRead.length).toBeGreaterThan(0);
  });

  it('review 3: a locked sweep and a sweep refused at its preflight (the checkpoint stop file) are told apart: by status, by exit code and by their stop line', async () => {
    r = await rig();
    mkdirSync(join(r.config.checkpointStopFile, '..'), { recursive: true });
    writeFileSync(r.config.checkpointStopFile, 'a checkpoint was seen\n');
    const stopped = await cli(r, ['sweep']);
    expect(stopped.code).toBe(3);
    expect(stopped.out).toContain('checkpoint stop file present');
    expect(stopped.out).not.toContain('SWEEP_LOCKED');
    place(r, holder(process.pid, new Date()));
    const locked = await cli(r, ['sweep']);
    expect(locked.code).toBe(75);
    expect(locked.code).toBe(EXIT_LOCKED);
    expect(locked.out).toContain('SWEEP_LOCKED');
    expect(locked.out).not.toContain('checkpoint stop file');
    // GAP-193(e): every status but the person's kill switch has its own code. A stop the person made is not a fault, so it
    // exits 0 like `ok` (any other code makes a runner report "Sweep failed"); its summary line tells the two apart.
    const { 'kill-switch': ks, ...faults } = EXIT;
    expect(ks).toBe(0);
    expect(new Set(Object.values(faults)).size).toBe(Object.values(faults).length);
    expect(EXIT).toEqual({ ok: 0, refused: 3, stopped: 2, locked: 75, 'lock-lost': 76, 'kill-switch': 0 });
  });

  it('two sweeps started at once over one folder: one runs, the other is refused with the code', async () => {
    r = await rig();
    const [a, b] = await Promise.all([r.run(), r.run()]);
    expect([a.status, b.status].sort()).toEqual(['locked', 'ok']);
    const refused = a.status === 'locked' ? a : b;
    const ran = a.status === 'locked' ? b : a;
    expect(refused.locked).toMatchObject({ code: SWEEP_LOCKED, pid: process.pid });
    expect(refused.pagesRead).toEqual([]);
    expect(ran.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
    // One sweep's worth of readers and posts, not two.
    expect(r.log().filter((e) => e.kind === 'reader')).toHaveLength(3);
    expect(r.api.requests.filter((q) => q.path === '/v1/sweep/plan')).toHaveLength(1);
  });

  it('GUARD (review 1): the sweep refreshes its lock at each page read: a refused sweep can see how long ago the holder last made progress', async () => {
    r = await rig();
    const base = Date.UTC(2026, 11, 4, 9, 0, 0);
    let n = 0;
    const seen: Array<{ page: string; startedAt: string; refreshedAt: string }> = [];
    const watching: ChannelPack = {
      ...linkedinPack,
      parse: (page, read, now, ref) => {
        const l = JSON.parse(readFileSync(lockOf(r!), 'utf8')) as { startedAt: string; token: string };
        seen.push({ page: page.id, startedAt: l.startedAt, refreshedAt: readFileSync(beatOf(r!.config.dataDir, l.token), 'utf8').trim() });
        return linkedinPack.parse(page, read, now, ref);
      },
    };
    const rep = await r.run(watching, { now: () => new Date(base + (n++) * 1000) });
    expect(rep.status).toBe('ok');
    expect(seen.map((s) => s.page)).toEqual(['invitations', 'notifications', 'messaging']);
    expect(new Set(seen.map((s) => s.startedAt))).toEqual(new Set([new Date(base).toISOString()]));
    const at = seen.map((s) => Date.parse(s.refreshedAt));
    // Each page's read moved the mark on: later than the lock's start, and later than the page before.
    expect(at[0]!).toBeGreaterThan(base);
    expect(at[1]!).toBeGreaterThan(at[0]!);
    expect(at[2]!).toBeGreaterThan(at[1]!);
    // The lock and its beat are both gone when the sweep ends.
    expect(readdirSync(r.config.dataDir).filter((n) => n.startsWith(LOCK_FILE))).toEqual([]);
  });

  it('GUARD: the lock is given back when the sweep ends: after a full sweep, after one refused at its preflight, and after one that threw', async () => {
    r = await rig();
    expect((await r.run()).status).toBe('ok');
    expect(existsSync(lockOf(r))).toBe(false);
    // Refused at the preflight (no pinned browser): returns before the store is opened.
    r.config = { ...r.config, chromeDeviceId: undefined } as typeof r.config;
    expect((await r.run()).status).toBe('refused');
    expect(existsSync(lockOf(r))).toBe(false);
    // Thrown out of: the keychain fails.
    const boom = { get: async () => { throw new Error('keychain away'); }, set: async () => {} };
    const { sweep } = await import('../src/sweep.ts');
    await expect(sweep({ config: { ...r.config, chromeDeviceId: 'fake-device-pinned-0001' }, secrets: boom, pack: linkedinPack })).rejects.toThrow('keychain away');
    expect(existsSync(lockOf(r))).toBe(false);
    expect((await r.run()).status).toBe('refused');
  });

  it('a lock left by a sweep that was killed (its process is gone) is taken over: the sweep runs and says so', async () => {
    r = await rig();
    const p = spawnSync(process.execPath, ['-e', '0']);
    place(r, holder(p.pid, new Date(), { procStart: 'Fri Dec 4 09:00:00 2026' }));
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.notices).toContain('a stale sweep lock was taken over (dead-pid): the sweep that made it did not end cleanly');
    expect(rep.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
    expect(existsSync(lockOf(r))).toBe(false);
  });

  describe('third round, C: a sweep whose lock is removed or taken while it runs notices and stops', () => {
    const paths = (rig: Rig) => rig.api.requests.map((q) => q.path);
    const lost = (rep: { status: string; stops: string[] }) => {
      expect(rep.status).toBe('lock-lost');
      expect(EXIT[rep.status as 'lock-lost']).toBe(76);
      expect(rep.stops).toContain(LOCK_LOST_MESSAGE);
      expect(LOCK_LOST_MESSAGE.startsWith(`${SWEEP_LOCK_LOST}: `)).toBe(true);
    };
    /** The planted pack; `at` runs once, when the given page is parsed (the sweep holds its lock then). */
    const during = (pageId: string, at: () => void): ChannelPack => {
      let done = false;
      return { ...linkedinPack, parse: (page, read, now, ref) => { if (page.id === pageId && !done) { done = true; at(); } return linkedinPack.parse(page, read, now, ref); } };
    };

    it('GUARD: before each PAGE READ. The lock is forced away while the second page is read: the third is never read, not even its pacing slot is asked for; nothing is stored or posted', async () => {
      r = await rig();
      const rep = await r.run(during('notifications', () => { expect(unlockSweepLock(r!.config.dataDir, new Date(), { force: true })).toEqual({ status: 'removed', why: 'forced' }); }));
      lost(rep);
      expect(rep.pagesRead).toEqual(['invitations', 'notifications']);
      expect(r.log().filter((e) => e.kind === 'reader')).toHaveLength(2);
      // Both pages were read and kept in the record: none was loaded and then dropped. A sweep that ends well has none either.
      expect(rep.pagesLoadedThenDropped).toEqual([]);
      expect(cliSummary(rep)).not.toContain('loaded and then dropped');
      expect(r.log().filter((e) => e.kind === 'pace')).toHaveLength(2);
      expect(r.log().some((e) => e.kind === 'extractor' || e.kind === 'ruler')).toBe(false);
      expect(paths(r)).toEqual(['/v1/sweep/plan', '/v1/packs']);
      const db = new DatabaseSync(join(r.config.dataDir, 'store.sqlite'));
      try { expect((db.prepare('select count(*) as n from item').get() as { n: number }).n).toBe(0); } finally { db.close(); }
      expect(JSON.parse(readFileSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8'))).toMatchObject({ status: 'lock-lost' });
      expect(cliSummary(rep)).toContain('stop: SWEEP_LOCK_LOST: this sweep\'s lock on the data folder was removed or taken while it ran');
    });

    it('GUARD: before the STORE is written with what was read. The lock is TAKEN by another sweep while the last page is read: no item is stored, and the other sweep\'s lock is left exactly as it is', async () => {
      r = await rig();
      const theirs = holder(process.pid, new Date(), { token: 'cd'.repeat(16) });
      const rep = await r.run(during('messaging', () => { unlockSweepLock(r!.config.dataDir, new Date(), { force: true }); writeFileSync(lockOf(r!), theirs); }));
      lost(rep);
      expect(rep.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
      const db = new DatabaseSync(join(r.config.dataDir, 'store.sqlite'));
      try { expect((db.prepare('select count(*) as n from item').get() as { n: number }).n).toBe(0); } finally { db.close(); }
      expect(r.log().some((e) => e.kind === 'extractor')).toBe(false);
      expect(paths(r)).toEqual(['/v1/sweep/plan', '/v1/packs']);
      // Its own end does not remove a lock that is another sweep's.
      expect(readFileSync(lockOf(r), 'utf8')).toBe(theirs);
    });

    it('GUARD: before each MODEL STEP. The lock goes while the first item is extracted: no further extractor runs, nothing is ruled, nothing is posted', async () => {
      r = await rig();
      const count = (kind: string) => r!.log().filter((e) => e.kind === kind).length;
      let done = false;
      const rep = await r.run(linkedinPack, { now: () => { if (!done && count('extractor') >= 1) { done = true; unlockSweepLock(r!.config.dataDir, new Date(), { force: true }); } return new Date(); } });
      lost(rep);
      expect(count('extractor')).toBe(1);
      expect(count('ruler')).toBe(0);
      expect(paths(r)).toEqual(['/v1/sweep/plan', '/v1/packs']);
    });

    it('GUARD: before each POST. The lock goes while the last item is ruled: its rulings are not posted (what was posted before stays posted)', async () => {
      r = await rig();
      const count = (kind: string) => r!.log().filter((e) => e.kind === kind).length;
      // How many ruler steps a full sweep over the planted set makes.
      const full = await r.run();
      const rulers = count('ruler');
      expect(rulers).toBeGreaterThan(0);
      expect(paths(r)).toContain('/v1/rulings');
      await r.close();
      r = await rig();
      let done = false;
      const rep = await r.run(linkedinPack, { now: () => { if (!done && count('ruler') >= rulers) { done = true; unlockSweepLock(r!.config.dataDir, new Date(), { force: true }); } return new Date(); } });
      lost(rep);
      expect(full.status).toBe('ok');
      expect(count('ruler')).toBe(rulers);
      expect(paths(r)).toContain('/v1/items');
      expect(paths(r)).not.toContain('/v1/rulings');
    });

    // Follow-up to the reviews of #11524 (2): a step can run for minutes, and the lock was looked at again only before
    // the NEXT step, after this one's result had been stored. Now also as soon as each step returns.
    /** The lock is forced away at the sweep's first look at the clock after the n-th step of a kind has started: with the check in place, that is the check right after that step returns. */
    const whileStep = (kind: string, n: number) => {
      let done = false;
      return { now: () => { if (!done && r!.log().filter((e) => e.kind === kind).length >= n) { done = true; unlockSweepLock(r!.config.dataDir, new Date(), { force: true }); } return new Date(); } };
    };

    it('GUARD: right AFTER a READER step returns. The lock goes while the second page is being read: that page\'s read is discarded (not counted as read, not parsed, nothing stored), and no further page is read', async () => {
      r = await rig();
      const parsed: string[] = [];
      const pack: ChannelPack = { ...linkedinPack, parse: (page, read, now, ref) => { parsed.push(page.id); return linkedinPack.parse(page, read, now, ref); } };
      const rep = await r.run(pack, whileStep('reader', 2));
      lost(rep);
      // Two readers ran; the second one's page is not in the record and was never parsed.
      expect(r.log().filter((e) => e.kind === 'reader')).toHaveLength(2);
      expect(rep.pagesRead).toEqual(['invitations']);
      expect(parsed).toEqual(['invitations']);
      // Left from the review of #11604: the page WAS loaded (it may be marked read on LinkedIn), so the run record and the summary say so.
      expect(rep.pagesLoadedThenDropped).toEqual(['notifications']);
      expect(JSON.parse(readFileSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8'))).toMatchObject({ status: 'lock-lost', pagesRead: ['invitations'], pagesLoadedThenDropped: ['notifications'] });
      expect(cliSummary(rep)).toContain('  loaded and then dropped when this sweep lost its lock (nothing of it was kept; it may now be marked read on LinkedIn): notifications');
      expect(rep.modelCalls).toBe(2);
      expect(paths(r)).toEqual(['/v1/sweep/plan', '/v1/packs']);
      const db = new DatabaseSync(join(r.config.dataDir, 'store.sqlite'));
      try { expect((db.prepare('select count(*) as n from item').get() as { n: number }).n).toBe(0); } finally { db.close(); }
    });

    it('GUARD (left from the review of #11604): a reader whose page did NOT load when the lock went is not named as loaded. The first page\'s navigate fails: nothing was opened, so nothing may have been marked read', async () => {
      r = await rig({ scenario: { reader: { failNavigate: true } } });
      const rep = await r.run(linkedinPack, whileStep('reader', 1));
      lost(rep);
      expect(r.log().filter((e) => e.kind === 'reader')).toHaveLength(1);
      expect(rep.pagesRead).toEqual([]);
      expect(rep.pagesLoadedThenDropped).toEqual([]);
      expect(cliSummary(rep)).not.toContain('loaded and then dropped');
    });

    it('GUARD: right AFTER a MODEL step returns. The lock goes while the first item is being extracted: its result is discarded (no extract is stored for any item), and nothing is posted', async () => {
      r = await rig();
      const stored = (rig: Rig) => {
        const db = new DatabaseSync(join(rig.config.dataDir, 'store.sqlite'));
        try { return db.prepare('select state, extract_enc is not null as extracted from item').all() as Array<{ state: string; extracted: number }>; } finally { db.close(); }
      };
      const rep = await r.run(linkedinPack, whileStep('extractor', 1));
      lost(rep);
      expect(r.log().filter((e) => e.kind === 'extractor')).toHaveLength(1);
      expect(r.log().some((e) => e.kind === 'ruler')).toBe(false);
      // The items were stored before the step (the lock was held then); the one extractor's answer went nowhere.
      const rows = stored(r);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.filter((x) => x.extracted).length).toBe(rep.screened);
      expect(rows.filter((x) => x.state !== 'new').length).toBe(rep.screened);
      expect(paths(r)).toEqual(['/v1/sweep/plan', '/v1/packs']);
      // The next sweep starts from there, as after a killed one: every item is extracted, ruled and posted.
      const next = await r.run();
      expect(next.status).toBe('ok');
      expect(paths(r)).toContain('/v1/rulings');
    });
  });

  describe('the CLI\'s other commands that write the data folder (review 7)', () => {
    it('GUARD: `captures` and `captures --delete` are refused while a sweep holds the lock, with the sweep\'s code and message; nothing is listed, purged or deleted', async () => {
      r = await rig();
      const cap = await r.run(linkedinPack, { capture: true });
      expect(cap.capture!.pages).toBe(3);
      const text = holder(process.pid, new Date());
      place(r, text);
      for (const argv of [['captures'], ['captures', '--delete']]) {
        const res = await cli(r, argv);
        expect(res.code, argv.join(' ')).toBe(75);
        expect(res.out).toBe('');
        expect(res.err).toMatch(/^SWEEP_LOCKED: another sweep holds this data folder's lock \(pid \d+, held for 0m since [^,]+, last page read 0m ago\); no capture was listed or deleted\./);
      }
      expect(listCaptures(r.config.dataDir, new Date()).map((c) => c.pages)).toEqual([3]);
      expect(readFileSync(lockOf(r), 'utf8')).toBe(text);
      // The lock gone: they run, and give the lock back.
      rmSync(lockOf(r));
      const listed = await cli(r, ['captures']);
      expect(listed.code).toBe(0);
      expect(listed.out).toContain('pages 3');
      expect(existsSync(lockOf(r))).toBe(false);
      const gone = await cli(r, ['captures', '--delete']);
      expect(gone.code).toBe(0);
      expect(gone.out).toContain('deleted 1 capture folder(s)');
      expect(existsSync(lockOf(r))).toBe(false);
      expect(existsSync(capturesRoot(r.config.dataDir)) ? listCaptures(r.config.dataDir, new Date()) : []).toEqual([]);
    });

    it('`unlock`: nothing to do; refused (75) while the holder\'s process is alive, lock untouched; `--force` removes it; `settled` reads only and needs no lock', async () => {
      r = await rig();
      await r.run();
      expect(await cli(r, ['unlock'])).toMatchObject({ code: 0, out: 'no sweep lock\n' });
      const text = holder(process.pid, new Date(Date.now() - 7 * 3600e3));
      place(r, text);
      const held = await cli(r, ['unlock']);
      expect(held.code).toBe(75);
      expect(held.err).toContain('SWEEP_LOCKED');
      expect(held.err).toContain('the lock was NOT removed');
      expect(held.err).toContain('MAY BE HUNG');
      expect(held.err).toContain('Its process is alive.');
      expect(readFileSync(lockOf(r), 'utf8')).toBe(text);
      // Reading the settled log changes nothing and is not refused.
      expect((await cli(r, ['settled'])).code).toBe(0);
      const forced = await cli(r, ['unlock', '--force']);
      expect(forced.code).toBe(0);
      expect(forced.out).toContain('sweep lock removed (forced');
      expect(existsSync(lockOf(r))).toBe(false);
      expect((await cli(r, ['unlock', '--delete'])).code).toBe(64);
    });
  });
});
