import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACCEPTED_IN_TESTS } from './accepted.ts';
import { drawU, foldAll, idem, isDrawn, measures, noReplyDueOf, rulingId, tupleHash, type EventRecord, type Hex256 } from '@bantuo/core';
import { formatReport, verifyText, type VerifyOptions } from '../src/report.ts';
import { exportFile } from './fixture.ts';
import {
  at, cardOf, chain, contentOf, DAY, DM_REPLY, DUE_DAYS, export3, goodStory, holdOf, INVITE_IGNORE, itemOf, PERSON, ridOf, SEAT, SEED_1, SEED_2, Story, MANIFEST_HASH,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The review of 12/3 on the ledger's sampler (PR #11457), the verifier's part. Check 3
 * recomputes `inView` and `listed` from the log; check 9 is wider; an abandoned epoch is
 * named as not verifiable. Every test marked GUARD breaks one thing in a log an honest
 * ledger would write, chains it again (so check 1 passes), and expects the named check to
 * fail; each guard was also taken out of the verifier on purpose and its test seen to fail.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number, opts: VerifyOptions = {}) => verify(x, opts).checks.find((c) => c.id === id)!;
const sha = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;

const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const seat = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT } as const;

/** A second tuple for item n's first observation whose ruling id the seed draws (`want`) or does not. */
function secondTuple(n: number, seed: string, want: boolean) {
  for (let i = 0; i < 20_000; i++) {
    const th = tupleHash({ rules: [], model: 'claude-sonnet-5-5', promptHash: sha(`second ${i}`), extractorVersion: '0.1.0', harness: 'claude-code' });
    const rid = rulingId(itemOf(n), 1, contentOf(n), th);
    if (isDrawn(drawU(seed, rid), 200) === want) return { th, rid };
  }
  throw new Error('no tuple');
}

/** A second ruling on item n's same observation, under another tuple, with the events a ledger writes for it. */
function second(s: Story, n: number, decisionType: string, want: boolean, o: { silent?: boolean; card?: 'open' | 'update' | null } = {}) {
  const { th, rid } = secondTuple(n, s.seed, want);
  const t = s.tick();
  s.push({ ...seat, type: 'ruling.recorded', at: t, idempotency_key: idem.ruling(itemOf(n), 1, contentOf(n), th), content_hash: sha(`cipher ${n}`),
    payload: { rulingId: rid, itemId: itemOf(n), observation: 1, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9,
      contentHash: contentOf(n), tupleHash: th, edgeChecks: [], hasDraft: false, seatId: SEAT } });
  if (o.silent) {
    s.push({ ...plane, type: 'check.drawn', actor_id: 'plane:sampler', at: t, idempotency_key: idem.checkDrawn(rid),
      payload: { rulingId: rid, itemId: itemOf(n), decisionType, epoch: s.epoch, reasons: ['silent'], dueAt: noReplyDueOf(t, DUE_DAYS[decisionType.split('.')[1]!]!)! } });
  }
  s.push({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t, idempotency_key: idem.verdict(rid as never),
    payload: { rulingId: rid, ...(o.silent ? { verdict: 'silent', reason: 'spot-check', showsRuling: false } : { verdict: 'card', reason: 'shadow', showsRuling: true }) } });
  return rid;
}
const openCard = (s: Story, n: number, kind: string, rid: string, k = 1): EventRecord => s.push({ ...plane, type: 'card.opened', actor_id: 'plane:cards', at: s.tick(),
  idempotency_key: idem.cardOpened(itemOf(n), k), payload: { cardId: cardOf(n, k), itemId: itemOf(n), n: k, kind, rulingId: rid, held: false, holdId: null, dueAt: at(s.t + 14 * DAY) } });
const updateCard = (s: Story, n: number, rid: string, updates = 1): EventRecord => s.push({ ...plane, type: 'card.updated', actor_id: 'plane:cards', at: s.tick(),
  idempotency_key: idem.cardUpdated(cardOf(n), updates), payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: rid, held: false, holdId: null, reason: 'ruling' } });

// ── Finding 1, check 3 ───────────────────────────────────────────────────────────────────

describe('check 3 recomputes `inView` from the folds replayed to the ruling\'s sequence', () => {
  it('GUARD (case b): a ruling drawn while a card of its item was open fails at the draw: DRAW_NOT_ELIGIBLE [in-view]', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, INVITE_IGNORE);                                   // ruling A, shown: its card is open
    second(s, n, INVITE_IGNORE, true, { silent: true });         // ruling B, drawn with A in view
    s.tick(7 * DAY);
    s.close();
    const x = export3(s.events());
    expect(verify(x).checks.slice(0, 2).map((c) => c.status)).toEqual(['pass', 'pass']);
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'DRAW_NOT_ELIGIBLE', failures: [{ why: 'in-view' }] });
  });

  it('GUARD (case a): a second ruling on a silently ruled observation is in view even with no card: drawn, it fails; not drawn, it passes though the seed draws it', () => {
    const drawn = new Story().open(SEED_1);
    const n = drawn.pick(true);
    expect(drawn.rule(n, INVITE_IGNORE).silent).toBe(true);
    second(drawn, n, INVITE_IGNORE, true, { silent: true });
    drawn.tick(7 * DAY);
    drawn.close();
    expect(check(export3(drawn.events()), 3)).toMatchObject({ status: 'fail', code: 'DRAW_NOT_ELIGIBLE', failures: [{ why: 'in-view' }] });

    const honest = new Story().open(SEED_1);
    const m = honest.pick(true);
    honest.rule(m, INVITE_IGNORE);
    second(honest, m, INVITE_IGNORE, true);                       // the seed draws it; it is in view; no draw is due
    honest.tick(7 * DAY);
    honest.close();
    const r = verify(export3(honest.events()));
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(check(export3(honest.events()), 3).detail).toContain('1 closed epoch redrawn: 2 rulings, 1 draw');
  });

  it('GUARD (case c): the content changed while the card was open; the next observation\'s ruling, drawn, fails: the open card is in view', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, INVITE_IGNORE);
    // The item changes: observation 2, the standing ruling is voided, the card stays open with no ruling.
    const content2 = contentOf(900 + n);
    const t = s.tick();
    s.push({ ...seat, type: 'item.observed', at: t, idempotency_key: idem.itemChanged(itemOf(n), 2), content_hash: sha('item cipher 2'),
      payload: { itemId: itemOf(n), channel: 'linkedin', kind: 'invite', contentHash: content2, receivedAt: t, firstOfKind: false, personWritten: false,
        triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: s.recs.find((r) => r.type === 'item.observed')!.payload['manifestHash'], manifestListed: true } });
    s.push({ ...plane, type: 'ruling.voided', actor_id: 'plane:items', at: t, idempotency_key: idem.rulingVoided(ridOf(n) as never),
      payload: { rulingId: ridOf(n), reason: 'content-changed', replacedContentHash: content2 } });
    s.push({ ...plane, type: 'card.updated', actor_id: 'plane:cards', at: t, idempotency_key: idem.cardUpdated(cardOf(n), 1),
      payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: null, held: false, holdId: null, reason: 'changed' } });
    // A tuple the seed draws for observation 2.
    let th = '' as Hex256;
    let rid = '';
    for (let i = 0; rid === ''; i++) {
      th = tupleHash({ rules: [], model: 'claude-sonnet-5-5', promptHash: sha(`obs2 ${i}`), extractorVersion: '0.1.0', harness: 'claude-code' });
      const candidate = rulingId(itemOf(n), 2, content2, th);
      if (isDrawn(drawU(SEED_1, candidate), 200)) rid = candidate;
    }
    const t2 = s.tick();
    s.push({ ...seat, type: 'ruling.recorded', at: t2, idempotency_key: idem.ruling(itemOf(n), 2, content2, th), content_hash: sha('ruling cipher 2'),
      payload: { rulingId: rid, itemId: itemOf(n), observation: 2, decisionType: INVITE_IGNORE, answer: 'settle', basisKind: 'quote', confidence: 0.9,
        contentHash: content2, tupleHash: th, edgeChecks: [], hasDraft: false, seatId: SEAT } });
    const honest = [...s.recs];
    s.push({ ...plane, type: 'check.drawn', actor_id: 'plane:sampler', at: t2, idempotency_key: idem.checkDrawn(rid),
      payload: { rulingId: rid, itemId: itemOf(n), decisionType: INVITE_IGNORE, epoch: 1, reasons: ['silent'], dueAt: at(s.t + 3 * DAY) } });
    s.push({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t2, idempotency_key: idem.verdict(rid as never), payload: { rulingId: rid, verdict: 'silent', reason: 'spot-check', showsRuling: false } });
    s.tick(7 * DAY);
    s.close();
    const x = export3(s.events());
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'DRAW_NOT_ELIGIBLE', failures: [{ why: 'in-view' }] });
    // The honest ledger shows it on the card instead: no draw is due.
    const close = s.recs.at(-1)!;
    const shown = chain([...honest,
      { ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t2, idempotency_key: idem.verdict(rid as never), payload: { rulingId: rid, verdict: 'card', reason: 'shadow', showsRuling: true } },
      { ...plane, type: 'card.updated', actor_id: 'plane:cards', at: t2, idempotency_key: idem.cardUpdated(cardOf(n), 2), payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: rid, held: false, holdId: null, reason: 'ruling' } },
      close]);
    expect(verify(export3(shown)).checks.filter((c) => c.status === 'fail')).toEqual([]);
  });
});

// ── Finding 2 ────────────────────────────────────────────────────────────────────────────

describe('check 3 reads whether the manifest is listed from the item\'s own event', () => {
  // These two are about a manifest the VERIFIER does not know (12/4, V5): then `manifestListed` is the ledger's to say or
  // leave out. (Under a manifest on the verifier's own list, leaving it out is a finding: `t4-f4.test.ts`.)
  beforeEach(() => { ACCEPTED_IN_TESTS.delete(MANIFEST_HASH); });
  afterEach(() => { ACCEPTED_IN_TESTS.add(MANIFEST_HASH); });

  it('GUARD: a ruling drawn on an item whose event does not say its manifest is listed fails: DRAW_NOT_ELIGIBLE [unlisted]', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, INVITE_IGNORE).silent).toBe(true);
    s.tick(7 * DAY);
    s.close();
    const recs = s.recs.map((r) => {
      if (r.type !== 'item.observed') return r;
      const { manifestListed: _gone, ...payload } = r.payload;
      return { ...r, payload };
    });
    const x = export3(chain(recs));
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'DRAW_NOT_ELIGIBLE', failures: [{ why: 'unlisted' }] });
    // With the flag, the same log does not fail. (Under a manifest the verifier does not know, check 3 is PARTIAL
    // since the second round of 12/4, A6: `t4-f4-round2.test.ts`.)
    expect(check(export3(s.events()), 3)).toMatchObject({ status: 'partial', code: 'UNLISTED_MANIFEST_IN_DRAWING_EPOCH' });
    expect(check(export3(s.events()), 3).failures).toBeUndefined();
  });

  it('a ledger that marks nothing as listed draws nothing, and that verifies: a ruling the seed draws on an unlisted item is not a missing draw', () => {
    const s = new Story();
    s.listed = false;
    s.open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, INVITE_IGNORE).silent).toBe(false);
    s.tick(7 * DAY);
    s.close();
    const r = verify(export3(s.events()));
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(check(export3(s.events()), 3).detail).toContain('1 ruling, 0 draws');
    // Second round of 12/4 (A6): it does not FAIL, and it is not a pass: the verifier cannot tell this from items moved out of the sample.
    expect(check(export3(s.events()), 3)).toMatchObject({ status: 'partial', code: 'UNLISTED_MANIFEST_IN_DRAWING_EPOCH' });
  });

  it('GUARD: the flag is only ever `true`: an item event that says `false` is refused by name', () => {
    const { s } = goodStory();
    const recs = s.recs.map((r, i) => (r.type === 'item.observed' && i < 12 ? { ...r, payload: { ...r.payload, manifestListed: false } } : r));
    const x = { ...export3(s.events()), events: chain(recs) };
    expect(check(x, 2)).toMatchObject({ status: 'fail' });
    expect(check(x, 2).detail).toContain('BAD_PAYLOAD: item.observed: manifestListed');
  });
});

// ── Finding 1, check 9 ───────────────────────────────────────────────────────────────────

describe('check 9, widened: no card names any ruling of a silently ruled item and observation while the check is hidden', () => {
  /** Item n silently ruled (A), then ruled again under another tuple (B, a card verdict). */
  const twice = () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    expect(s.rule(n, INVITE_IGNORE).silent).toBe(true);
    const b = second(s, n, INVITE_IGNORE, false);
    return { s, n, b };
  };
  const drawSeq = (s: Story, n: number) => s.events().find((e) => e.type === 'check.drawn' && e.payload['rulingId'] === ridOf(n))!.seq;

  it('GUARD: a card for the later ruling, opened while the silent check is open, fails at the card and names the draw', () => {
    const { s, n, b } = twice();
    const card = openCard(s, n, 'invite', b);
    const x = export3(s.events());
    expect(verify(x).checks.slice(0, 2).map((c) => c.status)).toEqual(['pass', 'pass']);
    const seq = s.events().find((e) => e.idempotency_key === card.idempotency_key)!.seq;
    expect(check(x, 9)).toMatchObject({ status: 'fail', seq, code: 'CARD_WHILE_CHECK_HIDDEN', failures: [{ seqs: [drawSeq(s, n)] }] });
    expect(formatReport(verify(x))).toContain('CARD_WHILE_CHECK_HIDDEN');
  });

  it('a hold on the item: its held card may name the later ruling at once (a held card shows the hold, and a hold after the draw leaves the check out)', () => {
    const { s, n, b } = twice();
    const t = s.tick();
    s.push({ ...seat, type: 'hold.raised', at: t, idempotency_key: idem.hold(itemOf(n), 1), content_hash: sha('hold cipher'),
      payload: { holdId: holdOf(n), itemId: itemOf(n), reason: 'instruction', raisedBy: SEAT } });
    s.push({ ...plane, type: 'card.opened', actor_id: 'plane:cards', at: s.tick(), idempotency_key: idem.cardOpened(itemOf(n), 1),
      payload: { cardId: cardOf(n), itemId: itemOf(n), n: 1, kind: 'invite', rulingId: b, held: true, holdId: holdOf(n), dueAt: at(s.t + 14 * DAY) } });
    expect(check(export3(s.events()), 9).status).toBe('pass');
  });

  it('the honest ledger passes: the card opens after the reveal: a scored match; the 30-day point; an abandoned epoch', () => {
    const scored = twice();
    scored.s.outcome(scored.n, 'gone', 'connections', ['ignore']);
    openCard(scored.s, scored.n, 'invite', scored.b);
    expect(verify(export3(scored.s.events())).checks.filter((c) => c.status === 'fail')).toEqual([]);

    const old = twice();
    old.s.tick(30 * DAY);
    openCard(old.s, old.n, 'invite', old.b);
    expect(check(export3(old.s.events()), 9).status).toBe('pass');

    const stopped = twice();
    stopped.s.abandon();
    openCard(stopped.s, stopped.n, 'invite', stopped.b);
    expect(check(export3(stopped.s.events()), 9).status).toBe('pass');
  });

  it('GUARD: one minute before the 30-day point the check is still hidden; a mismatch stays hidden until its one-tap card opens', () => {
    const early = twice();
    early.s.tick(30 * DAY - 3);
    openCard(early.s, early.n, 'invite', early.b);
    expect(check(export3(early.s.events()), 9)).toMatchObject({ status: 'fail', code: 'CARD_WHILE_CHECK_HIDDEN' });

    const miss = twice();
    miss.s.outcome(miss.n, 'accepted', 'connections', ['accept']);
    expect(foldAll(miss.s.events()).silentChecks[ridOf(miss.n)]).toMatchObject({ result: 'mismatch', askCardId: null });
    openCard(miss.s, miss.n, 'invite', miss.b);
    expect(check(export3(miss.s.events()), 9)).toMatchObject({ status: 'fail', code: 'CARD_WHILE_CHECK_HIDDEN' });
    // Its own one-tap card is what reveals it: allowed, as before.
    const asked = twice();
    asked.s.outcome(asked.n, 'accepted', 'connections', ['accept']);
    asked.s.card(asked.n, 'invite', { ask: 'deliberate' });
    expect(check(export3(asked.s.events()), 9).status).toBe('pass');
  });

  it('a card for ANOTHER item, or for another observation\'s ruling, is not held back by the check', () => {
    const { s } = twice();
    const m = s.pick(false);
    s.rule(m, INVITE_IGNORE);
    expect(check(export3(s.events()), 9).status).toBe('pass');
  });

  it('GUARD: a card UPDATED to name another ruling while a check on the observation is hidden fails the same way; with no silent check it passes', () => {
    // A is shown on its open card. B is drawn with A in view (check 3 fails that), and while B's check is hidden the card is updated to a third ruling.
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, INVITE_IGNORE);
    second(s, n, INVITE_IGNORE, true, { silent: true });
    const c = second(s, n, INVITE_IGNORE, false);
    updateCard(s, n, c);
    const x = export3(s.events());
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 9)).toMatchObject({ status: 'fail', code: 'CARD_WHILE_CHECK_HIDDEN' });
    // The same update with no silent ruling on the observation is T3's ordinary update.
    const plain = new Story().open(SEED_1);
    const m = plain.pick(false);
    plain.rule(m, INVITE_IGNORE);
    updateCard(plain, m, second(plain, m, INVITE_IGNORE, false));
    expect(check(export3(plain.events()), 9).status).toBe('pass');
  });
});

// ── Finding 4 ────────────────────────────────────────────────────────────────────────────

describe('an abandoned epoch is named as not verifiable, never passed as checked', () => {
  const stopped = (reason = 'operator-stop') => {
    const s = new Story().open(SEED_1);
    const open = s.pick(true);
    s.rule(open, INVITE_IGNORE);
    const scored = s.pick(true);
    s.rule(scored, INVITE_IGNORE);
    s.outcome(scored, 'gone', 'connections', ['ignore']);
    const shown = s.pick(false);
    s.rule(shown, INVITE_IGNORE);
    s.abandon(reason);
    s.open(SEED_2);
    return { s, open, scored, shown };
  };

  it('the line says which epoch, why, and what can never be redrawn; the JSON counts it as unverifiable; nothing of it is in "closed"', () => {
    for (const reason of ['operator-stop', 'seed-lost']) {
      const { s } = stopped(reason);
      const x = export3(s.events());
      expect(x.vocabularyVersion).toBe(2);
      const r = verify(x);
      expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
      const c3 = check(x, 3);
      expect(c3.unverifiable).toBe(3);
      expect(c3.detail).toContain(`epoch 1 not verifiable: abandoned (${reason}): 3 rulings, 2 draws can never be redrawn`);
      expect(c3.detail).toContain('0 closed epochs redrawn: 0 rulings, 0 draws');
      expect(c3.detail).toContain('NOT YET CHECKABLE: epoch 2 is open');
      expect(c3.detail).not.toContain('epoch 1, 2 is open');
      expect(formatReport(r)).toContain('not verifiable: abandoned');
    }
  });

  it('GUARD: its checks are left out of every count, the scored one included; an export whose rows still count one fails check 2', () => {
    const { s, open, scored } = stopped();
    const events = s.events();
    const state = foldAll(events);
    expect(state.silentChecks[ridOf(open)]).toMatchObject({ result: 'left-out', leftOut: 'epoch-abandoned' });
    expect(state.silentChecks[ridOf(scored)]).toMatchObject({ result: 'left-out', leftOut: 'epoch-abandoned' });
    const m = measures(state, { now: at(40 * DAY) }).find((k) => k.kind === 'invite')!;
    expect(m.silent).toMatchObject({ matches: 0, misses: 0, open: 0, leftOutAbandoned: 2 });
    expect(formatReport(verify(export3(events)))).toContain('0 late, 2 abandoned, counted as missed in the rate');
    // A ledger that keeps the scored check as a match in its rows is caught by the recompute.
    const x = export3(events);
    const kept = { ...x, folds: { ...x.folds, silentChecks: { ...x.folds.silentChecks, [ridOf(scored)]: { ...x.folds.silentChecks[ridOf(scored)]!, result: 'match', leftOut: null } } } };
    expect(check(kept, 2)).toMatchObject({ status: 'fail' });
    expect(check(kept, 2).detail).toContain('silentChecks.');
  });

  it('GUARD: a draw after the abandonment is a failure, by name', () => {
    const s = new Story().open(SEED_1);
    s.abandon();
    const base = export3(s.events());
    // The ledger records a ruling with no epoch open, and draws it in the abandoned one (the fixture draws in its newest epoch).
    const n = s.pick(true);
    expect(s.rule(n, INVITE_IGNORE).silent).toBe(true);
    const events = chain(s.recs);
    const x = { ...base, events, exportedAt: at(s.t + 1) };
    const abandonSeq = events.find((e) => e.type === 'epoch.abandoned')!.seq;
    // Named twice: the ruling was recorded with no epoch open (so the draw is in another epoch than its ruling's), and that epoch was abandoned.
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'DRAW_IN_OTHER_EPOCH', failures: [{ code: 'DRAW_IN_OTHER_EPOCH' }, { code: 'DRAW_AFTER_ABANDON', seqs: [abandonSeq], why: 'operator-stop' }, { code: 'FOLD_STOPPED' }] });
    expect(check(x, 2).detail).toContain('which was abandoned');
  });

  it('a ruling recorded between an abandonment and the next opening is outside any epoch: no draw is due', () => {
    const s = new Story().open(SEED_1);
    s.abandon();
    const n = s.pick(true);
    s.epoch = 0;                       // the fixture's honest ledger draws only in an open epoch
    s.rule(n, INVITE_IGNORE);
    s.epoch = 1;
    const x = export3(s.events());
    expect(verify(x).checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(check(x, 3).detail).toContain('1 ruling outside any epoch');
  });
});

// ── The vocabulary version ───────────────────────────────────────────────────────────────

describe('vocabulary versions 1 and 2', () => {
  it('a log with no epoch.abandoned states version 1 and reads as before; one with it states 2', () => {
    const { s } = goodStory();
    expect(export3(s.events()).vocabularyVersion).toBe(1);
    expect(verify(export3(s.events())).ok).toBe(true);
    // Stating 2 for a version-1 log is allowed (2 holds every version-1 event).
    expect(verify(export3(s.events(), { vocabularyVersion: 2 })).ok).toBe(true);
    expect(verify({ ...exportFile(), vocabularyVersion: 2 }).ok).toBe(true);
  });

  it('GUARD: a file that states version 1 and holds an epoch.abandoned is refused by name; version 5 is not read', () => {
    const s = new Story().open(SEED_1);
    s.abandon();
    const r = verify(export3(s.events(), { vocabularyVersion: 1 }));
    expect(r).toMatchObject({ ok: false, checks: [] });
    expect(r.problem).toBe('not a readable export: it states vocabulary version 1 and holds an event of version 2');
    // 12/5: version 3 (the two names that say when adaptation is on) IS read; a log that needs only version 2 may state it.
    expect(verify(export3(s.events(), { vocabularyVersion: 3 })).checks.length).toBeGreaterThan(0);
    // 12/5: version 4 (`receipt.issued`, `log.restored`) is read too; 12/10 (0.18.0): version 5 (`skips.reported`) as well; the one after it is not.
    expect(verify(export3(s.events(), { vocabularyVersion: 4 })).checks.length).toBeGreaterThan(0);
    expect(verify(export3(s.events(), { vocabularyVersion: 5 })).checks.length).toBeGreaterThan(0);
    // 0.20.0: version 6 (`killswitch.on`, `killswitch.off`) as well; the one after it is not.
    expect(verify(export3(s.events(), { vocabularyVersion: 6 })).checks.length).toBeGreaterThan(0);
    // 0.21.0: version 7 (the two re-draft events) as well; the one after it is not.
    expect(verify(export3(s.events(), { vocabularyVersion: 7 })).checks.length).toBeGreaterThan(0);
    // 0.22.0: version 8 (`card.closed`) as well; the one after it is not.
    expect(verify(export3(s.events(), { vocabularyVersion: 8 })).checks.length).toBeGreaterThan(0);
    // 0.24.0: version 9 (`key.shredded`) as well; the one after it is not.
    expect(verify(export3(s.events(), { vocabularyVersion: 9 })).checks.length).toBeGreaterThan(0);
    expect(verify(export3(s.events(), { vocabularyVersion: 10 }))).toMatchObject({ ok: false, checks: [] });
    // Read at its own version, no check fails. (An abandonment makes check 3 PARTIAL since the second round of 12/4, A1.)
    expect(verify(export3(s.events()))).toMatchObject({ ok: false, partial: true });
    expect(verify(export3(s.events())).checks.filter((c) => c.status === 'fail')).toEqual([]);
  });
});
