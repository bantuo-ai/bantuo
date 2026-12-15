// Splits a long test file across several vitest files so they run in parallel (12/13: one file ran
// for 6 minutes alone while the rest of the suite had finished). A `<name>.suite.ts` declares its
// top-level groups with `sdescribe`; each `<name>.part<k>.test.ts` sets the shard and imports the
// suite, and runs every n-th group. Every group runs in exactly one part; each part file is its own
// module, so the suite's file-level state (`let r`, hooks) is per part as it was per file.
import { describe } from 'vitest';

const g = globalThis as { __bantuoShard?: { k: number; n: number } };
let next = 0;
export const sdescribe: typeof describe = ((name: string, fn?: () => void) => {
  const i = next++;
  const s = g.__bantuoShard;
  if (s && i % s.n !== s.k) return;
  return describe(name, fn);
}) as typeof describe;
export function setShard(k: number, n: number): void { g.__bantuoShard = { k, n }; }
