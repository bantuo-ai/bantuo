import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkedin, linkedinPack, type ChannelPack, type ThreadMessage } from '@bantuo/packs';
import type { DraftClass, DraftMark, PackManifest } from '@bantuo/core';
import { turnRulerInput } from './baseline.ts';
import { writePrivate } from './captures.ts';
import { onDoNotEngage } from './checks.ts';
import type { EdgeConfig } from './config.ts';
import { loadCorpus, readCorpusPage, type ThreadPaneParser } from './corpus.ts';
import { draftFromAnswer, drafterPrompt, parseDrafterAnswer, rulingWantsDraft, screenDraftInput, threadDraftInput, type DraftDropped, type DrafterInput } from './draft.ts';
import { campaignStage, linkKey, linkStartsWith, withCampaign, type CampaignConfig, type CampaignStage } from './campaign.ts';
import { claimTokens } from './draft.ts';
import { loadDraftNotes, NOTES_REFUSAL_WORDS, standingBlock, unsourcedRuleHits } from './draft-rules.ts';
import { extractorPrompt, parseExtract } from './extract.ts';
import { replyClassOf } from './outcome.ts';
import { parseRulingResult, rulerPrompt, validateRuling } from './rule.ts';
import { screenPlain } from './screen.ts';
import { CONDUCT_FAILURES, runStep, type StepName, type StepResult, type StepSpec, type RunnerOptions } from './step-runner.ts';
import { drafterStep, extractorStep, rulerStep, writeMcpConfigs, type StepPlan } from './steps.ts';
import { applyRules } from './sweep.ts';
import { contentHashOf, type StoredThreadMessage } from './store.ts';

/**
 * `bantuo-edge simulate <corpus-dir>` (founder, 2026-12-13). Development must not wait for live LinkedIn arrivals: the
 * person answers his own messages, so a live sweep almost never meets a conversation that still needs a reply. So the
 * edge's offline pipeline is run over his MESSAGE HISTORY instead: a thread corpus `capture-threads` kept.
 *
 * For each kept conversation, read with the CURRENT reader (`self.memberIds` as aliases; `bound: true`, as nothing is
 * stored), every CUT POINT k is a message of the other person whose next message, if any, is the person's own. At k the
 * conversation is cut, and the sweep's own steps run on it as they would have then: the extractor on message k, the ruler
 * on the extractor's fields (the baseline replay's input: `turnRulerInput`, the rules server frozen at empty), and, when
 * the ruling wants a reply, the drafter on the conversation up to k (`threadDraftInput`, with the drafting notes and rules
 * the config names), its answer made safe and checked as a sweep does (`draftFromAnswer`, `unsourcedRuleHits`,
 * `applyRules`). Each is its own `claude -p` process with the sweep's locked-down command line.
 *
 * Then the person's ACTUAL next messages (k+1 and the run of his own that follows) are set beside the draft, with the
 * outcome read's class (`replyClassOf`: as-written, edited, rewritten).
 *
 * What it never does: post to the plane, open or write the store, read LinkedIn. Its one write is the report, a private
 * local file (0600) written INSIDE the corpus folder, so it is deleted with the corpus at its keep-until date and sits
 * under the corpus root's backup exclusion. Standard output holds counts only.
 *
 * Not done here, unlike a sweep: the summarizer (a conversation too long for `draft.recentChars` is given to the drafter
 * as its newest messages, with `earlierMessagesNotShown`), the skip list, and the 24-hour quote budget per item.
 */

/** The report's file name in the corpus folder: `simulate-<timestamp>.html`. */
export const SIMULATE_REPORT_PREFIX = 'simulate-';
export const SIMULATE_LIMIT_DEFAULT = 20;
export const SIMULATE_LIMIT_MAX = 200;
export type SimulateTurns = 'all' | 'last';

export type SimulateSkip = 'screened' | 'flagged' | 'extractFailed' | 'rulerFailed' | 'doNotEngage' | 'agentsStopped';
export type SimulateDraftDrop = DraftDropped | 'notReply' | 'inputScreened' | 'failed' | 'rules' | 'notes';

export interface SimulateRow {
  readonly conversation: number;
  /** The cut point's message, by its place in the conversation (0-based). */
  readonly k: number;
  readonly messages: readonly ThreadMessage[];
  /** What the drafter was or would be given: the newest messages up to k (the extractor got message k alone). */
  readonly shown?: DrafterInput;
  readonly skipped?: SimulateSkip;
  readonly ruling?: { decisionType: string; answer: string; wouldBe: string; reason: string; confidence: number; edgeChecks: readonly string[]; invalid?: string };
  readonly draft?: { text: string; marks: readonly DraftMark[]; note?: { stands: string; wants: string } };
  readonly dropped?: SimulateDraftDrop;
  /** The person's actual next messages (k+1 on, his own run), or none for the open turn. */
  readonly actual: readonly ThreadMessage[];
  readonly diff?: { draftClass: DraftClass; distancePct: number };
  /** Campaign context (12/19): the stage the drafter was given, when it was given one. Local report only. */
  readonly stage?: CampaignStage;
}

/**
 * Campaign context in a simulate run (founder 12/19): counts only. `stages` counts the cut points run, by the stage code
 * placed them at (`none`: no context). The rest counts the drafts made, by stage: how many carry an invite link or one of
 * the person's own links, how many of the person's actual replies did, and in how many both did (`sameInvite`: the same
 * invite link in both).
 */
export interface SimulateCampaign {
  stages: Record<string, number>;
  drafts: Record<string, { drafts: number; draftInvite: number; actualInvite: number; bothInvite: number; sameInvite: number; draftOwn: number; actualOwn: number; bothOwn: number; diff: Partial<Record<DraftClass, number>> }>;
}

export interface SimulateReport {
  status: 'ok' | 'refused';
  stops: string[];
  conversations: number;
  /** Conversations the reader refused, by code. */
  unread: Record<string, number>;
  cutPoints: number;
  /** Cut points left out by `--limit`. */
  overLimit: number;
  ran: number;
  skipped: Partial<Record<SimulateSkip, number>>;
  rulings: Record<string, number>;
  drafts: number;
  dropped: Partial<Record<SimulateDraftDrop, number>>;
  diff: Partial<Record<DraftClass, number>>;
  modelCalls: number;
  errors: Record<string, number>;
  /** Present only when the config has `draft.campaign`. */
  campaign?: SimulateCampaign;
  out?: string;
  rows: SimulateRow[];
}

/** The cut points of one conversation, oldest first: the other person's message whose next message, if any, is the person's own. */
export function cutPoints(messages: ReadonlyArray<Pick<ThreadMessage, 'speaker'>>, turns: SimulateTurns = 'all'): number[] {
  const out: number[] = [];
  for (let k = 0; k < messages.length; k++) {
    if (messages[k]!.speaker !== 'other') continue;
    const next = messages[k + 1];
    if (next === undefined || next.speaker === 'self') out.push(k);
  }
  return turns === 'last' ? out.slice(-1) : out;
}

/** The order cut points are run in under the limit: each conversation's newest first, taken round-robin across conversations. */
export function scheduleCuts(perConversation: ReadonlyArray<readonly number[]>): Array<{ c: number; k: number }> {
  const queues = perConversation.map((ks) => [...ks].reverse());
  const out: Array<{ c: number; k: number }> = [];
  for (let round = 0; queues.some((q) => round < q.length); round++) {
    queues.forEach((q, c) => { if (round < q.length) out.push({ c, k: q[round]! }); });
  }
  return out;
}

export interface SimulateDeps {
  readonly config: EdgeConfig;
  readonly corpusDir: string;
  readonly now: () => Date;
  readonly limit?: number;
  readonly turns?: SimulateTurns;
  readonly pack?: ChannelPack;
  /** Tests: the pane parser (the pack's by default). */
  readonly parse?: ThreadPaneParser;
  /**
   * `--campaign-only` (12/19): run only the cut points the campaign context places at a stage AND that the person answered
   * (so each draft has an actual reply to be compared with). Needs `draft.campaign`.
   */
  readonly campaignOnly?: boolean;
}

/** The invite links and own links a text carries, as compared (`linkKey`). */
export function campaignLinksIn(text: string, cfg: CampaignConfig): { invite: string[]; own: string[] } {
  const urls = claimTokens(text).filter((t) => t.kind === 'url' && !t.joined).map((t) => t.text);
  const own = new Set(cfg.ownLinks.map(linkKey));
  return {
    invite: urls.filter((u) => cfg.inviteLinks.some((p) => linkStartsWith(u, p))).map(linkKey),
    own: urls.map(linkKey).filter((u) => own.has(u)),
  };
}

const asStored = (ms: readonly ThreadMessage[]): StoredThreadMessage[] => ms.map((m, ord) => ({ ...m, ord, hash: '', gapBefore: false }));

export async function simulate(deps: SimulateDeps): Promise<SimulateReport> {
  const { config: cfg } = deps;
  const pack = deps.pack ?? linkedinPack;
  const manifest: PackManifest = pack.manifest;
  const turns = deps.turns ?? 'all';
  const limit = Math.min(Math.max(deps.limit ?? SIMULATE_LIMIT_DEFAULT, 0), SIMULATE_LIMIT_MAX);
  const report: SimulateReport = { status: 'ok', stops: [], conversations: 0, unread: {}, cutPoints: 0, overLimit: 0, ran: 0, skipped: {}, rulings: {}, drafts: 0, dropped: {}, diff: {}, modelCalls: 0, errors: {}, rows: [] };
  const bump = <K extends string>(o: Partial<Record<K, number>>, k: K) => { o[k] = (o[k] ?? 0) + 1; };

  const loaded = loadCorpus(deps.corpusDir, deps.now());
  if ('error' in loaded) { report.status = 'refused'; report.stops.push(loaded.error); return report; }

  // The drafting notes, as a sweep reads them: set and unusable means no draft at all (fail closed).
  let notes: string | null = null;
  let notesBroken = false;
  if (cfg.draft.notesFile !== undefined) {
    const n = loadDraftNotes(cfg.draft.notesFile);
    if (n.ok) notes = n.text; else { notesBroken = true; report.stops.push(`draft.notesFile is set, but the file is ${NOTES_REFUSAL_WORDS[n.why]}: no draft is made in this run`); }
  }
  const standing = standingBlock(notes, cfg.draft.rules);

  // Read every conversation with the current reader.
  const parse = deps.parse ?? linkedin.parseThreadPane;
  const threads: Array<{ messages: readonly ThreadMessage[]; startMissing: boolean; participant: string; participantHref: string } | null> = [];
  for (const pg of loaded.pages) {
    report.conversations++;
    if ('unreadable' in pg) { bump(report.unread, 'corpus_file_unreadable'); threads.push(null); continue; }
    // As `replay-threads` reads it: a "You:" or `--names` page by the replay-only path (no store; see `readCorpusPage`).
    const target = pg.via === 'row' ? { ...pg.target, bound: true } : pg.target;
    let r: ReturnType<ThreadPaneParser>;
    try { r = readCorpusPage(pg.read, target, pg.via, parse, cfg.self.memberIds); } catch { bump(report.unread, 'parser_threw'); threads.push(null); continue; }
    if (!r.ok) { bump(report.unread, r.code); threads.push(null); continue; }
    threads.push({ messages: r.thread.messages, startMissing: r.thread.startMissing, participant: r.thread.participant, participantHref: r.thread.participantHref });
  }
  const camp = cfg.draft.campaign;
  if (deps.campaignOnly && !camp) { report.status = 'refused'; report.stops.push('--campaign-only needs draft.campaign in the config'); return report; }
  if (camp) report.campaign = { stages: {}, drafts: {} };
  const per = threads.map((t) => (t ? cutPoints(t.messages, turns).filter((k) => !deps.campaignOnly
    || (t.messages[k + 1]?.speaker === 'self' && campaignStage(t.messages.slice(0, k + 1), t.startMissing, camp) !== null)) : []));
  const all = scheduleCuts(per);
  report.cutPoints = all.length;
  const chosen = all.slice(0, limit);
  report.overLimit = all.length - chosen.length;

  const work = mkdtempSync(join(tmpdir(), 'bantuo-simulate-'));
  try {
    const mcp = writeMcpConfigs(work);
    const runner: RunnerOptions = { bin: cfg.claudeBin, ...(cfg.claudeEnv ? { env: cfg.claudeEnv } : {}), passEnv: cfg.passEnv, allowPlugins: cfg.allowPlugins };
    let stopped = false;
    const step = async (name: StepName, plan: StepPlan, prompt: string): Promise<string | null> => {
      if (stopped) return null;
      report.modelCalls++;
      const spec: StepSpec = { name, args: plan.args, expect: plan.expect, prompt, timeoutMs: cfg.stepTimeoutMs };
      const r: StepResult = await runStep(runner, spec);
      if (r.ok) return r.resultText;
      // The code only: a failure's detail may hold text a model chose.
      bump(report.errors, `${name}:${r.failure.code}`);
      if (r.failure.startup || CONDUCT_FAILURES.has(r.failure.code)) {
        stopped = true;
        report.stops.push(`${name} refused or killed (${r.failure.code}): no further agent step in this run`);
      }
      return null;
    };

    for (const { c, k } of chosen) {
      const th = threads[c]!;
      const upTo = th.messages.slice(0, k + 1);
      const actual: ThreadMessage[] = [];
      for (let j = k + 1; j < th.messages.length && th.messages[j]!.speaker === 'self'; j++) actual.push(th.messages[j]!);
      const base = { conversation: c + 1, k, messages: upTo, actual };
      const skip = (why: SimulateSkip, more: Partial<SimulateRow> = {}) => { bump(report.skipped, why); report.rows.push({ ...base, ...more, skipped: why }); };
      if (stopped) { skip('agentsStopped'); continue; }
      report.ran++;
      const body = upTo[k]!.text;
      const item = { kind: 'dm', body, party: { name: th.participant } };
      if (onDoNotEngage({ party: { name: th.participant } }, cfg.doNotEngage, { names: [th.participant], profiles: [th.participantHref] })) { skip('doNotEngage'); continue; }
      // The instruction screen, before any model sees the message.
      if (screenPlain(body) !== null) { skip('screened'); continue; }
      // Two attempts, as the sweep makes (12/13: 2 of ~16 extractor answers did not fit the schema, then fit on a rerun).
      let ex: ReturnType<typeof parseExtract> = null;
      let exText: string | null = null;
      for (let attempt = 1; attempt <= 2 && !ex && !stopped; attempt++) {
        exText = await step('extractor', extractorStep(cfg.models.extractor), extractorPrompt('dm', body));
        ex = parseExtract(exText);
        if (!ex && exText !== null) bump(report.errors, 'extractor:EXTRACT_INVALID');
      }
      if (!ex) { skip(stopped && exText === null ? 'agentsStopped' : 'extractFailed'); continue; }
      if (ex.instructionFlag) { skip('flagged'); continue; }
      // firstOfKind as the baseline counts it: no earlier message of the other person before this incoming run.
      let j = k;
      while (j > 0 && upTo[j - 1]!.speaker === 'other') j--;
      const firstOfKind = !th.startMissing && !upTo.slice(0, j).some((m) => m.speaker === 'other');
      const input = turnRulerInput({ text: body, firstOfKind }, ex, manifest);
      const rText = await step('ruler', rulerStep(cfg.models.ruler, mcp.rulesReplay), rulerPrompt(input));
      if (rText === null) { skip(stopped ? 'agentsStopped' : 'rulerFailed'); continue; }
      const ctx = { manifest, kind: 'dm', contentHash: contentHashOf('dm', body), model: cfg.models.ruler };
      const p = parseRulingResult(rText, ctx, input.spans);
      if (p.code) bump(report.errors, `ruler:${p.code}`);
      const v = validateRuling(p.ruling, body, []);
      const ruling = { decisionType: v.decisionType, answer: v.answer, wouldBe: v.wouldBe, reason: v.reason, confidence: v.confidence, edgeChecks: [...v.edgeChecks], ...(p.code ? { invalid: p.code } : {}) };
      bump(report.rulings, v.answer === 'null' ? 'null' : `${v.decisionType}:${v.answer}`);
      const { prep, block: campaignBlock, stage } = withCampaign(
        threadDraftInput(item, ex, { messages: asStored(upTo), startMissing: th.startMissing, summary: null, summaryStale: false }, cfg.draft.recentChars),
        { messages: upTo, startMissing: th.startMissing }, camp);
      if (report.campaign) bump(report.campaign.stages, stage ?? 'none');
      const row = (more: Partial<SimulateRow>) => report.rows.push({ ...base, shown: prep.input, ruling, ...(stage !== null ? { stage } : {}), ...more });
      const drop = (why: SimulateDraftDrop, more: Partial<SimulateRow> = {}) => { bump(report.dropped, why); row({ ...more, dropped: why }); };
      if (!rulingWantsDraft('dm', v)) { drop('notReply'); continue; }
      if (notesBroken) { drop('notes'); continue; }
      if (screenDraftInput(prep.input) !== null) { drop('inputScreened'); continue; }
      let out = null;
      for (let attempt = 1; attempt <= 2 && !out && !stopped; attempt++) out = parseDrafterAnswer(await step('drafter', drafterStep(cfg.models.drafter), drafterPrompt(prep.input, standing + campaignBlock)));
      if (!out) { drop('failed'); continue; }
      const res = draftFromAnswer(out, prep.corpus);
      const note = res.contextNote ? { note: { stands: res.contextNote.stands, wants: res.contextNote.wants } } : {};
      if (res.dropped !== null) { drop(res.dropped); continue; }
      const hits = unsourcedRuleHits(res.draft!, prep.corpus, cfg.draft.rules);
      const { keep, marks } = applyRules(res.draft, res.draftMarks, hits);
      if (!keep) { drop('rules'); continue; }
      report.drafts++;
      const diff = actual.length ? replyClassOf(res.draft!, actual) : null;
      if (diff) bump(report.diff, diff.draftClass);
      if (report.campaign && camp) {
        const c = (report.campaign.drafts[stage ?? 'none'] ??= { drafts: 0, draftInvite: 0, actualInvite: 0, bothInvite: 0, sameInvite: 0, draftOwn: 0, actualOwn: 0, bothOwn: 0, diff: {} });
        const d = campaignLinksIn(res.draft!, camp);
        const a = campaignLinksIn(actual.map((m) => m.text).join('\n'), camp);
        c.drafts++;
        if (d.invite.length) c.draftInvite++;
        if (a.invite.length) c.actualInvite++;
        if (d.invite.length && a.invite.length) c.bothInvite++;
        if (d.invite.some((u) => a.invite.includes(u))) c.sameInvite++;
        if (d.own.length) c.draftOwn++;
        if (a.own.length) c.actualOwn++;
        if (d.own.length && a.own.length) c.bothOwn++;
        if (diff) bump(c.diff, diff.draftClass);
      }
      row({ draft: { text: res.draft!, marks, ...note }, ...(diff ? { diff } : {}) });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // Inside the corpus folder (review of #12601): the report holds the corpus's content, so it lives exactly as long as the
  // corpus (deleted with it at keep-until) and under the same backup exclusion. Never anywhere else.
  const file = join(deps.corpusDir, `${SIMULATE_REPORT_PREFIX}${deps.now().toISOString().replace(/[:.]/g, '-')}.html`);
  writePrivate(file, simulateHtml(report, loaded.keepUntil, deps.now()));
  report.out = file;
  return report;
}

// ── The report (private, local) ─────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function draftWithMarks(text: string, marks: readonly DraftMark[]): string {
  let out = '';
  let at = 0;
  for (const m of [...marks].sort((a, b) => a.start - b.start)) {
    if (m.start < at) continue;
    out += esc(text.slice(at, m.start));
    const src = m.source.kind === 'span' ? `source (${m.source.by ?? 'unstated'}): ${m.source.text}` : 'no source';
    out += `<mark class="${m.source.kind === 'span' ? 'src' : 'none'}" title="${esc(src)}">${esc(text.slice(m.start, m.end))}</mark>`;
    at = m.end;
  }
  return out + esc(text.slice(at));
}

const msgHtml = (who: string, m: { day?: string; time?: string; text: string }) =>
  `<div class="msg ${who}"><span class="meta">${esc(who)}${m.day ? ` · ${esc(m.day)}` : ''}${m.time ? ` · ${esc(m.time)}` : ''}</span><div class="text">${esc(m.text)}</div></div>`;

export function simulateHtml(r: SimulateReport, keepUntil: string, at: Date): string {
  const rows = r.rows.map((row) => {
    const shown = row.shown
      ? `${row.shown.earlierMessagesNotShown ? '<p class="note">Earlier messages were not shown to the drafter.</p>' : ''}${row.shown.recentMessages.map((m) => msgHtml(m.speaker, m)).join('')}`
      : row.messages.map((m) => msgHtml(m.speaker === 'self' ? 'person' : 'other', m)).join('');
    const ruling = row.ruling
      ? `<p><b>Ruling:</b> ${esc(row.ruling.decisionType)} → <b>${esc(row.ruling.answer)}</b> (would be: ${esc(row.ruling.wouldBe)}, confidence ${row.ruling.confidence})${row.ruling.invalid ? ` <span class="bad">invalid: ${esc(row.ruling.invalid)}</span>` : ''}${row.ruling.edgeChecks.length ? ` <span class="bad">edge checks: ${esc(row.ruling.edgeChecks.join(', '))}</span>` : ''}</p><p class="reason">${esc(row.ruling.reason)}</p>`
      : '';
    const draft = row.draft
      ? `<div class="draft"><b>Draft</b><div class="text">${draftWithMarks(row.draft.text, row.draft.marks)}</div>${row.draft.note ? `<p class="note">Stands: ${esc(row.draft.note.stands)}<br>Wants: ${esc(row.draft.note.wants)}</p>` : ''}</div>`
      : row.skipped ? `<p class="bad">Not run: ${esc(row.skipped)}</p>` : row.dropped ? `<p class="bad">No draft: ${esc(row.dropped)}</p>` : '';
    const actual = row.actual.length
      ? `<div class="actual"><b>What you actually sent</b>${row.actual.map((m) => msgHtml('person', m)).join('')}</div>`
      : '<p class="note">No actual reply: the open turn (the conversation ends here).</p>';
    const diff = row.diff ? `<p><b>Draft vs actual:</b> ${esc(row.diff.draftClass)}-like (distance ${row.diff.distancePct}%)</p>` : '';
    return `<section><h2>Conversation ${row.conversation}, cut at message ${row.k + 1} of ${row.messages.length}${row.stage ? ` · campaign: ${esc(row.stage)}` : ''}</h2><div class="cols"><div><b>The conversation up to the cut</b>${shown}</div><div>${ruling}${draft}${actual}${diff}</div></div></section>`;
  }).join('\n');
  const counts = (o: Record<string, number | undefined>) => Object.entries(o).map(([k, n]) => `${esc(k)} ${n}`).join(', ') || 'none';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bantuo simulate</title>
<style>
:root{--bg:#fff;--fg:#1d1d1f;--muted:#666;--card:#f5f5f7;--other:#eef3ff;--person:#effaf1;--bad:#b3261e;--src:#d8f0d8;--none:#ffe3a3}
@media (prefers-color-scheme: dark){:root{--bg:#16161a;--fg:#ececf0;--muted:#9a9aa5;--card:#222228;--other:#1f2840;--person:#1d3324;--bad:#ff8a80;--src:#24502a;--none:#5a4413}}
body{background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,sans-serif;margin:0 auto;max-width:1100px;padding:16px}
section{background:var(--card);border-radius:10px;padding:12px 16px;margin:16px 0}.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media (max-width:760px){.cols{grid-template-columns:1fr}}
.msg{border-radius:8px;padding:6px 10px;margin:6px 0}.msg.other{background:var(--other)}.msg.person{background:var(--person)}
.meta{font-size:12px;color:var(--muted)}.text{white-space:pre-wrap;overflow-wrap:anywhere}.note,.reason{color:var(--muted)}.bad{color:var(--bad)}
mark.src{background:var(--src);color:inherit}mark.none{background:var(--none);color:inherit}h2{font-size:16px;margin:4px 0 8px}
</style></head><body>
<h1>Bantuo simulate, ${esc(at.toISOString())}</h1>
<p class="note">Private: on this machine only. Nothing here was posted, stored or sent. Corpus kept until ${esc(keepUntil)}.</p>
<p>${r.conversations} conversation(s); ${r.cutPoints} cut point(s), ${r.ran} run, ${r.overLimit} over the limit; rulings: ${counts(r.rulings)}; drafts ${r.drafts}; no draft: ${counts(r.dropped)}; draft vs actual: ${counts(r.diff)}; skipped: ${counts(r.skipped)}; reader refused: ${counts(r.unread)}; errors: ${counts(r.errors)}; model calls ${r.modelCalls}.</p>
${r.stops.map((s) => `<p class="bad">${esc(s)}</p>`).join('\n')}
${rows}
</body></html>
`;
}

/** What `simulate` prints: counts, codes and the report's path. Never a name or a message. */
export function simulateSummary(r: SimulateReport): string {
  const counts = (o: Record<string, number | undefined>) => Object.entries(o).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  const lines = [
    `simulate: ${r.status}`,
    ...r.stops.map((s) => `  stop: ${s}`),
    ...(r.status === 'refused' ? [] : [
      `  conversations: ${r.conversations} (reader refused: ${counts(r.unread)})`,
      `  cut points: ${r.cutPoints}; run ${r.ran}; over --limit ${r.overLimit}; skipped: ${counts(r.skipped)}`,
      `  rulings: ${counts(r.rulings)}`,
      `  drafts: ${r.drafts} made; no draft: ${counts(r.dropped)}`,
      `  draft vs actual: ${counts(r.diff)}`,
      `  model calls: ${r.modelCalls}; errors: ${counts(r.errors)}`,
      ...(r.campaign ? [
        `  campaign: cut points by stage: ${counts(r.campaign.stages)}`,
        ...Object.entries(r.campaign.drafts).sort(([a], [b]) => a.localeCompare(b)).map(([k, c]) =>
          `  campaign ${k}: drafts ${c.drafts}; invite link in draft ${c.draftInvite}, in actual ${c.actualInvite}, both ${c.bothInvite}, same link ${c.sameInvite}; own link in draft ${c.draftOwn}, in actual ${c.actualOwn}, both ${c.bothOwn}; draft vs actual: ${counts(c.diff)}`),
      ] : []),
      ...(r.out ? [`  report: ${r.out} (private: on this machine only)`] : []),
    ]),
    '  sent to the plane: nothing; store: not opened; LinkedIn: not read',
  ];
  return `${lines.join('\n')}\n`;
}
