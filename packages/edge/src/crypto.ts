import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM for the local store. Each value gets a fresh 12-byte nonce and is bound to its
 * row and column by the associated data, so a ciphertext copied into another row fails to
 * open. Layout: nonce (12) ‖ tag (16) ‖ ciphertext.
 */
export function seal(key: Buffer, plaintext: string, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function open(key: Buffer, sealed: Uint8Array, aad: string): string {
  const b = Buffer.from(sealed);
  if (b.length < 28) throw new Error('sealed value too short');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(Buffer.from(aad, 'utf8'));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

/** A keyed hash, for matching values (a party's name) without storing them in the clear. */
export function blindIndex(key: Buffer, value: string): string {
  return createHmac('sha256', key).update('bantuo/edge/index/v1\n').update(value).digest('hex');
}

/**
 * A-3 (12/5, after the review of F6): a SENDER BUCKET, one of 256, for the ledger's
 * one-case-per-sender rule. The first byte (2 hex characters) of an HMAC-SHA-256 under the
 * store key of its own label (core's `SENDER_BUCKET_LABEL`, "adapt-sender/v1": not the label
 * of `blindIndex`, so a bucket says nothing of the store's index) and the party's key.
 *
 * What it is and is not. It is one per party KEY: the profile handle when the page gave one,
 * else the display name. So a sender who changes their name (with no handle read) gets a new
 * bucket; two senders share a bucket about 1 time in 256 (among 8 senders, about 1 time in
 * 10 some two do: one case fewer, which keeps the evidence: the safe side); and a new store
 * key puts everyone in new buckets. 256 values cannot name a person.
 */
export function senderBucket(key: Buffer, partyKey: string, label: string): string {
  return createHmac('sha256', key).update(`${label}\n`).update(partyKey).digest('hex').slice(0, 2);
}

/**
 * The key external refs are built under (security review F6): derived from the store key,
 * so it is per person, never leaves the machine, and is separate from the store's own uses
 * of that key. A ref built from a name is an HMAC under it (`keyedRef` in `@bantuo/packs`);
 * the plane sees only that.
 */
export function refKey(storeKey: Buffer): Buffer {
  return createHmac('sha256', storeKey).update('bantuo/edge/ref-key/v1').digest();
}

/**
 * The key content hashes are made under (12/7): derived from the store key under its own
 * label, like the ref key, so it is per install, never leaves the machine, and is separate
 * from every other use of the store key. The ledger never sees it and cannot recompute a
 * hash made under it.
 */
export function contentKey(storeKey: Buffer): Buffer {
  return createHmac('sha256', storeKey).update('bantuo/edge/content-key/v1').digest();
}

/**
 * An item's KEYED content hash: 64 hex characters, as the unkeyed one was, so everything that
 * only compares it (the ledger, the folds, the verifier) is unchanged.
 *
 *   itemSubkey  = HMAC-SHA-256(contentKey, "bantuo/edge/content-item/v1\n" + itemKey)
 *   contentHash = HMAC-SHA-256(itemSubkey, "bantuo/content/v2\n" + canonical)
 *
 * `itemKey` is the store's key of the item (`channel|externalRef`); `canonical` is the
 * canonical JSON of what the hash covers (`{kind, body}` or `{kind, basis}`). The subkey is
 * per item: equal text under two items gives two hashes, and one item's text can be proved
 * to a third party by showing that item's subkey, never the content key.
 */
export function keyedContentHash(key: Buffer, itemKey: string, canonical: Uint8Array): string {
  const sub = createHmac('sha256', key).update('bantuo/edge/content-item/v1\n').update(itemKey).digest();
  return createHmac('sha256', sub).update('bantuo/content/v2\n').update(canonical).digest('hex');
}
