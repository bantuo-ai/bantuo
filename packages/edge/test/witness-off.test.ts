import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.ts';
import { unkeyedGuesses } from './guess-attack.ts';
import { plantedItems, storedBodiesByHash, type Rig } from './harness.ts';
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
 * The story (three sweeps, `threeSweeps`) uses every route the edge posts to: items (with a
 * RETRY after a 503), holds, rulings (with an ERROR ANSWER, a 400, and the kept rulings posted
 * by the next sweep), an OUTCOME, and a baseline REPLAY (its preflight and its report).
 */

let r: Rig | undefined;
afterEach(async () => { await r?.close(); r = undefined; });

/** Taken from the tree before the witness was built (see the header). */
const MAIN = {
  requests: [
    '884410ca7e89b73e22272ee0291c786ac6e8969498e17bb82c4a3155aff70329',
    '628794206de2aada055618c9197d2853d01718a0676bb0dc0d10f162252d337c',
    'e9a3cb939534ed13b59fccebfce16829550b5605590764018631867e7a394b39',
  ],
  files: [
    '32c2730322f7dbb7905cb350dbd73cd0caa3d21b323737475772f10abb448f4b',
    '732b914b56f988e18eeccbfa98a5f1ae3f4d1438d06b63b8e4eae8abf14b8323',
    '5c6541317f21da9cbb2525f04909b8c7f423c34e2e748e4b6aa2cd31ca5b2b57',
  ],
  schema: '2ab08df8b28d28df54126940c703b9e449e69c47ccb86cf355ac63d5de3db1da',
  record: [
    'cc61152633a748f30660380b96a5ff48a3a37fe4c91676e143e5a12185af5f4a',
    'b8f252edf0a7fb427bb48e2ebf67b7a9876d8ede28b9615c8c1719ca75f13e26',
    'a1339ec78507f7043add532eb351dc2385b9d75bbc80fad5fe8770b67fa97f38',
  ],
  printed: [
    '42bb33716bb40fe15b394f633afdafe69d40f718044dd853006d67914b2bafcd',
    'b8c77f5287e8e38e31c9cac7ed584b114486f0d87c07b13319f52376680d7b5b',
    '573c08acb3f397f47e0369d1614b6805b10512c3458c77c4bd887a3d484bb81d',
  ],
};
/** The two values the keyed content hash changed, as they stand now (see the note in the test): sweep 1's requests with the keyed word on each digest, and the schema with its two new columns, its new table and its trigger. */
const KEYED = {
  requestsWithTheWord: 'b87fa050c04bc3d96f809138e4507c5822319c4d8b902f4fa00b368f17990bfb',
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
   *
   * Everything else is pinned as before: the order and shape of every request, the files, the run record, the output.
   */
  const pinned = (sweeps: Fingerprint[], undo: { requests: (s: string) => string }) => ({
    requests: sweeps.map((s) => sha(undo.requests(s.requests))), files: sweeps.map((s) => sha(s.files.join('\n'))), schema: sha(oldSchema(sweeps[2]!.schema)),
    record: sweeps.map((s) => sha(s.record.replace(GAP195_RUNS, '').replace(GAP201_COPIED, '').replace(GAP201_NOTES_COPIED, '').replace(DNE_COUNTER, '').replace(B4_SKIPS, '').replace(B4_RULE_HITS, ''))), printed: sweeps.map((s) => sha(s.printed)),
  });
  /** GAP-195 (12/11): the run-record purge counter the run record gained. 0 here (no old run record). */
  const GAP195_RUNS = /\n {2}"runsPurged": 0,(?=\n)/;
  /** GAP-201 (12/11): the draft-skip counter for a draft that copied the other person's words. 0 with drafting off. */
  const GAP201_COPIED = /,\n {4}"copied": 0(?=\n {2}\})/;
  /** GAP-201 review (12/11): the counter of notes dropped for copying, right after `contextNotesCut`. 0 with drafting off. */
  const GAP201_NOTES_COPIED = /\n {2}"contextNotesCopied": 0,(?=\n)/;
  /** B5 (12/10): the one counter the run record gained, as `JSON.stringify(report, null, 2)` writes it. */
  const DNE_COUNTER = /\n {4}"doNotEngage": 0,(?=\n)/;
  /** B4 (12/10): the two draft-skip counters (`notes`, `rules`) and the rule-hit counts the run record gained. All 0 with drafting off. */
  const B4_SKIPS = /,\n {4}"notes": 0,\n {4}"rules": 0(?=\n {2}\})/;
  const B4_RULE_HITS = /\n {2}"draftRuleHits": \{\n {4}"offer": 0,\n {4}"commitment": 0,\n {4}"date": 0,\n {4}"banned": 0\n {2}\},(?=\n)/;
  const dneCounterOnce = (sweeps: Fingerprint[]) => expect(sweeps.map((s) => s.record.split('"doNotEngage"').length - 1)).toEqual([1, 1, 1]);
  /** 1: the two new columns, as SQLite holds the item table's SQL; the new table (with the index SQLite makes for its key) and the trigger are rows of their own. */
  const SCHEME_COLUMN = ', hash_scheme integer not null default 1, hash_rev integer not null default 0';
  const NEW_OBJECTS = ['store_meta', 'sqlite_autoindex_store_meta_1', 'item_unkeyed_writer'];
  const isNew = (line: string) => NEW_OBJECTS.includes((JSON.parse(line) as { name: string }).name);
  const oldSchema = (schema: string) => schema.split('\n').filter((line) => !isNew(line)).join('\n').replace(SCHEME_COLUMN, '');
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
    const got = pinned(sweeps, { requests: (s) => s.replace(KEYED_WORD, '') });
    if (process.env['BANTUO_PRINT_PINS']) console.log(`PINS ${JSON.stringify(got)}`);
    expect(got).toEqual(MAIN);
    dneCounterOnce(sweeps);
    // What was undone, counted: the word once on each of the twenty digests (ten items, posted twice: the retry), nowhere else; the columns once.
    expect(digestsOf(r)).toHaveLength(20);
    expect(digestsOf(r).every((d) => d['contentKeyed'] === true)).toBe(true);
    expect(sweeps.map((s) => (s.requests.match(KEYED_WORD) ?? []).length)).toEqual([20, 0, 0]);
    expect(sweeps.map((s) => s.requests).join('\n').split('contentKeyed')).toHaveLength(21);
    expect(sweeps[2]!.schema.split(SCHEME_COLUMN)).toHaveLength(2);
    // The trigger's own text names the two columns too; outside the new objects each is named once, in the item table.
    const rest = sweeps[2]!.schema.split('\n').filter((line) => !isNew(line)).join('\n');
    expect([rest.split('hash_scheme').length, rest.split('hash_rev').length]).toEqual([2, 2]);
    expect(sweeps[2]!.schema.split('\n').filter(isNew).map((line) => (JSON.parse(line) as { type: string; name: string })).map((o) => `${o.type} ${o.name}`).sort()).toEqual(['index sqlite_autoindex_store_meta_1', 'table store_meta', 'trigger item_unkeyed_writer']);
    // As they stand, sweep 1's requests and the schema are these (and only these two differ from the values above).
    expect({ requests: sweeps.map((s) => sha(s.requests)), schema: sha(sweeps[2]!.schema) }).toEqual({ requests: [KEYED.requestsWithTheWord, MAIN.requests[1], MAIN.requests[2]], schema: KEYED.schema });
    await hashesAreKeyed(r);
    saidOutright(sweeps);
  });

  it('GUARD: against a ledger built before the keyed word (its plan does not say it): no word is sent, and the requests are the pinned ones as they stand; only the schema differs', async () => {
    r = await fixedRig({}, { ...storyApi(), noContentKeyed: true });
    const sweeps = await threeSweeps(r);
    expect(storyHappened(r)).toEqual({ items: 2, holds: 1, rulings: 2, outcomes: 1, preflights: 1, replays: 1, replayReports: 1, rulingsTaken: 7 });
    expect(pinned(sweeps, { requests: (s) => s })).toEqual(MAIN);
    dneCounterOnce(sweeps);
    expect(sweeps.map((s) => s.requests).join('\n')).not.toContain('contentKeyed');
    expect(sha(sweeps[2]!.schema)).toBe(KEYED.schema);
    // The hash is keyed all the same: keyed is the only way this build hashes.
    await hashesAreKeyed(r);
    saidOutright(sweeps);
  });
});
