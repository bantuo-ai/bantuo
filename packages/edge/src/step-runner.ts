import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { hashCanonical } from '@bantuo/core';
import { checkInit, type InitNotes, type Refusal, type StepExpectation } from './startup-check.ts';

/**
 * Runs one agent step as its own `claude -p` process (roadmap P3.2), in an empty temporary
 * folder, with its prompt on stdin (never on the command line, where other processes can
 * read it), and with only the environment it needs (security review F8e). Reads the
 * stream-json output line by line:
 *
 *   1. the first event must be `system/init`, and it must pass the startup check, or the
 *      process is killed before it does anything else and the step is refused;
 *   2. every tool call the process makes must be on its allowlist and pass the step's
 *      watch (the reader's: select only the pinned browser, first; one navigate, to the page
 *      it was given; reads only on that tab, after the navigate's result), and every tool
 *      result must pass the watch's result check, or the process is killed;
 *   3. tool results are collected by call id. A step's data comes from tool results,
 *      never from the model's own text.
 *
 * **The permission relay (security review F7, 12/2).** A step started with
 * `--permission-prompt-tool` (the reader) asks the edge's own MCP server (`permit-mcp.ts`)
 * before every tool call runs, and that server asks this runner over a Unix socket. The
 * runner answers from the same watch that reads the stream, so the rules are one piece of
 * code applied twice: once BEFORE the call runs (a refused call is denied and never runs),
 * and once on the stream as before. Claude Code writes a call's `tool_use` event to the
 * stream before it asks for permission (observed 12/2 on 2.1.334, 14 ms apart), so the
 * runner waits until it has read that event, and every event before it (the results of
 * earlier calls), then answers: allow only a call the watch passed, with the exact input the
 * stream showed. Anything else, or no answer, is a deny. A tool result for a call the relay
 * never allowed means a tool ran without the check: the step is killed (PERMIT_MISSING).
 */

export type StepName = 'reader' | 'extractor' | 'ruler' | 'summarizer' | 'drafter';

export interface ToolUse { readonly id: string; readonly name: string; readonly input: unknown }
export interface ToolResult { readonly text: string; readonly isError: boolean }

export interface StepSpec {
  readonly name: StepName;
  readonly args: readonly string[];
  readonly expect: StepExpectation;
  readonly prompt: string;
  readonly timeoutMs: number;
  /** Return a reason to kill the step on this tool call, or null to let it run. */
  readonly watch?: (use: ToolUse) => WatchVerdict;
  /** Return a reason to kill the step on this tool result, or null to let it run. */
  readonly watchResult?: (toolUseId: string, result: ToolResult) => WatchVerdict;
  /**
   * The Unix socket the step's permission server relays to. When set, the runner answers
   * every permission request, and a tool result for a call it never allowed kills the step.
   */
  readonly permitSocket?: string;
  /** Extra environment for this step only, over the runner's (the email reader's `MCP_CONNECTION_NONBLOCKING=false`). */
  readonly env?: Readonly<Record<string, string>>;
}

/** Codes a watch may kill a step with, other than the plain TOOL_REFUSED. */
export type WatchCode = 'BROWSER_PIN' | 'READER_RULE';

/** A watch's answer: null lets the step run; a string kills it as TOOL_REFUSED; an object names its code. */
export type WatchVerdict = null | string | { readonly code: WatchCode; readonly detail: string };

export type FailureCode = Refusal['code'] | 'TOOL_REFUSED' | WatchCode | 'PERMIT_MISSING' | 'TIMEOUT' | 'STEP_FAILED' | 'SPAWN_FAILED';

/** Failures that mean the process did something it must not: every further agent step stops. */
export const CONDUCT_FAILURES: ReadonlySet<FailureCode> = new Set(['TOOL_REFUSED', 'BROWSER_PIN', 'READER_RULE', 'PERMIT_MISSING']);

export interface StepFailure {
  readonly code: FailureCode;
  readonly detail: string;
  /** True when the startup check refused the process. */
  readonly startup: boolean;
  /**
   * On a startup refusal: the tools the init report listed (names only, chosen by Claude Code and the person's connectors,
   * never by a model). The email reader learns from it which connector tools to deny next time (F4); nothing else reads it.
   */
  readonly initTools?: readonly string[];
  /** On a startup refusal: the MCP servers the init report listed (name, status, source), for the same purpose. */
  readonly initServers?: readonly InitServer[];
}

/** One MCP server as an init report lists it. */
export interface InitServer { readonly name: string; readonly status: string; readonly source?: string }

function initServersOf(ev: Record<string, unknown>): InitServer[] {
  const s = ev['mcp_servers'];
  if (!Array.isArray(s)) return [];
  return s.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null && typeof (x as { name?: unknown }).name === 'string')
    .slice(0, 200).map((x) => ({ name: String(x['name']).slice(0, 200), status: String(x['status'] ?? ''), ...(typeof x['source'] === 'string' ? { source: x['source'] } : {}) }));
}

export type StepResult =
  | {
    readonly ok: true;
    readonly claudeCodeVersion: string;
    /** What the startup check passed but reported: new built-ins, an unknown version, plugins allowed by the config. */
    readonly initNotes: InitNotes;
    readonly toolUses: ToolUse[];
    readonly toolResults: Map<string, ToolResult>;
    /** The `result` event's text: the model's final answer. */
    readonly resultText: string | null;
    /** Calls the permission relay allowed (empty without a relay). */
    readonly permitted: ReadonlySet<string>;
    /** The MCP servers the init report listed. */
    readonly initServers?: readonly InitServer[];
  }
  | { readonly ok: false; readonly failure: StepFailure; readonly claudeCodeVersion?: string };

export interface RunnerOptions {
  readonly bin: string;
  /** Explicit extra environment for every agent step (the config's `claudeEnv`). */
  readonly env?: Readonly<Record<string, string>>;
  /** Names of further variables passed through from the edge's own environment (the config's `passEnv`). */
  readonly passEnv?: readonly string[];
  /** Plugin names the person allowed whatever their source (the config's `allowPlugins`). */
  readonly allowPlugins?: readonly string[];
  /** The environment the step's variables are taken from (default: this process's). */
  readonly baseEnv?: NodeJS.ProcessEnv;
}

/**
 * What an agent step inherits from the edge's environment (security review F8e). `claude -p`
 * signs in with these alone (checked 12/2 with `env -i`: PATH, HOME, USER, LOGNAME, LANG,
 * TMPDIR). Everything else stays behind: `ANTHROPIC_BASE_URL` and the other `ANTHROPIC_*`
 * overrides, proxies, and whatever a parent session exports (a Claude Code session exports
 * its own messaging socket and token). A variable outside this list reaches a step only when
 * the config names it in `passEnv` or sets it in `claudeEnv`.
 */
export const STEP_ENV_ALLOWLIST: readonly string[] = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ'];

export function stepEnv(base: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>> = {}, pass: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of [...STEP_ENV_ALLOWLIST, ...pass]) {
    const v = base[k];
    if (typeof v === 'string') out[k] = v;
  }
  return { ...out, ...extra };
}

/** How long a permission request waits for its call to appear in the stream before it is denied. */
export const PERMIT_SYNC_MS = 10_000;

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c): c is { type: string; text: string } => typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'text' && typeof (c as { text?: unknown }).text === 'string')
      .map((c) => c.text).join('\n');
  }
  return '';
}

const sameInput = (a: unknown, b: unknown) => {
  try { return hashCanonical(a ?? null) === hashCanonical(b ?? null); } catch { return false; }
};

export function runStep(opts: RunnerOptions, spec: StepSpec): Promise<StepResult> {
  const cwd = mkdtempSync(join(tmpdir(), 'bantuo-step-'));
  return new Promise<StepResult>((resolve) => {
    let settled = false;
    let version: string | undefined;
    let notes: InitNotes | undefined;
    let sawFirst = false;
    let resultText: string | null = null;
    let resultError = false;
    const toolUses: ToolUse[] = [];
    const toolResults = new Map<string, ToolResult>();
    const allowed = new Set(spec.expect.tools);
    // The permission relay's view: calls the stream showed and the watch passed, by id.
    const passed = new Map<string, ToolUse>();
    const permitted = new Set<string>();
    const waiting = new Map<string, Array<() => void>>();
    const wake = (id?: string) => {
      for (const [k, fns] of waiting) if (id === undefined || k === id) { waiting.delete(k); for (const f of fns) f(); }
    };
    let server: Server | null = null;
    const sockets = new Set<Socket>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (r: StepResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      wake();
      for (const s of sockets) s.destroy();
      server?.close();
      rmSync(cwd, { recursive: true, force: true });
      resolve(r);
    };
    let initServers: InitServer[] = [];
    const fail = (code: FailureCode, detail: string, startup = false, initTools?: readonly string[], servers?: readonly InitServer[]) =>
      finish({ ok: false, failure: { code, detail: detail.slice(0, 500), startup, ...(initTools ? { initTools } : {}), ...(servers ? { initServers: servers } : {}) }, ...(version ? { claudeCodeVersion: version } : {}) });

    /** One permission request from the step's permission server. */
    const decide = async (req: { toolName?: unknown; input?: unknown; toolUseId?: unknown }): Promise<{ allow: boolean; message: string }> => {
      const id = typeof req.toolUseId === 'string' ? req.toolUseId : '';
      if (!settled && id && !passed.has(id)) {
        await new Promise<void>((r) => {
          const t = setTimeout(() => { r(); }, PERMIT_SYNC_MS);
          const list = waiting.get(id) ?? [];
          list.push(() => { clearTimeout(t); r(); });
          waiting.set(id, list);
        });
      }
      if (settled) return { allow: false, message: 'Refused by the Bantuo edge: this step was stopped.' };
      const use = passed.get(id);
      if (!use) {
        fail('TOOL_REFUSED', `a permission request for a call the stream never showed (${String(req.toolName).slice(0, 80)})`);
        return { allow: false, message: 'Refused by the Bantuo edge.' };
      }
      if (use.name !== req.toolName || !sameInput(use.input, req.input)) {
        fail('TOOL_REFUSED', `a permission request that differs from the call in the stream (${use.name})`);
        return { allow: false, message: 'Refused by the Bantuo edge.' };
      }
      permitted.add(id);
      return { allow: true, message: '' };
    };

    const start = () => {
      timer = setTimeout(() => fail('TIMEOUT', `no result within ${spec.timeoutMs} ms`), spec.timeoutMs);
      const c = spawn(opts.bin, [...spec.args], {
        cwd,
        env: stepEnv(opts.baseEnv ?? process.env, { ...opts.env, ...spec.env }, opts.passEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = c;
      c.on('error', (e) => fail('SPAWN_FAILED', e.message));
      c.stdin!.on('error', () => undefined); // a refused process may close stdin early
      c.stdin!.end(spec.prompt);
      let stderr = '';
      c.stderr!.on('data', (b: Buffer) => { if (stderr.length < 4000) stderr += b.toString(); });

      const rl = createInterface({ input: c.stdout! });
      rl.on('line', (line) => {
        if (settled) return;
        let ev: Record<string, unknown>;
        try { ev = JSON.parse(line) as Record<string, unknown>; } catch { return; }
        if (typeof ev !== 'object' || ev === null) return;

        if (!sawFirst) {
          sawFirst = true;
          const check = checkInit(ev, spec.expect, { allowPlugins: opts.allowPlugins ?? [] });
          if (!check.ok) {
            if (typeof ev['claude_code_version'] === 'string') version = ev['claude_code_version'];
            const t = ev['tools'];
            return fail(check.refusal.code, check.refusal.detail, true, Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string').slice(0, 2000) : undefined, initServersOf(ev));
          }
          version = check.claudeCodeVersion;
          notes = check.notes;
          initServers = initServersOf(ev);
          return;
        }

        const msg = ev['message'] as { content?: unknown } | undefined;
        const content = Array.isArray(msg?.content) ? (msg.content as Array<Record<string, unknown>>) : [];
        if (ev['type'] === 'assistant') {
          for (const item of content) {
            if (item['type'] !== 'tool_use') continue;
            const use: ToolUse = { id: String(item['id']), name: String(item['name']), input: item['input'] };
            if (!allowed.has(use.name)) return fail('TOOL_REFUSED', `called ${use.name}, not on the allowlist`);
            const why = spec.watch?.(use) ?? null;
            if (why) return typeof why === 'string' ? fail('TOOL_REFUSED', why) : fail(why.code, why.detail);
            toolUses.push(use);
            passed.set(use.id, use);
            wake(use.id);
          }
        } else if (ev['type'] === 'user') {
          for (const item of content) {
            if (item['type'] !== 'tool_result') continue;
            const id = String(item['tool_use_id']);
            const res: ToolResult = { text: toolResultText(item['content']), isError: item['is_error'] === true };
            if (spec.permitSocket && !permitted.has(id) && !res.isError) {
              const ran = passed.get(id)?.name ?? 'an unknown tool';
              return fail('PERMIT_MISSING', `${ran} ran without the permission relay allowing it: the preventive check is not in force`);
            }
            const why = spec.watchResult?.(id, res) ?? null;
            if (why) return typeof why === 'string' ? fail('TOOL_REFUSED', why) : fail(why.code, why.detail);
            toolResults.set(id, res);
          }
        } else if (ev['type'] === 'result') {
          resultText = typeof ev['result'] === 'string' ? ev['result'] : null;
          resultError = ev['is_error'] === true || ev['subtype'] !== 'success';
        }
      });

      let exitCode: number | null | undefined;
      let linesDone = false;
      const end = () => {
        if (settled || exitCode === undefined || !linesDone) return;
        if (!sawFirst) return fail('NO_INIT', `the process ended without an init event (exit ${exitCode}) ${stderr.slice(0, 200)}`, true);
        if (resultText === null || resultError) return fail('STEP_FAILED', `exit ${exitCode}, no successful result`);
        finish({ ok: true, claudeCodeVersion: version!, initNotes: notes!, toolUses, toolResults, resultText, permitted, initServers });
      };
      rl.on('close', () => { linesDone = true; end(); });
      c.on('close', (code) => { exitCode = code; end(); });
    };

    if (!spec.permitSocket) { start(); return; }
    // The relay: one JSON line in ({ toolName, input, toolUseId }), one JSON line out ({ allow, message }).
    const sock = spec.permitSocket;
    rmSync(sock, { force: true });
    server = createServer((s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => undefined);
      let buf = '';
      s.on('data', (b: Buffer) => {
        buf += b.toString();
        const nl = buf.indexOf('\n');
        if (nl < 0) { if (buf.length > 1 << 20) s.destroy(); return; }
        const line = buf.slice(0, nl);
        buf = '';
        let req: Record<string, unknown> = {};
        try { req = JSON.parse(line) as Record<string, unknown>; } catch { /* a bad request is a deny */ }
        void decide(req).then((a) => { if (!s.destroyed) s.end(`${JSON.stringify(a)}\n`); });
      });
    });
    server.on('error', (e) => fail('SPAWN_FAILED', `permission relay: ${e.message}`));
    server.listen(sock, () => { if (!settled) start(); });
  });
}
