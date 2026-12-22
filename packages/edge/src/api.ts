import type { SettledLog } from './settled-log.ts';

/**
 * The edge's client for the plane's seat API (design, "Edge to plane contract"). Every
 * request is written to the settled log with the exact body sent, BEFORE it is sent (a
 * `sent` line), then its `outcome` (security review F8b, 12/2: written after the answer, a
 * request whose answer never came, or a process killed mid-request, left no line for a body
 * that may have left the machine). A POST that gets no
 * answer, a 5xx or a 429 is sent again with the same body, so the plane's idempotency key
 * (derived from the body) is the same; after `tries` attempts the work is kept for the
 * next sweep (roadmap P3.10). A 4xx other than 429 is an answer and is not retried.
 */

export type Reply = { ok: true; status: number; body: unknown } | { ok: false; status: number | null; body: unknown; error: string };

export interface ClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly settled: SettledLog;
  readonly tries: number;
  readonly backoffMs: number;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const retryable = (status: number | null) => status === null || status === 429 || status >= 500;

/** The code of a refusal, when the answer's body carries one (a closed word, never text). */
export function replyCode(body: unknown): string {
  const c = body && typeof body === 'object' && 'code' in body ? (body as { code: unknown }).code : undefined;
  return typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(c) ? c : '';
}

/**
 * Whether a sweep plan says its ledger TAKES the word that a content hash is keyed
 * (`capabilities.contentKeyed === true`; 12/7). Only then does an item digest carry
 * `contentKeyed`: a ledger built before the word refuses a body with a key it does not know.
 */
export function planTakesKeyed(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { contentKeyed?: unknown }).contentKeyed === true;
}

/**
 * Whether a sweep plan says its ledger takes the queue skip line's report (`capabilities.skipLine === true`; cutover
 * piece B1). Only then does the edge post one: a ledger without it has no such route.
 */
export function planTakesSkipLine(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { skipLine?: unknown }).skipLine === true;
}

/**
 * Whether a sweep plan says its ledger takes the queue close for answered cards (`capabilities.cardClose === true`;
 * vocabulary version 8). Only then does an X sweep post `POST /v1/cards/close`: a ledger without it has no such route.
 */
export function planTakesCardClose(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { cardClose?: unknown }).cardClose === true;
}

/**
 * Whether a sweep plan says its ledger takes reply proofs (`capabilities.cardProof === true`; 12/16). Only then does an X
 * sweep post `POST /v1/cards/proof`: a ledger without it has no such route.
 */
export function planTakesCardProof(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { cardProof?: unknown }).cardProof === true;
}

/**
 * Whether a sweep plan says its ledger takes a LinkedIn DM party's member id as `party.profileUrl`
 * (`capabilities.partyMemberId === true`; party keys P2, 12/20). Only then does the edge put the member id read from the
 * conversation's pane on a DM digest.
 */
export function planTakesPartyMemberId(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { partyMemberId?: unknown }).partyMemberId === true;
}

/**
 * Whether a sweep plan says the person's party-keys switch is ON (`capabilities.partyKeys === true`; the plane says it from
 * party keys P3b, 12/20 design). Only then does the edge read a new LinkedIn conversation's pane before its first post and
 * hold that post (at most `MEMBER_WAIT_SWEEPS` sweeps) until the member id is known. Off: the sweep is exactly as before.
 */
/**
 * Party keys P3b (review of #13074): whether the person's switch is ON, so a NEW item gets a key (`capabilities.partyKeysNew`).
 * Only then does a new conversation's first post wait for its member id. `partyKeys` alone (some item is keyed, the switch
 * may be off) means: send member ids, and wait on a CHANGED post of an item the ledger keyed.
 */
export function planPartyKeysNew(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { partyKeysNew?: unknown }).partyKeysNew === true;
}

export function planPartyKeysOn(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { partyKeys?: unknown }).partyKeys === true;
}

/**
 * Whether a sweep plan says its ledger takes an X party's numeric author id (`capabilities.partyAuthorId === true`; party
 * keys P1, 12/20). Only then does the edge put `party.authorId` on a digest: a ledger built before it refuses the post.
 */
export function planTakesPartyAuthorId(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { partyAuthorId?: unknown }).partyAuthorId === true;
}

/**
 * Whether a sweep plan says its ledger takes a ruling's alternate draft (`capabilities.altDraft === true`; X parity, 12/16).
 * Only then does an X sweep ask the drafter for one and send it: a ledger built before the field refuses a ruling that
 * carries it (bodies are strict).
 */
export function planTakesAltDraft(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { altDraft?: unknown }).altDraft === true;
}

/**
 * Whether a sweep plan says its ledger takes re-drafts (`capabilities.redraft === true`; cutover gap C6). Only then does the
 * edge read the open requests and answer them: a ledger without it has no such routes.
 */
export function planTakesRedraft(plan: unknown): boolean {
  const caps = typeof plan === 'object' && plan !== null ? (plan as { capabilities?: unknown }).capabilities : undefined;
  return typeof caps === 'object' && caps !== null && (caps as { redraft?: unknown }).redraft === true;
}

/**
 * The edge as witness (F7 piece 3; `witness.ts`): what the client asks of the journal. Absent
 * (`witness.enabled` off, or a ledger that issues no receipts), `post` is exactly what it was.
 *   `begin`     journals the request BEFORE it is sent and gives the fields it carries: a new
 *               post id, the newest receipt held (or the one named), the edge's clock.
 *   `answered`  completes the row with the answer; a request that got none stays open.
 */
export interface WitnessPort {
  witnessed(path: string): boolean;
  begin(path: string, body: unknown, o?: WitnessSend): { n: number; witness: { post: string; after: string | null; edgeAt: string } };
  answered(n: number, reply: Reply, o?: { resend?: boolean }): void;
  /**
   * The copy guard (CG-b): asked AFTER a new request's row is journaled and BEFORE it leaves. Null: send it. A reply: the
   * request was stopped and never left (its row stays open, marked stopped). Absent, or the guard off: never asked.
   * Never asked before a request sent again (`resend`).
   */
  guard?(n: number): Promise<Reply | null>;
}
/** `after`: name this receipt instead of the newest one (a question to the ledger: does it hold it?). */
export interface WitnessSend { readonly after: string | null; readonly probe: true }

/** The ledger's refusal of a post id that already has a receipt for another request (or whose request would now write again). */
export const WITNESS_POST_REUSED = 'WITNESS_POST_REUSED';

export class PlaneClient {
  private readonly f: typeof fetch;
  private readonly o: ClientOptions;
  constructor(o: ClientOptions) { this.o = o; this.f = o.fetch ?? fetch; }

  private port: WitnessPort | null = null;
  /** From here on, every post to a route the journal covers is journaled and carries its witness fields. */
  useWitness(port: WitnessPort) { this.port = port; }

  private async once(method: 'GET' | 'POST', path: string, body: unknown, attempt: number, note?: Record<string, unknown>): Promise<Reply> {
    let status: number | null = null;
    let out: unknown = null;
    let error = '';
    this.o.settled.append({ phase: 'sent', method, path, attempt, status: null, body: method === 'POST' ? body : null, ...(note ? { note } : {}) });
    try {
      const res = await this.f(new URL(path, this.o.baseUrl), {
        method,
        headers: { authorization: `Bearer ${this.o.token}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
        // A redirect is never followed: the bearer token and the body go only to the configured plane (GAP-198 c).
        redirect: 'error',
      });
      status = res.status;
      out = await res.json().catch(() => null);
    } catch (e) {
      error = (e as Error).message;
    }
    this.o.settled.append({ phase: 'outcome', method, path, attempt, status, body: null, ...(error ? { error: error.slice(0, 200) } : {}) });
    if (status !== null && status >= 200 && status < 300) return { ok: true, status, body: out };
    // Only a closed word reaches `error` (and from there the sweep report): never the plane's free text (GAP-205).
    const code = replyCode(out);
    return { ok: false, status, body: out, error: error || `HTTP ${status}${code ? ` ${code}` : ''}` };
  }

  /** A read: one attempt (the plan falls back to its cache). */
  get(path: string): Promise<Reply> { return this.once('GET', path, null, 1); }

  /**
   * `final` (T4 P5): statuses that are an answer for THIS post and are not sent again, though
   * they are 5xx. The outcomes post passes 501: "not in this plane yet" does not change within
   * a sweep. Every other post is retried exactly as before.
   */
  async post(path: string, body: unknown, note?: Record<string, unknown>, final?: readonly number[], witness?: WitnessSend): Promise<Reply> {
    const port = this.port;
    if (port === null || !port.witnessed(path)) return this.send(path, body, note, final);
    // F7 piece 3. ONE post id per request, made here: the retries inside `send` are the same bytes under the same id, so
    // the ledger answers a request it already took with its first receipt and writes nothing. The row is journaled BEFORE
    // the first byte leaves. When the ledger says the id cannot be used again (`WITNESS_POST_REUSED`: the same body
    // would now write), the request goes once more under a NEW id, as a new row. Once: a second refusal is the answer.
    let last!: Reply;
    for (let round = 1; round <= 2; round++) {
      const row = port.begin(path, body, witness);
      // The copy guard: journaled FIRST (above), asked second. A request it stops stays an open row and is not sent.
      const stopped = port.guard ? await port.guard(row.n) : null;
      if (stopped !== null) return stopped;
      last = await this.send(path, { ...(body as Record<string, unknown>), witness: row.witness }, note, final);
      port.answered(row.n, last);
      if (!(last.status === 409 && replyCode(last.body) === WITNESS_POST_REUSED)) break;
    }
    return last;
  }

  /**
   * A journaled request that never got its answer (the process died, the ledger was away), sent again by a LATER sweep:
   * the SAME bytes, so the same post id. Never under a new id: whatever of it is still due, the sweep sends itself.
   */
  async resend(path: string, sent: unknown, n: number): Promise<Reply> {
    const last = await this.send(path, sent, { witness: 'the same request again: it had no answer' });
    this.port?.answered(n, last, { resend: true });
    return last;
  }

  private async send(path: string, body: unknown, note?: Record<string, unknown>, final?: readonly number[]): Promise<Reply> {
    let last: Reply | undefined;
    for (let attempt = 1; attempt <= this.o.tries; attempt++) {
      last = await this.once('POST', path, body, attempt, note);
      if (last.ok || !retryable(last.status) || (last.status !== null && final?.includes(last.status))) return last;
      if (attempt < this.o.tries && this.o.backoffMs > 0) await new Promise((r) => setTimeout(r, this.o.backoffMs * attempt));
    }
    return last!;
  }
}
