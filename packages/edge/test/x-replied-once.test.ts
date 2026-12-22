import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { x } from '@bantuo/packs';
import { summary as cliSummary } from '../src/cli.ts';
import { RULER_PROMPT, RULER_PROMPT_X } from '../src/rule.ts';
import { SECRET } from '../src/secrets.ts';
import { sweep, type SweepReport } from '../src/sweep.ts';
import { xPack } from '../src/x-read.ts';
import { rig, type Rig } from './harness.ts';

// 12/16, console parity (x-inbox, founder 12/10): for a bot-run or plug account, "if the founder already replied once,
// the next row is LIKE-ONLY". Every handle, id and text is made up (madeup_ handles, planted ids); nothing reaches the network.

const NOW = x.PLANTED_X_NOW;
const SELF = x.PLANTED_X_SELF;
const SETTINGS = { userId: SELF.selfId, handle: SELF.selfHandle, monthlyCapUsd: 10 };
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAFakeBearerTokenForTests0123456789';
const h = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);

const PLUGGER = '2100000011';
const FRIEND = '2100000012';
const FRESH = '2100000013';
const ID = {
  plugFirst: x.plantedId(h(5), 201),
  plugSecond: x.plantedId(h(2), 202),
  friendFirst: x.plantedId(h(5), 203),
  friendSecond: x.plantedId(h(2), 204),
  fresh: x.plantedId(h(2), 205),
};
const TEXT = {
  // The plugger's first row: a sure plug. His second has no signal of its own.
  plugFirst: '@planted_self Love this. Check out my tool for agent ledgers, it does all of this',
  plugSecond: '@planted_self How do you keep the ledger when the agent restarts halfway through a run?',
  friendFirst: '@planted_self What happens to the receipts when the network drops for an hour?',
  friendSecond: '@planted_self Follow-up: do you batch the receipts or send each one as it is made?',
  fresh: '@planted_self Which part of this did you build first, the ledger or the checks?',
};
const users = [
  { id: SELF.selfId, name: 'Planted Self', username: 'planted_self' },
  { id: PLUGGER, name: 'Madeup Plugger', username: 'madeup_plugger' },
  { id: FRIEND, name: 'Madeup Friend', username: 'madeup_friend' },
  { id: FRESH, name: 'Madeup Fresh', username: 'madeup_fresh' },
];
const reply = (id: string, text: string, author: string) => ({
  id, text, author_id: author, conversation_id: x.PLANTED_OWN_POST, in_reply_to_user_id: SELF.selfId, referenced_tweets: [{ type: 'replied_to', id: x.PLANTED_OWN_POST }],
});
const MENTIONS = {
  data: [
    reply(ID.plugFirst, TEXT.plugFirst, PLUGGER),
    reply(ID.plugSecond, TEXT.plugSecond, PLUGGER),
    reply(ID.friendFirst, TEXT.friendFirst, FRIEND),
    reply(ID.friendSecond, TEXT.friendSecond, FRIEND),
    reply(ID.fresh, TEXT.fresh, FRESH),
  ],
  includes: { users, tweets: [{ id: x.PLANTED_OWN_POST, text: 'Planted: every agent action should leave a receipt.', author_id: SELF.selfId, conversation_id: x.PLANTED_OWN_POST }] },
  meta: { result_count: 5 },
};
const OWN_POSTS = x.PLANTED_X_RESPONSES.find((r) => r.read === 'own-posts')!.answer;
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
/** `answered`: the rows he has already replied to on X by hand (read 5, his own replies). */
const fakeFetch = (answered: readonly string[]) => (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/mentions')) return json(MENTIONS);
  if (url.pathname.endsWith('/tweets') && url.searchParams.get('exclude') === 'retweets') {
    const data = answered.map((id, i) => x.plantedOwnReply(id, new Date(NOW.getTime() - (60 + i) * 60_000), 600 + i));
    return json(data.length ? { data, meta: { result_count: data.length } } : { meta: { result_count: 0 } });
  }
  if (url.pathname.endsWith('/tweets')) return json(OWN_POSTS);
  return json({ meta: { result_count: 0 } });
}) as typeof fetch;

describe('X: already replied once to a bot or plug, the next row is like only (12/16, console parity)', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const run = (rr: Rig, answered: readonly string[]): Promise<SweepReport> => (writeFileSync(join(rr.dir, 'scenario.json'), JSON.stringify(rr.scenario)),
    sweep({ config: rr.config, secrets: rr.secrets, pack: xPack, now: () => NOW, xFetch: fakeFetch(answered), backupExclude: () => ({ status: 'excluded' }) }));
  const inputOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('INPUT (JSON):') + 'INPUT (JSON):'.length)) as { fields: Record<string, string> };
  /** The fields of every ruler prompt of the sweep (the ruler's input, never sent). */
  const rulerFields = (rr: Rig) => rr.log().filter((e) => e.kind === 'ruler').map((e) => inputOf(e.prompt as string).fields);
  const drafted = (rr: Rig) => rr.log().filter((e) => e.kind === 'drafter').map((e) => e.prompt as string);
  /** Every JSON key of every request to the plane, and the paths: the shape of what leaves, without its values. */
  const shapeOf = (rr: Rig) => {
    const keys = new Set<string>();
    const walk = (v: unknown) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, w] of Object.entries(v)) { keys.add(k); walk(w); } };
    for (const q of rr.api.requests) { try { walk(JSON.parse(q.raw)); } catch { /* not JSON */ } }
    return { paths: [...new Set(rr.api.requests.map((q) => `${q.method} ${q.path}`))].sort(), keys: [...keys].sort() };
  };

  it('the X ruler is told the rule; LinkedIn\'s prompt is unchanged', () => {
    expect(RULER_PROMPT_X).toContain('"x-replied-before"');
    expect(RULER_PROMPT_X).toContain('this row is like only: he has already answered them once');
    expect(RULER_PROMPT_X).toContain('An author with no such sign is ruled as usual.');
    expect(RULER_PROMPT).not.toContain('x-replied-before');
  });

  it('before any reply of his, every row without a sure signal of its own drafts as before', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, []);
    expect(rep.stops).toEqual([]);
    expect(rep.x).toMatchObject({ items: 5 });
    expect(rulerFields(r).every((f) => f['x-replied-before'] === undefined)).toBe(true);
    // The plug itself is stopped by #12930's backstop; the other four draft, the plugger's second row among them.
    expect(rep.draftsSkipped.xBotOrPlug).toBe(1);
    expect(rep.draftsSkipped.xRepliedOnce).toBe(0);
    expect(rep.drafts).toBe(4);
    expect(drafted(r).some((p) => p.includes('restarts halfway'))).toBe(true);
    expect(cliSummary(rep)).not.toContain('X replied once');
  });

  it('after his reply to the plug: the plugger\'s next row has no draft; a plain author he answered, and another author, draft as before; nothing new leaves', async () => {
    // The same sweep without his replies, for the shape of what leaves.
    const before = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    before.secrets.set(SECRET.xToken, TOKEN);
    await run(before, []);
    const beforeShape = shapeOf(before);
    await before.close();

    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, [ID.plugFirst, ID.friendFirst]);
    expect(rep.stops).toEqual([]);
    expect(rep.x).toMatchObject({ items: 5, answered: { notPosted: 2 } });

    // The ruler sees the fact (local only) for the two authors he answered, with the plugger's earlier signals.
    const fields = rulerFields(r);
    expect(fields).toHaveLength(3);
    const replied = fields.map((f) => f['x-replied-before']).sort((a, b) => String(a).localeCompare(String(b)));
    expect(replied).toEqual(['yes', 'yes; their other posts: plug-phrase, self-promo', undefined]);
    // The plugger's second row has no signal of its own: before this rule it would have been drafted.
    expect(fields.find((f) => f['x-replied-before']?.includes('plug-phrase'))?.['x-signals']).toBeUndefined();

    // The fake ruler answers reply for all three. The backstop: the plugger's second row gets no drafter run.
    expect(rep.draftsSkipped.xRepliedOnce).toBe(1);
    expect(rep.draftsSkipped.xBotOrPlug).toBe(0);
    const prompts = drafted(r);
    expect(prompts).toHaveLength(2);
    expect(prompts.some((p) => p.includes('restarts halfway'))).toBe(false);
    expect(prompts.some((p) => p.includes('batch the receipts'))).toBe(true);
    expect(prompts.some((p) => p.includes('build first'))).toBe(true);
    expect(rep.drafts).toBe(2);
    // Its ruling still reaches the plane (he likes it by hand), as the ruler gave it.
    expect(rep.rulings).toBe(3);
    expect(cliSummary(rep)).toContain('X replied once (bot or plug) 1');

    // Nothing new leaves: no field or word of it in any request, and no request path or JSON key the run without his
    // replies did not send.
    const sent = r.api.requests.map((q) => q.raw).join('\n');
    expect(sent).not.toContain('replied-before');
    expect(sent).not.toContain('their other posts');
    for (const code of x.X_SIGNALS) expect(sent, code).not.toContain(code);
    const shape = shapeOf(r);
    expect(shape.paths.filter((p) => !beforeShape.paths.includes(p))).toEqual([]);
    expect(shape.keys.filter((k) => !beforeShape.keys.includes(k))).toEqual([]);
  });

  it('his reply to a different author leaves the plugger\'s second row unaffected: it drafts as before', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, [ID.friendFirst]);
    expect(rep.stops).toEqual([]);
    expect(rep.x).toMatchObject({ items: 5, answered: { notPosted: 1 } });
    // Only the friend's second row carries the fact; the plugger's rows do not.
    expect(rulerFields(r).map((f) => f['x-replied-before']).filter((v) => v !== undefined)).toEqual(['yes']);
    expect(rep.draftsSkipped.xRepliedOnce).toBe(0);
    expect(rep.draftsSkipped.xBotOrPlug).toBe(1); // the plug itself, #12930's backstop
    expect(drafted(r).some((p) => p.includes('restarts halfway'))).toBe(true);
    expect(rep.drafts).toBe(3);
  });

  it('a ruler that already rules the row like only: no draft is wanted, the backstop is not counted', async () => {
    r = await rig({ config: { x: SETTINGS, draft: { enabled: true } }, scenario: { ruler: { cases: [
      { when: '"x-replied-before":"yes; their other posts: plug-phrase', decisionType: 'x.reply.like' },
    ] } } });
    r.secrets.set(SECRET.xToken, TOKEN);
    const rep = await run(r, [ID.plugFirst, ID.friendFirst]);
    expect(rep.draftsSkipped.xRepliedOnce).toBe(0);
    expect(rep.drafts).toBe(2);
    expect(rep.rulings).toBe(3);
  });
});
