import { describe, expect, it } from 'vitest';
import { checkInit, compareVersions, KNOWN_BUILTIN_PLUGINS, knownBuiltinNames, MIN_CLAUDE_CODE_VERSION, parseVersion } from '../src/startup-check.ts';
import { parseConfig } from '../src/config.ts';

/**
 * The startup check and its version policy (12/2): a minimum Claude Code version, not a
 * pinned one; built-ins by their exact `<name>@builtin` source, a new one allowed and
 * reported; anything else refused unless the config's `allowPlugins` names it; the exact
 * tool, MCP server, model and permission-mode checks unchanged.
 */

const PLUGINS = KNOWN_BUILTIN_PLUGINS['2.1.334']!.map((name) => ({ name, path: 'builtin', source: `${name}@builtin` }));
const init = (o: Record<string, unknown> = {}) => ({
  type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'claude-haiku-5-5', claude_code_version: '2.1.334', plugins: PLUGINS, ...o,
});
const want = { tools: [] as string[], mcpServers: [] as string[], model: 'claude-haiku-5-5' };
const NO_NOTES = { newBuiltins: [], unknownVersion: false, allowedPlugins: [] };

describe('compareVersions', () => {
  it.each([
    ['2.1.334', '2.1.334', 0],
    ['2.1.335', '2.1.334', 1],
    ['2.1.333', '2.1.334', -1],
    // numeric per part, not as text
    ['2.1.1000', '2.1.999', 1],
    ['2.10.0', '2.9.999', 1],
    ['10.0.0', '9.99.99', 1],
    ['3.0.0', '2.1.334', 1],
    ['1.99.999', '2.1.334', -1],
    // a pre-release is below its release, above the release before it
    ['2.1.334-beta.1', '2.1.334', -1],
    ['2.1.334-rc.1', '2.1.333', 1],
    ['2.1.335-alpha', '2.1.334', 1],
    ['2.1.334-alpha.2', '2.1.334-alpha.10', -1],
    ['2.1.334-alpha', '2.1.334-alpha.1', -1],
    ['2.1.334-1', '2.1.334-alpha', -1],
    ['2.1.334-beta', '2.1.334-alpha', 1],
    // build metadata is ignored
    ['2.1.334+build.7', '2.1.334', 0],
  ] as const)('%s vs %s → %d', (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b)!)).toBe(sign);
    expect(Math.sign(compareVersions(b, a)!)).toBe(-sign || 0);
  });
  it.each(['', 'latest', '2.1', '2.1.334.1', 'v2.1.334', '02.1.334', '2.1.334 ', '2.1.x', '2.1.-1', '9007199254740993.0.0', '2.1.334-', '2.1.334-a..b'])('%j is not a version', (v) => {
    expect(parseVersion(v)).toBeNull();
    expect(compareVersions(v, MIN_CLAUDE_CODE_VERSION)).toBeNull();
  });
});

describe('checkInit', () => {
  it('passes an exact match and reports the version', () => {
    expect(checkInit(init(), want)).toEqual({ ok: true, claudeCodeVersion: '2.1.334', notes: NO_NOTES });
    expect(checkInit(init({ tools: ['b', 'a'] }), { ...want, tools: ['a', 'b'] }).ok).toBe(true);
  });
  it.each([
    ['not an init event', { type: 'assistant' }, 'NO_INIT'],
    ['no version', init({ claude_code_version: undefined }), 'BAD_INIT'],
    ['an unreadable version', init({ claude_code_version: 'latest' }), 'BAD_INIT'],
    ['tools not a list', init({ tools: 'x' }), 'BAD_INIT'],
    ['servers unnamed', init({ mcp_servers: [{}] }), 'BAD_INIT'],
    ['plugins missing', init({ plugins: undefined }), 'BAD_INIT'],
    ['one tool more', init({ tools: ['x'] }), 'TOOLS_MISMATCH'],
    ['a repeated tool', init({ tools: ['a', 'a'] }), 'TOOLS_MISMATCH'],
    ['one server more', init({ mcp_servers: [{ name: 'x', status: 'connected' }] }), 'MCP_MISMATCH'],
    ['another model', init({ model: 'claude-sonnet-5-5' }), 'MODEL_MISMATCH'],
    ['a version below the minimum', init({ claude_code_version: '2.1.333' }), 'VERSION_TOO_OLD'],
    ['a pre-release of the minimum', init({ claude_code_version: '2.1.334-beta.1' }), 'VERSION_TOO_OLD'],
    ['an old major', init({ claude_code_version: '1.99.999' }), 'VERSION_TOO_OLD'],
    ['a plugin from elsewhere', init({ plugins: [...PLUGINS, { name: 'x', source: 'x@market' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a built-in name, other source', init({ plugins: [{ name: 'cc-plugin-verbs', source: 'cc-plugin-verbs@market' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a name that differs from its @builtin source', init({ plugins: [...PLUGINS, { name: 'foo', path: 'builtin', source: 'bar@builtin' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a known name with another built-in as source', init({ plugins: [{ name: 'cc-plugin-verbs', source: 'cc-plugin-easel@builtin' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a source with a longer prefix', init({ plugins: [{ name: 'foo', source: 'xfoo@builtin' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a source with a suffix', init({ plugins: [{ name: 'foo', source: 'foo@builtin2' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a plugin with no source', init({ plugins: [{ name: 'foo' }] }), 'PLUGIN_NOT_BUILTIN'],
    ['a plugin with no name', init({ plugins: [{ source: '@builtin' }] }), 'PLUGIN_NOT_BUILTIN'],
  ] as const)('%s → %s', (_what, ev, code) => {
    const r = checkInit(ev, want);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.code).toBe(code);
  });
  it('below the minimum, the refusal names the minimum and says to update', () => {
    const r = checkInit(init({ claude_code_version: '2.1.333' }), want);
    expect(!r.ok && r.refusal).toEqual({ code: 'VERSION_TOO_OLD', detail: 'Claude Code 2.1.333 is older than the minimum 2.1.334: update Claude Code' });
    const b = checkInit(init({ claude_code_version: 'latest' }), want);
    expect(!b.ok && b.refusal.detail).toContain('Claude Code 2.1.334 or later is required');
  });
  it('2.1.334, 2.1.335 and 3.0.0 with only known built-ins are accepted', () => {
    expect(checkInit(init({ claude_code_version: '2.1.335' }), want)).toEqual({ ok: true, claudeCodeVersion: '2.1.335', notes: NO_NOTES });
    expect(checkInit(init({ claude_code_version: '3.0.0' }), want)).toEqual({ ok: true, claudeCodeVersion: '3.0.0', notes: { ...NO_NOTES, unknownVersion: true } });
    expect(checkInit(init({ claude_code_version: '2.1.335-beta.1' }), want).ok).toBe(true);
  });
  it('the 2.1.335 init recorded 12/2 passes as it was', () => {
    const plugins = KNOWN_BUILTIN_PLUGINS['2.1.335']!.map((name) => ({ name, path: 'builtin', source: `${name}@builtin` }));
    expect(checkInit(init({ claude_code_version: '2.1.335', plugins }), want)).toEqual({ ok: true, claudeCodeVersion: '2.1.335', notes: NO_NOTES });
  });
  it('a new @builtin name on a new version is allowed and reported as new; the version as unknown', () => {
    const mod = { name: 'cc-plugin-user-mod', path: 'builtin', source: 'cc-plugin-user-mod@builtin' };
    const r = checkInit(init({ claude_code_version: '2.1.400', plugins: [...PLUGINS, mod, mod] }), want);
    expect(r).toEqual({ ok: true, claudeCodeVersion: '2.1.400', notes: { newBuiltins: ['cc-plugin-user-mod'], unknownVersion: true, allowedPlugins: [] } });
    // A built-in known from another version is not new (easel was recorded on 2.1.334 only).
    const e = checkInit(init({ claude_code_version: '2.1.335', plugins: [...PLUGINS, { name: 'cc-plugin-easel', source: 'cc-plugin-easel@builtin' }] }), want);
    expect(e.ok && e.notes).toEqual(NO_NOTES);
  });
  it('plugins not built in are refused by default, every one named', () => {
    const r = checkInit(init({ plugins: [...PLUGINS, { name: 'org-hooks', source: 'org-hooks@managed' }, { name: 'foo', source: 'bar@builtin' }] }), want);
    expect(!r.ok && r.refusal).toEqual({ code: 'PLUGIN_NOT_BUILTIN', detail: 'not built in and not in allowPlugins: org-hooks (org-hooks@managed), foo (bar@builtin)' });
  });
  it('allowPlugins lets a named plugin through with any source, and reports it', () => {
    const org = { name: 'org-hooks', source: 'org-hooks@managed' };
    const r = checkInit(init({ plugins: [...PLUGINS, org] }), want, { allowPlugins: ['org-hooks'] });
    expect(r).toEqual({ ok: true, claudeCodeVersion: '2.1.334', notes: { ...NO_NOTES, allowedPlugins: [org] } });
    // Allowing one name allows only that name.
    const o = checkInit(init({ plugins: [...PLUGINS, org, { name: 'other', source: 'other@managed' }] }), want, { allowPlugins: ['org-hooks'] });
    expect(!o.ok && o.refusal.detail).toBe('not built in and not in allowPlugins: other (other@managed)');
  });
  it('the tools check still refuses an extra tool, whatever the plugins', () => {
    const org = { name: 'org-hooks', source: 'org-hooks@managed' };
    const mod = { name: 'cc-plugin-new-mod', source: 'cc-plugin-new-mod@builtin' };
    const r = checkInit(init({ claude_code_version: '3.0.0', plugins: [...PLUGINS, org, mod], tools: ['mcp__new-mod__act'] }), want, { allowPlugins: ['org-hooks'] });
    expect(!r.ok && r.refusal).toEqual({ code: 'TOOLS_MISMATCH', detail: 'extra: mcp__new-mod__act' });
  });
  it('the conditional built-in mod cc-plugin-easel is on the record; the tool it adds is still refused', () => {
    expect(KNOWN_BUILTIN_PLUGINS['2.1.334']).toContain('cc-plugin-easel');
    expect(knownBuiltinNames().has('cc-plugin-easel')).toBe(true);
    const easel = { name: 'cc-plugin-easel', path: 'builtin', source: 'cc-plugin-easel@builtin' };
    expect(checkInit(init({ plugins: [...PLUGINS, easel] }), want)).toEqual({ ok: true, claudeCodeVersion: '2.1.334', notes: NO_NOTES });
    const r = checkInit(init({ plugins: [...PLUGINS, easel], tools: ['mcp__easel__chart'] }), want);
    expect(!r.ok && r.refusal.code).toBe('TOOLS_MISMATCH');
    const m = checkInit(init({ plugins: [{ ...easel, source: 'cc-plugin-easel@market' }] }), want);
    expect(!m.ok && m.refusal.code).toBe('PLUGIN_NOT_BUILTIN');
  });
  it('a repeated tool, even when the set matches', () => {
    const r = checkInit(init({ tools: ['a', 'a'] }), { ...want, tools: ['a'] });
    expect(!r.ok && r.refusal).toEqual({ code: 'TOOLS_MISMATCH', detail: 'repeated entries' });
  });
  it('one tool fewer', () => {
    const r = checkInit(init({ tools: ['a'] }), { ...want, tools: ['a', 'b'] });
    expect(!r.ok && r.refusal.detail).toBe('missing: b');
  });
});

describe('config: allowPlugins', () => {
  const base = { planeUrl: 'https://plane.example', pacing: { command: ['x'], threadCommand: ['x'] }, checkpointStopFile: '/tmp/x', checkpointReportCommand: ['x'], budget: { maxModelCalls: 1 } };
  it('is empty by default, takes names, refuses an empty one', () => {
    expect(parseConfig(base).allowPlugins).toEqual([]);
    expect(parseConfig({ ...base, allowPlugins: ['org-hooks'] }).allowPlugins).toEqual(['org-hooks']);
    expect(() => parseConfig({ ...base, allowPlugins: [''] })).toThrow();
  });
});
