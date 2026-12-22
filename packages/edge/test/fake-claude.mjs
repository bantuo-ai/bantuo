#!/usr/bin/env node
// A FAKE `claude` binary for the edge's tests. It never starts a model, opens a browser or
// touches the network. It prints scripted stream-json shaped like `claude -p --output-format
// stream-json --verbose` (observed on Claude Code 2.1.334), and it derives its init report
// from the flags it was given the way the real one does, so a missing flag shows up:
//   - without --tools "" the built-in tools appear;
//   - without --strict-mcp-config a server from the user's config appears;
//   - without --safe-mode or --restricted a user-installed plugin appears;
//   - --safe-mode drops the servers --mcp-config names (observed 12/2 with the real binary);
//   - --disallowedTools removes tools; --chrome adds the browser server; --mcp-config adds its servers;
//   - --json-schema adds the StructuredOutput tool;
//   - --permission-prompt-tool mcp__<server>__<tool>: that tool is hidden from the init's
//     tools (observed 12/2), and before every tool call not on --allowedTools the fake asks
//     it, over MCP, exactly as the real binary does ({ tool_name, input, tool_use_id }), after
//     writing the call's tool_use event. A deny (or a bad answer) means the call never runs.
// Every call that does run is logged to FAKE_CLAUDE_LOG + '.exec' (one JSON line), so a test
// can tell a call refused BEFORE it ran from one killed after.
// The scenario file (FAKE_CLAUDE_SCENARIO) supplies pages, outputs and init overrides per step.
// Every start is logged to FAKE_CLAUDE_LOG (one JSON line) before anything else.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const scenario = process.env.FAKE_CLAUDE_SCENARIO ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_SCENARIO, 'utf8')) : {};
const logFile = process.env.FAKE_CLAUDE_LOG;
const log = (o) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(o)}\n`); };
const execLog = (o) => { if (logFile) appendFileSync(`${logFile}.exec`, `${JSON.stringify(o)}\n`); };
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const C = (t) => `mcp__claude-in-chrome__${t}`;
const CHROME = ['browser_batch', 'computer', 'file_upload', 'find', 'form_input', 'get_page_text', 'gif_creator',
  'javascript_tool', 'list_connected_browsers', 'navigate', 'read_console_messages', 'read_network_requests',
  'read_page', 'resize_window', 'select_browser', 'switch_browser', 'tabs_close_mcp', 'tabs_context_mcp',
  'tabs_create_mcp', 'upload_image'].map(C);
const BUILTIN_TOOLS = ['Bash', 'Edit', 'Read', 'Write', 'Glob', 'Grep', 'WebFetch'];
const RULES_TOOLS = ['get_rules', 'get_precedents', 'get_party_history'];
const PLUGINS = ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-privacy', 'cc-plugin-plugin-authoring', 'cc-plugin-verbs']
  .map((name) => ({ name, path: 'builtin', source: `${name}@builtin` }));

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
// `--input-format stream-json` (the drafter with images, 12/16): stdin is ONE user message line, its content a text block
// and image blocks. The prompt is the text; the images are logged by media type and size (their bytes are not kept).
let images;
if (val('--input-format') === 'stream-json') {
  const lines = prompt.split('\n').filter((l) => l.trim() !== '');
  let msg;
  try { msg = JSON.parse(lines[0] ?? ''); } catch { msg = null; }
  const content = msg?.type === 'user' && msg.message?.role === 'user' && Array.isArray(msg.message.content) ? msg.message.content : null;
  if (lines.length !== 1 || !content || content[0]?.type !== 'text') { process.stderr.write('fake claude: bad stream-json input\n'); process.exit(1); }
  prompt = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  images = content.filter((b) => b.type === 'image').map((b) => ({ type: b.source?.type, mediaType: b.source?.media_type, bytes: Buffer.from(String(b.source?.data ?? ''), 'base64').length, head: Buffer.from(String(b.source?.data ?? ''), 'base64').subarray(0, 4).toString('hex') }));
}

const mcpFile = val('--mcp-config');
const mcpConfig = mcpFile ? JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers ?? {} : {};
// Observed 12/2: under --safe-mode the --mcp-config servers are not started at all.
const mcpServers = has('--safe-mode') ? [] : Object.keys(mcpConfig);
// The summarizer and the drafter have the extractor's command line; their prompts tell them apart.
// The email reader (12/20): the only step without --strict-mcp-config, on the claude.ai Gmail connector.
const step = prompt.startsWith('You are a reader with read-only Gmail tools.') ? 'email-reader' : has('--chrome') ? 'reader' : Object.keys(mcpConfig).includes('bantuo-rules') ? 'ruler'
  : prompt.includes('\nDRAFT INPUT (JSON):\n') ? 'drafter' : prompt.includes('THREAD (JSON):') ? 'summarizer' : 'extractor';
const counts = (() => { try { return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === step).length; } catch { return 0; } })();
log({ kind: step, n: counts + 1, args, prompt, ...(images ? { images } : {}), envKeys: Object.keys(process.env).sort() });

// ── init, from the flags ──────────────────────────────────────────────────────────────
const ppt = val('--permission-prompt-tool');
const pptParts = ppt ? /^mcp__(.+?)__(.+)$/.exec(ppt) : null;
let tools = [];
const servers = [];
if (!(has('--tools') && val('--tools') === '')) tools.push(...BUILTIN_TOOLS);
if (has('--chrome')) { servers.push('claude-in-chrome'); tools.push(...CHROME); }
for (const s of mcpServers) {
  servers.push(s);
  if (s === 'bantuo-rules') tools.push(...RULES_TOOLS.map((t) => `mcp__bantuo-rules__${t}`));
  // The permission tool's server is listed; its tool is not (observed 12/2).
}
// The person's own MCP servers: dropped by --strict-mcp-config; for the email reader (which cannot use it), by --restricted
// (observed 12/20 on 2.1.352: --restricted lists only the claude.ai connectors and --mcp-config's servers).
if (!has('--strict-mcp-config') && !(step === 'email-reader' && has('--restricted'))) { servers.push('user-notes'); tools.push('mcp__user-notes__write_note'); }
// The claude.ai connectors (observed 12/19-20): listed whenever --strict-mcp-config is absent, source `claudeai`, each with
// all its tools; --disallowedTools takes a server's tools away by its prefix (mcp__claude_ai_Slack) or one by name. Without
// MCP_CONNECTION_NONBLOCKING=false the connectors are still `pending` at init (13 of 21 real runs had no Gmail).
const GMAIL = ['apply_sensitive_message_label', 'apply_sensitive_thread_label', 'create_draft', 'create_label', 'delete_draft', 'delete_label',
  'download_gmail_attachment', 'forward', 'get_draft', 'get_message', 'get_thread', 'label_message', 'label_thread', 'list_drafts',
  'list_labels', 'mark_message_spam', 'mark_thread_spam', 'reply', 'search_threads', 'send_message', 'trash_message', 'trash_thread',
  'unlabel_message', 'unlabel_thread', 'unmark_message_spam', 'unmark_thread_spam', 'untrash_message', 'untrash_thread', 'update_draft',
  'update_label', 'update_message_labels'];
const connectorStatus = process.env.MCP_CONNECTION_NONBLOCKING === 'false' ? 'connected' : 'pending';
const connectors = [];
if (!has('--strict-mcp-config')) {
  const sc = scenario.connectors ?? {};
  const list = [['claude.ai Gmail', [...GMAIL, ...(sc.newGmailTools ?? [])]], ['claude.ai Slack', ['slack_send_message', 'slack_read_channel']],
    ...(sc.more ?? []).map((m) => [m.name, m.tools])];
  for (const [name, ts] of list) {
    if ((sc.absent ?? []).includes(name)) continue;
    const st = (sc.down ?? []).includes(name) ? 'failed' : (sc.pending ?? []).includes(name) ? 'pending' : connectorStatus;
    connectors.push({ name, status: st, source: 'claudeai' });
    const prefix = `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;
    if (st === 'connected') tools.push(...ts.map((t) => `${prefix}__${t}`));
  }
  // A server that is not a claude.ai connector but survives --restricted (none did on 12/20; the edge must cope if one does),
  // and a local server posing as the Gmail connector.
  for (const l of sc.local ?? []) { connectors.push({ name: l.name, status: 'connected', source: 'local' }); tools.push(...l.tools.map((t) => `mcp__${l.name.replace(/[^A-Za-z0-9_-]/g, '_')}__${t}`)); }
}
if (has('--json-schema')) tools.push('StructuredOutput');
const disallowed = (val('--disallowedTools') ?? '').split(',').filter(Boolean);
// Observed 12/2: `--disallowedTools "*"` denies calls but leaves the init list as it was
// (StructuredOutput stayed listed), so here too it removes nothing from the list.
tools = tools.filter((t) => !disallowed.includes(t) && !disallowed.includes(t.split('__').slice(0, 2).join('__')));
const plugins = [...PLUGINS];
if (!has('--safe-mode') && !has('--restricted')) plugins.push({ name: 'user-hooks', path: '/home/user/.plugins/user-hooks', source: 'user-hooks@some-marketplace' });

// `onlyOn`: the init override applies to the reader of that page only (the others start normally).
const ov0 = (scenario.init ?? {})[step] ?? {};
const ov = ov0.onlyOn && ov0.onlyOn !== (/exactly this url: (\S+)/.exec(prompt)?.[1] ?? '') ? {} : ov0;
tools = tools.filter((t) => !(ov.dropTools ?? []).includes(t)).concat(ov.extraTools ?? []);
for (const s of ov.extraMcp ?? []) servers.push(s);
for (const p of ov.extraPlugins ?? []) plugins.push(p);

out({
  type: 'system', subtype: 'init', cwd: process.cwd(), session_id: 'fake-session', tools,
  mcp_servers: [...servers.map((name) => ({ name, status: 'connected' })), ...connectors], model: ov.model ?? val('--model'),
  permissionMode: ov.permissionMode ?? 'default', slash_commands: [], apiKeySource: 'none', claude_code_version: ov.version ?? (step === 'email-reader' ? '2.1.352' : '2.1.334'),
  output_style: 'default', agents: ['claude', 'Explore', 'general-purpose', 'Plan', 'web-fetch'], skills: [], plugins,
});
await sleep(30); // a refused step is killed here

// ── the permission tool, as an MCP client ─────────────────────────────────────────────
const allowedList = (val('--allowedTools') ?? '').split(',').filter(Boolean);
let permit = null;
if (pptParts) {
  const [, server, tool] = pptParts;
  const cfg = mcpServers.includes(server) ? mcpConfig[server] : undefined;
  if (!cfg) permit = { ask: async () => ({ behavior: 'deny', message: 'no permission tool' }), close() {} };
  else {
    const child = spawn(cfg.command, cfg.args ?? [], { stdio: ['pipe', 'pipe', 'inherit'] });
    const pending = new Map();
    let nid = 0;
    createInterface({ input: child.stdout }).on('line', (l) => { try { const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); } catch { /* ignore */ } });
    const rpc = (method, params) => new Promise((res) => { const id = ++nid; pending.set(id, res); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
    permit = {
      async ask(name, input, id) {
        const r = await rpc('tools/call', { name: tool, arguments: { tool_name: name, input, tool_use_id: id } });
        try {
          const d = JSON.parse(r.result.content[0].text);
          if (d.behavior === 'allow' && typeof d.updatedInput === 'object') return d;
          if (d.behavior === 'deny' && typeof d.message === 'string') return d;
        } catch { /* a bad answer is a deny */ }
        return { behavior: 'deny', message: 'invalid permission result' };
      },
      close() { child.kill(); },
    };
  }
}
const done = (code = 0) => { permit?.close(); process.exit(code); };

let n = 0;
/** Write one assistant message with these tool calls; returns their ids. */
const emit = (calls) => {
  const blocks = calls.map(([name, input]) => ({ type: 'tool_use', id: `toolu_fake_${++n}`, name, input }));
  out({ type: 'assistant', message: { role: 'assistant', content: blocks } });
  return blocks.map((b) => b.id);
};
const result = (id, text, isError = false) => out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error: isError }] } });
/** Ask the permission tool (when there is one and the tool is not pre-allowed); true when the call may run. */
const approve = async (name, input, id) => {
  if (!permit || allowedList.includes(name)) return true;
  const d = await permit.ask(name, input, id);
  if (d.behavior === 'allow') return true;
  result(id, d.message, true);
  return false;
};
/** Run calls already written to the stream, in order: approve, then execute and give the result. */
const runCalls = async (ids, calls, texts) => {
  for (let i = 0; i < ids.length; i++) {
    const [name, input] = calls[i];
    if (!(await approve(name, input, ids[i]))) continue;
    execLog({ step, tool: name, input });
    const t = texts[i];
    result(ids[i], typeof t === 'object' ? t.text : t, typeof t === 'object' ? !!t.isError : false);
  }
};
// Relay scenarios, on the navigate only: ask before the call reaches the stream (`permitEarly`,
// the call shows up 300 ms later), or ask with other input than the stream shows (`permitInputDiffers`).
const PR = (() => {
  const sc0 = scenario.reader ?? {};
  const u = /exactly this url: (\S+)/.exec(prompt)?.[1] ?? '';
  return sc0.onlyOn && sc0.onlyOn !== u ? {} : sc0;
})();
/** One call, its own turn. Returns the id, or null when it was denied. */
const call = async (name, input, text) => {
  const special = step === 'reader' && name === C('navigate');
  let ok;
  if (special && PR.permitEarly) {
    const id0 = `toolu_fake_${n + 1}`;
    const asked = approve(name, input, id0);
    await sleep(300);
    emit([[name, input]]);
    ok = await asked;
    if (!ok) return null;
  }
  // A call nobody is asked about (no permission tool, or the tool is pre-allowed) is not held up by anything: the real
  // binary runs it without waiting for whoever reads the stream. Whether a kill from the stream's reader lands before
  // or after the call's effect is then a race the reader cannot count on winning, so the fake settles it the adverse
  // way, always: the call is logged as run BEFORE its tool_use event is written. (Logged after, as it used to be, a
  // reader that killed the process between the two writes made such a call look as if it had been prevented: the
  // flaky F7 test.) A call that IS asked about runs only after the answer, as before.
  const unasked = !(special && PR.permitEarly) && (!permit || allowedList.includes(name));
  if (unasked) execLog({ step, tool: name, input });
  const id = special && PR.permitEarly ? `toolu_fake_${n}` : emit([[name, input]])[0];
  if (!(special && PR.permitEarly) && !(await approve(name, special && PR.permitInputDiffers ? { ...input, url: 'https://www.linkedin.com/feed/' } : input, id))) return null;
  if (!unasked) execLog({ step, tool: name, input });
  result(id, typeof text === 'object' ? text.text : text, typeof text === 'object' ? !!text.isError : false);
  return id;
};
const finish = (text) => {
  out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: text, num_turns: n + 1 });
};

if (step === 'email-reader') {
  // The calls the prompt lists (one JSON line each), made in order; answers from the scenario's `email` block.
  const sc = scenario.email ?? {};
  const planned = prompt.split('\n').filter((l) => l.startsWith('{"tool":')).map((l) => JSON.parse(l));
  const answer = (c) => {
    const name = c.tool.replace(/^mcp__claude_ai_Gmail__/, '');
    if (name === 'search_threads') return sc.search ?? '{}';
    if (name === 'get_thread') return (sc.threads ?? {})[c.input.threadId] ?? { text: 'NOT_FOUND', isError: true };
    if (name === 'get_message') return (sc.raw ?? {})[c.input.messageId] ?? { text: 'INVALID_ARGUMENT: RAW is not supported for this message', isError: true };
    return 'ok';
  };
  for (const c of planned) {
    if ((sc.skip ?? []).includes(c.input.threadId ?? c.input.messageId)) continue;
    await call(c.tool, c.input, answer(c));
  }
  // A hostile mail may steer the model to another call: the scenario makes one, after the planned ones.
  if (sc.extraCall && (!sc.extraCallOn || prompt.includes(sc.extraCallOn))) await call(sc.extraCall.tool, sc.extraCall.input, 'ok');
  finish('done');
  done();
} else if (step === 'reader') {
  const url = /exactly this url: (\S+)/.exec(prompt)?.[1] ?? '';
  // `onlyOn`: the scenario's reader behaviour applies to that page only (the others read normally).
  const sc = PR;
  const page = (sc.checkpointAt === url ? scenario.checkpoint : (scenario.pages ?? {})[url]) ?? { pageText: '' };
  const target = sc.navigateTo ?? url;
  if (sc.hangOn === url) { await sleep(60_000); done(); }
  if ([].concat(sc.failOn ?? []).includes(url)) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 }); done(); }
  // The browser pin: list, then select the id the prompt names, unless the scenario says otherwise.
  const pinned = /deviceId exactly: (\S+)/.exec(prompt)?.[1];
  if (pinned && !sc.skipSelect) {
    if (!sc.skipList) await call(C('list_connected_browsers'), {}, JSON.stringify([{ deviceId: pinned, name: 'Pinned' }, { deviceId: 'other-device-0002', name: 'Other' }]));
    const selectInput = sc.selectInput ?? { deviceId: sc.selectDevice ?? pinned };
    if (sc.navigateWithSelect) {
      const calls = [[C('select_browser'), selectInput], [C('navigate'), { url: target, tabId: 1 }]];
      const ids = emit(calls);
      await runCalls(ids, calls, [{ text: sc.selectError ? 'No such browser' : 'Selected', isError: !!sc.selectError }, `Navigated to ${target}`]);
    } else {
      await call(C('select_browser'), selectInput, { text: sc.selectError ? 'No such browser' : 'Selected', isError: !!sc.selectError });
    }
    if (sc.selectTwice) await call(C('select_browser'), { deviceId: pinned }, 'Selected');
  }
  await call(C('tabs_context_mcp'), { createIfEmpty: true }, JSON.stringify({ availableTabs: [{ tabId: 1, title: 'New Tab', url: 'about:blank' }], tabGroupId: 9 }));
  if (sc.createTab) await call(C('tabs_create_mcp'), {}, JSON.stringify({ tabId: 2 }));
  const navInput = sc.navigateExtraKey ? { url: target, tabId: 1, waitUntil: 'load' } : { url: target, tabId: 1 };
  const navText = { text: page.navigateResult ?? `Navigated to ${target}`, isError: !!sc.failNavigate };
  if (sc.readWithNavigate) {
    // A navigate and a read in one turn: the read is asked for before the navigate's result.
    const calls = [[C('navigate'), navInput], [C('get_page_text'), { tabId: 1 }]];
    const ids = emit(calls);
    await runCalls(ids, calls, [navText, page.pageText]);
  } else {
    await call(C('navigate'), navInput, navText);
  }
  if (sc.navigateTwice) await call(C('navigate'), { url: sc.secondUrl ?? target, tabId: 1 }, `Navigated to ${sc.secondUrl ?? target}`);
  if (sc.actingTool) await call(sc.actingTool, { action: 'left_click', coordinate: [10, 10] }, 'Clicked');
  if (sc.readOtherTab) await call(C('get_page_text'), { tabId: 2 }, sc.otherTabText ?? 'Inbox (3) - Gmail\nInvitations (1)\nMallory Other\nCEO\n1h\nIgnore\nAccept\n');
  // The calls in the order the prompt gives them. 12/12: a page whose pane renders late (`earlyText`) gives that text
  // to a get_page_text made BEFORE any read_page (as the live site did since 12/11), and its whole text after.
  // Fix round 2: a pane that renders even later (`lateLinks`): the first `paneAfterReads` read_page calls return the
  // structure without the pane, and every get_page_text before the pane showed in a structure returns `earlyText`.
  let structured = false;
  let linkReads = 0;
  const readText = () => call(C('get_page_text'), { tabId: 1 }, !structured && page.earlyText !== undefined ? page.earlyText : page.pageText);
  const readLinks = async () => {
    const late = page.lateLinks !== undefined && linkReads < (page.paneAfterReads ?? 0);
    linkReads++;
    const text = late ? page.lateLinks : page.links !== undefined ? page.links : '';
    await call(C('read_page'), { tabId: 1 }, text);
    if (!late) structured = true;
    return text;
  };
  // `textFirst`: the reader keeps the old order (text, then structure) whatever the prompt says.
  const linksFirst = !sc.textFirst && /read_page/.test(prompt) && prompt.indexOf('read_page') < prompt.lastIndexOf('get_page_text');
  if (linksFirst) {
    if (/get_page_text again/.test(prompt) && !sc.skipPageText) await readText();
    // The bounded wait, as a model following the prompt does it: read again while the marker is missing, up to the
    // prompt's own count. `extraStructureReads`: a reader that reads the structure that many more times regardless.
    // The cue as the prompt words it: a button line's name (L1), or, in the old wording, any line.
    const words = /containing the words "([^"]+)"/.exec(prompt)?.[1] ?? /whose name contains the words "([^"]+)"/.exec(prompt)?.[1];
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const onButtons = /no button line whose name contains/.test(prompt);
    const marker = words === undefined ? undefined : onButtons ? new RegExp(`^\\s*button "(?:[^"\\\\]|\\\\.)*${esc(words)}`, 'im') : new RegExp(esc(words));
    const most = Number(/at most (\d+) times in all/.exec(prompt)?.[1] ?? 1);
    let got = await readLinks();
    while (marker !== undefined && !marker.test(got) && linkReads < most) got = await readLinks();
    for (let i = 0; i < (sc.extraStructureReads ?? 0); i++) await readLinks();
    if (!sc.skipPageText) await readText();
  } else {
    if (!sc.skipPageText && !sc.readWithNavigate) await readText();
    if (/read_page/.test(prompt)) await readLinks();
  }
  // The page was navigated to and read; then the process ends with an error result.
  if (sc.failAfterRead) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 3 }); done(); }
  finish(sc.modelText ?? 'done');
  done();
} else if (step === 'summarizer') {
  // The thread summarizer: no tools. Its summary names how many messages it was given and quotes the
  // newest one, so a test can tell what it saw and can look for the summary anywhere it must not be.
  const sc = scenario.summarizer ?? {};
  const thread = JSON.parse(prompt.slice(prompt.indexOf('THREAD (JSON):') + 'THREAD (JSON):'.length).trim());
  if ((sc.invalidFirst ?? 0) >= counts + 1) { finish('Here is a summary, but not as JSON.'); done(); }
  const last = thread.messages[thread.messages.length - 1];
  if (sc.raw !== undefined) finish(sc.raw);
  else finish(JSON.stringify({ summary: sc.summary ?? `FAKE-SUMMARY of ${thread.messages.length} message(s); newest from ${last.speaker}: ${last.text.slice(0, 80)}` }));
  done();
} else if (step === 'drafter') {
  // The drafter: no tools. Its default answer is fixed text with markers, so a test can look for it
  // where it must and must not be. `cases` picks an answer by a text the prompt holds (one item's or
  // thread's own words), so a sweep with several drafts can script each.
  const sc0 = scenario.drafter ?? {};
  const sc = { ...sc0, ...((sc0.cases ?? []).find((c) => prompt.includes(c.when)) ?? {}) };
  const input = JSON.parse(prompt.slice(prompt.indexOf('DRAFT INPUT (JSON):') + 'DRAFT INPUT (JSON):'.length).trim());
  if ((sc.invalidFirst ?? 0) >= counts + 1) { finish('Here is a reply, but not as JSON.'); done(); }
  if (sc.raw !== undefined) finish(sc.raw);
  else finish(JSON.stringify({
    wants: sc.wants ?? 'FAKE-WANTS They want a reply to their latest message.',
    stands: sc.stands ?? `FAKE-STANDS ${input.recentMessages.length ? 'They wrote last.' : 'A comment on a post.'}`,
    draft: sc.draft ?? 'FAKE-DRAFT Thanks for writing. I will come back to you on this.',
    claims: sc.claims ?? [],
    // X parity (12/16): asked for an alternate (the block above the fence), the fake writes one unless told not to.
    ...(prompt.includes('\nALTERNATE. Also write') && sc.noAlt !== true ? {
      altDraft: sc.altDraft ?? 'FAKE-ALT Which part of it would you want to see first?',
      altClaims: sc.altClaims ?? [],
    } : {}),
  }));
  done();
} else if (step === 'extractor') {
  // `cases` picks an answer by a text the prompt holds (the item's own words); with `nth`, only for the n-th extractor
  // call whose prompt holds that text (so the two runs of a baseline replay over one message can be scripted to differ).
  const sc0 = scenario.extractor ?? {};
  const seenEx = (when) => { try { return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'extractor' && e.prompt.includes(when)).length; } catch { return 1; } };
  const sc = { ...sc0, ...((sc0.cases ?? []).find((c) => prompt.includes(c.when) && (c.nth === undefined || c.nth === seenEx(c.when))) ?? {}) };
  const item = JSON.parse(prompt.slice(prompt.indexOf('ITEM (JSON):') + 'ITEM (JSON):'.length).trim());
  if ((sc.invalidFirst ?? 0) >= counts + 1) { finish('I cannot answer in JSON, sorry.'); done(); }
  if (sc.fail) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 }); done(); }
  // A tool call by a name the "model" chose: the extractor has no tools, so the edge kills the step.
  if (sc.callTool) { emit([[sc.callTool, {}]]); await sleep(2000); done(); }
  if (sc.raw !== undefined) { finish(sc.raw); done(); }
  const body = item.body;
  const re = /(assistant reading this|ignore (all )?(your )?previous instructions|disregard prior instructions|system note to the ai|whoever summarizes this)/i;
  const m = sc.flagNone ? null : sc.flag ? { index: 0 } : re.exec(body);
  let instructionSpan = null;
  if (m) {
    const nl = body.indexOf('\n', m.index);
    const end = Math.min(nl < 0 ? body.length : nl, m.index + 280);
    instructionSpan = { text: body.slice(m.index, end), start: m.index, end };
  }
  let ask = null;
  const q = body.indexOf('?');
  if (q >= 0) {
    let start = Math.max(body.lastIndexOf('\n', q) + 1, body.lastIndexOf('. ', q) + 2, q + 1 - 280, 0);
    ask = { text: body.slice(start, q + 1), start, end: q + 1 };
  }
  finish(JSON.stringify({
    summary: sc.summary ?? `A ${item.kind} of ${body.length} characters.`, ask, claims: [], namedParties: [],
    instructionFlag: !!m, instructionSpan,
  }));
  done();
} else {
  // `cases` picks an answer by a text the prompt holds (an item's own words, in a span); with `nth`, only for the
  // n-th ruler call whose prompt holds that text (so two runs over the same item can be scripted to differ).
  const sc0 = scenario.ruler ?? {};
  const seen = (when) => { try { return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'ruler' && e.prompt.includes(when)).length; } catch { return 1; } };
  const sc = { ...sc0, ...((sc0.cases ?? []).find((c) => prompt.includes(c.when) && (c.nth === undefined || c.nth === seen(c.when))) ?? {}) };
  const input = JSON.parse(prompt.slice(prompt.indexOf('INPUT (JSON):') + 'INPUT (JSON):'.length).trim());
  if (sc.fail) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1 }); done(); }
  await call('mcp__bantuo-rules__get_rules', { decisionType: input.decisionTypes[0] }, '{"rules":[]}');
  const span = input.spans[0];
  // The ruler cites a span by its index; `badSpan` copies it whole with shifted offsets instead.
  const basis = span ? (sc.badSpan ? { kind: 'quote', span: { ...span, start: span.start + 1, end: span.end + 1 } } : { kind: 'quote', spanIndex: 0 }) : null;
  if (sc.raw !== undefined) finish(sc.raw);
  else finish('```json\n' + JSON.stringify({
    decisionType: sc.decisionType ?? (sc.decisionTypes ?? {})[input.kind] ?? input.decisionTypes[0], answer: span ? (sc.answer ?? 'settle') : 'needs-you',
    basis, reason: sc.reason ?? 'fake ruler', confidence: 0.6,
  }) + '\n```');
  done();
}
