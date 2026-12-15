import { describe, expect, it } from 'vitest';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { foldAll } from '../src/folds/index.ts';
import { markActionsOf, measures } from '../src/folds/measures.ts';
import { patternCases } from '../src/adapt.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { idem } from '../src/idempotency.ts';
import { CARD_CLOSES_PER_POST, CardClosesPost } from '../src/wire.ts';
import { PERSON, SEAT } from './fixtures.ts';
import { at, cardOf, chain, day, ev, head, itemOf, ridOf } from './p5-fixtures.ts';
import { createHash } from 'node:crypto';
const h = (x: string) => createHash('sha256').update(x).digest('hex') as never;

/**
 * Vocabulary version 8 (12/14): `card.closed`, the PLANE's close of a card whose item the person already answered in the
 * channel by hand (the X sweep reads his own replies). It is never his verdict: no mark, no answer, no case, no count.
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const closed = (n: number, checkDropped = false, t = at(90), over: Record<string, unknown> = {}): EventRecord => ({
  person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:cards', content_hash: null, type: 'card.closed', at: t,
  idempotency_key: idem.cardClosed(cardOf(n)),
  payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), reason: 'answered-in-channel', checkDropped, seatId: SEAT, ...over },
});
/** Item n as an X item (the v8 rule: only an X item's card is closed). */
const xItem = (n: number, kind: string, channel = 'x'): EventRecord => {
  const e = ev.item(n, kind);
  const { patternFields: _p, ...payload } = e.payload as Record<string, unknown>;
  return { ...e, idempotency_key: idem.item(channel as never, h(`ref ${n}`)), payload: { ...payload, channel, ...(kind === 'invite' ? { patternFields: { sender: 'a1' } } : {}) } };
};
const X_REPLY = 'x.reply.reply';
/** A made-up X kind that adapts, so the adaptation reader can be asked: an act makes a case, a close must not. */
const X_INVITE = 'x.invite.accept';
const xShown = (n: number, decisionType: string, verdictOver: Record<string, unknown> = {}, channel = 'x'): EventRecord[] => {
  const kind = decisionType.split('.')[1]!;
  return [ev.type(decisionType), xItem(n, kind, channel), ev.ruling(n, decisionType), ev.verdict(n, verdictOver), ev.cardOpened(n, kind)];
};
const base = (): EventRecord[] => [...head(), ...xShown(1, X_REPLY)];
const blind = (): EventRecord[] => [...head(), ...xShown(1, X_REPLY, { showsRuling: false })];

describe('the vocabulary: card.closed (version 8)', () => {
  it('GUARD: written by the plane only, no content, ids and closed words only; it lints clean', () => {
    expect(EVENTS['card.closed']).toMatchObject({ group: 'cards', actors: ['plane'], content: 'none' });
    expect(lintPayloadSchema(EVENTS['card.closed'].payload!)).toEqual([]);
    const e = closed(1);
    expect(() => validateEvent(e)).not.toThrow();
    expect(() => validateEvent({ ...e, actor_kind: 'person', actor_id: PERSON })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...e, actor_kind: 'seat', actor_id: SEAT })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...e, payload: { ...e.payload, text: 'I replied' } })).toThrow();
    expect(() => validateEvent({ ...e, payload: { ...e.payload, reason: 'replied' } })).toThrow();
    expect(() => validateEvent({ ...e, content_hash: 'a'.repeat(64) as never })).toThrow();
  });

  it('a log that holds one states vocabulary 8; one without it keeps its version', () => {
    expect(vocabularyVersionOf(['item.observed', 'card.closed'])).toBe(8);
    expect(vocabularyVersionOf(['card.closed', 'draft.edited', 'killswitch.on'])).toBe(8);
    expect(vocabularyVersionOf(['draft.edited', 'killswitch.on'])).toBe(7);
    expect(vocabularyVersionOf(['killswitch.on', 'skips.reported'])).toBe(6);
  });

  it('GUARD: the request body: item ids and the reason word only, at most one post\'s worth, each item once', () => {
    const id = itemOf(1);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: id, reason: 'answered-in-channel' }] }).success).toBe(true);
    expect(CardClosesPost.safeParse({ closes: [] }).success).toBe(false);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: id, reason: 'answered-in-channel', text: 'hi' }] }).success).toBe(false);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: id, reason: 'answered-in-channel', statusId: '1' }] }).success).toBe(false);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: 'not-an-id', reason: 'answered-in-channel' }] }).success).toBe(false);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: id, reason: 'done' }] }).success).toBe(false);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: id, reason: 'answered-in-channel' }, { itemId: id, reason: 'answered-in-channel' }] }).success).toBe(false);
    expect(CardClosesPost.safeParse({ closes: [{ itemId: id, reason: 'answered-in-channel' }], witness: {} }).success).toBe(false);
    const many = (n: number) => ({ closes: Array.from({ length: n }, (_, i) => ({ itemId: itemOf(i + 1), reason: 'answered-in-channel' })) });
    expect(CardClosesPost.safeParse(many(CARD_CLOSES_PER_POST)).success).toBe(true);
    expect(CardClosesPost.safeParse(many(CARD_CLOSES_PER_POST + 1)).success).toBe(false);
  });
});

describe('the card fold: the plane closes an open card', () => {
  it('a shown open card is closed with its reason; the person\'s action stays null', () => {
    const c = fold([...base(), closed(1)]).cards[cardOf(1)]!;
    expect(c).toMatchObject({ state: 'closed', closed: 'answered-in-channel', action: null });
    expect(Object.keys(fold(base()).cards[cardOf(1)]!)).not.toContain('closed');
  });

  it('GUARD: a card the person acted on, declined, or that expired is not closed again (his act wins)', () => {
    expect(() => fold([...base(), ev.acted(1, 'replied', 'reply', true, at(60)), closed(1)])).toThrow(/is done/);
    expect(() => fold([...base(), ev.declined(1, at(60)), closed(1)])).toThrow(/is declined/);
    expect(() => fold([...base(), ev.expired(1, false, at(21 * day)), closed(1, false, at(22 * day))])).toThrow(/is expired/);
    expect(() => fold([...base(), closed(1), { ...closed(1, false, at(91)), idempotency_key: 'card-closed-again' }])).toThrow();
  });

  it('GUARD: a held card is not closed: only the person releases a hold', () => {
    const held = [...base(), ev.hold(1, at(30)), {
      person_id: PERSON, actor_kind: 'plane' as const, actor_id: 'plane:cards', content_hash: null, type: 'card.updated', at: at(31),
      idempotency_key: idem.cardUpdated(cardOf(1), 1), payload: { cardId: cardOf(1), itemId: itemOf(1), rulingId: ridOf(1), held: true, holdId: (ev.hold(1).payload as { holdId: string }).holdId, reason: 'held' },
    } as EventRecord];
    expect(() => fold([...held, closed(1)])).toThrow(/held/);
  });

  it('GUARD: its key names its card; the seat that asked is one the log created', () => {
    expect(() => fold([...base(), { ...closed(1), idempotency_key: 'card-closed:other' }])).toThrow(/key/);
    expect(() => fold([...base(), closed(1, false, at(90), { seatId: '11111111-2222-4333-8444-555555555555' })])).toThrow(/never created/);
  });

  it('GUARD (review of #12740, finding 1): only an X item\'s card is closed; a LinkedIn card is refused', () => {
    const li = [...head(), ...xShown(1, 'linkedin.dm.reply', {}, 'linkedin').slice(1)];
    expect(() => fold([...li, closed(1)])).toThrow(/only an X item's card is closed/);
  });

  it('GUARD (finding 1): never while a kill switch covers the item\'s channel (or the person); after it is off again, yes', () => {
    const on = (scope: string, n: number, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null, type: 'killswitch.on', at: t, idempotency_key: idem.killSwitch(scope, n), payload: { scope, n } });
    const off = (scope: string, n: number, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null, type: 'killswitch.off', at: t, idempotency_key: idem.killSwitch(scope, n),
      payload: { scope, n, actHash: h(`act ${scope} ${n}`), assertionHash: h(`assertion ${scope} ${n}`) } });
    expect(() => fold([...base(), on('x', 1, at(60)), closed(1)])).toThrow(/kill switch covers x/);
    expect(() => fold([...base(), on('person', 1, at(60)), closed(1)])).toThrow(/kill switch covers x/);
    expect(fold([...base(), on('linkedin', 1, at(60)), closed(1)]).cards[cardOf(1)]!.state).toBe('closed');
    expect(fold([...base(), on('x', 1, at(60)), off('x', 2, at(70)), closed(1)]).cards[cardOf(1)]!.state).toBe('closed');
  });

  it('GUARD (finding 1): only at the word of a seat live at the event\'s time: not revoked, not expired', () => {
    const revoked: EventRecord = { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:exchange', content_hash: null, type: 'seat.revoked', at: at(60),
      idempotency_key: `seat-revoked:${SEAT}`, payload: { seatId: SEAT, reason: 'replaced' } };
    expect(() => fold([...base(), revoked, closed(1)])).toThrow(/which is revoked/);
    // The fixture's seat expires 2027-06-01T09:00:00Z.
    expect(() => fold([...base(), closed(1, false, '2027-06-02T00:00:00Z')])).toThrow(/which is expired/);
  });

  it('GUARD: an unanswered blind check is dropped, as on expiry; a shown card drops none', () => {
    expect(fold([...blind(), closed(1, true)]).cards[cardOf(1)]!.state).toBe('closed');
    expect(() => fold([...blind(), closed(1, false)])).toThrow(/checkDropped must be true/);
    expect(() => fold([...base(), closed(1, true)])).toThrow(/checkDropped must be false/);
    // A blind check answered before the close stays answered: the close does not touch it.
    expect(fold([...blind(), closed(1, true)]).checks[ridOf(1)]).toBeUndefined();
  });
});

describe('GUARD: the close is never the person\'s verdict', () => {
  const keyed = { patternKey: 'accept-n0-m1', evidenceAction: 'accept', shownAction: 'accept', shapedBy: 'evidence' };
  const invite = (): EventRecord[] => [...head(), ...xShown(1, X_INVITE, keyed)];

  it('no mark: the mark actions read none from it', () => {
    const recs = [...invite(), closed(1)];
    expect(markActionsOf(recs)).toEqual({});
  });

  it('no adaptation case: an acted card is one, a closed card is none', () => {
    const acted = [...invite(), ev.acted(1, 'accepted', 'accept', true, at(60))];
    expect(patternCases(fold(acted), markActionsOf(acted))).toHaveLength(1);
    const shut = [...invite(), closed(1)];
    expect(patternCases(fold(shut), markActionsOf(shut))).toEqual([]);
  });

  it('no count: the measures of a log with the close are those of the same log with the card left open', () => {
    const now = at(8 * day);
    expect(measures(fold([...invite(), closed(1)]), { now })).toEqual(measures(fold(invite()), { now }));
    expect(measures(fold([...blind(), closed(1, true)]), { now })).toEqual(measures(fold(blind()), { now }));
    // And an act does count (the comparison can tell them apart).
    expect(measures(fold([...invite(), ev.acted(1, 'accepted', 'accept', true, at(60))]), { now })).not.toEqual(measures(fold(invite()), { now }));
  });
});
