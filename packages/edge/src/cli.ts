#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { linkedinPack } from '@bantuo/packs';
import { deleteAllCaptures, deleteExpiredCaptures, formatAge, listCaptures, type BackupExcluder } from './captures.ts';
import { loadConfig } from './config.ts';
import { MIN_CLAUDE_CODE_VERSION } from './startup-check.ts';
import { KeychainSecrets, type SecretStore } from './secrets.ts';
import { latestSettled } from './settled-log.ts';
import { EXIT, sweep, type SweepReport } from './sweep.ts';

/**
 * bantuo-edge sweep [--capture]   run one sweep (config from BANTUO_EDGE_CONFIG or --config <file>).
 *                                 --capture keeps the pages it read, on this machine only, for 48
 *                                 hours (attended runs only: a scheduled sweep must never pass it)
 * bantuo-edge settled             print the newest settled log: every body this machine sent
 * bantuo-edge captures [--delete] list the diagnostic captures (path, age, page count; never their
 *                                 content), after deleting those older than 48 hours; or delete
 *                                 them all now
 */

export const USAGE = 'usage: bantuo-edge sweep [--capture] | settled | captures [--delete]   [--config <file>]\n';

/** `CODE n, CODE n`, largest first (ties by code). */
const counts = (c: Partial<Record<string, number>>) =>
  Object.entries(c).sort(([a, x], [b, y]) => (y ?? 0) - (x ?? 0) || a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ');

export function summary(r: SweepReport): string {
  const lines = [
    `sweep ${r.sweepId}: ${r.status} (${r.mode}${r.offlineReason ? `: ${r.offlineReason}` : ''})`,
    ...(r.capturesDeleted.length ? [`  deleted ${r.capturesDeleted.length} diagnostic capture folder(s) older than 48 hours: ${r.capturesDeleted.join(', ')}`] : []),
    `  pages read: ${r.pagesRead.join(', ') || 'none'}${r.threadsOpened.length ? ` (threads opened, now marked read on LinkedIn: ${r.threadsOpened.length})` : ''}`,
    ...r.mayMarkRead.map((m) => `  may be marked read on LinkedIn by the ${m.page} load: ${m.basis === 'unknown' ? 'its top conversation (not identified)' : `${m.threadId ? `thread ${m.threadId}` : `item ${m.itemRef}`} (${m.basis}${m.unread === undefined ? '' : m.unread ? ', was unread' : ', already read'})`}`),
    `  items: ${r.items.new} new, ${r.items.changed} changed, ${r.items.unchanged} unchanged, ${r.items.dropped} dropped`,
    `  screened (held in code) ${r.screened}, extracted ${r.extracted}, holds ${r.holds}, rulings ${r.rulings}`,
    ...(Object.keys(r.rulerInvalid).length ? [`  ruler invalid: ${counts(r.rulerInvalid)}`] : []),
    ...(Object.keys(r.rulerNormalized).length ? [`  ruler normalized: ${counts(r.rulerNormalized)}`] : []),
    ...r.layoutDrift.map((d) => `  ${d.summary}`),
    ...r.parseAmbiguous.map((a) => `  not read (parse_ambiguous): ${a.page} ${a.section}: ${a.reason}`),
    ...(r.parseSkipped.length ? [`  read, not items (kinds outside the manifest): ${r.parseSkipped.map((s) => `${s.page} ${s.what} ${s.count}`).join(', ')}`] : []),
    ...(r.undetermined.length ? [`  read, not items (could not tell): ${r.undetermined.map((u) => `${u.page} ${u.code} ${u.count}`).join(', ')}`] : []),
    ...(r.duplicateRef.length ? [`  read, not items (two or more items of one read shared a ref; none kept): ${r.duplicateRef.map((d) => `${d.page} ${d.code} ${d.count}`).join(', ')}`] : []),
    ...(r.rowSkipped.length ? [`  rows skipped (did not fit; the rest of the section read): ${r.rowSkipped.map((k) => `${k.page} ${k.code} ${k.count}`).join(', ')}`] : []),
    ...(r.rowsUnconfirmed.length ? [`  rows unconfirmed (in the page text past the page structure's rows; not read, not items): ${r.rowsUnconfirmed.map((u) => `${u.page} ${u.code} ${u.count}`).join(', ')}`] : []),
    `  model calls: ${r.modelCalls} of ${r.budgetHit ? 'the budget (reached)' : 'the budget'} (reader ${r.callsByStep.reader}, extractor ${r.callsByStep.extractor}, ruler ${r.callsByStep.ruler})`,
    `  ${r.holdSummary}`,
    ...r.newBuiltins.map((b) => `  WARNING: new built-in plugin ${b.name} on Claude Code ${b.version}: allowed by its @builtin source; review`),
    ...r.unknownVersions.map((v) => `  Claude Code ${v} is not on the edge's known-version record: accepted (at or above the minimum ${MIN_CLAUDE_CODE_VERSION}); information only`),
    ...r.allowedPlugins.map((a) => `  allowed by your config: ${a.name} (${a.source})`),
    ...r.refusals.map((x) => `  refused: ${x.step}${x.page ? ` ${x.page}` : ''} ${x.code}: ${x.detail}`),
    ...r.stops.map((s) => `  stop: ${s}`),
    ...(r.capture ? [r.capture.pages
      ? `  CAPTURED ${r.capture.pages} page read(s) to ${r.capture.dir} (this machine only, never sent; deleted by the first sweep or captures listing after 48 hours, or now with: bantuo-edge captures --delete)${r.capture.backup === 'failed' ? `\n  WARNING: the captures folder could not be excluded from Time Machine (${r.capture.backupError ?? 'unknown'}); a backup may keep these pages past 48 hours` : ''}`
      : `  capture was on, but no page was read: nothing kept`] : []),
    ...(r.settledLog ? [`  settled log: ${r.settledLog}`] : []),
  ];
  return lines.join('\n');
}

export interface CliIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
  readonly secrets?: (service: string) => SecretStore;
  readonly now?: () => Date;
  /** How the captures folder is excluded from backups (tests pass a fake). */
  readonly backupExclude?: BackupExcluder;
}

const defaultIo: CliIo = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };

/** The flags each command takes; anything else is a usage error (so `--capture` exists only on `sweep`). */
const FLAGS: Record<string, readonly string[]> = { sweep: ['--capture'], settled: [], captures: ['--delete'] };

export async function main(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [cmd, ...rest] = argv;
  const flags = new Set<string>();
  let configFile: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--config' && i + 1 < rest.length) { configFile = rest[++i]; continue; }
    if (cmd && FLAGS[cmd]?.includes(a)) { flags.add(a); continue; }
    io.err(USAGE);
    return 64;
  }
  if (!cmd || !FLAGS[cmd]) { io.err(USAGE); return 64; }
  const config = loadConfig(configFile);
  const now = io.now ?? (() => new Date());
  if (cmd === 'sweep') {
    const secrets = io.secrets ? io.secrets(config.keychainService) : new KeychainSecrets(config.keychainService);
    const r = await sweep({ config, secrets, pack: linkedinPack, now, capture: flags.has('--capture'), ...(io.backupExclude ? { backupExclude: io.backupExclude } : {}) });
    io.out(`${summary(r)}\n`);
    return EXIT[r.status];
  }
  if (cmd === 'settled') {
    const f = latestSettled(config.dataDir);
    io.out(f ? readFileSync(f, 'utf8') : 'no settled log yet\n');
    return 0;
  }
  // captures
  if (flags.has('--delete')) {
    const gone = deleteAllCaptures(config.dataDir, now());
    io.out(gone.length ? `deleted ${gone.length} capture folder(s):\n${gone.map((p) => `  ${p}`).join('\n')}\n` : 'no captures\n');
    return 0;
  }
  // Listing purges too (F15): a capture older than 48 hours is deleted here, not only when a sweep starts.
  const t = now();
  const expired = deleteExpiredCaptures(config.dataDir, t);
  if (expired.length) io.out(`deleted ${expired.length} capture folder(s) older than 48 hours:\n${expired.map((p) => `  ${p}`).join('\n')}\n`);
  const all = listCaptures(config.dataDir, t);
  if (!all.length) { io.out('no captures\n'); return 0; }
  io.out(`${all.map((c) => `${c.path}  age ${formatAge(c.ageMs)}  pages ${c.pages}`).join('\n')}\n`);
  return 0;
}

/**
 * True when this file is the program node was started with. Compared by resolved path: started
 * through a symlink (an install dir like app/current, npm's bin links, /var vs /private/var on
 * macOS) the two paths differ in text, and a text comparison made the CLI exit 0 having done
 * nothing (found 12/2, installing the schedule).
 */
export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e: unknown) => {
    process.stderr.write(`bantuo-edge: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
