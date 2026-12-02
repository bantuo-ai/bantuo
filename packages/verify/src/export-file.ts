import { z } from 'zod';
import { CHAIN_VERSION, HEX256, TIMESTAMP, UUID, VOCABULARY_VERSION, type ChainedEvent, type FoldState } from '@bantuo/core';

/**
 * The export file the verifier reads: one person's events in `seq` order with their
 * hashes, and no content; then the fold state the ledger holds for them. Format version 1.
 * The verifier reads only this file. It imports nothing from the hosted ledger and makes
 * no network call.
 */
export const EXPORT_FORMAT = 'bantuo-export';
export const SUPPORTED_FORMAT_VERSION = 1;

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

export const ExportFile = z.strictObject({
  format: z.literal(EXPORT_FORMAT),
  formatVersion: z.literal(SUPPORTED_FORMAT_VERSION),
  vocabularyVersion: z.literal(VOCABULARY_VERSION),
  chainVersion: z.literal(CHAIN_VERSION),
  personId: z.string().regex(UUID),
  genesis: hex,
  exportedAt: z.string().regex(TIMESTAMP),
  events: z.array(Event),
  folds: z.strictObject({
    seats: FoldTable, decisionTypes: FoldTable, items: FoldTable, rulings: FoldTable, verdicts: FoldTable,
    // Added in T2 without a format bump: an export made before holds existed has no
    // holds table and reads as an empty one. Check 2 still folds every hold event, so a
    // file that drops the table while its events raise holds fails there.
    holds: FoldTable.default({}),
  }),
});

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
    return { ok: false, problem: `not a readable export (format ${SUPPORTED_FORMAT_VERSION}): ${i.path.join('.') || '<root>'}: ${i.message}` };
  }
  return { ok: true, file: r.data as unknown as ParsedExport };
}
