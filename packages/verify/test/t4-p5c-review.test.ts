import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  drawU, foldAll, idem, isDrawn, manifestHash, noReplyDueOf, ONE_TAP_TURN_DAYS, rulingId, silentCheckHidden, silentStatus, tupleHash,
  type EventRecord, type Hex256, type PackManifest,
} from '@bantuo/core';
import { verifyText, type VerifyOptions } from '../src/report.ts';
import {
  at, cardOf, chain, contentOf, DAY, DM_SKIP, export3, holdOf, INVITE_IGNORE, itemOf, MANIFEST, PERSON, ridOf, SEAT, SEED_1, Story,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The review of 12/3 on the ledger's outcomes endpoint (PR #11470), the verifier's part.
 * Check 8 dates a `no-reply` by the RULING's own due time (core's `noReplyDueOf`), never by a
 * card, and holds `check.drawn.dueAt` to the same value. Check 9 agrees with the ledger, with
 * no new event, on when a mismatch that cannot be asked about stops being hidden (core's
 * `oneTapBar`). Every test marked GUARD breaks one thing in a log an honest ledger would
 * write, chains it again, and expects the named check to fail; each guard was also taken out
 * of the verifier (or core) on purpose and its test seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number, opts: VerifyOptions = {}) => verify(x, opts).checks.find((c) => c.id === id)!;
const sha = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const seat = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT } as const;
const person = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;

/** A second ruling on item n's observation, under a tuple the seed does not draw: a card verdict, with no card yet. */
function second(s: Story, n: number, decisionType: string): string {
  for (let i = 0; i < 20_000; i++) {
    const th = tupleHash({ rules: [], model: 'claude-sonnet-5-5', promptHash: sha(`p5c second ${i}`), extractorVersion: '0.1.0', harness: 'claude-code' });
    const rid = rulingId(itemOf(n), 1, contentOf(n), th);
    if (isDrawn(drawU(s.seed, rid), 200)) continue;
    const t = s.tick();
    s.push({ ...seat, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(itemOf(n), 1, contentOf(n), th), content_hash: sha(`cipher ${n}`),
      payload: { rulingId: rid, itemId: itemOf(n), observation: 1, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9,
        contentHash: contentOf(n), tupleHash: th, edgeChecks: [], hasDraft: false, seatId: SEAT } });
    s.push({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t, idempotency_key: idem.verdict(rid as never),
      payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: true } });
    return rid;
  }
  throw new Error('no tuple');
}
const openCard = (s: Story, n: number, kind: string, rid: string, k = 1): EventRecord => s.push({ ...plane, type: 'card.opened', actor_id: 'plane:cards', at: s.tick(),
  idempotency_key: idem.cardOpened(itemOf(n), k), payload: { cardId: cardOf(n, k), itemId: itemOf(n), n: k, kind, rulingId: rid, held: false, holdId: null, dueAt: at(s.t + 14 * DAY) } });
const voidRuling = (s: Story, rid: string): EventRecord => s.push({ ...plane, type: 'ruling.voided', actor_id: 'plane:items', at: s.tick(),
  idempotency_key: idem.rulingVoided(rid as never), payload: { rulingId: rid, reason: 'content-changed', replacedContentHash: sha('grown') } });
const hold = (s: Story, n: number): EventRecord => s.push({ ...seat, type: 'hold.raised', at: s.tick(), idempotency_key: idem.hold(itemOf(n), 1), content_hash: sha('hold cipher'),
  payload: { holdId: holdOf(n), itemId: itemOf(n), reason: 'instruction', raisedBy: SEAT } });
const release = (s: Story, n: number): EventRecord => s.push({ ...person, type: 'hold.released', at: s.tick(), idempotency_key: idem.holdReleased(holdOf(n)),
  payload: { holdId: holdOf(n), itemId: itemOf(n), actHash: sha('act'), assertionHash: sha('assertion') } });

// ── Finding 1 ────────────────────────────────────────────────────────────────────────────

describe('check 8: a `no-reply` is due at its ruling\'s OWN time, for every ruling alike (finding 1)', () => {
  it('GUARD: `check.drawn.dueAt` must be the ruling\'s time plus the kind\'s due days: a draw dated by any other clock fails (DRAW_DUE_NOT_RULINGS)', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, INVITE_IGNORE).silent).toBe(true);
    const good = export3(s.events());
    expect(verify(good).checks.filter((c) => c.status === 'fail')).toEqual([]);
    const draw = s.recs.find((r) => r.type === 'check.drawn')!;
    const rulingAt = s.recs.find((r) => r.type === 'ruling.recorded')!.at;
    expect(draw.payload['dueAt']).toBe(noReplyDueOf(rulingAt, 14));
    // One second late (a fresh clock read at the draw), the card's days of another kind, and one second early.
    for (const dueAt of [noReplyDueOf(at(s.t), 14)!.replace('.000Z', '.001Z'), noReplyDueOf(rulingAt, 3)!, new Date(Date.parse(noReplyDueOf(rulingAt, 14)!) - 1000).toISOString()]) {
      const recs = s.recs.map((r) => (r.type === 'check.drawn' ? { ...r, payload: { ...r.payload, dueAt } } : r));
      const x = { ...export3(chain(recs)) };
      expect(check(x, 1).status).toBe('pass');
      expect(check(x, 2).status, dueAt).toBe('pass');
      const seq = chain(recs).find((e) => e.type === 'check.drawn')!.seq;
      expect(check(x, 8), dueAt).toMatchObject({ status: 'fail', seq, code: 'DRAW_DUE_NOT_RULINGS' });
    }
  });

  it('GUARD: a ruling with NO card (held back by another ruling\'s hidden check) takes its `no-reply` at its own due time, exactly as a ruling with a card does', () => {
    for (const drawn of [true, false]) {
      const s = new Story().open(SEED_1);
      const n = s.pick(drawn);
      // Drawn: A is silent and B's card is held back. Not drawn: A has its card (due in 14 days), B has none of its own.
      expect(s.rule(n, DM_SKIP).silent).toBe(drawn);
      const b = second(s, n, DM_SKIP);
      const bAt = s.recs.at(-1)!.at;
      const outcomeFor = (rid: string, observedAt: string, eventAt: string): EventRecord => ({ ...seat, type: 'outcome.observed', at: eventAt, content_hash: null,
        idempotency_key: idem.outcome(rid, 'no-reply', 'list'),
        payload: { itemId: itemOf(n), rulingId: rid, outcome: 'no-reply', basis: 'list', outcomeActions: ['skip', 'archive'], observedAt, seatId: SEAT } });
      const due = Date.parse(noReplyDueOf(bAt, 3)!);
      const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
      const early = export3(chain([...s.recs, outcomeFor(b, iso(due - 60_000), iso(due + 3_600_000))]));
      expect(check(early, 8), String(drawn)).toMatchObject({ status: 'fail', code: 'OUTCOME_BEFORE_DUE' });
      const onTime = export3(chain([...s.recs, outcomeFor(b, iso(due), iso(due + 3_600_000))]));
      expect(check(onTime, 8).status, String(drawn)).toBe('pass');
    }
  });

  it('a kind whose manifest declares no `dueDays` takes no `no-reply`, however late; without the ruling\'s manifest the outcome is MANIFEST_MISSING, not judged by its date', () => {
    const bare: PackManifest = { ...MANIFEST, version: '0.4.1', kinds: MANIFEST.kinds.map((k) => (k.kind === 'dm' ? { kind: k.kind, actions: k.actions, outcomes: k.outcomes! } : k)) };
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_SKIP, { item: { manifestHash: manifestHash(bare) } });
    s.tick(20 * DAY);
    s.outcome(n, 'no-reply', 'thread', ['skip', 'archive']);
    expect(check(export3(s.events(), { manifests: [MANIFEST, bare] }), 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_BEFORE_DUE' });
    expect(check(export3(s.events(), { manifests: [MANIFEST] }), 8)).toMatchObject({ status: 'fail', code: 'MANIFEST_MISSING' });
  });
});

// ── Finding 2 ────────────────────────────────────────────────────────────────────────────

describe('check 9 agrees with the ledger on a mismatch that can no longer be asked about: it is left out and no longer hidden (finding 2)', () => {
  /** Item n silently ruled `ignore` (A), ruled again under another tuple (B, held back), then accepted: A's check is a mismatch with no one-tap card. */
  const stuck = () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, INVITE_IGNORE).silent).toBe(true);
    const b = second(s, n, INVITE_IGNORE);
    s.outcome(n, 'accepted', 'connections', ['accept']);
    return { s, n, b };
  };
  const stateOf = (s: Story, n: number, now: string) => {
    const f = foldAll(s.events());
    const k = f.silentChecks[ridOf(n)]!;
    return [silentStatus(f, k, now), silentCheckHidden(f, k, now)];
  };

  it('GUARD: while it waits for its turn it is hidden: B\'s card may not open', () => {
    const { s, n, b } = stuck();
    expect(stateOf(s, n, at(s.t))).toEqual(['awaiting-answer', true]);
    openCard(s, n, 'invite', b);
    expect(check(export3(s.events()), 9)).toMatchObject({ status: 'fail', code: 'CARD_WHILE_CHECK_HIDDEN' });
  });

  it('its ruling voided before its turn: left out; a card for a ruling of the item then passes, and a one-tap card for it is refused by the log', () => {
    const { s, n, b } = stuck();
    voidRuling(s, ridOf(n));
    expect(stateOf(s, n, at(s.t))).toEqual(['left-out-voided', false]);
    openCard(s, n, 'invite', b);
    const x = export3(s.events());
    // Check 9 is this test's subject. (This hand-made log voids ONE ruling with no change of the item before it, which no
    // ledger writes: from 0.14.0 check 8 fails it, `VOID_NOT_AT_CHANGE`, and nothing else does.)
    expect(check(x, 9).status).toBe('pass');
    expect(verify(x).checks.filter((c) => c.status === 'fail').map((c) => [c.id, c.code])).toEqual([[8, 'VOID_NOT_AT_CHANGE']]);
    const bad = stuck();
    voidRuling(bad.s, ridOf(bad.n));
    bad.s.card(bad.n, 'invite', { ask: 'deliberate' });
    expect(() => foldAll(bad.s.events())).toThrow(/voided ruling/);
  });

  it('its item held after it was scored, the hold kept or released: left out; the item\'s card then passes, and a one-tap card for it is refused by the log', () => {
    const { s, n, b } = stuck();
    hold(s, n);
    expect(stateOf(s, n, at(s.t))).toEqual(['left-out-held', false]);
    release(s, n);
    expect(stateOf(s, n, at(s.t))).toEqual(['left-out-held', false]);
    openCard(s, n, 'invite', b);
    expect(verify(export3(s.events())).checks.filter((c) => c.status === 'fail')).toEqual([]);
    const bad = stuck();
    hold(bad.s, bad.n);
    release(bad.s, bad.n);
    bad.s.card(bad.n, 'invite', { ask: 'deliberate' });
    expect(() => foldAll(bad.s.events())).toThrow(/held after it was scored/);
  });

  it(`GUARD: its turn never taken: one minute before the draw's time plus ${ONE_TAP_TURN_DAYS} days B's card still fails; at that point it passes, and the check counts as unanswered, never a miss`, () => {
    const early = stuck();
    const drawnAt = Date.parse(early.s.recs.find((r) => r.type === 'check.drawn')!.at);
    const minutesTo = (s: Story, ms: number) => Math.round((ms - Date.parse(at(s.t))) / 60_000);
    // The weeks turn as an honest ledger turns them: at its first write of a later week (12/4, V1, V4). One minute each.
    const roll = (s: Story) => { s.close().open(s.next, s.rate, { tick: 0 }); };
    early.s.turn();
    early.s.tick(minutesTo(early.s, drawnAt + ONE_TAP_TURN_DAYS * 86_400_000) - 3);
    roll(early.s);
    openCard(early.s, early.n, 'invite', early.b);
    expect(check(export3(early.s.events()), 9)).toMatchObject({ status: 'fail', code: 'CARD_WHILE_CHECK_HIDDEN' });

    const late = stuck();
    late.s.turn();
    late.s.tick(minutesTo(late.s, drawnAt + ONE_TAP_TURN_DAYS * 86_400_000) - 2);
    roll(late.s);
    openCard(late.s, late.n, 'invite', late.b);
    expect(at(late.s.t)).toBe(new Date(drawnAt + ONE_TAP_TURN_DAYS * 86_400_000).toISOString().replace('.000Z', 'Z'));
    expect(stateOf(late.s, late.n, at(late.s.t))).toEqual(['unanswered', false]);
    const x = export3(late.s.events(), { exportedAt: at(late.s.t + DAY) });
    expect(verify(x).checks.filter((c) => c.status === 'fail')).toEqual([]);
  });
});
