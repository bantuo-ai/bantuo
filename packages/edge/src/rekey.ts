import { chmodSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { HEX256, SENDER_BUCKET_LABEL } from '@bantuo/core';
import type { RawParty } from '@bantuo/packs';
import { blindIndex, open, seal, senderBucket, storeKeys, type StoreKeys } from './crypto.ts';
import { dayCandidates, installKeySchemeGuard, partyIndexInput, registerStoreBuild, seatMarkInput, Store, STORE_FILE_MODE, threadMessageIndexInput, type RulingRecord } from './store.ts';

/**
 * GAP-198(e): the ONE-TIME move of an edge store made before per-job subkeys (key scheme 1: the
 * store key was the AES key and the key of every blind index) to scheme 2 (a subkey per job,
 * `storeKeys` in `crypto.ts`), keeping every item's identity. `bantuo-edge store-key upgrade`.
 *
 * WHAT IS REWRITTEN, in one transaction:
 *   - every sealed column, opened under the store key and sealed again under the `aead` subkey,
 *     with the same associated data (row and column), so nothing can be moved between rows;
 *   - the party key of every item: its input is rebuilt from the item's own sealed party
 *     (`partyIndexInput`), CHECKED against the stored key under the old key, and indexed again
 *     under the `party` subkey. So a later read of the same party finds it (first-of-kind and
 *     `seenBefore` are unchanged);
 *   - every thread message's join key: its input is the speaker, the message's sealed time and
 *     text, and the DAY KEY its read gave it, which depends on the date of that read (a `Today`
 *     label is a different day each day). The store does not keep that date, so the upgrade
 *     RECOVERS it: it tries every day from the item's first sight to now and keeps the one whose
 *     old index is the stored one (the stored hash is the check: nothing is guessed). Then it
 *     indexes the same input under the `message` subkey. Every copy of a message hash moves with
 *     it: a thread's screen hits, a draft snapshot's anchor, a stored ruling's `draftFor`;
 *   - the seat mark (`witness_meta.seatMark`), when the seat token is given and is the one marked;
 *   - the SENDER BUCKET is not recomputed: it is in the ledger's log. Every party known now is
 *     PINNED to the bucket it had (`sender_pin`), so the ledger still counts it as one sender.
 *
 * WHAT IS NOT: the external refs, content hashes, hold refs and thread anchors (they are made
 * under `refKey` and `contentKey`, which do not change; they are what the ledger, the receipts
 * and the journal hold); the journal and the settled logs (plain files, not keyed by the store
 * key); and the stand-in a superseded watch holds (an index of an unkeyed hash that no longer
 * exists anywhere, compared only to be found unequal; the upgrade cannot tell it from a real
 * keyed hash, so it leaves every watch's hash alone. Only NEW stand-ins use the subkey).
 *
 * A value whose input cannot be rebuilt (a party key that is not its party's, a message whose
 * day cannot be found, a screen hit or anchor of a message no longer held) is WRAPPED: indexed
 * under its subkey as `legacy-…/v1 + the old value`. Equal old values stay equal, and none can
 * equal a value a later read makes, exactly as before (it could not then either). Each is counted,
 * and the dry run shows the counts first.
 *
 * Safe: a store already on scheme 2 is left alone (running it twice does nothing); the apply
 * writes a backup of the file first (`VACUUM INTO`, 0600); one transaction, rolled back whole on
 * any error; before it commits, every sealed value is opened again under the new key and every
 * rebuilt index is checked again. A dry run opens the file read-only and prints counts only.
 */

export interface StoreRekeyCounts {
  readonly status: 'upgraded' | 'already' | 'dry-run';
  readonly items: number;
  readonly partyKeys: { readonly rebuilt: number; readonly wrapped: number; readonly none: number };
  readonly pins: number;
  readonly threads: number;
  readonly messages: { readonly rebuilt: number; readonly wrapped: number };
  readonly screenHits: { readonly mapped: number; readonly wrapped: number };
  readonly anchors: { readonly mapped: number; readonly wrapped: number };
  readonly draftFor: { readonly mapped: number; readonly wrapped: number };
  /** Sealed values opened and sealed again under the `aead` subkey. */
  readonly resealed: number;
  readonly seatMark: 'rewritten' | 'dropped' | 'none';
  /** Watches whose hash is not their item's now (superseded, or an older observation's): kept as they are. */
  readonly watchesKept: number;
  readonly backup: string | null;
}

/** Test seam: the sabotage rows of the PR's table turn one step off. Never set outside tests. */
export interface StoreRekeySabotage { readonly skipPartyKeys?: boolean; readonly skipMessages?: boolean; readonly skipCheck?: boolean; readonly failAfterWrites?: boolean }

export class StoreRekeyRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const LEGACY = { party: 'legacy-party-key/v1\n', message: 'legacy-thread-message/v1\n' } as const;
const DAY = 86400e3;

export function storeKeyScheme(db: DatabaseSync): 1 | 2 | null {
  const meta = db.prepare(`select 1 from sqlite_master where type = 'table' and name = 'store_meta'`).get();
  if (!meta) return null;
  const v = (db.prepare(`select v from store_meta where k = 'key_scheme'`).get() as { v: string } | undefined)?.v;
  return v === '2' ? 2 : v === '1' ? 1 : null;
}

const hasTable = (db: DatabaseSync, t: string) => !!db.prepare(`select 1 from sqlite_master where type = 'table' and name = ?`).get(t);
const cols = (db: DatabaseSync, t: string) => (db.prepare(`pragma table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);

interface Plan {
  counts: Omit<StoreRekeyCounts, 'status' | 'backup'>;
  run(db: DatabaseSync): void;
}

/** Everything the upgrade will write, worked out from reads only (so a dry run on a read-only file is the same work). */
function plan(db: DatabaseSync, raw: Buffer, nk: StoreKeys, now: Date, token: string | null, sabotage: StoreRekeySabotage): Plan {
  const writes: Array<(db: DatabaseSync) => void> = [];
  const checks: Array<() => void> = [];
  const openRaw = (v: Uint8Array | null, aad: string): string | null => (v ? open(raw, v, aad) : null);
  const reseal = (pt: string | null, aad: string): Uint8Array | null => (pt === null ? null : seal(nk.aead, pt, aad));
  let resealed = 0;
  const sealedCheck = (v: Uint8Array | null, aad: string, pt: string | null) => {
    if (v === null) return;
    resealed++;
    checks.push(() => { if (open(nk.aead, v, aad) !== pt) throw new StoreRekeyRefused('RESEAL_CHECK_FAILED', 'a sealed value does not open under the new key'); });
  };

  // ── Threads first: each item's map from an old message hash to its new one. ──
  const firstSeen = new Map<string, number>();
  for (const r of db.prepare('select key, first_seen from item').all() as Array<{ key: string; first_seen: string }>) firstSeen.set(r.key, Date.parse(r.first_seen));
  const msgMap = new Map<string, Map<string, string>>();
  const messages = { rebuilt: 0, wrapped: 0 };
  const wrapMsg = (old: string) => blindIndex(nk.message, `${LEGACY.message}${old}`);
  const threadRows = db.prepare('select item_key, ord, speaker, hash, content_enc from thread_message order by item_key, ord').all() as Array<{ item_key: string; ord: number; speaker: string; hash: string; content_enc: Uint8Array }>;
  for (const m of threadRows) {
    const aad = `${m.item_key}#thread-message#${m.ord}`;
    const pt = openRaw(m.content_enc, aad)!;
    const c = JSON.parse(pt) as { time: string; text: string; day?: string };
    const from = (firstSeen.get(m.item_key) ?? now.getTime() - 400 * DAY) - 2 * DAY;
    let input: string | null = null;
    for (const day of dayCandidates(c.day, from, now.getTime())) {
      const cand = threadMessageIndexInput({ speaker: m.speaker as 'self' | 'other', time: c.time, text: c.text }, day);
      if (blindIndex(raw, cand) === m.hash) { input = cand; break; }
    }
    const fresh = sabotage.skipMessages === true ? m.hash : input !== null ? blindIndex(nk.message, input) : wrapMsg(m.hash);
    if (input !== null) messages.rebuilt++; else messages.wrapped++;
    let map = msgMap.get(m.item_key);
    if (!map) { map = new Map(); msgMap.set(m.item_key, map); }
    map.set(m.hash, fresh);
    const enc = reseal(pt, aad);
    sealedCheck(enc, aad, pt);
    writes.push((d) => d.prepare('update thread_message set hash = ?, content_enc = ? where item_key = ? and ord = ?').run(fresh, enc, m.item_key, m.ord));
    if (input !== null && sabotage.skipMessages !== true) checks.push(() => { if (blindIndex(nk.message, input!) !== fresh) throw new StoreRekeyRefused('INDEX_CHECK_FAILED', 'a message key is not its input under the new key'); });
  }
  const mapMsg = (itemKey: string, old: string, tally: { mapped: number; wrapped: number }): string => {
    const hit = msgMap.get(itemKey)?.get(old);
    if (hit !== undefined) { tally.mapped++; return hit; }
    tally.wrapped++;
    return wrapMsg(old);
  };

  const hasMember = (db.prepare('pragma table_info(thread)').all() as Array<{ name: string }>).some((c) => c.name === 'member_enc');
  const threads = db.prepare(`select item_key, participant_enc, summary_enc, href_enc, ${hasMember ? 'member_enc' : 'null as member_enc'} from thread`).all() as Array<{ item_key: string; participant_enc: Uint8Array; summary_enc: Uint8Array | null; href_enc: Uint8Array | null; member_enc: Uint8Array | null }>;
  for (const t of threads) {
    const out: Array<Uint8Array | null> = [];
    for (const [col, v] of [['thread-participant', t.participant_enc], ['thread-summary', t.summary_enc], ['thread-href', t.href_enc], ['thread-member', t.member_enc]] as const) {
      const aad = `${t.item_key}#${col}`;
      const pt = openRaw(v, aad);
      const enc = reseal(pt, aad);
      sealedCheck(enc, aad, pt);
      out.push(enc);
    }
    writes.push((d) => hasMember
      ? d.prepare('update thread set participant_enc = ?, summary_enc = ?, href_enc = ?, member_enc = ? where item_key = ?').run(out[0]!, out[1]!, out[2]!, out[3]!, t.item_key)
      : d.prepare('update thread set participant_enc = ?, summary_enc = ?, href_enc = ? where item_key = ?').run(out[0]!, out[1]!, out[2]!, t.item_key));
  }

  const screenHits = { mapped: 0, wrapped: 0 };
  const hits = db.prepare('select item_key, hash from thread_screen_hit').all() as Array<{ item_key: string; hash: string }>;
  const newHits = hits.map((h) => ({ item_key: h.item_key, hash: mapMsg(h.item_key, h.hash, screenHits) }));
  writes.push((d) => {
    d.exec('delete from thread_screen_hit');
    const ins = d.prepare('insert or ignore into thread_screen_hit (item_key, hash) values (?, ?)');
    for (const h of newHits) ins.run(h.item_key, h.hash);
  });

  // ── Items: sealed columns, party keys, the ruling's `draftFor`. ──
  const partyKeys = { rebuilt: 0, wrapped: 0, none: 0 };
  const partyMap = new Map<string, string>();
  const draftFor = { mapped: 0, wrapped: 0 };
  const items = db.prepare('select key, party_key, party_enc, body_enc, extract_enc, ruling_enc from item').all() as Array<{ key: string; party_key: string; party_enc: Uint8Array; body_enc: Uint8Array; extract_enc: Uint8Array | null; ruling_enc: Uint8Array | null }>;
  for (const it of items) {
    const party = openRaw(it.party_enc, `${it.key}#party`)!;
    const body = openRaw(it.body_enc, `${it.key}#body`)!;
    const extract = openRaw(it.extract_enc, `${it.key}#extract`);
    let ruling = openRaw(it.ruling_enc, `${it.key}#ruling`);
    if (ruling !== null) {
      const rec = JSON.parse(ruling) as RulingRecord;
      if (rec.draftFor) ruling = JSON.stringify({ ...rec, draftFor: { ...rec.draftFor, hash: mapMsg(it.key, rec.draftFor.hash, draftFor) } });
    }
    let pk = it.party_key;
    if (typeof pk === 'string' && HEX256.test(pk)) {
      const input = partyIndexInput(JSON.parse(party) as RawParty);
      const rebuilt = blindIndex(raw, input) === pk;
      const fresh = sabotage.skipPartyKeys === true ? pk : rebuilt ? blindIndex(nk.party, input) : blindIndex(nk.party, `${LEGACY.party}${pk}`);
      const had = partyMap.get(pk);
      if (had !== undefined && had !== fresh) throw new StoreRekeyRefused('PARTY_KEY_SPLIT', 'one stored party key would become two; nothing was written');
      partyMap.set(pk, fresh);
      if (rebuilt) partyKeys.rebuilt++; else partyKeys.wrapped++;
      pk = fresh;
    } else partyKeys.none++;
    const enc = {
      party: reseal(party, `${it.key}#party`), body: reseal(body, `${it.key}#body`),
      extract: reseal(extract, `${it.key}#extract`), ruling: reseal(ruling, `${it.key}#ruling`),
    };
    sealedCheck(enc.party, `${it.key}#party`, party);
    sealedCheck(enc.body, `${it.key}#body`, body);
    sealedCheck(enc.extract, `${it.key}#extract`, extract);
    sealedCheck(enc.ruling, `${it.key}#ruling`, ruling);
    const finalPk = pk;
    writes.push((d) => d.prepare('update item set party_key = ?, party_enc = ?, body_enc = ?, extract_enc = ?, ruling_enc = ? where key = ?')
      .run(finalPk, enc.party, enc.body, enc.extract, enc.ruling, it.key));
  }

  // ── Sender buckets: pinned to what the ledger already holds. ──
  const pins = new Map<string, string>();
  for (const [old, fresh] of partyMap) pins.set(fresh, senderBucket(raw, old, SENDER_BUCKET_LABEL));
  writes.push((d) => {
    d.exec('create table if not exists sender_pin (party_key text primary key, bucket text not null)');
    const ins = d.prepare('insert or replace into sender_pin (party_key, bucket) values (?, ?)');
    for (const [pk, b] of pins) ins.run(pk, b);
  });

  // ── Draft snapshots: sealed columns (bound to the ruling id) and the anchor message. ──
  const anchors = { mapped: 0, wrapped: 0 };
  const snaps = db.prepare('select ruling_id, item_key, draft_enc, profile_enc, anchor_message from draft_snapshot').all() as Array<{ ruling_id: string; item_key: string; draft_enc: Uint8Array | null; profile_enc: Uint8Array | null; anchor_message: string | null }>;
  for (const s of snaps) {
    const draft = openRaw(s.draft_enc, `${s.ruling_id}#snapshot-draft`);
    const profile = openRaw(s.profile_enc, `${s.ruling_id}#snapshot-profile`);
    const d1 = reseal(draft, `${s.ruling_id}#snapshot-draft`);
    const p1 = reseal(profile, `${s.ruling_id}#snapshot-profile`);
    sealedCheck(d1, `${s.ruling_id}#snapshot-draft`, draft);
    sealedCheck(p1, `${s.ruling_id}#snapshot-profile`, profile);
    const anchor = s.anchor_message === null ? null : mapMsg(s.item_key, s.anchor_message, anchors);
    writes.push((d) => d.prepare('update draft_snapshot set draft_enc = ?, profile_enc = ?, anchor_message = ? where ruling_id = ?').run(d1, p1, anchor, s.ruling_id));
  }

  // ── The witness: pending bodies and the seat mark (only in a store that witnessed). ──
  let seatMark: StoreRekeyCounts['seatMark'] = 'none';
  if (hasTable(db, 'witness_pending')) {
    for (const p of db.prepare('select post, body_enc from witness_pending').all() as Array<{ post: string; body_enc: Uint8Array }>) {
      const aad = `${p.post}#witness-pending`;
      const pt = openRaw(p.body_enc, aad);
      const enc = reseal(pt, aad);
      sealedCheck(enc, aad, pt);
      writes.push((d) => d.prepare('update witness_pending set body_enc = ? where post = ?').run(enc, p.post));
    }
  }
  if (hasTable(db, 'witness_meta')) {
    const mark = (db.prepare(`select v from witness_meta where k = 'seatMark'`).get() as { v: string } | undefined)?.v;
    if (mark !== undefined) {
      if (token !== null && blindIndex(raw, seatMarkInput(token)) === mark) {
        seatMark = 'rewritten';
        const fresh = blindIndex(nk.seatMark, seatMarkInput(token));
        writes.push((d) => d.prepare(`update witness_meta set v = ? where k = 'seatMark'`).run(fresh));
      } else {
        // Not this token's mark (or no token given): it would match nothing under the new key. The next sweep learns its seat from the ledger.
        seatMark = 'dropped';
        writes.push((d) => d.exec(`delete from witness_meta where k = 'seatMark'`));
      }
    }
  }

  const watchesKept = Number((db.prepare('select count(*) as n from outcome_watch w where not exists (select 1 from item i where i.key = w.item_key and i.content_hash = w.content_hash)').get() as { n: number }).n);
  writes.push((d) => d.prepare(`insert into store_meta (k, v) values ('key_scheme', '2') on conflict (k) do update set v = '2'`).run());
  // Fix round 1: from here on no build without the subkeys can write a sealed value (`installKeySchemeGuard`). In the same
  // transaction: a rolled-back upgrade leaves no trigger, and the backup (taken before) has none.
  writes.push((d) => installKeySchemeGuard(d));

  return {
    counts: { items: items.length, partyKeys, pins: pins.size, threads: threads.length, messages, screenHits, anchors, draftFor, resealed, seatMark, watchesKept },
    run(d) {
      for (const w of writes) w(d);
      if (sabotage.skipCheck !== true) for (const c of checks) c();
      if (sabotage.failAfterWrites === true) throw new StoreRekeyRefused('TEST_FAILURE', 'a failure after every write (a test)');
    },
  };
}

/**
 * Upgrade the store file at `file` (the sweep lock held by the caller). `storeKey`: the key from the keychain, read and
 * never written. `seatToken`: the seat token, to carry the seat mark over (optional). `backupTo`: where the apply writes
 * its backup first (must not exist).
 */
export function upgradeStoreKeys(file: string, storeKey: Buffer, o: { dryRun?: boolean; now?: Date; seatToken?: string | null; backupTo?: string; sabotage?: StoreRekeySabotage } = {}): StoreRekeyCounts {
  if (!existsSync(file)) throw new StoreRekeyRefused('NO_STORE', `no store at ${file}`);
  const now = o.now ?? new Date();
  const dry = o.dryRun === true;
  if (!dry) {
    // An apply first lets this build bring the file's schema up to date (and say its scheme), as any sweep would.
    new Store(file, storeKey, now).close();
  }
  const db = new DatabaseSync(file, dry ? { readOnly: true } : {});
  registerStoreBuild(db);
  try {
    const scheme = storeKeyScheme(db);
    if (scheme === 2) {
      return { status: 'already', items: 0, partyKeys: { rebuilt: 0, wrapped: 0, none: 0 }, pins: 0, threads: 0, messages: { rebuilt: 0, wrapped: 0 }, screenHits: { mapped: 0, wrapped: 0 }, anchors: { mapped: 0, wrapped: 0 }, draftFor: { mapped: 0, wrapped: 0 }, resealed: 0, seatMark: 'none', watchesKept: 0, backup: null };
    }
    if (scheme === null && !cols(db, 'item').includes('hash_scheme')) {
      throw new StoreRekeyRefused('STORE_TOO_OLD', 'this store was not yet opened by a build with keyed content hashes: run one sweep with this build first');
    }
    const nk = storeKeys(storeKey, 2);
    const p = plan(db, storeKey, nk, now, o.seatToken ?? null, o.sabotage ?? {});
    if (dry) return { status: 'dry-run', ...p.counts, backup: null };
    if (o.backupTo === undefined) throw new StoreRekeyRefused('NO_BACKUP', 'an apply needs a backup path');
    if (existsSync(o.backupTo)) throw new StoreRekeyRefused('BACKUP_EXISTS', `${o.backupTo} already exists: choose a new backup path`);
    db.prepare('vacuum into ?').run(o.backupTo);
    chmodSync(o.backupTo, STORE_FILE_MODE);
    db.exec('begin immediate');
    try {
      // Read again under the write lock: what was planned is still what is there (a sweep holds the same lock, so this is belt and braces).
      if (storeKeyScheme(db) === 2) { db.exec('rollback'); throw new StoreRekeyRefused('RACE', 'the store was upgraded meanwhile; nothing was written'); }
      p.run(db);
      // X parent posts (12/15) are a cache sealed under the old key: dropped, a later lookup reads them again.
      if (db.prepare("select 1 from sqlite_master where type = 'table' and name = 'x_parent'").get()) db.exec('delete from x_parent');
      // X images (12/16): their addresses, sealed under the old key, likewise; a later read gives them again.
      if (db.prepare("select 1 from sqlite_master where type = 'table' and name = 'x_media'").get()) db.exec('delete from x_media');
      db.exec('commit');
    } catch (e) {
      try { db.exec('rollback'); } catch { /* already rolled back */ }
      throw e;
    }
    // The old ciphertexts and indexes are out of the rows; take them out of the write-ahead file and the free pages too.
    try { db.exec('pragma wal_checkpoint(truncate)'); db.exec('vacuum'); db.exec('pragma wal_checkpoint(truncate)'); } catch { /* the next store open or close scrubs */ }
    for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, STORE_FILE_MODE);
    return { status: 'upgraded', ...p.counts, backup: o.backupTo };
  } finally { db.close(); }
}

/** The counts as the CLI prints them. Counts only: no name, no text, no key. */
export function storeRekeyText(c: StoreRekeyCounts): string {
  if (c.status === 'already') return 'the store is already on key scheme 2 (a subkey per job): nothing done\n';
  return [
    c.status === 'dry-run' ? 'DRY RUN: nothing was written. The upgrade would:' : `upgraded to key scheme 2 (a subkey per job). Backup of the store as it was: ${c.backup}`,
    `  items: ${c.items} (every sealed column sealed again under the new key: ${c.resealed} value(s))`,
    `  party keys: ${c.partyKeys.rebuilt} rebuilt from the party, ${c.partyKeys.wrapped} wrapped (not their party's: kept as they matched), ${c.partyKeys.none} with none`,
    `  sender buckets pinned to what the ledger holds: ${c.pins}`,
    `  threads: ${c.threads}; messages: ${c.messages.rebuilt} rebuilt, ${c.messages.wrapped} wrapped (no day found)`,
    `  copies of message keys: screen hits ${c.screenHits.mapped} mapped / ${c.screenHits.wrapped} wrapped; snapshot anchors ${c.anchors.mapped} / ${c.anchors.wrapped}; draftFor ${c.draftFor.mapped} / ${c.draftFor.wrapped}`,
    `  seat mark: ${c.seatMark}`,
    `  outcome watches not on their item's hash, kept as they are: ${c.watchesKept}`,
    '  unchanged: external refs, content hashes, hold refs, thread anchors, the journal and the settled logs',
    '',
  ].join('\n');
}
