import { PackManifest, type PackOutcome } from '@bantuo/core';

/**
 * The LinkedIn pack's manifest (T2 roadmap P4.1; T3 P4.2 adds each kind's answer set and
 * due period, design "Kinds, answers and due dates"). LinkedIn executes nothing in v1: every action
 * is `never` (the edge may rule it; the person does it by hand from the deep link) or
 * `private` (it would touch only the person's own view). Nothing is `under-name`.
 *
 * Bump `extractorVersion` when the extractor's prompt or output changes (that sends the
 * pack's decision types back to re-proving); a reader-only or parser-only fix leaves it.
 *
 * 0.2.0 (T3): the kinds and actions are 0.1.0's, unchanged, so every decision type stays
 * the same. Each kind now names the answers a card offers and its due period. An answer
 * that maps to an action is scored against a would-be settle of that action; one with no
 * action (`your-call`, `need-more`, a follower's `connect`) is recorded and never scored.
 * `connect` names no action because the pack lists none for it: the reader cannot tell a
 * connect apart from a follow-back on the followers page.
 *
 * 0.3.0 (T4 P4.1): kinds, actions and classes are 0.2.0's, unchanged, so every decision type
 * stays the same, and so does `extractorVersion`. Each kind now names its card's shape and
 * the marks a person can press once they have acted by hand:
 *   - `dm` and `comment` are `draft` cards (where it stands, what they want, a draft reply);
 *   - `invite` and `follower` are `recommendation` cards (the evidence, then a recommendation).
 * A kind with a card shape gets a SHOWN card on the plane: nothing is asked first. A mark may
 * name one of the kind's actions; `connected` names none, for the reason `connect` names none.
 * `answers` and `dueDays` stay: cards opened under 0.2.0 and the blind view use the answers,
 * and the due period dates the "no reply" outcome. Items read under 0.1.0 or 0.2.0 keep their
 * manifest, so their cards keep T3's blind flow.
 */
export const LINKEDIN_MANIFEST_0_3_0: PackManifest = PackManifest.parse({
  id: 'pack-linkedin',
  version: '0.3.0',
  channel: 'linkedin',
  extractorVersion: '0.1.0',
  // The only host a card may link to for this pack (T3 review): every deep link the pack makes is on it.
  deepLinkHosts: ['www.linkedin.com'],
  kinds: [
    {
      kind: 'invite',
      actions: [
        { action: 'accept', class: 'never' },
        { action: 'ignore', class: 'never' },
        { action: 'leave', class: 'never' },
      ],
      answers: [{ answer: 'accept', action: 'accept' }, { answer: 'ignore', action: 'ignore' }, { answer: 'your-call' }, { answer: 'need-more' }],
      // Expiry leaves the invite pending on LinkedIn: no act.
      dueDays: 14,
      card: 'recommendation',
      marks: [{ mark: 'accepted', label: 'Accepted', action: 'accept' }, { mark: 'ignored', label: 'Ignored', action: 'ignore' }],
    },
    {
      kind: 'comment',
      actions: [
        { action: 'reply', class: 'never' },
        { action: 'like', class: 'never' },
        { action: 'skip', class: 'never' },
      ],
      answers: [{ answer: 'reply', action: 'reply' }, { answer: 'like-only', action: 'like' }, { answer: 'no-reply', action: 'skip' }, { answer: 'need-more' }],
      // Expiry reads as no reply.
      dueDays: 3,
      card: 'draft',
      marks: [
        { mark: 'replied', label: 'I replied', action: 'reply' },
        { mark: 'liked-only', label: 'Liked only', action: 'like' },
        { mark: 'nothing', label: 'Nothing', action: 'skip' },
      ],
    },
    {
      kind: 'dm',
      actions: [
        { action: 'reply', class: 'never' },
        { action: 'archive', class: 'private' },
        { action: 'skip', class: 'never' },
      ],
      answers: [{ answer: 'reply', action: 'reply' }, { answer: 'no-reply', action: 'skip' }, { answer: 'need-more' }],
      dueDays: 3,
      card: 'draft',
      marks: [{ mark: 'replied', label: 'I replied', action: 'reply' }, { mark: 'not-replying', label: 'Not replying', action: 'skip' }],
    },
    {
      kind: 'follower',
      actions: [
        { action: 'follow-back', class: 'never' },
        { action: 'skip', class: 'never' },
      ],
      answers: [{ answer: 'follow-back', action: 'follow-back' }, { answer: 'connect' }, { answer: 'nothing', action: 'skip' }],
      // Expiry: nothing.
      dueDays: 14,
      card: 'recommendation',
      marks: [
        { mark: 'followed-back', label: 'Followed back', action: 'follow-back' },
        { mark: 'connected', label: 'Connected' },
        { mark: 'nothing', label: 'Nothing', action: 'skip' },
      ],
    },
  ],
});

/**
 * T4 P5 (manifest 0.4.0, spec 3.4): the outcomes a sweep can observe per kind, where each may be
 * read (its bases) and which of the kind's actions it matches. The ledger copies `actions` into
 * `outcome.observed`. `comment` declares none: comments are not observed in T4.
 *   - `dm` `replied`: read in the messaging `list` (inferred from the preview's start: recorded,
 *     never confirming) or on the `thread` (the person's own profile link: confirming);
 *   - `dm` `no-reply`, after the due date (changed 12/3 after the review of the edge's outcome
 *     step, M1): read in the messaging `list` (the row still shows the other person last:
 *     recorded, never confirming, because the row's change key is the name and the preview, so
 *     a sender who repeats their last message after the person answered makes the same row) or
 *     on the `thread` (a bound read of the conversation whose newest message is still the very
 *     message the ruling answered: confirming, the only `no-reply` that scores);
 *   - `invite` `accepted`: the inviter is on the connections page; `gone`: the invite left the
 *     invitation manager and a connections read that reaches back past it does not hold them
 *     (ignored by the person, or withdrawn by the sender: the page cannot tell them apart).
 *     `gone` matches NO action (founder's rule, 12/3, review of #11455 F7: a disappeared invite
 *     is not the person's choice). So core's `canScore` is false for it with every action: it
 *     is recorded and never scored, and an `ignore` ruling's silent check is "not observed"
 *     unless the person's own mark says what they did;
 *   - `follower` `connected`: on the connections page. It matches no action, so it is recorded
 *     and never scored, and a follower ruling is never ruled silently.
 * The followers page is not read: no `followed-back` (see the README).
 */
export const LINKEDIN_OUTCOMES: Readonly<Record<string, readonly PackOutcome[]>> = {
  dm: [
    { outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] },
    { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] },
  ],
  invite: [
    { outcome: 'accepted', bases: ['connections'], actions: ['accept'] },
    { outcome: 'gone', bases: ['connections'], actions: [] },
  ],
  follower: [
    { outcome: 'connected', bases: ['connections'], actions: [] },
  ],
};

/**
 * Manifest 0.4.0 (T4 P5): 0.3.0 with each kind's `outcomes` and nothing else changed. Kinds,
 * actions, classes, answers, due days, card shapes, marks, hosts and `extractorVersion` are
 * 0.3.0's, so every decision type is unchanged; a test strips the outcomes and gets 0.3.0's
 * pinned hash back.
 */
export const LINKEDIN_MANIFEST_0_4_0: PackManifest = PackManifest.parse({
  ...LINKEDIN_MANIFEST_0_3_0,
  version: '0.4.0',
  kinds: LINKEDIN_MANIFEST_0_3_0.kinds.map((k) => {
    const outcomes = LINKEDIN_OUTCOMES[k.kind];
    return outcomes ? { ...k, outcomes: outcomes.map((o) => ({ outcome: o.outcome, bases: [...o.bases], actions: [...o.actions] })) } : k;
  }),
});

/**
 * The manifest the pack REGISTERS: 0.4.0, since cutover piece B6 (12/10).
 *
 * Why it waited. The ledger shows a card's ruling only for a manifest on its accepted list.
 * Registering 0.4.0 before that list carried it would have turned every shown card into a
 * blind one. So 0.4.0 was defined, pinned and tested here first, and registered only in the
 * change that listed it.
 *
 * THE SWITCH, as it was made (B6). One change, together with the ledger's list and the
 * verifier's list. Every place it touched (this file is public, so it names no file of the
 * ledger, which is not):
 *   1. The ledger's accepted list of manifests carries the hash pinned below for this version
 *      (the value as re-pinned on 12/3 after review: `no-reply` by `list` and `thread`; an
 *      entry copied from before that date is stale). The two earlier versions stay listed:
 *      items read under them keep them. The verifier's own list (`verify/src/manifest-list.ts`)
 *      took the same hash in the same change, in the verifier release that was not yet
 *      published (0.18.0), so there is one verifier release. Before B6 it carried 0.2.0 and
 *      0.3.0 only, never 0.4.0: the verifier's list must never run ahead of the ledger's. A
 *      test of this package (`test/verifier-list.test.ts`) keeps it in step with the
 *      manifests defined here.
 *   2. This file: the registered manifest (the constant right below) is
 *      `LINKEDIN_MANIFEST_0_4_0`.
 *   3. This file: the pinned hash of the registered manifest (the constant named
 *      `LINKEDIN_MANIFEST_HASH`, no suffix) holds this version's value, and
 *      `LINKEDIN_MANIFEST_HASH_0_3_0` is its own literal. The earlier manifests and their
 *      hashes stay exported.
 *   4. The ledger's own tests read THIS FILE AS TEXT. They took the first quoted hash assigned
 *      to the plain hash constant AND the FIRST `version:` literal in this file. The first
 *      `version:` literal is the earlier version's (in `LINKEDIN_MANIFEST_0_3_0`, which must
 *      stay defined first), so after step 3 they would have paired the earlier version with the
 *      new hash. They now take the version from the name of the constant the registered
 *      manifest points at (the line right below), and changed in the same change (they are not
 *      in this package).
 *   5. `test/outcomes.test.ts`, the test named THE SWITCH, and `test/linkedin.test.ts` (the
 *      tests that say which version is registered and pin the registered hash).
 *   6. `README.md` of this package, the Manifest row.
 *   7. The edge needed no change for the switch itself: it registers `linkedinPack.manifest`.
 * Nothing is observed until the switches are on: the ledger's door, the edge's outcome step,
 * and for invites the edge's connections read. All are off by default.
 * Do not write a quoted version or hash literal in a comment above this point: tests that
 * read this file as text would read it.
 */
export const LINKEDIN_MANIFEST: PackManifest = LINKEDIN_MANIFEST_0_4_0;

/**
 * The manifests' hashes, pinned (D9: the plane will accept only manifests on a list shipped
 * with its release, built at S1). A test recomputes each, so any change to a manifest must
 * change its line, and the plane's list with it. `LINKEDIN_MANIFEST_HASH` is the hash of the
 * manifest the pack registers (`LINKEDIN_MANIFEST`). 0.2.0's hash stays on the plane's list:
 * items read under it keep it, and 0.3.0's stays for the same reason now that 0.4.0 is registered.
 *
 * 0.4.0's hash was re-pinned on 12/3 after the review of the edge's outcome step (M1): `dm`
 * `no-reply` now lists the bases `list` and `thread`. 0.4.0 was never registered or listed
 * under its earlier hash, so nothing read under it exists. THE SWITCH (above) took this value.
 */
export const LINKEDIN_MANIFEST_HASH_0_2_0 = '4ae41fb2d4a7b248c498be998af3d9e70f20339a926e2993d6d27caa14815bcf';
export const LINKEDIN_MANIFEST_HASH = '383e3aa2aaa7c16d131fb6b61b9afb3b58c2d3e6e5368fd4e7317631060b8761';
export const LINKEDIN_MANIFEST_HASH_0_3_0 = '01fafad02bd1d710812639b10bcdb9b1f30f407a24ff9ea90c418cdf0ae14de0';
export const LINKEDIN_MANIFEST_HASH_0_4_0: string = LINKEDIN_MANIFEST_HASH;

export const LINKEDIN_KINDS = ['invite', 'comment', 'dm', 'follower'] as const;
export type LinkedInKind = (typeof LINKEDIN_KINDS)[number];
