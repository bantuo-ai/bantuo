import { describe, expect, it } from 'vitest';
import { keyedRef } from '../src/index.ts';
import { parseXReads, PLANTED_X_RESPONSES, PLANTED_X_SELF, X_REPEAT_MIN_CHARS, X_SIGNALS, X_SURE_SIGNALS, xComparableText, xSignals } from '../src/x/index.ts';

// Bot and plug signals (12/16, console parity). Every text is made up; handles are madeup_ ones.
const sig = (body: string, o: { kind?: string; media?: boolean; repeated?: boolean } = {}) => xSignals({ body, kind: o.kind ?? 'reply', media: o.media ?? false, ...(o.repeated !== undefined ? { repeated: o.repeated } : {}) });

describe('xSignals: each signal', () => {
  it('link-drop: a link with almost no words, after the reply\'s leading mentions', () => {
    expect(sig('@planted_self https://t.co/madeup1')).toEqual({ codes: ['link-drop'], sure: true });
    expect(sig('@planted_self @madeup_ana see https://t.co/madeup1').codes).toContain('link-drop');
    // Words around the link: not a drop.
    expect(sig('@planted_self Here is the paper I mentioned on offline receipts https://t.co/madeup1').codes).not.toContain('link-drop');
  });
  it('the media\'s own trailing t.co link is not a dropped link; nor a quote\'s', () => {
    expect(sig('@planted_self https://t.co/madeupmedia', { media: true }).codes).toEqual([]);
    expect(sig('https://t.co/madeupquoted', { kind: 'quote' }).codes).toEqual([]);
    // A second link on a media post still counts.
    expect(sig('@planted_self https://t.co/madeup2 https://t.co/madeupmedia', { media: true }).codes).toContain('link-drop');
  });
  it('follow-bait', () => {
    for (const b of ['@planted_self follow for follow?', '@planted_self F4F', 'Followed you, follow back!', 'I follow back everyone']) {
      expect(sig(b).codes, b).toContain('follow-bait');
    }
  });
  it('bot-declared (the console\'s "93 bots", "my bots post")', () => {
    for (const b of ['@planted_self my bots post this every hour', 'We run 93 bots on this', 'I am an AI bot and I agree', 'This account is automated.']) {
      expect(sig(b).codes, b).toContain('bot-declared');
    }
  });
  it('plug-phrase (the console\'s "check it out" of their own thing)', () => {
    for (const b of ['@planted_self great point, check out my tool for this', 'Check our newsletter app', 'link in bio', 'Use promo code at checkout', 'DM me for promo']) {
      expect(sig(b).codes, b).toContain('plug-phrase');
    }
  });
  it('ordinary builder talk is not a sure signal (review 12/16: "100x", "more followers")', () => {
    expect(sig('@madeup_self this made our agent runs 100x cheaper, how do you check the receipts?').sure).toBe(false);
    expect(sig('@madeup_self how did you get more followers early on without paid ads?').sure).toBe(false);
  });
  it('spam-phrase', () => {
    for (const b of ['@planted_self Huge giveaway today', 'Airdrop is live, claim now', 'free crypto for the first 100']) {
      expect(sig(b).codes, b).toContain('spam-phrase');
    }
  });
  it('repeated-text comes from the caller (the edge\'s store) and is sure', () => {
    expect(sig('@planted_self Totally agree with this take', { repeated: true })).toEqual({ codes: ['repeated-text'], sure: true });
  });
  it('hints only: link-heavy, mostly-tags, self-promo', () => {
    const heavy = sig('@planted_self two reads on this https://t.co/madeupa and also this one https://t.co/madeupb');
    expect(heavy).toEqual({ codes: ['link-heavy'], sure: false });
    expect(sig('@planted_self #ai #agents #receipts @madeup_ana nice')).toEqual({ codes: ['mostly-tags'], sure: false });
    // The reply's own leading mentions are not tags.
    expect(sig('@planted_self @madeup_ana @madeup_ben How do you test the receipts?').codes).toEqual([]);
    expect(sig('@planted_self I\'m building something similar, how do you handle retries?')).toEqual({ codes: ['self-promo'], sure: false });
    expect(sig('This is great, check it out', { kind: 'quote' })).toEqual({ codes: ['self-promo'], sure: false });
  });
  it('codes come in X_SIGNALS order, once each; sure is exactly a sure code', () => {
    const s = sig('@planted_self giveaway! check out my app, follow back https://t.co/madeup https://t.co/madeup2', { repeated: true });
    expect(s.codes).toEqual(X_SIGNALS.filter((c) => s.codes.includes(c)));
    expect(new Set(s.codes).size).toBe(s.codes.length);
    expect(s.sure).toBe(true);
    for (const c of X_SIGNALS) expect(X_SURE_SIGNALS.includes(c)).toBe(!['link-heavy', 'mostly-tags', 'self-promo'].includes(c));
  });
});

describe('xSignals: ordinary replies are untouched', () => {
  it('none of the planted items has a signal', () => {
    const { items } = parseXReads(PLANTED_X_RESPONSES, PLANTED_X_SELF, keyedRef(new Uint8Array(32).fill(9)));
    expect(items.length).toBeGreaterThan(0);
    for (const it of items) expect(sig(it.body, { kind: it.kind, media: it.fields?.['media'] === 'yes' }).codes, it.body).toEqual([]);
  });
  it('substantive replies, questions and disagreements', () => {
    for (const b of [
      '@planted_self How do you check the receipt when the agent runs offline?',
      '@planted_self I disagree: a receipt nobody reads is theatre. What makes people read them?',
      '@planted_self We tried this with code review bots and the hard part was the follow-up, not the log.',
      '@planted_self with code that runs nightly, how often do the checks fail?',
      'Reading @planted_self on agent receipts this morning.',
    ]) expect(sig(b).codes, b).toEqual([]);
  });
});

describe('xComparableText', () => {
  it('drops leading mentions, links, case and punctuation', () => {
    expect(xComparableText('@planted_self Totally agree, with THIS take! https://t.co/madeup')).toBe('totally agree with this take');
    expect(xComparableText('@madeup_ana totally agree with this take')).toBe('totally agree with this take');
    expect(xComparableText('@planted_self https://t.co/madeup')).toBe('');
    expect(X_REPEAT_MIN_CHARS).toBeGreaterThan('thanks'.length);
  });
});
