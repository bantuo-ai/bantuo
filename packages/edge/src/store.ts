import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashCanonical, type Hex256, type Ruling } from '@bantuo/core';
import type { RawItem, RawParty } from '@bantuo/packs';
import { blindIndex, open, seal } from './crypto.ts';
import type { ExtractRecord } from './extract.ts';

/**
 * The edge's local store (roadmap P3.5; design, "Data lifecycle and deletion"): one SQLite
 * file under the data folder. Bodies, party names, extracted fields and rulings are sealed
 * with AES-256-GCM under the store key from the keychain; the clear columns hold only refs,
 * kinds, hashes, times and states. An item is keyed by channel + external ref. Items not
 * seen for `retentionDays` (90 at most) are deleted at the start of every sweep.
 *
 * Each item moves through: new → extracted → posted → (held | ruled → done). A change of
 * content sends it back to new; it is extracted and ruled again as its next observation.
 */

export type ItemState = 'new' | 'extracted' | 'posted' | 'ruled' | 'held' | 'done';

export interface Flags {
  readonly triggerHits: string[];
  readonly firstOfKind: boolean;
  readonly personWritten: boolean;
  /**
   * Short page fields the pack read (a DM row's `unread`, from the structure; `last-speaker`,
   * INFERRED from the preview's opening words, which the other person writes: F14). Not
   * content: short words from a fixed set. Sent as digest fields, given to the ruler.
   */
  readonly pageFields?: Readonly<Record<string, string>>;
}

export interface RulingRecord { readonly ruling: Omit<Ruling, 'itemId'>; readonly claudeCodeVersion: string | null }

export interface StoredItem {
  readonly key: string;
  readonly channel: string;
  readonly kind: string;
  readonly externalRef: string;
  readonly deepLink: string;
  readonly threadRef: string | null;
  readonly manifestHash: string;
  readonly party: RawParty;
  readonly partyKey: string;
  readonly body: string;
  readonly contentHash: Hex256;
  readonly receivedAt: string;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly state: ItemState;
  readonly itemId: string | null;
  readonly flags: Flags;
  readonly extract: ExtractRecord | null;
  readonly ruling: RulingRecord | null;
}

export type UpsertStatus = 'new' | 'changed' | 'unchanged';

export const itemKey = (channel: string, externalRef: string) => `${channel}|${externalRef}`;
export const contentHashOf = (kind: string, body: string): Hex256 => hashCanonical({ kind, body });

/**
 * The content hash of an item as read: the hash that decides whether it is new, changed or
 * unchanged, here and (as the digest's `contentHash`) on the plane, which voids and re-rules
 * an item only when it changes.
 *
 * Over the whole body, unless the pack names a `changeBasis`: the parts of the body that
 * decide a change (a DM row's name and preview, leaving out its date label and unread count,
 * which age and clear on their own). The basis is used only when every part is a non-empty
 * exact substring of the body; otherwise the hash falls back to the whole body, which can
 * only cause an extra re-ruling, never a missed change. The body itself is stored and
 * span-checked as before.
 */
export function itemContentHash(raw: Pick<RawItem, 'kind' | 'body' | 'changeBasis'>): Hex256 {
  const basis = raw.changeBasis;
  if (basis && basis.length > 0 && basis.every((p) => typeof p === 'string' && p.length > 0 && raw.body.includes(p))) {
    return hashCanonical({ kind: raw.kind, basis: [...basis] });
  }
  return contentHashOf(raw.kind, raw.body);
}

const norm = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

interface Row {
  key: string; channel: string; kind: string; external_ref: string; deep_link: string; thread_ref: string | null;
  manifest_hash: string; party_key: string; party_enc: Uint8Array; body_enc: Uint8Array; content_hash: string;
  received_at: string; first_seen: string; last_seen: string; state: string; item_id: string | null; flags: string;
  extract_enc: Uint8Array | null; ruling_enc: Uint8Array | null;
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;

  constructor(file: string, key: Buffer) {
    this.key = key;
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      pragma journal_mode = wal;
      create table if not exists item (
        key text primary key,
        channel text not null, kind text not null, external_ref text not null,
        deep_link text not null, thread_ref text, manifest_hash text not null,
        party_key text not null, party_enc blob not null, body_enc blob not null,
        content_hash text not null, received_at text not null,
        first_seen text not null, last_seen text not null,
        state text not null, item_id text, flags text not null,
        extract_enc blob, ruling_enc blob
      );
      create index if not exists item_state on item (state);
      create index if not exists item_party_kind on item (party_key, kind);
    `);
  }

  close() { this.db.close(); }

  /** The party's match key: a keyed hash of its handle, else its name. Never the name itself. */
  partyKey(party: RawParty): string {
    return blindIndex(this.key, party.handle ? `h:${norm(party.handle)}` : `n:${norm(party.name ?? '')}`);
  }

  private sealCol(key: string, col: string, v: unknown) { return seal(this.key, JSON.stringify(v), `${key}#${col}`); }
  private openCol<T>(key: string, col: string, v: Uint8Array | null): T | null {
    return v ? (JSON.parse(open(this.key, v, `${key}#${col}`)) as T) : null;
  }

  private decode(r: Row): StoredItem {
    return {
      key: r.key, channel: r.channel, kind: r.kind, externalRef: r.external_ref, deepLink: r.deep_link,
      threadRef: r.thread_ref, manifestHash: r.manifest_hash, partyKey: r.party_key,
      party: this.openCol<RawParty>(r.key, 'party', r.party_enc)!,
      body: this.openCol<string>(r.key, 'body', r.body_enc)!,
      contentHash: r.content_hash as Hex256, receivedAt: r.received_at, firstSeen: r.first_seen, lastSeen: r.last_seen,
      state: r.state as ItemState, itemId: r.item_id, flags: JSON.parse(r.flags) as Flags,
      extract: this.openCol<ExtractRecord>(r.key, 'extract', r.extract_enc),
      ruling: this.openCol<RulingRecord>(r.key, 'ruling', r.ruling_enc),
    };
  }

  get(key: string): StoredItem | null {
    const r = this.db.prepare('select * from item where key = ?').get(key) as Row | undefined;
    return r ? this.decode(r) : null;
  }

  /** Whether an item of this kind from this party was seen before (other than this one). */
  seenBefore(partyKey: string, kind: string, exceptKey: string): boolean {
    return !!this.db.prepare('select 1 from item where party_key = ? and kind = ? and key <> ? limit 1').get(partyKey, kind, exceptKey);
  }

  /**
   * Store an item as read. New: state `new`. Changed content: back to `new`, the plane id and
   * earlier work cleared, received now (a change is later than what the plane holds).
   * Unchanged (same content hash: see `itemContentHash`): only `last_seen` moves. The stored
   * body, flags and page fields stay those of the observation that was ruled, so a DM row
   * whose only change is its date label or its unread state is not re-extracted, re-posted
   * or re-ruled, and its `unread` field keeps the value it was ruled with.
   */
  upsert(channel: string, manifestHash: string, raw: RawItem, flags: (partyKey: string, key: string) => Flags, now: Date): UpsertStatus {
    const key = itemKey(channel, raw.externalRef);
    const t = now.toISOString();
    const hash = itemContentHash(raw);
    const prev = this.db.prepare('select content_hash, kind from item where key = ?').get(key) as { content_hash: string; kind: string } | undefined;
    if (prev && prev.content_hash === hash && prev.kind === raw.kind) {
      this.db.prepare('update item set last_seen = ? where key = ?').run(t, key);
      return 'unchanged';
    }
    const partyKey = this.partyKey(raw.party);
    const f = flags(partyKey, key);
    const cols = {
      deep_link: raw.deepLink, thread_ref: raw.threadRef ?? null, manifest_hash: manifestHash, party_key: partyKey,
      party_enc: this.sealCol(key, 'party', raw.party), body_enc: this.sealCol(key, 'body', raw.body), content_hash: hash,
      flags: JSON.stringify(f),
    };
    if (prev) {
      this.db.prepare(`update item set kind = ?, deep_link = ?, thread_ref = ?, manifest_hash = ?, party_key = ?, party_enc = ?,
        body_enc = ?, content_hash = ?, flags = ?, received_at = ?, last_seen = ?, state = 'new', item_id = null,
        extract_enc = null, ruling_enc = null where key = ?`)
        .run(raw.kind, cols.deep_link, cols.thread_ref, cols.manifest_hash, cols.party_key, cols.party_enc, cols.body_enc,
          cols.content_hash, cols.flags, t, t, key);
      return 'changed';
    }
    this.db.prepare(`insert into item (key, channel, kind, external_ref, deep_link, thread_ref, manifest_hash, party_key,
      party_enc, body_enc, content_hash, received_at, first_seen, last_seen, state, item_id, flags)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', null, ?)`)
      .run(key, channel, raw.kind, raw.externalRef, cols.deep_link, cols.thread_ref, cols.manifest_hash, cols.party_key,
        cols.party_enc, cols.body_enc, cols.content_hash, raw.receivedAt ?? t, t, t, cols.flags);
    return 'new';
  }

  keysInState(state: ItemState): string[] {
    return (this.db.prepare('select key from item where state = ? order by first_seen, rowid').all(state) as Array<{ key: string }>).map((r) => r.key);
  }

  setExtract(key: string, rec: ExtractRecord) {
    this.db.prepare(`update item set extract_enc = ?, state = 'extracted' where key = ?`).run(this.sealCol(key, 'extract', rec), key);
  }
  setPosted(key: string, itemId: string) {
    this.db.prepare(`update item set item_id = ?, state = 'posted' where key = ?`).run(itemId, key);
  }
  setRuling(key: string, rec: RulingRecord) {
    this.db.prepare(`update item set ruling_enc = ?, state = 'ruled' where key = ?`).run(this.sealCol(key, 'ruling', rec), key);
  }
  setState(key: string, state: ItemState) {
    this.db.prepare('update item set state = ? where key = ?').run(state, key);
  }

  /** Delete items not seen since the cutoff. Returns how many went. */
  purge(cutoff: Date): number {
    return Number(this.db.prepare('delete from item where last_seen < ?').run(cutoff.toISOString()).changes);
  }

  count(): number {
    return Number((this.db.prepare('select count(*) as n from item').get() as { n: number }).n);
  }

  /** The raw file content check used by tests: is this text anywhere in the clear? */
  rawRows(): Array<Record<string, unknown>> {
    return this.db.prepare('select * from item').all() as Array<Record<string, unknown>>;
  }
}
