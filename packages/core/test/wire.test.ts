import { describe, expect, it } from 'vitest';
import { CAPS, checkedLink, cleanPartyName, ItemDigest, PartyKeys, ItemsPost, Ruling, RulingsPost, Tuple, tupleHash } from '../src/wire.ts';
import { decisionTypeId, parseDecisionType, rulingId } from '../src/ids.ts';
import { CONTENT_1, CONTENT_2, ITEM, MANIFEST_HASH, TUPLE, TUPLE_HASH } from './fixtures.ts';

const span = (n: number) => ({ text: 'x'.repeat(n), start: 0, end: n });

function digest(over: Record<string, unknown> = {}) {
  return {
    channel: 'linkedin', kind: 'invite', manifestHash: MANIFEST_HASH, externalRef: 'urn:li:invitation:7001',
    deepLink: 'https://www.linkedin.com/mynetwork/invitation-manager/',
    contentHash: CONTENT_1, party: {}, receivedAt: '2026-12-01T08:55:00Z',
    triggerHits: [], firstOfKind: false, personWritten: false, spans: [span(10)], ...over,
  };
}

function ruling(over: Record<string, unknown> = {}) {
  return {
    itemId: ITEM, contentHash: CONTENT_1, decisionType: 'linkedin.invite.ignore', answer: 'settle',
    wouldBe: 'ignore', basis: { kind: 'quote', span: span(20) }, reason: 'recruiter spam',
    confidence: 0.9, tuple: TUPLE, edgeChecks: [], ...over,
  };
}

describe('caps are enforced in the schema', () => {
  it(`a span of ${CAPS.span} passes and ${CAPS.span + 1} fails`, () => {
    expect(ItemDigest.safeParse(digest({ spans: [span(CAPS.span)] })).success).toBe(true);
    expect(ItemDigest.safeParse(digest({ spans: [span(CAPS.span + 1)] })).success).toBe(false);
  });

  it(`a reason of ${CAPS.reason + 1} characters fails`, () => {
    expect(Ruling.safeParse(ruling({ reason: 'r'.repeat(CAPS.reason) })).success).toBe(true);
    expect(Ruling.safeParse(ruling({ reason: 'r'.repeat(CAPS.reason + 1) })).success).toBe(false);
  });

  it(`a draft over ${CAPS.draft} characters fails (D4)`, () => {
    expect(Ruling.safeParse(ruling({ draft: 'd'.repeat(CAPS.draft) })).success).toBe(true);
    expect(Ruling.safeParse(ruling({ draft: 'd'.repeat(CAPS.draft + 1) })).success).toBe(false);
  });

  it(`${CAPS.itemsPerPost} items a post pass and ${CAPS.itemsPerPost + 1} fail`, () => {
    expect(ItemsPost.safeParse({ items: Array.from({ length: CAPS.itemsPerPost }, () => digest()) }).success).toBe(true);
    expect(ItemsPost.safeParse({ items: Array.from({ length: CAPS.itemsPerPost + 1 }, () => digest()) }).success).toBe(false);
    expect(RulingsPost.safeParse({ rulings: Array.from({ length: CAPS.rulingsPerPost + 1 }, () => ruling()) }).success).toBe(false);
  });

  it('a span whose end is not after its start fails', () => {
    expect(ItemDigest.safeParse(digest({ spans: [{ text: 'abc', start: 5, end: 5 }] })).success).toBe(false);
  });

  it('an unknown field is refused, never ignored', () => {
    expect(ItemDigest.safeParse(digest({ body: 'the whole message' })).success).toBe(false);
    expect(Ruling.safeParse(ruling({ fullText: 'x' })).success).toBe(false);
    for (const basis of [
      { kind: 'quote', span: span(5), body: 'x' },
      { kind: 'rule', rule: 'a@1', span: span(5), body: 'x' },
      { kind: 'precedent', precedentId: ITEM, body: 'x' },
    ]) expect(Ruling.safeParse(ruling({ basis })).success).toBe(false);
  });
});

describe('a rule basis must cite ruleId@version (I6)', () => {
  it('with a version it passes', () => {
    expect(Ruling.safeParse(ruling({ basis: { kind: 'rule', rule: 'no-recruiters@3', span: span(12) } })).success).toBe(true);
  });
  it.each(['no-recruiters', 'no-recruiters@', 'no-recruiters@0', 'no-recruiters@v3'])('"%s" is rejected', (rule) => {
    expect(Ruling.safeParse(ruling({ basis: { kind: 'rule', rule, span: span(12) } })).success).toBe(false);
  });
  it('a tuple citing a rule without a version is rejected', () => {
    expect(Tuple.safeParse({ ...TUPLE, rules: ['no-recruiters'] }).success).toBe(false);
  });
});

describe('ids', () => {
  it('a decision type round-trips and refuses bad segments', () => {
    const id = decisionTypeId('email', 'newsletter', 'archive');
    expect(id).toBe('email.newsletter.archive');
    expect(parseDecisionType(id)).toEqual({ channel: 'email', kind: 'newsletter', action: 'archive' });
    expect(() => decisionTypeId('email', 'News', 'archive')).toThrow();
    expect(() => parseDecisionType('slack.dm.ignore')).toThrow();
  });

  it('the tuple hash ignores the order rules are cited in', () => {
    const a = tupleHash({ ...TUPLE, rules: ['a@1', 'b@2'] });
    expect(tupleHash({ ...TUPLE, rules: ['b@2', 'a@1'] })).toBe(a);
    expect(tupleHash({ ...TUPLE, rules: ['a@1', 'b@3'] })).not.toBe(a);
    expect(tupleHash({ ...TUPLE, model: 'claude-opus-5-5' })).not.toBe(TUPLE_HASH);
  });

  it('the ruling id is fixed by item, content and tuple, and changes with any of them', () => {
    const id = rulingId(ITEM, 1, CONTENT_1, TUPLE_HASH);
    expect(rulingId(ITEM, 1, CONTENT_1, TUPLE_HASH)).toBe(id);
    expect(rulingId(ITEM, 1, CONTENT_2, TUPLE_HASH)).not.toBe(id);
    expect(rulingId(ITEM, 1, CONTENT_1, tupleHash({ ...TUPLE, extractorVersion: '0.1.1' }))).not.toBe(id);
    // Content that returns to an earlier version is a later observation: a fresh ruling, not the voided one.
    expect(rulingId(ITEM, 3, CONTENT_1, TUPLE_HASH)).not.toBe(id);
    expect(() => rulingId(ITEM, 0, CONTENT_1, TUPLE_HASH)).toThrow();
  });
});

describe('the party line (T3, 12/3)', () => {
  it(`a party name of ${CAPS.partyName} passes, ${CAPS.partyName + 1} or empty fails; an old digest without one still parses`, () => {
    expect(ItemDigest.safeParse(digest({ party: { name: 'n'.repeat(CAPS.partyName) } })).success).toBe(true);
    expect(ItemDigest.safeParse(digest({ party: { name: 'n'.repeat(CAPS.partyName + 1) } })).success).toBe(false);
    expect(ItemDigest.safeParse(digest({ party: { name: '' } })).success).toBe(false);
    expect(ItemDigest.safeParse(digest({ party: {} })).success).toBe(true);
    expect(ItemDigest.safeParse(digest({ party: { name: 'A', nickname: 'x' } })).success).toBe(false); // strict
  });

  it('a name with a control, format or separator character, or only white space, is refused; one with outer spaces is trimmed', () => {
    for (const bad of ['A\nB', 'A\rB', 'A\u0000B', 'A\tB', 'A\u202eB', 'A\u202aB', 'A\u2066B', 'A\u2069B', 'A\u200bB', 'A\u2028B', 'A\u2029B', 'A\u00adB', '   ', '\u00a0'])
      expect(ItemDigest.safeParse(digest({ party: { name: bad } })).success, JSON.stringify(bad)).toBe(false);
    const ok = ItemDigest.parse(digest({ party: { name: '  Avery Example  ' } }));
    expect(ok.party.name).toBe('Avery Example');
  });

  it('cleanPartyName: forbidden characters and runs of space become one space; trimmed; cut at 200 on a code point; blank gives none', () => {
    expect(cleanPartyName(' Avery\u202e \n Example\u2066 ')).toBe('Avery Example');
    expect(cleanPartyName('\u200b\n\t')).toBeUndefined();
    expect(cleanPartyName(undefined)).toBeUndefined();
    expect(cleanPartyName(`${'n'.repeat(199)}😀`)).toBe('n'.repeat(199));
    for (const s of ['A\u202eB', 'x'.repeat(500), ' a \u2029 b ']) expect(PartyKeys.safeParse({ name: cleanPartyName(s) }).success).toBe(true);
  });

  it('checkedLink: https on a listed host exactly, within the cap, else null', () => {
    const LI = ['www.linkedin.com'];
    expect(checkedLink('https://www.linkedin.com/pub/a/', LI)).toBe('https://www.linkedin.com/pub/a/');
    for (const bad of ['http://www.linkedin.com/pub/a/', 'https://www.linkedin.com:444/', 'https:\\\\evil.example/', 'https://www.linkedin.com/ a', 42, null])
      expect(checkedLink(bad, LI), String(bad)).toBeNull();
    // Credentials, on a reserved example host.
    expect(checkedLink('https://www.example.com/x', ['www.example.com'])).toBe('https://www.example.com/x');
    expect(checkedLink('https://u@www.example.com/x', ['www.example.com'])).toBeNull();
    expect(checkedLink(`https://www.linkedin.com/${'a'.repeat(600)}`, LI, 512)).toBeNull();
    expect(checkedLink('https://www.linkedin.com/pub/a/', [])).toBeNull();
  });
});
