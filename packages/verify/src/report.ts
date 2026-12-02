import { allImplementedPass, runChecks, type CheckResult } from './checks.ts';
import { parseExport } from './export-file.ts';

export const VERIFIER_VERSION = '0.1.0';

export interface Report {
  verifier: string;
  personId: string | null;
  ok: boolean;
  problem?: string;
  checks: CheckResult[];
}

export function verifyText(text: string): Report {
  const p = parseExport(text);
  if (!p.ok) return { verifier: VERIFIER_VERSION, personId: null, ok: false, problem: p.problem, checks: [] };
  const checks = runChecks(p.file);
  return { verifier: VERIFIER_VERSION, personId: p.file.personId, ok: allImplementedPass(checks), checks };
}

/** One line per check: `check 1  hash chain  pass  (…)`, `fail at seq 30 (…)`, or `not in this version`. */
export function formatReport(r: Report): string {
  const lines = [`bantuo-verify ${r.verifier}${r.personId ? `  person ${r.personId}` : ''}`];
  if (r.problem) lines.push(`cannot verify: ${r.problem}`);
  for (const c of r.checks) {
    const status = c.status === 'fail'
      ? `FAIL${c.seq !== undefined ? ` at seq ${c.seq}` : ''}`
      : c.status === 'pass' ? 'pass' : 'not in this version';
    lines.push(`check ${c.id}  ${c.name.padEnd(48)}  ${status}${c.detail ? `  (${c.detail})` : ''}`);
  }
  lines.push(r.ok ? 'result: every implemented check passes' : 'result: FAILED');
  return `${lines.join('\n')}\n`;
}
