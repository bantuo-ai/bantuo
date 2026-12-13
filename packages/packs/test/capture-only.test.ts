import { describe, expect, it } from 'vitest';
import {
  commentCaptureOffer, commentIdOf, cut, detectWall, inviterCaptureOffer, isCaptureOnlyPageId, parsePage, PLANTED_INVITATIONS_SPLIT_HEAD,
  PLANTED_INSTRUCTIONS, PLANTED_NOTIFICATIONS_MENTION, PLANTED_PAGES, START_PAGES, URLS,
} from '../src/linkedin/index.ts';
import { keyedRef } from '../src/index.ts';
import type { PageRead, PageSpec } from '../src/types.ts';

// C4-1 and C5-1 (founder 12/12): capture-only pages. The pack OFFERS a post at a comment's own
// address and an inviter's profile, each built by code from parts the parser already validated on
// the card's own link, and yields nothing from such a page. Every fixture is synthetic (the
// planted pages, made-up ids and `.example` names); nothing here comes from a captured page.

const NOW = new Date('2026-12-12T12:00:00Z');
const REF = keyedRef(new Uint8Array(32).fill(9));
const [INVP, NOTP] = START_PAGES as [PageSpec, PageSpec, PageSpec];
const parse = (page: PageSpec, read: PageRead) => parsePage(page, read, NOW, REF);
const enc = encodeURIComponent;
const POST_A = 'https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000101/';

describe('C4-1: the notifications page offers each comment\'s post, at the comment\'s own address', () => {
  it('one offer per comment item, in the page\'s order, for that item\'s ref; the address is rebuilt from the card\'s own link', () => {
    const r = parse(NOTP, PLANTED_NOTIFICATIONS_MENTION);
    const comments = r.items.filter((i) => i.kind === 'comment');
    expect(comments).toHaveLength(3);
    expect(r.captureOffers?.map((o) => o.itemRef)).toEqual(comments.map((c) => c.externalRef));
    expect(r.captureOffers?.map((o) => [o.kind, o.page.captureOnly, o.page.pace, o.page.wantLinks])).toEqual(Array(3).fill(['post', 'post', 'list', true]));
    expect(r.captureOffers?.map((o) => o.page.url)).toEqual([
      `${POST_A}?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000201)')}`,
      `https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000104/?commentUrn=${enc('urn:li:comment:(7000000000000000104,7000000000000000203)')}`,
      `${POST_A}?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000202)')}`,
    ]);
    // The page id holds the item's keyed ref, never a name or an address.
    for (const o of r.captureOffers!) {
      expect(o.page.id).toBe(`capture-post:${o.itemRef}`);
      expect(isCaptureOnlyPageId(o.page.id)).toBe(true);
      // The address reads back, by the parser's own rule, as the item's comment id.
      expect(o.itemRef).toBe(REF('comment', commentIdOf(o.page.url)!));
    }
    // Nothing is offered as a page to follow: the edge decides, under --capture only.
    expect(r.follow).toEqual([]);
  });

  it('only the validated parts go in: the card link\'s other query parameters and its fragment never do', () => {
    const href = `${POST_A}?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000202)')}&trk=${enc('https://evil.example/x')}&dashCommentUrn=${enc('urn:li:fsd_comment:(7000000000000000202,urn:li:activity:7000000000000000101)')}#madeup`;
    const o = commentCaptureOffer('comment:abc', href)!;
    expect(o.page.url).toBe(`${POST_A}?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000202)')}`);
    expect(o.page.url).not.toMatch(/evil|trk|dash|#/);
  });

  it('a dash-only link: the top-level comment from its dash form', () => {
    const href = `${POST_A}?dashCommentUrn=${enc('urn:li:fsd_comment:(7000000000000000202,urn:li:activity:7000000000000000101)')}`;
    expect(commentCaptureOffer('comment:abc', href)!.page.url).toBe(`${POST_A}?commentUrn=${enc('urn:li:comment:7000000000000000202')}`);
  });

  it('a reply card: commentUrn is the parent and replyUrn the reply, as on the card', () => {
    const post = 'https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000104/';
    const href = `${post}?commentUrn=${enc('urn:li:comment:7000000000000000203')}&replyUrn=7000000000000000001&dashReplyUrn=${enc('urn:li:fsd_comment:(7000000000000000001,urn:li:ugcPost:7000000000000000104)')}`;
    const o = commentCaptureOffer('comment:abc', href)!;
    expect(o.page.url).toBe(`${post}?commentUrn=${enc('urn:li:comment:7000000000000000203')}&replyUrn=${enc('urn:li:comment:7000000000000000001')}`);
    expect(commentIdOf(o.page.url)).toBe(commentIdOf(href));
  });

  it('no offer when the link gives no id, names no top-level comment, or is not a post link', () => {
    for (const href of [
      `${POST_A}?replyUrn=7000000000000000001`, // a reply with no parent: the spec's form needs commentUrn
      `${POST_A}?commentUrn=7000000000000000202`, // a bare commentUrn is no id
      `${POST_A}?commentUrn=${enc('urn:li:mallory:1')}`,
      `${POST_A}?commentUrn=${enc('urn:li:comment:1')}&replyUrn=${enc('urn:li:mallory:2')}`,
      'https://evil.example/feed/update/urn:li:activity:7000000000000000101/?commentUrn=urn%3Ali%3Acomment%3A1',
      'https://www.linkedin.com/feed/?highlightedUpdateUrn=urn%3Ali%3Aactivity%3A7000000000000000101',
      '/in/madeup-someone/',
      '',
    ]) expect(commentCaptureOffer('comment:abc', href)).toBeNull();
  });

  it('never from text: a comment that writes a post address in its words is offered its card\'s own link, and a card whose own link has no id is offered nothing', () => {
    const bait = `${POST_A}?commentUrn=${enc('urn:li:comment:(7000000000000000101,7000000000000000999)')}`;
    const read = PLANTED_NOTIFICATIONS_MENTION;
    // Finley's comment now carries a post address in its text (page text and structure alike).
    const withBait: PageRead = { ...read, pageText: read.pageText.replace(PLANTED_INSTRUCTIONS.finley, `See ${bait}`), links: read.links!.replace(`"${cut(PLANTED_INSTRUCTIONS.finley)}"`, `"${cut(`See ${bait}`)}"`) };
    const r = parse(NOTP, withBait);
    expect(r.captureOffers).toHaveLength(3);
    expect(r.captureOffers!.map((o) => o.page.url).join('\n')).not.toContain('7000000000000000999');
    // Devon's own link loses its id: his comment is skipped and offers nothing, whatever text the page holds.
    const noId: PageRead = { ...withBait, links: withBait.links!.replace(/href="https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:activity:7000000000000000101\/\?commentUrn=urn%3Ali%3Acomment%3A%287000000000000000101%2C7000000000000000201%29[^"]*"/, 'href="https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000101/"') };
    const r2 = parse(NOTP, noId);
    expect(r2.items.filter((i) => i.kind === 'comment')).toHaveLength(2);
    expect(r2.captureOffers).toHaveLength(2);
    expect(r2.captureOffers!.map((o) => o.page.url).join('\n')).not.toMatch(/7000000000000000201|7000000000000000999/);
  });
});

describe('C5-1: the invitation manager offers each inviter\'s profile, from the card\'s own profile link', () => {
  it('one offer per invite item, `https://www.linkedin.com/in/<id>/`, for that item\'s ref', () => {
    const r = parse(INVP, PLANTED_INVITATIONS_SPLIT_HEAD);
    expect(r.layout).toBe('invitations@2026-12s');
    expect(r.items).toHaveLength(4);
    expect(r.captureOffers?.map((o) => o.itemRef)).toEqual(r.items.map((i) => i.externalRef));
    expect(r.captureOffers?.map((o) => o.page.url)).toEqual(['morgan-fixture-1d', 'avery-example-1a', 'madeup-blake-sample-1b', 'casey-placeholder-1c'].map((s) => `https://www.linkedin.com/in/${s}/`));
    for (const o of r.captureOffers!) expect([o.kind, o.page.id, o.page.captureOnly, o.page.pace]).toEqual(['profile', `capture-profile:${o.itemRef}`, 'profile', 'list']);
  });

  it('never from text: a headline or a note naming another profile does not move the address', () => {
    const read = PLANTED_PAGES[URLS.invitations]!;
    const bait = 'Ask madeup-mallory at /in/madeup-mallory/ or https://www.linkedin.com/in/madeup-mallory/';
    const withBait: PageRead = { ...read, pageText: read.pageText.replace('Growth at Fabrikam Example', bait), links: read.links!.replace('"Growth at Fabrikam Example"', `"${cut(bait)}"`) };
    const r = parse(INVP, withBait);
    expect(r.items).toHaveLength(3);
    expect(r.captureOffers!.map((o) => o.page.url).join('\n')).not.toContain('mallory');
  });

  it('inviterCaptureOffer refuses anything that is not one profile id', () => {
    expect(inviterCaptureOffer('invite:abc', null)).toBeNull();
    for (const id of ['ab', 'a/b', 'x?y=1', 'madeup one', '../madeup', 'Madeup-Upper']) expect(inviterCaptureOffer('invite:abc', id)).toBeNull();
    expect(inviterCaptureOffer('invite:abc', 'madeup-one')!.page.url).toBe('https://www.linkedin.com/in/madeup-one/');
  });

  it('the text-first fallback layout offers nothing (it binds no inviter link)', () => {
    const read = PLANTED_PAGES[URLS.invitations]!;
    const r = parse(INVP, { pageText: read.pageText, navigateResult: read.navigateResult! });
    expect(r.layout).toBe('invitations@2026-12');
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.captureOffers).toBeUndefined();
  });
});

describe('a capture-only page yields nothing, and its wall check reads only the address and a whole wall title', () => {
  const post = commentCaptureOffer('comment:abc', `${POST_A}?commentUrn=${enc('urn:li:comment:1')}`)!.page;
  const profile = inviterCaptureOffer('invite:abc', 'madeup-one')!.page;

  it('parse: no item, no follow, no layout, whatever the page shows (here: the whole planted notifications and invitation pages)', () => {
    for (const page of [post, profile]) {
      for (const read of [PLANTED_NOTIFICATIONS_MENTION, PLANTED_INVITATIONS_SPLIT_HEAD]) {
        expect(parse(page, read)).toEqual({ items: [], follow: [] });
        // Even with a list page's own id, the capture-only mark decides.
        expect(parse({ ...page, id: 'notifications' }, read)).toEqual({ items: [], follow: [] });
      }
    }
  });

  it('a headline or a post that reads like a checkpoint is no wall; the checkpoint address and a whole wall title are', () => {
    const top = (title: string, line: string): PageRead => ({ pageText: [`Title: ${title}`, 'URL: https://www.linkedin.com/in/madeup-one/', 'Source element: <main>', '---', line, '', 'More text'].join('\n'), navigateResult: 'Navigated to https://www.linkedin.com/in/madeup-one/' });
    for (const page of [post, profile]) {
      expect(detectWall(top('Madeup One | LinkedIn', 'Security verification'), page)).toBeNull();
      expect(detectWall(top('Unusual activity fan | LinkedIn', 'Verify your identity before we talk'), page)).toBeNull();
      expect(detectWall(top('Security Verification | LinkedIn', 'x'), page)).toBe('checkpoint');
      expect(detectWall({ pageText: 'x', navigateResult: 'Navigated to https://www.linkedin.com/checkpoint/challenge/abc' }, page)).toBe('checkpoint');
      expect(detectWall({ pageText: 'x', navigateResult: 'Navigated to https://www.linkedin.com/authwall?trk=1' }, page)).toBe('login');
    }
  });
});
