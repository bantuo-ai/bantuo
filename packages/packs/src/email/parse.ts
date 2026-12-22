import type { RawItem } from '../types.ts';

/**
 * The email pack's parser (design step 2b, T5). Pure: it turns the Gmail connector's tool RESULTS (the JSON text the edge
 * took from the reader's stream, never the model's own words) into raw items. It never starts a process or calls a tool.
 *
 * The reader's three tools, as the connector names them (the F4 spike, 12/19): `search_threads`, `get_thread`,
 * `get_message`. The edge chooses every call and its exact input (`searchInput`, `threadInput`, `rawInput`); the reader
 * model only makes them.
 *
 * **Unseen answers.** No real answer of these tools has been read yet (the first live read is the founder's call). The field
 * names are the tools' own documented ones (`id`, `messages`, `sender`, `addressDisplayNames`, `date`, `labelIds`,
 * `subject`, `plaintextBody`, `viewUrl`, and `raw` for RAW). Where the documentation leaves a form open (a sender as
 * `a@b` or `Name <a@b>`, display names as a map or a list, a date as text or milliseconds), each documented-plausible
 * form is read; anything else skips the thread with a code (`EmailSkip`), never a guess. Tolerant where a wrong read
 * cannot mislead (an unknown extra field), strict on who wrote it, which thread it is and where the text starts and ends.
 */

export const GMAIL_SERVER = 'claude.ai Gmail';
export const GMAIL_TOOL_PREFIX = 'mcp__claude_ai_Gmail__';
export const EMAIL_READER_TOOL_NAMES = ['search_threads', 'get_thread', 'get_message'] as const;
/** The reader's tools, by their full names: exactly these, and nothing else, may be visible (F4). */
export const EMAIL_READER_TOOLS: readonly string[] = EMAIL_READER_TOOL_NAMES.map((t) => `${GMAIL_TOOL_PREFIX}${t}`);
export const EMAIL_SEARCH_TOOL = `${GMAIL_TOOL_PREFIX}search_threads`;
export const EMAIL_THREAD_TOOL = `${GMAIL_TOOL_PREFIX}get_thread`;
export const EMAIL_MESSAGE_TOOL = `${GMAIL_TOOL_PREFIX}get_message`;

/** The most threads one sweep reads (each is a whole thread in the reader's context). */
export const EMAIL_MAX_THREADS_CAP = 25;
/** The search's look-back, in days. */
export const EMAIL_LOOKBACK_DAYS_MAX = 14;
/** The most characters of a message's own text kept as the item's body. */
export const EMAIL_BODY_MAX = 8_000;
/** The most bytes of a RAW message read for its headers (the body is never parsed from RAW). */
export const EMAIL_RAW_HEADER_MAX = 64_000;

const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MESSAGE_ID = THREAD_ID;
const ADDRESS = /^[^\s<>@",;:()[\]\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** Gmail's own category labels: mail Gmail filed as bulk is not person-written (R8). */
const BULK_CATEGORIES: Readonly<Record<string, string>> = {
  CATEGORY_PROMOTIONS: 'promotions', CATEGORY_SOCIAL: 'social', CATEGORY_UPDATES: 'updates', CATEGORY_FORUMS: 'forums',
};

/** The search the edge makes: the inbox's primary tab, the look-back, newest first, at most `pageSize` threads. */
export function searchInput(lookbackDays: number, pageSize: number): { query: string; pageSize: number; view: 'THREAD_VIEW_SUMMARY' } {
  const d = Math.max(1, Math.min(EMAIL_LOOKBACK_DAYS_MAX, Math.floor(lookbackDays)));
  const n = Math.max(1, Math.min(50, Math.floor(pageSize)));
  return { query: `in:inbox category:primary newer_than:${d}d`, pageSize: n, view: 'THREAD_VIEW_SUMMARY' };
}
export function threadInput(threadId: string): { threadId: string; messageFormat: 'PLAIN_TEXT' } {
  return { threadId, messageFormat: 'PLAIN_TEXT' };
}
/** RAW only for the headers (the sender result, R8): Gmail refuses RAW for a message with attachments; that is not a failure. */
export function rawInput(messageId: string): { messageId: string; messageFormat: 'RAW' } {
  return { messageId, messageFormat: 'RAW' };
}

export type EmailSkip =
  | 'bad_json' | 'bad_shape' | 'bad_id' | 'no_messages' | 'self_last' | 'not_inbox' | 'no_sender' | 'no_link' | 'empty_body' | 'thread_mismatch'
  | 'too_large';

export interface EmailContext {
  /** The person's own addresses (lower case): a thread whose newest message is theirs is owed nothing. */
  readonly selfAddresses: readonly string[];
}

/** One thread the search found, by its newest message. */
export interface SearchHit {
  readonly threadId: string;
  readonly newestId: string;
  readonly newestSender: string;
  /**
   * The newest message claims the person's own address AND sits in the inbox (his own sent mail does not): it may be a
   * spoof. It is read like any other, and skipped as his own only when Gmail's DKIM and DMARC align it (review of #13039).
   */
  readonly selfClaimed?: boolean;
  /** The thread's Gmail link from the search (mail.google.com only), for a "not read" card when the thread cannot be read. */
  readonly link?: string;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => (typeof x === 'string' ? x : undefined);

function json(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

/** The address in a sender field: `a@b`, `<a@b>` or `Name <a@b>`; lower case. Null when it is none of these. */
export function addressOf(sender: unknown): string | null {
  const s = str(sender)?.trim();
  if (!s || s.length > 400) return null;
  const m = /<([^<>\s]+)>\s*$/.exec(s);
  const a = (m ? m[1]! : s).toLowerCase();
  return ADDRESS.test(a) && a.length <= 320 ? a : null;
}

/** The display name for an address: from `addressDisplayNames` (a map or a list) or from `Name <a@b>`. */
export function displayNameOf(msg: Record<string, unknown>, address: string): string | undefined {
  const names = msg['addressDisplayNames'];
  let name: string | undefined;
  if (isObj(names)) {
    for (const [k, v] of Object.entries(names)) if (k.toLowerCase() === address && typeof v === 'string') name = v;
  } else if (Array.isArray(names)) {
    for (const e of names) {
      if (!isObj(e)) continue;
      const a = str(e['address']) ?? str(e['email']);
      const n = str(e['displayName']) ?? str(e['name']);
      if (a?.toLowerCase() === address && n) name = n;
    }
  }
  if (!name) {
    const m = /^\s*"?([^"<>]{1,200}?)"?\s*<[^<>]+>\s*$/.exec(str(msg['sender']) ?? '');
    if (m) name = m[1];
  }
  const n = name?.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return n && n.length <= 200 && n.toLowerCase() !== address ? n : undefined;
}

const labelsOf = (msg: Record<string, unknown>): string[] => (Array.isArray(msg['labelIds']) ? msg['labelIds'].filter((l): l is string => typeof l === 'string') : []);

/** An ISO time from a message's `date`: ISO or RFC text, or epoch milliseconds (as a number or digits). */
export function dateOf(v: unknown): string | undefined {
  let t: number;
  if (typeof v === 'number') t = v;
  else if (typeof v === 'string' && /^\d{12,14}$/.test(v)) t = Number(v);
  else if (typeof v === 'string' && v.length <= 80) t = Date.parse(v);
  else return undefined;
  if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1) || t > Date.UTC(2100, 0, 1)) return undefined;
  return new Date(t).toISOString();
}

/** A `viewUrl` the card may print: https on mail.google.com, nothing else. */
export function gmailLink(v: unknown): string | null {
  const s = str(v);
  if (!s || s.length > 1024 || /[\\\s\u0000-\u001f\u007f-\u009f]/.test(s)) return null;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  return u.protocol === 'https:' && u.host === 'mail.google.com' && !u.username && !u.password ? u.href : null;
}

/** The threads a search answer lists, newest message first as Gmail gave them; each owed a word (another person wrote last). */
export function parseSearch(text: string, ctx: EmailContext): { hits: SearchHit[]; skipped: Partial<Record<EmailSkip, number>> } | { error: EmailSkip } {
  const j = json(text);
  if (j === undefined) return { error: 'bad_json' };
  if (!isObj(j)) return { error: 'bad_shape' };
  // "An empty JSON object {} represents zero matching items" (the tool's own description).
  const threads = j['threads'] ?? [];
  if (!Array.isArray(threads)) return { error: 'bad_shape' };
  const hits: SearchHit[] = [];
  const skipped: Partial<Record<EmailSkip, number>> = {};
  const skip = (c: EmailSkip) => { skipped[c] = (skipped[c] ?? 0) + 1; };
  const self = new Set(ctx.selfAddresses.map((a) => a.toLowerCase()));
  for (const t of threads) {
    if (!isObj(t)) { skip('bad_shape'); continue; }
    const id = str(t['id']);
    if (!id || !THREAD_ID.test(id)) { skip('bad_id'); continue; }
    const msgs = Array.isArray(t['messages']) ? t['messages'].filter(isObj) : [];
    // THREAD_VIEW_SUMMARY: "only the most recent message per thread (at most 1 entry)". More than one: not that view.
    if (msgs.length !== 1) { skip(msgs.length === 0 ? 'no_messages' : 'bad_shape'); continue; }
    const m = msgs[0]!;
    const mid = str(m['id']);
    if (!mid || !MESSAGE_ID.test(mid)) { skip('bad_id'); continue; }
    const from = addressOf(m['sender']);
    if (!from) { skip('no_sender'); continue; }
    const inbox = labelsOf(m).includes('INBOX');
    // His own sent mail carries SENT, not INBOX: owed nothing. An INBOX message "from" him is read and checked (spoof).
    if (self.has(from) && !inbox) { skip('self_last'); continue; }
    if (!inbox) { skip('not_inbox'); continue; }
    if (hits.some((h) => h.threadId === id)) { skip('bad_shape'); continue; }
    const link = gmailLink(t['viewUrl']) ?? gmailLink(m['viewUrl']);
    hits.push({ threadId: id, newestId: mid, newestSender: from, ...(self.has(from) ? { selfClaimed: true } : {}), ...(link ? { link } : {}) });
  }
  return { hits, skipped };
}

/** The sender result (R8), read only from Gmail's own `Authentication-Results: mx.google.com` header of a RAW message. */
export interface SenderCheck {
  /** The DKIM signing domain (`header.d`) that passed and aligns with the From domain, when one does. */
  readonly signedBy?: string;
  /**
   * Aligned: Gmail's own header says DKIM passed for the From domain (or a parent of it) AND DMARC passed for exactly the
   * From domain, and the RAW From is the address the search named. Review of #13039 (M1): both, not DKIM alone.
   */
  readonly dkimAligned: boolean;
  /** More than one Authentication-Results header claims mx.google.com (a sender can add its own below Gmail's). */
  readonly duplicateAuthResults: boolean;
  /** List mail (List-Id, List-Unsubscribe, or Precedence bulk/list): not person-written (R8). */
  readonly listMail: boolean;
  /**
   * Gmail's header could not be told apart from a sender's (S4: it is not above the first `Received:` that Google did not
   * stamp), or the RAW From is not the searched sender: the result is `unknown`, never `aligned`.
   */
  readonly unknown?: boolean;
}

/** Unfolded header lines of a MIME message, top first, up to the first blank line. */
export function headerLines(mime: string): string[] {
  const head = mime.slice(0, EMAIL_RAW_HEADER_MAX).replace(/\r\n/g, '\n').split(/\n\n/, 1)[0] ?? '';
  const out: string[] = [];
  for (const line of head.split('\n')) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1] += ` ${line.trim()}`;
    else out.push(line);
  }
  return out;
}

const headerValue = (line: string, name: string): string | null => {
  const i = line.indexOf(':');
  return i > 0 && line.slice(0, i).trim().toLowerCase() === name ? line.slice(i + 1).trim() : null;
};

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();
/** Relaxed DKIM alignment: the signing domain is the From domain or a parent of it (never a bare TLD). */
const aligned = (fromDomain: string, d: string) => d.includes('.') && (fromDomain === d || fromDomain.endsWith(`.${d}`));
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * RFC 8601 `Authentication-Results`, tokenized (review of #13039, M1): CFWS comments `( … )` (nested, with quoted pairs)
 * are dropped, quoted strings are kept whole (a `;` or `=` inside one is data, never a separator), and the value is split
 * into the authserv-id and its resinfo clauses on `;` outside quotes. Each clause is `method=result` and `ptype.prop=value`
 * properties. Null when it cannot be read whole (an unclosed quote or comment).
 */
export function authResults(value: string): { authservId: string; results: Array<{ method: string; result: string; props: Record<string, string> }> } | null {
  // 1. Comments out, quoted strings kept (as one token with their quotes).
  let out = ''; let depth = 0; let inQ = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (inQ) { out += c; if (c === '\\' && i + 1 < value.length) { out += value[++i]; continue; } if (c === '"') inQ = false; continue; }
    if (depth > 0) { if (c === '\\') { i++; continue; } if (c === '(') depth++; else if (c === ')') depth--; continue; }
    if (c === '(') { depth = 1; out += ' '; continue; }
    if (c === '"') { inQ = true; out += c; continue; }
    out += c;
  }
  if (inQ || depth > 0) return null;
  // 2. Split on `;` outside quotes.
  const clauses: string[] = []; let cur = ''; inQ = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i]!;
    if (inQ) { cur += c; if (c === '\\' && i + 1 < out.length) { cur += out[++i]; continue; } if (c === '"') inQ = false; continue; }
    if (c === '"') { inQ = true; cur += c; continue; }
    if (c === ';') { clauses.push(cur); cur = ''; continue; }
    cur += c;
  }
  clauses.push(cur);
  const authservId = (clauses[0] ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  const results: Array<{ method: string; result: string; props: Record<string, string> }> = [];
  for (const cl of clauses.slice(1)) {
    // Tokens: `a=b` pairs, values possibly quoted; whitespace outside quotes separates them.
    // A value runs to the next white space outside quotes, and may mix quoted and plain parts (`"x@a.example"@b.example`).
    const toks = [...cl.matchAll(/([A-Za-z0-9._-]+)\s*=\s*((?:"(?:[^"\\]|\\.)*"|[^\s"])+)/g)];
    if (!toks.length) continue;
    const [m0, ...rest] = toks;
    // Unquoted only when the whole value is one quoted string; a mixed value stays as written (its domain is after the last @).
    const unq = (v: string) => (/^"(?:[^"\\]|\\.)*"$/.test(v) ? v.slice(1, -1).replace(/\\(.)/g, '$1') : v);
    const props: Record<string, string> = {};
    for (const t of rest) { const k = t[1]!.toLowerCase(); if (!(k in props)) props[k] = unq(t[2]!); }
    results.push({ method: m0![1]!.toLowerCase(), result: unq(m0![2]!).toLowerCase(), props });
  }
  return { authservId, results };
}

/** A domain from a `header.i` / `header.d` value: after the LAST `@` (an `i=` may be `"x@bank.example"@evil.example`), lower case. */
function propDomain(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const d = v.slice(v.lastIndexOf('@') + 1).toLowerCase();
  return DOMAIN.test(d) ? d : undefined;
}

/** A Received line Google's own servers stamped (`by <host>.google.com`, or Gmail's internal `by <ip> with SMTP id`). */
const googleStamped = (v: string) => {
  const by = /\bby\s+(\S+)/i.exec(v)?.[1]?.toLowerCase() ?? '';
  return by === 'google.com' || by.endsWith('.google.com') || (/^[0-9a-f:.]+$/.test(by) && /\bwith SMTP id\b/i.test(v) && !/\bfrom\s/i.test(v.slice(0, 6)));
};

/** The RAW answer's MIME text: the `raw` field, base64url-decoded when it is base64url. Null when there is none. */
export function rawMime(text: string): string | null {
  const j = json(text);
  const raw = isObj(j) ? str(j['raw']) : undefined;
  if (!raw) return null;
  if (/^[A-Za-z0-9_-]+={0,2}$/.test(raw.slice(0, 200)) && !raw.includes('\n')) {
    try { return Buffer.from(raw.slice(0, EMAIL_RAW_HEADER_MAX * 2), 'base64url').toString('utf8'); } catch { return null; }
  }
  return raw;
}

/**
 * A tool result Claude Code cut or set aside for its size (review of #13039, #4): read as a counted skip of that thread
 * (`too_large`), never as `bad_json`. The forms seen in Claude Code's own messages for an over-long tool result.
 */
export function looksTruncated(text: string): boolean {
  return /exceeds maximum allowed tokens|output (?:has been|was) (?:saved|truncated)|\[(?:output )?truncated/i.test(text.slice(0, 2000)) || /\[(?:output )?truncated[^\]]*\]\s*$/i.test(text.slice(-200));
}

export function senderCheck(mime: string, fromAddress: string): SenderCheck {
  const lines = headerLines(mime);
  const listMail = lines.some((l) => headerValue(l, 'list-id') !== null || headerValue(l, 'list-unsubscribe') !== null
    || /^(bulk|list|junk)$/i.test(headerValue(l, 'precedence') ?? ''));
  const authIdx: number[] = [];
  lines.forEach((l, i) => { const v = headerValue(l, 'authentication-results'); if (v !== null && /^\s*mx\.google\.com\s*(?:;|\()/i.test(v)) authIdx.push(i); });
  const duplicateAuthResults = authIdx.length > 1;
  const none = { dkimAligned: false, duplicateAuthResults, listMail };
  const top = authIdx[0];
  if (top === undefined) return none;
  // S4: Gmail writes its header above every Received line a server outside Google stamped. One below such a line is the sender's.
  const firstForeign = lines.findIndex((l) => { const v = headerValue(l, 'received'); return v !== null && !googleStamped(v); });
  if (firstForeign >= 0 && firstForeign < top) return { ...none, unknown: true };
  // The RAW From must be the address the search named (the connector's `sender`), or nothing here speaks for it.
  const fromLine = lines.map((l) => headerValue(l, 'from')).filter((v): v is string => v !== null);
  const rawFrom = fromLine.length === 1 ? addressOf(fromLine[0]) : null;
  if (rawFrom !== fromAddress) return { ...none, unknown: true };
  const ar = authResults(headerValue(lines[top]!, 'authentication-results')!);
  if (!ar || ar.authservId !== 'mx.google.com') return { ...none, unknown: true };
  const fromDomain = domainOf(fromAddress);
  let signedBy: string | undefined;
  for (const r of ar.results) {
    if (r.method !== 'dkim' || r.result !== 'pass') continue;
    const d = propDomain(r.props['header.d']) ?? propDomain(r.props['header.i']);
    if (d && aligned(fromDomain, d)) { signedBy = d; break; }
  }
  const dmarc = ar.results.some((r) => r.method === 'dmarc' && r.result === 'pass' && propDomain(r.props['header.from']) === fromDomain);
  return { ...(signedBy ? { signedBy } : {}), dkimAligned: signedBy !== undefined && dmarc, duplicateAuthResults, listMail };
}

/**
 * Lines that open quoted earlier mail, by mail program and language (review of #13039, S3). An attribution line ("On … wrote:")
 * in English, French, German, Spanish, Japanese and Chinese, which Gmail and Apple Mail may wrap onto two lines; a forward's
 * banner; Outlook's separator lines. Outlook's header block (From:/Sent:/To:/Subject:) is found by `outlookBlockAt`.
 */
const ATTRIBUTION: readonly RegExp[] = [
  /^On .{4,300} wrote:\s*$/,
  /^Le .{4,300} a écrit\s?:\s*$/,
  /^Am .{4,300} schrieb .{0,200}:\s*$/,
  /^El .{4,300} escribió\s?:\s*$/,
  /^.{2,300}(?:に|で).{0,200}(?:が|は)書きました\s?[:：]\s*$/,
  /^.{2,300}(?:写道|寫道)\s?[:：]\s*$/,
  // Gmail in Japanese: "2026年12月18日(木) 9:00 Name <a@b>:"; Apple Mail in Japanese: "…、Name <a@b>のメール:".
  /^\d{4}年\d{1,2}月\d{1,2}日.{0,300}<[^<>\s]+@[^<>\s]+>\s?[:：]\s*$/,
  /^.{2,300}<[^<>\s]+@[^<>\s]+>\s?のメール\s?[:：]\s*$/,
];
const BANNER: readonly RegExp[] = [
  /^-{2,}\s*(?:Original Message|Message d'origine|Ursprüngliche Nachricht|Mensaje original|元のメッセージ|原始邮件|原始郵件)\s*-{2,}$/i,
  /^-{3,}\s*(?:Forwarded message|Message transféré|Weitergeleitete Nachricht|Mensaje reenviado|転送されたメッセージ|转发的邮件|轉寄的郵件)\s*-{3,}$/i,
  /^Begin forwarded message:\s*$/i,
  /^_{10,}\s*$/,
];
const OUTLOOK_FROM = /^\*?(?:From|De|Von|Van|Da|差出人|发件人|寄件者|Remitente)\s?\*?\s?[:：]\s*\S/;
const OUTLOOK_NEXT = /^\*?(?:Sent|Date|To|Subject|Cc|Envoyé|À|Objet|Gesendet|An|Betreff|Enviado|Para|Asunto|Fecha|送信日時|宛先|件名|发送时间|收件人|主题|日期|寄件日期|收件者|主旨)\s?\*?\s?[:：]/;
/** An Outlook header block starts here: a From: line followed, within the next four lines, by two of Sent/To/Subject/Date. */
function outlookBlockAt(lines: readonly string[], i: number): boolean {
  if (!OUTLOOK_FROM.test(lines[i]!.trim())) return false;
  return lines.slice(i + 1, i + 5).filter((l) => OUTLOOK_NEXT.test(l.trim())).length >= 2;
}

/** A reply's own text: up to the quoted earlier mail (attribution, forward banner, Outlook block, the `>` lines), cut by code. */
export function ownText(plain: string): string {
  const lines = plain.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();
    const wrapped = i + 1 < lines.length ? `${t} ${lines[i + 1]!.trim()}` : t;
    if (ATTRIBUTION.some((re) => re.test(t) || re.test(wrapped))) break;
    if (BANNER.some((re) => re.test(t))) break;
    if (outlookBlockAt(lines, i)) break;
    if (/^>/.test(line) && out.some((l) => l.trim() !== '')) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

export interface ThreadRead {
  readonly item: RawItem;
  /** The newest message's id: the one whose RAW headers give the sender result. */
  readonly newestId: string;
  readonly from: string;
}

/**
 * One thread's item, from a `get_thread` answer (PLAIN_TEXT): the newest message, if another person wrote it. The body is
 * the subject and that message's own text; the deep link its `viewUrl`. `check` is the RAW header read for that message,
 * when Gmail gave one (undefined: not read or refused; the sender is then unverified).
 */
export function parseThread(text: string, want: SearchHit, ctx: EmailContext, check?: SenderCheck): ThreadRead | { skip: EmailSkip } {
  const j = json(text);
  if (j === undefined) return { skip: looksTruncated(text) ? 'too_large' : 'bad_json' };
  if (!isObj(j)) return { skip: 'bad_shape' };
  const tid = str(j['id']);
  if (tid !== undefined && tid !== want.threadId) return { skip: 'thread_mismatch' };
  const msgs = Array.isArray(j['messages']) ? j['messages'] : null;
  if (!msgs) return { skip: 'bad_shape' };
  if (!msgs.length) return { skip: 'no_messages' };
  const objs = msgs.filter(isObj);
  if (objs.length !== msgs.length) return { skip: 'bad_shape' };
  // The newest is the last (Gmail lists a thread oldest first); it must be the one the search named.
  const m = objs[objs.length - 1]!;
  const mid = str(m['id']);
  if (!mid || !MESSAGE_ID.test(mid)) return { skip: 'bad_id' };
  if (mid !== want.newestId) return { skip: 'thread_mismatch' };
  const from = addressOf(m['sender']);
  if (!from) return { skip: 'no_sender' };
  if (from !== want.newestSender) return { skip: 'thread_mismatch' };
  // His own address in the inbox: his only when Gmail's DKIM and DMARC align it; otherwise it is read as a stranger's mail
  // (a spoof shows as not-aligned; review of #13039).
  if (ctx.selfAddresses.some((a) => a.toLowerCase() === from) && check?.dkimAligned === true && check.unknown !== true && !check.duplicateAuthResults) return { skip: 'self_last' };
  const labels = labelsOf(m);
  if (!labels.includes('INBOX')) return { skip: 'not_inbox' };
  const link = gmailLink(m['viewUrl']) ?? gmailLink(j['viewUrl']);
  if (!link) return { skip: 'no_link' };
  const subject = (str(m['subject']) ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  const own = ownText(str(m['plaintextBody']) ?? '').slice(0, EMAIL_BODY_MAX);
  if (!own && !subject) return { skip: 'empty_body' };
  const body = subject ? `Subject: ${subject}\n\n${own}`.trimEnd() : own;
  const category = Object.entries(BULK_CATEGORIES).find(([l]) => labels.includes(l))?.[1];
  const listMail = check?.listMail === true;
  const name = displayNameOf(m, from);
  const receivedAt = dateOf(m['date']);
  const fields: Record<string, string> = {
    'sender-check': check === undefined || check.unknown === true ? 'unknown' : check.dkimAligned && !check.duplicateAuthResults ? 'aligned' : 'not-aligned',
    'list-mail': check === undefined ? 'unknown' : listMail ? 'yes' : 'no',
    ...(category ? { category } : {}),
  };
  const item: RawItem = {
    kind: 'message',
    externalRef: `thread:${want.threadId}`,
    body,
    party: { address: from, ...(name ? { name } : {}) },
    deepLink: link,
    threadRef: `thread:${want.threadId}`,
    ...(receivedAt ? { receivedAt } : {}),
    // R8: Gmail's bulk categories and list headers are not a person writing; everything else is treated as one.
    personWritten: !category && !listMail,
    // A new message changes the item; its subject and text are the body, so the default hash (the whole body) holds.
    fields,
  };
  return { item, newestId: mid, from };
}

/** Whether a field set is the email pack's (keys and closed values): the edge sends no other email field. */
export const EMAIL_FIELD_VALUES: Readonly<Record<string, readonly string[]>> = {
  'sender-check': ['aligned', 'not-aligned', 'unknown'],
  'list-mail': ['yes', 'no', 'unknown'],
  category: Object.values(BULK_CATEGORIES),
};
