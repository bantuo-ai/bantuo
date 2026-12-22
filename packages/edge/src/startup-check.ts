/**
 * The startup check (roadmap P3.2; design, "One process per agent step, checked at
 * startup"). Every agent step is its own `claude -p` process. Its first stream event is a
 * `system/init` report of what the process can reach. The orchestrator compares it with
 * the step's allowlist and refuses the step on any difference:
 *
 *   - `claude_code_version` must be at least `MIN_CLAUDE_CODE_VERSION`;
 *   - `tools` must equal the step's tools exactly, as a set (one more or one fewer refuses);
 *   - `mcp_servers` names must equal the step's servers exactly;
 *   - `model` must equal the pinned model, and `permissionMode` the step's mode when it names one;
 *   - every `plugins` entry must be built in (its source exactly `<name>@builtin`), or a
 *     plugin the person allowed by name in the config (`allowPlugins`). A plugin can carry
 *     hooks, which run code whatever tools the model has.
 *
 * There is no deny list here. Anything not on the allowlist, known or new, fails.
 *
 * **Version policy (decided 2026-12-02).** The edge runs on the person's own machine, and
 * Claude Code updates itself: we cannot dictate which version runs, only require a minimum.
 * Any version at or above the minimum is accepted. The per-version plugin lists below are a
 * record, not a gate: a `@builtin` plugin whose name no known version reported is allowed and
 * returned as a warning (`newBuiltins`), and a version missing from the record is returned as
 * information (`unknownVersion`). The exact tool, MCP server, model and permission-mode checks
 * stay the real guard: a built-in mod that adds a tool is still refused `TOOLS_MISMATCH`.
 */

/**
 * The lowest Claude Code version the edge runs on: where `--restricted`,
 * `--permission-prompt-tool` with `permissions.ask` (the default permission mode), and the
 * init report's `plugins[].source` were all seen working (12/2).
 */
export const MIN_CLAUDE_CODE_VERSION = '2.1.334';

/**
 * Plugins that ship with Claude Code, per version, as a `claude -p --safe-mode` (or
 * `--restricted`) init reported them. A record, not a gate: any version at or above the
 * minimum runs, and a `@builtin` plugin missing from every list here is allowed and reported
 * as new, for a person to review.
 *
 * A version's list is not fixed: a built-in mod can appear in some processes and not others
 * (sign-in or rollout state). `cc-plugin-easel` is one: a built-in mod that gives Claude a
 * chart tool, on by default for claude.ai subscription sign-ins from 2.1.321, and not stopped
 * by `--safe-mode` or `--bare` (https://code.claude.com/docs/en/plugins/mods/overview). Seen on
 * 2.1.334 (12/2); the 2.1.335 probe (12/2) did not show it.
 */
export const KNOWN_BUILTIN_PLUGINS: Readonly<Record<string, readonly string[]>> = {
  '2.1.334': ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-privacy', 'cc-plugin-plugin-authoring', 'cc-plugin-verbs', 'cc-plugin-easel'],
  '2.1.335': ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-privacy', 'cc-plugin-plugin-authoring', 'cc-plugin-verbs'],
};

/** Every built-in plugin name any known version reported. */
export function knownBuiltinNames(known: Readonly<Record<string, readonly string[]>> = KNOWN_BUILTIN_PLUGINS): ReadonlySet<string> {
  return new Set(Object.values(known).flat());
}

interface ParsedVersion { readonly core: readonly [number, number, number]; readonly pre: readonly string[] | null }

const NUM = '(0|[1-9]\\d*)';
const IDENT = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-(${IDENT}(?:\\.${IDENT})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);
const DIGITS = /^\d+$/;

/** A semantic version, or null when it is not one (or a part is too large to compare exactly). */
export function parseVersion(v: string): ParsedVersion | null {
  const m = SEMVER.exec(v);
  if (!m) return null;
  const core = [Number(m[1]), Number(m[2]), Number(m[3])] as const;
  if (!core.every((n) => Number.isSafeInteger(n))) return null;
  const pre = m[4] === undefined ? null : m[4].split('.');
  if (pre?.some((p) => DIGITS.test(p) && !Number.isSafeInteger(Number(p)))) return null;
  return { core, pre };
}

/**
 * Semver precedence: negative when a < b, 0 when equal, positive when a > b; null when either
 * is not a version. Each part compares as a number (2.1.1000 > 2.1.999). A pre-release is
 * below its release (2.1.334-beta.1 < 2.1.334); build metadata is ignored.
 */
export function compareVersions(a: string, b: string): number | null {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! < y.core[i]! ? -1 : 1;
  if (!x.pre || !y.pre) return x.pre === y.pre ? 0 : x.pre ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = DIGITS.test(p), qn = DIGITS.test(q);
    if (pn && qn) { if (Number(p) !== Number(q)) return Number(p) < Number(q) ? -1 : 1; continue; }
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** What the person decided about plugins (the config's `allowPlugins`), and the record to report against. */
export interface PluginPolicy {
  /** Plugin names allowed whatever their source (default none). */
  readonly allowPlugins?: readonly string[];
  readonly known?: Readonly<Record<string, readonly string[]>>;
  readonly minVersion?: string;
}

/** What a passing init carried that a person should know about. Never a refusal. */
export interface InitNotes {
  /** `@builtin` plugins no known version reported: allowed by their source; review. */
  readonly newBuiltins: readonly string[];
  /** True when the version is not on the known record (accepted: it is at or above the minimum). */
  readonly unknownVersion: boolean;
  /** Plugins that passed only because the config names them in `allowPlugins`. */
  readonly allowedPlugins: ReadonlyArray<{ readonly name: string; readonly source: string }>;
}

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
  /**
   * The email reader (F4 spike, 12/19): a step that reaches a claude.ai CONNECTOR. Such a process cannot run with
   * `--strict-mcp-config` (it drops every connector), so the init report lists every connector the person has, each
   * cut to no tools by `--disallowedTools`. With this set, the server check is: every name in `mcpServers` and in
   * `required` is listed and `connected`; any other listed server is allowed only when its `source` is `claudeai` (a
   * connector; it adds no tool, or the exact tools check above refuses). Unset: the server list must be exact.
   */
  readonly connectors?: {
    readonly required: readonly string[];
    /** Server prefixes (`mcp__<name>`) the step's deny list names: only such a server may be listed beyond the step's own. */
    readonly denied: readonly string[];
    /** The Claude Code versions this step was probed on (exact): any other is refused (`VERSION_NOT_PROBED`). */
    readonly versions?: readonly string[];
  };
}

/** A server's tool-name prefix, as Claude Code makes it from the server's name (seen 12/19: `claude.ai Slack` → `mcp__claude_ai_Slack`). */
export const serverPrefix = (name: string): string => `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;

export const REFUSAL_CODES = [
  'NO_INIT', 'BAD_INIT', 'VERSION_TOO_OLD', 'TOOLS_MISMATCH', 'MCP_MISMATCH', 'MODEL_MISMATCH', 'PERMISSION_MODE', 'PLUGIN_NOT_BUILTIN',
  'CONNECTOR_NOT_CONNECTED', 'VERSION_NOT_PROBED',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

export interface Refusal {
  readonly code: RefusalCode;
  readonly detail: string;
}

export type InitCheck = { ok: true; claudeCodeVersion: string; notes: InitNotes } | { ok: false; refusal: Refusal };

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

/** Check one process's init event against its step's allowlist and the plugin policy. Pure. */
export function checkInit(init: unknown, want: StepExpectation, policy: PluginPolicy = {}): InitCheck {
  const known = policy.known ?? KNOWN_BUILTIN_PLUGINS;
  const min = policy.minVersion ?? MIN_CLAUDE_CODE_VERSION;
  const allow = new Set(policy.allowPlugins ?? []);
  if (typeof init !== 'object' || init === null) return refuse('NO_INIT', 'no init event');
  const e = init as Record<string, unknown>;
  if (e['type'] !== 'system' || e['subtype'] !== 'init') return refuse('NO_INIT', 'the first event is not system/init');

  const version = e['claude_code_version'];
  if (typeof version !== 'string') return refuse('BAD_INIT', `no claude_code_version (Claude Code ${min} or later is required)`);
  const tools = e['tools'];
  if (!isStrArray(tools)) return refuse('BAD_INIT', 'tools is not a list of names');
  const servers = e['mcp_servers'];
  if (!Array.isArray(servers) || !servers.every((s) => typeof s === 'object' && s !== null && typeof (s as { name?: unknown }).name === 'string')) {
    return refuse('BAD_INIT', 'mcp_servers is not a list of named servers');
  }
  const plugins = e['plugins'];
  if (!Array.isArray(plugins)) return refuse('BAD_INIT', 'plugins is not a list');

  const order = compareVersions(version, min);
  if (order === null) return refuse('BAD_INIT', `Claude Code version ${JSON.stringify(version.slice(0, 40))} cannot be read (Claude Code ${min} or later is required)`);
  if (order < 0) return refuse('VERSION_TOO_OLD', `Claude Code ${version} is older than the minimum ${min}: update Claude Code`);

  if (want.connectors?.versions && !want.connectors.versions.includes(version)) {
    return refuse('VERSION_NOT_PROBED', `Claude Code ${version} is not a version this step was probed on (${want.connectors.versions.join(', ')}): run \`bantuo-edge email self-test\``);
  }
  // A connector step: the servers first (a connector still connecting lists no tools, so a tools check would hide why).
  if (want.connectors) {
    const named = servers as Array<{ name: string; status?: unknown; source?: unknown }>;
    const names = named.map((s) => s.name);
    if (names.length !== new Set(names).size) return refuse('MCP_MISMATCH', 'repeated entries');
    const must = [...new Set([...want.mcpServers, ...want.connectors.required])];
    const missing = must.filter((n) => !names.includes(n)).sort();
    if (missing.length) return refuse('MCP_MISMATCH', `missing: ${missing.join(', ')}`);
    // A required connector must BE a claude.ai connector (a local server named "claude.ai Gmail" is not).
    const fake = named.filter((s) => want.connectors!.required.includes(s.name) && s.source !== 'claudeai').map((s) => s.name);
    if (fake.length) return refuse('MCP_MISMATCH', `not a claude.ai connector: ${fake.join(', ')}`);
    const down = named.filter((s) => must.includes(s.name) && s.status !== 'connected').map((s) => `${s.name} (${String(s.status).slice(0, 20)})`);
    if (down.length) return refuse('CONNECTOR_NOT_CONNECTED', `not connected: ${down.join(', ')}`);
    // Any other server still connecting may bring tools after the check: refused until it settles (review of #13039).
    const pending = named.filter((s) => !must.includes(s.name) && s.status === 'pending').length;
    if (pending) return refuse('CONNECTOR_NOT_CONNECTED', `${pending} other server(s) still connecting`);
    const extra = named.filter((s) => !must.includes(s.name) && !want.connectors!.denied.includes(serverPrefix(s.name))).length;
    if (extra) return refuse('MCP_MISMATCH', `${extra} other server(s) listed that the deny list does not name`);
    // Counts only: the names are other connectors' tools, chosen by them.
    const g = new Set(tools), w = new Set(want.tools);
    const more = [...g].filter((x) => !w.has(x)).length, fewer = [...w].filter((x) => !g.has(x)).length;
    if (more || fewer || tools.length !== g.size) return refuse('TOOLS_MISMATCH', `${more} tool(s) more, ${fewer} fewer than the step's${tools.length !== g.size ? ', repeated entries' : ''}`);
  } else {
    const t = setDiff(tools, want.tools);
    if (t) return refuse('TOOLS_MISMATCH', t);
    const m = setDiff(servers.map((s) => (s as { name: string }).name), want.mcpServers);
    if (m) return refuse('MCP_MISMATCH', m);
  }
  if (e['model'] !== want.model) return refuse('MODEL_MISMATCH', `reported ${String(e['model'])}, pinned ${want.model}`);
  if (want.permissionMode !== undefined && e['permissionMode'] !== want.permissionMode) {
    return refuse('PERMISSION_MODE', `reported ${String(e['permissionMode'])}, required ${want.permissionMode}`);
  }

  const names = knownBuiltinNames(known);
  const refused: string[] = [];
  const newBuiltins: string[] = [];
  const allowedPlugins: Array<{ name: string; source: string }> = [];
  for (const p of plugins) {
    const name = typeof p === 'object' && p !== null ? (p as { name?: unknown }).name : undefined;
    const source = typeof p === 'object' && p !== null ? (p as { source?: unknown }).source : undefined;
    const src = typeof source === 'string' ? source : 'no source';
    if (typeof name !== 'string' || !name) { refused.push(`? (${src})`); continue; }
    if (allow.has(name)) {
      if (!allowedPlugins.some((a) => a.name === name && a.source === src)) allowedPlugins.push({ name, source: src });
      continue;
    }
    // The source must be exactly `<name>@builtin`: `foo` with `bar@builtin` is not built in.
    if (source !== `${name}@builtin`) { refused.push(`${name} (${src})`); continue; }
    if (!names.has(name) && !newBuiltins.includes(name)) newBuiltins.push(name);
  }
  if (refused.length) {
    return refuse('PLUGIN_NOT_BUILTIN', `not built in and not in allowPlugins: ${refused.join(', ')}`);
  }
  return { ok: true, claudeCodeVersion: version, notes: { newBuiltins, unknownVersion: !Object.hasOwn(known, version), allowedPlugins } };
}
