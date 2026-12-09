import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { adapt, ADAPT_AT, PATTERN_WINDOW, patternCases, patternKey, patternState, patternWindow, REVERT_AT, type AdaptGuards, type PatternCase } from '../src/adapt.ts';
import { foldAll, type FoldState } from '../src/folds/index.ts';
import { checkRate, markActionsOf, markAgainstOutcome, measures, silentStatus } from '../src/folds/measures.ts';
import {
  draftClassOf, draftClassRefusal, isConfirming, outcomeRefusal, replyDistance, replyTokens, REPLY_TOKEN_CAP, silentResult, tsMicros,
  type OutcomeContext,
} from '../src/outcome.ts';
import type { EventRecord } from '../src/record.ts';
import { drawn, drawU, DRAW_SPACE, eligible, epochWeekStart, isDrawn, PER_MILLE_MAX, seedHash, type EligibilityInput } from '../src/sampler.ts';
import { ADAPT_KINDS, CAPS, kindOutcomeSpec, manifestHash, Outcome, OutcomesPost, PackKind, PackManifest, type PackOutcome } from '../src/wire.ts';
import { MANIFEST, MANIFEST_HASH, PERSON, TUPLE_HASH } from './fixtures.ts';
import {
  ACCEPTED, at, cardOf, chain, day, DM_REPLY, DM_SKIP, ev, FOLLOWER_FOLLOW, GONE, head, INVITE_ACCEPT, INVITE_IGNORE, itemOf, NO_REPLY, REPLIED,
  ridOf, SEED, SEED_2, shown, silent, vouched, weekTurn
} from './p5-fixtures.ts';

/** D4 (12/5): the time a window is read at, and when the fixtures' items were received (a day before). */
const NOW = '2026-12-08T09:00:00Z';
const RECEIVED = '2026-12-07T09:01:00Z';
const senderOf = (i: number) => String(i + 1).padStart(64, '0');

/** A rate's counts with nothing left unscored (D2, 12/5): `drawn` is the scored checks. */
const rc = (matches: number, misses: number) => ({ matches, misses, drawn: matches + misses, unscored: 0 });

/** A small deterministic generator (mulberry32), so the property tests are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── replyDistance (spec section 2) ────────────────────────────────────────────────────────

describe('replyTokens: the normalisation of spec 2.1', () => {
  it('NFKC, line ends, quotes and dashes, lower case; white space and punctuation are not tokens', () => {
    expect(replyTokens('Hello,  WORLD!\r\nSee you\rTuesday.')).toEqual(['hello', 'world', 'see', 'you', 'tuesday']);
    expect(replyTokens('ｆｕｌｌ　ｗｉｄｔｈ ①')).toEqual(['full', 'width', '1']);
    expect(replyTokens('don’t “quote” it — well–known')).toEqual(["don't", 'quote', 'it', 'well', 'known']);
    expect(replyTokens("'quoted' rock'n'roll o'")).toEqual(['quoted', "rock'n'roll", 'o']);
    expect(replyTokens('')).toEqual([]);
    expect(replyTokens('  ...!?  \n')).toEqual([]);
  });

  it('each Han, Hiragana or Katakana character is a token; elsewhere a run of letters and digits is', () => {
    expect(replyTokens('明天见 ok2go')).toEqual(['明', '天', '见', 'ok2go']);
    expect(replyTokens('abc中文def')).toEqual(['abc', '中', '文', 'def']);
    expect(replyTokens('ありがとうカタカナ')).toHaveLength(9);
    expect(replyTokens('Привет, мир 42')).toEqual(['привет', 'мир', '42']);
  });

  it('normalising twice changes nothing: tokens of the joined tokens are the same tokens', () => {
    const r = rng(7);
    const alphabet = ['Hello', 'WORLD', 'don’t', '中', '文', 'カ', 'ß', 'İ', 'ﬁne', '①', '—', ',', '\n', '\r\n', ' ', "'", 'x́', '2026'];
    for (let i = 0; i < 300; i++) {
      const text = Array.from({ length: 1 + Math.floor(r() * 30) }, () => alphabet[Math.floor(r() * alphabet.length)]!).join(r() < 0.5 ? ' ' : '');
      const once = replyTokens(text);
      expect(replyTokens(once.join(' '))).toEqual(once);
    }
  });
});

describe('replyDistance: the class and one integer, and nothing else (F4)', () => {
  it('returns exactly `draftClass` and `distancePct`: no length, no token, no text', () => {
    const d = replyDistance('Thanks, Tuesday works for me.', 'Thanks! Wednesday works for me');
    expect(d).toEqual({ draftClass: 'edited', distancePct: 20 });
    expect(Object.keys(d!).sort()).toEqual(['distancePct', 'draftClass']);
  });

  it('identical is 0 and `as-written`; case, white space and punctuation do not count', () => {
    expect(replyDistance('Sounds good. See you then!', 'sounds good   see you THEN')).toEqual({ draftClass: 'as-written', distancePct: 0 });
    expect(replyDistance('明天见。', '明天见')).toEqual({ draftClass: 'as-written', distancePct: 0 });
  });

  it('the classes: 0, 1 to 50, 51 to 100', () => {
    expect(draftClassOf(0)).toBe('as-written');
    expect([1, 20, 50].map(draftClassOf)).toEqual(['edited', 'edited', 'edited']);
    expect([51, 100].map(draftClassOf)).toEqual(['rewritten', 'rewritten']);
    for (const bad of [-1, 101, 1.5, Number.NaN]) expect(() => draftClassOf(bad)).toThrow();
    expect(replyDistance('a b c d', 'a b x y')).toEqual({ draftClass: 'edited', distancePct: 50 });
    expect(replyDistance('a b c d', 'w x y z')).toEqual({ draftClass: 'rewritten', distancePct: 100 });
    expect(replyDistance('a b c d', '')).toEqual({ draftClass: 'rewritten', distancePct: 100 });
  });

  it('both empty: no class', () => {
    expect(replyDistance('', '')).toBeNull();
    expect(replyDistance(' ... ', '\n!')).toBeNull();
  });

  it('`as-written` means equal token sequences: one changed word in a long draft is never rounded down to 0', () => {
    const draft = Array.from({ length: 400 }, (_, i) => `w${i}`).join(' ');
    expect(replyDistance(draft, draft.replace('w200', 'changed'))).toEqual({ draftClass: 'edited', distancePct: 1 });
  });

  it('PROPERTY: symmetric, an integer from 0 to 100, and 0 exactly when the tokens are equal', () => {
    const r = rng(11);
    const words = ['yes', 'no', 'thanks', 'tuesday', 'call', 'me', '明', '天', 'send', 'the', 'deck', 'ok'];
    const text = () => Array.from({ length: Math.floor(r() * 25) }, () => words[Math.floor(r() * words.length)]!).join(' ');
    for (let i = 0; i < 400; i++) {
      const a = text();
      const b = r() < 0.15 ? a : text();
      const ab = replyDistance(a, b);
      expect(replyDistance(b, a)).toEqual(ab);
      if (ab === null) { expect(replyTokens(a).length + replyTokens(b).length).toBe(0); continue; }
      expect(Number.isInteger(ab.distancePct) && ab.distancePct >= 0 && ab.distancePct <= 100).toBe(true);
      expect(ab.distancePct === 0).toBe(replyTokens(a).join(' ') === replyTokens(b).join(' '));
      expect(ab.draftClass).toBe(draftClassOf(ab.distancePct));
      expect(replyDistance(a, a)?.distancePct ?? 0).toBe(0);
    }
  });

  it('GUARD: the work is capped. 2,000 by 2,000 tokens is fast, and a longer text costs no more', () => {
    const r = rng(3);
    const long = (n: number) => Array.from({ length: n }, () => `t${Math.floor(r() * 500)}`).join(' ');
    const a = long(REPLY_TOKEN_CAP);
    const b = long(REPLY_TOKEN_CAP);
    let t0 = performance.now();
    const d = replyDistance(a, b)!;
    const capped = performance.now() - t0;
    expect(d.distancePct).toBeGreaterThan(50);
    expect(capped).toBeLessThan(2000);
    // 100,000 tokens each: without the cap this is 10 billion cells.
    const hugeA = long(100_000);
    const hugeB = long(100_000);
    expect(replyTokens(hugeA)).toHaveLength(REPLY_TOKEN_CAP);
    t0 = performance.now();
    expect(replyDistance(hugeA, hugeB)).not.toBeNull();
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(CAPS.draft).toBe(REPLY_TOKEN_CAP);
  });
});

// ── The door's refusals as a pure function (spec 3.1) ─────────────────────────────────────

describe('outcomeRefusal: each refusal of spec 3.1 that needs no lookup', () => {
  const set: PackOutcome[] = [
    { outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] },
    { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] },
  ];
  const ctx: OutcomeContext = { set, rulingAt: at(2), dueAt: at(3 * day), voided: false, hasDraft: true, now: at(4 * day) };
  const o = (over: Partial<Outcome> = {}): Outcome => ({ itemId: itemOf(1), rulingId: ridOf(1), outcome: 'replied', basis: 'thread', observedAt: at(60), ...over });

  it('accepts a reply after the ruling, with or without a class', () => {
    expect(outcomeRefusal(o(), ctx)).toBeNull();
    expect(outcomeRefusal(o({ draftClass: 'edited', distancePct: 12 }), ctx)).toBeNull();
    expect(outcomeRefusal(o({ outcome: 'no-reply', basis: 'list', observedAt: at(3 * day) }), ctx)).toBeNull();
    // Changed 12/3 after review: a `no-reply` may come by the list (recorded, never scores) or by the thread (confirming).
    expect(outcomeRefusal(o({ outcome: 'no-reply', basis: 'thread', observedAt: at(3 * day) }), ctx)).toBeNull();
  });

  it.each([
    ['an outcome the kind does not declare', o({ outcome: 'accepted', basis: 'connections' }), {}, 'OUTCOME_NOT_IN_MANIFEST'],
    ['a basis the outcome does not allow', o({ outcome: 'no-reply', basis: 'connections', observedAt: at(3 * day) }), {}, 'OUTCOME_NOT_IN_MANIFEST'],
    ['a kind with no outcome set', o(), { set: [] }, 'OUTCOME_NOT_IN_MANIFEST'],
    ['observed one second before the ruling (I4)', o({ observedAt: at(1) }), {}, 'OUTCOME_BEFORE_RULING'],
    ['observed at the ruling\'s own instant (I4: after, not at)', o({ observedAt: at(2) }), {}, 'OUTCOME_BEFORE_RULING'],
    ['observed more than 5 minutes after the plane\'s clock', o({ observedAt: at(4 * day + 6) }), {}, 'OUTCOME_IN_FUTURE'],
    ['no-reply before the due date (F13)', o({ outcome: 'no-reply', basis: 'list', observedAt: at(3 * day - 1) }), {}, 'OUTCOME_BEFORE_DUE'],
    ['no-reply for a ruling with no due date', o({ outcome: 'no-reply', basis: 'list', observedAt: at(3 * day) }), { dueAt: null }, 'OUTCOME_BEFORE_DUE'],
    ['a list reply for a voided ruling', o({ basis: 'list' }), { voided: true }, 'RULING_VOIDED'],
    ['no-reply for a voided ruling', o({ outcome: 'no-reply', basis: 'list', observedAt: at(3 * day) }), { voided: true }, 'RULING_VOIDED'],
    ['a class for a ruling with no draft', o({ draftClass: 'edited', distancePct: 12 }), { hasDraft: false }, 'DRAFT_CLASS_NOT_ALLOWED'],
    ['a class on a list reply', o({ basis: 'list', draftClass: 'edited', distancePct: 12 }), {}, 'DRAFT_CLASS_NOT_ALLOWED'],
    ['a class without its distance', o({ draftClass: 'edited' }), {}, 'CLASS_DISTANCE_MISMATCH'],
    ['a distance without its class', o({ distancePct: 12 }), {}, 'CLASS_DISTANCE_MISMATCH'],
    ['a class that is not the distance\'s', o({ draftClass: 'rewritten', distancePct: 12 }), {}, 'CLASS_DISTANCE_MISMATCH'],
  ] as const)('refuses %s', (_, outcome, over, code) => {
    expect(outcomeRefusal(outcome, { ...ctx, ...over })).toBe(code);
  });

  it('a thread reply for a voided ruling is accepted; five minutes ahead of the clock is accepted', () => {
    expect(outcomeRefusal(o(), { ...ctx, voided: true })).toBeNull();
    expect(outcomeRefusal(o({ observedAt: at(4 * day + 5) }), ctx)).toBeNull();
  });

  it('times compare to the microsecond', () => {
    expect(tsMicros('2026-12-01T09:00:00.000002Z') - tsMicros('2026-12-01T09:00:00.000001Z')).toBe(1);
    expect(tsMicros('2026-12-01T09:00:00.5Z') - tsMicros('2026-12-01T09:00:00Z')).toBe(500_000);
    expect(() => tsMicros('yesterday')).toThrow();
    // O6 (12/5): past the door's margin, which is core's now: the ruling's second, rounded up, plus 2 seconds.
    expect(outcomeRefusal(o({ observedAt: '2026-12-07T09:02:02.000001Z' }), ctx)).toBeNull();
    expect(outcomeRefusal(o({ observedAt: '2026-12-07T09:02:02Z' }), ctx)).toBe('OUTCOME_BEFORE_RULING');
    expect(draftClassRefusal({ outcome: 'replied', basis: 'thread' })).toBeNull();
  });

  it('the wire post: 1 to 100 strict outcomes', () => {
    expect(OutcomesPost.safeParse({ outcomes: [o()] }).success).toBe(true);
    expect(OutcomesPost.safeParse({ outcomes: [] }).success).toBe(false);
    expect(OutcomesPost.safeParse({ outcomes: Array.from({ length: CAPS.outcomesPerPost + 1 }, () => o()) }).success).toBe(false);
    expect(OutcomesPost.safeParse({ outcomes: [o()], note: 'x' }).success).toBe(false);
    expect(Outcome.safeParse({ ...o(), outcomeActions: ['reply'] }).success).toBe(false);
  });
});

describe('the manifest\'s outcome set (0.4.0)', () => {
  const dm = {
    kind: 'dm', actions: [{ action: 'reply', class: 'never' }, { action: 'skip', class: 'never' }, { action: 'archive', class: 'private' }],
    outcomes: [{ outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] }, { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] }],
  };
  const withKind = (k: unknown): unknown => ({ id: 'pack-x', version: '0.4.0', channel: 'linkedin', extractorVersion: '0.1.0', kinds: [k] });

  it('a kind may declare outcomes; `kindOutcomeSpec` reads them, and gives none for a kind that declares none', () => {
    const m = PackManifest.parse(withKind(dm));
    expect(kindOutcomeSpec(m, 'dm')).toEqual(dm.outcomes);
    expect(kindOutcomeSpec(m, 'invite')).toEqual([]);
    expect(PackKind.safeParse({ ...dm, outcomes: [{ outcome: 'connected', bases: ['connections'], actions: [] }] }).success).toBe(true);
  });

  it.each([
    ['an action the kind does not list', [{ outcome: 'replied', bases: ['thread'], actions: ['like'] }]],
    ['an unknown basis', [{ outcome: 'replied', bases: ['email'], actions: ['reply'] }]],
    ['no basis', [{ outcome: 'replied', bases: [], actions: ['reply'] }]],
    ['an outcome listed twice', [dm.outcomes[0], dm.outcomes[0]]],
    ['a basis listed twice', [{ outcome: 'replied', bases: ['thread', 'thread'], actions: ['reply'] }]],
    ['an unknown field', [{ outcome: 'replied', bases: ['thread'], actions: ['reply'], label: 'Replied' }]],
    ['no outcomes at all', []],
  ])('refuses %s', (_, outcomes) => {
    expect(PackKind.safeParse({ ...dm, outcomes }).success).toBe(false);
  });

  it('a manifest that declares none is exactly what it was: the same hash', () => {
    expect(manifestHash(PackManifest.parse(MANIFEST))).toBe(MANIFEST_HASH);
    const { outcomes: _, ...old } = dm;
    expect(manifestHash(PackManifest.parse(withKind(dm)))).not.toBe(manifestHash(PackManifest.parse(withKind(old))));
  });
});

// ── The sampler (spec section 4) ──────────────────────────────────────────────────────────

describe('drawU: the seeded draw', () => {
  it('is HMAC-SHA256(seed bytes, "bantuo/draw/v1\\n" + rulingId), first 6 bytes, big-endian', () => {
    const want = createHmac('sha256', Buffer.from(SEED, 'hex')).update(`bantuo/draw/v1\n${ridOf(1)}`).digest().subarray(0, 6).toString('hex');
    expect(drawU(SEED, ridOf(1))).toBe(Number.parseInt(want, 16));
  });

  it('is stable for a seed, and differs with the seed and with the ruling', () => {
    expect(drawU(SEED, ridOf(1))).toBe(drawU(SEED, ridOf(1)));
    expect(drawU(SEED, ridOf(1))).not.toBe(drawU(SEED_2, ridOf(1)));
    expect(drawU(SEED, ridOf(1))).not.toBe(drawU(SEED, ridOf(2)));
    expect(() => drawU('abc', ridOf(1))).toThrow();
    expect(() => drawU(SEED, 'not-a-ruling')).toThrow();
    expect(seedHash(SEED, PERSON, 1)).toMatch(/^[0-9a-f]{64}$/);
    expect(seedHash(SEED, PERSON, 1)).not.toBe(SEED);
  });

  it('PROPERTY: uniform enough. Over 20,000 rulings, each tenth of the range holds 10% within a point, and 100 per mille draws about a tenth', () => {
    const n = 20_000;
    const buckets = new Array<number>(10).fill(0);
    let drawnCount = 0;
    for (let i = 0; i < n; i++) {
      const u = drawU(SEED, ridOf(i));
      expect(Number.isInteger(u) && u >= 0 && u < DRAW_SPACE).toBe(true);
      buckets[Math.floor((u / DRAW_SPACE) * 10)]!++;
      if (isDrawn(u, 100)) drawnCount++;
    }
    for (const b of buckets) expect(Math.abs(b / n - 0.1)).toBeLessThan(0.01);
    expect(Math.abs(drawnCount / n - 0.1)).toBeLessThan(0.01);
  });

  it('isDrawn is exact integer arithmetic at the edges: rate 0 draws nothing; the highest rate is 200 in a thousand', () => {
    expect(isDrawn(0, 0)).toBe(false);
    expect(isDrawn(0, 1)).toBe(true);
    expect(isDrawn(DRAW_SPACE - 1, PER_MILLE_MAX)).toBe(false);
    // u * 1000 < 200 * 2^48  <=>  u < 2^48 / 5 (not an integer either).
    const fifth = Math.floor(DRAW_SPACE / 5);
    expect(isDrawn(fifth, PER_MILLE_MAX)).toBe(true);
    expect(isDrawn(fifth + 1, PER_MILLE_MAX)).toBe(false);
    // u * 1000 < 100 * 2^48  <=>  u < 2^48 / 10 (not an integer: the boundary sits between two values of u).
    const edge = Math.floor(DRAW_SPACE / 10);
    expect(isDrawn(edge, 100)).toBe(true);
    expect(isDrawn(edge + 1, 100)).toBe(false);
    for (const bad of [-1, PER_MILLE_MAX + 1, 1000, 0.5, Number.NaN]) expect(() => isDrawn(0, bad), String(bad)).toThrow();
    expect(() => isDrawn(DRAW_SPACE, 100)).toThrow();
    expect(drawn(SEED, ridOf(1), 0)).toBe(false);
    expect(drawn(SEED, ridOf(1), 100)).toBe(isDrawn(drawU(SEED, ridOf(1)), 100));
  });

  it('an epoch starts on Monday 00:00 UTC', () => {
    expect(epochWeekStart('2026-12-07T00:00:00Z')).toBe('2026-12-07T00:00:00Z');
    expect(epochWeekStart('2026-12-07T09:30:00.25Z')).toBe('2026-12-07T00:00:00Z');
    expect(epochWeekStart('2026-12-13T23:59:59.999999Z')).toBe('2026-12-07T00:00:00Z');
    expect(epochWeekStart('2026-12-14T00:00:00Z')).toBe('2026-12-14T00:00:00Z');
    expect(new Date(epochWeekStart('2027-01-01T12:00:00Z')).getUTCDay()).toBe(1);
  });
});

describe('GUARD: eligible. What can never be silent (spec 4.4)', () => {
  const ok: EligibilityInput = {
    answer: 'settle', action: 'reply', edgeChecks: 0, held: false, inView: false, killSwitch: false, planted: false, listed: true, anchored: true,
    observedAt: at(1), rulingAt: at(2),
    outcomes: [{ outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] }, { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] }],
  };

  it('an ordinary would-be settle on a kind with a matching outcome is eligible', () => {
    expect(eligible(ok)).toEqual({ eligible: true });
    expect(eligible({ ...ok, rulingAt: at(1 + day) })).toEqual({ eligible: true });
  });

  it.each([
    ['a held item', { held: true }, 'held'],
    ['an item in view (an open card, or an earlier ruling on the observation)', { inView: true }, 'in-view'],
    ['a manifest that is not on the ledger\'s list', { listed: false }, 'unlisted'],
    ['a needs-you answer', { answer: 'needs-you' }, 'answer'],
    ['a your-call answer', { answer: 'your-call' }, 'answer'],
    ['a null answer', { answer: 'null' }, 'answer'],
    ['a failed edge check', { edgeChecks: 1 }, 'validation'],
    ['the kill switch', { killSwitch: true }, 'killswitch'],
    ['a planted item', { planted: true }, 'planted'],
    ['a ruling more than 24 hours after its observation', { rulingAt: at(1 + day + 1) }, 'late'],
    ['a ruling dated before its observation', { rulingAt: at(0) }, 'late'],
    ['a kind with no outcome set (comment)', { outcomes: [] }, 'unscorable'],
    ['an action no outcome matches (an invite\'s leave; a follower)', { action: 'leave' }, 'unscorable'],
    ['a kind whose only outcome matches nothing (follower: connected)', { outcomes: [{ outcome: 'connected', bases: ['connections'], actions: [] }] }, 'unscorable'],
  ] as const)('never silent: %s', (_, over, reason) => {
    expect(eligible({ ...ok, ...over })).toEqual({ eligible: false, reason });
  });
});

describe('silentResult: against the ruling\'s own action only', () => {
  it('match, mismatch, and open for nothing, an unconfirmed read, or an outcome that matches no action', () => {
    expect(silentResult('reply', { outcome: 'replied', basis: 'thread', actions: ['reply'] })).toBe('match');
    expect(silentResult('skip', { outcome: 'replied', basis: 'thread', actions: ['reply'] })).toBe('mismatch');
    expect(silentResult('archive', { outcome: 'no-reply', basis: 'thread', actions: ['skip', 'archive'] })).toBe('match');
    expect(silentResult('reply', { outcome: 'no-reply', basis: 'thread', actions: ['skip', 'archive'] })).toBe('mismatch');
    // GUARD (12/3, review of the edge's outcome step, M1): a `no-reply` read from the list is not confirmed and never scores.
    expect(silentResult('archive', { outcome: 'no-reply', basis: 'list', actions: ['skip', 'archive'] })).toBe('open');
    expect(silentResult('reply', { outcome: 'no-reply', basis: 'list', actions: ['skip', 'archive'] })).toBe('open');
    expect(isConfirming({ outcome: 'no-reply', basis: 'list' })).toBe(false);
    expect(isConfirming({ outcome: 'no-reply', basis: 'thread' })).toBe(true);
    expect(silentResult('reply', { outcome: 'replied', basis: 'list', actions: ['reply'] })).toBe('open');
    expect(silentResult('reply', null)).toBe('open');
    expect(silentResult('follow', { outcome: 'connected', basis: 'connections', actions: [] })).toBe('open');
    expect(isConfirming({ outcome: 'replied', basis: 'invitations' })).toBe(false);
  });
});

// ── Measures (spec sections 5 and 6) ──────────────────────────────────────────────────────

const fold = (recs: readonly EventRecord[]) => ({ state: foldAll(chain(recs)), markActions: markActionsOf(recs) });
const now = at(10 * day);
// 12/4 (V1): the counts below are read after the week has turned (`weekTurn`): a check counts only once its epoch has closed.
const one = (recs: readonly EventRecord[], kind: string, when = now) => {
  // Third round (R1): told one epoch later (`vouched`): epoch 1's checks are left out of every count.
  const { state, markActions } = fold(vouched([...recs, ...weekTurn()]));
  const ms = measures(state, { now: when, markActions });
  return ms.find((m) => m.kind === kind)!;
};

describe('GUARD (A1): only silently ruled items enter a check count; a shown card\'s agreement is an approval', () => {
  it('a shown card whose outcome agrees with the proposal adds NOTHING to matches or misses', () => {
    const recs = [...head(), ...shown(1, INVITE_IGNORE), ev.outcome(1, 'gone', 'connections', GONE, at(60)), ev.acted(1, 'ignored', 'ignore', true, at(61)),
      ...shown(2, INVITE_IGNORE), ev.outcome(2, 'accepted', 'connections', ACCEPTED, at(60))];
    const m = one(recs, 'invite');
    expect(m.silent).toMatchObject({ matches: 0, misses: 0, open: 0, byAction: {} });
    expect(m.shown).toMatchObject({ rulings: 2, proposals: { same: 1, different: 1 }, marks: { ignored: 1 }, marksThatDiffer: 0 });
  });

  it('silent checks and shown cards of one kind are counted apart', () => {
    const recs = [...head(),
      ...silent(1, INVITE_IGNORE), ev.outcome(1, 'gone', 'connections', GONE, at(60)),
      ...silent(2, INVITE_ACCEPT), ev.outcome(2, 'accepted', 'connections', ACCEPTED, at(60)),
      ...silent(3, INVITE_IGNORE),
      ...shown(4, INVITE_IGNORE), ev.outcome(4, 'gone', 'connections', GONE, at(60)),
      ...shown(5, INVITE_ACCEPT), ev.outcome(5, 'accepted', 'connections', ACCEPTED, at(60)),
      ...shown(6, INVITE_ACCEPT), ev.outcome(6, 'accepted', 'connections', ACCEPTED, at(60))];
    const m = one(recs, 'invite');
    expect(m.silent).toMatchObject({ matches: 2, misses: 0, open: 1, byAction: { ignore: { matches: 1, misses: 0 }, accept: { matches: 1, misses: 0 } } });
    expect(m.shown.proposals).toEqual({ same: 3, different: 0 });
    expect(m).toMatchObject({ channel: 'linkedin', kind: 'invite', tupleHash: TUPLE_HASH });
  });

  it('a silent-check row for a ruling whose verdict is not silent (a forged state) is not counted', () => {
    const { state } = fold([...head(), ...shown(1, INVITE_IGNORE), ev.outcome(1, 'gone', 'connections', GONE, at(60)), ...silent(2, INVITE_IGNORE)]);
    const real = state.silentChecks[ridOf(2)]!;
    const forged: FoldState = { ...state, silentChecks: { ...state.silentChecks, [ridOf(1)]: { ...real, rulingId: ridOf(1), itemId: itemOf(1), result: 'match', outcome: 'gone', scoredSeq: 99 } } };
    expect(measures(forged, { now })[0]!.silent).toMatchObject({ matches: 0, open: 1 });
  });
});

describe('the silent counts of spec 6.1', () => {
  const mismatch = (n: number) => [...silent(n, DM_REPLY), ev.outcome(n, 'no-reply', 'thread', NO_REPLY, at(3 * day))];
  const ask = (n: number) => ev.cardOpened(n, 'dm', { ask: 'deliberate' }, at(3 * day + 5));

  it('buttons 1 and 2 are misses; button 3 is "agent right", beside the rate and in neither side of it (F9)', () => {
    const recs = [...head(),
      ...mismatch(1), ask(1), ev.reread(1, 'rule-wrong'),
      ...mismatch(2), ask(2), ev.reread(2, 'exception'),
      ...mismatch(3), ask(3), ev.reread(3, 'label-wrong'),
      ...silent(4, DM_SKIP), ev.outcome(4, 'no-reply', 'thread', NO_REPLY, at(3 * day))];
    expect(one(recs, 'dm').silent).toMatchObject({
      matches: 1, misses: 2, agentRight: 1, awaitingAnswer: 0, unanswered: 0,
      byAction: { reply: { matches: 0, misses: 2 }, skip: { matches: 1, misses: 0 } },
    });
  });

  it('GUARD (A5, F13): an unanswered or expired one-tap card is left out and is never a miss; a mismatch not yet asked is awaiting', () => {
    const recs = [...head(), ...mismatch(1), ask(1), ev.expired(1, true), ...mismatch(2), ask(2), ev.declined(2), ...mismatch(3), ask(3), ...mismatch(4)];
    expect(one(recs, 'dm', at(25 * day)).silent).toMatchObject({ matches: 0, misses: 0, unanswered: 2, awaitingAnswer: 2, agentRight: 0, byAction: {} });
  });

  it('GUARD (F13): "no reply yet" has no representation. An open check is open, then "not observed" at 30 days; it never counts against anyone', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ...silent(2, DM_SKIP), ev.outcome(2, 'replied', 'list', REPLIED, at(60))];
    expect(one(recs, 'dm', at(29 * day)).silent).toMatchObject({ open: 2, notObserved: 0, matches: 0, misses: 0 });
    expect(one(recs, 'dm', at(31 * day)).silent).toMatchObject({ open: 0, notObserved: 2, matches: 0, misses: 0 });
  });

  it('a check on an item held after the draw is left out, before or after its outcome', () => {
    const recs = [...head(), ...silent(1, DM_REPLY), ev.hold(1), ...silent(2, DM_REPLY), ev.hold(2), ev.outcome(2, 'replied', 'thread', REPLIED, at(60))];
    const { state } = fold(recs);
    expect(silentStatus(state, state.silentChecks[ridOf(1)]!, now)).toBe('left-out-held');
    expect(one(recs, 'dm').silent).toMatchObject({ leftOutHeld: 2, matches: 0, open: 0 });
  });

  it('the blind draft measure: classes and the median distance, over silent rulings whose reply was read before any card showed the draft', () => {
    const reply = (n: number, d: number, t = at(60)) => ev.outcome(n, 'replied', 'thread', REPLIED, t, { draftClass: draftClassOf(d), distancePct: d });
    const recs = [...head(),
      ...silent(1, DM_REPLY), reply(1, 0), ...silent(2, DM_REPLY), reply(2, 10), ...silent(3, DM_REPLY), reply(3, 40), ...silent(4, DM_REPLY), reply(4, 90),
      // Item 5: no reply by the due date, the one-tap card shows the draft (button 3), THEN a reply: no longer blind.
      ...mismatch(5), ask(5), ev.reread(5, 'label-wrong'), reply(5, 0, at(7 * day)),
      // A shown card's class is an approval and is not in the blind table.
      ...shown(6, DM_REPLY), reply(6, 0)];
    const m = one(recs, 'dm');
    expect(m.silent.drafts).toEqual({ asWritten: 1, edited: 2, rewritten: 1, medianDistancePct: 25 });
    expect(m.shown.drafts).toMatchObject({ asWritten: 1, lightlyEdited: 0, edited: 0, rewritten: 0 });
  });
});

describe('approvals: the shown counts, and a mark kept beside the outcome (spec 3.5)', () => {
  it('drafts approved when shown: as written, lightly edited (1 to 20), edited (21 to 50), rewritten; reply seen with no text read; no reply', () => {
    const reply = (n: number, d: number) => ev.outcome(n, 'replied', 'thread', REPLIED, at(60), { draftClass: draftClassOf(d), distancePct: d });
    const recs = [...head(), ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => shown(n, DM_REPLY)),
      reply(1, 0), reply(2, 20), reply(3, 21), reply(4, 51), ev.outcome(5, 'replied', 'list', REPLIED, at(60)), ev.outcome(6, 'no-reply', 'thread', NO_REPLY, at(21 * day))];
    expect(one(recs, 'dm').shown.drafts).toEqual({ asWritten: 1, lightlyEdited: 1, edited: 1, rewritten: 1, replyTextNotRead: 1, noReply: 1 });
  });

  it('a mark and an outcome are both kept, compared at read time, and nothing is asked', () => {
    const recs = [...head(),
      ...shown(1, DM_REPLY), ev.acted(1, 'replied', 'reply', true), ev.outcome(1, 'replied', 'thread', REPLIED, at(90)),
      ...shown(2, DM_REPLY), ev.acted(2, 'replied', 'reply', true), ev.outcome(2, 'no-reply', 'thread', NO_REPLY, at(21 * day)),
      ...shown(3, DM_REPLY), ev.acted(3, 'not-replying', 'skip', false), ev.outcome(3, 'replied', 'thread', REPLIED, at(90)),
      ...shown(4, DM_REPLY), ev.acted(4, 'replied', 'reply', true),
      ...shown(5, DM_REPLY), ev.outcome(5, 'replied', 'thread', REPLIED, at(90))];
    const { state, markActions } = fold(recs);
    const cmp = (n: number) => markAgainstOutcome(markActions[cardOf(n)], state.outcomes[ridOf(n)]);
    expect([1, 2, 3, 4, 5].map(cmp)).toEqual(['agree', 'differ', 'differ', 'mark-only', 'outcome-only']);
    expect(markAgainstOutcome(undefined, undefined)).toBe('none');
    expect(markAgainstOutcome(null, state.outcomes[ridOf(1)])).toBe('outcome-only');
    // Both records are still there, and no card or check was opened by the difference.
    expect(state.cards[cardOf(2)]).toMatchObject({ state: 'done', action: 'replied' });
    expect(state.outcomes[ridOf(2)]!.scored!.outcome).toBe('no-reply');
    expect(Object.keys(state.cards)).toHaveLength(5);
    expect(state.silentChecks).toEqual({});
    const m = measures(state, { now, markActions })[0]!;
    expect(m.shown).toMatchObject({ rulings: 5, marks: { replied: 3, 'not-replying': 1 }, markedNotObserved: 1, marksThatDiffer: 2, proposals: { same: 3, different: 1 } });
    expect(m.silent).toMatchObject({ matches: 0, misses: 0 });
  });

  it('followers: marks only; `connected` is recorded and scores nothing', () => {
    const recs = [...head(), ...shown(1, FOLLOWER_FOLLOW), ev.acted(1, 'connected', null, null), ev.outcome(1, 'connected', 'connections', [], at(90))];
    expect(one(recs, 'follower').shown).toMatchObject({ marks: { connected: 1 }, proposals: { same: 0, different: 0 }, marksThatDiffer: 0 });
  });
});

describe('GUARD (R2): checkRate gives no rate before the noise floor and 20 scored checks', () => {
  const floor = { items: 20, agreeAB: 14, agreementPct: 70 };
  it('no noise floor or too few checks: a reason and no number', () => {
    expect(checkRate(rc(40, 0), null)).toEqual({ shown: false, reason: 'no-noise-floor', scored: 40, needed: 20 });
    expect(checkRate(rc(40, 0), { items: 19, agreeAB: 13, agreementPct: (100 * 13) / 19 })).toMatchObject({ shown: false, reason: 'no-noise-floor' });
    expect(checkRate(rc(18, 1), floor)).toEqual({ shown: false, reason: 'too-few-checks', scored: 19, needed: 20 });
    for (const r of [checkRate(rc(40, 0), null), checkRate(rc(18, 1), floor)]) expect(r).not.toHaveProperty('ratePct');
  });
  it('with both: the rate, beside the agent-against-agent figure, with the counts of both and where it stands (D1, 12/5)', () => {
    expect(checkRate(rc(19, 1), floor)).toMatchObject({ shown: true, ratePct: 95, noisePct: 70, matches: 19, scored: 20, floorAgreeAB: 14, floorItems: 20, standing: 'above-floor' });
  });
});

// ── adapt (spec section 7) ────────────────────────────────────────────────────────────────

const NO_GUARDS: AdaptGuards = { held: false, instruction: false, trigger: false, doNotEngage: false, validationFailed: false, escalated: false };
// Option B (the founder, 12/3): a card is flipped only toward the non-engaging action. So the pattern here is one whose
// evidence said ACCEPT and whose contrary cases are the person ignoring: the direction that may flip.
const KEY = 'accept-n0-m1';
/** Cases of one invite pattern whose evidence said accept: `c` is contrary (the person ignored), `s` is the same. */
const cases = (pattern: string, over: Partial<PatternCase> = {}): PatternCase[] => [...pattern].map((ch, i) => ({
  rulingId: ridOf(i + 1), itemId: itemOf(i + 1), observation: 1, channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', decidedAction: ch === 'c' ? 'ignore' : 'accept',
  decidedBy: 'outcome', decidedSeq: 10 + i, sender: senderOf(i), observedAt: RECEIVED, shownAction: 'accept', shapedBy: 'evidence' as const, exception: false, slip: false, ...over,
}));
const run = (pattern: string, guards: AdaptGuards = NO_GUARDS, kind = 'invite', key: string | null = KEY) =>
  adapt({ channel: 'linkedin', kind, patternKey: key, evidenceAction: 'accept', cases: cases(pattern, { kind }), beforeSeq: 1000, now: NOW, keyedRulings: 8, guards });
const EVIDENCE = { shownAction: 'accept', shapedBy: 'evidence' };
const CHOICES = { shownAction: 'ignore', shapedBy: 'choices' };

describe('the pattern key (spec 7.1)', () => {
  it('an invite: the evidence action with note and mutuals; a follower: the action alone; nothing else has a key', () => {
    expect(patternKey('invite', 'ignore', { note: false, mutuals: true })).toBe('ignore-n0-m1');
    expect(patternKey('invite', 'accept', { note: true, mutuals: false })).toBe('accept-n1-m0');
    expect(patternKey('follower', 'follow', null)).toBe('follow');
    expect(patternKey('invite', 'ignore', null)).toBeNull();
    for (const kind of ['dm', 'comment', 'email']) expect(patternKey(kind, 'reply', { note: true, mutuals: true })).toBeNull();
    expect(patternKey('invite', 'a'.repeat(40), { note: true, mutuals: true })).toBeNull();
    expect(patternKey('invite', 'Not An Action', { note: true, mutuals: true })).toBeNull();
    expect(ADAPT_KINDS).toEqual(['invite', 'follower']);
  });
});

describe('the rule: 5 of the last 8 adapts, 3 or fewer reverts, between the two the last state holds (spec 7.2)', () => {
  it('fewer than 8 decided cases: never adapted, however contrary', () => {
    expect(run('ccccccc')).toEqual(EVIDENCE);
    expect(run('')).toEqual(EVIDENCE);
    expect(PATTERN_WINDOW).toBe(8);
    expect([ADAPT_AT, REVERT_AT]).toEqual([5, 3]);
  });

  it('adapts at 5 of 8, not at 4', () => {
    expect(run('cccccsss')).toEqual(CHOICES);
    expect(run('sssccccc')).toEqual(CHOICES);
    expect(run('ccccssss')).toEqual(EVIDENCE);
  });

  it('once adapted, 4 of 8 holds; 3 of 8 reverts; and from evidence 4 of 8 does not adapt', () => {
    // 8 contrary, then same-as-evidence cases arrive one by one: the window goes 8, 7, 6, 5, 4, 3 contrary.
    expect(run('ccccccccs')).toEqual(CHOICES);
    expect(run('ccccccccsss')).toEqual(CHOICES);
    expect(run('ccccccccssss')).toEqual(CHOICES); // 4 of the last 8: the last state holds
    expect(run('ccccccccsssss')).toEqual(EVIDENCE); // 3 of the last 8: reverts
    expect(run('ssssssssscccc')).toEqual(EVIDENCE); // 4 of the last 8, coming from evidence
    const at8 = { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 1000, now: NOW };
    expect(patternState(cases('ccccccccssss'), at8)).toBe('choices');
    expect(patternWindow(cases('ccccccccssss'), at8).filter((c) => c.decidedAction === 'ignore')).toHaveLength(4);
  });

  it('the window is the 8 most recent decided cases before the ruling, of this kind and key, exceptions left out', () => {
    const all = [...cases('cccccccc'), ...cases('ssss', { patternKey: 'accept-n1-m1' }), ...cases('ssss', { kind: 'follower' })];
    const at8 = { channel: 'linkedin', kind: 'invite', patternKey: KEY, beforeSeq: 1000, now: NOW };
    expect(patternWindow(all, at8)).toHaveLength(8);
    expect(patternWindow(all, { ...at8, beforeSeq: 15, now: NOW }).map((c) => c.decidedSeq)).toEqual([10, 11, 12, 13, 14]);
    expect(patternWindow(cases('cccccccccc'), at8).map((c) => c.decidedSeq)).toEqual([12, 13, 14, 15, 16, 17, 18, 19]);
    // Five contrary cases, three of them answered "an exception": only 5 decided cases are left, so never adapted.
    const withExceptions = cases('cccccsss').map((c, i) => (i < 3 ? { ...c, exception: true } : c));
    expect(patternWindow(withExceptions, at8)).toHaveLength(5);
    expect(adapt({ channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', cases: withExceptions, beforeSeq: 1000, now: NOW, keyedRulings: 8, guards: NO_GUARDS })).toEqual(EVIDENCE);
    // A case decided after the ruling does not count for it.
    expect(adapt({ channel: 'linkedin', kind: 'invite', patternKey: KEY, evidenceAction: 'accept', cases: cases('cccccccc'), beforeSeq: 17, now: NOW, keyedRulings: 8, guards: NO_GUARDS })).toEqual(EVIDENCE);
  });

  it('contrary is measured against the evidence action, so an adapted recommendation cannot confirm itself', () => {
    // While adapted the card shows ignore; the person keeps ignoring. Each case still records evidence = accept, decided = ignore: contrary.
    expect(run('cccccccccccccccc')).toEqual(CHOICES);
    // If the person then follows the EVIDENCE (accepts), those cases are "same" and the pattern reverts.
    expect(run('ccccccccsssss')).toEqual(EVIDENCE);
  });
});

describe('GUARD: adapt never returns a change for a guard class, or for a kind outside the allowlist', () => {
  const contraryEight = 'cccccccc';

  it.each(Object.keys(NO_GUARDS) as (keyof AdaptGuards)[])('with 8 contrary cases, the guard `%s` alone keeps the evidence', (g) => {
    expect(run(contraryEight)).toEqual(CHOICES);
    expect(run(contraryEight, { ...NO_GUARDS, [g]: true })).toEqual(EVIDENCE);
  });

  it('PROPERTY: for any history, any guard set means the evidence; so does any kind but invite and follower, and no key', () => {
    const r = rng(23);
    for (let i = 0; i < 500; i++) {
      const pattern = Array.from({ length: Math.floor(r() * 30) }, () => (r() < 0.7 ? 'c' : 's')).join('');
      const guards = Object.fromEntries(Object.keys(NO_GUARDS).map((k) => [k, r() < 0.3])) as unknown as AdaptGuards;
      const anyGuard = Object.values(guards).some(Boolean);
      const got = run(pattern, guards);
      if (anyGuard) expect(got).toEqual(EVIDENCE);
      expect(got.shapedBy === 'evidence').toBe(got.shownAction === 'accept');
      // The cases are of that same kind and key, so only the allowlist stands between them and a change.
      for (const kind of ['dm', 'comment', 'email']) expect(run(pattern, NO_GUARDS, kind)).toEqual(EVIDENCE);
      expect(run(pattern, NO_GUARDS, 'invite', null)).toEqual(EVIDENCE);
    }
  });

  it('a `dm` or `comment` pattern with 8 contrary cases of its own is still the evidence (the spam screen included)', () => {
    // A follower flips toward `skip` only: a pattern whose evidence said follow-back and whose person skipped.
    const follower = cases(contraryEight, { kind: 'follower', patternKey: 'follow-back', evidenceAction: 'follow-back', decidedAction: 'skip' });
    expect(adapt({ channel: 'linkedin', kind: 'follower', patternKey: 'follow-back', evidenceAction: 'follow-back', cases: follower, beforeSeq: 1000, now: NOW, keyedRulings: 8, guards: NO_GUARDS }))
      .toEqual({ shownAction: 'skip', shapedBy: 'choices' });
    for (const kind of ['dm', 'comment']) expect(run(contraryEight, NO_GUARDS, kind)).toEqual(EVIDENCE);
  });

  it('it returns two fields and nothing a ruling or a verdict is made of', () => {
    expect(Object.keys(run(contraryEight)).sort()).toEqual(['shapedBy', 'shownAction']);
  });
});

describe('patternCases: the decided cases the folds hold', () => {
  const key = (evidenceAction: string, k = `${evidenceAction}-n0-m1`) => ({ patternKey: k, evidenceAction, shownAction: evidenceAction, shapedBy: 'evidence' });
  const pk = { patternKey: 'ignore-n0-m1' };

  it('a confirmed outcome decides; with none, the mark does; with neither the case is not decided; an exception is flagged', () => {
    const recs = [...head(),
      // 1: shown, outcome accepted (contrary), and a mark that says ignored: the outcome wins.
      ...shown(1, INVITE_IGNORE, key('ignore')), ev.acted(1, 'ignored', 'ignore', true), ev.outcome(1, 'accepted', 'connections', ACCEPTED, at(90), pk),
      // 2: shown, no outcome observed, marked accepted: the mark decides.
      ...shown(2, INVITE_IGNORE, key('ignore')), ev.acted(2, 'accepted', 'accept', false),
      // 3: shown, nothing known.
      ...shown(3, INVITE_IGNORE, key('ignore')),
      // 4: silent, accepted, answered "an exception".
      ev.item(4, 'invite'), ev.ruling(4, INVITE_IGNORE), ev.drawn(4, INVITE_IGNORE, { dueAt: at(14 * day) }),
      ev.verdict(4, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...key('ignore') }),
      ev.outcome(4, 'accepted', 'connections', ACCEPTED, at(2 * day), pk), ev.cardOpened(4, 'invite', { ask: 'deliberate' }, at(2 * day + 1)), ev.reread(4, 'exception', at(2 * day + 2)),
      // 5: no pattern key on its verdict: not a case.
      ...shown(5, INVITE_IGNORE), ev.outcome(5, 'gone', 'connections', GONE, at(90)),
      // 6: a follower, marked with a mark that names no action: not decided.
      ...shown(6, FOLLOWER_FOLLOW, key('follow', 'follow')), ev.acted(6, 'connected', null, null)];
    const { state, markActions } = fold(recs);
    const got = patternCases(state, markActions);
    expect(got.map((c) => [c.rulingId === ridOf(1) ? 1 : c.rulingId === ridOf(2) ? 2 : 4, c.decidedAction, c.decidedBy, c.exception])).toEqual(
      expect.arrayContaining([[1, 'accept', 'outcome', false], [2, 'accept', 'mark', false], [4, 'accept', 'outcome', true]]));
    expect(got).toHaveLength(3);
    expect(got.every((c) => c.kind === 'invite' && c.patternKey === 'ignore-n0-m1' && c.evidenceAction === 'ignore')).toBe(true);
    expect([...got].sort((a, b) => a.decidedSeq - b.decidedSeq)).toEqual(got);
  });
});
