import { describe, expect, it } from 'vitest';
import { LI_MEMBER_ID, partyIdentityInput } from '@bantuo/core';
import { memberIdOf, parseThreadPane, PLANTED_SELF, plantedThreadSearch, profileId, type PlantedPane } from '../src/linkedin/index.ts';

// Party keys P2 (12/20, a1): a LinkedIn conversation's pane gives the other party's MEMBER id, case kept, from the pane's
// own title link (and the participant's own message groups' links, which must agree). Never from a card, a shared post or
// another speaker; never guessed. Every name, id and text here is made up. Each guard has a test that fails when the guard
// is taken out on purpose (the PR says which were checked that way).

/** A made-up member id of the full shape (`ACoAA` and 34 more): mixed case on purpose. */
const MEMBER = 'ACoAAMadeUpMemberIdForTests0123456789ab';
const ITEM = 'dm-list:0123456789abcdef0123456789abcdef';
const PREVIEW = 'Could you share the format of one line?';
const pane = (over: Partial<PlantedPane> = {}): PlantedPane => ({
  participant: 'Rowan Madeup', slug: MEMBER, headline: 'Reliability lead at Fabrikam Example', threadId: '2-ZmFrZS10aHJlYWQtOQ==',
  messages: [
    { from: 'other', day: 'YESTERDAY', time: '10:01 PM', text: 'Do you replace a wrong ruling or keep it?' },
    { from: 'self', day: 'YESTERDAY', time: '11:01 PM', text: 'We keep it and add a correction next to it.' },
    { from: 'other', day: 'TODAY', time: '3:33 AM', text: PREVIEW },
  ],
  ...over,
});
const read = (p: PlantedPane, bound?: boolean) => {
  const r = parseThreadPane(plantedThreadSearch(p), { itemRef: ITEM, sender: p.participant, preview: PREVIEW, selfProfile: PLANTED_SELF.slug, ...(bound !== undefined ? { bound } : {}) });
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r.thread;
};

describe('memberIdOf: a profile link\'s member id, case kept', () => {
  it('takes the full member shape only, with or without the origin; keeps its case; never a vanity id', () => {
    expect(LI_MEMBER_ID.test(MEMBER)).toBe(true);
    expect(memberIdOf(`/in/${MEMBER}/`)).toBe(MEMBER);
    expect(memberIdOf(`https://www.linkedin.com/in/${MEMBER}/`)).toBe(MEMBER);
    expect(memberIdOf(`/in/${MEMBER}`)).toBe(MEMBER);
    expect(memberIdOf('/in/rowan-madeup-0j/')).toBeNull();
    expect(memberIdOf(`/in/${MEMBER.slice(0, -1)}/`)).toBeNull();
    expect(memberIdOf(`/in/${MEMBER}x/`)).toBeNull();
    expect(memberIdOf(`/in/${MEMBER}/detail/`)).toBeNull();
    expect(memberIdOf(undefined)).toBeNull();
    // profileId, the edge's matching key, is unchanged: lower-cased.
    expect(profileId(`/in/${MEMBER}/`)).toBe(MEMBER.toLowerCase());
  });
});

describe('the pane\'s member id (`ThreadRead.participantMemberId`)', () => {
  it('GUARD: a pane titled by a member id gives it, case kept; its identity is `linkedin:member:` with that case', () => {
    const th = read(pane());
    expect(th.participantMemberId).toBe(MEMBER);
    // The profile link the edge matches on stays lower-cased, as before.
    expect(th.participantHref).toBe(`https://www.linkedin.com/in/${MEMBER.toLowerCase()}/`);
    expect(partyIdentityInput('linkedin', { profileUrl: `https://www.linkedin.com/in/${th.participantMemberId}/` })).toBe(`linkedin:member:${MEMBER}`);
  });

  it('a pane titled by a vanity id gives none (never guessed)', () => {
    expect(read(pane({ slug: 'rowan-madeup-0j' })).participantMemberId).toBeUndefined();
  });

  it('GUARD: the title and the participant\'s own message links naming two member ids (case apart) give none', () => {
    // LinkedIn's matching key is the lower-cased id, so the pane is read; the member ids themselves differ: no key.
    const other = `ACoAA${MEMBER.slice(5).toLowerCase()}`;
    const th = read(pane({ titled: { name: 'Rowan Madeup', slug: other } }));
    expect(th.participantMemberId).toBeUndefined();
  });

  it('the person\'s own messages, under their own profile, never give the participant\'s id', () => {
    const th = read(pane({ slug: 'rowan-madeup-0j' }));
    expect(th.participantMemberId).toBeUndefined();
    expect(PLANTED_SELF.slug).not.toBe(MEMBER);
  });

  it('GUARD (review of #13068, S1): a FIRST bind gives the id only when the search lists one conversation under that name; a bound read gives it', () => {
    const twin = pane({ moreRows: [{ name: 'Rowan Madeup', date: 'Jan 2', preview: 'Another conversation under the same name' }] });
    expect(read(twin).participantMemberId).toBeUndefined();
    expect(read(twin, true).participantMemberId).toBe(MEMBER);
    // Another name in the list does not count.
    expect(read(pane({ moreRows: [{ name: 'Sam Madeup', date: 'Jan 2', preview: 'Something else' }] })).participantMemberId).toBe(MEMBER);
  });
});
