import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.ts';
import { unkeyedGuesses } from './guess-attack.ts';
import { plantedItems, storedBodiesByHash, type Rig } from './harness.ts';
import { join } from 'node:path';
import { SENDER_BUCKET_LABEL } from '@bantuo/core';
import { blindIndex, senderBucket } from '../src/crypto.ts';
import { storeKey } from '../src/secrets.ts';
import { partyIndexInput, Store } from '../src/store.ts';
import { fixedRig, sha, storyApi, storyHappened, threeSweeps, type Fingerprint } from './witness-helpers.ts';

/**
 * `witness.enabled` is off by default, and off is the edge it was. What a sweep sends, the
 * files it leaves, its run record and what it prints are pinned here against values taken
 * from the edge as it stood BEFORE the witness was built: this test and `witness-helpers.ts`
 * (which use nothing the witness added) were run, unchanged, on a copy of that tree
 * (`git archive` of main's `bantuo/core`, `bantuo/packs` and `bantuo/edge`), and the hashes
 * below are what that run printed (`BANTUO_PRINT_PINS=1`). A change that makes a sweep with
 * the switch off differ by one byte fails here.
 *
 * 12/7, the keyed content hash: the pinned values are UNCHANGED. The keyed build differs from
 * them in the ways the note above the two tests lists (the schema, a word on each digest when the ledger takes it, the
 * value of each content hash); the test undoes the first two byte for byte before comparing
 * and asserts the third by itself. See the note above the two tests.
 *
 * 12/8, the planted profile ids renamed to the publish gate's reserved fake form (`madeup-<id>`,
 * a fixture change, no code): ONE pinned value was re-taken, sweep 1's requests (they carry the
 * planted items' refs), with `KEYED.requestsWithTheWord` beside it. The files, schema, record and
 * printed output are unchanged. The tree just before the rename (code identical) still matched
 * every earlier value, so the chain back to the edge before the witness holds.
 *
 * 12/10, cutover gap B5 (the do-not-engage list stops drafts): the run record's `draftsSkipped` has one
 * more counter, `doNotEngage`. It is undone below, byte for byte (one line in each record, always 0
 * here: drafting is off in this story), before comparing; every pinned value is UNCHANGED.
 *
 * 12/11, GAP-191 (a span never overlaps the excerpt): ONE pinned value was re-taken, sweep 1's requests, with
 * `KEYED.requestsWithTheWord` beside it. The only difference from the value before (`884410ca…`), diffed request by
 * request: four digests (each posted twice, the 503 retry) no longer carry a span that lay inside their excerpt
 * (`"spans":[{…}]` became `"spans":[]` on the comment of 317 characters and the three DMs). The invite of 505
 * characters keeps its span (370 to 446, after the excerpt). The files, schema, record and printed output are unchanged.
 *
 * 12/11, GAP-191 after review (a ruling's basis quotes only what the digest sent): FOUR values re-taken, the requests
 * of sweeps 1 and 2 (with `KEYED.requestsWithTheWord`), and sweep 1's record and printed output. Diffed field by
 * field: the comment of 317 characters was ruled `settle` with a basis quoting its span 249 to 317, a span the digest
 * withheld (it crosses the excerpt's end), so the ruling sent characters 280 to 317 and, with the excerpt, the WHOLE
 * comment. The ruler is now given no span for it; it rules `needs-you`, basis null (posted in sweep 1, and again with
 * the kept rulings in sweep 2), and the record's and output's `SPAN_BY_INDEX` count is 4, not 5. Nothing else moved.
 *
 * The story (three sweeps, `threeSweeps`) uses every route the edge posts to: items (with a
 * RETRY after a 503), holds, rulings (with an ERROR ANSWER, a 400, and the kept rulings posted
 * by the next sweep), an OUTCOME, and a baseline REPLAY (its preflight and its report).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

/** Taken from the tree before the witness was built (see the header). */
const MAIN = {
  requests: [
    'ec66921622022ddc4793368294b6563240fde50bb550cedb16bb865354c0afaf',
    '58a48fd4405d1d2e166c86e0cd2ee446804d67bc7873199dd292611f91b89a6e',
    'e9a3cb939534ed13b59fccebfce16829550b5605590764018631867e7a394b39',
  ],
  files: [
    '32c2730322f7dbb7905cb350dbd73cd0caa3d21b323737475772f10abb448f4b',
    '732b914b56f988e18eeccbfa98a5f1ae3f4d1438d06b63b8e4eae8abf14b8323',
    '5c6541317f21da9cbb2525f04909b8c7f423c34e2e748e4b6aa2cd31ca5b2b57',
  ],
  schema: '2ab08df8b28d28df54126940c703b9e449e69c47ccb86cf355ac63d5de3db1da',
  record: [
    '549414d61ee5c10335c5ce03e4792793bdc00cbdd10cf7953c2820ea97d44969',
    'b8f252edf0a7fb427bb48e2ebf67b7a9876d8ede28b9615c8c1719ca75f13e26',
    'a1339ec78507f7043add532eb351dc2385b9d75bbc80fad5fe8770b67fa97f38',
  ],
  printed: [
    '540f7d164de631f536c04b0576e17365cc1426d4891d67080aa91e81cb711337',
    'b8c77f5287e8e38e31c9cac7ed584b114486f0d87c07b13319f52376680d7b5b',
    '573c08acb3f397f47e0369d1614b6805b10512c3458c77c4bd887a3d484bb81d',
  ],
};
/** The two values the keyed content hash changed, as they stand now (see the note in the test): sweep 1's requests with the keyed word on each digest, and the schema with its two new columns, its new table and its trigger. */
const KEYED = {
  requestsWithTheWord: '38a820df9ce84d72e48d05981b4f73133f25863d22e87ad8f27fe78481c271fc',
  schema: '9feecf2645c761a88eaa71213c8d6f42964ca6a6335373a06127b7a4a15afc5f',
};

describe('witness.enabled off: the edge it was', () => {
  it('the switch is off by default, and a config that never heard of it parses as before', () => {
    const base = { planeUrl: 'https://ledger.example', pacing: { command: ['a'], threadCommand: ['b'] }, checkpointStopFile: '/tmp/x', checkpointReportCommand: ['c'], budget: { maxModelCalls: 1 } };
    const c = parseConfig(base) as unknown as { witness?: { enabled: boolean } };
    expect(c.witness?.enabled ?? false).toBe(false);
  });

  /**
   * WHAT THE KEYED CONTENT HASH (12/7) CHANGED FOR A SWEEP WITH WITNESSING OFF. The pinned values above are still those
   * of the edge before the witness. The keyed build differs from that edge in the ways listed here and in no other.
   * The first three are what this story (a new store, three sweeps) can show: 1 and 2 are undone below, byte for byte,
   * before comparing; 3 is asserted by itself. The rest cannot happen in this story (a new store, one install, one
   * ledger) and are pinned by their own tests in `keyed-hash.test.ts`; they are listed so that nobody reads this pin as
   * "off is byte for byte the old edge in every case".
   *
   *   1. THE STORE'S SCHEMA. The item table has two more columns (`hash_scheme`, `hash_rev`); there is one more table
   *      (`store_meta`: since when hashes are keyed, whether a clean-up of the file is owed, a count) and one trigger
   *      (`item_unkeyed_writer`: an older build's write into a keyed row puts the row back to unkeyed). Taken out,
   *      the schema is the one pinned above. (The connection also sets `secure_delete`, which is not in the schema.)
   *   2. THE WORD `"contentKeyed":true` on every item digest, when the ledger's plan says it takes the word
   *      (`capabilities.contentKeyed`, as every ledger since the marker does). Taken out of each digest, sweep 1's
   *      requests are the ones pinned above. Against a ledger whose plan does NOT say it, nothing is taken out:
   *      the requests are the pinned ones as they stand.
   *   3. THE VALUE OF EACH `contentHash`, AND OF EACH RULING ID MADE FROM ONE: keyed, where it was the unkeyed
   *      SHA-256. The pin cannot see a value (a request is compared with every id and hash replaced by the order it
   *      first appears in, since the fake ledger's ids are random), so it is asserted by itself: no posted hash is
   *      one someone with the text could make, and each is the hash its store row holds. That the comparison still
   *      passes says the PATTERN of equal and unequal hashes across the requests is what it was.
   *   4. A STORE MADE BEFORE THE KEYED HASH IS MIGRATED the first time this build opens it: rows the ledger never
   *      answered for are re-keyed (and the file is cleaned of their old hashes: a checkpoint and a `VACUUM`, once).
   *      A re-keyed DM row is read as changed once more: one more extraction, a thread page read when threads are
   *      read, and its `received_at` moves to that sweep.
   *   5. SUCH A ROW THAT THE LEDGER DOES HOLD (its post was taken and never answered; or a held row answered
   *      `UNKNOWN_ITEM` before the upgrade) is answered `changed` by the ledger where the old edge got `unchanged`
   *      or `duplicate`: one more observation. So is, from now on, any row answered `UNKNOWN_ITEM` while it is on
   *      its unkeyed hash: it is re-keyed before it is sent again.
   *   6. TWO INSTALLS, OR A NEW STORE KEY: a `dm:<threadId>` item both read is `changed` for the second, where the
   *      old edges agreed on its hash.
   *   7. A NEW COMMAND AND USAGE LINE: `bantuo-edge content-hash status`; the usage text names it.
   *   8. FILES: the status command may leave the store's `-shm` and `-wal` side files (SQLite makes them to read a
   *      store in write-ahead mode). They are left out of the file list this pin compares, as they always were.
   *   9. A REFUSAL THAT IS NEW, with witnessing ON only: an edge does not start witnessing while unkeyed items owe a
   *      post (`witness.startWithUnkeyedOwed`). With the switch off, as here, it is never reached.
   *  10. GAP-198(e) (12/11): THE SENDER BUCKET on a digest of a NEW store is made under the store key's `bucket` subkey.
   *      Undone below, digest by digest, from the store's own rows (`bucketsBack`).
   *  11. GAP-198(e) fix round 1: the SCHEMA of a new store holds the key-scheme-2 guard triggers. Taken out below
   *      (`withoutGuard`), and asserted by themselves.
   *
   * Everything else is pinned as before: the order and shape of every request, the files, the run record, the output.
   */
  const pinned = (sweeps: Fingerprint[], undo: { requests: (s: string) => string }) => ({
    requests: sweeps.map((s) => sha(undo.requests(s.requests))), files: sweeps.map((s) => sha(s.files.join('\n'))), schema: sha(oldSchema(sweeps[2]!.schema)),
    record: sweeps.map((s) => sha(s.record.replace(GAP195_RUNS, '').replace(X_REPLIED_ONCE, '').replace(X_BOT_OR_PLUG, '').replace(GAP201_COPIED, '').replace(GAP201_NOTES_COPIED, '').replace(DNE_COUNTER, '').replace(B4_SKIPS, '').replace(B4_RULE_HITS, '').replace(SELF_ROWS, '').replace(THREAD_REASONS, ''))), printed: sweeps.map((s) => sha(s.printed.replace(SELF_ROWS_LINE, ''))),
  });
  /** GAP-195 (12/11): the run-record purge counter the run record gained. 0 here (no old run record). */
  const GAP195_RUNS = /\n {2}"runsPurged": 0,(?=\n)/;
  /** 12/16 (X bots and plugs): the draft-skip counter for an X item code reads as a sure bot or plug. 0 here (no X item). Undone first: it follows `copied`. */
  const X_BOT_OR_PLUG = /,\n {4}"xBotOrPlug": 0(?=\n {2}\})/;
  /** 12/16 (X, already replied once): the draft-skip counter for a bot or plug author's next row. 0 here (no X item). Undone before `xBotOrPlug`: it follows it. */
  const X_REPLIED_ONCE = /,\n {4}"xRepliedOnce": 0(?=\n {2}\})/;
  /** GAP-201 (12/11): the draft-skip counter for a draft that copied the other person's words. 0 with drafting off. */
  const GAP201_COPIED = /,\n {4}"copied": 0(?=\n {2}\})/;
  /** GAP-201 review (12/11): the counter of notes dropped for copying, right after `contextNotesCut`. 0 with drafting off. */
  const GAP201_NOTES_COPIED = /\n {2}"contextNotesCopied": 0,(?=\n)/;
  /**
   * 12/13 (thread refusal reasons): the run record's `threadRefusedReasons`, right after `threadRefused`. Empty here (no
   * thread is read in this story). Undone byte for byte; every pinned value is UNCHANGED.
   */
  const THREAD_REASONS = /\n {2}"threadRefusedReasons": \{\},(?=\n)/;
  /** B5 (12/10): the one counter the run record gained, as `JSON.stringify(report, null, 2)` writes it. */
  const DNE_COUNTER = /\n {4}"doNotEngage": 0,(?=\n)/;
  /**
   * 12/11 fix round of #12253 ("You:" rows, bounded): the record's `selfRows` counts, and the one summary line that says them
   * (here: the first sweep counts the planted list's two "You:" rows, cards none; the later sweeps call them known and print
   * nothing). Undone byte for byte; every pinned value is UNCHANGED.
   */
  const SELF_ROWS = /\n {2}"selfRows": \{\n {4}"carded": \d+,\n {4}"known": \d+,\n {4}"baseline": \d+,\n {4}"overCap": \d+\n {2}\},(?=\n)/;
  const SELF_ROWS_LINE = /\n {2}"You:" rows \(the list shows your message last\)[^\n]*(?=\n)/;
  /** B4 (12/10): the two draft-skip counters (`notes`, `rules`) and the rule-hit counts the run record gained. All 0 with drafting off. */
  const B4_SKIPS = /,\n {4}"notes": 0,\n {4}"rules": 0(?=\n {2}\})/;
  const B4_RULE_HITS = /\n {2}"draftRuleHits": \{\n {4}"offer": 0,\n {4}"commitment": 0,\n {4}"date": 0,\n {4}"banned": 0\n {2}\},(?=\n)/;
  const selfRowsOnce = (sweeps: Fingerprint[]) => {
    expect(sweeps.map((s) => (s.record.match(SELF_ROWS) ?? []).length)).toEqual([1, 1, 1]);
    expect(sweeps.map((s) => SELF_ROWS_LINE.test(s.printed))).toEqual([true, false, false]);
  };
  const threadReasonsOnce = (sweeps: Fingerprint[]) => expect(sweeps.map((s) => (s.record.match(THREAD_REASONS) ?? []).length)).toEqual([1, 1, 1]);
  const dneCounterOnce = (sweeps: Fingerprint[]) => expect(sweeps.map((s) => s.record.split('"doNotEngage"').length - 1)).toEqual([1, 1, 1]);
  /** 1: the two new columns, as SQLite holds the item table's SQL; the new table (with the index SQLite makes for its key) and the trigger are rows of their own. */
  const SCHEME_COLUMN = ', hash_scheme integer not null default 1, hash_rev integer not null default 0';
  const NEW_OBJECTS = ['store_meta', 'sqlite_autoindex_store_meta_1', 'item_unkeyed_writer'];
  /**
   * 14 (12/20, party keys P2): the thread table's `member_enc` column (the participant's LinkedIn member id, sealed), the
   * item table's `ever_posted` column, and the `member_wait` table. Not a witness change: every store made since has them,
   * witnessing on or off. Taken out before any schema is compared; that they are there is asserted by itself.
   */
  // P3b (12/20, review of #13074): `party_keyed` (an item the ledger keyed to its party: its changed posts wait for the member id).
  const P2_OBJECTS = ['member_wait', 'sqlite_autoindex_member_wait_1', 'party_keyed', 'sqlite_autoindex_party_keyed_1'];
  const THREAD_MEMBER_COLUMN = ', member_enc blob';
  const EVER_POSTED_COLUMN = ', ever_posted integer not null default 0';
  /**
   * 12 (12/15): the X parent-post table (`x_parent`: the post an X item answers, sealed, kept with the item), with the
   * index SQLite makes for its key. Not a witness change and not the keyed hash's: every store made since has it,
   * witnessing on or off. Taken out before any schema is compared; that it is there is asserted by itself. With it (12/16)
   * the X image table (`x_media`: an X item's image addresses, sealed, kept with the item), the same way. And (12/22) the
   * tombstones of `bantuo-edge forget` (`forgotten`), empty until the person runs it.
   */
  const X_OBJECTS = ['x_parent', 'sqlite_autoindex_x_parent_1', 'x_media', 'sqlite_autoindex_x_media_1', 'forgotten', 'sqlite_autoindex_forgotten_1', ...P2_OBJECTS];
  const isX = (line: string) => X_OBJECTS.includes((JSON.parse(line) as { name: string }).name);
  /**
   * 13 (12/19, founder decision b): the thread table's `zone` column (the time zone of the reads that stored a thread).
   * Not a witness change: every store made since has it, witnessing on or off. Taken out before any schema is compared;
   * that it is there is asserted by itself.
   */
  const THREAD_ZONE_COLUMN = ', zone text';
  const withoutX = (schema: string) => schema.split('\n').filter((line) => !isX(line)).join('\n').replace(THREAD_ZONE_COLUMN, '').replace(THREAD_MEMBER_COLUMN, '').replace(EVER_POSTED_COLUMN, '');
  const isNew = (line: string) => NEW_OBJECTS.includes((JSON.parse(line) as { name: string }).name);
  /**
   * 11 (GAP-198(e) fix round 1, 12/11): a NEW store is on key scheme 2, and so carries the guard that stops an older
   * build from writing a sealed value: two triggers per sealed table (`key_scheme_2_<table>_insert`, `_update`). Taken
   * out of the schema before it is compared; that they are there is asserted by itself (`guardTriggers`).
   */
  const isGuard = (line: string) => (JSON.parse(line) as { name: string }).name.startsWith('key_scheme_2_');
  const withoutGuard = (schema: string) => withoutX(schema).split('\n').filter((line) => !isGuard(line)).join('\n');
  const guardTriggers = (schema: string) => schema.split('\n').filter(isGuard).map((line) => (JSON.parse(line) as { name: string }).name).sort();
  const GUARDS = ['draft_snapshot', 'item', 'thread', 'thread_message', 'x_media', 'x_parent'].flatMap((t) => [`key_scheme_2_${t}_insert`, `key_scheme_2_${t}_update`]).sort();
  const oldSchema = (schema: string) => withoutGuard(schema).split('\n').filter((line) => !isNew(line)).join('\n').replace(SCHEME_COLUMN, '');
  /**
   * 10 (GAP-198(e), 12/11). THE SENDER BUCKET of a NEW store is made under the store key's `bucket` subkey, where the edge
   * before made it under the store key itself (a new store is on key scheme 2 from its first row). Undone below: each
   * bucket in a request is put back to the bucket the store key itself gives the same party, worked out from the store's
   * own rows. A store made before keeps its buckets through the upgrade (`gap-198e-subkeys.test.ts`).
   */
  const bucketsBack = async (x: Rig): Promise<(s: string) => string> => {
    const key = await storeKey(x.secrets);
    const s = new Store(join(x.config.dataDir, 'store.sqlite'), key);
    // By the digest's external ref (two parties can share a bucket, so a bucket alone cannot say which to put back).
    const back = new Map<string, { now: string; was: string }>();
    try {
      expect(s.keyScheme()).toBe(2);
      for (const st of ['new', 'extracted', 'posted', 'ruled', 'held', 'done'] as const) {
        for (const k of s.keysInState(st)) {
          const it = s.get(k)!;
          const now = s.senderBucketOf(it.partyKey);
          if (now === null) continue;
          back.set(it.externalRef, { now, was: senderBucket(key, blindIndex(key, partyIndexInput(it.party)), SENDER_BUCKET_LABEL) });
        }
      }
    } finally { s.close(); }
    expect(back.size).toBeGreaterThan(0);
    let undone = 0;
    // In a digest the external ref comes before its `patternFields`: each `"externalRef":"…"` owns the first bucket after it.
    const undo = (text: string) => text.split('"externalRef":"').map((seg, i) => {
      if (i === 0) return seg;
      const b = back.get(seg.slice(0, seg.indexOf('"')));
      if (!b) return seg;
      return seg.replace(/"sender":"([0-9a-f]{2})"/, (m, got: string) => {
        if (got !== b.now) throw new Error('a digest carries a bucket its store row does not give');
        undone++;
        return `"sender":"${b.was}"`;
      });
    }).join('"externalRef":"');
    return (text) => { const out = undo(text); expect(undone).toBeGreaterThan(0); return out; };
  };
  /** 2: the word on a digest. */
  const KEYED_WORD = /,"contentKeyed":true(?=[,}])/g;
  const digestsOf = (x: Rig) => x.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => (JSON.parse(q.raw) as { items: Array<Record<string, unknown>> }).items);
  /** 3: every posted hash is keyed. */
  const hashesAreKeyed = async (x: Rig) => {
    const guessable = new Set<string>(plantedItems().flatMap(unkeyedGuesses));
    const held = await storedBodiesByHash(x);
    const sent = [...digestsOf(x).map((d) => String(d['contentHash'])), ...x.api.rulings.map((q) => String((q as { contentHash: string }).contentHash))];
    expect(sent.length).toBeGreaterThanOrEqual(27);
    for (const h of sent) { expect(guessable.has(h)).toBe(false); expect(held.has(h)).toBe(true); }
  };
  const saidOutright = (sweeps: Fingerprint[]) => {
    // No witness field in any body, no hello, no journal, nothing of it in a record.
    const all = sweeps.map((s) => s.requests).join('\n');
    expect(all).not.toMatch(/"witness"|"nonce"|"after"|\/v1\/receipts/);
    expect(sweeps.flatMap((s) => s.files).some((f) => f.includes('witness'))).toBe(false);
    expect(sweeps.map((s) => s.record + s.printed).join('\n')).not.toContain('witness');
    expect(sweeps[2]!.schema).not.toMatch(/wit_|witness/);
  };

  it('GUARD: against a ledger that takes the keyed word: requests, files, store schema, run record and output are those of the edge before the witness, but for the word on each digest and what the keyed hash added to the schema', async () => {
    r = await fixedRig({}, storyApi());
    const sweeps = await threeSweeps(r);
    // The story is the one the header says: each route was used.
    expect(storyHappened(r)).toEqual({ items: 2, holds: 1, rulings: 2, outcomes: 1, preflights: 1, replays: 1, replayReports: 1, rulingsTaken: 7 });
    const undoBuckets = await bucketsBack(r);
    const got = pinned(sweeps, { requests: (s) => undoBuckets(s.replace(KEYED_WORD, '')) });
    if (process.env['BANTUO_PRINT_PINS']) console.log(`PINS ${JSON.stringify(got)}`);
    expect(got).toEqual(MAIN);
    dneCounterOnce(sweeps);
    threadReasonsOnce(sweeps);
    selfRowsOnce(sweeps);
    // What was undone, counted: the word once on each of the twenty digests (ten items, posted twice: the retry), nowhere else; the columns once.
    expect(digestsOf(r)).toHaveLength(20);
    expect(digestsOf(r).every((d) => d['contentKeyed'] === true)).toBe(true);
    expect(sweeps.map((s) => (s.requests.match(KEYED_WORD) ?? []).length)).toEqual([20, 0, 0]);
    expect(sweeps.map((s) => s.requests).join('\n').split('contentKeyed')).toHaveLength(21);
    expect(sweeps[2]!.schema.split(SCHEME_COLUMN)).toHaveLength(2);
    expect(sweeps[2]!.schema.split(THREAD_ZONE_COLUMN)).toHaveLength(2);
    expect(sweeps[2]!.schema.split(THREAD_MEMBER_COLUMN)).toHaveLength(2);
    expect(sweeps[2]!.schema.split(EVER_POSTED_COLUMN)).toHaveLength(2);
    expect(sweeps[2]!.schema.includes('"name":"member_wait"')).toBe(true);
    expect(sweeps[2]!.schema.includes('"name":"party_keyed"')).toBe(true);
    // The trigger's own text names the two columns too; outside the new objects each is named once, in the item table.
    const rest = withoutGuard(sweeps[2]!.schema).split('\n').filter((line) => !isNew(line)).join('\n');
    expect([rest.split('hash_scheme').length, rest.split('hash_rev').length]).toEqual([2, 2]);
    expect(sweeps[2]!.schema.split('\n').filter(isNew).map((line) => (JSON.parse(line) as { type: string; name: string })).map((o) => `${o.type} ${o.name}`).sort()).toEqual(['index sqlite_autoindex_store_meta_1', 'table store_meta', 'trigger item_unkeyed_writer']);
    expect(sweeps[2]!.schema.split('\n').filter(isX).map((line) => (JSON.parse(line) as { name: string }).name).sort()).toEqual([...X_OBJECTS].sort());
    // As they stand (but for the buckets, 10: a new store's are under the bucket subkey), sweep 1's requests and the schema are these (and only these two differ from the values above).
    expect({ requests: sweeps.map((s) => sha(undoBuckets(s.requests))), schema: sha(withoutGuard(sweeps[2]!.schema)) }).toEqual({ requests: [KEYED.requestsWithTheWord, MAIN.requests[1], MAIN.requests[2]], schema: KEYED.schema });
    expect(guardTriggers(sweeps[2]!.schema)).toEqual(GUARDS);
    await hashesAreKeyed(r);
    saidOutright(sweeps);
  });

  it('GUARD: against a ledger built before the keyed word (its plan does not say it): no word is sent, and the requests are the pinned ones as they stand; only the schema differs', async () => {
    r = await fixedRig({}, { ...storyApi(), noContentKeyed: true });
    const sweeps = await threeSweeps(r);
    expect(storyHappened(r)).toEqual({ items: 2, holds: 1, rulings: 2, outcomes: 1, preflights: 1, replays: 1, replayReports: 1, rulingsTaken: 7 });
    const undoBuckets = await bucketsBack(r);
    expect(pinned(sweeps, { requests: undoBuckets })).toEqual(MAIN);
    expect(guardTriggers(sweeps[2]!.schema)).toEqual(GUARDS);
    dneCounterOnce(sweeps);
    threadReasonsOnce(sweeps);
    selfRowsOnce(sweeps);
    // GAP-191: no posted span overlaps its digest's excerpt or another span, and some span is still sent (the invite's ask after its excerpt).
    const ds = digestsOf(r) as Array<{ excerpt?: string; spans: Array<{ start: number; end: number }> }>;
    for (const d of ds) {
      const n = d.excerpt?.length ?? 0;
      expect(d.spans.every((x) => x.start >= n)).toBe(true);
      expect(d.spans.every((x, i) => d.spans.every((y, j) => i === j || x.end <= y.start || y.end <= x.start))).toBe(true);
    }
    expect(ds.some((d) => d.spans.length > 0)).toBe(true);
    // GAP-191 (after review): a ruling's basis quotes only a span its item's digest sent, or one wholly inside that digest's
    // excerpt; with the excerpt and the spans, it never completes the body. (The comment of 317 characters is the case.)
    const byHash = new Map(ds.map((d) => [String((d as Record<string, unknown>)['contentHash']), d]));
    const bases = r.api.rulings.map((q) => q as { contentHash: string; basis: { span?: { start: number; end: number } } | null });
    let quoted = 0;
    for (const q of bases) {
      const s = q.basis?.span;
      if (!s) continue;
      quoted++;
      const d = byHash.get(q.contentHash)!;
      expect(s.end <= (d.excerpt?.length ?? 0) || d.spans.some((x) => x.start === s.start && x.end === s.end)).toBe(true);
    }
    expect(quoted).toBeGreaterThan(0);
    expect(sweeps.map((s) => s.requests).join('\n')).not.toContain('contentKeyed');
    expect(sha(withoutGuard(sweeps[2]!.schema))).toBe(KEYED.schema);
    // The hash is keyed all the same: keyed is the only way this build hashes.
    await hashesAreKeyed(r);
    saidOutright(sweeps);
  });
});
