/**
 * The startup check (roadmap P3.2; design, "One process per agent step, checked at
 * startup"). Every agent step is its own `claude -p` process. Its first stream event is a
 * `system/init` report of what the process can reach. The orchestrator compares it with
 * the step's allowlist and refuses the step on any difference:
 *
 *   - `tools` must equal the step's tools exactly, as a set (one more or one fewer refuses);
 *   - `mcp_servers` names must equal the step's servers exactly;
 *   - `model` must equal the pinned model, and `permissionMode` the step's mode when it names one;
 *   - every `plugins` entry must be a built-in plugin of the reported Claude Code version.
 *     A plugin can carry hooks, which run code whatever tools the model has. The built-in
 *     list is pinned per version; an unknown version is refused until its list is pinned.
 *
 * There is no deny list here. Anything not on the allowlist, known or new, fails.
 */

/**
 * Plugins that ship with Claude Code, per version, as `claude -p --safe-mode` reports them
 * (observed 12/2 on 2.1.334). A new Claude Code version is refused until its list is added
 * here, after checking what it reports.
 *
 * The list is not fixed per version: a built-in mod can appear in some processes and not
 * others (sign-in or rollout state). `cc-plugin-easel` is one: a built-in mod that gives
 * Claude a chart tool, on by default for claude.ai subscription sign-ins from 2.1.321, and
 * not stopped by `--safe-mode` or `--bare` (https://code.claude.com/docs/en/plugins/mods/overview).
 * It was refused once on 12/2 before it was added here. When a new plugin is refused, check
 * the docs before adding it: the name on this list AND the `<name>@builtin` source are both
 * required, because a source label alone proves nothing. Any tool a built-in mod adds is still
 * refused by the exact tool-set check.
 */
export const BUILTIN_PLUGINS: Readonly<Record<string, readonly string[]>> = {
  '2.1.334': ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-privacy', 'cc-plugin-plugin-authoring', 'cc-plugin-verbs', 'cc-plugin-easel'],
};

export interface StepExpectation {
  readonly tools: readonly string[];
  readonly mcpServers: readonly string[];
  readonly model: string;
  /**
   * The permission mode the init report must show, when set. A step that relies on
   * `--permission-prompt-tool` must run in `default` mode, or a managed setting could put it
   * in a mode that never asks (security review F7).
   */
  readonly permissionMode?: string;
}

export const REFUSAL_CODES = [
  'NO_INIT', 'BAD_INIT', 'TOOLS_MISMATCH', 'MCP_MISMATCH', 'MODEL_MISMATCH', 'PERMISSION_MODE', 'UNKNOWN_VERSION', 'PLUGIN_NOT_BUILTIN',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

export interface Refusal {
  readonly code: RefusalCode;
  readonly detail: string;
}

export type InitCheck = { ok: true; claudeCodeVersion: string } | { ok: false; refusal: Refusal };

const isStrArray = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');

function setDiff(got: readonly string[], want: readonly string[]): string | null {
  const g = new Set(got), w = new Set(want);
  const extra = [...g].filter((x) => !w.has(x)).sort();
  const missing = [...w].filter((x) => !g.has(x)).sort();
  // A repeated entry is a difference too: the report must be the set, once each.
  const repeated = got.length !== g.size;
  if (!extra.length && !missing.length && !repeated) return null;
  return [extra.length ? `extra: ${extra.join(', ')}` : '', missing.length ? `missing: ${missing.join(', ')}` : '', repeated ? 'repeated entries' : '']
    .filter(Boolean).join('; ');
}

const refuse = (code: RefusalCode, detail: string): InitCheck => ({ ok: false, refusal: { code, detail: detail.slice(0, 500) } });

/** Check one process's init event against its step's allowlist. Pure. */
export function checkInit(init: unknown, want: StepExpectation, builtins = BUILTIN_PLUGINS): InitCheck {
  if (typeof init !== 'object' || init === null) return refuse('NO_INIT', 'no init event');
  const e = init as Record<string, unknown>;
  if (e['type'] !== 'system' || e['subtype'] !== 'init') return refuse('NO_INIT', 'the first event is not system/init');

  const version = e['claude_code_version'];
  if (typeof version !== 'string') return refuse('BAD_INIT', 'no claude_code_version');
  const tools = e['tools'];
  if (!isStrArray(tools)) return refuse('BAD_INIT', 'tools is not a list of names');
  const servers = e['mcp_servers'];
  if (!Array.isArray(servers) || !servers.every((s) => typeof s === 'object' && s !== null && typeof (s as { name?: unknown }).name === 'string')) {
    return refuse('BAD_INIT', 'mcp_servers is not a list of named servers');
  }
  const plugins = e['plugins'];
  if (!Array.isArray(plugins)) return refuse('BAD_INIT', 'plugins is not a list');

  const t = setDiff(tools, want.tools);
  if (t) return refuse('TOOLS_MISMATCH', t);
  const m = setDiff(servers.map((s) => (s as { name: string }).name), want.mcpServers);
  if (m) return refuse('MCP_MISMATCH', m);
  if (e['model'] !== want.model) return refuse('MODEL_MISMATCH', `reported ${String(e['model'])}, pinned ${want.model}`);
  if (want.permissionMode !== undefined && e['permissionMode'] !== want.permissionMode) {
    return refuse('PERMISSION_MODE', `reported ${String(e['permissionMode'])}, required ${want.permissionMode}`);
  }

  const allowed = builtins[version];
  if (!allowed) return refuse('UNKNOWN_VERSION', `Claude Code ${version} has no pinned built-in plugin list`);
  for (const p of plugins) {
    const name = typeof p === 'object' && p !== null ? (p as { name?: unknown }).name : undefined;
    const source = typeof p === 'object' && p !== null ? (p as { source?: unknown }).source : undefined;
    if (typeof name !== 'string' || !allowed.includes(name) || source !== `${name}@builtin`) {
      return refuse('PLUGIN_NOT_BUILTIN', `plugin ${typeof name === 'string' ? name : '?'} (${typeof source === 'string' ? source : 'no source'})`);
    }
  }
  return { ok: true, claudeCodeVersion: version };
}
