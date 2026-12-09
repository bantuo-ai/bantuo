import { MANIFEST_HASH } from './p5-fixture.ts';

/** The manifest hashes the tests' setup adds to the verifier's accepted list (see `setup.ts`). */
export const ACCEPTED_IN_TESTS = new Set<string>([MANIFEST_HASH]);
