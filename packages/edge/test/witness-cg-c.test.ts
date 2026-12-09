import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WITNESS_HELLO_ROUTE } from '@bantuo/core';
import { main, NO_GUARD_NOTE, SESSION_NOTICE_FOR_MODEL, sessionStartJson, USAGE } from '../src/cli.ts';
import { Journal } from '../src/journal.ts';
import {
  COPY_GUARD_NOT_OFFERED_NOTICE, COPY_GUARD_NO_ANSWER_LINE, copyGuardBehindLine, GUARD_REFUSAL_FILE, guardRefusalHead, guardRefusalNotice, noteGuardRefusal, WITNESS_GAP_WARNING,
} from '../src/witness.ts';
import { rig, type Rig } from './harness.ts';

/**
 * F7 copy guard, piece CG-c: the final words of every copy-guard message a person reads, and the per-session notice
 * (Q9: the plugin's SessionStart hook runs `bantuo-edge notice --session-start`). The copy guard's design, section 3 and
 * the notes for CG-c in section 7. Every
 * test marked GUARD was run with its guard broken on purpose and seen to fail (the table is in the PR). Every id is made up.
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const POST = '0b6f1c3e-2d4a-4f5b-8c7d-9e0f1a2b3c4d';
const AT = '2026-12-14T10:00:00Z';
const guarded = () => rig({ config: { witness: { enabled: true, copyGuard: true } } });
const cfgOf = (x: Rig, over: Record<string, unknown> = {}) => {
  const f = join(x.dir, `edge-config-${randomUUID()}.json`);
  writeFileSync(f, JSON.stringify({ ...x.config, ...over }));
  return f;
};
const cli = async (x: Rig, argv: string[], cfg = cfgOf(x)) => {
  const out: string[] = []; const err: string[] = [];
  const code = await main([...argv, '--config', cfg], { out: (s) => out.push(s), err: (s) => err.push(s), secrets: () => x.secrets });
  return { code, out: out.join(''), err: err.join('') };
};
/** A journal with one answered hello, as a folder that has witnessed has. Returns the last row number. */
const journalWithHello = (x: Rig): number => {
  const j = Journal.open(x.config.dataDir, { create: true })!;
  try {
    const n = j.begin({ seatId: null, route: WITNESS_HELLO_ROUTE, post: randomUUID(), sentAfter: null, sentAt: AT, entries: [] });
    j.answer(n, { at: AT, status: 200, receipt: 'a'.repeat(64), code: null, seatId: null, acks: [] });
    return j.lastN();
  } finally { j.close(); }
};
/** The opening refusal's own trace row (Q8b: the run's hello closed at once, never sent), then the note, as CG-b writes them. */
const refuse = (x: Rig, o: { withN?: boolean } = {}): number => {
  const j = Journal.open(x.config.dataDir, { create: true })!;
  let n: number;
  try {
    const t = j.begin({ seatId: null, route: WITNESS_HELLO_ROUTE, post: randomUUID(), sentAfter: 'a'.repeat(64), sentAt: AT, entries: [] });
    j.answer(t, { at: AT, status: null, receipt: null, code: 'EDGE_RECORD_BEHIND', seatId: null, acks: [] });
    n = j.lastN();
  } finally { j.close(); }
  noteGuardRefusal(x.config.dataDir, AT, POST, o.withN === false ? undefined : n);
  return n;
};
const noteFile = (x: Rig) => join(x.config.dataDir, GUARD_REFUSAL_FILE);

// ── The final words ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The refusal message, word for word (CG-c). A change to it is a change to this pin, reviewed as such. */
const BEHIND = `This data folder is behind (EDGE_RECORD_BEHIND), so nothing new was sent. The usual cause: another copy of this folder, signed in as you, has sent since this one last did, or this folder was put back from a backup. (The newest request the ledger holds from this sign-in is post id ${POST}, and this folder has no record of it.) Which of these is it?
  1. You set up a new computer from this one (Migration Assistant, a copied folder), and the old one still runs. Stop the edge on the computer you are leaving: there, run \`bantuo-edge witness retire --no-hello\` (if THIS is the computer you are leaving, run it here, and you are done). Then, on the computer you keep (read the cost below first): \`bantuo-edge witness gap\`, and sweep.
  2. You put this folder back from a backup. Then, in this folder (read the cost below first): \`bantuo-edge witness gap\`, and sweep.
  3. You reinstalled, or started a new data folder, on a sign-in that had one before. Run \`bantuo-edge witness earlier-record\`, and sweep.
  4. You run two data folders on this computer with one sign-in. That does not work: they share one sign-in, so the one that sweeps first keeps working and this one stays refused. Stop this one (\`bantuo-edge witness retire --no-hello\`), then start it again as a NEW data folder with its own \`keychainService\` in its config, and sign it in by itself.
  5. None of these. Do not write \`witness gap\`. Turn \`witness.copyGuard\` off and sweep. What then stands in your sign-in's name that this folder did not send, the verifier reads by where it stands: between this folder's own receipts it FAILS (\`SEAT_EVENT_NOT_SENT\`); after this folder's newest receipt it reads PARTIAL (\`TAIL_NOT_COUNTED\`); under another seat it reads PARTIAL (\`SEAT_NOT_WITNESSED\`), and FAILS (\`SEAT_NOT_IN_ANY_FILE\`) only with \`--all-installs\`.
Before you write \`witness gap\` (cases 1 and 2): it cannot be taken back. From then on, every log checked against this folder's record reads PARTIAL (\`WITNESS_GAP\`), never a full pass. The next sweep sends what was waiting. If a hold of yours was raised only in the forgotten stretch, later checks on that item can count as misses (\`GAP_HOLD_DRAWN\`, never a failure) until the edge holds the item again, or until you release the hold in the queue if you judge the item harmless (keep a real hold: the number is not worth it). An outcome that only the forgotten stretch recorded counts from when THIS folder sees it again; one it never sends again, or sends after its 30 days, counts as neither a match nor a miss: it stays in the lower bound. The longer this folder stays refused, the more outcomes it can see again only after their 30 days, so the sooner you act, the less it costs.`;

describe('the refusal message (CG-c, final)', () => {
  it('GUARD: word for word', () => {
    expect(copyGuardBehindLine(POST)).toBe(BEHIND);
  });

  it('GUARD: it leads with the honest cause, and the cause comes before anything about the ledger', () => {
    const s = copyGuardBehindLine(POST);
    const cause = s.indexOf('The usual cause: another copy of this folder');
    expect(cause).toBeGreaterThan(0);
    expect(cause).toBeLessThan(s.indexOf('ledger'));
    expect(s.split('\n')[0]!.indexOf('put back from a backup')).toBeGreaterThan(cause);
  });

  it('GUARD: it never blames the ledger: no sentence says the ledger wrote, forged, lied or did something in your name', () => {
    const s = copyGuardBehindLine(POST);
    expect(s).not.toMatch(/ledger (wrote|forged|lied|made up|wrote something)|the ledger's doing|dishonest/i);
    // Way out 5 says what the verifier does, not who did it.
    expect(s).toContain('What then stands in your sign-in\'s name that this folder did not send, the verifier reads by where it stands');
  });

  // Piece 7 (the CG-c review's follow-ups): cases 1 and 2 send the reader to the cost BEFORE `witness gap`, and way out 5
  // says exactly what the verifier does, by where the stray thing stands (it is not always a failure).
  it('GUARD (piece 7): cases 1 and 2 say "(read the cost below first)" right before `witness gap`; case 3 (no gap) does not', () => {
    const lines = copyGuardBehindLine(POST).split('\n');
    for (const k of ['  1. ', '  2. ']) {
      const line = lines.find((l) => l.startsWith(k))!;
      expect(line, k).toMatch(/\(read the cost below first\): `bantuo-edge witness gap`, and sweep\.$/);
    }
    expect(lines.find((l) => l.startsWith('  3. '))).not.toContain('read the cost');
  });

  it('GUARD (piece 7): way out 5 names all three readings, FAIL only between this folder\'s own receipts or with --all-installs, and no longer says flatly "the verifier fails it"', () => {
    const five = copyGuardBehindLine(POST).split('\n').find((l) => l.startsWith('  5. '))!;
    expect(five).toContain('between this folder\'s own receipts it FAILS (`SEAT_EVENT_NOT_SENT`)');
    expect(five).toContain('after this folder\'s newest receipt it reads PARTIAL (`TAIL_NOT_COUNTED`)');
    expect(five).toContain('under another seat it reads PARTIAL (`SEAT_NOT_WITNESSED`), and FAILS (`SEAT_NOT_IN_ANY_FILE`) only with `--all-installs`');
    expect(five).not.toContain('the verifier fails it');
  });

  it('GUARD: before a gap is written it says the gap is permanent, the permanent PARTIAL, the hold way out with "if you judge the item harmless", and that the cost grows with how long the folder stays refused', () => {
    const s = copyGuardBehindLine(POST);
    const before = s.indexOf('Before you write `witness gap`');
    const at = [
      'it cannot be taken back',
      'reads PARTIAL (`WITNESS_GAP`), never a full pass',
      'if you judge the item harmless',
      'keep a real hold: the number is not worth it',
      'it stays in the lower bound',
      'The longer this folder stays refused, the more outcomes it can see again only after their 30 days',
    ].map((x) => s.indexOf(x));
    expect(at.every((i) => i > before && before > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('GUARD: the README quotes the message word for word (whitespace and the post id aside)', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const from = readme.indexOf('(`refused`, exit 3) with this message:\n\n');
    expect(from).toBeGreaterThan(0);
    const quoted = readme.slice(from).split('\n').slice(2);
    const lines: string[] = [];
    for (const l of quoted) { if (!l.startsWith('>')) break; lines.push(l.replace(/^> ?/, '')); }
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
    expect(norm(lines.join(' '))).toBe(norm(copyGuardBehindLine('…')));
  });

  it('the situations in the design\'s order, the new-computer case first', () => {
    const s = copyGuardBehindLine(POST);
    const at = ['1. You set up a new computer', '2. You put this folder back', '3. You reinstalled', '4. You run two data folders', '5. None of these', 'Before you write'].map((x) => s.indexOf(x));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('GUARD: the gap warning says a gap is also the way out for a copy (the guard offers it for a new computer set up from this one), not for a backup only', () => {
    expect(WITNESS_GAP_WARNING).toBe('BEFORE THIS IS WRITTEN: a gap row is your own word that this data folder\'s record is missing what was sent in its name: the folder was put back from a backup, or another copy of it (a computer set up from this one) sent while this one did not. It cannot be taken back: the row stays in the journal, and from now on the verifier reads every log checked against this journal as PARTIAL (WITNESS_GAP), never a full pass. It excuses ONE stretch (what was sent in this sign-in\'s name between this record\'s newest receipt and its next request) and nothing else; what stands in that stretch is not vouched for. If neither happened, this row helps nothing: do not write it.\n');
  });

  it('the ledger-side notices: away is not a copy; a plan without the guard catches no copy', () => {
    expect(COPY_GUARD_NO_ANSWER_LINE).toContain('This is the ledger being away, not a copy: run again later.');
    expect(COPY_GUARD_NOT_OFFERED_NOTICE).toContain('While that lasts, a copy of this data folder is not caught.');
  });
});

describe('the repeated note (CG-c, final)', () => {
  it('GUARD: word for word: its head, then the whole refusal message', async () => {
    r = await guarded();
    refuse(r);
    expect(guardRefusalHead(AT)).toBe(`NOTE: a run of this edge was refused at ${AT} because this data folder is behind (EDGE_RECORD_BEHIND). Until you act, every run of this folder, scheduled ones included, is refused the same way and sends nothing new. Act on it as below, or turn witness.copyGuard off (way out 5). This note goes when you do.`);
    expect(guardRefusalNotice(r.config.dataDir)).toBe(`${guardRefusalHead(AT)}\n${BEHIND}\n`);
  });

  it('a note written before CG-c (no row number) is still said', async () => {
    r = await guarded();
    refuse(r, { withN: false });
    expect(guardRefusalNotice(r.config.dataDir)).toBe(`${guardRefusalHead(AT)}\n${BEHIND}\n`);
  });
});

// ── The per-session notice ──────────────────────────────────────────────────────────────────────────────────────────

describe('bantuo-edge notice --session-start (the SessionStart hook)', () => {
  it('GUARD: with a note in force it prints the hook\'s JSON: the note for the person (systemMessage), the note and the do-not-act-for-them line for the model; exit 0', async () => {
    r = await guarded();
    journalWithHello(r);
    refuse(r);
    const s = await cli(r, ['notice', '--session-start']);
    expect(s.code).toBe(0);
    expect(s.err).toBe('');
    const j = JSON.parse(s.out) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(j.systemMessage).toBe(`${guardRefusalHead(AT)}\n${BEHIND}`);
    expect(j.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(j.hookSpecificOutput.additionalContext).toBe(`${guardRefusalHead(AT)}\n${BEHIND}\n\n${SESSION_NOTICE_FOR_MODEL}`);
    expect(SESSION_NOTICE_FOR_MODEL).toContain('Never run `bantuo-edge witness gap`, `bantuo-edge witness retire` or `bantuo-edge witness earlier-record` for them');
    expect(s.out).toBe(sessionStartJson(`${guardRefusalHead(AT)}\n${BEHIND}\n`));
    // The plain form says the same note.
    expect((await cli(r, ['notice'])).out).toBe(`${guardRefusalHead(AT)}\n${BEHIND}\n`);
  });

  it('GUARD (repeat): it says the note at every session until the person acts, and changes nothing while it does', async () => {
    r = await guarded();
    journalWithHello(r);
    refuse(r);
    const note = readFileSync(noteFile(r), 'utf8');
    const rows = (() => { const j = Journal.open(r.config.dataDir, { readOnly: true })!; try { return j.lastN(); } finally { j.close(); } })();
    for (let i = 0; i < 3; i++) expect((await cli(r, ['notice', '--session-start'])).out).not.toBe('');
    expect(readFileSync(noteFile(r), 'utf8')).toBe(note);
    const j = Journal.open(r.config.dataDir, { readOnly: true })!;
    try { expect(j.lastN()).toBe(rows); } finally { j.close(); }
    expect(r.api.requests).toEqual([]);
  });

  it('GUARD (quiet): no note: nothing at all, exit 0; the plain form says there is nothing to act on', async () => {
    r = await guarded();
    journalWithHello(r);
    expect(await cli(r, ['notice', '--session-start'])).toEqual({ code: 0, out: '', err: '' });
    expect(await cli(r, ['notice'])).toEqual({ code: 0, out: NO_GUARD_NOTE, err: '' });
  });

  it('GUARD (clears as the note does: the guard off): with witness.copyGuard off the note is removed and nothing is said', async () => {
    r = await guarded();
    journalWithHello(r);
    refuse(r);
    const off = cfgOf(r, { witness: { ...r.config.witness, copyGuard: false } });
    expect(await cli(r, ['notice', '--session-start'], off)).toEqual({ code: 0, out: '', err: '' });
    expect(existsSync(noteFile(r))).toBe(false);
    // And it stays quiet with the guard on again: the note is gone, not hidden.
    expect((await cli(r, ['notice', '--session-start'])).out).toBe('');
  });

  for (const [act, argv] of [['a gap', ['witness', 'gap']], ['an earlier-record', ['witness', 'earlier-record']], ['a retire', ['witness', 'retire', '--no-hello']]] as const) {
    it(`GUARD (clears as the note does: ${act}): after \`bantuo-edge ${argv.join(' ')}\` the next session says nothing`, async () => {
      r = await guarded();
      journalWithHello(r);
      refuse(r);
      expect((await cli(r, ['notice', '--session-start'])).out).not.toBe('');
      const done = await cli(r, [...argv]);
      expect(done.code).toBe(0);
      expect(existsSync(noteFile(r))).toBe(false);
      expect(await cli(r, ['notice', '--session-start'])).toEqual({ code: 0, out: '', err: '' });
    });
  }

  it('GUARD (clears as the note does: a gap with --journal-lost): the new journal\'s first row is a gap row, and the note goes', async () => {
    // A real witnessing sweep first (the store then says this edge witnessed: the only case where --journal-lost writes).
    r = await rig({ config: { witness: { enabled: true, copyGuard: true } }, api: { witness: {} } });
    expect((await r.run()).status).toBe('ok');
    refuse(r);
    // The journal is gone.
    for (const ext of ['', '-wal', '-shm']) rmSync(join(r.config.dataDir, `witness.db${ext}`), { force: true });
    const done = await cli(r, ['witness', 'gap', '--journal-lost']);
    expect(done.code, done.err).toBe(0);
    expect(existsSync(noteFile(r))).toBe(false);
    expect((await cli(r, ['notice', '--session-start'])).out).toBe('');
  });

  it('GUARD (never stale): a note whose refusal an act has since ended is not said, even if the file outlived the act (a crash, or an older build); the file is left alone', async () => {
    const acts: Array<[string, (j: Journal) => void]> = [
      ['a gap row', (j) => { j.gap(AT); }],
      ['an earlier-record row', (j) => { j.earlierRecord(AT); }],
      ['a retired row', (j) => { j.retire(AT); }],
      ['a request answered with a receipt', (j) => { const n = j.begin({ seatId: null, route: WITNESS_HELLO_ROUTE, post: randomUUID(), sentAfter: 'a'.repeat(64), sentAt: AT, entries: [] }); j.answer(n, { at: AT, status: 200, receipt: 'b'.repeat(64), code: null, seatId: null, acks: [] }); }],
    ];
    for (const [what, act] of acts) {
      r = await guarded();
      journalWithHello(r);
      refuse(r);
      const j = Journal.open(r.config.dataDir)!;
      try { act(j); } finally { j.close(); }
      expect(await cli(r, ['notice', '--session-start']), what).toEqual({ code: 0, out: '', err: '' });
      expect(guardRefusalNotice(r.config.dataDir), what).toBeNull();
      expect(existsSync(noteFile(r)), what).toBe(true);
      await r.close(); r = undefined;
    }
  });

  it('GUARD (not stale by mistake): rows after the refusal that are NOT an act keep it said: another refused trace row, a request stopped and left open', async () => {
    r = await guarded();
    journalWithHello(r);
    const n = refuse(r);
    const j = Journal.open(r.config.dataDir)!;
    try {
      const t = j.begin({ seatId: null, route: WITNESS_HELLO_ROUTE, post: randomUUID(), sentAfter: 'a'.repeat(64), sentAt: AT, entries: [] });
      j.answer(t, { at: AT, status: null, receipt: null, code: 'EDGE_RECORD_BEHIND', seatId: null, acks: [] });
      const o = j.begin({ seatId: null, route: '/v1/outcomes', post: randomUUID(), sentAfter: 'a'.repeat(64), sentAt: AT, entries: [] });
      j.markStopped(o);
      expect(j.lastN()).toBe(n + 2);
    } finally { j.close(); }
    expect((await cli(r, ['notice', '--session-start'])).out).not.toBe('');
  });

  it('GUARD (never stale): a note beside a journal that is not the one it was written beside (fewer rows, or none) is not said', async () => {
    r = await guarded();
    journalWithHello(r);
    refuse(r);
    noteGuardRefusal(r.config.dataDir, AT, POST, 99);
    expect((await cli(r, ['notice', '--session-start'])).out).toBe('');
    rmSync(join(r.config.dataDir, 'witness.db'), { force: true });
    noteGuardRefusal(r.config.dataDir, AT, POST, 2);
    expect((await cli(r, ['notice', '--session-start'])).out).toBe('');
  });

  it('GUARD (never blocks): no config, a config that is not there, a config that does not parse, a note that is not JSON: nothing printed, exit 0', async () => {
    r = await guarded();
    journalWithHello(r);
    refuse(r);
    const io = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; };
    const saved = process.env['BANTUO_EDGE_CONFIG'];
    delete process.env['BANTUO_EDGE_CONFIG'];
    try {
      const a = io();
      expect(await main(['notice', '--session-start'], a.io)).toBe(0);
      expect([a.out, a.err]).toEqual([[], []]);
    } finally { if (saved !== undefined) process.env['BANTUO_EDGE_CONFIG'] = saved; }
    const b = io();
    expect(await main(['notice', '--session-start', '--config', join(r.dir, 'no-such.json')], b.io)).toBe(0);
    expect([b.out, b.err]).toEqual([[], []]);
    const bad = join(r.dir, 'bad.json');
    writeFileSync(bad, '{ not json');
    const c = io();
    expect(await main(['notice', '--session-start', '--config', bad], c.io)).toBe(0);
    expect([c.out, c.err]).toEqual([[], []]);
    writeFileSync(noteFile(r), 'not json');
    expect(await cli(r, ['notice', '--session-start'])).toEqual({ code: 0, out: '', err: '' });
    // The plain form says what went wrong (it is run by a person).
    const d = io();
    expect(await main(['notice', '--config', join(r.dir, 'no-such.json')], d.io)).toBe(1);
  });

  it('the usage names the command; it takes --session-start and nothing else', async () => {
    expect(USAGE).toContain('notice [--session-start]');
    r = await guarded();
    expect((await cli(r, ['notice', '--capture'])).code).toBe(64);
  });
});

// ── The hook itself: the plugin's manifest, run as Claude Code runs it ──────────────────────────────────────────────

const EDGE = fileURLToPath(new URL('..', import.meta.url));
const HOOKS = JSON.parse(readFileSync(join(EDGE, 'hooks', 'hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }>> };

describe('the plugin\'s SessionStart hook (hooks/hooks.json)', () => {
  it('GUARD: one SessionStart hook, on a new or resumed session only (not on /clear or a compaction: once per session), a short timeout, running the read-only notice command of the plugin\'s own build; the package ships the hooks folder', () => {
    expect(Object.keys(HOOKS.hooks)).toEqual(['SessionStart']);
    const [entry] = HOOKS.hooks['SessionStart']!;
    expect(HOOKS.hooks['SessionStart']).toHaveLength(1);
    expect(entry!.matcher).toBe('startup|resume');
    expect(entry!.hooks).toEqual([{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/dist/cli.js" notice --session-start', timeout: 10 }]);
    const pkg = JSON.parse(readFileSync(join(EDGE, 'package.json'), 'utf8')) as { files: string[]; bin: Record<string, string> };
    expect(pkg.files).toContain('hooks');
    expect(pkg.bin['bantuo-edge']).toBe('./dist/cli.js');
  });

  it('GUARD (end to end): the hook\'s command, run by a shell as Claude Code runs it, says the note while it is in force and nothing once the person has acted', async () => {
    r = await guarded();
    journalWithHello(r);
    refuse(r);
    // The plugin root as installed: dist/cli.js. Here it is this package's source (node runs TypeScript as it is).
    const root = mkdtempSync(join(tmpdir(), 'bantuo-plugin-root-'));
    mkdirSync(join(root, 'dist'));
    symlinkSync(join(EDGE, 'src', 'cli.ts'), join(root, 'dist', 'cli.js'));
    const cfg = cfgOf(r);
    const run = () => spawnSync('/bin/sh', ['-c', HOOKS.hooks['SessionStart']![0]!.hooks[0]!.command], {
      env: { PATH: process.env['PATH'] ?? '', HOME: r!.dir, CLAUDE_PLUGIN_ROOT: root, BANTUO_EDGE_CONFIG: cfg }, encoding: 'utf8', input: '{"hook_event_name":"SessionStart","source":"startup"}',
    });
    try {
      const said = run();
      expect(said.status, said.stderr).toBe(0);
      expect((JSON.parse(said.stdout) as { systemMessage: string }).systemMessage).toBe(`${guardRefusalHead(AT)}\n${BEHIND}`);
      expect((await cli(r, ['witness', 'gap'])).code).toBe(0);
      const quiet = run();
      expect([quiet.status, quiet.stdout]).toEqual([0, '']);
      // Without the edge's config in the environment (a session where the person never set it up): quiet, exit 0.
      const none = spawnSync('/bin/sh', ['-c', HOOKS.hooks['SessionStart']![0]!.hooks[0]!.command], { env: { PATH: process.env['PATH'] ?? '', HOME: r.dir, CLAUDE_PLUGIN_ROOT: root }, encoding: 'utf8' });
      expect([none.status, none.stdout]).toEqual([0, '']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
