import { genesisHash, vocabularyVersionOf, type ChainedEvent, type ReceiptsFile } from '@bantuo/core';
import { folds3, MANIFEST, PERSON } from './p5-fixture.ts';
import type { PackManifest } from '@bantuo/core';

/**
 * A CUT EXPORT (format 5) for the verifier's tests, made by a TEST-ONLY CUTTER: no ledger writes one yet (the ledger's side
 * is the next piece, behind `BANTUO_EXPORT_CUT`). It does what the design asks of the ledger: the events up to and
 * including the cut, an exact prefix; the fold tables FOLDED FROM THAT PREFIX with core's `foldAll` (never the whole log's);
 * the manifests; `exportedAt` (the ledger's time, which the verifier reads nothing at); and `cut`, the file's last event.
 * A test then breaks one thing.
 */
export interface CutOptions {
  /** The ledger's `exportedAt`. Default: a minute after the WHOLE log's last event (the cut is older than the export). */
  exportedAt?: string;
  /** Another `cut` than the file's last event (a forgery). */
  cut?: Partial<{ seq: number; hash: string; at: string }>;
  /** The fold tables of another list of events (a forgery: the ledger's stored tables, which hold rows of hidden rulings). */
  foldsOf?: ChainedEvent[];
  manifests?: PackManifest[];
  formatVersion?: number;
}

const minuteAfter = (ts: string) => new Date(Date.parse(ts) + 60_000).toISOString().replace('.000Z', 'Z');

/** The cut export of `events` that ends on the event with `seq` `last`. */
export function cutExport(events: ChainedEvent[], last: number, o: CutOptions = {}) {
  const prefix = events.filter((e) => e.seq <= last);
  const end = prefix.at(-1)!;
  return {
    format: 'bantuo-export', formatVersion: o.formatVersion ?? 5, vocabularyVersion: vocabularyVersionOf(prefix.map((e) => e.type)), chainVersion: 1,
    personId: PERSON, genesis: genesisHash(PERSON), exportedAt: o.exportedAt ?? minuteAfter(events.at(-1)!.at),
    events: prefix, folds: folds3(o.foldsOf ?? prefix), manifests: o.manifests ?? [MANIFEST],
    cut: { seq: end.seq, hash: end.hash, at: end.at, ...o.cut },
  };
}

/** A receipts file that says when it was written (`exportedAt`, the edge's own clock): file-level, outside the journal's chain. */
export const writtenAt = (file: ReceiptsFile, exportedAt: string): ReceiptsFile => ({ ...file, exportedAt } as ReceiptsFile);
