import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SENDER_BUCKET_LABEL } from '@bantuo/core';
import { linkedin, linkedinPack, type ChannelPack, type PageRead, type RawParty } from '@bantuo/packs';
import { main } from '../src/cli.ts';
import { DO_NOT_ENGAGE } from '../src/checks.ts';
import { blindIndex, contentKey, edgeSubkey, EDGE_SUBKEY_INFO, open, refKey, senderBucket, storeKeys } from '../src/crypto.ts';
import { StoreRekeyRefused, upgradeStoreKeys, type StoreRekeySabotage } from '../src/rekey.ts';
import { MemorySecrets, SECRET, storeKey } from '../src/secrets.ts';
import { dayKey, partyIndexInput, SEALED_COLUMNS, seatMarkInput, Store, threadMessageIndexInput } from '../src/store.ts';
import { NO_RULES, rig, type Rig, type Scenario } from './harness.ts';

/**
 * GAP-198(e), the edge: per-job subkeys and the one-time, mapping-preserving upgrade of a store
 * made under the single store key. "The old store" here is a store of THIS build put on key
 * scheme 1 before its first row (`legacyStore`); the first describe pins that scheme 1 is, value
 * for value, what the build before wrote (the same inputs under the store key itself). Every name,
 * slug, id and message is made up. Every test marked GUARD was run with its guard taken out on
 * purpose and seen to fail (the table is in the PR).
 */

const L = linkedin;
type Pane = Parameters<typeof L.plantedThreadSearch>[0];
type Row = { name: string; date: string; preview: string; unread?: boolean };

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

const MESSAGING: ChannelPack = { ...linkedinPack, startPages: () => [L.START_PAGES[2]!] };
const INVITES: ChannelPack = { ...linkedinPack, startPages: () => [L.START_PAGES[0]!] };

function listRead(rows: Row[]): PageRead {
  const text = L.framed('', L.URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${L.PLANTED_FOOTER}`);
  let n = 1;
  const links = [L.node(0, 'main', n++), L.node(1, 'heading', n++, 'Messaging'), L.node(1, 'list', n++), ...rows.flatMap((x) => [
    L.node(2, 'listitem', n++), L.node(3, 'button', n++), L.node(4, 'generic', n++, x.name), L.node(4, 'generic', n++, x.date), L.node(4, 'generic', n++, L.cut(x.preview)),
    ...(x.unread ? [L.node(4, 'generic', n++, 'Unread messages')] : []),
  ])].join('\n');
  return { pageText: text, links, navigateResult: `Navigated to ${L.URLS.messaging}` };
}
const rowOf = (p: Pane): Row => { const last = p.messages[p.messages.length - 1]!; return { name: p.participant, date: last.time, preview: last.text.split('\n')[0]!, unread: true }; };
const pagesOf = (panes: Pane[]): NonNullable<Scenario['pages']> => ({
  [L.URLS.messaging]: listRead(panes.map(rowOf)),
  ...Object.fromEntries(panes.map((p) => [L.URLS.threadSearch(p.participant), L.plantedThreadSearch(p)])),
});
const pane = (name: string, slug: string, n: number, messages: Pane['messages']): Pane => ({ participant: name, slug, headline: `Works at Example ${n}`, threadId: `2-ZG5lLXRocmVhZC0${n}`, messages });

// Two conversations read on day 0. On day 1 each gets one new message, and the day-0 messages are then labelled YESTERDAY.
const day0 = {
  dne: pane('Madeup Rekeydne', 'madeup-rekeydne-198', 7, [
    { from: 'self', day: 'DEC 7', time: '10:10 AM', text: 'RK-DNE-SELF Thanks for the note last week.' },
    { from: 'other', day: 'TODAY', time: '1:01 AM', text: 'RK-DNE-1 Could you send me the deck before Friday?' },
  ]),
  // Party keys P2 (12/20): titled by a made-up member id, so the upgrade re-seals the thread's `member_enc` too.
  ctrl: pane('Madeup Rekeyctrl', 'ACoAAMadeUpMemberIdForRekeyCtrl01234567', 8, [
    { from: 'self', day: 'TODAY', time: '1:30 AM', text: 'RK-CTRL-SELF Happy to compare notes on review queues.' },
    { from: 'other', day: 'TODAY', time: '2:02 AM', text: 'RK-CTRL-1 Could we move the walkthrough to next week?' },
  ]),
};
const yesterday = (p: Pane): Pane => ({ ...p, messages: p.messages.map((m) => (m.day === 'TODAY' ? { ...m, day: 'YESTERDAY' } : m)) });
const day1 = {
  dne: { ...yesterday(day0.dne), messages: [...yesterday(day0.dne).messages, { from: 'other' as const, day: 'TODAY', time: '9:09 AM', text: 'RK-DNE-2 Any news on the deck?' }] },
  ctrl: { ...yesterday(day0.ctrl), messages: [...yesterday(day0.ctrl).messages, { from: 'other' as const, day: 'TODAY', time: '9:19 AM', text: 'RK-CTRL-2 Tuesday works for me too.' }] },
};
const DNE_ENTRY = `https://www.linkedin.com/in/${day0.dne.slug}/`;

const T0 = new Date(2026, 11, 14, 11, 0, 0); // local time: the day labels are read on this machine's calendar
const at = (hours: number) => () => new Date(T0.getTime() + hours * 3600e3);
/** The upgrade runs the NEXT calendar day (07:00), before that day's sweep: every `TODAY` it reads was another day's (the day must be recovered, not taken from the clock). */
const UPGRADE_AT = at(20);
const storeFile = (x: Rig) => join(x.config.dataDir, 'store.sqlite');

/** A store of this build on key scheme 1 before its first row: what every store made before GAP-198(e) is. */
async function legacyStore(x: Rig): Promise<void> {
  new Store(storeFile(x), await storeKey(x.secrets)).close();
  const db = new DatabaseSync(storeFile(x));
  try {
    db.prepare(`update store_meta set v = '1' where k = 'key_scheme'`).run();
    // A store the build before made never had the scheme-2 guard (fix round 1).
    for (const t of db.prepare(`select name from sqlite_master where type = 'trigger' and name like 'key_scheme_2_%'`).all() as Array<{ name: string }>) db.exec(`drop trigger ${t.name}`);
  } finally { db.close(); }
}
const schemeOf = (x: Rig) => {
  const db = new DatabaseSync(storeFile(x), { readOnly: true });
  try { return (db.prepare(`select v from store_meta where k = 'key_scheme'`).get() as { v: string }).v; } finally { db.close(); }
};
const cfgOf = (dne: string[] = [DNE_ENTRY]) => ({ reads: { maxPages: 3, maxThreads: 4 }, draft: { enabled: true, rules: NO_RULES }, doNotEngage: dne });

/** What the store SAYS, opened by the store itself: item identity, states, hashes, rulings, threads. Never raw bytes. */
async function logical(x: Rig) {
  const s = new Store(storeFile(x), await storeKey(x.secrets));
  try {
    const keys = [...new Set(['new', 'extracted', 'posted', 'ruled', 'held', 'done'].flatMap((st) => s.keysInState(st as never)))].sort();
    return keys.map((k) => {
      const it = s.get(k)!;
      const th = s.getThread(k);
      // A ruling's `draftFor` holds a MESSAGE KEY, which the upgrade moves to the new key: compared by the held message it names.
      const named = (h: string) => th?.messages.find((m) => m.hash === h)?.ord ?? 'no held message';
      const ruling = it.ruling && (it.ruling.draftFor ? { ...it.ruling, draftFor: { ...it.ruling.draftFor, hash: named(it.ruling.draftFor.hash) } } : it.ruling);
      return {
        key: k, itemId: it.itemId, state: it.state, contentHash: it.contentHash, externalRef: it.externalRef, party: it.party, body: it.body,
        ruling, extract: it.extract, partyKeyIsItsParty: s.partyKey(it.party) === it.partyKey, bucket: s.senderBucketOf(it.partyKey),
        thread: th && { threadId: th.threadId, participant: th.participant, href: th.participantHref, member: th.participantMemberId, summary: th.summary, readFor: th.readFor, messages: th.messages.map((m) => ({ ord: m.ord, text: m.text, time: m.time, day: m.day, gapBefore: m.gapBefore })) },
      };
    });
  } finally { s.close(); }
}
const digestsAfter = (x: Rig, from: number) => x.api.requests.slice(from).filter((q) => q.path === '/v1/items').flatMap((q) => (JSON.parse(q.raw) as { items: Array<{ externalRef: string; party: { name?: string }; triggerHits: string[] }> }).items);
const rulingsAfter = (x: Rig, from: number) => x.api.requests.slice(from).filter((q) => q.path === '/v1/rulings' && q.raw).flatMap((q) => (JSON.parse(q.raw) as { rulings: unknown[] }).rulings);
const drafterPrompts = (x: Rig) => x.log().filter((e) => e.kind === 'drafter').map((e) => e.prompt ?? '');

async function cli(x: Rig, argv: string[]) {
  const out: string[] = []; const err: string[] = [];
  const cfgFile = join(x.dir, 'edge-config.json');
  writeFileSync(cfgFile, JSON.stringify(x.config));
  const code = await main([...argv, '--config', cfgFile], { out: (s) => out.push(s), err: (s) => err.push(s), secrets: () => x.secrets, now: UPGRADE_AT });
  return { code, out: out.join(''), err: err.join('') };
}

/** Day 0 on a scheme-1 store: two conversations read, ruled and drafted (the DNE party's never drafted). */
async function legacyDay0(o: { dne?: string[] } = {}): Promise<Rig> {
  const x = await rig({ scenario: { pages: pagesOf([day0.dne, day0.ctrl]) }, config: cfgOf(o.dne) });
  await legacyStore(x);
  await x.run(MESSAGING, { now: at(0) });
  expect(schemeOf(x)).toBe('1');
  return x;
}

// ── Scheme 1 is the build before, value for value ─────────────────────────────────────────

describe('GAP-198(e): key scheme 1 is exactly the single key of the build before', () => {
  it('GUARD: on a scheme-1 store every index is the old HMAC under the store key itself and every sealed value opens under it; the inputs are the old literals', async () => {
    const K = Buffer.alloc(32, 3);
    const s = new Store(':memory:', K);
    // `:memory:` is new: scheme 2. The literals first: these are the strings the build before indexed.
    expect(partyIndexInput({ handle: ' Some  Handle ' } as RawParty)).toBe('h:some handle');
    expect(partyIndexInput({ name: 'A  Name' } as RawParty)).toBe('n:a name');
    expect(threadMessageIndexInput({ speaker: 'other', time: '1:01 AM', text: 'x' }, 'd:2026-12-14')).toBe('thread-message/v2\nother\nd:2026-12-14\n1:01 AM\nx');
    expect(seatMarkInput('tok')).toBe('seat-token\ntok');
    s.close();
    r = await legacyDay0();
    const key = await storeKey(r.secrets);
    const db = new DatabaseSync(storeFile(r), { readOnly: true });
    try {
      const items = db.prepare('select key, party_key, party_enc, body_enc from item').all() as Array<{ key: string; party_key: string; party_enc: Uint8Array; body_enc: Uint8Array }>;
      expect(items.length).toBe(2);
      for (const it of items) {
        const party = JSON.parse(open(key, it.party_enc, `${it.key}#party`)) as RawParty;
        expect(it.party_key).toBe(blindIndex(key, partyIndexInput(party)));
        expect(open(key, it.body_enc, `${it.key}#body`).length).toBeGreaterThan(0);
      }
      const msgs = db.prepare('select item_key, ord, speaker, hash, content_enc from thread_message').all() as Array<{ item_key: string; ord: number; speaker: string; hash: string; content_enc: Uint8Array }>;
      expect(msgs.length).toBe(4);
      for (const m of msgs) {
        const c = JSON.parse(open(key, m.content_enc, `${m.item_key}#thread-message#${m.ord}`)) as { time: string; text: string; day?: string };
        expect(m.hash).toBe(blindIndex(key, threadMessageIndexInput({ speaker: m.speaker as 'other', time: c.time, text: c.text }, dayKey(c.day, at(0)()))));
      }
    } finally { db.close(); }
    const s1 = new Store(storeFile(r), key);
    try { expect(s1.senderBucketOf('ab'.repeat(32))).toBe(senderBucket(key, 'ab'.repeat(32), SENDER_BUCKET_LABEL)); expect(s1.tokenMark('tok')).toBe(blindIndex(key, 'seat-token\ntok')); }
    finally { s1.close(); }
  });

  it('GUARD: a NEW store is on scheme 2 from its first row: nothing in it opens or matches under the store key itself', async () => {
    r = await rig({ scenario: { pages: pagesOf([day0.dne, day0.ctrl]) }, config: cfgOf() });
    await r.run(MESSAGING, { now: at(0) });
    expect(schemeOf(r)).toBe('2');
    const key = await storeKey(r.secrets);
    const k2 = storeKeys(key, 2);
    const db = new DatabaseSync(storeFile(r), { readOnly: true });
    try {
      for (const it of db.prepare('select key, party_key, party_enc from item').all() as Array<{ key: string; party_key: string; party_enc: Uint8Array }>) {
        expect(() => open(key, it.party_enc, `${it.key}#party`)).toThrow();
        const party = JSON.parse(open(k2.aead, it.party_enc, `${it.key}#party`)) as RawParty;
        expect(it.party_key).toBe(blindIndex(k2.party, partyIndexInput(party)));
        expect(it.party_key).not.toBe(blindIndex(key, partyIndexInput(party)));
      }
    } finally { db.close(); }
  });

  it('the subkeys: one per job, all different, none the store key, none the ref or content key (the HKDF salt keeps them apart)', () => {
    const K = Buffer.alloc(32, 9);
    const all = (Object.keys(EDGE_SUBKEY_INFO) as Array<keyof typeof EDGE_SUBKEY_INFO>).map((j) => edgeSubkey(K, j).toString('hex'));
    expect(new Set([...all, K.toString('hex'), refKey(K).toString('hex'), contentKey(K).toString('hex')]).size).toBe(all.length + 3);
    // A fixed vector, so a change of a label or the salt is seen (it would re-key every new store's values).
    expect(createHash('sha256').update(all.join('')).digest('hex').slice(0, 16)).toMatchInlineSnapshot(`"7fb20fcf4d72a721"`);
  });
});

// ── The upgrade ─────────────────────────────────────────────────────────────────────────────

describe('GAP-198(e): the one-time upgrade keeps every item, thread, ruling and DNE match', () => {
  it('GUARD: dry run prints counts and changes nothing; apply backs up, re-keys, and the next day\'s sweep finds ZERO new items, joins each thread on its held messages, keeps every ruling, and still never drafts for the DNE party', async () => {
    r = await legacyDay0();
    const before = await logical(r);
    expect(before.filter((i) => i.ruling !== null).length).toBe(2);
    expect(before.every((i) => i.partyKeyIsItsParty)).toBe(true);
    const ctrlDrafts = drafterPrompts(r).length;
    expect(ctrlDrafts).toBe(1); // the control only: the DNE party is never drafted

    const dry = await cli(r, ['store-key', 'upgrade', '--dry-run']);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain('DRY RUN: nothing was written');
    expect(dry.out).toContain('messages: 4 rebuilt, 0 wrapped');
    expect(dry.out).toContain('party keys: 2 rebuilt from the party, 0 wrapped');
    expect(schemeOf(r)).toBe('1');
    expect(await logical(r)).toEqual(before);

    const app = await cli(r, ['store-key', 'upgrade']);
    expect(app.code, app.err).toBe(0);
    expect(app.out).toContain('upgraded to key scheme 2');
    const backup = /Backup of the store as it was: (\S+)/.exec(app.out)![1]!;
    expect(existsSync(backup)).toBe(true);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(schemeOf(r)).toBe('2');
    // The store says exactly what it said: same items, ids, states, hashes, rulings, threads. Only the keys moved.
    const after = await logical(r);
    expect(after).toEqual(before);

    // Day 1: each conversation has one new message; the day-0 ones now say YESTERDAY.
    const from = r.api.requests.length;
    r.scenario.pages = pagesOf([day1.dne, day1.ctrl]);
    const rep = await r.run(MESSAGING, { now: at(24) });
    // Each thread was read again and joined on what it held: exactly ONE message added per thread, no gap.
    expect(rep.threadsRead).toBe(2);
    expect(rep.threadMessagesAdded).toBe(2);
    const later = await logical(r);
    for (const i of later) expect(i.thread!.messages.filter((m) => m.gapBefore)).toEqual([]);
    // No item came back as new: the two rows changed (a new last message) under the SAME external refs, nothing else.
    const posted = digestsAfter(r, from);
    expect(posted.map((d) => d.externalRef).sort()).toEqual(before.map((i) => i.externalRef).sort());
    expect(r.api.items.size).toBe(2);
    // The DNE party is still matched (from its sealed thread link): held, never drafted.
    expect(posted.find((d) => d.party.name === day0.dne.participant)!.triggerHits).toContain(DO_NOT_ENGAGE);
    expect(drafterPrompts(r).filter((p) => p.includes('RK-DNE'))).toEqual([]);
    expect(rulingsAfter(r, from).length).toBe(2);
    for (const i of later) expect(i.partyKeyIsItsParty).toBe(true);
  });

  it('control: with NO upgrade the same day-1 sweep adds exactly one message per thread (what the upgraded store must match)', async () => {
    r = await legacyDay0();
    r.scenario.pages = pagesOf([day1.dne, day1.ctrl]);
    const rep = await r.run(MESSAGING, { now: at(24) });
    expect(rep.threadsRead).toBe(2);
    expect(rep.threadMessagesAdded).toBe(2);
  });

  it('GUARD: the sender bucket of a party known before the upgrade is the bucket it had (pinned); a new party gets one under the bucket subkey', async () => {
    r = await legacyDay0();
    const before = await logical(r);
    expect((await cli(r, ['store-key', 'upgrade'])).code).toBe(0);
    const after = await logical(r);
    expect(after.map((i) => i.bucket)).toEqual(before.map((i) => i.bucket));
    const key = await storeKey(r.secrets);
    const s = new Store(storeFile(r), key);
    try {
      const fresh = s.partyKey({ name: 'Madeup Newcomer' } as RawParty);
      expect(s.senderBucketOf(fresh)).toBe(senderBucket(storeKeys(key, 2).bucket, fresh, SENDER_BUCKET_LABEL));
    } finally { s.close(); }
  });

  it('GUARD: the seat mark is carried over when the seat token is the one marked, so the edge still knows its seat', async () => {
    r = await legacyDay0();
    const key = await storeKey(r.secrets);
    const s = new Store(storeFile(r), key);
    s.enableWitness();
    s.setWitnessMeta('seatMark', s.tokenMark(r.token));
    s.close();
    expect((await cli(r, ['store-key', 'upgrade'])).out).toContain('seat mark: rewritten');
    const s2 = new Store(storeFile(r), key);
    try { expect(s2.witnessMeta('seatMark')).toBe(s2.tokenMark(r.token)); } finally { s2.close(); }
  });

  it('GUARD: running it twice is a no-op: the second says so and the store is unchanged', async () => {
    r = await legacyDay0();
    expect((await cli(r, ['store-key', 'upgrade'])).code).toBe(0);
    const once = await logical(r);
    const twice = await cli(r, ['store-key', 'upgrade']);
    expect(twice.code).toBe(0);
    expect(twice.out).toContain('already on key scheme 2');
    expect(await logical(r)).toEqual(once);
  });

  it('GUARD: a value that does not open rolls the whole upgrade back: still scheme 1, every row as it was', async () => {
    r = await legacyDay0();
    const before = await logical(r);
    const db = new DatabaseSync(storeFile(r));
    // One stored message's ciphertext damaged (its tag fails).
    db.prepare('update thread_message set content_enc = ? where rowid = (select max(rowid) from thread_message)').run(Buffer.alloc(40, 1));
    db.close();
    const out = await cli(r, ['store-key', 'upgrade']);
    expect(out.code).toBe(1);
    expect(out.err).toContain('The store was not changed');
    expect(schemeOf(r)).toBe('1');
    // Every other row still opens under the old key exactly as before.
    const db2 = new DatabaseSync(storeFile(r), { readOnly: true });
    try {
      const key = await storeKey(r.secrets);
      for (const it of db2.prepare('select key, party_enc from item').all() as Array<{ key: string; party_enc: Uint8Array }>) expect(() => open(key, it.party_enc, `${it.key}#party`)).not.toThrow();
    } finally { db2.close(); }
    expect(before.length).toBe(2);
  });

  it('GUARD: a failure AFTER every write rolls the whole upgrade back: still scheme 1, the store says what it said, every value opens under the old key', async () => {
    r = await legacyDay0();
    const before = await logical(r);
    const key = await storeKey(r.secrets);
    expect(() => upgradeStoreKeys(storeFile(r!), key, { now: UPGRADE_AT(), backupTo: join(r!.dir, 'bak.sqlite'), sabotage: { failAfterWrites: true } })).toThrow(StoreRekeyRefused);
    expect(schemeOf(r)).toBe('1');
    expect(await logical(r)).toEqual(before);
    const db = new DatabaseSync(storeFile(r), { readOnly: true });
    try {
      expect(db.prepare(`select 1 from sqlite_master where name = 'sender_pin'`).get()).toBeUndefined();
      for (const it of db.prepare('select key, party_enc from item').all() as Array<{ key: string; party_enc: Uint8Array }>) expect(() => open(key, it.party_enc, `${it.key}#party`)).not.toThrow();
    } finally { db.close(); }
  });

  it('refuses without a store key in the keychain (and never makes one)', async () => {
    r = await legacyDay0();
    const empty = new MemorySecrets({});
    const cfgFile = join(r.dir, 'edge-config.json');
    writeFileSync(cfgFile, JSON.stringify(r.config));
    const err: string[] = [];
    const code = await main(['store-key', 'upgrade', '--config', cfgFile], { out: () => undefined, err: (s) => err.push(s), secrets: () => empty });
    expect(code).toBe(1);
    expect(err.join('')).toContain('no store key in the keychain');
    expect(await empty.get(SECRET.storeKey)).toBeNull();
  });
});

// ── Fix round 1: an older build cannot write an upgraded (or new) store ──────────────────────────

/** A connection of an OLDER build: plain SQLite, without the function only this build registers. */
const olderBuild = (x: Rig) => new DatabaseSync(storeFile(x));
const REFUSED = /no such function: bantuo_store_key_scheme_2_build_required/;
/** What an older build writes on its next sweep: a new item, a changed item re-sealed, a new thread message, a thread re-sealed. */
function olderWrites(db: DatabaseSync): Array<() => unknown> {
  const blob = Buffer.alloc(40, 7);
  return [
    () => db.prepare(`insert into item (key, channel, kind, external_ref, deep_link, thread_ref, manifest_hash, party_key, party_enc, body_enc, content_hash, received_at, first_seen, last_seen, state, item_id, flags)
      values ('linkedin|older-1', 'linkedin', 'dm', 'older-1', 'x', null, 'm', ?, ?, ?, ?, 't', 't', 't', 'new', null, '{}')`).run('ab'.repeat(32), blob, blob, 'cd'.repeat(32)),
    () => db.prepare('update item set party_enc = ?, body_enc = ? where rowid = (select min(rowid) from item)').run(blob, blob),
    () => db.prepare(`insert into thread_message (item_key, ord, speaker, hash, gap_before, content_enc) values ((select min(item_key) from thread), 999, 'other', ?, 0, ?)`).run('ef'.repeat(32), blob),
    () => db.prepare('update thread set participant_enc = ? where rowid = (select min(rowid) from thread)').run(blob),
  ];
}

describe('GAP-198(e) fix round 1: the refusal is in the store itself', () => {
  it('GUARD: after the upgrade an older build cannot write a sealed value (each write is refused, nothing lands); a write that seals nothing still works', async () => {
    r = await legacyDay0();
    const before = await logical(r);
    expect((await cli(r, ['store-key', 'upgrade'])).code).toBe(0);
    // The older build is the FIRST to open the store after the upgrade: the upgrade itself must have put the guard in
    // (a later open by this build would add it too, too late).
    const db = olderBuild(r);
    try {
      for (const w of olderWrites(db)) expect(w).toThrow(REFUSED);
      // A write of a state or a time seals nothing and cannot mix keys: not guarded.
      expect(() => db.prepare(`update item set last_seen = last_seen`).run()).not.toThrow();
    } finally { db.close(); }
    expect(await logical(r)).toEqual(before);
  });

  it('GUARD: a NEW store (scheme 2 from its first row) is guarded the same way', async () => {
    r = await rig({ scenario: { pages: pagesOf([day0.dne, day0.ctrl]) }, config: cfgOf() });
    await r.run(MESSAGING, { now: at(0) });
    const db = olderBuild(r);
    try { for (const w of olderWrites(db)) expect(w).toThrow(REFUSED); } finally { db.close(); }
  });

  it('a store BEFORE the upgrade (scheme 1) has no guard: the build before keeps running on it', async () => {
    r = await legacyDay0();
    const db = olderBuild(r);
    try { for (const w of olderWrites(db)) expect(w).not.toThrow(); } finally { db.close(); }
  });

  it('GUARD: the way back works with the guard in place: the backup the upgrade PRINTS, restored, is the scheme-1 store with no guard; the build before writes it and this build reads it as before', async () => {
    r = await legacyDay0();
    const before = await logical(r);
    const out = await cli(r, ['store-key', 'upgrade']);
    const backup = /Backup of the store as it was: (\S+)/.exec(out.out)![1]!;
    // The runbook's rollback: the side files removed, the printed backup copied over the store.
    for (const f of [`${storeFile(r)}-wal`, `${storeFile(r)}-shm`]) rmSync(f, { force: true });
    copyFileSync(backup, storeFile(r));
    expect(schemeOf(r)).toBe('1');
    const db = olderBuild(r);
    try {
      expect(db.prepare(`select count(*) as n from sqlite_master where type = 'trigger' and name like 'key_scheme_2_%'`).get()).toEqual({ n: 0 });
      expect(() => db.prepare('update item set last_seen = last_seen').run()).not.toThrow();
    } finally { db.close(); }
    expect(await logical(r)).toEqual(before);
  });
});

describe('GAP-198(e) follow-up L2: the guard covers every sealed column there is', () => {
  it('GUARD: a schema walk of a store with every table (witnessing on): every sealed column (`*_enc`) is in SEALED_COLUMNS, every listed column exists, and each sealed table has both guard triggers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bantuo-198e-walk-'));
    const file = join(dir, 'store.sqlite');
    const s = new Store(file, Buffer.alloc(32, 4));
    s.enableWitness();
    s.close();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const tables = (db.prepare(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).all() as Array<{ name: string }>).map((t) => t.name);
      const colsOf = (t: string) => (db.prepare(`pragma table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
      const sealed: Record<string, string[]> = {};
      for (const t of tables) { const c = colsOf(t).filter((x) => x.endsWith('_enc')); if (c.length > 0) sealed[t] = c; }
      // Every sealed column is listed under its table.
      for (const [t, cols] of Object.entries(sealed)) for (const c of cols) expect(SEALED_COLUMNS[t] ?? [], `${t}.${c}`).toContain(c);
      // Nothing listed is stale: every listed table and column exists.
      for (const [t, cols] of Object.entries(SEALED_COLUMNS)) for (const c of cols) expect(colsOf(t), `${t}.${c}`).toContain(c);
      // Every sealed table has both triggers.
      const triggers = (db.prepare(`select name from sqlite_master where type = 'trigger' and name like 'key_scheme_2_%'`).all() as Array<{ name: string }>).map((t) => t.name);
      for (const t of Object.keys(sealed)) expect(triggers).toEqual(expect.arrayContaining([`key_scheme_2_${t}_insert`, `key_scheme_2_${t}_update`]));
      expect(Object.keys(sealed).sort()).toEqual(['draft_snapshot', 'item', 'thread', 'thread_message', 'witness_pending', 'x_media', 'x_parent']);
    } finally { db.close(); }
  });
});

// ── Sabotage rows: each step taken out, and the test that sees it ─────────────────────────────

describe('GAP-198(e) sabotage: each identity-keeping step is load-bearing', () => {
  async function upgradedWith(sabotage: StoreRekeySabotage) {
    r = await legacyDay0();
    upgradeStoreKeys(storeFile(r), await storeKey(r.secrets), { now: UPGRADE_AT(), backupTo: join(r.dir, 'bak.sqlite'), sabotage });
  }

  it('skipping the message re-index: the next read no longer joins its held messages (it would store the conversation again)', async () => {
    await upgradedWith({ skipMessages: true, skipCheck: true });
    r!.scenario.pages = pagesOf([day1.dne, day1.ctrl]);
    const rep = await r!.run(MESSAGING, { now: at(24) });
    expect(rep.threadMessagesAdded).not.toBe(2);
  });

  it('skipping the party-key re-index: a stored party key is no longer its party\'s (first-of-kind and seen-before would break)', async () => {
    await upgradedWith({ skipPartyKeys: true, skipCheck: true });
    expect((await logical(r!)).some((i) => !i.partyKeyIsItsParty)).toBe(true);
  });

  it('the invitations page too: party keys of invites are rebuilt, and the next sweep posts nothing new', async () => {
    r = await rig({ config: { reads: { maxPages: 3, maxThreads: 0 } } });
    await legacyStore(r);
    await r.run(INVITES, { now: at(0) });
    const before = await logical(r);
    expect(before.length).toBeGreaterThan(0);
    expect((await cli(r, ['store-key', 'upgrade'])).code).toBe(0);
    expect(await logical(r)).toEqual(before);
    const from = r.api.requests.length;
    await r.run(INVITES, { now: at(3) });
    expect(digestsAfter(r, from)).toEqual([]);
  });
});

