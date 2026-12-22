import { describe, expect, it } from 'vitest';
import { linkedinIdentityOf } from '@bantuo/core';
import { partyProfileId } from '../src/linkedin/pages.ts';

/**
 * Party keys P1 (12/20): core's LinkedIn identity names the same profile as the packs' `partyProfileId` (the edge's
 * invite and connection matching key, which this change does not alter: still lower-cased). Core keeps a member id's
 * case, so the agreement is on the lower-cased value. Every href is made up.
 */
const MEMBER = 'ACoAAMadeUpMadeUpMadeUpMadeUpMadeUp0123';
const HREFS = [
  `https://www.linkedin.com/in/${MEMBER}/`, `/in/${MEMBER}`, '/in/acoaamadeup123', '/in/Dana-Madeup/fr/', '/in/dana-madeup/?miniProfileUrn=x',
  'https://www.linkedin.com/in/madeup-Ren%C3%A9/', '/in/ab/', '/in/%E0%A4%A/', 'https://www.linkedin.com/company/madeup/', '/in/a b/', '',
];
describe('core and packs name the same LinkedIn profile', () => {
  it('GUARD: wherever partyProfileId gives an id, core gives one whose value, lower-cased, is that id', () => {
    for (const h of HREFS) {
      const p = partyProfileId(h);
      const c = linkedinIdentityOf(h);
      if (p === null) { expect(c).toBeNull(); continue; }
      expect(c).not.toBeNull();
      expect(c!.replace(/^(member|vanity):/, '').toLowerCase()).toBe(p);
    }
  });
  it('partyProfileId is unchanged (lower-cased); core keeps a member id\'s case', () => {
    expect(partyProfileId(`https://www.linkedin.com/in/${MEMBER}/`)).toBe(MEMBER.toLowerCase());
    expect(linkedinIdentityOf(`https://www.linkedin.com/in/${MEMBER}/`)).toBe(`member:${MEMBER}`);
  });
});
