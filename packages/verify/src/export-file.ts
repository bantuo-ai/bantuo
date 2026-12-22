import { z } from 'zod';
import {
  CHAIN_VERSION, HEX256, PackManifest, TIMESTAMP, UUID, VOCABULARY_VERSIONS, manifestHash, vocabularyVersionOf,
  type ChainedEvent, type FoldState,
} from '@bantuo/core';

/**
 * The export file the verifier reads: one person's events in `seq` order with their
 * hashes, and no content; then the fold state the ledger holds for them. Format versions 1, 2, 3, 4 and 5.
 * The verifier reads only this file. It imports nothing from the hosted ledger and makes
 * no network call.
 */
export const EXPORT_FORMAT = 'bantuo-export';
/**
 * Format 2 (T3) adds the card and check folds and gives the hold row its count (`n`) and
 * release (`open`, `releasedSeq`). Format 1 (T1, T2) is still read: its hold rows are
 * upgraded to the T3 shape by a fixed rule before check 2, which then compares as usual.
 */
/**
 * Format 3 (T4 P5, spec `2026-12-03-t4-p5-outcomes-spec.md` section 9) adds the three fold
 * tables of outcomes and the silent tenth: `outcomes`, `silentChecks`, `epochs`; every table
 * is required. It may also carry two optional parts (the verifier's reading of the spec,
 * both checked when present and neither needed for a file to be read):
 *   `manifests`: the pack manifests the log's items name, whole. A manifest is identified by
 *     its own hash (`manifestHash`), which every `item.observed` carries inside the chain, so
 *     a manifest in the file cannot be swapped for another. Checks 3 and 8 need each kind's
 *     outcome set, which is in the manifest and in no event.
 *   `measures`: the counts the ledger states (`measures()` of core at the time `now`), and
 *     any rate it states. Check 2 recomputes them.
 *
 * Format 4 (the keyed content hash) is format 3 in every key and table. The NUMBER is what it
 * adds: a ledger writes it for a log in which an `item.observed` says `contentKeyed`, so a
 * verifier built before that field says "a newer export (format 4)" in one line, and does
 * not fail check 2 on a key it does not know.
 */
/**
 * Format 5 (piece 6, 0.15.0: THE CUT EXPORT) is format 4 in every key and table, whether or not the log holds a
 * keyed-hash marker, plus one header key: `cut: { seq, hash, at }`, which names the file's LAST event. The ledger writes
 * it for a person who is not its operator while something must stay hidden from them (a silent check, a blind card): the
 * file holds the events up to a week's edge and no more, and its fold tables are those of the events IN THE FILE. A file
 * whose `cut` is not its last event is refused. What the verifier reads differently in such a file is in `cut.ts`.
 */
export const SUPPORTED_FORMAT_VERSIONS = [1, 2, 3, 4, 5] as const;
export const SUPPORTED_FORMAT_VERSION = 5;
/** The most manifests one export, or one `--manifests` file, may carry. */
export const MANIFESTS_MAX = 64;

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
  // Vocabulary 1, or 2 (12/3: version 1 and the one name `epoch.abandoned`). An export states the
  // lowest version that holds its events, so a log with no such event still says 1.
  // 3 (12/5: `adapt.started`, `adapt.stopped`) and 4 (12/5: `receipt.issued`, `log.restored`) likewise.
  // 5 (12/10, 0.18.0: `skips.reported`, the queue skip line) likewise.
  // 6 (12/11, 0.20.0: `killswitch.on`, `killswitch.off`, GAP-193(e)) likewise.
  // 7 (12/12, 0.21.0: `draft.redraft_requested`, `draft.redrafted`, cutover gap C6) likewise.
  // 8 (12/14, 0.22.0: `card.closed`, the plane's close of a card the person answered in the channel by hand) likewise.
  // 9 (12/22, 0.24.0: `key.shredded`, one third party's key destroyed) likewise.
  vocabularyVersion: z.union([z.literal(VOCABULARY_VERSIONS[0]), z.literal(VOCABULARY_VERSIONS[1]), z.literal(VOCABULARY_VERSIONS[2]), z.literal(VOCABULARY_VERSIONS[3]), z.literal(VOCABULARY_VERSIONS[4]), z.literal(VOCABULARY_VERSIONS[5]), z.literal(VOCABULARY_VERSIONS[6]), z.literal(VOCABULARY_VERSIONS[7]), z.literal(VOCABULARY_VERSIONS[8])]),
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

/** A rate the ledger states for one kind and tuple. Check 2 allows it only when core's `checkRate` does. */
export const StatedRate = z.strictObject({
  channel: z.string().max(64),
  kind: z.string().max(64),
  tupleHash: hex,
  ratePct: z.number(),
  noisePct: z.number(),
  // D1 (12/5; changed in place: no ledger has written a rate): the counts both figures are made of, and where the rate stands.
  matches: z.number().int().min(0),
  scored: z.number().int().min(0),
  floorAgreeAB: z.number().int().min(0),
  floorItems: z.number().int().min(0),
  // Review of F5 (12/5): how many runs the floor is pooled over.
  floorRuns: z.number().int().min(1),
  // Second review of F5 (12/5): the turns of the largest pooled run, which the margin counts the floor as.
  floorLargestRun: z.number().int().min(1),
  standing: z.enum(['above-floor', 'not-distinguishable', 'below-floor']),
  // D2 (12/5): the lower bound's sample (`matches` of `drawn`), how many of the drawn were never scored, whether a headline rate may be printed, and the bound's own standing.
  drawn: z.number().int().min(0),
  unscored: z.number().int().min(0),
  headline: z.boolean(),
  lowerBoundStanding: z.enum(['above-floor', 'not-distinguishable', 'below-floor']),
});
export type StatedRate = z.infer<typeof StatedRate>;

/** The counts the ledger states: core's `measures(state, { now, markActions })`, as it returned them. */
export const StatedMeasures = z.strictObject({
  now: z.string().regex(TIMESTAMP),
  kinds: z.array(z.record(z.string(), z.unknown())).max(10_000),
  rates: z.array(StatedRate).max(10_000).optional(),
});
export type StatedMeasures = z.infer<typeof StatedMeasures>;

export const Manifests = z.array(PackManifest).max(MANIFESTS_MAX);

/** Format 3: T4 P5. Every fold table is required; `manifests` and `measures` are optional. */
const ExportFileV3 = z.strictObject({
  ...Header,
  formatVersion: z.literal(3),
  folds: z.strictObject({
    ...T1_FOLDS, holds: FoldTable, cards: FoldTable, checks: FoldTable,
    outcomes: FoldTable, silentChecks: FoldTable, epochs: FoldTable,
    // T4 P5, piece I (0.8.0): the baseline replay fold. Optional: the ledger writes the table
    // only when it holds a row, so a format-3 file made before piece I reads as it did. Absent
    // reads as empty, and check 2 still folds every `replay.run`, so a file that leaves the
    // table out while its events hold a replay fails there.
    replays: FoldTable.default({}),
    // Vocabulary version 4: the receipts a ledger gave its seats, and the restores it
    // recorded. Optional and read as empty, like `replays`: check 2 folds every `receipt.issued` and `log.restored`, so a
    // file that leaves a table out while its events hold one fails there. No rule reads them yet: a log that holds
    // either event is PARTIAL on check 7 (`checkWitness`).
    receipts: FoldTable.default({}),
    restores: FoldTable.default({}),
    // Vocabulary version 6 (0.20.0, GAP-193(e)): the kill switches, one row per scope. Optional and read as empty, like
    // `replays`: check 2 folds every `killswitch.*`, so a file that leaves the table out while its events hold one fails there.
    killSwitches: FoldTable.default({}),
  }),
  manifests: Manifests.optional(),
  measures: StatedMeasures.optional(),
});

/** Format 4: format 3 under another number (a log that holds a keyed-hash marker). */
const ExportFileV4 = ExportFileV3.extend({ formatVersion: z.literal(4) });

/** Format 5: the cut export. Format 4's keys and tables, and `cut`: the `seq`, hash and time of the file's last event. */
const ExportFileV5 = ExportFileV3.extend({ formatVersion: z.literal(5), cut: z.strictObject({ seq: z.int().positive(), hash: hex, at: z.string().regex(TIMESTAMP) }) });

export const ExportFile = z.discriminatedUnion('formatVersion', [ExportFileV1, ExportFileV2, ExportFileV3, ExportFileV4, ExportFileV5]);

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
  formatVersion: (typeof SUPPORTED_FORMAT_VERSIONS)[number];
  personId: string;
  genesis: string;
  /** When the export was made: the time the counts are read at unless `--now` says otherwise. */
  exportedAt: string;
  events: ChainedEvent[];
  folds: FoldState;
  /** Format 3, optional: the manifests the file carries. */
  manifests?: PackManifest[];
  /** Format 3, optional: the counts and rates the ledger states. */
  measures?: StatedMeasures;
  /**
   * Format 5 only: THE FILE IS CUT, and this is its last event (the parser has held the two equal). `at` is the ledger's
   * word, as every event time is: every "now" the verifier needs is read at it (never at `exportedAt`, never at `--now`),
   * and it is NOT used to judge how old the cut is.
   */
  cut?: { seq: number; hash: string; at: string };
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

/**
 * The first key that stands twice in one object of a JSON text, or null (second look of
 * 12/4, V14). `JSON.parse` keeps the LAST of two equal keys and says nothing, so a file could
 * carry two `events` lists, or two `exportedAt` times, and show a reader one while this
 * program read the other. Any repeated key, at any depth, makes the file unreadable. Call it
 * only on text that `JSON.parse` accepted: it follows strings, braces and brackets and
 * checks nothing else.
 */
export function duplicateKey(text: string): string | null {
  // One entry per open container: an object's keys seen so far, or null for an array.
  const stack: Array<Set<string> | null> = [];
  // Whether the next string at this level is a key (right after `{` or `,` in an object).
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) { // a string
      let j = i + 1;
      for (; j < text.length; j++) {
        const d = text.charCodeAt(j);
        if (d === 0x5c) j++;
        else if (d === 0x22) break;
      }
      if (expectKey) {
        const top = stack[stack.length - 1];
        // Decoded, so "a" and "\u0061" are one key.
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top) {
          if (top.has(key)) return key;
          top.add(key);
        }
        expectKey = false;
      }
      i = j;
    } else if (c === 0x7b) { stack.push(new Set()); expectKey = true; } // {
    else if (c === 0x5b) { stack.push(null); expectKey = false; } // [
    else if (c === 0x7d || c === 0x5d) { stack.pop(); expectKey = false; } // } ]
    else if (c === 0x2c) expectKey = stack[stack.length - 1] !== null && stack.length > 0; // ,
  }
  return null;
}

/** A key from the file, as a report may print it: a plain identifier, or a fixed word. Never anything else from the file. */
const printableKey = (k: string) => (/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(k) ? `"${k}"` : 'a key');

/** Read and shape-check an export. A file this version cannot read is reported, never guessed at. */
export function parseExport(text: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'not JSON' };
  }
  // V14: no key twice in one object. Checked on the text: the parsed value has already lost the first of the two.
  const twice = duplicateKey(text);
  if (twice !== null) return { ok: false, problem: `not a readable export: ${printableKey(twice)} stands twice in one object` };
  const bad = badKey(json, 0);
  if (bad) return { ok: false, problem: `not a readable export: ${bad}` };
  // An export of a format newer than this verifier reads is named as that, before any other
  // complaint (review of T4 P4, L6): "newer export", the format it is, and what to do.
  const fv = json !== null && typeof json === 'object' && !Array.isArray(json) && (json as { format?: unknown }).format === EXPORT_FORMAT
    ? (json as { formatVersion?: unknown }).formatVersion : undefined;
  if (typeof fv === 'number' && Number.isInteger(fv) && fv > Math.max(...SUPPORTED_FORMAT_VERSIONS)) {
    return { ok: false, problem: `a newer export (format ${fv}): this verifier reads formats ${SUPPORTED_FORMAT_VERSIONS.join(', ')}. Update the verifier` };
  }
  // The same for a NEWER VOCABULARY (0.18.0): named as that, in one line, before the schema's own complaint. Before 0.18.0
  // a version-5 file got "not a readable export ... vocabularyVersion: Invalid input": the same refusal (no check run, exit 1), in other words.
  const vv = json !== null && typeof json === 'object' && !Array.isArray(json) && (json as { format?: unknown }).format === EXPORT_FORMAT
    ? (json as { vocabularyVersion?: unknown }).vocabularyVersion : undefined;
  if (typeof vv === 'number' && Number.isInteger(vv) && vv > Math.max(...VOCABULARY_VERSIONS)) {
    return { ok: false, problem: `a newer export (event vocabulary ${vv}): this verifier reads vocabularies ${VOCABULARY_VERSIONS.join(', ')}. Update the verifier` };
  }
  const r = ExportFile.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0]!;
    return { ok: false, problem: `not a readable export (formats ${SUPPORTED_FORMAT_VERSIONS.join(', ')}): ${i.path.join('.') || '<root>'}: ${i.message}` };
  }
  // The header's vocabulary version must hold every event type in the file: a file that says
  // version 1 and carries an `epoch.abandoned` is not what it says it is.
  const needs = vocabularyVersionOf(r.data.events.map((e) => e.type));
  if (r.data.vocabularyVersion < needs) {
    return { ok: false, problem: `not a readable export: it states vocabulary version ${r.data.vocabularyVersion} and holds an event of version ${needs}` };
  }
  // A cut export names its own last event, and nothing else: a `cut` that points anywhere else would have a reader take
  // the file's end for another place than where the events stop.
  if (r.data.formatVersion === 5) {
    const last = r.data.events[r.data.events.length - 1];
    const { cut } = r.data;
    if (last === undefined || last.seq !== cut.seq || last.hash !== cut.hash || last.at !== cut.at) return { ok: false, problem: 'not a readable export: a cut export (format 5) must name its own last event as its cut, and this one does not' };
  }
  if (r.data.formatVersion === 1) {
    const f = r.data.folds;
    const holds = Object.fromEntries(Object.entries(f.holds).map(([k, row]) => [k, upgradeV1Hold(row)]));
    return { ok: true, file: { ...r.data, folds: { ...f, holds, cards: {}, checks: {}, ...NO_P5 } } as unknown as ParsedExport };
  }
  // Format 2 has no place for the T4 P5 tables: they read as empty, so check 2 fails a
  // format-2 file whose events hold an outcome, a draw or an epoch.
  if (r.data.formatVersion === 2) return { ok: true, file: { ...r.data, folds: { ...r.data.folds, ...NO_P5 } } as unknown as ParsedExport };
  return { ok: true, file: r.data as unknown as ParsedExport };
}

const NO_P5 = { outcomes: {}, silentChecks: {}, epochs: {}, replays: {}, receipts: {}, restores: {}, killSwitches: {} };

export type ManifestsResult = { ok: true; manifests: PackManifest[] } | { ok: false; problem: string };

/**
 * Read a `--manifests` file: a JSON list of pack manifests, or `{ "manifests": [...] }`.
 * Each is parsed by core's own schema. Nothing here is trusted by its place in the file: a
 * manifest counts only under its own hash (`manifestsByHash`).
 */
export function parseManifests(text: string): ManifestsResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'the manifests file is not JSON' };
  }
  const twice = duplicateKey(text);
  if (twice !== null) return { ok: false, problem: `the manifests file is not readable: ${printableKey(twice)} stands twice in one object` };
  // Every object of a manifest is strict (core's schema), so a key it does not know, `__proto__` included, is refused below.
  const list = json !== null && typeof json === 'object' && !Array.isArray(json) ? (json as { manifests?: unknown }).manifests : json;
  const r = Manifests.safeParse(list);
  if (!r.success) {
    const i = r.error.issues[0]!;
    return { ok: false, problem: `the manifests file is not a list of pack manifests: ${i.path.join('.') || '<root>'}: ${i.message}` };
  }
  return { ok: true, manifests: r.data };
}

/** Manifests by their own hash. An item names its manifest by this hash, inside the chain. */
export function manifestsByHash(...lists: ReadonlyArray<readonly PackManifest[] | undefined>): Map<string, PackManifest> {
  const out = new Map<string, PackManifest>();
  for (const list of lists) for (const m of list ?? []) out.set(manifestHash(m), m);
  return out;
}
