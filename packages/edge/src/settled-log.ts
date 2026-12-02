import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The settled log (roadmap P3.11; design: "each listed in the settled log so the builder
 * can check it"). Two JSON lines per request the edge sends to the plane, per sweep, in a
 * file the person can read (`<dataDir>/settled/<sweepId>.jsonl`): a `sent` line holding the
 * exact body, written BEFORE the request goes out, then an `outcome` line with its status
 * (security review F8b). A body that may have left the machine is always listed, even when
 * no answer came or the process died mid-request. The seat token is never written.
 */

export interface SettledLine {
  readonly at: string;
  readonly sweepId: string;
  /** `sent`: written before the request goes out, with the body. `outcome`: after, with the status. */
  readonly phase: 'sent' | 'outcome';
  readonly method: 'GET' | 'POST';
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
    const dir = join(dataDir, 'settled');
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${sweepId}.jsonl`);
  }
  append(l: Omit<SettledLine, 'at' | 'sweepId'>) {
    appendFileSync(this.file, `${JSON.stringify({ at: this.now().toISOString(), sweepId: this.sweepId, ...l })}\n`);
  }
}

export function readSettled(file: string): SettledLine[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as SettledLine);
}

/** The newest settled log in a data folder, or null. Sweep ids sort by time. */
export function latestSettled(dataDir: string): string | null {
  try {
    const files = readdirSync(join(dataDir, 'settled')).filter((f) => f.endsWith('.jsonl')).sort();
    return files.length ? join(dataDir, 'settled', files[files.length - 1]!) : null;
  } catch { return null; }
}
