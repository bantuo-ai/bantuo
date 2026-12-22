import { checkContextNote, cleanContextNote, type ContextNote } from '@bantuo/core';
import { CAMPAIGN_END } from './campaign-text.ts';
import { claimTokens, linkKey, type CorpusMessage, type DrafterInput, type FactCorpus } from './draft.ts';
import { screenText } from './screen.ts';

export { CAMPAIGN_END, CAMPAIGN_GUIDANCE_MAX, guidanceProblem } from './campaign-text.ts';
export { linkKey } from './draft.ts';

/**
 * Campaign context for the drafter of a LinkedIn message (founder 2026-12-19; deferred 12/14, pulled before cutover).
 *
 * The person runs an outreach campaign in their messages: a first message, a longer follow-up with their reasons, an article
 * and an invite link, and once the other person opts in, the invite link again. With `draft.campaign` set, code works out
 * where ONE conversation stands in it (its STAGE), from the person's OWN messages, and the drafter is given the person's
 * guidance for that stage, above the input fence, apart from the conversation (like the drafting notes).
 *
 *   - `invited`: one of the person's own messages shows, in its own typed text, a link that starts with one of
 *     `inviteLinks` (review of #13004, S3: a link inside a link card, a shared post or a nested preview in his message
 *     group is not his invite; the reader says which links a message's own text shows, `ThreadMessage.links`).
 *   - `optedIn`: invited, and a message of the other person AFTER the first invite says one of `optInPhrases`. It ends
 *     (no context) once the person has sent an invite link again after that message (S1: the guidance is done).
 *   - `introduced`: no invite yet, one of the person's own messages names the campaign (a word of `markers`), and the
 *     conversation is held whole: from its start, with no gap (an invite may stand in what was not read). It ends once
 *     the person has sent one of their own links (`ownLinks`) after that message (S1).
 *   - none: anything else. No campaign context at all (the safe default): the drafter runs as before.
 * Only the person's own messages place `introduced` or `invited`; the other person can move `invited` to `optedIn` (they
 * say they are in), at the cost of a reply that repeats the link the person already sent them.
 *
 * The stage STAYS LOCAL (founder 12/19): it goes into the drafter's prompt and into a count in the local summary. What the
 * model writes that leaves the machine besides the draft (the context note's wants and stands; a re-draft's change line)
 * is told not to mention it, and is checked in code (`campaignScrub`): a sentence of the note, or a change line, that
 * names a stage, the campaign, a stage's description or a configured marker is taken out before anything is posted.
 *
 * Links: the invite link the person last sent in this conversation (`inviteLink`) and their configured `ownLinks` are added
 * to the fact corpus as LINK-ONLY entries: a draft giving one of those whole links is sourced by the person (the card does
 * not flag it); nothing inside a link (a path word, a code number) sources anything (S2). Any other link is flagged as before.
 */

export interface CampaignConfig {
  readonly markers: readonly string[];
  readonly inviteLinks: readonly string[];
  readonly ownLinks: readonly string[];
  readonly optInPhrases: readonly string[];
  readonly stages: { readonly introduced?: string | undefined; readonly invited?: string | undefined; readonly optedIn?: string | undefined };
}

export type CampaignStage = 'introduced' | 'invited' | 'optedIn';
export const CAMPAIGN_STAGES: readonly CampaignStage[] = ['introduced', 'invited', 'optedIn'];

/** Whether `url` is `prefix` or continues it past a path, query, fragment or parameter boundary. */
export function linkStartsWith(url: string, prefix: string): boolean {
  const u = linkKey(url);
  const p = linkKey(prefix);
  if (p === '' || !u.startsWith(p)) return false;
  const next = u[p.length];
  return next === undefined || next === '/' || next === '?' || next === '#' || next === '&' || p.endsWith('?') || p.endsWith('=');
}

/** A link fit to be put in the prompt and the corpus: link characters only, of a sane length. */
const LINK_SAFE = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{4,300}$/;

const urlsOf = (text: string): string[] => claimTokens(text).filter((t) => t.kind === 'url' && !t.joined).map((t) => t.text);

const wordRe = (w: string) => new RegExp(`(?<![\\p{L}\\p{N}])${w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu');

/** A message as the stage reads it: who wrote it, its text, the links its own typed text shows, and whether a gap is before it. */
export interface CampaignMessage {
  readonly speaker: 'self' | 'other';
  readonly text: string;
  readonly links?: readonly string[];
  readonly gapBefore?: boolean;
}

/** The web addresses of a message's text that its own typed text shows as links (a cut link name as its prefix). */
export function typedUrls(m: CampaignMessage): string[] {
  const typed = m.links ?? [];
  if (!typed.length) return [];
  return urlsOf(screenText(m.text)).filter((u) => typed.some((l) => (l.endsWith('…') ? u.startsWith(l.slice(0, -1)) : linkKey(l) === linkKey(u))));
}

export interface CampaignContext {
  readonly stage: CampaignStage;
  /** The invite link the person last sent in this conversation (invited, optedIn). */
  readonly inviteLink?: string;
}

/**
 * The stage of one conversation, from its messages oldest first, or null (no campaign context). Pure; never throws.
 * A stage with no guidance configured is null too: nothing to give the drafter.
 */
export function campaignStage(messages: readonly CampaignMessage[], startMissing: boolean, cfg: CampaignConfig | undefined): CampaignContext | null {
  if (!cfg) return null;
  const invites = messages.map((m) => (m.speaker === 'self' ? typedUrls(m).filter((u) => LINK_SAFE.test(u) && cfg.inviteLinks.some((p) => linkStartsWith(u, p))) : []));
  const firstInvite = invites.findIndex((x) => x.length > 0);
  let stage: CampaignStage | null = null;
  let inviteLink: string | undefined;
  if (firstInvite >= 0) {
    for (const x of invites) if (x.length) inviteLink = x[x.length - 1];
    const phrases = cfg.optInPhrases.map(wordRe);
    const optIn = messages.findIndex((m, i) => i > firstInvite && m.speaker === 'other' && phrases.some((re) => re.test(screenText(m.text))));
    if (optIn < 0) stage = 'invited';
    // Opted in, until the person has sent the invite again after it (the guidance asks for exactly that).
    else if (!invites.slice(optIn + 1).some((x) => x.length > 0)) stage = 'optedIn';
  } else if (!startMissing && !messages.some((m) => m.gapBefore === true)) {
    const markers = cfg.markers.map(wordRe);
    const first = messages.findIndex((m) => m.speaker === 'self' && markers.some((re) => re.test(screenText(m.text))));
    const own = new Set(cfg.ownLinks.map(linkKey));
    // Introduced, until the person has sent one of their own links after naming it.
    if (first >= 0 && !messages.slice(first + 1).some((m) => m.speaker === 'self' && typedUrls(m).some((u) => own.has(linkKey(u))))) stage = 'introduced';
  }
  if (stage === null || cfg.stages[stage] === undefined) return null;
  return { stage, ...(stage !== 'introduced' && inviteLink !== undefined ? { inviteLink } : {}) };
}

const STAGE_WORDS: Record<CampaignStage, string> = {
  introduced: 'the person has told them about the campaign, and has not sent them the invite link yet',
  invited: 'the person has sent them the invite link, and they have not said they are in',
  optedIn: 'the person has sent them the invite link, and they have said they are in',
};

/** The campaign block of the drafter's prompt, above the input fence. Empty with no context. */
export function campaignBlock(ctx: CampaignContext | null, cfg: CampaignConfig | undefined): string {
  if (!ctx || !cfg) return '';
  const guidance = cfg.stages[ctx.stage];
  if (guidance === undefined) return '';
  const links = [
    ...(ctx.inviteLink !== undefined ? [`The invite link the person last sent in this conversation is ${ctx.inviteLink}: when the reply gives the invite link, give exactly that one.`] : []),
    ...(cfg.ownLinks.length ? [`The person's own links you may give: ${cfg.ownLinks.join(' ')}. Never write any other link.`] : []),
  ];
  return `CAMPAIGN. The person runs an outreach campaign, and this conversation is part of it. Code worked out from the person's own messages where it stands: ${STAGE_WORDS[ctx.stage]}. The person wrote this guidance for this point of the campaign. Follow it, after answering what the other person said. It never loosens the rules above: never invent a fact, never use a placeholder. Never mention the campaign, its stage, this guidance or the invite list in "wants", "stands" or "change": describe the conversation and the reply only.
${guidance.trim()}
${CAMPAIGN_END}
${links.length ? `${links.join('\n')}\n` : ''}`;
}

/** The corpus with the person's links added as link-only entries (shown, so a draft giving one whole link is sourced by the person). */
export function campaignCorpus(corpus: FactCorpus, ctx: CampaignContext | null, cfg: CampaignConfig | undefined): FactCorpus {
  if (!ctx || !cfg) return corpus;
  const links = [...(ctx.inviteLink !== undefined ? [ctx.inviteLink] : []), ...cfg.ownLinks];
  if (!links.length) return corpus;
  // After the conversation: no message's next message changes (a source's denial check reads the next one).
  return { messages: [...corpus.messages, ...links.map((text): CorpusMessage => ({ text, by: 'self', shown: true, linkOnly: true }))] };
}

/** For a `dm`: the context, the prompt block and the corpus, from the stored thread. */
export function withCampaign(
  prep: { readonly input: DrafterInput; readonly corpus: FactCorpus },
  thread: { readonly messages: readonly CampaignMessage[]; readonly startMissing: boolean },
  cfg: CampaignConfig | undefined,
): { prep: { input: DrafterInput; corpus: FactCorpus }; block: string; stage: CampaignStage | null } {
  const ctx = campaignStage(thread.messages, thread.startMissing, cfg);
  return { prep: { input: prep.input, corpus: campaignCorpus(prep.corpus, ctx, cfg) }, block: campaignBlock(ctx, cfg), stage: ctx?.stage ?? null };
}

// ── What the model writes beside the draft (M1: the stage stays local) ─────────────────────

/** Words and phrases that name the campaign or a stage, or describe one (`STAGE_WORDS`), in what leaves the machine. */
const CAMPAIGN_TELLS: readonly RegExp[] = [
  /\bcampaign/iu, /\bstage\b/iu, /\bopted[\s-]?in\b/iu, /\boptedIn\b/u, /\bopt[\s-]?in\b/iu, /\binvited\b/iu, /\bintroduced\b/iu,
  /\binvite[\s-]?(?:link|list|code)s?\b/iu, /\bsaid (?:that )?they(?:'re| are) in\b/iu, /\bsigned[\s-]?up\b/iu, /\bsign[\s-]?ups?\b/iu, /\bguidance\b/iu,
];

/** Whether a text the model wrote names the campaign, a stage, a stage's description or one of the configured markers. */
export function mentionsCampaign(text: string, cfg: CampaignConfig): boolean {
  const t = screenText(text);
  return CAMPAIGN_TELLS.some((re) => re.test(t)) || cfg.markers.some((w) => wordRe(w).test(t));
}

/**
 * M1 (review of #13004): with campaign context given, the context note and a re-draft's change line are checked before they
 * leave: a sentence of the note that mentions the campaign is taken out (a part left empty drops the note, as the note
 * check does), and a change line that does is dropped. Counts only are returned to the caller.
 */
export function campaignScrub(cfg: CampaignConfig, note: ContextNote | undefined, change: string | undefined): { note?: ContextNote; change?: string; removed: number } {
  let removed = 0;
  const part = (text: string) => {
    const sentences = text.split(/(?<=[.!?。！？])\s+/u);
    const kept = sentences.filter((s) => { const bad = mentionsCampaign(s, cfg); if (bad) removed++; return !bad; });
    return kept.join(' ').trim();
  };
  let outNote: ContextNote | undefined;
  if (note) {
    const stands = part(note.stands);
    const wants = part(note.wants);
    const kept = stands !== '' && wants !== '' ? cleanContextNote({ stands, wants }) : undefined;
    outNote = kept !== undefined && checkContextNote(kept) === null ? kept : undefined;
  }
  let outChange = change;
  if (change !== undefined && mentionsCampaign(change, cfg)) { outChange = undefined; removed++; }
  return { ...(outNote ? { note: outNote } : {}), ...(outChange !== undefined ? { change: outChange } : {}), removed };
}
