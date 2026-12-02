import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * The ruler's only tools (roadmap P3.8): a minimal read-only MCP server on stdio, JSON-RPC
 * one message per line. It answers `get_rules`, `get_precedents` and `get_party_history`.
 * In T2 the person has no accepted rules or confirmed precedents, so each returns an empty
 * list; later milestones serve them from the sweep plan. It has no tool that writes, sends
 * or reads a body, and it never opens a file or the network.
 */

export const SERVER_NAME = 'bantuo-rules';

const TOOLS = [
  {
    name: 'get_rules',
    description: 'The person\'s accepted rules for a decision type, each as ruleId@version with its text. Empty until rules exist.',
    inputSchema: { type: 'object', properties: { decisionType: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'get_precedents',
    description: 'Confirmed precedents for a decision type. Empty until the person confirms one.',
    inputSchema: { type: 'object', properties: { decisionType: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'get_party_history',
    description: 'What the person did with earlier items from this party. Empty in this version.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
] as const;

const RESULTS: Record<string, unknown> = {
  get_rules: { rules: [] },
  get_precedents: { precedents: [] },
  get_party_history: { history: [] },
};

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

/** One request in, one response out (null for notifications). Pure, for tests. */
export function handle(msg: Msg): Record<string, unknown> | null {
  const id = msg.id;
  if (id === undefined || id === null) return null; // a notification
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: typeof msg.params?.['protocolVersion'] === 'string' ? msg.params['protocolVersion'] : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: '0.1.0' },
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.['name'];
      if (typeof name !== 'string' || !(name in RESULTS)) return err(-32602, 'unknown tool');
      return ok({ content: [{ type: 'text', text: JSON.stringify(RESULTS[name]) }], isError: false });
    }
    default:
      return err(-32601, 'method not found');
  }
}

export function serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout) {
  const rl = createInterface({ input });
  rl.on('line', (line) => {
    let msg: Msg;
    try { msg = JSON.parse(line) as Msg; } catch { output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`); return; }
    const res = handle(msg);
    if (res) output.write(`${JSON.stringify(res)}\n`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serve();
