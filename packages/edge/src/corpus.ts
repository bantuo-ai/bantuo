import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { keyedRef, linkedin, type ChannelPack, type PageRead, type PageSpec, type ParseResult, type RawItem, type RefMaker, type ThreadTarget } from '@bantuo/packs';
import {
  CORPUS_KEEP_MAX_DAYS, CORPUS_KIND, CORPUS_MANIFEST, corpusRoot, endOfLocalDay, excludeFromBackups, mkdirPrivate, parseKeepUntil, writePrivate,
  type BackupExcluder, type BackupExclusion, type CorpusManifest,
} from './captures.ts';
import { onDoNotEngage, onDoNotEngageHold } from './checks.ts';
import { pace, runCommand } from './commands.ts';
import type { EdgeConfig } from './config.ts';
import { acquireSweepLock, lockedMessage } from './lock.ts';
import { CONDUCT_FAILURES, runStep } from './step-runner.ts';
import { readerStep, writeMcpConfigs } from './steps.ts';
import { EXIT, newSweepId, pageFromStream, readerPrompt, readerWatch, structureFirst, structureReadsOf, threadFailureIsContained, THREAD_PAGE_FAILURES_MAX, THREAD_REASON_WITHHELD } from './sweep.ts';
import { retiredDataFolder } from './witness.ts';

/**
 * The thread corpus (founder, 2026-12-13). Validating the DM thread reader only on live sweeps
 * cannot work: nobody knows when a conversation of a given shape will arrive. So, ONCE, attended,
 * a batch of PAST conversations is opened and kept on this machine until a date the person
 * chose, and every change to the reader is replayed against them before release.
 *
 * `capture-threads` (attended only):
 *   - loads the messaging list once, then opens at most `--max` conversations (default 25, hard
 *     cap 30) through the SAME read a sweep makes for a thread: the row's thread-search page as
 *     the pack offers it (`thread-search:<ref>`), the same pacing command, the same read-only
 *     reader, prompt, browser pin and watch (structure first, the bounded pane wait), the same
 *     wall check and stop file. No new kind of LinkedIn read and no click: a row the pack offers
 *     no page for is skipped and counted by why.
 *   - 12/13: also opens a READ row whose preview starts `You: ` (the person wrote last; 13 of 20
 *     rows on 12/13 were skipped for it). It is the OUTCOME read's page: the list's outcome-read
 *     offer for the row (`confirmPages`: the same thread-search address, pacing and pane wait a
 *     sweep's outcome read uses), saved with the outcome read's target (`expect: 'self'`) and NO
 *     binding (no store is asked), marked `outcomeUnbound` for `replay-threads`.
 *   - `--names <file>` (12/13, history): instead of the list's rows, opens each NAMED conversation
 *     (one display name per line) through the same thread-search page (the site's message search
 *     by name; `threadSearchPage`), with the same pacing, reader and pane wait. The list is still
 *     read once, so a name whose row it SHOWS as unread is never opened; a name beyond its ~20 rows is
 *     opened with its read state unknown (accepted risk, #12602 option a; counted as `namesOffList`). A name that is not searchable, on
 *     the do-not-engage list, or that finds no conversation (the pane is someone else's or none)
 *     or several (the search's narrowed list shows the name on more than one row) is skipped and
 *     counted. Saved with no row to check against (`byName`); `replay-threads` reads it whichever
 *     side spoke last. `--max` goes up to 200 here. The names file is never printed or copied.
 *   - opens only rows the list shows as READ. How it knows: the list's structure marks an unread
 *     row with an `Unread messages` node (`messaging@2026-12s`, the pack's `unread` field). A row
 *     without it is taken as read, also on a list where no row carries it (12/13: that is the
 *     normal state right after a sweep).
 *   - skips rows on the do-not-engage list (by the row's name; and a page whose pane shows a
 *     listed profile is not kept).
 *   - posts nothing and asks the plane nothing; writes no item, ruling, draft, outcome, receipt,
 *     journal row, settled log or run record; never opens the store (its refs are made under a
 *     key used once and thrown away).
 *   - holds the sweep lock the whole time (a sweep cannot start meanwhile; it refuses while a
 *     sweep holds it).
 *
 * Each kept conversation is `<dataDir>/corpus/threads-<id>/<NNN>.json`, folders 0700 and files
 * 0600, with a `README.txt` and the manifest (`corpus.json`) holding the keep-until date.
 * Deleted by the first sweep or `captures` listing after that date (`deleteExpiredCorpora`).
 *
 * `replay-threads <dir>` (offline): runs the CURRENT pack's `parseThreadPane` over every kept
 * page and prints one row per conversation by index only: never a name, a message, an address,
 * a headline or an id.
 */

export const CORPUS_MAX_DEFAULT = 25;
export const CORPUS_MAX_CAP = 30;
/** `--max`'s cap on a `--names` run (history: the founder's own conversations, paced as a sweep's reads are). */
export const CORPUS_MAX_CAP_NAMES = 200;

/** Why a list row (or a named conversation) was not opened, or an opened page not kept. Counts only. */
export type CorpusSkip =
  | 'unread' | 'doNotEngage' | 'selfLast' | 'sameName' | 'notOffered' | 'beforeOffset' | 'overMax'
  | 'notReached' | 'readerFailed' | 'possibleWall' | 'doNotEngageInPane'
  | 'nameRepeated' | 'nameNotSearchable' | 'nameNotFound' | 'nameSeveral' | 'forgotten';

export interface CaptureThreadsReport {
  status: 'ok' | 'refused' | 'stopped' | 'locked' | 'lock-lost';
  /** Why it refused or stopped (closed words or counts; never page content). */
  readonly stops: string[];
  /** The rows the list read showed (conversation rows and the rows it skipped). */
  listRows: number;
  /** Conversation rows (the list's DM items) and how many of them were marked unread. */
  conversations: number;
  unreadRows: number;
  opened: number;
  saved: number;
  /** Of `opened` and `saved`: the list rows the person wrote last (`You: `), read as an outcome read is. */
  selfLastOpened: number;
  selfLastSaved: number;
  /** A `--names` run: how many names the file gave (after blank lines). Absent otherwise. */
  namesGiven?: number;
  /**
   * A `--names` run: of `opened`, the names the list read did not show (beyond its ~20 rows), so
   * their read state was not known before opening. If one was unread, opening it marked it read and
   * LinkedIn may have shown the person a "Seen" receipt. The founder accepted that risk for roster
   * names he has answered (#12602, option a, 12/13). Absent otherwise.
   */
  namesOffList?: number;
  readonly skipped: Partial<Record<CorpusSkip, number>>;
  /** The corpus folder, once a conversation was kept. */
  dir?: string;
  keepUntil: string;
  backup?: BackupExclusion['status'];
}

export interface CaptureThreadsDeps {
  readonly config: EdgeConfig;
  readonly pack: ChannelPack;
  readonly keepUntil: string | undefined;
  readonly max?: number | undefined;
  readonly offset?: number | undefined;
  /** `--names`: the display names to open, in the file's order (history). Never printed. */
  readonly names?: readonly string[] | undefined;
  /** The person's word that they are running this by hand (`--attended`). Anything but `true` refuses. */
  readonly attended: boolean;
  readonly now?: () => Date;
  readonly backupExclude?: BackupExcluder;
  /** Per-party keys P4: whether a name was forgotten here (`bantuo-edge forget`). Asked under the lock; one that fails refuses the run. Null: no store. */
  readonly forgotten?: () => Promise<{ has(name: string): boolean; close(): void } | null>;
}

/** Usage problems with the options, said before anything else runs; null when they are fine. */
export function captureOptionsProblem(o: { keepUntil: string | undefined; max?: number | undefined; offset?: number | undefined; byNames?: boolean }, now: Date): string | null {
  const k = parseKeepUntil(o.keepUntil, now);
  if (!k.ok) return k.why;
  const cap = o.byNames ? CORPUS_MAX_CAP_NAMES : CORPUS_MAX_CAP;
  if (o.max !== undefined && (!Number.isSafeInteger(o.max) || o.max < 1 || o.max > cap)) return `--max must be a whole number from 1 to ${cap}${o.byNames ? ' with --names' : ''}`;
  if (o.offset !== undefined && (!Number.isSafeInteger(o.offset) || o.offset < 0)) return '--offset must be a whole number, 0 or more';
  return null;
}

/** The line a refused unattended run says. */
export const NOT_ATTENDED = 'capture-threads is attended only: pass --attended when you run it by hand (a scheduled job never passes it). Nothing was read';

/** The README in a corpus folder. */
export function corpusReadme(id: string, keepUntil: string, expiresAt: Date): string {
  return [
    'Bantuo edge: thread corpus',
    '',
    `Made by \`bantuo-edge capture-threads\` (${id}), run by hand. One JSON file per past LinkedIn`,
    'conversation it opened: the page structure, the page text and the navigate result, exactly as',
    'the reader returned them, and the list row\'s sender name and preview (the target the thread',
    'reader checks the pane against). They hold other people\'s names, headlines and messages.',
    '',
    'Why: to replay the thread reader against real conversation shapes before each release',
    '(`bantuo-edge replay-threads <this folder>`, which prints no content).',
    '',
    'It NEVER leaves this machine: nothing here was sent to the Bantuo plane or anywhere else,',
    'and it is readable only by you (folder 0700, files 0600). On macOS the corpus folder is',
    'excluded from Time Machine backups (tmutil addexclusion). Read the structure; never copy the',
    'content into code, fixtures, tickets or commits. An agent asked to read it sends its text to',
    'the model API it runs on.',
    '',
    `Kept until ${keepUntil} (the date given with --keep-until, at most ${CORPUS_KEEP_MAX_DAYS} days ahead). It is deleted by`,
    `the first sweep or \`bantuo-edge captures\` listing after ${expiresAt.toISOString()}. To delete it`,
    'sooner, remove this folder.',
    '',
  ].join('\n');
}

/** One kept conversation, as written to `<NNN>.json`. */
export interface CorpusPage {
  readonly kind: 'bantuo-thread-corpus-page';
  readonly version: 1;
  readonly index: number;
  readonly pageId: string;
  readonly readAt: string;
  /** The thread reader's target, exactly as the read was made (`selfProfile` from the config; `bound` false: no store was asked). */
  readonly target: ThreadTarget;
  readonly read: { readonly pageText: string; readonly links: string | null; readonly navigateResult: string | null };
  readonly structureReads: number;
  /**
   * A list row the person wrote last (`You: `): the outcome read's target (`expect: 'self'`), saved
   * with NO binding (`boundThreadId`, `boundProfile`, `anchor`): no store is asked. The live pane
   * parser refuses such a target (`thread_unbound`); `replay-threads` says how it reads it.
   */
  readonly outcomeUnbound?: true;
  /** A conversation opened by name (`--names`): no list row, so the target's `preview` is empty. */
  readonly byName?: true;
}

/** How a conversation was chosen: a list row the other person wrote last, a `You: ` row, or a name. */
export type Via = 'row' | 'you' | 'name';

/** A names file's names, in its order: lines trimmed (NFC), blank lines and `#` comment lines dropped. Repeats are kept (the capture counts them). */
export function namesFromFile(text: string): string[] {
  return text.split(/\r?\n/).map((l) => l.trim().normalize('NFC')).filter((n) => n !== '' && !n.startsWith('#'));
}

/** The profile ids (`/in/<id>/`) a structure names: for the do-not-engage check of an opened pane. */
function profilesIn(links: string | undefined): string[] {
  const out = new Set<string>();
  for (const m of (links ?? '').matchAll(/href="((?:https:\/\/www\.linkedin\.com)?\/in\/[^/"\s]+\/?)"/g)) out.add(m[1]!.startsWith('/') ? `https://www.linkedin.com${m[1]!}` : m[1]!);
  return [...out];
}

/** Why a row the pack offered no thread page for was not opened, from its own page fields. */
function notOfferedWhy(it: RawItem): CorpusSkip {
  if (it.fields?.['last-speaker'] === 'self') return 'selfLast';
  if (it.fields?.['same-name'] === 'yes') return 'sameName';
  return 'notOffered';
}

export async function captureThreads(deps: CaptureThreadsDeps): Promise<CaptureThreadsReport> {
  const { config: cfg, pack } = deps;
  const now = deps.now ?? (() => new Date());
  const t0 = now();
  const max = deps.max ?? CORPUS_MAX_DEFAULT;
  const offset = deps.offset ?? 0;
  const byNames = deps.names !== undefined;
  const report: CaptureThreadsReport = {
    status: 'ok', stops: [], listRows: 0, conversations: 0, unreadRows: 0, opened: 0, saved: 0, selfLastOpened: 0, selfLastSaved: 0,
    ...(byNames ? { namesGiven: deps.names!.length } : {}), skipped: {}, keepUntil: deps.keepUntil ?? '',
  };
  const skip = (why: CorpusSkip, n = 1) => { if (n > 0) report.skipped[why] = (report.skipped[why] ?? 0) + n; };
  const refuse = (why: string) => { report.status = 'refused'; report.stops.push(why); return report; };

  // Attended only, before anything: no lock, no file, no process.
  if (deps.attended !== true) return refuse(NOT_ATTENDED);
  const problem = captureOptionsProblem({ keepUntil: deps.keepUntil, max, offset, byNames }, t0);
  if (problem) return refuse(problem);
  if (byNames && deps.names!.length === 0) return refuse('the names file holds no name: nothing is opened');
  const keep = parseKeepUntil(deps.keepUntil, t0) as { ok: true; keepUntil: string; expiresAt: Date };

  // The sweep lock, held to the end: never while a sweep runs, and no sweep starts meanwhile.
  const lock = acquireSweepLock(cfg.dataDir, t0);
  if (!lock.ok) {
    report.status = 'locked';
    report.stops.push(lockedMessage(lock, t0, 'nothing was read'));
    return report;
  }
  const held = lock;
  class Lost extends Error {}
  const assertLock = () => { if (!held.refresh(now())) throw new Lost(); };
  const work = mkdtempSync(join(tmpdir(), 'bantuo-corpus-'));
  let forgot: { has(name: string): boolean; close(): void } | null = null;
  try {
    // ── Preflight: the sweep's, without the plane ──
    if (existsSync(cfg.checkpointStopFile)) return refuse('checkpoint stop file present: nothing is read until the person removes it');
    if (pack.readerBrowser && !cfg.chromeDeviceId) return refuse(`no chromeDeviceId in the config: the ${pack.manifest.channel} reader may use only the pinned browser, so nothing is read`);
    if (cfg.self.profileSlug === undefined) return refuse('self.profileSlug is not set: a thread\'s messages cannot be told apart as yours or someone else\'s, so no thread is opened');
    if (retiredDataFolder(cfg.dataDir)) return refuse('this data folder\'s install is retired (`witness retire`): it reads nothing more');
    // Before any page: who was forgotten is not opened and not kept again.
    try { forgot = (await deps.forgotten?.()) ?? null; } catch (e) { return refuse(`the store could not say who was forgotten (${(e as Error).message}): nothing is read`); }
    const wasForgotten = (name: string | undefined) => name !== undefined && forgot?.has(name) === true;
    const auth = await runCommand(cfg.authStatusCommand, 60_000);
    if (auth.code !== 0) return refuse(`not signed in to Claude Code (auth status exit ${auth.code})`);
    const listPage = pack.startPages().find((p) => p.id === 'messaging');
    if (!listPage) return refuse('the pack has no messaging list page');

    const mcp = writeMcpConfigs(work);
    // Refs only pair the list's offers with its rows here: made under a key used for this run alone, never stored.
    const ref = keyedRef(randomBytes(32));
    const id = newSweepId(t0);

    /** One page, exactly as a sweep reads it (`readOne`): pacing slot, one reader, the wall check. */
    type Got = { read: PageRead; readAt: Date; structureReads: number } | { stop: 'pacing' | 'agents' | 'reader' | 'wall' };
    const readOne = async (page: PageSpec): Promise<Got> => {
      const isThread = page.thread !== undefined;
      assertLock();
      const slot = await pace(page.pace === 'thread' ? cfg.pacing.threadCommand : cfg.pacing.command, cfg.pacing.maxTries);
      if (!slot.ready) { report.stops.push(`pacing: ${slot.why}; LinkedIn stopped for this run`); return { stop: 'pacing' }; }
      const watch = readerWatch(page, pack.readerRoles, pack.readerBrowser ? { pin: pack.readerBrowser, deviceId: cfg.chromeDeviceId! } : undefined);
      const readAt = now();
      assertLock();
      const plan = readerStep(cfg.models.reader, pack, mcp.permit);
      const r = await runStep({ bin: cfg.claudeBin, env: cfg.claudeEnv, passEnv: cfg.passEnv, allowPlugins: cfg.allowPlugins }, {
        name: 'reader', args: plan.args, expect: plan.expect, prompt: readerPrompt(page, pack.readerBrowser ? cfg.chromeDeviceId : undefined),
        timeoutMs: cfg.stepTimeoutMs, watch: watch.use, watchResult: watch.result, permitSocket: mcp.permitSocket,
      });
      assertLock();
      if (!r.ok) {
        // As a sweep: a startup refusal, or a conduct failure not contained to a thread page that had loaded, stops every reader.
        if (r.failure.startup || (CONDUCT_FAILURES.has(r.failure.code) && !(isThread && threadFailureIsContained(r.failure, watch.navigated())))) {
          // BROWSER_PIN's detail is the pin watch's own words (a tool name, the device id it saw): said, so a stop can be told apart (12/14).
          report.stops.push(`reader refused or killed (${r.failure.code}${r.failure.code === 'BROWSER_PIN' ? `: ${r.failure.detail}` : ''}): no further page is read`);
          return { stop: 'agents' };
        }
        report.stops.push(`reader failed on ${isThread ? 'a conversation' : 'the messaging list'} (${r.failure.code})`);
        return { stop: 'reader' };
      }
      const read = pageFromStream(r, pack.readerRoles, { textAfterLinks: structureFirst(page) });
      if (!read) { report.stops.push(`no page text from the reader on ${isThread ? 'a conversation' : 'the messaging list'} (NO_PAGE_TEXT)`); return { stop: 'reader' }; }
      const wall = pack.detectWall(read, page);
      if (wall) {
        const where = (() => { try { return new URL(/https?:\/\/\S+/.exec(read.navigateResult ?? '')?.[0] ?? page.url).pathname; } catch { return new URL(page.url).pathname; } })();
        mkdirSync(dirname(cfg.checkpointStopFile), { recursive: true });
        appendFileSync(cfg.checkpointStopFile, `${now().toISOString()}\t${wall}\t${where}\n`);
        const rep = await runCommand([...cfg.checkpointReportCommand, '--page', where]);
        report.stops.push(`LinkedIn showed a ${wall} on ${where}: stop file written, report command exit ${rep.code}; LinkedIn stopped for this run`);
        report.status = 'stopped';
        return { stop: 'wall' };
      }
      return { read, readAt, structureReads: structureReadsOf(r, pack.readerRoles) };
    };

    // ── The messaging list, once ──
    if (existsSync(cfg.checkpointStopFile)) return refuse('checkpoint stop file present: nothing is read');
    const list = await readOne(listPage);
    if ('stop' in list) { if (report.status === 'ok') report.status = 'refused'; return report; }
    const parsed: ParseResult = pack.parse(listPage, list.read, list.readAt, ref);
    const rowsSkipped = [...(parsed.skipped ?? []), ...(parsed.undetermined ?? []), ...(parsed.itemSkipped ?? [])].reduce((t, s) => t + s.count, 0);
    const dms = parsed.items.filter((i) => i.kind === 'dm');
    report.listRows = dms.length + rowsSkipped;
    report.conversations = dms.length;
    report.unreadRows = dms.filter((i) => i.fields?.['unread'] === 'yes').length;
    if (parsed.layout !== 'messaging@2026-12s' || (parsed.ambiguous ?? []).length > 0) return refuse(`the messaging list was not read by the layout this command knows (${parsed.layout ?? 'none'}${parsed.ambiguous?.length ? ', parse_ambiguous' : ''}): which rows are read cannot be told, so nothing is opened`);
    // Fail closed: "read" is the absence of the unread marker, and that means something only on a list that shows the marker.
    // Founder 12/13 (pace rules): a list with no unread row is the normal state right after a sweep; the rows are
    // taken as read. If LinkedIn ever drops the marker, the cost is a "Seen" receipt, which every sweep already risks.

    // ── Which rows: in list order, read, not do-not-engage, offered a thread-search page by the pack ──
    const offers = new Map<string, PageSpec>();
    for (const f of parsed.follow) if (f.thread && f.id === `thread-search:${f.thread.itemRef}`) offers.set(f.thread.itemRef, f);
    // 12/13: a "You:" row's page is the list's OUTCOME-read offer (`confirmPages`), keyed by the conversation's ref (its
    // name's `dm-list` ref under this run's key; the item itself is in the `dm-list-self` family). The list offers one only
    // for a 1:1 row with a searchable name no other row shows, no thread link of its own, and a preview in the `You: ` form.
    const selfOffer = (it: RawItem): PageSpec | undefined => {
      if (it.fields?.['last-speaker'] !== 'self' || it.party.name === undefined) return undefined;
      const o = parsed.confirmPages?.[ref('dm-list', it.party.name)];
      return o?.thread?.expect === 'self' && o.thread.sender === it.party.name && o.id === `thread-search:${o.thread.itemRef}` ? o : undefined;
    };
    const eligible: { readonly offered: PageSpec; readonly via: Via; readonly offList?: boolean }[] = [];
    if (!byNames) {
      for (const it of dms) {
        if (wasForgotten(it.party.name)) { skip('forgotten'); continue; }
        const own = selfOffer(it);
        const offered = own ?? offers.get(it.externalRef);
        if (!offered) { skip(notOfferedWhy(it)); continue; }
        if (it.fields?.['unread'] !== 'no') { skip('unread'); continue; }
        if (onDoNotEngage(it, cfg.doNotEngage) || onDoNotEngageHold(it, cfg.doNotEngage)) { skip('doNotEngage'); continue; }
        eligible.push({ offered, via: own ? 'you' : 'row' });
      }
    } else {
      // History: each named conversation once, in the file's order, by the same thread-search page a sweep builds.
      const unreadNames = new Set(dms.filter((i) => i.fields?.['unread'] !== 'no').map((i) => i.party.name));
      const listNames = new Set(dms.map((i) => i.party.name));
      report.namesOffList = 0;
      const seen = new Set<string>();
      for (const name of deps.names!) {
        if (seen.has(name)) { skip('nameRepeated'); continue; }
        seen.add(name);
        if (!linkedin.searchableName(name)) { skip('nameNotSearchable'); continue; }
        if (wasForgotten(name)) { skip('forgotten'); continue; }
        const who = { party: { name } };
        if (onDoNotEngage(who, cfg.doNotEngage) || onDoNotEngageHold(who, cfg.doNotEngage)) { skip('doNotEngage'); continue; }
        // Opening an unread conversation would mark it read (a "Seen" receipt): never, as for a list row.
        if (unreadNames.has(name)) { skip('unread'); continue; }
        // A name the list did not show is opened with its read state unknown (accepted risk, #12602 option a): counted.
        eligible.push({ offered: linkedin.threadSearchPage(ref('dm-name', name), name, ''), via: 'name', offList: !listNames.has(name) });
      }
    }
    skip('beforeOffset', Math.min(offset, eligible.length));
    const chosen = eligible.slice(offset, offset + max);
    skip('overMax', Math.max(0, eligible.length - offset - max));

    // ── Open them, one at a time, as a sweep opens a thread ──
    let dir: string | undefined;
    let failures = 0;
    const save = (page: PageSpec, got: Extract<Got, { read: PageRead }>, via: Via) => {
      if (!dir) {
        const root = corpusRoot(cfg.dataDir);
        mkdirPrivate(root);
        report.backup = (deps.backupExclude ?? excludeFromBackups)(root).status;
        dir = join(root, `threads-${id}`);
        mkdirPrivate(dir);
        writePrivate(join(dir, 'README.txt'), corpusReadme(id, keep.keepUntil, keep.expiresAt));
        report.dir = dir;
      }
      report.saved++;
      const rec: CorpusPage = {
        kind: 'bantuo-thread-corpus-page', version: 1, index: report.saved, pageId: page.id, readAt: got.readAt.toISOString(), target: page.thread!,
        read: { pageText: got.read.pageText, links: got.read.links ?? null, navigateResult: got.read.navigateResult ?? null }, structureReads: got.structureReads,
        ...(via === 'you' ? { outcomeUnbound: true as const } : via === 'name' ? { byName: true as const } : {}),
      };
      if (via === 'you') report.selfLastSaved++;
      writePrivate(join(dir, `${String(report.saved).padStart(3, '0')}.json`), `${JSON.stringify(rec, null, 2)}\n`);
      const manifest: CorpusManifest = { kind: CORPUS_KIND, version: 1, created: t0.toISOString(), keepUntil: keep.keepUntil, expiresAt: keep.expiresAt.toISOString(), conversations: report.saved };
      writePrivate(join(dir, CORPUS_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    };
    for (let i = 0; i < chosen.length; i++) {
      const left = chosen.length - i;
      if (existsSync(cfg.checkpointStopFile)) { report.stops.push('checkpoint stop file appeared: reading stopped'); skip('notReached', left); break; }
      const { offered, via, offList } = chosen[i]!;
      const own = { selfProfile: cfg.self.profileSlug, ...(cfg.self.memberIds ? { selfAliases: cfg.self.memberIds } : {}) };
      // The sweep's target: the person's own profile, and no stored binding (no store is asked: a first bind's checks hold).
      // A "You:" row: the outcome read's target as a sweep builds it, minus the binding only a store holds (`bound` is not read there).
      const page: PageSpec = { ...offered, thread: via === 'you' ? { ...offered.thread!, ...own } : { ...offered.thread!, ...own, bound: false } };
      const got = await readOne(page);
      if ('stop' in got) {
        if (got.stop !== 'reader') { skip('notReached', left); break; }
        report.opened++;
        if (via === 'you') report.selfLastOpened++;
        if (offList) report.namesOffList!++;
        skip('readerFailed');
        if (++failures >= THREAD_PAGE_FAILURES_MAX) { report.stops.push(`${failures} conversation pages failed: no further one is opened`); skip('notReached', left - 1); break; }
        continue;
      }
      report.opened++;
      if (via === 'you') report.selfLastOpened++;
      if (offList) report.namesOffList!++;
      // N6, as a sweep: a page with no "Messaging" heading in its structure is not the messaging page: a possible wall. Not kept; nothing more opened.
      // An unbound outcome target is refused before the structure is looked at, so a "You:" page is checked as the plain read of its row.
      const { expect: _expect, ...plain } = page.thread!;
      const verdict = pack.parse(via === 'you' ? { ...page, thread: { ...plain, bound: false } } : page, got.read, got.readAt, ref);
      if (!verdict.thread && verdict.threadRefused?.notMessaging === true) {
        skip('possibleWall');
        report.stops.push('a conversation page did not show the messaging page (no "Messaging" heading in its structure): a possible wall; no stop file written; no further conversation is opened');
        skip('notReached', left - 1);
        break;
      }
      // B5, as a sweep: a pane whose profile is on the do-not-engage list is not kept.
      if (onDoNotEngage({ party: { name: page.thread!.sender } }, cfg.doNotEngage, { profiles: profilesIn(got.read.links) })) { skip('doNotEngageInPane'); continue; }
      if (via === 'name') {
        // History by name: keep it only when the search found that one person's conversation. The pane must be the
        // named person's (checks 1 and up, `parseThreadHistory`), and the search's list must not show the name twice.
        if ((linkedin.threadPaneOpened(got.read, page.thread!.sender).rowsNamed ?? 0) > 1) { skip('nameSeveral'); continue; }
        const h = linkedin.parseThreadHistory(got.read, page.thread!);
        if (!h.ok && (h.code === 'thread_no_pane' || h.code === 'thread_mismatch')) { skip('nameNotFound'); continue; }
      }
      save(page, got, via);
    }
    return report;
  } catch (e) {
    if (e instanceof Lost) { report.status = 'lock-lost'; report.stops.push('SWEEP_LOCK_LOST: this run\'s lock on the data folder was removed or taken; it stopped at once'); return report; }
    throw e;
  } finally {
    forgot?.close();
    rmSync(work, { recursive: true, force: true });
    held.release();
  }
}

export function captureThreadsExit(r: CaptureThreadsReport): number {
  return EXIT[r.status];
}

const SKIP_WORDS: Record<CorpusSkip, string> = {
  unread: 'unread (never opened: a "Seen" receipt)', doNotEngage: 'do-not-engage', selfLast: 'your own message last, no thread page offered (a thread link, a name another row shows, or no "You: " preview)',
  sameName: 'a name another row shares (no thread page offered)', notOffered: 'no thread page offered (a thread link, a group, or a name the search cannot take)',
  beforeOffset: 'before --offset', overMax: 'over --max', notReached: 'not reached (the run stopped)', readerFailed: 'opened, the reader failed (not kept)',
  possibleWall: 'opened, not the messaging page (not kept)', doNotEngageInPane: 'opened, the pane is a do-not-engage profile (not kept)',
  nameRepeated: 'a name the file repeats', nameNotSearchable: 'a name the search cannot take',
  nameNotFound: 'opened, the name found no conversation (not kept)', nameSeveral: 'opened, the name found several conversations (not kept)',
  forgotten: 'a person you had forgotten, or the same name (bantuo-edge forget)',
};

/** What `capture-threads` prints: counts and the folder's path, never a name or a message. */
export function captureThreadsSummary(r: CaptureThreadsReport): string {
  const lines = [
    `capture-threads: ${r.status}`,
    ...r.stops.map((s) => `  stop: ${s}`),
    `  list rows seen: ${r.listRows} (${r.conversations} conversation row(s), ${r.unreadRows} unread)`,
    `  opened: ${r.opened}${r.opened ? ' (each was already read; LinkedIn may still show the other person that you looked)' : ''}`,
    `  saved: ${r.saved}`,
    ...(r.namesGiven !== undefined
      ? [
          `  by name (--names): ${r.namesGiven} name(s) given; the list's rows were read only to skip unread ones`,
          `  opened with read state unknown (not among the list's rows): ${r.namesOffList ?? 0}${r.namesOffList ? ' (if any was unread, opening it marked it read and LinkedIn may have shown that person a "Seen" receipt; risk accepted for roster names you have answered)' : ''}`,
        ]
      : [`  you wrote last ("You: " rows, opened as an outcome read): opened ${r.selfLastOpened}, saved ${r.selfLastSaved}`]),
    ...(Object.keys(r.skipped).length ? [`  skipped: ${Object.entries(r.skipped).map(([k, n]) => `${SKIP_WORDS[k as CorpusSkip]} ${n}`).join('; ')}`] : []),
    ...(r.dir ? [`  corpus: ${r.dir} (on this machine only; kept until ${r.keepUntil}, then deleted by the first sweep or \`captures\` listing)`] : []),
    ...(r.backup === 'failed' ? ['  WARNING: the corpus folder could not be excluded from Time Machine; a backup may keep it past its date'] : []),
    '  sent to the plane: nothing',
  ];
  return `${lines.join('\n')}\n`;
}

// ── replay-threads ───────────────────────────────────────────────────────────────────────

/**
 * Codes the current reader gives BY DESIGN, so a replay that yields them is not a reader fault:
 *   - `thread_group`: a conversation with a third speaker (a real group thread). The pane parser
 *     refuses every speaker who is neither the participant nor the person, deliberately.
 * And one reason of another code, by design too: a first bind whose row preview is too short to
 * tell the conversation by (N4). A corpus read is always a first bind (no store is asked).
 */
export const REPLAY_BY_DESIGN_CODES: ReadonlySet<string> = new Set([]); // 12/13: thread_group is not assumed by design (5 of 6 were the person's own member id)
export const REPLAY_BY_DESIGN_REASONS: ReadonlySet<string> = new Set(['the row\'s preview is too short to bind a conversation to the row for the first time']);

export interface ReplayRow {
  readonly index: number;
  readonly ok: boolean;
  /** The refusal code, or `corpus_file_unreadable` for a file that is not a corpus page. */
  readonly code?: string;
  /** The reason as `shownThreadReason` passes it, else `(reason withheld)`. */
  readonly reason?: string;
  readonly byDesign?: boolean;
  /** Party keys P2 (12/20): a read pane named exactly one member id for the participant (never the id itself). */
  readonly memberId?: boolean;
  readonly messages?: number;
  readonly speakers?: number;
  /** How the conversation was chosen: a list row (`row`), a `You: ` row (`you`), or a name (`name`). */
  readonly via: Via;
  /** Who wrote the newest message, on a read that passed: `you` or `them`. */
  readonly last?: 'you' | 'them';
}

export type ThreadPaneParser = (read: PageRead, target: ThreadTarget, ref?: RefMaker) => ReturnType<typeof linkedin.parseThreadPane>;

/** A file's target, as far as it is one: strings where the reader wants strings. */
function targetOf(x: unknown): ThreadTarget | null {
  if (typeof x !== 'object' || x === null) return null;
  const t = x as Record<string, unknown>;
  if (typeof t['itemRef'] !== 'string' || typeof t['sender'] !== 'string' || typeof t['preview'] !== 'string') return null;
  if (t['selfProfile'] !== undefined && typeof t['selfProfile'] !== 'string') return null;
  if (t['expect'] !== undefined && t['expect'] !== 'self' && t['expect'] !== 'other') return null;
  return {
    itemRef: t['itemRef'], sender: t['sender'], preview: t['preview'], ...(typeof t['selfProfile'] === 'string' ? { selfProfile: t['selfProfile'] } : {}),
    ...(t['expect'] === 'self' || t['expect'] === 'other' ? { expect: t['expect'] } : {}), bound: t['bound'] === true,
  };
}

/**
 * REPLAY ONLY. `replay-threads` is offline: nothing is stored, posted or sent, and it has no store. An outcome read
 * (`expect: 'self'`) needs the binding a store holds (thread id, profile, the message the ruling answered), so for a
 * saved target that has none, replay takes the thread id and the pane's profile from the page itself and accepts the
 * other person's last message as the anchor (a ref maker that gives every text one hash). So a replay never tests the
 * binding checks (the store's part); it tests everything the reader itself decides. Never used on a live read.
 */
const REPLAY_ANY_ANCHOR_REF: RefMaker = (prefix) => `${prefix}:${'0'.repeat(32)}`;
const REPLAY_NONE_THREAD = 'replay-none';
function replayOutcomeTarget(read: PageRead, target: ThreadTarget): ThreadTarget {
  const seen = linkedin.threadPaneOpened(read);
  return {
    ...target, expect: 'self', bound: true,
    // Placeholders when the page shows none: the parse then refuses the page for what it lacks, as it would live.
    boundThreadId: seen.threadId ?? REPLAY_NONE_THREAD, boundProfile: seen.profile ?? `https://www.linkedin.com/in/${REPLAY_NONE_THREAD}/`,
    anchor: { hash: linkedin.threadAnchorHash(REPLAY_ANY_ANCHOR_REF, '') },
  };
}

/** One kept conversation as the loader gives it: its page read and its target, or a file that is not a corpus page. */
export type LoadedCorpusPage =
  | { readonly index: number; readonly read: PageRead; readonly target: ThreadTarget; readonly via: Via }
  | { readonly index: number; readonly unreadable: true; readonly via: Via };

/**
 * Load a corpus folder (`replay-threads` and `simulate` share it). Reads only. A folder that is not a corpus, or one
 * past its keep-until date, is refused (`error`).
 */
export function loadCorpus(dir: string, now: Date): { pages: LoadedCorpusPage[]; keepUntil: string } | { error: string } {
  let manifest: Partial<CorpusManifest>;
  try { manifest = JSON.parse(readFileSync(join(dir, CORPUS_MANIFEST), 'utf8')) as Partial<CorpusManifest>; } catch { return { error: `not a thread corpus folder (no readable ${CORPUS_MANIFEST})` }; }
  if (manifest.kind !== CORPUS_KIND || typeof manifest.keepUntil !== 'string') return { error: 'not a thread corpus folder (its manifest is not one)' };
  const end = endOfLocalDay(manifest.keepUntil);
  if (!end || now.getTime() >= end.getTime()) return { error: `this corpus is past its keep-until date (${manifest.keepUntil}) and is due for deletion: run \`bantuo-edge captures\` to delete it` };
  const files = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)));
  const pages = files.map((f, i): LoadedCorpusPage => {
    const index = i + 1;
    let page: Partial<CorpusPage>;
    try { page = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Partial<CorpusPage>; } catch { return { index, unreadable: true, via: 'row' }; }
    const via: Via = page.byName === true ? 'name' : page.outcomeUnbound === true ? 'you' : 'row';
    const target = targetOf(page.target);
    const rd = page.read as Partial<CorpusPage['read']> | undefined;
    if (!target || !rd || typeof rd.pageText !== 'string') return { index, unreadable: true, via };
    const read: PageRead = { pageText: rd.pageText, ...(typeof rd.links === 'string' ? { links: rd.links } : {}), ...(typeof rd.navigateResult === 'string' ? { navigateResult: rd.navigateResult } : {}) };
    return { index, read, target, via };
  });
  return { pages, keepUntil: manifest.keepUntil };
}

/**
 * Read one kept conversation with the CURRENT reader, as it was captured (`replay-threads` and `simulate` share it).
 * A `row` page is the plain read; a `you` page is read as the outcome read would be, with the replay-only binding (see
 * `replayOutcomeTarget`); a `name` page (history, no list row) is read in two passes: the pane first (checks 1 to 6),
 * then the full reader with the row a list would show, built from the newest message (whichever side wrote it): as an
 * outcome read when the person wrote last, as the plain read otherwise (`bound: true`: replay has no store).
 */
export function readCorpusPage(read: PageRead, target: ThreadTarget, via: Via, parse: ThreadPaneParser = linkedin.parseThreadPane, selfAliases?: readonly string[]): ReturnType<ThreadPaneParser> {
  const base = selfAliases?.length ? { ...target, selfAliases } : target;
  if (via === 'you') return parse(read, replayOutcomeTarget(read, base), REPLAY_ANY_ANCHOR_REF);
  if (via === 'name') {
    const h = linkedin.parseThreadHistory(read, base);
    if (!h.ok) return h;
    const newest = h.thread.messages[h.thread.messages.length - 1]!;
    return newest.speaker === 'self'
      ? parse(read, replayOutcomeTarget(read, { ...base, preview: `You: ${newest.text}` }), REPLAY_ANY_ANCHOR_REF)
      : parse(read, { ...base, preview: newest.text, bound: true });
  }
  return parse(read, base);
}

/**
 * Replay the CURRENT reader over a corpus folder. Reads only. A folder that is not a corpus, or
 * one past its keep-until date, is refused (`error`). `parse` is for tests (the pack's reader by default).
 */
export function replayCorpus(dir: string, now: Date, parse: ThreadPaneParser = linkedin.parseThreadPane, selfAliases?: readonly string[]): { rows: ReplayRow[]; keepUntil: string } | { error: string } {
  const loaded = loadCorpus(dir, now);
  if ('error' in loaded) return loaded;
  const rows: ReplayRow[] = loaded.pages.map((pg): ReplayRow => {
    const { index, via } = pg;
    if ('unreadable' in pg) return { index, ok: false, code: 'corpus_file_unreadable', via };
    const refused = (r: { code: string; reason: string }): ReplayRow => {
      const shown = linkedin.shownThreadReason(r.reason);
      const byDesign = REPLAY_BY_DESIGN_CODES.has(r.code) || (shown !== null && REPLAY_BY_DESIGN_REASONS.has(shown));
      return { index, ok: false, code: r.code, reason: shown ?? THREAD_REASON_WITHHELD, byDesign, via };
    };
    let r: ReturnType<ThreadPaneParser>;
    try {
      r = readCorpusPage(pg.read, pg.target, via, parse, selfAliases);
    } catch { return { index, ok: false, code: 'parser_threw', via }; }
    if (r.ok) {
      const ms = r.thread.messages;
      return { index, ok: true, messages: ms.length, speakers: new Set(ms.map((m) => m.speaker)).size, via, last: ms[ms.length - 1]?.speaker === 'self' ? 'you' : 'them', memberId: r.thread.participantMemberId !== undefined };
    }
    return refused(r);
  });
  return { rows, keepUntil: loaded.keepUntil };
}

/** 0 when every conversation read or was refused by design; 1 otherwise (an empty corpus included). */
export function replayExit(rows: readonly ReplayRow[]): number {
  return rows.length > 0 && rows.every((r) => r.ok || r.byDesign === true) ? 0 : 1;
}

/** The replay's table and totals. Index, verdict, code, allowlisted reason and counts: never content. */
export function replayTable(rows: readonly ReplayRow[], keepUntil: string): string {
  const pad = (s: string, n: number) => s.padEnd(n);
  const lines = [
    `replay-threads: ${rows.length} conversation(s), corpus kept until ${keepUntil}`,
    `  ${pad('#', 4)}${pad('via', 5)}${pad('result', 9)}${pad('code', 24)}${pad('msgs', 6)}${pad('spkrs', 7)}${pad('last', 6)}reason`,
    ...rows.map((r) => `  ${pad(String(r.index), 4)}${pad(r.via, 5)}${pad(r.ok ? 'ok' : r.byDesign ? 'refused*' : 'refused', 9)}${pad(r.code ?? '-', 24)}${pad(r.messages === undefined ? '-' : String(r.messages), 6)}${pad(r.speakers === undefined ? '-' : String(r.speakers), 7)}${pad(r.last ?? '-', 6)}${r.reason ?? '-'}`),
  ];
  const totals = new Map<string, number>();
  for (const r of rows) { const k = r.ok ? 'ok' : r.code!; totals.set(k, (totals.get(k) ?? 0) + 1); }
  const byDesignCodes = new Set(rows.filter((r) => r.byDesign).map((r) => r.code!));
  // Party keys P2 (12/20): how many read panes gave the participant's member id (from the title link), counts only.
  const read = rows.filter((r) => r.ok);
  lines.push(`member id: ${read.filter((r) => r.memberId === true).length} of ${read.length} read conversation(s) name exactly one (from the pane's title link)`);
  lines.push(`totals: ${[...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([k, n]) => `${k} ${n}${byDesignCodes.has(k) ? ' (by design)' : ''}`).join(', ') || 'none'}`);
  lines.push('  via: row = a list row they wrote last; you = a "You:" row, read as an outcome read; name = opened by name (--names). A "you" or "name" row is read with the binding taken from the page (replay has no store): the binding checks are not replayed');
  lines.push('  * refused by design: a first bind whose row preview is too short (N4). A thread_group refusal is NOT by design until checked: set self.memberIds if your own messages are the "other" speaker');
  lines.push(replayExit(rows) === 0 ? 'exit 0: every conversation was read or refused by design' : `exit 1: ${rows.length === 0 ? 'the corpus holds no conversation' : `${rows.filter((r) => !r.ok && !r.byDesign).length} conversation(s) refused for a reason that is not by design`}`);
  return `${lines.join('\n')}\n`;
}
