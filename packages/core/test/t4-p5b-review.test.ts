import { describe, expect, it } from 'vitest';
import { EVENTS, EVENT_TYPES_SINCE, VOCABULARY_VERSION, VOCABULARY_VERSIONS, vocabularyVersionOf } from '../src/events.ts';
import { abandonedCheckIds, applyEvent, emptyState, foldAll, LEFT_OUT_REASONS, rulingInView, viewOf, type FoldState } from '../src/folds/index.ts';
import { measures, silentCheckHidden, silentStatus } from '../src/folds/measures.ts';
import { canonicalize } from '../src/canonical.ts';
import { idem } from '../src/idempotency.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { eligible, NEVER_SILENT, type EligibilityInput } from '../src/sampler.ts';
import { EPOCH_ABANDON_REASONS } from '../src/wire.ts';
import { PERSON, story } from './fixtures.ts';
import {
  at, cardOf, chain, contentOf, day, DM_REPLY, DM_SKIP, ev, head, itemOf, REPLIED, ridOf, SEED, SEED_2, silent, weekTurn
} from './p5-fixtures.ts';

/**
 * The review of 12/3 on T4 P5 piece B (PR #11457), core's part: `inView` and `listed` in
 * eligibility, `item.observed.manifestListed`, and `epoch.abandoned`. Every guard here was
 * broken on purpose in the source and its test seen to fail (the PR lists them).
 */

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const abandoned = (epoch = 1, reason: string = 'operator-stop', t = at(3 * day)): EventRecord => ({
  person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:sampler', content_hash: null, type: 'epoch.abandoned', at: t,
  idempotency_key: idem.epochAbandoned(epoch), payload: { epoch, reason },
});

describe('GUARD (finding 1): a ruling in view is never silent', () => {
  const ok: EligibilityInput = {
    answer: 'settle', action: 'reply', edgeChecks: 0, held: false, inView: false, killSwitch: false, planted: false, listed: true, anchored: true,
    observedAt: at(1), rulingAt: at(2), outcomes: [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }],
  };

  it('`inView` must be exactly false: true, a missing field and any other value are `in-view`', () => {
    expect(eligible(ok)).toEqual({ eligible: true });
    for (const v of [true, undefined, null, 0, '', 'false']) expect(eligible({ ...ok, inView: v } as never), String(v)).toEqual({ eligible: false, reason: 'in-view' });
    const { inView: _, ...without } = ok;
    expect(eligible(without as never)).toEqual({ eligible: false, reason: 'in-view' });
  });

  it('the reasons are tried in the list\'s order: `in-view` after `held`, `unlisted` before `unscorable`', () => {
    expect(NEVER_SILENT).toEqual(['planted', 'held', 'in-view', 'killswitch', 'answer', 'validation', 'late', 'unanchored', 'unlisted', 'unscorable']);
    expect(eligible({ ...ok, held: true, inView: true })).toEqual({ eligible: false, reason: 'held' });
    expect(eligible({ ...ok, inView: true, killSwitch: true })).toEqual({ eligible: false, reason: 'in-view' });
    expect(eligible({ ...ok, listed: false, outcomes: [] })).toEqual({ eligible: false, reason: 'unlisted' });
  });

  it('rulingInView: an open, deferred or parked card of the item, or any earlier ruling on the observation', () => {
    expect(rulingInView([], 0)).toBe(false);
    expect(rulingInView([{ state: 'done' }, { state: 'declined' }, { state: 'expired' }], 0)).toBe(false);
    for (const state of ['open', 'deferred', 'parked'] as const) expect(rulingInView([{ state: 'done' }, { state }], 0), state).toBe(true);
    expect(rulingInView([], 1)).toBe(true);
    // Anything that is not a list and a count is in view.
    expect(rulingInView(undefined as never, 0)).toBe(true);
    expect(rulingInView([], undefined as never)).toBe(true);
    expect(rulingInView([], -1)).toBe(true);
  });
});

describe('GUARD (finding 2): only a listed manifest makes a ruling eligible, and the log says which', () => {
  const ok: EligibilityInput = {
    answer: 'settle', action: 'skip', edgeChecks: 0, held: false, inView: false, killSwitch: false, planted: false, listed: true, anchored: true,
    observedAt: at(1), rulingAt: at(2), outcomes: [{ outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip'] }],
  };

  it('`listed` must be exactly true: false, a missing field and any other value are `unlisted`', () => {
    expect(eligible(ok)).toEqual({ eligible: true });
    for (const v of [false, undefined, null, 1, 'true']) expect(eligible({ ...ok, listed: v } as never), String(v)).toEqual({ eligible: false, reason: 'unlisted' });
    const { listed: _, ...without } = ok;
    expect(eligible(without as never)).toEqual({ eligible: false, reason: 'unlisted' });
  });

  it('`manifestListed` is written only as true: false and null are refused, so an item without it keeps its bytes', () => {
    const item = story().find((r) => r.type === 'item.observed')!;
    const withFlag = (v: unknown) => ({ ...item, payload: { ...item.payload, manifestListed: v } });
    expect(validateEvent(withFlag(true)).payload['manifestListed']).toBe(true);
    for (const v of [false, null, 'true', 1]) expect(() => validateEvent(withFlag(v)), String(v)).toThrow(/BAD_PAYLOAD/);
    // An item without the field comes back without it: nothing is defaulted in.
    expect(Object.keys(validateEvent(item).payload)).not.toContain('manifestListed');
    expect(canonicalize(validateEvent(item).payload)).toBe(canonicalize(item.payload));
  });

  it('the item row carries the flag only when the LATEST observation did', () => {
    /** The fixture's item without the two optional facts (it carries both since 12/5). */
    const bare = (r: EventRecord): EventRecord => { const { manifestListed: _l, patternFields: _f, ...pl } = r.payload; return { ...r, payload: pl }; };
    const listed = (r: EventRecord): EventRecord => ({ ...bare(r), payload: { ...bare(r).payload, manifestListed: true } });
    const plain = fold([...head(), bare(ev.item(1, 'dm'))]);
    expect(Object.keys(plain.items[itemOf(1)]!)).not.toContain('manifestListed');
    const first = fold([...head(), listed(ev.item(1, 'dm'))]);
    expect(first.items[itemOf(1)]!.manifestListed).toBe(true);
    // A change observed under a manifest that is not listed: the flag goes.
    const changed: EventRecord = { ...ev.item(1, 'dm', at(5)), idempotency_key: idem.itemChanged(itemOf(1), 2), payload: { ...bare(ev.item(1, 'dm', at(5))).payload, contentHash: contentOf(901) } };
    const second = fold([...head(), listed(ev.item(1, 'dm')), changed]);
    expect(Object.keys(second.items[itemOf(1)]!)).not.toContain('manifestListed');
    expect(second.items[itemOf(1)]!.observations).toBe(2);
    expect(fold([...head(), bare(ev.item(1, 'dm')), listed(changed)]).items[itemOf(1)]!.manifestListed).toBe(true);
  });
});

describe('GUARD (finding 4): epoch.abandoned', () => {
  it('is the one name vocabulary version 2 adds; a log without it is a version-1 log', () => {
    // 12/5: version 3 added the two names that say when adaptation is on; `epoch.abandoned` is still the one name of version 2.
    expect(VOCABULARY_VERSION).toBe(9); // 12/22: version 9 gave a payload to `key.shredded` (per-party keys P4); 12/14: version 8 added `card.closed` (the queue close for answered cards); 12/12: version 7 gave payloads to the two re-draft events (cutover gap C6); 12/11: version 6 gave payloads to `killswitch.on` and `killswitch.off` (GAP-193(e))
    expect(VOCABULARY_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(EVENT_TYPES_SINCE).toEqual({ 2: ['epoch.abandoned'], 3: ['adapt.started', 'adapt.stopped'], 4: ['receipt.issued', 'log.restored'], 5: ['skips.reported'], 6: ['killswitch.on', 'killswitch.off'], 7: ['draft.redraft_requested', 'draft.redrafted', 'draft.edited'], 8: ['card.closed'], 9: ['key.shredded'] });
    expect(EVENTS['epoch.abandoned']).toMatchObject({ group: 'sampler', actors: ['plane'], content: 'none' });
    expect(vocabularyVersionOf(head().map((r) => r.type))).toBe(1);
    expect(vocabularyVersionOf([...head(), abandoned()].map((r) => r.type))).toBe(2);
    expect(vocabularyVersionOf([])).toBe(1);
  });

  it('its payload is an epoch and a reason from a closed list, and never a seed', () => {
    expect(EPOCH_ABANDON_REASONS).toEqual(['operator-stop', 'seed-lost']);
    for (const reason of EPOCH_ABANDON_REASONS) expect(() => validateEvent(abandoned(1, reason))).not.toThrow();
    expect(() => validateEvent(abandoned(1, 'bored'))).toThrow(/BAD_PAYLOAD/);
    expect(() => validateEvent({ ...abandoned(), payload: { epoch: 1, reason: 'seed-lost', seed: SEED } })).toThrow(/unrecognised key\(s\): seed/);
    expect(() => validateEvent({ ...abandoned(), actor_kind: 'seat' })).toThrow(/ACTOR_NOT_ALLOWED/);
    expect(() => validateEvent({ ...abandoned(), content_hash: SEED })).toThrow(/CONTENT_NOT_ALLOWED/);
  });

  it('an abandoned epoch is not open, has no seed, and says why; the next epoch may open', () => {
    const s = fold([...head(), abandoned(1, 'seed-lost'), ev.epochOpened(2, SEED_2, 100, at(3 * day + 1))]);
    expect(s.epochs['1']).toMatchObject({ open: false, seed: null, closedSeq: null, abandoned: 'seed-lost', abandonedSeq: 8 });
    expect(s.epochs['2']).toMatchObject({ open: true, silentPerMille: 100 });
    // An epoch that was not abandoned has exactly the row it had.
    expect(Object.keys(s.epochs['2']!).sort()).toEqual(['closedSeq', 'draws', 'epoch', 'lastSeq', 'nextSeedHash', 'open', 'openedAt', 'openedSeq', 'seed', 'seedHash', 'silentPerMille']);
  });

  it('only an open epoch is abandoned, once; an abandoned epoch never closes', () => {
    expect(() => fold([ev.seat(), abandoned()])).toThrow(/abandon of unknown epoch 1/);
    expect(() => fold([...head(), abandoned(), { ...abandoned(), idempotency_key: 'again' }])).toThrow(/not open/);
    // A closed epoch is never abandoned. (Asked with the next epoch open, as a log has it after a close: 12/4, V4.)
    expect(() => fold([...head(), ...weekTurn(), abandoned(1, 'operator-stop', at(8 * day))])).toThrow(/not open/);
    expect(() => fold([...head(), abandoned(), ev.epochClosed()])).toThrow(/was abandoned: it never closes/);
  });

  it('no ruling is drawn in an abandoned epoch', () => {
    const late = [ev.item(2, 'dm', at(4 * day)), ev.ruling(2, DM_REPLY, {}, at(4 * day + 1)), ev.drawn(2, DM_REPLY, { dueAt: at(9 * day) }, at(4 * day + 1))];
    expect(() => fold([...head(), abandoned(), ...late])).toThrow(/draw in epoch 1, which was abandoned \(operator-stop\)/);
    // The same draw with the epoch still open folds.
    expect(fold([...head(), ...late]).silentChecks[ridOf(2)]).toMatchObject({ result: 'open' });
  });

  it('EVERY check of the epoch is left out: the open ones, and the ones already scored (their outcome row stops scoring too)', () => {
    const recs = [
      ...head(), ...silent(1, DM_REPLY), ...silent(2, DM_SKIP), ...silent(3, DM_REPLY),
      ev.outcome(1, 'replied', 'thread', REPLIED, at(60)),   // a match
      ev.outcome(2, 'replied', 'thread', REPLIED, at(61)),   // a mismatch
    ];
    const before = fold(recs);
    expect([1, 2, 3].map((n) => before.silentChecks[ridOf(n)]!.result)).toEqual(['match', 'mismatch', 'open']);
    expect(before.outcomes[ridOf(1)]!.scored).not.toBeNull();
    const after = fold([...recs, abandoned()]);
    const seq = recs.length + 1;
    for (const n of [1, 2, 3]) expect(after.silentChecks[ridOf(n)], String(n)).toMatchObject({ result: 'left-out', leftOut: 'epoch-abandoned', lastSeq: seq });
    expect(after.outcomes[ridOf(1)]).toMatchObject({ scored: null, lastSeq: seq });
    expect(after.outcomes[ridOf(2)]).toMatchObject({ scored: null, lastSeq: seq });
    // What was scored on is kept on the check's row; only the result and the reason change.
    expect(after.silentChecks[ridOf(1)]).toMatchObject({ outcome: 'replied', scoredSeq: before.silentChecks[ridOf(1)]!.scoredSeq });
    expect(LEFT_OUT_REASONS).toContain('epoch-abandoned');
    // Nothing of it is counted, and nothing of it is hidden any more.
    const m = measures(after, { now: at(4 * day) }).find((x) => x.kind === 'dm')!;
    expect(m.silent).toMatchObject({ matches: 0, misses: 0, open: 0, awaitingAnswer: 0, leftOutAbandoned: 3 });
    for (const n of [1, 2, 3]) {
      expect(silentStatus(after, after.silentChecks[ridOf(n)]!, at(4 * day))).toBe('left-out-abandoned');
      expect(silentCheckHidden(after, after.silentChecks[ridOf(n)]!, at(4 * day))).toBe(false);
    }
    // An outcome that arrives afterwards is recorded and scores nothing.
    const later = fold([...recs, abandoned(), ev.outcome(3, 'replied', 'thread', REPLIED, at(5 * day))]);
    expect(later.silentChecks[ridOf(3)]).toMatchObject({ result: 'left-out', leftOut: 'epoch-abandoned' });
    expect(later.outcomes[ridOf(3)]!.scored).toBeNull();
  });

  it('a check of ANOTHER epoch is not touched', () => {
    const recs = [
      ...head(), ...silent(1, DM_REPLY), ev.epochClosed(1, SEED, at(7 * day)), ev.epochOpened(2, SEED_2, 100, at(7 * day)),
      ev.item(2, 'dm', at(7 * day + 1)), ev.ruling(2, DM_REPLY, {}, at(7 * day + 2)), ev.drawn(2, DM_REPLY, { epoch: 2, dueAt: at(12 * day) }, at(7 * day + 2)),
      { ...ev.silentVerdict(2), at: at(7 * day + 2) }, abandoned(2, 'operator-stop', at(8 * day)),
    ];
    const s = fold(recs);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'open', leftOut: null });
    expect(s.silentChecks[ridOf(2)]).toMatchObject({ result: 'left-out', leftOut: 'epoch-abandoned' });
  });

  it('foldAll (which loads only the rows an event names) gives what applyEvent gives on the whole state: viewOf names the epoch\'s checks', () => {
    const recs = chain([...head(), ...silent(1, DM_REPLY), ...silent(2, DM_SKIP), ev.outcome(1, 'replied', 'thread', REPLIED, at(60)), abandoned()]);
    let whole: FoldState = emptyState();
    for (const e of recs) whole = applyEvent(whole, e);
    expect(canonicalize(foldAll(recs))).toBe(canonicalize(whole));
    const last = recs.at(-1)!;
    const before = foldAll(recs.slice(0, -1));
    expect(abandonedCheckIds(before.silentChecks, 1)).toEqual([ridOf(1), ridOf(2)].sort());
    expect(Object.keys(viewOf(before, last).silentChecks).sort()).toEqual([ridOf(1), ridOf(2)].sort());
    expect(Object.keys(viewOf(before, last).outcomes)).toEqual([ridOf(1)]);
    // A view without them would leave the checks open: that is what `viewOf` is for.
    const bare = applyEvent({ ...emptyState(), epochs: before.epochs }, last);
    expect(bare.silentChecks).toEqual({});
  });
});

describe('silentCheckHidden: what the ledger holds a card back for, and what check 9 recomputes', () => {
  it('hidden while open inside 30 days and while a mismatch waits for its one-tap card; revealed otherwise', () => {
    const open = fold([...head(), ...silent(1, DM_REPLY)]);
    const k = (s: FoldState) => s.silentChecks[ridOf(1)]!;
    expect(silentCheckHidden(open, k(open), at(3))).toBe(true);
    expect(silentCheckHidden(open, k(open), at(2 + 30 * day))).toBe(false);          // not observed: revealed
    const held = fold([...head(), ...silent(1, DM_REPLY), ev.hold(1)]);
    expect(silentCheckHidden(held, k(held), at(40))).toBe(false);                    // held after the draw: its card is shown
    const match = fold([...head(), ...silent(1, DM_REPLY), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))]);
    expect(silentCheckHidden(match, k(match), at(61))).toBe(false);
    const mismatch = [...head(), ...silent(1, DM_SKIP), ev.outcome(1, 'replied', 'thread', REPLIED, at(60))];
    const waiting = fold(mismatch);
    expect(silentCheckHidden(waiting, k(waiting), at(61))).toBe(true);               // a mismatch with no one-tap card yet
    const asked = fold([...mismatch, ev.cardOpened(1, 'dm', { ask: 'deliberate' }, at(62))]);
    expect(asked.silentChecks[ridOf(1)]!.askCardId).toBe(cardOf(1));
    expect(silentCheckHidden(asked, k(asked), at(63))).toBe(false);                  // the one-tap card is what reveals it
  });
});
