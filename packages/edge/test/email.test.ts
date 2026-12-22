import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { email } from '@bantuo/packs';
import {
  EMAIL_DENY_FILE, EMAIL_NOT_READ_TEXT, EMAIL_PROBED_VERSIONS, EMAIL_SEEN_FILE, EMAIL_SKIP_TRIES, emailDeny, emailPack, emailReaderPrompt, emailReaderStep,
  GMAIL_KNOWN_TOOLS, learnDenies, plannedCallWatch, readDenyFile,
} from '../src/email-read.ts';
import { parseConfig } from '../src/config.ts';
import { PERMIT_SERVER } from '../src/permit-mcp.ts';
import { senderUnverified } from '../src/rule.ts';
import { checkInit, serverPrefix } from '../src/startup-check.ts';
import { storeKey } from '../src/secrets.ts';
import { itemKey, partyIndexInput, Store } from '../src/store.ts';
import { rig, type Rig } from './harness.ts';

/**
 * The email reader (12/20; F4 spike 12/19; the two reviews of #13039): a deny list plus an exact startup check, every call
 * planned by the edge, one process per thread, OFF by default. The fake `claude` models the connector as it was observed
 * (claude.ai servers listed without `--strict-mcp-config`, cut by `--disallowedTools` by server or by name, `pending`
 * without MCP_CONNECTION_NONBLOCKING=false). Every address, id and text is made up (the pack's planted set).
 */

const G = (t: string) => `${email.GMAIL_TOOL_PREFIX}${t}`;
const P = email.PLANTED_EMAIL_IDS;
const MODEL = 'claude-haiku-5-5';
const NONE = { servers: [], tools: [] };
const SLACK = 'mcp__claude_ai_Slack';
const gmailUp = { name: 'claude.ai Gmail', status: 'connected', source: 'claudeai' };
const init = (o: { tools?: string[]; servers?: Array<{ name: string; status?: string; source?: string }>; version?: string } = {}) => ({
  type: 'system', subtype: 'init', claude_code_version: o.version ?? '2.1.352', model: MODEL, permissionMode: 'default', plugins: [],
  tools: o.tools ?? [...email.EMAIL_READER_TOOLS],
  mcp_servers: o.servers ?? [{ name: PERMIT_SERVER, status: 'connected', source: 'dynamic' }, gmailUp, { name: 'claude.ai Slack', status: 'connected', source: 'claudeai' }],
});
const expectation = emailReaderStep(MODEL, '/x/permit.json', { servers: [SLACK], tools: [] }, EMAIL_PROBED_VERSIONS).expect;
const code = (r: ReturnType<typeof checkInit>) => (r.ok ? 'ok' : r.refusal.code);

describe('the deny list', () => {
  it('denies every known Gmail tool but the three read tools, by name', () => {
    const d = emailDeny();
    expect(d.tools).toHaveLength(GMAIL_KNOWN_TOOLS.length - 3);
    for (const t of email.EMAIL_READER_TOOLS) expect(d.tools).not.toContain(t);
    for (const t of ['send_message', 'reply', 'forward', 'create_draft', 'trash_message', 'trash_thread', 'label_message', 'unlabel_message', 'update_message_labels', 'download_gmail_attachment']) expect(d.tools).toContain(G(t));
  });
  it('never denies the Gmail server or the permission server whole', () => {
    const d = emailDeny({ servers: [SLACK, 'mcp__claude_ai_Gmail', serverPrefix(PERMIT_SERVER)], tools: [G('new_tool')] });
    expect(d.servers).toEqual([SLACK]);
    expect(d.tools).toContain(G('new_tool'));
  });
  it('server names become prefixes the way Claude Code makes them', () => {
    expect(serverPrefix('claude.ai Intuit QuickBooks')).toBe('mcp__claude_ai_Intuit_QuickBooks');
    expect(serverPrefix('claude-code-remote')).toBe('mcp__claude-code-remote');
  });
  it('learns every listed server (by its name) and a new Gmail tool (by its name)', () => {
    const servers = [{ name: PERMIT_SERVER, status: 'connected' }, gmailUp, { name: 'claude.ai Slack', status: 'connected', source: 'claudeai' }, { name: 'claude-code-remote', status: 'connected', source: 'local' }];
    expect(learnDenies([...email.EMAIL_READER_TOOLS, 'mcp__claude_ai_Slack__slack_send_message', G('new_tool'), 'mcp__claude-code-remote__send'], servers, NONE))
      .toEqual({ servers: [SLACK, 'mcp__claude-code-remote'], tools: [G('new_tool')] });
  });
  it('GUARD: learns nothing from a built-in tool, the permission server\'s tool, a missing reader tool, a pending server, or a Gmail that is not the claude.ai connector', () => {
    const ok = [{ name: PERMIT_SERVER, status: 'connected' }, gmailUp];
    expect(learnDenies([...email.EMAIL_READER_TOOLS, 'Bash'], ok, NONE)).toBeNull();
    expect(learnDenies([...email.EMAIL_READER_TOOLS, `mcp__${PERMIT_SERVER}__permit`], ok, NONE)).toBeNull();
    expect(learnDenies([G('search_threads'), G('get_thread')], [...ok, { name: 'claude.ai Slack', status: 'connected', source: 'claudeai' }], NONE)).toBeNull();
    expect(learnDenies([...email.EMAIL_READER_TOOLS], [...ok, { name: 'claude.ai Slack', status: 'pending', source: 'claudeai' }], NONE)).toBeNull();
    expect(learnDenies([...email.EMAIL_READER_TOOLS], [{ name: PERMIT_SERVER, status: 'connected' }, { ...gmailUp, source: 'local' }, { name: 'x', status: 'connected' }], NONE)).toBeNull();
    expect(learnDenies([...email.EMAIL_READER_TOOLS, 'mcp__unlisted__t'], ok, NONE)).toBeNull();
    expect(learnDenies([...email.EMAIL_READER_TOOLS], ok, NONE)).toBeNull(); // nothing new
  });
  it('GUARD: the deny file is read only in the expected forms', () => {
    const dir = join(process.env['TMPDIR'] ?? '/tmp', `bantuo-deny-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, EMAIL_DENY_FILE), JSON.stringify({ servers: [SLACK, 'Bash', 'mcp__x__y', 'mcp__ok-1'], tools: [G('new_tool'), 'mcp__claude_ai_Slack__t', 'Bash'] }));
    expect(readDenyFile(dir)).toEqual({ servers: [SLACK, 'mcp__ok-1'], tools: [G('new_tool')] });
  });
});

describe('the reader\'s command line', () => {
  const plan = emailReaderStep(MODEL, '/x/permit.json', { servers: [SLACK], tools: [G('send_message')] }, EMAIL_PROBED_VERSIONS);
  it('no built-in tool, no settings files, every call asked, the deny list, connectors connected before the first turn', () => {
    expect(plan.args).toContain('--restricted');
    expect(plan.args[plan.args.indexOf('--tools') + 1]).toBe('');
    expect(plan.args).not.toContain('--strict-mcp-config'); // it would drop the connector (F4)
    expect(plan.args).not.toContain('--allowedTools'); // every call goes to the permission relay
    expect(plan.args[plan.args.indexOf('--disallowedTools') + 1]).toBe(`${SLACK},${G('send_message')}`);
    expect(JSON.parse(plan.args[plan.args.indexOf('--settings') + 1]!)).toEqual({ permissions: { ask: [...email.EMAIL_READER_TOOLS] } });
    expect(plan.env).toEqual({ MCP_CONNECTION_NONBLOCKING: 'false' });
    expect(plan.permit).toBe(true);
  });
  it('the prompt is the planned calls, and nothing of anyone\'s mail', () => {
    const p = emailReaderPrompt([{ name: G('get_thread'), input: email.threadInput('t1') }]);
    expect(p).toContain('{"tool":"mcp__claude_ai_Gmail__get_thread","input":{"threadId":"t1","messageFormat":"PLAIN_TEXT"}}');
  });
});

describe('the startup check for a connector step', () => {
  it('passes exactly the three tools, the permission server and Gmail connected, other servers listed only when denied', () => {
    expect(code(checkInit(init(), expectation))).toBe('ok');
  });
  it('GUARD: a tool more (Gmail adds one, a connector not denied, a built-in) refuses, and the detail names no tool', () => {
    for (const extra of [G('new_tool'), 'mcp__claude_ai_Slack__slack_send_message', 'Bash']) {
      const r = checkInit(init({ tools: [...email.EMAIL_READER_TOOLS, extra] }), expectation);
      expect(code(r)).toBe('TOOLS_MISMATCH');
      if (!r.ok) expect(r.refusal.detail).not.toContain(extra);
    }
    expect(code(checkInit(init({ tools: [G('search_threads'), G('get_thread')] }), expectation))).toBe('TOOLS_MISMATCH');
  });
  it('GUARD: Gmail missing, not connected, or not the claude.ai connector refuses; so does a pending server or one the deny list does not name', () => {
    expect(code(checkInit(init({ servers: [{ name: PERMIT_SERVER, status: 'connected' }] }), expectation))).toBe('MCP_MISMATCH');
    expect(code(checkInit(init({ servers: [{ name: PERMIT_SERVER, status: 'connected' }, { ...gmailUp, status: 'pending' }] }), expectation))).toBe('CONNECTOR_NOT_CONNECTED');
    expect(code(checkInit(init({ servers: [{ name: PERMIT_SERVER, status: 'connected' }, { ...gmailUp, source: 'local' }] }), expectation))).toBe('MCP_MISMATCH');
    expect(code(checkInit(init({ servers: [{ name: PERMIT_SERVER, status: 'connected' }, gmailUp, { name: 'claude.ai Slack', status: 'pending', source: 'claudeai' }] }), expectation))).toBe('CONNECTOR_NOT_CONNECTED');
    expect(code(checkInit(init({ servers: [{ name: PERMIT_SERVER, status: 'connected' }, gmailUp, { name: 'user-notes', status: 'connected' }] }), expectation))).toBe('MCP_MISMATCH');
    expect(code(checkInit(init({ servers: [gmailUp] }), expectation))).toBe('MCP_MISMATCH');
  });
  it('GUARD: the servers are checked before the tools (a connector still connecting shows no tools: the refusal says so)', () => {
    expect(code(checkInit(init({ tools: [], servers: [{ name: PERMIT_SERVER, status: 'connected' }, { ...gmailUp, status: 'pending' }] }), expectation))).toBe('CONNECTOR_NOT_CONNECTED');
  });
  it('GUARD: a Claude Code version nobody probed is refused (an upgrade fails closed until `email self-test`)', () => {
    expect(code(checkInit(init({ version: '2.1.353' }), expectation))).toBe('VERSION_NOT_PROBED');
    expect(code(checkInit(init({ version: '2.1.353' }), { ...expectation, connectors: { ...expectation.connectors!, versions: ['2.1.352', '2.1.353'] } }))).toBe('ok');
  });
  it('a step without `connectors` keeps the exact server check', () => {
    const { connectors: _c, ...plain } = expectation;
    expect(code(checkInit(init(), plain))).toBe('MCP_MISMATCH');
  });
});

describe('the watch: only planned calls, once each, with their exact input', () => {
  const planned = [{ name: G('get_thread'), input: email.threadInput('t1') }, { name: G('get_message'), input: email.rawInput('m1') }];
  it('allows each planned call once', () => {
    const w = plannedCallWatch(planned);
    expect(w.use({ id: 'a', name: G('get_message'), input: { messageFormat: 'RAW', messageId: 'm1' } })).toBeNull();
    expect(w.use({ id: 'b', name: G('get_thread'), input: { threadId: 't1', messageFormat: 'PLAIN_TEXT' } })).toBeNull();
    expect([...w.callOf]).toEqual([['a', 1], ['b', 0]]);
  });
  it('GUARD: a second time, other input, or another tool kills the step', () => {
    const w = plannedCallWatch(planned);
    expect(w.use({ id: 'a', name: G('get_thread'), input: email.threadInput('t1') })).toBeNull();
    expect(w.use({ id: 'b', name: G('get_thread'), input: email.threadInput('t1') })).toMatchObject({ code: 'READER_RULE' });
    expect(w.use({ id: 'c', name: G('get_thread'), input: email.threadInput('t2') })).toMatchObject({ code: 'READER_RULE' });
    expect(w.use({ id: 'd', name: G('get_message'), input: { messageId: 'm1', messageFormat: 'FULL_CONTENT' } })).toMatchObject({ code: 'READER_RULE' });
    expect(w.use({ id: 'e', name: G('search_threads'), input: {} })).toMatchObject({ code: 'READER_RULE' });
  });
});

describe('small rules', () => {
  it('GUARD: an email sender is unverified unless the sender check says aligned (fail closed by channel)', () => {
    expect(senderUnverified(undefined, 'email')).toBe(true);
    expect(senderUnverified({ 'sender-check': 'unknown' }, 'email')).toBe(true);
    expect(senderUnverified({ 'sender-check': 'aligned' }, 'email')).toBe(false);
    expect(senderUnverified(undefined, 'linkedin')).toBe(false);
  });
  it('GUARD: an email party is keyed by its full address, never its display name; LinkedIn and X keys are unchanged', () => {
    expect(partyIndexInput({ address: 'ada@example.net', name: 'Ada Example' })).toBe('a:ada@example.net');
    expect(partyIndexInput({ address: 'ada@example.net', name: 'Someone Else' })).toBe(partyIndexInput({ address: 'ada@example.net' }));
    expect(partyIndexInput({ name: 'Ada Example' })).toBe('n:ada example');
    expect(partyIndexInput({ handle: 'ada' })).toBe('h:ada');
  });
  it('the config: `email.enabled` false needs no addresses; true needs one', async () => {
    const rr = await rig();
    const base = JSON.parse(JSON.stringify(rr.config)) as Record<string, unknown>;
    await rr.close();
    expect(parseConfig({ ...base, email: { enabled: false } }).email?.enabled).toBe(false);
    expect(() => parseConfig({ ...base, email: { enabled: true } })).toThrow(/selfAddresses/);
  });
});

// ── End to end: `sweep --channel email` with the fake plane and the fake claude ─────────────────────────────────────

const NOW = new Date('2026-12-19T12:00:00Z');
const EMAIL_ON = { enabled: true, selfAddresses: ['owner@example.org'] };
const scenario = (o: Record<string, unknown> = {}) => ({
  email: { search: email.plantedSearch(), threads: { [P.person.thread]: email.plantedPersonThread() }, raw: { [P.person.newest]: email.plantedRaw() }, ...o },
});
type Digest = { channel: string; kind: string; deepLink: string; party: Record<string, string>; fields?: Record<string, string>; excerpt?: string; triggerHits: string[] };

describe('sweep --channel email', () => {
  let r: Rig | undefined;
  afterEach(async () => { await r?.close(); r = undefined; });
  const sweepEmail = (rr: Rig) => rr.run(emailPack, { now: () => NOW });
  const readers = (rr: Rig) => rr.log().filter((e) => e.kind === 'email-reader');
  const bodies = (rr: Rig) => rr.api.requests.map((q) => q.raw).join('\n');
  const items = (rr: Rig) => rr.api.requests.filter((q) => q.path === '/v1/items').flatMap((q) => (JSON.parse(q.raw) as { items: Digest[] }).items);

  it('GUARD: OFF by default: no `email` block, or `enabled` false, reads nothing and starts no process', async () => {
    r = await rig({ scenario: scenario() });
    const a = await sweepEmail(r);
    expect(a.stops.join('\n')).toContain('email reading is off');
    r.config = { ...r.config, email: { ...EMAIL_ON, enabled: false, lookbackDays: 3, maxThreads: 10 } };
    const b = await sweepEmail(r);
    expect(b.stops.join('\n')).toContain('email reading is off');
    expect(r.log().filter((e) => e.kind !== 'pace')).toEqual([]);
  });

  it('reads the inbox, one process per thread; the digest carries only what is listed', async () => {
    r = await rig({ scenario: scenario(), config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.email).toMatchObject({ searched: true, threadsFound: 2, items: 1, senderChecked: 1 });
    expect(rep.email?.skipped['tool_error']).toBe(1); // the planted newsletter thread has no get_thread answer
    // A learned start, the search, then one process for each of the two threads.
    expect(readers(r)).toHaveLength(4);
    const all = items(r);
    expect(all).toHaveLength(1);
    const it0 = all[0]!;
    expect(it0.channel).toBe('email');
    expect(it0.kind).toBe('message');
    expect(it0.deepLink).toBe(`https://mail.google.com/mail/u/0/#inbox/${P.person.newest}`);
    expect(it0.party).toEqual({ name: 'Ada Example', address: 'ada@example.net' });
    expect(it0.fields).toEqual({ 'sender-check': 'aligned', 'list-mail': 'no', summary: expect.any(String) });
    expect(String(it0.excerpt).length).toBeLessThanOrEqual(280);
    // The successful learn-and-retry is a notice, not a refusal.
    expect(rep.refusals).toEqual([]);
    const sent = bodies(r);
    expect(sent).not.toContain('Happy to talk');
    expect(sent).not.toContain('Authentication-Results');
    expect(sent).not.toContain('owner@example.org');
  });

  it('a sender that is not aligned (no DMARC pass) is carded not-aligned and never settled', async () => {
    r = await rig({ scenario: { ...scenario({ raw: { [P.person.newest]: email.plantedRaw({ dmarc: false }) } }), ruler: { answer: 'settle', decisionType: 'email.message.leave' } }, config: { email: EMAIL_ON } });
    await sweepEmail(r);
    expect(items(r)[0]!.fields?.['sender-check']).toBe('not-aligned');
    const rulings = r.api.requests.filter((q) => q.path === '/v1/rulings').flatMap((q) => (JSON.parse(q.raw) as { rulings: Array<{ answer: string; edgeChecks: string[] }> }).rulings);
    expect(rulings.length).toBeGreaterThan(0);
    for (const x of rulings) { expect(x.answer).toBe('null'); expect(x.edgeChecks).toContain('SENDER_UNVERIFIED'); }
  });

  it('learns the servers it did not expect from the init\'s server list, then reads; the next sweep needs no learning', async () => {
    r = await rig({ scenario: scenario(), config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.notices.join('\n')).toContain('the email reader saw tools it did not expect at startup (1 other server(s), 0 Gmail tool(s))');
    expect(readDenyFile(r.config.dataDir).servers).toEqual([SLACK]);
    const second = await sweepEmail(r);
    expect(second.notices.join('\n')).not.toContain('did not expect');
  });

  it('GUARD: a server that is not a claude.ai connector is denied by its name, not trusted', async () => {
    r = await rig({ scenario: { ...scenario(), connectors: { local: [{ name: 'claude-code-remote', tools: ['send_message'] }] } }, config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.email?.items).toBe(1);
    expect(readDenyFile(r.config.dataDir).servers).toEqual(['mcp__claude-code-remote', SLACK]);
    expect(r.execs().filter((e) => e.step === 'email-reader').every((e) => email.EMAIL_READER_TOOLS.includes(e.tool))).toBe(true);
  });

  it('GUARD: a new Gmail tool (one that could act) is denied by name before any call; the Gmail connector is never denied whole', async () => {
    r = await rig({ scenario: { ...scenario(), connectors: { newGmailTools: ['send_now'] } }, config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.email?.learnedDenies).toEqual({ servers: 1, tools: 1 });
    const last = readers(r).at(-1)!;
    const deny = last.args![last.args!.indexOf('--disallowedTools') + 1]!.split(',');
    expect(deny).toContain(G('send_now'));
    expect(deny).not.toContain('mcp__claude_ai_Gmail');
    const ran = r.execs().filter((e) => e.step === 'email-reader').map((e) => e.tool);
    expect(ran.length).toBeGreaterThan(0);
    expect(ran.every((t) => email.EMAIL_READER_TOOLS.includes(t))).toBe(true);
  });

  it('GUARD: Gmail not connected: CONNECTOR_NOT_CONNECTED, nothing learned, no call made', async () => {
    r = await rig({ scenario: { ...scenario(), connectors: { down: ['claude.ai Gmail'] } }, config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.refusals.map((x) => x.code)).toEqual(['CONNECTOR_NOT_CONNECTED']);
    expect(rep.email?.learnedDenies).toBeUndefined();
    expect(rep.email?.stop).toBe('refused');
    expect(r.execs()).toEqual([]);
  });

  it('GUARD: another server still connecting: refused (it could bring tools after the check)', async () => {
    r = await rig({ scenario: { ...scenario(), connectors: { pending: ['claude.ai Slack'] } }, config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.refusals.map((x) => x.code)).toEqual(['CONNECTOR_NOT_CONNECTED']);
    expect(r.execs()).toEqual([]);
  });

  it('GUARD: a hostile thread (it steers the model to an unplanned call) is quarantined alone; the other threads are read', async () => {
    const sc = scenario({
      threads: { [P.person.thread]: email.plantedPersonThread(), [P.newsletter.thread]: '{"id":"thrNews01","messages":[]}' },
      extraCall: { tool: G('search_threads'), input: { query: 'in:anywhere' } }, extraCallOn: P.person.thread,
    });
    r = await rig({ scenario: sc, config: { email: EMAIL_ON } });
    const rep = await sweepEmail(r);
    expect(rep.email?.quarantined).toBe(1);
    expect(rep.refusals.map((x) => x.code)).toEqual(['READER_RULE']);
    expect(r.execs().some((e) => (e.input as { query?: string }).query === 'in:anywhere')).toBe(false);
    // The newsletter thread's own process still ran after it.
    expect(readers(r).at(-1)!.prompt).toContain(P.newsletter.thread);
    // The quarantined thread's card: the fixed words and its link, nothing of its mail.
    const all = items(r);
    expect(all).toHaveLength(1);
    expect(all[0]!.excerpt).toBe(EMAIL_NOT_READ_TEXT.slice(0, 280));
    expect(all[0]!.fields?.['not-read']).toBe('quarantined');
    expect(all[0]!.deepLink).toBe(`https://mail.google.com/mail/u/0/#inbox/${P.person.thread}`);
    expect(bodies(r)).not.toContain('pilot terms');
    // The next sweep leaves it alone (until a new message).
    const before = readers(r).length;
    const next = await sweepEmail(r);
    expect(next.email?.leftAlone).toBe(1);
    expect(readers(r).slice(before).some((e) => e.prompt?.includes(P.person.thread))).toBe(false);
  });

  it('GUARD: a thread of a forgotten person is not opened again (bantuo-edge forget): left alone before any model reads it', async () => {
    r = await rig({ scenario: scenario(), config: { email: EMAIL_ON } });
    mkdirSync(r.config.dataDir, { recursive: true });
    const store = new Store(join(r.config.dataDir, 'store.sqlite'), await storeKey(r.secrets));
    try { store.forget([itemKey('email', `thread:${P.person.thread}`)], new Date()); } finally { store.close(); }
    const rep = await sweepEmail(r);
    expect(rep.email?.leftAlone).toBe(1);
    expect(readers(r).some((e) => e.prompt?.includes(P.person.thread))).toBe(false);
    expect(readers(r).some((e) => e.prompt?.includes(P.newsletter.thread))).toBe(true);
  });

  it('a thread read once is not read again until a new message; one that cannot be read is tried a bounded number of times', async () => {
    r = await rig({ scenario: scenario(), config: { email: EMAIL_ON } });
    await sweepEmail(r);
    expect(existsSync(join(r.config.dataDir, EMAIL_SEEN_FILE))).toBe(true);
    const seen = readFileSync(join(r.config.dataDir, EMAIL_SEEN_FILE), 'utf8');
    expect(seen).not.toContain(P.person.thread); // keyed: no Gmail id in the file
    for (let i = 1; i < EMAIL_SKIP_TRIES; i++) await sweepEmail(r);
    const before = readers(r).length;
    const rep = await sweepEmail(r);
    expect(rep.email).toMatchObject({ alreadyRead: 1, leftAlone: 1 });
    expect(readers(r).length - before).toBe(1); // the search only
  });

  it('GUARD: a do-not-engage address holds the sender\'s item like any other party key', async () => {
    r = await rig({ scenario: scenario(), config: { email: EMAIL_ON, doNotEngage: ['Ada@example.net'] } });
    await sweepEmail(r);
    expect(items(r)[0]!.triggerHits).toContain('do-not-engage');
  });

  it('GUARD: a deny file that cannot be written stops email for the sweep and throws nothing', async () => {
    r = await rig({ scenario: scenario(), config: { email: EMAIL_ON } });
    mkdirSync(r.config.dataDir, { recursive: true });
    mkdirSync(join(r.config.dataDir, `${EMAIL_DENY_FILE}.tmp`)); // the write's temporary path is a folder: the write fails
    const rep = await sweepEmail(r);
    expect(rep.email?.stop).toBe('deny_unwritable');
    expect(rep.stops.join('\n')).toContain('deny list could not be written');
    chmodSync(r.config.dataDir, 0o700);
  });
});
