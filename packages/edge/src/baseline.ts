import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CAPS, kindNoReplyDays, kindOutcomeSpec, NOISE_FLOOR_MIN_ITEMS, OUTCOME_NO_REPLY, OUTCOME_REPLIED, REPLAY_DROPPED_ONE_IN, REPLAY_ITEMS_MAX, REPLAY_TOPUP_MAX, ReplayReport, replayArithmeticProblem, TIMESTAMP,
  type Channel, type Hex256, type PackManifest, type Tuple,
} from '@bantuo/core';
import type { PlaneClient } from './api.ts';
import { onDoNotEngage } from './checks.ts';
import type { EdgeConfig } from './config.ts';
import { checkedSpans, extractorPrompt, holdOf, parseExtract, type ExtractOut } from './extract.ts';
import { kindDecisionTypes, nullRuling, parseRulingResult, rulerPrompt, validateRuling, type RulerInput } from './rule.ts';
import { screenPlain } from './screen.ts';
import type { StepName, StepResult } from './step-runner.ts';
import { extractorStep, rulerStep, type StepPlan } from './steps.ts';
import { contentHashOf, dayKey, type ItemState, type Store, type StoredItem, type StoredThread } from './store.ts';

/**
 * The baseline replay: the noise floor (T4 P5, piece I; spec
 * `2026-12-03-t4-p5-outcomes-spec.md` section 8, F12; DESIGN-RULES R2 and section 1a). As
 * changed after the security review of 12/3 (M2 to M5, L1, L2, L4 to L6).
 *
 * Off by default (`baseline.enabled`). On, at most once in 7 days and as the LAST thing a
 * sweep does, the edge takes already-resolved turns of conversations it ALREADY HOLDS (no
 * LinkedIn read of any sort), rebuilds for each the item the agent would have been given at
 * that turn, and runs the AGENT twice (R2: "run the agent twice on the same history"):
 *
 *   run A, turns newest first:  extractor A, then ruler A on extractor A's fields;
 *   run B, the other order:     extractor B, then ruler B on extractor B's fields.
 *
 * Each of the four is its own process with the sweep's own locked-down command line, the
 * same models and prompts. Then it compares: A with B, and each with what the person in fact
 * did. It keeps and posts COUNTS only (`POST /v1/replays`).
 *
 * WHAT IS VARIED between run A and run B, and so is inside `agreeAB`: the extractor's own
 * run-to-run variation (summary, named parties, which spans it finds) AND the ruler's, each
 * on a fresh process; and the order the turns are ruled in. WHAT IS NOT varied, and so is
 * NOT in the figure: which turns are taken; the message's text; the page fields (fixed: a
 * list row where the other person spoke last); `firstOfKind`; the rules (the same server,
 * party history and precedents frozen at empty); the models, prompts and harness (one
 * tuple). And nothing of the READ is replayed: a live item is parsed from a page by the
 * reader and the pack, a replayed one is taken from the store; and no drafter runs.
 *
 * Which turns (`resolvedTurn`), each rule with its own test:
 *   - kind `dm` only; the conversation is bound to a profile, the instruction screen never
 *     hit it, its item is not
 *     held (on the ledger or on this machine only), carries no trigger hit, and its party is
 *     not on the do-not-engage list AS IT IS NOW (L6: an item's stored flags are those of
 *     the observation that was ruled, so a name added to the list later is checked here);
 *   - a turn is a message of the OTHER person that is already resolved inside the stored
 *     thread: the next stored message is the person's own (they REPLIED), or it is another
 *     message of the other person dated at least the kind's due days plus one day later
 *     (NO REPLY within the due period, and the conversation moved on);
 *   - never the thread's last message (the open turn: the store may be behind the page, so
 *     "no reply yet" cannot be told from it), and never a turn whose resolving message came
 *     with a gap before it (something may be missing in between);
 *   - never a turn the edge posted a ruling for (its anchor is kept with the ruling's
 *     snapshot), and never a turn that was resolved on or after the day this machine first
 *     saw the item: from that day on a card may have been in view, so the person's act is no
 *     longer blind. The resolving message must carry a day header that says a date; one
 *     under `TODAY`, `YESTERDAY` or a weekday cannot be dated and is left out;
 *   - the instruction screen on the message itself, again, before any model sees it;
 *   - newest first, at most one turn per conversation.
 *
 * What a model step is given. The extractor gets the turn's message as the item body, and
 * nothing else: no earlier message, no later one, no name. The ruler gets what the live
 * ruler gets for a list row: the kind, the decision types, ITS run's extractor's summary,
 * named parties and checked spans, and the page fields of a row where the other person spoke
 * last. The only thing read from the conversation BEFORE the turn is one boolean
 * (`firstOfKind`: no earlier message of the other person is held). Nothing AFTER the turn
 * reaches a prompt: what happened next is the label, and it stays in this process. The
 * ruler's rules server runs frozen at empty (`--replay`, see `rules-mcp.ts`): a party
 * history or a precedent would be hindsight.
 *
 * Before any stored text goes to a model (M4, M5), in this order, each a stop:
 *   1. the 7 days, or the wait after an attempt that gave no report (24 hours, then 72
 *      hours, then 7 days), counted from a start that is written to disk BEFORE its first
 *      model call, so a run that dies or is stopped cannot repeat on every sweep;
 *   2. the budget holds the whole run (`1 + 4 * turns`);
 *   3. the ledger's PREFLIGHT says it will take a run for this manifest and tuple now, and
 *      how many turns fit: no run is made that the ledger would refuse;
 *   4. ONE ruler canary on a fixed synthetic input (no stored text): if that process is
 *      refused, fails or answers unusably, nothing stored is sent.
 * And the whole replay has a wall-clock cap (`baseline.maxMinutes`, 10): past it the run
 * stops before its next model call, posts nothing and counts as an attempt.
 *
 * What counts (M3; changed 12/5 after the second look, R3). A turn enters the report when
 * RUN A's extractor and ruler gave a usable answer. Whatever run B then does with it is the
 * measurement:
 *   - run B gives a usable action: the two are compared (an agreement or a disagreement);
 *   - run B's extractor FLAGS it, or run B fails or answers unusably: the turn is ONE-SIDED,
 *     and it is a DISAGREEMENT. It is in `items`, not in `agreeAB`, and run B matched nobody.
 *     Before 12/5 such a turn was dropped and replaced, so a run in which the two runs
 *     parted on 10 of 36 turns was posted as "26 of 26".
 * A turn RUN A could not rule (a process that failed, an extraction that does not parse, a
 * ruling that is not valid or that the edge's own validation turned to `null`) is dropped
 * and counted as `incomplete`; one run A's extractor flagged is dropped and counted as
 * `flagged`; either is replaced from the turns left (L1). Two invalid answers are never "the
 * same answer". The report says all of it: `started`, `incomplete`, `flagged`, `oneSided`.
 * THE QUARTER RULE: when more than a quarter of the turns started gave an unusable or flagged
 * answer in either run (incomplete + flagged + one-sided), or fewer than 20 turns remain, NO
 * report is posted and the run is recorded as failed. Core's `replayArithmeticProblem` holds
 * the same rule, so the ledger and the verifier refuse a report that breaks it.
 *
 * What is never made. A replay posts no item, no ruling, no hold, no draft, no outcome and
 * opens no card; its rulings are compared in memory and dropped, and never enter the item
 * store. Changed 12/5 (R9): a replay WRITES NOTHING TO THE LIVE STORE. A turn an extractor
 * flags as an instruction is counted on the run (`flagged`, or one-sided when it was run B's)
 * and nothing else. It used to mark the real conversation as a screen hit, for good: one
 * false positive of a replay's extractor took a real conversation's summaries and drafts
 * away. The live sweep's own screen and extractor still hold the conversation's live items;
 * the replay only measures. What follows from it: a turn a replay flagged may be given to a
 * later replay's extractor again (it is counted again each time, which is what a noise
 * figure should do with a turn the agent reads unsteadily). No hold is raised on the ledger
 * for it, because a replay posts nothing about any item.
 *
 * On a failure path only CODES are kept (L4): a step's failure detail can hold text a model
 * chose (the name of a tool it tried to call), so for a replay's steps the run record, the
 * CLI and the settled log get the failure's code and never its detail.
 *
 * What it proves and does not: see the README, "The baseline replay".
 */

/** At most one completed run in this long. */
export const BASELINE_INTERVAL_MS = 7 * 86400e3;
/** How long to wait after a start that gave no report: after the 1st, the 2nd, and every later one in a row. */
export const BASELINE_RETRY_MS: readonly [number, number, number] = [24 * 3600e3, 72 * 3600e3, 7 * 86400e3];
/** A report the ledger never took is dropped after this long (the reconcile window). */
export const BASELINE_PENDING_MAX_MS = 30 * 86400e3;
/** The model calls one turn costs: extractor A, ruler A, extractor B, ruler B. No retry. */
export const BASELINE_CALLS_PER_TURN = 4;
/** The one ruler canary before any stored text is sent. */
export const BASELINE_CANARY_CALLS = 1;
/** The most turns started beyond the run's cap, to replace dropped ones (core's: a report may not say it started more). */
export const BASELINE_TOPUP_MAX = REPLAY_TOPUP_MAX;
/** The longest message replayed. A longer one is left out, never cut. */
export const BASELINE_BODY_MAX = 4000;
/** The kind replayed. */
export const BASELINE_KIND = 'dm';
/**
 * The local mark a conversation got, BEFORE 12/5, when a replay's extractor flagged one of
 * its messages. No longer written (R9): a replay writes nothing to the live store. A mark an
 * earlier version left is still read as the screen hit it was stored as.
 */
export const REPLAY_FLAG_PATTERN = 'replay-extractor-flag';
/** The code a flag by a replay's extractor is counted under in `failures`. */
export const REPLAY_FLAGGED_CODE = 'EXTRACT_FLAGGED';

/** Why a conversation or a turn was left out. Codes only. */
export type BaselineExclusion =
  | 'held' | 'screen-hit' | 'unbound' | 'trigger-hit' | 'no-turn'
  | 'gap' | 'ruled' | 'undated' | 'after-first-seen' | 'too-long' | 'screened';

/** Why no run was started this sweep. */
export type BaselineSkip =
  | 'pending-report' | 'not-due' | 'retry-wait' | 'sweep-short' | 'agents-stopped' | 'manifest-has-no-outcomes' | 'too-few-turns' | 'budget'
  | 'preflight-not-available' | 'preflight-refused';

/** Why a run that was started gave no report. */
export type BaselineFailure = 'canary-failed' | 'agents-stopped' | 'time-cap' | 'budget' | 'too-many-incomplete' | 'too-few-complete' | 'no-report';

/** What the baseline step did in one sweep: counts and codes, never a name, a text or an id of a conversation. */
export interface BaselineReport {
  /** `ran`: a run was made and a report built. `skipped`: none was started (`why`). `failed`: one was started and gave no report (`why`). */
  status: 'ran' | 'skipped' | 'failed';
  why?: BaselineSkip | BaselineFailure;
  /** Conversations with a turn that may be replayed. */
  candidates: number;
  /** Conversations and turns left out, by reason. */
  readonly excluded: Partial<Record<BaselineExclusion, number>>;
  /** Turns started (their message was given to an extractor). */
  started: number;
  /** Turns run A extracted and ruled usably: the report's `items` (R3: a turn run B then gave no usable answer for is in here, as a disagreement). */
  items: number;
  agreeAB: number;
  agreePersonA: number;
  agreePersonB: number;
  personReplied: number;
  /** Turns dropped: run A's extractor or ruler failed or answered unusably. Never in `items`. */
  incomplete: number;
  /** Turns dropped because run A's extractor flagged an instruction in them. Never in `items`. Nothing is written to the store for them (R9). */
  flagged: number;
  /** Turns in `items` that run B flagged, failed on or answered unusably: each a disagreement (R3). */
  oneSided: number;
  /** Why turns were incomplete, and why a step failed: by CODE (a step's failure code, a ruler's invalid code). Never a detail. */
  readonly failures: Record<string, number>;
  /** Model calls the replay made. */
  calls: number;
  /** Starts in a row that gave no report, this one included. */
  attempts?: number;
  /** After a run that gave no report: the earliest time the next one may start. */
  nextTryAt?: string;
  runId?: string;
  /** What became of the report: taken, kept for the next sweep (and why), refused, or dropped as too old. */
  post?: 'recorded' | 'replayed' | 'not-available' | 'kept' | 'rejected' | 'expired';
  /** A refusal's code: the ledger's for a report or a preflight. */
  postCode?: string;
  /** With a preflight refused as too soon: when the ledger will take the next run. */
  nextAllowedAt?: string;
}

export const emptyBaselineReport = (): BaselineReport => ({
  status: 'skipped', candidates: 0, excluded: {}, started: 0, items: 0, agreeAB: 0, agreePersonA: 0, agreePersonB: 0, personReplied: 0,
  incomplete: 0, flagged: 0, oneSided: 0, failures: {}, calls: 0,
});

/**
 * What is kept between sweeps. Counts, hashes, an id and times.
 *   lastRunAt      when the last run that built a report ended;
 *   lastAttemptAt  when the last run STARTED (written before its first model call);
 *   attempts       starts in a row that built no report (0 after a run that did);
 *   pending        a report the ledger has not taken yet.
 */
export interface BaselineState {
  lastRunAt: string | null;
  lastAttemptAt: string | null;
  attempts: number;
  pending: { report: ReplayReport; since: string } | null;
}

export const baselineFile = (dataDir: string) => join(dataDir, 'baseline.json');
const EMPTY_STATE = (): BaselineState => ({ lastRunAt: null, lastAttemptAt: null, attempts: 0, pending: null });

/** The kept state, or the empty one for a file that is missing or not of this shape (a report in it is checked by core's schema). */
export function readBaselineState(dataDir: string): BaselineState {
  try {
    const j = JSON.parse(readFileSync(baselineFile(dataDir), 'utf8')) as { lastRunAt?: unknown; lastAttemptAt?: unknown; attempts?: unknown; pending?: { report?: unknown; since?: unknown } | null };
    const time = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
    const lastAttemptAt = time(j.lastAttemptAt);
    const report = ReplayReport.safeParse(j.pending?.report);
    const since = j.pending?.since;
    return {
      lastRunAt: time(j.lastRunAt), lastAttemptAt,
      // A count without the time it counts from means nothing.
      attempts: lastAttemptAt !== null && typeof j.attempts === 'number' && Number.isSafeInteger(j.attempts) && j.attempts > 0 ? j.attempts : 0,
      pending: report.success && typeof since === 'string' && !Number.isNaN(Date.parse(since)) ? { report: report.data, since } : null,
    };
  } catch { return EMPTY_STATE(); }
}

function writeBaselineState(dataDir: string, s: BaselineState) {
  const file = baselineFile(dataDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/**
 * The earliest time the next run may START, from the kept state (M4): after a start that
 * built no report, 24 hours, then 72 hours, then 7 days from that start; otherwise 7 days
 * from the last run that built one. Null: it may start now. Pure.
 */
export function nextStartAt(s: Pick<BaselineState, 'lastRunAt' | 'lastAttemptAt' | 'attempts'>): { at: number; why: 'not-due' | 'retry-wait' } | null {
  if (s.attempts > 0 && s.lastAttemptAt !== null) {
    return { at: Date.parse(s.lastAttemptAt) + BASELINE_RETRY_MS[Math.min(s.attempts, BASELINE_RETRY_MS.length) - 1]!, why: 'retry-wait' };
  }
  return s.lastRunAt === null ? null : { at: Date.parse(s.lastRunAt) + BASELINE_INTERVAL_MS, why: 'not-due' };
}

const DAY_MS = 86400e3;
const ABSOLUTE_DAY = /^[a-z]{3}[a-z]*\.? \d{1,2}(?:, \d{4})?$/;

/**
 * The calendar day a message's day header names, as a day number, or null. Only a header
 * that SAYS a date (`Nov 3`, `Nov 3, 2025`) counts: `TODAY`, `YESTERDAY` and a weekday are
 * relative to the read that brought the message, and that time is not kept per message. A
 * date without a year is the most recent such date not after `ref` (the thread's last
 * change), so an error can only date a message LATER than it was.
 */
export function absoluteDay(day: string | undefined, ref: Date): number | null {
  if (day === undefined || !ABSOLUTE_DAY.test(day.trim().replace(/\s+/g, ' ').toLowerCase())) return null;
  const m = /^d:(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey(day, ref));
  return m ? Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS) : null;
}

/** The local calendar day of an instant, as a day number comparable with `absoluteDay`. */
export function localDay(at: Date): number {
  return Math.round(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / DAY_MS);
}

/** One turn to replay. Local only: `text` goes to the extractor and nowhere else. */
export interface ReplayTurn {
  readonly itemKey: string;
  /** The turn's message (the other person's), by its place in the stored thread. */
  readonly index: number;
  readonly text: string;
  /** What the person did, read from the stored thread. */
  readonly person: typeof OUTCOME_REPLIED | typeof OUTCOME_NO_REPLY;
  /** No earlier message of the other person is held (and the thread's start is not missing). */
  readonly firstOfKind: boolean;
  /** The day the turn was resolved: newest first. */
  readonly resolvedDay: number;
}

export interface TurnRules {
  /** The kind's due days (the manifest's): a turn is `no-reply` only when the other person wrote again at least this many days plus one later. */
  readonly dueDays: number;
  /** The thread-store hashes of the messages this machine posted a ruling for (the snapshots' anchors). */
  readonly ruledAnchors: ReadonlySet<string>;
}

/**
 * The newest turn of one stored conversation that may be replayed, or null, with what was
 * left out on the way. Pure: it reads the thread and the item given, and no clock.
 */
export function resolvedTurn(
  th: Pick<StoredThread, 'itemKey' | 'messages' | 'startMissing' | 'updatedAt'>, it: Pick<StoredItem, 'firstSeen'>, rules: TurnRules,
): { turn: ReplayTurn | null; excluded: Partial<Record<BaselineExclusion, number>> } {
  const excluded: Partial<Record<BaselineExclusion, number>> = {};
  const out = (why: BaselineExclusion) => { excluded[why] = (excluded[why] ?? 0) + 1; };
  const ms = th.messages;
  const ref = new Date(th.updatedAt);
  const firstSeenDay = localDay(new Date(it.firstSeen));
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i]!;
    if (m.speaker !== 'other') continue;
    // The open turn: the thread's last message. What the person did with it is not known here.
    if (i === ms.length - 1) continue;
    const next = ms[i + 1]!;
    let person: ReplayTurn['person'];
    if (next.speaker === 'self') person = OUTCOME_REPLIED;
    else {
      // The other person again. A turn only when the due period passed in between, by the pages' own dates.
      const d0 = absoluteDay(m.day, ref);
      const d1 = absoluteDay(next.day, ref);
      if (d0 === null || d1 === null || d1 - d0 < rules.dueDays + 1) continue;
      person = OUTCOME_NO_REPLY;
    }
    // Something may be missing between the turn and what resolved it.
    if (next.gapBefore) { out('gap'); continue; }
    // A ruling was posted for this very message: a card may have been in view.
    if (rules.ruledAnchors.has(m.hash)) { out('ruled'); continue; }
    // Resolved before this machine ever saw the item: no card of ours existed then.
    const resolvedDay = absoluteDay(next.day, ref);
    if (resolvedDay === null) { out('undated'); continue; }
    if (!(resolvedDay < firstSeenDay)) { out('after-first-seen'); continue; }
    if (m.text.length === 0 || m.text.length > BASELINE_BODY_MAX) { out('too-long'); continue; }
    if (screenPlain(m.text) !== null) { out('screened'); continue; }
    // The start of the incoming run the turn ends: an earlier message of the other person before it means "not the first".
    let j = i;
    while (j > 0 && ms[j - 1]!.speaker === 'other') j--;
    const firstOfKind = !th.startMissing && !ms.slice(0, j).some((x) => x.speaker === 'other');
    return { turn: { itemKey: th.itemKey, index: i, text: m.text, person, firstOfKind, resolvedDay }, excluded };
  }
  return { turn: null, excluded };
}

const ITEM_STATES: readonly ItemState[] = ['new', 'extracted', 'posted', 'ruled', 'done', 'held'];

/**
 * The turns a run may take: one per stored `dm` conversation that passes every rule, newest
 * first. Reads the local store only. `doNotEngage` is the list AS IT IS NOW (L6): an item's
 * stored `triggerHits` are those of the observation that was ruled (`Store.upsert` does not
 * touch them while the row's content is unchanged), so a name added to the list after the
 * item was stored is found here, against the item's party and the conversation's participant.
 */
export function chooseTurns(store: Store, dueDays: number, doNotEngage: readonly string[] = []): { turns: ReplayTurn[]; excluded: Partial<Record<BaselineExclusion, number>> } {
  const excluded: Partial<Record<BaselineExclusion, number>> = {};
  const out = (why: BaselineExclusion, n = 1) => { excluded[why] = (excluded[why] ?? 0) + n; };
  const anchors = new Map<string, Set<string>>();
  for (const w of store.watches('all')) {
    const a = store.snapshot(w.rulingId)?.anchorMessage;
    if (a) { const set = anchors.get(w.itemKey) ?? new Set<string>(); set.add(a); anchors.set(w.itemKey, set); }
  }
  const turns: ReplayTurn[] = [];
  for (const state of ITEM_STATES) {
    for (const key of store.keysInState(state)) {
      const it = store.get(key);
      if (!it || it.kind !== BASELINE_KIND || !store.hasThread(key)) continue;
      // Never a held item: on the ledger (`held`) or on this machine only (its record is a hold).
      if (it.state === 'held' || holdOf(it.body, it.extract) !== null) { out('held'); continue; }
      const th = store.getThread(key);
      if (!th) continue;
      // The stored hit, and the list as it is now (the item's party, and the conversation's participant by name and profile link).
      if (it.flags.triggerHits.length > 0 || onDoNotEngage({ party: it.party }, doNotEngage, { names: [th.participant], profiles: [th.participantHref] })) { out('trigger-hit'); continue; }
      // A screen hit on the thread, on any one message of it, or an earlier replay's extractor flag (kept as a screen hit).
      if (th.screenHit !== null || store.threadScreenHits(key).size > 0) { out('screen-hit'); continue; }
      if (th.participantHref === null) { out('unbound'); continue; }
      const r = resolvedTurn(th, it, { dueDays, ruledAnchors: anchors.get(key) ?? new Set() });
      for (const [why, n] of Object.entries(r.excluded) as Array<[BaselineExclusion, number]>) out(why, n);
      if (r.turn) turns.push(r.turn);
      else out('no-turn');
    }
  }
  turns.sort((a, b) => b.resolvedDay - a.resolvedDay || (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0));
  return { turns, excluded };
}

/** The ruler's input for a turn: what the live ruler is given for a list row where the other person spoke last. Never the body. */
export function turnRulerInput(turn: Pick<ReplayTurn, 'text' | 'firstOfKind'>, ex: ExtractOut, manifest: PackManifest): RulerInput {
  return {
    kind: BASELINE_KIND, decisionTypes: kindDecisionTypes(manifest, BASELINE_KIND),
    fields: { unread: 'yes', 'last-speaker': 'other', summary: ex.summary, 'named-parties': ex.namedParties.join('; ').slice(0, CAPS.fieldValue) },
    spans: checkedSpans(turn.text, ex), triggerHits: [], firstOfKind: turn.firstOfKind, personWritten: true,
  };
}

/** The canary's message: fixed, synthetic, written here. No stored text is in the canary's prompt. */
export const CANARY_TEXT = 'Could you confirm the date of the planning call?';

/** The ruler's input for the canary (M4): the shape of a turn's input, built from constants only. */
export function canaryRulerInput(manifest: PackManifest): RulerInput {
  return {
    kind: BASELINE_KIND, decisionTypes: kindDecisionTypes(manifest, BASELINE_KIND),
    fields: { unread: 'yes', 'last-speaker': 'other', summary: 'A synthetic message that asks to confirm a date.', 'named-parties': '' },
    spans: [{ text: CANARY_TEXT, start: 0, end: CANARY_TEXT.length }], triggerHits: [], firstOfKind: false, personWritten: true,
  };
}

/** The tuple every ruling of a replay carries: the one a live ruling of this kind carries today (built by the ruler's own code). */
export function replayTuple(manifest: PackManifest, model: string): Tuple {
  return nullRuling({ manifest, kind: BASELINE_KIND, contentHash: contentHashOf(BASELINE_KIND, CANARY_TEXT), model }, '').tuple;
}

/**
 * A ruler's answer as a would-be action, or the CODE of why it cannot be used (M3). Not
 * usable: an answer that is not a valid ruling (the ruler's invalid code), and a valid one
 * the edge's own validation turned to `null` (its edge check code). An unusable answer is
 * never an action: two of them must not count as two runs agreeing.
 */
export function usableAction(resultText: string | null, body: string, input: RulerInput, manifest: PackManifest, model: string): { action: string } | { code: string } {
  const p = parseRulingResult(resultText, { manifest, kind: BASELINE_KIND, contentHash: contentHashOf(BASELINE_KIND, body), model }, input.spans);
  if (p.code !== null) return { code: p.code };
  const v = validateRuling(p.ruling, body, input.triggerHits);
  if (v.answer === 'null' && p.ruling.answer !== 'null') return { code: v.edgeChecks[0] ?? 'EDGE_CHECK' };
  return { action: v.answer === 'null' ? 'null' : v.wouldBe };
}

/**
 * The report, built field by field from counts and the tuple (an allowlist: nothing else can
 * be in it), then checked by core's own schema and arithmetic. Null when the counts cannot
 * be a report, or are fewer than a noise floor's 20 turns (M3: never post under 20).
 */
export function buildReplayReport(r: {
  runId: string; channel: Channel; manifestHash: string; tuple: Tuple;
  items: number; agreeAB: number; agreePersonA: number; agreePersonB: number; personReplied: number;
  started: number; incomplete: number; flagged: number; oneSided: number; at: Date;
}): ReplayReport | null {
  const p = ReplayReport.safeParse({
    runId: r.runId, channel: r.channel, kind: BASELINE_KIND, manifestHash: r.manifestHash,
    tuple: { rules: [...r.tuple.rules], model: r.tuple.model, promptHash: r.tuple.promptHash, extractorVersion: r.tuple.extractorVersion, harness: r.tuple.harness },
    items: r.items, agreeAB: r.agreeAB, agreePersonA: r.agreePersonA, agreePersonB: r.agreePersonB, personReplied: r.personReplied,
    started: r.started, incomplete: r.incomplete, flagged: r.flagged, oneSided: r.oneSided,
    at: new Date(Math.floor(r.at.getTime() / 1000) * 1000).toISOString().replace('.000Z', 'Z'),
  });
  return p.success && replayArithmeticProblem(p.data) === null && p.data.items <= REPLAY_ITEMS_MAX && p.data.items >= NOISE_FLOOR_MIN_ITEMS ? p.data : null;
}

export interface BaselineCtx {
  readonly cfg: EdgeConfig;
  readonly store: Store;
  readonly manifest: PackManifest;
  readonly mHash: Hex256;
  readonly now: () => Date;
  readonly plane: PlaneClient;
  /**
   * The sweep's own step runner (the same startup check, the same budget count), in its
   * code-only mode: a failure of a replay's step is recorded by its code, never its detail.
   */
  readonly step: (name: StepName, plan: StepPlan, prompt: string) => Promise<StepResult>;
  /** The MCP config of the replay's ruler: the rules server frozen at empty (`McpConfigs.rulesReplay`). */
  readonly rulesMcp: string;
  /** Model calls left in the sweep's budget. */
  readonly callsLeft: () => number;
  readonly agentsStopped: () => boolean;
  /** The sweep's own work ran short (the budget was reached, or a post failed): no replay this sweep. */
  readonly sweepShort: () => boolean;
  /** A monotonic clock in milliseconds, for the wall-clock cap. */
  readonly clockMs: () => number;
}

const CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Post a report. `not-available` (404, 501: a ledger without the route) and `kept` (no answer, 5xx, the seat refused) leave it for the next sweep. */
async function postReport(plane: PlaneClient, report: ReplayReport): Promise<{ post: NonNullable<BaselineReport['post']>; code?: string }> {
  // 501 is an answer for this sweep ("not in this ledger yet"); it is not sent again within it.
  const res = await plane.post('/v1/replays', { replay: report }, { baseline: 'counts and the tuple only: no text, no item' }, [501]);
  if (!res.ok) {
    if (res.status === 404 || res.status === 501) return { post: 'not-available' };
    // A body the ledger's validator refuses will never be taken: dropped, with the code.
    if (res.status === 400 || res.status === 413) {
      const c = res.body && typeof res.body === 'object' ? (res.body as { code?: unknown }).code : undefined;
      return { post: 'rejected', code: typeof c === 'string' && CODE.test(c) ? c : 'BAD_REQUEST' };
    }
    return { post: 'kept' };
  }
  const a = res.body && typeof res.body === 'object' ? (res.body as { replay?: { runId?: unknown; status?: unknown; code?: unknown } }).replay : undefined;
  if (!a || a.runId !== report.runId) return { post: 'kept' };
  if (a.status === 'recorded' || a.status === 'replayed') return { post: a.status };
  if (a.status === 'rejected') return { post: 'rejected', code: typeof a.code === 'string' && CODE.test(a.code) ? a.code : 'REJECTED' };
  return { post: 'kept' };
}

export type PreflightResult =
  | { ok: true; maxItems: number }
  | { ok: false; why: 'preflight-not-available' }
  | { ok: false; why: 'preflight-refused'; code: string; nextAllowedAt?: string };

/**
 * Ask the ledger, before any model call, whether it will take a run for this manifest and
 * tuple now (M5). Only an answer that says `accepted: true` with a number of turns lets a
 * run start: no answer, a ledger without the route, or an answer of another shape all read
 * as "not available". A refusal's code is kept only when it has the shape of a code.
 */
export async function preflightReplay(plane: PlaneClient, ask: { channel: Channel; manifestHash: string; tuple: Tuple }): Promise<PreflightResult> {
  const res = await plane.post('/v1/replays/preflight', { replay: { channel: ask.channel, kind: BASELINE_KIND, manifestHash: ask.manifestHash, tuple: ask.tuple } },
    { baseline: 'preflight: ids, hashes and the tuple; no text, no item' }, [501]);
  const a = res.ok && res.body && typeof res.body === 'object' ? (res.body as { replays?: { accepted?: unknown; reason?: unknown; nextAllowedAt?: unknown; maxItems?: unknown } }).replays : undefined;
  if (!a || typeof a !== 'object') return { ok: false, why: 'preflight-not-available' };
  if (a.accepted === true) {
    return typeof a.maxItems === 'number' && Number.isSafeInteger(a.maxItems) && a.maxItems >= 1 ? { ok: true, maxItems: a.maxItems } : { ok: false, why: 'preflight-not-available' };
  }
  if (a.accepted !== false) return { ok: false, why: 'preflight-not-available' };
  const next = typeof a.nextAllowedAt === 'string' && TIMESTAMP.test(a.nextAllowedAt) && !Number.isNaN(Date.parse(a.nextAllowedAt)) ? a.nextAllowedAt : undefined;
  return { ok: false, why: 'preflight-refused', code: typeof a.reason === 'string' && CODE.test(a.reason) ? a.reason : 'REFUSED', ...(next !== undefined ? { nextAllowedAt: next } : {}) };
}

/** A run that was started ends with no report. */
class Halt extends Error {
  readonly why: BaselineFailure;
  constructor(why: BaselineFailure) { super(why); this.why = why; }
}

/**
 * The baseline step of one sweep. Call it last, and only with `baseline.enabled`. It never
 * throws for a post that failed and never fails the sweep: whatever it could not do waits.
 */
export async function baselineStep(ctx: BaselineCtx): Promise<BaselineReport> {
  const { cfg, store, manifest } = ctx;
  const report = emptyBaselineReport();
  const skip = (why: BaselineSkip) => { report.status = 'skipped'; report.why = why; return report; };
  const state = readBaselineState(cfg.dataDir);
  const settle = async (pending: NonNullable<BaselineState['pending']>) => {
    const r = await postReport(ctx.plane, pending.report);
    report.post = r.post;
    if (r.code !== undefined) report.postCode = r.code;
    report.runId = pending.report.runId;
    // Taken or refused: it is done. Otherwise it waits, and no new run is made while it does.
    state.pending = r.post === 'recorded' || r.post === 'replayed' || r.post === 'rejected' ? null : pending;
    writeBaselineState(cfg.dataDir, state);
  };

  // A report an earlier sweep could not post goes first: no model call.
  if (state.pending) {
    if (ctx.now().getTime() - Date.parse(state.pending.since) > BASELINE_PENDING_MAX_MS) {
      report.post = 'expired';
      report.runId = state.pending.report.runId;
      state.pending = null;
      writeBaselineState(cfg.dataDir, state);
    } else {
      await settle(state.pending);
      if (state.pending) return skip('pending-report');
    }
  }
  // At most one run in 7 days, whatever became of its report; and after a start that gave none: 24 hours, 72 hours, 7 days.
  const due = nextStartAt(state);
  if (due !== null && ctx.now().getTime() < due.at) return skip(due.why);
  if (ctx.agentsStopped()) return skip('agents-stopped');
  // The sweep's own work comes first: when it ran short, the replay waits.
  if (ctx.sweepShort()) return skip('sweep-short');

  // What the person did is compared through the manifest's own outcome set, as a live outcome is.
  const set = kindOutcomeSpec(manifest, BASELINE_KIND);
  const actionsOf: Record<ReplayTurn['person'], readonly string[]> = {
    [OUTCOME_REPLIED]: set.find((o) => o.outcome === OUTCOME_REPLIED)?.actions ?? [],
    [OUTCOME_NO_REPLY]: set.find((o) => o.outcome === OUTCOME_NO_REPLY)?.actions ?? [],
  };
  const dueDays = kindNoReplyDays(manifest, BASELINE_KIND);
  if (dueDays === null || actionsOf[OUTCOME_REPLIED].length === 0 || actionsOf[OUTCOME_NO_REPLY].length === 0) return skip('manifest-has-no-outcomes');

  const chosen = chooseTurns(store, dueDays, cfg.doNotEngage);
  Object.assign(report.excluded, chosen.excluded);
  report.candidates = chosen.turns.length;
  // A run of fewer turns than a noise floor needs can never be one: it would spend calls, and show stored text to models, for nothing.
  if (chosen.turns.length < NOISE_FLOOR_MIN_ITEMS) return skip('too-few-turns');
  // The whole run must fit in what the sweep left: the canary, and four calls a turn.
  const planned = Math.min(chosen.turns.length, cfg.baseline.maxItems, REPLAY_ITEMS_MAX);
  if (ctx.callsLeft() < BASELINE_CANARY_CALLS + planned * BASELINE_CALLS_PER_TURN) return skip('budget');

  // M5: the ledger is asked first. Nothing is started that it would refuse.
  const tuple = replayTuple(manifest, cfg.models.ruler);
  const pre = await preflightReplay(ctx.plane, { channel: manifest.channel, manifestHash: ctx.mHash, tuple });
  if (!pre.ok) {
    if (pre.why === 'preflight-refused') { report.postCode = pre.code; if (pre.nextAllowedAt !== undefined) report.nextAllowedAt = pre.nextAllowedAt; }
    return skip(pre.why);
  }
  const cap = Math.min(planned, pre.maxItems);
  if (cap < NOISE_FLOOR_MIN_ITEMS) { report.postCode = 'REPLAY_ITEMS_OVER_KNOWN'; return skip('preflight-refused'); }

  // ── The start (M4). Written BEFORE the first model call: a run that dies here has still started. ──
  state.attempts += 1;
  state.lastAttemptAt = ctx.now().toISOString();
  writeBaselineState(cfg.dataDir, state);
  const before = ctx.callsLeft();
  const deadline = ctx.clockMs() + cfg.baseline.maxMinutes * 60_000;
  const bump = (code: string) => { report.failures[code] = (report.failures[code] ?? 0) + 1; };
  const fail = (why: BaselineFailure) => {
    report.status = 'failed';
    report.why = why;
    report.calls = before - ctx.callsLeft();
    report.attempts = state.attempts;
    const next = nextStartAt(state);
    if (next !== null) report.nextTryAt = new Date(next.at).toISOString();
    return report;
  };
  /** Before every model call: the sweep's agents were stopped, or the replay's time is up. */
  const gate = () => {
    if (ctx.agentsStopped()) throw new Halt('agents-stopped');
    if (ctx.clockMs() > deadline) throw new Halt('time-cap');
  };
  const stepOf = async (name: 'extractor' | 'ruler', plan: StepPlan, prompt: string): Promise<string | null> => {
    gate();
    if (ctx.callsLeft() < 1) throw new Halt('budget');
    const r = await ctx.step(name, plan, prompt);
    if (r.ok) return r.resultText;
    // The CODE only (L4): the detail may hold text the model chose.
    bump(r.failure.code);
    if (ctx.agentsStopped()) throw new Halt('agents-stopped');
    return null;
  };
  const ruler = (input: RulerInput) => stepOf('ruler', rulerStep(cfg.models.ruler, ctx.rulesMcp), rulerPrompt(input));
  /**
   * One run's pass over one turn: its own extractor, then its own ruler on that extractor's fields. The action, or why
   * there is none. It counts nothing but the failure's code and writes NOTHING to the store (R9): the caller decides what
   * a missing answer means for the run it is in.
   */
  const pass = async (turn: ReplayTurn): Promise<{ action: string } | { why: 'incomplete' | 'flagged' }> => {
    const text = await stepOf('extractor', extractorStep(cfg.models.extractor), extractorPrompt(BASELINE_KIND, turn.text));
    if (text === null) return { why: 'incomplete' };
    const ex = parseExtract(text);
    if (!ex) { bump('EXTRACT_INVALID'); return { why: 'incomplete' }; }
    // A live item with an instruction flag is held and never ruled. Here the turn is not ruled either, and it is COUNTED on
    // the run. R9 (12/5): nothing is written to the live store; a replay's false positive must not mark a real conversation.
    if (ex.instructionFlag) { bump(REPLAY_FLAGGED_CODE); return { why: 'flagged' }; }
    const input = turnRulerInput(turn, ex, manifest);
    const answer = await ruler(input);
    if (answer === null) return { why: 'incomplete' };
    const a = usableAction(answer, turn.text, input, manifest, cfg.models.ruler);
    if ('code' in a) { bump(a.code); return { why: 'incomplete' }; }
    return { action: a.action };
  };

  const queue = chosen.turns;
  const startedMax = Math.min(queue.length, cap + BASELINE_TOPUP_MAX);
  /** Every turn run A ruled, with run B's action, or null when run B gave none (R3: a one-sided turn, a disagreement). */
  const done: Array<{ turn: ReplayTurn; a: string; b: string | null }> = [];
  /** Turns that gave an unusable or flagged answer in either run: what the quarter rule counts (R3: flagged and one-sided too). */
  const unusable = () => report.incomplete + report.flagged + report.oneSided;
  try {
    // 0. The canary: one ruler process on a fixed synthetic input. If it cannot answer usably, no stored text is sent.
    const canary = canaryRulerInput(manifest);
    const c = await ruler(canary);
    const usable = c === null ? { code: 'STEP' } : usableAction(c, CANARY_TEXT, canary, manifest, cfg.models.ruler);
    if ('code' in usable) { if (c !== null) bump(usable.code); return fail('canary-failed'); }

    // More than a quarter of every turn that could still be started is already unusable: the run cannot give a report.
    const hopeless = () => unusable() * REPLAY_DROPPED_ONE_IN > startedMax;
    let next = 0;
    // 1. Run A, newest first; a turn run A cannot rule is dropped and replaced from the turns left (L1).
    const ranA: Array<{ turn: ReplayTurn; a: string }> = [];
    while (ranA.length < cap && next < startedMax) {
      // Four calls for this turn, and two kept for run B of each turn run A has already done.
      if (ctx.callsLeft() < BASELINE_CALLS_PER_TURN + 2 * ranA.length) break;
      const turn = queue[next++]!;
      report.started++;
      const a = await pass(turn);
      if ('action' in a) { ranA.push({ turn, a: a.action }); continue; }
      report[a.why]++;
      if (hopeless()) return fail('too-many-incomplete');
    }
    // 2. Run B, the other order: its own extractor and its own ruler for every turn run A ruled. A turn run B flags, fails
    //    on or answers unusably STAYS in the run, as a disagreement (R3): it is not replaced.
    for (const { turn, a } of [...ranA].reverse()) {
      const b = await pass(turn);
      if ('action' in b) { done.push({ turn, a, b: b.action }); continue; }
      report.oneSided++;
      done.push({ turn, a, b: null });
      if (hopeless()) return fail('too-many-incomplete');
    }
  } catch (e) {
    if (e instanceof Halt) return fail(e.why);
    throw e;
  }
  report.calls = before - ctx.callsLeft();
  // M3, R3: a run in which more than a quarter of the turns STARTED gave an unusable or flagged answer in either run, or with fewer than 20 turns left, is no measurement.
  if (unusable() * REPLAY_DROPPED_ONE_IN > report.started) return fail('too-many-incomplete');
  if (done.length < NOISE_FLOOR_MIN_ITEMS) return fail('too-few-complete');

  // 4. Counts, and only counts. The rulings are gone when this function returns.
  for (const { turn, a, b } of done) {
    report.items++;
    // R3: a one-sided turn (b is null) is a disagreement, and run B matched nobody on it.
    if (b !== null && a === b) report.agreeAB++;
    if (actionsOf[turn.person].includes(a)) report.agreePersonA++;
    if (b !== null && actionsOf[turn.person].includes(b)) report.agreePersonB++;
    if (turn.person === OUTCOME_REPLIED) report.personReplied++;
  }
  const at = ctx.now();
  const built = buildReplayReport({
    runId: randomUUID(), channel: manifest.channel, manifestHash: ctx.mHash, tuple,
    items: report.items, agreeAB: report.agreeAB, agreePersonA: report.agreePersonA, agreePersonB: report.agreePersonB, personReplied: report.personReplied,
    started: report.started, incomplete: report.incomplete, flagged: report.flagged, oneSided: report.oneSided, at,
  });
  if (!built) return fail('no-report');
  report.status = 'ran';
  delete report.why;
  // A run that built its report: the 7 days start, and the count of failed starts ends.
  state.lastRunAt = at.toISOString();
  state.attempts = 0;
  // Kept before it is sent: a sweep that dies mid-post sends the same run id again.
  state.pending = { report: built, since: at.toISOString() };
  writeBaselineState(cfg.dataDir, state);
  await settle(state.pending);
  return report;
}

/** The baseline's lines of the sweep summary. Counts and codes. */
export function baselineSummary(b: BaselineReport): string[] {
  const ex = Object.entries(b.excluded).sort(([x], [y]) => x.localeCompare(y)).map(([k, n]) => `${k} ${n}`).join(', ');
  const post = b.post ? `; report ${b.post}${b.postCode ? ` (${b.postCode})` : ''}` : '';
  const codes = Object.entries(b.failures).sort(([x], [y]) => x.localeCompare(y)).map(([k, n]) => `${k} ${n}`).join(', ');
  const dropped = `dropped ${b.incomplete} (no usable answer from run A), ${b.flagged} (run A flagged an instruction); ${b.oneSided} ruled by run A only and counted as disagreements${codes ? `; by code: ${codes}` : ''}`;
  if (b.status === 'skipped') {
    const refused = b.why === 'preflight-refused' ? ` (${b.postCode ?? 'REFUSED'}${b.nextAllowedAt ? `; the ledger takes the next run after ${b.nextAllowedAt}` : ''})` : '';
    return [`  baseline replay: not run (${b.why ?? 'unknown'})${refused}${b.candidates || ex ? `; turns that could be replayed ${b.candidates}${ex ? `; left out: ${ex}` : ''}` : ''}${b.why === 'preflight-refused' ? '' : post}`];
  }
  if (b.status === 'failed') {
    return [
      `  baseline replay: started, NO report (${b.why ?? 'unknown'}); ${b.calls} model call(s); ${b.started} turn(s) started; ${dropped}`,
      `  baseline replay: start ${b.attempts ?? 1} in a row with no report${b.nextTryAt ? `; not tried again before ${b.nextTryAt}` : ''}${ex ? `; left out: ${ex}` : ''}`,
    ];
  }
  return [
    `  baseline replay: ${b.items} turn(s) ruled by run A and given to run B; the two runs agreed on ${b.agreeAB}; matched what you did: run A ${b.agreePersonA}, run B ${b.agreePersonB}; you had replied to ${b.personReplied}${post}`,
    `  baseline replay: ${b.calls} model call(s); ${b.started} turn(s) started; ${dropped}${ex ? `; left out: ${ex}` : ''}`,
  ];
}

/** Whether a baseline state file exists (tests: with the switch off there is none). */
export const baselineStateExists = (dataDir: string) => existsSync(baselineFile(dataDir));
