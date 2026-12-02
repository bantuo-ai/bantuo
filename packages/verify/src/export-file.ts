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
  }),
});

export interface ParsedExport {
  personId: string;
  genesis: string;
  events: ChainedEvent[];
  folds: FoldState;
}

export type ParseResult = { ok: true; file: ParsedExport } | { ok: false; problem: string };

/** Read and shape-check an export. A file this version cannot read is reported, never guessed at. */
export function parseExport(text: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'not JSON' };
  }
  const r = ExportFile.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0]!;
    return { ok: false, problem: `not a readable export (format ${SUPPORTED_FORMAT_VERSION}): ${i.path.join('.') || '<root>'}: ${i.message}` };
  }
  return { ok: true, file: r.data as unknown as ParsedExport };
}
