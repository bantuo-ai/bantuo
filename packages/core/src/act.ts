import { z } from 'zod';
import { UUID } from './ids.ts';
import { HEX256, hashCanonical, type Hex256 } from './hash.ts';
import { TIMESTAMP } from './wire.ts';
import { KILL_SWITCH_SCOPES } from './killswitch.ts';

/**
 * An act a person approves with one passkey touch (I9 machinery, T3 D3/D5): the exact
 * thing shown, as `{type, ids, person, nonce, expiresAt}`. The plane derives the WebAuthn
 * challenge from the act's hash, so one touch approves one named act and nothing else:
 * an assertion made for another hold, another item or another person carries another
 * challenge. The event that records the act stores this hash.
 */
export const ACT_TYPES = ['hold.release', 'passkey.remove', 'passkey.add', 'killswitch.off', 'party.erase'] as const;

const common = {
  person: z.string().regex(UUID),
  /** 32 random bytes, hex: two acts on the same ids never share a hash. */
  nonce: z.string().regex(HEX256),
  expiresAt: z.string().regex(TIMESTAMP),
};

export const Act = z.discriminatedUnion('type', [
  /** Release hold `holdId` on item `itemId`. */
  z.strictObject({ type: z.literal('hold.release'), ids: z.strictObject({ holdId: z.string().regex(UUID), itemId: z.string().regex(UUID) }), ...common }),
  /** Remove passkey `credentialId` (approved with another of the person's passkeys). */
  z.strictObject({ type: z.literal('passkey.remove'), ids: z.strictObject({ credentialId: z.string().regex(/^[A-Za-z0-9_-]{1,1366}$/) }), ...common }),
  /** Add a passkey while the person already has one (GAP-203): approved with a passkey they already hold. Names no id: the nonce makes it one act. */
  z.strictObject({ type: z.literal('passkey.add'), ids: z.strictObject({}), ...common }),
  /** Turn the kill switch for `scope` off again (GAP-193(e), I5: a stop is free, lifting it takes a passkey). */
  z.strictObject({ type: z.literal('killswitch.off'), ids: z.strictObject({ scope: z.enum(KILL_SWITCH_SCOPES) }), ...common }),
  /**
   * Erase one third party (per-party keys P4): destroy the key `keyId`, for good. The act names the key's random id and
   * nothing of the party: `items` is how many items the screen said it covers, so what was shown is what is approved.
   */
  z.strictObject({ type: z.literal('party.erase'), ids: z.strictObject({ keyId: z.string().regex(UUID), items: z.number().int().min(0).max(1_000_000) }), ...common }),
]);
export type Act = z.infer<typeof Act>;

/** The act's hash: SHA-256 over the canonical JSON of a domain tag and the act. */
export function actHash(act: Act): Hex256 {
  return hashCanonical(['bantuo/act/v1', act]);
}
