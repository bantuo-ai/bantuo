import { describe, expect, it } from 'vitest';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { foldAll } from '../src/folds/index.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { cleanEditedText, editClassOf, EDITS_PER_CARD_MAX } from '../src/edit.ts';
import { SEAT } from './fixtures.ts';
import { idem } from '../src/idempotency.ts';
import { at, cardOf, chain, DM_REPLY, ev, head, holdOf, itemOf } from './p5-fixtures.ts';

/**
 * Cutover gap C7, edit on the card: `draft.edited` (vocabulary version 7) and the card fold's edit state. Every test
 * marked GUARD was run with its guard taken out on purpose and seen to fail (the sabotage table is in the PR).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const base = (): EventRecord[] => [...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1), ev.cardOpened(1, 'dm')];

describe('the vocabulary: draft.edited (version 7)', () => {
  it('GUARD: written by the plane only; its payload holds no text; it lints clean', () => {
    expect(EVENTS['draft.edited']).toMatchObject({ group: 'drafts', actors: ['plane'], content: 'optional' });
    expect(lintPayloadSchema(EVENTS['draft.edited'].payload!)).toEqual([]);
    const e = ev.edited(1);
    expect(() => validateEvent({ ...e, actor_kind: 'seat', actor_id: SEAT })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...e, actor_kind: 'person', actor_id: e.person_id })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    expect(() => validateEvent({ ...e, payload: { ...e.payload, text: 'my edit' } })).toThrow();
    expect(() => validateEvent({ ...e, payload: { ...e.payload, source: 'channel' } })).toThrow();
  });

  it('GUARD: the class and the distance agree', () => {
    expect(() => validateEvent(ev.edited(1, 1, 1, 'edited', 70))).toThrow();
    expect(() => validateEvent(ev.edited(1, 1, 1, 'rewritten', 70))).not.toThrow();
    expect(() => validateEvent(ev.edited(1, 1, 1, 'as-written', 0))).not.toThrow();
    expect(() => validateEvent(ev.edited(1, 1, 1, 'as-written', 3))).toThrow();
  });

  it('a log that holds one states vocabulary 7', () => {
    expect(vocabularyVersionOf(['item.observed', 'draft.edited'])).toBe(7);
  });
});

describe('the card fold: saved edits, numbered in turn, of the version shown', () => {
  it('an edit is kept; an edit back to the draft holds no text; the count goes on', () => {
    expect(fold([...base(), ev.edited(1)]).cards[cardOf(1)]!.edit).toEqual({ version: 1, n: 1, kept: true });
    expect(fold([...base(), ev.edited(1), ev.edited(1, 2, 1, 'as-written', 0, at(16))]).cards[cardOf(1)]!.edit).toEqual({ version: 1, n: 2, kept: false });
    expect(Object.keys(fold(base()).cards[cardOf(1)]!)).not.toContain('edit');
  });

  it('GUARD: text exactly when the class is not as-written', () => {
    expect(() => fold([...base(), { ...ev.edited(1), content_hash: null }])).toThrow(/exactly when/);
    expect(() => fold([...base(), { ...ev.edited(1, 1, 1, 'as-written', 0), content_hash: 'a'.repeat(64) as never }])).toThrow(/exactly when/);
  });

  it('GUARD: an edit of another version than the card shows is refused; after a re-draft, of the new one', () => {
    expect(() => fold([...base(), ev.edited(1, 1, 2)])).toThrow(/shows draft 1, not 2/);
    const redrafted = [...base(), ev.redraftAsk(1, 1, at(10)), ev.redrafted(1, 1, 'drafted', at(12))];
    expect(() => fold([...redrafted, ev.edited(1, 1, 1)])).toThrow(/shows draft 2, not 1/);
    expect(fold([...redrafted, ev.edited(1, 1, 2)]).cards[cardOf(1)]!.edit).toEqual({ version: 2, n: 1, kept: true });
  });

  it(`GUARD: numbered in turn, at most ${EDITS_PER_CARD_MAX}`, () => {
    expect(() => fold([...base(), ev.edited(1, 2)])).toThrow(/this one is 1, not 2/);
    const many = [...base()];
    for (let e = 1; e <= EDITS_PER_CARD_MAX; e++) many.push(ev.edited(1, e, 1, 'edited', 20, at(10 + e)));
    expect(fold(many).cards[cardOf(1)]!.edit!.n).toBe(EDITS_PER_CARD_MAX);
    const over = { ...ev.edited(1, EDITS_PER_CARD_MAX, 1, 'edited', 20, at(50)), idempotency_key: idem.draftEdited(cardOf(1), EDITS_PER_CARD_MAX + 1) };
    expect(() => fold([...many, over])).toThrow();
  });

  it('GUARD: no edit on a blind card, a closed card or a held card', () => {
    const blind = [...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1, { showsRuling: false }), ev.cardOpened(1, 'dm')];
    expect(() => fold([...blind, ev.edited(1)])).toThrow(/not shown/);
    expect(() => fold([...base(), ev.acted(1, 'replied', 'reply', true, at(5)), ev.edited(1)])).toThrow(/is done/);
    const held = [...base(), ev.hold(1, at(5)), {
      person_id: base()[0]!.person_id, actor_kind: 'plane' as const, actor_id: 'plane:cards', content_hash: null, type: 'card.updated', at: at(6),
      idempotency_key: idem.cardUpdated(cardOf(1), 1), payload: { cardId: cardOf(1), itemId: itemOf(1), rulingId: ev.edited(1).payload['rulingId'], held: true, holdId: holdOf(1), reason: 'held' },
    } as EventRecord];
    expect(() => fold([...held, ev.edited(1)])).toThrow(/held/);
  });
});

describe('units', () => {
  it('GUARD: the edited text is cleaned like a draft and refused, never cut, past the cap', () => {
    expect(cleanEditedText('Hi there,\r\nThursday works.')).toBe('Hi there,\nThursday works.');
    expect(cleanEditedText('Hi ‮there')).toBe('Hi there');
    expect(cleanEditedText('x'.repeat(2001))).toBeUndefined();
    expect(cleanEditedText('   ')).toBeUndefined();
    expect(cleanEditedText(42)).toBeUndefined();
  });

  it('the class is the outcome\'s own measure', () => {
    expect(editClassOf('Thanks, Thursday works.', 'Thanks, Thursday works.')).toEqual({ draftClass: 'as-written', distancePct: 0 });
    expect(editClassOf('Thanks, Thursday works for me.', 'Thanks, Friday works for me.')!.draftClass).toBe('edited');
    expect(editClassOf('Thanks, Thursday works.', 'I cannot make it, sorry, maybe next month')!.draftClass).toBe('rewritten');
  });
});
