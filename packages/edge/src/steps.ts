import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChannelPack } from '@bantuo/packs';
import { PERMIT_SERVER, PERMIT_TOOL } from './permit-mcp.ts';
import { RULER_TOOLS, RULES_SERVER } from './rule.ts';
import type { StepExpectation } from './startup-check.ts';

/**
 * The command line and the allowlist of each agent step. Every step runs with
 * `--strict-mcp-config` (only the MCP servers named here), an explicit `--model`, and
 * stream-json output so the startup check can read its init report, plus one of two ways of
 * leaving the machine's customizations out:
 *
 *   - `--safe-mode` (the extractor): every customization off, MCP servers included. Found
 *     12/2 with a real `claude -p` (2.1.334): `--safe-mode` drops the servers named by
 *     `--mcp-config` too (the init report lists none, and the server is never started).
 *   - `--restricted` (the reader and the ruler, which need their own MCP server): user,
 *     project and local settings files are ignored (so no settings hook, no installed plugin
 *     and no allow rule from them applies), code-running tools are off, `bypassPermissions`
 *     is refused, and `--mcp-config` servers still load (checked 12/2: the init report then
 *     lists exactly the built-in plugins, the same as under `--safe-mode`).
 *
 * The startup check is the same either way: tools, MCP servers, model, permission mode and
 * built-in plugins must match exactly, or the step is refused.
 */

const common = (model: string, isolation: '--safe-mode' | '--restricted') =>
  ['-p', isolation, '--strict-mcp-config', '--model', model, '--output-format', 'stream-json', '--verbose'];

export interface StepPlan {
  readonly args: string[];
  readonly expect: StepExpectation;
  /** The step asks the edge's permission relay before every tool call (security review F7). */
  readonly permit?: boolean;
}

/**
 * The reader: the browser integration, cut to the pack's read-only tools. `--tools ""`
 * removes every built-in tool; `--disallowedTools` removes the browser tools the pack does
 * not allow. No tool is on `--allowedTools`: every call goes to the permission server
 * (`--permission-prompt-tool`), which relays it to the orchestrator's watch before it runs
 * (security review F7). The permission server is the step's second MCP server; its tool is
 * hidden from the model, so the reported tools are the pack's list exactly.
 *
 * **Every allowed tool is marked "ask" in the session's settings.** Without it, Claude Code
 * runs a tool it treats as read-only without asking the permission tool: seen 12/2 on the
 * first attended sweep (2.1.334, `--chrome`), where `list_connected_browsers` ran unasked and
 * the step was killed as PERMIT_MISSING. A probe confirmed that with `permissions.ask` naming
 * each tool, every call goes to the permission tool first.
 */
export function readerAskSettings(pack: ChannelPack): string {
  return JSON.stringify({ permissions: { ask: [...pack.readerTools] } });
}

/** The reader step. */
export function readerStep(model: string, pack: ChannelPack, permitMcpConfig: string): StepPlan {
  return {
    args: [
      ...common(model, '--restricted'), '--chrome', '--tools', '', '--mcp-config', permitMcpConfig,
      '--permission-mode', 'manual', '--permission-prompt-tool', PERMIT_TOOL,
      '--disallowedTools', pack.readerRemovedTools.join(','),
      '--settings', readerAskSettings(pack),
    ],
    expect: { tools: pack.readerTools, mcpServers: [...pack.readerMcpServers, PERMIT_SERVER], model, permissionMode: 'default' },
    permit: true,
  };
}

/** The extractor: no tools and no MCP servers at all. */
export function extractorStep(model: string): StepPlan {
  return {
    args: [...common(model, '--safe-mode'), '--tools', '', '--disallowedTools', '*'],
    expect: { tools: [], mcpServers: [], model, permissionMode: 'default' },
  };
}

/** The ruler: only the edge's read-only rules server. */
export function rulerStep(model: string, rulesMcpConfig: string): StepPlan {
  return {
    args: [...common(model, '--restricted'), '--tools', '', '--mcp-config', rulesMcpConfig, '--allowedTools', RULER_TOOLS.join(',')],
    expect: { tools: RULER_TOOLS, mcpServers: [RULES_SERVER], model, permissionMode: 'default' },
  };
}

export interface McpConfigs {
  readonly empty: string;
  readonly rules: string;
  /** The reader's permission server, relaying to `permitSocket`. */
  readonly permit: string;
  readonly permitSocket: string;
}

/** Write the MCP config files a sweep uses (in a folder that is not a step's working folder). */
export function writeMcpConfigs(dir: string): McpConfigs {
  const here = fileURLToPath(import.meta.url);
  const ext = here.endsWith('.ts') ? '.ts' : '.js';
  const server = (name: string) => join(here, '..', `${name}${ext}`);
  const empty = join(dir, 'mcp-none.json');
  const rules = join(dir, 'mcp-rules.json');
  const permit = join(dir, 'mcp-permit.json');
  const permitSocket = join(dir, 'permit.sock');
  writeFileSync(empty, JSON.stringify({ mcpServers: {} }));
  writeFileSync(rules, JSON.stringify({ mcpServers: { [RULES_SERVER]: { type: 'stdio', command: process.execPath, args: [server('rules-mcp')] } } }));
  writeFileSync(permit, JSON.stringify({ mcpServers: { [PERMIT_SERVER]: { type: 'stdio', command: process.execPath, args: [server('permit-mcp'), permitSocket] } } }));
  return { empty, rules, permit, permitSocket };
}
