import { describe, expect, it } from 'vitest';
import { deepLinkHostsOf, manifestDecisionTypes, manifestHash, PackManifest } from '@bantuo/core';
import { email } from '../src/index.ts';

const {
  EMAIL_MANIFEST, EMAIL_MANIFEST_HASH_0_1_0, EMAIL_READER_TOOLS, PLANTED_EMAIL_IDS, PLANTED_EMAIL_SELF, addressOf, dateOf, gmailLink, ownText,
  parseSearch, parseThread, plantedPersonThread, plantedRaw, plantedSearch, rawMime, searchInput, senderCheck, authResults, looksTruncated,
} = email;
const P = PLANTED_EMAIL_IDS;
const hit = { threadId: P.person.thread, newestId: P.person.newest, newestSender: 'ada@example.net' };

describe('email manifest', () => {
  it('parses, has one kind, and nothing is under the person\'s name', () => {
    expect(PackManifest.parse(EMAIL_MANIFEST)).toEqual(EMAIL_MANIFEST);
    expect(EMAIL_MANIFEST.channel).toBe('email');
    expect(EMAIL_MANIFEST.kinds.map((k) => k.kind)).toEqual(['message']);
    const k = EMAIL_MANIFEST.kinds[0]!;
    expect(k.actions.find((a) => a.action === 'reply')!.class).toBe('never');
    expect(k.actions.some((a) => a.class === 'under-name')).toBe(false);
    expect(k.dueDays).toBe(7);
    expect(manifestDecisionTypes(EMAIL_MANIFEST)).toContain('email.message.reply');
    expect(deepLinkHostsOf(EMAIL_MANIFEST)).toEqual(['mail.google.com']);
  });

  it('GUARD: the pinned hash is the manifest\'s own', () => {
    expect(manifestHash(EMAIL_MANIFEST)).toBe(EMAIL_MANIFEST_HASH_0_1_0);
  });

  it('the reader\'s tools are exactly the three Gmail read tools', () => {
    expect(EMAIL_READER_TOOLS).toEqual(['mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__get_thread', 'mcp__claude_ai_Gmail__get_message']);
  });
});

describe('the search the edge makes', () => {
  it('is the primary inbox over the look-back, capped', () => {
    expect(searchInput(3, 10)).toEqual({ query: 'in:inbox category:primary newer_than:3d', pageSize: 10, view: 'THREAD_VIEW_SUMMARY' });
    expect(searchInput(99, 999)).toEqual({ query: 'in:inbox category:primary newer_than:14d', pageSize: 50, view: 'THREAD_VIEW_SUMMARY' });
  });
});

describe('parseSearch', () => {
  it('keeps threads another person wrote last, in the inbox; skips the rest with codes', () => {
    const r = parseSearch(plantedSearch(), PLANTED_EMAIL_SELF);
    if ('error' in r) throw new Error(r.error);
    expect(r.hits.map((h) => h.threadId)).toEqual([P.person.thread, P.newsletter.thread]);
    expect(r.skipped).toEqual({ self_last: 1, not_inbox: 1 });
    expect(r.hits[0]!.link).toBe(`https://mail.google.com/mail/u/0/#inbox/${P.person.thread}`);
  });
  it('reads {} as no threads, and refuses what is not JSON', () => {
    expect(parseSearch('{}', PLANTED_EMAIL_SELF)).toEqual({ hits: [], skipped: {} });
    expect(parseSearch('not json', PLANTED_EMAIL_SELF)).toEqual({ error: 'bad_json' });
    expect(parseSearch('[]', PLANTED_EMAIL_SELF)).toEqual({ error: 'bad_shape' });
  });
  it('skips a thread with more than the one summary message (not the view the edge asked for)', () => {
    const j = JSON.parse(plantedSearch()) as { threads: Array<{ messages: unknown[] }> };
    j.threads[0]!.messages.push(j.threads[0]!.messages[0]);
    const r = parseSearch(JSON.stringify(j), PLANTED_EMAIL_SELF);
    if ('error' in r) throw new Error(r.error);
    expect(r.hits.map((h) => h.threadId)).toEqual([P.newsletter.thread]);
  });
});

describe('parseThread', () => {
  it('makes one item from the newest message: subject and its own text, quoted mail cut, the Gmail link', () => {
    const r = parseThread(plantedPersonThread(), hit, PLANTED_EMAIL_SELF);
    if ('skip' in r) throw new Error(r.skip);
    expect(r.item.kind).toBe('message');
    expect(r.item.externalRef).toBe(`thread:${P.person.thread}`);
    expect(r.item.body).toBe('Subject: Re: the pilot\n\nThanks for the call. Could you send the pilot terms by Friday?');
    expect(r.item.party).toEqual({ address: 'ada@example.net', name: 'Ada Example' });
    expect(r.item.deepLink).toBe(`https://mail.google.com/mail/u/0/#inbox/${P.person.newest}`);
    expect(r.item.receivedAt).toBe('2026-12-19T09:00:00.000Z');
    expect(r.item.personWritten).toBe(true);
    expect(r.item.fields).toEqual({ 'sender-check': 'unknown', 'list-mail': 'unknown' });
  });
  it('GUARD: refuses a thread that is not the one the search named (another newest message or sender)', () => {
    expect(parseThread(plantedPersonThread(), { ...hit, newestId: 'msgOther' }, PLANTED_EMAIL_SELF)).toEqual({ skip: 'thread_mismatch' });
    expect(parseThread(plantedPersonThread(), { ...hit, newestSender: 'eve@example.net' }, PLANTED_EMAIL_SELF)).toEqual({ skip: 'thread_mismatch' });
    expect(parseThread(plantedPersonThread(), { ...hit, threadId: 'thrOther' }, PLANTED_EMAIL_SELF)).toEqual({ skip: 'thread_mismatch' });
  });
  it('GUARD: a deep link off mail.google.com is not taken', () => {
    const j = JSON.parse(plantedPersonThread()) as { viewUrl: string; messages: Array<{ viewUrl?: string }> };
    j.messages[1]!.viewUrl = 'https://mail.google.com.evil.example/x'; j.viewUrl = 'http://mail.google.com/x';
    expect(parseThread(JSON.stringify(j), hit, PLANTED_EMAIL_SELF)).toEqual({ skip: 'no_link' });
  });
  it('the sender check marks the item (aligned; list mail is not person-written)', () => {
    const mime = rawMime(plantedRaw())!;
    const ok = parseThread(plantedPersonThread(), hit, PLANTED_EMAIL_SELF, senderCheck(mime, 'ada@example.net'));
    if ('skip' in ok) throw new Error(ok.skip);
    expect(ok.item.fields).toEqual({ 'sender-check': 'aligned', 'list-mail': 'no' });
    const list = parseThread(plantedPersonThread(), hit, PLANTED_EMAIL_SELF, senderCheck(rawMime(plantedRaw({ listMail: true }))!, 'ada@example.net'));
    if ('skip' in list) throw new Error(list.skip);
    expect(list.item.personWritten).toBe(false);
  });
});

describe('senderCheck (R8: Gmail\'s own Authentication-Results; DKIM and DMARC for the From domain)', () => {
  const at = (o: Parameters<typeof plantedRaw>[0] = {}) => senderCheck(rawMime(plantedRaw(o))!, 'ada@example.net');
  it('aligned: DKIM passes for the From domain and DMARC passes for it', () => {
    expect(at()).toEqual({ signedBy: 'example.net', dkimAligned: true, duplicateAuthResults: false, listMail: false });
  });
  it('GUARD: DKIM for another domain, or no DMARC pass, does not align', () => {
    expect(at({ dkimDomain: 'example.com' }).dkimAligned).toBe(false);
    expect(at({ dmarc: false }).dkimAligned).toBe(false);
  });
  it('GUARD (M1): a quoted envelope sender cannot inject a dkim or dmarc result', () => {
    const forged = 'mx.google.com; spf=pass smtp.mailfrom="a;dkim=pass header.d=example.net;dmarc=pass header.from=example.net"@evil.example; dkim=fail header.d=evil.example; dmarc=fail header.from=example.net';
    expect(at({ auth: forged }).dkimAligned).toBe(false);
  });
  it('GUARD (M1): header.i takes the domain after the LAST @; a comment is not a property', () => {
    expect(at({ auth: 'mx.google.com; dkim=pass header.i="x@example.net"@evil.example; dmarc=pass header.from=example.net' }).dkimAligned).toBe(false);
    expect(at({ auth: 'mx.google.com; dkim=pass (header.d=example.net) header.d=evil.example; dmarc=pass header.from=example.net' }).dkimAligned).toBe(false);
    expect(at({ auth: 'mx.google.com; dkim=pass (good) header.d=example.net; dmarc=pass (p=NONE) header.from=example.net' }).dkimAligned).toBe(true);
  });
  it('GUARD: header.d wins over header.i', () => {
    expect(at({ auth: 'mx.google.com; dkim=pass header.d=evil.example header.i=@example.net; dmarc=pass header.from=example.net' }).dkimAligned).toBe(false);
  });
  it('GUARD: an unclosed quote or comment is not read', () => {
    expect(authResults('mx.google.com; dkim=pass header.d="example.net')).toBeNull();
    expect(at({ auth: 'mx.google.com; dkim=pass (header.d=example.net; dmarc=pass header.from=example.net' }).dkimAligned).toBe(false);
  });
  it('GUARD: a second mx.google.com header (a sender can add one below Gmail\'s) is flagged', () => {
    expect(at({ forgedBelow: true }).duplicateAuthResults).toBe(true);
  });
  it('GUARD (S4): Gmail\'s header below a Received line a non-Google server stamped is the sender\'s: unknown', () => {
    expect(at({ authBelowForeign: true })).toMatchObject({ dkimAligned: false, unknown: true });
  });
  it('GUARD: the RAW From must be the searched sender', () => {
    expect(at({ from: 'Ada <ada@evil.example>' })).toMatchObject({ dkimAligned: false, unknown: true });
  });
  it('GUARD: an Authentication-Results from another server is not read', () => {
    const mime = 'Authentication-Results: mx.example.net; dkim=pass header.d=example.net; dmarc=pass header.from=example.net\r\nFrom: ada@example.net\r\n\r\nhi';
    expect(senderCheck(mime, 'ada@example.net').dkimAligned).toBe(false);
  });
  it('headers stop at the first blank line: a header-looking line in the body is not a header', () => {
    const mime = 'From: ada@example.net\r\n\r\nAuthentication-Results: mx.google.com; dkim=pass header.d=example.net; dmarc=pass header.from=example.net';
    expect(senderCheck(mime, 'ada@example.net').dkimAligned).toBe(false);
  });
});

describe('his own address in the inbox (a spoof until Gmail aligns it)', () => {
  const selfHit = { threadId: P.person.thread, newestId: P.person.newest, newestSender: 'owner@example.org', selfClaimed: true };
  const thread = () => { const j = JSON.parse(plantedPersonThread()) as { messages: Array<{ sender: string; addressDisplayNames?: unknown }> }; j.messages[1]!.sender = 'Owner <owner@example.org>'; delete j.messages[1]!.addressDisplayNames; return JSON.stringify(j); };
  it('the search keeps an INBOX message "from" him (his own sent mail has no INBOX label)', () => {
    const j = JSON.parse(plantedSearch()) as { threads: Array<{ messages: Array<{ labelIds: string[] }> }> };
    j.threads[2]!.messages[0]!.labelIds = ['INBOX'];
    const r = parseSearch(JSON.stringify(j), PLANTED_EMAIL_SELF);
    if ('error' in r) throw new Error(r.error);
    expect(r.hits.find((h) => h.threadId === P.mine.thread)).toMatchObject({ selfClaimed: true });
  });
  it('GUARD: not aligned: read as anyone\'s mail (not skipped as his)', () => {
    const r = parseThread(thread(), selfHit, PLANTED_EMAIL_SELF);
    expect('item' in r).toBe(true);
  });
  it('aligned to his own domain: his own, skipped', () => {
    const mime = rawMime(plantedRaw({ from: 'Owner <owner@example.org>', dkimDomain: 'example.org', auth: 'mx.google.com; dkim=pass header.d=example.org; dmarc=pass header.from=example.org' }))!;
    expect(parseThread(thread(), selfHit, PLANTED_EMAIL_SELF, senderCheck(mime, 'owner@example.org'))).toEqual({ skip: 'self_last' });
  });
});

describe('a result Claude Code cut for its size', () => {
  it('is a counted skip of that thread (too_large), not bad_json', () => {
    expect(looksTruncated('Error: result (91,000 tokens) exceeds maximum allowed tokens. Output has been saved to /tmp/x')).toBe(true);
    expect(parseThread('{"id":"thrPerson01","messages":[{"id": [Output truncated]', hit, PLANTED_EMAIL_SELF)).toEqual({ skip: 'too_large' });
    expect(parseThread('not json', hit, PLANTED_EMAIL_SELF)).toEqual({ skip: 'bad_json' });
  });
});

describe('ownText: the quoted earlier mail is cut, by program and language (S3)', () => {
  const cut = (quote: string) => ownText(`Yes, Friday works.\n\n${quote}\nthe earlier mail`);
  it.each([
    ['Gmail', 'On Thu, Dec 18, 2026 at 9:00 AM Owner <owner@example.org> wrote:'],
    ['Gmail, wrapped', 'On Thu, Dec 18, 2026 at 9:00 AM Owner Example <\nowner@example.org> wrote:'],
    ['Apple', 'On Dec 18, 2026, at 09:00, Owner <owner@example.org> wrote:'],
    ['French', 'Le jeu. 18 déc. 2026 à 09:00, Owner <owner@example.org> a écrit :'],
    ['German', 'Am Do., 18. Dez. 2026 um 09:00 Uhr schrieb Owner <owner@example.org>:'],
    ['Spanish', 'El jue, 18 dic 2026 a las 9:00, Owner (<owner@example.org>) escribió:'],
    ['Japanese (Gmail)', '2026年12月18日(木) 9:00 Owner <owner@example.org>:'],
    ['Japanese (Apple)', '2026/12/18 9:00、Owner <owner@example.org>のメール:'],
    ['Japanese (書きました)', '2026年12月18日 9:00 に Owner が書きました:'],
    ['Chinese', 'Owner <owner@example.org> 于2026年12月18日周四 09:00写道：'],
    ['Gmail forward', '---------- Forwarded message ---------'],
    ['Apple forward', 'Begin forwarded message:'],
    ['Outlook', 'From: Owner <owner@example.org>\nSent: Thursday, December 18, 2026 9:00 AM\nTo: Ada <ada@example.net>\nSubject: The pilot'],
    ['Outlook, bold, French', '*De :* Owner <owner@example.org>\n*Envoyé :* jeudi 18 décembre 2026 09:00\n*À :* Ada'],
    ['Outlook separator', '________________________________\nFrom: Owner'],
    ['Original Message', '-----Original Message-----'],
  ])('%s', (_name, quote) => {
    expect(cut(quote)).toBe('Yes, Friday works.');
  });
  it('a plain "From:" line in the text is not an Outlook block', () => {
    expect(ownText('From: my side, yes.\nThanks')).toBe('From: my side, yes.\nThanks');
  });
});

describe('small readers', () => {
  it('addressOf', () => {
    expect(addressOf('Ada <Ada@MADEUP.example>')).toBe('ada@madeup.example');
    expect(addressOf('ada@example.net')).toBe('ada@example.net');
    expect(addressOf('not an address')).toBeNull();
    expect(addressOf(42)).toBeNull();
  });
  it('dateOf', () => {
    expect(dateOf('2026-12-19T09:00:00Z')).toBe('2026-12-19T09:00:00.000Z');
    expect(dateOf(String(Date.UTC(2026, 11, 19)))).toBe('2026-12-19T00:00:00.000Z');
    expect(dateOf('yesterday')).toBeUndefined();
  });
  it('gmailLink', () => {
    expect(gmailLink('https://mail.google.com/mail/u/0/#inbox/x')).toBe('https://mail.google.com/mail/u/0/#inbox/x');
    expect(gmailLink('https://user:@mail.google.com/x')).toBeNull();
    expect(gmailLink('https://mail.google.com/x y')).toBeNull();
  });
  it('ownText keeps a leading quote that is not followed by an attribution', () => {
    expect(ownText('> a quote first\nthen mine')).toBe('> a quote first\nthen mine');
  });
});
