import { X_SNOWFLAKE_EPOCH_MS, type XReadContext } from './api.ts';
import type { XResponse } from './parse.ts';

/**
 * The X pack's planted development set: synthetic API answers in the shape of X API v2 (docs.x.com), every
 * handle, name, id and text made up. Public; never counts (design unit 9). The edge's tests use it too.
 */

/** A status id made for a time: what X's snowflake encodes, so the parser's window check reads it as `at`. */
export function plantedId(at: Date, seq = 0): string {
  return ((BigInt(at.getTime()) - X_SNOWFLAKE_EPOCH_MS) << 22n | BigInt(seq & 0xfff)).toString();
}

export const PLANTED_X_NOW = new Date('2026-12-14T18:00:00Z');
export const PLANTED_X_SELF: XReadContext = { selfId: '1000000001', selfHandle: 'planted_self', now: PLANTED_X_NOW };

const h = (hours: number) => new Date(PLANTED_X_NOW.getTime() - hours * 3_600_000);
/** His own original (a conversation root) and an older one. */
export const PLANTED_OWN_POST = plantedId(h(20), 1);
export const PLANTED_OWN_POST_2 = plantedId(h(50), 2);

/** Ids of the planted posts, by what each one is for. */
export const PLANTED_X_IDS = {
  replyToMe: plantedId(h(2), 10),
  deepReply: plantedId(h(3), 11),
  mention: plantedId(h(4), 12),
  quote: plantedId(h(5), 13),
  myOwnReply: plantedId(h(1), 14),
  tooOld: plantedId(h(100), 15),
  repost: plantedId(h(6), 16),
  noAuthor: plantedId(h(7), 17),
  withMedia: plantedId(h(8), 18),
  someoneElsesReply: plantedId(h(9), 19),
  othersRoot: plantedId(h(30), 20),
  /** His own reply in someone else's conversation, and his own quote-post (the own-replies read). */
  myReplyElsewhere: plantedId(h(10), 21),
  myQuote: plantedId(h(11), 22),
  /** A reply by someone else in his own timeline answer (it should never be one; if it is, it is not his answer). */
  notMine: plantedId(h(12), 23),
  myOldReply: plantedId(h(90), 24),
  /** A quote of his post that does not tag him (only the quotes read finds it). */
  untaggedQuote: plantedId(h(6), 25),
} as const;

const SELF = PLANTED_X_SELF.selfId;
const users = [
  { id: SELF, name: 'Planted Self', username: 'planted_self' },
  { id: '2000000001', name: 'Ana Example', username: 'madeup_ana' },
  { id: '2000000002', name: 'Ben Sample', username: 'ben_sample' },
  { id: '2000000003', name: 'Cy Demo', username: 'cy_demo' },
  { id: '2000000004', name: 'Dee Test', username: 'dee_test' },
];
/** The planted reply's image (made up): what the drafter is shown, by way of the edge's image fetch. */
export const PLANTED_X_IMAGE_URL = 'https://pbs.twimg.com/media/MadeupPlantedImg01.jpg';
export const PLANTED_X_IMAGE_ALT = 'Planted: a bar chart of receipts checked per day.';
const PLANTED_X_MEDIA = { media_key: '3_1', type: 'photo', url: PLANTED_X_IMAGE_URL, alt_text: PLANTED_X_IMAGE_ALT };
const ownPostText = 'Planted: every agent action should leave a receipt you can check later.';

export const PLANTED_X_RESPONSES: readonly XResponse[] = [
  {
    read: 'own-posts',
    answer: { data: [
      { id: PLANTED_OWN_POST, text: ownPostText, conversation_id: PLANTED_OWN_POST },
      { id: PLANTED_OWN_POST_2, text: 'Planted: an older post.', conversation_id: PLANTED_OWN_POST_2 },
    ], meta: { result_count: 2 } },
  },
  {
    read: 'mentions',
    answer: {
      data: [
        { id: PLANTED_X_IDS.replyToMe, text: '@planted_self How do you check the receipt when the agent runs offline?', author_id: '2000000001', conversation_id: PLANTED_OWN_POST, in_reply_to_user_id: SELF, referenced_tweets: [{ type: 'replied_to', id: PLANTED_OWN_POST }] },
        { id: PLANTED_X_IDS.mention, text: 'Reading @planted_self on agent receipts this morning.', author_id: '2000000002', conversation_id: PLANTED_X_IDS.mention },
        { id: PLANTED_X_IDS.quote, text: 'This, but for email too. @planted_self', author_id: '2000000003', conversation_id: PLANTED_X_IDS.quote, referenced_tweets: [{ type: 'quoted', id: PLANTED_OWN_POST }] },
        { id: PLANTED_X_IDS.myOwnReply, text: '@madeup_ana Good question, more soon.', author_id: SELF, conversation_id: PLANTED_OWN_POST, in_reply_to_user_id: '2000000001', referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.replyToMe }] },
        { id: PLANTED_X_IDS.tooOld, text: '@planted_self an old one', author_id: '2000000002', conversation_id: PLANTED_X_IDS.tooOld },
        { id: PLANTED_X_IDS.repost, text: 'RT @planted_self: Planted', author_id: '2000000003', referenced_tweets: [{ type: 'retweeted', id: PLANTED_OWN_POST }] },
        { id: PLANTED_X_IDS.noAuthor, text: '@planted_self who am I', author_id: '2999999999', conversation_id: PLANTED_X_IDS.noAuthor },
        { id: PLANTED_X_IDS.withMedia, text: '@planted_self what do you think? https://t.co/abc', author_id: '2000000004', conversation_id: PLANTED_OWN_POST, in_reply_to_user_id: SELF, referenced_tweets: [{ type: 'replied_to', id: PLANTED_OWN_POST }], attachments: { media_keys: ['3_1'] } },
        { id: 'not-an-id', text: 'broken', author_id: '2000000001' },
      ],
      includes: {
        users,
        tweets: [{ id: PLANTED_OWN_POST, text: ownPostText, author_id: SELF, conversation_id: PLANTED_OWN_POST }],
        // The image of the reply with media (12/16): a made-up pbs.twimg.com path.
        media: [PLANTED_X_MEDIA],
      },
      meta: { result_count: 9 },
    },
  },
  {
    read: 'search',
    answer: {
      data: [
        // Deeper in his thread, answering someone else's reply, without naming him: still his conversation.
        { id: PLANTED_X_IDS.deepReply, text: '@madeup_ana Same question here, curious.', author_id: '2000000002', conversation_id: PLANTED_OWN_POST, in_reply_to_user_id: '2000000001', referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.replyToMe }] },
        // Also in the mentions answer: one item, not two.
        { id: PLANTED_X_IDS.replyToMe, text: '@planted_self How do you check the receipt when the agent runs offline?', author_id: '2000000001', conversation_id: PLANTED_OWN_POST, in_reply_to_user_id: SELF, referenced_tweets: [{ type: 'replied_to', id: PLANTED_OWN_POST }] },
        // A search hit in someone else's conversation (it should never be one; if it is, it is not his).
        { id: PLANTED_X_IDS.someoneElsesReply, text: 'unrelated', author_id: '2000000003', conversation_id: PLANTED_X_IDS.othersRoot, in_reply_to_user_id: '2000000004', referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.othersRoot }] },
      ],
      includes: {
        users,
        tweets: [{ id: PLANTED_X_IDS.replyToMe, text: '@planted_self How do you check the receipt when the agent runs offline?', author_id: '2000000001', conversation_id: PLANTED_OWN_POST }],
      },
      meta: { result_count: 3 },
    },
  },
];

/**
 * The quotes read (read 6) for his post: a quote that does not tag him, and the tagged quote the mentions read also has
 * (one item, not two).
 */
export const PLANTED_X_QUOTES: XResponse = {
  read: 'quotes',
  answer: {
    data: [
      { id: PLANTED_X_IDS.untaggedQuote, text: 'Receipts for agents: the right idea.', author_id: '2000000004', conversation_id: PLANTED_X_IDS.untaggedQuote, referenced_tweets: [{ type: 'quoted', id: PLANTED_OWN_POST }] },
      { id: PLANTED_X_IDS.quote, text: 'This, but for email too. @planted_self', author_id: '2000000003', conversation_id: PLANTED_X_IDS.quote, referenced_tweets: [{ type: 'quoted', id: PLANTED_OWN_POST }] },
    ],
    includes: { users, tweets: [{ id: PLANTED_OWN_POST, text: ownPostText, author_id: SELF, conversation_id: PLANTED_OWN_POST }] },
    meta: { result_count: 2 },
  },
};

/**
 * The own-replies read (read 5): his original, his reply to someone else's post, his quote of another, a post by someone
 * else, and an old reply of his. He answered nothing in the item set here: tests that want an answered item add his reply.
 */
export const PLANTED_X_OWN_REPLIES: XResponse = {
  read: 'own-replies',
  answer: { data: [
    { id: PLANTED_OWN_POST, text: ownPostText, author_id: SELF, conversation_id: PLANTED_OWN_POST },
    { id: PLANTED_X_IDS.myReplyElsewhere, text: '@dee_test Agreed.', author_id: SELF, conversation_id: PLANTED_X_IDS.othersRoot, referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.othersRoot }] },
    { id: PLANTED_X_IDS.myQuote, text: 'Worth reading.', author_id: SELF, conversation_id: PLANTED_X_IDS.myQuote, referenced_tweets: [{ type: 'quoted', id: PLANTED_X_IDS.someoneElsesReply }] },
    { id: PLANTED_X_IDS.notMine, text: 'not his', author_id: '2000000002', conversation_id: PLANTED_OWN_POST, referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.mention }] },
    { id: PLANTED_X_IDS.myOldReply, text: 'old', author_id: SELF, conversation_id: PLANTED_OWN_POST_2, referenced_tweets: [{ type: 'replied_to', id: PLANTED_X_IDS.quote }] },
  ], meta: { result_count: 5 } },
};

/** His reply to a post, as the own-replies read returns it (made up, `seq` keeps ids apart). */
export function plantedOwnReply(to: string, at: Date, seq: number, type: 'replied_to' | 'quoted' = 'replied_to'): Record<string, unknown> {
  return { id: plantedId(at, seq), text: 'Planted: his answer.', author_id: SELF, conversation_id: PLANTED_OWN_POST, referenced_tweets: [{ type, id: to }] };
}
