import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalBytes, hashCanonical, HEX256, SENDER_BUCKET_LABEL, type Hex256, type Ruling } from '@bantuo/core';
import type { RawItem, RawParty, ThreadMessage, ThreadRead } from '@bantuo/packs';
import { x } from '@bantuo/packs';
import { tightenDir } from './lock.ts';
import { blindIndex, contentKey, keyedContentHash, open, seal, senderBucket, storeKeys, type StoreKeys } from './crypto.ts';
import type { ExtractRecord } from './extract.ts';
import { localZone, moveShown } from './thread-zone.ts';

/**
 * The edge's local store (roadmap P3.5; design, "Data lifecycle and deletion"): one SQLite
 * file under the data folder. Bodies, party names, extracted fields and rulings are sealed
 * with AES-256-GCM under the store key from the keychain; the clear columns hold only refs,
 * kinds, hashes, times and states. An item is keyed by channel + external ref. Items not
 * seen for `retentionDays` (90 at most) are deleted at the start of every sweep.
 *
 * Threads (T4 P2): a conversation opened for a DM item is kept here too, keyed by the item:
 * its thread id, its messages in order and a summary. The participant's name, every message
 * (time, day, text) and the summary are sealed like the item's body; a message's hash is
 * keyed (an HMAC under the store key), so the clear column cannot be matched against guessed
 * texts. A thread goes when its item goes (the same 90-day rule). Nothing of a thread is
 * ever posted. A thread is bound to its conversation (review of #11362, M1): its thread id and
 * the participant's profile link (sealed) are kept, and a later read for the same item that
 * shows another of either is refused whole (`thread_other_conversation`).
 * At most `THREAD_MAX_MESSAGES` messages are kept per thread: the oldest go first, and the
 * thread is then marked as missing its start (second review of #11362, N2).
 *
 * Each item moves through: new → extracted → posted → (held | ruled → done). A change of
 * content sends it back to new; it is extracted and ruled again as its next observation.
 *
 * The content hash (12/7) is KEYED: an HMAC under a key derived from the store key, with a
 * subkey per item (`keyedContentHash` in `crypto.ts`). So the three clear hash columns here
 * (`item.content_hash`, `outcome_watch.content_hash`, `thread.read_for`), and the same value
 * wherever the edge sends it, cannot be matched against a guessed text without the key. Each
 * item row says which form its hash is in (`hash_scheme`): 2, keyed; 1, the unkeyed SHA-256
 * every row had before, kept ONLY on a row first read before the keyed build, and only until
 * its content changes (see `Store.upsert`, the migration in the constructor, `Store.rekey`).
 * Replacing an unkeyed hash also cleans its old bytes out of the store's files (`Store.scrub`):
 * a replaced value otherwise stays readable in the write-ahead file and in unused pages.
 * The other two columns hold copies of the item row's hash as it was when they were written,
 * and are only ever compared with it for equality, so they need no scheme of their own: a
 * copy made of a scheme-1 hash equals the row until the row changes, and moves with the row
 * when the row is re-keyed.
 */

/** Which form an item row's content hash is in: 1, unkeyed (a row first read before the keyed build); 2, keyed. */
export type HashScheme = 1 | 2;

export type ItemState = 'new' | 'extracted' | 'posted' | 'ruled' | 'held' | 'done';

export interface Flags {
  readonly triggerHits: string[];
  readonly firstOfKind: boolean;
  readonly personWritten: boolean;
  /**
   * Short page fields the pack read (a DM row's `unread`, from the structure; `last-speaker`,
   * INFERRED from the preview's opening words, which the other person writes: F14). Not
   * content: short words from a fixed set. Sent as digest fields, given to the ruler.
   */
  readonly pageFields?: Readonly<Record<string, string>>;
}

export interface RulingRecord {
  /** The ruling as it will be posted. With a draft (T4 P3b), its `draft`, `draftMarks` and `contextNote` are in here, checked. */
  readonly ruling: Omit<Ruling, 'itemId'>;
  readonly claudeCodeVersion: string | null;
  /**
   * T4 P3b: the draft stage has decided for this ruling (a draft was made, or none will be).
   * A draft rides only in a ruling's FIRST post, so the decision is made once, before that
   * post, and kept with the ruling: a post that failed is sent again as it was, never drafted
   * again. Absent: not decided yet (the ruling may be held back for its thread).
   */
  readonly drafted?: boolean;
  /** The drafter's Claude Code version, when a drafter ran for this ruling. Local only. */
  readonly drafterVersion?: string;
  /**
   * The newest message of the thread the draft answers, as it was when the draft was written
   * (review of the edge drafter, L1): its keyed hash and its time label. Before a kept draft is
   * posted, the stored thread's newest message must still be this one; otherwise the draft
   * answers an older message, and the ruling is posted without it. Local only: never sent.
   */
  readonly draftFor?: { readonly hash: string; readonly time: string };
  /**
   * The plane refused this ruling's draft parts with this code (review, M2), or the edge took
   * them off before a post (`stale`, `list`): the ruling is kept without them and posted bare.
   * A code, never text. Local only.
   */
  readonly draftRefused?: string;
  /** X parity (12/16): the drafter that wrote this ruling's draft was given the alternate block. Local only: never sent. */
  readonly altAsked?: true;
}

export interface StoredItem {
  readonly key: string;
  readonly channel: string;
  readonly kind: string;
  readonly externalRef: string;
  readonly deepLink: string;
  readonly threadRef: string | null;
  readonly manifestHash: string;
  readonly party: RawParty;
  readonly partyKey: string;
  readonly body: string;
  readonly contentHash: Hex256;
  /** The form `contentHash` is in. Only a scheme-2 hash is sent with the word that it is keyed (`ItemDigest.contentKeyed`). */
  readonly hashScheme: HashScheme;
  readonly receivedAt: string;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly state: ItemState;
  readonly itemId: string | null;
  /** Party keys P2 (12/20): the ledger took this item at least once (a changed row's `itemId` is null again until re-posted). */
  readonly everPosted: boolean;
  readonly flags: Flags;
  readonly extract: ExtractRecord | null;
  readonly ruling: RulingRecord | null;
}

export type UpsertStatus = 'new' | 'changed' | 'unchanged';

/** What an item row holds for the witness (F7 piece 3; `Store.enableWitness`). */
export interface ItemWitness { readonly nonce: string | null; readonly after: string | null; readonly afterSeat: string | null; readonly resend: boolean; readonly observation: number | null }
/**
 * The `sweep_id` of a watched ruling the ledger LOST (a restore): no outcome is posted for it until the ruling is
 * acknowledged again. Never a real sweep id (those start with a date).
 */
export const WITNESS_LOST_SWEEP = 'witness-lost';

/** The store's folder and files (GAP-195): only their owner may read them. */
export const STORE_DIR_MODE = 0o700;
export const STORE_FILE_MODE = 0o600;

/** A text to compare by: case, width and spacing do not count. */
const plainText = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
export const itemKey = (channel: string, externalRef: string) => `${channel}|${externalRef}`;
/**
 * The UNKEYED hash of a kind and a body: SHA-256 of canonical `{kind, body}`. Anyone who can
 * guess the body can recompute it, so it is never stored for, or sent as, a new observation.
 * Two uses are left: comparing a fresh read against a row first read before the keyed build
 * (`unkeyedItemContentHash`), and the baseline replay, which needs a well-formed hash for a
 * ruling context it builds in memory and throws away. That context is made over the canary's
 * constant text and over the text of stored messages of real conversations (a replay's
 * turn); the hash exists only in memory for the length of the call, there is no item (so no
 * item key to key it under), and it is never stored, never journaled and never posted.
 */
export const contentHashOf = (kind: string, body: string): Hex256 => hashCanonical({ kind, body });

/** What of a read its content hash is made from. */
export type HashedRead = Pick<RawItem, 'kind' | 'body' | 'changeBasis'>;

/**
 * What an item's content hash covers: the hash that decides whether it is new, changed or
 * unchanged, here and (as the digest's `contentHash`) on the plane, which voids and re-rules
 * an item only when it changes.
 *
 * The whole body, unless the pack names a `changeBasis`: the parts of the body that
 * decide a change (a DM row's name and preview, leaving out its date label and unread count,
 * which age and clear on their own). The basis is used only when every part is a non-empty
 * exact substring of the body; otherwise the hash falls back to the whole body, which can
 * only cause an extra re-ruling, never a missed change. The body itself is stored and
 * span-checked as before.
 */
export function contentHashInput(raw: HashedRead): { kind: string; basis: string[] } | { kind: string; body: string } {
  const basis = raw.changeBasis;
  if (basis && basis.length > 0 && basis.every((p) => typeof p === 'string' && p.length > 0 && raw.body.includes(p))) {
    return { kind: raw.kind, basis: [...basis] };
  }
  return { kind: raw.kind, body: raw.body };
}

/**
 * The content hash of an item as read: KEYED (scheme 2). `key` is the content key
 * (`contentKey(storeKey)`), `itemKey` the store's key of the item (`itemKey`). The only form
 * a new or changed observation is hashed in.
 */
export function itemContentHash(key: Buffer, itemKey: string, raw: HashedRead): Hex256 {
  return keyedContentHash(key, itemKey, canonicalBytes(contentHashInput(raw))) as Hex256;
}

/**
 * The same read hashed the way every row was before the keyed build (scheme 1): unkeyed.
 * Kept ONLY to compare a fresh read against a scheme-1 row, so such a row reads `unchanged`
 * until its content really moves. Never stored and never sent for a new observation.
 */
export function unkeyedItemContentHash(raw: HashedRead): Hex256 {
  return hashCanonical(contentHashInput(raw));
}

/** What `bantuo-edge content-hash status` prints (`Store.contentHashStatus`). Counts only. */
export interface ContentHashStatus {
  /** Item rows in all, and those whose hash is keyed. */
  readonly items: number;
  readonly keyed: number;
  /** Rows whose hash is unkeyed: first read before the keyed build and not changed since. */
  readonly unkeyed: number;
  /**
   * Unkeyed rows that still owe the ledger a post that carries their hash, or an id made from it: the item itself, its
   * hold, its ruling (states `new`, `extracted`, `posted`, `ruled`), or an observed outcome waiting to be posted (it
   * names the ruling's id). The number to bring to 0 before witnessing is turned on.
   */
  readonly owed: number;
  /** Unkeyed rows with nothing owed now and a ruling still watched for an outcome: an outcome observed later would name that ruling's id. */
  readonly watched: number;
  /**
   * SUPERSEDED rulings (12/8, piece 5b): a watched ruling made on content its item no longer has (the item changed, or is
   * gone), on an item first read before this store's hashes were keyed. Such a ruling's id may be made from the unkeyed
   * hash (it is, when the ruling was made before the item's hash was first keyed; the store does not record which, so each
   * is counted). `supersededOwed`: OUTCOMES waiting to be posted for such a ruling: each names the ruling's id, so each is
   * owed like the outcome of an unkeyed row, and the gate before the first journal counts it. `supersededWatched`: such
   * rulings still watched with nothing waiting: an outcome observed later is posted under that id.
   */
  readonly supersededOwed: number;
  readonly supersededWatched: number;
  /** Since when (a whole second) this store's new hashes are keyed. Null: no keyed build has opened it yet. */
  readonly keyedSince: string | null;
  /** The one rebuild of the store's file that the migration owes has not been done yet (the next open or close of the store by a sweep does it). */
  readonly scrubOwed: boolean;
}

/** One stored message of a conversation. */
export interface StoredThreadMessage extends ThreadMessage {
  readonly ord: number;
  /** Keyed hash of speaker, day (as a date, where the label says one), time and text: what a later read is joined on. */
  readonly hash: string;
  /** True when the read that brought this message did not join up with what was held before it. */
  readonly gapBefore: boolean;
}

export interface StoredThread {
  readonly itemKey: string;
  readonly threadId: string;
  readonly participant: string;
  /** The participant's profile, as the pane's title gave it. Null only for a thread stored before it was kept. */
  readonly participantHref: string | null;
  /**
   * Party keys P2 (12/20): the participant's LinkedIn member id with its case kept, from the newest stored read whose pane
   * named exactly one (`ThreadRead.participantMemberId`). Null when no read named one (a vanity title, several ids), or for
   * a thread stored before it was kept.
   */
  readonly participantMemberId: string | null;
  readonly startMissing: boolean;
  /** When messages were last added. */
  readonly updatedAt: string;
  readonly summary: string | null;
  readonly summaryAt: string | null;
  /** Messages were added since the last summary attempt. */
  readonly summaryStale: boolean;
  /** The instruction screen's pattern, when it hit a message of this thread: no summary, no draft. */
  readonly screenHit: string | null;
  /**
   * The content hash of the item (its row) as it was when the last read of this thread was
   * stored (T4 P3b). The drafter works from a thread only when this equals the item's content
   * hash now: the thread then holds the conversation as the row shows it. Otherwise the row
   * has changed since (a newer message is not in here), or no read was stored for it.
   */
  readonly readFor: string | null;
  readonly messages: StoredThreadMessage[];
}

export interface ThreadMerge {
  readonly added: number;
  readonly total: number;
  /** Set when the read was refused whole: nothing was merged or replaced. */
  readonly refused?: 'thread_other_conversation';
  /** Party keys P2, review of #13068: this read named another member id than the one held: the held one was dropped for good. */
  readonly memberConflict?: true;
  /** 12/19 (b): the read was in another zone than the thread's: how many held messages were moved to it, and how many could not be. */
  readonly zoneMoved?: { readonly moved: number; readonly kept: number };
}

/**
 * A thread whose read failed this many times is backed off (second review of #11362, N1): it is
 * skipped for `THREAD_BACKOFF_MS` from its last failure, then gets one attempt per
 * `THREAD_BACKOFF_MS`. Only a read that is stored resets the count: a change of the row does
 * not (the row is the sender's to change).
 */
export const THREAD_MAX_ATTEMPTS = 2;
export const THREAD_BACKOFF_MS = 24 * 3600e3;
/** The most messages kept for one thread (N2). The oldest are dropped first and the thread is marked `startMissing`. */
export const THREAD_MAX_MESSAGES = 200;
/**
 * How many sweeps a DM ruling's post is held back so that its draft can ride with it (T4 P3b):
 * a draft, its marks and the note are stored only from a ruling's first post, and a DM draft
 * needs the thread, which may still be waiting for its read. After this many sweeps the
 * ruling is posted without a draft. The count is kept per item and only a stored thread read
 * starts it over: a row that changes does not (the sender changes the row at will, and could
 * otherwise keep the card back for as long as they keep writing).
 */
export const DRAFT_WAIT_SWEEPS = 2;
/** Party keys P2, review of #13068: sealed in `thread.member_enc` when two reads named different member ids: no id, for good. */
export const MEMBER_CONFLICT = '!conflict';

/** Where a thread stands in the list of threads to read. */
export interface ThreadWait {
  /** Its row is new or changed since its last finished read: a read is due. */
  readonly waiting: boolean;
  /** Reads that failed since the last one that was stored. */
  readonly attempts: number;
  /** When the last of them failed. */
  readonly lastFailed: string | null;
}

/** Every table keyed by an item beside `item` itself: each row goes when its item goes (`purge`). */
export const PER_ITEM_TABLES = ['thread', 'thread_message', 'thread_wait', 'thread_screen_hit', 'draft_wait', 'member_wait', 'party_keyed', 'mark_source_use', 'outcome_watch', 'draft_snapshot', 'outcome_obs', 'x_parent', 'x_media'] as const;

/** The outcome tables (T4 P5). Empty for ever while `outcomes.enabled` is off. */
export const OUTCOME_TABLES = ['outcome_watch', 'draft_snapshot', 'outcome_obs'] as const;

/**
 * Where a watched ruling stands (T4 P5):
 *   - `watching`: an outcome may still be observed;
 *   - `final`: its outcome is settled (an invite's or a follower's first outcome; a reply read on the thread);
 *   - `closed`: nothing more can be told (the party is connected, but not by this invite);
 *   - `expired`: no outcome within the reconcile window (30 days): it stays unknown.
 */
export type WatchState = 'watching' | 'final' | 'closed' | 'expired';

/**
 * One ruling the plane acknowledged, watched for its outcome (T4 P5; spec 0.1 facts 10 and 11).
 * One row per posted ruling, so per item per OBSERVATION: a re-ruling adds a row and never
 * overwrites one. Clear columns only: ids, hashes, keyed refs, times, states. No name, no text.
 */
export interface OutcomeWatch {
  /** The plane's id for the ruling, from its answer to the rulings post. */
  readonly rulingId: string;
  readonly itemKey: string;
  readonly itemId: string;
  readonly kind: string;
  /** The manifest the item was read under: its outcome set is the only one that applies. */
  readonly manifestHash: string;
  /** The item's content hash the ruling was made on. */
  readonly contentHash: string;
  /** The sweep whose rulings post the plane acknowledged. An outcome is observed only by a LATER sweep (I4). */
  readonly sweepId: string;
  readonly postedAt: string;
  /** `postedAt` plus the kind's `dueDays`; null when the kind declares none. A `no-reply` is never observed before it. */
  readonly dueAt: string | null;
  /** When this machine first saw the item. */
  readonly firstSeen: string;
  /** An invite's party as the connections page keys it (a keyed ref). */
  readonly partyRef: string | null;
  /** The layout that made the item's ref. */
  readonly layout: string | null;
  /** The item's ref was keyed from the page's text. Such an item is never watched; kept so that a row made any other way is still refused. */
  readonly textKeyed: boolean;
  readonly state: WatchState;
  /** A later ruling of the same item was acknowledged: the plane has voided this one. Only a reply read on the thread is still an outcome for it. */
  readonly voided: boolean;
  /** An invite: when it was first found gone from a complete read of the invitation manager. */
  readonly leftAt: string | null;
  /** An invite: when the connections page was last read for it. At most once per 24 hours. */
  readonly triedAt: string | null;
  /** Why the last attempt gave no outcome (a code). */
  readonly why: string | null;
  /** Outcome thread reads that failed since this ruling was posted, and when the last did (the P2 back-off). */
  readonly readAttempts: number;
  readonly readFailedAt: string | null;
  /** No outcome thread read can confirm this ruling any more (the other person wrote again: its anchor is not the newest). */
  readonly readClosed: boolean;
  /** Outcome reads of this ruling that ended as `thread_anchor_drift` (E7). After `DRIFT_READS_MAX` no further read is made. */
  readonly driftReads: number;
  /**
   * The ruling was acknowledged when the person had ALREADY answered, as far as this machine could tell (review of
   * 12/3, M2): the plane took it after a failed post, a held-back post or a crash. Such a watch has no draft
   * snapshot and no binding. It may give `replied` with basis `list` and nothing else: never a class, never `thread`.
   */
  readonly late: boolean;
  /** An invite: connections reads that gave no page since the last one that did (review of 12/3, M3). Two, and the read is tried once per 24 hours. */
  readonly connFails: number;
}

/** What `addWatch` takes: the watch as acknowledged. */
export type NewWatch = Omit<OutcomeWatch, 'state' | 'voided' | 'leftAt' | 'triedAt' | 'why' | 'readAttempts' | 'readFailedAt' | 'readClosed' | 'late' | 'connFails' | 'driftReads'> & { readonly late?: boolean };

/**
 * What a posted ruling answered, kept per ruling (T4 P5, spec 2.3): the draft EXACTLY as it was
 * posted (sealed like every other content; null when the ruling went without one), the
 * conversation it is bound to (thread id; the participant's profile, sealed) and the anchor:
 * the other person's last message the ruling answered, as `threadAnchorHash` keys it (for the
 * pack's outcome read) and as the thread store keys it (`anchorMessage`: for a reply found in a
 * later ordinary read). A re-ruling never overwrites it. It goes with its item, and at the latest when the ruling
 * is as old as the retention period (90 days at most), whichever comes first.
 */
export interface DraftSnapshot {
  readonly rulingId: string;
  readonly itemKey: string;
  readonly postedAt: string;
  readonly draft: string | null;
  readonly threadId: string | null;
  readonly profile: string | null;
  readonly anchor: string | null;
  readonly anchorMessage: string | null;
}

/**
 * Where an observed outcome stands: `pending` (to be posted, or posted again), `posted` (the plane took it), `rejected`
 * (the plane refused it, with its code), `failed` (review of 12/3, L4: it could not be posted in three sweeps, or the
 * pending set was over its cap; with a code). Only `pending` is ever sent.
 */
export type ObsState = 'pending' | 'posted' | 'rejected' | 'failed';

/** One observed outcome of one ruling (T4 P5): what will be, or was, posted. Enums, a time, one integer: no text. */
export interface OutcomeObs {
  readonly rulingId: string;
  readonly outcome: string;
  readonly basis: string;
  readonly itemKey: string;
  /** This machine's clock at the page read. */
  readonly observedAt: string;
  readonly draftClass: string | null;
  readonly distancePct: number | null;
  readonly state: ObsState;
  /** The plane's refusal code, when rejected; why it failed, when failed; on a pending row, the code of the refusal it is retried after. */
  readonly code: string | null;
  /** Sweeps in which its post failed for this outcome alone (L4). Three, and it is `failed`. */
  readonly tries: number;
  /** Times the plane said it was not yet acceptable by its clock (`OUTCOME_IN_FUTURE`, `OUTCOME_BEFORE_RULING`) and it was kept to be posted again (L5). */
  readonly early: number;
  /**
   * Sweeps in which the plane refused it alone and answered for no outcome at all, so it was kept without a count
   * against it (E3). It is never given up for this. From the tenth on it is PARKED: posted at most once in 24 hours.
   */
  readonly kept: number;
  /** When it was last kept that way (this machine's clock): what a parked outcome's next post waits on. */
  readonly keptAt: string | null;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const STORE_DAY = 86400e3;
const WEEKDAY: Readonly<Record<string, number>> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const MONTH = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * A day header as a join key (review of #11362, L1: the day is part of a message's hash). A
 * header ages on the page (`TODAY`, then `YESTERDAY`, a weekday, a date), so a label that
 * says a date is turned into that date, on this machine's calendar at the time of the read
 * (`now` is the ONE time the sweep took before that read's reader started, E1 of 12/4: never
 * the clock at parse time, which after midnight dates a `TODAY` a day late):
 * the same message then has the same key on a later day. A label in a form not known here is
 * kept as shown (`raw:`); a later read under another label then does not join, which adds a
 * gap mark or replaces, and never drops a message.
 */
export function dayKey(day: string | undefined, now: Date): string {
  if (day === undefined) return 'none';
  const s = day.trim().replace(/\s+/g, ' ').toLowerCase();
  const back = (n: number) => { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - n); return `d:${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
  if (s === 'today') return back(0);
  if (s === 'yesterday') return back(1);
  const wd = WEEKDAY[s];
  // A weekday names the most recent such day before today.
  if (wd !== undefined) return back(((now.getDay() - wd + 7) % 7) || 7);
  const md = /^([a-z]{3})[a-z]*\.? (\d{1,2})(?:, (\d{4}))?$/.exec(s);
  const mon = md ? MONTH.indexOf(md[1]!) : -1;
  if (md && mon >= 0) {
    const dom = Number(md[2]);
    // Without a year: the most recent such date that is not after today.
    let year = md[3] !== undefined ? Number(md[3]) : now.getFullYear();
    if (md[3] === undefined && new Date(year, mon, dom).getTime() > new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) year--;
    const d = new Date(year, mon, dom);
    if (d.getMonth() === mon && d.getDate() === dom) return `d:${d.getFullYear()}-${pad2(mon + 1)}-${pad2(dom)}`;
  }
  return `raw:${s}`;
}

/** Every day key a message's label could have been given by a read on a day from `from` to `to` (this machine's calendar). */
export function dayCandidates(day: string | undefined, from: number, to: number): string[] {
  if (day === undefined) return [dayKey(undefined, new Date(to))];
  const out = new Set<string>();
  // By calendar day, not by 24 hours (review of #12992): a day clocks go forward on is 23 hours long, and steps of
  // 24 hours from a start after 23:00 would skip it.
  const a = new Date(from);
  for (let i = 0; ; i++) {
    const d = new Date(a.getFullYear(), a.getMonth(), a.getDate() + i, 12);
    if (d.getTime() > to + STORE_DAY) break;
    out.add(dayKey(day, d));
  }
  return [...out];
}

/**
 * Whether two times fall on one calendar day of this machine (second look of 12/4, E1). A
 * relative day label (`TODAY`, `YESTERDAY`, a weekday, a date with no year) names a day only
 * against the day the page was rendered on; a read that began on one day and is parsed on the
 * next cannot say which day its labels meant.
 */
export function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

const norm = (s: string) => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * GAP-198(e), fix round 1: A BUILD THAT DOES NOT KNOW THE SUBKEYS CANNOT WRITE A STORE THAT IS ON THEM. Documenting it
 * was not enough (the founder runs several clones of the repo on one machine). So the refusal is in the file itself: on
 * a store of key scheme 2, every write of a sealed value (an insert into a table that holds one, an update of a sealed
 * column) runs a trigger that calls `STORE_BUILD_FN`, an SQL function only this build registers on its connection
 * (`registerStoreBuild`). Any other connection, an older edge among them, cannot even PREPARE such a statement: SQLite
 * says `no such function: bantuo_store_key_scheme_2_build_required`, and nothing is written. That is stronger than a
 * column the build fills in: a column an older build leaves at its default is a rule the older build never hears of,
 * whereas a function it lacks stops its statement whatever it writes. Updates that seal nothing (a state, an id, a time)
 * are not guarded: they cannot mix keys. A scheme-1 store has no such trigger, so the build before can still run on it
 * (that is the way back: the backup the upgrade writes is taken before the triggers exist).
 */
export const STORE_BUILD_FN = 'bantuo_store_key_scheme_2_build_required';
export function registerStoreBuild(db: DatabaseSync): void {
  db.function(STORE_BUILD_FN, { deterministic: true }, () => 1);
}
/** The sealed tables and, for each, its sealed columns (and the keyed index columns written with them). */
export const SEALED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  item: ['party_key', 'party_enc', 'body_enc', 'extract_enc', 'ruling_enc'],
  thread: ['participant_enc', 'summary_enc', 'href_enc', 'member_enc'],
  thread_message: ['hash', 'content_enc'],
  draft_snapshot: ['draft_enc', 'profile_enc', 'anchor_message'],
  witness_pending: ['body_enc'],
  x_parent: ['parent_enc'],
  x_media: ['media_enc'],
};
/** The guard's triggers, on every sealed table this file has. Idempotent. Only ever on a store of key scheme 2. */
export function installKeySchemeGuard(db: DatabaseSync): void {
  for (const [t, cols] of Object.entries(SEALED_COLUMNS)) {
    if (!db.prepare(`select 1 from sqlite_master where type = 'table' and name = ?`).get(t)) continue;
    db.exec(`
      create trigger if not exists key_scheme_2_${t}_insert before insert on ${t} begin select ${STORE_BUILD_FN}(); end;
      create trigger if not exists key_scheme_2_${t}_update before update of ${cols.join(', ')} on ${t} begin select ${STORE_BUILD_FN}(); end;
    `);
  }
}

/**
 * What each blind index of the store is an HMAC OF (GAP-198(e): spelled once, so the key upgrade in `rekey.ts` rebuilds
 * exactly the input the store indexes). Only the key changes with the scheme; these inputs never do.
 */
/**
 * The party key's input: an email sender by the full address the pack read (review of #13039, #3: never the display name,
 * which anyone sets); else the handle; else the name. LinkedIn and X parties carry no address, so their keys are unchanged.
 */
export const partyIndexInput = (party: RawParty): string => (party.address ? `a:${norm(party.address)}` : party.handle ? `h:${norm(party.handle)}` : `n:${norm(party.name ?? '')}`);
export const threadMessageIndexInput = (m: Pick<ThreadMessage, 'speaker' | 'time' | 'text'>, day: string): string => `thread-message/v2\n${m.speaker}\n${day}\n${m.time}\n${m.text}`;
export const seatMarkInput = (token: string): string => `seat-token\n${token}`;

interface Row {
  key: string; channel: string; kind: string; external_ref: string; deep_link: string; thread_ref: string | null;
  manifest_hash: string; party_key: string; party_enc: Uint8Array; body_enc: Uint8Array; content_hash: string;
  received_at: string; first_seen: string; last_seen: string; state: string; item_id: string | null; ever_posted?: number; flags: string;
  extract_enc: Uint8Array | null; ruling_enc: Uint8Array | null; hash_scheme: number;
}

export class Store {
  private readonly db: DatabaseSync;
  /** The store key from the keychain. Used directly only to derive keys (`keys`, `hashKey`); on scheme 1, `keys` are all this key. */
  private readonly rawKey: Buffer;
  /** GAP-198(e): the key of each job (`storeKeys` in `crypto.ts`), by this store's key scheme. */
  private keys: StoreKeys;
  /** The key content hashes are made under: derived from the store key, never stored, never sent. */
  private readonly hashKey: Buffer;

  /**
   * `now`: the time a store first opened by a keyed build is marked with (`keyed_since`; a
   * sweep passes its own start, so the mark lines up with the sweep ids of its settled logs).
   */
  constructor(file: string, key: Buffer, now: Date = new Date()) {
    this.rawKey = key;
    this.hashKey = contentKey(key);
    // GAP-195: the folder is its owner's only (0700, an existing one tightened), and so is the database (0600).
    if (file !== ':memory:') { mkdirSync(dirname(file), { recursive: true, mode: STORE_DIR_MODE }); tightenDir(dirname(file)); }
    this.db = new DatabaseSync(file);
    // GAP-198(e) fix round 1: this connection is a build that knows the subkeys (the guard triggers call this function).
    registerStoreBuild(this.db);
    // GAP-198(e): a store with no item table yet is NEW, and is on key scheme 2 from its first row.
    const fresh = !this.db.prepare(`select 1 from sqlite_master where type = 'table' and name = 'item'`).get();
    this.db.exec(`
      pragma journal_mode = wal;
      pragma secure_delete = on;
      create table if not exists store_meta (k text primary key, v text not null);
      create table if not exists item (
        key text primary key,
        channel text not null, kind text not null, external_ref text not null,
        deep_link text not null, thread_ref text, manifest_hash text not null,
        party_key text not null, party_enc blob not null, body_enc blob not null,
        content_hash text not null, received_at text not null,
        first_seen text not null, last_seen text not null,
        state text not null, item_id text, flags text not null,
        extract_enc blob, ruling_enc blob, hash_scheme integer not null default 1, hash_rev integer not null default 0
      );
      create index if not exists item_state on item (state);
      create index if not exists item_party_kind on item (party_key, kind);
      create table if not exists thread (
        item_key text primary key,
        thread_id text not null, participant_enc blob not null, start_missing integer not null,
        updated_at text not null, summary_enc blob, summary_at text, summary_stale integer not null default 0,
        screen_hit text
      );
      create table if not exists thread_message (
        item_key text not null, ord integer not null,
        speaker text not null, hash text not null, gap_before integer not null default 0, content_enc blob not null,
        primary key (item_key, ord)
      );
      create table if not exists thread_wait (item_key text primary key, since text not null, attempts integer not null default 0);
      create table if not exists thread_screen_hit (item_key text not null, hash text not null, primary key (item_key, hash));
      create table if not exists draft_wait (item_key text primary key, sweeps integer not null default 0);
      create table if not exists member_wait (item_key text primary key, sweeps integer not null default 0);
      create table if not exists party_keyed (item_key text primary key, sweeps integer not null default 0);
      create table if not exists x_parent (item_key text primary key, parent_enc blob not null, at text not null);
      create table if not exists x_media (item_key text primary key, media_enc blob not null, at text not null);
      create table if not exists mark_source_use (item_key text not null, at text not null, chars integer not null);
      create index if not exists mark_source_use_item on mark_source_use (item_key, at);
      create table if not exists outcome_watch (
        ruling_id text primary key, item_key text not null, item_id text not null, kind text not null,
        manifest_hash text not null, content_hash text not null, sweep_id text not null, posted_at text not null,
        due_at text, first_seen text not null, party_ref text, layout text, text_keyed integer not null default 0,
        state text not null default 'watching', voided integer not null default 0,
        left_at text, tried_at text, why text,
        read_attempts integer not null default 0, read_failed_at text, read_closed integer not null default 0,
        late integer not null default 0, conn_fails integer not null default 0, drift_reads integer not null default 0
      );
      create index if not exists outcome_watch_item on outcome_watch (item_key);
      create index if not exists outcome_watch_state on outcome_watch (state);
      create table if not exists draft_snapshot (
        ruling_id text primary key, item_key text not null, posted_at text not null,
        draft_enc blob, thread_id text, profile_enc blob, anchor text, anchor_message text
      );
      create table if not exists outcome_obs (
        ruling_id text not null, outcome text not null, basis text not null, item_key text not null,
        observed_at text not null, draft_class text, distance_pct integer,
        state text not null default 'pending', code text, tries integer not null default 0, early integer not null default 0,
        kept integer not null default 0, kept_at text,
        primary key (ruling_id, outcome, basis)
      );
      create index if not exists outcome_obs_state on outcome_obs (state);
      create table if not exists forgotten (mark text primary key, at text not null);
    `);
    // GAP-198(e): the store's key scheme. A store made before has none and is scheme 1 until `upgradeStoreKeys` (`rekey.ts`)
    // moves it, once; a new store is 2 from its first row. Written here, so the file says which it is, before anything below
    // (the keyed-hash migration) seals or indexes a value.
    this.db.prepare(`insert or ignore into store_meta (k, v) values ('key_scheme', ?)`).run(fresh ? '2' : '1');
    this.keys = storeKeys(key, this.keyScheme());
    // On key scheme 2, no other build may write a sealed value (`installKeySchemeGuard`).
    if (this.keyScheme() === 2) installKeySchemeGuard(this.db);
    // T4 P5: the three outcome tables are added in place to a store made before them (`create table if not exists`).
    // Nothing is migrated INTO them: a ruling posted before P5 has no ruling id here (it was not kept), so it is not watched.
    // Columns added after the first build of the thread tables (review of #11362): added in place to a store that has them without.
    const cols = (t: string) => (this.db.prepare(`pragma table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    // Columns added by the review of 12/3 to the outcome tables of a store made by the first build of P5.
    if (!cols('outcome_watch').includes('late')) this.db.exec('alter table outcome_watch add column late integer not null default 0');
    if (!cols('outcome_watch').includes('conn_fails')) this.db.exec('alter table outcome_watch add column conn_fails integer not null default 0');
    if (!cols('outcome_watch').includes('drift_reads')) this.db.exec('alter table outcome_watch add column drift_reads integer not null default 0');
    if (!cols('outcome_obs').includes('kept')) this.db.exec('alter table outcome_obs add column kept integer not null default 0');
    if (!cols('outcome_obs').includes('kept_at')) this.db.exec('alter table outcome_obs add column kept_at text');
    if (!cols('outcome_obs').includes('tries')) this.db.exec('alter table outcome_obs add column tries integer not null default 0');
    if (!cols('outcome_obs').includes('early')) this.db.exec('alter table outcome_obs add column early integer not null default 0');
    if (!cols('thread').includes('href_enc')) this.db.exec('alter table thread add column href_enc blob');
    // Party keys P2 (12/20): the participant's LinkedIn member id, case kept (`ThreadRead.participantMemberId`), sealed.
    if (!cols('thread').includes('member_enc')) this.db.exec('alter table thread add column member_enc blob');
    if (!cols('thread').includes('read_for')) this.db.exec('alter table thread add column read_for text');
    // 12/19 (founder decision b): the zone of the reads that stored a thread. Null on a thread stored before it was kept:
    // its zone is not known, so it is not moved (`thread-zone set-unknown` says which zone those were read in).
    if (!cols('thread').includes('zone')) this.db.exec('alter table thread add column zone text');
    if (!cols('thread_wait').includes('attempts')) this.db.exec('alter table thread_wait add column attempts integer not null default 0');
    if (!cols('thread_wait').includes('last_failed')) this.db.exec('alter table thread_wait add column last_failed text');
    if (!cols('thread_wait').includes('waiting')) this.db.exec('alter table thread_wait add column waiting integer not null default 1');
    if (!cols('item').includes('hash_scheme')) this.migrateToKeyedHashes(cols('item').includes('wit_nonce'));
    if (!cols('item').includes('hash_rev')) this.db.exec('alter table item add column hash_rev integer not null default 0');
    // Party keys P2 (12/20): whether the ledger ever took this item (a changed row's `item_id` goes back to null, so it
    // cannot say). Only a never-posted LinkedIn conversation waits for its member id. Set once for the rows already held:
    // any that has an id, was ever changed or is past posting counts as posted (so it never waits); nothing else changes.
    if (!cols('item').includes('ever_posted')) {
      this.db.exec('alter table item add column ever_posted integer not null default 0');
      this.db.exec("update item set ever_posted = 1 where item_id is not null or hash_rev > 0 or state in ('posted', 'ruled', 'held', 'done')");
    }
    // Since when this store's new hashes are keyed: its settled logs from before then hold unkeyed ones (`content-hash status`).
    this.db.prepare(`insert or ignore into store_meta (k, v) values ('keyed_since', ?)`).run(`${now.toISOString().slice(0, 19)}Z`);
    this.db.exec(`insert or ignore into store_meta (k, v) values ('unkeyed_writes', '0')`);
    this.db.exec(`insert or ignore into store_meta (k, v) values ('scrub_owed', '0')`);
    /**
     * A BUILD FROM BEFORE THE KEYED HASH MUST NOT BE RUN ON THIS STORE AGAIN (the README says
     * so). If one is, it opens the store without error and, for a row whose content it reads
     * as changed, writes the UNKEYED hash into `content_hash` and leaves `hash_scheme` alone:
     * a row marked keyed that is not. This trigger is what such a build cannot get past. Every
     * hash THIS build writes moves the row's `hash_rev` in the same statement; a write of
     * `content_hash` that leaves `hash_rev` as it was is an older build's. Its row goes back
     * to scheme 1 there and then (an honest unkeyed row: compared unkeyed, never sent with the
     * keyed word) and is counted, and the next sweep of this build says how many
     * (`takeUnkeyedWrites`). A row such a build INSERTS gets the column's default, 1.
     * It also says a rebuild of the file is owed: the older build writes without
     * `secure_delete`, so what it rewrites and deletes stays in the file's unused space, and
     * the next open by this build takes it out (`scrub`).
     */
    const trigger = (this.db.prepare(`select sql from sqlite_master where type = 'trigger' and name = 'item_unkeyed_writer'`).get() as { sql: string } | undefined)?.sql ?? '';
    // (A store opened by the first form of this trigger, which did not ask for the rebuild, gets this one.)
    if (!trigger.includes('scrub_owed')) {
      this.db.exec(`
        drop trigger if exists item_unkeyed_writer;
        create trigger item_unkeyed_writer after update of content_hash on item
        when new.hash_rev = old.hash_rev and new.hash_scheme = 2
        begin
          update item set hash_scheme = 1 where key = new.key;
          update store_meta set v = v + 1 where k = 'unkeyed_writes';
          update store_meta set v = '1' where k = 'scrub_owed';
        end;
      `);
    }
    // A re-key whose clean-up could not be finished (the file was busy): finished now.
    if (this.scrubOwed()) this.scrub();
    // GAP-195: the database and its WAL files are readable by their owner only, whatever the umask made them.
    if (file !== ':memory:') for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, STORE_FILE_MODE);
  }

  private meta(k: string): string | null {
    return (this.db.prepare('select v from store_meta where k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  }
  private setMeta(k: string, v: string) {
    this.db.prepare('insert into store_meta (k, v) values (?, ?) on conflict (k) do update set v = excluded.v').run(k, v);
  }
  /**
   * 12/11 fix round ("bounded" "You:" cards). Whether the first sweep of a build that cards "You:" rows has read its
   * pages (`selfBaselineDone`), and the item keys of the "You:" rows that sweep counted without carding (`selfSeen`):
   * keyed refs only (the ref maker is keyed), at most one list's worth. A row remembered here is a conversation Bantuo
   * has seen: it is never carded, changed or not.
   */
  selfBaselineDone(): boolean { return this.meta('self_baseline_at') !== null; }
  setSelfBaselineDone(at: Date) { if (!this.selfBaselineDone()) this.setMeta('self_baseline_at', `${at.toISOString().slice(0, 19)}Z`); }
  selfSeen(key: string): boolean { return this.selfSeenKeys().includes(key); }
  markSelfSeen(keys: readonly string[]) {
    if (!keys.length) return;
    this.setMeta('self_seen', JSON.stringify([...new Set([...this.selfSeenKeys(), ...keys])]));
  }
  private selfSeenKeys(): string[] {
    try { const v: unknown = JSON.parse(this.meta('self_seen') ?? '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
  }
  /** Whether any item is stored under this key (any state). */
  hasItem(key: string): boolean { return this.db.prepare('select 1 from item where key = ?').get(key) !== undefined; }

  /** Since when (a whole second) this store's new hashes are keyed. */
  keyedSince(): string | null { return this.meta('keyed_since'); }
  /**
   * How many hashes an older build wrote into rows this build had keyed, since this was last
   * asked (see the trigger in the constructor). Each such row is scheme 1 again. Asking
   * starts the count over.
   */
  takeUnkeyedWrites(): number {
    const n = Number(this.meta('unkeyed_writes') ?? 0);
    if (n > 0) this.setMeta('unkeyed_writes', '0');
    return n;
  }
  /** The migration's one rebuild of this file has not been done yet (the file was busy): old bytes may still be in it (`scrub`). */
  scrubOwed(): boolean { return this.meta('scrub_owed') === '1'; }

  /**
   * Take the bytes of replaced unkeyed hashes out of the store's FILES. Replacing a value
   * in a row does not remove its old bytes: they stay in the write-ahead file until it is
   * folded back, and (in a file written by a build without `secure_delete`) in space the
   * database no longer uses. So, when it is owed: fold the write-ahead file back and empty
   * it (that takes out what a re-key just replaced), then rebuild the database file
   * (`VACUUM`: that takes out what an EARLIER build left in unused space, the hashes of rows
   * it deleted or moved). Owed after the migration, always (once per store: the old build
   * wrote this file), and again only if an older build is found to have written to the
   * store since (the trigger says so). Never run on an ordinary open. A later `rekey` needs no
   * rebuild: it rewrites its row in place and folds the write-ahead file back itself.
   * `secure_delete`, set on every connection of this build, zeroes what this build's own
   * deletes and rewrites free, so a row that changes or is purged needs no rebuild: its old
   * bytes are gone from the database file at once and from the write-ahead file when the
   * store is closed.
   * When the file is busy (another process is reading it) it is left owed, and the next
   * open or close tries again. Returns whether it was done.
   */
  scrub(): boolean {
    // A checkpoint another connection keeps from finishing does not throw: it answers `busy` 1 (review of 12/22).
    const foldBack = () => { if (Number((this.db.prepare('pragma wal_checkpoint(truncate)').get() as { busy?: number } | undefined)?.busy ?? 0) !== 0) throw new Error('busy'); };
    try {
      foldBack();
      this.db.exec('vacuum');
      foldBack();
      this.setMeta('scrub_owed', '0');
      // The rebuild is written through the write-ahead file: until that is folded back, the main file can still hold
      // the pages as they were. Folded back now, not when the sweep closes the store. (On the stores of the tests the
      // rebuild is already in the main file by here, so no test fails without this line; a reviewer saw the window on
      // small stores, and it costs one checkpoint.)
      this.db.exec('pragma wal_checkpoint(truncate)');
      return true;
    } catch { return false; }
  }

  /**
   * The one-time move to keyed content hashes (12/7), for a store made before them. No
   * network, nothing sent. In one transaction with the new column, so it runs whole or not
   * at all, and a store that has the column is never touched again.
   *
   * The rule: A STORED ROW'S HASH NEVER CHANGES UNLESS ITS OBSERVATION CHANGES. Every row
   * gets `hash_scheme` 1 and keeps the hash it has: the ledger holds that hash, and the
   * ruling's id (and through it the silent-check draw) is made from it.
   *
   * One exception: a row NOTHING outside this machine holds a hash for is re-keyed from its
   * stored body. That is a row never answered for (`item_id` null), in a state its item is
   * still to be posted from (`new`, `extracted`), with no ruling, and (in a store that
   * witnessed) with no nonce: a row with a nonce was in a journaled request, which the ledger
   * may have taken, and is left for `rekey` at the time it is sent. The stored row holds no
   * change basis, so such a row is hashed over its whole body; a DM row among them may read
   * `changed` once on its next sight, which costs one more extraction of a row never posted.
   * A thread read stored for the row as it stands moves with it (`thread.read_for`).
   */
  private migrateToKeyedHashes(hasNonce: boolean) {
    this.db.exec('begin immediate');
    try {
      this.db.exec('alter table item add column hash_scheme integer not null default 1');
      this.db.exec('alter table item add column hash_rev integer not null default 0');
      // `state in ('new', 'extracted')` is the clause that decides. In a store that never witnessed, every row in those
      // states has no ledger id and no ruling (a ruling is made only for a row with an id, and each way back to these
      // states clears both), so `item_id is null` and `ruling_enc is null` select nothing more there. They are kept as
      // the rule's own words: in a store that witnessed, a row a restore put back in line is `extracted` with its ruling
      // kept, and it is the nonce clause that leaves it out today; the ruling clause would, were that to change.
      const rows = this.db.prepare(`select key from item where item_id is null and ruling_enc is null and state in ('new', 'extracted')${hasNonce ? ' and wit_nonce is null' : ''}`).all() as Array<{ key: string }>;
      for (const r of rows) this.rekeyRow(r.key);
      // A watch whose item is already on another hash (the item changed since the ruling, or is gone) is superseded: its
      // copy of the unkeyed hash is replaced as `upsert` replaces one from now on (`supersededHash`).
      const stale = this.db.prepare(`select w.ruling_id, w.content_hash from outcome_watch w left join item i on i.key = w.item_key
        where i.key is null or i.content_hash <> w.content_hash`).all() as Array<{ ruling_id: string; content_hash: string }>;
      for (const w of stale) this.db.prepare('update outcome_watch set content_hash = ? where ruling_id = ?').run(this.supersededHash(w.content_hash), w.ruling_id);
      // Whether or not a row was re-keyed: the file was written by a build without `secure_delete`, and holds in its
      // unused space the unkeyed hashes of rows that build deleted or rewrote. Rebuilt once (`scrub`, right after this).
      this.setMeta('scrub_owed', '1');
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
  }

  /**
   * What a superseded watch holds in place of the unkeyed hash its ruling was made on: a keyed
   * value (an HMAC under the store key, its own label), 64 hex like the hash. Nobody without
   * the key can make it from a guessed text, and it equals no content hash, which is all a
   * superseded watch's hash is ever asked.
   */
  private supersededHash(unkeyed: string): string {
    return blindIndex(this.keys.superseded, `superseded-content-hash/v1\n${unkeyed}`);
  }

  /** One scheme-1 row to scheme 2, with every copy of its hash. Inside the caller's transaction. Returns whether the row was scheme 1. */
  private rekeyRow(key: string, raw?: HashedRead): boolean {
    const r = this.db.prepare('select kind, content_hash, body_enc, ruling_enc, hash_scheme from item where key = ?').get(key) as
      { kind: string; content_hash: string; body_enc: Uint8Array; ruling_enc: Uint8Array | null; hash_scheme: number } | undefined;
    if (!r || Number(r.hash_scheme) !== 1) return false;
    // This sweep's read, when it is the row's content as stored: then the hash covers what a later read's will (its change basis).
    const read = raw && raw.kind === r.kind && unkeyedItemContentHash(raw) === r.content_hash ? raw : { kind: r.kind, body: this.openCol<string>(key, 'body', r.body_enc)! };
    const hash = this.keyedHash(key, read);
    const rec = this.openCol<RulingRecord>(key, 'ruling', r.ruling_enc);
    // The stored ruling was made on this content: its hash is the row's, and it is posted with the row's.
    const ruling = rec && rec.ruling.contentHash === r.content_hash ? this.sealCol(key, 'ruling', { ...rec, ruling: { ...rec.ruling, contentHash: hash } }) : r.ruling_enc;
    this.db.prepare('update item set content_hash = ?, hash_scheme = 2, hash_rev = hash_rev + 1, ruling_enc = ? where key = ?').run(hash, ruling, key);
    this.db.prepare('update thread set read_for = ? where item_key = ? and read_for = ?').run(hash, key, r.content_hash);
    this.db.prepare('update outcome_watch set content_hash = ? where item_key = ? and content_hash = ?').run(hash, key, r.content_hash);
    return true;
  }

  /**
   * Re-key one row first read before the keyed build, at the one time that is right outside
   * the migration: when the row is about to be SENT AS AN OBSERVATION in a witnessed request
   * to a ledger that takes the keyed word. Such a ledger refuses, whole, a request with an
   * observation whose hash is not said to be keyed, so a scheme-1 row is never sent that way.
   *
   * (The other time is `forgetPosted`: the ledger said it does not know the row's item, and
   * the row is re-keyed there, witnessing or not.)
   *
   * Which rows that is. A row is sent as an observation only from `extracted` with no ledger
   * id, and a scheme-1 row gets there two ways: the ledger lost it in a restore and it is
   * sent again (`witnessRequeueByNonce`, `witnessRequeueAll`); or it was in a journaled
   * request that never got an answer. Both need a row that has a NONCE and is still on its
   * unkeyed hash, which is a row of a store that witnessed under a build from before the
   * keyed hash: a ledger with the gate never gives such a row a nonce. For an item a
   * restore really lost, the ledger holds no hash, and the keyed one is its first. The cost
   * is in what is left: an item the ledger STILL holds under the unkeyed hash (a
   * `witnessRequeueAll` pass sends everything again, because the journal cannot say what
   * was lost). The ledger reads the keyed hash as a change: one more observation, and a
   * ruling standing on the old one is voided and the stored ruling posted for the new.
   *
   * Every copy of the hash moves with it: the stored ruling (it is posted with the row's
   * hash), the thread read stored for it, and the watches of rulings made on it. `raw`: this
   * sweep's read of the row, used when it is the stored content, so the new hash covers what
   * the next read's will. Returns whether the row was re-keyed.
   */
  rekey(key: string, raw?: HashedRead): boolean {
    let done = false;
    this.db.exec('begin');
    try {
      done = this.rekeyRow(key, raw);
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
    // Until the write-ahead file is folded back, the database file still holds the page as it was, old hash and all.
    // Folded back and emptied now, not at the end of the sweep. (Busy: it is folded back when the store is closed.)
    if (done) { try { this.db.exec('pragma wal_checkpoint(truncate)'); } catch { /* at close */ } }
    return done;
  }

  /** The keyed hash of a read of one item: what `upsert` stores for a new or changed observation. */
  keyedHash(itemKey: string, raw: HashedRead): Hex256 {
    return itemContentHash(this.hashKey, itemKey, raw);
  }

  /** How many rows are keyed and how many are not, and how many of the unkeyed still owe a post. Reads only. */
  contentHashStatus(): ContentHashStatus { return statusOf(this.db)!; }

  /** Closing cleans the file of replaced unkeyed hashes first, when that is owed (`scrub`). */
  close() {
    try { if (this.scrubOwed()) this.scrub(); } catch { /* closed all the same; still owed */ }
    this.db.close();
  }

  /**
   * GAP-191: the hash a hold carries in place of text when it has no exact quote of the instruction (`Hold.ref`): of
   * `body.slice(start, end)`, KEYED under the content key and the item's subkey (as its content hash is), over the
   * canonical `{holdRef: text}` (never the form a content hash covers). Someone who guesses the text cannot recompute it;
   * this machine can show which stretch the hold meant.
   */
  holdRefHash(key: string, text: string): Hex256 {
    return keyedContentHash(this.hashKey, key, canonicalBytes({ holdRef: text })) as Hex256;
  }

  /**
   * A-3: the sender bucket of a stored item's party key (2 hex characters), or null when the row holds no party key. The
   * only form of "who sent it" that leaves this machine.
   *
   * GAP-198(e): the ledger counts one case per bucket, and the buckets it holds were made under the store key. A party
   * this store knew when it was upgraded keeps the bucket it had (`sender_pin`, written by the upgrade, keyed by the
   * party's NEW key): a new bucket would make one sender count as two. A party first seen after it gets a bucket under
   * the `bucket` subkey. A pin goes when the last item of its party goes (`purge`).
   */
  senderBucketOf(partyKey: string): string | null {
    if (typeof partyKey !== 'string' || !HEX256.test(partyKey)) return null;
    if (this.hasPins()) {
      const pin = this.db.prepare('select bucket from sender_pin where party_key = ?').get(partyKey) as { bucket: string } | undefined;
      if (pin) return pin.bucket;
    }
    return senderBucket(this.keys.bucket, partyKey, SENDER_BUCKET_LABEL);
  }
  private hasPins(): boolean {
    return !!this.db.prepare(`select 1 from sqlite_master where type = 'table' and name = 'sender_pin'`).get();
  }

  /** GAP-198(e): this store's key scheme (1, the store key does every job; 2, a subkey per job). */
  keyScheme(): 1 | 2 { return this.meta('key_scheme') === '2' ? 2 : 1; }

  /** The party's match key: a keyed hash of its handle, else its name. Never the name itself. */
  partyKey(party: RawParty): string {
    return blindIndex(this.keys.party, partyIndexInput(party));
  }

  private sealCol(key: string, col: string, v: unknown) { return seal(this.keys.aead, JSON.stringify(v), `${key}#${col}`); }
  private openCol<T>(key: string, col: string, v: Uint8Array | null): T | null {
    return v ? (JSON.parse(open(this.keys.aead, v, `${key}#${col}`)) as T) : null;
  }

  private decode(r: Row): StoredItem {
    return {
      key: r.key, channel: r.channel, kind: r.kind, externalRef: r.external_ref, deepLink: r.deep_link,
      threadRef: r.thread_ref, manifestHash: r.manifest_hash, partyKey: r.party_key,
      party: this.openCol<RawParty>(r.key, 'party', r.party_enc)!,
      body: this.openCol<string>(r.key, 'body', r.body_enc)!,
      contentHash: r.content_hash as Hex256, hashScheme: Number(r.hash_scheme) === 2 ? 2 : 1, receivedAt: r.received_at, firstSeen: r.first_seen, lastSeen: r.last_seen,
      state: r.state as ItemState, itemId: r.item_id, everPosted: r.ever_posted === 1 || r.item_id !== null, flags: JSON.parse(r.flags) as Flags,
      extract: this.openCol<ExtractRecord>(r.key, 'extract', r.extract_enc),
      ruling: this.openCol<RulingRecord>(r.key, 'ruling', r.ruling_enc),
    };
  }

  get(key: string): StoredItem | null {
    const r = this.db.prepare('select * from item where key = ?').get(key) as Row | undefined;
    return r ? this.decode(r) : null;
  }

  /** Whether an item of this kind from this party was seen before (other than this one). */
  seenBefore(partyKey: string, kind: string, exceptKey: string): boolean {
    return !!this.db.prepare('select 1 from item where party_key = ? and kind = ? and key <> ? limit 1').get(partyKey, kind, exceptKey);
  }

  /**
   * X (12/16, bot and plug signals): whether this party has another item of the channel, in ANOTHER conversation, whose
   * text compares equal under `compare` (the pack's `xComparableText`). Bodies are opened here and never leave the store.
   * At most the party's 50 newest other items are looked at.
   */
  /**
   * X (12/16, "already replied once"): the keys and external refs of this party's other items on the channel, newest
   * first, at most 50. Refs only: no body is opened here.
   */
  partyOtherItems(partyKey: string, channel: string, exceptKey: string): Array<{ key: string; externalRef: string }> {
    return (this.db.prepare('select key, external_ref from item where party_key = ? and channel = ? and key <> ? order by first_seen desc, rowid desc limit 50')
      .all(partyKey, channel, exceptKey) as Array<{ key: string; external_ref: string }>).map((r) => ({ key: r.key, externalRef: r.external_ref }));
  }

  samePartyRepeat(partyKey: string, channel: string, exceptKey: string, threadRef: string | null, text: string, compare: (body: string) => string): boolean {
    if (text === '') return false;
    const rows = this.db.prepare('select key, thread_ref, body_enc from item where party_key = ? and channel = ? and key <> ? order by first_seen desc, rowid desc limit 50')
      .all(partyKey, channel, exceptKey) as Array<{ key: string; thread_ref: string | null; body_enc: Uint8Array | null }>;
    return rows.some((r) => (threadRef === null || r.thread_ref !== threadRef) && compare(this.openCol<string>(r.key, 'body', r.body_enc) ?? '') === text);
  }

  /**
   * Store an item as read. New: state `new`. Changed content: back to `new`, the plane id and
   * earlier work cleared, received now (a change is later than what the plane holds).
   * Unchanged (same content hash: see `contentHashInput`): only `last_seen` moves. The stored
   * body, flags and page fields stay those of the observation that was ruled, so a DM row
   * whose only change is its date label or its unread state is not re-extracted, re-posted
   * or re-ruled, and its `unread` field keeps the value it was ruled with.
   *
   * The fresh read is compared UNDER THE ROW'S OWN SCHEME (12/7): against a row first read
   * before the keyed build, with the unkeyed hash that row holds. The same: `unchanged`, and
   * the row keeps that hash and its scheme (the ledger holds it; nothing is re-hashed at the
   * switch). Different, or a row not seen before: the new observation is hashed KEYED, and
   * the row is scheme 2 from then on.
   */
  /**
   * Whether `raw` would upsert as `unchanged` (the stored item has its kind and content hash), without writing
   * anything. The same test `upsert` makes. Used to re-pair a group of same-name rows (`repairSlots`, 12/11).
   */
  wouldBeUnchanged(channel: string, raw: RawItem): boolean {
    const key = itemKey(channel, raw.externalRef);
    const prev = this.db.prepare('select content_hash, kind, hash_scheme from item where key = ?').get(key) as { content_hash: string; kind: string; hash_scheme: number } | undefined;
    return !!prev && prev.kind === raw.kind && prev.content_hash === (Number(prev.hash_scheme) === 2 ? this.keyedHash(key, raw) : unkeyedItemContentHash(raw));
  }

  upsert(channel: string, manifestHash: string, raw: RawItem, flags: (partyKey: string, key: string) => Flags, now: Date): UpsertStatus {
    const key = itemKey(channel, raw.externalRef);
    const t = now.toISOString();
    const hash = this.keyedHash(key, raw);
    const prev = this.db.prepare('select content_hash, kind, hash_scheme from item where key = ?').get(key) as { content_hash: string; kind: string; hash_scheme: number } | undefined;
    if (prev && prev.kind === raw.kind && prev.content_hash === (Number(prev.hash_scheme) === 2 ? hash : unkeyedItemContentHash(raw))) {
      this.db.prepare('update item set last_seen = ? where key = ?').run(t, key);
      return 'unchanged';
    }
    const partyKey = this.partyKey(raw.party);
    const f = flags(partyKey, key);
    const cols = {
      deep_link: raw.deepLink, thread_ref: raw.threadRef ?? null, manifest_hash: manifestHash, party_key: partyKey,
      party_enc: this.sealCol(key, 'party', raw.party), body_enc: this.sealCol(key, 'body', raw.body), content_hash: hash,
      flags: JSON.stringify(f),
    };
    if (prev) {
      this.db.exec('begin');
      try {
        this.db.prepare(`update item set kind = ?, deep_link = ?, thread_ref = ?, manifest_hash = ?, party_key = ?, party_enc = ?,
          body_enc = ?, content_hash = ?, hash_scheme = 2, hash_rev = hash_rev + 1, flags = ?, received_at = ?, last_seen = ?, state = 'new', item_id = null,
          extract_enc = null, ruling_enc = null where key = ?`)
          .run(raw.kind, cols.deep_link, cols.thread_ref, cols.manifest_hash, cols.party_key, cols.party_enc, cols.body_enc,
            cols.content_hash, cols.flags, t, t, key);
        if (Number(prev.hash_scheme) !== 2) {
          // The row's unkeyed hash is gone from the row. A thread read stored for it is for content the row no longer
          // has (it was already unusable: it is compared with the row's hash); its copy of the unkeyed hash goes too.
          // (`secure_delete` zeroes the bytes this rewrite frees; the write-ahead file goes when the store is closed.)
          this.db.prepare('update thread set read_for = null where item_key = ? and read_for = ?').run(key, prev.content_hash);
          // And the WATCH of a ruling made on the old content. It is superseded: from here on its hash is only ever
          // compared with the row's, to find it unequal (the ruling is no longer the row's). So its copy of the unkeyed
          // hash is replaced by a keyed stand-in for it, which is as unequal. (The watch's RULING ID is still made from
          // the unkeyed hash, and an outcome observed for it is posted under that id. `content-hash status` does not count
          // such a watch among `watched`, which is of rows still on their unkeyed hash: it counts it as a superseded
          // ruling still watched, `supersededWatched`, and its outcome waiting to be posted as `supersededOwed`.)
          this.db.prepare('update outcome_watch set content_hash = ? where item_key = ? and content_hash = ?').run(this.supersededHash(prev.content_hash), key, prev.content_hash);
        }
        this.db.exec('commit');
      } catch (e) { this.db.exec('rollback'); throw e; }
      return 'changed';
    }
    this.db.prepare(`insert into item (key, channel, kind, external_ref, deep_link, thread_ref, manifest_hash, party_key,
      party_enc, body_enc, content_hash, received_at, first_seen, last_seen, state, item_id, flags, hash_scheme)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', null, ?, 2)`)
      .run(key, channel, raw.kind, raw.externalRef, cols.deep_link, cols.thread_ref, cols.manifest_hash, cols.party_key,
        cols.party_enc, cols.body_enc, cols.content_hash, raw.receivedAt ?? t, t, t, cols.flags);
    return 'new';
  }

  /**
   * The items in a state, oldest first; with `channel`, that channel's only (review of #12658: one store holds every
   * channel, and a sweep runs one pack, so it must never rule, post or draft another channel's items).
   */
  keysInState(state: ItemState, channel?: string): string[] {
    const rows = channel === undefined
      ? this.db.prepare('select key from item where state = ? order by first_seen, rowid').all(state)
      : this.db.prepare('select key from item where state = ? and channel = ? order by first_seen, rowid').all(state, channel);
    return (rows as Array<{ key: string }>).map((r) => r.key);
  }

  /**
   * B5: a code check that could only fire once more of the party was known (a dm's conversation, read in this sweep or
   * before) adds its trigger hit to an item that is not yet posted, so it rides on the item's digest and its ruling is
   * validated against it, as if it had fired at step 4. A no-op for a posted item or a hit already there.
   */
  addTriggerHit(key: string, hit: string) {
    const r = this.db.prepare(`select flags from item where key = ? and item_id is null`).get(key) as { flags: string } | undefined;
    if (!r) return;
    const f = JSON.parse(r.flags) as Flags;
    if (f.triggerHits.includes(hit)) return;
    this.db.prepare(`update item set flags = ? where key = ? and item_id is null`).run(JSON.stringify({ ...f, triggerHits: [...f.triggerHits, hit] }), key);
  }
  setExtract(key: string, rec: ExtractRecord) {
    this.db.prepare(`update item set extract_enc = ?, state = 'extracted' where key = ?`).run(this.sealCol(key, 'extract', rec), key);
  }
  setPosted(key: string, itemId: string) {
    this.db.prepare(`update item set item_id = ?, state = 'posted', ever_posted = 1 where key = ?`).run(itemId, key);
  }
  setRuling(key: string, rec: RulingRecord) {
    this.db.prepare(`update item set ruling_enc = ?, state = 'ruled' where key = ?`).run(this.sealCol(key, 'ruling', rec), key);
  }
  /**
   * The plane does not know the item id held for this item (second review of #11362, N7): the
   * id is forgotten and the item goes back to `extracted`, the state its digest is posted from.
   * Its extract record stays (for a held item, the hold), so it is never extracted again.
   *
   * The keyed content hash: the ledger has said it holds nothing under the id this row had, so
   * a row still on its unkeyed hash is RE-KEYED here, before it is sent again, witnessing or
   * not: sending the unkeyed hash once more would put a guessable value in the log for
   * nothing. (`raw`: this sweep's read of the row, as for `rekey`.) If the ledger does hold
   * the item under another id, it reads the keyed hash as a change: one more observation.
   */
  forgetPosted(key: string, raw?: HashedRead) {
    this.db.prepare(`update item set item_id = null, state = 'extracted' where key = ?`).run(key);
    this.rekey(key, raw);
  }
  setState(key: string, state: ItemState) {
    this.db.prepare('update item set state = ? where key = ?').run(state, key);
  }

  /**
   * A thread's instruction-screen hit holds its item as a hit on the row does (T4 P2.6): the
   * item's extract becomes the screened record. An item not yet posted goes on as `extracted`
   * (a bare digest, then the hold); one already on the plane goes back to `posted`, its
   * ruling dropped, so the hold stage raises the hold. An item already held stays as it is.
   */
  holdByScreen(key: string, rec: ExtractRecord) {
    this.db.prepare(`update item set extract_enc = ?, ruling_enc = null,
      state = case when item_id is null then 'extracted' else 'posted' end where key = ? and state <> 'held'`)
      .run(this.sealCol(key, 'extract', rec), key);
  }

  // ── Threads (T4 P2) ─────────────────────────────────────────────────────────────────

  /**
   * A message's join key: keyed (an HMAC under the store key, never a plain hash of the text),
   * over speaker, day, shown time and text. The day goes in as `dayKey` makes it at the time
   * of the read (L1): two equal messages on different days are different messages.
   */
  threadMessageHash(m: Pick<ThreadMessage, 'speaker' | 'time' | 'text' | 'day'>, now: Date): string {
    return blindIndex(this.keys.message, threadMessageIndexInput(m, dayKey(m.day, now)));
  }

  /**
   * Store a thread read, read once (P2.4): what is already held is never rewritten, with one exception (12/19, b):
   * a read in another time zone than the thread's first moves the held messages' day and time to that zone
   * (`moveThreadZone`): the same messages, on the clock the read shows them on.
   *
   * First the binding (M1): when a thread is held for this item, the read must be of the same
   * conversation, by thread id and by the participant's profile link. Otherwise it is refused
   * (`thread_other_conversation`) and nothing is merged or replaced: a different conversation
   * under the same display name never becomes part of this one.
   *
   * Then the join (L1): the places in the read where the held tail ends (`joinCandidates`).
   * Exactly one: only the messages after it are appended. None, or more than one (the join
   * cannot be told, e.g. the held `ok` against a read with two of them): never a guess. A
   * read that shows the conversation whole replaces what is held; a partial read is appended
   * with its first message marked `gapBefore`, leaving out the messages whose hash is already
   * held (N2: a window that never joins is not stored again on every read). So a message
   * that is not held is never dropped.
   *
   * Last the cap (N2): at most `THREAD_MAX_MESSAGES` messages are kept. The oldest are deleted
   * and the thread is marked `startMissing`. The newest messages, the ones just read, stay.
   */
  mergeThread(itemKey: string, read: Pick<ThreadRead, 'threadId' | 'participant' | 'participantHref' | 'participantMemberId' | 'messages' | 'startMissing'>, now: Date, zone: string = localZone()): ThreadMerge {
    const t = now.toISOString();
    let memberConflict = false;
    const row = this.db.prepare('select thread_id, href_enc, zone from thread where item_key = ?').get(itemKey) as { thread_id: string; href_enc: Uint8Array | null; zone: string | null } | undefined;
    if (row) {
      const heldHref = this.openCol<string>(itemKey, 'thread-href', row.href_enc);
      if (row.thread_id !== read.threadId || (heldHref !== null && heldHref !== read.participantHref)) {
        return { added: 0, total: Number((this.db.prepare('select count(*) as n from thread_message where item_key = ?').get(itemKey) as { n: number }).n), refused: 'thread_other_conversation' };
      }
    }
    // 12/19 (b): a read in another zone than the thread's: what is held is first moved to the read's zone (`thread-zone.ts`).
    let moved: { moved: number; kept: number } | undefined;
    if (row && row.zone !== null && row.zone !== zone) {
      this.db.exec('begin');
      try {
        moved = this.moveThreadZone(itemKey, row.zone, zone, now);
        this.db.prepare('update thread set zone = ? where item_key = ?').run(zone, itemKey);
        this.db.exec('commit');
      } catch (e) { this.db.exec('rollback'); throw e; }
    }
    const heldRows = this.db.prepare('select ord, hash from thread_message where item_key = ? order by ord').all(itemKey) as Array<{ ord: number; hash: string }>;
    const held = heldRows.map((r) => r.hash);
    const hashes = read.messages.map((m) => this.threadMessageHash(m, now));
    let from = 0; // the read's messages from this index on are new
    let gap = false;
    let replace = false;
    let joined = false;
    if (held.length) {
      const joins = joinCandidates(held, hashes);
      joined = joins.length === 1;
      if (joins.length === 1) from = joins[0]! + 1;
      else if (!read.startMissing) replace = true;
      else gap = true;
    }
    // The read's messages to store, by index. After a gap: only those not held already (N2).
    const heldSet = new Set(held);
    const fresh = read.messages.map((_, i) => i).filter((i) => i >= from && !(gap && heldSet.has(hashes[i]!)));
    const kept = (replace ? 0 : held.length) + fresh.length;
    const over = Math.max(0, kept - THREAD_MAX_MESSAGES);
    this.db.exec('begin');
    try {
      if (replace) this.db.prepare('delete from thread_message where item_key = ?').run(itemKey);
      // An ord is never used twice for one thread (a message's seal is bound to it), so after the cap dropped the oldest it goes on from the highest.
      const base = replace || !heldRows.length ? 0 : Number(heldRows[heldRows.length - 1]!.ord) + 1;
      const ins = this.db.prepare('insert into thread_message (item_key, ord, speaker, hash, gap_before, content_enc) values (?, ?, ?, ?, ?, ?)');
      fresh.forEach((at, i) => {
        const m = read.messages[at]!;
        const ord = base + i;
        ins.run(itemKey, ord, m.speaker, hashes[at]!, gap && i === 0 ? 1 : 0,
          seal(this.keys.aead, JSON.stringify({ time: m.time, text: m.text, ...(m.day !== undefined ? { day: m.day } : {}), ...(m.links?.length ? { links: m.links } : {}) }), `${itemKey}#thread-message#${ord}`));
      });
      // The cap: the oldest go.
      if (over > 0) {
        this.db.prepare('delete from thread_message where item_key = ? and ord in (select ord from thread_message where item_key = ? order by ord limit ?)').run(itemKey, itemKey, over);
      }
      const href = this.sealCol(itemKey, 'thread-href', read.participantHref);
      if (!row) {
        this.db.prepare('insert into thread (item_key, thread_id, participant_enc, href_enc, start_missing, updated_at, summary_stale) values (?, ?, ?, ?, ?, ?, ?)')
          .run(itemKey, read.threadId, this.sealCol(itemKey, 'thread-participant', read.participant), href, read.startMissing || over > 0 ? 1 : 0, t, fresh.length ? 1 : 0);
        this.db.prepare('update thread set zone = ? where item_key = ?').run(zone, itemKey);
      } else {
        // 12/19 (b), review of #12992: a thread with no zone (stored before it was kept) takes this read's zone only when
        // what is held now is on this read's clock: the read joined it, or replaced it. A partial read that did not join
        // leaves the old messages behind a gap mark on a clock not known, so the zone stays unknown (`thread-zone set-unknown`).
        if (row.zone === null && (joined || replace || !held.length)) this.db.prepare('update thread set zone = ? where item_key = ?').run(zone, itemKey);
        // A thread stored before the profile link was kept gets it from the first read that passes the thread id check.
        if (row.href_enc === null) this.db.prepare('update thread set href_enc = ? where item_key = ?').run(href, itemKey);
        if (fresh.length) {
          // The start is as first read, unless a whole read replaced what was held, or the cap dropped the oldest messages.
          this.db.prepare('update thread set participant_enc = ?, start_missing = coalesce(?, start_missing), updated_at = ?, summary_stale = 1 where item_key = ?')
            .run(this.sealCol(itemKey, 'thread-participant', read.participant), over > 0 ? 1 : replace ? 0 : null, t, itemKey);
        }
      }
      // Party keys P2 (12/20): the member id of this read's pane, when it named exactly one. A read that names none (a
      // vanity title, several ids) leaves the one held: the thread id and profile check above already bound the read to
      // the same participant.
      // Review of #13068: the FIRST id is kept. A later read naming another drops it for good (`MEMBER_CONFLICT`, counted
      // as `memberConflict`): never overwritten, never guessed which is right.
      if (read.participantMemberId !== undefined) {
        const was = this.openCol<string>(itemKey, 'thread-member', (this.db.prepare('select member_enc from thread where item_key = ?').get(itemKey) as { member_enc: Uint8Array | null } | undefined)?.member_enc ?? null);
        if (was === null) this.db.prepare('update thread set member_enc = ? where item_key = ?').run(this.sealCol(itemKey, 'thread-member', read.participantMemberId), itemKey);
        else if (was !== MEMBER_CONFLICT && was !== read.participantMemberId) { this.db.prepare('update thread set member_enc = ? where item_key = ?').run(this.sealCol(itemKey, 'thread-member', MEMBER_CONFLICT), itemKey); memberConflict = true; }
      }
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
    return { added: fresh.length, total: kept - over, ...(moved ? { zoneMoved: moved } : {}), ...(memberConflict ? { memberConflict: true as const } : {}) };
  }

  /**
   * 12/19 (b): every held message of a thread moved from zone `from` to zone `to` (`moveShown`), inside the caller's
   * transaction. The day each message's read gave it is found by its own hash (`dayCandidates`, as `store-key upgrade`
   * does). Its sealed content gets the new day (an absolute date) and time, its hash is made from them, and the
   * instruction screen's hits on it follow it. A message whose day or time cannot be told is kept as it is.
   * The summary is not made again (deliberately, review of #12992): the messages are the same, only their clock is
   * not; a time the summary quotes stays on the old clock until the next new message makes it stale.
   */
  private moveThreadZone(itemKey: string, from: string, to: string, now: Date): { moved: number; kept: number } {
    const firstSeen = (this.db.prepare('select first_seen from item where key = ?').get(itemKey) as { first_seen: string } | undefined)?.first_seen;
    const start = (firstSeen !== undefined ? Date.parse(firstSeen) : now.getTime() - 400 * STORE_DAY) - 2 * STORE_DAY;
    const rows = this.db.prepare('select ord, speaker, hash, content_enc from thread_message where item_key = ? order by ord').all(itemKey) as Array<{ ord: number; speaker: string; hash: string; content_enc: Uint8Array }>;
    const hits = this.threadScreenHits(itemKey);
    const upd = this.db.prepare('update thread_message set hash = ?, content_enc = ? where item_key = ? and ord = ?');
    let moved = 0;
    let kept = 0;
    /** Each moved message's old hash and time, to its new ones. */
    const remap = new Map<string, { oldTime: string; hash: string; time: string }>();
    for (const m of rows) {
      const aad = `${itemKey}#thread-message#${m.ord}`;
      const c = JSON.parse(open(this.keys.aead, m.content_enc, aad)) as { time: string; text: string; day?: string; links?: string[] };
      const speaker = m.speaker as 'self' | 'other';
      const dk = c.day === undefined ? null : dayCandidates(c.day, start, now.getTime())
        .find((d) => blindIndex(this.keys.message, threadMessageIndexInput({ speaker, time: c.time, text: c.text }, d)) === m.hash) ?? null;
      const to2 = dk === null ? null : moveShown(dk, c.time, from, to);
      if (to2 === null) { kept++; continue; }
      const next = { speaker, time: to2.time, text: c.text, day: to2.day };
      const hash = this.threadMessageHash(next, now);
      upd.run(hash, seal(this.keys.aead, JSON.stringify({ time: next.time, text: next.text, day: next.day, ...(c.links?.length ? { links: c.links } : {}) }), aad), itemKey, m.ord);
      if (hits.has(m.hash)) this.db.prepare('insert or ignore into thread_screen_hit (item_key, hash) values (?, ?)').run(itemKey, hash);
      remap.set(m.hash, { oldTime: c.time, hash, time: next.time });
      moved++;
    }
    // Review of #12992: what else names a message by its hash follows it, as `store-key upgrade` does. The outcome
    // watch's anchor (else a reply is never credited and every outcome read is `thread_anchor_drift`), and the ruling's
    // `draftFor` (else a kept draft is taken for one answering an older message and posted without its draft).
    for (const [old, to2] of remap) this.db.prepare('update draft_snapshot set anchor_message = ? where item_key = ? and anchor_message = ?').run(to2.hash, itemKey, old);
    const ir = this.db.prepare('select ruling_enc from item where key = ?').get(itemKey) as { ruling_enc: Uint8Array | null } | undefined;
    const rec = ir ? this.openCol<RulingRecord>(itemKey, 'ruling', ir.ruling_enc) : null;
    const df = rec?.draftFor ? remap.get(rec.draftFor.hash) : undefined;
    if (rec && df && rec.draftFor!.time === df.oldTime) {
      this.db.prepare('update item set ruling_enc = ? where key = ?').run(this.sealCol(itemKey, 'ruling', { ...rec, draftFor: { hash: df.hash, time: df.time } }), itemKey);
    }
    return { moved, kept };
  }

  /** Whether a conversation is held for this item (then a read is checked against its thread id and profile). */
  hasThread(itemKey: string): boolean {
    return !!this.db.prepare('select 1 from thread where item_key = ?').get(itemKey);
  }

  getThread(itemKey: string): StoredThread | null {
    const r = this.db.prepare('select * from thread where item_key = ?').get(itemKey) as {
      item_key: string; thread_id: string; participant_enc: Uint8Array; href_enc: Uint8Array | null; member_enc: Uint8Array | null; start_missing: number; updated_at: string;
      summary_enc: Uint8Array | null; summary_at: string | null; summary_stale: number; screen_hit: string | null; read_for: string | null;
    } | undefined;
    if (!r) return null;
    const rows = this.db.prepare('select ord, speaker, hash, gap_before, content_enc from thread_message where item_key = ? order by ord').all(itemKey) as Array<{
      ord: number; speaker: string; hash: string; gap_before: number; content_enc: Uint8Array;
    }>;
    return {
      itemKey, threadId: r.thread_id, participant: this.openCol<string>(itemKey, 'thread-participant', r.participant_enc)!,
      participantHref: this.openCol<string>(itemKey, 'thread-href', r.href_enc),
      participantMemberId: ((m) => (m === MEMBER_CONFLICT ? null : m))(this.openCol<string>(itemKey, 'thread-member', r.member_enc ?? null)),
      startMissing: r.start_missing === 1, updatedAt: r.updated_at, summary: this.openCol<string>(itemKey, 'thread-summary', r.summary_enc),
      summaryAt: r.summary_at, summaryStale: r.summary_stale === 1, screenHit: r.screen_hit, readFor: r.read_for ?? null,
      messages: rows.map((m) => {
        const c = JSON.parse(open(this.keys.aead, m.content_enc, `${itemKey}#thread-message#${m.ord}`)) as { time: string; text: string; day?: string; links?: unknown };
        const links = Array.isArray(c.links) && c.links.every((l) => typeof l === 'string') ? (c.links as string[]) : undefined;
        return { ord: m.ord, speaker: m.speaker as 'self' | 'other', hash: m.hash, gapBefore: m.gap_before === 1, time: c.time, text: c.text, ...(c.day !== undefined ? { day: c.day } : {}), ...(links?.length ? { links } : {}) };
      }),
    };
  }

  /** The outcome of a summary attempt: the summary, or null when none could be made. Either way the thread is no longer stale. */
  setThreadSummary(itemKey: string, summary: string | null, now: Date) {
    this.db.prepare('update thread set summary_enc = ?, summary_at = ?, summary_stale = 0 where item_key = ?')
      .run(summary === null ? null : this.sealCol(itemKey, 'thread-summary', summary), now.toISOString(), itemKey);
  }

  /** The instruction screen hit a message of this thread (the pattern's id, never text): its summary goes and none is made. */
  setThreadScreenHit(itemKey: string, pattern: string) {
    this.db.prepare('update thread set screen_hit = ?, summary_enc = null, summary_at = null, summary_stale = 0 where item_key = ?').run(pattern, itemKey);
  }

  /** Threads whose messages changed since their last summary attempt, oldest change first. Never one the screen hit. */
  threadsNeedingSummary(): string[] {
    return (this.db.prepare('select item_key from thread where summary_stale = 1 and screen_hit is null order by updated_at, rowid').all() as Array<{ item_key: string }>).map((r) => r.item_key);
  }

  /**
   * An item whose thread is to be read: set when its row is new or changed, cleared when a read
   * of it finished (stored or refused by a check). Its failed attempts stay as they are (N1):
   * a row that changes does not start them over, since the sender changes the row at will.
   */
  markThreadWaiting(itemKey: string, now: Date) {
    this.db.prepare('insert into thread_wait (item_key, since, attempts, waiting) values (?, ?, 0, 1) on conflict (item_key) do update set since = excluded.since, waiting = 1').run(itemKey, now.toISOString());
  }
  /** A read of the thread finished without being stored, or its item is held: no read is due until the row changes. The failed attempts are kept. */
  clearThreadWaiting(itemKey: string) {
    this.db.prepare('update thread_wait set waiting = 0 where item_key = ?').run(itemKey);
    this.db.prepare('delete from thread_wait where item_key = ? and attempts = 0').run(itemKey);
  }
  /** A read of the thread was stored: nothing is due and its failed attempts are forgotten. The only reset there is (N1). */
  threadReadDone(itemKey: string) {
    this.db.prepare('delete from thread_wait where item_key = ?').run(itemKey);
  }
  /**
   * A read of the thread was stored for the item as it is now (T4 P3b): the item's content
   * hash is kept with the thread (`readFor`), and the count of sweeps its ruling was held back
   * for a draft starts over (the only reset there is).
   */
  threadStoredFor(itemKey: string, contentHash: string) {
    this.db.prepare('update thread set read_for = ? where item_key = ?').run(contentHash, itemKey);
    this.db.prepare('delete from draft_wait where item_key = ?').run(itemKey);
  }
  /**
   * X (12/15): the post an X item answers, as a read gave it, kept SEALED for the item's life (drafting context: a
   * later sweep and a re-draft get it without an X lookup). `null`: the item's read showed it answers no post (a
   * mention), so it is never looked up. Local only, like the item's own body; it goes with the item
   * (`PER_ITEM_TABLES`). The hold list is checked where it is used, not here.
   */
  setXParent(itemKey: string, parent: NonNullable<RawItem['inReplyTo']> | null, now: Date) {
    this.db.prepare('insert into x_parent (item_key, parent_enc, at) values (?, ?, ?) on conflict(item_key) do update set parent_enc = excluded.parent_enc, at = excluded.at')
      .run(itemKey, this.sealCol(itemKey, 'x-parent', { parent }), now.toISOString());
  }
  /**
   * The kept parent post; `null` when the item answers no post; undefined when not known (never kept, or a value that
   * does not open: a store re-keyed after it was written; the lookup reads it again).
   */
  xParent(itemKey: string): NonNullable<RawItem['inReplyTo']> | null | undefined {
    const r = this.db.prepare('select parent_enc from x_parent where item_key = ?').get(itemKey) as { parent_enc: Uint8Array } | undefined;
    if (!r) return undefined;
    try {
      const v = this.openCol<{ parent: NonNullable<RawItem['inReplyTo']> | null }>(itemKey, 'x-parent', r.parent_enc);
      if (!v || !('parent' in v)) return undefined;
      if (v.parent === null) return null;
      return typeof v.parent.text === 'string' && typeof v.parent.self === 'boolean' ? v.parent : undefined;
    } catch { return undefined; }
  }
  /**
   * X (12/16): the image addresses of an X item's post and of the post it answers, as a read gave them (`x.xMediaOf`), kept
   * SEALED for the item's life like its parent post. Local only: the addresses go to no plane, log or run record; the
   * images themselves are fetched only when the item is drafted, and never stored. Goes with the item (`PER_ITEM_TABLES`).
   */
  setXMedia(itemKey: string, media: x.XPostMedia, now: Date) {
    this.db.prepare('insert into x_media (item_key, media_enc, at) values (?, ?, ?) on conflict(item_key) do update set media_enc = excluded.media_enc, at = excluded.at')
      .run(itemKey, this.sealCol(itemKey, 'x-media', { media }), now.toISOString());
  }
  /** The kept images of an X item; undefined when none were kept (or the value does not open: a re-keyed store). Each address is checked again. */
  xMedia(itemKey: string): x.XPostMedia | undefined {
    const r = this.db.prepare('select media_enc from x_media where item_key = ?').get(itemKey) as { media_enc: Uint8Array } | undefined;
    if (!r) return undefined;
    try {
      const v = this.openCol<{ media: x.XPostMedia }>(itemKey, 'x-media', r.media_enc);
      const m = v?.media;
      if (!m || !Array.isArray(m.own) || !Array.isArray(m.parent)) return undefined;
      const ok = (l: readonly x.XImage[]) => l.filter((i) => x.isXImageUrl(i?.url) && (i.alt === undefined || typeof i.alt === 'string'));
      return { own: ok(m.own), parent: ok(m.parent), ...(m.parentBy && typeof m.parentBy.self === 'boolean' ? { parentBy: m.parentBy } : {}) };
    } catch { return undefined; }
  }
  /**
   * Party keys P2, review of #13068 (M1): the member id to send for this item NOW: only when the thread's last stored read
   * was for the row as it is now (`read_for` is the item's content hash, the gate drafting uses), so a row whose read this
   * sweep was refused (another conversation under the same name, a renamed sender) never carries the id held before.
   * Opens only the one column (no message is decrypted). Null when none, conflicted or not for this content.
   */
  threadMemberIdFor(itemKey: string, contentHash: string): string | null {
    const r = this.db.prepare('select member_enc, read_for from thread where item_key = ?').get(itemKey) as { member_enc: Uint8Array | null; read_for: string | null } | undefined;
    if (!r || r.read_for !== contentHash) return null;
    const m = this.openCol<string>(itemKey, 'thread-member', r.member_enc);
    return m === null || m === MEMBER_CONFLICT ? null : m;
  }
  /** Party keys P2 (12/20): how many sweeps this item's FIRST post was held back for its member id (`member_wait`). */
  memberWaitSweeps(itemKey: string): number {
    const r = this.db.prepare('select sweeps from member_wait where item_key = ?').get(itemKey) as { sweeps: number } | undefined;
    return r ? Number(r.sweeps) : 0;
  }
  /** One more sweep in which this item's first post was held back for its member id. */
  noteMemberWait(itemKey: string) {
    this.db.prepare('insert into member_wait (item_key, sweeps) values (?, 1) on conflict (item_key) do update set sweeps = sweeps + 1').run(itemKey);
  }
  /**
   * Party keys P3b (review of #13074): the ledger keyed this item to its party and refused a changed post of it as
   * unverified (no member id came with it). From then on its changed posts wait for the member id like a first post,
   * at most `MEMBER_WAIT_SWEEPS` sweeps per change (`sweeps`, set back to 0 when a post is taken).
   */
  markPartyKeyed(itemKey: string) {
    this.db.prepare('insert into party_keyed (item_key, sweeps) values (?, 0) on conflict (item_key) do nothing').run(itemKey);
  }
  partyKeyed(itemKey: string): boolean {
    return this.db.prepare('select 1 from party_keyed where item_key = ?').get(itemKey) !== undefined;
  }
  partyKeyedWaitSweeps(itemKey: string): number {
    const r = this.db.prepare('select sweeps from party_keyed where item_key = ?').get(itemKey) as { sweeps: number } | undefined;
    return r ? Number(r.sweeps) : 0;
  }
  notePartyKeyedWait(itemKey: string) {
    this.db.prepare('update party_keyed set sweeps = sweeps + 1 where item_key = ?').run(itemKey);
  }
  resetPartyKeyedWait(itemKey: string) {
    this.db.prepare('update party_keyed set sweeps = 0 where item_key = ?').run(itemKey);
  }
  /** How many sweeps this item's ruling was held back for a draft since its thread was last stored. */
  draftWaitSweeps(itemKey: string): number {
    const r = this.db.prepare('select sweeps from draft_wait where item_key = ?').get(itemKey) as { sweeps: number } | undefined;
    return r ? Number(r.sweeps) : 0;
  }
  /** One more sweep in which this item's ruling was held back for a draft. */
  noteDraftWait(itemKey: string) {
    this.db.prepare('insert into draft_wait (item_key, sweeps) values (?, 1) on conflict (item_key) do update set sweeps = sweeps + 1').run(itemKey);
  }
  /**
   * How many characters of quoted thread text (mark sources) this item's drafts have carried
   * since `since` (review of the edge drafter: a sender who changes their row gets the item
   * ruled, and drafted, again; without this each draft could quote another 1,200 characters).
   */
  markSourceCharsSince(itemKey: string, since: Date): number {
    const r = this.db.prepare('select coalesce(sum(chars), 0) as n from mark_source_use where item_key = ? and at >= ?').get(itemKey, since.toISOString()) as { n: number };
    return Number(r.n);
  }
  /** A draft was made for this item whose marks quote this many characters. Entries older than `forget` go. A count and a time: no text. */
  noteMarkSourceChars(itemKey: string, chars: number, now: Date, forget: Date) {
    this.db.prepare('delete from mark_source_use where at < ?').run(forget.toISOString());
    if (chars > 0) this.db.prepare('insert into mark_source_use (item_key, at, chars) values (?, ?, ?)').run(itemKey, now.toISOString(), chars);
  }
  threadWaiting(itemKey: string): boolean {
    return this.threadWait(itemKey)?.waiting === true;
  }
  /** Where the thread stands: due or not, and its failed reads; null when nothing is kept for it. */
  threadWait(itemKey: string): ThreadWait | null {
    const r = this.db.prepare('select attempts, last_failed, waiting from thread_wait where item_key = ?').get(itemKey) as { attempts: number; last_failed: string | null; waiting: number } | undefined;
    return r ? { waiting: Number(r.waiting) === 1, attempts: Number(r.attempts), lastFailed: r.last_failed } : null;
  }
  /** How many reads of the thread failed since the last one stored, or null when nothing is kept for it. */
  threadAttempts(itemKey: string): number | null {
    return this.threadWait(itemKey)?.attempts ?? null;
  }
  /** One more failed read of a waiting thread, now. */
  noteThreadAttempt(itemKey: string, now: Date) {
    this.db.prepare('update thread_wait set attempts = attempts + 1, last_failed = ? where item_key = ?').run(now.toISOString(), itemKey);
  }

  /**
   * The messages of this thread that the instruction screen hit before (N3), by their keyed
   * hash (the same HMAC a message is joined on: no text, and not matchable against guessed
   * texts). A later read raises a new hold only for a hit that holds a message not in here.
   */
  threadScreenHits(itemKey: string): Set<string> {
    return new Set((this.db.prepare('select hash from thread_screen_hit where item_key = ?').all(itemKey) as Array<{ hash: string }>).map((r) => r.hash));
  }
  addThreadScreenHits(itemKey: string, hashes: Iterable<string>) {
    const ins = this.db.prepare('insert or ignore into thread_screen_hit (item_key, hash) values (?, ?)');
    for (const h of hashes) ins.run(itemKey, h);
  }

  // ── Outcomes (T4 P5) ────────────────────────────────────────────────────────────────

  /**
   * A ruling the plane acknowledged: its watch row and its snapshot, once (a replayed post
   * changes nothing). Every EARLIER watch of the same item is marked voided: the item changed,
   * the plane voided its earlier ruling, and only a reply read on the thread is still an
   * outcome for that one.
   */
  addWatch(w: NewWatch, snap: Pick<DraftSnapshot, 'draft' | 'threadId' | 'profile' | 'anchor' | 'anchorMessage'>): boolean {
    this.db.exec('begin');
    try {
      const added = Number(this.db.prepare(`insert or ignore into outcome_watch (ruling_id, item_key, item_id, kind, manifest_hash, content_hash, sweep_id,
        posted_at, due_at, first_seen, party_ref, layout, text_keyed, late) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(w.rulingId, w.itemKey, w.itemId, w.kind, w.manifestHash, w.contentHash, w.sweepId, w.postedAt, w.dueAt, w.firstSeen, w.partyRef, w.layout, w.textKeyed ? 1 : 0, w.late === true ? 1 : 0).changes) === 1;
      if (added) {
        this.db.prepare('update outcome_watch set voided = 1 where item_key = ? and ruling_id <> ?').run(w.itemKey, w.rulingId);
        this.db.prepare('insert or ignore into draft_snapshot (ruling_id, item_key, posted_at, draft_enc, thread_id, profile_enc, anchor, anchor_message) values (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(w.rulingId, w.itemKey, w.postedAt, snap.draft === null ? null : this.sealCol(w.rulingId, 'snapshot-draft', snap.draft), snap.threadId,
            snap.profile === null ? null : this.sealCol(w.rulingId, 'snapshot-profile', snap.profile), snap.anchor, snap.anchorMessage);
      }
      this.db.exec('commit');
      return added;
    } catch (e) { this.db.exec('rollback'); throw e; }
  }

  private watchOf(r: Record<string, unknown>): OutcomeWatch {
    const str = (k: string) => (r[k] === null || r[k] === undefined ? null : String(r[k]));
    return {
      rulingId: String(r['ruling_id']), itemKey: String(r['item_key']), itemId: String(r['item_id']), kind: String(r['kind']),
      manifestHash: String(r['manifest_hash']), contentHash: String(r['content_hash']), sweepId: String(r['sweep_id']), postedAt: String(r['posted_at']),
      dueAt: str('due_at'), firstSeen: String(r['first_seen']), partyRef: str('party_ref'), layout: str('layout'), textKeyed: Number(r['text_keyed']) === 1,
      state: String(r['state']) as WatchState, voided: Number(r['voided']) === 1, leftAt: str('left_at'), triedAt: str('tried_at'), why: str('why'),
      readAttempts: Number(r['read_attempts']), readFailedAt: str('read_failed_at'), readClosed: Number(r['read_closed']) === 1,
      late: Number(r['late']) === 1, connFails: Number(r['conn_fails']), driftReads: Number(r['drift_reads']),
    };
  }

  /** The watched rulings in a state (default: still watching), oldest first. */
  watches(state: WatchState | 'all' = 'watching'): OutcomeWatch[] {
    const rows = (state === 'all'
      ? this.db.prepare('select * from outcome_watch order by posted_at, rowid').all()
      : this.db.prepare('select * from outcome_watch where state = ? order by posted_at, rowid').all(state)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.watchOf(r));
  }

  /** Change a watch's bookkeeping. Only the columns named. */
  patchWatch(rulingId: string, p: Partial<Pick<OutcomeWatch, 'state' | 'voided' | 'dueAt' | 'leftAt' | 'triedAt' | 'why' | 'readAttempts' | 'readFailedAt' | 'readClosed' | 'connFails' | 'driftReads'>>) {
    const cols: Record<string, string> = { state: 'state', voided: 'voided', dueAt: 'due_at', leftAt: 'left_at', triedAt: 'tried_at', why: 'why', readAttempts: 'read_attempts', readFailedAt: 'read_failed_at', readClosed: 'read_closed', connFails: 'conn_fails', driftReads: 'drift_reads' };
    for (const [k, v] of Object.entries(p)) {
      const col = cols[k];
      if (!col || v === undefined) continue;
      this.db.prepare(`update outcome_watch set ${col} = ? where ruling_id = ?`).run(typeof v === 'boolean' ? (v ? 1 : 0) : v, rulingId);
    }
  }

  /**
   * Cutover gap C6: a re-draft the ledger recorded is the draft the card shows from then on, so a reply is classed against
   * it. Only a snapshot that already holds a draft (a bound one, made when the ruling was acknowledged) is changed: a watch
   * with no binding never gets one this way. True when a row was changed.
   */
  setSnapshotDraft(rulingId: string, draft: string): boolean {
    const r = this.db.prepare('select draft_enc from draft_snapshot where ruling_id = ?').get(rulingId) as { draft_enc: Uint8Array | null } | undefined;
    if (!r || r.draft_enc === null) return false;
    return Number(this.db.prepare('update draft_snapshot set draft_enc = ? where ruling_id = ?').run(this.sealCol(rulingId, 'snapshot-draft', draft), rulingId).changes) > 0;
  }

  /** Cutover gap C6: the key of the item the ledger knows by this id, or null. */
  keyOfItemId(itemId: string): string | null {
    const r = this.db.prepare('select key from item where item_id = ? limit 1').get(itemId) as { key: string } | undefined;
    return r?.key ?? null;
  }

  /** The snapshot of one posted ruling, its draft and profile opened; null when none is kept. */
  snapshot(rulingId: string): DraftSnapshot | null {
    const r = this.db.prepare('select * from draft_snapshot where ruling_id = ?').get(rulingId) as {
      ruling_id: string; item_key: string; posted_at: string; draft_enc: Uint8Array | null; thread_id: string | null; profile_enc: Uint8Array | null; anchor: string | null; anchor_message: string | null;
    } | undefined;
    if (!r) return null;
    return {
      rulingId: r.ruling_id, itemKey: r.item_key, postedAt: r.posted_at, draft: this.openCol<string>(rulingId, 'snapshot-draft', r.draft_enc),
      threadId: r.thread_id, profile: this.openCol<string>(rulingId, 'snapshot-profile', r.profile_enc), anchor: r.anchor, anchorMessage: r.anchor_message,
    };
  }

  /** Record one observed outcome, once per ruling, outcome and basis (the plane's own key). False when it is already held. */
  addObs(o: Pick<OutcomeObs, 'rulingId' | 'outcome' | 'basis' | 'itemKey' | 'observedAt'> & { draftClass?: string; distancePct?: number }): boolean {
    return Number(this.db.prepare('insert or ignore into outcome_obs (ruling_id, outcome, basis, item_key, observed_at, draft_class, distance_pct) values (?, ?, ?, ?, ?, ?, ?)')
      .run(o.rulingId, o.outcome, o.basis, o.itemKey, o.observedAt, o.draftClass ?? null, o.distancePct ?? null).changes) === 1;
  }

  /** The outcomes held: all, those of one ruling, or those in one state; oldest first. */
  obs(where: { rulingId: string } | { state: ObsState } | 'all' = 'all'): OutcomeObs[] {
    const rows = (where === 'all' ? this.db.prepare('select * from outcome_obs order by observed_at, rowid').all()
      : 'rulingId' in where ? this.db.prepare('select * from outcome_obs where ruling_id = ? order by observed_at, rowid').all(where.rulingId)
        : this.db.prepare('select * from outcome_obs where state = ? order by observed_at, rowid').all(where.state)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      rulingId: String(r['ruling_id']), outcome: String(r['outcome']), basis: String(r['basis']), itemKey: String(r['item_key']), observedAt: String(r['observed_at']),
      draftClass: r['draft_class'] === null ? null : String(r['draft_class']), distancePct: r['distance_pct'] === null ? null : Number(r['distance_pct']),
      state: String(r['state']) as ObsState, code: r['code'] === null ? null : String(r['code']), tries: Number(r['tries']), early: Number(r['early']), kept: Number(r['kept']), keptAt: r['kept_at'] === null || r['kept_at'] === undefined ? null : String(r['kept_at']),
    }));
  }

  /** The plane's answer for one outcome: taken (`posted`) or refused with a code (`rejected`). Neither is sent again. */
  setObsState(o: Pick<OutcomeObs, 'rulingId' | 'outcome' | 'basis'>, state: ObsState, code: string | null = null) {
    this.db.prepare('update outcome_obs set state = ?, code = ? where ruling_id = ? and outcome = ? and basis = ?').run(state, code, o.rulingId, o.outcome, o.basis);
  }

  /**
   * Keep one pending outcome for another post (review of 12/3, L4 and L5), counting why: `tries` (its post failed for
   * it alone this sweep), `early` (the plane's clock did not accept its time yet) or `kept` (refused alone in a sweep
   * where the plane answered for no outcome: E3). `code` is what it is retried
   * after; `observedAt`, when given, replaces its time (only after `OUTCOME_BEFORE_RULING`: see `postOutcomes`).
   */
  retryObs(o: Pick<OutcomeObs, 'rulingId' | 'outcome' | 'basis'>, count: 'tries' | 'early' | 'kept', code: string, observedAt?: string, keptAt?: string) {
    const col = count === 'tries' ? 'tries' : count === 'early' ? 'early' : 'kept';
    if (count === 'kept' && keptAt !== undefined) this.db.prepare("update outcome_obs set kept_at = ? where ruling_id = ? and outcome = ? and basis = ? and state = 'pending'").run(keptAt, o.rulingId, o.outcome, o.basis);
    this.db.prepare(`update outcome_obs set ${col} = ${col} + 1, code = ?, observed_at = coalesce(?, observed_at)
      where ruling_id = ? and outcome = ? and basis = ? and state = 'pending'`).run(code, observedAt ?? null, o.rulingId, o.outcome, o.basis);
  }

  /** Forget one observed outcome (the plane said it came too early): a later sweep may observe it again, at its own time. */
  dropObs(o: Pick<OutcomeObs, 'rulingId' | 'outcome' | 'basis'>) {
    this.db.prepare('delete from outcome_obs where ruling_id = ? and outcome = ? and basis = ?').run(o.rulingId, o.outcome, o.basis);
  }

  /** The raw outcome tables, for tests: is any text in the clear? */
  rawOutcomeRows(): Array<Record<string, unknown>> {
    return OUTCOME_TABLES.flatMap((t) => this.db.prepare(`select * from ${t}`).all() as Array<Record<string, unknown>>);
  }

  /**
   * Delete items not seen since the cutoff, and with each its thread, the thread's messages,
   * its screen-hit marks, its place in the waiting list, its count of held-back sweeps and its
   * count of quoted characters, and (T4 P5) its watched rulings, their snapshots and their observed
   * outcomes. Returns how many items went.
   *
   * Review of 12/3 (L3): a watch, its sealed snapshot (the draft, the profile) and its observations
   * also go BY THEIR OWN AGE: a ruling acknowledged before the cutoff, whether or not its item is
   * still seen (a row that stays in the list for a year keeps its item, not a year of drafts). An
   * observation goes when it was made before the cutoff, or its watch is gone.
   */
  purge(cutoff: Date): number {
    const t = cutoff.toISOString();
    const n = Number(this.db.prepare('delete from item where last_seen < ?').run(t).changes);
    this.db.prepare('delete from outcome_watch where posted_at < ?').run(t);
    this.db.prepare('delete from draft_snapshot where posted_at < ?').run(t);
    this.db.prepare('delete from outcome_obs where observed_at < ? or ruling_id not in (select ruling_id from outcome_watch)').run(t);
    for (const t2 of PER_ITEM_TABLES) this.db.exec(`delete from ${t2} where item_key not in (select key from item)`);
    // F7 piece 3: the kept body of an unanswered request goes by the same rule as everything sealed here (only in a store that witnessed).
    if (this.witnessed()) this.db.prepare('delete from witness_pending where at < ?').run(t);
    // GAP-198(e): a party's pinned sender bucket goes with the last item of its party.
    if (this.hasPins()) this.db.exec('delete from sender_pin where party_key not in (select party_key from item)');
    return n;
  }

  /**
   * Per-party keys P4 (`forget.ts`). What this store holds under the plane's item ids: the item keys, their external refs,
   * their threads' ids, and what names the party (to search kept pages for). A changed row lost its item id, so a ruling's
   * watch is asked too. `notHeld`: ids nothing here is known under.
   */
  forgetTargets(ids: readonly string[]): { keys: string[]; refs: string[]; threads: string[]; people: string[]; names: string[]; dm: { names: string[]; threads: string[] }; notHeld: number } {
    const calledBy = new Set<string>();
    const dmNames = new Set<string>(), dmThreads = new Set<string>();
    const keys = new Set<string>(), refs = new Set<string>(), threads = new Set<string>(), people = new Set<string>();
    let notHeld = 0;
    for (const id of ids) {
      const found = this.db.prepare(`select key, kind, channel, external_ref, party_enc from item where item_id = ?
        or key in (select item_key from outcome_watch where item_id = ?)`).all(id, id) as Array<{ key: string; kind: string; channel: string; external_ref: string; party_enc: Uint8Array }>;
      if (found.length === 0) notHeld++;
      for (const r of found) {
        keys.add(r.key);
        refs.add(r.external_ref);
        const party = this.openCol<RawParty>(r.key, 'party', r.party_enc);
        for (const v of [party?.address, party?.profileUrl]) if (v) people.add(v);
        for (const v of [party?.name, party?.handle]) if (v) calledBy.add(v);
        const dm = r.channel === 'linkedin' && r.kind === 'dm';
        if (dm && party?.name) dmNames.add(party.name);
        const own = dm ? /^dm(?:-self)?:(.+)$/.exec(r.external_ref)?.[1] : undefined;
        if (own) dmThreads.add(own);
        const t = this.db.prepare('select thread_id, participant_enc, href_enc, member_enc from thread where item_key = ?').get(r.key) as
          { thread_id: string; participant_enc: Uint8Array; href_enc: Uint8Array | null; member_enc: Uint8Array | null } | undefined;
        if (!t) continue;
        if (t.thread_id) { threads.add(t.thread_id); if (dm) dmThreads.add(t.thread_id); }
        for (const v of [this.openCol<string>(r.key, 'thread-href', t.href_enc), this.openCol<string>(r.key, 'thread-member', t.member_enc)]) if (v && v !== MEMBER_CONFLICT) people.add(v);
        const called = this.openCol<string>(r.key, 'thread-participant', t.participant_enc);
        if (called) calledBy.add(called);
      }
    }
    return { keys: [...keys], refs: [...refs], threads: [...threads], people: [...people], names: [...calledBy], dm: { names: [...dmNames], threads: [...dmThreads] }, notHeld };
  }
  /** Item ids the plane refused as ERASED when they were sent, those still held here (`bantuo-edge forget --refused`). */
  erasedSaid(): string[] {
    return this.erasedSaidKept().filter((x) => this.db.prepare('select 1 from item where item_id = ?').get(x) !== undefined);
  }
  /** As kept: a row that changed has lost its id until it is posted again. */
  private erasedSaidKept(): string[] {
    let v: unknown;
    try { v = JSON.parse(this.meta('erased_said') ?? '[]'); } catch { v = []; }
    return (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string');
  }
  noteErasedSaid(itemId: string): void { this.setMeta('erased_said', JSON.stringify([...new Set([...this.erasedSaidKept(), itemId])])); }
  /** The plane took this item after all: it is not erased there. */
  dropErasedSaid(itemId: string): void { const s = this.erasedSaidKept(); if (s.includes(itemId)) this.setMeta('erased_said', JSON.stringify(s.filter((x) => x !== itemId))); }
  /** Whether another item holds this ledger id: then an answer that gives it to `key` is not believed. */
  idOfAnother(key: string, itemId: string): boolean { return this.db.prepare('select 1 from item where item_id = ? and key <> ?').get(itemId, key) !== undefined; }
  /** X: marks for a forgotten author (by handle) and a forgotten post (by its text), so neither comes back as the post somebody else answers. */
  private xAuthorKey(handle: string): string { return `x-author|${plainText(handle).replace(/^@/, '')}`; }
  private xTextKey(text: string): string { return `x-text|${plainText(text)}`; }
  /** Whether the post an X item answers is a forgotten person's. The person's own post never is. A handle decides when there is one. */
  xPostForgotten(p: { readonly self: boolean; readonly text?: string; readonly handle?: string }): boolean {
    if (p.self) return false;
    return p.handle ? this.isForgotten(this.xAuthorKey(p.handle)) : p.text !== undefined && this.isForgotten(this.xTextKey(p.text));
  }
  /** Whether the kept body of an unanswered request names any of these. */
  pendingNames(needles: readonly string[]): boolean {
    if (!this.witnessed()) return false;
    return this.pendingPosts().some((p) => { const t = JSON.stringify(this.getPending(p.post)?.body ?? null); return needles.some((n) => t.includes(n)); });
  }
  /**
   * The tombstone's key: an HMAC under the content-hash key, which no key upgrade changes (`keys` change with the scheme,
   * and a tombstone that stopped matching would let the item back in).
   */
  private forgottenMark(key: string): string { return blindIndex(this.hashKey, `forgotten-item/v1\n${key}`); }
  isForgotten(key: string): boolean { return this.db.prepare('select 1 from forgotten where mark = ?').get(this.forgottenMark(key)) !== undefined; }
  /** Remove these items and every row kept with them, and leave a tombstone each: one transaction. Then the file is rebuilt (`scrub`). */
  forget(keys: readonly string[], now: Date, alsoMark: readonly string[] = []): void {
    // X: their own post kept as the context of somebody else's reply to it. Read before anything goes.
    const gone = keys.map((k) => this.get(k)).filter((i) => i !== null && i !== undefined && i.channel === 'x').map((i) => i!);
    const xMarks = gone.flatMap((i) => [...(i.party.handle ? [this.xAuthorKey(i.party.handle)] : []), this.xTextKey(i.body)]);
    const quotes = (this.db.prepare('select item_key from x_parent').all() as Array<{ item_key: string }>).map((r) => r.item_key).filter((k) => {
      const p = keys.includes(k) ? null : this.xParent(k);
      return !!p && !p.self && xMarks.includes(p.handle ? this.xAuthorKey(p.handle) : this.xTextKey(p.text));
    });
    this.db.exec('begin immediate');
    try {
      // `null`, not removed: a parent nobody knows is looked up on X again.
      for (const k of quotes) {
        this.setXParent(k, null, now);
        const m = this.xMedia(k);
        if (m) this.setXMedia(k, { own: m.own, parent: [] }, now);
      }
      const marks = [...new Set([...keys, ...xMarks, ...alsoMark])];
      for (const key of marks) this.db.prepare('insert or ignore into forgotten (mark, at) values (?, ?)').run(this.forgottenMark(key), now.toISOString().slice(0, 10));
      if (this.selfSeenKeys().some((k) => marks.includes(k))) this.setMeta('self_seen', JSON.stringify(this.selfSeenKeys().filter((k) => !marks.includes(k))));
      for (const key of keys) {
        this.db.prepare('delete from item where key = ?').run(key);
        for (const t of PER_ITEM_TABLES) this.db.prepare(`delete from ${t} where item_key = ?`).run(key);
      }
      if (this.hasPins()) this.db.exec('delete from sender_pin where party_key not in (select party_key from item)');
      if (this.meta('erased_said') !== null) this.setMeta('erased_said', JSON.stringify(this.erasedSaid()));
      this.setMeta('scrub_owed', '1');
      this.db.exec('commit');
    } catch (e) { this.db.exec('rollback'); throw e; }
    this.scrub();
  }

  /** Rows kept per item beside the item itself, by table: for tests (does anything outlive its item?). */
  perItemRowCounts(): Record<string, number> {
    return Object.fromEntries(PER_ITEM_TABLES.map((t) => [t, Number((this.db.prepare(`select count(*) as n from ${t}`).get() as { n: number }).n)]));
  }

  threadCount(): number {
    return Number((this.db.prepare('select count(*) as n from thread').get() as { n: number }).n);
  }

  /** The raw thread tables, for tests: is any text in the clear? */
  rawThreadRows(): Array<Record<string, unknown>> {
    return ['thread', 'thread_message', 'thread_wait', 'thread_screen_hit'].flatMap((t) => this.db.prepare(`select * from ${t}`).all() as Array<Record<string, unknown>>);
  }

  // ── The edge as witness (F7 piece 3) ────────────────────────────────────────────────
  // Nothing below is reached, and nothing of it is in the file, until `enableWitness` is called: a sweep with
  // `witness.enabled` off leaves the store exactly as it always was.

  /**
   * Make room for what a witnessing sweep keeps (once; a store that has it is left alone):
   *   on the item row   the item's nonce (32 random bytes, made once, sent with every post of the item), the receipt its
   *                     current observation was first sent after and the seat that held it, whether it is sent again
   *                     after the ledger lost it (`wit_resend`: then with NO receipt), and the observation number the
   *                     ledger last answered. All clear: none is secret from this machine, and the ledger gets each.
   *   `witness_pending` the exact body of a journaled request that has no answer yet, SEALED like every body here,
   *                     so the same bytes can be sent again under the same post id. Deleted when the request is answered.
   *   `witness_meta`    which restore of the ledger this store has caught up with.
   */
  /** Whether this store was ever made ready for witnessing (`enableWitness`). Reads only: asking changes nothing. */
  witnessed(): boolean {
    return !!this.db.prepare(`select 1 from sqlite_master where type = 'table' and name = 'witness_meta'`).get();
  }
  /** A keyed mark of the seat token (never the token): the same token is the same seat, so the edge knows its seat before the ledger says it. */
  tokenMark(token: string): string { return blindIndex(this.keys.seatMark, seatMarkInput(token)); }

  enableWitness() {
    const cols = (this.db.prepare('pragma table_info(item)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('wit_nonce')) this.db.exec('alter table item add column wit_nonce text');
    if (!cols.includes('wit_after')) this.db.exec('alter table item add column wit_after text');
    if (!cols.includes('wit_after_seat')) this.db.exec('alter table item add column wit_after_seat text');
    if (!cols.includes('wit_resend')) this.db.exec('alter table item add column wit_resend integer not null default 0');
    if (!cols.includes('wit_obs')) this.db.exec('alter table item add column wit_obs integer');
    if (!cols.includes('wit_pass')) this.db.exec('alter table item add column wit_pass text');
    this.db.exec(`
      create index if not exists item_wit_nonce on item (wit_nonce);
      create table if not exists witness_pending (post text primary key, n integer not null, route text not null, body_enc blob not null, tries integer not null default 0, at text not null default '');
      create table if not exists witness_meta (k text primary key, v text not null);
    `);
    // GAP-198(e) fix round 1: the pending bodies are sealed too.
    if (this.keyScheme() === 2) installKeySchemeGuard(this.db);
  }

  /** What the item row holds for the witness. */
  witnessOf(key: string): ItemWitness {
    const r = this.db.prepare('select wit_nonce, wit_after, wit_after_seat, wit_resend, wit_obs from item where key = ?').get(key) as Record<string, unknown> | undefined;
    return {
      nonce: typeof r?.['wit_nonce'] === 'string' ? r['wit_nonce'] : null, after: typeof r?.['wit_after'] === 'string' ? r['wit_after'] : null,
      afterSeat: typeof r?.['wit_after_seat'] === 'string' ? r['wit_after_seat'] : null, resend: Number(r?.['wit_resend'] ?? 0) === 1,
      observation: r?.['wit_obs'] === null || r?.['wit_obs'] === undefined ? null : Number(r['wit_obs']),
    };
  }
  /** Fix the item's nonce (only when it has none: one nonce, one item) and the receipt its current observation is sent after. Before the request is journaled. */
  witnessFix(key: string, nonce: string, after: string | null, seat: string | null) {
    this.db.prepare('update item set wit_nonce = coalesce(wit_nonce, ?), wit_after = ?, wit_after_seat = ? where key = ?').run(nonce, after, seat, key);
  }
  witnessSetObservation(key: string, observation: number) {
    this.db.prepare('update item set wit_obs = ? where key = ?').run(observation, key);
  }
  /** The observation the ledger last answered for the item it knows by this id, or null. */
  witnessObservationOf(itemId: string): number | null {
    const r = this.db.prepare('select wit_obs from item where item_id = ? and wit_obs is not null limit 1').get(itemId) as { wit_obs: number } | undefined;
    return r ? Number(r.wit_obs) : null;
  }
  /**
   * The item's content changed: its next observation is a new sending, with a receipt of its own. The nonce stays.
   * Called for EVERY changed item, whether or not the sweep witnesses (a sweep with the switch off, or against a ledger
   * without the flag, must not leave an old "send with no receipt" on the row for a later sweep to act on). A store
   * that never witnessed has no such columns: then this does nothing and adds nothing.
   */
  witnessNewObservation(key: string) {
    if (!this.witnessed()) return;
    this.db.prepare('update item set wit_after = null, wit_after_seat = null, wit_resend = 0, wit_obs = null where key = ?').run(key);
  }
  /**
   * The ledger lost an item this edge had sent (a restore): it is sent again, with its ORIGINAL nonce and no receipt.
   * An item already past its post goes back to `extracted`, its ledger id forgotten; its ruling and its hold record
   * STAY, so it is never extracted or ruled again. Returns whether a row held that nonce.
   */
  witnessRequeueByNonce(nonce: string): boolean {
    const r = this.db.prepare('select key, state from item where wit_nonce = ?').get(nonce) as { key: string; state: string } | undefined;
    if (!r) return false;
    if (r.state === 'posted' || r.state === 'ruled' || r.state === 'held' || r.state === 'done') {
      this.db.prepare(`update item set state = 'extracted', item_id = null, wit_resend = 1, wit_after = null, wit_after_seat = null, wit_obs = null where key = ?`).run(r.key);
    } else {
      this.db.prepare('update item set wit_resend = 1, wit_after = null, wit_after_seat = null where key = ?').run(r.key);
    }
    return true;
  }
  /**
   * The journal cannot say what a restored ledger lost (it begins after a gap: the journal before it was lost, or was
   * restored from an older copy). Then EVERY item this store holds a nonce for is sent again, with no receipt, at most
   * `limit` a call (the next sweep goes on: an item this pass has taken is not taken again by it). `pass` names the
   * restore the pass serves: a later restore's pass takes every item again. The ledger answers `unchanged` for what it
   * still holds and writes nothing for it. The outcomes posted for those items go back to pending with them (the ledger
   * answers `replayed` for those it holds). An item first posted before witnessing has no nonce and is NOT covered.
   */
  witnessRequeueAll(pass: string, limit: number): { requeued: number; left: number } {
    // The pass keeps its OWN mark on each item it has taken (`wit_pass`), apart from "send with no receipt"
    // (`wit_resend`): that one is set by any recovery and stays, so a second pass could never have told its items from the first's.
    const rows = this.db.prepare(`select key, wit_nonce from item where wit_nonce is not null and (wit_pass is null or wit_pass <> ?) order by first_seen, rowid`).all(pass) as Array<{ key: string; wit_nonce: string }>;
    let requeued = 0;
    for (const r of rows.slice(0, Math.max(0, limit))) {
      this.witnessRequeueByNonce(r.wit_nonce);
      // What was observed and posted for the item's rulings goes again too, and waits until each ruling is acknowledged again.
      this.db.prepare(`update outcome_obs set state = 'pending', code = null where item_key = ? and state = 'posted'`).run(r.key);
      this.db.prepare('update outcome_watch set sweep_id = ? where item_key = ? and voided = 0').run(WITNESS_LOST_SWEEP, r.key);
      this.db.prepare('update item set wit_pass = ? where key = ?').run(pass, r.key);
      requeued++;
    }
    return { requeued, left: Math.max(0, rows.length - requeued) };
  }
  /** An item not yet answered for whose fixed receipt the ledger lost: sent with no receipt. Returns how many. */
  witnessDropLostAfters(lost: ReadonlySet<string>): number {
    let n = 0;
    for (const r of this.db.prepare('select key, wit_after from item where wit_after is not null and wit_resend = 0').all() as Array<{ key: string; wit_after: string }>) {
      if (!lost.has(r.wit_after)) continue;
      this.db.prepare('update item set wit_resend = 1, wit_after = null, wit_after_seat = null where key = ?').run(r.key);
      n++;
    }
    return n;
  }
  /** A re-sent item the ledger has taken again: straight back to `ruled` with the ruling it holds (never through the ruler). */
  setRuledAgain(key: string, itemId: string) {
    this.db.prepare(`update item set item_id = ?, state = 'ruled', ever_posted = 1 where key = ? and ruling_enc is not null`).run(itemId, key);
  }
  /** The ledger lost a ruling whose item it still holds: the stored ruling is posted again. */
  witnessRerule(itemId: string): boolean {
    return Number(this.db.prepare(`update item set state = 'ruled' where item_id = ? and state = 'done' and ruling_enc is not null`).run(itemId).changes) > 0;
  }
  /** The ledger lost a hold whose item it still holds: the hold is raised again. */
  witnessRehold(itemId: string): boolean {
    return Number(this.db.prepare(`update item set state = 'posted' where item_id = ? and state = 'held'`).run(itemId).changes) > 0;
  }
  /** The ledger lost a ruling: its outcomes wait (no outcome is posted for it) until the ruling is acknowledged again. */
  witnessWatchLost(rulingId: string): boolean {
    return Number(this.db.prepare('update outcome_watch set sweep_id = ? where ruling_id = ?').run(WITNESS_LOST_SWEEP, rulingId).changes) > 0;
  }
  /** The ledger lost an outcome it had taken: it goes back to pending. */
  witnessOutcomePending(rulingId: string, outcome: string, basis: string): boolean {
    return Number(this.db.prepare(`update outcome_obs set state = 'pending', code = null where ruling_id = ? and outcome = ? and basis = ? and state = 'posted'`).run(rulingId, outcome, basis).changes) > 0;
  }
  /**
   * A ruling the ledger acknowledged again after it had lost it. The same id: its watch counts from this sweep. ANOTHER
   * id (the item came back as an earlier observation than the lost ruling was made on): the watch, its snapshot and its
   * outcomes move to the new id, so what was observed for the lost ruling is posted for the one the ledger now holds.
   */
  witnessRulingBack(itemKey: string, contentHash: string, rulingId: string, sweepId: string): 'same' | 'moved' | null {
    if (Number(this.db.prepare('update outcome_watch set sweep_id = ? where ruling_id = ? and sweep_id = ?').run(sweepId, rulingId, WITNESS_LOST_SWEEP).changes) > 0) return 'same';
    const old = this.db.prepare('select ruling_id from outcome_watch where item_key = ? and content_hash = ? and sweep_id = ? and ruling_id <> ? order by posted_at desc limit 1')
      .get(itemKey, contentHash, WITNESS_LOST_SWEEP, rulingId) as { ruling_id: string } | undefined;
    if (!old || this.db.prepare('select 1 from outcome_watch where ruling_id = ?').get(rulingId)) return null;
    // A snapshot's sealed columns are bound to the ruling id they were sealed under: opened under the old one, sealed again under the new.
    const snap = this.snapshot(old.ruling_id);
    this.db.exec('begin');
    try {
      this.db.prepare('update outcome_watch set ruling_id = ?, sweep_id = ? where ruling_id = ?').run(rulingId, sweepId, old.ruling_id);
      if (snap) {
        this.db.prepare('update draft_snapshot set ruling_id = ?, draft_enc = ?, profile_enc = ? where ruling_id = ?').run(rulingId,
          snap.draft === null ? null : this.sealCol(rulingId, 'snapshot-draft', snap.draft), snap.profile === null ? null : this.sealCol(rulingId, 'snapshot-profile', snap.profile), old.ruling_id);
      }
      this.db.prepare('update or ignore outcome_obs set ruling_id = ? where ruling_id = ?').run(rulingId, old.ruling_id);
      this.db.exec('commit');
      return 'moved';
    } catch (e) { this.db.exec('rollback'); throw e; }
  }

  /** The exact body of a journaled request, sealed, until it is answered. */
  putPending(post: string, n: number, route: string, body: unknown, at: string) {
    this.db.prepare('insert or replace into witness_pending (post, n, route, body_enc, tries, at) values (?, ?, ?, ?, 0, ?)').run(post, n, route, this.sealCol(post, 'witness-pending', body), at);
  }
  /** Bodies that belong to no open row of the journal (the process ended between the body and its row, or between an answer and the body's removal): removed. */
  dropPendingExcept(open: ReadonlySet<string>): number {
    let n = 0;
    for (const r of this.db.prepare('select post from witness_pending').all() as Array<{ post: string }>) {
      if (!open.has(r.post)) { this.dropPending(r.post); n++; }
    }
    return n;
  }
  /** The posts of the kept bodies, with the journal row each was made for. */
  pendingPosts(): Array<{ post: string; n: number; at: string }> {
    return (this.db.prepare('select post, n, at from witness_pending order by n').all() as Array<{ post: string; n: number; at: string }>).map((r) => ({ post: r.post, n: Number(r.n), at: r.at }));
  }
  getPending(post: string): { n: number; route: string; body: unknown; tries: number } | null {
    const r = this.db.prepare('select n, route, body_enc, tries from witness_pending where post = ?').get(post) as { n: number; route: string; body_enc: Uint8Array; tries: number } | undefined;
    return r ? { n: Number(r.n), route: r.route, body: this.openCol<unknown>(post, 'witness-pending', r.body_enc), tries: Number(r.tries) } : null;
  }
  dropPending(post: string) { this.db.prepare('delete from witness_pending where post = ?').run(post); }
  pendingCount(): number { return Number((this.db.prepare('select count(*) as n from witness_pending').get() as { n: number }).n); }
  witnessMeta(k: string): string | null {
    return (this.db.prepare('select v from witness_meta where k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  }
  setWitnessMeta(k: string, v: string) {
    this.db.prepare('insert into witness_meta (k, v) values (?, ?) on conflict (k) do update set v = excluded.v').run(k, v);
  }

  count(): number {
    return Number((this.db.prepare('select count(*) as n from item').get() as { n: number }).n);
  }

  /** The raw file content check used by tests: is this text anywhere in the clear? */
  rawRows(): Array<Record<string, unknown>> {
    return this.db.prepare('select * from item').all() as Array<Record<string, unknown>>;
  }
}

function statusOf(db: DatabaseSync): ContentHashStatus | null {
  const has = (t: string) => !!db.prepare(`select 1 from sqlite_master where type = 'table' and name = ?`).get(t);
  if (!has('item')) return null;
  const n = (sql: string) => Number((db.prepare(sql).get() as { n: number }).n);
  const meta = (k: string): string | null => (has('store_meta') ? (db.prepare('select v from store_meta where k = ?').get(k) as { v: string } | undefined)?.v ?? null : null);
  // A store no keyed build has opened yet has no scheme column: every row in it is unkeyed.
  const scheme1 = (db.prepare('pragma table_info(item)').all() as Array<{ name: string }>).some((c) => c.name === 'hash_scheme') ? 'i.hash_scheme = 1' : '1 = 1';
  const pending = has('outcome_obs') ? `or exists (select 1 from outcome_obs o where o.item_key = i.key and o.state = 'pending')` : '';
  const owes = `(i.state in ('new', 'extracted', 'posted', 'ruled') ${pending})`;
  const items = n('select count(*) as n from item');
  const unkeyed = n(`select count(*) as n from item i where ${scheme1}`);
  // A superseded watch: no item row holds the hash it was made on. Counted when its item was first read before this
  // store's hashes were keyed (in a store no keyed build has opened: every one). Compared to the whole second, as
  // `keyed_since` is kept: an item first read in the very second the store was first opened by a keyed build is that
  // build's own (a new store's first sweep), and is not counted.
  const since = meta('keyed_since');
  const superseded = `not exists (select 1 from item i where i.key = w.item_key and i.content_hash = w.content_hash)
    and ${since === null ? '1 = 1' : `substr(w.first_seen, 1, 19) < '${/^[0-9T:-]{19}/.test(since) ? since.slice(0, 19) : '9999'}'`}`;
  const waiting = `exists (select 1 from outcome_obs o where o.ruling_id = w.ruling_id and o.state = 'pending')`;
  const watchTables = has('outcome_watch') && has('outcome_obs');
  return {
    items, keyed: items - unkeyed, unkeyed,
    supersededOwed: watchTables ? n(`select count(*) as n from outcome_obs o join outcome_watch w on w.ruling_id = o.ruling_id where o.state = 'pending' and ${superseded}`) : 0,
    supersededWatched: watchTables ? n(`select count(*) as n from outcome_watch w where w.state = 'watching' and not ${waiting} and ${superseded}`) : 0,
    owed: n(`select count(*) as n from item i where ${scheme1} and ${owes}`),
    watched: has('outcome_watch') ? n(`select count(*) as n from item i where ${scheme1} and not ${owes}
      and exists (select 1 from outcome_watch w where w.item_key = i.key and w.content_hash = i.content_hash and w.state = 'watching')`) : 0,
    keyedSince: meta('keyed_since'), scrubOwed: meta('scrub_owed') === '1',
  };
}

/**
 * `bantuo-edge content-hash status`: the counts, read from the store file as it stands. The
 * file is opened READ-ONLY and no key is used (the counts are of clear columns): the store is
 * not created, migrated or written, and the keychain is not asked. (SQLite itself may make
 * the store's `-shm` and `-wal` side files to read a store in write-ahead mode: they hold
 * nothing new. The other way, an "immutable" open, makes no file but may read a store a
 * sweep is writing at that moment wrongly, so it is not used.) Null: there is no store yet.
 */
export function contentHashStatus(file: string): ContentHashStatus | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try { return statusOf(db); } finally { db.close(); }
}

/**
 * Where a read can join what is held: every index in `read` at which the newest held message
 * stands with the held tail matching backwards from there, as far as both go (so one equal
 * message elsewhere in the read is no join). In ascending order: the earliest first. One
 * candidate is the join. More than one means the join cannot be told (review of #11362, L1:
 * with `[ok]` held and `[ok, X, ok, Y]` read, taking the later `ok` dropped X), and the caller
 * treats it as a gap rather than pick one.
 */
export function joinCandidates(held: readonly string[], read: readonly string[]): number[] {
  const last = held.length - 1;
  const out: number[] = [];
  if (last < 0) return out;
  for (let j = 0; j < read.length; j++) {
    if (read[j] !== held[last]) continue;
    let k = 0;
    while (j - k >= 0 && last - k >= 0 && read[j - k] === held[last - k]) k++;
    if (j - k < 0 || last - k < 0) out.push(j);
  }
  return out;
}
