import { createHash } from 'node:crypto';
import { canonicalBytes } from './canonical.ts';

/** A SHA-256 digest as 64 lowercase hex characters. */
export type Hex256 = string & { readonly __brand: 'Hex256' };

export const HEX256 = /^[0-9a-f]{64}$/;

export function isHex256(s: unknown): s is Hex256 {
  return typeof s === 'string' && HEX256.test(s);
}

export function sha256Hex(data: Uint8Array | string): Hex256 {
  return createHash('sha256').update(data).digest('hex') as Hex256;
}

/** SHA-256 of the canonical JSON of a value. */
export function hashCanonical(value: unknown): Hex256 {
  return sha256Hex(canonicalBytes(value));
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) throw new Error('not lowercase hex');
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}
