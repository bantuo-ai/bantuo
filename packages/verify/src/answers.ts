import { epochWeekStart, ONE_TAP_PICKS, REREAD_PICKS, type ChainedEvent } from '@bantuo/core';

/**
 * THE ANSWERS SUMMARY (the edge as witness, piece 5e; design of piece 5, section 3).
 *
 * The person's own answers (a card marked done, put off or declined; a quick check answered;
 * a re-read; a hold released) are events of the log like any other, and they are the one kind
 * of event that NOTHING the person holds records: the edge journals what the EDGE sends, and
 * an answer is given on the ledger's own page. So the ledger writes them, the ledger alone,
 * and a ledger could write one the person never gave, write one differently, or not write one
 * at all. A receipt bears on an answer only AFTERWARDS: once the edge holds a receipt that
 * stands after it, the answer cannot be changed or removed without check 7 failing.
 *
 * This summary does not close that. It SHOWS the person what the log says they answered, week
 * by week, so that they can compare it with what they remember, and it marks the two places
 * where even "not changed since" does not hold yet or held late:
 *   - answers AFTER the newest receipt the receipts files hold: not yet bound (and in no count);
 *   - answers in the stretch of a RESTORE (between the newest receipt a file holds before a
 *     restore marker and the first it holds after it): the restore lost whatever was really
 *     answered then, and what the log holds there was written when no receipt bound it.
 * And it says how many quick checks WAIT for an answer or closed without one: a "rule wrong"
 * answer that the ledger lost, or never wrote, leaves its check exactly there, out of the
 * matched figure. The person who gave such an answer sees it listed as not given.
 *
 * WHO WRITES IT: this verifier, from the log's events, every run. It is in no file and no
 * record. WHAT IT PROVES: nothing about who made the answers; the fixed sentence says so.
 * Counts, dates this verifier cut from a timestamp it parsed, and words from closed lists:
 * no value of a payload other than a pick or an outcome from core's own list is printed.
 */

export const ANSWERS_SENTENCE = 'Your own answers are recorded by the ledger. They are shown here so you can check them. Nothing proves you made them.';

/** The person's own events that are answers. */
const ANSWER_TYPES: ReadonlySet<string> = new Set(['card.acted', 'card.deferred', 'card.declined', 'check.answered', 'check.reread', 'hold.released']);

export interface AnswersWeek {
  /** The Monday (UTC) the week begins on, and the first and last day an answer of the week is dated: `YYYY-MM-DD`. */
  week: string;
  from: string;
  to: string;
  /** Quick checks answered (the one-tap card of a silent check whose outcome differed), by pick. */
  quick: Record<string, number>;
  /** Re-reads of a blind answer that differed (with the ruling in view), by pick. */
  rereads: Record<string, number>;
  /** Blind answers, by what they came to against the ruling. */
  blind: { match: number; mismatch: number; unscored: number };
  /** Cards marked done, put off, declined; holds released. */
  acted: number;
  deferred: number;
  declined: number;
  released: number;
  /** Of all of the week's answers: those that stand after the newest receipt the files hold; those in the stretch of a restore. */
  afterReceipt: number;
  inRestore: number;
}

export interface AnswersReport {
  weeks: AnswersWeek[];
  /** Every answer the log holds; those after the newest receipt; those in the stretch of a restore. */
  total: number;
  afterReceipt: number;
  inRestore: number;
  /** Quick checks that wait for an answer, and those that closed without one, as the counts read them (at the newest receipt). Null: the counts could not be read. */
  waiting: { awaiting: number; unanswered: number } | null;
  /** Every receipts file given is a retired install's: answers after its last receipt cannot be bound by exporting it again. Present only then. */
  retiredOnly?: true;
}

const DAY = /^\d{4}-\d{2}-\d{2}T/;
const dayOf = (at: string): string | null => (DAY.test(at) && Number.isFinite(Date.parse(at)) ? at.slice(0, 10) : null);

/**
 * `count`: how many events of the log stand at or before the newest receipt the files hold (the rest is the tail).
 * `unbound`: the stretches of a restore (positions, exclusive at both ends). `waiting`: from the counts.
 */
export function answersReport(
  events: readonly ChainedEvent[], count: number, unbound: ReadonlyArray<{ after: number; before: number }>, waiting: AnswersReport['waiting'], retiredOnly = false,
): AnswersReport {
  const weeks = new Map<string, AnswersWeek>();
  const out: AnswersReport = { weeks: [], total: 0, afterReceipt: 0, inRestore: 0, waiting, ...(retiredOnly ? { retiredOnly: true as const } : {}) };
  /** The rulings a `check.drawn` names: an answer to one of them is a quick check's, any other re-read is a blind answer's. */
  const drawn = new Set<unknown>();
  const zero = (picks: readonly string[]) => Object.fromEntries(picks.map((p) => [p, 0]));
  events.forEach((ev, idx) => {
    if (ev.type === 'check.drawn') { drawn.add(ev.payload['rulingId']); return; }
    if (ev.actor_kind !== 'person' || !ANSWER_TYPES.has(ev.type)) return;
    const day = dayOf(ev.at);
    let monday: string | null = null;
    try { monday = dayOf(epochWeekStart(ev.at)); } catch { monday = null; }
    if (day === null || monday === null) return;
    let w = weeks.get(monday);
    if (w === undefined) {
      w = { week: monday, from: day, to: day, quick: zero(ONE_TAP_PICKS), rereads: zero(REREAD_PICKS), blind: { match: 0, mismatch: 0, unscored: 0 }, acted: 0, deferred: 0, declined: 0, released: 0, afterReceipt: 0, inRestore: 0 };
      weeks.set(monday, w);
    }
    if (day < w.from) w.from = day;
    if (day > w.to) w.to = day;
    const p = ev.payload;
    if (ev.type === 'card.acted') w.acted++;
    else if (ev.type === 'card.deferred') w.deferred++;
    else if (ev.type === 'card.declined') w.declined++;
    else if (ev.type === 'hold.released') w.released++;
    else if (ev.type === 'check.answered') { const o = p['outcome']; if (o === 'match' || o === 'mismatch' || o === 'unscored') w.blind[o]++; }
    else {
      const pick = p['pick'];
      const table = drawn.has(p['rulingId']) ? w.quick : w.rereads;
      if (typeof pick === 'string' && Object.hasOwn(table, pick)) table[pick] = (table[pick] ?? 0) + 1;
    }
    out.total++;
    if (idx >= count) { w.afterReceipt++; out.afterReceipt++; }
    if (unbound.some((u) => idx > u.after && idx < u.before)) { w.inRestore++; out.inRestore++; }
  });
  out.weeks = [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week, 'en'));
  return out;
}

const sum = (t: Record<string, number>) => Object.values(t).reduce((n, v) => n + v, 0);
const picks = (t: Record<string, number>) => Object.entries(t).filter(([, n]) => n > 0).map(([p, n]) => `${p} ${n}`).join(', ');

/** The summary's lines: a heading, one line per week, the two marks where they apply, the waiting checks, and the fixed sentence. */
export function answersLines(a: AnswersReport): string[] {
  const lines = ['your own answers, as this log records them (the ledger wrote these events; your edge\'s record holds none of them)'];
  if (a.weeks.length === 0) lines.push('answers  none: this log holds no answer of yours');
  for (const w of a.weeks) {
    const quick = sum(w.quick);
    const rereads = sum(w.rereads);
    const blind = w.blind.match + w.blind.mismatch + w.blind.unscored;
    const marks = [
      ...(w.afterReceipt > 0 ? [`${w.afterReceipt} after your edge's last receipt: not yet bound`] : []),
      ...(w.inRestore > 0 ? [`${w.inRestore} in the stretch of a restore: written when no receipt of yours bound them`] : []),
    ];
    lines.push(`answers  week of ${w.week} (${w.from === w.to ? w.from : `${w.from} to ${w.to}`}): quick checks answered ${quick}${quick > 0 ? ` (${picks(w.quick)})` : ''}; `
      + `cards acted ${w.acted}, deferred ${w.deferred}, declined ${w.declined}; re-reads ${rereads}${rereads > 0 ? ` (${picks(w.rereads)})` : ''}; `
      + `blind answers ${blind}${blind > 0 ? ` (${w.blind.match} agreed, ${w.blind.mismatch} differed, ${w.blind.unscored} not scored)` : ''}; holds released ${w.released}${marks.length > 0 ? `  [${marks.join('; ')}]` : ''}`);
  }
  if (a.afterReceipt > 0) lines.push(`answers  ${a.afterReceipt} of these ${a.afterReceipt === 1 ? 'stands' : 'stand'} after your edge's last receipt: not yet bound, and in no count above. ${a.retiredOnly === true
    ? `Every receipts file you gave is from a RETIRED install, which can be given no newer receipt: give a newer install's receipts file as well (one more --receipts), and its receipt binds ${a.afterReceipt === 1 ? 'it' : 'them'}.`
    : `Export the receipts file again (it says hello first), then the log: from then on ${a.afterReceipt === 1 ? 'it' : 'they'} cannot be changed or removed without check 7 failing.`}`);
  if (a.inRestore > 0) lines.push(`answers  ${a.inRestore} of these ${a.inRestore === 1 ? 'stands' : 'stand'} in the stretch of a restore (between the last receipt your edge holds from before a restore marker and the first it holds after it). The restore lost whatever you answered in that time, and what this log holds there was written when no receipt of yours bound it: check ${a.inRestore === 1 ? 'it' : 'each'} against what you remember answering.`);
  if (a.waiting !== null && a.waiting.awaiting + a.waiting.unanswered > 0) {
    lines.push(`answers  quick checks waiting for your answer: ${a.waiting.awaiting}; closed without an answer: ${a.waiting.unanswered}. Neither is in a matched or missed figure above (each is counted as missed in the lower bound). `
      + 'If you DID answer one of these, this log does not hold your answer (a restore lost it, or the ledger never wrote it): answer it again if the card is open, and keep in mind that a check you called "rule wrong" is then missing from the missed figure.');
  }
  lines.push(`answers  ${ANSWERS_SENTENCE}`);
  return lines;
}
