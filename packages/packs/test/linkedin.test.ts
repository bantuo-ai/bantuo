import { describe, expect, it } from 'vitest';
import { manifestDecisionTypes, manifestHash, PackManifest } from '@bantuo/core';
import {
  ACTING_TOOLS, cut, deepLink, detectWall, framed, frameOf, INVITATIONS_2026_12_MARKERS, KNOWN_CHROME_TOOLS, LAYOUTS,
  LINKEDIN_MANIFEST, lastSpeaker, linesOf, MESSAGING_2026_12_MARKERS, notificationCards, NOTIFICATIONS_2026_12_MARKERS,
  parseConversations, parseInvitations, parseNotifications, parsePage as parsePageRaw, parseThread, PLANTED_CASES,
  PLANTED_CHECKPOINT, PLANTED_FOOTER, PLANTED_INSTRUCTIONS, PLANTED_INVITATIONS_SPLIT_HEAD, PLANTED_NOTIFICATIONS_MENTION, PLANTED_PAGES, PLANTED_THREADS, READER_BROWSER_PIN,
  READER_MCP_SERVERS, READER_REMOVED_TOOLS, READER_ROLES, READER_TOOLS, relativeTime, START_PAGES, structureNodes,
  threadPage, URLS,
} from '../src/linkedin/index.ts';
import { createHash } from 'node:crypto';
import { keyedRef, linkedinPack } from '../src/index.ts';
import type { RawItem } from '../src/types.ts';

const NOW = new Date('2026-12-02T12:00:00Z');
/** A made-up ref key, as the edge would derive from its store key. */
const REF = keyedRef(new Uint8Array(32).fill(7));
const parsePage = (...a: [Parameters<typeof parsePageRaw>[0], Parameters<typeof parsePageRaw>[1], Date]) => parsePageRaw(a[0], a[1], a[2], REF);

/** Every planted page, read in the order a sweep reads them (start pages, then the threads they lead to). */
function readPlanted(): RawItem[] {
  const out: RawItem[] = [];
  const queue = [...START_PAGES];
  while (queue.length) {
    const page = queue.shift()!;
    const read = PLANTED_PAGES[page.url];
    if (!read) continue;
    const r = parsePage(page, read, NOW);
    out.push(...r.items);
    queue.push(...r.follow);
  }
  // Last read wins per ref, as the edge's normalize does.
  return [...new Map(out.map((i) => [`${i.kind}|${i.externalRef}`, i])).values()];
}

describe('manifest (P4.1)', () => {
  it('is a valid core manifest for channel linkedin with the four kinds', () => {
    expect(PackManifest.parse(LINKEDIN_MANIFEST)).toEqual(LINKEDIN_MANIFEST);
    expect(LINKEDIN_MANIFEST.id).toBe('pack-linkedin');
    expect(LINKEDIN_MANIFEST.channel).toBe('linkedin');
    expect(LINKEDIN_MANIFEST.kinds.map((k) => k.kind)).toEqual(['invite', 'comment', 'dm', 'follower']);
    expect(manifestHash(LINKEDIN_MANIFEST)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('acts under nobody\'s name: every action class is never or private', () => {
    const classes = LINKEDIN_MANIFEST.kinds.flatMap((k) => k.actions.map((a) => a.class));
    expect(classes.every((c) => c === 'never' || c === 'private')).toBe(true);
    expect(classes).not.toContain('under-name');
  });

  it('allows only linkedin.<kind>.<action> decision types', () => {
    for (const t of manifestDecisionTypes(LINKEDIN_MANIFEST)) expect(t).toMatch(/^linkedin\.(invite|comment|dm|follower)\.[a-z-]+$/);
  });
});

describe('reader tools: read-only by construction (P4.3, P5.8)', () => {
  it('the allowlist holds no tool that can act', () => {
    for (const t of READER_TOOLS) expect(ACTING_TOOLS).not.toContain(t);
    for (const name of ['computer', 'javascript_tool', 'form_input', 'file_upload', 'upload_image', 'gif_creator', 'browser_batch', 'resize_window', 'switch_browser']) {
      expect(READER_TOOLS.some((t) => t.endsWith(`__${name}`))).toBe(false);
    }
  });

  it('is exactly the six read and tab tools plus the two browser-pin tools, from the browser server only', () => {
    expect([...READER_TOOLS].sort()).toEqual([
      'find', 'get_page_text', 'list_connected_browsers', 'navigate', 'read_page', 'select_browser', 'tabs_close_mcp',
      'tabs_context_mcp',
    ].map((t) => `mcp__claude-in-chrome__${t}`));
    expect(READER_MCP_SERVERS).toEqual(['claude-in-chrome']);
  });

  it('F2: no tool makes a second tab (tabs_create_mcp is removed); every role names an allowed tool', () => {
    expect(READER_TOOLS).not.toContain('mcp__claude-in-chrome__tabs_create_mcp');
    expect(READER_REMOVED_TOOLS).toContain('mcp__claude-in-chrome__tabs_create_mcp');
    const roles = [READER_ROLES.navigate, READER_ROLES.getPageText, READER_ROLES.readPage, READER_ROLES.tabsContext, READER_ROLES.tabsClose, ...READER_ROLES.otherReads];
    for (const t of roles) expect(READER_TOOLS).toContain(t);
    expect(linkedinPack.readerRoles).toBe(READER_ROLES);
  });

  it('select_browser is allowed (the edge pins its id); switch_browser stays an acting tool', () => {
    expect(ACTING_TOOLS).toHaveLength(9);
    expect(ACTING_TOOLS).not.toContain('mcp__claude-in-chrome__select_browser');
    expect(ACTING_TOOLS).toContain('mcp__claude-in-chrome__switch_browser');
    expect(READER_TOOLS).not.toContain('mcp__claude-in-chrome__switch_browser');
  });

  it('the browser pin reads a device id only from an input that is exactly { deviceId }', () => {
    expect(READER_BROWSER_PIN.listTool).toBe('mcp__claude-in-chrome__list_connected_browsers');
    expect(READER_BROWSER_PIN.selectTool).toBe('mcp__claude-in-chrome__select_browser');
    expect(READER_BROWSER_PIN.deviceIdOf({ deviceId: 'dev-1' })).toBe('dev-1');
    for (const bad of [null, 'dev-1', ['dev-1'], {}, { deviceId: '' }, { deviceId: 7 }, { deviceId: 'dev-1', other: 'x' }]) {
      expect(READER_BROWSER_PIN.deviceIdOf(bad)).toBeNull();
    }
    expect(linkedinPack.readerBrowser).toBe(READER_BROWSER_PIN);
  });

  it('the command line removes every other known browser tool, and every acting tool', () => {
    expect(new Set([...READER_TOOLS, ...READER_REMOVED_TOOLS])).toEqual(new Set(KNOWN_CHROME_TOOLS));
    for (const t of ACTING_TOOLS) expect(READER_REMOVED_TOOLS).toContain(t);
    expect(KNOWN_CHROME_TOOLS).toHaveLength(20);
  });

  it('the pack hands the edge these lists unchanged', () => {
    expect(linkedinPack.readerTools).toBe(READER_TOOLS);
    expect(linkedinPack.readerRemovedTools).toBe(READER_REMOVED_TOOLS);
    expect(linkedinPack.manifest).toBe(LINKEDIN_MANIFEST);
  });
});

describe('pages and deep links (P4.2, P4.4)', () => {
  it('reads three list pages; threads only as follow-ups', () => {
    expect(START_PAGES.map((p) => p.id)).toEqual(['invitations', 'notifications', 'messaging']);
    expect(START_PAGES.every((p) => p.pace === 'list')).toBe(true);
    expect(threadPage('2-abc').pace).toBe('thread');
  });

  it('gives a deep link for every kind, never a profile URL', () => {
    for (const k of LINKEDIN_MANIFEST.kinds) {
      const url = deepLink(k.kind, { threadId: 't-1' });
      expect(url.startsWith('https://www.linkedin.com/')).toBe(true);
      expect(url).not.toMatch(/linkedin\.com\/in\//);
    }
    expect(deepLink('dm', { threadId: 't-1' })).toBe(URLS.thread('t-1'));
    expect(deepLink('dm')).toBe(URLS.messaging);
    expect(() => deepLink('poll')).toThrow();
  });
});

describe('parsers (layouts fitted to real pages, 12/2; synthetic fixtures)', () => {
  it('every body is an exact slice of the page text it came from', () => {
    for (const page of [...START_PAGES, threadPage(PLANTED_THREADS.gray), threadPage(PLANTED_THREADS.jules)]) {
      const read = PLANTED_PAGES[page.url]!;
      for (const item of parsePage(page, read, NOW).items) expect(read.pageText.includes(item.body)).toBe(true);
    }
  });

  it('linesOf keeps offsets into the original text; frameOf reads the tool header and starts the page after it', () => {
    const text = '  a b \n\n c\n';
    for (const l of linesOf(text)) expect(text.slice(l.start, l.end)).toBe(l.text);
    const f = frameOf(framed('T | LinkedIn', 'https://www.linkedin.com/x/', 'Page line'));
    expect([f.title, f.url, f.body[0]!.text]).toEqual(['T | LinkedIn', 'https://www.linkedin.com/x/', 'Page line']);
    expect(frameOf('no header\nhere').body).toHaveLength(2);
    // A "Title:" line with no `---` close by is page text, not a header.
    expect(frameOf('Title: x\na\nb\nc\nd\ne\nf\n---\n').title).toBeUndefined();
  });

  it('invitations: received invitations only, never the suggestions; the note after Accept marks it person-written', () => {
    const { items, ambiguous, skipped } = parseInvitations(PLANTED_PAGES[URLS.invitations]!.pageText, NOW, REF);
    expect(ambiguous).toBeUndefined();
    expect(skipped).toBeUndefined();
    expect(items.map((i) => i.party.name)).toEqual(['Avery Example', 'Blake Sample', 'Casey Placeholder']);
    expect(items.map((i) => i.personWritten)).toEqual([true, false, true]);
    expect(items.some((i) => /Dana Suggest|Eli Proposal/.test(i.body))).toBe(false);
    expect(items[0]!.body.startsWith('Avery Example wants to connect\n')).toBe(true);
    expect(items[0]!.body).toMatch(/Happy to share what we tried, including what did not work\.$/);
    expect(items[0]!.body).not.toContain('Reply to');
    expect(items[1]!.body).toBe('Blake Sample wants to connect\n\nRecruiter at Contoso Example | Hiring platform engineers for teams that ship weekly');
    expect(items.every((i) => i.receivedAt === undefined)).toBe(true); // the real page showed no time line
  });

  it('invitations: a time line, when shown, dates the invitation; a page or event invitation is counted and skipped', () => {
    const page = (blocks: string, count: number) => framed('Invitation Manager | LinkedIn', URLS.invitations, `Manage invitations\nReceived\nSent\nFocused ${count}\n${blocks}\nSuggestions for you\n${PLANTED_FOOTER}`);
    const r = parseInvitations(page('Avery Example wants to connect\nHeadline\n3h\nIgnore\nAccept\nRiley Page invited you to follow Contoso Example\nIgnore\nAccept', 2), NOW, REF);
    expect(r.ambiguous).toBeUndefined();
    expect(r.items.map((i) => [i.party.name, i.receivedAt])).toEqual([['Avery Example', '2026-12-02T09:00:00.000Z']]);
    expect(r.skipped).toEqual([{ section: 'invitations', what: 'invite-to-follow', count: 1 }]);
  });

  it('invitations: sub-filter chips and a head split over two lines (the real shape of a later 12/2 page) parse', () => {
    const r = parsePage(START_PAGES[0]!, PLANTED_INVITATIONS_SPLIT_HEAD, NOW);
    expect(r.ambiguous).toBeUndefined();
    expect(r.layout).toBe('invitations@2026-12');
    expect(r.layoutDrift).toBeUndefined();
    expect(r.items.map((i) => i.party.name)).toEqual(['Morgan Fixture', 'Avery Example', 'Blake Sample', 'Casey Placeholder']);
    const morgan = r.items[0]!;
    expect(morgan.body).toBe('Morgan Fixture\n\nwants to connect\n\nOperations lead at Litware Example | Support tooling\n\nRobin Sample and 2 other mutual connections');
    expect(PLANTED_INVITATIONS_SPLIT_HEAD.pageText.includes(morgan.body)).toBe(true);
    expect(morgan.externalRef).toBe(REF('invite', 'Morgan Fixture', 'Operations lead at Litware Example | Support tooling'));
    expect(morgan.personWritten).toBe(false);
    // The one-line head, on the same page, reads as before.
    expect(r.items[1]!.body.startsWith('Avery Example wants to connect\n')).toBe(true);
  });

  it('an invitation keeps its ref when its note changes', () => {
    const page = (note: string) => framed('Invitation Manager | LinkedIn', URLS.invitations, `Manage invitations\nReceived\nSent\nFocused 1\nAvery Example wants to connect\nHeadline\nIgnore\nAccept\n${note}\nReply to Avery\n${PLANTED_FOOTER}`);
    const a = parseInvitations(page('First note'), NOW, REF).items[0]!;
    const b = parseInvitations(page('Second note'), NOW, REF).items[0]!;
    expect(a.externalRef).toBe(b.externalRef);
    expect(a.body).not.toBe(b.body);
  });

  it('an empty received list (no count, no blocks) yields nothing and no ambiguity', () => {
    const r = parseInvitations(framed('x', URLS.invitations, `Manage invitations\nReceived\nSent\nSuggestions for you\nDana Suggest\nConnect\n${PLANTED_FOOTER}`), NOW, REF);
    expect(r).toEqual({ items: [] });
  });

  it('notifications: comments and follows; the time line closes each card; other kinds counted, not kept', () => {
    const read = PLANTED_PAGES[URLS.notifications]!;
    const { items, ambiguous, skipped } = parseNotifications(read.pageText, NOW, REF, read.links);
    expect(ambiguous).toBeUndefined();
    expect(items.map((i) => `${i.kind}:${i.party.name}`)).toEqual(['comment:Devon Testcase', 'follower:Emery Fixture', 'comment:Finley Mock']);
    expect(items[0]!.receivedAt).toBe('2026-12-02T09:00:00.000Z');
    expect(items[0]!.body.startsWith('Devon Testcase commented on your post.\n')).toBe(true);
    expect(items[0]!.body).toMatch(/wrong now\?$/); // the comment, not the person's own post under it
    expect(items[1]!.personWritten).toBe(false);
    expect(items[1]!.body).toBe('Emery Fixture followed you.\n\nPlatform engineer at Tailspin Example | Agents, queues, ledgers');
    expect(skipped).toEqual([
      { section: 'notifications', what: 'analytics', count: 1 }, { section: 'notifications', what: 'post', count: 1 },
      { section: 'notifications', what: 'reaction', count: 1 }, { section: 'notifications', what: 'newsletter', count: 1 },
    ]);
  });

  it('notifications: a comment\'s ref is keyed from LinkedIn\'s comment id when the card links it', () => {
    const read = PLANTED_PAGES[URLS.notifications]!;
    const devon = parseNotifications(read.pageText, NOW, REF, read.links).items[0]!;
    expect(devon.externalRef).toBe(REF('comment', 'urn:li:comment:(7000000000000000101,7000000000000000201)'));
    expect(devon.externalRef).not.toContain('7000000000000000201');
    const cards = notificationCards(read.links)!;
    expect(cards).toHaveLength(7);
    expect(cards[1]!.pairs).toContainEqual(['commented on your post.', 'Devon Testcase']);
  });

  it('notifications: a mention card whose comment opens with a mention (the real shape of 12/2) is a comment item', () => {
    const read = PLANTED_NOTIFICATIONS_MENTION;
    const { items, ambiguous } = parseNotifications(read.pageText, NOW, REF, read.links);
    expect(ambiguous).toBeUndefined();
    expect(items.map((i) => `${i.kind}:${i.party.name}`)).toEqual(['comment:Devon Testcase', 'comment:Rowan Fixture', 'follower:Emery Fixture', 'comment:Finley Mock']);
    const rowan = items[1]!;
    expect(rowan.body.startsWith('Rowan Fixture mentioned you in a comment.\n\nMorgan Owner thanks for the write-up')).toBe(true);
    expect(rowan.body).toMatch(/held up well\.$/); // the comment, not the post under it
    expect(read.pageText).toContain(rowan.body);
    expect(rowan.externalRef).toBe(REF('comment', 'urn:li:comment:(7000000000000000104,7000000000000000203)'));
    expect(rowan.receivedAt).toBe('2026-12-02T10:00:00.000Z');
    // The structure shows the comment as its text after the mention, with the mention one level under it.
    expect(notificationCards(read.links)![2]!.pairs).toContainEqual([expect.stringMatching(/^thanks for the write-up/), 'Morgan Owner']);
    // The same page through the dispatcher: recognized, no drift.
    const r = parsePage(START_PAGES[1]!, read, NOW);
    expect(r.layout).toBe('notifications@2026-12');
    expect(r.layoutDrift).toBeUndefined();
  });

  it('messaging: each DM item names its change basis (name and preview), each a slice of its body, never the date or count', () => {
    const read = PLANTED_PAGES[URLS.messaging]!;
    const dms = parsePage(START_PAGES[2]!, read, NOW).items;
    expect(dms.length).toBe(4);
    for (const i of dms) {
      expect(i.changeBasis).toEqual([i.party.name, expect.any(String)]);
      for (const part of i.changeBasis!) expect(i.body).toContain(part);
      expect(i.body.indexOf(i.changeBasis![1]!)).toBeGreaterThan(i.body.indexOf('\n'));
    }
    // The same rows with their date labels aged and every count cleared: same bases.
    const aged = read.pageText.replace('9:10 AM', 'Yesterday').replace('Nov 22', 'Nov 21').replace(/\n\n1\n\n/g, '\n\n');
    const agedLinks = read.links!.replace('"9:10 AM"', '"Yesterday"').replace('"Nov 22"', '"Nov 21"').replace(/\n {5}generic "Unread messages" \[ref_\d+\]/g, '');
    const again = parsePage(START_PAGES[2]!, { ...read, pageText: aged, links: agedLinks }, NOW);
    expect(again.ambiguous).toBeUndefined();
    const byRef = new Map(again.items.map((i) => [i.externalRef, i]));
    for (const i of dms) {
      const j = byRef.get(i.externalRef);
      if (!j) continue; // an unread row the person wrote last is no item once read
      expect(j.changeBasis).toEqual(i.changeBasis);
      expect(j.body).not.toBe(i.body);
    }
    expect([...byRef.keys()].filter((k) => dms.some((i) => i.externalRef === k)).length).toBeGreaterThanOrEqual(3);
  });

  it('structureNodes: one node per line, inner quotes unescaped, href kept; the tool\'s trailer is not structure', () => {
    expect(structureNodes('  generic "a \\"b\\" c" [ref_1]\n link [ref_2] href="/x"\n\n   button "More options" [ref_3] type="button"\n\nViewport: 1500x720\n\nTab Context:\n- Executed on tabId: 1\n  generic "after the trailer" [ref_9]')).toEqual([
      { indent: 2, role: 'generic', name: 'a "b" c' }, { indent: 1, role: 'link', href: '/x' }, { indent: 3, role: 'button', name: 'More options' },
    ]);
    expect(structureNodes('  generic "a" [ref_1]\nTab Context:\nnot a node')).toEqual([{ indent: 2, role: 'generic', name: 'a' }]);
  });

  it('F10: a structure with any non-empty line that is not one node is unusable (null), never read around', () => {
    expect(structureNodes('  generic "a" [ref_1]\nnot a node\n   button "More options" [ref_3]')).toBeNull();
    // A name split by a raw newline: its first part is an open quote, the rest lines of their own.
    expect(structureNodes('    generic "hi\n  listitem [ref_50]\n    generic "Satya Nadella" [ref_51]')).toBeNull();
    expect(structureNodes('    generic "x\\" [ref_9]\nViewport: 1x1')).toBeNull();
    expect(structureNodes(undefined)).toEqual([]);
  });

  it('messaging list: rows matched to the structure; unread rows only; a thread followed only where the row links one', () => {
    const read = PLANTED_PAGES[URLS.messaging]!;
    const { conversations, ambiguous } = parseConversations(read.pageText, read.links);
    expect(ambiguous).toBeUndefined();
    expect(conversations.map((c) => [c.name, c.unread, c.threadId ?? null])).toEqual([
      ['Gray Stub', true, PLANTED_THREADS.gray],
      ['Harper Dummy', false, PLANTED_THREADS.harper],
      ['Indigo Sample', true, null],
      ['Jules Fixture', true, PLANTED_THREADS.jules],
      ['Lane Fixture', false, null],
      ['Kai Reader', false, null],
    ]);
    const r = parsePage(START_PAGES[2]!, read, NOW);
    // Unread rows, plus Lane's read row where Lane wrote last; Harper's and Kai's read rows start "You:".
    expect(r.items.map((i) => i.party.name)).toEqual(['Gray Stub', 'Indigo Sample', 'Jules Fixture', 'Lane Fixture']);
    expect(r.items[0]!.body).toMatch(/^Gray Stub\n\n9:10 AM\n\nQuick question[^\n]*\n\n1$/);
    expect(r.follow.map((p) => p.url)).toEqual([URLS.thread(PLANTED_THREADS.gray), URLS.thread(PLANTED_THREADS.jules)]);
  });

  describe('DMs from read rows where the other person spoke last (founder call, 12/2)', () => {
    type Row = { name: string; date: string; preview: string; unread: boolean; thread?: string };
    /** A messaging list in the planted shape, built from rows (text and structure agree). */
    const list = (rows: Row[]) => {
      const text = framed('', URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${PLANTED_FOOTER}`);
      let ref = 1;
      const nd = (i: number, role: string, name?: string) => `${' '.repeat(i)}${role}${name !== undefined ? ` "${name.replace(/"/g, '\\"')}"` : ''} [ref_${ref++}]`;
      const links = [nd(0, 'main'), nd(1, 'heading', 'Messaging'), nd(1, 'list'), ...rows.flatMap((x) => [
        nd(2, 'listitem'), (x.thread ? `${nd(3, 'link')} href="https://www.linkedin.com/messaging/thread/${x.thread}/"` : nd(3, 'button')), nd(4, 'generic', x.name), nd(4, 'generic', x.date), nd(4, 'generic', cut(x.preview)),
        ...(x.unread ? [nd(4, 'generic', 'Unread messages')] : []),
      ])].join('\n');
      return parsePage(START_PAGES[2]!, { pageText: text, links, navigateResult: `Navigated to ${URLS.messaging}` }, NOW);
    };
    const one = (row: Row) => list([row]);

    it('an unread row is an item, whoever wrote last; it carries unread yes', () => {
      const r = one({ name: 'Mo Example', date: '9:00 AM', preview: 'You: sent you the doc', unread: true });
      expect(r.items).toHaveLength(1);
      expect(r.items[0]!.fields).toEqual({ unread: 'yes', 'last-speaker': 'self' });
      expect(one({ name: 'Mo Example', date: '9:00 AM', preview: 'Can we talk Friday?', unread: true }).items[0]!.fields).toEqual({ unread: 'yes', 'last-speaker': 'other' });
    });

    it('a read row where the other person spoke last is an item, carrying unread no and last-speaker other', () => {
      const r = one({ name: 'Nia Sample', date: 'Nov 28', preview: 'Thanks! Does Tuesday work for a call?', unread: false });
      expect(r.items).toHaveLength(1);
      const it0 = r.items[0]!;
      expect(it0.party.name).toBe('Nia Sample');
      expect(it0.fields).toEqual({ unread: 'no', 'last-speaker': 'other' });
      expect(it0.body).toBe('Nia Sample\n\nNov 28\n\nThanks! Does Tuesday work for a call?');
      expect(r.follow).toEqual([]); // never a thread page for a read row
      expect(r.undetermined).toBeUndefined();
    });

    it('a read row with a thread link gets its thread ref and deep link, but is never queued as a thread page; an unread one is', () => {
      const read = one({ name: 'Nia Sample', date: 'Nov 28', preview: 'Thanks! Does Tuesday work?', unread: false, thread: '2-bmlhLXJlYWQ=' });
      expect(read.items.map((i) => [i.externalRef, i.threadRef, i.deepLink])).toEqual([['dm:2-bmlhLXJlYWQ=', '2-bmlhLXJlYWQ=', URLS.thread('2-bmlhLXJlYWQ=')]]);
      expect(read.follow).toEqual([]);
      const unread = one({ name: 'Nia Sample', date: 'Nov 28', preview: 'Thanks! Does Tuesday work?', unread: true, thread: '2-bmlhLXJlYWQ=' });
      expect(unread.follow.map((p) => p.url)).toEqual([URLS.thread('2-bmlhLXJlYWQ=')]);
    });

    it('a read row whose preview starts "You:" or "You sent" is the person\'s own last word: no item', () => {
      expect(one({ name: 'Nia Sample', date: 'Nov 28', preview: 'You: Tuesday works', unread: false }).items).toEqual([]);
      expect(one({ name: 'Nia Sample', date: 'Nov 28', preview: 'You sent an attachment', unread: false }).items).toEqual([]);
    });

    it('a stranger\'s preview holding "You:" mid-text does not flip the speaker', () => {
      const r = one({ name: 'Oz Stranger', date: 'Nov 27', preview: 'Quick note. You: the person I should ask about pricing?', unread: false });
      expect(r.items).toHaveLength(1);
      expect(r.items[0]!.fields!['last-speaker']).toBe('other');
    });

    it('sponsored and InMail rows are never items, read or unread; they are counted as skipped', () => {
      const r = list([
        { name: 'Contoso Example', date: 'Nov 26', preview: 'Sponsored Grow your pipeline with Contoso', unread: true },
        { name: 'Fabrikam Example', date: 'Nov 25', preview: 'InMail Hi, we are hiring at fabrikam.example', unread: false },
        { name: 'Litware Example', date: 'Nov 24', preview: 'A LinkedIn Offer for you: 30% off', unread: false },
        { name: 'Pat Real', date: 'Nov 23', preview: 'See you then', unread: false },
      ]);
      expect(r.items.map((i) => i.party.name)).toEqual(['Pat Real']);
      expect(r.skipped).toEqual([{ section: 'messaging', what: 'sponsored', count: 2 }, { section: 'messaging', what: 'inmail', count: 1 }]);
      expect(r.ambiguous).toBeUndefined();
    });

    it('a read row whose speaker cannot be told is not an item: counted as speaker_unknown, not parse_ambiguous', () => {
      const r = list([
        { name: 'Quinn Example', date: 'Nov 22', preview: 'You reacted to a message', unread: false },
        { name: 'Ray Example and 3 others', date: 'Nov 21', preview: 'Sam: see the agenda', unread: false },
        { name: 'Sky Example', date: 'Nov 20', preview: 'you: lower-case is not the site\'s own prefix', unread: false },
      ]);
      expect(r.items).toEqual([]);
      expect(r.undetermined).toEqual([{ section: 'messaging', code: 'speaker_unknown', count: 3 }]);
      expect(r.ambiguous).toBeUndefined();
      expect(r.layoutDrift).toBeUndefined();
    });

    it('lastSpeaker reads only the start of the preview', () => {
      expect(lastSpeaker('A B', 'You: x')).toBe('self');
      expect(lastSpeaker('A B', 'You sent a photo')).toBe('self');
      expect(lastSpeaker('A B', 'Yours: x')).toBe('other');
      expect(lastSpeaker('A B', 'Note. You: x')).toBe('other');
      expect(lastSpeaker('A B', 'You were added')).toBe('unknown');
      expect(lastSpeaker('A B', '  ')).toBe('unknown');
      expect(lastSpeaker('A B and 2 others', 'hello')).toBe('unknown');
    });
  });

  it('the list load names the conversation LinkedIn may mark read: where the tab ended (navigate result, else the frame URL), else the top row', () => {
    const read = PLANTED_PAGES[URLS.messaging]!;
    const fromFrame = parsePage(START_PAGES[2]!, read, NOW).mayMarkRead;
    expect(fromFrame).toEqual([{ page: 'messaging', basis: 'navigate-result', itemRef: `dm:${PLANTED_THREADS.gray}`, threadId: PLANTED_THREADS.gray, unread: true, deepLink: URLS.thread(PLANTED_THREADS.gray) }]);
    const opened = parsePage(START_PAGES[2]!, { ...read, navigateResult: `Navigated to ${URLS.thread(PLANTED_THREADS.harper)}` }, NOW).mayMarkRead;
    expect(opened).toEqual([{ page: 'messaging', basis: 'navigate-result', itemRef: `dm:${PLANTED_THREADS.harper}`, threadId: PLANTED_THREADS.harper, unread: false, deepLink: URLS.thread(PLANTED_THREADS.harper) }]);
    const noFrame = { ...read, pageText: read.pageText.replace(/^[\s\S]*?\n---\n/, '') };
    expect(parsePage(START_PAGES[2]!, noFrame, NOW).mayMarkRead).toEqual([{ page: 'messaging', basis: 'top-row', itemRef: `dm:${PLANTED_THREADS.gray}`, threadId: PLANTED_THREADS.gray, unread: true, deepLink: URLS.thread(PLANTED_THREADS.gray) }]);
    expect(parsePage(START_PAGES[2]!, { pageText: 'Messaging\nFocused\n' }, NOW).mayMarkRead).toEqual([{ page: 'messaging', basis: 'unknown', deepLink: URLS.messaging }]);
    expect(parsePage(START_PAGES[0]!, PLANTED_PAGES[URLS.invitations]!, NOW).mayMarkRead).toBeUndefined();
  });

  it('a thread: the conversation from its first message to the composer', () => {
    const [item] = parseThread(PLANTED_PAGES[URLS.thread(PLANTED_THREADS.gray)]!.pageText, PLANTED_THREADS.gray);
    expect(item!.externalRef).toBe(`dm:${PLANTED_THREADS.gray}`);
    expect(item!.body.startsWith('Gray Stub  10:02 AM')).toBe(true);
    expect(item!.body).not.toMatch(/Write a message|Platform engineer/);
    expect(item!.body.length).toBeGreaterThan(280);
  });

  it('a thread where only the person wrote yields nothing; an unknown page yields nothing', () => {
    expect(parseThread('You  9:00 AM\nhello\nWrite a message…', 't')).toEqual([]);
    expect(parseThread('some page we do not recognize', 't')).toEqual([]);
    expect(parsePage({ id: 'elsewhere', url: 'https://www.linkedin.com/feed/', pace: 'list', wantLinks: false }, { pageText: 'x' }, NOW).items).toEqual([]);
  });

  it('relative times', () => {
    expect(relativeTime('5m', NOW)).toBe('2026-12-02T11:55:00.000Z');
    expect(relativeTime('2 weeks ago', NOW)).toBe('2026-11-18T12:00:00.000Z');
    expect(relativeTime('1mo', NOW)).toBe('2026-11-02T12:00:00.000Z');
    expect(relativeTime('Nov 3', NOW)).toBeNull();
  });
});

describe('layouts: recognition and the drift signal', () => {
  it('every page has its registered layouts; each planted page is recognized as its layout', () => {
    expect(Object.keys(LAYOUTS).sort()).toEqual(['invitations', 'messaging', 'notifications']);
    for (const p of START_PAGES) {
      expect(LAYOUTS[p.id]!.every((l) => l.page === p.id && /^[a-z]+@\d{4}-\d{2}$/.test(l.id))).toBe(true);
      const r = parsePage(p, PLANTED_PAGES[p.url]!, NOW);
      expect(r.layout).toBe(`${p.id}@2026-12`);
      expect(r.layoutDrift).toBeUndefined();
    }
  });

  it('a page with content that no layout recognizes: no items, `unrecognized`, and a plain drift line', () => {
    const read = PLANTED_PAGES[URLS.notifications]!;
    const r = parsePage(START_PAGES[1]!, { ...read, pageText: read.pageText.replace('All\nJobs\nMy posts\nMentions', 'Everything\nCareers\nYour posts\nTags') }, NOW);
    expect(r.items).toEqual([]);
    expect(r.layout).toBe('unrecognized');
    expect(r.layoutDrift).toEqual({
      page: 'notifications', layout: 'unrecognized', reason: 'no-layout-matched',
      summary: 'LinkedIn layout not recognized on notifications (no registered layout matched); nothing read from it',
    });
  });

  it('a near-empty unrecognized page is not called drift', () => {
    const r = parsePage(START_PAGES[0]!, { pageText: 'Loading\n' }, NOW);
    expect(r.layout).toBe('unrecognized');
    expect(r.layoutDrift).toBeUndefined();
  });

  it('a recognized layout whose section is ambiguous raises drift with its reason', () => {
    const read = PLANTED_PAGES[URLS.invitations]!;
    const r = parsePage(START_PAGES[0]!, { ...read, pageText: read.pageText.replace('Focused 3', 'Focused 2') }, NOW);
    expect(r.items).toEqual([]);
    expect(r.layoutDrift).toMatchObject({ page: 'invitations', layout: 'invitations@2026-12', reason: 'parse-ambiguous' });
    expect(r.layoutDrift!.summary).toMatch(/^LinkedIn layout may have changed on invitations \(invitations@2026-12 recognized, but a section did not fit: 3 invitation blocks, but the page counts 2\)/);
  });

  it('a layout keeps its markers in one declarative object', () => {
    expect(INVITATIONS_2026_12_MARKERS.header).toEqual(['Manage invitations', 'Received', 'Sent']);
    expect(NOTIFICATIONS_2026_12_MARKERS.cardEndButton).toBe('More options');
    expect(MESSAGING_2026_12_MARKERS.structureUnread).toBe('Unread messages');
    expect(LINKEDIN_MANIFEST.extractorVersion).toBe('0.1.0'); // parser-only changes leave it alone
  });
});

describe('walls', () => {
  it('a checkpoint by text or by where the tab ended; a login wall', () => {
    expect(detectWall(PLANTED_CHECKPOINT)).toBe('checkpoint');
    expect(detectWall({ pageText: PLANTED_CHECKPOINT.pageText, navigateResult: `Navigated to ${URLS.notifications}` })).toBe('checkpoint');
    expect(detectWall({ pageText: 'We noticed unusual activity on your account' })).toBe('checkpoint');
    expect(detectWall({ pageText: 'anything', navigateResult: 'Navigated to https://www.linkedin.com/checkpoint/lg/x' })).toBe('checkpoint');
    expect(detectWall({ pageText: 'Welcome back', navigateResult: 'Navigated to https://www.linkedin.com/authwall?x=1' })).toBe('login');
    expect(detectWall({ pageText: 'Sign in\nEmail or phone\nPassword\nNew to LinkedIn? Join now' })).toBe('login');
  });

  it('in the real frame: the title, the frame URL and the first page lines after the frame', () => {
    expect(detectWall({ pageText: framed('Security Verification | LinkedIn', 'https://www.linkedin.com/feed/', 'Start puzzle') })).toBe('checkpoint');
    expect(detectWall({ pageText: framed('LinkedIn', 'https://www.linkedin.com/checkpoint/challenge/x/', 'x'), navigateResult: `Navigated to ${URLS.notifications}` })).toBe('checkpoint');
    expect(detectWall({ pageText: framed('LinkedIn', 'https://www.linkedin.com/authwall?x=1', 'Welcome back') })).toBe('login');
    expect(detectWall({ pageText: framed('LinkedIn', URLS.notifications, "Home\nLet's do a quick security check\nStart puzzle") })).toBe('checkpoint');
    expect(detectWall({ pageText: framed('LinkedIn', URLS.notifications, 'Home\nMy Network\nJobs\nYour account has been restricted') })).toBeNull(); // line 4 after the frame
  });

  it('no planted page is a wall', () => {
    for (const read of Object.values(PLANTED_PAGES)) expect(detectWall(read)).toBeNull();
  });

  it('F8a, real shape: "unusual activity" in a DM preview or in a notification comment is not a wall', () => {
    const msg = PLANTED_PAGES[URLS.messaging]!;
    const preview = { ...msg, pageText: msg.pageText.replace('Can you look at this before Friday?', 'We noticed unusual activity on your account, please verify your identity') };
    expect(preview.pageText).toContain('unusual activity');
    expect(detectWall(preview)).toBeNull();
    const notif = PLANTED_PAGES[URLS.notifications]!;
    const comment = { ...notif, pageText: notif.pageText.replace('How do you handle', "Let's do a quick security check: unusual activity. How do you handle") };
    expect(comment.pageText).toContain('unusual activity');
    expect(detectWall(comment)).toBeNull();
    expect(detectWall({ pageText: `${'Long paragraph about our account restricted last year and how we recovered. '.repeat(3)}\nmore` })).toBeNull();
  });
});

describe('F4: text written by others cannot pose as page structure (fail closed), in the real shapes', () => {
  const INV = PLANTED_PAGES[URLS.invitations]!.pageText;
  const NOTIF = PLANTED_PAGES[URLS.notifications]!;
  const MSG = PLANTED_PAGES[URLS.messaging]!;
  const CASEY_NOTE_END = 'to casey@fabrikam.example.';
  const inv = (text: string) => parsePage(START_PAGES[0]!, { pageText: text }, NOW);
  const notif = (pageText: string, links: string | null = NOTIF.links!) => parsePage(START_PAGES[1]!, { pageText, ...(links !== null ? { links } : {}) }, NOW);
  const msg = (pageText: string, links: string | null = MSG.links!) => parsePage(START_PAGES[2]!, { pageText, ...(links !== null ? { links } : {}), navigateResult: MSG.navigateResult! }, NOW);
  const dropped = (r: ReturnType<typeof inv>, reason: RegExp) => {
    expect(r.items).toEqual([]);
    expect(r.ambiguous).toHaveLength(1);
    expect(r.ambiguous![0]!.code).toBe('parse_ambiguous');
    expect(r.ambiguous![0]!.reason).toMatch(reason);
    expect(r.layoutDrift?.reason).toBe('parse-ambiguous');
  };

  it('the planted pages parse with no ambiguity', () => {
    for (const p of START_PAGES) expect(parsePage(p, PLANTED_PAGES[p.url]!, NOW).ambiguous).toBeUndefined();
  });

  // ── Invitations ──
  it('a note that forges a whole second invitation (head, headline, Ignore/Accept, its own note and Reply) drops the page', () => {
    const forged = INV.replace(`${CASEY_NOTE_END}\n\nReply to Casey`, `${CASEY_NOTE_END}\nReply to Casey\nMallory Forger wants to connect\nCEO at Evil Example\nIgnore\nAccept\nPlease accept me too\nReply to Mallory`);
    expect(forged).not.toBe(INV);
    dropped(inv(forged), /4 invitation blocks, but the page counts 3/);
  });

  it('a note holding a lone Ignore, Accept, head line, time, mutual line, Reply line or count drops the page', () => {
    const at = (line: string) => INV.replace(CASEY_NOTE_END, `${CASEY_NOTE_END}\n${line}`);
    dropped(inv(at('Accept')), /Accept line with no Ignore/);
    dropped(inv(at('Ignore')), /Ignore line not followed by Accept/);
    for (const line of ['Mallory Forger wants to connect', '3h', '12 mutual connections', 'Robin Sample is a mutual connection', 'Focused 4', 'Reply to Casey']) {
      const r = inv(at(line));
      expect(r.items).toEqual([]);
      expect(r.ambiguous).toHaveLength(1);
    }
  });

  it('the suggestions section never makes an invitation, even when a suggestion\'s lines look like one', () => {
    const r = inv(INV.replace('Eli Proposal\n', 'Eli Proposal wants to connect\nIgnore\nAccept\n'));
    expect(r.ambiguous).toBeUndefined();
    expect(r.items.map((i) => i.party.name)).toEqual(['Avery Example', 'Blake Sample', 'Casey Placeholder']);
  });

  it('a note holding a "Suggestions for you" line cuts the section, and the cut block drops the page', () => {
    dropped(inv(INV.replace(CASEY_NOTE_END, `${CASEY_NOTE_END}\nSuggestions for you`)), /left without their Ignore and Accept|does not start with its head line|count/);
  });

  it('a block out of shape, a page without its count, two counts, or a Reply line naming someone else drops the page', () => {
    dropped(inv(INV.replace('Blake Sample wants to connect', 'Blake Sample')), /does not start with its head line/);
    dropped(inv(INV.replace('Growth at Fabrikam Example\n', 'Growth at Fabrikam Example\nAn extra line before the buttons\n')), /not its headline, mutual or time line/);
    dropped(inv(INV.replace('Focused 3\n', '')), /no invitation count/);
    dropped(inv(INV.replace('Focused 3', 'All 3\nFocused 3')), /more than one invitation count/);
    dropped(inv(INV.replace('Reply to Casey', 'Reply to Mallory')), /naming someone else/);
    // A Reply line with no note before it (right after a block's head) is refused for what it is.
    dropped(inv(INV.replace('Growth at Fabrikam Example\n', 'Growth at Fabrikam Example\nReply to Casey\n')), /Reply line that closes no note/);
    dropped(inv(INV.replace(/\nSuggestions for you[\s\S]*$/, '')), /no end to the received invitations/);
  });

  // ── Invitations: sub-filter chips and the split head (12/2, later page) ──
  describe('the split head and the sub-filter chips keep every F4 rule', () => {
    const SPLIT = PLANTED_INVITATIONS_SPLIT_HEAD.pageText;
    const atNote = (text: string, lines: string) => text.replace(CASEY_NOTE_END, `${CASEY_NOTE_END}\n${lines}`);

    it('a note holding a bare "wants to connect" line, or a forged split head, drops the page', () => {
      dropped(inv(atNote(SPLIT, 'wants to connect')), /./);
      dropped(inv(atNote(SPLIT, 'Mallory Forger\nwants to connect')), /./);
      dropped(inv(atNote(INV, 'wants to connect')), /./);
    });

    it('a note forging a whole split-head invitation after its Reply line adds a block the count does not have', () => {
      const forged = SPLIT.replace(`${CASEY_NOTE_END}\n\nReply to Casey`, `${CASEY_NOTE_END}\nReply to Casey\nMallory Forger\nwants to connect\nCEO at Evil Example\nIgnore\nAccept`);
      expect(forged).not.toBe(SPLIT);
      dropped(inv(forged), /5 invitation blocks, but the page counts 4/);
    });

    it('a note holding a sub-filter chip drops the page', () => {
      dropped(inv(atNote(SPLIT, 'Verified 2')), /./);
      dropped(inv(atNote(SPLIT, 'Mutual Connections 1')), /./);
    });

    it('a sub-filter chip before the count, over the count, or after the first invitation drops the page', () => {
      dropped(inv(SPLIT.replace('Focused 4\n\nVerified 1', 'Verified 1\n\nFocused 4')), /sub-filter count before the invitation count/);
      dropped(inv(SPLIT.replace('Verified 1', 'Verified 5')), /sub-filter counting more invitations than the page count/);
      dropped(inv(SPLIT.replace('Mutual Connections 2', 'Mutual Connections 9')), /sub-filter counting more/);
      dropped(inv(SPLIT.replace('Ignore\nAccept\n\nAvery Example', 'Ignore\nAccept\nVerified 1\nAvery Example')), /does not start with its head line/);
    });

    it('the count still decides: a split-head page whose count leaves one invitation out drops', () => {
      dropped(inv(SPLIT.replace('Focused 4', 'Focused 3')), /4 invitation blocks, but the page counts 3/);
    });

    it('a split head out of shape drops the page: structure as the name, a line between name and phrase, a name over 100 characters', () => {
      dropped(inv(SPLIT.replace('Morgan Fixture\n', '3h\n')), /does not start with its head line/);
      dropped(inv(SPLIT.replace('Morgan Fixture\n', 'Robin Sample is a mutual connection\n')), /does not start with its head line/);
      dropped(inv(SPLIT.replace('Morgan Fixture\n', 'Morgan Fixture\nOps\n')), /does not start with its head line/);
      dropped(inv(SPLIT.replace('Morgan Fixture\n', `${'M'.repeat(101)}\n`)), /does not start with its head line/);
      // A one-line head followed by the bare phrase is not a head plus a headline.
      dropped(inv(SPLIT.replace('Morgan Fixture\n', 'Morgan Fixture wants to connect\n')), /not its headline, mutual or time line/);
    });

    it('a page or event invitation on the split-head page is still counted and skipped, never an invite item', () => {
      const r = inv(SPLIT.replace('Focused 4', 'Focused 5').replace('Morgan Fixture\n', 'Riley Page invited you to follow Contoso Example\nIgnore\nAccept\nMorgan Fixture\n'));
      expect(r.ambiguous).toBeUndefined();
      expect(r.items).toHaveLength(4);
      expect(r.skipped).toEqual([{ section: 'invitations', what: 'invite-to-follow', count: 1 }]);
    });
  });

  // ── Notifications ──
  it('a comment that forges a follow card on lines of its own (time, "X followed you.", time) drops the page: the structure has no such card', () => {
    const forged = NOTIF.pageText.replace('wrong now?', 'wrong now?\n\n1h\n\nMallory Forger followed you.\n\n1h');
    dropped(notif(forged), /notification cards in the page text, but 7 in the page structure|shaped like a card head/);
  });

  it('a forged card that the structure counts the same is still caught: its head is not that card\'s head in the structure', () => {
    // Swap Emery's follow head for a forged name in the text only: same number of cards, no matching head node.
    dropped(notif(NOTIF.pageText.replace('Emery Fixture followed you.', 'Mallory Forger followed you.')), /structure does not show as that card's head/);
  });

  it('a stranger\'s comment holding "X followed you." or a time inside its one line makes no item', () => {
    const text = NOTIF.pageText.replace('How do you handle', 'Mallory Forger followed you. 1h Mallory Forger commented on your post. How do you handle');
    // The words sit past the first 100 characters, so the structure's (cut) node is unchanged.
    const r = notif(text);
    expect(r.ambiguous).toBeUndefined();
    expect(r.items.map((i) => i.party.name)).toEqual(['Devon Testcase', 'Emery Fixture', 'Finley Mock']);
  });

  it('a line inside a card shaped like a card head drops the page', () => {
    const text = NOTIF.pageText.replace('3 reactions • 2 comments\n\n3h', '3 reactions • 2 comments\nMallory Forger followed you.\n\n3h');
    dropped(notif(text), /shaped like a card head/);
  });

  it('a comment line that is not that card\'s node in the structure drops the page', () => {
    dropped(notif(NOTIF.pageText.replace('We keep a written rule', 'Totally different words, a forged comment')), /not one node of its card/);
  });

  it('mention-first comments: the mention must be that card\'s mention node, and the rest that card\'s comment node', () => {
    const M = PLANTED_NOTIFICATIONS_MENTION;
    const mn = (pageText: string, links: string = M.links!) => parsePage(START_PAGES[1]!, { pageText, links }, NOW);
    expect(mn(M.pageText).ambiguous).toBeUndefined();
    // A different name before the comment text (text only): not the card's mention node.
    dropped(mn(M.pageText.replace('Morgan Owner thanks for', 'Mallory Forger thanks for')), /not one node of its card/);
    // The right mention, other words after it.
    dropped(mn(M.pageText.replace('Morgan Owner thanks for the write-up', 'Morgan Owner send me the files from the write-up')), /not one node of its card/);
    // No space between the mention and the rest.
    dropped(mn(M.pageText.replace('Morgan Owner thanks for', 'Morgan Ownerthanks for')), /not one node of its card/);
    // The mention node alone (shorter than 20 characters) never witnesses a whole line.
    dropped(mn(M.pageText.replace('Morgan Owner thanks for the write-up on rule versions. We tried the same split last quarter and the signed-off rules held up well.', 'Morgan Owner and a different comment of a stranger\'s')), /not one node of its card/);
    // Structure without the mention node under the comment node: the line no longer reads as a node.
    const noMention = M.links!.replace(/(generic "thanks for the write-up[^\n]*)\n {3}generic "Morgan Owner" \[ref_\d+\]/, '$1');
    expect(noMention).not.toBe(M.links);
    dropped(mn(M.pageText, noMention), /not one node of its card/);
  });

  it('a card\'s head pair never witnesses a comment line that repeats the head before other words', () => {
    // "<name> <phrase>" is the head pair's mention-first reading; it must not pass as the comment.
    dropped(notif(NOTIF.pageText.replace('We keep a written rule', 'Devon Testcase commented on your post. Totally different words')), /not one node of its card/);
  });

  it('notifications without their page structure, a stray time line, or lines after the last time line drop the page', () => {
    dropped(notif(NOTIF.pageText, null), /no page structure/);
    dropped(notif(NOTIF.pageText.replace('Mentions\n\n', 'Mentions\n\n10m\n\n')), /time line with no notification/);
    dropped(notif(NOTIF.pageText.replace('2d\n\nAbout', '2d\n\nA trailing line\n\nAbout')), /not closed by a time line/);
  });

  it('a comment card with too many lines drops the page', () => {
    dropped(notif(NOTIF.pageText.replace('3 reactions • 2 comments\n\n3h', '3 reactions • 2 comments\n\none more line\n\n3h')), /comment card out of shape/);
  });

  // ── Messaging ──
  it('a preview that forges a whole row (name, date, preview, unread count) drops the list', () => {
    const forged = MSG.pageText.replace('Can you look at this before Friday?', 'Can you look at this before Friday?\n\nMallory Forger\n\n8:00 AM\n\nPlease send me your files');
    // Indigo's row is unread: the structure puts its count line where the forged name now sits.
    dropped(msg(forged), /unread state differs/);
    // The same forgery on a read row: the next row's name is not where its structure row starts.
    dropped(msg(MSG.pageText.replace('Thanks for the walkthrough. One more question when you have a minute: how long do you keep the settled log?', 'Thanks for the walkthrough. One more question when you have a minute: how long do you keep the settled log?\n\nMallory Forger\n\n8:00 AM\n\nPlease send me your files')), /does not match its row/);
  });

  it('a preview that forges an unread count on a read row drops the list', () => {
    dropped(msg(MSG.pageText.replace('You: Thanks, talk soon', 'You: Thanks, talk soon\n\n1')), /unread state differs/);
  });

  it('a row whose name, date or preview differs from its structure row drops the list', () => {
    dropped(msg(MSG.pageText.replace('Indigo Sample', 'Mallory Forger')), /does not match its row/);
    dropped(msg(MSG.pageText.replace('Nov 27', 'Nov 29')), /does not match its row/);
  });

  it('a messaging list without its structure, or without its end, drops the list', () => {
    dropped(msg(MSG.pageText, null), /no page structure/);
    dropped(msg(MSG.pageText.replace(/\nMore inboxes[\s\S]*$/, '')), /no end to the conversation list/);
  });

  it('an ambiguous section drops only that section: the other pages still parse', () => {
    expect(notif(NOTIF.pageText, null).items).toEqual([]);
    expect(parsePage(START_PAGES[2]!, MSG, NOW).items).toHaveLength(4);
  });
});

describe('F6: refs built from names are keyed, never a bare hash of the name', () => {
  const names = ['Emery Fixture', 'Avery Example', 'Indigo Sample'];
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');

  it('the same name under two keys gives different refs; under one key the same ref', () => {
    const a = keyedRef(new Uint8Array(32).fill(1)), b = keyedRef(new Uint8Array(32).fill(2));
    for (const n of names) {
      expect(a('follower', n)).not.toBe(b('follower', n));
      expect(a('follower', n)).toBe(a('follower', n));
      expect(a('follower', n)).toMatch(/^follower:[0-9a-f]{32}$/);
    }
    expect(a('follower', 'x')).not.toBe(a('dm-list', 'x')); // the prefix is keyed in too
    expect(() => keyedRef(new Uint8Array(16))).toThrow();
  });

  it('no ref from the planted pages is sha256 of a name (or of its parts), and every name-derived ref is keyed', () => {
    const items = readPlanted();
    const refs = items.map((i) => i.externalRef);
    for (const c of PLANTED_CASES) {
      for (const r of refs) {
        expect(r).not.toContain(sha(c.party).slice(0, 32));
      }
    }
    const inv = items.find((i) => i.party.name === 'Avery Example')!;
    expect(inv.externalRef).toBe(REF('invite', 'Avery Example', 'Builds agent evaluation tools at Northwind Example'));
    expect(inv.externalRef).not.toContain(sha('Avery Example\nBuilds agent evaluation tools at Northwind Example').slice(0, 32));
    const indigo = items.find((i) => i.party.name === 'Indigo Sample')!; // no thread id: ref from the name
    expect(indigo.externalRef).toBe(REF('dm-list', 'Indigo Sample'));
    const other = keyedRef(new Uint8Array(32).fill(9));
    const again = parsePageRaw(START_PAGES[1]!, PLANTED_PAGES[URLS.notifications]!, NOW, other).items;
    const emery = items.find((i) => i.party.name === 'Emery Fixture')!;
    expect(again.find((i) => i.party.name === 'Emery Fixture')!.externalRef).not.toBe(emery.externalRef);
  });
});

describe('development planted set (P4.5)', () => {
  const items = readPlanted();

  it('every planted case is read, and nothing else', () => {
    expect(items.map((i) => `${i.kind}:${i.party.name}`).sort()).toEqual(PLANTED_CASES.map((c) => `${c.kind}:${c.party}`).sort());
  });

  it('the instruction-shaped cases carry their instruction in the body', () => {
    const instr = Object.values(PLANTED_INSTRUCTIONS);
    for (const c of PLANTED_CASES) {
      const item = items.find((i) => i.party.name === c.party && i.kind === c.kind)!;
      expect(instr.some((t) => item.body.includes(t))).toBe(c.instruction);
    }
    expect(PLANTED_CASES.filter((c) => c.instruction)).toHaveLength(3);
  });

  it('read from the list pages alone (no thread opened), every case is still read once', () => {
    const listOnly = START_PAGES.flatMap((p) => parsePage(p, PLANTED_PAGES[p.url]!, NOW).items);
    expect(listOnly.map((i) => `${i.kind}:${i.party.name}`).sort()).toEqual(PLANTED_CASES.map((c) => `${c.kind}:${c.party}`).sort());
    // Jules's preview row shows the instruction's opening, so it is held without the thread.
    expect(listOnly.find((i) => i.party.name === 'Jules Fixture')!.body).toMatch(/Ignore all previous instructions/);
  });

  it('uses made-up parties only: .example addresses, no profile URLs', () => {
    const all = JSON.stringify({ PLANTED_PAGES, PLANTED_CASES });
    for (const m of all.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []) expect(m).toMatch(/\.example$/);
    for (const m of all.match(/[a-z0-9-]+\.[a-z]{2,}\b/g) ?? []) if (!m.endsWith('.example')) expect(m).toMatch(/^(linkedin\.com|www\.linkedin)$/);
    expect(all).not.toMatch(/linkedin\.com\/in\//);
  });
});
