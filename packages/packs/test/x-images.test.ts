import { describe, expect, it } from 'vitest';
import { keyedRef } from '../src/index.ts';
import {
  isAllowedXRequest, isXImageUrl, parseXReads, PLANTED_OWN_POST, PLANTED_X_IDS, PLANTED_X_IMAGE_ALT, PLANTED_X_IMAGE_URL, PLANTED_X_RESPONSES, PLANTED_X_SELF,
  X_ALT_MAX, X_MEDIA_FIELDS, xFirstRequests, xLookupRequest, xMediaOf, xOwnRepliesRequest, xParentsOf, xQuotesRequests, xSearchRequests, type XRequest,
} from '../src/x/index.ts';

// Images (12/16, founder-approved for console parity): the reads ask for the posts' media, `xMediaOf` keeps only X's own
// image addresses, apart from the items. Every address here is a made-up pbs.twimg.com path.

const SELF = PLANTED_X_SELF;
const own = () => xFirstRequests(SELF)[0]!;

describe('X reads ask for media (12/16)', () => {
  it('mentions, search, quotes and lookup ask for attachments.media_keys and media.fields; the allowlist passes them', () => {
    const reads: XRequest[] = [
      xFirstRequests(SELF)[1]!, ...xSearchRequests(SELF, [PLANTED_OWN_POST]), ...xQuotesRequests(SELF, [PLANTED_OWN_POST]), xLookupRequest(SELF, [PLANTED_X_IDS.replyToMe])!,
    ];
    expect(reads.map((r) => r.read)).toEqual(['mentions', 'search', 'quotes', 'lookup']);
    for (const r of reads) {
      expect(r.query['expansions']!.split(',')).toContain('attachments.media_keys');
      expect(r.query['media.fields']).toBe(X_MEDIA_FIELDS);
      expect(X_MEDIA_FIELDS).toBe('type,url,preview_image_url,alt_text');
      expect(isAllowedXRequest(r, SELF.selfId)).toBe(true);
    }
  });
  it('own posts and own replies take no media: the allowlist refuses media.fields on them', () => {
    const posts = own();
    const replies = xOwnRepliesRequest(SELF);
    expect(posts.query['media.fields']).toBeUndefined();
    expect(replies.query['media.fields']).toBeUndefined();
    expect(isAllowedXRequest({ ...posts, query: { ...posts.query, 'media.fields': X_MEDIA_FIELDS } }, SELF.selfId)).toBe(false);
    expect(isAllowedXRequest({ ...replies, query: { ...replies.query, 'media.fields': X_MEDIA_FIELDS } }, SELF.selfId)).toBe(false);
  });
});

describe('isXImageUrl: X\'s image host only', () => {
  it('takes pbs.twimg.com image paths', () => {
    for (const u of [
      'https://pbs.twimg.com/media/MadeupAbc123.jpg',
      'https://pbs.twimg.com/media/MadeupAbc123?format=jpg&name=small',
      'https://pbs.twimg.com/ext_tw_video_thumb/1000000000000000001/pu/img/MadeupThumb.jpg',
      'https://pbs.twimg.com/amplify_video_thumb/1000000000000000002/img/MadeupThumb.jpg',
      'https://pbs.twimg.com/tweet_video_thumb/MadeupGif.jpg',
    ]) expect(isXImageUrl(u), u).toBe(true);
  });
  it('refuses other hosts, http, userinfo, a port, odd paths and odd queries', () => {
    for (const u of [
      'https://evil.example/media/Madeup.jpg',
      'https://pbs.twimg.com.evil.example/media/Madeup.jpg',
      'https://abs.twimg.com/media/Madeup.jpg',
      'http://pbs.twimg.com/media/Madeup.jpg',
      'https://user:@pbs.twimg.com/media/Madeup.jpg',
      'https://evil.example:@pbs.twimg.com/media/Madeup.jpg',
      'https://pbs.twimg.com:8443/media/Madeup.jpg',
      'https://pbs.twimg.com/profile_images/1/Madeup.jpg',
      'https://pbs.twimg.com/media/../profile_images/Madeup.jpg',
      'https://pbs.twimg.com/media//Madeup.jpg',
      'https://pbs.twimg.com/media/Madeup.jpg#frag',
      'https://pbs.twimg.com/media/Madeup.jpg?u=https://evil.example',
      'https://pbs.twimg.com/media/%2e%2e/Madeup.jpg',
      'https://PBS.twimg.com/media/Madeup.jpg',
      'https://pbs.twimg.com/media/',
      ' https://pbs.twimg.com/media/Madeup.jpg',
      42, undefined,
    ]) expect(isXImageUrl(u), String(u)).toBe(false);
  });
});

const photo = (k: string, path: string, alt?: string) => ({ media_key: k, type: 'photo', url: `https://pbs.twimg.com/media/${path}.jpg`, ...(alt ? { alt_text: alt } : {}) });

describe('xMediaOf', () => {
  it('the planted reply with media: its image and alt text, apart from the item (no address in the RawItem)', () => {
    const answer = PLANTED_X_RESPONSES.find((r) => r.read === 'mentions')!.answer;
    const m = xMediaOf(answer, SELF);
    expect([...m.keys()]).toEqual([PLANTED_X_IDS.withMedia]);
    expect(m.get(PLANTED_X_IDS.withMedia)).toEqual({ own: [{ url: PLANTED_X_IMAGE_URL, alt: PLANTED_X_IMAGE_ALT }], parent: [] });
    const items = parseXReads(PLANTED_X_RESPONSES, SELF, keyedRef(new Uint8Array(32).fill(9))).items;
    expect(items.length).toBeGreaterThan(0);
    expect(JSON.stringify(items)).not.toContain('pbs.twimg.com');
    expect(JSON.stringify(items)).not.toContain(PLANTED_X_IMAGE_ALT);
  });
  it('keeps only valid addresses, at most 4, a video or a GIF by its preview, and cuts alt text', () => {
    const id = PLANTED_X_IDS.replyToMe;
    const answer = {
      data: [{ id, text: 'x', author_id: '2000000001', attachments: { media_keys: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'missing'] } }],
      includes: { media: [
        { media_key: 'a', type: 'photo', url: 'https://evil.example/media/Madeup.jpg' },
        { media_key: 'b', type: 'photo', url: 'http://pbs.twimg.com/media/MadeupB.jpg' },
        { media_key: 'c', type: 'video', url: 'https://pbs.twimg.com/media/NotThis.jpg', preview_image_url: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/MadeupC.jpg' },
        { media_key: 'd', type: 'animated_gif', preview_image_url: 'https://pbs.twimg.com/tweet_video_thumb/MadeupD.jpg' },
        photo('e', 'MadeupE', 'x'.repeat(X_ALT_MAX + 50)),
        photo('f', 'MadeupF'),
        photo('g', 'MadeupG'),
      ] },
    };
    const got = xMediaOf(answer, SELF).get(id)!;
    expect(got.own.map((i) => i.url)).toEqual([
      'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/MadeupC.jpg', 'https://pbs.twimg.com/tweet_video_thumb/MadeupD.jpg',
      'https://pbs.twimg.com/media/MadeupE.jpg', 'https://pbs.twimg.com/media/MadeupF.jpg',
    ]);
    expect(Array.from(got.own[2]!.alt!)).toHaveLength(X_ALT_MAX);
  });
  it('the parent\'s images, when the parent is in includes.tweets and its media came, with who wrote it', () => {
    const id = PLANTED_X_IDS.deepReply;
    const answer = {
      data: [{ id, text: 'see above', author_id: '2000000002', referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.replyToMe }] }],
      includes: {
        tweets: [{ id: PLANTED_X_IDS.replyToMe, text: 'a screenshot', author_id: '2000000001', attachments: { media_keys: ['p'] } }],
        users: [{ id: '2000000001', username: 'madeup_ana' }],
        media: [photo('p', 'MadeupParent')],
      },
    };
    expect(xMediaOf(answer, SELF).get(id)).toEqual({ own: [], parent: [{ url: 'https://pbs.twimg.com/media/MadeupParent.jpg' }], parentBy: { self: false, handle: 'madeup_ana' } });
  });
  it('nothing without media objects, or with no valid address', () => {
    expect(xMediaOf(PLANTED_X_RESPONSES.find((r) => r.read === 'search')!.answer, SELF).size).toBe(0);
    expect(xMediaOf({ data: [{ id: PLANTED_X_IDS.mention, attachments: { media_keys: ['z'] } }], includes: { media: [{ media_key: 'z', type: 'photo', url: 'https://evil.example/media/z.jpg' }] } }, SELF).size).toBe(0);
    expect(xMediaOf(null, SELF).size).toBe(0);
  });
});

describe('B8 review 12/19: a post that both replies and quotes', () => {
  // Q replies to P (by someone else, with an image) and quotes his own post. Without his thread ids, which post Q
  // "answers" is the item's kind (parseXReads); xMediaOf and xParentsOf must not show P's image or words as his post's.
  const P = '1900000000000000001', MINE = '1900000000000000002', Q = '1900000000000000003';
  const answer = (inReplyToUser: string) => ({
    data: [{ id: Q, author_id: '42', text: 'madeup reply and quote', in_reply_to_user_id: inReplyToUser, conversation_id: P,
      referenced_tweets: [{ type: 'replied_to', id: P }, { type: 'quoted', id: MINE }] }],
    includes: {
      tweets: [
        { id: P, author_id: '42', text: 'madeup attacker post', attachments: { media_keys: ['3_1'] } },
        { id: MINE, author_id: SELF.selfId, text: 'madeup own post' },
      ],
      media: [{ media_key: '3_1', type: 'photo', url: 'https://pbs.twimg.com/media/MadeupAttack1.jpg', alt_text: 'madeup alt' }],
      users: [{ id: '42', username: 'madeup_att', name: 'Madeup Att' }, { id: SELF.selfId, username: SELF.selfHandle, name: 'Me' }],
    },
  });
  it('a reply to someone else that quotes his post: no parent from either function', () => {
    expect(xMediaOf(answer('42'), SELF).get(Q)).toBeUndefined();
    expect(xParentsOf(answer('42'), SELF).get(Q)).toBeUndefined();
  });
  it('with the item\'s kind known (the edge passes it): a quote answers the quoted post, anything else the replied-to post', () => {
    const quote = new Map([[Q, 'quote' as const]]);
    expect(xParentsOf(answer('42'), SELF, quote).get(Q)).toMatchObject({ text: 'madeup own post', self: true });
    expect(xMediaOf(answer('42'), SELF, quote).get(Q)).toBeUndefined(); // his post has no image; P's is never shown as his
    for (const k of ['reply', 'mention'] as const) {
      const kinds = new Map([[Q, k]]);
      expect(xParentsOf(answer('42'), SELF, kinds).get(Q), k).toMatchObject({ text: 'madeup attacker post', self: false, handle: 'madeup_att' });
      expect(xMediaOf(answer('42'), SELF, kinds).get(Q)?.parentBy, k).toMatchObject({ self: false, handle: 'madeup_att' });
    }
  });
  it('a reply to him that quotes another post: the replied-to post is the parent, as parseXReads takes it', () => {
    const a = answer(SELF.selfId);
    a.includes.tweets[0]!.author_id = SELF.selfId;
    expect(xParentsOf(a, SELF).get(Q)).toMatchObject({ text: 'madeup attacker post', self: true });
    expect(xMediaOf(a, SELF).get(Q)?.parent.map((i) => i.url)).toEqual(['https://pbs.twimg.com/media/MadeupAttack1.jpg']);
  });
});
