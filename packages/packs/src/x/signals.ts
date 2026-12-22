/**
 * Bot and plug signals of one X item (12/16, console parity). The console's x-inbox seat rules a reply from a bot-run
 * account or a product plug LIKE-ONLY (founder 2026-12-10), and spam, pitch replies, engagement bait and giveaway or
 * crypto accounts SKIP, never with a drafted reply: X's reply filter hides those replies, and an answer under a hidden
 * reply is hidden with it. The console leaves that to the seat's judgment; here the ruler judges too, and this code gives
 * it what plain code can see in the post's own text, because the ruler is never shown the body.
 *
 * Plain code, no model, no new read: only the body already read, the item's kind and media flag, and whether the same
 * author posted the same words in another conversation (the edge answers that from its store). The signals are local:
 * they go into the ruler's input and the edge's draft decision only, never into an item's fields (which cross to the
 * plane).
 *
 * A SURE signal stops the draft whatever the ruler says (the edge's backstop); a HINT only informs the ruler. Sure is kept
 * narrow on purpose: a genuine reply wrongly flagged loses its draft (the ruling still reaches the person, who can answer
 * by hand); a plug missed costs one drafter call and a draft he should not post.
 */

export const X_SIGNALS = ['link-drop', 'follow-bait', 'bot-declared', 'plug-phrase', 'spam-phrase', 'repeated-text', 'link-heavy', 'mostly-tags', 'self-promo'] as const;
export type XSignal = (typeof X_SIGNALS)[number];
/** The signals the edge acts on in code (no draft, whatever the ruler answers). */
export const X_SURE_SIGNALS: readonly XSignal[] = ['link-drop', 'follow-bait', 'bot-declared', 'plug-phrase', 'spam-phrase', 'repeated-text'];

export interface XSignalInput {
  readonly body: string;
  readonly kind: string;
  /** The post carries a photo or video (its trailing t.co link is the media's, not a link the author dropped). */
  readonly media: boolean;
  /** The same author posted the same words (`xComparableText`) in another conversation. */
  readonly repeated?: boolean;
}

export interface XSignals {
  /** In `X_SIGNALS` order, each at most once. */
  readonly codes: XSignal[];
  /** One of the codes is in `X_SURE_SIGNALS`. */
  readonly sure: boolean;
}

const URL_RE = /\bhttps?:\/\/[^\s]+/giu;
const LEADING_MENTIONS = /^(?:\s*@[A-Za-z0-9_]{1,15})+\s*/u;
const TAG = /^[@#][\p{L}\p{N}_]+[.,!?:;]*$/u;

/** Follow-for-follow and follow-back bait. (Not "more followers": a real question about growth says it; review 12/16.) */
const FOLLOW_BAIT = /\b(?:follow\s*(?:for|4)\s*follow|f4f|follow\s*back|followback|follow\s+me\s+back|i\s+follow\s+back)\b/iu;
/** The author says the account or its posts are run by bots (console: "93 bots", "my bots post"). */
const BOT_DECLARED = /\b(?:my\s+bots?|bot\s+fleet|\d+\s+bots|(?:i'?m|i\s+am|this\s+is)\s+an?\s+(?:ai\s+)?bot|automated\s+account|this\s+(?:account|reply)\s+is\s+automated|auto-?generated\s+reply)\b/iu;
/** An explicit plug of their own product, page or link (console: "I'm shipping X, check it out"). */
const PLUG_PHRASE = /\b(?:check\s+(?:out\s+)?(?:my|our)\s+(?:\w+\s+){0,2}(?:tool|app|product|site|page|profile|bio|link|startup|newsletter|course|thread|post|channel|repo)|link\s+in\s+(?:my\s+)?bio|(?:promo|discount|coupon)\s+code|dm\s+(?:me\s+)?for\s+(?:promo|collab|promotion|shoutout|business)|shout-?outs?\s+for\s+sale)\b/iu;
/** Giveaway, crypto and adult bait (not "100x": builders say "100x faster"; review 12/16) (the console's follow keywords: its spam markers). */
const SPAM_PHRASE = /\b(?:giveaway|airdrop|memecoin|presale|pump\s+(?:it|this)|forex\s+signals?|onlyfans|free\s+(?:crypto|tokens?|nft)|claim\s+(?:your|now)|whatsapp\s+me|telegram\s+me)\b/iu;
/** A softer plug: they mention building, launching or selling their own thing. The ruler decides; code does not. */
const SELF_PROMO = /\b(?:i\s+(?:built|made|launched|created)|we\s+(?:built|made|launched)|i'?m\s+(?:building|shipping|launching)|we'?re\s+(?:building|shipping|launching)|(?:my|our)\s+(?:tool|app|product|startup|saas|platform)|try\s+it\s+(?:free|out|now)|sign\s+up|join\s+(?:my|our)\s+(?:waitlist|newsletter|community)|free\s+trial|check\s+it\s+out)\b/iu;

/** The post's own words: the reply's leading @mentions (X puts them in the text) gone, and every link. */
function ownWords(body: string): string {
  return body.replace(LEADING_MENTIONS, '').replace(URL_RE, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * The text two posts are compared by for `repeated-text`: the post's own words, lowercased, without punctuation and
 * spacing. Empty when nothing is left (a post of links or mentions only, which is never a repeat).
 */
export function xComparableText(body: string): string {
  return ownWords(body).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
/** Shortest comparable text a repeat counts for: "thanks!" twice is not a bot. */
export const X_REPEAT_MIN_CHARS = 20;

/** The bot and plug signals of one X item, from its body (see the file's header). */
export function xSignals(input: XSignalInput): XSignals {
  const found = new Set<XSignal>();
  const body = input.body;
  const afterMentions = body.replace(LEADING_MENTIONS, '');
  const links = afterMentions.match(URL_RE) ?? [];
  // The media's own t.co link closes the text of a post with a photo or video; a quote may close with its quoted post's.
  const explained = (input.media || input.kind === 'quote') && links.length > 0 && /https?:\/\/t\.co\/\S+\s*$/iu.test(afterMentions) ? 1 : 0;
  const dropped = links.length - explained;
  const words = ownWords(body);
  const wordCount = words === '' ? 0 : words.split(' ').length;
  if (dropped > 0 && wordCount < 4) found.add('link-drop');
  if (FOLLOW_BAIT.test(words)) found.add('follow-bait');
  if (BOT_DECLARED.test(words)) found.add('bot-declared');
  if (PLUG_PHRASE.test(words)) found.add('plug-phrase');
  if (SPAM_PHRASE.test(words)) found.add('spam-phrase');
  if (input.repeated === true) found.add('repeated-text');
  if (dropped >= 2) found.add('link-heavy');
  const tokens = words === '' ? [] : words.split(' ');
  const tags = tokens.filter((t) => TAG.test(t)).length;
  if (tags >= 3 && tags * 2 >= tokens.length) found.add('mostly-tags');
  if (SELF_PROMO.test(words)) found.add('self-promo');
  const codes = X_SIGNALS.filter((s) => found.has(s));
  return { codes, sure: codes.some((c) => X_SURE_SIGNALS.includes(c)) };
}
