import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * The edge's configuration: a local JSON file, its path in `BANTUO_EDGE_CONFIG`. Everything
 * specific to one machine lives here (the pacing ledger, the checkpoint stop file, the pinned
 * browser), so the published code holds no path of anyone's machine.
 *
 * Commands are argv arrays, run without a shell.
 */

const argv = z.array(z.string().min(1)).min(1);
const model = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const path = z.string().min(1);

/** Hosts a plane may be reached on over plain http: this machine only. */
export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', '[::1]', 'localhost'];

/**
 * The plane URL must be https, unless its host is this machine (security review F8c, 12/2):
 * the seat token goes in every request's header, so plain http to anywhere else would send
 * it, and every digest, in the clear.
 */
export function planeUrlAllowed(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && LOOPBACK_HOSTS.includes(u.hostname.toLowerCase());
}

export const EdgeConfig = z.strictObject({
  /** The plane's base URL: https, or http on a loopback host (e.g. http://127.0.0.1:8787 for a local plane). */
  planeUrl: z.url().refine(planeUrlAllowed, { message: 'planeUrl must be https, or http on 127.0.0.1, [::1] or localhost' }),
  /** Where the local store, plan cache, run records and settled logs live. */
  dataDir: path.default(join(homedir(), '.bantuo', 'edge')),
  /** The `claude` binary every agent step runs. */
  claudeBin: path.default('claude'),
  /**
   * Extra environment for every agent step, set explicitly. Agent steps otherwise get only
   * PATH, HOME, USER, LOGNAME, LANG, LC_ALL, LC_CTYPE, TMPDIR and TZ from the edge's own
   * environment (security review F8e): an `ANTHROPIC_BASE_URL`, a proxy or a parent
   * session's variables reach a step only when named here or in `passEnv`.
   */
  claudeEnv: z.record(z.string(), z.string()).default({}),
  /** Names of further variables to pass through from the edge's environment (e.g. `ANTHROPIC_API_KEY` for key sign-in). */
  passEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).default([]),
  /**
   * Plugins allowed in agent steps by name, whatever their source (default none). The startup
   * check refuses any plugin that is not built in (source `<name>@builtin`): an organization-
   * managed or installed plugin can carry hooks that no per-process flag turns off. Name one
   * here only after reviewing it; every sweep reports each one it allowed.
   */
  allowPlugins: z.array(z.string().min(1).max(200)).default([]),
  /** Sign-in check without a model call (step 0). Exit 0 means signed in. */
  authStatusCommand: argv.default(['claude', 'auth', 'status']),
  /** The macOS keychain service holding the seat token and the store key. */
  keychainService: z.string().min(1).default('bantuo-edge'),
  models: z.strictObject({
    reader: model.default('claude-haiku-5-5'),
    extractor: model.default('claude-haiku-5-5'),
    ruler: model.default('claude-sonnet-5-5'),
  }).default({ reader: 'claude-haiku-5-5', extractor: 'claude-haiku-5-5', ruler: 'claude-sonnet-5-5' }),
  pacing: z.strictObject({
    /** Run before every page load. It must print READY and exit 0; "NOT READY" or exit 2 means wait and run it again. */
    command: argv,
    /** Run before every thread opened from the messaging list. */
    threadCommand: argv,
    /** How many times to run a pacing command for one page before giving up on LinkedIn for the sweep. */
    maxTries: z.int().min(1).max(20).default(6),
  }),
  /** While this file exists the sweep refuses to start and reads nothing. */
  checkpointStopFile: path,
  /** Run on a login wall or checkpoint, with `--page <path>` appended; then LinkedIn stops for the run. */
  checkpointReportCommand: argv,
  /**
   * The pinned browser (roadmap D3), as `list_connected_browsers` reports its deviceId. A
   * reader may select only this device; a sweep whose pack reads through a browser refuses to
   * start without it.
   */
  chromeDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
  budget: z.strictObject({
    /** Every agent process counts, the readers too. The sweep stops at the cap and says so. */
    maxModelCalls: z.int().min(0).max(1000),
  }),
  reads: z.strictObject({
    /** List pages per sweep (invitations, notifications, messaging). */
    maxPages: z.int().min(0).max(10).default(3),
    /**
     * Thread pages per sweep, unread conversations only. Opening a thread marks it read on
     * LinkedIn, so the default is 0 (decided 2026-12-02): DMs come from the messaging list's rows.
     */
    maxThreads: z.int().min(0).max(20).default(0),
  }).default({ maxPages: 3, maxThreads: 0 }),
  /** Names or handles never to engage with: an item from one carries the `do-not-engage` trigger hit. */
  doNotEngage: z.array(z.string().min(1)).default([]),
  /** Local item history, in days; 90 at most (design, "Data lifecycle"). */
  retentionDays: z.int().min(1).max(90).default(90),
  stepTimeoutMs: z.int().min(1000).max(1_800_000).default(300_000),
  post: z.strictObject({
    tries: z.int().min(1).max(10).default(3),
    backoffMs: z.int().min(0).max(60_000).default(2_000),
  }).default({ tries: 3, backoffMs: 2_000 }),
});
export type EdgeConfig = z.infer<typeof EdgeConfig>;
export type EdgeConfigInput = z.input<typeof EdgeConfig>;

const expand = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export function parseConfig(raw: unknown): EdgeConfig {
  const c = EdgeConfig.parse(raw);
  return {
    ...c,
    dataDir: expand(c.dataDir),
    checkpointStopFile: expand(c.checkpointStopFile),
    claudeBin: expand(c.claudeBin),
  };
}

export function loadConfig(file = process.env['BANTUO_EDGE_CONFIG']): EdgeConfig {
  if (!file) throw new Error('set BANTUO_EDGE_CONFIG to the edge config file');
  return parseConfig(JSON.parse(readFileSync(expand(file), 'utf8')));
}
