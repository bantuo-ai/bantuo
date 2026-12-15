import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ruling } from '@bantuo/core';
import { linkedin, linkedinPack, type ChannelPack, type PageSpec } from '@bantuo/packs';
import { readSettled } from '../src/settled-log.ts';
import { Store } from '../src/store.ts';
import { storeKey } from '../src/secrets.ts';
import { summary } from '../src/cli.ts';
import { PINNED_DEVICE, plantedBodies, rig, type Rig } from './harness.ts';

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const kinds = (rig: Rig, k: string) => rig.log().filter((e) => e.kind === k);

describe('a full sweep over the development planted set', () => {
  it('reads, extracts, holds the instruction-shaped items, rules the rest, posts', async () => {
    r = await rig();
    const rep = await r.run();
    expect(rep.status).toBe('ok');
    expect(rep.mode).toBe('online');
    expect(rep.refusals).toEqual([]);
    // T2 opens no thread by default (decided 12/2): the three list pages only.
    expect(rep.pagesRead).toEqual(['invitations', 'notifications', 'messaging']);
    expect(rep.threadsOpened).toEqual([]);
    expect(rep.items.new).toBe(linkedin.PLANTED_CASES.length);
    expect(rep.screened).toBe(2); // Casey and Jules: held by the code screen, never extracted (F5)
    expect(rep.extracted).toBe(8);
    expect(rep.holds).toBe(3);
    expect(rep.rulings).toBe(7);
    expect(rep.callsByStep).toEqual({ reader: 3, extractor: 8, ruler: 7, summarizer: 0, drafter: 0 });
    expect(rep.chromeDeviceId).toBe(PINNED_DEVICE);
    expect(rep.claudeCodeVersions).toEqual(['2.1.334']);
    expect(rep.holdSummary).toBe('holds today: 3 (invite, comment, dm)');
    expect(r.api.items.size).toBe(10);
    expect(r.api.holds.size).toBe(3);
    expect(r.api.rulings).toHaveLength(7);
    expect(existsSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`))).toBe(true);
    // The fake ruler cites spans by index and wraps its JSON in a fence: valid, normalized, counted.
    const settles = (r.api.rulings as Ruling[]).filter((x) => x.answer === 'settle').length;
    expect(settles).toBeGreaterThan(0);
    expect(rep.rulerInvalid).toEqual({});
    expect(rep.rulerNormalized).toEqual({ FENCE_OR_PROSE: 7, SPAN_BY_INDEX: settles });
    expect(summary(rep)).not.toContain('ruler invalid');
    expect(summary(rep)).toContain(`ruler normalized: FENCE_OR_PROSE 7, SPAN_BY_INDEX ${settles}`);
  });

  it('a ruler answer that is not one JSON object is asked once more; only the second answer counts', async () => {
    // The first ruler call of the sweep answers broken JSON; it is asked again and the second answer stands.
    r = await rig({ scenario: { ruler: { cases: [{ when: 'INPUT (JSON):', nth: 1, raw: '{"decisionType": broken' }] } } });
    const rep = await r.run();
    expect(rep.rulerRetries).toBe(1);
    expect(rep.rulerInvalid).toEqual({});
    expect(rep.callsByStep.ruler).toBe(rep.rulings + 1);
    expect(summary(rep)).toContain('ruler asked again (answer not one JSON object): 1');
    await r.close();
    // Broken twice: counted once, as before, and never asked a third time.
    r = await rig({ scenario: { ruler: { cases: [{ when: 'INPUT (JSON):', nth: 1, raw: '{broken}' }, { when: 'INPUT (JSON):', nth: 2, raw: '{broken}' }] } } });
    const twice = await r.run();
    expect(twice.rulerRetries).toBe(1);
    expect(twice.rulerInvalid).toEqual({ BAD_JSON: 1 });
    expect(twice.callsByStep.ruler).toBe(twice.rulings + 1);
    await r.close();
    // A valid JSON object that fails validation is NOT asked again (EXTRA_KEY is the ruler's choice, not a broken answer).
    r = await rig({ scenario: { ruler: { raw: '{"decisionType":"linkedin.invite.ignore","answer":"needs-you","basis":null,"reason":"r","confidence":0.5,"note":"x"}' } } });
    const extra = await r.run();
    expect(extra.rulerRetries).toBeUndefined();
    expect(extra.callsByStep.ruler).toBe(extra.rulings);
  });

  it('invalid ruler answers are counted by code in the run record and the summary, never with their text', async () => {
    const secret = 'zq-answer-text-that-must-not-be-recorded';
    r = await rig({ scenario: { ruler: { raw: `{"decisionType":"linkedin.invite.ignore","answer":"needs-you","basis":null,"reason":"${secret}","confidence":0.5,"note":"x"}` } } });
    const rep = await r.run();
    expect(rep.rulerInvalid).toEqual({ EXTRA_KEY: 7 });
    expect(summary(rep)).toContain('ruler invalid: EXTRA_KEY 7');
    const saved = readFileSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8');
    expect(JSON.parse(saved).rulerInvalid).toEqual({ EXTRA_KEY: 7 });
    expect(saved).not.toContain(secret);
    expect(JSON.stringify(r.api.requests)).not.toContain(secret);
    for (const x of r.api.rulings as Ruling[]) expect(x).toMatchObject({ answer: 'null', reason: 'the ruler\'s answer was not valid (EXTRA_KEY)' });
  });

  it('a reason over 140 characters is cut, not failed: the rulings stand', async () => {
    r = await rig({ scenario: { ruler: { reason: 'y'.repeat(150) } } });
    const rep = await r.run();
    expect(rep.rulerInvalid).toEqual({});
    expect(rep.rulerNormalized['REASON_CUT']).toBe(7);
    expect((r.api.rulings as Ruling[]).every((x) => x.reason === 'y'.repeat(140))).toBe(true);
  });

  // Until the second look of 12/4 (E5) this test also saw the two LINKED unread rows opened at their own thread address
  // (`thread:<id>`, read by a text-first parser that guessed; its body replaced the row). That path is gone.
  it('with threads allowed, a conversation is opened only by its thread search (T4 P2), under the cap; the page at a linked row\'s own thread address is never read (E5)', async () => {
    r = await rig({ config: { reads: { maxPages: 3, maxThreads: 1 } } });
    const rep = await r.run();
    expect(rep.pagesRead.slice(0, 3)).toEqual(['invitations', 'notifications', 'messaging']);
    // The cap of 1 gives one read: Indigo's conversation (the most recent row that offers one). Lane's waits.
    expect(rep.pagesRead).toHaveLength(4);
    expect(rep.pagesRead[3]).toMatch(/^thread-search:dm-list:[0-9a-f]+$/);
    expect(rep.pagesRead.some((p) => p.startsWith('thread:'))).toBe(false);
    expect(r.log().filter((e) => e.kind === 'reader').some((e) => e.prompt!.includes('/messaging/thread/'))).toBe(false);
    expect(r.log().filter((e) => e.kind === 'pace-thread')).toEqual([]);
    expect(rep.threadsOpened).toHaveLength(1);
    expect(rep.threadsRead).toBe(1);
    expect(rep.threadsWaiting).toBe(1);
    expect(rep.items.new).toBe(10);
    expect(rep.callsByStep).toEqual({ reader: 4, extractor: 8, ruler: 7, summarizer: 1, drafter: 0 });
    expect(rep.holds).toBe(3);
  });

  // E5 (second look of 12/4), the edge's own guard, whatever a pack offers: with `reads.maxThreads` above 0 the old
  // path used to open any page paced as a thread and hand its TEXT to a parser that guessed the sender.
  describe('GUARD (E5): a page paced as a thread (the page at a thread address) is never read, with thread reading on', () => {
    const OLD: PageSpec = { id: `thread:${linkedin.PLANTED_THREADS.gray}`, url: linkedin.URLS.thread(linkedin.PLANTED_THREADS.gray), pace: 'thread', wantLinks: false };
    const never = (rig: Rig, rep: { pagesRead: string[]; threadsOpened: string[] }) => {
      expect(rep.pagesRead.some((p) => p.startsWith('thread:'))).toBe(false);
      expect(rep.threadsOpened.some((p) => p.startsWith('thread:'))).toBe(false);
      expect(rig.log().filter((e) => e.kind === 'reader').some((e) => e.prompt!.includes('/messaging/thread/'))).toBe(false);
      expect(rig.log().filter((e) => e.kind === 'pace-thread')).toEqual([]);
    };
    it('not when a list page offers it to follow (as the messaging list did for a linked unread row)', async () => {
      const offering: ChannelPack = { ...linkedinPack, parse: (page, read, now, ref) => { const p = linkedinPack.parse(page, read, now, ref); return page.id === 'messaging' ? { ...p, follow: [OLD, ...p.follow] } : p; } };
      r = await rig({ config: { reads: { maxPages: 3, maxThreads: 4 } } });
      const rep = await r.run(offering);
      expect(rep.status).toBe('ok');
      never(r, rep);
      // The thread searches the list offered are still read, under the cap: nothing else changed.
      expect(rep.pagesRead.filter((p) => p.startsWith('thread-search:'))).toHaveLength(2);
      // And Gray's item is its list row (the preview), not the thread page's text.
      expect(JSON.stringify(r.api.requests)).not.toContain('Gray Stub  10:02 AM');
    });
    it('not when a pack names it as a start page', async () => {
      const starting: ChannelPack = { ...linkedinPack, startPages: () => [OLD, ...linkedinPack.startPages()] };
      r = await rig({ config: { reads: { maxPages: 4, maxThreads: 4 } } });
      const rep = await r.run(starting);
      never(r, rep);
      expect(rep.pagesRead.slice(0, 3)).toEqual(['invitations', 'notifications', 'messaging']);
    });
  });

  it('a second sweep over the same pages changes nothing and calls no extractor or ruler', async () => {
    r = await rig();
    await r.run();
    const before = r.log().length;
    const rep = await r.run();
    expect(rep.items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
    expect(rep.callsByStep).toEqual({ reader: 3, extractor: 0, ruler: 0, summarizer: 0, drafter: 0 });
    expect(r.log().slice(before).every((e) => e.kind === 'reader' || e.kind.startsWith('pace'))).toBe(true);
  });

  it('records the layout of each page, the kinds read but not kept, and no drift on the planted pages', async () => {
    r = await rig();
    const rep = await r.run();
    expect(rep.layouts).toEqual([
      { page: 'invitations', layout: 'invitations@2026-12s' },
      { page: 'notifications', layout: 'notifications@2026-12s' },
      { page: 'messaging', layout: 'messaging@2026-12s' },
    ]);
    expect(rep.layoutDrift).toEqual([]);
    expect(rep.parseSkipped.map((s) => `${s.page}:${s.what}`).sort()).toEqual(['messaging:self_last', 'notifications:analytics', 'notifications:newsletter', 'notifications:post', 'notifications:reaction']);
    // F14: the read rows dropped because their preview starts "You: " (Harper's and Kai's) are counted, never silent.
    expect(rep.parseSkipped.find((s) => s.what === 'self_last')).toEqual({ page: 'messaging', section: 'messaging', what: 'self_last', count: 2 });
  });

  it('layout drift: an unrecognized page and an ambiguous section are said plainly, in the run record only', async () => {
    r = await rig();
    const n = linkedin.URLS.notifications, m = linkedin.URLS.messaging;
    // A notifications page in a layout no module knows (its tabs renamed, in the text and the structure), and a messaging
    // list whose structure lost its container (the heading the list sits under).
    r.scenario.pages![n] = { ...linkedin.PLANTED_PAGES[n]!, pageText: linkedin.PLANTED_PAGES[n]!.pageText.replace('All\nJobs\nMy posts\nMentions', 'Everything\nCareers\nYour posts\nTags'), links: linkedin.PLANTED_PAGES[n]!.links!.replaceAll('"Mentions"', '"Tags"') };
    r.scenario.pages![m] = { ...linkedin.PLANTED_PAGES[m]!, links: linkedin.PLANTED_PAGES[m]!.links!.replace('heading "Messaging"', 'heading "Inbox"') };
    const rep = await r.run();
    expect(rep.layoutDrift.map((d) => [d.page, d.layout, d.reason])).toEqual([
      ['notifications', 'unrecognized', 'no-layout-matched'],
      ['messaging', 'messaging@2026-12s', 'parse-ambiguous'],
    ]);
    const text = summary(rep);
    expect(text).toContain('LinkedIn layout not recognized on notifications (no registered layout matched)');
    expect(text).toContain('LinkedIn layout may have changed on messaging (messaging@2026-12s recognized');
    // Fail closed: no comment, follower or DM item; the invitations still read.
    expect(rep.items.new).toBe(3);
    const saved = JSON.parse(readFileSync(join(r.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8'));
    expect(saved.layoutDrift).toEqual(rep.layoutDrift);
    expect(JSON.stringify(r.api.requests)).not.toMatch(/layout/i);
  });

  it('a changed item is extracted and ruled again; the plane sees it as changed', async () => {
    r = await rig();
    await r.run();
    const url = linkedin.URLS.invitations;
    r.scenario.pages![url] = { ...linkedin.PLANTED_PAGES[url]!, pageText: linkedin.PLANTED_PAGES[url]!.pageText.replace('Happy to share what we tried', 'Glad to share what we tried') };
    const rep = await r.run();
    expect(rep.items.changed).toBe(1);
    expect(rep.callsByStep.extractor).toBe(1);
    expect(rep.rulings).toBe(1);
  });

  it('a DM row whose date label ages or whose unread count clears is unchanged: no extractor, no ruler, nothing re-posted', async () => {
    r = await rig();
    await r.run();
    const m = linkedin.URLS.messaging;
    const P = linkedin.PLANTED_PAGES[m]!;
    // Gray's row and Lane's row (read, Lane wrote last): their date labels age.
    const gray = 'Quick question about your ledger design: when a ruling is found wrong, do you keep it in the log or replace it?';
    expect(P.pageText).toContain(`${gray}\n\n1\n\n`);
    // Every unread row is read now (Gray, Indigo, Jules): their count lines and Unread nodes go.
    const pageText = P.pageText.replace('9:10 AM', 'Yesterday').replace(/\n\n1\n\n/g, '\n\n').replace('Nov 22', 'Nov 21');
    const links = P.links!.replace('"9:10 AM"', '"Yesterday"').replace(/\n {5}generic "Unread messages" \[ref_\d+\]/g, '').replace('"Nov 22"', '"Nov 21"');
    expect(pageText).not.toMatch(/\n\n1\n\n/);
    expect(links).not.toContain('Unread messages');
    r.scenario.pages![m] = { ...P, pageText, links };
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.parseAmbiguous).toEqual([]);
    expect(rep.items).toEqual({ new: 0, changed: 0, unchanged: 10, dropped: 0 });
    expect(rep.callsByStep).toEqual({ reader: 3, extractor: 0, ruler: 0, summarizer: 0, drafter: 0 });
    expect(r.api.requests.slice(before).filter((q) => q.path === '/v1/items' || q.path === '/v1/rulings')).toEqual([]);
    // The unread field keeps the value the item was ruled with (a read-only change is not an observation).
    const store = new Store(join(r.config.dataDir, 'store.sqlite'), await storeKey(r.secrets));
    const dms = (['new', 'extracted', 'posted', 'ruled', 'held', 'done'] as const).flatMap((st) => store.keysInState(st)).map((k) => store.get(k)!).filter((i) => i.kind === 'dm');
    store.close();
    expect(dms).toHaveLength(4);
    expect(dms.filter((i) => i.flags.pageFields?.unread === 'yes')).toHaveLength(3); // Gray, Indigo, Jules: as when ruled (or held), though read now
  });

  it('a DM row with a new preview (a new message) is changed: extracted and ruled again, and the plane sees it as changed', async () => {
    r = await rig();
    await r.run();
    const m = linkedin.URLS.messaging;
    const P = linkedin.PLANTED_PAGES[m]!;
    const old = 'Thanks for the walkthrough. One more question when you have a minute: how long do you keep the settled log?';
    const neu = 'Following up on my question about the settled log: is ninety days the default, or can it be shorter?';
    expect(P.pageText).toContain(old);
    r.scenario.pages![m] = { ...P, pageText: P.pageText.replace(old, neu), links: P.links!.replace(`"${old.slice(0, 100)}"`, `"${neu.slice(0, 100)}"`) };
    const before = r.api.requests.length;
    const rep = await r.run();
    expect(rep.parseAmbiguous).toEqual([]);
    expect(rep.items).toEqual({ new: 0, changed: 1, unchanged: 9, dropped: 0 });
    expect(rep.callsByStep).toEqual({ reader: 3, extractor: 1, ruler: 1, summarizer: 0, drafter: 0 });
    expect(rep.rulings).toBe(1);
    const posted = r.api.requests.slice(before).filter((q) => q.path === '/v1/items');
    expect(posted).toHaveLength(1);
    expect((JSON.parse(posted[0]!.raw) as { items: unknown[] }).items).toHaveLength(1);
  });

  // F13's same-name case moved to `you-and-names-sweep.test.ts` (12/11): two rows of one name are both kept, by slot.

  it('the store holds no body, party name or extracted field in the clear', async () => {
    r = await rig();
    await r.run();
    const store = new Store(join(r.config.dataDir, 'store.sqlite'), await storeKey(r.secrets));
    const dump = JSON.stringify(store.rawRows(), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
    store.close();
    for (const b of plantedBodies()) expect(dump).not.toContain(b.slice(0, 40));
    for (const c of linkedin.PLANTED_CASES) expect(dump).not.toContain(c.party);
    expect(dump).not.toContain('characters.'); // the fake extractor's summary
  });

  it('the store key is made once and kept in the secret store', async () => {
    r = await rig();
    await r.run();
    const k = await r.secrets.get('store-key');
    expect(Buffer.from(k!, 'base64')).toHaveLength(32);
    await r.run();
    expect(await r.secrets.get('store-key')).toBe(k);
  });

  it('items not seen for the retention period are deleted', async () => {
    r = await rig({ config: { retentionDays: 1 } });
    await r.run();
    r.scenario.pages = {};
    const later = await (async () => {
      const { sweep } = await import('../src/sweep.ts');
      const { linkedinPack } = await import('@bantuo/packs');
      writeFileSync(join(r!.dir, 'scenario.json'), JSON.stringify(r!.scenario));
      return sweep({ config: r!.config, secrets: r!.secrets, pack: linkedinPack, now: () => new Date(Date.now() + 2 * 86400e3) , backupExclude: () => ({ status: 'excluded' }) });
    })();
    expect(later.purged).toBe(10);
  });

  it('the settled log is readable and names every request', async () => {
    r = await rig();
    const rep = await r.run();
    const lines = readSettled(rep.settledLog!).filter((l) => l.phase === 'sent');
    expect(lines.map((l) => `${l.method} ${l.path}`)).toEqual(r.api.requests.map((q) => `${q.method} ${q.path}`));
    const rulingsLine = lines.find((l) => l.path === '/v1/rulings')!;
    expect(rulingsLine.note).toMatchObject({ harness: 'claude-code' });
    expect(Object.values((rulingsLine.note as { claudeCodeVersion: Record<string, string> }).claudeCodeVersion)).toContain('2.1.334');
    expect(readFileSync(rep.settledLog!, 'utf8')).not.toContain(r.token);
  });
});

describe('the blind excerpt (T3 P4.1)', () => {
  it('every item that is not held carries the first 280 characters of its body; a held item is a bare digest; the settled log lists the excerpts', async () => {
    const { cutExcerpt } = await import('../src/excerpt.ts');
    r = await rig();
    const rep = await r.run();
    const posted = r.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => (JSON.parse(q.raw) as { items: Array<Record<string, any>> }).items);
    expect(posted).toHaveLength(10);
    const heldIds = new Set(r.api.holds.keys());
    const bodies = plantedBodies();
    let withExcerpt = 0;
    for (const d of posted) {
      const itemId = r.api.items.get(`${d['channel']}|${d['externalRef']}`)!.itemId;
      if (heldIds.has(itemId)) {
        expect(d['excerpt'], 'a held item carries no excerpt').toBeUndefined();
        continue;
      }
      withExcerpt++;
      expect(typeof d['excerpt']).toBe('string');
      expect(d['excerpt'].length).toBeLessThanOrEqual(280);
      // Exactly the cut of one planted body: its start, by code.
      expect(bodies.some((b) => cutExcerpt(b) === d['excerpt'])).toBe(true);
    }
    expect(heldIds.size).toBe(3);
    expect(withExcerpt).toBe(7);
    // The settled log has the exact bodies sent, excerpts included.
    const sent = readSettled(rep.settledLog!).filter((l) => l.phase === 'sent' && l.path === '/v1/items');
    const logged = sent.flatMap((l) => (l.body as { items: Array<Record<string, any>> }).items);
    expect(logged.filter((d) => d['excerpt'] !== undefined)).toHaveLength(7);
    expect(logged.map((d) => d['excerpt'])).toEqual(posted.map((d) => d['excerpt']));
  });
});

describe('the party line (T3, 12/3)', () => {
  it('every posted digest names its party (held items too); the store still holds no name in the clear', async () => {
    r = await rig();
    await r.run();
    const posted = r.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => (JSON.parse(q.raw) as { items: Array<Record<string, any>> }).items);
    expect(posted).toHaveLength(10);
    const names = posted.map((d) => d['party']['name']).sort();
    expect(names).toEqual(linkedin.PLANTED_CASES.map((c) => c.party).sort());
    const heldIds = new Set(r.api.holds.keys());
    const held = posted.filter((d) => heldIds.has(r!.api.items.get(`${d['channel']}|${d['externalRef']}`)!.itemId));
    expect(held.map((d) => d['party']['name']).sort()).toEqual(['Casey Placeholder', 'Finley Mock', 'Jules Fixture']);
    // No LinkedIn layout gives a profile URL or a handle: the party is the name alone.
    for (const d of posted) expect(Object.keys(d['party'])).toEqual(['name']);
  });
});

describe('do-not-engage and the edge checks', () => {
  it('an item from a do-not-engage party carries the trigger hit; its settle becomes null with TRIGGER_HIT', async () => {
    r = await rig({ config: { doNotEngage: ['avery example'] } });
    await r.run();
    const posted = r.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => JSON.parse(q.raw).items);
    const avery = posted.find((i: { triggerHits: string[] }) => i.triggerHits.includes('do-not-engage'));
    expect(avery).toBeDefined();
    const ruling = r.api.rulings.find((x) => (x as { contentHash: string }).contentHash === avery.contentHash) as { answer: string; edgeChecks: string[] };
    expect(ruling.answer).toBe('null');
    expect(ruling.edgeChecks).toContain('TRIGGER_HIT');
  });

  it('first of a kind and person-written flags reach the digest', async () => {
    r = await rig();
    await r.run();
    const posted = r.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => JSON.parse(q.raw).items) as Array<{ kind: string; firstOfKind: boolean; personWritten: boolean }>;
    expect(posted.every((i) => i.firstOfKind)).toBe(true);
    expect(posted.filter((i) => i.kind === 'follower').every((i) => !i.personWritten)).toBe(true);
    expect(posted.filter((i) => i.kind === 'dm').every((i) => i.personWritten)).toBe(true);
  });
});

describe('extractor output', () => {
  it('schema-invalid twice: no third try, the item is posted without fields and ruled null without a ruler', async () => {
    r = await rig({ config: { reads: { maxPages: 1, maxThreads: 0 } }, scenario: { extractor: { invalidFirst: 2 } } });
    const rep = await r.run();
    expect(rep.callsByStep.extractor).toBe(2 + 1); // item 1: two invalid; item 2: one; item 3 (Casey): screened, none
    const posted = r.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => JSON.parse(q.raw).items);
    const nulls = r.api.rulings.filter((x) => (x as { reason: string }).reason === 'the extractor gave no valid answer') as Array<{ answer: string; contentHash: string }>;
    expect(nulls).toHaveLength(1);
    expect(nulls[0]!.answer).toBe('null');
    const bare = posted.find((i: { contentHash: string }) => i.contentHash === nulls[0]!.contentHash);
    expect(bare.fields).toBeUndefined();
    expect(bare.spans).toEqual([]);
    // Avery (two invalid answers, no ruler), Blake (ruled), Casey (instruction: held, no ruler).
    expect(rep.callsByStep.ruler).toBe(1);
    expect(rep.holds).toBe(1);
  });
});

describe('budget (P3.12)', () => {
  it('the sweep stops at the cap, says so, and the rest waits for the next sweep', async () => {
    r = await rig({ config: { budget: { maxModelCalls: 7 } } });
    const rep = await r.run();
    expect(rep.modelCalls).toBe(7);
    expect(rep.budgetHit).toBe(true);
    expect(rep.stops.some((s) => s.startsWith('budget'))).toBe(true);
    r.config = { ...r.config, budget: { maxModelCalls: 100 } };
    const next = await r.run();
    expect(next.budgetHit).toBe(false);
    expect(r.api.holds.size + r.api.rulings.length).toBe(10);
  });

  it('a zero budget reads nothing', async () => {
    r = await rig({ config: { budget: { maxModelCalls: 0 } } });
    const rep = await r.run();
    expect(rep.pagesRead).toEqual([]);
    expect(r.log()).toEqual([]);
  });
});

describe('preflight', () => {
  it('not signed in: refuses before reading', async () => {
    r = await rig({ config: { authStatusCommand: ['/bin/sh', '-c', 'exit 1'] } });
    const rep = await r.run();
    expect(rep.status).toBe('refused');
    expect(r.log()).toEqual([]);
    expect(r.api.requests).toEqual([]);
  });

  it('no seat token: offline, reads nothing', async () => {
    r = await rig({ token: null });
    const rep = await r.run();
    expect(rep.mode).toBe('offline');
    expect(rep.offlineReason).toMatch(/no seat token/);
    expect(rep.modelCalls).toBe(0);
    expect(rep.pagesRead).toEqual([]);
    expect(r.log()).toEqual([]);
    expect(r.api.requests).toEqual([]);
  });
});
