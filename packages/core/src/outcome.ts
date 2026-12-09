import {
  OUTCOME_NO_REPLY, OUTCOME_REPLIED, TIMESTAMP, WHOLE_SECOND,
  type DraftClass, type Outcome, type OutcomeBasis, type OutcomeRejectCode, type PackOutcome,
} from './wire.ts';

/**
 * T4 P5: outcomes (spec `2026-12-03-t4-p5-outcomes-spec.md`, sections 2, 3 and 5). Pure
 * functions only: no I/O, no clock. Every time is an argument.
 */

/** The most tokens of each text `replyDistance` compares. A draft is at most 2,000 characters, so at most 2,000 tokens. */
export const REPLY_TOKEN_CAP = 2000;
/** "Lightly edited" (C8): a distance from 1 to this. Computed where it is shown; not a class. */
export const LIGHTLY_EDITED_MAX = 20;
/** The highest distance that is still `edited`; above it the reply is `rewritten`. */
export const EDITED_MAX = 50;

const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}';
/**
 * One token (spec 2.1, step 5): a Han, Hiragana or Katakana character; elsewhere a run of
 * letters and digits with an inner apostrophe allowed. A combining mark that NFKC left
 * standing continues its run (it is neither white space nor punctuation; Builder's call).
 */
const TOKEN = new RegExp(`[${CJK}]|(?:(?![${CJK}])[\\p{L}\\p{N}\\p{M}])+(?:'(?:(?![${CJK}])[\\p{L}\\p{N}\\p{M}])+)*`, 'gu');

/**
 * A text as `replyDistance` compares it (spec 2.1), in this order: Unicode NFKC; `\r\n` and
 * `\r` to `\n`; curly quotes to straight quotes and every dash character to `-`; lower case
 * (no locale); then tokens. White space and punctuation are not tokens. The tokens of the
 * joined tokens are the same tokens, so text that was normalised before is not changed.
 * At most `cap` tokens are returned; the rest of the text is not read. Linear in the text.
 *
 * The tokeniser's limits (review of 12/3, L9): a symbol or an emoji is not a token, so a
 * reply that differs from its draft only by an emoji, a currency sign or punctuation has
 * distance 0. A script written without spaces that is not Han, Hiragana or Katakana (Thai,
 * Lao, Khmer, Burmese) tokenises per unbroken run, so one changed word there can change a
 * whole clause's token; Hangul tokenises per space-separated word.
 */
export function replyTokens(text: string, cap = REPLY_TOKEN_CAP): string[] {
  const s = text.normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\p{Pd}/gu, '-')
    .toLowerCase();
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(s); m !== null && out.length < cap; m = TOKEN.exec(s)) out.push(m[0]);
  TOKEN.lastIndex = 0;
  return out;
}

/** The class of a distance (spec 2.2): 0 is `as-written`, 1 to 50 `edited`, 51 to 100 `rewritten`. */
export function draftClassOf(distancePct: number): DraftClass {
  if (!Number.isInteger(distancePct) || distancePct < 0 || distancePct > 100) throw new Error('distancePct must be an integer from 0 to 100');
  return distancePct === 0 ? 'as-written' : distancePct <= EDITED_MAX ? 'edited' : 'rewritten';
}

/** Edit distance over two integer sequences (insert, delete, replace, each 1). Two rows of memory. */
function lev(a: Int32Array, b: Int32Array): number {
  // Equal ends cost nothing and are the common case (a draft sent with one word changed).
  let start = 0;
  let ea = a.length;
  let eb = b.length;
  while (start < ea && start < eb && a[start] === b[start]) start++;
  while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const n = ea - start;
  const m = eb - start;
  if (n === 0) return m;
  if (m === 0) return n;
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    const ai = a[start + i - 1];
    for (let j = 1; j <= m; j++) {
      const sub = prev[j - 1]! + (ai === b[start + j - 1] ? 0 : 1);
      const del = prev[j]! + 1;
      const ins = cur[j - 1]! + 1;
      cur[j] = sub < del ? (sub < ins ? sub : ins) : (del < ins ? del : ins);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m]!;
}

/**
 * How far a sent reply is from its draft (spec 2.2):
 *
 *   distancePct = round(100 * lev(draftTokens, sentTokens) / max(len(draftTokens), len(sentTokens)))
 *
 * Both texts are normalised here (`replyTokens`), whatever the caller did before; a text
 * that was normalised already gives the same tokens. Returns the class and the integer, and
 * NOTHING else: no length, no token, no text (F4). Both empty: null (no class).
 *
 * Symmetric; 0 exactly when the token sequences are equal; from 0 to 100.
 * Cost: O(n * m) time and O(m) memory over the tokens, each side capped at REPLY_TOKEN_CAP
 * (2,000), so at most 4 million cells whatever the input's length; the text itself is read
 * once, up to its 2,001st token. A text over the cap is compared on its first 2,000 tokens;
 * when those are equal and either text goes on past the cap, the texts are not known to be
 * equal, so the distance is 1 (`edited`), never 0 (review of 12/3, M5: `as-written` must mean
 * the token sequences are equal, which is what the plane may infer from it).
 *
 * What the pair can reveal (L9): the plane has the draft, so for a very short draft the
 * integer narrows the edit. A 2-token draft can only give 0, 50 or 100 (or n/(n+k) forms for
 * a longer reply), so the distance says how many tokens changed and bounds the sent length
 * in tokens. It names no token and no position. The scale is not coarsened for short drafts.
 */
export function replyDistance(draft: string, sent: string): { draftClass: DraftClass; distancePct: number } | null {
  const fullA = replyTokens(draft, REPLY_TOKEN_CAP + 1);
  const fullB = replyTokens(sent, REPLY_TOKEN_CAP + 1);
  const truncated = fullA.length > REPLY_TOKEN_CAP || fullB.length > REPLY_TOKEN_CAP;
  const a = fullA.slice(0, REPLY_TOKEN_CAP);
  const b = fullB.slice(0, REPLY_TOKEN_CAP);
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return null;
  const ids = new Map<string, number>();
  const intern = (ts: string[]) => Int32Array.from(ts, (t) => {
    let id = ids.get(t);
    if (id === undefined) { id = ids.size; ids.set(t, id); }
    return id;
  });
  const d = lev(intern(a), intern(b));
  // A distance above 0 never rounds down to 0: `as-written` means the token sequences are equal,
  // which is what the plane may infer from it (spec 2.4).
  // Equal up to the cap with more text after it on either side: not known to be equal (M5).
  const distancePct = d === 0 ? (truncated ? 1 : 0) : Math.max(1, Math.round((100 * d) / longest));
  return { draftClass: draftClassOf(distancePct), distancePct };
}

/** A timestamp of the wire's form as whole microseconds since the epoch, so two can be compared exactly. */
export function tsMicros(ts: string): number {
  if (!TIMESTAMP.test(ts)) throw new Error('not a timestamp');
  const ms = Date.parse(`${ts.slice(0, 19)}Z`);
  if (Number.isNaN(ms)) throw new Error('not a timestamp');
  const frac = ts.length > 20 ? ts.slice(20, -1) : '';
  return ms * 1000 + Number(frac.padEnd(6, '0') || '0');
}

/**
 * A timestamp cut to its whole second (review of 12/3, L9). An outcome's `observedAt` is
 * whole seconds on the wire and in the log (`Outcome`, `outcome.observed`): the edge calls
 * this on its clock's reading before it posts. Sub-second precision is refused there, never
 * silently dropped.
 */
export function toWholeSecond(ts: string): string {
  if (!TIMESTAMP.test(ts)) throw new Error('not a timestamp');
  const out = `${ts.slice(0, 19)}Z`;
  if (!WHOLE_SECOND.test(out) || Number.isNaN(Date.parse(out))) throw new Error('not a timestamp');
  return out;
}

/** The bases that confirm an outcome (spec 3.5). The list is an inference from a preview's first words (F3). */
export const CONFIRMING_BASES: readonly OutcomeBasis[] = ['thread', 'connections', 'followers'];

/**
 * Whether one observation is confirmed: a confirming basis, whatever the outcome.
 *
 * Changed 12/3 after the review of the edge's outcome step (M1): a `no-reply` used to confirm
 * on any basis. It confirms only on `thread` now. The list row cannot tell "nobody answered"
 * from "the person answered and the sender then repeated their last message" (the row's change
 * key is the name and the preview), so a `no-reply` read from the `list` is recorded and never
 * scores, exactly like a `replied` read from the list. The edge posts a `no-reply` with basis
 * `thread` only after it read the conversation and found the message the ruling answered still
 * the newest one.
 */
export function isConfirming(o: { outcome: string; basis: string }): boolean {
  return (CONFIRMING_BASES as readonly string[]).includes(o.basis);
}

/**
 * Whether the class and the distance of an outcome hold together, and may be there at all,
 * as far as the outcome itself says (spec 3.1): both or neither; the class is the distance's
 * class (2.2); and only a `replied` read on a `thread` carries them. Null when it holds.
 */
export function draftClassRefusal(o: Pick<Outcome, 'outcome' | 'basis' | 'draftClass' | 'distancePct'>): 'DRAFT_CLASS_NOT_ALLOWED' | 'CLASS_DISTANCE_MISMATCH' | null {
  if (o.draftClass === undefined && o.distancePct === undefined) return null;
  if (o.outcome !== OUTCOME_REPLIED || o.basis !== 'thread') return 'DRAFT_CLASS_NOT_ALLOWED';
  if (o.draftClass === undefined || o.distancePct === undefined) return 'CLASS_DISTANCE_MISMATCH';
  if (!Number.isInteger(o.distancePct) || o.distancePct < 0 || o.distancePct > 100) return 'CLASS_DISTANCE_MISMATCH';
  return draftClassOf(o.distancePct) === o.draftClass ? null : 'CLASS_DISTANCE_MISMATCH';
}

/** How far ahead of the plane's clock an edge's `observedAt` may be (spec 3.1). */
export const OUTCOME_FUTURE_SLACK_MS = 5 * 60 * 1000;

const DAY_MICROS = 24 * 60 * 60 * 1000 * 1000;

/**
 * THE due time of a ruling's `no-reply` (changed 12/3 after the review of the plane's
 * outcomes endpoint): the ruling's OWN. The `at` of its `ruling.recorded` event plus the
 * kind's `dueDays`, as declared in the manifest the item named at that ruling
 * (`kindNoReplyDays`). Never a card's due date, and the same for every ruling: drawn or not,
 * on a card or not, held back or not. So when a `no-reply` is first taken says nothing about
 * whether a ruling was drawn, or whether its card was held back by another ruling's check.
 *
 * `rulingAt` is a timestamp of the wire's form; `dueDays` a whole number of days from 1, or
 * null for a kind that declares none: then null (the kind takes no `no-reply`). The result is
 * a timestamp, to the millisecond when `rulingAt` is, else to the microsecond. The ledger's
 * door, the sampler (`check.drawn.dueAt`) and the verifier's check 8 all call this.
 */
export function noReplyDueOf(rulingAt: string, dueDays: number | null): string | null {
  if (dueDays === null) return null;
  if (!Number.isSafeInteger(dueDays) || dueDays < 1) throw new Error('dueDays is a whole number of days, 1 or more');
  const micros = tsMicros(rulingAt) + dueDays * DAY_MICROS;
  const iso = new Date(Math.floor(micros / 1000)).toISOString();
  const rest = micros % 1000;
  return rest === 0 ? iso : `${iso.slice(0, -1)}${String(rest).padStart(3, '0')}Z`;
}

/** What `outcomeRefusal` needs to know of the ruling and its kind. */
export interface OutcomeContext {
  /** The kind's outcome set, from the item's manifest (`kindOutcomeSpec`). */
  readonly set: readonly PackOutcome[];
  /** The `at` of the ruling's `ruling.recorded` event (the plane's clock). */
  readonly rulingAt: string;
  /**
   * When the ruling's `no-reply` is due: `noReplyDueOf(the ruling event's at, the kind's declared
   * dueDays)`, the ruling's own time and never a card's (changed 12/3 after review). Null only
   * for a kind whose manifest declares no `dueDays`: it takes no `no-reply`.
   */
  readonly dueAt: string | null;
  readonly voided: boolean;
  readonly hasDraft: boolean;
  /** The plane's clock now (the verifier passes the outcome event's `at`). */
  readonly now: string;
  /**
   * O6 (12/5): the `at` of the ruling's `check.drawn`, or null when it was not drawn. The
   * ledger passes it for EVERY ruling (it reads the silent-check row for all alike); the
   * verifier reads it from the events. An outcome is never dated before its ruling's draw.
   */
  readonly drawnAt?: string | null;
}

/**
 * How long after its ruling an outcome can first be observed (O6, 12/5: it was the ledger's
 * door alone, so the verifier could not recompute a refusal the door made, nor refuse what
 * the door would have). `observedAt` is in whole seconds and must be AFTER the ruling
 * event's second, rounded up, plus this. Two reasons. A draw is dated a few milliseconds
 * after its ruling, and the fold refuses an outcome that is not after the DRAW: without a
 * margin, an outcome dated in the same second as a silent ruling would be refused where a
 * shown ruling's is taken, which tells the two apart. And no page read follows its own
 * ruling's acknowledgement that fast: the edge observes in a later sweep.
 */
export const OUTCOME_AFTER_RULING_MS = 2000;

/** The earliest moment a ruling's outcome may be dated after, as a timestamp: the ruling's second, rounded up, plus the margin; or its draw's time when that is later. */
export function outcomeFloor(rulingAt: string, drawnAt: string | null = null): string {
  const floor = Math.ceil(Date.parse(rulingAt) / 1000) * 1000 + OUTCOME_AFTER_RULING_MS;
  // A draw later than the margin (a transaction that stalled for seconds) still comes first: the fold would refuse otherwise.
  return new Date(Math.max(floor, drawnAt === null ? 0 : Date.parse(drawnAt))).toISOString();
}

/**
 * Why one outcome is refused, or null (spec 3.1, in the table's order). The plane's door
 * and the verifier's check 8 call this same function. The I4 guard at the door is
 * `OUTCOME_BEFORE_RULING`: `observedAt` must be AFTER the ruling event's `at`. A `no-reply`
 * exists only at or after the ruling's own due time (F13; `noReplyDueOf`); a kind that
 * declares no `dueDays` takes none (`OUTCOME_BEFORE_DUE`: it is never due).
 */
export function outcomeRefusal(o: Outcome, ctx: OutcomeContext): OutcomeRejectCode | null {
  const spec = ctx.set.find((x) => x.outcome === o.outcome);
  if (!spec || !spec.bases.includes(o.basis)) return 'OUTCOME_NOT_IN_MANIFEST';
  const at = tsMicros(o.observedAt);
  // O6 (12/5): the floor is core's, so the door and the verifier's check 8 hold the same margin.
  let floor: number;
  try { floor = tsMicros(outcomeFloor(ctx.rulingAt, ctx.drawnAt ?? null)); } catch { return 'OUTCOME_BEFORE_RULING'; }
  if (!(at > floor)) return 'OUTCOME_BEFORE_RULING';
  if (at > tsMicros(ctx.now) + OUTCOME_FUTURE_SLACK_MS * 1000) return 'OUTCOME_IN_FUTURE';
  // O7 (12/5): a `no-reply` exists only when BOTH clocks are at or past its due time. `observedAt` is the edge's clock, and
  // the slack lets it run up to 5 minutes ahead of the ledger's: on that clock alone a `no-reply` could be posted before it was due.
  if (o.outcome === OUTCOME_NO_REPLY && (ctx.dueAt === null || at < tsMicros(ctx.dueAt) || tsMicros(ctx.now) < tsMicros(ctx.dueAt))) return 'OUTCOME_BEFORE_DUE';
  if (ctx.voided && (o.outcome === OUTCOME_NO_REPLY || o.basis !== 'thread')) return 'RULING_VOIDED';
  if ((o.draftClass !== undefined || o.distancePct !== undefined) && !ctx.hasDraft) return 'DRAFT_CLASS_NOT_ALLOWED';
  return draftClassRefusal(o);
}

/** How a silent ruling compares with what was observed (spec 5.2). `open`: nothing confirmed yet, or nothing that can be scored. */
export type SilentResult = 'match' | 'mismatch' | 'open';

/**
 * Score a silent check (spec 5.2). The comparison is against the ruling's OWN action (the
 * action segment of its decision type), never an adapted recommendation: this function takes
 * no other action. `match` when the confirmed outcome's actions include it, `mismatch` when
 * they do not; `open` with no outcome, with one that is not confirmed (a reply, or a `no-reply`, seen only
 * in the list), or with one that matches no action at all (a follower's `connected`).
 */
export function silentResult(rulingAction: string, observed: { outcome: string; basis: string; actions: readonly string[] } | null): SilentResult {
  if (observed === null || !isConfirming(observed) || observed.actions.length === 0) return 'open';
  return observed.actions.includes(rulingAction) ? 'match' : 'mismatch';
}
