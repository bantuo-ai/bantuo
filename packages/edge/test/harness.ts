import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyedRef, linkedinPack, linkedin } from '@bantuo/packs';
import type { ChannelPack, RawItem } from '@bantuo/packs';
import { parseConfig, type EdgeConfig, type EdgeConfigInput } from '../src/config.ts';
import { MemorySecrets, SECRET, storeKey } from '../src/secrets.ts';
import { Store } from '../src/store.ts';
import { sweep, type SweepDeps, type SweepReport } from '../src/sweep.ts';
import type { BackupExcluder } from '../src/captures.ts';
import { FakeApi, type FakeApiOptions } from './fake-api.ts';

/** Everything a sweep test needs: a fake plane, the fake claude binary, a scenario, a data folder. */

/** The made-up pinned browser device id every test sweep is configured with. */
export const PINNED_DEVICE = 'fake-device-pinned-0001';

/**
 * B4: every drafting rule off. The drafter tests written before B4 pin the drafter, the fact check and what leaves the
 * machine with drafts that name days, times and amounts on purpose; they run with this, so the prompt and every draft
 * are exactly what they were before B4. The rules, on by default, are tested in `drafts-b4.test.ts`.
 */
export const NO_RULES = { offers: false, commitments: false, dates: false, bannedWords: [] as string[] };

export const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
chmodSync(FAKE_CLAUDE, 0o755);

export interface Scenario {
  /** `earlyText` (12/12): what a get_page_text made before any read_page returns (a pane that renders late). */
  /** `lateLinks`, `paneAfterReads` (fix round 2): the first `paneAfterReads` read_page calls return `lateLinks` (no pane yet). */
  pages?: Record<string, { pageText: string; links?: string; navigateResult?: string; earlyText?: string; lateLinks?: string; paneAfterReads?: number }>;
  checkpoint?: { pageText: string; navigateResult?: string };
  init?: Partial<Record<'reader' | 'extractor' | 'ruler' | 'summarizer' | 'drafter', {
    extraTools?: readonly string[]; dropTools?: readonly string[]; extraMcp?: readonly string[]; model?: string; permissionMode?: string;
    extraPlugins?: ReadonlyArray<{ name: string; path?: string; source?: string }>; version?: string;
    /** Apply the override to the reader of this page only. */
    onlyOn?: string;
  }>>;
  reader?: {
    checkpointAt?: string; navigateTo?: string; modelText?: string; actingTool?: string;
    /** Browser pin: select another id, skip the select (navigate first), skip the list, pass other input, fail the select, select twice, navigate in the select's turn. */
    /** `textFirst` (12/12): read the text before the structure whatever the prompt says (the pre-12/12 order). */
    textFirst?: boolean;
    /** Fix round 2: read the structure this many more times after the bounded wait, whatever the prompt says. */
    extraStructureReads?: number;
    selectDevice?: string; skipSelect?: boolean; skipList?: boolean; selectInput?: unknown; selectError?: boolean; selectTwice?: boolean; navigateWithSelect?: boolean;
    navigateTwice?: boolean; secondUrl?: string; readOtherTab?: boolean; otherTabText?: string; readWithNavigate?: boolean; navigateExtraKey?: boolean;
    failNavigate?: boolean; skipPageText?: boolean; createTab?: boolean; hangOn?: string;
    /** The reader ends with an error result AFTER its page loaded and was read. */
    failAfterRead?: boolean;
    /** The reader of this page (or of each of these pages) ends with an error result. */
    failOn?: string | readonly string[];
    /** The relay: ask before the navigate reaches the stream; ask with other input; apply the reader scenario to one URL only. */
    permitEarly?: boolean; permitInputDiffers?: boolean; onlyOn?: string;
  };
  extractor?: ExtractorAnswer & {
    invalidFirst?: number; flagNone?: boolean;
    /** An answer for a prompt that holds `when`; with `nth`, only for the n-th extractor call whose prompt holds it (so two runs over one message can differ). */
    cases?: ReadonlyArray<ExtractorAnswer & { when: string; nth?: number }>;
  };
  ruler?: RulerAnswer & {
    /** A decision type per kind. */ decisionTypes?: Record<string, string>;
    /** An answer for a prompt that holds `when`; with `nth`, only for the n-th ruler call whose prompt holds it. */
    cases?: ReadonlyArray<RulerAnswer & { when: string; nth?: number }>;
  };
  /** The drafter (T4 P3b): a fixed answer, a raw one, the first n not JSON; `cases` picks an answer by a text the prompt holds. */
  drafter?: DrafterAnswer & { cases?: ReadonlyArray<DrafterAnswer & { when: string }> };
  /** The thread summarizer (T4 P2): a fixed summary, a raw answer, or the first n answers not JSON. */
  summarizer?: { summary?: string; raw?: string; invalidFirst?: number };
  /**
   * The email reader (12/20): the Gmail connector's answers by call (the search; a thread by id; a RAW message by id, absent:
   * Gmail's INVALID_ARGUMENT), ids whose calls the model skips, and one unplanned call it makes after the planned ones.
   */
  email?: { search?: string; threads?: Record<string, string>; raw?: Record<string, string>; skip?: readonly string[]; extraCall?: { tool: string; input: Record<string, unknown> }; extraCallOn?: string };
  /** The claude.ai connectors the fake lists (Gmail and Slack by default): new Gmail tools, more connectors, absent or failed ones. */
  connectors?: { newGmailTools?: readonly string[]; more?: ReadonlyArray<{ name: string; tools: readonly string[] }>; absent?: readonly string[]; down?: readonly string[]; pending?: readonly string[]; local?: ReadonlyArray<{ name: string; tools: readonly string[] }> };
}

/**
 * One extractor answer: the summary field (a field the ruler and the drafter are given); a raw answer; an instruction
 * flag whatever the text says; an error result; or a call of a tool BY THAT NAME before answering (the extractor has no
 * tools, so the step is killed as TOOL_REFUSED and the name stands in the failure's detail).
 */
export interface ExtractorAnswer { summary?: string; raw?: string; flag?: boolean; fail?: boolean; callTool?: string }

export interface RulerAnswer { badSpan?: boolean; answer?: string; decisionType?: string; reason?: string; raw?: string; /** The process ends with an error result. */ fail?: boolean }

export interface DrafterAnswer {
  wants?: string; stands?: string; draft?: string; claims?: ReadonlyArray<{ quote: string; source: string | null }>; raw?: string; invalidFirst?: number;
  /** X parity (12/16): the alternate the fake writes when the prompt asks for one; `noAlt`: none. */
  altDraft?: unknown; altClaims?: unknown; noAlt?: boolean;
}

export interface LogEntry { kind: string; n?: number; args?: string[]; prompt?: string; envKeys?: string[]; images?: Array<{ type?: string; mediaType?: string; bytes: number; head: string }> }
export interface ExecEntry { step: string; tool: string; input: unknown }

export interface Rig {
  readonly dir: string;
  readonly api: FakeApi;
  readonly secrets: MemorySecrets;
  config: EdgeConfig;
  scenario: Scenario;
  readonly logFile: string;
  readonly token: string;
  run(pack?: ChannelPack, opts?: { now?: () => Date; capture?: boolean; backupExclude?: BackupExcluder; monotonicMs?: () => number; draftFromAnswer?: NonNullable<SweepDeps['draftFromAnswer']> }): Promise<SweepReport>;
  /** The folders the sweep asked to exclude from backups (the fake excluder; tmutil never runs in tests). */
  readonly excluded: string[];
  log(): LogEntry[];
  /** Tool calls the fake actually ran (after the permission check, when there is one). */
  execs(): ExecEntry[];
  close(): Promise<void>;
}

export async function rig(opts: { scenario?: Scenario; config?: Partial<EdgeConfigInput>; api?: FakeApiOptions; token?: string | null } = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'bantuo-edge-test-'));
  const api = await new FakeApi(opts.api ?? {}).start();
  const logFile = join(dir, 'calls.jsonl');
  const scenarioFile = join(dir, 'scenario.json');
  const token = 'bst_test_token_0123456789abcdef';
  const secrets = new MemorySecrets(opts.token === null ? {} : { [SECRET.seatToken]: opts.token ?? token });
  const pace = (kind: string) => ['/bin/sh', '-c', `printf '{"kind":"${kind}"}\\n' >> "$0"; echo READY`, logFile];
  const base: EdgeConfigInput = {
    planeUrl: api.url,
    dataDir: join(dir, 'data'),
    claudeBin: FAKE_CLAUDE,
    claudeEnv: { FAKE_CLAUDE_SCENARIO: scenarioFile, FAKE_CLAUDE_LOG: logFile },
    authStatusCommand: ['/bin/sh', '-c', 'exit 0'],
    pacing: { command: pace('pace'), threadCommand: pace('pace-thread'), maxTries: 3 },
    checkpointStopFile: join(dir, 'stop', 'li-checkpoint.hold'),
    chromeDeviceId: PINNED_DEVICE,
    // The person's own profile: required as soon as threads are read (N5); not used with `reads.maxThreads` 0.
    self: { profileSlug: linkedin.PLANTED_SELF.slug },
    checkpointReportCommand: ['/bin/sh', '-c', `printf '{"kind":"checkpoint-report","args":"%s"}\\n' "$*" >> "$0"`, logFile],
    budget: { maxModelCalls: 100 },
    stepTimeoutMs: 20_000,
    post: { tries: 3, backoffMs: 0 },
  };
  const r: Rig = {
    dir, api, secrets, logFile, token,
    config: parseConfig({ ...base, ...opts.config }),
    scenario: { pages: { ...linkedin.PLANTED_PAGES }, checkpoint: linkedin.PLANTED_CHECKPOINT, ...opts.scenario },
    excluded: [],
    async run(pack = linkedinPack, opts: { now?: () => Date; capture?: boolean; backupExclude?: BackupExcluder; monotonicMs?: () => number; draftFromAnswer?: NonNullable<SweepDeps['draftFromAnswer']> } = {}) {
      writeFileSync(scenarioFile, JSON.stringify(r.scenario));
      const backupExclude: BackupExcluder = (d) => { r.excluded.push(d); return { status: 'excluded' }; };
      return sweep({ config: r.config, secrets, pack, backupExclude, ...opts });
    },
    log() {
      return existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as LogEntry) : [];
    },
    execs() {
      const f = `${logFile}.exec`;
      return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as ExecEntry) : [];
    },
    async close() { await api.close(); rmSync(dir, { recursive: true, force: true }); },
  };
  return r;
}

/**
 * The body of every item in the rig's store, by the content hash its row holds. Only the store's
 * own key can say which text a hash is of: the hash is keyed (per install, per item), so the
 * planted texts alone no longer give it.
 */
export async function storedBodiesByHash(r: Rig): Promise<Map<string, string>> {
  const store = new Store(join(r.config.dataDir, 'store.sqlite'), await storeKey(r.secrets));
  try {
    return new Map(store.rawRows().map((row) => store.get(String(row['key']))!).map((it) => [it.contentHash, it.body] as const));
  } finally { store.close(); }
}

/** Bodies of the planted items, as the pack parses them (for "never left the machine" checks). */
export function plantedBodies(): string[] {
  return plantedItems().map((i) => i.body);
}

/**
 * The planted items, as the pack parses them and a FIRST sweep keeps them. `refKeyBytes`: the key their refs are made under (a
 * sweep's is derived from its store key). 12/11: the pack's two read "You:" rows (`seenUnder`) are left out: a first sweep
 * counts them and cards none (`boundSelfRows`).
 */
export function plantedItems(refKeyBytes: Uint8Array = new Uint8Array(32)): RawItem[] {
  const now = new Date();
  const out: RawItem[] = [];
  const queue = [...linkedin.START_PAGES];
  while (queue.length) {
    const p = queue.shift()!;
    const read = linkedin.PLANTED_PAGES[p.url];
    if (!read) continue;
    const res = linkedin.parsePage(p, read, now, keyedRef(refKeyBytes));
    out.push(...res.items.filter((i) => i.seenUnder === undefined));
    queue.push(...res.follow);
  }
  return out;
}
