import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { manifestHash, PackManifest } from '@bantuo/core';
import { LINKEDIN_MANIFEST_0_3_0, LINKEDIN_MANIFEST_0_4_0 } from '../src/linkedin/manifest.ts';
import { linkedinPack, x } from '../src/index.ts';

/**
 * The verifier ships the hashes of the published pack manifests and accepts no other (the
 * second look of 12/4, V5: a ledger could otherwise score checks under a manifest of its
 * own). This test keeps that list in step with the pack: each hash is RECOMPUTED here from
 * the pack's own manifests, and the verifier's list (read as text: this package does not
 * depend on the verifier) must hold exactly those, under the same id and version. A new
 * manifest version, or a change to one, fails here until the verifier's list changes with it.
 */
describe('the verifier\'s accepted list is the pack\'s published manifests', () => {
  /** 0.2.0: 0.3.0 without each kind's card shape and marks (the pack keeps no separate object for it). */
  const v020 = PackManifest.parse({ ...LINKEDIN_MANIFEST_0_3_0, version: '0.2.0', kinds: LINKEDIN_MANIFEST_0_3_0.kinds.map(({ card: _c, marks: _m, ...k }) => k) });
  /**
   * 12/4, third round (R5): the verifier's list must never run ahead of the ledger's (while an epoch draws, an item under a
   * manifest on the verifier's list must say the ledger listed it). 0.4.0 joined both lists in one change, at cutover
   * piece B6 (12/10), inside verifier 0.18.0. This test holds the verifier's list to the published manifests the ledger
   * lists, and to nothing else.
   */
  const listedByTheLedger = [v020, LINKEDIN_MANIFEST_0_3_0, LINKEDIN_MANIFEST_0_4_0, x.X_MANIFEST_0_1_0];

  it('GUARD: every published manifest the ledger lists is on the list with the hash computed from the pack, and nothing else is (0.4.0 since B6)', () => {
    const src = readFileSync(new URL('../../verify/src/manifest-list.ts', import.meta.url), 'utf8');
    const listed = [...src.matchAll(/\{ id: '([^']+)', version: '([^']+)', hash: '([0-9a-f]{64})' \}/g)].map((m) => ({ id: m[1], version: m[2], hash: m[3] }));
    expect(listed).toEqual(listedByTheLedger.map((m) => ({ id: m.id, version: m.version, hash: manifestHash(m) })));
    expect(listed.map((m) => `${m.id} ${m.version}`)).toEqual(['pack-linkedin 0.2.0', 'pack-linkedin 0.3.0', 'pack-linkedin 0.4.0', 'pack-x 0.1.0']);
  });

  it('GUARD: the manifest the pack registers is on the verifier\'s list (registering one the verifier does not accept would leave every check scored under it out of the rate)', () => {
    const src = readFileSync(new URL('../../verify/src/manifest-list.ts', import.meta.url), 'utf8');
    expect(src).toContain(`hash: '${manifestHash(linkedinPack.manifest)}'`);
  });

  it('GUARD: the X manifest\'s pinned hash is its own (pack-x 0.1.0 on the verifier\'s list since 0.23.0, founder 12/15)', () => {
    expect(manifestHash(x.X_MANIFEST_0_1_0)).toBe(x.X_MANIFEST_HASH_0_1_0);
    expect(manifestHash(x.X_MANIFEST)).toBe(x.X_MANIFEST_HASH_0_1_0);
  });
});
