import { defineConfig } from 'vitest/config';

// The fixtures' LinkedIn day labels ("Today", weekday names, "Dec 1") are written for a Pacific-time clock, and the edge
// resolves them in the machine's own zone, as the browser on that machine renders them. Pin the zone so the suite does
// not depend on where the Mac is (12/19: with the Mac on UTC+8, 17 edge and 3 plane tests failed on main).
process.env.TZ = 'America/Los_Angeles';

export default defineConfig({
  test: { include: ['test/**/*.test.ts'], testTimeout: 60_000 },
});
