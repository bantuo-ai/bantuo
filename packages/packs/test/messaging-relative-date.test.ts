import { describe, expect, it } from 'vitest';
import { MESSAGING_2026_12S_MARKERS as M } from '../src/linkedin/layouts/messaging-2026-12s.ts';

describe('messaging list dates (12/13 audit: the console reads relative forms)', () => {
  it('takes relative forms as dates, and still not free text', () => {
    for (const d of ['now', '5m', '3h', '2d', '1w', '4mo', '1y', '2yr', 'Dec 13', '9:41 PM', 'Yesterday']) expect(M.date.test(d), d).toBe(true);
    for (const d of ['5 minutes later', 'mom', 'hello']) expect(M.date.test(d), d).toBe(false);
  });
});
