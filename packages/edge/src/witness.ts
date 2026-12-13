import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  COPY_GUARD_ROUTE, EDGE_RECORD_BEHIND, HEX256, itemIdOf2, rulingId as makeRulingId, toWholeSecond, tupleHash, UUID, WITNESS_HELLO_ROUTE, WITNESS_ROUTES,
  witnessHoldDigest, witnessItemEntry, witnessOutcomeDigest, witnessReplayDigest, witnessRulingDigest, witnessRulingFacts, witnessSkipsDigest, SKIPS_ROUTE, type SkipsReport, REDRAFTS_ROUTE, redraftFacts, witnessRedraftDigest, type Redraft,
  type Hex256, type Hold, type ItemDigest, type ItemId, type Outcome, type ReceiptsAck, type ReceiptsEntry, type ReceiptsRow, type ReplayReport, type Ruling, type WitnessRoute,
} from '@bantuo/core';
import { planTakesKeyed, replyCode, WITNESS_POST_REUSED, type PlaneClient, type Reply, type WitnessPort, type WitnessSend } from './api.ts';
import { writePrivate } from './captures.ts';
import { Journal, type NewAnswer } from './journal.ts';
import type { Store } from './store.ts';

/**
 * The edge as witness (F7 piece 3): one sweep's use of the journal. Everything here runs
 * only when `witness.enabled` is on AND the ledger's sweep plan says it issues receipts
 * (`capabilities.witness === true`). Otherwise no object of this file exists and the sweep
 * is the sweep it was.
 *
 * What it keeps, each with a test that fails when the rule is taken out
 * (`test/witness.test.ts`, and against the real ledger in the ledger's own tests):
 *   - A row is journaled BEFORE its request leaves, with what the request says of each
 *     thing it carries (ids, hashes, closed words: never text), and completed with the
 *     receipt when the answer comes. A request with no answer stays open, with its exact
 *     body sealed in the store.
 *   - THE ORDER of a sweep's witnessed requests: (1) every open HELLO of an earlier sweep,
 *     as it was, oldest first: the ledger may have taken it, and a new hello sent in its
 *     place could name a receipt the ledger no longer accepts from this seat. While one has
 *     no answer, nothing new is sent. An open hello is never given up. (2) This sweep's
 *     hello, naming the newest receipt: so the ledger's word on a restore is heard before
 *     anything else can move the newest receipt. (3) The search and the catching up, when
 *     owed. (4) The other open rows, as they were. One that gets no answer waits, and so
 *     does anything new for its route; the sweep goes on. One that names a receipt the
 *     ledger lost is refused whole and closed, and the sweep sends what is due itself.
 *   - `after` on a request is the NEWEST receipt in the ledger's order as the journal knows
 *     it (`Journal.answer`). A receipt that comes back for a request sent again does not
 *     become the newest unless that request named the newest.
 *   - The hello before anything is read or any model runs.
 *   - A ledger that does not hold the newest receipt (`WITNESS_AFTER_UNKNOWN`) stops the
 *     sweep in its preflight. NEVER a retry with `after: null`, never a new journal.
 *   - A journal that is gone, empty or unreadable when the store shows the edge has
 *     witnessed: refused. The edge never starts a new journal by itself. The person's own
 *     act (`bantuo-edge witness gap --journal-lost`) is the one way on.
 *   - A restored ledger says so: an answer carries `unknownAfter` (the ledger took a receipt
 *     its log does not hold) or `restoredSince` (the receipt is the seat's first after a
 *     restore marker, whatever it named). That answer is in the journal, so what follows is owed until a
 *     `restore` row is written, on this sweep or any later one: the search for the newest
 *     receipt the ledger still holds, and sending again what the journal shows it lost.
 */

/**
 * How many items one sweep sends again when the journal cannot say what a restored ledger lost (it begins after a
 * gap) and every item the store holds a nonce for goes again. The next sweep goes on with the rest.
 */
export const REQUEUE_PER_SWEEP = 200;
/**
 * The most questions ONE SWEEP may ask the ledger in the search for what it still holds (each one it can answer writes
 * a receipt in its log). A search that needs more goes on in the next sweep from where it stopped: its questions and
 * their answers are in the journal.
 */
export const PROBES_MAX = 40;
/**
 * How long an open row that is not a hello may wait for an answer: after this it is closed (`EDGE_TIMED_OUT`), its
 * route is free again, and the sweep sends what is still due itself. Never a hello.
 */
export const OPEN_ROW_MAX_MS = 14 * 86_400_000;

export const WITNESS_AFTER_UNKNOWN = 'WITNESS_AFTER_UNKNOWN';
export const WITNESS_REQUIRED = 'WITNESS_REQUIRED';
/** The edge's own code: the ledger answered the hello for another person than the journal's. */
export const EDGE_OTHER_PERSON = 'EDGE_OTHER_PERSON';

export const WITNESS_STOPPED_LINE = 'witness.enabled is on and this edge holds a journal of receipts (witness.db), but the ledger\'s sweep plan does not say it issues receipts: the sweep read nothing and posted nothing. A ledger that stops witnessing must not get unwitnessed writes from an edge that has a journal. Ask the operator.';
export const WITNESS_AFTER_UNKNOWN_LINE = 'the ledger does not hold the newest receipt this edge was given (WITNESS_AFTER_UNKNOWN): nothing further was read or posted. The request was not sent again without the receipt, and no new journal was started. Ask the operator: a ledger restored from a backup must say so in its log before it takes this edge again. Two ways on, both the operator\'s or yours and never the edge\'s: the operator writes a restore marker in the ledger\'s log (another one, if the log already has one: a seat may name a lost receipt once after each); or, when the log has a marker, you sign in again (a new seat is taken once after any marker).';
export const WITNESS_REQUIRED_LINE = 'this ledger requires a witnessing edge (WITNESS_REQUIRED): its log has receipts, and a write without the witness fields is refused. Turn witness.enabled on in the edge config, then run the sweep again. Nothing further was posted.';
export const WITNESS_NOT_ISSUED_NOTICE = 'witness.enabled is on, and this ledger does not issue receipts (its sweep plan has no capabilities.witness): nothing is witnessed, and no journal was started.';
export const WITNESS_OFF_NOTICE = 'this ledger issues receipts (its sweep plan says capabilities.witness) and witness.enabled is off in the edge config: nothing this sweep sends is witnessed. Once the ledger\'s log has a receipt it refuses a write without the witness fields (WITNESS_REQUIRED), and the sweep then stops at its first post.';
/** `bantuo-edge witness gap` says this BEFORE it writes its row: the word cannot be taken back, and what it costs. */
export const WITNESS_GAP_WARNING = 'BEFORE THIS IS WRITTEN: a gap row is your own word that this data folder\'s record is missing what was sent in its name: the folder was put back from a backup, or another copy of it (a computer set up from this one) sent while this one did not. It cannot be taken back: the row stays in the journal, and from now on the verifier reads every log checked against this journal as PARTIAL (WITNESS_GAP), never a full pass. It excuses ONE stretch (what was sent in this sign-in\'s name between this record\'s newest receipt and its next request) and nothing else; what stands in that stretch is not vouched for. If neither happened, this row helps nothing: do not write it.\n';
export const WITNESS_JOURNAL_LOST_LINE = 'this edge has witnessed before (its store says so) and its journal of receipts (witness.db) is missing, empty or cannot be read: the sweep read nothing and posted nothing. The edge does not start a new journal by itself: that would hide what the lost one held. Put the file back from a backup (then run: bantuo-edge witness gap). If it is gone for good, say so yourself: bantuo-edge witness gap --journal-lost';
export const WITNESS_RETIRED_LINE = 'this install of the edge was retired (bantuo-edge witness retire): its journal of receipts (witness.db) ends with your own word that it sends nothing more, so the sweep read nothing and posted nothing. That word cannot be taken back: a verifier given this install\'s receipts file with --all-installs fails anything written in its seat\'s name after it. To run the edge on this computer again, use a new data folder (a new install, with its own journal and its own sign-in), and keep this folder\'s receipts file.';
const bugLine = (code: string) => `the ledger refused an item's nonce (${code}): this is a fault of the edge or of the ledger, not something to send again. Nothing further was posted; the item is kept. Report it.`;
const otherPersonLine = 'the ledger answered the hello for another person than the one this edge\'s journal (witness.db) was started for: nothing was read or posted. A journal belongs to one person; use another data folder for another person.';

/**
 * The keyed content hash (12/7). A witnessing ledger refuses, whole, a request with an observation whose hash the edge
 * did not say is keyed. This edge keys every new observation and says so, and re-keys a row first read before the keyed
 * build before it is sent again, so the ledger should never answer this. When it does, the sweep stops: the same request
 * would be refused again by every sweep.
 */
export const CONTENT_HASH_UNKEYED = 'CONTENT_HASH_UNKEYED';
export const CONTENT_HASH_UNKEYED_LINE = 'the ledger refused an item because its content hash was not said to be keyed (CONTENT_HASH_UNKEYED): nothing of that request was written, nothing further was posted, and the request is not sent again. This build keys every hash it sends under witnessing and says so, so this is a fault of the edge or of the ledger, or a store left in a state this build does not know. The items are kept. Run: bantuo-edge content-hash status, and report it.';
/** Witnessing is not started for the first time while unkeyed items still owe the ledger a post (`witness.startWithUnkeyedOwed` is the person's override). */
export const witnessUnkeyedOwedLine = (owed: number) => `witnessing was NOT started: ${owed} item(s) in this edge's store still have the unkeyed content hash they were first read with AND still owe the ledger a post (the item, its hold, its ruling, or an outcome; counted here too: an outcome waiting for a ruling made on content its item no longer has). Posted under witnessing, each would put that hash in the journal of receipts, where someone who can guess the item's text could confirm it. Nothing was read or posted, and no journal was started. The cure: set witness.enabled off, run sweeps until \`bantuo-edge content-hash status\` says 0 owed, then turn it on again. If you accept it as it is, set witness.startWithUnkeyedOwed to true.`;
/** What a sweep says when a build from before the keyed hash wrote into this store after this build had keyed it. */
export const unkeyedWritesNotice = (n: number) => `a build of the edge from before the keyed content hash was run on this store: it wrote ${n} unkeyed content hash(es) over keyed ones. Those items are treated as unkeyed again (bantuo-edge content-hash status counts them), and each was read by the ledger as changed and ruled again. Do not run an older build on this data folder.`;
/** The edge's own code: an unanswered request of an earlier sweep holds an observation without the keyed word, and this ledger takes the word. Closed, never sent again. */
export const EDGE_CONTENT_UNKEYED = 'EDGE_CONTENT_UNKEYED';

// ── The copy guard (F7, CG-b; design `2026-12-10-t4-f7-copy-guard-design.md`, the founder's decisions of 12/8) ──────────

/** The edge's own code: the copy guard asked the ledger whether this data folder is behind, and got no usable answer. Fail closed. */
export const EDGE_GUARD_NO_ANSWER = 'EDGE_GUARD_NO_ANSWER';
/**
 * What the edge says when the ledger answers that this data folder is behind (`EDGE_RECORD_BEHIND`). CG-c: the final
 * words (design section 3, "What the edge says when behind", and the notes for CG-c in section 7). It leads with the
 * honest cause and never blames the ledger (an honest copy and a backup write the same answer); it names the situations,
 * then says what a gap costs BEFORE one is written: the permanent PARTIAL, the hold way out ("if you judge the item
 * harmless"), and that the cost grows with how long the folder stays refused. `post`: the post id the ledger named (this
 * edge's own kind of id: a random uuid, nothing of content). Each sentence is pinned in `test/witness-cg-c.test.ts`.
 */
export const copyGuardBehindLine = (post: string) => `This data folder is behind (EDGE_RECORD_BEHIND), so nothing new was sent. The usual cause: another copy of this folder, signed in as you, has sent since this one last did, or this folder was put back from a backup. (The newest request the ledger holds from this sign-in is post id ${post}, and this folder has no record of it.) Which of these is it?\n`
  + '  1. You set up a new computer from this one (Migration Assistant, a copied folder), and the old one still runs. Stop the edge on the computer you are leaving: there, run `bantuo-edge witness retire --no-hello` (if THIS is the computer you are leaving, run it here, and you are done). Then, on the computer you keep (read the cost below first): `bantuo-edge witness gap`, and sweep.\n'
  + '  2. You put this folder back from a backup. Then, in this folder (read the cost below first): `bantuo-edge witness gap`, and sweep.\n'
  + '  3. You reinstalled, or started a new data folder, on a sign-in that had one before. Run `bantuo-edge witness earlier-record`, and sweep.\n'
  + '  4. You run two data folders on this computer with one sign-in. That does not work: they share one sign-in, so the one that sweeps first keeps working and this one stays refused. Stop this one (`bantuo-edge witness retire --no-hello`), then start it again as a NEW data folder with its own `keychainService` in its config, and sign it in by itself.\n'
  + '  5. None of these. Do not write `witness gap`. Turn `witness.copyGuard` off and sweep. What then stands in your sign-in\'s name that this folder did not send, the verifier reads by where it stands: between this folder\'s own receipts it FAILS (`SEAT_EVENT_NOT_SENT`); after this folder\'s newest receipt it reads PARTIAL (`TAIL_NOT_COUNTED`); under another seat it reads PARTIAL (`SEAT_NOT_WITNESSED`), and FAILS (`SEAT_NOT_IN_ANY_FILE`) only with `--all-installs`.\n'
  + 'Before you write `witness gap` (cases 1 and 2): it cannot be taken back. From then on, every log checked against this folder\'s record reads PARTIAL (`WITNESS_GAP`), never a full pass. The next sweep sends what was waiting. If a hold of yours was raised only in the forgotten stretch, later checks on that item can count as misses (`GAP_HOLD_DRAWN`, never a failure) until the edge holds the item again, or until you release the hold in the queue if you judge the item harmless (keep a real hold: the number is not worth it). An outcome that only the forgotten stretch recorded counts from when THIS folder sees it again; one it never sends again, or sends after its 30 days, counts as neither a match nor a miss: it stays in the lower bound. The longer this folder stays refused, the more outcomes it can see again only after their 30 days, so the sooner you act, the less it costs.';
export const COPY_GUARD_NO_ANSWER_LINE = 'witness.copyGuard is on, and the ledger gave no usable answer to the question whether this data folder is behind (GET /v1/receipts/newest): nothing new was sent (EDGE_GUARD_NO_ANSWER). A request already journaled stays open and is sent again, with its own bytes, by the next run. This is the ledger being away, not a copy: run again later.';
export const COPY_GUARD_NOT_OFFERED_NOTICE = 'witness.copyGuard is on, and this ledger\'s sweep plan does not offer the copy guard (no capabilities.copyGuard): nothing was asked, and the edge went on as without the guard. While that lasts, a copy of this data folder is not caught.';
export const COPY_GUARD_ABSENT_NOTICE = 'witness.copyGuard is on, and the ledger answered the copy guard\'s question with 404 (an older ledger, or one half way through an update): the edge went on as without the guard for the rest of this run.';

/**
 * Q9: a refusal of the guard is written here, so the next interactive command, and the next Claude Code session (the
 * plugin's SessionStart hook, `bantuo-edge notice --session-start`, CG-c), say it until the person acts. Time, post id
 * and the journal's last row number at the refusal (`n`, CG-c: so a note whose refusal an act has since ended is never
 * said again, even if the file outlived the act).
 */
export const GUARD_REFUSAL_FILE = 'copy-guard-refused.json';
/** Write down that a run was refused as behind (an unattended one included). Never throws. */
export function noteGuardRefusal(dataDir: string, at: string, post: string, n?: number): void {
  try { writePrivate(join(dataDir, GUARD_REFUSAL_FILE), `${JSON.stringify({ at, code: EDGE_RECORD_BEHIND, post, ...(n !== undefined ? { n } : {}) })}\n`); } catch { /* the run record says it too */ }
}
/** The person acted (a gap row, an earlier-record row, a retire, or a run whose opening check passed): the note goes. Never throws. */
export function clearGuardRefusal(dataDir: string): void {
  try { rmSync(join(dataDir, GUARD_REFUSAL_FILE), { force: true }); } catch { /* nothing to clear */ }
}
/** The note's first line (CG-c, the repeated note). Pinned in `test/witness-cg-c.test.ts`. */
export const guardRefusalHead = (at: string) => `NOTE: a run of this edge was refused at ${at} because this data folder is behind (EDGE_RECORD_BEHIND). Until you act, every run of this folder, scheduled ones included, is refused the same way and sends nothing new. Act on it as below, or turn witness.copyGuard off (way out 5). This note goes when you do.`;
/**
 * The note as written, if there is one and it is still in force. Null: nothing to say. Reads only: never deletes (a sweep
 * may be writing a newer note at the same moment), never throws.
 */
export function readGuardRefusal(dataDir: string): { at: string; post: string } | null {
  const file = join(dataDir, GUARD_REFUSAL_FILE);
  if (!existsSync(file)) return null;
  let r: { at?: unknown; post?: unknown; n?: unknown };
  try { r = JSON.parse(readFileSync(file, 'utf8')) as typeof r; } catch { return null; }
  if (typeof r !== 'object' || r === null) return null;
  // CG-c: never a stale note. A note that names the journal's row at its refusal is over once a later row is an act that
  // ends it (a gap, an earlier-record, a retire, a request answered with a receipt), even if a crash, or a build before
  // CG-c, left the file behind; and over when the journal is not the one it was written beside (fewer rows than that).
  // A journal that cannot be read leaves the note said: saying it once too often costs less than missing it.
  if (typeof r.n === 'number' && Number.isInteger(r.n) && r.n >= 0) {
    let over = false;
    try {
      const j = Journal.open(dataDir, { readOnly: true });
      if (j === null) over = true;
      else try { over = j.lastN() < r.n || j.actedAfter(r.n); } finally { j.close(); }
    } catch { /* unreadable: said */ }
    if (over) return null;
  }
  const at = typeof r.at === 'string' && /^[0-9TZ:.-]{10,30}$/.test(r.at) ? r.at : 'an earlier run';
  const post = typeof r.post === 'string' && UUID.test(r.post) ? r.post : '?';
  return { at, post };
}
/** What an interactive command says while a refusal is written down and the person has not acted. Null: nothing to say. */
export function guardRefusalNotice(dataDir: string): string | null {
  const r = readGuardRefusal(dataDir);
  return r === null ? null : `${guardRefusalHead(r.at)}\n${copyGuardBehindLine(r.post)}\n`;
}

/** What the ledger's answer to the guard's question comes to (rules 2 to 7 of the check, design section 3). */
export type GuardAnswer = { kind: 'pass' } | { kind: 'absent' } | { kind: 'down'; why: string } | { kind: 'behind'; post: string };

/** The refusal codes that stop a witnessing sweep where it stands: never sent again, never worked around. */
const FATAL: Readonly<Record<string, string>> = {
  [WITNESS_AFTER_UNKNOWN]: WITNESS_AFTER_UNKNOWN_LINE,
  WITNESS_NONCE_REQUIRED: bugLine('WITNESS_NONCE_REQUIRED'),
  WITNESS_NONCE_REUSED: bugLine('WITNESS_NONCE_REUSED'),
  [CONTENT_HASH_UNKEYED]: CONTENT_HASH_UNKEYED_LINE,
};

type PostRow = Extract<ReceiptsRow, { kind: 'post' }>;

/** The witness block of a run record. Ids of this edge's own requests, hashes and counts: never text. */
export interface WitnessBlock {
  seatId: string | null;
  /** The receipt the sweep's hello was answered with. */
  hello: string | null;
  /** Requests journaled this sweep (the hello and any questions among them). */
  requests: number;
  /** Receipts this sweep was given. */
  receipts: number;
  /** Receipts the journal holds in all. */
  held: number;
  /** Requests of this sweep still without an answer: the next sweep sends the same bytes again, first. */
  unanswered: number;
  /** Items the ledger answered under another id than the one made from this edge's nonce: it knew them already. */
  adopted: number;
  /** Requests the ledger refused whole, by its code. */
  refused: Record<string, number>;
  /** Unanswered requests of earlier sweeps sent again by this one, and rows closed without sending, by why. */
  resent: number;
  closed: Record<string, number>;
  /** Requests of earlier sweeps the ledger turned out to have taken (`WITNESS_POST_REUSED` with their receipt). */
  landed: number;
  /** Questions asked of the ledger ("do you hold this receipt?"): only in the search after a restore. */
  probes: number;
  seatChanged?: true;
  /** The ledger said it was restored, and what of this edge's work was put back in line. */
  recovery?: { lostReceipts: number; items: number; itemsGone: number; rulings: number; holds: number; outcomes: number; unsent: number };
  /** The journal could not say what was lost (it begins after a gap): every item the store holds a nonce for is sent again, this many this sweep and this many still to go. */
  everything?: { items: number; left: number };
  /** Routes whose earlier request still has no answer: nothing new was sent to them this sweep. */
  waiting?: string[];
  /** The ledger said it was restored and the search for what it still holds is not finished: the next sweep goes on with it. */
  recoveryOwed?: true;
  /** Items still on an unkeyed content hash that owed the ledger a post when this sweep began: what they post goes into the journal with that hash. Only when above 0. */
  unkeyedOwed?: number;
  /** The copy guard (CG-b), only when it was asked this run: questions asked, requests it stopped, and the post id the ledger named when it said "behind". */
  copyGuard?: { asked: number; stopped: number; behind?: string };
}

/** What the session needs of the store (all of it made by `Store.enableWitness`). */
export type WitnessStore = Pick<Store,
  'witnessObservationOf' | 'putPending' | 'getPending' | 'dropPending' | 'dropPendingExcept' | 'witnessMeta' | 'setWitnessMeta' | 'witnessRequeueByNonce' | 'witnessRequeueAll'
  | 'witnessDropLostAfters' | 'witnessRerule' | 'witnessRehold' | 'witnessWatchLost' | 'witnessOutcomePending'>;

const isHex = (v: unknown): v is string => typeof v === 'string' && HEX256.test(v);
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const word = (v: unknown): string | undefined => (typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(v) ? v : undefined);
const codeOf = (v: unknown): string => (typeof v === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(v) ? v : 'REJECTED');
/**
 * Whether a request with this status is still to be answered (no answer; "try again"; a server fault). 501 is not: it
 * says the ledger has no such route, which does not change by asking again (the outcomes and replays posts pass it as final).
 */
export const stillOpen = (status: number | null) => status === null || status === 429 || (status >= 500 && status !== 501);

/** 32 bytes from the system's random source, as hex: an item's nonce. One nonce, one item. */
export function newItemNonce(): Hex256 { return randomBytes(32).toString('hex') as Hex256; }

export class WitnessSession implements WitnessPort {
  readonly journal: Journal;
  private readonly store: WitnessStore;
  private readonly now: () => Date;
  private readonly probesMax: number;
  /** The ledger takes the word that a content hash is keyed (its plan says so): then no observation leaves without it. */
  private readonly keyed: boolean;
  seatId: string | null = null;
  personId: string | null;
  helloReceipt: string | null = null;
  seatChanged = false;
  /** Set when the ledger refused in a way that stops the sweep. */
  fatal: { code: string; line: string } | null = null;
  /** Routes whose open row of an earlier sweep was sent again and got no answer: the sweep sends nothing new to them. */
  readonly waiting = new Set<string>();
  private everything: { items: number; left: number } | null = null;
  /** Unkeyed items that owed a post when the sweep began (`openWitness`). */
  unkeyedOwed = 0;
  /** Notices for the run record (the copy guard's: not offered, or a 404). */
  readonly notices: string[] = [];
  /** The copy guard: the client it asks with, and where a refusal is written down. Null: the guard is off for this run. */
  private guardWith: { client: PlaneClient; dataDir: string } | null = null;
  private guardBlock: { asked: number; stopped: number; behind?: string } | null = null;
  private readonly mine = new Set<number>();
  private readonly probeRows = new Set<number>();
  private readonly b: WitnessBlock = { seatId: null, hello: null, requests: 0, receipts: 0, held: 0, unanswered: 0, adopted: 0, refused: {}, resent: 0, closed: {}, landed: 0, probes: 0 };

  constructor(o: { journal: Journal; store: WitnessStore; now: () => Date; probesMax?: number; keyed?: boolean }) {
    this.journal = o.journal;
    this.store = o.store;
    this.now = o.now;
    this.probesMax = o.probesMax ?? PROBES_MAX;
    this.keyed = o.keyed === true;
    this.personId = o.journal.personId();
  }

  witnessed(path: string): boolean { return (WITNESS_ROUTES as readonly string[]).includes(path); }

  /** The newest receipt in the ledger's order as the journal knows it: what a request names, and what a new observation is fixed to. */
  newestReceipt(): string | null { return this.journal.newestReceipt(); }

  private at(): string { return toWholeSecond(this.now().toISOString()); }

  /** What a request says of each thing it carries, from the body alone. No text: ids, hashes, closed words, times. */
  private entriesOf(path: string, body: unknown, requestAfter: string | null): ReceiptsEntry[] {
    const b = (body ?? {}) as Record<string, unknown>;
    if (path === '/v1/items') {
      return (b['items'] as ItemDigest[]).map((d) => {
        // A witnessed item without a nonce would have its id chosen by the ledger: never sent.
        if (!isHex(d.nonce)) throw new Error('a witnessed item must carry its nonce');
        // The keyed content hash (12/7): to a ledger that takes the word, an observation without it is refused with its
        // whole request, on every sweep. It is never journaled and never sent (the sweep re-keys such a row first).
        if (this.keyed && d.contentKeyed !== true) throw new Error('a witnessed item must say its content hash is keyed');
        // The digest's three forms (core's `ItemDigest.after`): absent, the request's stands for it; a hash; null, none.
        const after = d.after === undefined ? requestAfter : d.after;
        // Core builds the whole entry (clear fields and digest) from the one digest object, so the two cannot differ.
        return witnessItemEntry(d, d.nonce, after);
      });
    }
    if (path === '/v1/rulings') {
      return (b['rulings'] as Ruling[]).map((r) => {
        const { itemId, ...rest } = r;
        const facts = witnessRulingFacts(rest);
        // Which observation of the item this rules: the ledger's own count, from its answer to the item's post.
        const observation = this.store.witnessObservationOf(itemId);
        const rulingId = observation === null ? null : makeRulingId(itemId as ItemId, observation, r.contentHash as Hex256, tupleHash(r.tuple));
        return {
          type: 'ruling' as const, digest: witnessRulingDigest({ rulingId, ...facts }), itemId, observation, rulingId,
          contentHash: facts.contentHash, tupleHash: facts.tupleHash, decisionType: facts.decisionType, answer: facts.answer, edgeChecks: facts.edgeChecks,
        };
      });
    }
    if (path === '/v1/holds') {
      return (b['holds'] as Hold[]).map((h) => ({ type: 'hold' as const, digest: witnessHoldDigest(h), itemId: h.itemId, reason: h.reason }));
    }
    if (path === '/v1/outcomes') {
      return (b['outcomes'] as Outcome[]).map((o) => ({
        type: 'outcome' as const, digest: witnessOutcomeDigest(o), itemId: o.itemId, rulingId: o.rulingId, outcome: o.outcome, basis: o.basis, observedAt: o.observedAt,
        ...(o.draftClass !== undefined ? { draftClass: o.draftClass } : {}), ...(o.distancePct !== undefined ? { distancePct: o.distancePct } : {}),
      }));
    }
    if (path === '/v1/replays') {
      const { tuple, ...r } = b['replay'] as ReplayReport;
      return [{ type: 'replay' as const, digest: witnessReplayDigest({ ...r, tupleHash: tupleHash(tuple) }), runId: r.runId }];
    }
    if (path === SKIPS_ROUTE) {
      // Cutover piece B1: the queue skip line's report. Its digest is over what `skips.reported` holds (the seat aside).
      const r = b['skips'] as SkipsReport;
      return [{ type: 'skips' as const, digest: witnessSkipsDigest(r), runId: r.runId }];
    }
    if (path === REDRAFTS_ROUTE) {
      // Cutover gap C6: each re-draft's digest is over what `draft.redrafted` holds (the seat aside): never the draft's text.
      return (b['redrafts'] as Redraft[]).map((r) => ({ type: 'redraft' as const, digest: witnessRedraftDigest(redraftFacts(r)), cardId: r.cardId, request: r.request }));
    }
    return [];
  }

  begin(path: string, body: unknown, o?: WitnessSend): { n: number; witness: { post: string; after: string | null; edgeAt: string } } {
    const after = o ? o.after : this.newestReceipt();
    const post = randomUUID();
    const sentAt = this.at();
    const entries = this.entriesOf(path, body, after);
    const witness = { post, after, edgeAt: sentAt };
    // The exact body first (sealed, under the number its row is about to get), then the row: a row is never there
    // without the bytes that can be sent again. (A body whose row was never written is removed by the next sweep.)
    this.store.putPending(post, this.journal.nextN(), path, { ...(body as Record<string, unknown>), witness }, this.now().toISOString());
    // WRITTEN BEFORE THE REQUEST IS SENT: a process that dies between the send and the answer leaves this row.
    // A hello's seat is the one the edge BELIEVES it is (the journal's last answer): its own answer says which it is.
    const n = this.journal.begin({
      seatId: path === WITNESS_HELLO_ROUTE && this.seatId === null ? this.journal.lastSeat() : this.seatId, route: path as WitnessRoute, post, sentAfter: after, sentAt,
      ...(o?.probe === true ? { probe: true as const } : {}), entries,
    });
    this.mine.add(n);
    if (o?.probe === true) { this.probeRows.add(n); this.b.probes++; }
    this.b.requests++;
    return { n, witness };
  }

  /** The ledger's word for each entry, read from a 2xx answer. Only ids, counts and closed words are taken. */
  private acksOf(row: PostRow, body: Record<string, unknown>): ReceiptsAck[] {
    const list = (k: string): Array<Record<string, unknown>> => (Array.isArray(body[k]) ? (body[k] as unknown[]).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null) : []);
    const std = (o: Record<string, unknown> | undefined, recorded: string, known: readonly string[]): ReceiptsAck => {
      if (!o) return { ack: 'none' };
      const status = word(o['status']);
      if (status === recorded) return { ack: 'recorded', status };
      if (status !== undefined && known.includes(status)) return { ack: 'known', status };
      if (status === 'rejected') return { ack: 'refused', status, code: codeOf(o['code']) };
      return { ack: 'none', ...(status !== undefined ? { status } : {}) };
    };
    if (row.route === '/v1/items') {
      // The ledger answers one per digest, in the digests' order (an entry holds no reference to match on, by design).
      // An answer with another count names no entry for certain: none is matched.
      const items = list('items');
      return row.entries.map((e, i): ReceiptsAck => {
        const o = items.length === row.entries.length ? items[i] : undefined;
        if (!o || e.type !== 'item') return { ack: 'none' };
        const status = word(o['status']);
        const ack: ReceiptsAck['ack'] = status === 'new' || status === 'changed' ? 'recorded' : status === 'unchanged' ? 'known' : status === 'duplicate' ? 'duplicate' : status === 'stale' ? 'stale' : 'none';
        const itemId = isUuid(o['itemId']) ? o['itemId'] : undefined;
        const observation = Number.isInteger(o['observation']) && (o['observation'] as number) >= 1 ? o['observation'] as number : undefined;
        // The id this edge's nonce makes. Another id: the ledger already knew the item under it ("adopted"). Recorded, never a failure.
        const adopted = itemId !== undefined && this.personId !== null && itemIdOf2(this.personId, e.nonce) !== itemId;
        if (adopted) this.b.adopted++;
        return { ack, ...(status !== undefined ? { status } : {}), ...(itemId !== undefined ? { itemId } : {}), ...(observation !== undefined ? { observation } : {}), ...(adopted ? { adopted: true as const } : {}) };
      });
    }
    if (row.route === '/v1/rulings') {
      const rulings = list('rulings');
      return row.entries.map((e, i): ReceiptsAck => {
        const o = rulings.length === row.entries.length ? rulings[i] : undefined;
        if (!o || e.type !== 'ruling' || o['itemId'] !== e.itemId) return { ack: 'none' };
        // `duplicate`: another seat's ruling stands for it; its id is that seat's.
        const a = std(o, 'recorded', ['replayed', 'duplicate']);
        return { ...a, ...(isHex(o['rulingId']) ? { rulingId: o['rulingId'] } : {}) };
      });
    }
    if (row.route === '/v1/holds') {
      const holds = list('holds');
      return row.entries.map((e, i) => {
        const o = holds.length === row.entries.length ? holds[i] : undefined;
        return !o || e.type !== 'hold' || o['itemId'] !== e.itemId ? { ack: 'none' as const } : std(o, 'raised', ['replayed']);
      });
    }
    if (row.route === '/v1/outcomes') {
      const outcomes = list('outcomes');
      return row.entries.map((e) => (e.type !== 'outcome' ? { ack: 'none' as const }
        : std(outcomes.find((o) => o['rulingId'] === e.rulingId && o['outcome'] === e.outcome && o['basis'] === e.basis), 'recorded', ['replayed'])));
    }
    if (row.route === '/v1/replays') {
      const r = typeof body['replay'] === 'object' && body['replay'] !== null ? body['replay'] as Record<string, unknown> : undefined;
      return row.entries.map((e) => (e.type !== 'replay' || r?.['runId'] !== e.runId ? { ack: 'none' as const } : std(r, 'recorded', ['replayed'])));
    }
    if (row.route === SKIPS_ROUTE) {
      const r = typeof body['skips'] === 'object' && body['skips'] !== null ? body['skips'] as Record<string, unknown> : undefined;
      return row.entries.map((e) => (e.type !== 'skips' || r?.['runId'] !== e.runId ? { ack: 'none' as const } : std(r, 'recorded', ['replayed'])));
    }
    if (row.route === REDRAFTS_ROUTE) {
      const redrafts = list('redrafts');
      return row.entries.map((e) => (e.type !== 'redraft' ? { ack: 'none' as const }
        : std(redrafts.find((o) => o['cardId'] === e.cardId && o['request'] === e.request), 'recorded', ['replayed'])));
    }
    return [];
  }

  answered(n: number, reply: Reply, o?: { resend?: boolean }): void {
    const row = this.journal.row(n);
    if (!row || row.kind !== 'post' || row.answer !== null) return;
    const at = this.at();
    const again = o?.resend === true ? { resent: true as const, lastSentAt: at } : {};
    const body = (typeof reply.body === 'object' && reply.body !== null ? reply.body : {}) as Record<string, unknown>;
    const done = (a: NewAnswer, first: boolean) => { this.journal.answer(n, a, { first }); this.store.dropPending(row.post); };
    if (reply.ok) {
      const receipt = isHex(body['receipt']) ? body['receipt'] : null;
      const replayed = body['replayed'] === true;
      let personId: string | undefined;
      if (row.route === WITNESS_HELLO_ROUTE) {
        personId = isUuid(body['personId']) ? body['personId'] : undefined;
        const seat = isUuid(body['seatId']) ? body['seatId'] : null;
        if (personId !== undefined && this.personId !== null && personId !== this.personId) {
          // A journal is one person's. An answer for another is written down and stops the sweep; the journal's person stays.
          this.fatal = { code: EDGE_OTHER_PERSON, line: otherPersonLine };
        } else {
          if (personId !== undefined && this.personId === null) { this.personId = personId; this.journal.setPersonId(personId); }
          this.seatId = seat ?? this.seatId;
          // The sweep's own hello (not one of an earlier sweep sent again, and not a question).
          if (o?.resend !== true && this.helloReceipt === null && !this.probeRows.has(n)) this.helloReceipt = receipt;
        }
      }
      done({
        at, status: reply.status, receipt, code: null, seatId: this.seatId, ...(personId !== undefined ? { personId } : {}),
        // The ledger's own words about the receipt. `unknownAfter`: it took a receipt its log does not hold. `restoredSince`: the
        // receipt is this seat's first after a restore marker, whatever the request named. Either: the ledger was restored.
        ...(body['unknownAfter'] === true ? { unknownAfter: true as const } : {}), ...(body['restoredSince'] === true ? { restoredSince: true as const } : {}), ...(replayed ? { replayed: true as const } : {}), ...again,
        acks: this.acksOf(row, body),
      }, !replayed);
      if (receipt !== null) this.b.receipts++;
      return;
    }
    // No answer, or one that says "try again": the row stays open and its body stays sealed in the store.
    if (stillOpen(reply.status)) { if (o?.resend !== true) this.b.unanswered++; return; }
    const code = replyCode(reply.body) || `HTTP_${reply.status}`;
    if (code === WITNESS_POST_REUSED && isHex(body['receipt'])) {
      // The ledger HAS this post id, with this receipt: the request landed, and the edge never saw its answer (and the
      // same bytes would now write again, so the ledger will not replay it). The row is completed with the receipt the
      // ledger names. What the ledger said of each entry is not known: `landed`, never "refused".
      // (The refusal says of that receipt what its own answer would have: a restore is not missed for the answer being lost.)
      done({
        at, status: reply.status, receipt: body['receipt'], code, seatId: this.seatId,
        ...(body['unknownAfter'] === true ? { unknownAfter: true as const } : {}), ...(body['restoredSince'] === true ? { restoredSince: true as const } : {}), ...again,
        acks: row.entries.map(() => ({ ack: 'landed' as const })),
      }, false);
      this.b.landed++;
      return;
    }
    // An answer that refuses the whole request: the ledger wrote nothing of it.
    done({ at, status: reply.status, receipt: null, code, seatId: this.seatId, ...again, acks: [] }, false);
    this.b.refused[code] = (this.b.refused[code] ?? 0) + 1;
    // A question ("do you hold this receipt?") and a request sent again by a later sweep are answered by their refusal; anything else stops.
    if (o?.resend !== true && !this.probeRows.has(n) && FATAL[code] !== undefined) this.fatal = { code, line: FATAL[code] };
  }

  /** Ask the ledger whether it holds a receipt: a hello that names it. `held`, `lost`, or no usable answer. */
  async probe(client: PlaneClient, receipt: string): Promise<'held' | 'lost' | 'unknown'> {
    const r = await client.post(WITNESS_HELLO_ROUTE, {}, undefined, undefined, { after: receipt, probe: true });
    if (r.ok) return 'held';
    return r.status === 409 && replyCode(r.body) === WITNESS_AFTER_UNKNOWN ? 'lost' : 'unknown';
  }

  /**
   * The ledger said it was restored. Which of the journal's receipts does it still hold?
   * (It refuses a receipt it does not hold from a seat it has answered since the restore, so
   * asking tells: this runs only after this sweep's hello.)
   *
   * WHAT IS ALREADY KNOWN, before any question:
   *   - the answer that said so. `unknownAfter`: the receipt its request named is LOST.
   *     `restoredSince` alone: the receipt its request named is HELD (the ledger took the
   *     request without a word about it), and so is everything before it.
   *   - every question an earlier sweep asked in THIS search: they are rows of the journal
   *     (`probe`), answered after the answer that said so. The search goes on from them.
   *   - the log the ledger has is an exact prefix of the one it had. So among the receipts
   *     whose place in the ledger's order the journal knows, those held are a prefix: one
   *     held means all before it are, one lost means all after it are.
   *   - a receipt whose place is NOT known (it came back for a request sent again) stands
   *     after the receipt its own request named: that one lost, it is lost. And it stands
   *     before the receipt of any request that named IT: that one held, it is held.
   * Never asked about: a receipt an earlier search already found gone, and anything given
   * at or after the answer that said so.
   *
   * What is left is asked: the placed receipts by halving, the others one by one. At most
   * `probesMax` questions a SWEEP. Out of questions, or the ledger stops answering: false,
   * nothing is concluded, and the next sweep goes on from what this one learned.
   */
  async searchRestore(client: PlaneClient, owed: { seen: number; lost: string | null }): Promise<boolean> {
    const rows = this.journal.rows().filter((r): r is PostRow => r.kind === 'post');
    const known = new Map<string, 'held' | 'lost'>();
    for (const r of rows) {
      if (r.answer === null || r.sentAfter === null) continue;
      // The answer that said so.
      if (r.answer.n === owed.seen) known.set(r.sentAfter, r.answer.unknownAfter === true ? 'lost' : 'held');
      // This search's earlier questions.
      else if (r.probe === true && r.answer.n > owed.seen) {
        if (r.answer.receipt !== null) known.set(r.sentAfter, 'held');
        else if (r.answer.code === WITNESS_AFTER_UNKNOWN) known.set(r.sentAfter, 'lost');
      }
    }
    const all = this.journal.receipts().filter((r) => !r.lost && r.answerN < owed.seen);
    const placed = all.filter((r) => r.order !== null);
    const unplaced = all.filter((r) => r.order === null);
    let lo = -1;
    let hi = placed.length; // the first one known to be gone
    placed.forEach((r, i) => {
      const k = known.get(r.receipt);
      if (k === 'held') lo = Math.max(lo, i);
      if (k === 'lost') hi = Math.min(hi, i);
    });
    let asked = 0;
    const ask = async (receipt: string): Promise<'held' | 'lost' | null> => {
      if (asked++ >= this.probesMax) return null;
      const a = await this.probe(client, receipt);
      if (a === 'unknown') return null;
      known.set(receipt, a);
      return a;
    };
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const a = await ask(placed[mid]!.receipt);
      if (a === null) return false;
      if (a === 'held') lo = mid; else hi = mid;
    }
    placed.forEach((r, i) => known.set(r.receipt, i <= lo ? 'held' : 'lost'));
    // The receipts with no known place. What each request named, and which requests named each.
    const namedBy = new Map<string, string | null>(rows.filter((r) => r.answer?.receipt).map((r) => [r.answer!.receipt!, r.sentAfter]));
    const namers = (receipt: string) => rows.filter((r) => r.sentAfter === receipt && r.answer?.receipt).map((r) => r.answer!.receipt!);
    const settle = (): boolean => {
      let moved = false;
      for (const u of unplaced) {
        if (known.has(u.receipt)) continue;
        const named = namedBy.get(u.receipt) ?? null;
        if (named !== null && known.get(named) === 'lost') { known.set(u.receipt, 'lost'); moved = true; }
        else if (namers(u.receipt).some((x) => known.get(x) === 'held')) { known.set(u.receipt, 'held'); moved = true; }
      }
      return moved;
    };
    while (settle()) { /* until nothing more follows */ }
    for (const u of unplaced) {
      if (known.has(u.receipt)) continue;
      if ((await ask(u.receipt)) === null) return false;
      while (settle()) { /* an answer can settle others */ }
    }
    const gone = [...placed.slice(hi).map((r) => r.receipt), ...unplaced.filter((u) => known.get(u.receipt) === 'lost').map((u) => u.receipt)];
    this.journal.restore(this.at(), { seen: owed.seen, lost: owed.lost, lastHeld: lo >= 0 ? placed[lo]!.receipt : null, gone });
    return true;
  }

  /**
   * Put back in line what the journal shows a restored ledger lost, once per restore (the
   * store remembers which it has caught up with):
   *   an item      sent again with its ORIGINAL nonce and NO receipt (an explicit null, never
   *                the request's: its ruling was already made, so it must not be drawable).
   *                It keeps its ruling and goes straight back to `ruled` when the ledger has
   *                taken it: never through the ruler again. An item in two lost rows (it
   *                changed) is one item.
   *   a ruling     whose item the ledger still holds: posted again as stored.
   *   a hold       raised again.
   *   an outcome   back to pending; one whose ruling was lost waits for that ruling.
   *   an item not yet answered for, whose receipt the ledger lost: sent with no receipt.
   * An entry the ledger had refused, called stale, or not named was never in its log: nothing
   * of it is sent again.
   */
  applyRestores(): void {
    const rows = this.journal.rows();
    for (const c of rows) {
      // "Applied" is kept by the restore row's own LINK, not its number: a new journal (after the old one was lost)
      // numbers its rows from 1 again, and a number of the old journal would hide a restore of the new.
      if (c.kind !== 'restore' || this.store.witnessMeta(`restoreApplied:${c.link}`) === '1') continue;
      const gone = new Set(this.journal.goneIn(c.n));
      const rec = { lostReceipts: gone.size, items: 0, itemsGone: 0, rulings: 0, holds: 0, outcomes: 0, unsent: 0 };
      const nonces = new Set<string>();
      for (const row of rows) {
        if (row.kind !== 'post' || row.answer === null || row.answer.receipt === null || !gone.has(row.answer.receipt)) continue;
        row.entries.forEach((e, i) => {
          const a = row.answer!.acks[i];
          if (!a || a.ack === 'none' || a.ack === 'refused' || a.ack === 'stale') return;
          if (e.type === 'item') {
            if (nonces.has(e.nonce)) return;
            nonces.add(e.nonce);
            if (this.store.witnessRequeueByNonce(e.nonce)) rec.items++; else rec.itemsGone++;
          }
          else if (e.type === 'ruling') {
            if (this.store.witnessRerule(e.itemId)) rec.rulings++;
            const id = a.rulingId ?? e.rulingId;
            if (id !== null) this.store.witnessWatchLost(id);
          }
          else if (e.type === 'hold') { if (this.store.witnessRehold(e.itemId)) rec.holds++; }
          else if (e.type === 'outcome') { if (this.store.witnessOutcomePending(e.rulingId, e.outcome, e.basis)) rec.outcomes++; }
        });
      }
      rec.unsent = this.store.witnessDropLostAfters(gone);
      // A journal with a gap before this row does not cover everything the store has sent (the journal before it was
      // lost, or put back from an older copy): it cannot say what the ledger lost. Then everything goes again, in a pass
      // that is this restore's own (its link): an item it has taken is not taken again by it, and IS taken again by the
      // pass of a later restore. The pass is skipped in ONE case only: the request whose answer told of the restore named
      // a receipt the ledger HOLDS, and that receipt was given AFTER the latest gap. Then everything up to that receipt is
      // in the ledger's log, and the journal knows everything since the gap. Not skipped: a request that named no receipt
      // (the first hello of a new journal), one whose receipt the ledger lost, and one that named a receipt from BEFORE
      // the gap (what was sent between that receipt and the gap is what the journal does not know).
      const gap = rows.filter((g) => g.kind === 'gap' && g.n < c.n).pop();
      if (gap !== undefined) {
        const told = rows.find((q): q is PostRow => q.kind === 'post' && q.answer?.n === c.seen);
        const named = told?.sentAfter ?? null;
        const namedRow = named === null ? undefined : rows.find((q) => q.kind === 'post' && q.answer?.receipt === named);
        const coveredSinceGap = c.lost === null && told?.answer?.unknownAfter !== true && namedRow !== undefined && namedRow.n > gap.n;
        if (!coveredSinceGap) this.store.setWitnessMeta('requeueAll', c.link);
      }
      this.store.setWitnessMeta(`restoreApplied:${c.link}`, '1');
      const was = this.b.recovery;
      this.b.recovery = was ? { lostReceipts: was.lostReceipts + rec.lostReceipts, items: was.items + rec.items, itemsGone: was.itemsGone + rec.itemsGone, rulings: was.rulings + rec.rulings, holds: was.holds + rec.holds, outcomes: was.outcomes + rec.outcomes, unsent: was.unsent + rec.unsent } : rec;
    }
  }

  /** The part of `applyRestores` that goes on over several sweeps: every item the store holds a nonce for, `REQUEUE_PER_SWEEP` a sweep. */
  requeueEverything(): void {
    const pass = this.store.witnessMeta('requeueAll') ?? '';
    if (pass === '') return;
    const r = this.store.witnessRequeueAll(pass, REQUEUE_PER_SWEEP);
    this.everything = { items: r.requeued, left: r.left };
    if (r.left === 0) this.store.setWitnessMeta('requeueAll', '');
  }

  /** One open row of an earlier sweep, sent again as it was: the same bytes under the same post id. Null: it could not be sent (no body). */
  private async again(client: PlaneClient, row: PostRow): Promise<Reply | null> {
    // A hello's body is its witness fields and nothing else, and the row holds all three: it can always be sent again.
    const body = this.store.getPending(row.post)?.body ?? (row.route === WITNESS_HELLO_ROUTE ? { witness: { post: row.post, after: row.sentAfter, edgeAt: row.sentAt } } : null);
    if (body === null) return null;
    this.b.resent++;
    return client.resend(row.route, body, row.n);
  }
  private close(row: PostRow, code: string) {
    this.journal.answer(row.n, { at: this.at(), status: null, receipt: null, code, seatId: this.seatId, acks: [] }, { first: false });
    this.store.dropPending(row.post);
    this.b.closed[code] = (this.b.closed[code] ?? 0) + 1;
  }

  /**
   * Every open HELLO of an earlier sweep, oldest first, BEFORE this sweep's own: the same
   * bytes under the same post id. The ledger answers one it had taken with its first receipt
   * (and says again what it said of it: that is how a restore is learned when the first
   * answer was lost); one it never got, it takes now. NEVER GIVEN UP: an open hello is sent
   * again by every sweep until it is answered, however long the ledger was away, and whatever
   * seat the edge now holds (a hello carries nothing of a seat's). False: one got no answer,
   * and nothing new may be sent (a new hello in its place could be refused for ever).
   */
  async resolveHellos(client: PlaneClient): Promise<boolean> {
    for (const row of this.journal.pending().filter((r) => !this.mine.has(r.n) && r.route === WITNESS_HELLO_ROUTE)) {
      const r = await this.again(client, row);
      if (r !== null && !r.ok && stillOpen(r.status)) return false;
    }
    return true;
  }

  /**
   * The OTHER open rows of earlier sweeps, AFTER this sweep's hello (and after the search and
   * the catching up, when a restore was found), oldest first, each as it was. A row is closed
   * without sending only when the seat is not the one that wrote it (a post id belongs to its
   * seat, and its items name the old seat's receipts) or its kept body is gone (it goes with
   * the retention), or has waited `OPEN_ROW_MAX_MS` (14 days) with no answer (`EDGE_TIMED_OUT`).
   * A row that gets no answer WAITS, attempts are not counted against it, and
   * the sweep goes on: only its route is held back for this sweep (`waiting`), so one request
   * does not become one more open row a sweep. A row that names a receipt the ledger lost is
   * refused whole: closed with the ledger's code, and the sweep sends what is due itself.
   */
  async resolveOthers(client: PlaneClient): Promise<void> {
    for (const row of this.journal.pending().filter((r) => !this.mine.has(r.n) && r.route !== WITNESS_HELLO_ROUTE)) {
      if (row.seatId !== this.seatId) { this.close(row, 'EDGE_SEAT_CHANGED'); continue; }
      // Not for ever: a request that has had no answer for `OPEN_ROW_MAX_MS` is closed, and its route is free again.
      // NEVER a row the copy guard stopped (R5): it never left, and closed as timed out it would read as one that may have.
      // It waits, like an open hello, until it is sent again and answered, or `witness retire` closes it as never sent.
      if (!this.journal.isStopped(row.n) && this.now().getTime() - Date.parse(row.sentAt) > OPEN_ROW_MAX_MS) { this.close(row, 'EDGE_TIMED_OUT'); continue; }
      // The keyed content hash (12/7): an items request journaled before this build (or for a ledger that did not yet take
      // the word) holds observations that do not say their hash is keyed. To a ledger that takes the word it would be
      // refused whole. It is closed, never sent: its items are still in line, and the sweep sends them itself, keyed.
      if (this.keyed && row.route === '/v1/items' && row.entries.some((e) => e.type === 'item' && e.contentKeyed !== true)) { this.close(row, EDGE_CONTENT_UNKEYED); continue; }
      const r = await this.again(client, row);
      if (r === null) { this.close(row, 'EDGE_NO_BODY'); continue; }
      if (!r.ok && stillOpen(r.status)) this.waiting.add(row.route);
    }
  }

  /** The copy guard is asked for the rest of this run (`witness.copyGuard` on and the plan offers it). */
  enableGuard(client: PlaneClient, dataDir: string): void {
    this.guardWith = { client, dataDir };
    this.guardBlock ??= { asked: 0, stopped: 0 };
  }
  /** The ledger answered 404 (an older ledger): the guard is off for the rest of this run, with a notice (H4, founder question 6). */
  guardAbsent(): void {
    this.guardWith = null;
    if (!this.notices.includes(COPY_GUARD_ABSENT_NOTICE)) this.notices.push(COPY_GUARD_ABSENT_NOTICE);
  }

  /**
   * THE CHECK (design section 3, rules 1 to 7). `before`: the number of this request's own row (journaled first), or null at
   * the run's opening check (no row of its own). Asks once (a read: one attempt).
   *   404: the ledger has no such route: `absent`. No usable answer (no response, 5xx, 429, a body without a post): `down`.
   *   `post` null (the seat has no receipt yet), or a post of ANY post row of this journal (answered or open): `pass`.
   *   Otherwise `pass` only when the row written just before this request's own is a `gap` or `earlier-record` row (the
   *   person's word lets exactly ONE request through: its receipt is then the seat's newest, and its post is here).
   *   Otherwise: `behind`.
   */
  async askGuard(before: number | null): Promise<GuardAnswer> {
    const g = this.guardWith;
    if (g === null) return { kind: 'pass' };
    const r = await g.client.get(COPY_GUARD_ROUTE);
    this.guardBlock!.asked++;
    if (r.status === 404) return { kind: 'absent' };
    const body = typeof r.body === 'object' && r.body !== null ? r.body as Record<string, unknown> : null;
    if (!r.ok || body === null || !('post' in body)) return { kind: 'down', why: r.ok ? 'an answer without a post' : r.error };
    const post = body['post'];
    if (post === null) return { kind: 'pass' };
    if (!isUuid(post)) return { kind: 'down', why: 'an answer whose post is not a post id' };
    if (this.journal.holdsPost(post)) return { kind: 'pass' };
    const prior = this.journal.kindBefore(before);
    if (prior === 'gap' || prior === 'earlier-record') return { kind: 'pass' };
    return { kind: 'behind', post };
  }

  /** The guard's answer stops this run: the line, the run record, and (Q9) the note an interactive command says. */
  private refuse(post: string): void {
    this.guardBlock!.behind = post;
    this.fatal = { code: EDGE_RECORD_BEHIND, line: copyGuardBehindLine(post) };
    noteGuardRefusal(this.guardWith!.dataDir, this.at(), post, this.journal.lastN());
  }

  /**
   * The copy guard before a NEW request (`PlaneClient.post`, after its row is journaled). Null: send it. Otherwise the
   * request never leaves: its row stays OPEN (charged by the verifier like any request the ledger never answered, until it
   * is sent again and answered), is marked stopped (never closed after 14 days; `witness retire` closes it
   * `EDGE_NEVER_SENT`), and the run stops.
   */
  async guard(n: number): Promise<Reply | null> {
    if (this.guardWith === null) return null;
    const a = await this.askGuard(n);
    if (a.kind === 'pass') return null;
    if (a.kind === 'absent') { this.guardAbsent(); return null; }
    this.journal.markStopped(n);
    this.guardBlock!.stopped++;
    if (a.kind === 'down') {
      this.fatal = { code: EDGE_GUARD_NO_ANSWER, line: COPY_GUARD_NO_ANSWER_LINE };
      return { ok: false, status: null, body: null, error: `not sent: the copy guard got no usable answer (${a.why})` };
    }
    this.refuse(a.post);
    return { ok: false, status: null, body: null, error: 'not sent: the ledger says this data folder is behind (EDGE_RECORD_BEHIND)' };
  }

  /**
   * Q8b: the run's OPENING check was told "behind". The run's hello is journaled and closed at once with the edge's code
   * `EDGE_RECORD_BEHIND`: never sent, never sent again. A dated trace in the person's own file that the ledger said so.
   */
  behindAtOpening(post: string): void {
    const { n } = this.begin(WITNESS_HELLO_ROUTE, {});
    this.close(this.journal.row(n) as PostRow, EDGE_RECORD_BEHIND);
    this.refuse(post);
  }

  block(): WitnessBlock {
    const owed = this.journal.restoreOwed() !== null;
    return {
      ...this.b, seatId: this.seatId, hello: this.helloReceipt, held: this.journal.receipts().length, ...(this.seatChanged ? { seatChanged: true as const } : {}), ...(owed ? { recoveryOwed: true as const } : {}),
      ...(this.everything ? { everything: this.everything } : {}), ...(this.waiting.size ? { waiting: [...this.waiting].sort() } : {}),
      ...(this.unkeyedOwed > 0 ? { unkeyedOwed: this.unkeyedOwed } : {}),
      ...(this.guardBlock !== null ? { copyGuard: { ...this.guardBlock } } : {}),
    };
  }
}

/**
 * Whether this data folder's journal says the install is RETIRED. Read-only; false when there is no journal (so a data
 * folder that never witnessed is asked nothing more than whether a file exists) or when it cannot be read.
 */
export function retiredDataFolder(dataDir: string): boolean {
  if (!Journal.exists(dataDir)) return false;
  try {
    const kept = Journal.open(dataDir, { readOnly: true });
    try { return kept?.isRetired() === true; } finally { kept?.close(); }
  } catch { return false; }
}

export type WitnessOpen =
  /** `witness.enabled` is off. */
  | { kind: 'off' }
  /** On, and the ledger issues no receipts; there is no journal. The sweep runs unwitnessed and says so. */
  | { kind: 'inactive'; notice: string }
  /** The sweep must not run: read nothing, post nothing, exit as refused. */
  | { kind: 'refused'; line: string; session?: WitnessSession }
  /** A request of the preflight got no answer: as with the ledger away, read nothing. */
  | { kind: 'offline'; why: string; session: WitnessSession }
  | { kind: 'on'; session: WitnessSession };

/**
 * The witness's part of a sweep's preflight, after the plan and the pack registration and
 * BEFORE any page is read or any model runs:
 *   1. the journal must be what the store says it should be: an edge that has witnessed and
 *      whose journal is gone, empty or unreadable is refused (it never starts a new one).
 *   2. the capability gate: witness fields are sent only when the switch is on AND the plan
 *      says `capabilities.witness === true`. A journal that is not empty and a plan without
 *      the flag: refused. A journal whose last row says the install is RETIRED: refused.
 *   3. open hellos of earlier sweeps are sent again, as they were. One with no answer stops here.
 *   4. the hello (`POST /v1/receipts`), naming the newest receipt.
 *   5. when an answer said the ledger was restored and that is not yet dealt with: the search
 *      for what the ledger still holds, and the catching up.
 *   6. the other open rows of earlier sweeps are sent again, as they were.
 */
export async function openWitness(o: { enabled: boolean; dataDir: string; plan: unknown; client: PlaneClient; store: Store; token: string; now: () => Date; probesMax?: number; startWithUnkeyedOwed?: boolean; copyGuard?: boolean }): Promise<WitnessOpen> {
  if (!o.enabled) return { kind: 'off' };
  const caps = typeof o.plan === 'object' && o.plan !== null ? (o.plan as { capabilities?: unknown }).capabilities : undefined;
  const issues = typeof caps === 'object' && caps !== null && (caps as { witness?: unknown }).witness === true;
  const state = Journal.state(o.dataDir);
  // The store's own note that this edge has journaled a request. A journal that is not there to match it was lost:
  // never replaced by a new one (whose first hello would say `after: null`, as if the edge had never held a receipt).
  const witnessedBefore = o.store.witnessed() && o.store.witnessMeta('journaled') === '1';
  if (state === 'unreadable' || (witnessedBefore && state !== 'ok')) return { kind: 'refused', line: WITNESS_JOURNAL_LOST_LINE };
  // A retired install sends nothing more: refused before the store is touched and before any request, whatever the plan says.
  if (state === 'ok' && retiredDataFolder(o.dataDir)) return { kind: 'refused', line: WITNESS_RETIRED_LINE };
  if (!issues) {
    // A ledger that stops witnessing must not silently get unwitnessed writes from an edge that has a journal.
    if (state === 'ok') return { kind: 'refused', line: WITNESS_STOPPED_LINE };
    return { kind: 'inactive', notice: WITNESS_NOT_ISSUED_NOTICE };
  }
  // The keyed content hash: "0 owed before witnessing" is checked, not only advised. An edge that would START witnessing
  // (no journal yet) while unkeyed items still owe a post is refused, unless the person has said they accept it. Once
  // a journal exists this never refuses (an edge that witnesses must not be wedged by it): the count goes in the run record.
  // Owed: an unkeyed row's own posts, AND an outcome waiting for a superseded ruling (its item has since changed and is
  // keyed, but the outcome names the ruling's id, which may be made from the unkeyed hash).
  const hashes = o.store.contentHashStatus();
  const unkeyedOwed = hashes.owed + hashes.supersededOwed;
  if (state !== 'ok' && unkeyedOwed > 0 && o.startWithUnkeyedOwed !== true) return { kind: 'refused', line: witnessUnkeyedOwedLine(unkeyedOwed) };
  const journal = Journal.open(o.dataDir, { create: true })!;
  o.store.enableWitness();
  const session = new WitnessSession({ journal, store: o.store, now: o.now, keyed: planTakesKeyed(o.plan), ...(o.probesMax !== undefined ? { probesMax: o.probesMax } : {}) });
  session.unkeyedOwed = unkeyedOwed;
  const prevSeat = journal.lastSeat();
  // The same token is the same seat: then the edge knows its seat before the ledger says it.
  const mark = o.store.tokenMark(o.token);
  if (prevSeat !== null && o.store.witnessMeta('seatMark') === mark && o.store.witnessMeta('seatId') === prevSeat) session.seatId = prevSeat;
  o.client.useWitness(session);
  // The store's own note that this edge journals, set BEFORE the first row can exist: a process that ends in between
  // leaves "witnessed, and no journal", which is refused (never "no note, and a journal that may then be lost unseen").
  o.store.setWitnessMeta('journaled', '1');
  // Bodies that belong to no open row (the process ended between a body and its row, or between an answer and the body's removal).
  o.store.dropPendingExcept(new Set(journal.pending().map((r) => r.post)));
  // 2b. THE COPY GUARD'S OPENING CHECK (CG-b): with `witness.copyGuard` on and a plan that offers it. Before anything is
  // sent, an open hello of an earlier sweep included. Passing, nothing is written. Behind: the run's hello is journaled and
  // closed at once `EDGE_RECORD_BEHIND` (Q8b), and the run is refused. No answer: offline, nothing written, nothing sent.
  // CG-b fix round 1: with the guard off (way out 5 of the message is "turn witness.copyGuard off and sweep"), a refusal
  // noted earlier is no longer anything to act on: the note goes. (It goes too on any run whose hello is answered, below.)
  if (o.copyGuard !== true) clearGuardRefusal(o.dataDir);
  if (o.copyGuard === true) {
    if ((caps as { copyGuard?: unknown }).copyGuard !== true) session.notices.push(COPY_GUARD_NOT_OFFERED_NOTICE);
    else {
      session.enableGuard(o.client, o.dataDir);
      const a = await session.askGuard(null);
      if (a.kind === 'absent') session.guardAbsent();
      else if (a.kind === 'down') return { kind: 'offline', why: `${COPY_GUARD_NO_ANSWER_LINE} (${a.why})`, session };
      else if (a.kind === 'behind') { session.behindAtOpening(a.post); return { kind: 'refused', line: session.fatal!.line, session }; }
      else clearGuardRefusal(o.dataDir);
    }
  }
  // 3. Open hellos first, as they were, BEFORE any new hello.
  if (!(await session.resolveHellos(o.client))) {
    return { kind: 'offline', why: 'the ledger did not answer a hello of an earlier sweep that was sent again; nothing new was sent', session };
  }
  if (session.fatal) return { kind: 'refused', line: session.fatal.line, session };
  // 4. The hello, naming the newest receipt held. Never without it. Before any other request of this sweep: nothing may
  // move the newest receipt before the ledger has said whether it was restored.
  const hello = await o.client.post(WITNESS_HELLO_ROUTE, {});
  const stop = ((s: WitnessSession) => s.fatal)(session);
  // The copy guard got no answer before the hello: the ledger away, as an unanswered hello is (its row stays open, stopped).
  if (stop?.code === EDGE_GUARD_NO_ANSWER) return { kind: 'offline', why: stop.line, session };
  if (stop) return { kind: 'refused', line: stop.line, session };
  if (!hello.ok) return { kind: 'offline', why: `the ledger did not answer the hello (${hello.error})`, session };
  if (session.helloReceipt === null || session.seatId === null || session.personId === null) return { kind: 'offline', why: 'the ledger answered the hello without a receipt, a person or a seat', session };
  session.seatChanged = prevSeat !== null && prevSeat !== session.seatId;
  // A run whose hello the ledger answered sends: whatever refusal was noted before is over.
  clearGuardRefusal(o.dataDir);
  o.store.setWitnessMeta('seatMark', mark);
  o.store.setWitnessMeta('seatId', session.seatId);
  // 5. An answer (this hello's, or one before it) said the ledger was restored, and no `restore` row deals with it yet.
  const owed = journal.restoreOwed();
  if (owed !== null && !(await session.searchRestore(o.client, owed))) {
    const f = ((s: WitnessSession) => s.fatal)(session);
    if (f) return { kind: 'refused', line: f.line, session };
    return { kind: 'offline', why: 'the ledger said it was restored from a backup, and the search for which of this edge\'s receipts it still holds could not be finished', session };
  }
  session.applyRestores();
  session.requeueEverything();
  // 6. The other open rows, as they were. After the catching up: what a restore lost is already marked to go again.
  await session.resolveOthers(o.client);
  const stopped = ((s: WitnessSession) => s.fatal)(session);
  if (stopped) return { kind: 'refused', line: stopped.line, session };
  return { kind: 'on', session };
}
