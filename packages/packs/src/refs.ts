import { createHmac } from 'node:crypto';
import type { RefMaker } from './types.ts';

/**
 * Keyed external refs (security review F6, 12/2). A ref built from what a page shows (a
 * follower's name, an invitation's name and headline) used to be `sha256(name)`: anyone who
 * saw it could confirm a guessed name by hashing it. Now it is an HMAC-SHA256 under a key
 * only the person's machine holds (the edge derives it from its store key), so the plane
 * sees a stable ref it cannot reverse, and two people's edges give the same name different
 * refs.
 *
 * Layout: `<prefix>:<first 32 hex characters of HMAC(key, "bantuo/packs/ref/v1\n" prefix "\n" parts joined by "\n")>`.
 */
export function keyedRef(key: Uint8Array): RefMaker {
  if (key.length < 32) throw new Error('a ref key is at least 32 bytes');
  const k = Buffer.from(key);
  return (prefix: string, ...parts: string[]) =>
    `${prefix}:${createHmac('sha256', k).update(`bantuo/packs/ref/v1\n${prefix}\n${parts.join('\n')}`).digest('hex').slice(0, 32)}`;
}
