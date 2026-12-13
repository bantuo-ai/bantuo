import { describe, expect, it } from 'vitest';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { foldAll } from '../src/folds/index.ts';
import { idem } from '../src/idempotency.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { witnessRedraftDigest } from '../src/receipts.ts';
import {
  cleanChangeLine, cleanRedraftNote, isRedraftNote, Redraft, redraftContent, redraftFacts, RedraftRequest, REDRAFTS_PER_CARD_MAX,
} from '../src/redraft.ts';
import { PERSON, SEAT } from './fixtures.ts';
import { at, cardOf, chain, DM_REPLY, ev, head, holdOf, itemOf, ridOf, shown } from './p5-fixtures.ts';

/**
 * Cutover gap C6, re-draft from a note: the two events of vocabulary version 7 and the card fold's re-draft state. Every
 * test marked GUARD was run with its guard taken out on purpose and seen to fail (the sabotage table is in the PR).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const base = (): EventRecord[] => [...head(), ...shown(1, DM_REPLY)];
const plane = { person_id: PERSON, actor_kind: 'plane' as const, actor_id: 'plane:cards', content_hash: null };
const cardUpdated = (n: number, over: Record<string, unknown>, k: number, t: string): EventRecord => ({
  ...plane, type: 'card.updated', at: t, idempotency_key: idem.cardUpdated(cardOf(n), k),
  payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), held: false, holdId: null, reason: 'ruling', ...over },
});

describe('the vocabulary: draft.redraft_requested and draft.redrafted (version 7)', () => {
  it('GUARD: the request is the person\'s only, with its note as content; the answer is a seat\'s only', () => {
    expect(EVENTS['draft.redraft_requested']).toMatchObject({ group: 'drafts', actors: ['person'], content: 'required' });
    expect(EVENTS['draft.redrafted']).toMatchObject({ group: 'drafts', actors: ['seat'], content: 'optional' });
    expect(lintPayloadSchema(EVENTS['draft.redraft_requested'].payload!)).toEqual([]);
    expect(lintPayloadSchema(EVENTS['draft.redrafted'].payload!)).toEqual([]);
    const ask = ev.redraftAsk(1);
    expect(() => validateEvent({ ...ask, actor_kind: 'seat', actor_id: SEAT })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...ask, actor_kind: 'plane', actor_id: 'plane:queue' })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...ask, content_hash: null })).toThrow();
    const ans = ev.redrafted(1);
    expect(() => validateEvent({ ...ans, actor_kind: 'person', actor_id: PERSON })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
  });

  it('GUARD: the payloads hold no text: a note or a draft in the payload is refused', () => {
    expect(() => validateEvent({ ...ev.redraftAsk(1), payload: { ...ev.redraftAsk(1).payload, note: 'shorter' } })).toThrow();
    expect(() => validateEvent({ ...ev.redrafted(1), payload: { ...ev.redrafted(1).payload, draft: 'Hi' } })).toThrow();
    expect(() => validateEvent({ ...ev.redrafted(1, 1, 'rules'), payload: { ...ev.redrafted(1, 1, 'rules').payload, unsourcedMarks: 0 } })).toThrow();
    expect(() => validateEvent({ ...ev.redrafted(1, 1, 'why not') })).toThrow();
  });

  it('a log that holds either states vocabulary 7; a log without one states what it did', () => {
    expect(vocabularyVersionOf(['item.observed', 'draft.redraft_requested'])).toBe(7);
    expect(vocabularyVersionOf(['killswitch.on', 'draft.redrafted'])).toBe(7);
    expect(vocabularyVersionOf(['draft.redrafted', 'killswitch.on'])).toBe(7);
    expect(vocabularyVersionOf(['killswitch.on', 'skips.reported'])).toBe(6);
    expect(vocabularyVersionOf(['skips.reported', 'receipt.issued'])).toBe(5);
    expect(vocabularyVersionOf(['item.observed'])).toBe(1);
  });
});

describe('the card fold: one open request at a time, on the version shown, under the cap', () => {
  it('a request opens; a drafted answer moves the card one version on; a refused answer keeps it', () => {
    const s1 = fold([...base(), ev.redraftAsk(1)]);
    expect(s1.cards[cardOf(1)]!.redraft).toEqual({ version: 1, pending: true, requests: 1 });
    const s2 = fold([...base(), ev.redraftAsk(1), ev.redrafted(1)]);
    expect(s2.cards[cardOf(1)]!.redraft).toEqual({ version: 2, pending: false, requests: 1 });
    const s3 = fold([...base(), ev.redraftAsk(1), ev.redrafted(1, 1, 'rules')]);
    expect(s3.cards[cardOf(1)]!.redraft).toEqual({ version: 1, pending: false, requests: 1 });
    const s4 = fold([...base(), ev.redraftAsk(1), ev.redrafted(1), ev.redraftAsk(1, 2, at(30), 2), ev.redrafted(1, 2, 'drafted', at(40), {}, 2)]);
    expect(s4.cards[cardOf(1)]!.redraft).toEqual({ version: 3, pending: false, requests: 2 });
  });

  it('a card with no request has exactly the row it had', () => {
    expect(Object.keys(fold(base()).cards[cardOf(1)]!)).not.toContain('redraft');
  });

  it('GUARD: a second request while one waits is refused', () => {
    expect(() => fold([...base(), ev.redraftAsk(1), ev.redraftAsk(1, 1, at(11), 2)])).toThrow(/already waits/);
  });

  it('GUARD: a request on another version than the card shows is refused', () => {
    expect(() => fold([...base(), ev.redraftAsk(1, 2)])).toThrow(/shows draft 1, not 2/);
    expect(() => fold([...base(), ev.redraftAsk(1), ev.redrafted(1, 1, 'failed'), ev.redraftAsk(1, 2, at(30), 2)])).toThrow(/shows draft 1, not 2/);
  });

  it(`GUARD: at most ${REDRAFTS_PER_CARD_MAX} requests per card, made or not; each request numbered in turn`, () => {
    const recs = [...base()];
    for (let r = 1; r <= REDRAFTS_PER_CARD_MAX; r++) recs.push(ev.redraftAsk(1, 1, at(10 * r), r), ev.redrafted(1, 1, 'failed', at(10 * r + 5), {}, r));
    expect(fold(recs).cards[cardOf(1)]!.redraft).toEqual({ version: 1, pending: false, requests: REDRAFTS_PER_CARD_MAX });
    // The next request is refused by the fold.
    const next = { ...ev.redraftAsk(1, 1, at(100), REDRAFTS_PER_CARD_MAX), idempotency_key: idem.redraftRequested(cardOf(1), REDRAFTS_PER_CARD_MAX) + 'x' };
    expect(() => fold([...recs, next])).toThrow(/key|has had its 3 re-drafts/);
    expect(() => fold([...recs, { ...ev.redraftAsk(1, 1, at(100), REDRAFTS_PER_CARD_MAX) }])).toThrow(/has had its 3 re-drafts/);
    // A request that skips a number, or repeats one, is refused.
    expect(() => fold([...base(), ev.redraftAsk(1, 1, at(10), 2)])).toThrow(/this one is 1, not 2/);
    expect(() => fold([...base(), ev.redraftAsk(1, 1, at(10), 1), ev.redrafted(1, 1, 'failed', at(15), {}, 1), ev.redraftAsk(1, 1, at(20), 1)])).toThrow(/this one is 2, not 1/);
  });

  it('GUARD: an answer nobody asked for, on another version, or from another seat than it names, is refused', () => {
    expect(() => fold([...base(), ev.redrafted(1)])).toThrow(/no re-draft of version 1 \(request 1\) was asked/);
    expect(() => fold([...base(), ev.redraftAsk(1), ev.redrafted(1, 2)])).toThrow();
    expect(() => fold([...base(), ev.redraftAsk(1), ev.redrafted(1), { ...ev.redrafted(1, 1, 'drafted', at(21)), idempotency_key: 'redrafted:again' }])).toThrow();
    expect(() => fold([...base(), ev.redraftAsk(1), ev.redrafted(1, 1, 'drafted', at(20), { seatId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e' })])).toThrow(/written by/);
  });

  it('GUARD: content exactly when a draft was made', () => {
    expect(() => fold([...base(), ev.redraftAsk(1), { ...ev.redrafted(1), content_hash: null }])).toThrow(/content exactly when/);
    expect(() => fold([...base(), ev.redraftAsk(1), { ...ev.redrafted(1, 1, 'rules'), content_hash: 'a'.repeat(64) as never }])).toThrow(/content exactly when/);
  });

  it('GUARD: no request on a blind card, a closed card, a held card or a card of another ruling', () => {
    // Blind: the verdict does not show the ruling.
    const blind = [...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1, { showsRuling: false }), ev.cardOpened(1, 'dm')];
    expect(() => fold([...blind, ev.redraftAsk(1)])).toThrow(/not shown/);
    // Closed.
    expect(() => fold([...base(), ev.acted(1, 'replied', 'reply', true, at(5)), ev.redraftAsk(1)])).toThrow(/is done/);
    // Held.
    const held = [...base(), ev.hold(1, at(5)), cardUpdated(1, { held: true, holdId: holdOf(1), reason: 'held' }, 1, at(6))];
    expect(() => fold([...held, ev.redraftAsk(1)])).toThrow(/held/);
    // An answer on a card held after its request.
    expect(() => fold([...base(), ev.redraftAsk(1), ev.hold(1, at(12)), cardUpdated(1, { held: true, holdId: holdOf(1), reason: 'held' }, 1, at(13)), ev.redrafted(1)])).toThrow(/held/);
    // Another ruling.
    expect(() => fold([...base(), { ...ev.redraftAsk(1), payload: { ...ev.redraftAsk(1).payload, rulingId: ridOf(2) } }])).toThrow(/does not show ruling/);
  });

  it('a card updated to another ruling drops its re-drafts (the new ruling\'s draft is version 1)', () => {
    const recs = [...base(), ev.redraftAsk(1), ev.redrafted(1), ev.item(9, 'dm', at(25))];
    const s = fold([...recs, cardUpdated(1, {}, 1, at(26))]);
    expect(s.cards[cardOf(1)]!.redraft).toEqual({ version: 2, pending: false, requests: 1 });
  });
});

describe('the wire: a re-draft and a request', () => {
  const ok = { cardId: cardOf(1), itemId: itemOf(1), rulingId: ridOf(1), version: 1, request: 1 };

  it('GUARD: a draft exactly when the result is drafted; no parts on one that was not made', () => {
    expect(Redraft.safeParse({ ...ok, result: 'drafted', draft: 'Thanks, Tuesday works.' }).success).toBe(true);
    expect(Redraft.safeParse({ ...ok, result: 'drafted' }).success).toBe(false);
    expect(Redraft.safeParse({ ...ok, result: 'rules', draft: 'x' }).success).toBe(false);
    expect(Redraft.safeParse({ ...ok, result: 'rules', change: 'Shorter.' }).success).toBe(false);
    expect(Redraft.safeParse({ ...ok, result: 'rules' }).success).toBe(true);
  });

  it('GUARD: the draft is held to the ruling\'s draft rules (a hidden character, a mark out of range)', () => {
    const bidi = Redraft.safeParse({ ...ok, result: 'drafted', draft: 'Hi ‮there' });
    expect(bidi.success).toBe(false);
    expect(bidi.error!.issues[0]!.message).toBe('DRAFT_FORBIDDEN_CHARACTER');
    expect(Redraft.safeParse({ ...ok, result: 'drafted', draft: 'Hi', draftMarks: [{ start: 0, end: 9, source: { kind: 'none' } }] }).success).toBe(false);
  });

  it('GUARD: the change line is one line of at most 140 characters', () => {
    expect(Redraft.safeParse({ ...ok, result: 'drafted', draft: 'Hi', change: 'Shorter; dropped the second question.' }).success).toBe(true);
    expect(Redraft.safeParse({ ...ok, result: 'drafted', draft: 'Hi', change: 'two\nlines' }).success).toBe(false);
    expect(Redraft.safeParse({ ...ok, result: 'drafted', draft: 'Hi', change: 'x'.repeat(141) }).success).toBe(false);
    expect(cleanChangeLine('  two\nlines  ')).toBe('two lines');
  });

  it('GUARD: a request\'s note is one clean line of at most 280 characters', () => {
    expect(cleanRedraftNote('shorter,\n drop the second question ')).toBe('shorter, drop the second question');
    expect(isRedraftNote('shorter, drop the second question')).toBe(true);
    expect(isRedraftNote('a‮b')).toBe(false);
    expect(isRedraftNote('x'.repeat(281))).toBe(false);
    expect(RedraftRequest.safeParse({ ...ok, note: 'shorter', draft: 'Hi' }).success).toBe(true);
    expect(RedraftRequest.safeParse({ ...ok, note: 'two\nlines', draft: 'Hi' }).success).toBe(false);
  });

  it('the facts and the digest are the payload\'s, never the text', () => {
    const r = Redraft.parse({ ...ok, result: 'drafted', draft: 'Hi, 3pm works.', draftMarks: [{ start: 4, end: 7, source: { kind: 'none' } }], change: 'Shorter.' });
    expect(redraftFacts(r)).toEqual({ ...ok, result: 'drafted', unsourcedMarks: 1 });
    expect(redraftContent(r)).toEqual({ draft: 'Hi, 3pm works.', draftMarks: r.draftMarks, change: 'Shorter.' });
    const d = witnessRedraftDigest(redraftFacts(r));
    expect(witnessRedraftDigest({ ...redraftFacts(r) })).toBe(d);
    expect(witnessRedraftDigest({ ...redraftFacts(r), result: 'rules', unsourcedMarks: undefined })).not.toBe(d);
    expect(redraftContent(Redraft.parse({ ...ok, result: 'failed' }))).toBeUndefined();
  });
});
