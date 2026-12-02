import { execFile } from 'node:child_process';

/**
 * Local commands the sweep runs, all from configuration, all without a shell: the sign-in
 * check, the pacing ledger and the checkpoint report.
 */

export interface CommandResult { readonly code: number; readonly stdout: string; readonly stderr: string }

export function runCommand(argv: readonly string[], timeoutMs = 600_000): Promise<CommandResult> {
  return new Promise((resolve) => {
    const [cmd, ...args] = argv;
    execFile(cmd!, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 127) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Wait for a pacing slot. The pacing command must print READY and exit 0 for the page to
 * load. "NOT READY" or exit 2 means more wait is owed: run it again, up to `maxTries`.
 * Anything else refuses the page (and LinkedIn for the rest of the sweep).
 */
export async function pace(argv: readonly string[], maxTries: number, run = runCommand): Promise<{ ready: true } | { ready: false; why: string }> {
  for (let i = 1; i <= maxTries; i++) {
    const r = await run(argv);
    const notReady = /NOT READY/.test(r.stdout);
    if (r.code === 0 && !notReady && /\bREADY\b/.test(r.stdout)) return { ready: true };
    if (notReady || r.code === 2) continue;
    return { ready: false, why: `pacing command exit ${r.code}` };
  }
  return { ready: false, why: `pacing not ready after ${maxTries} tries` };
}
