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
 * The key external refs are built under (security review F6): derived from the store key,
 * so it is per person, never leaves the machine, and is separate from the store's own uses
 * of that key. A ref built from a name is an HMAC under it (`keyedRef` in `@bantuo/packs`);
 * the plane sees only that.
 */
export function refKey(storeKey: Buffer): Buffer {
  return createHmac('sha256', storeKey).update('bantuo/edge/ref-key/v1').digest();
}
