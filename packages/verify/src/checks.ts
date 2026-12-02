import {
  canonicalize, foldAll, genesisHash, verifyChain, FoldError, FOLD_NAMES,
  type FoldState,
} from '@bantuo/core';
import type { ParsedExport } from './export-file.ts';

/**
 * The verifier's checks (design, "Outcome reconciliation and verifier export").
 * This version implements checks 1 and 2; checks 3 to 7 need events that later
 * milestones add (draws, settles, misses, receipts) and are reported as not in this
 * version, never as passing.
 */

export type CheckStatus = 'pass' | 'fail' | 'not-in-this-version';

export interface CheckResult {
  id: number;
  name: string;
  status: CheckStatus;
  /** The first failing seq, when a failure has one. */
  seq?: number;
  detail?: string;
}

/**
 * What check 1 cannot see in this version, stated on every pass. Without day signatures
 * and digest heads, a log cut off after any event still verifies, and `seq` is not inside
 * the hash, so consistently renumbered events verify too.
 */
export const CHAIN_LIMITS = 'detects edits, insertions and deletions inside the chain; not a cut-off tail and not renumbered seqs (day signatures and digest heads are not in this version)';

/** Check 1: the hash chain. Day signatures and digest heads arrive in a later version. */
export function checkChain(x: ParsedExport): CheckResult {
  const name = 'hash chain';
  if (x.genesis !== genesisHash(x.personId)) {
    return { id: 1, name, status: 'fail', detail: 'the genesis does not match the person id' };
  }
  const r = verifyChain(x.personId, x.events);
  if (!r.ok) return { id: 1, name, status: 'fail', seq: r.seq, detail: r.reason };
  return { id: 1, name, status: 'pass', detail: `${r.count} events; head ${r.head}; ${CHAIN_LIMITS}` };
}

/** Check 2: fold the exported events with core and compare to the fold state the export carries. */
export function checkFolds(x: ParsedExport): CheckResult {
  const name = 'folds recompute';
  let state: FoldState;
  try {
    state = foldAll(x.events);
  } catch (e) {
    const seq = e instanceof FoldError ? e.seq : undefined;
    return { id: 2, name, status: 'fail', ...(seq !== undefined ? { seq } : {}), detail: `cannot fold: ${(e as Error).message}` };
  }
  const diffs: Array<{ seq: number | undefined; where: string }> = [];
  for (const fold of FOLD_NAMES) {
    const ours = state[fold] as Record<string, { lastSeq?: number }>;
    const theirs = (x.folds[fold] ?? {}) as Record<string, { lastSeq?: number }>;
    for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      // Own keys only: an inherited name (toString, constructor) is never a row.
      const a = Object.hasOwn(ours, key) ? ours[key] : undefined;
      const b = Object.hasOwn(theirs, key) ? theirs[key] : undefined;
      if (a !== undefined && b !== undefined && sameRow(a, b)) continue;
      const lastSeq = a?.lastSeq ?? b?.lastSeq;
      diffs.push({ seq: typeof lastSeq === 'number' ? lastSeq : undefined, where: `${fold}.${key}: ${a === undefined ? 'not in the events' : b === undefined ? 'missing from the export' : 'differs'}` });
    }
  }
  if (diffs.length === 0) {
    const n = FOLD_NAMES.map((f) => `${Object.keys(state[f]).length} ${f}`).join(', ');
    return { id: 2, name, status: 'pass', detail: n };
  }
  diffs.sort((p, q) => (p.seq ?? Infinity) - (q.seq ?? Infinity));
  const first = diffs[0]!;
  return {
    id: 2, name, status: 'fail', ...(first.seq !== undefined ? { seq: first.seq } : {}),
    detail: `${diffs.length} row(s) differ; first: ${first.where}`,
  };
}

const LATER: Array<[number, string]> = [
  [3, 'check draws recompute from revealed seeds'],
  [4, 'every settle was allowed'],
  [5, 'nothing under the person\'s name settled; nothing held settled'],
  [6, 'misses led to stretches, returns and resets'],
  [7, 'receipts and events match'],
];

/** Rows compare by canonical text; a row that cannot be canonicalized differs. */
function sameRow(a: unknown, b: unknown): boolean {
  try {
    return canonicalize(a) === canonicalize(b);
  } catch {
    return false;
  }
}

/** A check that throws is a failed check, never a crash without a report. */
function guarded(id: number, name: string, run: () => CheckResult): CheckResult {
  try {
    return run();
  } catch (e) {
    return { id, name, status: 'fail', detail: `the check could not run: ${(e as Error).name}` };
  }
}

export function runChecks(x: ParsedExport): CheckResult[] {
  return [
    guarded(1, 'hash chain', () => checkChain(x)),
    guarded(2, 'folds recompute', () => checkFolds(x)),
    ...LATER.map(([id, name]): CheckResult => ({ id, name, status: 'not-in-this-version' })),
  ];
}

/** Exit 0 only when every implemented check passes. */
export function allImplementedPass(results: readonly CheckResult[]): boolean {
  return results.every((r) => r.status !== 'fail') && results.some((r) => r.status === 'pass');
}
