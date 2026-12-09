import { z } from 'zod';
import { HEX256 } from './hash.ts';
import { CHANNELS, SEGMENT, UUID } from './ids.ts';
import { TIMESTAMP, Tuple, WHOLE_SECOND, Witness, type PackManifest } from './wire.ts';

/**
 * T4 P5, piece I: the baseline replay's report (spec `2026-12-03-t4-p5-outcomes-spec.md`,
 * section 8, F12; DESIGN-RULES R2 and section 1a). The edge runs its extractor and its ruler
 * TWICE over turns of conversations it already holds, where what the person did is already
 * known, and posts COUNTS only: how many turns, on how many the two runs gave the same
 * would-be action, and on how many each run's action matched what the person did. No text,
 * no length, no hash of text, no item id: nobody but the edge can re-run it (design F6).
 *
 * What anchors a report (changed after the security review of 12/3, M1). The numbers are
 * the edge's own claim, and the ledger cannot check that they are true. It bounds what a
 * claim can be:
 *   - the report carries the TUPLE itself (the object a ruling carries), not a hash the edge
 *     picked: the ledger hashes it, requires its extractor version to be the registered
 *     manifest's, and requires that the person's log holds a `ruling.recorded` of that kind
 *     under that tuple from the last 30 days (`REPLAY_TUPLE_RULING_WINDOW_MS`). A floor
 *     cannot be made for a tuple nothing was ever ruled under;
 *   - one run in 6 days per channel, kind and tuple, by the ledger's own clock
 *     (`REPLAY_MIN_INTERVAL_MS`): a floor cannot be shopped for by posting until one fits;
 *   - `items` is at most the `dm` items the ledger knows for the person, at most 40, and
 *     at least 20 (review of F5: a smaller run is no measurement);
 *   - `at` is not ahead of the ledger's clock past the slack and not older than 30 days.
 * And the floor read from the reports is POOLED (`noiseFloorOf` in the folds; review of F5,
 * 12/5: it was the lowest run, which flattered a rate once there was a margin): the agreed
 * turns over the turns of ALL of the group's runs the ledger recorded in the last 90 days,
 * whatever manifest each ran under (changed 12/5 after the second look, R2: a new manifest
 * no longer retires a low floor), and only when at least one of them ran under the group's
 * current manifest.
 *
 * Changed 12/5 (R3). A turn run A ruled and run B flagged, failed on or answered unusably is
 * a DISAGREEMENT: it is in `items` and not in `agreeAB` (`oneSided` says how many). A report
 * also says how many turns were STARTED and how many were dropped before they could count
 * (`incomplete`: run A gave no usable answer; `flagged`: run A's extractor flagged an
 * instruction), and `started` is exactly `items + incomplete + flagged`. A report in which
 * more than a quarter of the turns started gave an unusable or flagged answer in either run
 * is refused (`replayArithmeticProblem`: `too-many-dropped`), by the ledger's door, the
 * event's schema and the verifier alike.
 *
 * THE LIMIT, until an edge-held receipt exists (F7): the edge chooses WHEN to run and WHICH
 * run to post. An edge changed for the purpose can run as often as it likes on its own
 * machine and post only the run it prefers, once in 6 days. The ledger bounds the claim; it
 * cannot see the runs that were not posted.
 */

/** The kinds a replay may be of. Only `dm`: invite history cannot be read (spec section 8). */
export const REPLAY_KINDS = ['dm'] as const;
export type ReplayKind = (typeof REPLAY_KINDS)[number];

/** The most turns one run may hold (the edge's `baseline.maxItems` is at most this). */
export const REPLAY_ITEMS_MAX = 40;
/**
 * The fewest turns a run may hold (review of F5, 12/5). A run of fewer is no measurement of anything: the door, the event's
 * schema and the verifier refuse it (`replayArithmeticProblem`: `too-few-items`). It is the noise floor's own minimum.
 */
export const REPLAY_ITEMS_MIN = 20;
/** The most turns one run may start beyond its cap, to replace dropped ones (the edge's top-up). */
export const REPLAY_TOPUP_MAX = 10;
/** The most turns one run may START: the cap and the top-up. */
export const REPLAY_STARTED_MAX = REPLAY_ITEMS_MAX + REPLAY_TOPUP_MAX;
/** A run in which more than one turn in this many gave an unusable or flagged answer, in either run, is no measurement. */
export const REPLAY_DROPPED_ONE_IN = 4;

/** How far ahead of the ledger's clock a run's `at` may be. The outcome's slack. */
export const REPLAY_FUTURE_SLACK_MS = 5 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A run's `at` may be at most this far behind the ledger's clock (a report kept by an edge that could not post). */
export const REPLAY_AT_MAX_AGE_MS = 30 * DAY_MS;
/** The tuple of a run must be the tuple of a ruling of that kind recorded at most this long before. */
export const REPLAY_TUPLE_RULING_WINDOW_MS = 30 * DAY_MS;
/** The least time between two accepted runs of one channel, kind and tuple, by the ledger's clock. */
export const REPLAY_MIN_INTERVAL_MS = 6 * DAY_MS;
/** A run older than this (the LEDGER's time of its event, `recordedAt`, against the reader's `now`; R8, 12/5: not the edge's `at`) is no noise floor. */
export const NOISE_FLOOR_MAX_AGE_MS = 90 * DAY_MS;
/** The most runs a fold row keeps (one in 6 days over 90 days is 16). */
export const REPLAY_RUNS_KEPT = 20;
/** Where a noise floor comes from: the edge's own report. The ledger checked only that the counts are possible. */
export const NOISE_FLOOR_SOURCE = 'edge-reported' as const;

const count = z.int().min(0).max(1_000_000);

/**
 * One run's report, as the edge posts it. Loose on the numbers on purpose: the ledger names
 * what is wrong with them (`replayRefusal`) instead of a bare 400. Strict on the shape: an
 * unknown key is refused, so no text can ride along.
 */
export const ReplayReport = z.strictObject({
  /** The run's id, made by the edge: the ledger's replay key. */
  runId: z.string().regex(UUID),
  channel: z.enum(CHANNELS),
  kind: z.string().regex(SEGMENT),
  /** The pack manifest the edge ran under (its decision types and its outcome set). */
  manifestHash: z.string().regex(HEX256),
  /**
   * The tuple both runs' rulings carried (rules, model, prompt hash, extractor version,
   * harness): the same object a ruling carries. ONE field: run A and run B are runs of one
   * tuple by construction. The ledger hashes it; only the hash enters the log.
   */
  tuple: Tuple,
  /** Turns run A ruled (R3, 12/5): a turn run B then flagged, failed on or answered unusably is in here, as a disagreement. */
  items: count,
  /** Turns on which run A and run B gave the same would-be action. */
  agreeAB: count,
  /** Turns given to run A's extractor: `items + incomplete + flagged`, exactly. */
  started: count,
  /** Turns dropped because run A gave no usable answer. Never in `items`. */
  incomplete: count,
  /** Turns dropped because run A's extractor flagged an instruction in them. Never in `items`. */
  flagged: count,
  /** Turns in `items` on which run B flagged, failed or answered unusably: each a disagreement, never in `agreeAB` or `agreePersonB`. */
  oneSided: count,
  /** Turns on which the run's would-be action matches what the person did. */
  agreePersonA: count,
  agreePersonB: count,
  /** Turns the person answered. The rest are turns they left unanswered past the due period. */
  personReplied: count,
  /** The edge's clock when the run ended, in whole seconds. */
  at: z.string().regex(TIMESTAMP).regex(WHOLE_SECOND),
});
export type ReplayReport = z.infer<typeof ReplayReport>;

export const ReplaysPost = z.strictObject({ replay: ReplayReport, witness: Witness.optional() });
export type ReplaysPost = z.infer<typeof ReplaysPost>;
/** The replay post as it was before the witness fields (vocabulary version 4): `witness` is an unknown key. */
export const ReplaysPostUnwitnessed = ReplaysPost.omit({ witness: true });

/**
 * The question an edge asks BEFORE any model call (M5): would the ledger take a run for this
 * channel, kind, manifest and tuple now? `POST /v1/replays/preflight`. Ids, hashes and the tuple.
 */
export const ReplayPreflight = z.strictObject({
  channel: z.enum(CHANNELS),
  kind: z.string().regex(SEGMENT),
  manifestHash: z.string().regex(HEX256),
  tuple: Tuple,
});
export type ReplayPreflight = z.infer<typeof ReplayPreflight>;
export const ReplaysPreflightPost = z.strictObject({ replay: ReplayPreflight });
export type ReplaysPreflightPost = z.infer<typeof ReplaysPreflightPost>;

export const REPLAY_REJECT_CODES = [
  'REPLAY_KIND_NOT_ALLOWED', 'MANIFEST_NOT_LISTED', 'UNKNOWN_MANIFEST', 'KIND_NOT_IN_MANIFEST', 'REPLAY_TUPLE_NOT_MANIFESTS',
  'REPLAY_ITEMS_OVER_CAP', 'REPLAY_COUNTS_DO_NOT_ADD_UP', 'REPLAY_ITEMS_OVER_KNOWN', 'REPLAY_IN_FUTURE', 'REPLAY_TOO_OLD',
  'REPLAY_TUPLE_NOT_RULED', 'REPLAY_TOO_SOON',
] as const;
export type ReplayRejectCode = (typeof REPLAY_REJECT_CODES)[number];

/**
 * The ledger's answer to a preflight. `maxItems`: the most turns a run may report now (the
 * items of the kind the ledger knows, at most 40). `nextAllowedAt`: with `REPLAY_TOO_SOON`,
 * when the interval rule will allow the next run.
 */
export interface ReplayPreflightAnswer {
  accepted: boolean;
  reason?: ReplayRejectCode;
  nextAllowedAt?: string;
  maxItems?: number;
}

export type ReplayCounts = Pick<ReplayReport, 'items' | 'agreeAB' | 'agreePersonA' | 'agreePersonB' | 'personReplied' | 'started' | 'incomplete' | 'flagged' | 'oneSided'>;
export type ReplayArithmeticProblem =
  | 'not-counts' | 'no-items' | 'agreeAB' | 'agreePersonA' | 'agreePersonB' | 'personReplied' | 'runs-apart'
  | 'started' | 'one-sided' | 'too-many-dropped' | 'too-few-items';

/**
 * What does not add up in a run's counts, or null. Every count is a whole number from 0;
 * `items` is at least 1; no count is above `items`; and the two runs cannot differ in how
 * often they matched the person by more than the turns they disagreed on (on a turn where A
 * and B gave the same action, both matched the person or neither did). Pure: the event
 * schema, the ledger's door and the verifier all call it.
 *
 * 12/5 (R3). Also: `started` is exactly `items + incomplete + flagged` and at most
 * `REPLAY_STARTED_MAX` (`started`); a one-sided turn is a disagreement on which run B matched
 * nobody, so `oneSided` is at most `items - agreeAB` and `agreePersonB` at most
 * `items - oneSided` (`one-sided`); and THE QUARTER RULE: when more than a quarter of the
 * turns started gave an unusable or flagged answer in either run
 * (`(incomplete + flagged + oneSided) * 4 > started`), the run is no measurement
 * (`too-many-dropped`). Worked examples: started 36, items 36, oneSided 10: 40 > 36,
 * refused. Started 40, items 36, incomplete 2, flagged 2, oneSided 6: 40 > 40 is false,
 * accepted, and the six one-sided turns are six disagreements out of 36.
 */
export function replayArithmeticProblem(c: ReplayCounts): ReplayArithmeticProblem | null {
  const n = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  if (c === null || typeof c !== 'object' || ![c.items, c.agreeAB, c.agreePersonA, c.agreePersonB, c.personReplied, c.started, c.incomplete, c.flagged, c.oneSided].every(n)) return 'not-counts';
  if (c.items < 1) return 'no-items';
  if (c.items < REPLAY_ITEMS_MIN) return 'too-few-items';
  if (c.agreeAB > c.items) return 'agreeAB';
  if (c.agreePersonA > c.items) return 'agreePersonA';
  if (c.agreePersonB > c.items) return 'agreePersonB';
  if (c.personReplied > c.items) return 'personReplied';
  if (Math.abs(c.agreePersonA - c.agreePersonB) > c.items - c.agreeAB) return 'runs-apart';
  if (c.started > REPLAY_STARTED_MAX || c.started !== c.items + c.incomplete + c.flagged) return 'started';
  if (c.oneSided > c.items - c.agreeAB || c.agreePersonB > c.items - c.oneSided) return 'one-sided';
  if ((c.incomplete + c.flagged + c.oneSided) * REPLAY_DROPPED_ONE_IN > c.started) return 'too-many-dropped';
  return null;
}

/** The agent-against-agent agreement of a run, in percent: 100 * agreeAB / items. The noise figure shown beside a rate. */
export function replayAgreementPct(c: Pick<ReplayCounts, 'items' | 'agreeAB'>): number {
  return (100 * c.agreeAB) / c.items;
}

export interface ReplayRefusalCtx {
  /** The ledger's own clock (a timestamp). */
  readonly now: string;
  /** Whether the report's manifest hash is on the ledger's accepted list. */
  readonly manifestListed: boolean;
  /** The registered manifest under that hash, or null when the ledger holds none. */
  readonly manifest: PackManifest | null;
  /** The person's log holds a `ruling.recorded` of the report's channel and kind under the report's tuple, at most `REPLAY_TUPLE_RULING_WINDOW_MS` before `now`. */
  readonly tupleRuledRecently: boolean;
  /** The ledger's time of the last accepted run of the report's channel, kind and tuple, or null. */
  readonly lastAcceptedAt: string | null;
  /** How many items of the report's channel and kind the ledger knows for the person. */
  readonly knownItems: number;
}

/** When the interval rule allows the next run after one accepted at `lastAcceptedAt` (the ledger's clock), as a timestamp; null when that time cannot be read. */
export function replayNextAllowedAt(lastAcceptedAt: string): string | null {
  const t = Date.parse(lastAcceptedAt);
  return Number.isNaN(t) ? null : new Date(t + REPLAY_MIN_INTERVAL_MS).toISOString();
}

/** The kind; the manifest (listed, registered, declaring the kind on the channel); the tuple's extractor version against the manifest's. */
function groupDoor(r: ReplayPreflight, ctx: ReplayRefusalCtx): ReplayRejectCode | null {
  if (!(REPLAY_KINDS as readonly string[]).includes(r.kind)) return 'REPLAY_KIND_NOT_ALLOWED';
  if (ctx.manifestListed !== true) return 'MANIFEST_NOT_LISTED';
  if (ctx.manifest === null) return 'UNKNOWN_MANIFEST';
  if (ctx.manifest.channel !== r.channel || !ctx.manifest.kinds.some((k) => k.kind === r.kind)) return 'KIND_NOT_IN_MANIFEST';
  // The tuple names the extractor it ran: it must be the registered manifest's own.
  if (r.tuple.extractorVersion !== ctx.manifest.extractorVersion) return 'REPLAY_TUPLE_NOT_MANIFESTS';
  return null;
}

/** A recent ruling under the tuple; the interval since the group's last accepted run. */
function groupHistory(ctx: ReplayRefusalCtx): ReplayRejectCode | null {
  if (ctx.tupleRuledRecently !== true) return 'REPLAY_TUPLE_NOT_RULED';
  if (ctx.lastAcceptedAt !== null) {
    const last = Date.parse(ctx.lastAcceptedAt);
    const now = Date.parse(ctx.now);
    // A last run whose time cannot be read is treated as just made (fail closed).
    if (Number.isNaN(last) || Number.isNaN(now) || now - last < REPLAY_MIN_INTERVAL_MS) return 'REPLAY_TOO_SOON';
  }
  return null;
}

/**
 * The ledger's whole answer to a preflight (M5): would it take a run for this channel, kind,
 * manifest and tuple now, whatever its counts? Pure, from the same context a report is
 * judged with, so the two cannot disagree on anything but the counts and the run's own time.
 */
export function replayPreflightAnswer(r: ReplayPreflight, ctx: ReplayRefusalCtx): ReplayPreflightAnswer {
  const known = Number.isSafeInteger(ctx.knownItems) && ctx.knownItems > 0 ? ctx.knownItems : 0;
  const maxItems = Math.min(REPLAY_ITEMS_MAX, known);
  const reason = groupDoor(r, ctx) ?? (maxItems < 1 ? 'REPLAY_ITEMS_OVER_KNOWN' as const : null) ?? groupHistory(ctx);
  if (reason === null) return { accepted: true, maxItems };
  const next = reason === 'REPLAY_TOO_SOON' && ctx.lastAcceptedAt !== null ? replayNextAllowedAt(ctx.lastAcceptedAt) : null;
  return { accepted: false, reason, ...(next !== null ? { nextAllowedAt: next } : {}) };
}

/**
 * Why the ledger refuses a run's report, or null. In this order: the kind (only `dm`); the
 * manifest (on the accepted list, registered, declaring the kind on the report's channel);
 * the tuple's extractor version; the cap; the arithmetic; `items` against the items the
 * ledger knows; the time (not ahead past the slack, not older than 30 days); a recent
 * ruling under the tuple; the interval.
 */
export function replayRefusal(r: ReplayReport, ctx: ReplayRefusalCtx): ReplayRejectCode | null {
  const door = groupDoor(r, ctx);
  if (door !== null) return door;
  if (!(r.items <= REPLAY_ITEMS_MAX)) return 'REPLAY_ITEMS_OVER_CAP';
  if (replayArithmeticProblem(r) !== null) return 'REPLAY_COUNTS_DO_NOT_ADD_UP';
  // A replay is over conversations the edge holds: it cannot hold more than the ledger was ever told of.
  if (!(Number.isSafeInteger(ctx.knownItems) && r.items <= ctx.knownItems)) return 'REPLAY_ITEMS_OVER_KNOWN';
  const at = Date.parse(r.at);
  const now = Date.parse(ctx.now);
  if (Number.isNaN(at) || Number.isNaN(now) || at > now + REPLAY_FUTURE_SLACK_MS) return 'REPLAY_IN_FUTURE';
  if (at < now - REPLAY_AT_MAX_AGE_MS) return 'REPLAY_TOO_OLD';
  return groupHistory(ctx);
}

/** The fold key of a channel, kind and tuple: one row, its runs. Built from an enum, a segment and a hash only. */
export function replayKey(channel: string, kind: string, tupleHash: string): string {
  return `${channel}:${kind}:${tupleHash}`;
}
