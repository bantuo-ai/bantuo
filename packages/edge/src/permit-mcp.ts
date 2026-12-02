import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * The reader's permission server (security review F7, 12/2): a minimal stdio MCP server whose
 * one tool, `permit`, Claude Code calls through `--permission-prompt-tool` before every tool
 * call of the reader runs. It decides nothing itself: it relays each request over a Unix
 * socket (its only argument) to the step runner that started the process, which answers
 * from the same watch it applies to the stream (`step-runner.ts`), and returns that answer
 * in the form Claude Code expects:
 *
 *   allow: `{"behavior":"allow","updatedInput":<the input, unchanged>}`
 *   deny:  `{"behavior":"deny","message":"..."}`
 *
 * Observed 12/2 on Claude Code 2.1.334 with a real `claude -p` (no browser): the tool is
 * called with `{ tool_name, input, tool_use_id }` once per call, before the call runs; a deny
 * means the call never runs (the model gets an error result); an answer that is not one of
 * the two forms, or an error result, is also a deny; the permission tool does not appear in
 * the init report's `tools`, so the model cannot call it; and it is not asked about a tool
 * on `--allowedTools`, so the reader passes none.
 *
 * Any failure here (no socket, no answer within the time limit, a bad answer) is a deny.
 */

export const PERMIT_SERVER = 'bantuo-permit';
export const PERMIT_TOOL_NAME = 'permit';
export const PERMIT_TOOL = `mcp__${PERMIT_SERVER}__${PERMIT_TOOL_NAME}`;

const RELAY_TIMEOUT_MS = 60_000;

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };
type Decision = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };

const deny = (message: string): Decision => ({ behavior: 'deny', message: `Refused by the Bantuo edge: ${message}` });

/** Ask the step runner over its socket. */
export function relay(socketPath: string, req: { toolName: string; input: unknown; toolUseId: string }, timeoutMs = RELAY_TIMEOUT_MS): Promise<Decision> {
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    const end = (d: Decision) => { if (!done) { done = true; clearTimeout(t); s.destroy(); resolve(d); } };
    const t = setTimeout(() => end(deny('no answer from the edge')), timeoutMs);
    const s = connect(socketPath);
    s.on('error', () => end(deny('the edge is not listening')));
    s.on('connect', () => s.write(`${JSON.stringify(req)}\n`));
    s.on('data', (b: Buffer) => {
      buf += b.toString();
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        const a = JSON.parse(buf.slice(0, nl)) as { allow?: unknown; message?: unknown };
        const input = req.input;
        if (a.allow === true && typeof input === 'object' && input !== null && !Array.isArray(input)) end({ behavior: 'allow', updatedInput: input as Record<string, unknown> });
        else end(deny(typeof a.message === 'string' && a.message ? a.message : 'not allowed'));
      } catch { end(deny('a bad answer from the edge')); }
    });
    s.on('close', () => end(deny('the edge closed the request')));
  });
}

/** One request in, one response out (null for notifications). */
export async function handle(msg: Msg, socketPath: string): Promise<Record<string, unknown> | null> {
  const id = msg.id;
  if (id === undefined || id === null) return null;
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: typeof msg.params?.['protocolVersion'] === 'string' ? msg.params['protocolVersion'] : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: PERMIT_SERVER, version: '0.1.0' },
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({
        tools: [{
          name: PERMIT_TOOL_NAME,
          description: 'Permission check for the Bantuo reader. Called by Claude Code, not by the model.',
          inputSchema: {
            type: 'object',
            properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
            required: ['tool_name', 'input'],
          },
        }],
      });
    case 'tools/call': {
      const args = (msg.params?.['arguments'] ?? {}) as { tool_name?: unknown; input?: unknown; tool_use_id?: unknown };
      let d: Decision;
      if (msg.params?.['name'] !== PERMIT_TOOL_NAME) d = deny('unknown tool');
      else if (typeof args.tool_name !== 'string' || typeof args.tool_use_id !== 'string') d = deny('a request without a tool name and call id');
      else d = await relay(socketPath, { toolName: args.tool_name, input: args.input, toolUseId: args.tool_use_id });
      return ok({ content: [{ type: 'text', text: JSON.stringify(d) }], isError: false });
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } };
  }
}

export function serve(socketPath: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  const rl = createInterface({ input });
  rl.on('line', (line) => {
    let msg: Msg;
    try { msg = JSON.parse(line) as Msg; } catch { output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`); return; }
    void handle(msg, socketPath).then((res) => { if (res) output.write(`${JSON.stringify(res)}\n`); });
  });
  rl.on('close', () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sock = process.argv[2];
  if (!sock) { process.stderr.write('usage: permit-mcp <socket>\n'); process.exit(64); }
  serve(sock);
}
