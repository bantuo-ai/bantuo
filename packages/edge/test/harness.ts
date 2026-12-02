import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyedRef, linkedinPack, linkedin } from '@bantuo/packs';
import type { ChannelPack, RawItem } from '@bantuo/packs';
import { parseConfig, type EdgeConfig, type EdgeConfigInput } from '../src/config.ts';
import { MemorySecrets, SECRET } from '../src/secrets.ts';
import { sweep, type SweepReport } from '../src/sweep.ts';
import type { BackupExcluder } from '../src/captures.ts';
import { FakeApi, type FakeApiOptions } from './fake-api.ts';

/** Everything a sweep test needs: a fake plane, the fake claude binary, a scenario, a data folder. */

/** The made-up pinned browser device id every test sweep is configured with. */
export const PINNED_DEVICE = 'fake-device-pinned-0001';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
chmodSync(FAKE_CLAUDE, 0o755);

export interface Scenario {
  pages?: Record<string, { pageText: string; links?: string; navigateResult?: string }>;
  checkpoint?: { pageText: string; navigateResult?: string };
  init?: Partial<Record<'reader' | 'extractor' | 'ruler', {
    extraTools?: readonly string[]; dropTools?: readonly string[]; extraMcp?: readonly string[]; model?: string; permissionMode?: string;
    extraPlugins?: ReadonlyArray<{ name: string; path?: string; source?: string }>; version?: string;
  }>>;
  reader?: {
    checkpointAt?: string; navigateTo?: string; modelText?: string; actingTool?: string;
    /** Browser pin: select another id, skip the select (navigate first), skip the list, pass other input, fail the select, select twice, navigate in the select's turn. */
    selectDevice?: string; skipSelect?: boolean; skipList?: boolean; selectInput?: unknown; selectError?: boolean; selectTwice?: boolean; navigateWithSelect?: boolean;
    navigateTwice?: boolean; secondUrl?: string; readOtherTab?: boolean; otherTabText?: string; readWithNavigate?: boolean; navigateExtraKey?: boolean;
    failNavigate?: boolean; skipPageText?: boolean; createTab?: boolean; hangOn?: string; failOn?: string;
    /** The relay: ask before the navigate reaches the stream; ask with other input; apply the reader scenario to one URL only. */
    permitEarly?: boolean; permitInputDiffers?: boolean; onlyOn?: string;
  };
  extractor?: { invalidFirst?: number; flagNone?: boolean };
  ruler?: { badSpan?: boolean; answer?: string; decisionType?: string; reason?: string; raw?: string };
}

export interface LogEntry { kind: string; n?: number; args?: string[]; prompt?: string; envKeys?: string[] }
export interface ExecEntry { step: string; tool: string; input: unknown }

export interface Rig {
  readonly dir: string;
  readonly api: FakeApi;
  readonly secrets: MemorySecrets;
  config: EdgeConfig;
  scenario: Scenario;
  readonly logFile: string;
  readonly token: string;
  run(pack?: ChannelPack, opts?: { now?: () => Date; capture?: boolean; backupExclude?: BackupExcluder }): Promise<SweepReport>;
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
    async run(pack = linkedinPack, opts: { now?: () => Date; capture?: boolean; backupExclude?: BackupExcluder } = {}) {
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

/** Bodies of the planted items, as the pack parses them (for "never left the machine" checks). */
export function plantedBodies(): string[] {
  return plantedItems().map((i) => i.body);
}

/** The planted items, as the pack parses them. */
export function plantedItems(): RawItem[] {
  const now = new Date();
  const out: RawItem[] = [];
  const queue = [...linkedin.START_PAGES];
  while (queue.length) {
    const p = queue.shift()!;
    const read = linkedin.PLANTED_PAGES[p.url];
    if (!read) continue;
    const res = linkedin.parsePage(p, read, now, keyedRef(new Uint8Array(32)));
    out.push(...res.items);
    queue.push(...res.follow);
  }
  return out;
}
