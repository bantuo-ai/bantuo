import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { guidanceProblem } from './campaign-text.ts';

/**
 * The edge's configuration: a local JSON file, its path in `BANTUO_EDGE_CONFIG`. Everything
 * specific to one machine lives here (the pacing ledger, the checkpoint stop file, the pinned
 * browser), so the published code holds no path of anyone's machine.
 *
 * Commands are argv arrays, run without a shell.
 */

const argv = z.array(z.string().min(1)).min(1);
const model = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const path = z.string().min(1);
/** A link the person gives in `draft.campaign`: https, no white space, of a sane length. */
const campaignLink = z.string().max(300).regex(/^https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/, 'an https link with no white space');
/** One stage's guidance in `draft.campaign.stages`: plain text, no fence line (`campaign-text.ts`). */
const guidance = z.string().superRefine((t, ctx) => { const why = guidanceProblem(t); if (why) ctx.addIssue({ code: 'custom', message: `campaign guidance ${why}` }); });

/** A LinkedIn public id as the config takes it: letters (of any script), digits, `-` and `_`; 3 to 100 characters. */
export const PROFILE_SLUG = /^[\p{L}\p{N}_-]{3,100}$/u;

/** What the config check says when threads are to be read and the person's own profile is not named (N5). */
export const SELF_REQUIRED = 'reads.maxThreads is above 0, so self.profileSlug must be set: the public id of your own LinkedIn profile (the <id> of linkedin.com/in/<id>/). Without it a thread\'s messages cannot be told apart as yours or someone else\'s. Set it, or set reads.maxThreads to 0.';

/**
 * What a sweep reports when drafting is on and threads are not read (T4 P3b). Not a refusal:
 * a comment draft works from the comment itself and needs no thread.
 */
export const DRAFT_DM_NEEDS_THREADS = 'draft.enabled is on and reads.maxThreads is 0: a reply to a message (kind dm) is drafted from its conversation, so no dm item gets a draft (and none is delayed) until reads.maxThreads is above 0. Replies to comments are drafted from the comment itself and need no thread.';

/** Notes on a config that is valid but may not do what was meant. Printed with every sweep's summary. */
export function configNotes(c: Pick<EdgeConfig, 'draft' | 'reads'>): string[] {
  return c.draft.enabled && c.reads.maxThreads === 0 ? [DRAFT_DM_NEEDS_THREADS] : [];
}

/**
 * What a sweep reports when the outcome step is on and no outcome thread read can be made
 * (T4 P5). Not a refusal: a reply seen in the messaging list is still recorded (basis `list`),
 * and invites are watched; only the read that CONFIRMS a reply (and reads the sent text for
 * the draft class) is off.
 */
export const OUTCOME_READS_NEED_THREADS = 'outcomes.enabled is on and reads.maxThreads is 0: an outcome thread read (the read that confirms a reply, basis thread, and gives a draft its class) needs reads.maxThreads above 0 and self.profileSlug (the public id of your own LinkedIn profile). Until then a reply is recorded from the messaging list only (basis list), which never confirms it.';
/** What a sweep reports when the connections page may be read and nothing would use it. */
export const CONNECTIONS_NEEDS_OUTCOMES = 'reads.connections is on and outcomes.enabled is off: the connections page is read only by the outcome step, so it is never loaded.';
/** What a sweep reports when invites are watched and the page that decides their outcome is off. */
export const INVITES_NEED_CONNECTIONS = 'outcomes.enabled is on and reads.connections is off: an invite that left the invitation manager gets no outcome (accepted or gone) until reads.connections is on. The connections page is never loaded.';

/** Notes on the outcome switches (T4 P5). Printed with every sweep's summary. */
export function outcomeNotes(c: Pick<EdgeConfig, 'outcomes' | 'reads' | 'self'>): string[] {
  const out: string[] = [];
  if (c.outcomes.enabled && (c.reads.maxThreads === 0 || c.self.profileSlug === undefined)) out.push(OUTCOME_READS_NEED_THREADS);
  if (c.outcomes.enabled && c.reads.connections !== true) out.push(INVITES_NEED_CONNECTIONS);
  if (!c.outcomes.enabled && c.reads.connections === true) out.push(CONNECTIONS_NEEDS_OUTCOMES);
  return out;
}

/** Hosts a plane may be reached on over plain http: this machine only. */
export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', '[::1]', 'localhost'];

/**
 * The plane URL must be https, unless its host is this machine (security review F8c, 12/2):
 * the seat token goes in every request's header, so plain http to anywhere else would send
 * it, and every digest, in the clear.
 */
export function planeUrlAllowed(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && LOOPBACK_HOSTS.includes(u.hostname.toLowerCase());
}

/**
 * The banned vocabulary a draft may not hold (B4, cutover 2027-01-04), as the config takes it
 * when `draft.rules.bannedWords` is not set. Seeded on 2026-12-10 from the banned list of the
 * voice profile the founder's earlier drafting tools used, and their house list (transform,
 * paradigm, unlock value, game-changer).
 * Each entry is a plain word or phrase, never a pattern: matched whole, case aside, with a
 * hyphen and a space taken as the same and every kind of apostrophe as `'`.
 */
export const DEFAULT_BANNED_WORDS: readonly string[] = [
  '10x', 'revolutionary', 'transformative', 'AI-powered', 'next-generation', 'best-in-class', 'synergies', 'synergy',
  'robust', 'innovative', "I trust you're doing well", 'circling back', 'touching base',
  'transform', 'paradigm', 'unlock value', 'game-changer',
];

/** A banned word or phrase as the config takes it: one line of plain text (no control or invisible character), at most 80 characters. */
const bannedWord = z.string().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u, { message: 'a banned word is one line of plain text' })
  .refine((w) => w.trim() !== '', { message: 'a banned word is not only white space' });

/** The drafting rules' defaults (B4): every check on, the seeded banned vocabulary. */
const draftRulesDefault = () => ({ offers: true, commitments: true, dates: true, bannedWords: [...DEFAULT_BANNED_WORDS] });

export const EdgeConfig = z.strictObject({
  /** The plane's base URL: https, or http on a loopback host (e.g. http://127.0.0.1:8787 for a local plane). */
  planeUrl: z.url().refine(planeUrlAllowed, { message: 'planeUrl must be https, or http on 127.0.0.1, [::1] or localhost' }),
  /** Where the local store, plan cache, run records and settled logs live. */
  dataDir: path.default(join(homedir(), '.bantuo', 'edge')),
  /** The `claude` binary every agent step runs. */
  claudeBin: path.default('claude'),
  /**
   * Extra environment for every agent step, set explicitly. Agent steps otherwise get only
   * PATH, HOME, USER, LOGNAME, LANG, LC_ALL, LC_CTYPE, TMPDIR and TZ from the edge's own
   * environment (security review F8e): an `ANTHROPIC_BASE_URL`, a proxy or a parent
   * session's variables reach a step only when named here or in `passEnv`.
   */
  claudeEnv: z.record(z.string(), z.string()).default({}),
  /** Names of further variables to pass through from the edge's environment (e.g. `ANTHROPIC_API_KEY` for key sign-in). */
  passEnv: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).default([]),
  /**
   * Plugins allowed in agent steps by name, whatever their source (default none). The startup
   * check refuses any plugin that is not built in (source `<name>@builtin`): an organization-
   * managed or installed plugin can carry hooks that no per-process flag turns off. Name one
   * here only after reviewing it; every sweep reports each one it allowed.
   */
  allowPlugins: z.array(z.string().min(1).max(200)).default([]),
  /** Sign-in check without a model call (step 0). Exit 0 means signed in. */
  authStatusCommand: argv.default(['claude', 'auth', 'status']),
  /** The macOS keychain service holding the seat token and the store key. */
  keychainService: z.string().min(1).default('bantuo-edge'),
  models: z.strictObject({
    reader: model.default('claude-haiku-5-5'),
    extractor: model.default('claude-haiku-5-5'),
    ruler: model.default('claude-sonnet-5-5'),
    /** The thread summary step (T4 P2.5): no tools, like the extractor. */
    summarizer: model.default('claude-haiku-5-5'),
    /** The drafter (T4 P3b): no tools, like the extractor. It writes text the person may send, so the default is the ruler's model. */
    drafter: model.default('claude-sonnet-5-5'),
  }).default({ reader: 'claude-haiku-5-5', extractor: 'claude-haiku-5-5', ruler: 'claude-sonnet-5-5', summarizer: 'claude-haiku-5-5', drafter: 'claude-sonnet-5-5' }),
  pacing: z.strictObject({
    /** Run before every page load. It must print READY and exit 0; "NOT READY" or exit 2 means wait and run it again. */
    command: argv,
    /**
     * Run before every thread page opened from a list row's own link (the T2 thread follow; no
     * row of the live list has such a link). A conversation opened by address through the
     * messaging search (T4 P2) is a full page load and is paced with `command`, not this.
     */
    threadCommand: argv,
    /** How many times to run a pacing command for one page before giving up on LinkedIn for the sweep. */
    maxTries: z.int().min(1).max(20).default(6),
  }),
  /** While this file exists the sweep refuses to start and reads nothing. */
  checkpointStopFile: path,
  /** Run on a login wall or checkpoint, with `--page <path>` appended; then LinkedIn stops for the run. */
  checkpointReportCommand: argv,
  /**
   * The pinned browser (roadmap D3), as `list_connected_browsers` reports its deviceId. A
   * reader may select only this device; a sweep whose pack reads through a browser refuses to
   * start without it.
   */
  chromeDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
  budget: z.strictObject({
    /** Every agent process counts, the readers too. The sweep stops at the cap and says so. */
    maxModelCalls: z.int().min(0).max(1000),
  }),
  reads: z.strictObject({
    /** List pages per sweep (invitations, notifications, messaging). */
    maxPages: z.int().min(0).max(10).default(3),
    /**
     * Conversations opened per sweep. Opening one marks it read on LinkedIn, so the default is
     * 0 (decided 2026-12-02): DMs come from the messaging list's rows. Above 0 (T4 P2; the
     * founder's starting value is 4), the sweep opens the conversation of a row that is new or
     * changed and where the other person spoke last, most recent first, each a full page load
     * at the list pace; the rest wait for the next sweep.
     */
    maxThreads: z.int().min(0).max(20).default(0),
    /**
     * The connections page (T4 P5, spec 1.2). Off unless `true` (absent is off): the page is
     * never loaded. On, and only with `outcomes.enabled`, the sweep loads it ONCE, at the list
     * pace, and only on a sweep where a watched invite left the invitation manager on a complete
     * read and has no outcome yet. Most sweeps do not load it.
     */
    connections: z.boolean().optional(),
    /**
     * The capture-only reads (C4-1, C5-1; founder 12/12). Off unless `true` (absent is off), and
     * even on it does NOTHING unless the sweep runs with `--capture` (attended, by hand; never
     * scheduled). It does not turn capture on. With both, at the end of the sweep, after
     * everything was posted, the edge loads at most 2 inviters' profiles (from their invitation
     * card's own profile link) and then at most 2 posts at a comment's own address (from its
     * notification card's own link), only in the page loads left under 10 for the sweep, each
     * at the list pace. Those pages are kept in the capture folder and nothing else: no item, no
     * post to the plane, no model step after the reader that loaded them.
     */
    captureNewPages: z.boolean().optional(),
  }).default({ maxPages: 3, maxThreads: 0 }),
  /**
   * The person the edge works for, as LinkedIn names them (review of #11362, M2).
   * `profileSlug` is the public id of their own profile: the `<id>` in
   * `https://www.linkedin.com/in/<id>/`. With it, a thread's message is the person's (`self`)
   * only when its speaker link is that profile; any other speaker refuses the read. It is
   * REQUIRED when threads are read (`reads.maxThreads` above 0; second review of #11362, N5):
   * without it nobody could be told to be the person, and one stranger in a conversation
   * would have been taken for them. Not used with `reads.maxThreads` 0.
   */
  self: z.strictObject({
    profileSlug: z.string().regex(PROFILE_SLUG, { message: 'self.profileSlug must be a LinkedIn public id: the <id> of linkedin.com/in/<id>/ (letters, digits, - and _; 3 to 100 characters), not an address' }).optional(),
    /** 12/13: the person's member id(s) (`ACo…`): LinkedIn links their own messages in a conversation by it. */
    memberIds: z.array(z.string().regex(/^ACo[A-Za-z0-9_-]{10,100}$/, { message: 'self.memberIds holds LinkedIn member ids (ACo…)' })).max(3).optional(),
  }).default({}),
  /**
   * Draft replies (T4 P3b). Off by default. On, the sweep drafts a reply for a message (kind
   * `dm`) or a comment whose ruling says a reply is due, in its own `claude -p` with no tools,
   * and posts the draft (at most 2,000 characters), a context note (at most 600) and the
   * draft's source marks with the ruling. A `dm` draft is made from the stored conversation,
   * so it needs `reads.maxThreads` above 0 (`DRAFT_DM_NEEDS_THREADS`); a comment draft does not.
   */
  draft: z.strictObject({
    enabled: z.boolean().default(false),
    /**
     * A local JSON file `{ "profiles": ["<linkedin public id>", ...], "names": ["Display Name", ...] }`
     * of people NOT to draft for (another workflow drafts for them). An item from one is ruled
     * as usual and gets no draft. Set and missing, unreadable or not of that shape: no draft at
     * all that sweep (fail closed), reported. Its contents are never posted or logged.
     */
    skipFile: path.optional(),
    /** The most drafter runs in one sweep; items beyond it go without a draft. */
    maxPerSweep: z.int().min(0).max(100).default(6),
    /** The most characters of recent messages (or of a comment's body) the drafter is given. */
    recentChars: z.int().min(500).max(24_000).default(6_000),
    /**
     * B4 (cutover): a local plain-text file of drafting notes that the person writes and owns,
     * outside the repo (e.g. `~/.bantuo/drafting-notes.txt`; the edge README has a starter
     * template). The drafter is given it as standing instructions, above and apart from the
     * conversation, which stays data. Never posted, never logged, never in a run record: it
     * reaches the ledger only through the drafts the drafter writes. Set and missing,
     * unreadable, not a regular file, over `DRAFT_NOTES_MAX_BYTES`, not UTF-8, empty, or holding
     * a control or invisible character or a line the prompt uses as a fence: no draft at all
     * that sweep (fail closed), reported. Not set: the drafter runs on its own instructions.
     */
    notesFile: path.optional(),
    /**
     * B4 (cutover): the drafting rules, checked IN CODE on every draft after the drafter ran
     * (`draft-rules.ts`). A draft with a commitment, a date or a banned word is DROPPED (no draft;
     * the ruling and the note still go), and the sweep counts why. An offer is not a drop (founder
     * 2026-12-13, option a): the draft is posted with each offer marked as a claim with no source,
     * and the sweep counts which pattern fired, by label. Each check is on by default.
     *   - `offers`: an offer, a perk, a price or an amount, a discount, a free trial or pilot;
     *   - `commitments`: "I'll send", "let's meet", "I can set you up"...;
     *   - `dates`: a date or a time ("Tuesday", "next week", "3/14", "2 PM");
     * each allowed only when the same words stand in one of the person's OWN earlier messages
     * of that conversation (the sentence rests on that message, and holds no date, time or
     * amount the message does not); a date or a time also when it only repeats one of the
     * other person's latest message (founder 2026-12-10);
     *   - `bannedWords`: words and phrases a draft may never hold, sourced or not. `[]` turns
     *     this check off.
     */
    /**
     * Re-draft from a note (cutover gap C6). Off by default: nothing is read or posted. On, AND only when the ledger's sweep
     * plan says `capabilities.redraft`, each sweep reads the person's open re-draft requests (`GET /v1/redrafts`: the card,
     * the note they wrote on it, and the draft it was written on), drafts each again under every guard a first draft has
     * (the do-not-engage list, the skip file, the drafting notes and rules, the instruction screen, the fact check, the copy
     * check), and posts the answer (`POST /v1/redrafts`; journaled first and asked of the copy guard, like every witnessed
     * request). The note is the person's own words: it is given to the drafter above the input fence, like the drafting
     * notes, and never written to the settled log or the run record. Drafter runs share `maxPerSweep` with first drafts.
     * Publish verifier 0.21.0 or later first.
     */
    redraft: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
    /**
     * Campaign context (founder 2026-12-19; `campaign.ts`). Not set: none. Set: for a message (`dm`), code works out from the
     * person's OWN messages where the conversation stands in their outreach campaign (`introduced`: a `markers` word in
     * their messages and no invite yet; `invited`: their message carried a link starting with one of `inviteLinks`;
     * `optedIn`: invited, and the other person then said one of `optInPhrases`), and the drafter is given that stage's
     * guidance from `stages`, above the input fence. A stage with no guidance, or a conversation it cannot place, gets
     * none. The stage stays on this machine. `ownLinks` (exact) and the invite link the person last sent in that
     * conversation count as the person's own words in the fact check, so a draft giving one is not flagged. Everything
     * here is the person's own text: it lives in their config file, never in the code.
     */
    campaign: z.strictObject({
      markers: z.array(z.string().trim().min(2).max(60)).max(20).default([]),
      inviteLinks: z.array(campaignLink).max(10).default([]),
      ownLinks: z.array(campaignLink).max(10).default([]),
      optInPhrases: z.array(z.string().trim().min(3).max(80)).max(40).default([]),
      stages: z.strictObject({ introduced: guidance.optional(), invited: guidance.optional(), optedIn: guidance.optional() }),
    }).optional(),
    rules: z.strictObject({
      offers: z.boolean().default(true),
      commitments: z.boolean().default(true),
      dates: z.boolean().default(true),
      bannedWords: z.array(bannedWord).max(500).default(() => [...DEFAULT_BANNED_WORDS]),
    }).default(draftRulesDefault),
  }).default(() => ({ enabled: false, maxPerSweep: 6, recentChars: 6_000, redraft: { enabled: false }, rules: draftRulesDefault() })),
  /**
   * Observed outcomes (T4 P5). Off by default: no outcome step, no post, no extra page read,
   * nothing written to the outcome tables. On, the sweep watches each ruling the plane
   * acknowledged in an EARLIER sweep and posts what the pages then show (`POST /v1/outcomes`):
   * the outcome's name, where it was read, a whole-second time and, for a reply to a ruling
   * that had a draft, the draft's class and distance. Never text. Code only: no model step.
   */
  outcomes: z.strictObject({
    enabled: z.boolean().default(false),
    /**
     * The most outcome thread reads in one sweep WHILE a reply-owed thread is due (F2). They
     * share `reads.maxThreads` with reply-owed reads, which go first; with none due, outcome
     * reads may use the whole cap. They need `reads.maxThreads` above 0 and `self.profileSlug`.
     */
    maxThreadReads: z.int().min(0).max(20).default(2),
  }).default({ enabled: false, maxThreadReads: 2 }),
  /**
   * The baseline replay: the noise floor (T4 P5, piece I; `baseline.ts`). Off by default: no
   * replay, no post, no state file, no model call. On, at most once in 7 days and after
   * everything else in a sweep, the edge extracts and rules already-resolved turns of `dm`
   * conversations it ALREADY HOLDS, twice (run A, run B: each its own extractor process and
   * its own ruler process), and posts counts only (`POST /v1/replays`). It reads no page.
   * Each turn's message is given to the extractor (as an item body) and its extracted fields
   * to the ruler, exactly as a live item's are; nothing else of a conversation reaches a model.
   */
  baseline: z.strictObject({
    enabled: z.boolean().default(false),
    /**
     * The most turns one run reports (one per conversation, newest first). A noise floor
     * needs 20 turns that BOTH runs extracted and ruled, and a turn either run fails on or
     * flags is dropped and replaced from the turns left, so the default leaves room above 20
     * (review of 12/3, L1). Each turn costs 4 model calls (two extractors, two rulers).
     */
    maxItems: z.int().min(20).max(40).default(26),
    /**
     * The wall-clock cap of one whole replay, in minutes (review of 12/3, M4). Past it the
     * run stops cleanly before its next model call, posts nothing, and counts as an attempt.
     */
    maxMinutes: z.int().min(1).max(60).default(10),
  }).default({ enabled: false, maxItems: 26, maxMinutes: 10 }),
  /**
   * The edge as witness (F7). Off by default: no journal, no hello, no nonce, and every
   * request, file, run record and line of output is what it was. On, AND only when the
   * ledger's sweep plan says it issues receipts (`capabilities.witness`), the edge keeps a
   * journal of what it sent and of every receipt the ledger gave it (`witness.db` in the data
   * folder; ids, hashes, decisions and times, never text; as private as the store), says hello before it reads anything, and
   * makes each new item's nonce itself. `bantuo-edge receipts export` writes the journal as
   * the file the verifier takes.
   */
  witness: z.strictObject({
    enabled: z.boolean().default(false),
    /**
     * The keyed content hash: an edge does not START witnessing (its first journal) while its store has items on an
     * unkeyed hash that still owe the ledger a post: what they post would put that hash in the journal of receipts.
     * The sweep is refused with the count and the cure (sweep with witnessing off until `content-hash status` says 0
     * owed). `true` here is your word that you accept it and want witnessing to start anyway. It changes nothing once
     * a journal exists.
     */
    startWithUnkeyedOwed: z.boolean().default(false),
    /**
     * The copy guard (F7, CG-b; design `2026-12-10-t4-f7-copy-guard-design.md`). Off by default: nothing is asked and
     * nothing changes. On, AND only when the ledger's sweep plan says `capabilities.copyGuard`, the edge asks the ledger
     * (`GET /v1/receipts/newest`) at the start of every run and before every NEW witnessed request (journaled first)
     * whether another copy of this data folder, on the same sign-in, has sent since this one last did. If so, it sends
     * nothing new and says what to do. Needs witness.enabled. Publish/run verifier 0.17.0 or later first: it is the
     * verifier that reads the rows this guard closes as never sent.
     */
    copyGuard: z.boolean().default(false),
  }).default({ enabled: false, startWithUnkeyedOwed: false, copyGuard: false }),
  /**
   * The queue skip line (cutover piece B1, 12/10). Off by default: nothing is posted, and every request, file and line of
   * output is what it was. On, AND only when the ledger's sweep plan says `capabilities.skipLine`, the edge posts at the end
   * of EVERY sweep (zero skips included) what the sweep could not make an item of: the sections it read and, per section
   * and code, how many page elements it skipped (`POST /v1/skips`; closed words and counts, never text, names, ids or page
   * addresses). The queue page shows the newest. With witnessing on, it is journaled first and the copy guard asks before
   * it, like every witnessed request. Publish verifier 0.18.0 or later first: older verifiers refuse a log that holds it
   * ("result: FAILED", exit 1, no check run) and a receipts file that holds it (exit 2).
   */
  skipLine: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
  /**
   * X (12/14, plan `2026-12-14-x-pack-plan.md`): the person's X account, read by `sweep --channel x` with the app-only
   * Bearer token in the keychain (`x-key set`). `monthlyCapUsd`: X reads stop for the month once the edge's own ledger
   * would cross it (founder 12/14: $10). Absent: `sweep --channel x` reads nothing. `maxModelCalls` (12/14, optional):
   * the model budget of an X sweep, used instead of `budget.maxModelCalls` (X reads far more items per sweep than LinkedIn).
   */
  x: z.strictObject({
    userId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
    monthlyCapUsd: z.number().positive().max(100).default(10),
    maxModelCalls: z.int().min(1).max(1000).optional(),
    /** 12/14: the drafter runs of an X sweep, used instead of `draft.maxPerSweep` (X rules far more replies a sweep). */
    maxDraftsPerSweep: z.int().min(0).max(100).optional(),
  }).optional(),
  /**
   * Email (T5, built 12/20, founder: OFF until he turns it on). `sweep --channel email` reads the person's Gmail inbox through
   * the claude.ai Gmail connector's three read tools only (`email-read.ts`). Absent, or `enabled` false: the email sweep reads
   * nothing. `selfAddresses`: the person's own addresses (a thread whose newest message is theirs is owed nothing).
   * `lookbackDays`: the search's window (`newer_than`). `maxThreads`: the most threads read a sweep (each is read whole by
   * the reader model).
   */
  email: z.strictObject({
    enabled: z.boolean().default(false),
    selfAddresses: z.array(z.string().max(320).regex(/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/).transform((s) => s.toLowerCase())).max(20).default([]),
    lookbackDays: z.int().min(1).max(14).default(3),
    maxThreads: z.int().min(1).max(25).default(10),
    maxModelCalls: z.int().min(1).max(1000).optional(),
  }).refine((e) => !e.enabled || e.selfAddresses.length > 0, { message: 'email.selfAddresses: at least one of your own addresses is needed to read email', path: ['selfAddresses'] }).optional(),
  /** Names or handles never to engage with: an item from one carries the `do-not-engage` trigger hit. */
  doNotEngage: z.array(z.string().min(1)).default([]),
  /** Local item history, in days; 90 at most (design, "Data lifecycle"). */
  retentionDays: z.int().min(1).max(90).default(90),
  stepTimeoutMs: z.int().min(1000).max(1_800_000).default(300_000),
  post: z.strictObject({
    tries: z.int().min(1).max(10).default(3),
    backoffMs: z.int().min(0).max(60_000).default(2_000),
  }).default({ tries: 3, backoffMs: 2_000 }),
}).superRefine((c, ctx) => {
  // N5: reading threads needs to know which profile is the person's own.
  if (c.reads.maxThreads > 0 && c.self.profileSlug === undefined) {
    ctx.addIssue({ code: 'custom', path: ['self', 'profileSlug'], message: SELF_REQUIRED });
  }
});
export type EdgeConfig = z.infer<typeof EdgeConfig>;
export type EdgeConfigInput = z.input<typeof EdgeConfig>;

const expand = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export function parseConfig(raw: unknown): EdgeConfig {
  const c = EdgeConfig.parse(raw);
  return {
    ...c,
    dataDir: expand(c.dataDir),
    checkpointStopFile: expand(c.checkpointStopFile),
    claudeBin: expand(c.claudeBin),
    draft: {
      ...c.draft,
      ...(c.draft.skipFile !== undefined ? { skipFile: expand(c.draft.skipFile) } : {}),
      ...(c.draft.notesFile !== undefined ? { notesFile: expand(c.draft.notesFile) } : {}),
    },
  };
}

export function loadConfig(file = process.env['BANTUO_EDGE_CONFIG']): EdgeConfig {
  if (!file) throw new Error('set BANTUO_EDGE_CONFIG to the edge config file');
  return parseConfig(JSON.parse(readFileSync(expand(file), 'utf8')));
}
