import { describe, expect, it } from 'vitest';
import { genesisHash, link } from '../src/chain.ts';
import { EVENTS, type EventType } from '../src/events.ts';
import { actionOf, applyEvent, checkOutcome, emptyState, foldAll, FOLD_NAMES } from '../src/folds/index.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type ChainedEvent, type EventRecord } from '../src/record.ts';
import { holdKeyN, idem } from '../src/idempotency.ts';
import { actHash, Act } from '../src/act.ts';
import { CAPS, DEFAULT_DUE_DAYS, ItemDigest, kindQueueSpec, manifestHash, NEED_MORE, PackManifest } from '../src/wire.ts';
import {
  ACT, ACT_HASH, CARD, CONTENT_2, HOLD, HOLD_2, ITEM, MANIFEST, MANIFEST_HASH, PERSON, RULING, SEAT, story, t3Story,
} from './fixtures.ts';

/** T3's core additions (roadmap P1): holds released, cards, checks, the re-hold key, answer sets, the excerpt. */

function chain(recs: EventRecord[]): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return recs.map((r, i) => {
    const ev = link(prev, r, i + 1);
    prev = ev.hash;
    return ev;
  });
}

const t3 = t3Story();
const T2_LEN = story().length;
/** The T3 event of a type (the first one). */
const ev = (type: string): EventRecord => t3.find((r) => r.type === type && t3.indexOf(r) >= T2_LEN)!;
const idx = (type: string) => t3.indexOf(ev(type));
/** The story up to (not including) the event of a type, then `rec` in its place. */
const upTo = (type: string, rec: EventRecord) => [...t3.slice(0, idx(type)), rec];
const foldsOk = (recs: EventRecord[]) => foldAll(chain(recs));

const T3_TYPES: EventType[] = [
  'hold.released', 'card.opened', 'card.updated', 'card.acted', 'card.deferred', 'card.declined', 'card.expired',
  'check.answered', 'check.reread', 'miss.confirmed',
];

describe('P1.1 payloads', () => {
  it('every T3 type is defined and its payload lints clean (no free strings: content stays in the content part)', () => {
    for (const t of T3_TYPES) {
      expect(EVENTS[t].payload, t).not.toBeNull();
      expect(lintPayloadSchema(EVENTS[t].payload!), t).toEqual([]);
    }
  });

  it('only card.acted may carry content (the person\'s note); every other T3 event carries none', () => {
    for (const t of T3_TYPES) expect(EVENTS[t].content, t).toBe(t === 'card.acted' ? 'optional' : 'none');
  });

  it('who writes what: the person answers, re-reads, releases and marks; the plane opens, updates and expires', () => {
    expect(EVENTS['hold.released'].actors).toEqual(['person']);
    expect(EVENTS['check.answered'].actors).toEqual(['person']);
    expect(EVENTS['check.reread'].actors).toEqual(['person']);
    for (const t of ['card.acted', 'card.deferred', 'card.declined'] as const) expect(EVENTS[t].actors).toEqual(['person']);
    for (const t of ['card.opened', 'card.updated', 'card.expired'] as const) expect(EVENTS[t].actors).toEqual(['plane']);
  });

  it('the T3 story validates event by event and folds', () => {
    for (const r of t3) expect(() => validateEvent(r)).not.toThrow();
    expect(() => foldsOk(t3)).not.toThrow();
  });

  it('a free-text answer in a payload is refused (the lint and the strict schema both hold the line)', () => {
    const a = ev('check.answered');
    expect(() => validateEvent({ ...a, payload: { ...a.payload, note: 'he is a recruiter' } })).toThrow(expect.objectContaining({ code: 'BAD_PAYLOAD' }));
    expect(() => validateEvent({ ...a, payload: { ...a.payload, answer: 'Accept, he is a builder' } })).toThrow(expect.objectContaining({ code: 'BAD_PAYLOAD' }));
  });

  it('a reread pick outside the four is refused', () => {
    const r = ev('check.reread');
    expect(() => validateEvent({ ...r, payload: { ...r.payload, pick: 'unsure' } })).toThrow(expect.objectContaining({ code: 'BAD_PAYLOAD' }));
  });
});

describe('P1.5 sabotage: who may write', () => {
  it('I4: a seat writing check.answered is refused', () => {
    expect(() => validateEvent({ ...ev('check.answered'), actor_kind: 'seat', actor_id: SEAT })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...ev('check.answered'), actor_kind: 'plane', actor_id: 'plane:checks' })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
  });

  it('hold.released from a seat (or the plane) is refused', () => {
    for (const [actor_kind, actor_id] of [['seat', SEAT], ['plane', 'plane:holds']] as const) {
      expect(() => validateEvent({ ...ev('hold.released'), actor_kind, actor_id })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    }
  });

  it('a seat may not re-read, mark, defer or decline a card', () => {
    for (const t of ['check.reread', 'card.acted'] as const) {
      expect(() => validateEvent({ ...ev(t), actor_kind: 'seat', actor_id: SEAT })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    }
  });

  it('a person event written under another person\'s id is refused by the fold', () => {
    const other = '9f1c3a52-8d0e-4b7a-9c1e-2f4d5a6b7c8d';
    expect(() => foldsOk(upTo('check.answered', { ...ev('check.answered'), actor_id: other }))).toThrow(/another person/);
  });
});

describe('P1.2 the hold fold gains released; P1.3 the re-hold key', () => {
  it('release closes the hold; a re-hold after release is accepted under its new key and counts as hold 2', () => {
    const st = foldsOk(t3);
    expect(st.holds[ITEM]).toMatchObject({ holdId: HOLD_2, n: 2, open: true, releasedSeq: null, reason: 'trigger' });
    const afterRelease = foldsOk(t3.slice(0, idx('hold.released') + 1));
    expect(afterRelease.holds[ITEM]).toMatchObject({ holdId: HOLD, n: 1, open: false, releasedSeq: idx('hold.released') + 1 });
  });

  it('T2\'s key `hold:<itemId>` reads as the first hold; `hold:<itemId>:1` too', () => {
    expect(holdKeyN(`hold:${ITEM}`, ITEM)).toBe(1);
    expect(holdKeyN(`hold:${ITEM}:1`, ITEM)).toBe(1);
    expect(holdKeyN(`hold:${ITEM}:12`, ITEM)).toBe(12);
    for (const bad of [`hold:${ITEM}:0`, `hold:${ITEM}:01`, `hold:${ITEM}:x`, `hold:${HOLD}`, `hold:${ITEM}:1:2`]) expect(holdKeyN(bad, ITEM)).toBeNull();
  });

  it('sabotage: a re-hold under the first hold\'s key is refused (the key must name hold n)', () => {
    const rehold = t3.at(-1)!;
    expect(() => foldsOk([...t3.slice(0, -1), { ...rehold, idempotency_key: `hold:${ITEM}` }])).toThrow(/does not name hold 2/);
    expect(() => foldsOk([...t3.slice(0, -1), { ...rehold, idempotency_key: idem.hold(ITEM, 3) }])).toThrow(/does not name hold 2/);
  });

  it('sabotage: a re-hold while the first hold is still open is refused', () => {
    const rehold = t3.at(-1)!;
    expect(() => foldsOk([...story(), rehold])).toThrow(/already held/);
  });

  it('sabotage: releasing a hold that is not the item\'s, or one already released, is refused', () => {
    const rel = ev('hold.released');
    expect(() => foldsOk(upTo('hold.released', { ...rel, payload: { ...rel.payload, holdId: HOLD_2 } }))).toThrow(/not item/);
    expect(() => foldsOk([...t3.slice(0, idx('hold.released') + 1), { ...rel, idempotency_key: 'release:again' }])).toThrow(/already released/);
    expect(() => foldsOk([story()[0]!, story()[2]!, rel])).toThrow(/not item/);
  });

  it('applyEvent and foldAll agree on the release', () => {
    const evs = chain(t3.slice(0, idx('hold.released') + 1));
    const before = foldAll(evs.slice(0, -1));
    expect(applyEvent(before, evs.at(-1)!).holds).toEqual(foldAll(evs).holds);
  });
});

describe('P1.2 the card and check folds', () => {
  it('folds the story: the card is done with the person\'s action; the check missed, was re-read, and the miss confirmed', () => {
    const st = foldsOk(t3);
    expect(FOLD_NAMES).toEqual(expect.arrayContaining(['cards', 'checks']));
    expect(st.cards[CARD]).toMatchObject({ state: 'done', action: 'accept', held: false, holdId: null, rulingId: RULING, updates: 1, n: 1 });
    expect(st.checks[RULING]).toMatchObject({ outcome: 'mismatch', pick: 'one-off', missConfirmed: true, decisionType: 'linkedin.invite.ignore' });
  });

  it('P1.5 sabotage: a card answer on an unknown card is refused', () => {
    const a = ev('check.answered');
    const unknown = '00000000-0000-4000-8000-000000000000';
    expect(() => foldsOk(upTo('check.answered', { ...a, payload: { ...a.payload, cardId: unknown } }))).toThrow(/unknown card/);
  });

  it('sabotage: an answer while the card is still held is refused (release first)', () => {
    const a = ev('check.answered');
    expect(() => foldsOk([...t3.slice(0, idx('card.opened') + 1), a])).toThrow(/held/);
  });

  it('sabotage: a second answer to the same ruling is refused', () => {
    const a = ev('check.answered');
    expect(() => foldsOk([...t3.slice(0, idx('check.answered') + 1), { ...a, idempotency_key: 'check:again' }])).toThrow(/already answered/);
  });

  it('sabotage: an answer whose outcome is not the ruling\'s is refused (the fold recomputes it)', () => {
    const a = ev('check.answered');
    expect(() => foldsOk(upTo('check.answered', { ...a, payload: { ...a.payload, outcome: 'match' } }))).toThrow(/outcome/);
  });

  it('sabotage: an answer about another ruling than the card\'s is refused', () => {
    const a = ev('check.answered');
    expect(() => foldsOk(upTo('check.answered', { ...a, payload: { ...a.payload, rulingId: CONTENT_2 } }))).toThrow(/does not ask about/);
  });

  it('sabotage (R3): a miss before its re-read is refused; a label-wrong re-read is never a miss', () => {
    const m = ev('miss.confirmed');
    expect(() => foldsOk(upTo('check.reread', m))).toThrow(/before its re-read/);
    const r = ev('check.reread');
    expect(() => foldsOk([...t3.slice(0, idx('check.reread')), { ...r, payload: { ...r.payload, pick: 'label-wrong' } }, m])).toThrow(/label-wrong/);
  });

  it('sabotage: re-reading a check that is not a mismatch is refused', () => {
    const a = ev('check.answered');
    const matched = { ...a, payload: { ...a.payload, answer: 'ignore', answerAction: 'ignore', outcome: 'match' } };
    expect(() => foldsOk([...t3.slice(0, idx('check.answered')), matched, ev('check.reread')])).toThrow(/only a mismatch/);
  });

  it('sabotage (R5): done before the blind answer is refused; (R3) done on a mismatch before its re-read is refused', () => {
    const done = ev('card.acted');
    expect(() => foldsOk(upTo('check.answered', done))).toThrow(/before its blind answer/);
    expect(() => foldsOk(upTo('check.reread', done))).toThrow(/before its re-read/);
  });

  it('sabotage: done with a `proposed` flag the ruling does not give is refused', () => {
    const done = ev('card.acted');
    expect(() => foldsOk(upTo('card.acted', { ...done, payload: { ...done.payload, proposed: true } }))).toThrow(/proposed/);
  });

  it('a closed card refuses every further act', () => {
    const later = { ...ev('card.acted'), at: t3.at(-1)!.at, type: 'card.declined', idempotency_key: 'card-no:x', payload: { cardId: CARD, itemId: ITEM } };
    expect(() => foldsOk([...t3, later])).toThrow(/is done/);
  });

  it('a card opens only for its item\'s kind, a live ruling of its item, or the item\'s open hold, under key card:<item>:<n>', () => {
    const o = ev('card.opened');
    const base = t3.slice(0, idx('card.opened'));
    expect(() => foldsOk([...base, { ...o, payload: { ...o.payload, kind: 'dm' } }])).toThrow(/kind/);
    expect(() => foldsOk([...base, { ...o, payload: { ...o.payload, holdId: HOLD_2 } }])).toThrow(/open hold/);
    expect(() => foldsOk([...base, { ...o, payload: { ...o.payload, held: false } }])).toThrow(/exactly when/);
    expect(() => foldsOk([...base, { ...o, payload: { ...o.payload, rulingId: null, held: false, holdId: null } }])).toThrow(/for a ruling or a hold/);
    expect(() => foldsOk([...base, { ...o, idempotency_key: idem.cardOpened(ITEM, 2) }])).toThrow(/card key/);
    expect(() => foldsOk([...base, { ...o, payload: { ...o.payload, dueAt: '2026-12-01T00:00:00Z' } }])).toThrow(/due after/);
  });
});

describe('Later, No and expiry (D3)', () => {
  /** The story to the release (the card is open, unheld, unanswered), then `recs`. */
  const open = () => t3.slice(0, idx('card.updated') + 1);
  const later = (until: string | null, parks: boolean, k: number, at = '2026-12-03T00:00:00Z'): EventRecord => ({
    person_id: PERSON, type: 'card.deferred', actor_kind: 'person', actor_id: PERSON, at, idempotency_key: idem.cardDeferred(CARD, k),
    payload: { cardId: CARD, itemId: ITEM, until, parks }, content_hash: null,
  });
  const expire = (checkDropped: boolean, at = '2026-12-16T09:00:00Z'): EventRecord => ({
    person_id: PERSON, type: 'card.expired', actor_kind: 'plane', actor_id: 'plane:cards', at, idempotency_key: idem.cardExpired(CARD),
    payload: { cardId: CARD, itemId: ITEM, rulingId: RULING, checkDropped }, content_hash: null,
  });

  it('a first Later defers to a day no later than the due date; a second parks; a third is refused', () => {
    const st = foldsOk([...open(), later('2026-12-10T09:00:00Z', false, 1), later(null, true, 2)]);
    expect(st.cards[CARD]).toMatchObject({ state: 'parked', laters: 2, deferredUntil: null });
    expect(() => foldsOk([...open(), later('2026-12-10T09:00:00Z', false, 1), later(null, true, 2), later(null, true, 3)])).toThrow(/already parked/);
  });

  it('sabotage: Later past the due date, or in the past, is refused; a first Later cannot park', () => {
    expect(() => foldsOk([...open(), later('2026-12-17T09:00:00Z', false, 1)])).toThrow(/due date/);
    expect(() => foldsOk([...open(), later('2026-12-02T09:00:00Z', false, 1)])).toThrow(/after now/);
    expect(() => foldsOk([...open(), later(null, true, 1)])).toThrow(/first Later/);
  });

  it('D3: silence past the due date expires the card; an unanswered blind check is dropped, never agreement', () => {
    const st = foldsOk([...open(), expire(true)]);
    expect(st.cards[CARD]!.state).toBe('expired');
    expect(st.checks).toEqual({});
  });

  it('a parked card still expires on its due date', () => {
    const st = foldsOk([...open(), later('2026-12-10T09:00:00Z', false, 1), later(null, true, 2), expire(true)]);
    expect(st.cards[CARD]!.state).toBe('expired');
  });

  it('sabotage: expiry before the due date, or a checkDropped that does not match, is refused', () => {
    expect(() => foldsOk([...open(), expire(true, '2026-12-15T09:00:00Z')])).toThrow(/before its due date/);
    expect(() => foldsOk([...open(), expire(false)])).toThrow(/checkDropped/);
    expect(() => foldsOk([...t3.slice(0, idx('check.answered') + 1), expire(true)])).toThrow(/checkDropped/);
  });
});

describe('check outcomes: only a would-be settle is scored', () => {
  it('match and mismatch against the settle\'s action; everything else unscored', () => {
    expect(actionOf('linkedin.invite.ignore')).toBe('ignore');
    expect(checkOutcome('settle', 'linkedin.invite.ignore', 'ignore')).toBe('match');
    expect(checkOutcome('settle', 'linkedin.invite.ignore', 'accept')).toBe('mismatch');
    expect(checkOutcome('settle', 'linkedin.invite.ignore', null)).toBe('unscored');
    for (const a of ['needs-you', 'your-call', 'null']) expect(checkOutcome(a, 'linkedin.invite.ignore', 'ignore')).toBe('unscored');
  });
});

describe('P1.4 the manifest: answer sets and due periods; the excerpt', () => {
  const withAnswers: PackManifest = {
    ...MANIFEST,
    kinds: [
      { kind: 'invite', actions: MANIFEST.kinds[0]!.actions,
        answers: [{ answer: 'accept', action: 'accept' }, { answer: 'ignore', action: 'ignore' }, { answer: 'your-call' }, { answer: 'need-more' }], dueDays: 14 },
      MANIFEST.kinds[1]!,
    ],
  };

  it('a T2 manifest (no answers) still parses and keeps its hash', () => {
    expect(PackManifest.parse(MANIFEST)).toEqual(MANIFEST);
    expect(manifestHash(PackManifest.parse(MANIFEST))).toBe(MANIFEST_HASH);
  });

  it('a kind may declare its answers and due period; the spec reads them', () => {
    const m = PackManifest.parse(withAnswers);
    expect(kindQueueSpec(m, 'invite')).toEqual({ answers: withAnswers.kinds[0]!.answers, dueDays: 14, declared: true });
  });

  it('a kind without them falls back to its actions plus need-more, due in the default period', () => {
    expect(kindQueueSpec(MANIFEST, 'dm')).toEqual({ answers: [{ answer: 'archive', action: 'archive' }, { answer: NEED_MORE }], dueDays: DEFAULT_DUE_DAYS, declared: false });
    expect(kindQueueSpec(MANIFEST, 'comment')).toBeNull();
  });

  it('sabotage: answers without a due period, an answer naming an unknown action, a duplicate answer, a free-text answer and an out-of-range period are refused', () => {
    const k = withAnswers.kinds[0]!;
    const bad = (kind: Record<string, unknown>) => PackManifest.safeParse({ ...withAnswers, kinds: [kind] }).success;
    expect(bad({ ...k, dueDays: undefined })).toBe(false);
    expect(bad({ ...k, answers: undefined })).toBe(false);
    expect(bad({ ...k, answers: [{ answer: 'reply', action: 'reply' }, { answer: 'need-more' }] })).toBe(false);
    expect(bad({ ...k, answers: [{ answer: 'accept' }, { answer: 'accept' }] })).toBe(false);
    expect(bad({ ...k, answers: [{ answer: 'Accept him' }, { answer: 'need-more' }] })).toBe(false);
    expect(bad({ ...k, dueDays: 0 })).toBe(false);
    expect(bad({ ...k, dueDays: CAPS.dueDaysMax + 1 })).toBe(false);
    expect(bad(k)).toBe(true);
  });

  it('the excerpt is optional on a digest and capped at CAPS.excerpt (280)', () => {
    const d = {
      channel: 'linkedin', kind: 'invite', manifestHash: MANIFEST_HASH, externalRef: 'urn:li:invitation:1',
      deepLink: 'https://www.linkedin.com/mynetwork/invitation-manager/', contentHash: CONTENT_2, party: {},
      receivedAt: '2026-12-01T08:55:00Z', triggerHits: [], firstOfKind: false, personWritten: false, spans: [],
    };
    expect(CAPS.excerpt).toBe(280);
    expect(ItemDigest.safeParse(d).success).toBe(true);
    expect(ItemDigest.safeParse({ ...d, excerpt: 'x'.repeat(280) }).success).toBe(true);
    expect(ItemDigest.safeParse({ ...d, excerpt: 'x'.repeat(281) }).success).toBe(false);
    expect(ItemDigest.safeParse({ ...d, excerpt: '' }).success).toBe(false);
  });
});

describe('the act and its hash', () => {
  it('the hash changes with every field of the act', () => {
    expect(actHash(Act.parse(ACT))).toBe(ACT_HASH);
    const variants: Array<Extract<Act, { type: 'hold.release' }>> = [
      { ...ACT, ids: { ...ACT.ids, holdId: HOLD_2 } }, { ...ACT, ids: { ...ACT.ids, itemId: CARD } },
      { ...ACT, person: SEAT }, { ...ACT, nonce: CONTENT_2 }, { ...ACT, expiresAt: '2026-12-02T09:16:00Z' },
    ];
    for (const v of variants) expect(actHash(v)).not.toBe(ACT_HASH);
  });

  it('a passkey removal names exactly one credential, and its ids cannot be a hold\'s', () => {
    const rm = { type: 'passkey.remove', ids: { credentialId: 'AbC_-1' }, person: PERSON, nonce: CONTENT_2, expiresAt: '2026-12-02T09:15:00Z' };
    expect(Act.safeParse(rm).success).toBe(true);
    expect(Act.safeParse({ ...rm, ids: { holdId: HOLD, itemId: ITEM } }).success).toBe(false);
    expect(Act.safeParse({ ...ACT, ids: { credentialId: 'AbC_-1' } }).success).toBe(false);
    expect(Act.safeParse({ ...rm, ids: { credentialId: 'has space' } }).success).toBe(false);
    expect(Act.safeParse({ ...rm, ids: { credentialId: 'AbC_-1', holdId: HOLD } }).success).toBe(false);
    expect(actHash(Act.parse(rm))).not.toBe(actHash(Act.parse({ ...rm, ids: { credentialId: 'AbC_-2' } })));
  });

  it('GAP-203: a passkey addition names no id, takes none, and hashes apart from a removal', () => {
    const add = { type: 'passkey.add', ids: {}, person: PERSON, nonce: CONTENT_2, expiresAt: '2026-12-02T09:15:00Z' };
    expect(Act.safeParse(add).success).toBe(true);
    expect(Act.safeParse({ ...add, ids: { credentialId: 'AbC_-1' } }).success).toBe(false);
    expect(Act.safeParse({ ...add, ids: { holdId: HOLD, itemId: ITEM } }).success).toBe(false);
    expect(actHash(Act.parse(add))).not.toBe(actHash(Act.parse({ ...add, type: 'passkey.remove', ids: { credentialId: 'AbC_-1' } })));
  });

  it('an act with extra fields or another type is refused', () => {
    expect(Act.safeParse({ ...ACT, note: 'x' }).success).toBe(false);
    expect(Act.safeParse({ ...ACT, type: 'rule.accept' }).success).toBe(false);
    expect(Act.safeParse({ ...ACT, ids: { ...ACT.ids, ruleId: HOLD } }).success).toBe(false);
  });
});

describe('emptyState', () => {
  it('has empty card and check tables', () => {
    expect(emptyState().cards).toEqual({});
    expect(emptyState().checks).toEqual({});
  });
});
