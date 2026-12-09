import { createHash, createHmac } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalBytes, hashCanonical, rulingId, witnessItemDigest, type Hex256, type ItemId, type ReceiptsFile } from '@bantuo/core';

/**
 * The guessing attack (the keyed content hash, 12/7), as a test helper. The attacker holds
 * the KIND and the TEXT of items it thinks a person received (a sender knows what it sent),
 * and no key. It searches whatever it was given of: every request body the edge sent, the
 * receipts export, the store's clear columns, the ledger's export. For each guessed item it
 * tries, in turn:
 *
 *   hash        both unkeyed forms of the content hash (SHA-256 of canonical `{kind, body}`,
 *               and of `{kind, basis}` for a guess that names a change basis), looked for
 *               anywhere on a surface;
 *   rulingId    the ruling's id made from a guessed hash and what the surface shows in the
 *               clear (an item id, an observation number, a tuple hash), looked for anywhere;
 *   itemDigest  the journal's item digest made from a guessed hash and the entry's clear
 *               fields, with the few values that are not clear searched (two flags, two
 *               small counts), compared with the entry's digest.
 *
 * Before the hash was keyed every guessed item is found by each of the three. With the
 * keyed hash none is found by any. Nothing here uses a key or any source of the edge's.
 */
export interface Guess { readonly kind: string; readonly body: string; readonly changeBasis?: readonly string[] | undefined; readonly party?: { readonly name?: string | undefined } | undefined }
export interface Surfaces {
  /** Texts to search as they are: request bodies, the store's clear columns, an export. */
  readonly texts: readonly string[];
  /** The receipts export, when the attacker holds it. */
  readonly receipts?: ReceiptsFile | null;
}
export interface AttackResult {
  /** How many of the guessed items were found by at least one of the three. */
  readonly found: number;
  /** How many were found by each. */
  readonly by: { readonly hash: number; readonly rulingId: number; readonly itemDigest: number };
}

/** The unkeyed hashes someone with the text can make: over the body, and over the basis when the guess names one that is in the body. */
export function unkeyedGuesses(g: Guess): Hex256[] {
  const out = [hashCanonical({ kind: g.kind, body: g.body })];
  const basis = g.changeBasis;
  if (basis && basis.length > 0 && basis.every((p) => p.length > 0 && g.body.includes(p))) out.push(hashCanonical({ kind: g.kind, basis: [...basis] }));
  return out;
}

const UUID_G = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HEX_G = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g;

export function guessAttack(guesses: readonly Guess[], s: Surfaces): AttackResult {
  const receiptsText = s.receipts ? JSON.stringify(s.receipts) : '';
  const all = [...s.texts, receiptsText].join('\n');
  // What the surfaces show in the clear: every id and every 64-hex value (a tuple hash is one of them).
  const uuids = [...new Set(all.match(UUID_G) ?? [])];
  const hexes = new Set(all.match(HEX_G) ?? []);
  const itemEntries = (s.receipts?.rows ?? []).flatMap((r) => (r.kind === 'post' ? r.entries : [])).filter((e) => e.type === 'item');
  const rulingEntries = (s.receipts?.rows ?? []).flatMap((r) => (r.kind === 'post' ? r.entries : [])).filter((e) => e.type === 'ruling');
  // The tuple hashes an attacker would try first: the ones the journal names; then every other 64-hex value.
  const tuples = [...new Set([...rulingEntries.map((e) => e.tupleHash), ...hexes])];
  let found = 0;
  const by = { hash: 0, rulingId: 0, itemDigest: 0 };
  for (const g of guesses) {
    const hashes = unkeyedGuesses(g);
    const byHash = hashes.some((h) => hexes.has(h));
    const byRuling = hashes.some((h) => uuids.some((item) => [1, 2].some((obs) => tuples.some((t) => hexes.has(rulingId(item as ItemId, obs, h, t as Hex256))))));
    const byDigest = hashes.some((h) => itemEntries.some((e) => {
      for (const firstOfKind of [false, true]) for (const personWritten of [false, true]) {
        for (let triggerHitCount = 0; triggerHitCount <= 4; triggerHitCount++) for (let spanCount = 0; spanCount <= 8; spanCount++) {
          const d = witnessItemDigest({
            channel: 'linkedin', kind: g.kind, contentHash: h, receivedAt: e.receivedAt, firstOfKind, personWritten, manifestHash: e.manifestHash as Hex256,
            triggerHitCount, spanCount, ...(e.contentKeyed === true ? { contentKeyed: true } : {}),
          }, e.nonce, e.after);
          if (d === e.digest) return true;
        }
      }
      return false;
    }));
    if (byHash) by.hash++;
    if (byRuling) by.rulingId++;
    if (byDigest) by.itemDigest++;
    if (byHash || byRuling || byDigest) found++;
  }
  return { found, by };
}

/** Every clear (non-blob) value of every table of a SQLite file, as one text: what someone with the file and no key reads. */
export function clearColumns(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = (db.prepare(`select name from sqlite_master where type = 'table'`).all() as Array<{ name: string }>).map((t) => t.name);
    return tables.flatMap((t) => (db.prepare(`select * from "${t}"`).all() as Array<Record<string, unknown>>)
      .map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).filter(([, v]) => !(v instanceof Uint8Array)))))).join('\n');
  } finally { db.close(); }
}

// ── The same attack on RAW BYTES, with a wider family of hashes ──────────────────────

/** Every file under a folder (or the one file), as bytes. `only`: keep a file by its path. */
export function rawBytes(path: string, only: (file: string) => boolean = () => true): Array<{ file: string; bytes: Buffer }> {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isFile()) return only(path) ? [{ file: path, bytes: readFileSync(path) }] : [];
  return readdirSync(path).sort().flatMap((name) => rawBytes(join(path, name), only));
}

/**
 * Every value someone with a guessed item and NO key might look for in a file's bytes. Wider
 * than what the edge ever made, on purpose: a hash of any of these in any of these forms
 * would let a guess be confirmed.
 *
 *   over        the body; each part of the change basis; each line of the body; the party's name;
 *               the canonical JSON `{kind, body}` and `{kind, basis}` under EVERY kind given
 *   with        SHA-256, SHA-1, MD5; HMAC-SHA-256 under an empty key and under 32 zero bytes
 *               (directly, and through the edge's own three-step construction for every item
 *               key given: a key that was never set)
 *   written as  64 hex (or 40, 32), the first 32 hex characters, base64, and the raw bytes
 */
export function rawNeedles(g: Guess, o: { kinds: readonly string[]; itemKeys: readonly string[] }): Buffer[] {
  const texts = [g.body, ...(g.changeBasis ?? []), ...g.body.split('\n').map((l) => l.trim()).filter((l) => l.length > 0), ...(g.party?.name ? [g.party.name] : [])];
  const canon: Uint8Array[] = [];
  for (const kind of new Set([g.kind, ...o.kinds])) {
    canon.push(canonicalBytes({ kind, body: g.body }));
    if (g.changeBasis && g.changeBasis.length) canon.push(canonicalBytes({ kind, basis: [...g.changeBasis] }));
  }
  const digests: Buffer[] = [];
  for (const input of [...texts.map((t) => Buffer.from(t, 'utf8')), ...canon]) for (const alg of ['sha256', 'sha1', 'md5']) digests.push(createHash(alg).update(input).digest());
  for (const key of [Buffer.alloc(0), Buffer.alloc(32)]) {
    const contentKey = createHmac('sha256', key).update('bantuo/edge/content-key/v1').digest();
    for (const c of canon) {
      digests.push(createHmac('sha256', key).update(c).digest());
      digests.push(createHmac('sha256', key).update('bantuo/content/v2\n').update(c).digest());
      for (const k of [key, contentKey]) for (const itemKey of o.itemKeys) {
        const sub = createHmac('sha256', k).update('bantuo/edge/content-item/v1\n').update(itemKey).digest();
        digests.push(createHmac('sha256', sub).update('bantuo/content/v2\n').update(c).digest());
      }
    }
  }
  return digests.flatMap((d) => [Buffer.from(d.toString('hex')), Buffer.from(d.toString('hex').slice(0, 32)), Buffer.from(d.toString('base64')), d]);
}

/** How many of the guessed items are found in these bytes, by any value of `rawNeedles`; and in which files. */
export function rawGuessAttack(guesses: readonly Guess[], files: ReadonlyArray<{ file: string; bytes: Buffer }>, o: { kinds: readonly string[]; itemKeys: readonly string[] }): { found: number; files: string[] } {
  let found = 0;
  const hit = new Set<string>();
  for (const g of guesses) {
    const needles = rawNeedles(g, o);
    let any = false;
    for (const f of files) {
      if (needles.some((n) => f.bytes.includes(n))) { any = true; hit.add(f.file); }
    }
    if (any) found++;
  }
  return { found, files: [...hit].sort() };
}
