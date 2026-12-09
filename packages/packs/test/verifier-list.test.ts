import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { manifestHash, PackManifest } from '@bantuo/core';
import { LINKEDIN_MANIFEST_0_3_0, LINKEDIN_MANIFEST_0_4_0 } from '../src/linkedin/manifest.ts';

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
   * 12/4, third round (R5): 0.4.0 is published here and is NOT on the verifier's list yet: the ledger does not list it, and
   * the verifier's list must never run ahead of the ledger's (while an epoch draws, an item under a manifest on the
   * verifier's list must say the ledger listed it). It joins both lists in one change. Until then this test holds the
   * verifier's list to the published manifests the ledger lists, and to nothing else.
   */
  const listedByTheLedger = [v020, LINKEDIN_MANIFEST_0_3_0];
  const notYet = [LINKEDIN_MANIFEST_0_4_0];

  it('GUARD: every published manifest the ledger lists is on the list with the hash computed from the pack, and nothing else is (0.4.0 not yet)', () => {
    const src = readFileSync(new URL('../../verify/src/manifest-list.ts', import.meta.url), 'utf8');
    const listed = [...src.matchAll(/\{ id: '([^']+)', version: '([^']+)', hash: '([0-9a-f]{64})' \}/g)].map((m) => ({ id: m[1], version: m[2], hash: m[3] }));
    expect(listed).toEqual(listedByTheLedger.map((m) => ({ id: m.id, version: m.version, hash: manifestHash(m) })));
    expect(listed.map((m) => m.version)).toEqual(['0.2.0', '0.3.0']);
    for (const m of notYet) expect(listed.map((x) => x.hash)).not.toContain(manifestHash(m));
  });
});
