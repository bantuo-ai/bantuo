import { describe, expect, it } from 'vitest';
import {
  ADAPT_RULE_VERSION, adapt, caseInEvidence, PATTERN_CASE_MAX_AGE_DAYS, patternCases, patternCasesAt, patternHabit, patternSince, patternState, patternWindow, patternWork, type AdaptGuards, type PatternCase, type WindowVariant,
} from '../src/adapt.ts';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { foldAll, latestEpochOf, NEWEST_EPOCH_EVENTS, touchedKeys, viewOf, applyEvent, type FoldState } from '../src/folds/index.ts';
import {
  checkRate, epochKindKey, groupManifestOf, LOST_DRAWS_MAX_SHARE_PCT, LOST_DRAWS_MIN, LOWER_BOUND_COUNTS, markActionsOf, measures, rateCounts, rateLine, samplingLosses,
  SELECTIVE_SILENCE_LIMIT, silentCheckHidden, silentStatus, UNSCORED_ONE_IN, type RateCounts,
} from '../src/folds/measures.ts';
import { idem } from '../src/idempotency.ts';
import { rulingId } from '../src/ids.ts';
import { OUTCOME_AFTER_RULING_MS, outcomeFloor, outcomeRefusal } from '../src/outcome.ts';
import { validateEvent, type EventRecord } from '../src/record.ts';
import type { Hex256 } from '../src/hash.ts';
import { drawU, isDrawn } from '../src/sampler.ts';
import { SENDER_BUCKET, SENDER_BUCKET_LABEL, type PackManifest } from '../src/wire.ts';
import { PAYLOAD_STRING_PATTERNS } from '../src/payload.ts';
import { MANIFEST, MANIFEST_HASH, PERSON, SEAT, TUPLE_HASH } from './fixtures.ts';
import {
  ACCEPTED, at, cardOf, chain, contentOf, day, DM_REPLY, DM_SKIP, ev, head, INVITE_ACCEPT, INVITE_IGNORE, itemOf, NO_REPLY, REPLIED, ridOf, SEED as SEED_1, seedOf, senderOf, shown, silent, vouched, weekTurn,
} from './p5-fixtures.ts';

// Batch F6 (12/5, after the second look of 12/4): scoring and adaptation, in core.
//   D2, G4   the lower bound and the one-third rule;
//   G1, G2   what was kept out of the sample on the ledger's own word counts as a miss;
//   D3       a reply after a `no-reply` match turns the match into a mismatch;
//   O6, O7   the door's margin and the ledger's clock, in `outcomeRefusal`;
//   D4       the window: a card shown adapted, one case per sender, 90 days;
//   S2, A4   no case from an observation whose silent check is still hidden;
//   and the manifest on the ruling's row, and the two events that say when adaptation is on.
// Every id, hash, name and number here is made up. Every test marked GUARD was run with its guard taken out and seen to fail.

const fold = (recs: readonly EventRecord[]) => foldAll(chain(recs));
const dmOf = (recs: readonly EventRecord[], now = at(9 * day), manifests?: ReadonlyMap<string, PackManifest>) =>
  measures(fold(recs), { now, ...(manifests ? { manifests } : {}) }).find((k) => k.kind === 'dm')!.silent;
/** The story's epoch is epoch 2 once told through `vouched`: its seed. */
const SEED = seedOf(2);
/** Item numbers, from `from`, whose ruling the story's seed draws (or does not). */
function pick(drawn: boolean, count: number, from = 1): number[] {
  const out: number[] = [];
  for (let n = from; out.length < count; n++) if (isDrawn(drawU(SEED, ridOf(n)), 100) === drawn) out.push(n);
  return out;
}
/** A silent `dm` check that matched (a reply to a `reply` ruling). */
const matched = (n: number): EventRecord[] => [...silent(n, DM_REPLY), ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n))];
/** A ruling dated more than 24 hours after its item: never drawn. */
const lateRuling = (n: number, decisionType = DM_REPLY, over: Record<string, unknown> = {}): EventRecord[] =>
  [ev.item(n, decisionType.split('.')[1]!), ev.ruling(n, decisionType, over, at(26 * 60 + n)), ev.verdict(n, {}, at(26 * 60 + n))];
/** The manifest the fixtures name, with an outcome set for `dm` (the fixtures' own declares none). */
const DM_OUTCOMES: PackManifest = { ...MANIFEST, kinds: MANIFEST.kinds.map((k) => (k.kind === 'dm' ? { ...k, outcomes: [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }] } : k)) };
const WITH_OUTCOMES = new Map([[MANIFEST_HASH, DM_OUTCOMES]]);

// ── D2, G4: the lower bound ───────────────────────────────────────────────────────────────

describe('D2, G4: two numbers from the same counts, and no headline when more than a third were never scored', () => {
  const floor = { items: 20, agreeAB: 16, agreementPct: 80 };
  const c = (matches: number, misses: number, unscored: number, other = 0): RateCounts => ({ matches, misses, drawn: matches + misses + unscored + other, unscored });

  // The worked examples (also in the README): [matches, misses, unscored, headline?, rate, lower bound].
  const table: Array<[number, number, number, boolean, string, string]> = [
    [20, 0, 0, true, '20 of 20 (100.0%)', '20 of 20 (100.0%)'],
    [20, 0, 8, true, '20 of 20 (100.0%)', '20 of 28 (71.4%)'], // G4: 8 voided before their outcome. 8 x 3 = 24 is not more than 28.
    [20, 0, 10, true, '20 of 20 (100.0%)', '20 of 30 (66.7%)'], // exactly a third: the headline stands
    [20, 0, 11, false, '20 of 20 (100.0%)', '20 of 31 (64.5%)'], // 33 is more than 31
    [20, 0, 40, false, '20 of 20 (100.0%)', '20 of 60 (33.3%)'], // O2: an edge that reports only agreeing outcomes
    [18, 2, 4, true, '18 of 20 (90.0%)', '18 of 24 (75.0%)'],
    [14, 6, 20, false, '14 of 20 (70.0%)', '14 of 40 (35.0%)'],
  ];
  it.each(table)('%i matched, %i missed, %i never scored: headline %s, rate %s, lower bound %s', (m, x, u, headline, rate, bound) => {
    const r = checkRate(c(m, x, u), floor);
    if (!r.shown) throw new Error('no rate');
    expect(r.headline).toBe(headline);
    expect(r.unscored).toBe(u);
    expect(r.lowerBound).toMatchObject({ matches: m, drawn: m + x + u });
    const line = rateLine(r);
    expect(line).toContain(`lower bound ${bound} with ${LOWER_BOUND_COUNTS}`);
    expect(line).toContain(SELECTIVE_SILENCE_LIMIT);
    if (headline) expect(line.startsWith(`matched ${rate}; agent against agent 16 of 20 (80.0%) over 1 run; `)).toBe(true);
    else {
      expect(line.startsWith(`no headline rate: ${u} of ${m + x + u} drawn checks were never scored (more than a third); agent against agent 16 of 20 (80.0%) over 1 run; lower bound ${bound}`)).toBe(true);
      expect(line).not.toContain(`matched ${rate}`);
    }
  });

  it('the fixed words, and the threshold', () => {
    expect(SELECTIVE_SILENCE_LIMIT).toBe('an edge that reports only agreeing outcomes raises the first number, not the second');
    expect(UNSCORED_ONE_IN).toBe(3);
  });

  it('the lower bound has its own standing against the floor, on its own sample: a 100% rate above the floor can have a bound below it', () => {
    const r = checkRate(c(20, 0, 8), { items: 20, agreeAB: 14, agreementPct: 70 });
    if (!r.shown) throw new Error('no rate');
    expect(r.standing).toBe('above-floor');
    expect(r.lowerBound.standing).toBe('not-distinguishable'); // 71.4 against 70.0, margin 22.1
    expect(rateLine(r)).toContain('lower bound 20 of 28 (71.4%) with ' + LOWER_BOUND_COUNTS + ': not distinguishable from the agent\'s own noise at this sample size, 1.4 points above (margin 22.1 points)');
    // 20 of 40 (50.0%) is 20 points under the floor, inside its margin of 22.3: not "below" (symmetric since the review of F5). 20 of 80 is.
    expect(checkRate(c(20, 0, 20), { items: 20, agreeAB: 14, agreementPct: 70 })).toMatchObject({ lowerBound: { standing: 'not-distinguishable' } });
    expect(checkRate(c(20, 0, 60), { items: 20, agreeAB: 14, agreementPct: 70 })).toMatchObject({ lowerBound: { standing: 'below-floor' } });
  });

  it('GUARD: counts that are not counts give no rate: a `drawn` under the scored checks, an `unscored` over what was not matched, a missing field', () => {
    for (const bad of [{ matches: 20, misses: 0 }, { matches: 20, misses: 0, drawn: 19, unscored: 0 }, { matches: 20, misses: 0, drawn: 25, unscored: 6 }, { matches: 20, misses: 0, drawn: 25, unscored: -1 },
      { matches: 20, misses: 0, drawn: 25.5, unscored: 0 }, { matches: 20, misses: 0, drawn: NaN, unscored: 0 }]) {
      expect(checkRate(bad as never, floor), JSON.stringify(bad)).toMatchObject({ shown: false, reason: 'too-few-checks', scored: 0 });
    }
  });

  it('measures: what is in `drawn` and what is `unscored`, check by check (a closed, vouched epoch)', () => {
    const recs = vouched([...head(),
      ...matched(1), ...matched(2),
      // 3: a mismatch the person confirmed. 4: a mismatch answered "a slip". 5: a mismatch whose quick check is not answered yet.
      ...[3, 4, 5].flatMap((n) => [...silent(n, DM_SKIP), ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n)), ev.cardOpened(n, 'dm', { ask: 'deliberate' }, at(day + 20 + n))]),
      ev.reread(3, 'rule-wrong', at(2 * day)), ev.reread(4, 'label-wrong', at(2 * day + 1)),
      // 6: nothing was ever observed (not observed at 30 days). 7: held after the draw. 8: still open inside its 30 days at an earlier `now`.
      ...silent(6, DM_REPLY), ...silent(7, DM_REPLY), ev.hold(7, at(40)),
      ...weekTurn()]);
    const late = dmOf(recs, at(40 * day));
    expect(late).toMatchObject({ matches: 2, misses: 1, agentRight: 1, awaitingAnswer: 1, notObserved: 1, leftOutHeld: 1, drawnVouched: 7, unscoredVouched: 2 });
    // The rate: 2 of 3. The lower bound: 2 of 7 (the slip and the waiting one count against it too). Never scored: 2 of 7.
    expect(rateCounts(late)).toEqual({ matches: 2, misses: 1, drawn: 7, unscored: 2 });
    // While check 6 is still inside its 30 days it is OPEN: it is not in `drawn` yet (a hidden check must change nothing).
    const early = dmOf(recs, at(9 * day));
    expect(early).toMatchObject({ open: 1, notObserved: 0, drawnVouched: 6, unscoredVouched: 1 });
  });

  it('GUARD: a check of an epoch that is not closed, or not vouched for, is in neither number', () => {
    // Told without `vouched`: epoch 1 is the first epoch, never vouched for.
    const first = dmOf([...head(), ...matched(1), ...silent(2, DM_REPLY), ...weekTurn()], at(40 * day));
    expect(first).toMatchObject({ leftOutEpoch: 1, notObserved: 1, drawnVouched: 0, unscoredVouched: 0 });
    // Vouched, but the week has not turned.
    const open = dmOf(vouched([...head(), ...matched(1)]), at(3 * day));
    expect(open).toMatchObject({ waitingForEpoch: 1, drawnVouched: 0 });
  });

  it('S4: `voidedThenOutcome` counts the voided checks an outcome DID arrive for', () => {
    const voided = (n: number, t: string): EventRecord => ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: t,
      idempotency_key: idem.rulingVoided(ridOf(n) as never), payload: { rulingId: ridOf(n), reason: 'content-changed', replacedContentHash: ridOf(900 + n) } });
    // Both voided before any outcome; then a reply is read on the thread for the first only.
    const recs = vouched([...head(), ...silent(1, DM_REPLY), ...silent(2, DM_REPLY), voided(1, at(50)), voided(2, at(51)), ev.outcome(1, 'replied', 'thread', REPLIED, at(day)), ...weekTurn()]);
    expect(dmOf(recs)).toMatchObject({ leftOutVoided: 2, voidedThenOutcome: 1, drawnVouched: 2, unscoredVouched: 2 });
  });
});

// ── G1, G2: kept out of the sample on the ledger's own word ───────────────────────────────

describe('G1, G2: the ruling row says in which epoch and under which manifest it was recorded, and what kept it out of the sample', () => {
  it('a ruling in an open epoch: `epoch`, `manifestHash`, and no `lost`; a late one: `lost: late`; on an unlisted item: `lost: unlisted` and `unlisted`', () => {
    const unlisted = (r: EventRecord): EventRecord => { const { manifestListed: _l, ...pl } = r.payload; return { ...r, payload: pl }; };
    const s = fold([...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1), ...lateRuling(2),
      unlisted(ev.item(3, 'dm')), ev.ruling(3, DM_REPLY), ev.verdict(3)]);
    expect(s.rulings[ridOf(1)]).toMatchObject({ epoch: 1, manifestHash: MANIFEST_HASH });
    expect(Object.keys(s.rulings[ridOf(1)]!)).not.toContain('lost');
    expect(Object.keys(s.rulings[ridOf(1)]!)).not.toContain('unlisted');
    expect(s.rulings[ridOf(2)]).toMatchObject({ epoch: 1, lost: 'late' });
    expect(s.rulings[ridOf(3)]).toMatchObject({ epoch: 1, lost: 'unlisted', unlisted: true });
    expect(s.items[itemOf(1)]!.observedAt).toBe(at(1));
  });

  it('GUARD: `lost` only for a ruling that could have been drawn but for the ledger\'s word: not for one that escalates, fails an edge check, or is on a held item', () => {
    const s = fold([...head(), ...lateRuling(1, DM_REPLY, { answer: 'needs-you' }), ...lateRuling(2, DM_REPLY, { edgeChecks: ['SPAN_NOT_IN_BODY'] }),
      ev.item(3, 'dm'), ev.hold(3, at(30)), ev.ruling(3, DM_REPLY, {}, at(26 * 60)), ev.verdict(3, { verdict: 'held', reason: 'hold', showsRuling: false }, at(26 * 60))]);
    for (const n of [1, 2, 3]) expect(Object.keys(s.rulings[ridOf(n)]!), String(n)).not.toContain('lost');
  });

  it('GUARD: a log with no epoch folds its rows as it always did: no `epoch`, `manifestHash`, `lost` or `observedAt`', () => {
    const noEpoch = head().filter((r) => r.type !== 'epoch.opened');
    // An item as a ledger from before the sampler and adaptation wrote it: no `manifestListed`, no pattern facts.
    const old = (r: EventRecord): EventRecord => { const { manifestListed: _l, patternFields: _f, ...pl } = r.payload; return { ...r, payload: pl }; };
    const s = fold([...noEpoch, old(ev.item(1, 'dm')), ev.ruling(1, DM_REPLY), ev.verdict(1)]);
    expect(Object.keys(s.rulings[ridOf(1)]!).sort()).toEqual(['answer', 'basisKind', 'contentHash', 'decisionType', 'itemId', 'lastSeq', 'observation', 'recordedSeq', 'rulingId', 'seatId', 'tupleHash', 'voided']);
    expect(Object.keys(s.items[itemOf(1)]!).sort()).toEqual(['channel', 'contentHash', 'duplicates', 'firstOfKind', 'firstSeatId', 'firstSeq', 'itemId', 'kind', 'lastSeq', 'manifestHash', 'observations', 'personWritten', 'receivedAt']);
    // With no epoch, an item a ledger with adaptation on wrote (it carries the facts) still keeps its observation time: a pattern case is aged by it.
    expect(fold([...noEpoch, ev.item(2, 'invite', at(7))]).items[itemOf(2)]!.observedAt).toBe(at(7));
  });

  it('GUARD: with no epoch OPEN (the last one closed) the row has its manifest and no epoch', () => {
    const s = fold([...head(), ev.epochClosed(), ev.epochOpened(2, seedOf(2), 100, at(7 * day)), { ...ev.epochClosed(2, seedOf(2), at(14 * day)) },
      ev.epochOpened(3, seedOf(3), 100, at(14 * day)), ev.item(1, 'dm', at(14 * day + 1)), ev.ruling(1, DM_REPLY, {}, at(14 * day + 2))]);
    expect(s.rulings[ridOf(1)]).toMatchObject({ epoch: 3, manifestHash: MANIFEST_HASH });
  });

  it('the newest epoch\'s row is in the view a ruling is folded on (`viewOf`, `NEWEST_EPOCH_EVENTS`): a ledger that loads rows by `touchedKeys` adds it', () => {
    const s = fold([...head(), ev.epochClosed(), ev.epochOpened(2, seedOf(2), 100, at(7 * day)), ev.item(1, 'dm', at(7 * day + 1))]);
    const ruling = chain([...head(), ev.epochClosed(), ev.epochOpened(2, seedOf(2), 100, at(7 * day)), ev.item(1, 'dm', at(7 * day + 1)), ev.ruling(1, DM_REPLY, {}, at(7 * day + 2))]).at(-1)!;
    expect(NEWEST_EPOCH_EVENTS).toEqual(['ruling.recorded', 'receipt.issued']);
    expect(touchedKeys(ruling.payload, ruling).epochs).toEqual(['1']);
    expect(Object.keys(viewOf(s, ruling).epochs).sort()).toEqual(['1', '2']);
    expect(latestEpochOf(s.epochs)!.epoch).toBe(2);
    expect(applyEvent(viewOf(s, ruling), ruling).rulings[ridOf(1)]).toMatchObject({ epoch: 2 });
    // Folded on a view WITHOUT the newest epoch, the row would say nothing of its epoch: the loader must add it.
    const without: FoldState = { ...viewOf(s, ruling), epochs: { 1: s.epochs['1']! } };
    expect(applyEvent(without, ruling).rulings[ridOf(1)]!.epoch).toBeUndefined();
  });
});

describe('G2: every ruling the seed draws that was lost to `late` or `unlisted` counts as a MISS', () => {
  const [l1, l2, l3] = pick(true, 3, 5000) as [number, number, number];
  const [n1] = pick(false, 1, 6000) as [number];
  /** 20 items whose rulings the seed draws (the fixtures write a draw for any ruling; the real ledger draws only these). */
  const twenty = pick(true, 20, 1000);

  it('GUARD: 20 matches and ONE late-dated ruling the seed draws: 20 of 21, not 20 of 20. A late ruling the seed does NOT draw changes nothing', () => {
    const base = [...head(), ...twenty.flatMap(matched)];
    expect(rateCounts(dmOf(vouched([...base, ...weekTurn()])))).toEqual({ matches: 20, misses: 0, drawn: 20, unscored: 0 });
    const one = dmOf(vouched([...base, ...lateRuling(l1), ...weekTurn()]));
    expect(one).toMatchObject({ matches: 20, misses: 0, lostToTiming: 1 });
    expect(rateCounts(one)).toEqual({ matches: 20, misses: 1, drawn: 21, unscored: 0 });
    expect(rateCounts(dmOf(vouched([...base, ...lateRuling(n1), ...weekTurn()])))).toEqual({ matches: 20, misses: 0, drawn: 20, unscored: 0 });
  });

  it('GUARD (the forgery of 12/4: staying at exactly a tenth): 2 lost of 22 the seed draws is not over the threshold, and BOTH still count as misses', () => {
    const got = dmOf(vouched([...head(), ...twenty.flatMap(matched), ...lateRuling(l1), ...lateRuling(l2), ...weekTurn()]));
    // 2 of 22 is 9.1%: under a tenth. Before 12/5 the rate printed 20 of 20.
    expect(got).toMatchObject({ matches: 20, lostToTiming: 2 });
    expect(rateCounts(got)).toEqual({ matches: 20, misses: 2, drawn: 22, unscored: 0 });
  });

  it('not while its epoch is open, and never in an epoch that is not vouched for', () => {
    const open = measures(fold(vouched([...head(), ...matched(1), ...lateRuling(l1)])), { now: at(3 * day) }).find((k) => k.kind === 'dm')!.silent;
    expect(open.lostToTiming).toBe(0);
    // Epoch 1 (not vouched for): told without `vouched`, with a late ruling epoch 1's OWN seed draws.
    let n = 7000;
    while (!isDrawn(drawU(SEED_1, ridOf(n)), 100)) n++;
    const recs = [...head(), ...matched(1), ...lateRuling(n), ...weekTurn()];
    // Core sees the loss (the epoch closed, the seed draws the ruling) ...
    expect(samplingLosses(fold(recs)).lost.map((l) => l.rulingId)).toEqual([ridOf(n)]);
    // ... and does not count it: epoch 1's checks are in no rate, and neither is what it lost.
    expect(dmOf(recs).lostToTiming).toBe(0);
    expect(l3).toBeGreaterThan(0);
  });

  it('GUARD: a ruling no outcome of its kind could score was never going to be drawn: it is not lost. Without its manifest that cannot be told, and it counts', () => {
    const recs = vouched([...head(), ...twenty.flatMap(matched), ...lateRuling(l1, DM_SKIP), ...weekTurn()]);
    // The manifest declares `replied` for `reply` only: a `skip` ruling cannot be scored.
    expect(dmOf(recs, at(9 * day), WITH_OUTCOMES).lostToTiming).toBe(0);
    expect(dmOf(recs).lostToTiming).toBe(1);
    const reply = vouched([...head(), ...twenty.flatMap(matched), ...lateRuling(l1, DM_REPLY), ...weekTurn()]);
    expect(dmOf(reply, at(9 * day), WITH_OUTCOMES).lostToTiming).toBe(1);
  });
});

describe('G1, as changed by S-1 (after the review of F6): a lost ruling is ONE miss; the threshold decides only the verifier\'s PARTIAL', () => {
  const lost = pick(true, 4, 5000);
  const five = pick(true, 5, 1000);

  it('GUARD (the forgery of 12/4, still closed): a bad week "dropped" with two late-dated rulings is NOT dropped. Its 5 confirmed differences are 5 misses, and the 2 lost rulings 2 more: 0 of 7', () => {
    const bad = five.flatMap((n) => [...silent(n, DM_SKIP), ev.outcome(n, 'replied', 'thread', REPLIED, at(day + n)), ev.cardOpened(n, 'dm', { ask: 'deliberate' }, at(day + 20 + n)), ev.reread(n, 'rule-wrong', at(2 * day + n))]);
    const recs = vouched([...head(), ...bad, ...lateRuling(lost[0]!), ...lateRuling(lost[1]!), ...weekTurn()]);
    const loss = samplingLosses(fold(recs)).byEpochKind.get(epochKindKey(2, 'linkedin', 'dm'))!;
    // 2 of 7 would-be draws lost: over a tenth. That is the verifier's PARTIAL, and nothing else.
    expect(loss).toEqual({ epoch: 2, channel: 'linkedin', kind: 'dm', would: 7, lost: 2, unlisted: 0, overThreshold: true });
    const got = dmOf(recs);
    expect(got).toMatchObject({ matches: 0, misses: 5, lostToTiming: 2, leftOutEpoch: 0 });
    expect(rateCounts(got)).toEqual({ matches: 0, misses: 7, drawn: 7, unscored: 0 });
    expect([LOST_DRAWS_MIN, LOST_DRAWS_MAX_SHARE_PCT]).toEqual([2, 10]);
  });

  it('GUARD (S-1): a GOOD week over the threshold keeps its matches: 5 matched and 2 lost is 5 of 7 (for a day it was 0 of 7: every drawn check of the week a miss)', () => {
    const good = dmOf(vouched([...head(), ...five.flatMap(matched), ...lateRuling(lost[0]!), ...lateRuling(lost[1]!), ...weekTurn()]));
    expect(good).toMatchObject({ matches: 5, misses: 0, lostToTiming: 2 });
    expect(rateCounts(good)).toEqual({ matches: 5, misses: 2, drawn: 7, unscored: 0 });
  });

  it('GUARD (S-1, why): the rate does not depend on HOW MANY rulings the seed would draw, so a state with some drawn checks taken out (a page hides open ones) gives the same lost count', () => {
    const recs = vouched([...head(), ...five.flatMap(matched), ...lateRuling(lost[0]!), ...lateRuling(lost[1]!), ...weekTurn()]);
    const whole = fold(recs);
    // The visible state of a page: three of the week's drawn checks (and their rulings) are not in it.
    const hidden = new Set<string>(five.slice(0, 3).map(ridOf));
    const without = <T,>(t: Record<string, T>) => Object.fromEntries(Object.entries(t).filter(([k]) => !hidden.has(k)));
    const visible = { ...whole, silentChecks: without(whole.silentChecks), rulings: without(whole.rulings), verdicts: without(whole.verdicts), outcomes: without(whole.outcomes) };
    const a = measures(whole, { now: at(9 * day) }).find((k) => k.kind === 'dm')!.silent;
    const b = measures(visible, { now: at(9 * day) }).find((k) => k.kind === 'dm')!.silent;
    expect([a.matches, a.lostToTiming]).toEqual([5, 2]);
    expect([b.matches, b.lostToTiming]).toEqual([2, 2]);
    // The threshold itself DOES move with what is hidden (2 of 7 against 2 of 4): which is why it is the verifier's alone.
    expect(samplingLosses(visible).byEpochKind.get(epochKindKey(2, 'linkedin', 'dm'))).toMatchObject({ would: 4, lost: 2 });
  });

  it('GUARD: a ruling on an item that does not say its manifest is listed, which the seed draws, is one miss; one the seed does not draw is none; the week\'s matches stand', () => {
    const unlisted = (r: EventRecord): EventRecord => { const { manifestListed: _l, ...pl } = r.payload; return { ...r, payload: pl }; };
    const [no] = pick(false, 1, 400) as [number];
    const [yes] = pick(true, 1, 400) as [number];
    const story = (n: number) => vouched([...head(), ...five.flatMap(matched), unlisted(ev.item(n, 'dm')), ev.ruling(n, DM_REPLY), ev.verdict(n), ...weekTurn()]);
    expect(samplingLosses(fold(story(no))).byEpochKind.get(epochKindKey(2, 'linkedin', 'dm'))).toMatchObject({ unlisted: 1, lost: 0, overThreshold: false });
    expect(rateCounts(dmOf(story(no)))).toEqual({ matches: 5, misses: 0, drawn: 5, unscored: 0 });
    expect(rateCounts(dmOf(story(yes)))).toEqual({ matches: 5, misses: 1, drawn: 6, unscored: 0 });
  });

  it('never throws, and reads nothing of an epoch that is open, abandoned or without a seed', () => {
    expect(samplingLosses({ rulings: {}, items: {}, epochs: {} })).toEqual({ byEpochKind: new Map(), lost: [] });
    expect(() => samplingLosses({ rulings: { x: null }, items: null, epochs: 7 } as never)).not.toThrow();
    const open = fold(vouched([...head(), ...lateRuling(lost[0]!)]));
    expect(samplingLosses(open).lost).toEqual([]);
  });
});

describe('the manifest at the ruling: an item observed again under a new manifest changes no group\'s manifest before a ruling is made under it', () => {
  it('GUARD: `groupManifestOf` reads the ruling row\'s own manifest', () => {
    const NEW = 'cd'.repeat(32);
    const s = fold([...head(), ev.item(1, 'dm'), ev.ruling(1, DM_REPLY), ev.verdict(1)]);
    const group = { channel: 'linkedin', kind: 'dm', tupleHash: TUPLE_HASH };
    expect(groupManifestOf(s, group)).toBe(MANIFEST_HASH);
    // The item's row now names another manifest (it was observed again); no ruling was made under it.
    const moved: FoldState = { ...s, items: { ...s.items, [itemOf(1)]: { ...s.items[itemOf(1)]!, manifestHash: NEW } } };
    expect(groupManifestOf(moved, group)).toBe(MANIFEST_HASH);
    // A row from before the first epoch has no manifest of its own: the item's, as before.
    const old: FoldState = { ...moved, rulings: { [ridOf(1)]: (({ manifestHash: _m, ...r }) => r)(s.rulings[ridOf(1)]!) as never } };
    expect(groupManifestOf(old, group)).toBe(NEW);
  });
});

// ── D3: a reply after a `no-reply` match ──────────────────────────────────────────────────

describe('S-2 (after the review of F6): a throwaway ruling posted first no longer keeps the real one out of the sample', () => {
  const TH2 = 'ab'.repeat(32) as Hex256;
  /** A second ruling on item `n`'s observation, under another tuple, `minutes` after the story's start, with its (shown) verdict. */
  const second = (n: number, minutes: number, over: Record<string, unknown> = {}): EventRecord[] => {
    const rid = rulingId(itemOf(n), 1, contentOf(n), TH2);
    return [
      { ...ev.ruling(n, DM_REPLY, { tupleHash: TH2, rulingId: rid, ...over }, at(minutes)), idempotency_key: idem.ruling(itemOf(n), 1, contentOf(n), TH2) },
      { ...ev.verdict(n, { rulingId: rid }, at(minutes)), idempotency_key: idem.verdict(rid as never) },
    ];
  };
  const rid2 = (n: number) => rulingId(itemOf(n), 1, contentOf(n), TH2);
  /** A first ruling that is NOT drawn (shown on its card). */
  const first = (n: number): EventRecord[] => [ev.item(n, 'dm'), ev.ruling(n, DM_REPLY), ev.verdict(n)];

  it('the item row keeps the first ruling of its observation; a second ruling by the same seat inside 24 hours, with no draw on the observation, is `lost: in-view`', () => {
    const s = fold([...head(), ...first(1), ...second(1, 10)]);
    expect(s.items[itemOf(1)]!.firstRuling).toEqual({ observation: 1, at: at(2), seatId: SEAT, drawn: false });
    expect(Object.keys(s.rulings[ridOf(1)]!)).not.toContain('lost');
    expect(s.rulings[rid2(1)]).toMatchObject({ lost: 'in-view', epoch: 1 });
  });

  it('GUARD: not when the first ruling WAS drawn (the observation is in the sample), not after 24 hours, not by another seat, not when it escalates', () => {
    const drawnFirst = fold([...head(), ...silent(1, DM_REPLY), ...second(1, 10)]);
    expect(drawnFirst.items[itemOf(1)]!.firstRuling).toMatchObject({ drawn: true });
    expect(Object.keys(drawnFirst.rulings[rid2(1)]!)).not.toContain('lost');
    const dayLater = fold([...head(), ...first(1), ...second(1, 23 * 60 + 59)]);
    expect(dayLater.rulings[rid2(1)]).toMatchObject({ lost: 'in-view' });
    // There is no time bound of its own (S2-3: a separate 24-hour bound was dead code, removed). More than 24 hours after its ITEM
    // a ruling is `late`, and the first ruling is never before the item: so a ruling that is not late is inside 24 hours of the first.
    expect(fold([...head(), ...first(1), ...second(1, 24 * 60 + 2)]).rulings[rid2(1)]).toMatchObject({ lost: 'late' });
    const OTHER_SEAT = '6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c';
    const otherSeat = fold([...head(), { ...ev.seat(), payload: { ...ev.seat().payload, seatId: OTHER_SEAT }, idempotency_key: `seat:${OTHER_SEAT}` }, ...first(1),
      ...second(1, 10, { seatId: OTHER_SEAT }).map((r) => (r.type === 'ruling.recorded' ? { ...r, actor_id: OTHER_SEAT } : r))]);
    expect(Object.keys(otherSeat.rulings[rid2(1)]!)).not.toContain('lost');
    expect(Object.keys(fold([...head(), ...first(1), ...second(1, 10, { answer: 'needs-you' })]).rulings[rid2(1)]!)).not.toContain('lost');
  });

  it('GUARD (S2-3): "the first ruling" is the first ruling of THIS observation. A thread that grew is a new observation: its first ruling is not charged because the previous observation was ruled', () => {
    // Observation 1 is ruled (not drawn). The other person writes again: observation 2, new content. Its ruling, by the same seat an hour later, is the FIRST of observation 2.
    const grown = ridOf(5151) as unknown as Hex256;
    const again: EventRecord = { ...ev.item(1, 'dm', at(60)), payload: { ...ev.item(1, 'dm', at(60)).payload, contentHash: grown } };
    const rid = rulingId(itemOf(1), 2, grown, TH2);
    const onSecond: EventRecord[] = [
      { ...ev.ruling(1, DM_REPLY, { tupleHash: TH2, rulingId: rid, observation: 2, contentHash: grown }, at(61)), idempotency_key: idem.ruling(itemOf(1), 2, grown, TH2) },
      { ...ev.verdict(1, { rulingId: rid }, at(61)), idempotency_key: idem.verdict(rid as never) },
    ];
    const s = fold([...head(), ...first(1), again, ...onSecond]);
    expect(Object.keys(s.rulings[rid]!)).not.toContain('lost');
    expect(s.items[itemOf(1)]!.firstRuling).toEqual({ observation: 2, at: at(61), seatId: SEAT, drawn: false });
    // And a second ruling on observation 2 IS charged, against observation 2's own first ruling.
    const TH3 = 'cd'.repeat(32) as Hex256;
    const rid3 = rulingId(itemOf(1), 2, grown, TH3);
    const third: EventRecord = { ...ev.ruling(1, DM_REPLY, { tupleHash: TH3, rulingId: rid3, observation: 2, contentHash: grown }, at(62)), idempotency_key: idem.ruling(itemOf(1), 2, grown, TH3) };
    expect(fold([...head(), ...first(1), again, ...onSecond, third]).rulings[rid3]).toMatchObject({ lost: 'in-view' });
  });

  it('GUARD (S2-4, the hidden rule at work): a late-dated second ruling on an observation whose first ruling is a still-HIDDEN check is lost on the full log (the verifier counts it), and is not in a state with that observation taken out (the page, until the reveal)', () => {
    // The second ruling under TH2 must be one the seed draws.
    let n = 9000;
    while (!isDrawn(drawU(SEED, rid2(n)), 100)) n++;
    const recs = vouched([...head(), ...silent(n, DM_REPLY), ...second(n, 25 * 60), ...weekTurn()]);
    const whole = fold(recs);
    expect(whole.silentChecks[ridOf(n)]).toMatchObject({ result: 'open' });
    expect(whole.rulings[rid2(n)]).toMatchObject({ lost: 'late' });
    const lostIn = (st: FoldState) => measures(st, { now: at(9 * day) }).filter((k) => k.kind === 'dm').reduce((sum, k) => sum + k.silent.lostToTiming, 0);
    expect(lostIn(whole)).toBe(1);
    // The page's visible state: every ruling of an observation with a hidden check is out, the late one with it.
    const gone = new Set<string>([ridOf(n), rid2(n)]);
    const without = <T,>(t: Record<string, T>) => Object.fromEntries(Object.entries(t).filter(([k]) => !gone.has(k)));
    expect(lostIn({ ...whole, rulings: without(whole.rulings), verdicts: without(whole.verdicts), silentChecks: without(whole.silentChecks), outcomes: without(whole.outcomes) })).toBe(0);
  });

  it('GUARD (S2-2): a settling ruling the seed draws, never drawn, under a manifest the READER does not accept is lost whatever that manifest says can be scored; only a reader that passes its list counts it', () => {
    const OWN = 'ef'.repeat(32);
    const own = (r: EventRecord): EventRecord => ({ ...r, payload: { ...r.payload, manifestHash: OWN } });
    const [yes] = pick(true, 1, 8000) as [number];
    const [no] = pick(false, 1, 8000) as [number];
    const twenty = pick(true, 20, 1000);
    const story = (k: number, over: Record<string, unknown> = {}) => vouched([...head(), ...twenty.flatMap(matched), own(ev.item(k, 'dm')), ev.ruling(k, DM_SKIP, over), ev.verdict(k), ...weekTurn()]);
    const count = (recs: EventRecord[], unaccepted?: ReadonlySet<string>, manifests?: ReadonlyMap<string, PackManifest>) =>
      measures(fold(recs), { now: at(9 * day), ...(unaccepted ? { unacceptedManifests: unaccepted } : {}), ...(manifests ? { manifests } : {}) }).filter((g) => g.kind === 'dm').reduce((sum, g) => sum + g.silent.lostToTiming, 0);
    // The ledger's own manifest says "skip" is never scored: with it, and no word of the reader's list, nothing is lost (the page).
    const unscorable = new Map([[OWN, DM_OUTCOMES]]);
    expect(fold(story(yes)).rulings[ridOf(yes)]!.manifestHash).toBe(OWN);
    expect(count(story(yes), undefined, unscorable)).toBe(0);
    // The reader does not accept that manifest: the ruling the seed draws is one miss; the one it does not draw is none.
    expect(count(story(yes), new Set([OWN]), unscorable)).toBe(1);
    expect(count(story(no), new Set([OWN]), unscorable)).toBe(0);
    expect(samplingLosses(fold(story(yes)), unscorable, new Set([OWN])).lost).toMatchObject([{ rulingId: ridOf(yes), reason: 'unaccepted' }]);
    // Not a ruling that escalates, not one under a manifest the reader accepts, and not one that WAS drawn (it is a check then).
    expect(count(story(yes, { answer: 'needs-you' }), new Set([OWN]), unscorable)).toBe(0);
    expect(count(story(yes), new Set(['aa'.repeat(32)]), unscorable)).toBe(0);
    const drawnOne = vouched([...head(), ...twenty.flatMap(matched), own(ev.item(yes, 'dm')), ev.ruling(yes, DM_SKIP), ev.drawn(yes, DM_SKIP), ev.verdict(yes, { verdict: 'silent', reason: 'spot-check', showsRuling: false }), ...weekTurn()]);
    expect(count(drawnOne, new Set([OWN]), unscorable)).toBe(0);
  });

  it('GUARD (the trick): 12 real rulings the seed draws, each posted after a throwaway: 0 checks, and now 12 misses (it was 0 lost, and no rate at all)', () => {
    // The real ruling is the SECOND one here (under TH2); pick items whose second ruling the story's seed draws.
    const real: number[] = [];
    for (let n = 3000; real.length < 12; n++) if (isDrawn(drawU(SEED, rid2(n)), 100) && !isDrawn(drawU(SEED, ridOf(n)), 100)) real.push(n);
    const recs = vouched([...head(), ...real.flatMap((n) => [...first(n), ...second(n, 10)]), ...weekTurn()]);
    const s = fold(recs);
    expect(Object.keys(s.silentChecks)).toEqual([]);
    expect(samplingLosses(s).lost.map((l) => l.reason)).toEqual(Array.from({ length: 12 }, () => 'in-view'));
    const groups = measures(s, { now: at(9 * day) }).filter((k) => k.kind === 'dm');
    expect(groups.reduce((n, k) => n + k.silent.lostToTiming, 0)).toBe(12);
    expect(rateCounts(groups.find((k) => k.tupleHash === TH2)!.silent)).toEqual({ matches: 0, misses: 12, drawn: 12, unscored: 0 });
  });
});

describe('D3: a reply read on the thread inside the 30 days turns a `no-reply` MATCH on a `skip` ruling into a mismatch', () => {
  const skipMatched = (n: number): EventRecord[] => [...silent(n, DM_SKIP), ev.outcome(n, 'no-reply', 'thread', NO_REPLY, at(3 * day + 1))];
  const reply = (n: number, t: string, basis = 'thread') => ev.outcome(n, 'replied', basis, REPLIED, t);

  it('GUARD: the match becomes a mismatch scored on the reply; it STAYS REVEALED (S-9: it was a revealed match, and hiding it again took a visible entry away); then a miss, an exception or a slip like any other', () => {
    const base = [...head(), ...skipMatched(1)];
    expect(fold(base).silentChecks[ridOf(1)]).toMatchObject({ result: 'match', outcome: 'no-reply' });
    const s = fold([...base, reply(1, at(5 * day))]);
    const k = s.silentChecks[ridOf(1)]!;
    expect(k).toMatchObject({ result: 'mismatch', outcome: 'replied', flipped: true, askCardId: null, pick: null });
    expect(s.outcomes[ridOf(1)]!.scored).toMatchObject({ outcome: 'replied', basis: 'thread' });
    expect(silentStatus(s, k, at(6 * day))).toBe('awaiting-answer');
    expect(silentCheckHidden(s, k, at(6 * day))).toBe(false);
    // A mismatch that was never a revealed match is hidden until its card opens, as before.
    expect(silentCheckHidden(s, { ...k, flipped: undefined } as never, at(6 * day))).toBe(true);
    // Its one-tap card, and the person's answer.
    const asked = [...base, reply(1, at(5 * day)), ev.cardOpened(1, 'dm', { ask: 'deliberate' }, at(5 * day + 1)), ev.reread(1, 'rule-wrong', at(6 * day))];
    const done = fold(asked);
    expect(silentStatus(done, done.silentChecks[ridOf(1)]!, at(7 * day))).toBe('miss');
    expect(dmOf(vouched([...asked, ...weekTurn()]))).toMatchObject({ matches: 0, misses: 1, repliedAfterNoReply: 1 });
  });

  it('GUARD: not by a reply seen only in the list, not at or past the 30-day point, not for a voided ruling, not for an item held since, and never twice', () => {
    const base = [...head(), ...skipMatched(1)];
    expect(fold([...base, reply(1, at(5 * day), 'list')]).silentChecks[ridOf(1)]).toMatchObject({ result: 'match' });
    // Only a reply read ON THE THREAD: a `replied` on any other basis, were one ever declared as confirming, does not flip a match.
    expect(fold([...base, reply(1, at(5 * day), 'connections')]).silentChecks[ridOf(1)]).toMatchObject({ result: 'match' });
    expect(fold([...base, reply(1, at(30 * day + 3))]).silentChecks[ridOf(1)]).toMatchObject({ result: 'match' });
    expect(fold([...base, ev.hold(1, at(4 * day)), reply(1, at(5 * day))]).silentChecks[ridOf(1)]).toMatchObject({ result: 'match' });
    // S-8 (after the review of F6; removing the guard passed every test): never for a VOIDED ruling. The other person wrote again (the
    // ruling is voided), and the reply that follows was written with that later message in view: it says nothing of this ruling.
    const voidEv: EventRecord = { person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:items', content_hash: null, type: 'ruling.voided', at: at(4 * day + 30),
      idempotency_key: idem.rulingVoided(ridOf(1) as never), payload: { rulingId: ridOf(1), reason: 'content-changed', replacedContentHash: ridOf(4141) } };
    const voidedThenReply = fold([...base, voidEv, reply(1, at(5 * day))]);
    expect(voidedThenReply.rulings[ridOf(1)]!.voided).toBe(true);
    expect(voidedThenReply.silentChecks[ridOf(1)]).toMatchObject({ result: 'match', outcome: 'no-reply' });
    expect(Object.keys(voidedThenReply.silentChecks[ridOf(1)]!)).not.toContain('flipped');
    // A match on a REPLY ruling is not this case, and a mismatch is never flipped back.
    const other = fold([...head(), ...silent(2, DM_REPLY), ev.outcome(2, 'replied', 'thread', REPLIED, at(day)), ev.outcome(2, 'no-reply', 'thread', NO_REPLY, at(4 * day))]);
    expect(other.silentChecks[ridOf(2)]).toMatchObject({ result: 'match', outcome: 'replied' });
    expect(Object.keys(other.silentChecks[ridOf(2)]!)).not.toContain('flipped');
  });

  it('fold determinism: the same events give the same rows, and a check that was never flipped has no `flipped` key', () => {
    const recs = [...head(), ...skipMatched(1), reply(1, at(5 * day)), ...skipMatched(2)];
    expect(JSON.stringify(fold(recs))).toBe(JSON.stringify(fold(recs)));
    expect(Object.keys(fold(recs).silentChecks[ridOf(2)]!)).not.toContain('flipped');
  });
});

// ── O6, O7 ────────────────────────────────────────────────────────────────────────────────

describe('O6, O7: the door\'s margin and the ledger\'s clock are core\'s', () => {
  const set = [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }, { outcome: 'no-reply', bases: ['thread'], actions: ['skip'] }] as never;
  const ctx = { set, rulingAt: '2026-12-07T09:02:00.250Z', dueAt: '2026-12-10T09:02:00.250Z', voided: false, hasDraft: false, now: '2026-12-20T00:00:00Z' };
  const o = (observedAt: string, outcome = 'replied') => ({ itemId: itemOf(1), rulingId: ridOf(1), outcome, basis: 'thread', observedAt }) as never;

  it('GUARD (O6): an outcome is dated AFTER the ruling\'s second, rounded up, plus 2 seconds; and never before the ruling\'s draw', () => {
    expect(OUTCOME_AFTER_RULING_MS).toBe(2000);
    expect(outcomeFloor('2026-12-07T09:02:00.250Z')).toBe('2026-12-07T09:02:03.000Z');
    expect(outcomeFloor('2026-12-07T09:02:00.250Z', '2026-12-07T09:02:09.100Z')).toBe('2026-12-07T09:02:09.100Z');
    expect(outcomeRefusal(o('2026-12-07T09:02:01Z'), ctx)).toBe('OUTCOME_BEFORE_RULING'); // after the ruling, inside the margin
    expect(outcomeRefusal(o('2026-12-07T09:02:03Z'), ctx)).toBe('OUTCOME_BEFORE_RULING');
    expect(outcomeRefusal(o('2026-12-07T09:02:04Z'), ctx)).toBeNull();
    expect(outcomeRefusal(o('2026-12-07T09:02:09Z'), { ...ctx, drawnAt: '2026-12-07T09:02:09.100Z' })).toBe('OUTCOME_BEFORE_RULING');
    expect(outcomeRefusal(o('2026-12-07T09:02:10Z'), { ...ctx, drawnAt: '2026-12-07T09:02:09.100Z' })).toBeNull();
    expect(outcomeRefusal(o('2026-12-07T09:02:04Z'), { ...ctx, rulingAt: 'yesterday' })).toBe('OUTCOME_BEFORE_RULING');
  });

  it('GUARD (O7): a `no-reply` needs BOTH clocks at or past its due time: an edge whose clock runs 5 minutes fast cannot post one early', () => {
    const due = '2026-12-10T09:02:01Z';
    expect(outcomeRefusal(o(due, 'no-reply'), { ...ctx, now: '2026-12-10T09:02:01Z' })).toBeNull();
    // The edge says it is past due; the ledger's clock says 4 minutes before.
    expect(outcomeRefusal(o(due, 'no-reply'), { ...ctx, now: '2026-12-10T08:58:00Z' })).toBe('OUTCOME_BEFORE_DUE');
    expect(outcomeRefusal(o('2026-12-10T09:02:00Z', 'no-reply'), ctx)).toBe('OUTCOME_BEFORE_DUE');
  });

  it('GUARD (O7, in the fold): a silent check takes a `no-reply` only when its EVENT is at or past the due time too', () => {
    const base = [...head(), ...silent(1, DM_SKIP)];
    // `observedAt` is at the due time (the edge's clock); the event is written 4 minutes before it.
    const early: EventRecord = { ...ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(3 * day)), at: at(3 * day - 4) };
    expect(() => fold([...base, early])).toThrow(/OUTCOME_BEFORE_DUE/);
    expect(fold([...base, ev.outcome(1, 'no-reply', 'thread', NO_REPLY, at(3 * day))]).silentChecks[ridOf(1)]).toMatchObject({ result: 'match' });
  });
});

// ── D4: the window ────────────────────────────────────────────────────────────────────────

const NO_GUARDS: AdaptGuards = { held: false, instruction: false, trigger: false, doNotEngage: false, validationFailed: false, escalated: false };
const KEY = 'accept-n0-m1';
const NOW = at(100 * day);
/** One decided case of the pattern (evidence: accept). `did`: what the person did. */
const kase = (i: number, did: string, over: Partial<PatternCase> = {}): PatternCase => ({
  rulingId: ridOf(i + 1), itemId: itemOf(i + 1), observation: 1, channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', decidedAction: did,
  decidedBy: 'mark', decidedSeq: 10 + i, sender: senderOf(i + 1), observedAt: at(99 * day), shownAction: 'accept', shapedBy: 'evidence', exception: false, slip: false, ...over,
});
const many = (n: number, did: string, from = 0, over: Partial<PatternCase> = {}) => Array.from({ length: n }, (_, i) => kase(from + i, did, over));
const where = { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 10_000, now: NOW };
const shownFor = (cases: PatternCase[], now = NOW) => adapt({ channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', cases, beforeSeq: 10_000, now, keyedRulings: 8, guards: NO_GUARDS });
const EVIDENCE = { shownAction: 'accept', shapedBy: 'evidence' };
const CHOICES = { shownAction: 'ignore', shapedBy: 'choices' };

describe('D4 (A1): a case whose own card was shown adapted is in the window only when the person decided AGAINST the action shown first', () => {
  const adapted = { shownAction: 'ignore', shapedBy: 'choices' as const };

  it('GUARD (the repro of 12/4): 8 contrary cases adapt; 12 more cards shown "ignore" first and ignored are NOT cases; the window is still the first 8', () => {
    const first = many(8, 'ignore');
    expect(shownFor(first)).toEqual(CHOICES);
    const followed = many(12, 'ignore', 8, adapted);
    expect(patternWindow([...first, ...followed], where).map((c) => c.rulingId)).toEqual(first.map((c) => c.rulingId));
    expect(followed.every((c) => !caseInEvidence(c, NOW))).toBe(true);
    // Before 12/5 each of the 12 counted as one more contrary case: the pattern confirmed itself for ever.
  });

  it('GUARD: so an adapted pattern LAPSES: once its 8 cases are 90 days old, with only followed cards since, the card shows the evidence again', () => {
    const first = many(8, 'ignore', 0, { observedAt: at(5 * day) });
    const followed = many(12, 'ignore', 8, { ...adapted, observedAt: at(80 * day) });
    expect(shownFor([...first, ...followed], at(94 * day))).toEqual(CHOICES);
    expect(shownFor([...first, ...followed], at(96 * day))).toEqual(EVIDENCE);
  });

  it('a card shown adapted that the person goes AGAINST is a case, and it agrees with the evidence: five of them revert the pattern', () => {
    const first = many(8, 'ignore');
    const against = many(5, 'accept', 8, adapted);
    expect(against.every((c) => caseInEvidence(c, NOW))).toBe(true);
    expect(shownFor([...first, ...against.slice(0, 4)])).toEqual(CHOICES); // 4 of the last 8 contrary: the state holds
    expect(shownFor([...first, ...against])).toEqual(EVIDENCE); // 3 of the last 8: reverted
    // Against the shown action with a THIRD action: a case, and contrary.
    expect(caseInEvidence(kase(20, 'leave', adapted), NOW)).toBe(true);
  });
});

describe('D4 (A3): at most ONE case per sender in a window (the latest), and no case older than 90 days', () => {
  // The worked examples (also in the README): [what, the cases, what the card shows first].
  const oneSender = { sender: senderOf(777) };
  const table: Array<[string, PatternCase[], typeof EVIDENCE]> = [
    ['8 senders, each ignored once', many(8, 'ignore'), CHOICES],
    ['ONE sender, ignored 8 times: one case', many(8, 'ignore', 0, oneSender), EVIDENCE],
    ['7 senders ignored, and an 8th sender ignored 5 times: 8 cases', [...many(7, 'ignore'), ...many(5, 'ignore', 7, oneSender)], CHOICES],
    ['4 senders ignored, and one sender ignored 20 times: 5 cases', [...many(4, 'ignore'), ...many(20, 'ignore', 4, oneSender)], EVIDENCE],
    ['8 senders ignored, 91 days ago', many(8, 'ignore', 0, { observedAt: at(9 * day - 1) }), EVIDENCE],
    ['8 senders ignored, exactly 90 days ago', many(8, 'ignore', 0, { observedAt: at(10 * day) }), CHOICES],
    ['8 senders ignored, 3 of them 91 days ago', [...many(3, 'ignore', 0, { observedAt: at(9 * day - 1) }), ...many(5, 'ignore', 3)], EVIDENCE],
    ['8 ignored with no sender stated: in no window', many(8, 'ignore', 0, { sender: null }), EVIDENCE],
    ['7 senders ignored, and one ignored invite with no sender: 7 cases (the one with no sender is not "one more sender")', [...many(7, 'ignore'), kase(7, 'ignore', { sender: null })], EVIDENCE],
    ['8 ignored on items whose row has no observation time: in no window', many(8, 'ignore', 0, { observedAt: null }), EVIDENCE],
    ['8 senders ignored, received AFTER the time read at', many(8, 'ignore', 0, { observedAt: at(101 * day) }), EVIDENCE],
  ];
  it.each(table)('%s', (_name, cases, want) => {
    expect(shownFor(cases)).toEqual(want);
  });

  it('GUARD: of one sender\'s cases the LATEST is the one in the window', () => {
    const cases = [kase(0, 'ignore', oneSender), kase(1, 'accept', oneSender), kase(2, 'ignore')];
    expect(patternWindow(cases, where).map((c) => [c.rulingId, c.decidedAction])).toEqual([[ridOf(2), 'accept'], [ridOf(3), 'ignore']]);
    expect(PATTERN_CASE_MAX_AGE_DAYS).toBe(90);
    expect(ADAPT_RULE_VERSION).toBe(3);
  });

  it('GUARD: no time, no window: `now` missing or unreadable keeps the evidence', () => {
    expect(shownFor(many(8, 'ignore'), null as never)).toEqual(EVIDENCE);
    expect(shownFor(many(8, 'ignore'), 'yesterday')).toEqual(EVIDENCE);
    expect(patternState(many(8, 'ignore'), { ...where, now: 'yesterday' })).toBe('evidence');
  });

  it('from the folds: the sender and the observation time are the item row\'s (the LEDGER\'s time, not the edge\'s `receivedAt`), and the shown action the case\'s own verdict\'s', () => {
    const keyed = { patternKey: KEY, evidenceAction: 'accept', shownAction: 'ignore', shapedBy: 'choices' };
    const recs = [...head(), ...shown(1, INVITE_ACCEPT, keyed), ev.acted(1, 'ignored', 'ignore', false, at(60))];
    const [c] = patternCases(fold(recs), markActionsOf(recs));
    expect(c).toMatchObject({ sender: senderOf(1), observedAt: at(1), shownAction: 'ignore', shapedBy: 'choices', decidedAction: 'ignore' });
    expect(caseInEvidence(c!, at(2 * day))).toBe(false);
  });
});

describe('A-5 (after the review of F6): a case is aged from the observation its ruling was made on, not the item\'s latest one', () => {
  it('GUARD: the ruling row keeps its observation\'s time; a later observation of the item moves the ITEM row\'s time and not the case\'s', () => {
    const keyed = { patternKey: KEY, evidenceAction: 'accept', shownAction: 'accept', shapedBy: 'evidence' };
    const recs = [...head(), ...shown(1, INVITE_ACCEPT, keyed), ev.acted(1, 'ignored', 'ignore', false, at(60))];
    const s = fold(recs);
    expect(s.rulings[ridOf(1)]!.observedAt).toBe(at(1));
    // The item is observed again 95 days later (its content changed): the item row's time is the new one.
    const again: EventRecord = { ...ev.item(1, 'invite', at(95 * day)), payload: { ...ev.item(1, 'invite', at(95 * day)).payload, contentHash: ridOf(4242) } };
    const later = fold([...recs, again]);
    expect(later.items[itemOf(1)]!.observedAt).toBe(at(95 * day));
    const [c] = patternCases(later, markActionsOf([...recs, again]));
    expect(c).toMatchObject({ rulingId: ridOf(1), observedAt: at(1) });
    // 96 days after the observation the person decided on: out of every window (by the item's latest time it would be 1 day old).
    expect(caseInEvidence(c!, at(96 * day))).toBe(false);
    expect(caseInEvidence(c!, at(80 * day))).toBe(true);
  });

  it('a ruling row of a log from before the sampler and adaptation has no observation time, and its case is in no window', () => {
    expect(caseInEvidence(kase(0, 'ignore', { observedAt: null }), NOW)).toBe(false);
  });
});

describe('A-6 (after the review of F6): no flapping. A pattern that lapsed through ageing alone adapts again only on 8 cases all newer than the lapse', () => {
  const adapted = { shownAction: 'ignore', shapedBy: 'choices' as const };
  /** Two cards a day: cases 0..7 (contrary) on days 0 to 3, then 4 cards shown "ignore" first that the person ACCEPTED on days 4 and 5. */
  const early = [...Array.from({ length: 8 }, (_, i) => kase(i, 'ignore', { observedAt: at(Math.floor(i / 2) * day + 60) })),
    ...Array.from({ length: 4 }, (_, i) => kase(8 + i, 'accept', { ...adapted, observedAt: at((4 + Math.floor(i / 2)) * day + 60) }))];
  /** `n` new contrary cases, two a day from day 92. */
  const fresh = (n: number) => Array.from({ length: n }, (_, i) => kase(40 + i, 'ignore', { observedAt: at((92 + Math.floor(i / 2)) * day + 60) }));

  it('the story: adapted on day 3; still adapted on day 90 (4 of the last 8 contrary keeps the state); on day 92 the oldest four are 90 days old and it is back to the evidence', () => {
    expect(shownFor(early, at(6 * day))).toEqual(CHOICES);
    expect(shownFor(early, at(90 * day + 30))).toEqual(CHOICES);
    expect(shownFor(early, at(91 * day + 30))).toEqual(CHOICES); // cases 0 and 1 are still exactly 90 days and under an hour old
    expect(shownFor(early, at(92 * day))).toEqual(EVIDENCE);
  });

  it('GUARD (the flap): after that lapse, 5 new contrary cases beside the old ones still inside 90 days do NOT adapt it again (the plain rule would: 5 of the last 8); 8 new ones do', () => {
    // Day 95: old cases 6..11 are still inside 90 days (two contrary, four agreeing). With five new contrary ones the last 8 hold 5 contrary.
    const five = [...early, ...fresh(5)];
    expect(patternState(five, { ...where, now: at(95 * day) })).toBe('evidence');
    expect(patternWindow(five, { ...where, now: at(95 * day) }).map((c) => c.rulingId)).toEqual(fresh(5).map((c) => c.rulingId));
    expect(shownFor(five, at(95 * day))).toEqual(EVIDENCE);
    // The same five WITHOUT a lapse before them (the old cases never adapted: all agreeing) are five of a window with three old ones: adapted.
    const neverAdapted = [...Array.from({ length: 3 }, (_, i) => kase(i, 'accept', { observedAt: at(80 * day) })), ...fresh(5)];
    expect(shownFor(neverAdapted, at(95 * day))).toEqual(CHOICES);
    // A lapse is ONLY a pattern that WAS adapted going back to the evidence. Old cases that age out of a pattern that was never
    // adapted are no lapse: three agreeing cases from day 1 (90 days old on day 91) before the same story change nothing.
    const agedOutUnadapted = [...Array.from({ length: 3 }, (_, i) => kase(20 + i, 'accept', { observedAt: at(day), decidedSeq: 1 + i })), ...neverAdapted];
    expect(shownFor(agedOutUnadapted, at(95 * day))).toEqual(CHOICES);
    // Eight new cases, all newer than the lapse: adapted again.
    expect(shownFor([...early, ...fresh(8)], at(97 * day))).toEqual(CHOICES);
  });

  it('the state does not go off and on from day to day with no new decision: once lapsed it stays the evidence at every later time', () => {
    const states = Array.from({ length: 30 }, (_, d) => patternState(early, { ...where, now: at((85 + d) * day + 30) }));
    const firstEvidence = states.indexOf('evidence');
    expect(firstEvidence).toBeGreaterThan(0);
    expect(states.slice(firstEvidence).every((x) => x === 'evidence')).toBe(true);
  });

  it('since when: the habit says the time of the observation behind the case that turned the key to `choices`; null when it is not adapted', () => {
    const i = { channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', cases: early, beforeSeq: 10_000, now: at(6 * day), keyedRulings: 8, guards: NO_GUARDS };
    // The fifth contrary case of the first full window is case 7 (the window is full at the 8th case; all 8 are contrary): its observation is on day 3.
    expect(patternHabit(i)).toEqual({ action: 'ignore', count: 4, window: 8, since: at(3 * day + 60) });
    expect(patternSince(early, { ...where, now: at(6 * day) })).toBe(at(3 * day + 60));
    expect(patternSince(early, { ...where, now: at(92 * day) })).toBeNull();
    expect(patternSince([...early, ...fresh(8)], { ...where, now: at(97 * day) })).toBe(at(95 * day + 60));
  });
});

describe('A2-4 (second review of F6): one `adapt` call is linear in a key\'s history, and says what the first build said', () => {
  /** The rule as first built (quadratic): at every moment a case turns 90 days old, filter and replay ALL the cases. The reference the sweep is held to. */
  function reference(cases: PatternCase[], now: string, keepRepeatSenders = false): string[] {
    const micros = (t: string) => Date.parse(t) * 1000;
    const MAX = 90 * 24 * 3600 * 1e6;
    const cands = cases.filter((c) => c.sender !== null && c.observedAt !== null && !(c.shapedBy === 'choices' && c.decidedAction === c.shownAction) && micros(c.observedAt!) <= micros(now))
      .map((c) => ({ c, time: micros(c.observedAt!) })).sort((a, b) => a.c.decidedSeq - b.c.decidedSeq || a.c.rulingId.localeCompare(b.c.rulingId, 'en'));
    const at = (t: number, floor: number, inclusive: boolean) => {
      const mine = cands.filter((x) => x.time > floor && x.time <= t && (inclusive ? t - x.time <= MAX : t - x.time < MAX));
      if (keepRepeatSenders) return mine;
      const latest = new Map<string, string>();
      for (const x of mine) latest.set(x.c.sender!, x.c.rulingId);
      return mine.filter((x) => latest.get(x.c.sender!) === x.c.rulingId);
    };
    const state = (list: Array<{ c: PatternCase }>) => {
      let st = 'evidence';
      for (let end = 8; end <= list.length; end++) {
        const n = list.slice(end - 8, end).filter((x) => x.c.decidedAction !== x.c.evidenceAction).length;
        if (n >= 5) st = 'choices'; else if (n <= 3) st = 'evidence';
      }
      return st;
    };
    let floor = Number.NEGATIVE_INFINITY;
    for (const e of [...new Set(cands.map((x) => x.time + MAX))].filter((x) => x < micros(now)).sort((a, b) => a - b)) {
      if (e - MAX <= floor) continue;
      if (state(at(e, floor, true)) === 'choices' && state(at(e, floor, false)) === 'evidence') floor = e;
    }
    return at(micros(now), floor, true).map((x) => x.c.rulingId);
  }
  /** A fixed generator: the same cases on every run. */
  const generator = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  /** `n` cases spread over `days`, from `senders` buckets, `contraryShare` of them contrary; seq order mostly follows time, with some out of order. */
  const history = (next: () => number, n: number, days: number, senders: number, contraryShare: number): PatternCase[] =>
    Array.from({ length: n }, (_, i) => kase(i, next() < contraryShare ? 'ignore' : 'accept', {
      rulingId: ridOf(i + 1), sender: Math.floor(next() * senders).toString(16).padStart(2, '0'),
      observedAt: at(Math.floor(next() * days * day)), decidedSeq: 10 + (next() < 0.8 ? i : Math.floor(next() * n)),
      ...(next() < 0.1 ? { shownAction: 'ignore', shapedBy: 'choices' as const } : {}),
    }));

  it('GUARD: on 300 seeded histories (few and many senders, dense and sparse in time, out-of-order decisions, lapses) the sweep gives exactly the cases the first build gave, at several times, with and without the one-per-sender rule', () => {
    const next = generator(4242);
    let lapsed = 0;
    for (let h = 0; h < 300; h++) {
      const cases = history(next, 10 + Math.floor(next() * 60), 30 + Math.floor(next() * 300), 2 + Math.floor(next() * 30), 0.3 + next() * 0.6);
      for (const d of [20, 95, 130, 200, 420]) {
        const now = at(d * day + 7);
        const got = patternWindow(cases, { ...where, now }).map((c) => c.rulingId);
        const want = reference(cases, now).slice(-8);
        expect(got, `history ${h} at day ${d}`).toEqual(want);
        expect(patternWindow(cases, { ...where, now }, { keepRepeatSenders: true }).map((c) => c.rulingId), `history ${h} at day ${d}, repeats kept`).toEqual(reference(cases, now, true).slice(-8));
        if (want.length < reference(cases.map((c) => ({ ...c, observedAt: at(d * day) })), now).slice(-8).length) lapsed++;
      }
    }
    expect(lapsed).toBeGreaterThan(50); // the histories do exercise ageing
  });

  it('GUARD: 5,000 cases (the key\'s cap) from 256 sender buckets, every one of them 90 days old before `now`: at most 2 x 256 case visits for each moment a case turns 90 days old, not 5,000 (the first build made 25 million)', () => {
    const next = generator(7);
    const cases = history(next, 5000, 85, 256, 0.6);
    const now = at(400 * day);
    const visits = patternWork(cases, { ...where, now });
    expect(visits).toBeLessThanOrEqual(5000 * 2 * 256);
    expect(visits).toBeGreaterThan(0);
    // Twice the history, twice the work at most (linear): never four times.
    const half = patternWork(cases.slice(0, 2500), { ...where, now });
    expect(visits).toBeLessThanOrEqual(2.5 * half + 2 * 256);
    const started = Date.now();
    expect(adapt({ channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', cases, beforeSeq: 100_000, now, keyedRulings: 5000, guards: NO_GUARDS })).toEqual(EVIDENCE);
    expect(Date.now() - started).toBeLessThan(2000); // generous: it is tens of milliseconds
    // A history inside 90 days makes no such moment at all: one pass.
    expect(patternWork(cases, { ...where, now: at(86 * day) })).toBeLessThanOrEqual(256);
  });
});

describe('A2-7: a check that was a revealed match and became a difference on a later reply (D3, S-9) is NOT a hidden observation for the window', () => {
  it('GUARD: a mismatch with no one-tap card and no answer hides its observation; the same row with `flipped` does not (it stays revealed, so what the person did counts)', () => {
    const k = { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' };
    const recs = [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE), ev.drawn(1, INVITE_IGNORE), ev.verdict(1, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...k }),
      ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(day), { patternKey: k.patternKey })];
    const s = fold(recs);
    expect(s.silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', askCardId: null, pick: null });
    expect(patternCases(s, markActionsOf(recs))).toEqual([]);
    // The same check as the fold leaves one that WAS a revealed match: `flipped`.
    const flipped: FoldState = { ...s, silentChecks: { ...s.silentChecks, [ridOf(1)]: { ...s.silentChecks[ridOf(1)]!, flipped: true } } };
    expect(silentCheckHidden(flipped, flipped.silentChecks[ridOf(1)]!, at(2 * day))).toBe(false);
    expect(patternCases(flipped, markActionsOf(recs))).toMatchObject([{ rulingId: ridOf(1), decidedAction: 'accept', decidedBy: 'outcome' }]);
  });
});

describe('the verifier\'s other readings of a window (A-1, A-2, A-4): would the verdict stand had the pattern facts been otherwise', () => {
  const input = (cases: PatternCase[], variant?: WindowVariant) => ({ channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', cases, beforeSeq: 10_000, now: NOW, keyedRulings: 8, guards: NO_GUARDS, ...(variant ? { variant } : {}) });

  it('GUARD (A-1, merged senders): 5 ignored and 5 accepted invites; the 5 accepted rewritten to ONE bucket leave 6 cases under the rule; with repeat senders kept there are 10 and the last 8 hold 3 contrary', () => {
    const merged = { sender: 'ee' };
    // Honest: 5 contrary then 5 agreeing, ten senders: the last 8 hold 3 contrary: the evidence.
    const honest = [...many(5, 'ignore'), ...many(5, 'accept', 5)];
    expect(adapt(input(honest))).toEqual(EVIDENCE);
    // Forged: 8 contrary, and 5 agreeing cases all in one bucket (one case): 8 contrary of the last 8 before it... the card is flipped.
    const forged = [...many(8, 'ignore'), ...many(5, 'accept', 8, merged)];
    expect(adapt(input(forged))).toEqual(CHOICES);
    expect(adapt(input(forged, { keepRepeatSenders: true }))).toEqual(EVIDENCE);
    // A verdict that does not rest on it is the same either way.
    expect(adapt(input(many(8, 'ignore'), { keepRepeatSenders: true }))).toEqual(CHOICES);
  });

  it('GUARD (A-4, a dropped fact): 8 contrary cases adapt; five more invites that state no fact, counted as cases that agreed, give the evidence', () => {
    const extra = Array.from({ length: 5 }, (_, i) => ({ observedAt: at(99 * day), seq: 100 + i }));
    expect(adapt(input(many(8, 'ignore')))).toEqual(CHOICES);
    expect(adapt(input(many(8, 'ignore'), { extraAgreeing: extra }))).toEqual(EVIDENCE);
    // Not one that is older than 90 days, decided after the verdict, or dated after it.
    expect(adapt(input(many(8, 'ignore'), { extraAgreeing: extra.map((x) => ({ ...x, observedAt: at(5 * day) })) }))).toEqual(CHOICES);
    expect(adapt(input(many(8, 'ignore'), { extraAgreeing: extra.map((x) => ({ ...x, seq: 20_000 })) }))).toEqual(CHOICES);
    expect(adapt(input(many(8, 'ignore'), { extraAgreeing: extra.map((x) => ({ ...x, observedAt: at(101 * day) })) }))).toEqual(CHOICES);
    // Four are not enough to revert (4 of the last 8 contrary keeps the state).
    expect(adapt(input(many(8, 'ignore'), { extraAgreeing: extra.slice(0, 4) }))).toEqual(CHOICES);
  });
});

describe('S2, A4: an observation whose silent check is still hidden gives no case', () => {
  const keyed = { patternKey: KEY, evidenceAction: 'accept', shownAction: 'accept', shapedBy: 'evidence' };
  /** A silent invite ruling whose verdict carries the key. */
  const silentKeyed = (n: number): EventRecord[] => [ev.item(n, 'invite'), ev.ruling(n, INVITE_ACCEPT), ev.drawn(n, INVITE_ACCEPT), ev.verdict(n, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...keyed })];
  const gone = (n: number, t: string) => ev.outcome(n, 'gone', 'connections', ['ignore'], t, { patternKey: KEY });
  const casesOf = (recs: readonly EventRecord[]) => patternCases(fold(recs), markActionsOf(recs));

  it('GUARD: a silent MISMATCH with no one-tap card and no answer is no case; it is one once its card is answered', () => {
    const scored = [...head(), ...silentKeyed(1), gone(1, at(day))];
    expect(fold(scored).silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', askCardId: null });
    expect(casesOf(scored)).toEqual([]);
    const asked = [...scored, ev.cardOpened(1, 'invite', { ask: 'deliberate' }, at(day + 1))];
    expect(casesOf(asked)).toEqual([]); // `gone` is not the person's act until they confirm it
    expect(casesOf([...asked, ev.reread(1, 'rule-wrong', at(day + 2))])).toMatchObject([{ rulingId: ridOf(1), decidedAction: 'ignore' }]);
  });

  it('GUARD: a hidden mismatch on the person\'s OWN act (they accepted an invite the ruling said to ignore) is no case until its one-tap card is open; before 12/5 it moved "You accepted N of the last M" with no card in the queue', () => {
    const k = { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' };
    const hidden = [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE), ev.drawn(1, INVITE_IGNORE), ev.verdict(1, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...k }),
      ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(day), { patternKey: k.patternKey })];
    expect(fold(hidden).silentChecks[ridOf(1)]).toMatchObject({ result: 'mismatch', askCardId: null, pick: null });
    expect(casesOf(hidden)).toEqual([]);
    // Its one-tap card opens: the mismatch is revealed, and what the person did is a case.
    expect(casesOf([...hidden, ev.cardOpened(1, 'invite', { ask: 'deliberate' }, at(day + 1))])).toMatchObject([{ rulingId: ridOf(1), decidedAction: 'accept', decidedBy: 'outcome' }]);
  });

  it('GUARD: ANOTHER ruling of the same observation (its card is held back while the check is hidden) gives no case either, whatever was observed for it', () => {
    const k = { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' };
    const TH2 = 'ab'.repeat(32);
    const rid2 = rulingId(itemOf(1), 1, contentOf(1), TH2 as never);
    const second: EventRecord[] = [
      { ...ev.ruling(1, INVITE_IGNORE, { tupleHash: TH2, rulingId: rid2 }, at(4)), idempotency_key: idem.ruling(itemOf(1), 1, contentOf(1), TH2 as never) },
      { ...ev.verdict(1, { ...k, rulingId: rid2 }, at(4)), idempotency_key: idem.verdict(rid2 as never) },
      { ...ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(day), { patternKey: k.patternKey, rulingId: rid2 }), idempotency_key: idem.outcome(rid2, 'accepted', 'connections') },
    ];
    // The silent check of the first ruling is still OPEN (nothing observed for it): the observation is hidden.
    const open = [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE), ev.drawn(1, INVITE_IGNORE), ev.verdict(1, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...k }), ...second];
    expect(fold(open).silentChecks[ridOf(1)]).toMatchObject({ result: 'open' });
    expect(fold(open).outcomes[rid2]!.scored).toMatchObject({ outcome: 'accepted' });
    expect(casesOf(open)).toEqual([]);
    // The same second ruling on an observation with NO silent check is a case as ever.
    const plain = [...head(), ev.item(1, 'invite'), ev.ruling(1, INVITE_IGNORE), ev.verdict(1, k), ...second];
    expect(casesOf(plain)).toMatchObject([{ rulingId: rid2, decidedAction: 'accept' }]);
  });

  it('a silent MATCH is revealed and is a case; a check that is still OPEN is none', () => {
    const match = [...head(), ...silentKeyed(1), ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(day), { patternKey: KEY })];
    expect(casesOf(match)).toMatchObject([{ rulingId: ridOf(1), decidedAction: 'accept' }]);
    expect(casesOf([...head(), ...silentKeyed(1)])).toEqual([]);
  });

  it('as each verdict saw it (`patternCasesAt`): the case appears at the answer, not at the outcome', () => {
    const recs = [...head(), ...silentKeyed(1), gone(1, at(day)), ev.cardOpened(1, 'invite', { ask: 'deliberate' }, at(day + 1)), ev.reread(1, 'exception', at(day + 2))];
    const events = chain(recs);
    expect(patternCasesAt(events, events.length)).toEqual([]);
    expect(patternCasesAt(events, events.length + 1)).toMatchObject([{ exception: true }]);
    expect(cardOf(1)).toBeDefined();
  });
});

// ── Vocabulary version 3 ──────────────────────────────────────────────────────────────────

describe('`adapt.started` and `adapt.stopped`: the ledger says in the log when adaptation is on', () => {
  const sw = (type: 'adapt.started' | 'adapt.stopped', n: number, t = at(5), key = idem.adaptSwitch(n)): EventRecord =>
    ({ person_id: PERSON, actor_kind: 'plane', actor_id: 'plane:adapt', content_hash: null, type, at: t, idempotency_key: key, payload: type === 'adapt.started' ? { n, ruleVersion: ADAPT_RULE_VERSION } : { n } });

  it('the ledger writes them; a log that holds one is a version-3 log; they change no fold row', () => {
    expect(EVENTS['adapt.started']).toMatchObject({ group: 'adapt', actors: ['plane'], content: 'none' });
    expect(EVENTS['adapt.stopped']).toMatchObject({ group: 'adapt', actors: ['plane'], content: 'none' });
    expect(vocabularyVersionOf(['item.observed', 'adapt.started'])).toBe(3);
    expect(vocabularyVersionOf(['epoch.abandoned', 'adapt.stopped'])).toBe(3);
    expect(vocabularyVersionOf(['epoch.abandoned'])).toBe(2);
    const before = fold(head());
    expect(JSON.stringify(fold([...head(), sw('adapt.started', 1), sw('adapt.stopped', 2, at(6)), sw('adapt.started', 3, at(7))]))).toBe(JSON.stringify(before));
  });

  it('GUARD: an odd switch starts and an even one stops; the key names the switch; a seat or a person cannot write one', () => {
    expect(() => fold([...head(), sw('adapt.stopped', 1)])).toThrow(/odd switches start/);
    expect(() => fold([...head(), sw('adapt.started', 2)])).toThrow(/odd switches start/);
    expect(() => fold([...head(), sw('adapt.started', 1, at(5), 'adapt-switch:3')])).toThrow(/does not name switch 1/);
    expect(() => validateEvent({ ...sw('adapt.started', 1), actor_kind: 'seat', actor_id: 'x' } as never)).toThrow();
    expect(() => validateEvent({ ...sw('adapt.started', 1), payload: { n: 0 } })).toThrow();
    expect(() => validateEvent({ ...sw('adapt.started', 1), payload: { n: 1, note: 'words' } })).toThrow();
    // A-10: a start names the version of the window's rule in force; a stop names none.
    expect(sw('adapt.started', 1).payload).toEqual({ n: 1, ruleVersion: ADAPT_RULE_VERSION });
    expect(() => validateEvent({ ...sw('adapt.started', 1), payload: { n: 1 } })).toThrow(/BAD_PAYLOAD/);
    expect(() => validateEvent({ ...sw('adapt.started', 1), payload: { n: 1, ruleVersion: 0 } })).toThrow(/BAD_PAYLOAD/);
    expect(() => validateEvent({ ...sw('adapt.stopped', 2), payload: { n: 2, ruleVersion: 3 } })).toThrow(/BAD_PAYLOAD/);
  });

  it('`item.observed.patternFields`: a sender bucket alone (a follower), `mutuals` alone, or both; never empty; a sender is ONE BYTE (A-3: never a per-person hash, never a name)', () => {
    const item = (patternFields: unknown) => ({ ...ev.item(1, 'invite'), payload: { ...ev.item(1, 'invite').payload, patternFields } });
    for (const ok of [{ sender: senderOf(1) }, { mutuals: 'yes' }, { mutuals: 'no', sender: senderOf(1) }]) expect(() => validateEvent(item(ok)), JSON.stringify(ok)).not.toThrow();
    for (const bad of [{}, { sender: 'Pat Sample' }, { sender: 'pat-sample' }, { mutuals: 'yes', name: 'x' }, { sender: 'ab'.repeat(32) }, { sender: 'abc' }, { sender: 'a' }, { sender: 'AB' }, { sender: 'zz' }]) expect(() => validateEvent(item(bad)), JSON.stringify(bad)).toThrow();
    expect(SENDER_BUCKET.test('0a')).toBe(true);
    expect(SENDER_BUCKET_LABEL).toBe('adapt-sender/v1');
    expect(Object.keys(PAYLOAD_STRING_PATTERNS)).toContain('senderBucket');
    expect(fold([...head(), item({ mutuals: 'yes', sender: senderOf(9) })]).items[itemOf(1)]!.patternFields).toEqual({ mutuals: 'yes', sender: senderOf(9) });
  });
});
