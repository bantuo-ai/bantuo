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

export class PlaneClient {
  private readonly f: typeof fetch;
  private readonly o: ClientOptions;
  constructor(o: ClientOptions) { this.o = o; this.f = o.fetch ?? fetch; }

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
      });
      status = res.status;
      out = await res.json().catch(() => null);
    } catch (e) {
      error = (e as Error).message;
    }
    this.o.settled.append({ phase: 'outcome', method, path, attempt, status, body: null, ...(error ? { error: error.slice(0, 200) } : {}) });
    if (status !== null && status >= 200 && status < 300) return { ok: true, status, body: out };
    const code = out && typeof out === 'object' && 'code' in out ? String((out as { code: unknown }).code) : '';
    return { ok: false, status, body: out, error: error || `HTTP ${status}${code ? ` ${code}` : ''}` };
  }

  /** A read: one attempt (the plan falls back to its cache). */
  get(path: string): Promise<Reply> { return this.once('GET', path, null, 1); }

  async post(path: string, body: unknown, note?: Record<string, unknown>): Promise<Reply> {
    let last: Reply | undefined;
    for (let attempt = 1; attempt <= this.o.tries; attempt++) {
      last = await this.once('POST', path, body, attempt, note);
      if (last.ok || !retryable(last.status)) return last;
      if (attempt < this.o.tries && this.o.backoffMs > 0) await new Promise((r) => setTimeout(r, this.o.backoffMs * attempt));
    }
    return last!;
  }
}
