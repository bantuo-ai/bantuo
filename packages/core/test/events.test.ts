import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EVENTS, EVENT_TYPES, IMPLEMENTED_EVENT_TYPES, VOCABULARY_VERSION } from '../src/events.ts';
import { lintPayloadSchema, lintVocabulary } from '../src/payload-lint.ts';
import { p } from '../src/payload.ts';
import { EventRejected, validateEvent, type EventRecord } from '../src/record.ts';
import { idem } from '../src/idempotency.ts';
import { CONTENT_1, ITEM, SEAT, story } from './fixtures.ts';

/** Every event type the design names (Event vocabulary, plus unit 13's Drafts group). */
const DESIGN_EVENTS = [
  // Vocabulary version 3 (12/5): the two names that say when adaptation is on.
  'adapt.started', 'adapt.stopped',
  // Vocabulary version 4 (12/5): the receipt a seat's write ends with, and the restore of a log from a backup.
  'receipt.issued', 'log.restored',
  // Vocabulary version 5 (12/10): the queue skip line's report.
  'skips.reported',
  'item.observed', 'item.duplicate', 'outcome.observed', 'hold.raised', 'hold.released',
  'ruling.recorded', 'ruling.voided', 'verdict.issued',
  'card.opened', 'card.updated', 'card.acted', 'card.deferred', 'card.declined', 'card.expired',
  'check.drawn', 'check.answered', 'check.reread', 'miss.confirmed', 'miss.reported',
  'type.created', 'type.graduated', 'type.stretch_started', 'type.stretch_ended', 'type.returned', 'type.reset', 'type.reproving',
  'rule.proposed', 'rule.accepted', 'rule.superseded', 'rule.withdrawn',
  'precedent.candidate', 'precedent.confirmed', 'precedent.changed', 'precedent.retired',
  'planted.injected', 'planted.result', 'execution.reported', 'execution.mismatch',
  'killswitch.on', 'killswitch.off',
  'seat.created', 'seat.revoked', 'person.deleted', 'party.merged', 'party.split', 'key.shredded',
  'replay.run', 'epoch.opened', 'epoch.closed',
  // Vocabulary version 2 (12/3, after the review of the plane's sampler): the one name added to the design's list.
  'epoch.abandoned',
  'draft.redrafted', 'draft.replaced', 'draft.redraft_requested', 'draft.edited',
  // Vocabulary version 8 (12/14): the plane closed a card whose item the person answered in the channel by hand.
  'card.closed',
];


const rec = (i: number): EventRecord => story()[i]!;

describe('the vocabulary is closed at version 3: version 1, one name (version 2) and two names (version 3)', () => {
  it('lists exactly the design\'s event types, epoch.abandoned, and adapt.started and adapt.stopped', () => {
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect([...EVENT_TYPES].sort()).toEqual([...DESIGN_EVENTS].sort());
  });

  it('T1 to T4 define payloads for exactly twenty-seven types (T3 adds holds released, cards and checks; T4 P5 the outcome, the draw, the three epoch events and the replay report; 12/5 the two adaptation switches)', () => {
    expect([...IMPLEMENTED_EVENT_TYPES].sort()).toEqual([
      'adapt.started', 'adapt.stopped',
      'card.acted', 'card.closed', 'card.declined', 'card.deferred', 'card.expired', 'card.opened', 'card.updated',
      'check.answered', 'check.drawn', 'check.reread', 'draft.edited', 'draft.redraft_requested', 'draft.redrafted', 'epoch.abandoned', 'epoch.closed', 'epoch.opened',
      'hold.raised', 'hold.released', 'item.duplicate', 'item.observed', 'key.shredded', 'killswitch.off', 'killswitch.on', 'log.restored', 'miss.confirmed', 'outcome.observed', 'receipt.issued', 'replay.run', 'ruling.recorded', 'ruling.voided',
      'seat.created', 'seat.revoked', 'skips.reported', 'type.created', 'verdict.issued',
    ]);
  });

  it('only a person may accept a rule, graduate a type, release a hold or turn the kill switch off', () => {
    expect(EVENTS['rule.accepted'].actors).toEqual(['person']);
    expect(EVENTS['type.graduated'].actors).toEqual(['person']);
    expect(EVENTS['hold.released'].actors).toEqual(['person']);
    expect(EVENTS['killswitch.off'].actors).toEqual(['person']);
    // GAP-193(e): narrower than the design's D6: a seat may not raise the switch either (no route and no actor).
    expect(EVENTS['killswitch.on'].actors).toEqual(['person']);
    expect(EVENTS['check.answered'].actors).toEqual(['person']);
  });
});

describe('validateEvent refuses at the door', () => {
  it('accepts the T1 story', () => {
    for (const r of story()) expect(() => validateEvent(r)).not.toThrow();
  });

  it('refuses an unknown type', () => {
    expect(() => validateEvent({ ...rec(1), type: 'type.deleted' })).toThrow(expect.objectContaining({ code: 'UNKNOWN_EVENT_TYPE' }));
  });

  it('refuses a reserved type until its milestone defines it', () => {
    expect(() => validateEvent({ ...rec(1), type: 'planted.injected', actor_kind: 'plane' })).toThrow(
      expect.objectContaining({ code: 'RESERVED_EVENT_TYPE' }),
    );
  });

  it('refuses an actor the type does not allow (a seat cannot write a verdict)', () => {
    expect(() => validateEvent({ ...rec(4), actor_kind: 'seat', actor_id: SEAT })).toThrow(
      expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }),
    );
  });

  it('requires a content part where the type has one, and refuses one where it has none', () => {
    expect(() => validateEvent({ ...rec(2), content_hash: null })).toThrow(expect.objectContaining({ code: 'CONTENT_REQUIRED' }));
    expect(() => validateEvent({ ...rec(4), content_hash: CONTENT_1 })).toThrow(expect.objectContaining({ code: 'CONTENT_NOT_ALLOWED' }));
  });

  it('refuses a payload carrying a span: an extra field is not allowed', () => {
    const r = rec(3);
    expect(() => validateEvent({ ...r, payload: { ...r.payload, span: 'Hi, I saw your profile and…' } })).toThrow(
      expect.objectContaining({ code: 'BAD_PAYLOAD' }),
    );
  });

  it('refuses text smuggled into an id field', () => {
    const r = rec(3);
    expect(() => validateEvent({ ...r, payload: { ...r.payload, itemId: 'Hi, I saw your profile' } })).toThrow(EventRejected);
  });
});

describe('the payload lint keeps content out of the log', () => {
  it('every T1 payload schema lints clean', () => {
    expect(lintVocabulary()).toEqual([]);
  });

  it('sabotage: a free string field fails the lint', () => {
    const bad = z.strictObject({ itemId: p.uuid(), span: z.string().max(280) });
    expect(lintPayloadSchema(bad)).toEqual([expect.objectContaining({ path: 'span' })]);
  });

  it('sabotage: a string with a pattern off the allowlist fails', () => {
    expect(lintPayloadSchema(z.strictObject({ note: z.string().regex(/^.{0,280}$/) }))).toHaveLength(1);
  });

  it('sabotage: a free string inside an array, a union or a nested object fails', () => {
    expect(lintPayloadSchema(z.strictObject({ tags: z.array(z.string()) }))).toHaveLength(1);
    expect(lintPayloadSchema(z.strictObject({ v: p.uuid().or(z.string()) }))).toHaveLength(1);
    expect(lintPayloadSchema(z.strictObject({ o: z.strictObject({ text: z.string() }) }))).toHaveLength(1);
  });

  it('sabotage: an open object fails', () => {
    expect(lintPayloadSchema(z.object({ itemId: p.uuid() }))).toEqual([expect.objectContaining({ problem: expect.stringContaining('open object') })]);
  });

  it('a nullable boolean or number passes (T3), a nullable free string fails', () => {
    expect(lintPayloadSchema(z.strictObject({ proposed: z.boolean().nullable(), n: z.number().nullable() }))).toEqual([]);
    expect(lintPayloadSchema(z.strictObject({ note: z.string().nullable() })).length).toBeGreaterThan(0);
  });

  it('sabotage: a record of strings fails', () => {
    expect(lintPayloadSchema(z.strictObject({ fields: z.record(z.string(), z.string()) })).length).toBeGreaterThan(0);
  });
});

describe('idempotency keys follow the contract table', () => {
  it('no two key builders can produce the same key: each has its own prefix', () => {
    const keys = [idem.item('email', CONTENT_1), idem.itemChanged(ITEM, 2), idem.itemDuplicate(SEAT as never, ITEM, 2),
      idem.ruling(ITEM, 1, CONTENT_1, CONTENT_1), idem.hold(ITEM, 1), idem.holdReleased(ITEM), idem.cardOpened(ITEM, 1), idem.cardUpdated(ITEM, 1), idem.cardActed(ITEM), idem.cardDeferred(ITEM, 1), idem.cardDeclined(ITEM), idem.cardExpired(ITEM), idem.checkAnswered(ITEM), idem.checkReread(ITEM), idem.missConfirmed(ITEM), idem.rulingVoided(CONTENT_1 as never), idem.verdict(CONTENT_1 as never)];
    expect(new Set(keys.map((k) => k.split(':')[0])).size).toBe(keys.length);
  });

  it('spells each key the way the design does', () => {
    expect(idem.item('linkedin', CONTENT_1)).toBe(`item:linkedin:${CONTENT_1}`);
    expect(idem.hold(ITEM, 1)).toBe(`hold:${ITEM}:1`);
    expect(idem.hold(ITEM, 3)).toBe(`hold:${ITEM}:3`);
    expect(idem.ruling(ITEM, 2, CONTENT_1, CONTENT_1)).toBe(`ruling:${ITEM}:2:${CONTENT_1}:${CONTENT_1}`);
    expect(idem.itemChanged(ITEM, 3)).toBe(`chg:${ITEM}:3`);
    expect(idem.execution('run-1')).toBe('exec:run-1');
    // T4 P5 (spec 3.2): per ruling, outcome and basis; the earlier `outcome:<itemId>:<kind>` was never written.
    expect(idem.outcome(CONTENT_1, 'replied', 'thread')).toBe(`outcome:${CONTENT_1}:replied:thread`);
    expect(idem.receipt(SEAT as never, 7)).toBe(`receipt:${SEAT}:7`);
  });
});
