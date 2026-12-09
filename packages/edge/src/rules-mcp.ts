import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

/**
 * The ruler's only tools (roadmap P3.8): a minimal read-only MCP server on stdio, JSON-RPC
 * one message per line. It answers `get_rules`, `get_precedents` and `get_party_history`.
 * In T2 the person has no accepted rules or confirmed precedents, so each returns an empty
 * list; later milestones serve them from the sweep plan. It has no tool that writes, sends
 * or reads a body, and it never opens a file or the network.
 *
 * `--replay` (T4 P5 piece I, review of 12/3, L5): the mode the baseline replay starts its
 * ruler's server in. A replay rules a turn of the PAST whose answer (what the person did
 * next) is already known, so anything this server knows about the party or about confirmed
 * precedents is hindsight: a party history that says "the person replied to them" is the
 * label itself. In replay mode `get_party_history` and `get_precedents` are FROZEN AT EMPTY,
 * whatever the live tools would serve; `get_rules` answers as it does live (the rules a new
 * item would be ruled under today are part of the tuple being measured). The freeze is
 * here, in the server, and not in a prompt: no ruler process of a replay can be given a
 * history, whatever a later milestone makes the live tools return.
 */

export const SERVER_NAME = 'bantuo-rules';
/** The argument that starts the server frozen at empty (the replay's MCP config passes it). */
export const REPLAY_FLAG = '--replay';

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

export type RulesResults = Readonly<Record<'get_rules' | 'get_precedents' | 'get_party_history', unknown>>;

/** What the live tools serve today: nothing yet. A later milestone passes its own to `handle`. */
export const LIVE_RESULTS: RulesResults = {
  get_rules: { rules: [] },
  get_precedents: { precedents: [] },
  get_party_history: { history: [] },
};

/** What the hindsight tools answer in replay mode, whatever the live ones would. */
export const FROZEN_EMPTY = { get_precedents: { precedents: [] }, get_party_history: { history: [] } } as const;

export interface RulesServerOptions {
  /** Replay mode: party history and precedents are frozen at empty. */
  readonly replay?: boolean;
  /** What the live tools serve (default: `LIVE_RESULTS`). */
  readonly live?: RulesResults;
}

/** What one tool answers: the live result, or in replay mode the frozen empty one for the hindsight tools. */
export function toolResult(name: string, opts: RulesServerOptions = {}): unknown {
  const live = opts.live ?? LIVE_RESULTS;
  if (!Object.hasOwn(live, name)) return undefined;
  if (opts.replay === true && Object.hasOwn(FROZEN_EMPTY, name)) return FROZEN_EMPTY[name as keyof typeof FROZEN_EMPTY];
  return live[name as keyof RulesResults];
}

type Msg = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

/** One request in, one response out (null for notifications). Pure, for tests. */
export function handle(msg: Msg, opts: RulesServerOptions = {}): Record<string, unknown> | null {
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
      const result = typeof name === 'string' ? toolResult(name, opts) : undefined;
      if (result === undefined) return err(-32602, 'unknown tool');
      return ok({ content: [{ type: 'text', text: JSON.stringify(result) }], isError: false });
    }
    default:
      return err(-32601, 'method not found');
  }
}

export function serve(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout, opts: RulesServerOptions = {}) {
  const rl = createInterface({ input });
  rl.on('line', (line) => {
    let msg: Msg;
    try { msg = JSON.parse(line) as Msg; } catch { output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`); return; }
    const res = handle(msg, opts);
    if (res) output.write(`${JSON.stringify(res)}\n`);
  });
}

/** The server's options from its command line: replay mode exactly when `--replay` is among the arguments. */
export function optionsFromArgv(argv: readonly string[]): RulesServerOptions {
  return { replay: argv.includes(REPLAY_FLAG) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) serve(process.stdin, process.stdout, optionsFromArgv(process.argv.slice(2)));
