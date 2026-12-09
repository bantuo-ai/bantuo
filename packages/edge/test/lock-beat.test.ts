import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Follow-up to the reviews of #11524 (1): the beat's temp file (`sweep.lock.beat-<token>.tmp`) is never opened
// through a link. Before, a symlink planted at that path got the timestamp written into its target.
// Each guard here fails when it is taken out. Synthetic paths and text only.

/** While set, `unlinkSync` of a path ending so does nothing: what is planted there AFTER the edge's unlink and before its open. */
const keep = vi.hoisted(() => ({ suffix: null as string | null }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, unlinkSync: (path: Parameters<typeof fs.unlinkSync>[0]) => { if (keep.suffix !== null && String(path).endsWith(keep.suffix)) return; fs.unlinkSync(path); } };
});

const { acquireSweepLock, LOCK_FILE } = await import('../src/lock.ts');

const NOW = new Date('2026-12-04T10:00:00.000Z');
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);

describe('the beat\'s temp file is never opened through a link', () => {
  let dir: string;
  afterEach(() => { keep.suffix = null; rmSync(dir, { recursive: true, force: true }); });
  /** A held lock in a fresh data folder, a place outside it, and the holder's beat and temp paths. */
  const held = () => {
    dir = mkdtempSync(join(tmpdir(), 'bantuo-beat-test-'));
    const data = join(dir, 'data');
    const outside = join(dir, 'outside');
    mkdirSync(outside);
    const lock = acquireSweepLock(data, NOW);
    if (!lock.ok) throw new Error('the lock was not taken');
    const token = (JSON.parse(readFileSync(join(data, LOCK_FILE), 'utf8')) as { token: string }).token;
    const beat = join(data, `${LOCK_FILE}.beat-${token}`);
    return { data, outside, lock, token, beat, tmp: `${beat}.tmp` };
  };

  it('GUARD: a SYMLINK planted at the temp path: its target is not written (it got the timestamp before); the link goes as a link, and the beat is written all the same', () => {
    const { data, outside, lock, token, beat, tmp } = held();
    const target = join(outside, 'someone-elses-file.txt');
    writeFileSync(target, 'not the edge\'s to write\n');
    symlinkSync(target, tmp);
    expect(lock.refresh(later(1))).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('not the edge\'s to write\n');
    expect(readdirSync(outside)).toEqual(['someone-elses-file.txt']);
    // The beat is a regular file of the holder's own, 0600, with this beat's time; no temp file is left.
    expect(lstatSync(beat).isFile()).toBe(true);
    expect(lstatSync(beat).mode & 0o777).toBe(0o600);
    expect(readFileSync(beat, 'utf8')).toBe(`${later(1).toISOString()}\n`);
    expect(readdirSync(data).sort()).toEqual([LOCK_FILE, `${LOCK_FILE}.beat-${token}`].sort());
    lock.release();
  });

  it('GUARD: a DANGLING symlink at the temp path: nothing is made where it points', () => {
    const { outside, lock, beat, tmp } = held();
    const target = join(outside, 'not-there-yet.txt');
    symlinkSync(target, tmp);
    expect(lock.refresh(later(1))).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(beat, 'utf8')).toBe(`${later(1).toISOString()}\n`);
    lock.release();
  });

  it('GUARD (the exclusive open): a symlink that stands at the temp path when the file is made (planted after the unlink) is NOT followed: the target is untouched and the beat is skipped, never written through it', () => {
    const { outside, lock, beat, tmp } = held();
    expect(lock.refresh(later(1))).toBe(true);
    for (const exists of [true, false]) {
      const target = join(outside, exists ? 'there.txt' : 'absent.txt');
      if (exists) writeFileSync(target, 'as it was\n');
      rmSync(tmp, { force: true });
      symlinkSync(target, tmp);
      keep.suffix = '.tmp';
      // The lock is still the holder's (true); the beat did not happen and nothing was thrown.
      expect(lock.refresh(later(5))).toBe(true);
      keep.suffix = null;
      if (exists) expect(readFileSync(target, 'utf8')).toBe('as it was\n'); else expect(existsSync(target)).toBe(false);
      expect(readlinkSync(tmp)).toBe(target);
      // The beat stands as the last good one left it.
      expect(readFileSync(beat, 'utf8')).toBe(`${later(1).toISOString()}\n`);
    }
    // The next beat removes the link and is written.
    expect(lock.refresh(later(9))).toBe(true);
    expect(readFileSync(beat, 'utf8')).toBe(`${later(9).toISOString()}\n`);
    expect(existsSync(tmp)).toBe(false);
    lock.release();
  });

  it('a FOLDER at the temp path (unlink does not remove it): the beat is skipped, nothing in the folder is touched, and the lock still reads as the holder\'s', () => {
    const { lock, beat, tmp } = held();
    mkdirSync(tmp);
    writeFileSync(join(tmp, 'kept.txt'), 'kept\n');
    expect(lock.refresh(later(1))).toBe(true);
    expect(existsSync(beat)).toBe(false);
    expect(readFileSync(join(tmp, 'kept.txt'), 'utf8')).toBe('kept\n');
    lock.release();
  });
});
