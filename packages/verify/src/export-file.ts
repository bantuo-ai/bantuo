import { z } from 'zod';
import { CHAIN_VERSION, HEX256, TIMESTAMP, UUID, VOCABULARY_VERSION, type ChainedEvent, type FoldState } from '@bantuo/core';

/**
 * The export file the verifier reads: one person's events in `seq` order with their
 * hashes, and no content; then the fold state the ledger holds for them. Format versions 1 and 2.
 * The verifier reads only this file. It imports nothing from the hosted ledger and makes
 * no network call.
 */
export const EXPORT_FORMAT = 'bantuo-export';
/**
 * Format 2 (T3) adds the card and check folds and gives the hold row its count (`n`) and
 * release (`open`, `releasedSeq`). Format 1 (T1, T2) is still read: its hold rows are
 * upgraded to the T3 shape by a fixed rule before check 2, which then compares as usual.
 */
export const SUPPORTED_FORMAT_VERSIONS = [1, 2] as const;
export const SUPPORTED_FORMAT_VERSION = 2;

const hex = z.string().regex(HEX256);

const Event = z.strictObject({
  seq: z.int().positive(),
  person_id: z.string().regex(UUID),
  type: z.string().max(64),
  actor_kind: z.enum(['person', 'seat', 'plane']),
  actor_id: z.string().max(128),
  at: z.string().regex(TIMESTAMP),
  idempotency_key: z.string().max(600),
  payload: z.record(z.string(), z.unknown()),
  content_hash: hex.nullable(),
  prev_hash: hex,
  hash: hex,
});

const FoldTable = z.record(z.string(), z.record(z.string(), z.unknown()));

const Header = {
  format: z.literal(EXPORT_FORMAT),
  vocabularyVersion: z.literal(VOCABULARY_VERSION),
  chainVersion: z.literal(CHAIN_VERSION),
  personId: z.string().regex(UUID),
  genesis: hex,
  exportedAt: z.string().regex(TIMESTAMP),
  events: z.array(Event),
};
const T1_FOLDS = { seats: FoldTable, decisionTypes: FoldTable, items: FoldTable, rulings: FoldTable, verdicts: FoldTable };

/** Format 1: T1 and T2. */
const ExportFileV1 = z.strictObject({
  ...Header,
  formatVersion: z.literal(1),
  folds: z.strictObject({
    ...T1_FOLDS,
    // Added in T2 without a format bump: an export made before holds existed has no
    // holds table and reads as an empty one. Check 2 still folds every hold event, so a
    // file that drops the table while its events raise holds fails there.
    holds: FoldTable.default({}),
  }),
});

/** Format 2: T3. Every fold table is required. */
const ExportFileV2 = z.strictObject({
  ...Header,
  formatVersion: z.literal(2),
  folds: z.strictObject({ ...T1_FOLDS, holds: FoldTable, cards: FoldTable, checks: FoldTable }),
});

export const ExportFile = z.discriminatedUnion('formatVersion', [ExportFileV1, ExportFileV2]);

/**
 * A format-1 hold row in the T3 shape. T2's row was `{holdId, itemId, reason, raisedBy,
 * open: true, raisedSeq, lastSeq}`: one hold per item, never released. As a T3 row it is
 * hold 1 of its item, not released. A row already in the T3 shape (it has `n`) is kept as
 * it is, so check 2 compares it unchanged.
 */
export function upgradeV1Hold(row: Record<string, unknown>): Record<string, unknown> {
  if (Object.hasOwn(row, 'n')) return row;
  return { ...row, n: 1, releasedSeq: null };
}

export interface ParsedExport {
  personId: string;
  genesis: string;
  events: ChainedEvent[];
  folds: FoldState;
}

export type ParseResult = { ok: true; file: ParsedExport } | { ok: false; problem: string };

/**
 * Keys that change an object's prototype or shadow its built-ins when a parser copies
 * them by assignment. A `__proto__` key in a fold table would hide a row from the
 * comparison (found in review, 12/2). The export never needs them, so any occurrence,
 * at any depth, makes the file unreadable.
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 64;

function badKey(v: unknown, depth: number): string | null {
  if (depth > MAX_DEPTH) return `nesting deeper than ${MAX_DEPTH}`;
  if (Array.isArray(v)) {
    for (const x of v) { const b = badKey(x, depth + 1); if (b) return b; }
  } else if (v !== null && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) return `the key "${k}"`;
      const b = badKey((v as Record<string, unknown>)[k], depth + 1);
      if (b) return b;
    }
  }
  return null;
}

/** Read and shape-check an export. A file this version cannot read is reported, never guessed at. */
export function parseExport(text: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'not JSON' };
  }
  const bad = badKey(json, 0);
  if (bad) return { ok: false, problem: `not a readable export: ${bad}` };
  const r = ExportFile.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0]!;
    return { ok: false, problem: `not a readable export (formats ${SUPPORTED_FORMAT_VERSIONS.join(', ')}): ${i.path.join('.') || '<root>'}: ${i.message}` };
  }
  if (r.data.formatVersion === 1) {
    const f = r.data.folds;
    const holds = Object.fromEntries(Object.entries(f.holds).map(([k, row]) => [k, upgradeV1Hold(row)]));
    return { ok: true, file: { ...r.data, folds: { ...f, holds, cards: {}, checks: {} } } as unknown as ParsedExport };
  }
  return { ok: true, file: r.data as unknown as ParsedExport };
}
