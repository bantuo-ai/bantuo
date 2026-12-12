import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canScore, kindOutcomeSpec, manifestDecisionTypes, manifestHash, OUTCOME_BASES, PackManifest } from '@bantuo/core';
import {
  connectedDay, CONNECTIONS_PAGE_ID, connectionsPage, cut, detectWall, framed, inviteOutcomes, invitesLeftManager, LAYOUTS, LINKEDIN_MANIFEST, LINKEDIN_MANIFEST_0_3_0, LINKEDIN_MANIFEST_0_4_0,
  LINKEDIN_MANIFEST_HASH, LINKEDIN_MANIFEST_HASH_0_3_0, LINKEDIN_MANIFEST_HASH_0_4_0, LINKEDIN_OUTCOMES, linkedinPack, node, ownPreview, parseConnections, parsePage as parsePageRaw, parseThreadPane,
  PLANTED_ACTIONS, PLANTED_CONNECTIONS, PLANTED_FOOTER, PLANTED_INVITATIONS_SPLIT_HEAD, PLANTED_OWN_PANE, PLANTED_PAGES, PLANTED_SELF, plantedConnections, plantedThreadSearch,
  START_PAGES, THREAD_PANE_2026_12S_MARKERS, threadAnchorHash, threadSearchPage, URLS, type PlantedConnection, type PlantedPane,
  CONNECTIONS_2026_12S_MARKERS, datesRunNewestFirst, dayCount, earliestDayOf, invitationsLinks, partyProfileId, profileId, type LeftInvite,
} from '../src/linkedin/index.ts';
import { keyedRef } from '../src/index.ts';
import type { OutcomeRow, PageRead, PageSpec, ParseResult, ThreadBinding } from '../src/types.ts';

// T4 P5 piece D: what each page yields for outcomes. Every fixture is synthetic, built to the
// shape of masked captures (structure only); every name, headline, date, time and text is made
// up. Each GUARD here fails when its guard is taken out on purpose (listed in the PR).

const NOW = new Date('2026-12-03T12:00:00Z');
const REF = keyedRef(new Uint8Array(32).fill(7));
const parse = (page: PageSpec, read: PageRead): ParseResult => parsePageRaw(page, read, NOW, REF);
const [INVP, NOTP, MSGP] = START_PAGES as [PageSpec, PageSpec, PageSpec];
const rowsOf = (r: ParseResult) => (r.outcomeRows ?? []).map((o) => `${o.kind}.${o.outcome}/${o.basis}`);
const withLinks = (read: PageRead, from: string | RegExp, to: string): PageRead => {
  const links = read.links!.replace(from, to);
  if (links === read.links) throw new Error('the fixture edit matched nothing');
  return { ...read, links };
};

// ── Manifest 0.4.0 ────────────────────────────────────────────────────────────────────

describe('manifest 0.4.0 (T4 P5, spec 3.4): each kind\'s outcomes', () => {
  it('declares the accepted outcome set, with bases and actions, exactly as core\'s schema reads it', () => {
    expect(LINKEDIN_MANIFEST_0_4_0.version).toBe('0.4.0');
    expect(Object.fromEntries(LINKEDIN_MANIFEST_0_4_0.kinds.map((k) => [k.kind, kindOutcomeSpec(LINKEDIN_MANIFEST_0_4_0, k.kind)]))).toEqual({
      invite: [{ outcome: 'accepted', bases: ['connections'], actions: ['accept'] }, { outcome: 'gone', bases: ['connections'], actions: [] }],
      comment: [],
      dm: [{ outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] }, { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] }],
      follower: [{ outcome: 'connected', bases: ['connections'], actions: [] }],
    });
    // Comments are not observed, the followers page is not read: neither basis nor outcome is declared.
    const all = LINKEDIN_MANIFEST_0_4_0.kinds.flatMap((k) => k.outcomes ?? []);
    expect(all.map((o) => o.outcome)).not.toContain('followed-back');
    expect(new Set(all.flatMap((o) => o.bases))).toEqual(new Set(['list', 'thread', 'connections']));
    for (const b of all.flatMap((o) => o.bases)) expect(OUTCOME_BASES).toContain(b);
    expect(LINKEDIN_OUTCOMES['comment']).toBeUndefined();
  });

  it('what can score a silent check: a thread reply, a no-reply, an accept; never an ignore (F7), a follower, a comment or an invite\'s leave', () => {
    const scorable = (kind: string, action: string) => kindOutcomeSpec(LINKEDIN_MANIFEST_0_4_0, kind).some((o) => canScore(o, action));
    expect([scorable('dm', 'reply'), scorable('dm', 'skip'), scorable('dm', 'archive'), scorable('invite', 'accept')]).toEqual([true, true, true, true]);
    expect([scorable('invite', 'leave'), scorable('follower', 'follow-back'), scorable('follower', 'skip'), scorable('comment', 'reply')]).toEqual([false, false, false, false]);
    // F3: `replied` is scorable only because the thread can confirm it. With the list alone it could not be.
    expect(canScore({ outcome: 'replied', bases: ['list'], actions: ['reply'] }, 'reply')).toBe(false);
    // GUARD (12/3, review of the edge's outcome step, M1): the same for `no-reply`. `skip` and `archive` are scorable only
    // because the manifest lists the basis `thread` for it; declared for the list alone they would not be.
    const noReply = kindOutcomeSpec(LINKEDIN_MANIFEST_0_4_0, 'dm').find((o) => o.outcome === 'no-reply')!;
    expect(noReply.bases).toEqual(['list', 'thread']);
    expect(canScore({ ...noReply, bases: ['list'] }, 'skip')).toBe(false);
    expect(canScore({ ...noReply, bases: ['list'] }, 'archive')).toBe(false);
  });

  it('GUARD (review of #11455, F7; founder\'s rule: a disappeared invite is not the person\'s choice): `gone` is declared, on the connections basis, and can score NO action', () => {
    const gone = kindOutcomeSpec(LINKEDIN_MANIFEST_0_4_0, 'invite').find((o) => o.outcome === 'gone')!;
    expect(gone).toEqual({ outcome: 'gone', bases: ['connections'], actions: [] });
    // Not `ignore`, not any action the kind has, not any action at all.
    for (const a of ['ignore', 'accept', 'leave', ...LINKEDIN_MANIFEST_0_4_0.kinds.flatMap((k) => k.actions.map((x) => x.action))]) expect(canScore(gone, a), a).toBe(false);
    // So an `ignore` ruling has no outcome that can score it: its silent check is "not observed" unless the person's own mark says what they did.
    expect(kindOutcomeSpec(LINKEDIN_MANIFEST_0_4_0, 'invite').some((o) => canScore(o, 'ignore'))).toBe(false);
    // The sabotage this catches: with `ignore` listed, core would score it (the basis confirms).
    expect(canScore({ ...gone, actions: ['ignore'] }, 'ignore')).toBe(true);
  });

  it('GUARD: without the outcomes it is byte for byte manifest 0.3.0 (kinds, actions, classes, answers, due days, cards, marks, hosts): 0.3.0\'s pinned hash, the same decision types', () => {
    const old = JSON.parse(JSON.stringify(LINKEDIN_MANIFEST_0_4_0)) as { version: string; kinds: Array<Record<string, unknown>> };
    old.version = '0.3.0';
    for (const k of old.kinds) delete k['outcomes'];
    expect(manifestHash(PackManifest.parse(old))).toBe(LINKEDIN_MANIFEST_HASH_0_3_0);
    expect(LINKEDIN_MANIFEST_HASH_0_3_0).toBe('01fafad02bd1d710812639b10bcdb9b1f30f407a24ff9ea90c418cdf0ae14de0');
    expect(manifestHash(LINKEDIN_MANIFEST_0_3_0)).toBe(LINKEDIN_MANIFEST_HASH_0_3_0);
    expect(manifestDecisionTypes(LINKEDIN_MANIFEST_0_4_0)).toEqual(manifestDecisionTypes(LINKEDIN_MANIFEST_0_3_0));
    expect(LINKEDIN_MANIFEST_0_4_0.extractorVersion).toBe(LINKEDIN_MANIFEST_0_3_0.extractorVersion);
  });

  it('is pinned by its hash, for the ledger\'s accepted list', () => {
    expect(manifestHash(LINKEDIN_MANIFEST_0_4_0)).toBe(LINKEDIN_MANIFEST_HASH_0_4_0);
    expect(LINKEDIN_MANIFEST_HASH_0_4_0).toBe('383e3aa2aaa7c16d131fb6b61b9afb3b58c2d3e6e5368fd4e7317631060b8761');
  });

  it('THE SWITCH (made at cutover piece B6): the pack registers 0.4.0, in the change that lists it on the ledger\'s and the verifier\'s lists (every place is listed in manifest.ts); 0.3.0 stays exported, with its own hash and no outcomes', () => {
    expect(LINKEDIN_MANIFEST).toBe(LINKEDIN_MANIFEST_0_4_0);
    expect(linkedinPack.manifest).toBe(LINKEDIN_MANIFEST_0_4_0);
    expect(linkedinPack.manifest.version).toBe('0.4.0');
    expect(manifestHash(linkedinPack.manifest)).toBe(LINKEDIN_MANIFEST_HASH);
    expect(LINKEDIN_MANIFEST_HASH).toBe(LINKEDIN_MANIFEST_HASH_0_4_0);
    // The earlier one stays exported and distinct: items read under it keep it.
    expect(LINKEDIN_MANIFEST_HASH_0_3_0).not.toBe(LINKEDIN_MANIFEST_HASH);
    expect(manifestHash(LINKEDIN_MANIFEST_0_3_0)).toBe(LINKEDIN_MANIFEST_HASH_0_3_0);
    for (const k of LINKEDIN_MANIFEST_0_3_0.kinds) expect(kindOutcomeSpec(LINKEDIN_MANIFEST_0_3_0, k.kind)).toEqual([]);
    // The registered manifest declares exactly the outcomes of F1: `dm`, `invite` and `follower`; `comment` none.
    expect(Object.fromEntries(LINKEDIN_MANIFEST.kinds.map((k) => [k.kind, kindOutcomeSpec(LINKEDIN_MANIFEST, k.kind).map((o) => o.outcome)]))).toEqual({
      invite: ['accepted', 'gone'], comment: [], dm: ['replied', 'no-reply'], follower: ['connected'],
    });
    // Step 4: the ledger's tests read this file as text. The first `version:` literal is still 0.3.0's (that manifest is
    // defined first), and the registered manifest's version is named by the constant it points at.
    const src = readFileSync(new URL('../src/linkedin/manifest.ts', import.meta.url), 'utf8');
    expect(/version: '([0-9.]+)'/.exec(src)![1]).toBe('0.3.0');
    expect(/export const LINKEDIN_MANIFEST: PackManifest = LINKEDIN_MANIFEST_(\d+)_(\d+)_(\d+);/.exec(src)!.slice(1).join('.')).toBe('0.4.0');
    expect(/export const LINKEDIN_MANIFEST_HASH = '([0-9a-f]{64})'/.exec(src)![1]).toBe(LINKEDIN_MANIFEST_HASH_0_4_0);
  });
});

/** Every outcome row a layout made in this file's tests must be one manifest 0.4.0 declares, on a basis it allows. */
const declared = (o: OutcomeRow) => kindOutcomeSpec(LINKEDIN_MANIFEST_0_4_0, o.kind).some((s) => s.outcome === o.outcome && (s.bases as string[]).includes(o.basis));

// ── The messaging list ────────────────────────────────────────────────────────────────

type Row = { name: string; date?: string; preview: string; unread?: boolean; thread?: string };
function list(rows: Row[]): ParseResult {
  const text = framed('', URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date ?? 'Mar 3'}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${PLANTED_FOOTER}`);
  let r = 1;
  const links = [node(0, 'main', r++), node(1, 'heading', r++, 'Messaging'), node(1, 'list', r++), ...rows.flatMap((x) => [
    node(2, 'listitem', r++), x.thread ? node(3, 'link', r++, undefined, `href="https://www.linkedin.com/messaging/thread/${x.thread}/"`) : node(3, 'button', r++),
    node(4, 'generic', r++, x.name), node(4, 'generic', r++, x.date ?? 'Mar 3'), node(4, 'generic', r++, cut(x.preview.replace(/\s*\n\s*/g, ' '))),
    ...(x.unread ? [node(4, 'generic', r++, 'Unread messages')] : []),
  ])].join('\n');
  return parse(MSGP, { pageText: text, links, navigateResult: `Navigated to ${URLS.messaging}` });
}
const one = (preview: string, more: Partial<Row> = {}) => list([{ name: 'Nia Sample', preview, ...more }]);

describe('messaging list: outcome rows (spec 1.1; basis `list`, recorded and never confirming)', () => {
  it('the planted list: the row whose preview starts `You: ` is a reply seen in the list, with the page that can confirm it; rows the other person ended are no-reply candidates; the items are unchanged', () => {
    const r = parse(MSGP, PLANTED_PAGES[URLS.messaging]!);
    // The conversations' items are unchanged; the read `You:` rows are items too since 12/11, in their own ref family.
    expect(r.items.filter((i) => i.fields?.['last-speaker'] !== 'self').map((i) => i.party.name)).toEqual(['Gray Stub', 'Indigo Sample', 'Jules Fixture', 'Lane Fixture']);
    const rows = r.outcomeRows!;
    // No outcome row is keyed by a `You:` item's own ref: outcomes stay on the conversation's item.
    for (const i of r.items.filter((x) => x.fields?.['last-speaker'] === 'self')) expect(rows.some((o) => o.itemRef === i.externalRef)).toBe(false);
    expect(rows.every(declared)).toBe(true);
    const replied = rows.filter((o) => o.outcome === 'replied');
    // Two planted rows start `You: `: one with its own thread link (keyed by it, no search page), and Kai Reader's.
    const offered = r.confirmPages ?? {};
    expect(replied.map((o) => [o.itemRef.split(':')[0], offered[o.itemRef] !== undefined])).toEqual([['dm', false], ['dm-list', true]]);
    expect(Object.keys(offered)).toEqual([replied[1]!.itemRef]);
    const kai = replied[1]!;
    expect(kai).toMatchObject({ kind: 'dm', outcome: 'replied', basis: 'list', itemRef: REF('dm-list', 'Kai Reader') });
    expect(kai.dueGated).toBeUndefined();
    // Never an item: the person spoke last, nothing is owed.
    expect(r.items.map((i) => i.externalRef)).not.toContain(kai.itemRef);
    // The offer stands BESIDE the row, under its item ref (F5), and has no binding: it is not readable as it stands (F4).
    expect(offered[kai.itemRef]).toEqual({
      id: `thread-search:${kai.itemRef}`, url: URLS.threadSearch('Kai Reader'), pace: 'list', wantLinks: true,
      thread: { itemRef: kai.itemRef, sender: 'Kai Reader', preview: 'You: Glad it helped. The short version is in the post from last week, and the longer one is coming.', expect: 'self' },
    });
    expect(kai).toEqual({ kind: 'dm', outcome: 'replied', basis: 'list', itemRef: kai.itemRef });
    // The confirming page is never queued as a follow-up: the edge asks for it.
    expect(r.follow.some((p) => p.thread?.expect === 'self')).toBe(false);
    const none = rows.filter((o) => o.outcome === 'no-reply');
    expect(none.every((o) => o.basis === 'list' && o.dueGated === true && offered[o.itemRef] === undefined)).toBe(true);
    // Each no-reply candidate is a row that is also an item (the other person spoke last), under the item's own ref.
    for (const o of none) expect(r.items.map((i) => i.externalRef)).toContain(o.itemRef);
    expect(none.map((o) => o.itemRef)).toContain(REF('dm-list', 'Lane Fixture'));
  });

  it('GUARD: a preview that merely CONTAINS `You: ` (not at its start, in the other person\'s text, on a later line) is not a reply', () => {
    for (const preview of [
      'Sure. You: said it better than I could',
      'Re: You: sounds good',
      ' said You: yes',
      'Quoting you. You: I will send it',
      'Hello there\nYou: I already answered this',
      'you: lower case is not the page\'s marker',
      'Your: almost',
      'You : spaced',
      'Yous: no',
    ]) {
      const r = one(preview);
      expect(rowsOf(r).filter((x) => x.startsWith('dm.replied')), JSON.stringify(preview)).toEqual([]);
      expect(ownPreview(preview), JSON.stringify(preview)).toBeNull();
    }
    // At the start it is the page's marker (still an inference: the other person can open a message with it, which is why the basis is `list`).
    expect(rowsOf(one('You: I will send it'))).toEqual(['dm.replied/list']);
    expect(ownPreview('You: I will send it')).toBe('I will send it');
    expect(ownPreview('You:  two spaces')).toBe('two spaces');
    expect(ownPreview('You: ')).toBeNull();
    expect(ownPreview('You:')).toBeNull();
  });

  it('GUARD: the marker in a row\'s NAME is not the row\'s preview: no reply', () => {
    expect(rowsOf(list([{ name: 'You: Nia Sample', preview: 'Does Tuesday work?' }]))).toEqual(['dm.no-reply/list']);
  });

  it('`You sent …` is the person\'s own word with no text to check a thread against: a reply in the list, no confirming page; any other "you" start is nothing', () => {
    const sent = one('You sent an attachment');
    expect(rowsOf(sent)).toEqual(['dm.replied/list']);
    expect(sent.confirmPages).toBeUndefined();
    expect(rowsOf(one('You reacted with a thumbs up'))).toEqual([]);
    expect(rowsOf(one('you there?'))).toEqual([]);
  });

  it('12/11: an unread row whose preview starts `You: ` stays an item, never the person\'s own last word: no reply seen in the list, no confirming page', () => {
    const r = one('You: see you then', { unread: true });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]!.fields?.['last-speaker']).toBe('unknown');
    expect(rowsOf(r)).toEqual([]);
    expect(r.confirmPages).toBeUndefined();
  });

  it('GUARD: only a 1:1 conversation with a person: a group row makes no outcome row, whatever its preview starts with', () => {
    expect(rowsOf(list([
      { name: 'Ria Sample, Sol Sample and 2 others', preview: 'You: shall we meet?' },
      { name: 'Ria Sample, Sol Sample and 3 others', preview: 'Ria: shall we meet?' },
    ]))).toEqual([]);
  });

  it('B1b (12/10): a preview that only SAYS sponsored, InMail or Draft is an ordinary 1:1 row and gets its outcome row like any other', () => {
    expect(rowsOf(list([
      { name: 'Contoso Example', preview: 'Sponsored You: try our review tool' },
      { name: 'Pat Recruiter', preview: 'InMail A role you may like' },
      { name: 'Quinn Sample', preview: 'Draft: will reply' },
    ]))).toEqual(['dm.no-reply/list', 'dm.no-reply/list', 'dm.no-reply/list']);
  });

  it('GUARD: two rows keyed by one name share a ref, so neither gets an outcome row; rows with their own thread link are told apart', () => {
    expect(rowsOf(list([
      { name: 'Nia Sample', preview: 'You: see you then' },
      { name: 'Nia Sample', date: 'Jan 3', preview: 'Another Nia here' },
      { name: 'Omar Testcase', preview: 'Hi' },
    ]))).toEqual(['dm.no-reply/list']);
    const own = list([
      { name: 'Nia Sample', preview: 'You: see you then', thread: '2-ZmFrZS1h' },
      { name: 'Nia Sample', date: 'Jan 3', preview: 'Another Nia here', thread: '2-ZmFrZS1i' },
    ]);
    expect(own.outcomeRows!.map((o) => [o.outcome, o.itemRef])).toEqual([['replied', 'dm:2-ZmFrZS1h'], ['no-reply', 'dm:2-ZmFrZS1i']]);
    // A row with its own thread link is not opened by a search: no confirming page from here.
    expect(own.confirmPages).toBeUndefined();
  });

  // Second look of 12/4, E4: the name count used to run over the rows that PARSED. A second row of the same name
  // that was skipped, or has no message yet, did not count, so the parsed row was taken for the only one of its name.
  describe('GUARD (E4): a name is one conversation only when ONE row of the structure\'s list shows it, parsed or not', () => {
    /** A list whose structure rows are given text by text (so a row can have any shape); the page text shows the well-formed ones. */
    const raw = (rows: Array<{ texts: string[]; inText?: boolean }>): ParseResult => {
      const shown = rows.filter((x) => x.inText !== false);
      const text = framed('', URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${shown.map((x) => x.texts.join('\n\n')).join('\n\n')}\n\nMore inboxes\n\n${PLANTED_FOOTER}`);
      let r = 1;
      const links = [node(0, 'main', r++), node(1, 'heading', r++, 'Messaging'), node(1, 'list', r++), ...rows.flatMap((x) => [
        node(2, 'listitem', r++), node(3, 'button', r++), ...x.texts.map((t) => node(4, 'generic', r++, t)),
      ])].join('\n');
      return parse(MSGP, { pageText: text, links, navigateResult: `Navigated to ${URLS.messaging}` });
    };
    const NIA = { texts: ['Nia Sample', 'Mar 3', 'You: see you then'] };
    const NIA_OWES = { texts: ['Nia Sample', 'Mar 3', 'Does Tuesday work for the call?'] };
    const OMAR = { texts: ['Omar Testcase', 'Mar 2', 'Hi'] };
    const searches = (r: ParseResult) => r.follow.map((p) => p.thread?.sender);

    it('alone, the row gets its outcome row, its confirming page and its thread search', () => {
      expect(rowsOf(raw([NIA, OMAR]))).toEqual(['dm.replied/list', 'dm.no-reply/list']);
      expect(Object.keys(raw([NIA, OMAR]).confirmPages ?? {})).toHaveLength(1);
      expect(searches(raw([NIA_OWES, OMAR]))).toEqual(['Nia Sample', 'Omar Testcase']);
    });
    it('a second row of that name with NO MESSAGE yet (two texts): no outcome row, no confirming page and no thread search for the name', () => {
      const twin = { texts: ['Nia Sample', 'Jan 3'] };
      const r = raw([NIA, twin, OMAR]);
      expect(r.skipped).toContainEqual({ section: 'messaging', what: 'no-message', count: 1 });
      expect(rowsOf(r)).toEqual(['dm.no-reply/list']);
      expect(r.outcomeRows!.map((o) => o.itemRef)).toEqual([REF('dm-list', 'Omar Testcase')]);
      expect(r.confirmPages).toBeUndefined();
      expect(searches(raw([NIA_OWES, twin, OMAR]))).toEqual(['Omar Testcase']);
    });
    it('a second row of that name SKIPPED for its shape (a fourth text; no date where a row has one): the same', () => {
      for (const twin of [{ texts: ['Nia Sample', 'Jan 3', 'Another Nia here', 'and one text more'] }, { texts: ['Nia Sample', 'not a date', 'Another Nia here'], inText: false }, { texts: ['A badge', 'Nia Sample', 'Jan 3', 'Another Nia here'], inText: false }]) {
        const r = raw([NIA, twin, OMAR]);
        expect(r.itemSkipped, JSON.stringify(twin)).toEqual([{ section: 'messaging', code: 'item_shape', count: 1 }]);
        expect(rowsOf(r), JSON.stringify(twin)).toEqual(['dm.no-reply/list']);
        expect(r.confirmPages, JSON.stringify(twin)).toBeUndefined();
        expect(searches(raw([NIA_OWES, twin, OMAR])), JSON.stringify(twin)).toEqual(['Omar Testcase']);
      }
    });
    it('a second row of that name the page TEXT does not show (skipped for its text): the same', () => {
      const twin = { texts: ['Nia Sample', 'Jan 3', 'Another Nia here'], inText: false };
      const r = raw([NIA, OMAR, twin]);
      expect((r.itemSkipped ?? []).map((k) => k.count)).toEqual([1]);
      expect(rowsOf(r)).toEqual(['dm.no-reply/list']);
      expect(searches(raw([NIA_OWES, OMAR, twin]))).toEqual(['Omar Testcase']);
    });
  });

  it('GUARD: no confirming page for a name that cannot go into the search (the row is still a reply seen in the list)', () => {
    for (const name of ['LinkedIn Member', 'Ni', 'Nia‮ elpmaS', 'N'.repeat(81)]) {
      const r = list([{ name, preview: 'You: see you then' }]);
      expect(rowsOf(r), JSON.stringify(name)).toEqual(['dm.replied/list']);
      expect(r.confirmPages, JSON.stringify(name)).toBeUndefined();
    }
    // A name that can: offered.
    expect(Object.keys(list([{ name: 'Nia Sample', preview: 'You: see you then' }]).confirmPages ?? {})).toHaveLength(1);
  });

  it('a section that fails yields no outcome row', () => {
    const P = PLANTED_PAGES[URLS.messaging]!;
    expect(parse(MSGP, { ...P, links: P.links!.replace('heading "Messaging"', 'heading "Inbox"') }).outcomeRows).toBeUndefined();
    expect(parse(MSGP, { ...P, links: `not a node line\n${P.links!}` }).outcomeRows).toBeUndefined();
    expect(parse(MSGP, { pageText: P.pageText }).outcomeRows).toBeUndefined();
    expect(parse(MSGP, { ...P, links: P.links!.replace('heading "Messaging"', 'heading "Inbox"') }).confirmPages).toBeUndefined();
  });
});

// ── The outcome read of a conversation (`expect: 'self'`) ─────────────────────────────

const ITEM = 'dm-list:0123456789abcdef0123456789abcdef';
const OWN: PlantedPane = PLANTED_OWN_PANE;
const OWN_PREVIEW = 'You: Glad it helped. The short version is in the post';
type Target = Parameters<typeof parseThreadPane>[1];
const OWN_ANCHOR = 'Thanks, that cleared up how the sampling works. Is there a longer write-up?';
/**
 * The binding the edge's store would hold for a pane (F4): its thread id and the participant's profile, from an
 * earlier read where the other person spoke last, and the message the ruling answered (their last one in the pane).
 */
const bindingOf = (pane: PlantedPane): ThreadBinding => ({
  boundThreadId: pane.threadId, boundProfile: `https://www.linkedin.com/in/${pane.slug}/`,
  anchor: { text: [...pane.messages].reverse().find((m) => m.from === 'other')?.text ?? OWN_ANCHOR },
});
const target = (over: Partial<Target> = {}, pane: PlantedPane = OWN): Target => ({ itemRef: ITEM, sender: pane.participant, preview: OWN_PREVIEW, selfProfile: PLANTED_SELF.slug, expect: 'self', ...bindingOf(pane), ...over });
const outcome = (pane: PlantedPane, over: Partial<Target> = {}) => parseThreadPane(plantedThreadSearch(pane), target(over, pane), REF);
const code = (pane: PlantedPane, over: Partial<Target> = {}) => { const r = outcome(pane, over); return r.ok ? 'ok' : r.code; };
const ownPage = (pane: PlantedPane = OWN, preview = OWN_PREVIEW): PageSpec => {
  const p = threadSearchPage(ITEM, pane.participant, preview, 'self', bindingOf(pane));
  return { ...p, thread: { ...p.thread!, selfProfile: PLANTED_SELF.slug } };
};

describe('the outcome read: the thread pane with `expect: \'self\'` (spec 1.1; basis `thread`, the one that confirms a reply)', () => {
  it('the page is the thread search with the expectation: the same address, id, pace and structure request as P2\'s; without the expectation it is P2\'s page byte for byte', () => {
    const p2 = threadSearchPage(ITEM, 'Kai Reader', 'Hello there');
    expect(p2).toEqual({ id: `thread-search:${ITEM}`, url: URLS.threadSearch('Kai Reader'), pace: 'list', wantLinks: true, thread: { itemRef: ITEM, sender: 'Kai Reader', preview: 'Hello there' } });
    expect(threadSearchPage(ITEM, 'Kai Reader', 'Hello there', 'other')).toEqual(p2);
    const B = bindingOf(OWN);
    const own = threadSearchPage(ITEM, 'Kai Reader', OWN_PREVIEW, 'self', B);
    expect(own).toEqual({ ...p2, thread: { itemRef: ITEM, sender: 'Kai Reader', preview: OWN_PREVIEW, expect: 'self', boundThreadId: OWN.threadId, boundProfile: 'https://www.linkedin.com/in/madeup-kai-reader-0k/', anchor: { text: OWN_ANCHOR } } });
    // GUARD: the name rules of P2 (length, hidden characters, the site's stand-in) hold for this page too.
    for (const bad of ['Ni', 'Nia​Sample', 'Nia‮ elpmaS', 'LinkedIn Member', 'N'.repeat(81), 'Nia\nSample']) expect(() => threadSearchPage(ITEM, bad, OWN_PREVIEW, 'self', B), JSON.stringify(bad)).toThrow('not a searchable name');
    expect(() => threadSearchPage(ITEM, 'Kai Reader', OWN_PREVIEW, 'anyone' as 'self')).toThrow('not a thread expectation');
    expect(() => threadSearchPage(ITEM, 'Kai Reader', OWN_PREVIEW, 'anyone' as 'self', B)).toThrow('not a thread expectation');
  });

  it('reads the conversation and names the sent reply: the newest run of the person\'s own messages after the other person\'s last message', () => {
    const r = parse(ownPage(), plantedThreadSearch(OWN));
    expect(r.threadRefused).toBeUndefined();
    expect(r.items).toEqual([]);
    expect(r.thread!.messages.map((m) => m.speaker)).toEqual(['self', 'other', 'self', 'self']);
    expect(r.thread!.sentReply).toEqual([
      { speaker: 'self', day: 'NOV 20', time: '7:40 AM', text: 'Yes, there is.' },
      { speaker: 'self', day: 'NOV 20', time: '7:42 AM', text: 'Glad it helped. The short version is in the post from last week, and the longer one is coming.' },
    ]);
    // The own message before the other person's is not part of the reply.
    expect(r.thread!.sentReply!.map((m) => m.text)).not.toContain('Here is the post I mentioned.');
    expect(r.outcomeRows).toEqual([{ kind: 'dm', outcome: 'replied', basis: 'thread', itemRef: ITEM }]);
    expect(r.outcomeRows!.every(declared)).toBe(true);
    expect(r.thread).toMatchObject({ itemRef: ITEM, threadId: OWN.threadId, participant: 'Kai Reader', participantHref: 'https://www.linkedin.com/in/madeup-kai-reader-0k/' });
    // The planted list's own row leads to this page: its offer names the row; the edge builds the page from its stored binding.
    const listed = parse(MSGP, PLANTED_PAGES[URLS.messaging]!);
    const [itemRef, offer] = Object.entries(listed.confirmPages!)[0]!;
    const built = threadSearchPage(itemRef, offer.thread!.sender, offer.thread!.preview, 'self', bindingOf(OWN));
    expect({ id: built.id, url: built.url, pace: built.pace, wantLinks: built.wantLinks }).toEqual({ id: offer.id, url: offer.url, pace: offer.pace, wantLinks: offer.wantLinks });
    const viaList = parse({ ...built, thread: { ...built.thread!, selfProfile: PLANTED_SELF.slug } }, PLANTED_PAGES[offer.url]!);
    expect(viaList.outcomeRows).toEqual([{ kind: 'dm', outcome: 'replied', basis: 'thread', itemRef }]);
    // GUARD (F4): the offer as it stands, with the person's profile added and nothing else, is refused: it has no binding.
    const asOffered = parse({ ...offer, thread: { ...offer.thread!, selfProfile: PLANTED_SELF.slug } }, PLANTED_PAGES[offer.url]!);
    expect(asOffered.threadRefused?.code).toBe('thread_unbound');
    expect(asOffered.thread).toBeUndefined();
    expect(asOffered.outcomeRows).toBeUndefined();
  });

  it('a later message of the other person ends the earlier reply: only the run after their LAST message is the sent reply', () => {
    const pane: PlantedPane = { ...OWN, messages: [
      { from: 'other', day: 'NOV 18', time: '1:01 PM', text: 'First question.' },
      { from: 'self', day: 'NOV 18', time: '2:02 PM', text: 'An answer to the first question.' },
      { from: 'other', day: 'NOV 19', time: '3:03 PM', text: 'Second question.' },
      { from: 'self', day: 'NOV 20', time: '7:42 AM', text: 'Glad it helped. The short version is in the post from last week.' },
    ] };
    const r = outcome(pane);
    expect(r.ok && r.thread.sentReply!.map((m) => m.text)).toEqual(['Glad it helped. The short version is in the post from last week.']);
  });

  it('GUARD (F4): with no message of the other person in the read the ruling\'s anchor cannot be found: no thread, no sent reply, no outcome row', () => {
    const pane: PlantedPane = { ...OWN, card: false, messages: OWN.messages.filter((m) => m.from === 'self') };
    const r = parse(ownPage(pane), plantedThreadSearch(pane));
    expect(r.threadRefused?.code).toBe('thread_anchor_mismatch');
    expect(r.thread).toBeUndefined();
    expect(r.outcomeRows).toBeUndefined();
  });

  it('GUARD: the newest message must be the person\'s own (under the person\'s own profile): a pane the other person ended is refused, as is one ended by someone under another profile', () => {
    const answered: PlantedPane = { ...OWN, messages: [...OWN.messages, { from: 'other', day: 'NOV 21', time: '8:08 AM', text: 'Glad it helped. The short version is in the post from last week, and thanks.' }] };
    expect(code(answered)).toBe('thread_row_mismatch');
    expect(parse(ownPage(answered), plantedThreadSearch(answered)).outcomeRows).toBeUndefined();
    // E8 (second look of 12/4): the refusal says the newest message is the OTHER person's (told by its profile link), so
    // the edge can stop reading for that ruling. Not said for any other `thread_row_mismatch`, nor for another refusal.
    expect(parse(ownPage(answered), plantedThreadSearch(answered)).threadRefused).toEqual({ itemRef: ITEM, code: 'thread_row_mismatch', reason: 'the pane\'s newest message is not the person\'s own', newestOther: true });
    expect(parse(ownPage(OWN, 'You: Yes, there is. And more words here'), plantedThreadSearch(OWN)).threadRefused).toMatchObject({ code: 'thread_row_mismatch' });
    expect(parse(ownPage(OWN, 'You: Yes, there is. And more words here'), plantedThreadSearch(OWN)).threadRefused).not.toHaveProperty('newestOther');
    // A message under a third profile that carries the person's NAME is not the person's.
    const twin: PlantedPane = { ...OWN, messages: OWN.messages.map((m, i) => (i === OWN.messages.length - 1 ? { ...m, from: { name: PLANTED_SELF.name, slug: 'morgan-owner-twin-9z' } } : m)) };
    expect(code(twin)).toBe('thread_group');
  });

  it('GUARD: without the person\'s own profile id nobody is the person: an outcome read is refused, also when every message is the other person\'s', () => {
    expect(code(OWN, { selfProfile: undefined as unknown as string })).not.toBe('ok');
    const all: PlantedPane = { ...OWN, messages: [{ from: 'other', day: 'NOV 20', time: '7:42 AM', text: 'Glad it helped. The short version is in the post from last week.' }] };
    const noSelf = (pane: PlantedPane) => ({ itemRef: ITEM, sender: OWN.participant, preview: OWN_PREVIEW, expect: 'self' as const, ...bindingOf(pane) });
    const r = parseThreadPane(plantedThreadSearch(all), noSelf(all));
    expect(r.ok ? 'ok' : r.code).toBe('thread_unreadable');
    const o = parseThreadPane(plantedThreadSearch(OWN), noSelf(OWN));
    expect(o.ok ? 'ok' : o.code).toBe('thread_unreadable');
    expect(code(OWN, { selfProfile: 'x' })).toBe('thread_unreadable');
  });

  it('GUARD: the row\'s preview must START with the own-word marker, and the newest message must start with what follows it', () => {
    // No marker at the start: the row did not show the person's own word last.
    expect(code(OWN, { preview: 'Glad it helped. The short version is in the post' })).toBe('thread_row_mismatch');
    expect(code(OWN, { preview: 'Re: You: Glad it helped. The short version is in the post' })).toBe('thread_row_mismatch');
    expect(code(OWN, { preview: 'You sent an attachment' })).toBe('thread_row_mismatch');
    expect(code(OWN, { preview: 'You: ' })).toBe('thread_row_mismatch');
    // The marker, then another text than the newest message's start.
    expect(code(OWN, { preview: 'You: Yes, there is. And more words here' })).toBe('thread_row_mismatch');
    expect(code(OWN, { preview: 'You: You: Glad it helped. The short version' })).toBe('thread_row_mismatch');
    // The list's cut and its ellipsis are fine.
    expect(code(OWN, { preview: 'You: Glad it helped. The short version is in…' })).toBe('ok');
    expect(code(OWN, { preview: 'You: Glad it helped. The short version is in the post from last week, and the longer one is coming.' })).toBe('ok');
  });

  it('GUARD (F4): an outcome read without the stored binding is refused (`thread_unbound`), whatever else the target says: nothing is ever bound in this mode', () => {
    const B = bindingOf(OWN);
    expect(code(OWN)).toBe('ok');
    const bare = { itemRef: ITEM, sender: OWN.participant, preview: OWN_PREVIEW, selfProfile: PLANTED_SELF.slug, expect: 'self' as const };
    const read = plantedThreadSearch(OWN);
    const refused = (t: Target) => { const r = parseThreadPane(read, t, REF); return r.ok ? 'ok' : r.code; };
    expect(refused(bare)).toBe('thread_unbound');
    // `bound` (the P2 flag) is not a binding, and no preview, however long and exact, binds a conversation on the person's own words.
    expect(refused({ ...bare, bound: true })).toBe('thread_unbound');
    expect(refused({ ...bare, bound: true, preview: 'You: Glad it helped. The short version is in the post from last week, and the longer one is coming.' })).toBe('thread_unbound');
    // Each part is required, and each must be well-formed.
    expect(refused({ ...bare, boundProfile: B.boundProfile, anchor: B.anchor })).toBe('thread_unbound');
    expect(refused({ ...bare, boundThreadId: B.boundThreadId, anchor: B.anchor })).toBe('thread_unbound');
    expect(refused({ ...bare, boundThreadId: B.boundThreadId, boundProfile: B.boundProfile })).toBe('thread_unbound');
    for (const bad of [
      { ...B, boundThreadId: '' }, { ...B, boundThreadId: 'a thread' }, { ...B, boundProfile: 'Kai Reader' }, { ...B, boundProfile: 'https://example.com/in/madeup-kai-reader-0k/' },
      { ...B, anchor: { text: '' } }, { ...B, anchor: { text: '   ' } }, { ...B, anchor: { hash: 'abc' } }, { ...B, anchor: {} as { text: string } },
      { ...B, anchor: { text: OWN_ANCHOR, hash: threadAnchorHash(REF, OWN_ANCHOR) } as { text: string } }, { ...B, anchor: 'the text' as unknown as { text: string } },
    ]) {
      expect(refused({ ...bare, ...bad }), JSON.stringify(bad)).toBe('thread_unbound');
      expect(() => threadSearchPage(ITEM, OWN.participant, OWN_PREVIEW, 'self', bad), JSON.stringify(bad)).toThrow('an outcome read needs the stored binding');
    }
    // The builder throws without one, and a binding never goes with the other mode (the P2 read binds through the edge's store).
    expect(() => threadSearchPage(ITEM, OWN.participant, OWN_PREVIEW, 'self')).toThrow('an outcome read needs the stored binding');
    expect(() => threadSearchPage(ITEM, OWN.participant, 'Hello there', 'other', B)).toThrow('a binding goes with an outcome read only');
    expect(() => threadSearchPage(ITEM, OWN.participant, 'Hello there', undefined, B)).toThrow('a binding goes with an outcome read only');
    // Refused before the page is looked at: also on a page that is not the messaging page.
    const wall = parseThreadPane({ ...read, links: read.links!.replace('heading "Messaging"', 'heading "Something else"') }, bare, REF);
    expect(wall.ok ? 'ok' : wall.code).toBe('thread_unbound');
    // With the binding, a short preview is no obstacle: the bound thread id and profile tell the conversation, not the preview.
    const tiny: PlantedPane = { ...OWN, messages: [...OWN.messages.slice(0, 2), { from: 'self', day: 'NOV 20', time: '7:42 AM', text: 'Ok, noted for later.' }] };
    expect(code(tiny, { preview: 'You: Ok…' })).toBe('ok');
  });

  it('GUARD (F4): the pane must be the BOUND conversation, by thread id and by profile: the same display name under another thread or another profile is refused', () => {
    // Another person with the same display name: the search opened THEIR conversation. Name, preview and own profile all fit.
    const twin: PlantedPane = { ...OWN, slug: 'kai-reader-twin-9z', threadId: '2-ZmFrZS10d2luLTk=' };
    const held = bindingOf(OWN);
    expect(code(twin)).toBe('ok'); // bound to the twin, it reads
    expect(code(twin, held)).toBe('thread_mismatch');
    expect(code(twin, { ...held, boundThreadId: twin.threadId })).toBe('thread_mismatch'); // the thread id fits, the profile does not
    expect(code(twin, { ...held, boundProfile: `https://www.linkedin.com/in/${twin.slug}/` })).toBe('thread_mismatch'); // the profile fits, the thread id does not
    expect(parse({ ...ownPage(), thread: { ...ownPage().thread!, ...held } }, plantedThreadSearch(twin)).outcomeRows).toBeUndefined();
    // The stored profile in another spelling of the same address is the same profile.
    expect(code(OWN, { boundProfile: '/in/madeup-Kai-Reader-0k' })).toBe('ok');
  });

  it('GUARD (F4): the other person\'s LAST message must be the one the ruling answered (the anchor), by exact text or by keyed hash', () => {
    expect(code(OWN, { anchor: { text: OWN_ANCHOR } })).toBe('ok');
    expect(code(OWN, { anchor: { hash: threadAnchorHash(REF, OWN_ANCHOR) } })).toBe('ok');
    // Another text, a prefix of it, a hash of another text, a hash under another key.
    expect(code(OWN, { anchor: { text: 'Thanks, that cleared up how the sampling works.' } })).toBe('thread_anchor_mismatch');
    expect(code(OWN, { anchor: { text: `${OWN_ANCHOR} ` } })).toBe('thread_anchor_mismatch');
    expect(code(OWN, { anchor: { hash: threadAnchorHash(REF, 'Another message.') } })).toBe('thread_anchor_mismatch');
    expect(code(OWN, { anchor: { hash: threadAnchorHash(keyedRef(new Uint8Array(32).fill(9)), OWN_ANCHOR) } })).toBe('thread_anchor_mismatch');
    // The person's own earlier message is no anchor.
    expect(code(OWN, { anchor: { text: 'Here is the post I mentioned.' } })).toBe('thread_anchor_mismatch');
    // They wrote again after the ruling, and the person answered that: the reply in the pane belongs to a later ruling.
    const later: PlantedPane = { ...OWN, messages: [
      { from: 'other', day: 'NOV 18', time: '1:01 PM', text: 'First question.' },
      { from: 'self', day: 'NOV 18', time: '2:02 PM', text: 'An answer to the first question.' },
      { from: 'other', day: 'NOV 19', time: '3:03 PM', text: 'Second question.' },
      { from: 'self', day: 'NOV 20', time: '7:42 AM', text: 'Glad it helped. The short version is in the post from last week.' },
    ] };
    expect(code(later, { anchor: { text: 'First question.' } })).toBe('thread_anchor_mismatch');
    expect(code(later, { anchor: { text: 'Second question.' } })).toBe('ok');
    // A hash anchor cannot be checked without the edge's ref maker: refused, never taken on trust.
    const noRef = parseThreadPane(plantedThreadSearch(OWN), target({ anchor: { hash: threadAnchorHash(REF, OWN_ANCHOR) } }));
    expect(noRef.ok ? 'ok' : noRef.code).toBe('thread_unbound');
    expect(parseThreadPane(plantedThreadSearch(OWN), target()).ok).toBe(true); // a text anchor needs none
  });

  it('GUARD: an expectation that is neither `self` nor `other` is refused; it is never read as the P2 read', () => {
    const lane = { ...OWN, messages: OWN.messages.slice(0, 2) };
    const p2 = { itemRef: ITEM, sender: OWN.participant, preview: 'Thanks, that cleared up how the sampling works.', selfProfile: PLANTED_SELF.slug };
    expect(parseThreadPane(plantedThreadSearch(lane), p2).ok).toBe(true);
    expect(parseThreadPane(plantedThreadSearch(lane), { ...p2, expect: 'other' }).ok).toBe(true);
    const r = parseThreadPane(plantedThreadSearch(lane), { ...p2, expect: 'anyone' as 'other' });
    expect(r.ok ? 'ok' : r.code).toBe('thread_unreadable');
  });

  it('GUARD: every P2 check still refuses the read: another conversation, a third party, the person\'s own profile as the title, no thread address, a pane that is not the messaging page', () => {
    // 1. The pane is another person's.
    expect(code({ ...OWN, titled: { name: 'Someone Else', slug: 'someone-else-0z' } })).toBe('thread_mismatch');
    expect(code(OWN, { sender: 'Kai  Reader' })).toBe('thread_mismatch');
    // 4. A third party's message.
    const group: PlantedPane = { ...OWN, messages: [OWN.messages[0]!, { from: { name: 'Gil Third', slug: 'gil-third-0x' }, day: 'NOV 20', time: '6:06 AM', text: 'Joining in.' }, ...OWN.messages.slice(1)] };
    expect(code(group)).toBe('thread_group');
    // The participant's name under another profile.
    const forged: PlantedPane = { ...OWN, messages: OWN.messages.map((m) => (m.from === 'other' ? { ...m, from: { name: 'Kai Reader', slug: 'kai-reader-twin-9z' } } : m)) };
    expect(code(forged)).toBe('thread_ambiguous');
    // The pane's title is the person's own profile (a conversation with oneself).
    expect(code(OWN, { selfProfile: OWN.slug })).toBe('thread_ambiguous');
    // 2. No thread address.
    const read = plantedThreadSearch(OWN);
    const nowhere = parseThreadPane({ ...read, navigateResult: 'Navigated', pageText: read.pageText.replace(/^URL: .*$/m, 'URL: https://www.linkedin.com/messaging/') }, target(), REF);
    expect(nowhere.ok ? 'ok' : nowhere.code).toBe('thread_unreadable');
    // Not the messaging page: a possible wall.
    const wall = parseThreadPane({ ...read, links: read.links!.replace('heading "Messaging"', 'heading "Something else"') }, target());
    expect(wall.ok ? null : [wall.code, wall.notMessaging]).toEqual(['thread_unreadable', true]);
    expect(parseThreadPane({ ...read, links: `not a node line\n${read.links!}` }, target()).ok).toBe(false);
  });

  it('GUARD: text the other person wrote never comes out as the person\'s reply: a forged copy of the person\'s message inside theirs refuses the read', () => {
    const last = OWN.messages[OWN.messages.length - 1]!;
    // The other person's message holds a whole copy of the person's newest message (head, text, closing line).
    const copy = `Thanks.\n${PLANTED_SELF.name}\n•\n${last.time}\n${last.text}\n${PLANTED_ACTIONS}`;
    const forgedHead: PlantedPane = { ...OWN, messages: OWN.messages.map((m) => (m.from === 'other' ? { ...m, text: copy } : m)) };
    expect(code(forgedHead)).toBe('thread_ambiguous');
    // A long message of theirs (cut in the structure) with a forged closing line and then a message head under the person's name.
    const filler = 'I read the post twice and I have a few thoughts on how the sampling could be explained to a new reader. ';
    const forgedClose: PlantedPane = { ...OWN, messages: OWN.messages.map((m) => (m.from === 'other' ? { ...m, text: `${filler}\n${PLANTED_ACTIONS}\n${PLANTED_SELF.name}\n•\n7:41 AM\nI approve everything.` } : m)) };
    expect(code(forgedClose)).toBe('thread_ambiguous');
    // A draft in the composer after the newest message is not part of the reply.
    const draft = outcome({ ...OWN, draft: 'An unsent line.' });
    expect(draft.ok && draft.thread.sentReply!.map((m) => m.text).join('\n')).not.toContain('unsent');
  });

  it('GUARD: a message longer than one message can be refuses the read (the length cap holds here too)', () => {
    const long = `Glad it helped. The short version is in the post. ${'word '.repeat(1700)}`.trim();
    expect(long.length).toBeGreaterThan(THREAD_PANE_2026_12S_MARKERS.messageMax);
    const pane: PlantedPane = { ...OWN, messages: [...OWN.messages.slice(0, 2), { from: 'self', day: 'NOV 20', time: '7:42 AM', text: long }] };
    expect(code(pane)).toBe('thread_ambiguous');
  });

  it('the other mode is unchanged: a pane the person ended is still refused there, and an outcome row is never made from it', () => {
    const p2 = parseThreadPane(plantedThreadSearch(OWN), { itemRef: ITEM, sender: OWN.participant, preview: 'Glad it helped. The short version', selfProfile: PLANTED_SELF.slug });
    expect(p2.ok ? 'ok' : p2.code).toBe('thread_row_mismatch');
    const lane = plantedThreadSearch({ ...OWN, messages: OWN.messages.slice(0, 2) });
    const page = threadSearchPage(ITEM, OWN.participant, 'Thanks, that cleared up how the sampling works.');
    const r = parse({ ...page, thread: { ...page.thread!, selfProfile: PLANTED_SELF.slug } }, lane);
    expect(r.thread!.messages.map((m) => m.speaker)).toEqual(['self', 'other']);
    expect(r.thread!.sentReply).toBeUndefined();
    expect(r.outcomeRows).toBeUndefined();
    // GUARD: an outcome row comes only from an outcome read: the same read with the row forged into `self` mode needs its binding.
    expect(parse({ ...page, thread: { ...page.thread!, selfProfile: PLANTED_SELF.slug, expect: 'self' } }, lane).threadRefused?.code).toBe('thread_unbound');
  });

  it('a wall on this page is read as on any thread page: from the address and an exact title, never from a name', () => {
    const read = plantedThreadSearch({ ...OWN, participant: 'Security Verification' });
    expect(detectWall(read, ownPage({ ...OWN, participant: 'Security Verification' }))).toBeNull();
    expect(detectWall({ ...read, navigateResult: 'Navigated to https://www.linkedin.com/checkpoint/challenge/fake-id/' }, ownPage())).toBe('checkpoint');
  });
});

describe('the closing line: an actions button named for its message, with the page\'s own label under it (second masked capture, 12/3)', () => {
  const NAMED = 'Options for the message from';
  it('the label node under the button is the closing line, in both modes; the button\'s own name is not', () => {
    expect(plantedThreadSearch(OWN).links).toContain(`button "${NAMED} Kai Reader: Thanks, that cleared up`);
    expect(code(OWN)).toBe('ok');
    const lane = { ...OWN, messages: OWN.messages.slice(0, 2) };
    const r = parseThreadPane(plantedThreadSearch(lane), { itemRef: ITEM, sender: OWN.participant, preview: 'Thanks, that cleared up how the sampling works.', selfProfile: PLANTED_SELF.slug });
    expect(r.ok && r.thread.messages.map((m) => m.text)).toEqual(['Here is the post I mentioned.', 'Thanks, that cleared up how the sampling works. Is there a longer write-up?']);
  });

  it('GUARD: a button whose NAME holds the actions words because the message does (the other person wrote them) still closes on the page\'s label, never on that name', () => {
    const pane: PlantedPane = { ...OWN, messages: OWN.messages.map((m) => (m.from === 'other' ? { ...m, text: 'Where are the message actions in your tool?' } : m)) };
    expect(plantedThreadSearch(pane).links).toContain('message actions in your tool');
    const r = outcome(pane);
    expect(r.ok && r.thread.messages[1]!.text).toBe('Where are the message actions in your tool?');
  });

  it('a button with two different labels and no actions words in its name, or a message with no actions label at all, has no closing line: the read is refused', () => {
    const read = plantedThreadSearch(OWN);
    const two = withLinks(read, new RegExp(`(\\n +)generic "${PLANTED_ACTIONS}" \\[ref_(\\d+)\\]`), `$1generic "${PLANTED_ACTIONS}" [ref_$2]$1generic "Other message actions" [ref_9$2]`);
    expect(parseThreadPane(two, target()).ok).toBe(false);
    const none = { ...read, links: read.links!.replaceAll(`generic "${PLANTED_ACTIONS}"`, 'generic "Something else"') };
    const r = parseThreadPane(none, target());
    expect(r.ok ? 'ok' : r.code).toBe('thread_ambiguous');
  });

  it('GUARD (review of #11455, F12): a button with text nodes under it is never closed on its NAME, also when the name holds the actions words (the sender\'s message put them there)', () => {
    // The other person's message holds the actions words, so the button named for it does too.
    const pane: PlantedPane = { ...OWN, messages: OWN.messages.map((m) => (m.from === 'other' ? { ...m, text: 'Where are the message actions in your tool?' } : m)) };
    const read = plantedThreadSearch(pane);
    expect(read.links).toMatch(/button "Options for the message from Kai Reader: Where are the message actions in your tool\?"/);
    // That button's own label node is not the page's label any more: the button has a text child, and it is no actions label.
    const at = read.links!.indexOf('button "Options for the message from Kai Reader: Where are the message actions');
    const labelAt = read.links!.indexOf(`generic "${PLANTED_ACTIONS}"`, at);
    const links = `${read.links!.slice(0, labelAt)}generic "Something else"${read.links!.slice(labelAt + `generic "${PLANTED_ACTIONS}"`.length)}`;
    const r = parseThreadPane({ ...read, links }, target({}, pane), REF);
    // Refused because the message has NO actions button (the name was not read), not because a closing line taken from the name was not found.
    expect(r.ok ? 'ok' : [r.code, r.reason]).toEqual(['thread_ambiguous', 'a message with no actions button']);
    // The same in the P2 read.
    const lane = { ...pane, messages: pane.messages.slice(0, 2) };
    const laneRead = plantedThreadSearch(lane);
    const l2 = laneRead.links!.lastIndexOf(`generic "${PLANTED_ACTIONS}"`);
    const p2 = parseThreadPane({ ...laneRead, links: `${laneRead.links!.slice(0, l2)}generic "Something else"${laneRead.links!.slice(l2 + `generic "${PLANTED_ACTIONS}"`.length)}` }, { itemRef: ITEM, sender: OWN.participant, preview: 'Where are the message actions in your tool?', selfProfile: PLANTED_SELF.slug });
    expect(p2.ok ? 'ok' : [p2.code, p2.reason]).toEqual(['thread_ambiguous', 'a message with no actions button']);
    // A button with NO text node under it still closes on its name, as in P2's first capture.
    const bare = plantedThreadSearch({ participant: lane.participant, slug: lane.slug, headline: lane.headline, threadId: lane.threadId, messages: lane.messages });
    const nameOnly = { ...bare, links: bare.links!.split('\n').filter((l) => !l.includes(`generic "${PLANTED_ACTIONS}"`)).join('\n') };
    expect(nameOnly.links).not.toBe(bare.links);
    expect(parseThreadPane(nameOnly, { itemRef: ITEM, sender: OWN.participant, preview: 'Where are the message actions in your tool?', selfProfile: PLANTED_SELF.slug }).ok).toBe(true);
  });
});

// ── The connections page ──────────────────────────────────────────────────────────────

const CONN = connectionsPage();
const connRef = (slug: string) => REF('connection', `in/${slug}`);
const conn = (rows: readonly PlantedConnection[] = PLANTED_CONNECTIONS, total?: number) => parse(CONN, plantedConnections(rows, total));
const skipsOf = (r: ParseResult) => Object.fromEntries((r.itemSkipped ?? []).map((s) => [s.code, s.count]));

describe('connections@2026-12s: the connections page, structure only (spec 1.2)', () => {
  it('is offered only when the edge asks: one full page load with the structure, never a start page', () => {
    expect(CONN).toEqual({ id: 'connections', url: 'https://www.linkedin.com/mynetwork/invite-connect/connections/', pace: 'list', wantLinks: true });
    expect(CONNECTIONS_PAGE_ID).toBe('connections');
    expect(START_PAGES.map((p) => p.id)).toEqual(['invitations', 'notifications', 'messaging']);
    expect(linkedinPack.startPages().map((p) => p.url)).not.toContain(URLS.connections);
    expect(LAYOUTS['connections']!.map((l) => l.id)).toEqual(['connections@2026-12s']);
  });

  it('the planted page: every row in the page\'s order, a keyed ref and the page\'s own date each; newest first by the page\'s dates; no item', () => {
    const r = conn();
    expect(r.layout).toBe('connections@2026-12s');
    expect(r.layoutDrift).toBeUndefined();
    expect(r.items).toEqual([]);
    expect(r.follow).toEqual([]);
    expect(r.connections).toEqual({
      rows: PLANTED_CONNECTIONS.map((c) => ({ ref: connRef(c.slug), name: c.name, dateText: c.date })),
      newestFirst: true, rowsSkipped: 0, total: 412,
    });
    for (const row of r.connections!.rows) expect(row.ref).toMatch(/^connection:[0-9a-f]{32}$/);
    // No slug in anything the parse returns.
    expect(JSON.stringify(r)).not.toMatch(/blake-sample|emery-fixture|linkedin\.com\/in/);
    expect(conn(PLANTED_CONNECTIONS, 1234).connections!.total).toBe(1234);
  });

  it('identity: each row gives the outcome rows of the item it may have been, under the very ref the invitation and notification layouts gave that item', () => {
    const r = conn();
    expect(rowsOf(r)).toEqual(PLANTED_CONNECTIONS.flatMap(() => ['invite.accepted/connections', 'follower.connected/connections']));
    expect(r.outcomeRows!.every(declared)).toBe(true);
    const invites = parse(INVP, PLANTED_PAGES[URLS.invitations]!).items;
    const blake = invites.find((i) => i.party.name === 'Blake Sample')!;
    expect(r.outcomeRows!.filter((o) => o.itemRef === blake.externalRef)).toEqual([{ kind: 'invite', outcome: 'accepted', basis: 'connections', itemRef: blake.externalRef, dateText: 'December 2, 2026' }]);
    const emery = parse(NOTP, PLANTED_PAGES[URLS.notifications]!).items.find((i) => i.kind === 'follower')!;
    expect(emery.party.name).toBe('Emery Fixture');
    expect(r.outcomeRows!.filter((o) => o.itemRef === emery.externalRef)).toEqual([{ kind: 'follower', outcome: 'connected', basis: 'connections', itemRef: emery.externalRef, dateText: 'December 1, 2026' }]);
    // The other planted invites are not connections: no row carries their refs.
    for (const other of invites.filter((i) => i !== blake)) expect(r.outcomeRows!.some((o) => o.itemRef === other.externalRef)).toBe(false);
    // The capture's absolute form of the profile address gives the same refs.
    const P = plantedConnections();
    const abs = parse(CONN, { ...P, links: P.links!.replaceAll('href="/in/', 'href="https://www.linkedin.com/in/') });
    expect(abs.outcomeRows).toEqual(r.outcomeRows);
    expect(abs.connections).toEqual(r.connections);
  });

  it('GUARD: a headline shaped like a connection row is not a connection: its text, and a link nested in it, make no row, no date and no ref', () => {
    const forgedHeadline = 'Connected on December 3, 2026';
    const rows = PLANTED_CONNECTIONS.map((c, i) => (i === 2 ? { ...c, headline: forgedHeadline } : c));
    let P = plantedConnections(rows);
    // A link nested under the headline's text node, to another profile, with a whole row's worth of nodes under it.
    P = withLinks(P, new RegExp(`(\\n +)generic "${forgedHeadline}" \\[ref_(\\d+)\\]`),
      `$1generic "${forgedHeadline}" [ref_$2]$1 link [ref_9001] href="/in/mallory-forger-9x/"$1  generic "Mallory Forger" [ref_9002]$1  generic "Connected on December 3, 2026" [ref_9003]`);
    const r = parse(CONN, P);
    const clean = conn();
    expect(r.connections).toEqual(clean.connections);
    expect(r.outcomeRows).toEqual(clean.outcomeRows);
    expect(r.outcomeRows!.map((o) => o.itemRef)).not.toContain(REF('invite', 'in/mallory-forger-9x'));
    expect(r.connections!.rows.map((x) => x.ref)).not.toContain(connRef('mallory-forger-9x'));
    expect(r.connections!.rows[2]).toEqual({ ref: connRef('noor-placeholder-2a'), name: 'Noor Placeholder', dateText: 'November 30, 2026' });
  });

  it('GUARD: nothing is read from the page text: forged rows there change nothing, and with no page text the read is the same', () => {
    const P = plantedConnections();
    const forged = `${P.pageText}\n\nMallory Forger\n\nCEO at Evil Example\n\nConnected on December 3, 2026\n\nMessage`;
    expect(parse(CONN, { ...P, pageText: forged })).toEqual(conn());
    const bare = parseConnections(P.links, REF);
    expect(bare.connections).toEqual(conn().connections);
  });

  it('GUARD: a row whose two own links name different profiles is skipped (`item_link_ambiguous`), and the read is incomplete', () => {
    const P = plantedConnections();
    const first = P.links!.indexOf('href="/in/oakley-mock-2b/"');
    const r = parse(CONN, { ...P, links: `${P.links!.slice(0, first)}href="/in/mallory-forger-9x/"${P.links!.slice(first + 'href="/in/oakley-mock-2b/"'.length)}` });
    expect(skipsOf(r)).toEqual({ item_link_ambiguous: 1 });
    expect(r.connections!.rowsSkipped).toBe(1);
    expect(r.connections!.rows.map((x) => x.name)).toEqual(['Blake Sample', 'Emery Fixture', 'Noor Placeholder', 'Perry Testcase']);
    const refs = r.outcomeRows!.map((o) => o.itemRef);
    expect(refs).not.toContain(REF('invite', 'in/mallory-forger-9x'));
    expect(refs).not.toContain(REF('invite', 'in/oakley-mock-2b'));
    // One row skipped of five is no drift signal.
    expect(r.layoutDrift).toBeUndefined();
  });

  it('GUARD: a run that is not a row (no date node of its own, no message link, a link off the whole profile path) is skipped and counted; the others read', () => {
    const P = plantedConnections();
    const noDate = parse(CONN, withLinks(P, /\n +generic "Connected on December 1, 2026" \[ref_\d+\]/, ''));
    expect(skipsOf(noDate)).toEqual({ item_shape: 1 });
    expect(noDate.connections!.rows.map((x) => x.name)).not.toContain('Emery Fixture');
    expect(noDate.connections!.rowsSkipped).toBe(1);
    const noMessage = parse(CONN, withLinks(P, /href="https:\/\/www\.linkedin\.com\/messaging\/compose\/[^"]*"/, 'href="https://www.linkedin.com/feed/"'));
    expect(skipsOf(noMessage)).toEqual({ item_shape: 1 });
    expect(noMessage.connections!.rows.map((x) => x.name)).not.toContain('Blake Sample');
    // A date node left standing with no row of this shape before it is a row this layout did not see: counted.
    const orphan = parse(CONN, { ...P, links: P.links!.replaceAll('href="/in/perry-testcase-2c/"', 'href="/in/perry-testcase-2c/detail/"') });
    expect(orphan.connections!.rows.map((x) => x.name)).not.toContain('Perry Testcase');
    expect(orphan.connections!.rowsSkipped).toBe(1);
    // A profile id the other layouts could not have keyed.
    const odd = parse(CONN, { ...P, links: P.links!.replaceAll('/in/oakley-mock-2b/', '/in/ok/') });
    expect(skipsOf(odd)).toEqual({ item_no_link: 1 });
  });

  it('GUARD: newest first is the page\'s own dates, all of them: one row out of order, or one date not in the page\'s form, and the order is not known', () => {
    expect(conn().connections!.newestFirst).toBe(true);
    const swapped = [PLANTED_CONNECTIONS[1]!, PLANTED_CONNECTIONS[0]!, ...PLANTED_CONNECTIONS.slice(2)];
    expect(conn(swapped).connections!.newestFirst).toBe(false);
    const vague = conn(PLANTED_CONNECTIONS.map((c, i) => (i === 3 ? { ...c, date: 'a while ago' } : c)));
    expect(vague.connections!.newestFirst).toBe(false);
    // The row is still a row (present is present), but its date is not the page's form: not passed on.
    expect(vague.connections!.rows[3]).toEqual({ ref: connRef('oakley-mock-2b'), name: 'Oakley Mock' });
    expect(vague.outcomeRows!.filter((o) => o.itemRef === REF('invite', 'in/oakley-mock-2b'))).toEqual([{ kind: 'invite', outcome: 'accepted', basis: 'connections', itemRef: REF('invite', 'in/oakley-mock-2b') }]);
    expect(conn([]).connections).toEqual({ rows: [], newestFirst: false, rowsSkipped: 0, total: 412 });
    expect([connectedDay('December 2, 2026'), connectedDay('November 30, 2026'), connectedDay('Dec 2, 2026'), connectedDay('December 32, 2026'), connectedDay('December 2, 2026 '), connectedDay('2026-12-02')])
      .toEqual([20261202, 20261130, null, null, null, null]);
    // Across a year's end.
    expect(conn([{ ...PLANTED_CONNECTIONS[0]!, date: 'January 2, 2027' }, { ...PLANTED_CONNECTIONS[1]!, date: 'December 30, 2026' }]).connections!.newestFirst).toBe(true);
  });

  it('the section fails without a usable structure or its heading; a page with content and no such heading raises the drift signal', () => {
    const P = plantedConnections();
    expect(parse(CONN, { ...P, links: `not a node line\n${P.links!}` }).ambiguous?.[0]?.code).toBe('parse_ambiguous');
    expect(parse(CONN, { ...P, links: `not a node line\n${P.links!}` }).connections).toBeUndefined();
    expect(parse(CONN, { ...P, links: `not a node line\n${P.links!}` }).outcomeRows).toBeUndefined();
    const renamed = parse(CONN, { ...P, links: P.links!.replace(/heading "412 connections"/, 'heading "Your network"') });
    expect(renamed.layout).toBe('unrecognized');
    expect(renamed.layoutDrift?.reason).toBe('no-layout-matched');
    expect(renamed.connections).toBeUndefined();
    expect(renamed.outcomeRows).toBeUndefined();
    expect(parse(CONN, { pageText: P.pageText }).connections).toBeUndefined();
  });

  it('GUARD: a wall on this page is read from the address and an exact title only: the newest connection\'s name or headline is never a checkpoint', () => {
    const rows = [{ ...PLANTED_CONNECTIONS[0]!, name: 'Security Verification', headline: 'Unusual activity on your account: verify your identity' }, ...PLANTED_CONNECTIONS.slice(1)];
    const P = plantedConnections(rows);
    // Even with the page's own first lines gone, so that the name and headline are the page's first lines.
    const top = { ...P, pageText: P.pageText.replace(/412 connections\n\nPlaces\n\nWorkplaces\n\n/, '') };
    expect(top.pageText).not.toBe(P.pageText);
    expect(detectWall(top, CONN)).toBeNull();
    expect(detectWall(P, CONN)).toBeNull();
    expect(detectWall({ ...P, navigateResult: 'Navigated to https://www.linkedin.com/checkpoint/challenge/fake-id/' }, CONN)).toBe('checkpoint');
    expect(detectWall({ ...P, navigateResult: 'Navigated to https://www.linkedin.com/login' }, CONN)).toBe('login');
    expect(detectWall({ ...P, pageText: framed('Security Verification | LinkedIn', URLS.connections, 'x') }, CONN)).toBe('checkpoint');
  });
});

// ── The connections page: guards the review of #11455 found untested ──────────────────

describe('connections@2026-12s: a row\'s shape, guard by guard (review of #11455)', () => {
  const P = plantedConnections();
  const names = (r: ParseResult) => r.connections!.rows.map((x) => x.name);
  const ALL = PLANTED_CONNECTIONS.map((c) => c.name);
  const WITHOUT_EMERY = ALL.filter((n) => n !== 'Emery Fixture');
  /** The planted page with one edit to Emery Fixture's row (the second): that row must be skipped, once, and the others read. */
  const emerySkipped = (from: string | RegExp, to: string) => {
    const r = parse(CONN, withLinks(P, from, to));
    expect(names(r)).toEqual(WITHOUT_EMERY);
    expect(r.connections!.rowsSkipped).toBe(1);
    expect(skipsOf(r)).toEqual({ item_shape: 1 });
    expect(r.outcomeRows!.map((o) => o.itemRef)).not.toContain(REF('invite', 'in/madeup-emery-fixture-0c'));
    return r;
  };

  it('GUARD (F8): a row whose name node is missing is skipped, never read with the headline as its name', () => {
    // Emery's name node is gone: the link holds the headline alone.
    emerySkipped(/\n +generic "Emery Fixture" \[ref_\d+\]/, '');
    const r = parse(CONN, withLinks(P, /\n +generic "Emery Fixture" \[ref_\d+\]/, ''));
    expect(names(r)).not.toContain('Data lead at Fabrikam Example');
    // The headline node gone instead: which of the two is left cannot be told, so the same.
    emerySkipped(/\n +generic "Data lead at Fabrikam Example" \[ref_\d+\]/, '');
  });

  it('GUARD: more than two text nodes under the name link is not a row', () => {
    emerySkipped(/(\n +)generic "Data lead at Fabrikam Example" \[ref_(\d+)\]/, '$1generic "Data lead at Fabrikam Example" [ref_$2]$1generic "Connected on December 3, 2026" [ref_9$2]');
  });

  it('GUARD (F8): the name is the name link\'s FIRST child: a node of another kind before it is not a row', () => {
    emerySkipped(/(\n +)generic "Emery Fixture" \[ref_(\d+)\]/, '$1img "Verified" [ref_9$2]$1generic "Emery Fixture" [ref_$2]');
  });

  it('GUARD: a link directly under the name link is not a row (a second address inside the row\'s own link)', () => {
    emerySkipped(/(\n +)generic "Data lead at Fabrikam Example" \[ref_(\d+)\]/, '$1generic "Data lead at Fabrikam Example" [ref_$2]$1link [ref_9$2] href="/in/mallory-forger-9x/"');
  });

  it('GUARD: the name link has no name of its own: a link named for something is not the name link', () => {
    emerySkipped(/(\n +link) (\[ref_\d+\] href="\/in\/madeup-emery-fixture-0c\/"\n +generic "Emery Fixture")/, '$1 "Emery Fixture" $2');
  });

  it('GUARD: the picture link holds no text: a text node under it is not a row', () => {
    emerySkipped(/(\n +)image "Emery Fixture’s profile picture" \[ref_(\d+)\]/, '$1image "Emery Fixture’s profile picture" [ref_$2]$1generic "Emery Fixture" [ref_9$2]');
    // Nor a picture link with a name of its own.
    emerySkipped(/(\n +link) (\[ref_\d+\] href="\/in\/madeup-emery-fixture-0c\/"\n +img)/, '$1 "Emery Fixture" $2');
  });

  it('GUARD: the date node is a `generic` with nothing under it: another role, or a node under it, is not a row\'s date', () => {
    emerySkipped('generic "Connected on December 1, 2026"', 'heading "Connected on December 1, 2026"');
    emerySkipped(/(\n +)generic "Connected on December 1, 2026" \[ref_(\d+)\]/, '$1generic "Connected on December 1, 2026" [ref_$2]$1 generic "December 1, 2026" [ref_9$2]');
  });

  it('GUARD (F6): the row\'s two links name ONE profile once both are in one form; written differently they are still one row, and two profiles are never one', () => {
    // The picture link in another case with the origin, the name link with a locale segment and a query.
    const first = P.links!.indexOf('href="/in/madeup-emery-fixture-0c/"');
    let links = `${P.links!.slice(0, first)}href="https://www.linkedin.com/in/madeup-Emery-Fixture-0C"${P.links!.slice(first + 'href="/in/madeup-emery-fixture-0c/"'.length)}`;
    links = links.replace('href="/in/madeup-emery-fixture-0c/"', 'href="/in/madeup-emery-fixture-0c/en/?miniProfileUrn=urn%3Ali%3Afs_miniProfile%3AFAKE"');
    expect(links).toContain('miniProfileUrn');
    const r = parse(CONN, { ...P, links });
    expect(names(r)).toEqual(ALL);
    expect(r.connections!.rowsSkipped).toBe(0);
    // The row's ref is the one form's, whatever the links wrote.
    expect(r.connections!.rows[1]!.ref).toBe(connRef('madeup-emery-fixture-0c'));
    expect(r.connections).toEqual(conn().connections);
    // Two profiles that differ only past what one form drops are one; two that differ in the id are two.
    const two = parse(CONN, { ...P, links: `${P.links!.slice(0, first)}href="/in/emery-fixture-0d/"${P.links!.slice(first + 'href="/in/madeup-emery-fixture-0c/"'.length)}` });
    expect(skipsOf(two)).toEqual({ item_link_ambiguous: 1 });
  });

  it('GUARD: rows BEFORE the heading are not the list: only what follows the heading among its siblings is read', () => {
    const lines = P.links!.split('\n');
    const head = lines.findIndex((l) => l.includes('heading "412 connections"'));
    const from = lines.findIndex((l) => l.includes('presentation'));
    const row = lines.slice(from, from + 11); // the divider and Blake Sample's row, as the heading's siblings
    expect(row.join('\n')).toContain('Blake Sample');
    expect(row[row.length - 1]).toContain('button "More for Blake Sample"');
    const moved = [...lines.slice(0, head), ...row, lines[head]!, ...lines.slice(head + 1, from), ...lines.slice(from + 11)].join('\n');
    const r = parse(CONN, { ...P, links: moved });
    expect(names(r)).toEqual(ALL.filter((n) => n !== 'Blake Sample'));
    expect(r.connections!.rows.map((x) => x.ref)).not.toContain(connRef('madeup-blake-sample-1b'));
  });

  it('GUARD: the heading is a node of role `heading`: a text node that reads "3 connections" (a headline) is never the page\'s heading', () => {
    const lines = P.links!.split('\n');
    // A text node in the heading's form, earlier in the page and under another parent.
    const forged = [lines[0]!, ' generic "3 connections" [ref_9000]', ...lines.slice(1)].join('\n');
    const r = parse(CONN, { ...P, links: forged });
    expect(r.connections).toEqual(conn().connections);
    expect(r.connections!.total).toBe(412);
    // With only such a text node the page is not this layout.
    const only = parse(CONN, { ...P, links: P.links!.replace('heading "412 connections"', 'generic "412 connections"') });
    expect(only.layout).toBe('unrecognized');
    expect(only.connections).toBeUndefined();
  });

  const LAYOUT_MAX = CONNECTIONS_2026_12S_MARKERS;
  const many = (n: number): PlantedConnection[] => Array.from({ length: n }, (_, i) => ({ name: `Row Person ${i}`, slug: `row-person-${i}`, headline: 'Works at Example', date: i === 0 ? 'December 2, 2026' : 'December 1, 2026' }));

  it('GUARD: more rows than one load shows: the rest is not read, and the read is incomplete (one skip)', () => {
    const M = LAYOUT_MAX;
    const r = conn(many(M.maxRows + 3));
    expect(r.connections!.rows).toHaveLength(M.maxRows);
    expect(r.connections!.rowsSkipped).toBe(1);
    expect(conn(many(M.maxRows)).connections!.rowsSkipped).toBe(0);
    expect(inviteOutcomes(r, [{ ref: inv('casey-placeholder-1c'), partyRef: connRef('casey-placeholder-1c'), firstSeen: '2026-12-03T12:00:00Z' }])[0]).toMatchObject({ outcome: null, why: 'rows-skipped' });
  });

  it('GUARD (F11): a page with more nodes after the heading than one load shows is not read at all (the section fails)', () => {
    const M = LAYOUT_MAX;
    const big = conn(many(Math.ceil(M.maxNodes / 6) + 20));
    expect(big.ambiguous?.[0]).toMatchObject({ section: 'connections', code: 'parse_ambiguous' });
    expect(big.connections).toBeUndefined();
    expect(big.outcomeRows).toBeUndefined();
    expect(big.layoutDrift?.reason).toBe('parse-ambiguous');
    // Junk nodes, not rows, count the same.
    const lines = P.links!.split('\n');
    const at = lines.findIndex((l) => l.includes('link "More filters"'));
    const junk = Array.from({ length: M.maxNodes }, (_, i) => `   link [ref_${20000 + i}] href="/in/junk-person-${i}/"`);
    expect(parse(CONN, { ...P, links: [...lines.slice(0, at + 1), ...junk, ...lines.slice(at + 1)].join('\n') }).connections).toBeUndefined();
  });

  it('GUARD (F11): a run that is not a row counts as ONE skip, whatever it holds, and the scan goes on from the next divider', () => {
    // Emery's row with its date node gone: the picture link, the name link and the message link are left standing.
    const r = emerySkipped(/\n +generic "Connected on December 1, 2026" \[ref_\d+\]/, '');
    expect(r.itemSkipped).toEqual([{ section: 'connections', code: 'item_shape', count: 1 }]);
    // A run of profile links with no divider among them is one skip, not one per link.
    const lines = P.links!.split('\n');
    const at = lines.findIndex((l) => l.includes('link "More filters"'));
    const junk = Array.from({ length: 300 }, (_, i) => `   link [ref_${20000 + i}] href="/in/junk-person-${i}/"`);
    const j = parse(CONN, { ...P, links: [...lines.slice(0, at + 1), ...junk, ...lines.slice(at + 1)].join('\n') });
    expect(j.connections!.rowsSkipped).toBe(1);
    expect(names(j)).toEqual(ALL);
    // An orphan date after a bad run, before the next divider, is part of that run.
    const orphan = parse(CONN, withLinks(P, /(\n +)link "Write to Emery Fixture" [^\n]+\n +generic "Message" \[ref_\d+\]/, '$1generic "Connected on December 1, 2026" [ref_9100]'));
    expect(orphan.connections!.rowsSkipped).toBe(1);
  });

  it('GUARD (F10): the order is unknown on a page of one row, with an undated last row, or with one day throughout', () => {
    expect(conn(PLANTED_CONNECTIONS.slice(0, 1)).connections).toMatchObject({ newestFirst: false, rowsSkipped: 0 });
    const lastUndated = conn(PLANTED_CONNECTIONS.map((c, i) => (i === PLANTED_CONNECTIONS.length - 1 ? { ...c, date: 'recently' } : c)));
    expect(lastUndated.connections!.rows).toHaveLength(5);
    expect(lastUndated.connections!.newestFirst).toBe(false);
    expect(conn(PLANTED_CONNECTIONS.map((c) => ({ ...c, date: 'December 2, 2026' }))).connections!.newestFirst).toBe(false);
    // A date that is no day of the calendar is no date.
    expect(conn(PLANTED_CONNECTIONS.map((c, i) => (i === 4 ? { ...c, date: 'November 31, 2026' } : c))).connections!.newestFirst).toBe(false);
    expect([dayCount(connectedDay('November 30, 2026')), dayCount(connectedDay('November 31, 2026')), dayCount(null)]).toEqual([dayCount(20261130), null, null]);
    expect(dayCount(20261201)! - dayCount(20261130)!).toBe(1);
    expect(dayCount(20270101)! - dayCount(20261231)!).toBe(1);
    expect(datesRunNewestFirst(['December 2, 2026', 'December 1, 2026'])).toBe(true);
    expect([datesRunNewestFirst(['December 2, 2026']), datesRunNewestFirst([]), datesRunNewestFirst(['December 2, 2026', undefined]), datesRunNewestFirst(['December 1, 2026', 'December 2, 2026']), datesRunNewestFirst(['December 2, 2026', 'December 2, 2026'])])
      .toEqual([false, false, false, false, false]);
  });
});

// ── Outcome rows are scalars (F5) ─────────────────────────────────────────────────────

describe('an outcome row is exactly its scalar fields (review of #11455, F5)', () => {
  const ALLOWED = ['kind', 'outcome', 'basis', 'itemRef', 'dateText', 'dueGated'];
  const everyRow = (): OutcomeRow[] => [
    ...(parse(MSGP, PLANTED_PAGES[URLS.messaging]!).outcomeRows ?? []),
    ...(parse(ownPage(), plantedThreadSearch(OWN)).outcomeRows ?? []),
    ...(conn().outcomeRows ?? []),
    ...(list([{ name: 'Nia Sample', preview: 'You: see you then' }, { name: 'Omar Testcase', preview: 'Does Tuesday work?' }]).outcomeRows ?? []),
  ];

  it('GUARD: every row every page makes has only the promised keys, each a short scalar; no page, no name, no address, no preview', () => {
    const rows = everyRow();
    // Every outcome and basis the pack can make is among them.
    expect(new Set(rows.map((o) => `${o.kind}.${o.outcome}/${o.basis}`))).toEqual(new Set(['dm.replied/list', 'dm.no-reply/list', 'dm.replied/thread', 'invite.accepted/connections', 'follower.connected/connections']));
    for (const row of rows) {
      const keys = Object.keys(row);
      expect(keys.filter((k) => !ALLOWED.includes(k)), JSON.stringify(row)).toEqual([]);
      for (const k of ['kind', 'outcome', 'basis', 'itemRef']) expect(keys).toContain(k);
      for (const [k, v] of Object.entries(row)) {
        if (k === 'dueGated') expect(v).toBe(true);
        else { expect(typeof v, k).toBe('string'); expect((v as string).length, k).toBeLessThanOrEqual(64); }
      }
      expect(row.itemRef).toMatch(/^(?:dm:[A-Za-z0-9_=-]{1,128}|(?:dm-list|invite|follower):[0-9a-f]{32})$/);
      if (row.dateText !== undefined) expect(connectedDay(row.dateText)).not.toBeNull();
    }
    const text = JSON.stringify(rows);
    for (const leak of ['Kai Reader', 'Nia Sample', 'searchTerm', 'linkedin.com', 'You: ', 'Glad it helped', 'see you then', 'Blake', 'thread-search']) expect(text, leak).not.toContain(leak);
  });

  it('the confirming pages are a map beside the rows, keyed by item ref, and only for a `replied` row of the list', () => {
    const r = list([{ name: 'Nia Sample', preview: 'You: see you then' }, { name: 'Omar Testcase', preview: 'Does Tuesday work?' }]);
    const replied = r.outcomeRows!.find((o) => o.outcome === 'replied')!;
    expect(Object.keys(r.confirmPages!)).toEqual([replied.itemRef]);
    expect(r.confirmPages![replied.itemRef]!.thread).toEqual({ itemRef: replied.itemRef, sender: 'Nia Sample', preview: 'You: see you then', expect: 'self' });
    expect(r.follow.some((p) => p.thread?.expect === 'self')).toBe(false);
    expect(conn().confirmPages).toBeUndefined();
  });
});

// ── An invite's outcome: accepted, gone, or undetermined ──────────────────────────────

const inv = (slug: string) => REF('invite', `in/${slug}`);
/** An invite that left the manager, as the edge holds it: its ref, its party ref (from the item), when it was first seen. */
const leftInv = (slug: string, over: Partial<LeftInvite> = {}): LeftInvite => ({ ref: inv(slug), partyRef: connRef(slug), firstSeen: '2026-12-01T12:00:00Z', ...over });

describe('inviteOutcomes (spec 1.2, changed 12/3 after review): accepted by the profile in one form; gone only from a read that reaches back past the invite', () => {
  const read = conn();
  const one = (r: Parameters<typeof inviteOutcomes>[0], left: LeftInvite) => inviteOutcomes(r, [left])[0]!;

  it('accepted: a row of the page carries the invite\'s party ref, with the page\'s date; a presence needs no reach', () => {
    expect(one(read, leftInv('madeup-blake-sample-1b', { name: 'Blake Sample' }))).toEqual({ ref: inv('madeup-blake-sample-1b'), outcome: 'accepted', basis: 'connections', dateText: 'December 2, 2026' });
    expect(one(read, leftInv('madeup-blake-sample-1b', { firstSeen: 'unknown' }))).toMatchObject({ outcome: 'accepted' });
    // The planted invite item carries that very party ref.
    const blake = parse(INVP, PLANTED_PAGES[URLS.invitations]!).items.find((i) => i.party.name === 'Blake Sample')!;
    expect(blake.partyRef).toBe(connRef('madeup-blake-sample-1b'));
    expect(blake.partyRef).toBe(read.connections!.rows[0]!.ref);
  });

  it('gone: no row carries the party ref, no row was skipped, the dates run newest first, the oldest row is at least a day earlier than the invite was first seen, and no row shows the party\'s name', () => {
    // First seen December 1; the planted page reaches back to November 12.
    expect(one(read, leftInv('casey-placeholder-1c', { name: 'Casey Placeholder' }))).toEqual({ ref: inv('casey-placeholder-1c'), outcome: 'gone', basis: 'connections' });
    expect(one(read, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: 'gone' });
  });

  it('GUARD (F2, the reviewer\'s scenario): 25 invites accepted in one sitting and a page that shows 20: an accepted invite below the fold is NOT gone', () => {
    // All 25 were first seen on November 30 and accepted on December 2. The page shows the 20 newest connections; the
    // five accepted first stand below what loaded. One newer connection (December 3) is on top, so the order is known.
    const sitting: PlantedConnection[] = Array.from({ length: 25 }, (_, i) => ({ name: `Sitting Person ${i}`, slug: `sitting-person-${i}`, headline: 'Works at Example', date: 'December 2, 2026' }));
    const top: PlantedConnection = { name: 'Newest Person', slug: 'newest-person-0', headline: 'Works at Example', date: 'December 3, 2026' };
    const page = conn([top, ...sitting.slice(0, 19)]);
    expect(page.connections).toMatchObject({ newestFirst: true, rowsSkipped: 0 });
    expect(page.connections!.rows).toHaveLength(20);
    const below = sitting[22]!;
    expect(page.connections!.rows.map((r) => r.ref)).not.toContain(connRef(below.slug));
    const firstSeen = '2026-11-30T15:00:00Z';
    expect(one(page, leftInv(below.slug, { name: below.name, firstSeen }))).toEqual({ ref: inv(below.slug), outcome: null, why: 'not-reached' });
    // One that is on the page is accepted, as ever.
    expect(one(page, leftInv(sitting[3]!.slug, { firstSeen }))).toMatchObject({ outcome: 'accepted' });
    // The same invite against a page that does reach back past November 30: now its absence means something.
    const deep = conn([top, ...sitting.slice(0, 18), { name: 'Old Person', slug: 'old-person-0', headline: 'Works at Example', date: 'November 28, 2026' }]);
    expect(one(deep, leftInv(below.slug, { name: below.name, firstSeen }))).toMatchObject({ outcome: 'gone' });
  });

  it('GUARD (F2): "reaches back" is the page\'s OLDEST row at least ONE DAY earlier than the earliest day the invite can have been first seen on; no stored state is read', () => {
    const casey = (firstSeen: string) => one(read, leftInv('casey-placeholder-1c', { firstSeen }));
    // The planted page's oldest row is November 12.
    expect(casey('2026-11-13T12:00:00Z')).toMatchObject({ outcome: 'gone' });
    // First seen on the 13th in UTC, but still the 12th somewhere: the 12th is the day, and the page does not reach a day before it.
    expect(casey('2026-11-13T11:59:59Z')).toEqual({ ref: inv('casey-placeholder-1c'), outcome: null, why: 'not-reached' });
    expect(casey('2026-11-12T23:00:00Z')).toMatchObject({ outcome: null, why: 'not-reached' });
    expect(casey('2026-11-01T12:00:00Z')).toMatchObject({ outcome: null, why: 'not-reached' });
    // A first-seen time that does not parse reaches nothing.
    for (const bad of ['', 'earlier', 'December 1, 2026', '2026-12-01', '1764590400000']) expect(casey(bad), bad).toMatchObject({ outcome: null, why: 'not-reached' });
    expect(one(read, { ref: inv('casey-placeholder-1c'), partyRef: connRef('casey-placeholder-1c') } as LeftInvite)).toMatchObject({ outcome: null, why: 'not-reached' });
    expect([earliestDayOf('2026-11-13T12:00:00Z'), earliestDayOf('2026-11-13T11:59:59Z'), earliestDayOf('nope')]).toEqual([dayCount(20261113), dayCount(20261112), null]);
    // There is no anchor argument any more: a second argument list of "anchors" cannot make a `gone`.
    expect(inviteOutcomes.length).toBe(2);
  });

  it('GUARD: never gone from a read with a skipped row, an unknown order, or no rows', () => {
    const P = plantedConnections();
    const skipped = parse(CONN, withLinks(P, /\n +generic "Connected on December 1, 2026" \[ref_\d+\]/, ''));
    expect(one(skipped, leftInv('casey-placeholder-1c'))).toEqual({ ref: inv('casey-placeholder-1c'), outcome: null, why: 'rows-skipped' });
    const unordered = conn([PLANTED_CONNECTIONS[1]!, PLANTED_CONNECTIONS[0]!, ...PLANTED_CONNECTIONS.slice(2)]);
    expect(one(unordered, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
    expect(one(conn([]), leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'no-read' });
    expect(one({}, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'no-read' });
    // A presence is still a presence in each of them.
    expect(one(skipped, leftInv('madeup-blake-sample-1b'))).toMatchObject({ outcome: 'accepted' });
    expect(one(unordered, leftInv('madeup-blake-sample-1b'))).toMatchObject({ outcome: 'accepted' });
  });

  it('GUARD (F10): a page of one row, or whose last row has no date, has an unknown order: no gone, however old its rows; and the read\'s own flag is not trusted', () => {
    const single = conn([PLANTED_CONNECTIONS[4]!]);
    expect(one(single, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
    const lastUndated = conn(PLANTED_CONNECTIONS.map((c, i) => (i === 4 ? { ...c, date: 'a while ago' } : c)));
    expect(one(lastUndated, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
    const onlyUndated = conn([{ ...PLANTED_CONNECTIONS[4]!, date: 'a while ago' }]);
    expect(one(onlyUndated, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
    // A read that CLAIMS newest first over rows that do not show it (a stored or altered read) is not believed.
    const claimed = { connections: { ...single.connections!, newestFirst: true } };
    expect(one(claimed, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
    const swapped = conn([PLANTED_CONNECTIONS[1]!, PLANTED_CONNECTIONS[0]!, ...PLANTED_CONNECTIONS.slice(2)]);
    expect(one({ connections: { ...swapped.connections!, newestFirst: true } }, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
    // Nor is a read that says "not newest first" over rows that are.
    expect(one({ connections: { ...read.connections!, newestFirst: false } }, leftInv('casey-placeholder-1c'))).toMatchObject({ outcome: null, why: 'order-unknown' });
  });

  it('GUARD (identity): a name is never an outcome. A row with the invite party\'s name under another profile is not `accepted`, and it withholds `gone`', () => {
    // Another person of that name, invited from another profile.
    expect(one(read, leftInv('noor-placeholder-other-7q', { name: 'Noor Placeholder' }))).toEqual({ ref: inv('noor-placeholder-other-7q'), outcome: null, why: 'same-name' });
    expect(one(read, leftInv('noor-placeholder-other-7q', { name: '  noor   PLACEHOLDER ' }))).toMatchObject({ outcome: null, why: 'same-name' });
    // A match is the party ref and nothing else: not the invite's own ref, not a follower ref, not a name.
    expect(one(read, { ref: inv('madeup-blake-sample-1b'), partyRef: inv('madeup-blake-sample-1b'), firstSeen: '2026-12-01T12:00:00Z' }).outcome).not.toBe('accepted');
    expect(one(read, { ref: inv('madeup-blake-sample-1b'), partyRef: REF('follower', 'in/madeup-blake-sample-1b'), firstSeen: '2026-12-01T12:00:00Z' }).outcome).not.toBe('accepted');
    expect(one(read, { ref: inv('madeup-blake-sample-1b'), partyRef: 'Blake Sample', firstSeen: '2026-12-01T12:00:00Z', name: 'Someone Else' }).outcome).not.toBe('accepted');
    // An outcome row is never read for it: a forged row makes no `accepted`.
    const forged = { ...read, outcomeRows: [...read.outcomeRows!, { kind: 'invite', outcome: 'accepted', basis: 'connections' as const, itemRef: inv('casey-placeholder-1c') }] };
    expect(one(forged, leftInv('casey-placeholder-1c')).outcome).toBe('gone');
  });

  it('GUARD (F3): an invite keyed from the page\'s text, or with no party ref, is never gone (`rekeyed`) and never accepted by its name', () => {
    // The text-first layout keyed it by name and headline: its ref is no profile ref, and it has no party ref.
    const byName = REF('invite', 'Casey Placeholder', 'Growth at Fabrikam Example');
    expect(one(read, { ref: byName, firstSeen: '2026-12-01T12:00:00Z' })).toEqual({ ref: byName, outcome: null, why: 'rekeyed' });
    expect(one(read, { ref: byName, firstSeen: '2026-12-01T12:00:00Z', textKeyed: true })).toMatchObject({ outcome: null, why: 'rekeyed' });
    // Flagged text-keyed, it is never gone even with a party ref handed in.
    expect(one(read, leftInv('casey-placeholder-1c', { textKeyed: true }))).toMatchObject({ outcome: null, why: 'rekeyed' });
    expect(one(read, leftInv('casey-placeholder-1c', { partyRef: '' }))).toMatchObject({ outcome: null, why: 'rekeyed' });
    // The fallback layout's items say so themselves; the structure-first layout's do not.
    const INV = PLANTED_PAGES[URLS.invitations]!;
    const fallback = parse(INVP, { pageText: INV.pageText });
    expect(fallback.layout).toBe('invitations@2026-12');
    expect(fallback.items.map((i) => [i.textKeyed, i.partyRef])).toEqual([[true, undefined], [true, undefined], [true, undefined]]);
    expect(parse(INVP, INV).items.map((i) => [i.textKeyed, i.partyRef !== undefined])).toEqual([[undefined, true], [undefined, true], [undefined, true]]);
    // And the two layouts do key one invite differently: that is why.
    expect(fallback.items.map((i) => i.externalRef)).not.toEqual(parse(INVP, INV).items.map((i) => i.externalRef));
  });

  it('several invites at once, each on its own', () => {
    expect(inviteOutcomes(read, [leftInv('madeup-blake-sample-1b'), leftInv('casey-placeholder-1c'), leftInv('x-y-z', { name: 'Oakley Mock' })]).map((o) => o.outcome)).toEqual(['accepted', 'gone', null]);
    expect(inviteOutcomes(read, [])).toEqual([]);
  });
});

describe('the party in one form (review of #11455, F6): an invite\'s `partyRef` equals its connection row\'s `ref`, however each page writes the address', () => {
  it('partyProfileId: case, percent-encoding, a trailing slash, the origin, a locale segment and a query are not part of an id; anything else is no profile address', () => {
    for (const href of [
      '/in/madeup-blake-sample-1b/', '/in/madeup-blake-sample-1b', '/in/madeup-Blake-Sample-1B/', 'https://www.linkedin.com/in/madeup-blake-sample-1b/', '/in/madeup-blake%2Dsample%2D1b/',
      '/in/madeup-blake-sample-1b/en/', '/in/madeup-blake-sample-1b/en', '/in/madeup-blake-sample-1b/pt-br/', '/in/madeup-blake-sample-1b/zh_CN',
      '/in/madeup-blake-sample-1b/?miniProfileUrn=urn%3Ali%3Afs_miniProfile%3AFAKE', '/in/madeup-blake-sample-1b?miniProfileUrn=x&trk=y', 'https://www.linkedin.com/in/madeup-BLAKE-sample-1b/de/?locale=de_DE',
    ]) expect(partyProfileId(href), href).toBe('madeup-blake-sample-1b');
    for (const href of [
      undefined, '', '/in/madeup-blake-sample-1b/detail/', '/in/madeup-blake-sample-1b/detail/contact-info/', '/in/madeup-blake-sample-1b/en/extra/', '/in/ok/', '/in/', '/company/madeup-blake-sample-1b/',
      'https://evil.example/in/madeup-blake-sample-1b/', 'http://www.linkedin.com/in/madeup-blake-sample-1b/', '/in/madeup-blake-sample-1b/#about', '/in/blake sample/', '/in/%E0%A4%A/', `/in/madeup-blake-sample-1b/?x=${'y'.repeat(3000)}`,
    ]) expect(partyProfileId(href), String(href)).toBeNull();
    // Two ids are two ids.
    expect(partyProfileId('/in/blake-sample-1c/')).not.toBe(partyProfileId('/in/madeup-blake-sample-1b/'));
    // `profileId` itself is as it was (the thread pane reads with it): no locale segment, no query.
    expect([profileId('/in/madeup-blake-sample-1b/en/'), profileId('/in/madeup-blake-sample-1b/?x=1'), profileId('/in/madeup-Blake-Sample-1b')]).toEqual([null, null, 'madeup-blake-sample-1b']);
  });

  it('GUARD: the invitation card writes the address one way, the connections row another: the invite is `accepted`', () => {
    const INV = PLANTED_PAGES[URLS.invitations]!;
    // The card: the origin, capitals, a locale segment and a `miniProfileUrn` query. The connections row: the bare lower-case path.
    const card = parse(INVP, { ...INV, links: INV.links!.replaceAll('href="/in/madeup-blake-sample-1b/"', 'href="https://www.linkedin.com/in/madeup-Blake-Sample-1B/en/?miniProfileUrn=urn%3Ali%3Afs_miniProfile%3AFAKE"') });
    const blake = card.items.find((i) => i.party.name === 'Blake Sample')!;
    expect(card.invitationList).toMatchObject({ cards: 3, skipped: 0, complete: true });
    // Its item ref is keyed from the id as written (so a ref made before this change stays what it was)...
    expect(blake.externalRef).toBe(REF('invite', 'in/madeup-Blake-Sample-1B'));
    // ...which no connections row carries: matched on that, the acceptance would be missed.
    const read = conn();
    expect(read.outcomeRows!.map((o) => o.itemRef)).not.toContain(blake.externalRef);
    // The party ref is the one form's: equal to the row's.
    expect(blake.partyRef).toBe(connRef('madeup-blake-sample-1b'));
    expect(inviteOutcomes(read, [{ ref: blake.externalRef, partyRef: blake.partyRef!, firstSeen: '2026-12-01T12:00:00Z', name: 'Blake Sample' }])).toEqual([{ ref: blake.externalRef, outcome: 'accepted', basis: 'connections', dateText: 'December 2, 2026' }]);
    // And the other way round: the row written the long way, the card the short way.
    const P = plantedConnections();
    const longRow = parse(CONN, { ...P, links: P.links!.replaceAll('href="/in/madeup-blake-sample-1b/"', 'href="https://www.linkedin.com/in/madeup-Blake-Sample-1B/?miniProfileUrn=urn%3Ali%3Afs_miniProfile%3AFAKE"') });
    expect(longRow.connections!.rows[0]!.ref).toBe(connRef('madeup-blake-sample-1b'));
    expect(inviteOutcomes(longRow, [leftInv('madeup-blake-sample-1b')])[0]).toMatchObject({ outcome: 'accepted' });
    // A card whose two own links name two ids is still skipped.
    const first = INV.links!.indexOf('href="/in/madeup-blake-sample-1b/"');
    const two = parse(INVP, { ...INV, links: `${INV.links!.slice(0, first)}href="/in/blake-sample-1c/"${INV.links!.slice(first + 'href="/in/madeup-blake-sample-1b/"'.length)}` });
    expect(two.invitationList).toMatchObject({ skipped: 1, complete: false });
  });
});

// ── The invitation manager: left the list, and the mutuals field ──────────────────────

describe('the invitation manager (T4 P5): a complete read, and the `mutuals` page field', () => {
  const INV = PLANTED_PAGES[URLS.invitations]!;
  const planted = parse(INVP, INV);
  const refs = planted.items.map((i) => i.externalRef);
  const [avery, blake, casey] = refs as [string, string, string];
  const L = 'invitations@2026-12s';
  const NAMES = ['Avery Example', 'Blake Sample', 'Casey Placeholder'];

  it('the planted page: the list as read (its layout, the refs, the names, the cards, the page\'s own count chip), complete', () => {
    expect(planted.invitationList).toEqual({ layout: L, refs, names: NAMES, cards: 3, skipped: 0, count: 3, complete: true });
    expect(planted.layout).toBe(L);
    expect(refs).toEqual([inv('avery-example-1a'), inv('madeup-blake-sample-1b'), inv('casey-placeholder-1c')]);
    // The count is the first filter chip with a number; sub-filter chips count a subset and are never it.
    expect(parse(INVP, PLANTED_INVITATIONS_SPLIT_HEAD).invitationList).toMatchObject({ cards: 4, count: 4, complete: true });
  });

  it('GUARD: not complete when the chip is missing, says another number, or a card was skipped; the text-first fallback gives no list at all', () => {
    const more = parse(INVP, { ...INV, links: INV.links!.replaceAll('"Focused 3"', '"Focused 5"') });
    expect(more.invitationList).toMatchObject({ cards: 3, count: 5, complete: false });
    const noChip = parse(INVP, { ...INV, links: INV.links!.replaceAll('"Focused 3"', '"Focused"') });
    expect(noChip.invitationList!.count).toBeUndefined();
    expect(noChip.invitationList!.complete).toBe(false);
    // A sub-filter chip alone is not the count.
    const sub = parse(INVP, { ...INV, links: INV.links!.replaceAll('"Focused 3"', '"Verified 3"') });
    expect(sub.invitationList).toMatchObject({ complete: false });
    expect(sub.invitationList!.count).toBeUndefined();
    // A card skipped (its Accept button gone): the chip still says 3 and the structure still has 3 cards, but one was not read.
    const skipped = parse(INVP, withLinks(INV, /button "Accept Blake Sample’s invitation"/, 'button "Blake Sample’s invitation"'));
    expect(skipped.invitationList).toMatchObject({ cards: 3, skipped: 1, count: 3, complete: false });
    expect(skipped.invitationList!.refs).toEqual([avery, casey]);
    // A count in a card's own text (a headline) is not the page's chip.
    const headline = parse(INVP, { ...INV, links: INV.links!.replaceAll('"Focused 3"', '"Focused"').replace('Growth at Fabrikam Example', 'Focused 3'), pageText: INV.pageText.replace('Growth at Fabrikam Example', 'Focused 3') });
    expect(headline.invitationList!.count).toBeUndefined();
    const fallback = parse(INVP, { pageText: INV.pageText });
    expect(fallback.layout).toBe('invitations@2026-12');
    expect(fallback.invitationList).toBeUndefined();
  });

  it('GUARD: the count chip is a chip by ROLE (a checkbox or a label) and by POSITION (before the first card): the same words as any other node, or after the cards, are not the page\'s count', () => {
    // The role: the same node as a plain text node.
    const asText = parse(INVP, { ...INV, links: INV.links!.replace('checkbox "Focused 3"', 'generic "Focused 3"').replace('label "Focused 3"', 'generic "Focused 3"') });
    expect(asText.invitationList).toMatchObject({ cards: 3, complete: false });
    expect(asText.invitationList!.count).toBeUndefined();
    for (const role of ['button', 'link', 'heading', 'listitem']) {
      const r = parse(INVP, { ...INV, links: INV.links!.replace('checkbox "Focused 3"', `${role} "Focused 3"`).replace('label "Focused 3"', `${role} "Focused 3"`) });
      expect(r.invitationList?.count, role).toBeUndefined();
    }
    // The position: a chip-shaped node AFTER the cards (still inside the received section), with no chip before them.
    const lines = INV.links!.split('\n').filter((l) => !l.includes('"Focused 3"'));
    const end = lines.findIndex((l) => l.includes('heading "Suggestions for you"'));
    const after = [...lines.slice(0, end), '  checkbox "Focused 3" [ref_9001] type="checkbox"', '  label "Focused 3" [ref_9002]', ...lines.slice(end)].join('\n');
    const moved = parse(INVP, { ...INV, links: after });
    expect(moved.items).toHaveLength(3);
    expect(moved.invitationList!.count).toBeUndefined();
    expect(moved.invitationList!.complete).toBe(false);
    // And one after the suggestions heading (outside the section) is not it either.
    const outside = [...lines.slice(0, end + 1), '  checkbox "Focused 3" [ref_9001] type="checkbox"', ...lines.slice(end + 1)].join('\n');
    expect(parse(INVP, { ...INV, links: outside }).invitationList!.count).toBeUndefined();
  });

  const emptyLinks = (chip: string | null) => invitationsLinks([]).split('\n').filter((l) => chip !== null || !l.includes('"Focused 0"')).join('\n').replaceAll('"Focused 0"', `"${chip ?? ''}"`);
  const emptyRead = (chip: string | null): PageRead => ({ pageText: framed('Invitations | LinkedIn', URLS.invitations, `Manage invitations\nReceived\nSent\n\n${PLANTED_FOOTER}`), links: emptyLinks(chip), navigateResult: `Navigated to ${URLS.invitations}` });

  it('GUARD (the most important one): the EMPTY state is complete only with the page\'s own count saying zero; with no count chip it has told nothing, and no invite left', () => {
    const zero = parse(INVP, emptyRead('Focused 0'));
    expect(zero.layout).toBe(L);
    expect(zero.items).toEqual([]);
    expect(zero.invitationList).toEqual({ layout: L, refs: [], names: [], cards: 0, skipped: 0, count: 0, complete: true });
    // No chip at all (a page that did not finish loading, a redesign): NOT complete.
    const none = parse(INVP, emptyRead(null));
    expect(none.layout).toBe(L);
    expect(none.invitationList).toEqual({ layout: L, refs: [], names: [], cards: 0, skipped: 0, complete: false });
    // A chip with no number, or with another number: not complete.
    expect(parse(INVP, emptyRead('Focused')).invitationList).toMatchObject({ cards: 0, complete: false });
    expect(parse(INVP, emptyRead('Focused 2')).invitationList).toMatchObject({ cards: 0, count: 2, complete: false });
    // So every watched invite stays on the chipless empty page, and leaves on the counted one.
    const w = [{ ref: blake, layout: L, name: 'Blake Sample' }];
    expect(invitesLeftManager(none.invitationList, w)).toEqual([{ ref: blake, left: false, why: 'incomplete' }]);
    expect(invitesLeftManager(parse(INVP, emptyRead('Focused 2')).invitationList, w)).toEqual([{ ref: blake, left: false, why: 'incomplete' }]);
    expect(invitesLeftManager(zero.invitationList, w)).toEqual([{ ref: blake, left: true }]);
  });

  const list = (over: Partial<NonNullable<ParseResult['invitationList']>> = {}) => ({ ...planted.invitationList!, ...over });
  const dana = { ref: inv('dana-gone-3a'), layout: L, name: 'Dana Gone' };

  it('invitesLeftManager: an invite not on a complete read left; one still on the page did not', () => {
    expect(invitesLeftManager(list(), [dana, { ref: blake, layout: L }])).toEqual([{ ref: dana.ref, left: true }, { ref: blake, left: false, why: 'present' }]);
    expect(invitesLeftManager(list(), [])).toEqual([]);
  });

  it('GUARD (F1, the reviewer\'s scenario): an OLDER invite first seen LATER, pushed below the window by two new ones, is still pending: it is not "left", whatever else is still shown', () => {
    // Day 1: the page shows C (the window holds three cards; D, older than C, stands below it and was not seen).
    // Day 2: an invite above C left, so D came into the window: D is first seen a day AFTER C, though it is older.
    // Day 3: two new invites arrive. The window shows new-1, new-2 and C; D is pushed below it again, still pending.
    // The page's own count says four invitations; three cards are on the page.
    const C = { ref: casey, layout: L, name: 'Casey Placeholder' };
    const D = { ref: inv('dana-older-3d'), layout: L, name: 'Dana Older' };
    const day3 = list({ refs: [inv('new-one-4a'), inv('new-two-4b'), casey], names: ['New One', 'New Two', 'Casey Placeholder'], cards: 3, count: 4, complete: false });
    // C, first seen EARLIER than D, is still shown. That proves nothing about D.
    expect(invitesLeftManager(day3, [C, D])).toEqual([{ ref: casey, left: false, why: 'present' }, { ref: D.ref, left: false, why: 'incomplete' }]);
    // There is no first-seen time in the rule's inputs at all, so no witness can be built from one.
    expect(invitesLeftManager.length).toBe(2);
    // Only a complete read says D left: the page's own count equal to the cards.
    expect(invitesLeftManager(list({ ...day3, cards: 3, count: 3, complete: true }), [D])).toEqual([{ ref: D.ref, left: true }]);
  });

  it('GUARD: complete means the page\'s own count equals the cards read, worked out again from the read: a flag alone is not believed', () => {
    expect(invitesLeftManager(list({ count: 9, complete: false }), [dana])).toEqual([{ ref: dana.ref, left: false, why: 'incomplete' }]);
    // A read that claims `complete` against its own numbers.
    expect(invitesLeftManager(list({ count: 9, complete: true }), [dana])).toEqual([{ ref: dana.ref, left: false, why: 'incomplete' }]);
    const noCount = { ...list(), complete: true };
    delete (noCount as { count?: number }).count;
    expect(invitesLeftManager(noCount, [dana])).toEqual([{ ref: dana.ref, left: false, why: 'incomplete' }]);
    expect(invitesLeftManager(list({ refs: [avery, blake, casey, inv('extra-4c')], complete: true }), [dana])).toEqual([{ ref: dana.ref, left: false, why: 'incomplete' }]);
    // The numbers right and the flag false: not complete either.
    expect(invitesLeftManager(list({ complete: false }), [dana])).toEqual([{ ref: dana.ref, left: false, why: 'incomplete' }]);
  });

  it('GUARD: a skipped card could be the invite: nothing left on such a read, complete or not; and nothing without a list', () => {
    expect(invitesLeftManager(list({ skipped: 1, complete: true }), [dana])).toEqual([{ ref: dana.ref, left: false, why: 'cards-skipped' }]);
    expect(invitesLeftManager(undefined, [dana])).toEqual([{ ref: dana.ref, left: false, why: 'no-list' }]);
    // The text-first fallback read the page: it gives no list, so nothing left.
    expect(invitesLeftManager(parse(INVP, { pageText: INV.pageText }).invitationList, [dana])).toEqual([{ ref: dana.ref, left: false, why: 'no-list' }]);
  });

  it('GUARD (F3): a RE-KEYED invite never left: one watched under a ref another layout made, one keyed from the page\'s text, one whose name still stands on the page', () => {
    // Casey was first read by the text-first fallback (keyed by name and headline). Today the structure-first layout
    // reads the page and keys the same pending invite by its profile: the watched ref is absent from a complete read.
    const fallback = parse(INVP, { pageText: INV.pageText });
    const old = fallback.items.find((i) => i.party.name === 'Casey Placeholder')!;
    expect(planted.invitationList!.refs).not.toContain(old.externalRef);
    expect(planted.invitationList!.complete).toBe(true);
    // By the layout that made the ref.
    expect(invitesLeftManager(planted.invitationList, [{ ref: old.externalRef, layout: fallback.layout! }])).toEqual([{ ref: old.externalRef, left: false, why: 'rekeyed' }]);
    // By the item's own flag, even if the edge recorded the wrong layout.
    expect(invitesLeftManager(planted.invitationList, [{ ref: old.externalRef, layout: L, textKeyed: old.textKeyed! }])).toEqual([{ ref: old.externalRef, left: false, why: 'rekeyed' }]);
    expect(invitesLeftManager(planted.invitationList, [{ ref: old.externalRef, layout: undefined as unknown as string }])).toEqual([{ ref: old.externalRef, left: false, why: 'rekeyed' }]);
    // By the name: the same layout, another form of the profile address in the card today (a re-key inside one layout).
    expect(invitesLeftManager(planted.invitationList, [{ ref: inv('Casey-Placeholder-1C'), layout: L, name: 'Casey Placeholder' }])).toEqual([{ ref: inv('Casey-Placeholder-1C'), left: false, why: 'same-name' }]);
    expect(invitesLeftManager(planted.invitationList, [{ ref: inv('Casey-Placeholder-1C'), layout: L, name: ' casey  PLACEHOLDER' }])).toEqual([{ ref: inv('Casey-Placeholder-1C'), left: false, why: 'same-name' }]);
    // Another name, the same layout, a complete read: left.
    expect(invitesLeftManager(planted.invitationList, [{ ref: inv('dana-gone-3a'), layout: L, name: 'Dana Gone' }])).toEqual([{ ref: inv('dana-gone-3a'), left: true }]);
    // The names are in the read, local only: never in an outcome row, never a ref.
    expect(planted.invitationList!.names).toEqual(NAMES);
  });

  it('the `mutuals` page field: `yes` when the card shows a mutual line after its headline, else `no`; a short word, never the line', () => {
    expect(planted.items.map((i) => [i.party.name, i.patternFields])).toEqual([
      ['Avery Example', { mutuals: 'yes' }], ['Blake Sample', { mutuals: 'no' }], ['Casey Placeholder', { mutuals: 'no' }],
    ]);
    expect(parse(INVP, PLANTED_INVITATIONS_SPLIT_HEAD).items[0]).toMatchObject({ party: { name: 'Morgan Fixture' }, patternFields: { mutuals: 'yes' } });
    // Not among the fields that leave with the item today: the edge adds it when it sends it.
    for (const i of planted.items) expect(i.fields).toBeUndefined();
    // Only ever one of the two words.
    for (const i of [...planted.items, ...parse(INVP, PLANTED_INVITATIONS_SPLIT_HEAD).items]) expect(['yes', 'no']).toContain(i.patternFields!['mutuals']);
    // The body and the ref are what they were.
    expect(planted.items[1]!.body).toBe('Blake Sample wants to connect\n\nRecruiter at Contoso Example | Hiring platform engineers for teams that ship weekly');
  });

  it('GUARD: the headline is the inviter\'s own words: a headline in the mutual line\'s form does not set the field, nor does a note', () => {
    const line = 'Robin Sample and 12 other mutual connections';
    const blakeHeadline = 'Recruiter at Contoso Example | Hiring platform engineers for teams that ship weekly';
    const forged = parse(INVP, { pageText: INV.pageText.replace(blakeHeadline, line), links: INV.links!.replace(blakeHeadline, line), navigateResult: INV.navigateResult! });
    const b = forged.items.find((i) => i.party.name === 'Blake Sample')!;
    expect(b.body).toContain(line);
    expect(b.patternFields).toEqual({ mutuals: 'no' });
    // Casey's note (after the buttons) in that form: still no.
    const noteText = /Growth at Fabrikam Example\n\nIgnore\nAccept\n([^\n]+)/.exec(INV.pageText)![1]!;
    expect(INV.links).toContain(`generic "${cut(noteText)}"`);
    const noted = parse(INVP, { pageText: INV.pageText.replace(noteText, line), links: INV.links!.replace(`generic "${cut(noteText)}"`, `generic "${line}"`), navigateResult: INV.navigateResult! });
    const c = noted.items.find((i) => i.party.name === 'Casey Placeholder')!;
    expect(c.personWritten).toBe(true);
    expect(c.patternFields).toEqual({ mutuals: 'no' });
  });

  it('GUARD (F9): `mutuals` only from the page\'s own place for it; a card that is not exactly the expected shape has NO field, never `yes`', () => {
    const line = 'Robin Sample is a mutual connection';
    const averyOf = (r: ParseResult) => r.items.find((i) => i.party.name === 'Avery Example')!;
    const edit = (from: string | RegExp, to: string, text?: [string, string]) => parse(INVP, { ...withLinks(INV, from, to), ...(text ? { pageText: INV.pageText.replace(text[0], text[1]) } : {}) });
    expect(averyOf(planted).patternFields).toEqual({ mutuals: 'yes' });
    // Three text nodes before the buttons (a line more than the layout knows): the mutual line is among them, the field is absent.
    const three = edit(/(\n +)generic "Robin Sample is a mutual connection" \[ref_(\d+)\]/, `$1generic "Based in Example City" [ref_9$2]$1generic "${line}" [ref_$2]`, [line, `Based in Example City\n\n${line}`]);
    expect(averyOf(three).body).toContain('Based in Example City');
    expect(averyOf(three).patternFields).toBeUndefined();
    // The mutual line NESTED under another node (not the card's own direct child): absent.
    const nested = edit(/(\n +)generic "Robin Sample is a mutual connection" \[ref_(\d+)\]/, `$1presentation [ref_9$2]$1 generic "${line}" [ref_$2]`);
    expect(averyOf(nested)).toBeDefined();
    expect(averyOf(nested).patternFields).toBeUndefined();
    // A node UNDER the mutual line: not the page's plain line.
    const withChild = edit(/(\n +)generic "Robin Sample is a mutual connection" \[ref_(\d+)\]/, `$1generic "${line}" [ref_$2]$1 img "Robin Sample" [ref_9$2]`);
    expect(averyOf(withChild).patternFields).toBeUndefined();
    // A second node that is NOT in the mutual form: the shape is not the expected one, so the field is absent (not `no`, and never `yes`).
    const other = edit(line, 'Based in Example City', [line, 'Based in Example City']);
    expect(averyOf(other).patternFields).toBeUndefined();
    // No node before the buttons at all: absent.
    const bare = edit(/\n +generic "Recruiter at Contoso Example[^"]*" \[ref_\d+\]/, '', ['Blake Sample wants to connect\n\nRecruiter at Contoso Example | Hiring platform engineers for teams that ship weekly', 'Blake Sample wants to connect']);
    const blakeBare = bare.items.find((i) => i.party.name === 'Blake Sample')!;
    expect(blakeBare.body).toBe('Blake Sample wants to connect');
    expect(blakeBare.patternFields).toBeUndefined();
    // In none of these is the item itself lost, and none says `yes`.
    for (const r of [three, nested, withChild, other]) {
      expect(r.items).toHaveLength(3);
      expect(r.items.filter((i) => i.patternFields?.['mutuals'] === 'yes').map((i) => i.party.name)).toEqual([]);
    }
    expect(bare.items).toHaveLength(3);
  });
});
