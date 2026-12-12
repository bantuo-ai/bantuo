import { tsMicros, type ChainedEvent } from '@bantuo/core';

/**
 * 0.20.0, fix round 1 of #12257 (F1, the ledger reviewer): the kill switch is the person's word, and turning one on takes no
 * passkey ("stops are always free"). So a LEDGER can write a `killswitch.on` the person never asked for: every ruling on the
 * channels it covers is then never drawn, and check 3 passes. It can also keep telling the edge "off" in the sweep plan
 * while its log says "on", so the person's edge keeps sweeping into a window that keeps its rulings out of the sample, and
 * the banner that would show it is on the ledger's own page.
 *
 * What the verifier can see is the log: an honest edge reads the plan before anything else and stops once it says on, so
 * after the sweep that was already running when the switch went on, nothing a SEAT writes should land on a covered channel
 * until the switch is off. This lists every window (scope, from its `killswitch.on` to its `killswitch.off` or the end of
 * the file) with the seat-written items (`item.observed`) and rulings (`ruling.recorded`) on a channel it covers that the
 * log records inside it, and counts those written more than `KILL_SWITCH_GRACE_MS` after the switch went on. Any such
 * write makes check 3 PARTIAL (`KILL_SWITCH_SEAT_WRITES`): either the ledger's plan said "off" while its log said "on", or
 * the edge was one built before the switch (which ignores it; release the edge with or before the ledger). Never a FAIL:
 * a sweep that runs long, or an edge on a machine that slept, can post late honestly.
 *
 * What this does NOT show: a ledger that wrote a switch the person never asked for AND told the edge so (the edge then
 * stops, and nothing is kept out but its own reads). The windows are listed so the person can see every stop the log
 * claims they made, with its times.
 *
 * Fix round 2 (F2, the ledger reviewer): the grace counts from each window's own `on`, so a ledger could open a window just
 * before every sweep and close it soon after (it writes the "off" too: the log keeps only the passkey's hashes, GAP-204):
 * every seat write would then land inside a grace and every ruling would be kept out of the draw. Two more rules close that,
 * both PARTIAL on check 3. An honest stop holds one sweep's in-flight writes, once, so neither fires on it:
 *   - `KILL_SWITCH_KEPT_DRAWS` (in `walk.ts`, beside `DRAWS_KEPT_IN_VIEW`, with its numbers): more than a tenth (and at
 *     least 2) of the rulings the seeds draw were kept out of the sample by a switch;
 *   - `KILL_SWITCH_WINDOWS_REPEATED` (here): more than one window holds seat writes in one epoch (`repeated`).
 * Planned refinement, not built: the exact test is the sweep's own plan-read time, carried in each witnessed request; a
 * write is then in flight exactly when its sweep read the plan before the switch went on.
 */

/** The in-flight grace: a sweep already running when the switch went on may still post this long after it (a starting value). */
export const KILL_SWITCH_GRACE_MS = 60 * 60_000;
/** The most item or ruling ids a window lists in the JSON report (the counts are always whole). */
export const KILL_SWITCH_IDS_LISTED = 20;

export interface KillSwitchWindow {
  /** `person` (every channel) or one channel. */
  scope: string;
  onSeq: number;
  onAt: string;
  /** Null: still on at the end of the file. */
  offSeq: number | null;
  offAt: string | null;
  /** Seat-written `item.observed` on a covered channel inside the window, and the first `KILL_SWITCH_IDS_LISTED` item ids. */
  items: number;
  itemIds: string[];
  /** Seat-written `ruling.recorded` on a covered channel inside the window, and the first ruling ids. */
  rulings: number;
  rulingIds: string[];
  /** Of those, written more than the grace after the switch went on; the first one's seq. */
  afterGrace: number;
  firstAfterGraceSeq: number | null;
  /** F2: the epochs (open when the write was recorded) in which a seat wrote inside this window, in order. */
  epochs: number[];
  /** With plan reads only: whether a plan read of the edge saw this stop while it stood, and how many rulings the seeds draw it kept out. */
  seen?: boolean;
  keptDraws?: number;
}

/** F2: an epoch in which more than one window holds seat writes (`KILL_SWITCH_WINDOWS_REPEATED`). */
export interface RepeatedWindows {
  epoch: number;
  /** How many windows hold seat writes in it. */
  windows: number;
  /** The `on` seq of the second such window: where the PARTIAL points. */
  secondOnSeq: number;
}

export interface KillSwitchReport {
  graceMinutes: number;
  windows: KillSwitchWindow[];
  /** Over every window: seat writes past the grace. Above 0, check 3 is PARTIAL (`KILL_SWITCH_SEAT_WRITES`). */
  seatWritesAfterGrace: number;
  firstAfterGraceSeq: number | null;
  /** F2: the epochs in which more than one window holds seat writes. Any makes check 3 PARTIAL. */
  repeated: RepeatedWindows[];
  /** How many plan reads the receipts files held (present only when there was one: the rules are then the plan-read rules). */
  planReads?: number;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The channel a seat write is on: an item's own, or a ruling's decision type's first segment. Null for anything else. */
function channelOf(e: ChainedEvent): string | null {
  if (e.type === 'item.observed') return str(e.payload['channel']);
  if (e.type === 'ruling.recorded') return str(e.payload['decisionType'])?.split('.')[0] ?? null;
  return null;
}

function micros(at: string): number | null {
  try { return tsMicros(at); } catch { return null; }
}

/** Every kill-switch window of a log and the seat writes inside them; null for a log that holds no `killswitch.*` (its report is unchanged). */
export function killSwitchReport(events: readonly ChainedEvent[]): KillSwitchReport | null {
  if (!events.some((e) => e.type === 'killswitch.on' || e.type === 'killswitch.off')) return null;
  const windows: KillSwitchWindow[] = [];
  const open = new Map<string, KillSwitchWindow>();
  /** The epoch open at this point of the log, or null (none yet, or the last one closed or was abandoned). */
  let epoch: number | null = null;
  for (const e of events) {
    if (e.type === 'epoch.opened' && typeof e.payload['epoch'] === 'number') { epoch = e.payload['epoch']; continue; }
    if ((e.type === 'epoch.closed' || e.type === 'epoch.abandoned') && e.payload['epoch'] === epoch) { epoch = null; continue; }
    if (e.type === 'killswitch.on' || e.type === 'killswitch.off') {
      const scope = str(e.payload['scope']);
      if (scope === null) continue;
      if (e.type === 'killswitch.on' && !open.has(scope)) {
        const w: KillSwitchWindow = { scope, onSeq: e.seq, onAt: e.at, offSeq: null, offAt: null, items: 0, itemIds: [], rulings: 0, rulingIds: [], afterGrace: 0, firstAfterGraceSeq: null, epochs: [] };
        open.set(scope, w);
        windows.push(w);
      } else if (e.type === 'killswitch.off') {
        const w = open.get(scope);
        if (w) { w.offSeq = e.seq; w.offAt = e.at; open.delete(scope); }
      }
      continue;
    }
    if (e.actor_kind !== 'seat') continue;
    const channel = channelOf(e);
    if (channel === null) continue;
    for (const w of open.values()) {
      if (w.scope !== 'person' && w.scope !== channel) continue;
      // F2: writes outside any epoch decide no draw, so they count for no epoch.
      if (epoch !== null && !w.epochs.includes(epoch)) w.epochs.push(epoch);
      if (e.type === 'item.observed') {
        w.items++;
        const id = str(e.payload['itemId']);
        if (id !== null && w.itemIds.length < KILL_SWITCH_IDS_LISTED) w.itemIds.push(id);
      } else {
        w.rulings++;
        const id = str(e.payload['rulingId']);
        if (id !== null && w.rulingIds.length < KILL_SWITCH_IDS_LISTED) w.rulingIds.push(id);
      }
      const on = micros(w.onAt);
      const at = micros(e.at);
      // A time that cannot be read is not inside the grace (fail closed).
      if (on === null || at === null || at - on > KILL_SWITCH_GRACE_MS * 1000) {
        w.afterGrace++;
        w.firstAfterGraceSeq ??= e.seq;
      }
    }
  }
  const late = windows.filter((w) => w.afterGrace > 0);
  // F2: per epoch, the windows (in the order they went on) that hold seat writes in it.
  const byEpoch = new Map<number, KillSwitchWindow[]>();
  for (const w of windows) for (const ep of w.epochs) byEpoch.set(ep, [...(byEpoch.get(ep) ?? []), w]);
  const repeated: RepeatedWindows[] = [...byEpoch.entries()].filter(([, ws]) => ws.length > 1).sort(([a], [b]) => a - b)
    .map(([ep, ws]) => ({ epoch: ep, windows: ws.length, secondOnSeq: ws[1]!.onSeq }));
  return {
    graceMinutes: KILL_SWITCH_GRACE_MS / 60_000, windows,
    seatWritesAfterGrace: late.reduce((n, w) => n + w.afterGrace, 0),
    firstAfterGraceSeq: late.length === 0 ? null : Math.min(...late.map((w) => w.firstAfterGraceSeq!)),
    repeated,
  };
}

const SCOPE_WORDS: Readonly<Record<string, string>> = { person: 'every channel' };
const n = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;

/** The report's lines: one per window, after the checks. Ids are in the JSON report only. */
export function killSwitchLines(r: KillSwitchReport): string[] {
  return [
    // (The honest reviewer, #12269: with plan reads no grace is used, so the header does not name one.)
    r.planReads !== undefined
      ? `kill switch  ${n(r.windows.length, 'window')} (a stop the log says you made)`
      : `kill switch  ${n(r.windows.length, 'window')} (a stop the log says you made; an honest edge writes nothing on a stopped channel once a sweep already running has ended, allowed ${r.graceMinutes} minutes)`,
    ...(r.planReads !== undefined ? [`kill switch  ${n(r.planReads, 'plan read')} in your receipts file(s): each stop is placed against what your edge was told, so no grace is used`] : []),
    ...r.windows.map((w) => `kill switch  ${SCOPE_WORDS[w.scope] ?? w.scope}: on at seq ${w.onSeq} (${w.onAt}), ${w.offSeq === null ? 'still on at the end of the file' : `off at seq ${w.offSeq} (${w.offAt})`}; written by a seat inside it: ${n(w.items, 'item')}, ${n(w.rulings, 'ruling')}${r.planReads === undefined && w.afterGrace > 0 ? `; ${w.afterGrace} of them more than ${r.graceMinutes} minutes after it went on, the first at seq ${w.firstAfterGraceSeq}` : ''}${w.seen === undefined ? '' : `; ${w.seen ? 'seen by a plan read' : 'seen by no plan read'}, ${n(w.keptDraws ?? 0, 'drawn ruling')} kept out of the sample`}`),
    // F2: said plainly, by its code.
    ...r.repeated.map((x) => `kill switch  KILL_SWITCH_WINDOWS_REPEATED: epoch ${x.epoch} has ${x.windows} stop windows that a seat wrote into (an honest stop holds one sweep's writes, once); the second went on at seq ${x.secondOnSeq}`),
  ];
}

// ── The plan reads (0.20.0, the review of #12257: the ledger residual and the honest false alarm) ─────────────────────────

/**
 * The rules above read only the log, so they guess: a grace for writes in flight, a tenth of the draws, more than one
 * window an epoch. A ledger that knows the seed can still hide about one chosen draw an epoch with one short window, and two
 * honest stops in a week read as PARTIAL. With a receipts file that holds the edge's PLAN READS (`plan` rows, core's
 * receipts), nothing is guessed. A plan read happened after the newest receipt the journal held then (`lastReceipt`) and
 * before the next receipt the edge was given (the first answered row after it), so it stands in an interval of the log,
 * placed by the edge's own record, never by the ledger's word. Then:
 *
 *   - a window is SEEN when a plan read of a channel it covers said `stopped` and could have been made while it stood;
 *   - a window that kept a ruling the seeds draw out of the sample and that no plan read saw is PARTIAL
 *     (`KILL_SWITCH_WINDOW_UNSEEN`): a stop made and lifted before the next sweep read its plan reads like this, and so does one the
 *     ledger wrote around a sweep while telling the edge it was running. Windows that kept nothing out are not counted;
 *   - a seat write inside a window is in flight when its own sweep's plan read said `running` (that read came before the
 *     stop could be seen). One whose plan read said `stopped` is not: PARTIAL (`KILL_SWITCH_SEAT_WRITES`). A write no plan
 *     read governs (an older edge, another install with no file) keeps the grace rule;
 *   - a plan read that contradicts the log FAILS (`KILL_SWITCH_PLAN_CONTRADICTS_LOG`): it said `running` while a window
 *     covering its channel stood through its whole interval, or `stopped` while none could have.
 * The two guesses (`KILL_SWITCH_KEPT_DRAWS`, `KILL_SWITCH_WINDOWS_REPEATED`) are then not made. Without a plan read in any
 * file (an older edge, no `--receipts`) the report reads as before.
 */

/** One plan read, placed in the log: it was made after event `lo` and before event `hi` (Infinity: no later receipt). */
export interface PlacedPlanRead { file: number; n: number; at: string; channel: string; saw: string; lo: number; hi: number }

export interface PlanReadCheck {
  /** How many plan reads the files hold. 0: the rules above apply, unchanged. */
  reads: number;
  /** Per window (the report's order): whether a plan read saw it, and how many rulings the seeds draw it kept out of the sample. */
  seen: boolean[];
  kept: number[];
  /** Windows that kept a drawn ruling out and that no plan read saw: `KILL_SWITCH_WINDOW_UNSEEN`. */
  unseen: Array<{ window: number; onSeq: number; kept: number }>;
  /** Plan reads the log contradicts: `KILL_SWITCH_PLAN_CONTRADICTS_LOG` (FAIL). */
  contradictions: Array<{ seq: number; why: string }>;
  /** Seat writes inside a window that their own sweep's plan read saw stopped, plus writes no read governs that are past the grace. */
  lateWrites: number;
  firstLateSeq: number | null;
  /**
   * Mixed installs (fix round 1 of #12269): what an install with NO plan read in any file did, for the guesses that still
   * apply to it. `uncoveredKept`: drawn rulings a switch kept out that such an install wrote (with the first one's seq), for the
   * tenth (`KILL_SWITCH_KEPT_DRAWS`); `uncoveredRepeated`: epochs in which more than one window holds such writes
   * (`KILL_SWITCH_WINDOWS_REPEATED`). A write is COVERED when its request is a row of a file that holds a plan read.
   */
  uncoveredKept: number;
  firstUncoveredKeptSeq: number | null;
  uncoveredRepeated: RepeatedWindows[];
}

type ReadRow = { kind: string; n: number; at?: string; channel?: string; saw?: string; lastReceipt?: string | null; sentAt?: string;
  answer?: { receipt?: string | null; lastSentAt?: string } | null };
type FileLike = { rows: readonly unknown[] };

/** The plan reads of every file, placed in the log by the receipts it holds. */
export function placedPlanReads(events: readonly ChainedEvent[], files: readonly FileLike[]): PlacedPlanRead[] {
  const seqOf = new Map<string, number>();
  for (const e of events) if (e.type === 'receipt.issued') seqOf.set(e.hash, e.seq);
  const out: PlacedPlanRead[] = [];
  files.forEach((f, fi) => {
    const rows = f.rows as ReadRow[];
    rows.forEach((r, i) => {
      if (r.kind !== 'plan' || typeof r.channel !== 'string' || typeof r.saw !== 'string' || typeof r.at !== 'string') return;
      // A receipt the log does not hold (a cut file, a restore) places nothing: check 7 says what is wrong with it.
      const lo = r.lastReceipt == null ? 0 : (seqOf.get(r.lastReceipt) ?? 0);
      let hi = Infinity;
      for (const later of rows.slice(i + 1)) {
        const rec = later.kind === 'post' ? later.answer?.receipt ?? null : null;
        const s = rec === null ? undefined : seqOf.get(rec);
        if (s !== undefined && s > lo) { hi = s; break; }
      }
      out.push({ file: fi, n: r.n, at: r.at, channel: r.channel, saw: r.saw, lo, hi });
    });
  });
  return out;
}

/**
 * The plan-read rules over one log. `keptDrawn`: the rulings the seeds draw that a switch kept out of the sample (the walk's
 * check 3), with their channel. `windows`: `killSwitchReport`'s.
 */
export function planReadCheck(
  events: readonly ChainedEvent[], files: readonly FileLike[], windows: readonly KillSwitchWindow[], keptDrawn: ReadonlyArray<{ seq: number; channel: string }>,
): PlanReadCheck {
  const reads = placedPlanReads(events, files);
  const empty: PlanReadCheck = { reads: 0, seen: windows.map(() => false), kept: windows.map(() => 0), unseen: [], contradictions: [], lateWrites: 0, firstLateSeq: null,
    uncoveredKept: 0, firstUncoveredKeptSeq: null, uncoveredRepeated: [] };
  if (reads.length === 0) return empty;
  const covers = (w: KillSwitchWindow, channel: string) => w.scope === 'person' || w.scope === channel;
  const end = (w: KillSwitchWindow) => w.offSeq ?? Infinity;
  // A read at a point p with lo < p < hi; a window stands at p when onSeq < p < offSeq.
  const couldSee = (w: KillSwitchWindow, r: PlacedPlanRead) => w.onSeq < r.hi && r.lo < end(w);
  // On at every point of the read's interval (an open window and a read with no later receipt: both run to the end).
  const throughout = (w: KillSwitchWindow, r: PlacedPlanRead) => w.onSeq < r.lo && end(w) >= r.hi;
  const seen = windows.map((w) => reads.some((r) => r.saw === 'stopped' && covers(w, r.channel) && couldSee(w, r)));
  const kept = windows.map((w) => keptDrawn.filter((k) => covers(w, k.channel) && w.onSeq < k.seq && k.seq < end(w)).length);
  const unseen = windows.flatMap((w, i) => (!seen[i] && kept[i]! > 0 ? [{ window: i, onSeq: w.onSeq, kept: kept[i]! }] : []));
  const contradictions: PlanReadCheck['contradictions'] = [];
  for (const r of reads) {
    if (r.saw === 'running') {
      const w = windows.find((x) => covers(x, r.channel) && throughout(x, r));
      if (w) contradictions.push({ seq: w.onSeq, why: `plan read ${r.n} of receipts file ${r.file + 1} said ${r.channel} was running while the stop at seq ${w.onSeq} stood` });
    } else if (r.saw === 'stopped' && !windows.some((x) => covers(x, r.channel) && couldSee(x, r))) {
      contradictions.push({ seq: Math.max(1, r.lo), why: `plan read ${r.n} of receipts file ${r.file + 1} said ${r.channel} was stopped, and no stop in the log stood then` });
    }
  }
  // Seat writes: the receipt each one's request ended with, that receipt's row in a file, and that row's own plan read.
  const rowOfReceipt = new Map<string, { file: number; n: number; sentAt: string }>();
  files.forEach((f, fi) => {
    for (const r of f.rows as ReadRow[]) {
      if (r.kind === 'post' && r.answer?.receipt) rowOfReceipt.set(r.answer.receipt, { file: fi, n: r.n, sentAt: r.answer.lastSentAt ?? r.sentAt ?? '' });
    }
  });
  // The sweep that sent a row read its plan last before it sent (the edge's own clock on both). By microseconds, never as text.
  const governing = (file: number, sentAt: string) => {
    const sent = micros(sentAt);
    if (sent === null) return null;
    let best: { r: PlacedPlanRead; t: number } | null = null;
    for (const r of reads) {
      const t = micros(r.at);
      if (r.file === file && t !== null && t <= sent && (best === null || t >= best.t)) best = { r, t };
    }
    return best?.r ?? null;
  };
  // Which files hold a plan read: a write is covered when its request is one of their rows.
  const planFiles = new Set(reads.map((r) => r.file));
  const receiptAfter = (i: number): ChainedEvent | undefined => {
    for (let j = i + 1; j < events.length; j++) if (events[j]!.type === 'receipt.issued') return events[j];
    return undefined;
  };
  const indexOfSeq = new Map(events.map((e, i) => [e.seq, i] as const));
  const coveredAt = (i: number): boolean => {
    const rec = receiptAfter(i);
    const row = rec === undefined ? undefined : rowOfReceipt.get(rec.hash);
    return row !== undefined && planFiles.has(row.file);
  };
  let uncoveredKept = 0;
  let firstUncoveredKeptSeq: number | null = null;
  for (const k of keptDrawn) {
    const i = indexOfSeq.get(k.seq);
    if (i !== undefined && !coveredAt(i)) { uncoveredKept++; firstUncoveredKeptSeq ??= k.seq; }
  }
  /** Per epoch, the windows (by index) an uncovered seat wrote into. */
  const uncoveredByEpoch = new Map<number, Set<number>>();
  let epoch: number | null = null;
  let lateWrites = 0;
  let firstLateSeq: number | null = null;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === 'epoch.opened' && typeof e.payload['epoch'] === 'number') { epoch = e.payload['epoch']; continue; }
    if ((e.type === 'epoch.closed' || e.type === 'epoch.abandoned') && e.payload['epoch'] === epoch) { epoch = null; continue; }
    if (e.actor_kind !== 'seat' || (e.type !== 'item.observed' && e.type !== 'ruling.recorded')) continue;
    const channel = e.type === 'item.observed' ? (typeof e.payload['channel'] === 'string' ? e.payload['channel'] : null)
      : typeof e.payload['decisionType'] === 'string' ? e.payload['decisionType'].split('.')[0]! : null;
    if (channel === null) continue;
    const inside = windows.filter((w) => covers(w, channel) && w.onSeq < e.seq && e.seq < end(w));
    if (inside.length === 0) continue;
    const receipt = receiptAfter(i);
    const row = receipt === undefined ? undefined : rowOfReceipt.get(receipt.hash);
    if (epoch !== null && !(row !== undefined && planFiles.has(row.file))) {
      const set = uncoveredByEpoch.get(epoch) ?? new Set<number>();
      for (const w of inside) set.add(windows.indexOf(w));
      uncoveredByEpoch.set(epoch, set);
    }
    const plan = row === undefined ? null : governing(row.file, row.sentAt);
    let late: boolean;
    if (plan !== null) late = plan.saw === 'stopped';
    else {
      // No plan read governs this write: the grace rule.
      const at = micros(e.at);
      late = inside.some((w) => { const on = micros(w.onAt); return on === null || at === null || at - on > KILL_SWITCH_GRACE_MS * 1000; });
    }
    if (late) { lateWrites++; firstLateSeq ??= e.seq; }
  }
  const uncoveredRepeated: RepeatedWindows[] = [...uncoveredByEpoch.entries()].filter(([, ws]) => ws.size > 1).sort(([a], [b]) => a - b)
    .map(([ep, ws]) => { const sorted = [...ws].sort((a, b) => windows[a]!.onSeq - windows[b]!.onSeq); return { epoch: ep, windows: ws.size, secondOnSeq: windows[sorted[1]!]!.onSeq }; });
  return { reads: reads.length, seen, kept, unseen, contradictions, lateWrites, firstLateSeq, uncoveredKept, firstUncoveredKeptSeq, uncoveredRepeated };
}
