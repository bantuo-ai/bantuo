import {
  CAPS, draftClassRefusal, idem, kindOutcomeSpec, NOT_OBSERVED_DAYS, Outcome, OUTCOME_GONE, OUTCOME_NO_REPLY, OUTCOME_REPLIED, OutcomesPost, replyDistance, toWholeSecond,
  type DraftClass, type PackOutcome,
} from '@bantuo/core';
import { linkedin, type ChannelPack, type InvitationListRead, type OutcomeRow, type PageSpec, type ParseResult, type RawItem, type RefMaker, type ThreadMessage, type ThreadRead, type ThreadRefusalCode } from '@bantuo/packs';
import type { PlaneClient } from './api.ts';
import type { EdgeConfig } from './config.ts';
import { screenMessageHits } from './screen.ts';
import { dayKey, itemKey, THREAD_BACKOFF_MS, THREAD_MAX_ATTEMPTS, WITNESS_LOST_SWEEP, type DraftSnapshot, type OutcomeObs, type OutcomeWatch, type Store, type StoredItem, type StoredThread, type StoredThreadMessage, type UpsertStatus } from './store.ts';

/**
 * The outcome step (T4 P5, piece E; spec `2026-12-03-t4-p5-outcomes-spec.md`, sections 1, 2, 3.1,
 * 4.5 and 11; changed 12/3 after the security review of #11462). Only with `outcomes.enabled`.
 * Plain code from end to end: NO model step is in the path of an outcome (I4). The pages are
 * read by the same reader process as every other page; what a page says is worked out by the
 * pack's parsers and by the functions here.
 *
 * Two parts per sweep, both for rulings the plane acknowledged in an EARLIER sweep:
 *
 *   plan      (`outcomePlan`) right after the list pages are stored, before any thread is opened.
 *             No page is read. It fixes the list of watches for the whole sweep, records what the
 *             messaging list shows, and says which conversations are due an outcome read, so that
 *             one thread slot can be kept for them (`replyOwedCap`, M5).
 *   step      (`outcomeStep`, then `postOutcomes`) AFTER this sweep's items are extracted, ruled
 *             and drafted, and just BEFORE its rulings are posted (M3): its page reads cannot take
 *             the model budget or the agent steps from new items. The watch list was fixed by the
 *             plan, and a watch is made only when a rulings post is answered, which comes after:
 *             no outcome for a ruling posted in the same sweep, by construction (I4), and again
 *             by `eligibleWatches` and at the door of the post.
 *
 *   watch     every acknowledged ruling whose item was read under the manifest this sweep runs
 *             with, and whose kind declares outcomes there (`kindOutcomeSpec`: none before
 *             manifest 0.4.0). Shown and silent rulings are the same here: nothing of a verdict
 *             is read. Not a `dm` whose row did not show the other person last (L1). A ruling
 *             acknowledged when the person had already answered is `late` (M2): no snapshot, no
 *             binding, `replied` by `list` at most.
 *   dm        from the messaging list's outcome rows. A `replied` row is recorded with basis
 *             `list` (an inference from the preview's first words: it never confirms); to confirm,
 *             the pack's outcome read (`threadSearchPage(..., 'self', binding)`) is queued.
 *             A `no-reply` only after the due date, for a row seen on THIS read with the other
 *             person last and the item's content hash unchanged: recorded with basis `list`, which
 *             never confirms either (M1: the row's change key is the name and the preview, so a
 *             sender who repeats their last message after the person answered makes the same
 *             row). To confirm it, the conversation is read (the P2 read of the row, bound to the
 *             stored conversation): `no-reply` with basis `thread` only when its newest message
 *             is the very message the ruling answered, by the full keyed hash (speaker, day, time,
 *             text) kept at ruling time. If that read shows the person's reply after that
 *             message, the outcome is `replied` by `thread` instead. After a reply seen in the
 *             list, a `no-reply` exists only by that read (L2).
 *   threads   outcome reads share `reads.maxThreads` with reply-owed reads, which go first; one
 *             slot is kept for outcome reads when any is due and the cap is 2 or more (M5); at
 *             most `outcomes.maxThreadReads` while a reply-owed thread is due (F2). Same pacing,
 *             wall check, budget, failure cap and 24-hour back-off as a P2 read. The instruction
 *             screen runs on EVERY message of the read: a hit holds the item as a P2 hit does (the
 *             hold is posted in this sweep, before any ruling) and no outcome is recorded. The
 *             anchor is checked twice: by the pack (the text) and here (the full hash, M4). A
 *             reply counts for a ruling only when it comes after the anchor AND its shown day and
 *             time are not earlier than the ruling's acknowledgement minus two minutes (M2; a day
 *             until the second look of 12/4, E2); otherwise `replied` by `list`, no class.
 *             Every day label of one read is turned into a date with ONE time, taken before that
 *             read's reader started; a read that ran across local midnight is refused
 *             (`thread_day_changed`, E1): no outcome, and the read stays due.
 *   invite    `invitesLeftManager` on this sweep's invitation list; when one left on a COMPLETE
 *             read and `reads.connections` is on, the connections page is read once and
 *             `inviteOutcomes` decides. A reader killed on that page for a call made after it
 *             loaded costs that read only (M3). Every attempt that gave no page is counted: two,
 *             and the page is tried once per 24 hours.
 *   follower  `connected` from a connections read made for an invite. No page for followers alone.
 *   post      `POST /v1/outcomes`, each outcome built from an allowlist and checked against
 *             core's schema first. One bad outcome does not block the rest (L4). An outcome the
 *             plane refuses alone is counted against only in a sweep where the plane took
 *             another one; when it took none, all are kept (`OUTCOMES_ALL_REFUSED`, E3).
 *
 * What leaves the machine: the outcome's name, its basis, a whole-second time, and for a reply
 * to a ruling that had a draft, the class and the distance. The sent text is read in memory
 * only: it is never stored by this step, never logged, never posted, never in the run record.
 * (With `sweep --capture` every page the sweep reads is written to the local captures folder
 * for 48 hours, the outcome pane and the connections page among them: see the README.)
 *
 * LinkedIn only: the reads and rules it uses are the LinkedIn pack's.
 */

type Hashable = Pick<ThreadMessage, 'speaker' | 'time' | 'text' | 'day'>;

/** A ruling id as the plane gives it. */
const RULING_ID = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;
/** The most a place's clock runs ahead of UTC, in hours: the latest calendar day an instant can fall on anywhere. */
const ZONE_AHEAD_HOURS = 14;

/**
 * The plane's refusals that are not final (review of 12/3, L5). Each is handled its own way in `postOutcomes`:
 *   `OUTCOME_BEFORE_DUE`     the `no-reply` is forgotten and observed again, not before another day;
 *   `OUTCOME_IN_FUTURE`      this machine's clock is ahead: the SAME outcome is posted again by later sweeps;
 *   `OUTCOME_BEFORE_RULING`  this machine's clock is behind: the outcome is kept (no page is read again) and posted
 *                            again with the later sweep's time. Never reopens a watch.
 * The last two at most `EARLY_RETRIES` times, then the refusal is final.
 */
export const TOO_EARLY_CODES: ReadonlySet<string> = new Set(['OUTCOME_BEFORE_DUE', 'OUTCOME_BEFORE_RULING', 'OUTCOME_IN_FUTURE']);
/** How often an outcome is posted again after `OUTCOME_IN_FUTURE` or `OUTCOME_BEFORE_RULING` (L5). */
export const EARLY_RETRIES = 3;
/** After this many sweeps in which an outcome's post failed for it alone, it is marked failed and no longer sent (L4). */
export const POST_MAX_TRIES = 3;
/** The most outcomes held for posting; past it the oldest are marked failed (`EDGE_PENDING_OVER_CAP`) and counted (L4). */
export const PENDING_MAX = 1000;
/**
 * A reply's shown day and time may be this much earlier than the ruling's acknowledgement and still count for it (M2).
 * Two minutes (second look of 12/4, E2; it was a day): the page shows a whole minute, and the acknowledgement's time
 * is this machine's clock when the plane answered. With a day, a reply sent up to 24 hours BEFORE the plane took the
 * ruling was classed against a draft the person had never seen.
 */
export const REPLY_ALLOWANCE_MS = 2 * 60_000;
/** The run's fault code when the plane refused EVERY outcome a sweep posted, each alone, and answered for none (E3): none is counted against, all are kept. */
export const OUTCOMES_ALL_REFUSED = 'OUTCOMES_ALL_REFUSED';
/**
 * After this many sweeps in which an outcome was kept that way (`kept`), it is PARKED (reviews of #11524): posted at
 * most once in `PARKED_RETRY_MS`, or sooner in a sweep where the plane takes another outcome (then in that same sweep,
 * once); never given up for it. A plane that refuses every body for ten sweeps (a build
 * that does not match) must not cost every held outcome; one outcome it will never take must not be posted by every
 * sweep. A parked outcome goes when its ruling is older than the watch's own 30 days (`EDGE_PARKED_EXPIRED`).
 */
export const KEPT_MAX = 10;
/** A parked outcome is posted at most once in this long. */
export const PARKED_RETRY_MS = DAY_MS;
/**
 * The run's code when an answer to the outcomes post could not be read as one (third round, B): no JSON of the
 * expected shape, or none of the posted outcomes in it (a proxy or a captive portal answering 200). It is NOT a
 * refusal by the plane: nothing is counted against any outcome, in any way, and no plane fault is reported.
 */
export const OUTCOMES_ANSWER_UNREADABLE = 'OUTCOMES_ANSWER_UNREADABLE';
/** An outcome read may end as `thread_anchor_drift` this many times per ruling; then no further read is made for it (review of #11524, 4). */
export const DRIFT_READS_MAX = 3;
/** After this many connections reads that gave no page, the read is tried once per `CONNECTIONS_RETRY_MS` (M3). */
export const CONNECTIONS_MAX_FAILS = 2;
/** Statuses of the outcomes post that mean the plane has no such endpoint yet: nothing is lost, nothing is retried this sweep. */
export const OUTCOMES_NOT_AVAILABLE: readonly number[] = [501, 404];
/** After a `OUTCOME_BEFORE_DUE` the edge does not offer a `no-reply` for that ruling again for this long. */
export const NO_REPLY_RETRY_MS = DAY_MS;
/** The connections page is read for an invite at most once in this long. */
export const CONNECTIONS_RETRY_MS = DAY_MS;

/** The page fields that ride with an item for the pattern key (spec 7.1): key AND value from a fixed list. */
export const PATTERN_FIELD_VALUES: Readonly<Record<string, readonly string[]>> = { mutuals: ['yes', 'no'] };

/**
 * A pack item's pattern fields, cut to the allowlist of key and value (`mutuals`: `yes` or
 * `no`). Anything else (another key, another value, a value that is not a string) is dropped.
 *
 * SENT since piece F (12/3), by `sweep.ts`, with `outcomes.enabled`: as the digest's own
 * `patternFields` (core's `ItemDigest.patternFields`), never among `fields`, never to the
 * ruler, never for a held item, and not stored between sweeps. The plane shows every digest
 * FIELD on the card as an evidence line; `mutuals` is a weak signal a sender can arrange
 * (review of #11455, F9) and must not read as evidence about the person, which is why it has
 * a place of its own and is in no card view. This function is the allowlist it is sent by.
 */
export function patternFieldsAllowed(raw: Pick<RawItem, 'patternFields'>): Record<string, string> {
  const out: Record<string, string> = {};
  const src: unknown = raw.patternFields;
  if (typeof src !== 'object' || src === null) return out;
  for (const [k, allowed] of Object.entries(PATTERN_FIELD_VALUES)) {
    const v = Object.hasOwn(src, k) ? (src as Record<string, unknown>)[k] : undefined;
    if (typeof v === 'string' && allowed.includes(v)) out[k] = v;
  }
  return out;
}

/**
 * One outcome for the wire, built from an ALLOWLIST of fields and checked against core's
 * schema (and its class rules) before anything is sent. The source is never spread: a field it
 * carries beyond these seven (a pack row's `itemRef` or `dateText`, a name, a text, a length)
 * cannot reach the body. `observedAt` goes through `toWholeSecond`. Null when the result is
 * not a valid `Outcome`: it is then not sent.
 */
export function buildOutcome(src: Readonly<Record<string, unknown>>): Outcome | null {
  let observedAt: string | undefined;
  try { observedAt = typeof src['observedAt'] === 'string' ? toWholeSecond(src['observedAt']) : undefined; } catch { observedAt = undefined; }
  const out = {
    itemId: src['itemId'], rulingId: src['rulingId'], outcome: src['outcome'], basis: src['basis'], observedAt,
    ...(src['draftClass'] !== undefined && src['draftClass'] !== null ? { draftClass: src['draftClass'] } : {}),
    ...(src['distancePct'] !== undefined && src['distancePct'] !== null ? { distancePct: src['distancePct'] } : {}),
  };
  const p = Outcome.safeParse(out);
  if (!p.success || draftClassRefusal(p.data) !== null) return null;
  return p.data;
}

/** Whether a kind's outcome set (from the item's manifest) declares this outcome on this basis. */
export function outcomeDeclared(set: readonly PackOutcome[], outcome: string, basis: string): boolean {
  return set.some((o) => o.outcome === outcome && (o.bases as readonly string[]).includes(basis));
}

/**
 * The watches a sweep may observe (I4, the edge's order guard; spec 4.5): still watching, read
 * under the manifest this sweep runs with, never keyed from the page's text, and acknowledged
 * by the plane in an EARLIER sweep. A ruling this sweep posted is never among them, wherever in
 * the sweep the step runs.
 */
export function eligibleWatches(watches: readonly OutcomeWatch[], sweepId: string, manifestHash: string): OutcomeWatch[] {
  return watches.filter((w) => w.state === 'watching' && w.sweepId !== sweepId && w.manifestHash === manifestHash && !w.textKeyed);
}

/**
 * Whether a `no-reply` may be observed for a ruling now (spec 1.1; F13): the ruling has a due
 * date and it has passed; the row was seen on THIS read with the other person last; the item
 * was read unchanged in this sweep and still has the content hash the ruling was made on; and
 * the ruling is not voided. What it is recorded as (basis `list`, unconfirmed, or basis
 * `thread` after the confirming read) is the step's to decide. A reply seen in the list before
 * no longer rules it out for good (L2): it then exists only by the thread read.
 */
export function noReplyAllowed(p: {
  readonly now: Date; readonly dueAt: string | null; readonly rowSeen: boolean; readonly status: UpsertStatus | undefined;
  readonly itemHash: string | undefined; readonly rulingHash: string; readonly voided: boolean;
}): boolean {
  if (p.dueAt === null || !Number.isFinite(Date.parse(p.dueAt)) || p.now.getTime() < Date.parse(p.dueAt)) return false;
  if (!p.rowSeen || p.status !== 'unchanged') return false;
  if (p.itemHash === undefined || p.itemHash !== p.rulingHash) return false;
  return !p.voided;
}

/**
 * Whether a connection's date makes it this invite's acceptance (roadmap, "what piece E must
 * do"): the connected day lies between the day the invite was first seen minus one and the day
 * it was found gone plus one. Someone who ignored an invite and connected another way months
 * later is connected, but did not accept it. The page's dates are in the viewer's zone, which
 * is not known here, so the window is taken at its widest. `unknown`: the row has no date in
 * the page's form, or a time does not parse.
 */
/**
 * N1 (the ledger-side review of B6; the founder, 12/11): the latest day a connection may be dated to be this invite's
 * acceptance AFTER the invite was recorded `gone`. An invite moved out of the invitation manager's counted view (by the
 * site, or by a sender with spare accounts who wants a ruling left unscored) reads as left, and then as `gone` when the
 * connections page does not hold the party. If the person accepts it later, that is an acceptance: it may be recorded,
 * and replaces `gone` as what scores, up to the end of the ruling's watch (`NOT_OBSERVED_DAYS` from its acknowledgement).
 * The cost, accepted: someone who ignored an invite and connected another way inside those days reads as accepted.
 */
export function acceptedAfterGoneUntil(postedAt: string): string {
  return new Date(Date.parse(postedAt) + NOT_OBSERVED_DAYS * DAY_MS).toISOString();
}

export function acceptedWindow(dateText: string | undefined, firstSeen: string, leftAt: string): 'in' | 'outside' | 'unknown' {
  const day = dateText === undefined ? null : linkedin.dayCount(linkedin.connectedDay(dateText));
  const lo = linkedin.earliestDayOf(firstSeen);
  const left = Date.parse(leftAt);
  if (day === null || lo === null || !Number.isFinite(left)) return 'unknown';
  const hi = Math.floor((left + ZONE_AHEAD_HOURS * 3_600_000) / DAY_MS);
  return day >= lo - 1 && day <= hi + 1 ? 'in' : 'outside';
}

/**
 * How many outcome thread reads this sweep may make (F2). They share the thread cap with
 * reply-owed reads, which were made first (`used`); while any reply-owed thread was due this
 * sweep at most `max` go to outcome reads; with none due they may use what is left of the cap.
 */
export function outcomeReadQuota(p: { readonly due: number; readonly cap: number; readonly used: number; readonly replyOwedDue: number; readonly max: number }): number {
  return Math.max(0, Math.min(p.due, p.cap - p.used, p.replyOwedDue > 0 ? p.max : p.cap));
}

/**
 * How many thread slots reply-owed reads may use this sweep (review of 12/3, M5): the whole cap, less ONE when any
 * outcome read is due and the cap is 2 or more. Without it a person with `cap` or more new conversations every sweep
 * never got a reply confirmed. With a cap of 1 nothing is kept back: reply-owed reads go first, as before.
 */
export function replyOwedCap(cap: number, outcomeReadsDue: number): number {
  return outcomeReadsDue > 0 && cap >= 2 ? cap - 1 : cap;
}

/** Whether the connections page may be read for this invite now (M3): never tried; or the last try is a day old; or one read gave no page (the second is tried by the next sweep). */
export function connectionsDue(w: Pick<OutcomeWatch, 'triedAt' | 'connFails'>, now: Date): boolean {
  if (w.triedAt === null || now.getTime() - Date.parse(w.triedAt) >= CONNECTIONS_RETRY_MS) return true;
  return w.connFails > 0 && w.connFails < CONNECTIONS_MAX_FAILS;
}

const SHOWN_TIME = /^(\d{1,2}):(\d{2})(?:\s?([AP]M))?$/i;

/**
 * When a message was sent, as the pane shows it: its day header and its time, on this machine's calendar at the
 * time of the read (`dayKey`; `readAt` is the ONE time taken before that read's reader started, E1: never the time
 * at which the page happens to be parsed). Milliseconds, or null when it cannot be told: a day label that is not a date, a
 * time in another form. For a STORED message `stored` is its join hash and `hashAt` the store's hash: when the
 * message's label does not make that hash at `readAt`, the label was read on another day and no longer says the
 * day it said (a stored `TODAY`): null.
 */
export function shownAt(
  m: Hashable, readAt: Date,
  stored?: { readonly hash: string; readonly hashAt: (m: Hashable, at: Date) => string },
): number | null {
  if (stored && stored.hashAt(m, readAt) !== stored.hash) return null;
  const day = /^d:(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey(m.day, readAt));
  const t = SHOWN_TIME.exec(m.time.trim());
  if (!day || !t) return null;
  let h = Number(t[1]);
  const min = Number(t[2]);
  const half = t[3]?.toUpperCase();
  if (half !== undefined) { if (h < 1 || h > 12) return null; h = (h % 12) + (half === 'PM' ? 12 : 0); }
  if (h > 23 || min > 59) return null;
  const at = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), h, min).getTime();
  return Number.isFinite(at) ? at : null;
}

/**
 * Whether a reply may count for a ruling by its time (review of 12/3, M2): its first message's shown day and time
 * are known and not earlier than the ruling's acknowledgement less `REPLY_ALLOWANCE_MS`. A ruling the plane took
 * AFTER the person had answered (a failed post, a held-back post, a crash before the store write) must not get
 * that earlier reply as its outcome, with a class against a draft the person never saw.
 */
export function replyNotBefore(shown: number | null, postedAt: string): boolean {
  const posted = Date.parse(postedAt);
  return shown !== null && Number.isFinite(posted) && shown >= posted - REPLY_ALLOWANCE_MS;
}

/** The order of outcome reads (F2): rulings that had a draft first, then the oldest. */
export function orderOutcomeReads<T extends { readonly hasDraft: boolean; readonly postedAt: string }>(cands: readonly T[]): T[] {
  return [...cands].sort((a, b) => Number(b.hasDraft) - Number(a.hasDraft) || a.postedAt.localeCompare(b.postedAt));
}

/** Whether a failing outcome read is backed off (the P2 rule): two or more failed reads, the last less than 24 hours ago. */
export function outcomeReadBackedOff(w: Pick<OutcomeWatch, 'readAttempts' | 'readFailedAt'>, now: Date): boolean {
  return w.readAttempts >= THREAD_MAX_ATTEMPTS && w.readFailedAt !== null && now.getTime() - Date.parse(w.readFailedAt) < THREAD_BACKOFF_MS;
}

/**
 * The class and distance of a sent reply against the draft as posted (spec 2.2). The sent text
 * is the reply's messages joined with a newline. Returns the class and the integer and nothing
 * else; the text is not kept.
 */
export function replyClassOf(draft: string, sent: ReadonlyArray<Pick<ThreadMessage, 'text'>>): { draftClass: DraftClass; distancePct: number } | null {
  return replyDistance(draft, sent.map((m) => m.text).join('\n'));
}

/**
 * Why an outcome read gave nothing: the pack's codes, and the edge's own (`thread_other_conversation`: not the stored
 * conversation; `thread_anchor_moved`: the edge's anchor check, the text again or the full hash; `thread_day_changed`,
 * E1: the local calendar day changed between the start of the read and its parse, so a `TODAY` in it names no one
 * day; `thread_anchor_drift`, E7: the newest message has the anchor's text but not its day and time, and the anchor
 * as stored is nowhere in the read: the page may show that message's day or time in another form).
 */
export type OutcomeReadRefusal = ThreadRefusalCode | 'thread_other_conversation' | 'thread_anchor_moved' | 'thread_day_changed' | 'thread_anchor_drift';

/**
 * Whether a read that does NOT end on the ruling's anchor may only show that anchor differently (second look of
 * 12/4, E7): the anchor's full hash (speaker, day, time, text) stands nowhere in the read, AND the read's newest
 * message is the other person's and has the anchor's text. Then it cannot be told whether nobody answered (the same
 * message, its day or time shown in another form) or the sender wrote the same words again: the read is not used,
 * and it is NOT the end of reading for that ruling (it is tried again, backed off like a failed read).
 * False (the conversation did move on, and no later read can say "no reply"): the anchor stands in the read and is
 * not its newest message, or the newest message is the person's own or has another text.
 */
export function anchorDrifted(p: {
  readonly messages: ReadonlyArray<Pick<ThreadMessage, 'speaker' | 'text'>>; readonly hashes: readonly string[];
  readonly snap: Pick<DraftSnapshot, 'anchor' | 'anchorMessage'>; readonly ref: RefMaker;
}): boolean {
  const newest = p.messages[p.messages.length - 1];
  if (!newest || p.snap.anchor === null || p.snap.anchorMessage === null) return false;
  if (p.hashes.includes(p.snap.anchorMessage)) return false;
  return newest.speaker === 'other' && linkedin.threadAnchorHash(p.ref, newest.text) === p.snap.anchor;
}

/**
 * The edge's own checks on an outcome thread read, after the pack's (roadmap, "what piece E
 * must do"). Each is one of P2's guards, kept for this read:
 *   - the pane is the row's (`thread_mismatch`, or the pack's refusal);
 *   - BOUND: the thread id and the participant's profile are the ones the snapshot holds AND
 *     the ones the thread store holds for the item (`thread_other_conversation`). Never a first
 *     bind: with no stored conversation there is no read;
 *   - ANCHOR, the edge's own (`thread_anchor_moved`; the pack checked the text before, with
 *     `thread_anchor_mismatch`): the other person's last message in the read is the message the
 *     ruling answered, by the keyed hash of its text AND (review of 12/3, M4) by the full keyed
 *     hash the thread store made of it at ruling time: speaker, day, time and text
 *     (`anchorMessage`). A sender who writes the same words again makes a message with the same
 *     text and another time: the reply after it answers that later message, not the ruling's.
 *     One case is refused WITHOUT ending reading for the ruling (`thread_anchor_drift`, as on
 *     the `no-reply` read, E7): the message as stored is nowhere in the read and the other
 *     person's last message has its text (its day may only be shown in another form). Never a
 *     reply credited on it;
 *   - the reply is the run of the person's own messages that ends the read, right after that
 *     anchor, and the pack made its `replied` row for this item (`thread_row_mismatch`).
 * `newestOther` (E8) rides with a `thread_row_mismatch` when the pane was read and its newest
 * message is the OTHER person's (the pack says so from the message's profile link; here: nothing
 * follows the anchor). The row's `You: ` opening was then their text: no reply is there to
 * confirm, and the step makes no further outcome read for the ruling.
 */
export function checkOutcomeRead(p: {
  readonly page: PageSpec; readonly parsed: Pick<ParseResult, 'thread' | 'threadRefused' | 'outcomeRows'>; readonly snap: Pick<DraftSnapshot, 'threadId' | 'profile' | 'anchor' | 'anchorMessage'>;
  readonly stored: Pick<StoredThread, 'threadId' | 'participantHref'> | null; readonly ref: RefMaker; readonly hash: (m: Hashable) => string;
}): { ok: true; thread: ThreadRead; sent: readonly ThreadMessage[] } | { ok: false; code: OutcomeReadRefusal; notMessaging?: boolean; newestOther?: boolean } {
  const target = p.page.thread!;
  const th = p.parsed.thread;
  if (!th || th.itemRef !== target.itemRef || th.participant !== target.sender) {
    const code: OutcomeReadRefusal = th ? 'thread_mismatch' : p.parsed.threadRefused?.code ?? 'thread_unreadable';
    return {
      ok: false, code, ...(!th && code === 'thread_unreadable' && p.parsed.threadRefused?.notMessaging === true ? { notMessaging: true } : {}),
      ...(!th && code === 'thread_row_mismatch' && p.parsed.threadRefused?.newestOther === true ? { newestOther: true } : {}),
    };
  }
  if (!p.stored || p.snap.threadId === null || p.snap.profile === null || th.threadId !== p.snap.threadId || th.participantHref !== p.snap.profile
    || p.stored.threadId !== th.threadId || p.stored.participantHref !== th.participantHref) return { ok: false, code: 'thread_other_conversation' };
  let lastOther = -1;
  th.messages.forEach((m, i) => { if (m.speaker === 'other') lastOther = i; });
  if (lastOther < 0 || p.snap.anchor === null || linkedin.threadAnchorHash(p.ref, th.messages[lastOther]!.text) !== p.snap.anchor) return { ok: false, code: 'thread_anchor_moved' };
  // M4: the text alone is not the message. Speaker, day, time and text, as the thread store keyed it at ruling time.
  if (p.snap.anchorMessage === null) return { ok: false, code: 'thread_anchor_moved' };
  if (p.hash(th.messages[lastOther]!) !== p.snap.anchorMessage) {
    // The rule of the `no-reply` read (E7), here too (follow-up to the reviews of #11524): the message as stored
    // stands NOWHERE in the read, and the other person's last message has its exact text. The page may only be showing
    // that message under another day (or time) form; or the sender wrote the same words again and the first went out
    // of the read. Which, cannot be told: the read is refused (`thread_anchor_drift`), no reply is credited on it,
    // and it is NOT the end of reading for the ruling (the caller allows `DRIFT_READS_MAX` such reads).
    // When the message as stored DOES stand in the read, the one with its text after it is a later message: moved.
    return { ok: false, code: th.messages.some((m) => p.hash(m) === p.snap.anchorMessage) ? 'thread_anchor_moved' : 'thread_anchor_drift' };
  }
  const tail = th.messages.slice(lastOther + 1);
  const sent = th.sentReply ?? [];
  // E8: nothing after the anchor: the read ends on the other person's message.
  if (!tail.length) return { ok: false, code: 'thread_row_mismatch', newestOther: true };
  if (tail.some((m) => m.speaker !== 'self') || sent.length !== tail.length || sent.some((m, i) => m.text !== tail[i]!.text)) return { ok: false, code: 'thread_row_mismatch' };
  if (!(p.parsed.outcomeRows ?? []).some((r) => r.kind === 'dm' && r.outcome === OUTCOME_REPLIED && r.basis === 'thread' && r.itemRef === target.itemRef)) return { ok: false, code: 'thread_row_mismatch' };
  return { ok: true, thread: th, sent };
}

/**
 * The edge's checks on the read that can confirm a `no-reply` (review of 12/3, M1): the P2 read
 * of the row (the pack checked the pane against the row: its sender, its preview, the other
 * person last), tied here to the conversation the ruling was made on:
 *   - the pane is the row's (`thread_mismatch`, or the pack's refusal);
 *   - BOUND, as for the other outcome read: thread id and profile are the snapshot's and the
 *     thread store's (`thread_other_conversation`); never a first bind.
 * On a good read `silent` says whether nobody answered: the read's NEWEST message has the full
 * keyed hash (speaker, day, time, text) the snapshot holds as the ruling's anchor, and no other
 * message of the read has it. The speaker is part of that hash, and an anchor is only ever the
 * other person's, so the newest message is theirs. Not silent: the caller looks for the
 * person's reply in the read's messages (`threadReplies`).
 */
export function checkNoReplyRead(p: {
  readonly page: PageSpec; readonly parsed: Pick<ParseResult, 'thread' | 'threadRefused'>; readonly snap: Pick<DraftSnapshot, 'threadId' | 'profile' | 'anchorMessage'>;
  readonly stored: Pick<StoredThread, 'threadId' | 'participantHref'> | null; readonly hash: (m: Hashable) => string;
}): { ok: true; thread: ThreadRead; hashes: string[]; silent: boolean } | { ok: false; code: OutcomeReadRefusal; notMessaging?: boolean; newestOther?: boolean } {
  const target = p.page.thread!;
  const th = p.parsed.thread;
  if (!th || th.itemRef !== target.itemRef || th.participant !== target.sender) {
    const code: OutcomeReadRefusal = th ? 'thread_mismatch' : p.parsed.threadRefused?.code ?? 'thread_unreadable';
    return { ok: false, code, ...(!th && code === 'thread_unreadable' && p.parsed.threadRefused?.notMessaging === true ? { notMessaging: true } : {}) };
  }
  if (!p.stored || p.snap.threadId === null || p.snap.profile === null || th.threadId !== p.snap.threadId || th.participantHref !== p.snap.profile
    || p.stored.threadId !== th.threadId || p.stored.participantHref !== th.participantHref) return { ok: false, code: 'thread_other_conversation' };
  const hashes = th.messages.map((m) => p.hash(m));
  const anchor = p.snap.anchorMessage;
  const silent = anchor !== null && hashes.length > 0 && hashes[hashes.length - 1] === anchor && hashes.filter((h) => h === anchor).length === 1;
  return { ok: true, thread: th, hashes, silent };
}

/**
 * The replies a STORED thread holds for an item's rulings (spec 1.1: "the reply to a ruling is
 * the run of `self` messages that follows the ruling's anchor"), for the path that costs no
 * page load: the other person wrote again, the ordinary read of P2 brought the person's reply
 * with the new message, and the thread store now holds both.
 *
 * One reply goes to exactly ONE ruling: the newest ruling whose anchor is the message right
 * before the run. An earlier ruling with the same anchor (the row changed and was ruled again
 * with no thread read between) gets nothing from it. A ruling whose anchor is not in the thread
 * exactly once, is not the other person's, or is followed by a gap or by nothing of the
 * person's, gets nothing.
 */
export function threadReplies(
  messages: ReadonlyArray<Pick<StoredThreadMessage, 'hash' | 'speaker' | 'text' | 'gapBefore'>>,
  rulings: ReadonlyArray<{ readonly rulingId: string; readonly anchorMessage: string | null; readonly postedAt: string }>,
): Array<{ rulingId: string; sent: Array<{ text: string }> }> {
  const out: Array<{ rulingId: string; sent: Array<{ text: string }> }> = [];
  const taken = new Set<number>();
  for (const r of [...rulings].sort((a, b) => b.postedAt.localeCompare(a.postedAt))) {
    if (r.anchorMessage === null) continue;
    const at = messages.map((m, i) => (m.hash === r.anchorMessage ? i : -1)).filter((i) => i >= 0);
    if (at.length !== 1 || messages[at[0]!]!.speaker !== 'other') continue;
    const start = at[0]! + 1;
    const sent: Array<{ text: string }> = [];
    for (let j = start; j < messages.length && messages[j]!.speaker === 'self' && !messages[j]!.gapBefore; j++) sent.push({ text: messages[j]!.text });
    if (!sent.length || taken.has(start)) continue;
    taken.add(start);
    out.push({ rulingId: r.rulingId, sent });
  }
  return out;
}

/** What the plane said of each outcome of a post, by core's idempotency key; null when the answer is not of the expected shape. */
export function readOutcomesAnswer(body: unknown): Map<string, { status: 'recorded' | 'replayed' | 'rejected'; code?: string }> | null {
  const list = typeof body === 'object' && body !== null ? (body as { outcomes?: unknown }).outcomes : undefined;
  if (!Array.isArray(list)) return null;
  const out = new Map<string, { status: 'recorded' | 'replayed' | 'rejected'; code?: string }>();
  for (const e of list as unknown[]) {
    if (typeof e !== 'object' || e === null) continue;
    const o = e as { rulingId?: unknown; outcome?: unknown; basis?: unknown; status?: unknown; code?: unknown };
    if (typeof o.rulingId !== 'string' || typeof o.outcome !== 'string' || typeof o.basis !== 'string') continue;
    if (o.status !== 'recorded' && o.status !== 'replayed' && o.status !== 'rejected') continue;
    // A code is a code: never text from the answer.
    const code = typeof o.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(o.code) ? o.code : 'REJECTED';
    out.set(idem.outcome(o.rulingId, o.outcome, o.basis), { status: o.status, ...(o.status === 'rejected' ? { code } : {}) });
  }
  return out;
}

/** The outcome step's part of the run record. Counts and codes only: no name, no text, no length. */
export interface OutcomeReport {
  /** Rulings watched as this sweep's outcome step began (acknowledged in an earlier sweep). */
  watching: number;
  /** Rulings this sweep's post added to the watch (observed from the next sweep on). */
  watchesAdded: number;
  /** Of those, rulings acknowledged when the person had already answered (M2): no snapshot; `replied` by `list` at most. */
  watchesLate: number;
  /** Acknowledged rulings not watched, by reason (`textKeyed`, `notOnPage`, `noPartyRef`, `noRulingId`, `otherManifest`, `notOwed`). */
  readonly notWatched: Record<string, number>;
  /** Watches that reached the reconcile window (30 days) with no final outcome: they stay unknown. */
  expired: number;
  /** Outcomes observed this sweep, by `kind:outcome:basis`. */
  readonly observed: Record<string, number>;
  /** Outcomes the plane took this sweep (recorded or replayed), by `kind:outcome:basis`. */
  readonly posted: Record<string, number>;
  /** Draft classes among the outcomes observed this sweep. */
  readonly classes: Record<DraftClass, number>;
  /** Outcomes the plane refused, by its code. Not sent again. */
  readonly rejected: Record<string, number>;
  /** Outcomes the plane did not take yet, by its code (`TOO_EARLY_CODES`): observed again later, or kept and posted again. */
  readonly tooEarly: Record<string, number>;
  /** Outcomes given up (L4): their post failed for them alone in three sweeps, by code. Not sent again. */
  readonly failed: Record<string, number>;
  /** Outcomes dropped because more than `PENDING_MAX` were held for posting (the oldest go). */
  pendingDropped: number;
  /** Outcomes not sent because they did not pass core's schema here. */
  invalid: number;
  /** Outcomes kept for the next sweep because the plane has no outcomes endpoint yet (501 or 404). */
  notAvailable: number;
  /** Outcomes kept for the next sweep because their post failed. */
  postFailed: number;
  /**
   * E3: `OUTCOMES_ALL_REFUSED` when the plane refused every outcome this sweep posted (each alone, by a 4xx or by
   * leaving it out of its answer) and answered for none (no `recorded`, `replayed` or `rejected`), and every post got
   * a readable answer. A fault of the plane or of this build, not of the outcomes: none is counted against, all are
   * kept and posted again (after `KEPT_MAX` such sweeps: parked, once a day). Null otherwise; in particular null when
   * a post got NO answer (the network, a 5xx, the seat: `postFailed`, with its own stop line) or an answer that
   * could not be read (`answerFault`).
   */
  planeFault: string | null;
  /** The outcomes so kept, by the code each was refused with (`HTTP_400`...). */
  readonly keptRefused: Record<string, number>;
  /** `OUTCOMES_ANSWER_UNREADABLE` when an answer to the outcomes post could not be read as one: nothing counted, all kept. Null otherwise. */
  answerFault: string | null;
  /** Outcomes parked: kept in `KEPT_MAX` sweeps or more, so posted at most once a day (or in a sweep where the plane took another outcome). Those not posted this sweep, and those this sweep's refusal parked. */
  parked: number;
  /** What could not be told this sweep, by reason (the pack's codes for an invite, and this step's). */
  readonly undetermined: Record<string, number>;
  /** Pages the step read. */
  readonly reads: { threads: number; connections: number };
  /** Outcome thread reads that gave nothing, by code. */
  readonly threadRefused: Record<string, number>;
  /** Outcome thread reads still due after this sweep (over the cap, or reading stopped). */
  threadReadsWaiting: number;
  /** Outcome thread reads skipped: backed off after two failed reads. */
  threadReadsBackedOff: number;
  /** Outcome thread reads whose messages the instruction screen hit: no outcome. */
  threadScreened: number;
  /** A connections page that was not recognised: a possible wall; outcome reads ended for the sweep. */
  possibleWall: number;
}

export function emptyOutcomeReport(): OutcomeReport {
  return {
    watching: 0, watchesAdded: 0, watchesLate: 0, notWatched: {}, expired: 0, observed: {}, posted: {}, classes: { 'as-written': 0, edited: 0, rewritten: 0 }, rejected: {}, tooEarly: {},
    failed: {}, pendingDropped: 0, invalid: 0, notAvailable: 0, postFailed: 0, planeFault: null, keptRefused: {}, answerFault: null, parked: 0, undetermined: {}, reads: { threads: 0, connections: 0 }, threadRefused: {}, threadReadsWaiting: 0, threadReadsBackedOff: 0,
    threadScreened: 0, possibleWall: 0,
  };
}

const bump = (rec: Record<string, number>, k: string, n = 1) => { rec[k] = (rec[k] ?? 0) + n; };
const countsLine = (c: Record<string, number>) => Object.entries(c).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

/** The outcome step's lines of the CLI summary. Counts and codes only. */
export function outcomeSummary(o: OutcomeReport): string[] {
  return [
    `  outcomes: watching ${o.watching} ruling(s) (${o.watchesAdded} added by this sweep; observed from the next one), observed ${countsLine(o.observed)}; posted ${countsLine(o.posted)}`,
    `  outcome draft classes: as-written ${o.classes['as-written']}, edited ${o.classes.edited}, rewritten ${o.classes.rewritten}`,
    `  outcome reads: threads ${o.reads.threads}, connections ${o.reads.connections}${o.threadReadsWaiting ? `, thread reads waiting ${o.threadReadsWaiting}` : ''}${o.threadReadsBackedOff ? `, backed off ${o.threadReadsBackedOff}` : ''}${o.threadScreened ? `, held by the screen ${o.threadScreened}` : ''}`,
    ...(Object.keys(o.threadRefused).length ? [`  outcome thread reads that gave nothing: ${countsLine(o.threadRefused)}`] : []),
    ...(Object.keys(o.undetermined).length ? [`  outcomes undetermined: ${countsLine(o.undetermined)}`] : []),
    ...(Object.keys(o.notWatched).length ? [`  rulings not watched: ${countsLine(o.notWatched)}`] : []),
    ...(Object.keys(o.rejected).length ? [`  outcomes refused by the plane (not sent again): ${countsLine(o.rejected)}`] : []),
    ...(Object.keys(o.tooEarly).length ? [`  outcomes the plane said were too early (observed again later): ${countsLine(o.tooEarly)}`] : []),
    ...(Object.keys(o.failed).length ? [`  outcomes given up, by code (not sent again; a status code: its post failed for it alone in ${POST_MAX_TRIES} sweeps in which the plane took others; EDGE_PARKED_EXPIRED: parked until its ruling was 30 days old): ${countsLine(o.failed)}`] : []),
    ...(o.pendingDropped ? [`  outcomes dropped, more than ${PENDING_MAX} were waiting to be posted (the oldest): ${o.pendingDropped}`] : []),
    ...(o.watchesLate ? [`  rulings acknowledged after the person had answered (a reply is recorded from the list only, never with a class): ${o.watchesLate}`] : []),
    ...(o.notAvailable ? [`  outcomes kept for the next sweep: ${o.notAvailable} (the plane has no outcomes endpoint yet)`] : []),
    ...(o.postFailed ? [`  outcomes kept for the next sweep: ${o.postFailed} (the post failed)`] : []),
    ...(o.planeFault ? [`  PLANE FAULT (${o.planeFault}): the plane refused every outcome this sweep posted, each alone, and answered for none (${countsLine(o.keptRefused)}); none is counted against and none is given up; kept and posted again (after ${KEPT_MAX} such sweeps an outcome is parked: once a day)`] : []),
    ...(o.answerFault ? [`  ANSWER NOT READABLE (${o.answerFault}): an answer to the outcomes post was not the plane's (not of the expected shape, or none of the posted outcomes in it); nothing is counted against any outcome; all are kept for the next sweep`] : []),
    ...(o.parked ? [`  outcomes parked (refused alone in ${KEPT_MAX} sweeps or more in which the plane answered for none; posted once a day until their ruling is 30 days old): ${o.parked}`] : []),
    ...(o.invalid ? [`  outcomes not sent (not valid by the wire's own schema): ${o.invalid}`] : []),
    ...(o.expired ? [`  rulings with no outcome after ${NOT_OBSERVED_DAYS} days (they stay unknown): ${o.expired}`] : []),
    ...(o.possibleWall ? ['  the connections page was not recognised (a possible wall): no stop file written, no further outcome read this sweep'] : []),
  ];
}

/** What of an item's read the watch needs and the store does not keep: from the pack's raw item and its page's layout. */
export interface ItemMeta { readonly partyRef?: string; readonly textKeyed?: boolean; readonly layout?: string }

/** The part of the sweep's report the step writes to. */
export interface OutcomeReportHost {
  readonly stops: string[];
  screened: number;
  threadScreened: number;
  threadPageFailures: number;
  threadPossibleWall: number;
  readonly outcomes: OutcomeReport;
}

/**
 * A ruling the plane acknowledged (9c): from the next sweep on it is watched for its outcome.
 * Nothing of the plane's verdict is read: a silent ruling and a shown one make the same row.
 * Not watched: a kind with no outcomes in the item's manifest (every kind under 0.3.0); an
 * item read under another manifest than this sweep's; an invite keyed from the page's text
 * (never: its ref can vanish while it is still pending), one that was not on this sweep's
 * page (its layout and party ref are not known), or one with no party ref (no row of the
 * connections page could match it); a `dm` whose row did not show the other person last when
 * it was ruled (`notOwed`, L1: an unread row of the person's own words is an item too, and
 * nothing is owed on it).
 *
 * LATE (review of 12/3, M2): the plane can take a ruling after the person already answered (its
 * post failed and was kept, it was held back for its draft, or the process stopped between the
 * plane's answer and the store). When this sweep's list shows `replied` for the item, or the
 * stored thread's newest message is the person's own, the watch is made `late` with NO
 * snapshot: no draft, no binding. It can give `replied` by `list` and nothing else.
 *
 * Otherwise, for a `dm`, the snapshot takes the binding and the anchor from the thread store,
 * and only when the stored thread is the conversation as the row shows it now (`readFor`), is
 * bound to a profile and carries no screen hit. Its last message is then the other person's
 * (a thread that ends on the person's own is `late`, above): that message is what the ruling
 * answered. Without it there is no binding, so no outcome read and no class; a reply can still
 * be recorded from the list.
 */
export function watchAcknowledged(c: {
  readonly store: Store; readonly pack: ChannelPack; readonly mHash: string; readonly sweepId: string; readonly now: () => Date; readonly ref: RefMaker; readonly report: OutcomeReport;
  /** The items (by key) this sweep's list rows show a `replied` for. */
  readonly repliedRows: ReadonlySet<string>;
}, it: StoredItem, rulingId: unknown, draft: string | undefined, meta: ItemMeta | undefined): void {
  if (c.pack.manifest.channel !== 'linkedin' || it.itemId === null) return;
  // The outcome set is the one of the manifest the item was read under. Another manifest than this sweep's: not known here.
  if (it.manifestHash !== c.mHash) { bump(c.report.notWatched, 'otherManifest'); return; }
  const kind = c.pack.manifest.kinds.find((k) => k.kind === it.kind);
  if (!kind || kindOutcomeSpec(c.pack.manifest, it.kind).length === 0) return;
  if (typeof rulingId !== 'string' || !RULING_ID.test(rulingId)) { bump(c.report.notWatched, 'noRulingId'); return; }
  if (it.kind === 'invite') {
    if (!meta) { bump(c.report.notWatched, 'notOnPage'); return; }
    if (meta.textKeyed === true) { bump(c.report.notWatched, 'textKeyed'); return; }
    if (typeof meta.partyRef !== 'string' || meta.partyRef === '' || typeof meta.layout !== 'string') { bump(c.report.notWatched, 'noPartyRef'); return; }
  }
  // L1: a reply is owed only on a row the other person ended.
  if (it.kind === 'dm' && it.flags.pageFields?.['last-speaker'] !== 'other') { bump(c.report.notWatched, 'notOwed'); return; }
  const at = c.now();
  let snap: Pick<DraftSnapshot, 'draft' | 'threadId' | 'profile' | 'anchor' | 'anchorMessage'> = { draft: null, threadId: null, profile: null, anchor: null, anchorMessage: null };
  let late = false;
  if (it.kind === 'dm') {
    const th = c.store.getThread(it.key);
    const last = th?.messages[th.messages.length - 1];
    late = c.repliedRows.has(it.key) || last?.speaker === 'self';
    if (!late && th && last && th.participantHref !== null && th.readFor === it.contentHash && th.screenHit === null) {
      // A draft is kept only with the binding: without the anchor it could never be compared.
      snap = { draft: draft ?? null, threadId: th.threadId, profile: th.participantHref, anchor: linkedin.threadAnchorHash(c.ref, last.text), anchorMessage: last.hash };
    }
  }
  const added = c.store.addWatch({
    rulingId, itemKey: it.key, itemId: it.itemId, kind: it.kind, manifestHash: it.manifestHash, contentHash: it.contentHash, sweepId: c.sweepId,
    postedAt: at.toISOString(), dueAt: kind.dueDays !== undefined ? new Date(at.getTime() + kind.dueDays * DAY_MS).toISOString() : null, firstSeen: it.firstSeen,
    partyRef: it.kind === 'invite' ? meta!.partyRef! : null, layout: meta?.layout ?? null, textKeyed: false, ...(late ? { late: true } : {}),
  }, snap);
  if (added) { c.report.watchesAdded++; if (late) c.report.watchesLate++; }
}

export type ReadStop = 'pacing' | 'agents' | 'reader' | 'wall';

/** What the sweep gives the outcome step. Every read goes through the sweep's own `readOne`: pacing, the reader's rules, the wall check, the budget. */
export interface OutcomeCtx {
  readonly cfg: EdgeConfig;
  readonly store: Store;
  readonly pack: ChannelPack;
  readonly mHash: string;
  readonly sweepId: string;
  readonly now: () => Date;
  readonly ref: RefMaker;
  readonly plane: PlaneClient;
  readonly report: OutcomeReportHost;
  /** This sweep's list reads: the outcome rows and confirm offers they gave, and the invitation list when its page was read. */
  readonly outcomeRows: readonly OutcomeRow[];
  readonly confirmPages: Readonly<Record<string, PageSpec>>;
  /** The P2 read each messaging row offered (the other person spoke last), by item key: the read that can confirm a `no-reply`. */
  readonly threadPages: ReadonlyMap<string, PageSpec>;
  readonly invitationList: InvitationListRead | undefined;
  /** What the store said of each item read this sweep. */
  readonly statusOf: ReadonlyMap<string, UpsertStatus>;
  /** Items whose thread an ordinary (reply-owed) read stored this sweep, each with that read's one time (E1). Filled after the plan, read by the step. */
  readonly threadsStored: ReadonlyMap<string, Date>;
  /** Reply-owed threads that were due this sweep (F2). Known after the plan. */
  readonly replyOwedDue: () => number;
  /** Thread pages opened so far this sweep, under `reads.maxThreads`. */
  readonly threadsUsed: () => number;
  readonly takeThread: () => void;
  /** Whether a further thread page may be opened (list reading did not stop; no thread stop so far). */
  readonly threadReading: () => boolean;
  /** Whether list reading stopped this sweep (then no further list page is read either). */
  readonly listReadingStopped: boolean;
  readonly mayRead: () => boolean;
  /** `contained`: a reader killed on this page for a call made after it loaded costs this read only (the connections page, M3; a thread page is contained by its kind). */
  /**
   * `readAt` (E1): the one time taken before the read's reader started; every day label of the read is turned into a
   * date with it. `dayChanged`: on a thread read, the local calendar day at the parse is not `readAt`'s: refuse the read.
   */
  readonly readOne: (page: PageSpec, opts?: { readonly contained?: boolean }) => Promise<{ parsed: ParseResult; readAt: Date; dayChanged: boolean } | { stop: ReadStop }>;
  readonly rowHeld: (it: StoredItem) => boolean;
  /** After this many failed thread pages in one sweep no further thread is opened. */
  readonly threadPageFailuresMax: number;
}

/** One outcome thread read that is due: the read that confirms a reply (the pack's `self` read), or the one that confirms a `no-reply` (the row's P2 read, bound). */
export interface OutcomeRead { readonly w: OutcomeWatch; readonly offer: PageSpec; readonly type: 'replied' | 'no-reply'; readonly hasDraft: boolean; readonly postedAt: string }

/** What `outcomePlan` fixed for the sweep: the watches the step may observe, and the outcome thread reads that are due. */
export interface OutcomePlan { readonly live: readonly OutcomeWatch[]; readonly reads: readonly OutcomeRead[] }

type Cls = { draftClass: DraftClass; distancePct: number } | null;

/** The step's shared rules over the watch list of one sweep. */
function rules(c: Pick<OutcomeCtx, 'store' | 'pack' | 'now' | 'report' | 'rowHeld'>, live: readonly OutcomeWatch[]) {
  const { store } = c;
  const o = c.report.outcomes;
  const specOf = (kind: string) => kindOutcomeSpec(c.pack.manifest, kind);
  const has = (w: OutcomeWatch, outcome?: string, basis?: string) => store.obs({ rulingId: w.rulingId }).some((x) => (outcome === undefined || x.outcome === outcome) && (basis === undefined || x.basis === basis));
  /** Record one outcome, once, when the kind's manifest declares it. Only enums, the time, and the class and distance. */
  const record = (w: OutcomeWatch, outcome: string, basis: string, cls?: Cls): boolean => {
    if (!outcomeDeclared(specOf(w.kind), outcome, basis)) return false;
    // M2: a ruling acknowledged after the person had answered gets a reply from the list, and nothing else, ever.
    if (w.late && !(outcome === OUTCOME_REPLIED && basis === 'list')) return false;
    const added = store.addObs({ rulingId: w.rulingId, outcome, basis, itemKey: w.itemKey, observedAt: c.now().toISOString(), ...(cls ? { draftClass: cls.draftClass, distancePct: cls.distancePct } : {}) });
    if (added) {
      bump(o.observed, `${w.kind}:${outcome}:${basis}`);
      if (cls) o.classes[cls.draftClass]++;
    }
    return added;
  };
  /** The item of a watch, when it still is what the ruling was made on and is not held on this machine. */
  const itemOf = (w: OutcomeWatch): StoredItem | null => {
    const it = store.get(w.itemKey);
    return it && it.contentHash === w.contentHash && !c.rowHeld(it) ? it : null;
  };
  /** The newest ruling of an item that the plane has not voided. */
  const current = (key: string, kind: string): OutcomeWatch | undefined =>
    live.filter((w) => w.itemKey === key && w.kind === kind && !w.voided).sort((a, b) => b.postedAt.localeCompare(a.postedAt))[0];
  /**
   * A reply found after a ruling's anchor, for that ruling (M2): on the thread, with its class, only when its first
   * message's shown time is not before the ruling's acknowledgement (less the allowance). Otherwise it is a reply
   * the list could have shown: basis `list`, no class. True when it was recorded on the thread.
   */
  const credit = (w: OutcomeWatch, draft: string | null, sent: ReadonlyArray<Pick<ThreadMessage, 'text'>>, shown: number | null): boolean => {
    if (!replyNotBefore(shown, w.postedAt)) {
      bump(o.undetermined, 'reply-before-ruling');
      record(w, OUTCOME_REPLIED, 'list');
      return false;
    }
    if (record(w, OUTCOME_REPLIED, 'thread', draft !== null ? replyClassOf(draft, sent) : null)) store.patchWatch(w.rulingId, { state: 'final' });
    return true;
  };
  /**
   * The replies a conversation's messages hold for these rulings of its item (`threadReplies`), each credited to its
   * ruling. Only rulings whose snapshot is bound to THIS conversation (thread id and profile; a snapshot has both or
   * neither, and a conversation's thread id is never null, so an unbound snapshot matches none). `shownOf` gives a
   * message's time. Returns the ruling ids that got a reply (on either basis).
   */
  const creditReplies = (
    mine: readonly OutcomeWatch[], conv: { readonly threadId: string; readonly profile: string | null },
    messages: ReadonlyArray<Pick<StoredThreadMessage, 'hash' | 'speaker' | 'text' | 'gapBefore' | 'time' | 'day'>>, shownOf: (m: Pick<StoredThreadMessage, 'hash' | 'speaker' | 'text' | 'time' | 'day'>) => number | null,
  ): Set<string> => {
    const snaps = new Map(mine.map((w) => [w.rulingId, store.snapshot(w.rulingId)] as const));
    const bound = mine.filter((w) => { const s = snaps.get(w.rulingId); return !!s && s.threadId === conv.threadId && s.profile === conv.profile; });
    const got = new Set<string>();
    for (const r of threadReplies(messages, bound.map((w) => ({ rulingId: w.rulingId, anchorMessage: snaps.get(w.rulingId)!.anchorMessage, postedAt: w.postedAt })))) {
      const w = bound.find((x) => x.rulingId === r.rulingId)!;
      const snap = snaps.get(w.rulingId)!;
      const first = messages[messages.findIndex((m) => m.hash === snap.anchorMessage) + 1]!;
      credit(w, snap.draft, r.sent, shownOf(first));
      got.add(w.rulingId);
    }
    return got;
  };
  return { has, record, itemOf, current, credit, creditReplies };
}

/**
 * The first part of the outcome step: no page is read. Run right after this sweep's list pages
 * are stored and screened, before any thread is opened. It
 *   - ends the watch of rulings older than the reconcile window (30 days; spec 3.6);
 *   - FIXES the watches this sweep may observe (`eligibleWatches`), for the plan and the step;
 *   - records what the messaging list shows (`replied` and `no-reply`, basis `list`);
 *   - lists the outcome thread reads that are due, so the sweep can keep one thread slot for them (M5).
 */
export function outcomePlan(c: OutcomeCtx): OutcomePlan {
  const { store } = c;
  const o = c.report.outcomes;
  if (c.pack.manifest.channel !== 'linkedin') return { live: [], reads: [] };
  const channel = c.pack.manifest.channel;
  const t0 = c.now();
  for (const w of store.watches()) {
    if (w.sweepId !== c.sweepId && t0.getTime() - Date.parse(w.postedAt) > NOT_OBSERVED_DAYS * DAY_MS) {
      // N1: an invite recorded `gone` and watched on for a later acceptance ends with its outcome, not as one with none.
      if (store.obs({ rulingId: w.rulingId }).length > 0) store.patchWatch(w.rulingId, { state: 'final' });
      else { store.patchWatch(w.rulingId, { state: 'expired' }); o.expired++; }
    }
  }
  const live = eligibleWatches(store.watches(), c.sweepId, c.mHash);
  o.watching = live.length;
  const { has, record, itemOf, current } = rules(c, live);
  const reads: OutcomeRead[] = [];
  const bound = (w: OutcomeWatch) => { const s = store.snapshot(w.rulingId); return s && s.threadId !== null && s.profile !== null && s.anchor !== null && s.anchorMessage !== null ? s : null; };
  for (const row of c.outcomeRows) {
    if (row.kind !== 'dm' || row.basis !== 'list') continue;
    const key = itemKey(channel, row.itemRef);
    const w = current(key, 'dm');
    if (!w) continue;
    const it = itemOf(w);
    if (!it) continue;
    if (row.outcome === OUTCOME_REPLIED) {
      record(w, OUTCOME_REPLIED, 'list');
      const offer = Object.hasOwn(c.confirmPages, row.itemRef) ? c.confirmPages[row.itemRef] : undefined;
      // To confirm: a thread read, only with the stored binding and anchor, and only while none has confirmed it.
      if (!offer?.thread || w.readClosed || has(w, OUTCOME_REPLIED, 'thread')) continue;
      const snap = bound(w);
      if (!snap) { bump(o.undetermined, 'dm-unbound'); continue; }
      reads.push({ w, offer, type: 'replied', hasDraft: snap.draft !== null, postedAt: w.postedAt });
    } else if (row.outcome === OUTCOME_NO_REPLY && row.dueGated === true) {
      if (!noReplyAllowed({ now: c.now(), dueAt: w.dueAt, rowSeen: true, status: c.statusOf.get(key), itemHash: it.contentHash, rulingHash: w.contentHash, voided: w.voided })) continue;
      if (has(w, OUTCOME_NO_REPLY, 'thread')) continue;
      // From the list it is unconfirmed (M1). After a reply seen in the list it is not recorded from the list at all (L2): only the thread read can say it.
      const repliedSeen = has(w, OUTCOME_REPLIED);
      if (!repliedSeen) record(w, OUTCOME_NO_REPLY, 'list');
      // To confirm: the row's own P2 read, bound to the conversation and the anchor the ruling was made on.
      const offer = c.threadPages.get(key);
      const snap = bound(w);
      if (!offer?.thread || w.readClosed || !snap) { bump(o.undetermined, 'no-reply-unconfirmed'); continue; }
      reads.push({ w, offer, type: 'no-reply', hasDraft: false, postedAt: w.postedAt });
    }
  }
  return { live, reads };
}

/**
 * The second part: the page reads, and what they and this sweep's reply-owed reads show. Run
 * after this sweep's items are extracted, ruled and drafted, just before its rulings are posted.
 * Only the watches the plan fixed are observed.
 */
export async function outcomeStep(c: OutcomeCtx, plan: OutcomePlan): Promise<void> {
  const { store, cfg } = c;
  const o = c.report.outcomes;
  if (c.pack.manifest.channel !== 'linkedin') return;
  const channel = c.pack.manifest.channel;
  const live = plan.live;
  const { has, record, itemOf, current, credit, creditReplies } = rules(c, live);

  // ── dm: a reply an ordinary read brought (no page load) ───────────────────────────
  // The other person wrote again; P2's read stored the person's reply with the new message. That read ran the
  // instruction screen on every message; a thread the screen hit gives no outcome.
  for (const [key, readAt] of c.threadsStored) {
    const mine = live.filter((w) => w.itemKey === key && w.kind === 'dm');
    if (!mine.length) continue;
    const th = store.getThread(key);
    const it = store.get(key);
    if (!th || th.screenHit !== null || !it || c.rowHeld(it)) continue;
    // A stored message's day label says its day only on the day it was read: checked against its own hash (`shownAt`),
    // at the time of the read that stored the thread this sweep (E1: its one time, not the clock now).
    creditReplies(mine, { threadId: th.threadId, profile: th.participantHref }, th.messages, (m) => shownAt(m, readAt, { hash: m.hash, hashAt: (x, at) => store.threadMessageHash(x, at) }));
  }

  // ── invite, follower: the invitation manager, then the connections page ───────────
  let outcomeReads = !c.listReadingStopped;
  // N1: an invite recorded `gone` is still watched: a later acceptance replaces it. One recorded `accepted` is final.
  const invites = live.filter((w) => w.kind === 'invite' && !w.voided && !has(w, 'accepted')).map((w) => ({ w, it: itemOf(w) })).filter((x): x is { w: OutcomeWatch; it: StoredItem } => x.it !== null);
  if (invites.length) {
    const left = linkedin.invitesLeftManager(c.invitationList, invites.map(({ w, it }) => ({
      ref: it.externalRef, layout: w.layout as string, ...(it.party.name !== undefined ? { name: it.party.name } : {}), ...(w.textKeyed ? { textKeyed: true } : {}),
    })));
    const gone: Array<{ w: OutcomeWatch; it: StoredItem; leftAt: string }> = [];
    invites.forEach(({ w, it }, i) => {
      const l = left[i]!;
      if (l.left) {
        const leftAt = w.leftAt ?? c.now().toISOString();
        if (w.leftAt === null) store.patchWatch(w.rulingId, { leftAt });
        gone.push({ w, it, leftAt });
      } else if (l.why !== 'present') bump(o.undetermined, `invite-${l.why}`);
    });
    // Tried at most once a day per invite (twice in a row after a read that gave no page: M3); the page is read once for all that are due.
    const due = gone.filter(({ w }) => connectionsDue(w, c.now()));
    if (gone.length && cfg.reads.connections !== true) bump(o.undetermined, 'connections-off', gone.length);
    else if (due.length && outcomeReads && c.mayRead()) {
      const page = linkedin.connectionsPage();
      const res = await c.readOne(page, { contained: true });
      const tried = c.now().toISOString();
      /** M3: every attempt that gave no usable page is written down and counted, whatever stopped it. */
      const noPage = (why: string) => {
        for (const { w } of due) store.patchWatch(w.rulingId, { triedAt: tried, why, connFails: w.connFails + 1 });
        bump(o.undetermined, why, due.length);
      };
      if ('stop' in res) {
        // No page: pacing, a failed or killed reader, a wall (the stop file is the read's own doing) or stopped agent steps. No further outcome read.
        outcomeReads = false;
        noPage('read-stopped');
      } else {
        o.reads.connections++;
        const conn = res.parsed.connections;
        if (!conn || res.parsed.layout === undefined || res.parsed.layout === 'unrecognized' || (res.parsed.ambiguous ?? []).length > 0) {
          // Not the connections page as this pack knows it: a possible wall. No stop file on this evidence (the pack's
          // wall check did not fire); no further outcome read this sweep; the next list page's wall check decides.
          o.possibleWall++;
          outcomeReads = false;
          c.report.stops.push(`${page.id} was not recognised as the connections page: a possible wall; no stop file written; no further outcome read this sweep; the next list page's wall check decides`);
          noPage('no-read');
        } else if (conn.rowsSkipped !== 0 || conn.newestFirst !== true || !linkedin.datesRunNewestFirst(conn.rows.map((r) => r.dateText))) {
          // A read with a skipped row or an unknown order is never used, for any outcome.
          const why = conn.rowsSkipped !== 0 ? 'rows-skipped' : 'order-unknown';
          for (const { w } of due) store.patchWatch(w.rulingId, { triedAt: tried, why, connFails: 0 });
          bump(o.undetermined, why, due.length);
        } else {
          const results = linkedin.inviteOutcomes(res.parsed, due.map(({ w, it }) => ({
            ref: it.externalRef, ...(w.partyRef !== null ? { partyRef: w.partyRef } : {}), firstSeen: w.firstSeen,
            ...(it.party.name !== undefined ? { name: it.party.name } : {}), ...(w.textKeyed ? { textKeyed: true } : {}),
          })));
          due.forEach(({ w, leftAt }, i) => {
            const r = results[i]!;
            // N1: after a `gone`, a connection dated up to the end of the watch is still this invite's acceptance.
            const wasGone = has(w, OUTCOME_GONE);
            if (r.outcome === 'accepted') {
              const win = acceptedWindow(r.dateText, w.firstSeen, wasGone ? acceptedAfterGoneUntil(w.postedAt) : leftAt);
              // `accepted` is final: nothing is observed for the invite after it (never a `gone`).
              if (win === 'in') { if (record(w, 'accepted', 'connections')) store.patchWatch(w.rulingId, { state: 'final', triedAt: tried, connFails: 0 }); }
              else if (win === 'outside') {
                // Before a `gone`: connected, but not by accepting this invite; closed with no outcome. After one: the `gone` stands.
                store.patchWatch(w.rulingId, { state: wasGone ? 'final' : 'closed', triedAt: tried, why: 'connected-outside-window', connFails: 0 });
                bump(o.undetermined, 'connected-outside-window');
              } else { store.patchWatch(w.rulingId, { triedAt: tried, why: 'no-date', connFails: 0 }); bump(o.undetermined, 'no-date'); }
            } else if (r.outcome === OUTCOME_GONE) {
              // N1: `gone` is recorded once and the watch stays open (a read a day, until the watch ends) for a later acceptance.
              record(w, OUTCOME_GONE, 'connections');
              store.patchWatch(w.rulingId, { triedAt: tried, connFails: 0 });
            } else { store.patchWatch(w.rulingId, { triedAt: tried, why: r.why, connFails: 0 }); bump(o.undetermined, r.why); }
          });
          // Followers: read for free from this load. Recorded, never scored (the manifest gives it no action).
          for (const row of res.parsed.outcomeRows ?? []) {
            if (row.kind !== 'follower' || row.outcome !== 'connected' || row.basis !== 'connections') continue;
            const w = current(itemKey(channel, row.itemRef), 'follower');
            if (!w || has(w) || !itemOf(w)) continue;
            if (record(w, 'connected', 'connections')) store.patchWatch(w.rulingId, { state: 'final' });
          }
        }
      }
    }
  }

  // ── dm: outcome thread reads, under the shared cap ────────────────────────────────
  // Nothing in the sweep opens a thread after these, so a stop here only ends this loop.
  const self = cfg.self.profileSlug;
  const readable = plan.reads.filter((x) => { if (outcomeReadBackedOff(x.w, c.now())) { o.threadReadsBackedOff++; return false; } return true; });
  if (readable.length && (cfg.reads.maxThreads === 0 || self === undefined)) bump(o.undetermined, 'thread-reads-off', readable.length);
  else if (readable.length) {
    const ordered = orderOutcomeReads(readable);
    const quota = outcomeReadQuota({ due: ordered.length, cap: cfg.reads.maxThreads, used: c.threadsUsed(), replyOwedDue: c.replyOwedDue(), max: cfg.outcomes.maxThreadReads });
    let done = 0;
    for (const { w, offer, type } of ordered.slice(0, quota)) {
      if (!outcomeReads || !c.threadReading() || !c.mayRead()) break;
      const target = offer.thread!;
      const snap = store.snapshot(w.rulingId)!;
      let page: PageSpec;
      try {
        if (type === 'no-reply') {
          // The row's P2 read as the list offered it (the other person last), for a conversation already bound.
          page = { ...offer, thread: { ...target, selfProfile: self!, ...(cfg.self.memberIds ? { selfAliases: cfg.self.memberIds } : {}), bound: true } };
        } else {
          const binding = linkedin.threadBinding({ boundThreadId: snap.threadId!, boundProfile: snap.profile!, anchor: { hash: snap.anchor! } });
          if (!binding) throw new Error('no binding');
          const built = linkedin.threadSearchPage(target.itemRef, target.sender, target.preview, 'self', binding);
          page = { ...built, thread: { ...built.thread!, selfProfile: self!, ...(cfg.self.memberIds ? { selfAliases: cfg.self.memberIds } : {}) } };
        }
      } catch {
        // No page can be built from what is stored: this ruling is never confirmed by a read.
        store.patchWatch(w.rulingId, { readClosed: true });
        bump(o.threadRefused, 'thread_unbound');
        done++;
        continue;
      }
      c.takeThread();
      done++;
      const failed = () => store.patchWatch(w.rulingId, { readAttempts: w.readAttempts + 1, readFailedAt: c.now().toISOString() });
      /**
       * A read that ended as `thread_anchor_drift` (E7; on either read): not the end of reading for the ruling, backed
       * off like a failed read. At most `DRIFT_READS_MAX` such reads per ruling (review of #11524, 4): a sender who
       * repeats their words is otherwise good for a page load a day for the rest of the watch. Then reading ends for it.
       */
      const drifted = () => {
        const drifts = w.driftReads + 1;
        if (drifts >= DRIFT_READS_MAX) store.patchWatch(w.rulingId, { driftReads: drifts, readClosed: true });
        else { store.patchWatch(w.rulingId, { driftReads: drifts }); failed(); }
      };
      const res = await c.readOne(page);
      if ('stop' in res) {
        // As a P2 read: a failed or killed reader counts against this read and the next is tried, up to the sweep's
        // failure cap; any other stop (no pacing slot, a wall, agent steps stopped) ends thread reading at once.
        if (res.stop !== 'reader') break;
        failed();
        c.report.threadPageFailures++;
        if (c.report.threadPageFailures >= c.threadPageFailuresMax) {
          c.report.stops.push(`${c.report.threadPageFailures} thread pages failed this sweep: no further thread is opened; the rest wait for the next sweep`);
          break;
        }
        continue;
      }
      o.reads.threads++;
      // E1: the read ran across local midnight. A `TODAY` in it is one day by the time the reader started and another
      // by now, and which the page meant cannot be told: no outcome from it, and nothing is counted against the ruling
      // (not a failed read, not the end of reading). The read is due again in the next sweep.
      // Not before the possible-wall check (review of #11524, 5): a page that is not the messaging page at all is
      // handled as that, below, whatever the day, and ends thread reading for the sweep.
      const notMessagingPage = !res.parsed.thread && res.parsed.threadRefused?.code === 'thread_unreadable' && res.parsed.threadRefused.notMessaging === true;
      if (res.dayChanged && !notMessagingPage) { bump(o.threadRefused, 'thread_day_changed'); continue; }
      // Every day label of this read is turned into a date with the read's ONE time, taken before its reader started.
      const readAt = res.readAt;
      const hashNow = (m: Hashable) => store.threadMessageHash(m, readAt);
      const stored = store.getThread(w.itemKey);
      const chk = type === 'replied'
        ? checkOutcomeRead({ page, parsed: res.parsed, snap, stored, ref: c.ref, hash: hashNow })
        : checkNoReplyRead({ page, parsed: res.parsed, snap, stored, hash: hashNow });
      if (!chk.ok) {
        bump(o.threadRefused, chk.code);
        if (chk.notMessaging) {
          failed();
          c.report.threadPossibleWall++;
          c.report.stops.push(`${page.id} did not show the messaging page (no "Messaging" heading in its structure): a possible wall; no stop file written; no further thread is opened this sweep; the next list page's wall check decides`);
          break;
        }
        // The other person wrote again since: the reply in the pane answers a later message. No read can confirm this ruling.
        // E8: so too when the row said `You: ` and the pane's newest message is the other person's: the row's opening was
        // their text, there is no reply to confirm, and a read a day for the rest of the watch would be theirs to cause.
        if (chk.code === 'thread_anchor_mismatch' || chk.code === 'thread_anchor_moved' || (chk.code === 'thread_row_mismatch' && chk.newestOther === true)) store.patchWatch(w.rulingId, { readClosed: true });
        // The replied-read's anchor is nowhere in the read under its stored day and time, and its text is there: refused, not closed.
        else if (chk.code === 'thread_anchor_drift') drifted();
        else failed();
        continue;
      }
      // The instruction screen on EVERY message of the read (and on the messages joined), as on a P2 read. Any hit: no
      // outcome. A hit on a message that has not hit before holds the item, as a P2 hit does (the sweep posts the hold
      // right after this step, before any ruling).
      const hits = screenMessageHits(chk.thread.messages);
      if (hits.length) {
        o.threadScreened++;
        const before = store.threadScreenHits(w.itemKey);
        const hashes = chk.thread.messages.map(hashNow);
        const fresh = hits.map((h) => ({ pattern: h.pattern, hashes: h.messages.map((i) => hashes[i]!) })).filter((h) => h.hashes.some((x) => !before.has(x)));
        if (fresh.length) {
          const pattern = fresh[0]!.pattern;
          store.addThreadScreenHits(w.itemKey, fresh.flatMap((h) => h.hashes));
          store.setThreadScreenHit(w.itemKey, pattern);
          const it = store.get(w.itemKey);
          if (it && !c.rowHeld(it)) {
            // The hold's span is cut from the ROW's body: no thread text leaves the machine.
            const text = it.body.slice(0, CAPS.span);
            store.holdByScreen(w.itemKey, { ok: false, reason: `held by the instruction screen on a thread message (${pattern})`, screened: { pattern: `thread:${pattern}`, span: { text, start: 0, end: text.length } } });
            c.report.screened++;
            c.report.threadScreened++;
          }
        }
        // L6: no outcome is posted for a ruling whose conversation the screen hit: what the list showed for it in this
        // sweep and is not yet posted is dropped, and no later read is made for it (the hit does not go away).
        for (const obs of store.obs({ rulingId: w.rulingId })) if (obs.state === 'pending') store.dropObs(obs);
        store.patchWatch(w.rulingId, { readClosed: true });
        continue;
      }
      if ('sent' in chk) {
        // The sent text is used here and nowhere else: compared with the draft as posted, then dropped. M2: by its
        // time the reply must not be older than the ruling; otherwise it is recorded from the list and no read can confirm it.
        if (!credit(w, snap.draft, chk.sent, shownAt(chk.sent[0]!, readAt))) store.patchWatch(w.rulingId, { readClosed: true });
      } else if (chk.silent) {
        // M1: the conversation still ends on the very message the ruling answered. Nobody answered: confirmed.
        record(w, OUTCOME_NO_REPLY, 'thread');
      } else {
        // The conversation went on. If the person answered right after the ruling's message, that is its outcome
        // (the sender wrote again after it, and the row looks the same: M1). Either way no later read can say "no reply".
        const messages = chk.thread.messages.map((m, i) => ({ ...m, hash: chk.hashes[i]!, gapBefore: false }));
        const mine = live.filter((x) => x.itemKey === w.itemKey && x.kind === 'dm');
        const got = creditReplies(mine, { threadId: chk.thread.threadId, profile: chk.thread.participantHref }, messages, (m) => shownAt(m, readAt));
        if (!got.has(w.rulingId)) {
          // E7: the anchor as stored is nowhere in the read, and the newest message has its text. The page may only show
          // that message's day or time in another form: reading is NOT ended for the ruling on this. Backed off like a failed read.
          if (anchorDrifted({ messages: chk.thread.messages, hashes: chk.hashes, snap, ref: c.ref })) {
            bump(o.threadRefused, 'thread_anchor_drift');
            drifted();
            continue;
          }
          bump(o.threadRefused, 'thread_anchor_moved');
        }
        store.patchWatch(w.rulingId, { readClosed: true });
      }
    }
    o.threadReadsWaiting = ordered.length - done;
  }
}

/** Statuses of a refused outcomes post that say "something in this body": the batch is halved and sent again (L4). Not a seat refusal (401, 403), a missing route (404) or a rate limit (429). */
export const BISECT_STATUSES: readonly number[] = [400, 413, 422];

/**
 * Post what is held and not yet answered (`POST /v1/outcomes`), at most `CAPS.outcomesPerPost`
 * per post. Each outcome is built by `buildOutcome` (the allowlist) and the body is checked
 * against `OutcomesPost` before it is sent; one that does not pass is not sent. The settled
 * log's `sent` line holds the exact body, as for every post: it has no text by construction.
 *
 *   501, 404   the plane has no such endpoint yet: kept for the next sweep, counted, not retried.
 *   400, 413, 422  the plane refused the body whole (L4): the batch is halved and each half sent,
 *              down to one outcome. An outcome refused alone is counted against (`tries`) ONLY
 *              in a sweep where the plane took at least one other outcome (recorded or replayed:
 *              second look of 12/4, E3); in its third such sweep it is marked `failed` with the
 *              status and no longer sent. The others of the batch are posted in this sweep.
 *              When the plane took NONE of the outcomes this sweep posted, the fault is not the
 *              outcomes': nothing is counted against any, all are kept, and the run carries
 *              `OUTCOMES_ALL_REFUSED` (`planeFault`, with the codes in `keptRefused`). Before,
 *              three sweeps against a plane that refused every body lost every held outcome.
 *   another    failure (no answer, 5xx after the retries, 401, 403, 429): kept for the next sweep,
 *              counted; nothing is counted against any outcome.
 *   an answer  that leaves an outcome out (or is not of the expected shape): that outcome is sent
 *              again alone, once; still unanswered, it is counted against as above (`EDGE_NO_ECHO`).
 *   per outcome  `recorded` or `replayed`: done. `rejected`: the code is recorded and it is not
 *              sent again, except (L5):
 *                `OUTCOME_BEFORE_DUE`     forgotten; the `no-reply` is observed again after a day;
 *                `OUTCOME_IN_FUTURE`      kept and posted again as it is by later sweeps;
 *                `OUTCOME_BEFORE_RULING`  kept and posted again with the later sweep's clock as its
 *                                         time: no page is read again, and the watch is not
 *                                         touched (a closed, final or expired one stays so). The
 *                                         refusal means this machine's clock is behind the
 *                                         plane's: the same time would be refused for ever.
 *              The last two `EARLY_RETRIES` times at most; then the refusal is final.
 *              A `RULING_VOIDED` also marks the watch voided.
 * More than `PENDING_MAX` held: the oldest are marked failed (`EDGE_PENDING_OVER_CAP`), counted.
 * Never fails the sweep, and never stops the posts that follow.
 */
export async function postOutcomes(c: Pick<OutcomeCtx, 'store' | 'plane' | 'now' | 'report' | 'sweepId'>): Promise<void> {
  const { store } = c;
  const o = c.report.outcomes;
  const held = store.obs({ state: 'pending' });
  for (const obs of held.slice(0, Math.max(0, held.length - PENDING_MAX))) { store.setObsState(obs, 'failed', 'EDGE_PENDING_OVER_CAP'); o.pendingDropped++; }
  const watchOf = new Map(store.watches('all').map((w) => [w.rulingId, w] as const));
  type Ready = { obs: OutcomeObs; w: OutcomeWatch; out: Outcome };
  const ready: Ready[] = [];
  /** Parked and not due for their daily post: not posted this sweep, unless the plane takes a sibling (see the end). */
  const waiting: Array<Pick<Ready, 'obs' | 'w'>> = [];
  const nowIso = c.now().toISOString();
  const nowMs = c.now().getTime();
  /** One held outcome as it is posted, from the allowlist; one that does not pass is marked and counted, and not posted. */
  const build = (obs: OutcomeObs, w: OutcomeWatch): Ready | null => {
    // L5: after `OUTCOME_BEFORE_RULING` the time is this sweep's (this machine's clock was behind the plane's when it was observed).
    const observedAt = obs.code === 'OUTCOME_BEFORE_RULING' ? nowIso : obs.observedAt;
    const out = buildOutcome({ itemId: w.itemId, rulingId: obs.rulingId, outcome: obs.outcome, basis: obs.basis, observedAt, draftClass: obs.draftClass, distancePct: obs.distancePct });
    if (!out) { store.setObsState(obs, 'rejected', 'EDGE_INVALID'); o.invalid++; return null; }
    return { obs, w, out };
  };
  for (const obs of store.obs({ state: 'pending' })) {
    const w = watchOf.get(obs.rulingId);
    // I4, again at the door: never an outcome for a ruling this sweep posted.
    // F7 piece 3: nor for a ruling the ledger lost in a restore, until it has acknowledged the ruling again (never set with `witness.enabled` off).
    if (!w || w.sweepId === c.sweepId || w.sweepId === WITNESS_LOST_SWEEP) continue;
    // Parked (third round, B): kept in `KEPT_MAX` sweeps or more. Posted once in `PARKED_RETRY_MS`, and gone only when
    // its ruling is older than the watch's own window. Never given up for having been kept.
    if (obs.kept >= KEPT_MAX) {
      if (nowMs - Date.parse(w.postedAt) > NOT_OBSERVED_DAYS * DAY_MS) { store.setObsState(obs, 'failed', 'EDGE_PARKED_EXPIRED'); bump(o.failed, 'EDGE_PARKED_EXPIRED'); continue; }
      if (obs.keptAt !== null && nowMs - Date.parse(obs.keptAt) < PARKED_RETRY_MS) { o.parked++; waiting.push({ obs, w }); continue; }
    }
    const b = build(obs, w);
    if (b) ready.push(b);
  }
  let left = ready.length;
  /**
   * E3: outcomes the plane ANSWERED for this sweep (recorded, replayed, or rejected with a code: each shows the plane
   * reads these bodies), those whose post failed for them alone, and whether a post got no answer at all. Settled
   * after the last post.
   */
  let accepted = 0;
  /** Outcomes the plane TOOK this sweep (recorded or replayed; a rejection with a code is an answer, not a taking). */
  let taken = 0;
  let unanswered = false;
  const alone: Array<{ b: Ready; code: string }> = [];
  /** An answer that could not be read as the plane's (third round, B). Said once per sweep; nothing is counted for it. */
  const unreadable = () => {
    if (o.answerFault === null) c.report.stops.push(`${OUTCOMES_ANSWER_UNREADABLE}: the plane's answer to the outcomes post was not of the expected shape, or held none of the posted outcomes (a proxy or a sign-in page can answer in the plane's place); nothing is counted against any outcome; all are kept for the next sweep`);
    o.answerFault = OUTCOMES_ANSWER_UNREADABLE;
  };
  /** This outcome's post failed for it alone this sweep. Whether that counts against it is decided when the sweep's posts are done (`settleAlone`). */
  const failedAlone = (b: Ready, code: string) => { left--; alone.push({ b, code }); };
  const settleAlone = () => {
    if (!alone.length) return;
    if (unanswered) {
      // A post got no answer (the network, a 5xx, the seat): the sweep's posting was cut short, so "the plane answered
      // for none" would not be a true statement about the plane. Kept, nothing counted in any way; the stop line of
      // the failed post says what happened.
      o.postFailed += alone.length;
      return;
    }
    if (accepted === 0 && alone.some((x) => x.code === 'EDGE_NO_ECHO')) {
      // Nothing was answered for, and an outcome asked alone was not in its answer: these answers are not the
      // plane's refusals (third round, B). As a post with no answer: kept, nothing counted in any way.
      unreadable();
      o.postFailed += alone.length;
      return;
    }
    if (accepted === 0) {
      // The plane answered for nothing this sweep and refused each body: a plane fault (or this build's), never three
      // strikes against every outcome, and never a reason to give one up (third round, B). Each is kept and the sweep
      // is counted for it; from `KEPT_MAX` on it is parked (posted once a day).
      let parked = 0;
      for (const { b, code } of alone) {
        store.retryObs(b.obs, 'kept', code, undefined, nowIso);
        bump(o.keptRefused, code);
        if (b.obs.kept + 1 >= KEPT_MAX) parked++;
      }
      const kept = alone.length;
      o.parked += parked;
      o.planeFault = OUTCOMES_ALL_REFUSED;
      o.postFailed += kept;
      c.report.stops.push(`${OUTCOMES_ALL_REFUSED}: the plane refused every outcome this sweep posted, each alone, and answered for none (${countsLine(Object.fromEntries(alone.map(({ code }) => [code, alone.filter((x) => x.code === code).length])))}); none is counted against and none is given up; ${kept} kept${parked ? `, ${parked} of them parked (refused so in ${KEPT_MAX} sweeps or more: posted once a day from now)` : ''}`);
      return;
    }
    for (const { b, code } of alone) {
      if (b.obs.tries + 1 >= POST_MAX_TRIES) { store.setObsState(b.obs, 'failed', code); bump(o.failed, code); }
      else { store.retryObs(b.obs, 'tries', code); o.postFailed++; }
    }
  };
  const answered = (b: Ready, a: { status: 'recorded' | 'replayed' | 'rejected'; code?: string }) => {
    const { obs, w } = b;
    left--;
    // E3: any answer for an outcome, a rejection with a code too, is the plane at work.
    accepted++;
    if (a.status !== 'rejected') { taken++; store.setObsState(obs, 'posted'); bump(o.posted, `${w.kind}:${obs.outcome}:${obs.basis}`); return; }
    const code = a.code ?? 'REJECTED';
    if (code === 'OUTCOME_BEFORE_DUE') {
      store.dropObs(obs);
      bump(o.tooEarly, code);
      // The `no-reply` is observed again, not before another day has passed. The watch's state is not touched.
      store.patchWatch(w.rulingId, { dueAt: new Date(c.now().getTime() + NO_REPLY_RETRY_MS).toISOString() });
      return;
    }
    if ((code === 'OUTCOME_IN_FUTURE' || code === 'OUTCOME_BEFORE_RULING') && obs.early < EARLY_RETRIES) {
      // Kept as it is: no page read, no change to the watch. Posted again by the next sweep.
      store.retryObs(obs, 'early', code);
      bump(o.tooEarly, code);
      return;
    }
    store.setObsState(obs, 'rejected', code);
    bump(o.rejected, code);
    if (code === 'RULING_VOIDED') store.patchWatch(w.rulingId, { voided: true });
  };
  /** Post one batch. False: the plane is not answering (or has no such route); nothing more is sent this sweep. */
  const send = async (batch: Ready[]): Promise<boolean> => {
    const body = OutcomesPost.safeParse({ outcomes: batch.map((b) => b.out) });
    if (!body.success) { o.invalid += batch.length; left -= batch.length; return true; }
    const res = await c.plane.post('/v1/outcomes', body.data, undefined, OUTCOMES_NOT_AVAILABLE);
    if (!res.ok) {
      if (res.status !== null && BISECT_STATUSES.includes(res.status)) {
        // L4: one bad outcome must not keep the others back. Halve, down to the one the plane refuses.
        if (batch.length === 1) { failedAlone(batch[0]!, `HTTP_${res.status}`); return true; }
        const mid = Math.ceil(batch.length / 2);
        return (await send(batch.slice(0, mid))) && (await send(batch.slice(mid)));
      }
      unanswered = true;
      if (res.status !== null && OUTCOMES_NOT_AVAILABLE.includes(res.status)) o.notAvailable += left;
      else { o.postFailed += left; c.report.stops.push(`posting outcomes failed (${res.error}); kept for the next sweep`); }
      return false;
    }
    const answers = readOutcomesAnswer(res.body);
    const echoed = answers ? batch.filter((b) => answers.has(idem.outcome(b.obs.rulingId, b.obs.outcome, b.obs.basis))).length : 0;
    // Third round, B: an answer of another shape, or one that holds NONE of a batch's outcomes, is not the plane
    // answering: as a post with no answer. Nothing more is sent this sweep and nothing is counted. (One outcome asked
    // alone and left out is decided when the sweep's posts are done: it counts only if the plane answered for others.)
    if (!answers || (batch.length > 1 && echoed === 0)) {
      unreadable();
      unanswered = true;
      o.postFailed += left;
      return false;
    }
    const missing: Ready[] = [];
    for (const b of batch) {
      const a = answers?.get(idem.outcome(b.obs.rulingId, b.obs.outcome, b.obs.basis));
      if (a) answered(b, a); else missing.push(b);
    }
    // L4: an answer that leaves an outcome out. Asked again alone, once; then it counts against that outcome.
    if (batch.length === 1) { if (missing.length) failedAlone(batch[0]!, 'EDGE_NO_ECHO'); return true; }
    for (const b of missing) if (!(await send([b]))) return false;
    return true;
  };
  for (let i = 0; i < ready.length; i += CAPS.outcomesPerPost) {
    if (!(await send(ready.slice(i, i + CAPS.outcomesPerPost)))) break;
  }
  // The plane is back (follow-up to the reviews of #11524): parked outcomes waited up to 24 hours after it mended.
  // In a sweep where it TOOK at least one outcome (recorded or replayed) and every post was answered, the parked ones
  // that were not due are posted too, in this same sweep: ONCE (this one pass; whatever comes of it, none is posted
  // again this sweep), in posts of at most `CAPS.outcomesPerPost` like the rest. Not when the plane only rejected with
  // codes or refused: a plane that takes nothing gives no reason to think it now takes these. One that is refused
  // alone here is counted as any outcome refused alone in a sweep where the plane took another (`settleAlone`).
  if (taken > 0 && !unanswered && waiting.length) {
    const again: Ready[] = [];
    for (const { obs, w } of waiting) { o.parked--; const b = build(obs, w); if (b) again.push(b); }
    left += again.length;
    for (let i = 0; i < again.length; i += CAPS.outcomesPerPost) {
      if (!(await send(again.slice(i, i + CAPS.outcomesPerPost)))) break;
    }
  }
  settleAlone();
}
