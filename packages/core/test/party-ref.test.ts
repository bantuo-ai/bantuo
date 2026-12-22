import { describe, expect, it } from 'vitest';
import { canonicalAddress, ItemDigest, linkedinIdentityOf, LI_MEMBER_ID, partyIdentityInput, PartyKeys, X_USER_ID } from '../src/index.ts';

/** Party keys P1 (12/20): one KIND-tagged identity per channel, never a handle or a display name. Every value is made up. */
const MEMBER = 'ACoAAMadeUpMadeUpMadeUpMadeUpMadeUp0123';
describe('partyIdentityInput', () => {
  it('GUARD: X is the numeric author id, never the handle', () => {
    expect(partyIdentityInput('x', { authorId: '1234567890123456789' })).toBe('x:id:1234567890123456789');
    expect(partyIdentityInput('x', { profileUrl: 'https://x.com/madeup_user' })).toBeNull();
    expect(partyIdentityInput('x', { authorId: '0123' })).toBeNull();
    expect(partyIdentityInput('x', { authorId: '12a' })).toBeNull();
    expect(partyIdentityInput('x', { authorId: '1'.repeat(21) })).toBeNull();
  });
  it('GUARD: a LinkedIn member id keeps its case (full shape only); a vanity id is lower-cased; the kinds never collide', () => {
    expect(MEMBER).toHaveLength(39);
    expect(LI_MEMBER_ID.test(MEMBER)).toBe(true);
    expect(partyIdentityInput('linkedin', { profileUrl: `https://www.linkedin.com/in/${MEMBER}/` })).toBe(`linkedin:member:${MEMBER}`);
    // The same letters in another case are another id, and not a member id's shape once lower-cased: a vanity.
    expect(partyIdentityInput('linkedin', { profileUrl: `/in/${MEMBER.toLowerCase()}/` })).toBe(`linkedin:vanity:${MEMBER.toLowerCase()}`);
    // A loose prefix is not a member id: too short, or too long.
    expect(partyIdentityInput('linkedin', { profileUrl: '/in/ACoAAshort/' })).toBe('linkedin:vanity:acoaashort');
    expect(partyIdentityInput('linkedin', { profileUrl: `/in/${MEMBER}X/` })).toBe(`linkedin:vanity:${MEMBER.toLowerCase()}x`);
    expect(partyIdentityInput('linkedin', { profileUrl: '/in/Dana-Madeup/en/?trk=x' })).toBe('linkedin:vanity:dana-madeup');
    expect(partyIdentityInput('linkedin', { profileUrl: 'https://www.linkedin.com/in/madeup-Ren%C3%A9/' })).toBe('linkedin:vanity:madeup-rené');
    expect(partyIdentityInput('linkedin', { profileUrl: 'https://www.linkedin.com/company/madeup/' })).toBeNull();
    expect(partyIdentityInput('linkedin', {})).toBeNull();
  });
  it('a LinkedIn link without www, or with the host in capitals, is the same identity', () => {
    for (const h of [`https://linkedin.com/in/${MEMBER}/`, `HTTPS://WWW.LINKEDIN.COM/in/${MEMBER}`, `https://WWW.LinkedIn.com/in/${MEMBER}/`]) {
      expect(linkedinIdentityOf(h)).toBe(`member:${MEMBER}`);
    }
    expect(linkedinIdentityOf('https://linkedin.com.evil.example/in/dana-madeup/')).toBeNull();
  });
  it('GUARD: email is the address NFC, trimmed, lower-cased, its domain in ASCII, with no Gmail dot or plus folding', () => {
    expect(partyIdentityInput('email', { address: ' Ana.Made+up@MADEUP.example ' })).toBe('email:addr:ana.made+up@madeup.example');
    expect(partyIdentityInput('email', { address: 'anamadeup@example.org' })).not.toBe(partyIdentityInput('email', { address: 'ana.madeup@example.org' }));
    expect(canonicalAddress('ana@bücher.example')).toBe('ana@xn--bcher-kva.example');
    expect(canonicalAddress(`${'a'.repeat(70)}@example.org`)).toBe(`${'a'.repeat(70)}@example.org`);
    expect(canonicalAddress(`${'a'.repeat(320)}@example.org`)).toBeNull();
    expect(partyIdentityInput('email', { address: 'not an address' })).toBeNull();
  });
  it('no keys, or a key of another channel: null (never guessed)', () => {
    expect(partyIdentityInput('x', undefined)).toBeNull();
    expect(partyIdentityInput('email', { authorId: '123' })).toBeNull();
    expect(partyIdentityInput('linkedin', { address: 'a@example.org' })).toBeNull();
  });
  it('the wire takes authorId as digits only, and only on an X item', () => {
    expect(PartyKeys.safeParse({ handle: 'madeup', authorId: '42' }).success).toBe(true);
    expect(PartyKeys.safeParse({ authorId: '@madeup' }).success).toBe(false);
    expect(PartyKeys.safeParse({ authorId: '0' }).success).toBe(false);
    expect(X_USER_ID.test('42')).toBe(true);
    const base = {
      kind: 'reply', manifestHash: 'a'.repeat(64), externalRef: 'ref-1', deepLink: 'https://x.com/madeup_a/status/1', contentHash: 'b'.repeat(64),
      receivedAt: '2026-12-01T08:55:00Z', triggerHits: [], firstOfKind: false, personWritten: false, spans: [],
    };
    const xr = ItemDigest.safeParse({ ...base, channel: 'x', party: { handle: 'madeup', authorId: '42' } });
    const li = ItemDigest.safeParse({ ...base, channel: 'linkedin', party: { handle: 'madeup', authorId: '42' } });
    expect(xr.success, JSON.stringify(xr.error?.issues)).toBe(true);
    expect(li.success).toBe(false);
  });
});
