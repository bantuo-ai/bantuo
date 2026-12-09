import { DIGEST_VERSION, RECEIPTS_FORMAT, RECEIPTS_VERSION, ReceiptsFile } from '@bantuo/core';
import { duplicateKey } from './export-file.ts';

/**
 * The receipts file the verifier reads with `--receipts`: the edge's own record of what it
 * sent and what the ledger answered, as `bantuo-edge receipts export` writes it. The schema
 * is core's (`ReceiptsFile`): every object is strict, so a key this version does not know
 * is a refusal, never something read past.
 *
 * A file that cannot be read is REFUSED, and that is not a finding about the log: the
 * command exits 2 (as for a file that cannot be opened), not 1. A refusal never prints a
 * value from the file other than a number.
 */
export type ReceiptsResult = { ok: true; file: ReceiptsFile } | { ok: false; problem: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const numberOrWord = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : 'one this verifier does not print');

export function parseReceipts(text: string): ReceiptsResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'the receipts file is not JSON' };
  }
  if (duplicateKey(text) !== null) return { ok: false, problem: 'the receipts file is not readable: a key stands twice in one object' };
  if (!isObject(json) || json['format'] !== RECEIPTS_FORMAT) {
    return { ok: false, problem: `the receipts file is not a receipts file: its format is not "${RECEIPTS_FORMAT}" (write one with: bantuo-edge receipts export)` };
  }
  // Named before any other complaint: a file of another version is a newer (or older) edge's, not a damaged one.
  if (json['version'] !== RECEIPTS_VERSION) {
    return { ok: false, problem: `the receipts file states version ${numberOrWord(json['version'])}: this verifier reads version ${RECEIPTS_VERSION}. Update the verifier` };
  }
  // And the version of the digests, which every post row states: this verifier recomputes version 1 and no other.
  if (Array.isArray(json['rows'])) {
    for (const row of json['rows'] as unknown[]) {
      if (isObject(row) && row['kind'] === 'post' && row['dv'] !== DIGEST_VERSION) {
        return { ok: false, problem: `the receipts file holds a row whose digests are of version ${numberOrWord(row['dv'])}: this verifier recomputes version ${DIGEST_VERSION}. Update the verifier` };
      }
    }
  }
  const r = ReceiptsFile.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0]!;
    // The path is made of the schema's own key names and of positions; no value of the file is printed.
    // Where: rows are numbered from 1, as everywhere else in a report.
    const at = i.path[0] === 'rows' && typeof i.path[1] === 'number'
      ? `row ${i.path[1] + 1}${i.path.length > 2 ? ` (${i.path.slice(2).map((p) => (typeof p === 'number' ? String(p + 1) : /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(String(p)) ? String(p) : 'a key')).join(' ')})` : ''}`
      : i.path.length === 0 ? 'its top level' : i.path.map((p) => (typeof p === 'number' ? String(p + 1) : /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(String(p)) ? String(p) : 'a key')).join(' ');
    if (i.code === 'unrecognized_keys') return { ok: false, problem: `the receipts file holds a key this verifier does not know, at ${at}: perhaps it was written by a newer edge. Update the verifier` };
    return { ok: false, problem: `the receipts file is not readable (version ${RECEIPTS_VERSION}) at ${at}` };
  }
  return { ok: true, file: r.data };
}
