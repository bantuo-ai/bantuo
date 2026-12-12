import {
  LOST_DRAWS_MAX_SHARE_PCT, LOST_DRAWS_MIN,
  canonicalize, checkRate, countPct, rateCounts, silentStatus, foldAll, genesisHash, markActionsOf, measures, NO_FLOOR_WORDS, noiseFloorOf as coreNoiseFloorOf, noiseFloorReading, replayArithmeticProblem, timeGoesBack, verifyChain,
  FoldError, FOLD_NAMES, HEX256, MIN_SCORED_CHECKS, NOISE_FLOOR_MIN_ITEMS, REPLAY_AT_MAX_AGE_MS, REPLAY_FUTURE_SLACK_MS, REPLAY_ITEMS_MAX, REPLAY_KINDS, REPLAY_MIN_INTERVAL_MS, REPLAY_TUPLE_RULING_WINDOW_MS, TIMESTAMP, WHOLE_SECOND,
  type CheckRate, type FoldState, type NoFloorReason, type RateCounts, type KindMeasures, type NoiseFloor, type PackManifest, type ReceiptsFile, type ReportedNoiseFloor, type WitnessPricing,
} from '@bantuo/core';
import { KILL_SWITCH_GRACE_MS, killSwitchReport, planReadCheck, type KillSwitchReport } from './killswitch.ts';
import { isAcceptedManifest } from './manifest-list.ts';
import { manifestsByHash, type ParsedExport, type StatedRate } from './export-file.ts';
import { runWitness, WITNESS_CHECK_NAME, type CountLine, type WitnessPartialCode, type WitnessReport, type WitnessRun } from './witness.ts';
import { CUT_NOT_AT_WEEK_EDGE_MEANING, cutEdgeProblem, notBoundedMeaning, type CutAge } from './cut.ts';
import { walk, type Finding, type FindingCode, type ManifestReport, type NoRateReason, type PartialCode, type WalkCheck, type WalkResult } from './walk.ts';

/**
 * The verifier's checks (design, "Outcome reconciliation and verifier export"; T4 P5 spec,
 * section 9). This version implements checks 1, 2, 3, 8, 9, 10 and 11 (each baseline replay
 * report: its arithmetic, its manifest, its tuple against the log's rulings, the interval),
 * and check 7 for a log that holds receipts (`witness.ts`); checks 4 to 6 need events that
 * later milestones add (settles, misses) and are reported as not in this version, never as
 * passing. Check 7 says the same of a log that holds no receipt.
 */

/**
 * `partial` (second look of 12/4, V8): no rule of the log is broken, and the check still
 * cannot stand behind everything it looked at. It is not a pass. The report prints it in
 * capitals, the command exits with its own code unless `--allow-partial` is given, and the
 * last line never says "every implemented check passes".
 */
export type CheckStatus = 'pass' | 'partial' | 'fail' | 'not-in-this-version';

export interface CheckFailure {
  code: string;
  seq: number;
  /** The other events the failure names, in order. */
  seqs?: number[];
  /** A closed word that narrows the code. Never text from the file. */
  why?: string;
}

export interface CheckResult {
  id: number;
  name: string;
  status: CheckStatus;
  /** The first failing seq, when a failure has one. */
  seq?: number;
  /** The first failure's code (checks 3, 8, 9, 10, and check 2's counts). */
  code?: string;
  /** Up to `FAILURES_LISTED` failures, in `seq` order, and how many there are in all. */
  failures?: CheckFailure[];
  failureCount?: number;
  /** What the check could not check YET (the rulings of an epoch that is still open). Never counted as checked. */
  pending?: number;
  /** What the check can NEVER check (the rulings of an abandoned epoch: its seed is never revealed). Never counted as checked. */
  unverifiable?: number;
  /** Why the check is `partial`: each reason's code, the first event it is about, and how many (checks, rulings, items or epochs, by the code). */
  partials?: Array<{ code: AnyPartialCode; seq?: number; count: number }>;
  /** Check 7 only, and only for a log or a run that has something of the witness: what it found, as data (`witness.ts`). */
  witness?: WitnessReport;
  detail?: string;
}

/** Every code that can make a check PARTIAL: the walk's, and check 7's own. */
export type AnyPartialCode = PartialCode | WitnessPartialCode;

/** What the checks are run with, beside the export. */
export interface CheckOptions {
  /** The time the counts are read at. Default: the export's own `exportedAt`. No clock is read. */
  now?: string;
  /** Pack manifests from a `--manifests` file, beside any the export carries. */
  manifests?: readonly PackManifest[];
  /** The edge's record from a `--receipts` file, already read and for this person (check 7). Several: one per install of the edge. */
  receipts?: ReceiptsFile | readonly ReceiptsFile[];
  /** `--all-installs`: the person's word that the receipts files given are every install of the edge they have run on this ledger (check 7). */
  allInstalls?: boolean;
  /** GAP-200, `--no-receipts`: the person's word that their edge never got a receipt (check 7 on a log that holds none). */
  noReceipts?: boolean;
}

/**
 * What check 1 proves and what it does not, stated on every pass (reworded 12/4 after the
 * second look, V2). It proves the log is INTERNALLY CONSISTENT: every hash is the hash of its
 * event and of the event before it, and no event is dated before the one before it. It does
 * NOT prove that nothing was removed or rewritten. Anyone able to recompute the hashes can
 * drop an event, change one, or cut the log short, hash the rest again, and the result
 * passes this check; the ledger is able to (the hashes need no secret). That changes only
 * when someone outside the ledger holds a head hash it was once given: head receipts, check
 * 7. This sentence is said of a log that holds NO receipt, so nothing outside the ledger
 * binds it (piece 7 reworded its end: "They are not in this version" was no longer true once
 * check 7 shipped). `seq` is not inside the hash either, so renumbered events pass too.
 */
export const CHAIN_LIMITS = 'this proves the log is internally consistent: each hash follows from its event and the one before, and no event is dated before the one before it. It does NOT prove that nothing was removed or rewritten: a party able to recompute the hashes (the ledger is) can drop, change or cut off events and hash the rest again, and this check still passes. This log holds no receipt, so nothing held outside the ledger binds it: check 7 needs a log whose ledger gives your edge receipts, and your edge\'s receipts file';

/**
 * The same, for a log that HOLDS receipts (the edge as witness). Check 1 proves no more than
 * it did. What changed is that something outside the ledger may now hold a hash of the log:
 * whether this log still holds every receipt the person's edge was given is check 7's
 * question, and it can be answered only with the edge's receipts file. (A log with no
 * receipt keeps the sentence above, word for word.)
 */
export const CHAIN_LIMITS_WITNESSED = 'this proves the log is internally consistent: each hash follows from its event and the one before, and no event is dated before the one before it. It does NOT by itself prove that nothing was removed or rewritten: a party able to recompute the hashes (the ledger is) can drop, change or cut off events and hash the rest again, and this check still passes. This log holds receipts: whether it still holds every receipt your edge was given is check 7\'s question, and only your edge\'s receipts file answers it';

/**
 * A CUT EXPORT IS READ AT ITS CUT (piece 6, 0.15.0). Every "now" the verifier needs for such a file is the time of the
 * file's last event (`cut.at`): the counts with no receipts file, whether a week still open is overdue (check 3), the age
 * of the noise floor (check 11). Never the export's `exportedAt`, and never `--now`, which is set aside and said: an
 * outcome of a check drawn before the cut can stand after it, and read at a later date that check reads "not observed";
 * a cut inside an open week read three weeks on FAILS as overdue. The one place this is decided: every function below
 * that reads a time takes its export and options through here first. A whole export is returned as it was given.
 * (`cut.at` is the ledger's word, as every event time is. It is used to READ, never to judge how old the cut is.)
 */
export function atTheCut<O extends CheckOptions>(x: ParsedExport, opts: O): { x: ParsedExport; opts: O; nowSetAside: boolean } {
  if (x.cut === undefined) return { x, opts, nowSetAside: false };
  const { now, ...rest } = opts;
  return { x: x.exportedAt === x.cut.at ? x : { ...x, exportedAt: x.cut.at }, opts: rest as O, nowSetAside: now !== undefined };
}

/**
 * Check 1: the hash chain. Day signatures and digest heads arrive in a later version.
 * `cutAge` (piece 6): for a CUT export, what the receipts files say of the cut's age (`WitnessRun.age`). A cut whose age
 * nothing bounds is PARTIAL here (`CUT_NOT_BOUNDED`): the chain holds, and nothing but the ledger's own word says how
 * much stands after it or for how long. Without it (a caller that ran no check 7) a cut file is not bounded.
 */
export function checkChain(x: ParsedExport, cutAge: CutAge | null = null): CheckResult {
  const r = chainOf(x);
  if (x.cut === undefined || r.status !== 'pass' || (cutAge !== null && cutAge.stage !== 'not-bounded')) return r;
  const why = notBoundedMeaning(cutAge ?? { stage: 'not-bounded', why: 'no-receipts-file', freshDays: 0, failDays: 0, longestDueDays: 0, files: [] });
  return { ...r, status: 'partial', code: 'CUT_NOT_BOUNDED', seq: x.cut.seq, partials: [{ code: 'CUT_NOT_BOUNDED', seq: x.cut.seq, count: 1 }], detail: `CUT_NOT_BOUNDED at seq ${x.cut.seq}: ${why}; ${r.detail ?? ''}` };
}

function chainOf(x: ParsedExport): CheckResult {
  const name = 'hash chain';
  if (x.genesis !== genesisHash(x.personId)) {
    return { id: 1, name, status: 'fail', detail: 'the genesis does not match the person id' };
  }
  const r = verifyChain(x.personId, x.events);
  if (!r.ok) {
    // V3: named in words, because it is the one failure of this check that is about a time and not a hash.
    const detail = r.reason === 'time-goes-back' ? 'time-goes-back: this event is dated before the event before it; from a log\'s first epoch on event times must never go back, and before it by no more than 5 seconds' : r.reason;
    return { id: 1, name, status: 'fail', seq: r.seq, code: r.reason, detail };
  }
  // A7: a log from before the sampler may hold events dated a little before the event before
  // them. Not a failure there (the rules that need ordered times start with the first epoch); said, with the size.
  const old = r.backSteps === 0 ? '' : `; NOTE: ${r.backSteps} event${r.backSteps === 1 ? ' is' : 's are'} dated before the event before ${r.backSteps === 1 ? 'it' : 'them'}, all before the log's first epoch (largest step ${(r.largestBackStepMicros / 1000).toFixed(3)} ms): allowed there up to 5 seconds, refused from the first epoch on`;
  return { id: 1, name, status: 'pass', detail: `${r.count} events; head ${r.head}${old}; ${x.events.some((e) => e.type === 'receipt.issued') ? CHAIN_LIMITS_WITNESSED : CHAIN_LIMITS}` };
}

/**
 * The time of the log's last event, or null for an empty log. Every time a file or a caller
 * gives for "now" must be at or after it (second look of 12/4, V12): a "now" before the log's
 * end reads the counts as if the last events had not happened, and that hid a later, lower
 * replay report.
 */
export function lastEventAt(x: Pick<ParsedExport, 'events'>): string | null {
  return x.events.length === 0 ? null : x.events[x.events.length - 1]!.at;
}

/** Which of the three times is before the log's last event, or null. */
export function clockProblem(x: ParsedExport, opts: CheckOptions = {}): { code: 'EXPORTED_BEFORE_LAST_EVENT' | 'MEASURES_NOW_BEFORE_LAST_EVENT' | 'NOW_BEFORE_LAST_EVENT'; detail: string } | null {
  ({ x, opts } = atTheCut(x, opts));
  const last = lastEventAt(x);
  if (last === null) return null;
  if (timeGoesBack(last, x.exportedAt)) return { code: 'EXPORTED_BEFORE_LAST_EVENT', detail: 'the export says it was made before its own last event' };
  if (x.measures && timeGoesBack(last, x.measures.now)) return { code: 'MEASURES_NOW_BEFORE_LAST_EVENT', detail: 'the stated counts are read at a time before the log\'s last event' };
  if (opts.now !== undefined && timeGoesBack(last, opts.now)) return { code: 'NOW_BEFORE_LAST_EVENT', detail: '--now is before the log\'s last event: the counts would leave out what happened after it' };
  return null;
}

/** What check 2 takes from the walk (the walk runs first; a walk that could not run gives nothing). */
export interface FoldsFromWalk {
  /** The kinds the verifier gives no rate for: a stated rate for one fails (A9). */
  readonly noRate?: ReadonlyMap<string, NoRateReason>;
  /** Seat events before the first epoch that the seat rule would refuse (A7): a note on the pass line. */
  readonly seatEventsBeforeEpochs?: number;
}

/** Check 2: fold the exported events with core and compare to the fold state the export carries. */
export function checkFolds(x: ParsedExport, opts: CheckOptions = {}, fromWalk: FoldsFromWalk = {}): CheckResult {
  ({ x, opts } = atTheCut(x, opts));
  const name = 'folds recompute';
  // V12: no reading of the counts at a time before the log's end.
  const clock = clockProblem(x, opts);
  if (clock !== null) return { id: 2, name, status: 'fail', code: clock.code, seq: x.events[x.events.length - 1]!.seq, detail: `${clock.code}: ${clock.detail}` };
  let state: FoldState;
  try {
    state = foldAll(x.events);
  } catch (e) {
    const seq = e instanceof FoldError ? e.seq : undefined;
    return { id: 2, name, status: 'fail', ...(seq !== undefined ? { seq } : {}), detail: `cannot fold: ${(e as Error).message}` };
  }
  const diffs: Array<{ seq: number | undefined; where: string }> = [];
  for (const fold of FOLD_NAMES) {
    const ours = state[fold] as Record<string, { lastSeq?: number }>;
    const theirs = (x.folds[fold] ?? {}) as Record<string, { lastSeq?: number }>;
    for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      // Own keys only: an inherited name (toString, constructor) is never a row.
      const a = Object.hasOwn(ours, key) ? ours[key] : undefined;
      const b = Object.hasOwn(theirs, key) ? theirs[key] : undefined;
      if (a !== undefined && b !== undefined && sameRow(a, b)) continue;
      const lastSeq = a?.lastSeq ?? b?.lastSeq;
      diffs.push({ seq: typeof lastSeq === 'number' ? lastSeq : undefined, where: `${fold}.${key}: ${a === undefined ? 'not in the events' : b === undefined ? 'missing from the export' : 'differs'}` });
    }
  }
  if (diffs.length === 0) {
    // Old exports keep their line: the T4 P5 tables are named only by a format that carries them.
    // And a file with no replay row keeps the line it had before the replays table existed.
    const names = (x.formatVersion >= 3 ? FOLD_NAMES : FOLD_NAMES.filter((f) => !(P5_TABLES as readonly string[]).includes(f)))
      .filter((f) => (f !== 'replays' && f !== 'receipts' && f !== 'restores' && f !== 'killSwitches') || Object.keys(state[f]).length > 0);
    const n = names.map((f) => `${Object.keys(state[f]).length} ${f}`).join(', ');
    // Spec 9: check 2 covers "counts recompute". Every count is a pure function of the folds.
    const stated = checkStatedMeasures(x, state, opts, fromWalk.noRate);
    if (stated !== null) return { id: 2, name, status: 'fail', code: stated.code, detail: `${stated.code}: ${stated.detail}` };
    const s = fromWalk.seatEventsBeforeEpochs ?? 0;
    const seats = s === 0 ? '' : `; NOTE: ${s} event${s === 1 ? '' : 's'} before the log's first epoch ${s === 1 ? 'was' : 'were'} written by a seat that was revoked, expired, never created or without the scope: allowed there, refused from the first epoch on`;
    return { id: 2, name, status: 'pass', detail: `${x.measures ? `${n}; the stated counts recompute` : n}${seats}` };
  }
  diffs.sort((p, q) => (p.seq ?? Infinity) - (q.seq ?? Infinity));
  const first = diffs[0]!;
  return {
    id: 2, name, status: 'fail', ...(first.seq !== undefined ? { seq: first.seq } : {}),
    detail: `${diffs.length} row(s) differ; first: ${first.where}`,
  };
}

const P5_TABLES = ['outcomes', 'silentChecks', 'epochs'] as const;

/**
 * The agent-against-agent figure for one kind and tuple at `now` (spec 6.2): core's
 * `noiseFloorOf`, so the verifier and the ledger agree by construction. It is POOLED over
 * ALL of the group's `replay.run` reports the ledger recorded in the last 90 days, whatever
 * their manifest (12/5, R2; pooled since the review of F5), and only when one of them ran
 * under the group's current manifest (the manifest of the item of its most recent ruling). Read from the folds RECOMPUTED from the events, never from the fold table
 * the file states: a floor exists only when the chain holds the report. `now` is the time
 * the counts are read at (default: the export's own time). Null without a floor, and for a
 * log core cannot fold. Whether it is large enough to count is `checkRate`'s.
 */
export function noiseFloorOf(
  x: ParsedExport, kind: Pick<KindMeasures, 'channel' | 'kind' | 'tupleHash'> & { readonly manifestHash?: string },
  state?: Pick<FoldState, 'replays' | 'rulings' | 'items'>, now: string = x.cut?.at ?? x.exportedAt,
): ReportedNoiseFloor | null {
  try {
    return coreNoiseFloorOf(state ?? foldAll(x.events), kind, now);
  } catch {
    return null;
  }
}

/**
 * Whether a stated rate is allowed, and right (R2, spec 6.2). Core's `checkRate` decides:
 * no rate without a noise floor over at least 20 items or with fewer than 20 scored checks.
 * Since 12/5 (D1) a stated rate also states the counts both figures are made of and its
 * standing against the floor ("above the floor" only past core's margin); a file that calls
 * a rate above the floor when core does not is `RATE_DIFFERS`. Returns the problem, or null.
 */
export function statedRateProblem(
  counts: RateCounts, floor: NoiseFloor | null, stated: Pick<StatedRate, 'ratePct' | 'noisePct' | 'matches' | 'scored' | 'floorAgreeAB' | 'floorItems' | 'floorRuns' | 'floorLargestRun' | 'standing' | 'drawn' | 'unscored' | 'headline' | 'lowerBoundStanding'>,
): { code: 'RATE_NOT_ALLOWED'; reason: Extract<CheckRate, { shown: false }>['reason'] } | { code: 'RATE_DIFFERS' } | null {
  const allowed = checkRate(counts, floor);
  if (!allowed.shown) return { code: 'RATE_NOT_ALLOWED', reason: allowed.reason };
  // D1 (12/5): a stated rate states its counts and where it stands against the floor, and each must be core's.
  // D2 (12/5): and its lower bound, how many drawn checks were never scored, and whether a headline rate may be printed at all.
  return allowed.ratePct === stated.ratePct && allowed.noisePct === stated.noisePct && allowed.matches === stated.matches && allowed.scored === stated.scored
    && allowed.floorAgreeAB === stated.floorAgreeAB && allowed.floorItems === stated.floorItems && allowed.floorRuns === stated.floorRuns && allowed.floorLargestRun === stated.floorLargestRun && allowed.standing === stated.standing
    && allowed.lowerBound.drawn === stated.drawn && allowed.unscored === stated.unscored && allowed.headline === stated.headline && allowed.lowerBound.standing === stated.lowerBoundStanding
    ? null : { code: 'RATE_DIFFERS' };
}

const kindId = (k: { channel?: unknown; kind?: unknown; tupleHash?: unknown }) => `${String(k.channel)}\n${String(k.kind)}\n${String(k.tupleHash)}`;
/** A kind's name for a report line: the channel and kind as core folded them, and the tuple's first 8 hex characters. */
const kindLabel = (k: Pick<KindMeasures, 'channel' | 'kind' | 'tupleHash'>) => `${k.channel}/${k.kind} ${k.tupleHash.slice(0, 8)}`;

/**
 * S2-2 (second review of F6): the manifests of the log's rulings that are NOT on this
 * verifier's list. Core counts a settling ruling the seed draws, never drawn, under one of
 * them as a miss, whatever that manifest says can be scored (it is the ledger's own word).
 * The ledger's page cannot know this list, so its rate does not carry these misses; the
 * verifier's does, and check 3 is PARTIAL for the same items.
 */
export function unacceptedManifestsOf(state: Pick<FoldState, 'rulings'>): Set<string> {
  const out = new Set<string>();
  for (const r of Object.values(state.rulings)) if (typeof r.manifestHash === 'string' && !isAcceptedManifest(r.manifestHash)) out.add(r.manifestHash);
  return out;
}

/** The counts the export states, against core's `measures` of the recomputed folds at the stated time. */
function checkStatedMeasures(
  x: ParsedExport, state: FoldState, opts: CheckOptions = {}, noRate: ReadonlyMap<string, NoRateReason> = new Map(),
): { code: string; detail: string } | null {
  const stated = x.measures;
  if (!stated) return null;
  // G2 (12/5): the manifests say which rulings an outcome could have scored (a ruling that could never be drawn is not "lost").
  const manifests = manifestsByHash(x.manifests, opts.manifests);
  const ours = measures(state, { now: stated.now, markActions: markActionsOf(x.events), manifests });
  const theirs = new Map(stated.kinds.map((k) => [kindId(k), k]));
  if (theirs.size !== stated.kinds.length) return { code: 'MEASURES_DIFFER', detail: 'a kind is stated twice' };
  for (const k of ours) {
    const t = theirs.get(kindId(k));
    if (t === undefined) return { code: 'MEASURES_DIFFER', detail: `${kindLabel(k)}: not stated` };
    if (!sameRow(k, t)) return { code: 'MEASURES_DIFFER', detail: `${kindLabel(k)}: the stated counts are not the counts of the events` };
  }
  if (ours.length !== stated.kinds.length) return { code: 'MEASURES_DIFFER', detail: `${stated.kinds.length - ours.length} stated kind(s) are not in the events` };
  // S2-2: the stated COUNTS are compared with the ledger's own reading (above: it cannot know this verifier's list). A stated RATE is
  // judged on the verifier's counts, which also hold the rulings lost under a manifest this verifier does not accept.
  const unaccepted = unacceptedManifestsOf(state);
  const mine = unaccepted.size === 0 ? ours : measures(state, { now: stated.now, markActions: markActionsOf(x.events), manifests, unacceptedManifests: unaccepted });
  for (const rate of stated.rates ?? []) {
    const k = mine.find((o) => kindId(o) === kindId(rate));
    if (!k) return { code: 'RATE_NOT_ALLOWED', detail: 'a rate is stated for a kind that is not in the events' };
    // A9: the file states a rate for a kind this verifier gives none (its own report would print "no rate" beside it).
    const refused = noRate.get(`${k.channel}\n${k.kind}`);
    if (refused !== undefined) return { code: 'RATE_NOT_ALLOWED', detail: `${kindLabel(k)}: a rate is stated for a kind this verifier gives no rate (${refused})` };
    // An abandoned check is a miss in the rate (core's `rateCounts`).
    const problem = statedRateProblem(rateCounts(k.silent), noiseFloorOf(x, k, state, stated.now), rate);
    if (problem === null) continue;
    return problem.code === 'RATE_NOT_ALLOWED'
      ? { code: problem.code, detail: `${kindLabel(k)}: a rate is stated with ${problem.reason} (${k.silent.matches + k.silent.misses} scored checks)` }
      : { code: problem.code, detail: `${kindLabel(k)}: the stated rate is not the rate of the counts` };
  }
  return null;
}

const LATER: Array<[number, string]> = [
  [4, 'every settle was allowed'],
  [5, 'nothing under the person\'s name settled; nothing held settled'],
  [6, 'misses led to stretches, returns and resets'],
];

/** What check 11 can find in one `replay.run`. Fixed words: nothing from the file is put in a line. */
export const REPLAY_FINDINGS = {
  REPLAY_COUNTS_DO_NOT_ADD_UP: 'a replay report whose counts do not add up (a count above its items, fewer than 20 turns, or the two runs further apart on the person than the turns they disagreed on)',
  REPLAY_ITEMS_OVER_CAP: 'a replay report over more turns than one run may hold',
  REPLAY_KIND_NOT_ALLOWED: 'a replay report of a kind that has no baseline',
  REPLAY_TUPLE_NOT_A_HASH: 'a replay report that does not carry one tuple hash (the ledger hashes the tuple the edge posted)',
  REPLAY_IN_FUTURE: 'a replay report dated after its own event, past the slack, or not in whole seconds',
  REPLAY_TOO_OLD: 'a replay report dated more than 30 days before its own event',
  REPLAY_MANIFEST_NOT_IN_FILE: 'a replay report under a manifest that is not among the manifests of this file (give it with --manifests)',
  REPLAY_KIND_NOT_IN_MANIFEST: 'a replay report whose manifest does not declare its kind on its channel',
  REPLAY_TUPLE_NOT_RULED: 'a replay report under a tuple that no ruling of that kind was recorded under in the 30 days before it',
  REPLAY_TOO_SOON: 'a replay report inside 6 days of the last report of the same kind and tuple',
} as const;
export type ReplayFindingCode = keyof typeof REPLAY_FINDINGS;

/**
 * What is wrong with one `replay.run` payload on its own, or null. The verifier's own
 * reading of the raw payload (it does not lean on core having refused the event): the kind,
 * the cap, the arithmetic (core's `replayArithmeticProblem`, a pure function of nine
 * numbers; since 12/5 the quarter rule is part of it), the one tuple hash, the time against the event's own (not after it past the
 * slack, not more than 30 days before it).
 */
export function replayFinding(payload: Record<string, unknown>, eventAt: string): { code: ReplayFindingCode; why?: string } | null {
  if (!(REPLAY_KINDS as readonly unknown[]).includes(payload['kind'])) return { code: 'REPLAY_KIND_NOT_ALLOWED' };
  const c = {
    items: payload['items'] as number, agreeAB: payload['agreeAB'] as number, agreePersonA: payload['agreePersonA'] as number,
    agreePersonB: payload['agreePersonB'] as number, personReplied: payload['personReplied'] as number,
    // 12/5 (R3): turns started, dropped in run A, and one-sided. A payload without them does not add up (`not-counts`).
    started: payload['started'] as number, incomplete: payload['incomplete'] as number, flagged: payload['flagged'] as number, oneSided: payload['oneSided'] as number,
  };
  const arith = replayArithmeticProblem(c);
  if (arith !== null) return { code: 'REPLAY_COUNTS_DO_NOT_ADD_UP', why: arith };
  if (c.items > REPLAY_ITEMS_MAX) return { code: 'REPLAY_ITEMS_OVER_CAP' };
  if (typeof payload['tupleHash'] !== 'string' || !HEX256.test(payload['tupleHash'])) return { code: 'REPLAY_TUPLE_NOT_A_HASH' };
  const at = payload['at'];
  if (typeof at !== 'string' || !WHOLE_SECOND.test(at) || Number.isNaN(Date.parse(at)) || !(Date.parse(at) <= Date.parse(eventAt) + REPLAY_FUTURE_SLACK_MS)) return { code: 'REPLAY_IN_FUTURE' };
  if (!(Date.parse(at) >= Date.parse(eventAt) - REPLAY_AT_MAX_AGE_MS)) return { code: 'REPLAY_TOO_OLD' };
  return null;
}

/** What the log held before a `replay.run`, as check 11 needs it: read from the events in order, by the verifier itself. */
export interface ReplayLogView {
  /** The manifests of the file (and of `--manifests`), by their own hash. */
  readonly manifests: ReadonlyMap<string, PackManifest>;
  /** Every earlier `ruling.recorded`: its tuple hash, its item's channel and kind, and its event's time. */
  readonly rulings: ReadonlyArray<{ readonly tupleHash: string; readonly channel: string; readonly kind: string; readonly atMs: number }>;
  /** The event time of the last report of the same channel, kind and tuple that this check passed, or null. */
  readonly lastAt: number | null;
}

/**
 * What is wrong with a `replay.run` against the rest of the log (review of 12/3, M1), or
 * null. The same bounds the ledger's door keeps, recomputed from the file:
 *   - the report's manifest is among the file's manifests and declares the kind on the channel;
 *   - a `ruling.recorded` of that channel and kind under that tuple hash stands earlier in
 *     the log, its event at most 30 days before the report's event;
 *   - no earlier report of the same channel, kind and tuple inside 6 days, by the events' times.
 * NOT checked here, because a file cannot show it: that the tuple's extractor version is the
 * manifest's (the log holds the tuple's hash only), and how many items the ledger knew.
 */
export function replayLogFinding(payload: Record<string, unknown>, eventAt: string, log: ReplayLogView): { code: ReplayFindingCode } | null {
  const manifest = typeof payload['manifestHash'] === 'string' ? log.manifests.get(payload['manifestHash']) : undefined;
  if (!manifest) return { code: 'REPLAY_MANIFEST_NOT_IN_FILE' };
  if (manifest.channel !== payload['channel'] || !manifest.kinds.some((k) => k.kind === payload['kind'])) return { code: 'REPLAY_KIND_NOT_IN_MANIFEST' };
  const at = Date.parse(eventAt);
  const ruled = log.rulings.some((r) => r.tupleHash === payload['tupleHash'] && r.channel === payload['channel'] && r.kind === payload['kind']
    && r.atMs <= at && r.atMs >= at - REPLAY_TUPLE_RULING_WINDOW_MS);
  if (!ruled) return { code: 'REPLAY_TUPLE_NOT_RULED' };
  if (log.lastAt !== null && !(at - log.lastAt >= REPLAY_MIN_INTERVAL_MS)) return { code: 'REPLAY_TOO_SOON' };
  return null;
}

const REPLAY_CHECK_NAME = 'replay reports add up';
/** What no check of a replay report can show (R8, 12/5), in fixed words on every line of check 11 that has a report. */
export const REPLAY_LIMIT = 'the edge chooses when to run and which run to post, so a run that was made and not posted is not seen here';

/**
 * Check 11 (spec section 9, the `replay.run` row): every baseline replay report in the log.
 * Its arithmetic (`replayFinding`), and what anchors it to the rest of the log
 * (`replayLogFinding`: its manifest, a recent ruling under its tuple, the interval). It says
 * the POOLED agreement each group's reports give, and each run that is in it. It does NOT check that the numbers are
 * true: the turns never leave the edge, so nobody but the edge can re-run a replay (design
 * F6). The figure is the edge's own report, bounded.
 */
export function checkReplays(x: ParsedExport, opts: CheckOptions = {}): CheckResult {
  ({ x, opts } = atTheCut(x, opts));
  const id = 11;
  if (!x.events.some((e) => e.type === 'replay.run')) return { id, name: REPLAY_CHECK_NAME, status: 'pass', detail: 'no replay report in this log: no noise floor, so no rate' };
  const manifests = manifestsByHash(x.manifests, opts.manifests);
  const failures: CheckFailure[] = [];
  const items = new Map<string, { channel: string; kind: string }>();
  const rulings: Array<{ tupleHash: string; channel: string; kind: string; atMs: number }> = [];
  const groups = new Map<string, { label: string; channel: string; kind: string; tupleHash: string; runs: number; started: number; dropped: number; oneSided: number; lastAt: number }>();
  let n = 0;
  for (const e of x.events) {
    const pl = e.payload;
    if (e.type === 'item.observed' && typeof pl['itemId'] === 'string') items.set(pl['itemId'], { channel: String(pl['channel']), kind: String(pl['kind']) });
    else if (e.type === 'ruling.recorded' && typeof pl['itemId'] === 'string' && typeof pl['tupleHash'] === 'string') {
      const item = items.get(pl['itemId']);
      if (item) rulings.push({ tupleHash: pl['tupleHash'], ...item, atMs: Date.parse(e.at) });
    }
    if (e.type !== 'replay.run') continue;
    n++;
    const own = replayFinding(pl, e.at);
    if (own !== null) { failures.push({ code: own.code, seq: e.seq, ...(own.why ? { why: own.why } : {}) }); continue; }
    const key = `${String(pl['channel'])}\n${String(pl['kind'])}\n${String(pl['tupleHash'])}`;
    const g = groups.get(key);
    const f = replayLogFinding(pl, e.at, { manifests, rulings, lastAt: g?.lastAt ?? null });
    if (f !== null) { failures.push({ code: f.code, seq: e.seq }); continue; }
    const run = pl as { tupleHash: string; started: number; incomplete: number; flagged: number; oneSided: number };
    const label = `${String(pl['channel'])}/${String(pl['kind'])} ${run.tupleHash.slice(0, 8)}`;
    groups.set(key, {
      label, channel: String(pl['channel']), kind: String(pl['kind']), tupleHash: run.tupleHash, runs: (g?.runs ?? 0) + 1,
      started: (g?.started ?? 0) + run.started, dropped: (g?.dropped ?? 0) + run.incomplete + run.flagged, oneSided: (g?.oneSided ?? 0) + run.oneSided, lastAt: Date.parse(e.at),
    });
  }
  if (failures.length > 0) {
    const first = failures[0]!;
    return {
      id, name: REPLAY_CHECK_NAME, status: 'fail', seq: first.seq, code: first.code, failures: failures.slice(0, FAILURES_LISTED), failureCount: failures.length,
      detail: `${failureText(first)}: ${REPLAY_FINDINGS[first.code as ReplayFindingCode]}${failures.length > 1 ? `; ${failures.length} in all` : ''}`,
    };
  }
  // R7 (12/5): the floor this line names is CORE's `noiseFloorReading` at the time the counts are read at, the same reading the rate
  // line uses: every run the ledger recorded in the 90 days before it, pooled, whatever their manifest, and only when one ran under
  // the group's current manifest. Each pooled run is printed beside the sum (review of F5, 12/5).
  const now = opts.now ?? x.exportedAt;
  let state: FoldState | null = null;
  try { state = foldAll(x.events); } catch { state = null; }
  const lines = [...groups.values()].map((g) => {
    const reading = state === null ? null : noiseFloorReading(state, { channel: g.channel, kind: g.kind, tupleHash: g.tupleHash }, now);
    const floor = reading === null ? 'no noise floor: the log cannot be folded (see check 2)'
      : reading.floor === null ? `no noise floor: ${NO_FLOOR_WORDS[reading.why]}`
        : `noise floor ${countPct(reading.floor.agreeAB, reading.floor.items)}, pooled over ${plural(reading.floor.runs, 'run')} recorded in the 90 days before ${now} (${reading.floor.runsUnderCurrentManifest} under the current manifest): ${reading.floor.pooled.map((r) => `${r.recordedAt.slice(0, 10)} ${countPct(r.agreeAB, r.items)}`).join(', ')}`;
    return `${g.label}: ${plural(g.runs, 'report')} (${g.started} turns started, ${g.dropped} dropped, ${g.oneSided} ruled by one run only and counted as disagreements); ${floor}`;
  });
  return {
    id, name: REPLAY_CHECK_NAME, status: 'pass',
    detail: `${plural(n, 'replay report')}; reported by the edge: the counts are possible, each under a tuple the log has a recent ruling for and no sooner than 6 days after the last, not re-run (the turns never leave the edge); ${REPLAY_LIMIT}; per kind and tuple: ${lines.join('; ')}`,
  };
}

/** Rows compare by canonical text; a row that cannot be canonicalized differs. */
function sameRow(a: unknown, b: unknown): boolean {
  try {
    return canonicalize(a) === canonicalize(b);
  } catch {
    return false;
  }
}

/** A check that throws is a failed check, never a crash without a report (and never a pass). */
export function guarded(id: number, name: string, run: () => CheckResult): CheckResult {
  try {
    return run();
  } catch (e) {
    return { id, name, status: 'fail', detail: `the check could not run: ${(e as Error).name}` };
  }
}

/** How many failures one check lists; the rest are counted. */
export const FAILURES_LISTED = 10;

/** One line per code: what it means. Fixed text: nothing from the file is ever put in it. */
const MEANING: Record<FindingCode, string> = {
  SEED_MISMATCH: 'the seed revealed at the close is not the one the epoch opened with (for this person and epoch)',
  SEED_REUSED: 'a seed is revealed for two epochs',
  SEED_HASH_REUSED: 'two epochs opened with the same seed hash',
  EPOCH_CLOSE_WITHOUT_OPEN: 'an epoch closes that never opened',
  DRAW_MISSING: 'the seed draws this eligible ruling and it has no check.drawn (a skipped draw)',
  KILL_SWITCH_PLAN_CONTRADICTS_LOG: 'a plan read your edge journaled contradicts the log: the plan told your edge one thing about the kill switch, and the log says the other held for the whole time that read could have been made (see the kill switch lines). The log and what the ledger told your edge cannot both be right',
  DRAW_NOT_BY_SEED: 'a check.drawn the seed does not draw',
  DRAW_NOT_ELIGIBLE: 'a ruling that can never be silent was drawn',
  DRAW_NOT_ADJACENT: 'a check.drawn does not follow its ruling.recorded directly',
  DRAW_IN_OTHER_EPOCH: 'a draw outside the epoch its ruling was recorded in',
  SILENT_VERDICT_MISSING: 'a drawn ruling has no silent verdict',
  CUT_NOT_AT_WEEK_EDGE: CUT_NOT_AT_WEEK_EDGE_MEANING,
  EPOCH_OVERDUE: 'an epoch is still open at or past the second Monday after it opened: its seed was not revealed in time, so its draws cannot be checked',
  EPOCH_CLOSED_EARLY: 'an epoch closes in the week it opened in: an epoch lasts to the end of its week, so a ledger cannot try many seeds',
  SEED_NOT_COMMITTED: 'an epoch opens with a seed hash that is not the one the epoch before it committed to',
  EPOCH_OPEN_NOT_ADJACENT: 'an epoch closed and the next event is not the opening of the next epoch',
  EPOCH_NOT_CONSECUTIVE: 'epochs are not numbered 1, 2, 3 in order',
  RULING_OUTSIDE_EPOCH: 'a ruling that could be drawn was recorded while no epoch was open, in a log that has epochs: nothing can redraw it',
  LISTED_FLAG_MISSING: 'an item under a manifest this verifier accepts does not say manifestListed while an epoch that draws is open: its rulings could not be drawn',
  ITEM_ID_NOT_DERIVED: 'an item first observed after the log\'s first epoch has an id that is not derived from its first observation\'s key',
  ITEM_ID_NOT_FROM_NONCE: 'an item whose first observation carries an edge\'s nonce has an id that is not the one that nonce gives',
  ITEM_NONCE_REUSED: 'a nonce stands on more than one item observation: a nonce makes exactly one item',
  SILENT_WITHOUT_DRAW: 'a silent verdict without a draw',
  DRAW_AFTER_ABANDON: 'a check.drawn in an epoch that was abandoned',
  OUTCOME_BEFORE_RULING: 'an outcome that is not after its ruling, by sequence or by time',
  OUTCOME_IN_FUTURE: 'an outcome observed after its own event, past the slack',
  OUTCOME_BEFORE_DUE: 'a no-reply before its ruling\'s own due time (the ruling\'s time plus the kind\'s due days), or for a kind that declares none',
  DRAW_DUE_NOT_RULINGS: 'a check.drawn whose dueAt is not its ruling\'s time plus the kind\'s due days',
  VOID_NOT_AT_CHANGE: 'a ruling.voided that does not stand directly after the item.observed that changed its item\'s content (or after another void of that same change), naming that content. A ledger voids a ruling only when its item changes, in the same request, so a void anywhere else was written at a moment the ledger chose: a voided ruling takes no outcome, and its silent check leaves the matched and missed figures',
  CHANGE_NOT_VOIDED: 'an item.observed changed an item\'s content and a ruling of that item that stood was not voided directly after it. A ledger voids every standing ruling in the request that records the change; left standing, a ruling made on content the item no longer has can still be scored, and the ledger keeps the choice of voiding it later',
  OUTCOME_NOT_IN_MANIFEST: 'the manifest does not declare this outcome on this basis for the kind',
  RULING_VOIDED: 'an outcome a voided ruling does not take',
  DRAFT_CLASS_NOT_ALLOWED: 'a draft class where none is allowed',
  CLASS_DISTANCE_MISMATCH: 'the draft class does not fit the distance',
  OUTCOME_ACTIONS_NOT_MANIFEST: 'outcomeActions are not the actions the manifest declares for this outcome',
  UNKNOWN_ITEM: 'an outcome on an item that is not its ruling\'s',
  UNKNOWN_RULING: 'an outcome on a ruling that is not in the log',
  SILENT_RULING_ON_CARD: 'a silent ruling is on a card before its outcome',
  CARD_WHILE_CHECK_HIDDEN: 'a card names a ruling of an item and observation whose silent check is still hidden (the check is not blind)',
  ONE_TAP_WITHOUT_MISMATCH: 'a one-tap card for a silent check that is not a mismatch',
  ADAPT_RULE_VERSION_UNKNOWN: 'an `adapt.started` names a version of the window\'s rule this verifier does not recompute (it holds one)',
  PATTERN_KEY_WHILE_STOPPED: 'a verdict carries a pattern key while the log says adaptation is stopped (adapt.stopped)',
  ADAPT_SWITCH_NOT_CONSECUTIVE: 'the switches of adaptation are not numbered 1, 2, 3 in order',
  SHAPED_BY_DIFFERS: 'shapedBy is not what the window of past cases gives',
  SHOWN_ACTION_DIFFERS: 'shownAction is not the action the window gives',
  GUARD_ADAPTED: 'a recommendation was adapted where a guard forbids it',
  PATTERN_KEY_NOT_ITEMS: 'the pattern key is not made from the item\'s own action and note',
  PATTERN_KEY_UNLISTED: 'a verdict carries a pattern key for an item whose manifest the ledger did not list',
  PATTERN_KEY_MISSING: 'a verdict that is due a pattern key has none, while the log says adaptation is on (after adapt.started and before adapt.stopped; in a log with neither event, after its first keyed verdict)',
  MANIFEST_MISSING: 'the pack manifest this item names is not in the export; give it with --manifests',
  FOLD_STOPPED: 'the log cannot be folded past this event (see check 2), so nothing after it was checked',
};

const NAMES: Record<WalkCheck, string> = {
  3: 'draws recompute from revealed seeds',
  8: 'every outcome follows its ruling',
  9: 'no card for a silent ruling before its outcome',
  10: 'adapted recommendations recompute',
};

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What a walk check looked at, for its line. Check 3 also says what it could not check yet. */
function scope(id: WalkCheck, w: WalkResult): { text: string; pending?: number; unverifiable?: number } {
  if (id === 8) return { text: plural(w.outcomes, 'outcome') };
  if (id === 9) return { text: `${plural(w.silentRulings, 'silent ruling')}, ${plural(w.silentCardEvents, 'card event')} naming one` };
  // A log with no keyed verdict and nothing due one keeps the line it always had.
  if (id === 10) return { text: w.patternVerdicts === 0 && w.patternFacts.due === 0 ? '0 verdicts with a pattern key' : `${plural(w.patternVerdicts, 'verdict')} with a pattern key; ${patternFactsLine(w.patternFacts)}; ${PATTERN_FACT_LIMITS}` };
  const closed = w.epochs.filter((e) => e.closed);
  const abandoned = w.epochs.filter((e) => e.abandoned !== undefined);
  const open = w.epochs.filter((e) => !e.closed && e.abandoned === undefined);
  const sum = (es: typeof closed, f: 'rulings' | 'draws') => es.reduce((n, e) => n + e[f], 0);
  if (w.epochs.length === 0) return { text: 'no epoch in this log: nothing to redraw' };
  const limits = `; ${w.hasReceipt ? DRAW_LIMITS_WITNESSED : DRAW_LIMITS}`;
  // R1: the epochs whose checks are in no match, miss or rate, and why. R2: what the seed drew that was not eligible.
  const why: Record<string, string> = { 'first-epoch': 'the first epoch: nothing before it committed its seed', 'after-abandonment': 'it follows an abandoned epoch', 'rate-changed': 'it opened at a changed rate', abandoned: 'abandoned: its drawn checks are counted as missed' };
  const out = w.leftOutEpochs.length === 0 ? null
    : `LEFT OUT of every match, miss and rate, for good: ${w.leftOutEpochs.map((e) => `epoch ${e.epoch} (${why[e.reason]})`).join(', ')}`;
  const reasons = (Object.keys(w.notEligible) as Array<keyof typeof w.notEligible>).sort().map((r) => `${w.notEligible[r]} ${r}`);
  const drawsLine = `of ${plural(w.seedDraws, 'ruling')} the seeds draw, ${reasons.length === 0 ? 'none was' : `not eligible: ${reasons.join(', ')}`}${reasons.length === 0 ? ' not eligible' : ''}`;
  const parts = [`${plural(closed.length, 'closed epoch')} redrawn: ${plural(sum(closed, 'rulings'), 'ruling')}, ${plural(sum(closed, 'draws'), 'draw')}`];
  if (w.zeroRateEpochs > 0) parts.push(`${plural(w.zeroRateEpochs, 'epoch')} opened at rate 0: nothing is drawn in ${w.zeroRateEpochs === 1 ? 'it' : 'them'}`);
  let pending: number | undefined;
  if (open.length > 0) {
    pending = sum(open, 'rulings');
    parts.push(`NOT YET CHECKABLE: epoch ${open.map((e) => e.epoch).join(', ')} is open, its seed is not revealed: ${plural(pending, 'ruling')}, ${plural(sum(open, 'draws'), 'draw')} not checked; its checks are in no match, miss or rate until it closes`);
  }
  // An abandoned epoch is never passed as checked: it is named, with why, and what it leaves unchecked for good.
  let unverifiable: number | undefined;
  for (const e of abandoned) {
    unverifiable = (unverifiable ?? 0) + e.rulings;
    parts.push(`epoch ${e.epoch} not verifiable: abandoned (${e.abandoned}): ${plural(e.rulings, 'ruling')}, ${plural(e.draws, 'draw')} can never be redrawn; its checks are left out of every count`);
  }
  if (w.rulingsOutsideEpochs > 0) parts.push(`${plural(w.rulingsOutsideEpochs, 'ruling')} outside any epoch`);
  parts.push(drawsLine);
  if (out !== null) parts.push(out);
  // The edge as witness (decision 4): named only when there is one, so the line of a log with no receipt is the line it was.
  if (w.drawnBeforeFirstReceipt > 0) parts.push(`${plural(w.drawnBeforeFirstReceipt, 'check')} drawn before this log's first receipt: in no match, miss or headline rate, for good, and counted as missed in the lower bound`);
  return { text: `${parts.join('; ')}${limits}`, ...(pending !== undefined ? { pending } : {}), ...(unverifiable !== undefined ? { unverifiable } : {}) };
}

/**
 * What check 10 does not prove (A2, 12/5), on every line of it. The facts a pattern key and a
 * window are made from (an invitation's mutual-connection fact, its sender) are written into
 * the log by the ledger, from what the edge sent. Nothing the edge holds binds them: there is
 * no secret in a hash of them, and the ledger can hash the log again. So a ledger could
 * drop or change a fact, and with it move a case out of a window, and check 10 would still
 * recompute. Binding them needs a receipt held by the edge (batch F7, not built). Until
 * then this check COUNTS what a ledger could have done with them (the items that state no
 * fact, the sender buckets on more than one item, the cases the one-per-sender rule leaves
 * out, the switch events), and is PARTIAL when a card was shown adapted that would have
 * shown the evidence had those facts been otherwise, or when adaptation was switched more
 * than once on and once off (after the review of F6: A-1, A-2, A-4; it was a flat tenth).
 */
export const PATTERN_FACT_LIMITS = 'this shows every shown-first action follows from the pattern facts in the log (the mutual-connection fact, the sender, the note). It does NOT show those facts are what the edge sent: the ledger writes them and nothing the edge holds binds them yet (that needs an edge-held receipt)';
/** A2, A-1, A-2, A-4: what the ledger wrote of the pattern facts while adaptation was on, and what could have been done with them, as clauses of check 10's line. Always printed. */
export function patternFactsLine(f: WalkResult['patternFacts']): string {
  const facts = f.due === 0 ? 'no listed, settled invitation or follower was ruled while adaptation was on'
    : `of ${plural(f.due, 'listed, settled invitation or follower verdict')} while adaptation was on, ${f.noMutuals} state no mutual-connection fact and ${f.noSender} state no sender bucket (each is in no window)`;
  return `${plural(f.switches, 'switch event')}, and ${plural(f.stoppedNotRobust, 'adapted verdict')} would show the evidence had the rulings made while adaptation was stopped counted as agreeing; ${facts}; `
    + `${plural(f.repeatSenders, 'sender bucket')} on more than one item, and the one-per-sender rule leaves out ${plural(f.casesMerged, 'decided case')}; ${plural(f.notRobust, 'adapted verdict')} would show the evidence had those facts been otherwise; `
    // A2-2 (second review of F6), printed and never partial (each needs the edge-held receipt, F7, to be more than the ledger's word).
    + `${plural(f.adapted, 'adapted verdict')} in all, each resting on its contrary cases coming from different sender buckets; `
    + `up to ${plural(f.otherKey, 'ruling')} of an adapted card's kind and action under another key, unlisted or not decided are in no window of its key, and ${plural(f.otherKeyNotRobust, 'adapted verdict')} would show the evidence had they counted as agreeing`;
}

const failureText = (f: CheckFailure) => `${f.code} at seq ${f.seq}${f.seqs?.length ? ` (with seq ${f.seqs.join(', ')})` : ''}${f.why ? ` [${f.why}]` : ''}`;

/**
 * The clause of `DRAWS_LOST_TO_TIMING` about receipts. Said only of a log that holds one:
 * in a log with none no ruling is ever lost that way, and the sentence is the one it was
 * before receipts existed.
 */
const LOST_TO_RECEIPT = ', or its item was not sent after a receipt that covers the epoch\'s seed';
const lostToTimingText = (hasReceipt: boolean) => `in one epoch, for one kind, more than a tenth of the rulings the seed draws were never drawn because the ruling is dated more than 24 hours after its item, or its item does not say its manifest is listed${hasReceipt ? LOST_TO_RECEIPT : ''}, or the same seat had ruled the same observation just before; each is the ledger's or the edge's own doing. Each ruling lost that way is counted as MISSED in the rate (the week's other checks count as what they are)`;

/**
 * What the counts say of the checks drawn before a log's first receipt, for the sentence of
 * `CHECKS_BEFORE_FIRST_RECEIPT`: how many there are (`drawn`, every one, whatever its epoch
 * and whatever became of it: the number that makes the log PARTIAL, from the day there is
 * one), how many of them the counts put in a LOWER BOUND as missed (`inBound`: core's
 * `silent.drawnBeforeReceipt`, those of a closed epoch that is otherwise vouched for and
 * that are no longer open), and whether any rate is printed at all. Null: the counts could
 * not be read (then the sentence says only what is always true).
 */
export interface BeforeFirstReceipt { readonly drawn: number; readonly inBound: number; readonly rateShown: boolean }
function beforeFirstReceiptText(b: BeforeFirstReceipt | null): string {
  const lead = 'checks were drawn before this log\'s first receipt, when nobody outside the ledger held a hash of the log, so a ledger could write its first receipt after a bad stretch and show only what came after';
  const tail = 'Whatever check 7 says, this log is not a full pass';
  if (b === null) return `${lead}. None of them is in a match, a miss or a headline rate. ${tail}`;
  const rest = b.drawn - b.inBound;
  const bound = b.inBound === 0 ? 'None of them is counted in a lower bound'
    : `${b.inBound} of them ${b.inBound === 1 ? 'is' : 'are'} counted as missed in a lower bound${b.rateShown ? ' (printed with the rates below)' : ' (no rate is printed for this log, so it is not shown)'}`;
  const other = rest === 0 ? '' : `; ${b.inBound === 0 ? 'all' : 'the other'} ${rest} ${rest === 1 ? 'is' : 'are'} in no rate at all (the epoch is not vouched for, or has not closed, or the check is still open)`;
  return `${lead}. None of them is in a match, a miss or a headline rate. ${bound}${other}. ${tail}`;
}

/** What a partial reason means, in fixed words. `DRAWS_LOST_TO_TIMING` here is the sentence for a log with no receipt (`partialMeaning`). */
const PARTIAL_MEANING: Record<PartialCode, string> = {
  EPOCH_ABANDONED: 'an epoch was abandoned: its seed is never revealed, so its draws can never be redone, and a ledger that may abandon an epoch may choose which weeks are checked. The checks drawn in it are counted as missed in the rate, and those of the epoch after it are left out of every rate',
  ABANDONED_WITH_DRAWN_CHECKS: 'the abandoned epoch held drawn checks; nobody can tell whether a bad week was dropped this way, so the rate counts each of them as MISSED, for good, whatever its outcome was',
  OPENED_AFTER_ABANDONMENT: 'an epoch opened right after an abandoned one, so its seed is the first of a chain again: a ledger could abandon epochs until it holds a seed it likes. Its checks are left out of every rate',
  SEED_CHAIN_RESTARTED: 'an epoch opened after an abandoned one with a seed hash that epoch did not commit to: a new seed chain, made when the epochs before it were already known',
  RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH: 'a ruling that could be drawn was recorded while no epoch was open, after an abandonment: nothing can redraw it',
  RATE_ZERO_AFTER_SAMPLING: 'an epoch opened at rate 0 after the log had an epoch that draws: nothing in it is checked',
  DRAWS_LOST_TO_TIMING: lostToTimingText(false),
  UNLISTED_MANIFEST_IN_DRAWING_EPOCH: 'an item of a kind that can be drawn was observed under a manifest that is not on this verifier\'s list (see the manifest lines) while an epoch that draws was open. Each settling ruling the seed draws on such an item that was never drawn is counted as MISSED in the rate printed here, whatever that manifest says can be scored (the ledger\'s own page cannot know this list, and does not count them)',
  DRAWS_KEPT_IN_VIEW: 'more than a tenth of the rulings the seeds draw were not eligible because their item was already in view (on an open card, or ruled before on the same observation). A thread that keeps growing looks like this honestly, so nothing is counted as missed; but an edge could post a throwaway observation first to open a card, and so keep the real ruling out of the sample',
  RATE_CHANGED_MORE_THAN_ONCE: 'the rate changed more than once in this log. Each change leaves its week out of every rate, so a ledger that changed the rate at the opening of the weeks it expected to go badly could choose which weeks count',
  ADAPTED_ON_UNBOUND_FACTS: 'a card was shown adapted, and it would have shown the evidence had the pattern facts been otherwise: with the one-per-sender rule not applied, or with every invitation or follower that stated no fact counted as a case that agreed. Those facts are the ledger\'s own words and nothing the edge holds binds them, so a ledger could merge senders into one bucket, or drop a fact, to flip a card',
  ADAPT_SWITCHED_OFTEN: 'a card was shown adapted, and it would have shown the evidence had the invitation and follower rulings made while the log said adaptation was stopped counted as cases that agreed. A ruling made while it is stopped has no pattern key and is in no window, so a ledger could switch adaptation off and on around the rulings it wants left out',
  SCORED_UNDER_UNLISTED_MANIFEST: 'a check was scored under a manifest that is not on this verifier\'s list (see the manifest lines): what counts as a match was the ledger\'s own word. No rate is given for that kind',
  CHECKS_BEFORE_FIRST_RECEIPT: beforeFirstReceiptText(null),
  KILL_SWITCH_KEPT_DRAWS: 'more than a tenth of the rulings the seeds draw were not eligible because a kill switch covered their channel when they were recorded. A stop keeps the rulings of a sweep that was already running out of the sample; this many is more than one sweep usually holds. Nothing is counted as missed. Check the windows (the kill switch lines) against the stops you made. A receipts file from an edge that journals its plan reads settles this exactly, and this rule is then not used',
  KILL_SWITCH_WINDOWS_REPEATED: 'more than one stop window in one epoch holds writes from your edge. Each stop that catches a sweep in flight holds that sweep\'s writes, so two stops in a week can read like this; so can stops opened around your sweeps. Check the windows (the kill switch lines) against the stops you made. A receipts file from an edge that journals its plan reads settles this exactly, and this rule is then not used',
  KILL_SWITCH_WINDOW_UNSEEN: 'a stop kept rulings the seeds draw out of the sample, and no plan read your edge journaled saw that stop while it stood. A stop you made and lifted before your next sweep read its plan reads like this; so does one written around a sweep while your edge was told everything was running. Nothing is counted as missed. Check the window (the kill switch lines) against the stops you made',
  KILL_SWITCH_SEAT_WRITES: `your edge wrote on a channel while the log says it was stopped: either a sweep whose own plan read (in your receipts file) said it was stopped, or, where no plan read is journaled, more than ${KILL_SWITCH_GRACE_MS / 60_000} minutes after the stop began (see the kill switch lines). An edge that knows the switch stops at its plan read, so this is an edge built before the switch, or a stop in the log that the plan did not tell your edge about`,
};

/** A partial reason's meaning for THIS log: the receipt clause of `DRAWS_LOST_TO_TIMING` only where the log holds a receipt. */
export function partialMeaning(code: PartialCode, w: Pick<WalkResult, 'hasReceipt'>, before: BeforeFirstReceipt | null = null): string {
  if (code === 'CHECKS_BEFORE_FIRST_RECEIPT') return beforeFirstReceiptText(before);
  return code === 'DRAWS_LOST_TO_TIMING' ? lostToTimingText(w.hasReceipt) : PARTIAL_MEANING[code];
}

/** What a partial reason counts. */
export const PARTIAL_COUNTS: Record<PartialCode, string> = {
  EPOCH_ABANDONED: 'epoch',
  ABANDONED_WITH_DRAWN_CHECKS: 'check',
  OPENED_AFTER_ABANDONMENT: 'epoch',
  SEED_CHAIN_RESTARTED: 'epoch',
  RULED_AFTER_ABANDONMENT_OUTSIDE_EPOCH: 'ruling',
  RATE_ZERO_AFTER_SAMPLING: 'epoch',
  DRAWS_LOST_TO_TIMING: 'ruling',
  UNLISTED_MANIFEST_IN_DRAWING_EPOCH: 'item observation',
  DRAWS_KEPT_IN_VIEW: 'ruling',
  RATE_CHANGED_MORE_THAN_ONCE: 'epoch',
  ADAPTED_ON_UNBOUND_FACTS: 'verdict',
  ADAPT_SWITCHED_OFTEN: 'verdict',
  SCORED_UNDER_UNLISTED_MANIFEST: 'check',
  CHECKS_BEFORE_FIRST_RECEIPT: 'check',
  KILL_SWITCH_SEAT_WRITES: 'seat write',
  KILL_SWITCH_KEPT_DRAWS: 'ruling',
  KILL_SWITCH_WINDOWS_REPEATED: 'window',
  KILL_SWITCH_WINDOW_UNSEEN: 'ruling',
};

/**
 * What check 3 does not prove, stated on every line of it that has an epoch (second round of
 * 12/4, A3; like `CHAIN_LIMITS` for check 1). The ledger makes every seed and every item id
 * and writes every event. Check 3 shows they fit together. It cannot show WHEN they were
 * made: a ledger could make a log again from the start, trying seeds and item ids until the
 * draws fall where it wants, and the result passes. Two things outside the ledger would end
 * that: a head receipt held by someone else (check 7), and the edge committing to an item
 * before the ledger sees it (its nonce). This sentence is said of a log that holds NO receipt,
 * which has neither (piece 7 reworded its end: "None of this is closed in this version" was
 * no longer true once check 7 shipped).
 */
export const DRAW_LIMITS = 'this shows the seeds, the item ids and the draws are consistent with the log. It does NOT show they were fixed before the rulings they decide: item ids are chosen by the ledger, so which items are drawn is not yet bound (that needs a commitment from the edge), and without a head receipt held outside the ledger (check 7) a seed is not proven to be older than the rulings of its week. Event times are the ledger\'s own word too, and they decide which rulings can be drawn (one dated more than 24 hours after its item never is). This log holds no receipt, so none of this is closed for it. In a log whose ledger gives your edge receipts, part of it is, and only with your edge\'s receipts file (check 7)';

/**
 * The same, for a log that HOLDS receipts. Two rules of the log now bear on it: an item whose
 * first observation carries an edge's nonce has the id that nonce gives (so the ledger did not
 * name it), and a ruling is drawn only when its item was sent after a receipt that covers its
 * epoch's seed. Both rest on the receipts being ones the person's edge really held, which
 * only check 7 with the edge's receipts file can say. (A log with no receipt keeps the
 * sentence above, word for word.)
 */
export const DRAW_LIMITS_WITNESSED = 'this shows the seeds, the item ids and the draws are consistent with the log. It does NOT by itself show they were fixed before the rulings they decide. This log holds receipts: an item whose id an edge\'s nonce made was not named by the ledger, and a ruling is drawn only when its item was sent after a receipt that covers its epoch\'s seed. Both rest on those receipts being ones your edge really held, which is check 7\'s question and needs your edge\'s receipts file; without it they are the ledger\'s own word. Event times are the ledger\'s own word too, and they decide which rulings can be drawn (one dated more than 24 hours after its item never is): this check does not compare them with your edge\'s clock. Check 7 does, and only with your edge\'s receipts file';

/** The result of one of the walk's checks: its findings, a PARTIAL that says what it cannot stand behind, or a pass that says what was looked at. */
function walkCheck(id: WalkCheck, w: WalkResult, before: BeforeFirstReceipt | null = null): CheckResult {
  const name = NAMES[id];
  const found: Finding[] = w.findings.filter((f) => f.check === id);
  // A log core refuses cannot pass a check: what comes after the refusal was never looked at.
  if (w.stoppedAt !== null) found.push({ check: id, code: 'FOLD_STOPPED', seq: w.stoppedAt });
  const s = scope(id, w);
  const counts = { ...(s.pending !== undefined ? { pending: s.pending } : {}), ...(s.unverifiable !== undefined ? { unverifiable: s.unverifiable } : {}) };
  const notes = w.partials.filter((p) => p.check === id);
  if (found.length === 0 && notes.length > 0) {
    // V8: one line per reason's code: the first event, and how many checks in all.
    const byCode = new Map<PartialCode, { code: PartialCode; seq: number; count: number }>();
    for (const p of notes) {
      const have = byCode.get(p.code);
      if (have) have.count += p.count; else byCode.set(p.code, { code: p.code, seq: p.seq, count: p.count });
    }
    const list = [...byCode.values()];
    const why = list.map((p) => `${p.code} at seq ${p.seq} (${plural(p.count, PARTIAL_COUNTS[p.code])}): ${partialMeaning(p.code, w, before)}`).join('; ');
    return { id, name, status: 'partial', seq: list[0]!.seq, code: list[0]!.code, partials: list, ...counts, detail: `${why}; ${s.text}` };
  }
  if (found.length === 0) return { id, name, status: 'pass', ...counts, detail: s.text };
  const failures = found.slice(0, FAILURES_LISTED).map(({ code, seq, seqs, why }): CheckFailure => ({ code, seq, ...(seqs ? { seqs } : {}), ...(why ? { why } : {}) }));
  const first = failures[0]!;
  const more = found.length > 1 ? `; ${found.length} in all: ${failures.map(failureText).join('; ')}${found.length > failures.length ? '; ...' : ''}` : '';
  return {
    id, name, status: 'fail', seq: first.seq, code: first.code, failures, failureCount: found.length,
    ...counts,
    detail: `${failureText(first)}: ${MEANING[first.code as FindingCode]}${more}`,
  };
}

/** Everything one run gives: the checks, and what the walk found that the report prints beside them. */
export interface Verification {
  checks: CheckResult[];
  /** 0.20.0: the kill switch's windows for the report (null: the log holds no kill-switch event), with the plan reads when a file has them. */
  killSwitch: KillSwitchReport | null;
  /** The kinds the verifier gives no rate for, keyed `channel\nkind` (V5, V6). */
  noRate: Map<string, NoRateReason>;
  /** Every manifest the log's items name (V5). */
  manifests: ManifestReport[];
  /**
   * The edge as witness, piece 5b: what check 7 found against the receipts file(s) that changes a count (what the edge
   * sent and the ledger did not take; what rests on something no file vouches for). Null without a usable file, or when
   * nothing was found: the counts are then exactly what they were. The verifier's own input to core's `measures`; check 2
   * still compares the export's stated counts WITHOUT it (the ledger's page never has it).
   */
  pricing: WitnessPricing | null;
  /**
   * Piece 5e: where the counts are read. With a usable receipts file whose newest receipt stands in the log: that receipt
   * (the counts are core's `measures` over core's fold of the log up to it, at its own time; what stands after it is in no
   * count). Null without one: the counts are the whole log's, at `--now` or the export's own time, as they always were.
   */
  countLine: CountLine | null;
  /** Piece 6: for a CUT export (format 5), what the receipts files say of how old the cut is (`cut.ts`). Null for a whole export. */
  cutAge: CutAge | null;
}

/**
 * The kill switch, with the plan reads (0.20.0; `killswitch.ts`). Without a plan read in any receipts file: the walk's rules
 * stand and this only reports. With one: the guesswork rules (`KILL_SWITCH_KEPT_DRAWS`, `KILL_SWITCH_WINDOWS_REPEATED`, the
 * grace for `KILL_SWITCH_SEAT_WRITES`) are replaced on the walk's result by the exact ones, and the report says what each
 * window was (seen, and what it kept out).
 */
function killSwitchWithPlanReads(x: ParsedExport, opts: CheckOptions, w: WalkResult): KillSwitchReport | null {
  const ks = killSwitchReport(x.events);
  if (ks === null) return null;
  const files = opts.receipts === undefined ? [] : Array.isArray(opts.receipts) ? opts.receipts as readonly ReceiptsFile[] : [opts.receipts as ReceiptsFile];
  const pr = planReadCheck(x.events, files, ks.windows, w.killSwitchKept);
  if (pr.reads === 0) return ks;
  const guesses: readonly string[] = ['KILL_SWITCH_KEPT_DRAWS', 'KILL_SWITCH_WINDOWS_REPEATED', 'KILL_SWITCH_SEAT_WRITES'];
  w.partials = w.partials.filter((p) => !guesses.includes(p.code));
  if (pr.lateWrites > 0) w.partials.push({ check: 3, code: 'KILL_SWITCH_SEAT_WRITES', seq: pr.firstLateSeq!, count: pr.lateWrites });
  for (const u of pr.unseen) w.partials.push({ check: 3, code: 'KILL_SWITCH_WINDOW_UNSEEN', seq: u.onSeq, count: u.kept });
  for (const c of pr.contradictions) w.findings.push({ check: 3, code: 'KILL_SWITCH_PLAN_CONTRADICTS_LOG', seq: c.seq, why: c.why });
  // Mixed installs (#12269 fix round 1): an install that journals no plan read keeps the two guesses, over what IT did only.
  if (pr.firstUncoveredKeptSeq !== null && pr.uncoveredKept >= LOST_DRAWS_MIN && pr.uncoveredKept * 100 > w.seedDraws * LOST_DRAWS_MAX_SHARE_PCT) {
    w.partials.push({ check: 3, code: 'KILL_SWITCH_KEPT_DRAWS', seq: pr.firstUncoveredKeptSeq, count: pr.uncoveredKept });
  }
  for (const x of pr.uncoveredRepeated) w.partials.push({ check: 3, code: 'KILL_SWITCH_WINDOWS_REPEATED', seq: x.secondOnSeq, count: x.windows });
  w.findings.sort((a, b) => a.seq - b.seq);
  return {
    ...ks,
    windows: ks.windows.map((win, i) => ({ ...win, seen: pr.seen[i]!, keptDraws: pr.kept[i]! })),
    // The guesses are made only over installs with no plan read.
    repeated: pr.uncoveredRepeated, seatWritesAfterGrace: pr.lateWrites, firstAfterGraceSeq: pr.firstLateSeq,
    planReads: pr.reads,
  };
}

export function runVerification(x: ParsedExport, opts: CheckOptions = {}): Verification {
  ({ x, opts } = atTheCut(x, opts));
  let w: WalkResult | null = null;
  let ks: KillSwitchReport | null = null;
  const theWalk = () => {
    if (w !== null) return w;
    w = walk(x.personId, x.events, { manifests: manifestsByHash(x.manifests, opts.manifests), exportedAt: x.exportedAt });
    // 0.20.0, the plan reads: with a receipts file whose edge journals its plan reads, check 3's kill-switch rules are exact.
    ks = killSwitchWithPlanReads(x, opts, w);
    // Piece 6: a cut export ends at a week's edge, or it was cut mid-week (check 3).
    const edge = x.cut === undefined ? null : cutEdgeProblem(x.events);
    if (edge !== null) { w.findings.push({ check: 3, code: 'CUT_NOT_AT_WEEK_EDGE', seq: edge.seq, why: edge.why }); w.findings.sort((a, b) => a.seq - b.seq); }
    return w;
  };
  // Check 7, run once: check 3's sentence about the checks drawn before the first receipt reads the same counts the report prints.
  let seen: WitnessRun | null = null;
  const theWitness = (): WitnessRun => {
    if (seen !== null) return seen;
    const done = theWalk();
    // Core's fold of the whole log, for what step 7i prices. A log core cannot fold prices nothing (check 2 fails on it).
    let state: FoldState | undefined;
    try { state = foldAll(x.events); } catch { state = undefined; }
    seen = runWitness(x, opts.receipts ?? null, {
      ...(opts.allInstalls === true ? { allInstalls: true } : {}), ...(opts.noReceipts === true ? { noReceipts: true } : {}), anchoring: done.anchoring, notBlind: done.notBlind, ...(state !== undefined ? { state } : {}), manifests: manifestsByHash(x.manifests, opts.manifests),
      // Piece 6: a cut export. Only the manifests the PERSON gave may widen how long a card can hold a cut, never the export's own.
      ...(x.cut !== undefined ? { cutFile: true as const, ...(opts.manifests !== undefined ? { givenManifests: opts.manifests } : {}) } : {}),
    });
    return seen;
  };
  const pricingOrNull = (): WitnessPricing | null => { try { return theWitness().pricing; } catch { return null; } };
  const countLineOrNull = (): CountLine | null => { try { return theWitness().countLine; } catch { return null; } };
  // A check 7 that could not run bounds nothing: a cut file is then not bounded (it fails closed, as check 7 itself does).
  const cutAgeOrNull = (): CutAge | null => { if (x.cut === undefined) return null; try { return theWitness().age; } catch { return null; } };
  // The sentence of `CHECKS_BEFORE_FIRST_RECEIPT` says what the counts do with those checks: read from the same counts the report prints.
  const beforeOf = (done: WalkResult): BeforeFirstReceipt | null => {
    if (done.drawnBeforeFirstReceipt === 0) return null;
    const m = measuresReport(x, opts, done.noRate, pricingOrNull(), countLineOrNull());
    if (m === null) return null;
    return { drawn: done.drawnBeforeFirstReceipt, inBound: m.kinds.reduce((n, k) => n + (k.silent.drawnBeforeReceipt ?? 0), 0), rateShown: m.kinds.some((k) => k.rate.shown) };
  };
  const walked = (id: WalkCheck) => guarded(id, NAMES[id], () => { const done = theWalk(); return walkCheck(id, done, id === 3 ? beforeOf(done) : null); });
  // A9: check 2 needs what the walk found (the kinds with no rate). A walk that throws gives it
  // nothing here, and fails its own checks below (`guarded`).
  let fromWalk: FoldsFromWalk = {};
  try { const done = theWalk(); fromWalk = { noRate: done.noRate, seatEventsBeforeEpochs: done.seatEventsBeforeEpochs }; } catch { fromWalk = {}; }
  const checks = [
    guarded(1, 'hash chain', () => checkChain(x, cutAgeOrNull())),
    guarded(2, 'folds recompute', () => checkFolds(x, opts, fromWalk)),
    walked(3),
    ...LATER.map(([id, name]): CheckResult => ({ id, name, status: 'not-in-this-version' })),
    // Fail closed, as before check 7 read the events itself: a walk that throws fails check 7 with the walk's own checks.
    guarded(7, WITNESS_CHECK_NAME, () => theWitness().check),
    walked(8), walked(9), walked(10),
    guarded(11, REPLAY_CHECK_NAME, () => checkReplays(x, opts)),
  ];
  const done = w as WalkResult | null;
  return { checks, noRate: done?.noRate ?? new Map(), manifests: done?.manifests ?? [], pricing: pricingOrNull(), countLine: countLineOrNull(), cutAge: cutAgeOrNull(),
    killSwitch: done === null ? killSwitchReport(x.events) : ks };
}

export function runChecks(x: ParsedExport, opts: CheckOptions = {}): CheckResult[] {
  return runVerification(x, opts).checks;
}

/** Core's rate, or the verifier's own refusal of one (V5, V6): then no number, whatever the counts are. */
export type ReportRate = CheckRate | { readonly shown: false; readonly reason: NoRateReason; readonly scored: number; readonly needed: number };

export interface MeasuresReport {
  /** The time the counts are read at. */
  now: string;
  /** The log holds a receipt (`receipt.issued`). Present only then: the counts' words that name receipts are printed only for such a log. */
  witnessed?: true;
  /**
   * Piece 5e, only with a usable receipts file whose newest receipt stands in the log: the counts are read AT THAT RECEIPT
   * (`now` is its own time): its `seq`, how many events stand after it (in no count), and whether a `--now` that was given
   * was set aside for it.
   */
  readAt?: { seq: number; eventsAfter: number; nowSetAside?: true };
  /**
   * Piece 6, a CUT export only. `seq`: the file's last event; with no receipts file the counts are read at ITS time
   * (`now`), and a `--now` that was given is set aside. `awaiting`: the checks that differ and wait for the person's
   * answer in this file, over every kind; `weeks`: how many weeks before the cut they were drawn in (from the oldest of
   * them to the file's last week). In the last weeks before a cut an agreement is a match at once and a difference is a
   * miss only when the person answers, and that answer may stand after the cut: so the report prints each kind's LOWER
   * BOUND first, then this count, then the headline rate.
   */
  cut?: { seq: number; awaiting: number; weeks: number; nowSetAside?: true };
  /** `noFloor`: why the kind and tuple has no noise floor at `now` (core's reading; R2 and R10, 12/5), when it has none. */
  kinds: Array<KindMeasures & { rate: ReportRate; noFloor?: NoFloorReason }>;
}

/**
 * The counts of spec section 6, printed by the verifier from the events alone (core's
 * `measures`), with whether a rate may be shown (`checkRate`). Null for a log core cannot
 * fold, for a `now` that is not a timestamp, and (V12) for a `now` before the log's last
 * event. `noRate`: the kinds the walk found no rate may be given for (V5, V6). `pricing` (piece 5b): what check 7 found
 * against the receipts file(s) that changes a count (`Verification.pricing`); null or absent: the counts are the log's alone.
 * `line` (piece 5e; named the count line since piece 6a, where "cut" came to mean the cut export): THE TAIL IS IN NO COUNT. With it the events folded are those up to the newest receipt the receipts
 * files hold, and the time the counts are read at is that receipt's own (never `--now`, never the export's: both lie after
 * it, and would age a check, or close a quick check's turn, on the strength of time in which nothing is bound). It is the
 * same `measures`, the same fold and the same pricing input: no second way of counting.
 */
export function measuresReport(
  x: ParsedExport, opts: CheckOptions = {}, noRate: ReadonlyMap<string, NoRateReason> = new Map(), pricing: WitnessPricing | null = null, line: CountLine | null = null,
): MeasuresReport | null {
  const read = atTheCut(x, opts);
  ({ x, opts } = read);
  const now = line !== null ? line.at : opts.now ?? x.exportedAt;
  if (!TIMESTAMP.test(now)) return null;
  if (clockProblem(x, opts) !== null) return null;
  try {
    const state = foldAll(line !== null ? x.events.slice(0, line.count) : x.events);
    const kinds = measures(state, { now, markActions: markActionsOf(x.events), manifests: manifestsByHash(x.manifests, opts.manifests), unacceptedManifests: unacceptedManifestsOf(state), ...(pricing !== null ? { witness: pricing } : {}) });
    const readAt = line === null ? {} : { readAt: { seq: line.seq, eventsAfter: x.events.length - line.count, ...(opts.now !== undefined || read.nowSetAside ? { nowSetAside: true as const } : {}) } };
    let cutLead = {};
    if (x.cut !== undefined) {
      const waiting = Object.values(state.silentChecks).filter((k) => silentStatus(state, k, now) === 'awaiting-answer');
      const lastWeek = Object.values(state.epochs).reduce((n, e) => Math.max(n, e.epoch), 0);
      const weeks = waiting.length === 0 ? 0 : Math.max(1, lastWeek - Math.min(...waiting.map((k) => k.epoch)) + 1);
      cutLead = { cut: { seq: x.cut.seq, awaiting: waiting.length, weeks, ...(read.nowSetAside && line === null ? { nowSetAside: true as const } : {}) } };
    }
    return { now, ...(Object.keys(state.receipts).length > 0 ? { witnessed: true as const } : {}), ...readAt, ...cutLead, kinds: kinds.map((k) => {
      const reading = noiseFloorReading(state, k, now);
      const rate = checkRate(rateCounts(k.silent), reading.floor);
      const refused = noRate.get(`${k.channel}\n${k.kind}`);
      return {
        ...k, rate: refused === undefined ? rate : { shown: false as const, reason: refused, scored: k.silent.matches + k.silent.misses, needed: MIN_SCORED_CHECKS },
        ...(reading.floor === null ? { noFloor: reading.why } : {}),
      };
    }) };
  } catch {
    return null;
  }
}

/** True only when every implemented check PASSES: none failed, and none is partial (V8). */
export function allImplementedPass(results: readonly CheckResult[]): boolean {
  return results.every((r) => r.status !== 'fail' && r.status !== 'partial') && results.some((r) => r.status === 'pass');
}

/** True when no check failed and at least one is partial: not a pass, and not a failure of the log's rules. */
export function anyPartial(results: readonly CheckResult[]): boolean {
  return results.every((r) => r.status !== 'fail') && results.some((r) => r.status === 'partial');
}
