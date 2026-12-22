import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { canonicalize } from '../src/canonical.ts';
import { EVENTS, EVENT_TYPES, VOCABULARY_VERSION, vocabularyVersionOf } from '../src/events.ts';
import {
  applyEvent, emptyState, foldAll, FoldError, FOLD_NAMES, P5_FOLD_NAMES, PRE_P5_FOLD_NAMES, rulingIsShown, rulingIsSilent, touchedKeys,
  type FoldState,
} from '../src/folds/index.ts';
import { hashCanonical } from '../src/hash.ts';
import { idem } from '../src/idempotency.ts';
import { lintPayloadSchema, lintVocabulary } from '../src/payload-lint.ts';
import { p } from '../src/payload.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { Outcome, VERDICTS } from '../src/wire.ts';
import { asPinned, CARD, ITEM, PERSON, PINNED_SEAT_SCOPES, RULING, SEAT, story, t3Story } from './fixtures.ts';
import vectors from './vectors/chain-v1.json' with { type: 'json' };
import {
  ACCEPTED, at, cardOf, chain, day, DM_REPLY, DM_SKIP, ev, FOLLOWER_FOLLOW, GONE, head, holdOf, INVITE_ACCEPT, INVITE_IGNORE, itemOf,
  NO_REPLY, REPLIED, ridOf, SEED, SEED_2, shown, silent,
} from './p5-fixtures.ts';

/**
 * T4 P5 piece A in the folds and the vocabulary: the four events, the optional fields, the
 * `silent` verdict, and the folds `outcomes`, `silentChecks`, `epochs`. Every GUARD below
 * was broken on purpose once and its test seen to fail (the PR lists them).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const dueDm = at(3 * day);

// ── Backward compatibility ────────────────────────────────────────────────────────────────

/** Computed on `origin/main` at 4c4c5e5a6, before any line of P5 was written. */
const PINS = {
  t3Head: 'eba823cf8426251aafc15d5da913dce5cd107060f4233d7a3b8d0e798044455d',
  t3Folds: '030b940ff1393e87d120c52360602276e55ec75efba1ec5b38bc88356cd4b5d3',
  p4Head: 'a17765e0f37628267e03c9eed0e666f969805ae07ed1693dcc0d64ebc28b6de2',
  p4Folds: '355ff9b2db70dc885dcec7192c1d00139c2d3e9c685acbfec2e7525e0472dcb3',
};
/** A T4 P4 log: a shown card, marked done. */
const p4Story = (): EventRecord[] => [
  ...story().slice(0, 5).map((r) => (r.type === 'verdict.issued' ? { ...r, payload: { ...r.payload, showsRuling: true } } : r)),
  { person_id: PERSON, content_hash: null, type: 'card.opened', actor_kind: 'plane', actor_id: 'plane:cards', at: '2026-12-02T09:00:00Z', idempotency_key: idem.cardOpened(ITEM, 1),
    payload: { cardId: CARD, itemId: ITEM, n: 1, kind: 'invite', rulingId: RULING, held: false, holdId: null, dueAt: '2026-12-16T09:00:00Z' } },
  { person_id: PERSON, content_hash: null, type: 'card.acted', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:13:00Z', idempotency_key: idem.cardActed(CARD),
    payload: { cardId: CARD, itemId: ITEM, rulingId: RULING, action: 'ignored', answerAction: 'ignore', proposed: true } },
];
const preP5 = (s: FoldState) => Object.fromEntries(PRE_P5_FOLD_NAMES.map((f) => [f, s[f]]));

describe('GUARD: every event written before P5 validates, hashes and folds exactly as it did', () => {
  it('P5 gave payloads to four reserved names; the one name added after it (epoch.abandoned) is vocabulary version 2, and a log without it is still version 1', () => {
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect(EVENT_TYPES).toHaveLength(60); // 12/14: vocabulary 8 added card.closed
    expect(EVENT_TYPES.filter((t) => t !== 'epoch.abandoned' && t !== 'adapt.started' && t !== 'adapt.stopped' && t !== 'receipt.issued' && t !== 'log.restored' && t !== 'skips.reported' && t !== 'card.closed')).toHaveLength(53);
    expect(vocabularyVersionOf([...t3Story(), ...p4Story()].map((r) => r.type))).toBe(1);
    for (const t of ['outcome.observed', 'check.drawn', 'epoch.opened', 'epoch.closed'] as const) expect(EVENTS[t].payload, t).not.toBeNull();
    expect(EVENTS['outcome.observed'].actors).toEqual(['seat']);
    for (const t of ['check.drawn', 'epoch.opened', 'epoch.closed'] as const) expect(EVENTS[t].actors).toEqual(['plane']);
    // Piece I gave replay.run its payload (test/t4-p5i-replay.test.ts); miss.reported stays reserved.
    for (const t of ['miss.reported'] as const) expect(EVENTS[t].payload, t).toBeNull();
    expect(EVENTS['replay.run'].payload).not.toBeNull();
  });

  it('a pre-P5 log\'s hashes are unchanged: the T3 story and a T4 P4 shown-card story chain to the heads pinned on main', () => {
    // `asPinned`: the seat's scopes as the stories were written when these heads were pinned (12/4, V11: see the fixture).
    expect(chain(asPinned(t3Story())).at(-1)!.hash).toBe(PINS.t3Head);
    expect(chain(asPinned(p4Story())).at(-1)!.hash).toBe(PINS.p4Head);
    // The checked-in chain vectors are the T3 story: the same hashes, event by event.
    expect(chain(asPinned(t3Story())).map((e) => e.hash)).toEqual(vectors.events.map((e) => e.hash));
  });

  it('each pre-P5 event comes back from validation byte for byte: no new field is written as null, false or a default', () => {
    for (const rec of [...t3Story(), ...p4Story()]) {
      const parsed = validateEvent(rec);
      expect(canonicalize(parsed.payload), rec.type).toBe(canonicalize(rec.payload));
      expect(Object.keys(parsed.payload).sort(), rec.type).toEqual(Object.keys(rec.payload).sort());
    }
  });

  it('a pre-P5 log folds to the rows pinned on main, and to NOTHING in the three new folds', () => {
    const t3 = fold(t3Story());
    const p4 = fold(p4Story());
    // The rows are the rows pinned on main in everything but the seat's scopes: 12/4 (V11) the folded story's seat
    // holds `holds:write` too (its hold needs it). With the pinned scopes put back, the hashes are the pinned ones.
    const pinned = (s: FoldState) => ({ ...preP5(s), seats: { [SEAT]: { ...s.seats[SEAT]!, scopes: [...PINNED_SEAT_SCOPES] } } });
    expect(t3.seats[SEAT]!.scopes).toEqual(['holds:write', 'items:write', 'rulings:write']);
    expect(hashCanonical(pinned(t3))).toBe(PINS.t3Folds);
    expect(hashCanonical(pinned(p4))).toBe(PINS.p4Folds);
    for (const s of [t3, p4]) for (const f of P5_FOLD_NAMES) expect(s[f], f).toEqual({});
    expect(FOLD_NAMES).toEqual([...PRE_P5_FOLD_NAMES, 'outcomes', 'silentChecks', 'epochs', 'replays', 'receipts', 'restores', 'killSwitches']);
    for (const s of [t3, p4]) expect(s.replays).toEqual({});
  });

  it('the new optional fields cannot be written empty: null and false are refused, so "nothing to say" is always "left out"', () => {
    const verdict = story()[4]!;
    const opened = p4Story()[5]!;
    const bad = (rec: EventRecord, over: Record<string, unknown>) => () => validateEvent({ ...rec, payload: { ...rec.payload, ...over } });
    for (const k of ['patternKey', 'evidenceAction', 'shownAction', 'shapedBy']) {
      expect(bad(verdict, { [k]: null }), k).toThrow(/BAD_PAYLOAD/);
      expect(bad(verdict, { [k]: false }), k).toThrow(/BAD_PAYLOAD/);
    }
    expect(bad(opened, { ask: null })).toThrow(/BAD_PAYLOAD/);
    expect(bad(opened, { ask: false })).toThrow(/BAD_PAYLOAD/);
    expect(bad(opened, { ask: 'deliberate' })).not.toThrow();
  });

  it('rows gain the optional fields only when the event carried them', () => {
    const s = fold([...head(), ...shown(1, INVITE_IGNORE)]);
    expect(Object.keys(s.verdicts[ridOf(1)]!).sort()).toEqual(['lastSeq', 'reason', 'rulingId', 'showsRuling', 'verdict']);
    expect(Object.keys(s.cards[cardOf(1)]!)).not.toContain('ask');
    const a = fold([...head(), ...shown(1, INVITE_IGNORE, { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'accept', shapedBy: 'choices' })]);
    expect(a.verdicts[ridOf(1)]).toMatchObject({ patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'accept', shapedBy: 'choices' });
  });

  it('`silent` is a verdict value; a silent verdict never shows its ruling and has one reason', () => {
    expect(VERDICTS).toContain('silent');
    const v = ev.silentVerdict(1);
    expect(() => validateEvent(v)).not.toThrow();
    expect(() => validateEvent({ ...v, payload: { ...v.payload, showsRuling: true } })).toThrow(/BAD_PAYLOAD/);
    expect(() => validateEvent({ ...v, payload: { ...v.payload, reason: 'shadow' } })).toThrow(/BAD_PAYLOAD/);
  });
});

// ── The payload lint, and what an outcome may carry (F4) ──────────────────────────────────

describe('GUARD: the payload lint passes for every new payload, and an outcome can carry no text and no length', () => {
  it('the whole vocabulary lints clean, the four new payloads included', () => {
    expect(lintVocabulary()).toEqual([]);
    for (const t of ['outcome.observed', 'check.drawn', 'epoch.opened', 'epoch.closed', 'verdict.issued', 'card.opened'] as const) {
      expect(lintPayloadSchema(EVENTS[t].payload!), t).toEqual([]);
    }
  });

  it('sabotage: a free string added to a new payload is a lint violation', () => {
    const withNote = z.strictObject({ rulingId: p.hex256(), outcome: p.segment(), sentText: z.string().max(2000) });
    expect(lintPayloadSchema(withNote)).toEqual([expect.objectContaining({ path: 'sentText', problem: expect.stringContaining('free string') })]);
  });

  it('the outcome\'s fields are a closed list: ids, enums, a time, one integer. Nothing else is accepted, on the wire or in the log', () => {
    const o = ev.outcome(1, 'replied', 'thread', REPLIED, at(60), { draftClass: 'edited', distancePct: 12 });
    expect(() => validateEvent(o)).not.toThrow();
    expect(Object.keys(o.payload).sort()).toEqual(['basis', 'distancePct', 'draftClass', 'itemId', 'observedAt', 'outcome', 'outcomeActions', 'rulingId', 'seatId']);
    const wire = { itemId: itemOf(1), rulingId: ridOf(1), outcome: 'replied', basis: 'thread', observedAt: at(60), draftClass: 'edited', distancePct: 12 };
    expect(Outcome.safeParse(wire).success).toBe(true);
    for (const extra of [{ sentLength: 140 }, { draftLength: 150 }, { sentText: 'hello' }, { tokens: 31 }, { sentHash: ridOf(2) }, { note: 'x' }, { span: { text: 'x', start: 0, end: 1 } }]) {
      expect(Outcome.safeParse({ ...wire, ...extra }).success, JSON.stringify(extra)).toBe(false);
      expect(() => validateEvent({ ...o, payload: { ...o.payload, ...extra } }), JSON.stringify(extra)).toThrow(/BAD_PAYLOAD/);
    }
    // The outcome's name and basis are a segment and an enum: prose does not fit either.
    expect(Outcome.safeParse({ ...wire, outcome: 'Replied: see you Tuesday' }).success).toBe(false);
    expect(Outcome.safeParse({ ...wire, basis: 'the thread' }).success).toBe(false);
    expect(Outcome.safeParse({ ...wire, distancePct: 12.5 }).success).toBe(false);
    expect(Outcome.safeParse({ ...wire, distancePct: 101 }).success).toBe(false);
  });

  it('class and distance come together, fit each other, and only on a reply read on the thread', () => {
    const o = (over: Record<string, unknown>, outcome = 'replied', basis = 'thread') => () => validateEvent(ev.outcome(1, outcome, basis, REPLIED, at(60), over));
    expect(o({ draftClass: 'as-written', distancePct: 0 })).not.toThrow();
    expect(o({ draftClass: 'rewritten', distancePct: 51 })).not.toThrow();
    expect(o({ draftClass: 'edited' })).toThrow(/BAD_PAYLOAD/);
    expect(o({ distancePct: 3 })).toThrow(/BAD_PAYLOAD/);
    expect(o({ draftClass: 'edited', distancePct: 0 })).toThrow(/BAD_PAYLOAD/);
    expect(o({ draftClass: 'edited', distancePct: 51 })).toThrow(/BAD_PAYLOAD/);
    expect(o({ draftClass: 'edited', distancePct: 12 }, 'replied', 'list')).toThrow(/BAD_PAYLOAD/);
    expect(o({ draftClass: 'edited', distancePct: 12 }, 'no-reply', 'thread')).toThrow(/BAD_PAYLOAD/);
  });

  it('T4 writes no content with an outcome, and only a seat observes one (I4: never a person, never the plane)', () => {
    const base = [...head(), ...shown(1, DM_REPLY)];
    const o = ev.outcome(1, 'replied', 'thread', REPLIED, at(60));
    // Review of 12/3: the vocabulary says `none`, so the event is refused before any reducer runs.
    expect(EVENTS['outcome.observed'].content).toBe('none');
    expect(() => fold([...base, { ...o, content_hash: ridOf(9) }])).toThrow(/CONTENT_NOT_ALLOWED/);
    expect(() => validateEvent({ ...o, content_hash: ridOf(9) })).toThrow(/CONTENT_NOT_ALLOWED/);
    expect(() => fold([...base, { ...o, actor_kind: 'person', actor_id: PERSON }])).toThrow(/ACTOR_NOT_ALLOWED/);
    expect(() => fold([...base, { ...o, actor_kind: 'plane', actor_id: 'plane:outcomes' }])).toThrow(/ACTOR_NOT_ALLOWED/);
    // 12/4 (V11): written by ANOTHER seat of the log (so the seat itself is in order): the payload still names the first.
    const other = { ...ev.seat(), idempotency_key: 'seat:jti-other', payload: { ...ev.seat().payload, seatId: 'aaaaaaaa-0000-4000-8000-000000000001' } };
    expect(() => fold([other, ...base, { ...o, actor_id: 'aaaaaaaa-0000-4000-8000-000000000001' }])).toThrow(/observed by/);
  });
});

// ── I4: the ruling is chained before its outcome ──────────────────────────────────────────

describe('GUARD (I4): an outcome needs its ruling, and its verdict, already in the fold', () => {
  const o = ev.outcome(1, 'replied', 'thread', REPLIED, at(60));

  it('an outcome folded before its ruling is refused, by name, at that seq', () => {
    // The ruling is dated after the outcome too (12/4, V3: times never go back), so only the ORDER is wrong.
    const recs = [...head(), ev.item(1, 'dm'), o, ev.ruling(1, DM_REPLY, {}, at(61)), ev.verdict(1, {}, at(61))];
    let err: unknown;
    try { fold(recs); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FoldError);
    expect((err as FoldError).seq).toBe(recs.indexOf(o) + 1);
    expect((err as FoldError).message).toMatch(/OUTCOME_BEFORE_RULING/);
    expect(() => fold([...head(), ...shown(1, DM_REPLY), o])).not.toThrow();
  });

  it('a ruling whose seq is not before the outcome\'s is refused (the order is checked, not assumed)', () => {
    const events = chain([...head(), ...shown(1, DM_REPLY), o]);
    const last = events.at(-1)!;
    const before = foldAll(events.slice(0, -1));
    expect(() => applyEvent(before, last)).not.toThrow();
    const rid = ridOf(1);
    for (const recordedSeq of [last.seq, last.seq + 5]) {
      const forged: FoldState = { ...before, rulings: { ...before.rulings, [rid]: { ...before.rulings[rid]!, recordedSeq } } };
      expect(() => applyEvent(forged, last)).toThrow(/OUTCOME_BEFORE_RULING.*not before this outcome/);
    }
  });

  it('an outcome between a ruling and its verdict is refused: the draw and the verdict come first (spec 4.3)', () => {
    expect(() => fold([...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), o])).toThrow(/OUTCOME_BEFORE_RULING.*before its verdict/);
  });

  it('an outcome names its own item, and its key names its ruling, outcome and basis (one of each per ruling)', () => {
    const base = [...head(), ...shown(1, DM_REPLY), ev.item(2, 'dm')];
    expect(() => fold([...base, { ...o, payload: { ...o.payload, itemId: itemOf(2) } }])).toThrow(/is not on item/);
    expect(() => fold([...base, { ...o, idempotency_key: `outcome:${itemOf(1)}:replied` }])).toThrow(/outcome key/);
    expect(() => fold([...base, { ...o, idempotency_key: idem.outcome(ridOf(1), 'replied', 'list') }])).toThrow(/outcome key/);
    expect(() => fold([...base, o, { ...o, at: at(90) }])).toThrow(/already recorded/);
    // The same outcome on another basis is a second observation, not a repeat.
    const s = fold([...base, ev.outcome(1, 'replied', 'list', REPLIED, at(50)), o]);
    expect(s.outcomes[ridOf(1)]).toMatchObject({ count: 2, confirmed: true, seen: ['replied:list', 'replied:thread'] });
  });

  it('a voided ruling takes a reply read on its thread, and nothing else (spec 3.1)', () => {
    const voided: EventRecord = { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: at(40),
      idempotency_key: idem.rulingVoided(ridOf(1) as never), payload: { rulingId: ridOf(1), reason: 'content-changed', replacedContentHash: ridOf(9) } };
    const base = [...head(), ...shown(1, DM_REPLY), voided];
    expect(() => fold([...base, o])).not.toThrow();
    expect(() => fold([...base, ev.outcome(1, 'replied', 'list', REPLIED, at(60))])).toThrow(/RULING_VOIDED/);
    expect(() => fold([...base, ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(25 * day))])).toThrow(/RULING_VOIDED/);
  });
});

// ── The silent ruling ─────────────────────────────────────────────────────────────────────

describe('GUARD: a ruling is silent exactly when it was drawn, and a silent ruling is never shown', () => {
  const base = [...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY)];

  it('the draw comes after the ruling and before the verdict; the verdict is then silent, shows nothing, and opens no check row of T3', () => {
    const s = fold([...base, ev.drawn(1, DM_REPLY), ev.silentVerdict(1)]);
    expect(rulingIsSilent(s, ridOf(1))).toBe(true);
    expect(rulingIsShown(s, ridOf(1))).toBe(false);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'open', epoch: 1, dueAt: dueDm, decisionType: DM_REPLY, askCardId: null, pick: null });
    expect(s.epochs['1']).toMatchObject({ draws: 1, open: true, seed: null });
    expect(s.checks).toEqual({});
  });

  it('a silent verdict without a draw is refused; so is any other verdict for a drawn ruling', () => {
    expect(() => fold([...base, ev.silentVerdict(1)])).toThrow(/silent verdict without a draw/);
    expect(() => fold([...base, ev.drawn(1, DM_REPLY), ev.verdict(1)])).toThrow(/was drawn: its verdict is silent/);
    expect(() => fold([...base, ev.drawn(1, DM_REPLY), ev.verdict(1, { showsRuling: false })])).toThrow(/was drawn: its verdict is silent/);
  });

  it('a draw after the verdict, a second draw, or a draw on another ruling\'s item or type is refused', () => {
    expect(() => fold([...base, ev.verdict(1), ev.drawn(1, DM_REPLY)])).toThrow(/after its verdict/);
    expect(() => fold([...base, ev.drawn(1, DM_REPLY), { ...ev.drawn(1, DM_REPLY), idempotency_key: 'draw:again' }])).toThrow(/already drawn/);
    expect(() => fold([...base, ev.drawn(1, DM_SKIP)])).toThrow(/draw names type/);
    expect(() => fold([...base, ev.item(2, 'dm'), ev.drawn(1, DM_REPLY, { itemId: itemOf(2) })])).toThrow(/is not on item/);
    expect(() => fold([...head(), ev.item(1, 'dm'), ev.drawn(1, DM_REPLY)])).toThrow(/unknown ruling/);
  });

  it('never silent, as far as the folds can tell: an escalated or null ruling, and a held item', () => {
    for (const answer of ['needs-you', 'your-call', 'null']) {
      const over = answer === 'null' ? { answer, basisKind: null } : { answer };
      expect(() => fold([...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY, over), ev.drawn(1, DM_REPLY)]), answer).toThrow(/is never silent/);
    }
    expect(() => fold([...head(), ev.item(1, 'dm'), ev.hold(1, at(1)), ev.ruling(1, DM_REPLY), ev.drawn(1, DM_REPLY)])).toThrow(/is held: its ruling is never silent/);
  });

  it('a draw belongs to the open epoch; none is made at rate 0, in a closed epoch, or in one that never opened', () => {
    const noEpoch = head().filter((r) => r.type !== 'epoch.opened');
    expect(() => fold([...noEpoch, ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.drawn(1, DM_REPLY)])).toThrow(/epoch 1, which is not open/);
    expect(() => fold([...noEpoch, ev.epochOpened(1, SEED, 0), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.drawn(1, DM_REPLY)])).toThrow(/rate is 0/);
    // A closed epoch, with no next one opened: only `applyEvent` can be asked (12/4, V4: `foldAll` refuses whatever follows a close but the next opening).
    const closed = chain([...head(), ev.epochClosed(1, SEED, at(7 * day)), ev.item(1, 'dm', at(7 * day)), ev.ruling(1, DM_REPLY, {}, at(7 * day)), ev.drawn(1, DM_REPLY, { dueAt: at(10 * day) }, at(7 * day))]);
    let closedState = emptyState();
    for (const e of closed.slice(0, -1)) closedState = applyEvent(closedState, e);
    expect(() => applyEvent(closedState, closed.at(-1)!)).toThrow(/which is not open/);
    expect(() => fold(closed.map(({ seq: _s, prev_hash: _p, hash: _h, ...r }) => r))).toThrow(/an epoch closed just before this event/);
    expect(() => fold([...base, ev.drawn(1, DM_REPLY, { dueAt: at(2) })])).toThrow(/due after it is drawn/);
  });

  it('a silent ruling is on no card before its outcome: an ordinary card naming it is refused, opened or updated', () => {
    const s1 = [...head(), ...silent(1, DM_REPLY)];
    expect(() => fold([...s1, ev.cardOpened(1, 'dm')])).toThrow(/is silent: it is on no card before its outcome/);
    // Nor can an open card of the item (opened with no ruling, for a hold since released) be updated to name it.
    const s2 = [...head(), ev.item(1, 'dm'), ev.hold(1, at(1)), ev.cardOpened(1, 'dm', { rulingId: null, held: true, holdId: holdOf(1) }, at(1))];
    expect(() => fold(s2)).not.toThrow();
  });

  it('a hold raised after the draw opens the held card, and the check is then left out of every count', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.hold(1), ev.cardOpened(1, 'dm', { held: true, holdId: holdOf(1) }, at(31)),
      ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
    const s = fold(recs);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'left-out', outcome: 'replied' });
    // Without the hold the same outcome is a match.
    expect(fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))]).silentChecks[ridOf(1)]!.result).toBe('match');
  });

  it('T3\'s blind answer and miss do not apply to a silent check: no card, no `check.answered`, no `miss.confirmed` (I4; spec 5.3)', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm), ev.cardOpened(1, 'dm', { ask: 'deliberate' }, at(3 * day + 5))];
    const answered: EventRecord = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null, type: 'check.answered', at: at(3 * day + 6),
      idempotency_key: idem.checkAnswered(ridOf(1)), payload: { cardId: cardOf(1), itemId: itemOf(1), rulingId: ridOf(1), answer: 'skip', answerAction: 'skip', outcome: 'mismatch' } };
    expect(() => fold([...recs, answered])).toThrow(/takes no blind answer/);
    const miss: EventRecord = { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:checks', content_hash: null, type: 'miss.confirmed', at: at(6 * day + 1),
      idempotency_key: idem.missConfirmed(ridOf(1)), payload: { rulingId: ridOf(1), cardId: cardOf(1), itemId: itemOf(1), decisionType: DM_REPLY } };
    expect(() => fold([...recs, ev.reread(1, 'rule-wrong'), miss])).toThrow(/miss on unknown check/);
  });
});

// ── Scoring a silent check (spec 5.2) ─────────────────────────────────────────────────────

describe('a silent check is scored once, on its first confirmed outcome, against the ruling\'s own action', () => {
  it.each([
    ['dm reply, replied on the thread', DM_REPLY, ['replied', 'thread', REPLIED, at(60)], 'match'],
    ['dm reply, no reply by the due date', DM_REPLY, ['no-reply', 'thread', NO_REPLY, dueDm], 'mismatch'],
    ['dm skip, no reply by the due date', DM_SKIP, ['no-reply', 'thread', NO_REPLY, dueDm], 'match'],
    ['dm skip, replied on the thread', DM_SKIP, ['replied', 'thread', REPLIED, at(60)], 'mismatch'],
    ['dm reply, replied seen only in the list', DM_REPLY, ['replied', 'list', REPLIED, at(60)], 'open'],
    ['invite accept, accepted', INVITE_ACCEPT, ['accepted', 'connections', ACCEPTED, at(60)], 'match'],
    ['invite accept, gone', INVITE_ACCEPT, ['gone', 'connections', GONE, at(60)], 'mismatch'],
    ['invite ignore, gone', INVITE_IGNORE, ['gone', 'connections', GONE, at(60)], 'match'],
    ['invite ignore, accepted', INVITE_IGNORE, ['accepted', 'connections', ACCEPTED, at(60)], 'mismatch'],
  ] as const)('%s', (_, type, [outcome, basis, actions, when], result) => {
    const s = fold([...head(), ...silent(1, type), ev.outcome(1, outcome, basis, [...actions], when)]);
    expect(s.silentChecks[ridOf(1)]!.result).toBe(result);
    expect(s.outcomes[ridOf(1)]!.confirmed).toBe(result !== 'open');
  });

  it('a reply seen in the list waits for the thread read; the thread read then scores it and carries the class', () => {
    const s = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'list', REPLIED, at(60)),
      ev.outcome(1, 'replied', 'thread', REPLIED, at(120), { draftClass: 'edited', distancePct: 18 })]);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'match', outcome: 'replied' });
    expect(s.outcomes[ridOf(1)]).toMatchObject({ first: { basis: 'list' }, latest: { basis: 'thread' }, scored: { basis: 'thread' }, draftClass: 'edited', distancePct: 18, count: 2 });
  });

  it('the first confirmed outcome stands: a late reply after "no reply" is recorded and changes no result', () => {
    const s = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm), ev.outcome(1, 'replied', 'thread', REPLIED, at(5 * day))]);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', outcome: 'no-reply' });
    expect(s.outcomes[ridOf(1)]).toMatchObject({ scored: { outcome: 'no-reply' }, latest: { outcome: 'replied' }, count: 2 });
  });

  it('GUARD (F13): "no reply" exists only at or after the due date; before it, it is refused, never read as a decision', () => {
    const base = [...head(), ...silent(1, DM_REPLY)];
    expect(() => fold([...base, ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(3 * day - 1))])).toThrow(/OUTCOME_BEFORE_DUE/);
    expect(() => fold([...base, ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm)])).not.toThrow();
  });

  it('an outcome that matches no action (a follower\'s `connected`) is recorded and never scores', () => {
    const s = fold([...head(), ...shown(1, FOLLOWER_FOLLOW), ev.outcome(1, 'connected', 'connections', [], at(60))]);
    // Confirmed (read on the connections page) but not scorable: `scored` names no observation (L6).
    expect(s.outcomes[ridOf(1)]).toMatchObject({ confirmed: true, scored: null, latest: { outcome: 'connected', actions: [] } });
    expect(s.silentChecks).toEqual({});
  });

  it('an outcome\'s pattern key is its verdict\'s, or absent with it', () => {
    const key = { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' };
    const gone = (over: Record<string, unknown>) => ev.outcome(1, 'gone', 'connections', GONE, at(60), over);
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE, key), gone({ patternKey: 'ignore-n0-m1' })])).not.toThrow();
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE, key), gone({})])).toThrow(/patternKey/);
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE), gone({ patternKey: 'ignore-n0-m1' })])).toThrow(/patternKey/);
  });
});

// ── The one-tap card (A5, spec 5.3) ───────────────────────────────────────────────────────

describe('GUARD: the one-tap card opens only for a silent mismatch, takes one of three picks once, and unanswered is never a miss', () => {
  const mismatch = [...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm)];
  const ask = ev.cardOpened(1, 'dm', { ask: 'deliberate' }, at(3 * day + 5));

  it('a mismatch opens it; the row then names the card', () => {
    const s = fold([...mismatch, ask]);
    expect(s.cards[cardOf(1)]).toMatchObject({ ask: 'deliberate', state: 'open', rulingId: ridOf(1) });
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ askCardId: cardOf(1), pick: null });
  });

  it('it does not open for a match, an open check, a left-out check, a shown card\'s mismatch, twice, or held', () => {
    expect(() => fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(60)), ask])).toThrow(/is match: only a mismatch asks/);
    expect(() => fold([...head(), ...silent(1, DM_REPLY), ask])).toThrow(/is open: only a mismatch asks/);
    expect(() => fold([...head(), ...silent(1, DM_REPLY), ev.hold(1), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm), ask])).toThrow(/is left-out: only a mismatch asks/);
    // A mismatch on a SHOWN card is recorded and asks nothing (A5).
    const shownMismatch = [...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1), ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm)];
    expect(() => fold([...shownMismatch, ask])).toThrow(/a one-tap card is for a silent check/);
    expect(() => fold([...mismatch, ask, { ...ask, idempotency_key: idem.cardOpened(itemOf(1), 2), payload: { ...ask.payload, cardId: cardOf(2), n: 2 } }])).toThrow(/has its one-tap card/);
    expect(() => fold([...mismatch, ev.hold(1, at(3 * day + 1)), { ...ask, payload: { ...ask.payload, held: true, holdId: holdOf(1) } }])).toThrow(/never held/);
  });

  it.each(['rule-wrong', 'exception', 'label-wrong'])('one tap records %s, and the card can then be marked done', (pick) => {
    const s = fold([...mismatch, ask, ev.reread(1, pick), ev.acted(1, 'replied', 'reply', true, at(6 * day + 1))]);
    expect(s.silentChecks[ridOf(1)]!.pick).toBe(pick);
    expect(s.cards[cardOf(1)]!.state).toBe('done');
    expect(s.checks).toEqual({});
  });

  it('`one-off` is not offered; a second tap, a tap on another card, and a tap with no card are refused', () => {
    expect(() => fold([...mismatch, ask, ev.reread(1, 'one-off')])).toThrow(/not a pick the one-tap card offers/);
    expect(() => fold([...mismatch, ask, ev.reread(1, 'exception'), { ...ev.reread(1, 'rule-wrong'), idempotency_key: 'reread:again' }])).toThrow(/already re-read/);
    expect(() => fold([...mismatch, ev.reread(1, 'exception')])).toThrow(/without its one-tap card/);
    const other = ev.reread(1, 'exception');
    expect(() => fold([...mismatch, ask, { ...other, payload: { ...other.payload, cardId: cardOf(2) } }])).toThrow(/without its one-tap card/);
  });

  it('the card is not done before its tap (the check is closed first)', () => {
    expect(() => fold([...mismatch, ask, ev.acted(1, 'replied', 'reply', true, at(6 * day))])).toThrow(/before its one-tap answer/);
  });

  it('expired or closed with No: the check is dropped, and no later tap can score it', () => {
    expect(() => fold([...mismatch, ask, ev.expired(1, false)])).toThrow(/checkDropped must be true/);
    const expired = fold([...mismatch, ask, ev.expired(1, true)]);
    expect(expired.silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', pick: null });
    expect(() => fold([...mismatch, ask, ev.expired(1, true), ev.reread(1, 'rule-wrong', at(22 * day))])).toThrow(/is expired/);
    expect(() => fold([...mismatch, ask, ev.declined(1), ev.reread(1, 'rule-wrong', at(7 * day))])).toThrow(/is declined/);
    // Answered, then expired: nothing is dropped.
    expect(() => fold([...mismatch, ask, ev.reread(1, 'label-wrong'), ev.expired(1, false)])).not.toThrow();
  });

  it('a one-tap card keeps its ruling for as long as it is open', () => {
    const upd: EventRecord = { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:cards', content_hash: null, type: 'card.updated', at: at(4 * day),
      idempotency_key: idem.cardUpdated(cardOf(1), 1), payload: { cardId: cardOf(1), itemId: itemOf(1), rulingId: null, held: false, holdId: null, reason: 'changed' } };
    expect(() => fold([...mismatch, ask, upd])).toThrow(/one-tap card: it keeps its ruling/);
  });
});

// ── Epochs ────────────────────────────────────────────────────────────────────────────────

describe('GUARD: an epoch commits to its seed when it opens and reveals that seed when it closes', () => {
  const start = [ev.seat()];

  it('opens with the hash only; the row holds no seed until the close', () => {
    const s = fold([...start, ev.epochOpened()]);
    expect(s.epochs['1']).toMatchObject({ epoch: 1, open: true, seed: null, silentPerMille: 100, draws: 0 });
    expect(JSON.stringify(s)).not.toContain(SEED);
    expect(Object.keys(ev.epochOpened().payload).sort()).toEqual(['epoch', 'nextSeedHash', 'seedHash', 'silentPerMille']);
    expect(() => validateEvent({ ...ev.epochOpened(), payload: { ...ev.epochOpened().payload, seed: SEED } })).toThrow(/BAD_PAYLOAD.*seed/);
  });

  it('closes with the seed it committed to; another seed is refused', () => {
    const s = fold([...start, ev.epochOpened(), ev.epochClosed()]);
    expect(s.epochs['1']).toMatchObject({ open: false, seed: SEED });
    expect(() => fold([...start, ev.epochOpened(), ev.epochClosed(1, SEED_2)])).toThrow(/not the one its opening committed to/);
    // A second close of the same epoch: asked of `applyEvent` (in a whole log, 12/4, V4, the event after a close must be the next opening).
    const twice = chain([...start, ev.epochOpened(), ev.epochClosed(), { ...ev.epochClosed(), idempotency_key: 'epoch-close:again' }]);
    let once = emptyState();
    for (const e of twice.slice(0, -1)) once = applyEvent(once, e);
    expect(() => applyEvent(once, twice.at(-1)!)).toThrow(/already closed/);
    expect(() => foldAll(twice)).toThrow(/an epoch closed just before this event/);
    expect(() => fold([...start, ev.epochClosed()])).toThrow(/unknown epoch/);
  });

  it('epochs are numbered from 1 with no gap, and one is open at a time', () => {
    expect(() => fold([...start, ev.epochOpened(2, SEED_2)])).toThrow(/opened before epoch 1/);
    expect(() => fold([...start, ev.epochOpened(), ev.epochOpened(2, SEED_2, 100, at(7 * day))])).toThrow(/while epoch 1 is open/);
    expect(() => fold([...start, ev.epochOpened(), { ...ev.epochOpened(), idempotency_key: 'epoch-open:again' }])).toThrow(/already opened/);
    const s = fold([...start, ev.epochOpened(), ev.epochClosed(), ev.epochOpened(2, SEED_2, 200, at(7 * day))]);
    expect(s.epochs['2']).toMatchObject({ open: true, silentPerMille: 200 });
  });
});

// ── The adapting recommendation in the ledger (spec 7.3, 7.4) ─────────────────────────────

describe('GUARD: what an adapted recommendation may never touch, checked in the fold', () => {
  const key = (over: Record<string, unknown> = {}) => ({ patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'accept', shapedBy: 'choices', ...over });

  it('the four fields are written together', () => {
    for (const k of ['patternKey', 'evidenceAction', 'shownAction', 'shapedBy']) {
      const { [k]: _, ...three } = key() as Record<string, unknown>;
      expect(() => validateEvent(ev.verdict(1, three)), k).toThrow(/BAD_PAYLOAD/);
    }
  });

  it('the kinds are an allowlist of two: a `dm` verdict with a pattern is refused', () => {
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE, key())])).not.toThrow();
    expect(() => fold([...head(), ...shown(1, FOLLOWER_FOLLOW, key({ patternKey: 'follow', evidenceAction: 'follow', shownAction: 'follow', shapedBy: 'evidence' }))])).not.toThrow();
    expect(() => fold([...head(), ...shown(1, DM_SKIP, key({ patternKey: 'skip', evidenceAction: 'skip', shownAction: 'reply' }))])).toThrow(/never adapts for linkedin\.dm\.skip/);
  });

  it('the evidence action is the ruling\'s own action, and `shapedBy` says truthfully which action is shown', () => {
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE, key({ evidenceAction: 'accept', shownAction: 'ignore' }))])).toThrow(/not the ruling's own action/);
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE, key({ shapedBy: 'evidence' }))])).toThrow(/shapedBy does not say/);
    expect(() => fold([...head(), ...shown(1, INVITE_IGNORE, key({ shownAction: 'ignore' }))])).toThrow(/shapedBy does not say/);
  });

  it('a held, silent, blind, escalated or null ruling is never shaped by choices', () => {
    const base = (over: Record<string, unknown> = {}) => [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE, over)];
    const refused = /only a shown card of a settled ruling is shaped by choices/;
    expect(() => fold([...base(), ev.hold(1, at(1)), ev.verdict(1, { verdict: 'held', reason: 'hold', showsRuling: false, ...key() })])).toThrow(refused);
    expect(() => fold([...base(), ev.drawn(1, INVITE_IGNORE), ev.verdict(1, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...key() })])).toThrow(refused);
    expect(() => fold([...base(), ev.verdict(1, { showsRuling: false, ...key() })])).toThrow(refused);
    expect(() => fold([...base({ answer: 'needs-you' }), ev.verdict(1, { reason: 'answer', ...key() })])).toThrow(refused);
    expect(() => fold([...base({ answer: 'null', basisKind: null }), ev.verdict(1, { reason: 'answer', ...key() })])).toThrow(refused);
    // The evidence line itself is allowed on any of them.
    const evidence = key({ shownAction: 'ignore', shapedBy: 'evidence' });
    expect(() => fold([...base(), ev.hold(1, at(1)), ev.verdict(1, { verdict: 'held', reason: 'hold', showsRuling: false, ...evidence })])).not.toThrow();
  });

  it('the ruling is unchanged by it: the ruling row of an adapted verdict is the row of a plain one', () => {
    const plain = fold([...head(), ...shown(1, INVITE_IGNORE)]);
    const adapted = fold([...head(), ...shown(1, INVITE_IGNORE, key())]);
    expect(adapted.rulings).toEqual(plain.rulings);
    expect(adapted.rulings[ridOf(1)]).toMatchObject({ decisionType: INVITE_IGNORE, answer: 'settle' });
  });
});

// ── The plumbing ──────────────────────────────────────────────────────────────────────────

describe('the folds\' plumbing', () => {
  it('every id a new reducer reads is named by its payload (touchedKeys)', () => {
    expect(touchedKeys(ev.outcome(1, 'replied', 'thread', REPLIED, at(60)).payload)).toMatchObject({
      items: [itemOf(1)], holds: [itemOf(1)], rulings: [ridOf(1)], verdicts: [ridOf(1)], outcomes: [ridOf(1)], silentChecks: [ridOf(1)], seats: [SEAT],
    });
    // An opening and a close read every earlier epoch (no seed hash and no seed twice); a draw reads its own.
    expect(touchedKeys(ev.epochOpened(3).payload).epochs).toEqual(['3', '2', '1']);
    expect(touchedKeys(ev.epochClosed(3).payload).epochs).toEqual(['3', '2', '1']);
    expect(touchedKeys(ev.drawn(1, DM_REPLY).payload)).toMatchObject({ epochs: ['1', '0'], silentChecks: [ridOf(1)], holds: [itemOf(1)] });
    expect(touchedKeys(story()[3]!.payload).epochs).toEqual([]);
  });

  it('foldAll (which gives each reducer only the rows its payload names) agrees with applying every event to the whole state', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ...shown(2, INVITE_IGNORE), ...silent(3, INVITE_ACCEPT),
      ev.outcome(1, 'no-reply', 'thread', NO_REPLY, dueDm), ev.cardOpened(1, 'dm', { ask: 'deliberate' }, at(3 * day + 5)), ev.reread(1, 'exception'),
      ev.outcome(2, 'gone', 'connections', GONE, at(4 * day)), ev.acted(2, 'ignored', 'ignore', true, at(4 * day + 1)),
      ev.outcome(3, 'accepted', 'connections', ACCEPTED, at(5 * day)), ev.epochClosed(), ev.epochOpened(2, SEED_2, 100, at(7 * day))];
    const events = chain(recs);
    const whole = events.reduce((s, e) => applyEvent(s, e), emptyState());
    expect(canonicalize(foldAll(events))).toBe(canonicalize(whole));
    expect(Object.keys(whole.outcomes)).toHaveLength(3);
    expect(whole.epochs['1']).toMatchObject({ draws: 2, open: false });
  });
});
