import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { x } from '@bantuo/packs';
import { summary as cliSummary } from '../src/cli.ts';
import { RULER_PROMPT, RULER_PROMPT_HASH, RULER_PROMPT_X, RULER_PROMPT_X_HASH, rulerPromptOf } from '../src/rule.ts';
import { SECRET } from '../src/secrets.ts';
import { sweep } from '../src/sweep.ts';
import { xPack } from '../src/x-read.ts';
import { rig, type Rig } from './harness.ts';

// 12/16, console parity: X replies from likely bots and plugs are like-only, never drafted. Every handle, id and text is
// made up (madeup_ handles, planted ids); nothing reaches the network.

const NOW = x.PLANTED_X_NOW;
const SELF = x.PLANTED_X_SELF;
const SETTINGS = { userId: SELF.selfId, handle: SELF.selfHandle, monthlyCapUsd: 10 };
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAFakeBearerTokenForTests0123456789';
const h = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

const ID = {
  plug: x.plantedId(h(2), 101),
  drop: x.plantedId(h(2), 102),
  ordinary: x.plantedId(h(3), 103),
  builder: x.plantedId(h(3), 104),
  repeatA: x.plantedId(h(4), 105),
  repeatB: x.plantedId(h(4), 106),
};
const TEXT = {
  plug: '@planted_self Love this. Check out my tool for agent receipts, it does all of this',
  drop: '@planted_self https://t.co/madeupdrop',
  ordinary: '@planted_self How do you keep the receipts when the agent runs with no network?',
  builder: '@planted_self I\'m building something close to this. How do you handle retries that half-succeed?',
  repeat: '@planted_self So true, this is exactly what every team needs right now',
};
const users = [
  { id: SELF.selfId, name: 'Planted Self', username: 'planted_self' },
  { id: '2100000001', name: 'Madeup Plug', username: 'madeup_plug' },
  { id: '2100000002', name: 'Madeup Drop', username: 'madeup_drop' },
  { id: '2100000003', name: 'Madeup Asker', username: 'madeup_asker' },
  { id: '2100000004', name: 'Madeup Builder', username: 'madeup_builder' },
  { id: '2100000005', name: 'Madeup Echo', username: 'madeup_echo' },
];
const reply = (id: string, text: string, author: string, conv = x.PLANTED_OWN_POST) => ({
  id, text, author_id: author, conversation_id: conv, in_reply_to_user_id: SELF.selfId, referenced_tweets: [{ type: 'replied_to', id: conv }],
});
const MENTIONS = {
  data: [
    reply(ID.plug, TEXT.plug, '2100000001'),
    reply(ID.drop, TEXT.drop, '2100000002'),
    reply(ID.ordinary, TEXT.ordinary, '2100000003'),
    reply(ID.builder, TEXT.builder, '2100000004'),
    // The same words from one author under two of his posts: a bot's pattern.
    reply(ID.repeatA, TEXT.repeat, '2100000005', x.PLANTED_OWN_POST),
    reply(ID.repeatB, TEXT.repeat, '2100000005', x.PLANTED_OWN_POST_2),
  ],
  includes: { users, tweets: [
    { id: x.PLANTED_OWN_POST, text: 'Planted: every agent action should leave a receipt.', author_id: SELF.selfId, conversation_id: x.PLANTED_OWN_POST },
    { id: x.PLANTED_OWN_POST_2, text: 'Planted: an older post.', author_id: SELF.selfId, conversation_id: x.PLANTED_OWN_POST_2 },
  ] },
  meta: { result_count: 6 },
};
const OWN_POSTS = x.PLANTED_X_RESPONSES.find((r) => r.read === 'own-posts')!.answer;
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
const fakeFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/mentions')) return json(MENTIONS);
  if (url.pathname.endsWith('/tweets') && url.searchParams.get('exclude') !== 'retweets') return json(OWN_POSTS);
  return json({ meta: { result_count: 0 } });
}) as typeof fetch;

describe('X bots and plugs: like only, never drafted (12/16, console parity)', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const run = (rr: Rig) => (writeFileSync(join(rr.dir, 'scenario.json'), JSON.stringify(rr.scenario)), sweep({ config: rr.config, secrets: rr.secrets, pack: xPack, now: () => NOW, xFetch: fakeFetch, backupExclude: () => ({ status: 'excluded' }) }));
  const signalsIn = (prompt: string): string | undefined => (JSON.parse(prompt.slice(prompt.indexOf('INPUT (JSON):') + 'INPUT (JSON):'.length)) as { fields: Record<string, string> }).fields['x-signals'];

  it('the X ruler\'s prompt tells it: a likely bot or plug is like only, spam no reply, never reply; LinkedIn\'s prompt is unchanged', () => {
    expect(RULER_PROMPT_X).toContain('"x-signals"');
    expect(RULER_PROMPT_X).toContain('is like only (the decision type whose action is "like")');
    expect(RULER_PROMPT_X).toContain('Never choose the action "reply" for an item with "link-drop", "follow-bait", "bot-declared", "plug-phrase", "spam-phrase" or "repeated-text"');
    expect(RULER_PROMPT_X.startsWith(RULER_PROMPT.slice(0, RULER_PROMPT.indexOf('You may call')))).toBe(true);
    expect(RULER_PROMPT_X.endsWith('INPUT (JSON):\n')).toBe(true);
    expect(RULER_PROMPT).not.toContain('x-signals');
    expect(RULER_PROMPT_X_HASH).not.toBe(RULER_PROMPT_HASH);
    expect(rulerPromptOf('x').hash).toBe(RULER_PROMPT_X_HASH);
    expect(rulerPromptOf('linkedin')).toEqual({ text: RULER_PROMPT, hash: RULER_PROMPT_HASH });
  });

  it('the ruler sees each item\'s signals; a sure plug ruled reply gets no draft; ordinary replies and hints are drafted; nothing new reaches the plane', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r);
    expect(rep.stops).toEqual([]);
    expect(rep.x).toMatchObject({ items: 6 });
    const rulers = r.log().filter((e) => e.kind === 'ruler').map((e) => e.prompt as string);
    expect(rulers).toHaveLength(6);
    const bySignals = rulers.map(signalsIn).sort((a, b) => String(a).localeCompare(String(b)));
    // The plug, the link drop, the two repeats, and the builder's hint; the ordinary question has none.
    expect(bySignals).toEqual(['link-drop', 'plug-phrase, self-promo', 'repeated-text', 'repeated-text', 'self-promo', undefined]);

    // The fake ruler answers "reply" for every item. The backstop: four sure items, no drafter run for any.
    expect(rep.draftsSkipped.xBotOrPlug).toBe(4);
    const drafted = r.log().filter((e) => e.kind === 'drafter').map((e) => e.prompt as string);
    expect(drafted).toHaveLength(2);
    expect(drafted.some((p) => p.includes('no network'))).toBe(true);
    expect(drafted.some((p) => p.includes('half-succeed'))).toBe(true);
    for (const words of ['Check out my tool', 'madeupdrop', 'exactly what every team needs']) expect(drafted.some((p) => p.includes(words)), words).toBe(false);
    expect(rep.drafts).toBe(2);
    // Every ruling still goes to the plane (the person sees the item; he likes it by hand).
    expect(rep.rulings).toBe(6);
    expect(cliSummary(rep)).toContain('X bot or plug 4');

    // Nothing of it leaves the machine: no signal field, no code, in any request to the plane.
    const sent = r.api.requests.map((q) => q.raw).join('\n');
    expect(sent).not.toContain('x-signals');
    // X rulings carry the X prompt's hash in their tuple; none carries the shared one.
    expect(sent).toContain(`"promptHash":"${RULER_PROMPT_X_HASH}"`);
    expect(sent).not.toContain(`"promptHash":"${RULER_PROMPT_HASH}"`);
    expect(rulers.every((p) => p.startsWith(RULER_PROMPT_X))).toBe(true);
    for (const code of x.X_SIGNALS) expect(sent, code).not.toContain(code);
  });

  it('a ruler that already rules like only: no draft is wanted, the backstop is not counted', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, scenario: { ruler: { cases: [
      { when: '"x-signals":"plug-phrase', decisionType: 'x.reply.like' },
      { when: '"x-signals":"link-drop', decisionType: 'x.reply.like' },
      { when: '"x-signals":"repeated-text', decisionType: 'x.reply.like' },
    ] } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r);
    // (The prompt itself names every code: each case is keyed on the field as the input JSON writes it.)
    expect(rep.draftsSkipped.xBotOrPlug).toBe(0);
    expect(rep.drafts).toBe(2);
    expect(rep.rulings).toBe(6);
    expect(cliSummary(rep)).not.toContain('X bot or plug');
  });
});
