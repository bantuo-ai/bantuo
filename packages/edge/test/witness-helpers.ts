import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { manifestHash } from '@bantuo/core';
import { linkedin, linkedinPack, type ChannelPack } from '@bantuo/packs';
import { summary } from '../src/cli.ts';
import { SECRET, storeKey } from '../src/secrets.ts';
import { Store } from '../src/store.ts';
import type { SweepReport } from '../src/sweep.ts';
import { rig, type Rig } from './harness.ts';

/**
 * What a sweep left behind, in a form two runs can be compared by (`witness-off.test.ts`),
 * and the story that test pins. THIS FILE USES NOTHING THE WITNESS ADDED: it runs unchanged
 * on the edge as it stood before the witness, which is how the pinned values were taken.
 */

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** A fixed clock and a fixed store key, so every body a sweep posts is the same from run to run. */
export const AT = new Date(Date.UTC(2026, 11, 1, 15, 0, 0, 250));
const HOUR = 3_600_000;
const DAY = 86_400_000;
const STORE_KEY = Buffer.alloc(32, 7).toString('base64');

export interface Fingerprint {
  /** Every request in order: method, path, and the body with every id and hash numbered in order of first use. */
  requests: string;
  /** Every file and folder under the data folder, sweep ids replaced. */
  files: string[];
  /** The store's schema as SQLite holds it. */
  schema: string;
  /** The run record with the run's own id, times and folder replaced. */
  record: string;
  /** What the CLI prints. */
  printed: string;
}

function walk(dir: string, base = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const rel = base ? `${base}/${name}` : name;
    if (statSync(join(dir, name)).isDirectory()) out.push(`${rel}/`, ...walk(join(dir, name), rel));
    else out.push(rel);
  }
  return out;
}

/** `from`: only the requests from this index on (the sweep's own). */
export async function fingerprint(rig: Rig, rep: SweepReport, from = 0): Promise<Fingerprint> {
  const ids = new Map<string, string>();
  // The fake ledger's ids are random (item ids, ruling ids, a replay's run id): each is named by the order it first appears in.
  const numbered = (s: string) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64}/g, (id) => {
    if (!ids.has(id)) ids.set(id, `<id ${ids.size + 1}>`);
    return ids.get(id)!;
  });
  const scrub = (s: string) => s.split(rep.sweepId).join('<sweep>').split(rig.dir).join('<dir>');
  const db = new DatabaseSync(join(rig.config.dataDir, 'store.sqlite'), { readOnly: true });
  const schema = (db.prepare(`select type, name, tbl_name, sql from sqlite_master order by type, name`).all() as Array<Record<string, unknown>>).map((x) => JSON.stringify(x)).join('\n');
  db.close();
  return {
    requests: rig.api.requests.slice(from).map((q) => `${q.method} ${q.path} ${q.auth ?? ''}\n${numbered(q.raw)}`).join('\n\n'),
    files: walk(rig.config.dataDir).map(scrub).filter((f) => !/store\.sqlite-(wal|shm)$/.test(f)).map((f) => f.replace(/\d{8}T\d{6}Z-[0-9a-f]{6}/g, '<another sweep>')),
    schema,
    // (A baseline replay's run id is random: named, not compared.)
    record: scrub(readFileSync(join(rig.config.dataDir, 'runs', `${rep.sweepId}.json`), 'utf8')).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'),
    printed: scrub(summary(rep)),
  };
}

/** The pack whose manifest declares outcomes (0.4.0), reading the planted pages. */
const M4: ChannelPack = { ...linkedinPack, manifest: linkedin.LINKEDIN_MANIFEST_0_4_0 };
const H4 = manifestHash(linkedin.LINKEDIN_MANIFEST_0_4_0);

export async function fixedRig(config: Record<string, unknown> = {}, api: Record<string, unknown> = {}): Promise<Rig> {
  const x = await rig({ config: { outcomes: { enabled: true }, budget: { maxModelCalls: 400 }, ...config }, api: { outcomes: {}, replays: {}, ...api } });
  await x.secrets.set(SECRET.storeKey, STORE_KEY);
  return x;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayLabel = (back: number) => { const d = new Date(AT.getTime() - back * DAY); return `${MON[d.getMonth()]!} ${d.getDate()}`; };
const pad = (n: number) => String(n).padStart(2, '0');

/** Twenty made-up conversations put straight into the local store, each with a turn the person answered: what a baseline replay runs over. */
async function seedConversations(x: Rig) {
  const store = new Store(join(x.config.dataDir, 'store.sqlite'), await storeKey(x.secrets));
  try {
    for (let n = 1; n <= 20; n++) {
      const back = 20 + n;
      const key = `linkedin|thread-w${n}`;
      store.upsert('linkedin', H4, {
        kind: 'dm', externalRef: `thread-w${n}`, body: `Person${pad(n)} Madeup\n\nInvented row preview ${n}`, party: { name: `Person${pad(n)} Madeup` },
        deepLink: 'https://www.linkedin.com/messaging/', personWritten: true,
      }, () => ({ triggerHits: [], firstOfKind: false, personWritten: true }), AT);
      store.mergeThread(key, {
        threadId: `2-dGhyZWFkLXc${n}`, participant: `Person${pad(n)} Madeup`, participantHref: `https://profile.example/person-${n}-madeup`, startMissing: false,
        messages: [
          { speaker: 'other', day: dayLabel(back + 30), time: '8:08 AM', text: `EARLYMARK${pad(n)} Nice to meet you at the meetup.` },
          { speaker: 'self', day: dayLabel(back + 29), time: '9:09 AM', text: `REPLYMARK${pad(n)} early. Likewise.` },
          { speaker: 'other', day: dayLabel(back + 1), time: '10:10 AM', text: `Hello there. TURNMARK${pad(n)} Could you share the plan for workshop ${n}?` },
          { speaker: 'self', day: dayLabel(back), time: '11:11 AM', text: `REPLYMARK${pad(n)} Sure, I will send it on Friday.` },
          { speaker: 'other', day: 'TODAY', time: '7:07 AM', text: `OPENMARK${pad(n)} Thanks. One more thing about the venue?` },
        ],
      }, AT);
      store.setState(key, 'done');
    }
  } finally { store.close(); }
}

/** An outcome observed for a ruling the ledger acknowledged in the first sweeps: it waits to be posted. */
async function seedOutcome(x: Rig) {
  const [rulingId, itemId] = [...x.api.rulingIds.entries()][0]!;
  const store = new Store(join(x.config.dataDir, 'store.sqlite'), await storeKey(x.secrets));
  try {
    const key = [...x.api.items.entries()].find(([, v]) => v.itemId === itemId)![0];
    const it = store.get(key)!;
    store.addWatch({
      rulingId, itemKey: key, itemId, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: 'an-earlier-sweep',
      postedAt: AT.toISOString(), dueAt: null, firstSeen: it.firstSeen, partyRef: null, layout: null, textKeyed: false,
    }, { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null });
    store.addObs({ rulingId, outcome: 'replied', basis: 'list', itemKey: key, observedAt: '2026-12-01T15:30:00Z' });
  } finally { store.close(); }
}

/** The fake ledger's options for the story: the first items post answers 503 (a retry), and the first rulings post is refused with a 400 (an error answer). */
export function storyApi(): Record<string, unknown> {
  let rulings = 0;
  return { failFirst: { '/v1/items': 1 }, rulings400: () => (rulings++ === 0 ? { code: 'BAD_REQUEST', message: 'invalid body at: rulings.0.reason' } : null) };
}

/**
 * The story the off-switch pin runs, three sweeps under a fixed clock:
 *   1  everything new is read, extracted and posted. The items post is answered 503 once and sent again (a RETRY). The
 *      rulings post is refused with a 400 (an ERROR ANSWER): the rulings are kept.
 *   2  nothing new on the pages; the kept rulings are posted.
 *   3  an OUTCOME is posted, and the baseline REPLAY runs (its preflight and its report), over conversations in the store.
 */
export async function threeSweeps(x: Rig): Promise<Fingerprint[]> {
  const out: Fingerprint[] = [];
  let from = 0;
  const one = async (hours: number) => {
    const rep = await x.run(M4, { now: () => new Date(AT.getTime() + hours * HOUR) });
    out.push(await fingerprint(x, rep, from));
    from = x.api.requests.length;
  };
  await one(0);
  await one(1);
  await seedOutcome(x);
  await seedConversations(x);
  x.config = { ...x.config, baseline: { ...x.config.baseline, enabled: true } };
  await one(2);
  return out;
}

/** What `threeSweeps` must have done, so the pin is a pin of the story it claims: each route was used, with a retry and an error answer. */
export function storyHappened(x: Rig): Record<string, number> {
  const count = (path: string) => x.api.requests.filter((q) => q.path === path).length;
  return {
    items: count('/v1/items'), holds: count('/v1/holds'), rulings: count('/v1/rulings'), outcomes: count('/v1/outcomes'),
    preflights: count('/v1/replays/preflight'), replays: count('/v1/replays'), replayReports: x.api.replays.length, rulingsTaken: x.api.rulings.length,
  };
}
