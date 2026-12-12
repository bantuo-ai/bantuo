import { describe, expect, it } from 'vitest';
import { canonicalize } from '../src/canonical.ts';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { applyEvent, emptyState, foldAll, FoldError, killSwitchCovers, touchedKeys, viewOf, type FoldState } from '../src/folds/index.ts';
import { createHash } from 'node:crypto';
import { idem } from '../src/idempotency.ts';
import { KILL_SWITCH_OFF, KILL_SWITCH_SCOPES, planKillSwitch } from '../src/killswitch.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import { eligible } from '../src/sampler.ts';
import { Act } from '../src/act.ts';
import { PERSON, SEAT } from './fixtures.ts';
import { at, chain, DM_REPLY, ev, head, INVITE_IGNORE, itemOf, ridOf, silent } from './p5-fixtures.ts';

/**
 * GAP-193(e): the persisted, per-person and per-channel kill switch, in core. Every test marked GUARD was run with its
 * guard taken out on purpose and seen to fail (the sabotage table is in the PR).
 */

const h = (x: string) => createHash('sha256').update(x).digest('hex');
const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const person = { person_id: PERSON, actor_kind: 'person' as const, actor_id: PERSON, content_hash: null };

const ks = {
  on: (scope: string, n: number, t = at(1)): EventRecord => ({ ...person, type: 'killswitch.on', at: t, idempotency_key: idem.killSwitch(scope, n), payload: { scope, n } }),
  off: (scope: string, n: number, t = at(1)): EventRecord => ({ ...person, type: 'killswitch.off', at: t, idempotency_key: idem.killSwitch(scope, n),
    payload: { scope, n, actHash: h(`act ${scope} ${n}`), assertionHash: h(`assertion ${scope} ${n}`) } }),
};

/** Item n of a decision type, ruled, with the verdict row 3 gives under a switch. */
const underSwitch = (n: number, decisionType: string): EventRecord[] => [
  ev.item(n, decisionType.split('.')[1]!), ev.ruling(n, decisionType), ev.verdict(n, { verdict: 'card', reason: 'killswitch', showsRuling: false }),
];

describe('the vocabulary: killswitch.on and killswitch.off (version 6)', () => {
  it('are person events only, with no content, and their payloads lint clean', () => {
    expect(EVENTS['killswitch.on']).toMatchObject({ group: 'safety', actors: ['person'], content: 'none' });
    expect(EVENTS['killswitch.off']).toMatchObject({ group: 'safety', actors: ['person'], content: 'none' });
    expect(lintPayloadSchema(EVENTS['killswitch.on'].payload!)).toEqual([]);
    expect(lintPayloadSchema(EVENTS['killswitch.off'].payload!)).toEqual([]);
  });

  it('GUARD: a seat cannot write either, on or off (I5, and the founder\'s 12/11 rule: only the person flips it)', () => {
    for (const r of [ks.on('person', 1), ks.off('person', 2)]) {
      expect(() => validateEvent({ ...r, actor_kind: 'seat', actor_id: SEAT })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
      expect(() => validateEvent({ ...r, actor_kind: 'plane', actor_id: 'plane:queue' })).toThrow(expect.objectContaining({ code: 'ACTOR_NOT_ALLOWED' }));
    }
  });

  it('an off carries the passkey act hash and assertion hash; a scope is the person or a known channel', () => {
    expect(() => validateEvent({ ...ks.off('person', 2), payload: { scope: 'person', n: 2 } })).toThrow();
    expect(() => validateEvent(ks.on('slack', 1))).toThrow();
    expect(() => validateEvent(ks.off('linkedin', 1))).toThrow(); // an off is never the first switch
    for (const s of KILL_SWITCH_SCOPES) expect(() => validateEvent(ks.on(s, 1))).not.toThrow();
  });

  it('a log that holds either states vocabulary 6; a log without one states what it did', () => {
    expect(vocabularyVersionOf(['item.observed', 'killswitch.on'])).toBe(6);
    expect(vocabularyVersionOf(['skips.reported', 'killswitch.off'])).toBe(6);
    expect(vocabularyVersionOf(['item.observed', 'skips.reported'])).toBe(5);
    expect(vocabularyVersionOf(['receipt.issued', 'epoch.abandoned'])).toBe(4);
    expect(vocabularyVersionOf(['item.observed'])).toBe(1);
  });

  it('the off act names its scope and nothing else', () => {
    const base = { person: PERSON, nonce: h('n'), expiresAt: '2026-12-11T10:00:00Z' };
    expect(Act.safeParse({ type: 'killswitch.off', ids: { scope: 'linkedin' }, ...base }).success).toBe(true);
    expect(Act.safeParse({ type: 'killswitch.off', ids: { scope: 'nowhere' }, ...base }).success).toBe(false);
    expect(Act.safeParse({ type: 'killswitch.off', ids: { scope: 'person', holdId: h('x') }, ...base }).success).toBe(false);
  });
});

describe('the fold: one row per scope, switched on and off in turn', () => {
  it('on, off, on again: the row follows, and persists in the fold as the log says', () => {
    const s1 = fold([...head(), ks.on('linkedin', 1, at(1))]);
    expect(s1.killSwitches['linkedin']).toMatchObject({ scope: 'linkedin', on: true, n: 1, offSeq: null });
    const s2 = fold([...head(), ks.on('linkedin', 1, at(1)), ks.off('linkedin', 2, at(2))]);
    expect(s2.killSwitches['linkedin']).toMatchObject({ on: false, n: 2 });
    const s3 = fold([...head(), ks.on('linkedin', 1, at(1)), ks.off('linkedin', 2, at(2)), ks.on('linkedin', 3, at(3))]);
    expect(s3.killSwitches['linkedin']).toMatchObject({ on: true, n: 3 });
    expect(Object.keys(s3.killSwitches)).toEqual(['linkedin']);
  });

  it('GUARD: an on while on, an off while off, a gap in the count or a key that names another switch is refused', () => {
    expect(() => fold([...head(), ks.on('person', 1), ks.on('person', 3)])).toThrow(FoldError);
    expect(() => fold([...head(), ks.off('person', 2)])).toThrow(FoldError);
    expect(() => fold([...head(), ks.on('person', 1), { ...ks.off('person', 2), idempotency_key: idem.killSwitch('person', 4) }])).toThrow(/key does not name/);
    expect(() => fold([...head(), { ...ks.on('person', 1), idempotency_key: idem.killSwitch('linkedin', 1) }])).toThrow(/key does not name/);
    // An even switch written as `on` (n odd/even says which way it goes).
    expect(() => fold([...head(), ks.on('person', 1), { ...ks.off('person', 2), type: 'killswitch.on', payload: { scope: 'person', n: 2 } }])).toThrow(FoldError);
  });

  it('killSwitchCovers: the person\'s switch covers every channel; a channel\'s covers itself only', () => {
    const p = fold([...head(), ks.on('person', 1)]);
    expect(killSwitchCovers(p, 'linkedin')).toBe(true);
    expect(killSwitchCovers(p, 'email')).toBe(true);
    const e = fold([...head(), ks.on('email', 1)]);
    expect(killSwitchCovers(e, 'linkedin')).toBe(false);
    expect(killSwitchCovers(e, 'email')).toBe(true);
    expect(killSwitchCovers(emptyState(), 'linkedin')).toBe(false);
    expect(killSwitchCovers({}, 'linkedin')).toBe(false);
  });
});

describe('a ruling recorded under a switch', () => {
  it('GUARD: its row says so, under the person\'s switch or its channel\'s; not under another channel\'s, nor after the switch is off', () => {
    const p = fold([...head(), ks.on('person', 1), ...underSwitch(1, DM_REPLY)]);
    expect(p.rulings[ridOf(1)]!.killSwitch).toBe(true);
    const c = fold([...head(), ks.on('linkedin', 1), ...underSwitch(1, DM_REPLY)]);
    expect(c.rulings[ridOf(1)]!.killSwitch).toBe(true);
    const other = fold([...head(), ks.on('email', 1), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1)]);
    expect('killSwitch' in other.rulings[ridOf(1)]!).toBe(false);
    const after = fold([...head(), ks.on('linkedin', 1), ks.off('linkedin', 2), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1)]);
    expect('killSwitch' in after.rulings[ridOf(1)]!).toBe(false);
  });

  it('GUARD: it is never drawn silent (check.drawn is refused), so the sampler cannot hide a draw behind the switch', () => {
    expect(() => fold([...head(), ks.on('person', 1), ...silent(1, DM_REPLY)])).toThrow(/kill switch, so it is never silent/);
    expect(() => fold([...head(), ks.on('linkedin', 1), ...silent(1, DM_REPLY)])).toThrow(/kill switch/);
    // Off again: the same draw folds.
    expect(() => fold([...head(), ks.on('linkedin', 1), ks.off('linkedin', 2), ...silent(1, DM_REPLY)])).not.toThrow();
    // And core's sampler rule agrees (the ledger reads the row; the verifier recomputes it).
    expect(eligible({ answer: 'settle', action: 'reply', edgeChecks: 0, held: false, inView: false, killSwitch: true, planted: false, listed: true, anchored: true,
      observedAt: at(1), rulingAt: at(2), outcomes: [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }] })).toEqual({ eligible: false, reason: 'killswitch' });
  });

  it('GUARD: its verdict is row 3 (a card for the reason killswitch, not shown), or held; anything else is refused', () => {
    expect(() => fold([...head(), ks.on('person', 1), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1)])).toThrow(/recorded under a kill switch/);
    expect(() => fold([...head(), ks.on('person', 1), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY),
      ev.verdict(1, { verdict: 'card', reason: 'killswitch', showsRuling: true })])).toThrow(/recorded under a kill switch/);
    expect(() => fold([...head(), ks.on('person', 1), ev.item(1, 'dm'), ev.hold(1, at(1)), ev.ruling(1, DM_REPLY),
      ev.verdict(1, { verdict: 'held', reason: 'hold', showsRuling: false })])).not.toThrow();
  });

  it('GUARD: the reason killswitch is never given to a ruling no switch covered', () => {
    expect(() => fold([...head(), ...underSwitch(1, DM_REPLY)])).toThrow(/no kill switch covered/);
    expect(() => fold([...head(), ks.on('email', 1), ...underSwitch(1, INVITE_IGNORE)])).toThrow(/no kill switch covered/);
  });

  it('GUARD: viewOf loads every scope\'s row for a ruling, so a ledger folding one event at a time agrees with foldAll', () => {
    expect(touchedKeys(ks.on('linkedin', 1).payload).killSwitches).toEqual(['linkedin']);
    const recs = chain([...head(), ks.on('linkedin', 1), ...underSwitch(1, DM_REPLY)]);
    let state: FoldState = emptyState();
    for (const e of recs) {
      const next = applyEvent(viewOf(state, e), e);
      const merged: Record<string, unknown> = {};
      for (const k of Object.keys(state) as (keyof FoldState)[]) merged[k] = { ...state[k], ...next[k] };
      state = merged as unknown as FoldState;
    }
    expect(canonicalize(state)).toBe(canonicalize(foldAll(recs)));
    expect(state.rulings[ridOf(1)]!.killSwitch).toBe(true);
  });
});

describe('off is off', () => {
  it('a log with no switch folds byte for byte as before: no kill-switch row, no killSwitch key on any ruling row', () => {
    const s = fold([...head(), ...silent(1, DM_REPLY), ev.item(2, 'invite'), ev.ruling(2, INVITE_IGNORE), ev.verdict(2)]);
    expect(s.killSwitches).toEqual({});
    for (const r of Object.values(s.rulings)) expect(Object.keys(r)).not.toContain('killSwitch');
    expect(touchedKeys(ev.ruling(1, DM_REPLY).payload).killSwitches).toEqual([]);
    expect(itemOf(1)).toBe(s.rulings[ridOf(1)]!.itemId);
  });
});

describe('planKillSwitch: what the edge reads before it reads anything', () => {
  it('goes only when the plan says exactly false for the person and the channel', () => {
    expect(planKillSwitch({ killSwitch: KILL_SWITCH_OFF }, 'linkedin')).toEqual({ stop: false });
    expect(planKillSwitch({ killSwitch: { ...KILL_SWITCH_OFF, channels: { ...KILL_SWITCH_OFF.channels, email: true } } }, 'linkedin')).toEqual({ stop: false });
  });

  it('GUARD: stops for the person\'s switch, the channel\'s, and anything it cannot read (fail closed)', () => {
    expect(planKillSwitch({ killSwitch: { ...KILL_SWITCH_OFF, person: true } }, 'linkedin')).toEqual({ stop: true, scope: 'person' });
    expect(planKillSwitch({ killSwitch: { ...KILL_SWITCH_OFF, channels: { ...KILL_SWITCH_OFF.channels, linkedin: true } } }, 'linkedin')).toEqual({ stop: true, scope: 'linkedin' });
    for (const bad of [null, {}, { killSwitch: null }, { killSwitch: { person: false } }, { killSwitch: { person: 'false', channels: KILL_SWITCH_OFF.channels } },
      { killSwitch: { ...KILL_SWITCH_OFF, channels: { linkedin: false, email: false } } }, { killSwitch: { ...KILL_SWITCH_OFF, extra: false } }, []]) {
      expect(planKillSwitch(bad, 'linkedin')).toEqual({ stop: true, scope: 'unreadable' });
    }
  });
});
