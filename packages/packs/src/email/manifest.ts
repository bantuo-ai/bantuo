import { PackManifest } from '@bantuo/core';

/**
 * The email pack's manifest (design: step 2b, the email kind row "reply, archive, label, leave, need more", 7 days; T5).
 * One kind, `message`: an inbox thread whose newest message is someone else's, re-observed when a new message arrives
 * (as a LinkedIn DM is one item per conversation).
 *
 * Nothing executes in this version. `reply` is under the person's name, so it is `never` (Bantuo never sends; the person
 * replies by hand from the deep link). `archive` and `label` are `private` (they touch only the person's own mailbox), as
 * the design's executor (step 10) would do them; the executor is NOT built (founder decision pending), so nothing acts on
 * either, and nothing settles before S1 anyway. `leave` is `never`: leaving mail in the inbox is no act.
 */
export const EMAIL_MANIFEST_0_1_0: PackManifest = PackManifest.parse({
  id: 'pack-email',
  version: '0.1.0',
  channel: 'email',
  extractorVersion: '0.1.0',
  // The only host a card may link to: every deep link the pack records is a Gmail `viewUrl` on it.
  deepLinkHosts: ['mail.google.com'],
  kinds: [{
    kind: 'message',
    actions: [
      { action: 'reply', class: 'never' },
      { action: 'archive', class: 'private' },
      { action: 'label', class: 'private' },
      { action: 'leave', class: 'never' },
    ],
    answers: [{ answer: 'reply', action: 'reply' }, { answer: 'archive', action: 'archive' }, { answer: 'leave', action: 'leave' }, { answer: 'need-more' }],
    dueDays: 7,
    // A recommendation card (review of #13039, #9): the evidence (the sender check among the page fields) and the ruler's
    // recommendation. Email has no drafts yet, so a draft card would always be empty.
    card: 'recommendation',
    marks: [
      { mark: 'replied', label: 'I replied', action: 'reply' },
      { mark: 'archived', label: 'I archived it', action: 'archive' },
      { mark: 'left', label: 'Leaving it', action: 'leave' },
    ],
  }],
});

export const EMAIL_MANIFEST: PackManifest = EMAIL_MANIFEST_0_1_0;
export const EMAIL_KINDS = ['message'] as const;

/**
 * The hash of 0.1.0 (`manifestHash`), pinned as a literal: the plane's list carries it and its test reads it here. A test
 * fails when it no longer matches the manifest. NOT on the verifier's list (the proof layer is frozen, as pack-x was at
 * first): it must join that list before an epoch draws email items.
 */
export const EMAIL_MANIFEST_HASH_0_1_0 = '0da9252843b5cdf2c9629f8abf44b72c59fb18be4f6621891e9d1139af0d8879';
