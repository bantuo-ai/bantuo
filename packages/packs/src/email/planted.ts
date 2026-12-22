import type { EmailContext } from './parse.ts';

/**
 * The email pack's planted development set: synthetic Gmail connector answers in the tools' documented field names, every
 * address, name, id and text made up (example.org / example.net / example.com are reserved names). Public; never counts
 * (design unit 9). The edge's tests use it too.
 */

export const PLANTED_EMAIL_SELF: EmailContext = { selfAddresses: ['owner@example.org'] };

const link = (id: string) => `https://mail.google.com/mail/u/0/#inbox/${id}`;

/** Ids, by what each thread is for. */
export const PLANTED_EMAIL_IDS = {
  person: { thread: 'thrPerson01', newest: 'msgPerson02', older: 'msgPerson01' },
  newsletter: { thread: 'thrNews01', newest: 'msgNews01' },
  mine: { thread: 'thrMine01', newest: 'msgMine02' },
  archived: { thread: 'thrArch01', newest: 'msgArch01' },
} as const;

const msg = (o: Record<string, unknown>) => ({ toRecipients: ['owner@example.org'], ...o });

/** A `search_threads` answer (THREAD_VIEW_SUMMARY): one message per thread, the newest. */
export function plantedSearch(): string {
  const P = PLANTED_EMAIL_IDS;
  return JSON.stringify({
    threads: [
      { id: P.person.thread, messageCount: 2, viewUrl: link(P.person.thread), messages: [msg({ id: P.person.newest, sender: 'Ada Example <ada@example.net>', date: '2026-12-19T09:00:00Z', labelIds: ['INBOX', 'UNREAD'], subject: 'Re: the pilot' })] },
      { id: P.newsletter.thread, messageCount: 1, messages: [msg({ id: P.newsletter.newest, sender: 'news@example.com', date: '2026-12-19T08:00:00Z', labelIds: ['INBOX', 'CATEGORY_UPDATES'] })] },
      { id: P.mine.thread, messageCount: 2, messages: [msg({ id: P.mine.newest, sender: 'Owner <owner@example.org>', date: '2026-12-19T07:00:00Z', labelIds: ['SENT'] })] },
      { id: P.archived.thread, messageCount: 1, messages: [msg({ id: P.archived.newest, sender: 'bob@example.net', date: '2026-12-18T07:00:00Z', labelIds: ['IMPORTANT'] })] },
    ],
  });
}

/** A `get_thread` answer (PLAIN_TEXT) for the person's thread: his message, then theirs (oldest first). */
export function plantedPersonThread(newestText = 'Thanks for the call. Could you send the pilot terms by Friday?\n\nOn Thu, Dec 18, 2026 at 9:00 AM Owner <owner@example.org> wrote:\n> Happy to talk.'): string {
  const P = PLANTED_EMAIL_IDS.person;
  return JSON.stringify({
    id: P.thread, viewUrl: link(P.thread),
    messages: [
      msg({ id: P.older, sender: 'Owner <owner@example.org>', date: '2026-12-18T17:00:00Z', labelIds: ['SENT'], subject: 'The pilot', plaintextBody: 'Happy to talk.' }),
      { id: P.newest, sender: 'Ada Example <ada@example.net>', addressDisplayNames: { 'ada@example.net': 'Ada Example' }, toRecipients: ['owner@example.org'], date: '2026-12-19T09:00:00Z', labelIds: ['INBOX', 'UNREAD'], subject: 'Re: the pilot', plaintextBody: newestText, viewUrl: link(P.newest) },
    ],
  });
}

/**
 * A RAW `get_message` answer in the order Gmail writes one: Google's own Received lines, then its Authentication-Results
 * (DKIM for the From domain and DMARC for it pass), then the sender's own headers (its Received line, From, Subject).
 * Options: another DKIM domain, no DMARC pass, list headers, a forged mx.google.com header in the sender's part, Gmail's
 * header put below the sender's Received line (S4), another From, and a raw Authentication-Results value.
 */
export function plantedRaw(o: { dkimDomain?: string; dmarc?: boolean; listMail?: boolean; forgedBelow?: boolean; authBelowForeign?: boolean; from?: string; auth?: string } = {}): string {
  const d = o.dkimDomain ?? 'example.net';
  const auth = o.auth ?? `mx.google.com;\r\n       dkim=pass header.i=@${d} header.s=s1 header.b=abc;\r\n       spf=pass (google.com: domain of ada@example.net designates 192.0.2.1 as permitted sender) smtp.mailfrom=ada@example.net;\r\n       dmarc=${o.dmarc === false ? 'fail' : 'pass'} (p=REJECT sp=REJECT dis=NONE) header.from=example.net`;
  const authLine = `Authentication-Results: ${auth}`;
  const foreign = 'Received: from mail.example.net (mail.example.net. [192.0.2.1]) by mail2.example.net with ESMTP id abc';
  const lines = [
    'Delivered-To: owner@example.org',
    'Received: by 2002:a05:6a10:1234:b0:5a1:1234:5678 with SMTP id abc123;\r\n        Thu, 19 Dec 2026 01:00:00 -0800 (PST)',
    'Received: from mail.example.net (mail.example.net. [192.0.2.1])\r\n        by mx.google.com with ESMTPS id xyz\r\n        for <owner@example.org>;',
    ...(o.authBelowForeign ? [foreign, authLine] : [authLine, foreign]),
    ...(o.forgedBelow ? ['Authentication-Results: mx.google.com; dkim=pass header.d=example.net; dmarc=pass header.from=example.net'] : []),
    ...(o.listMail ? ['List-Unsubscribe: <https://example.net/u>'] : []),
    `From: ${o.from ?? 'Ada Example <ada@example.net>'}`,
    'Subject: Re: the pilot',
    '',
    'Thanks for the call.',
  ];
  return JSON.stringify({ id: PLANTED_EMAIL_IDS.person.newest, raw: Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url') });
}
