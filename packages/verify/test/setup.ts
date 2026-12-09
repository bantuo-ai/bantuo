import { vi } from 'vitest';
import { ACCEPTED_IN_TESTS } from './accepted.ts';

/**
 * The verifier ships the hashes of the published pack manifests (`src/manifest-list.ts`) and
 * accepts no other; there is no option, flag or environment variable to add one. The tests
 * use made-up manifests, so THIS FILE (test setup only; it is not in the package) widens the
 * list for every test file to the hashes in `ACCEPTED_IN_TESTS`. A test that is about the
 * list itself removes its manifest from that set, or reads the real list with
 * `vi.importActual`.
 */
vi.mock('../src/manifest-list.ts', async (orig) => {
  const real = await orig<typeof import('../src/manifest-list.ts')>();
  return { ...real, isAcceptedManifest: (hash: string) => ACCEPTED_IN_TESTS.has(hash) || real.isAcceptedManifest(hash) };
});
