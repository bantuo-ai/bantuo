import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { drawU, foldAll, idem, isDrawn, patternCasesAt, rateCounts, seedHash, type EventRecord, type PackManifest } from '@bantuo/core';
import { statedRateProblem, PATTERN_FACT_LIMITS } from '../src/checks.ts';
import { manifestsByHash } from '../src/export-file.ts';
import { formatReport, VERIFIER_VERSION, verifyText, type VerifyOptions } from '../src/report.ts';
import { walk } from '../src/walk.ts';
import { chained, exportFile, exportFileV1, recordsT3 } from './fixture.ts';
import { statedRate,
  at, cardOf, chain, DAY, DM_REPLY, DM_SKIP, export3, goodStory, holdOf, INVITE_ACCEPT, INVITE_IGNORE, INVITE_LEAVE, itemOf,
  MANIFEST, PERSON, ridOf, SEAT, SEED_1, SEED_2, statedMeasures, Story,
  senderOf,
} from './p5-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * T4 P5, piece H: export format 3 and checks 3, 8, 9 and 10 (spec section 9). Every test
 * marked GUARD breaks one thing in a log an honest ledger would write, chains it again (so
 * check 1 passes), and expects the named check to fail at the event, with a code.
 */

const verify = (x: unknown, opts: VerifyOptions = {}) => verifyText(JSON.stringify(x), neverGotReceipt(opts));
const check = (x: unknown, id: number, opts: VerifyOptions = {}) => verify(x, opts).checks.find((c) => c.id === id)!;
const statuses = (x: unknown) => verify(x).checks.map((c) => [c.id, c.status]);

/** The index of the first record of a type about ruling n (or item n). */
const indexOf = (recs: EventRecord[], type: string, n: number) => {
  const i = recs.findIndex((r) => r.type === type && (r.payload['rulingId'] === ridOf(n) || (r.payload['rulingId'] === undefined && r.payload['itemId'] === itemOf(n))));
  if (i < 0) throw new Error(`no ${type} for ${n}`);
  return i;
};
const payloadAt = (recs: EventRecord[], i: number, over: Record<string, unknown>) => { recs[i] = { ...recs[i]!, payload: { ...recs[i]!.payload, ...over } }; };

describe('a good format-3 export', () => {
  const { s } = goodStory();
  const x = export3(s.events());

  it('passes checks 1, 2, 3, 8, 9 and 10; 4 to 7 are not in this version', () => {
    const r = verify(x);
    expect(r.verifier).toBe('0.22.0');
    expect(VERIFIER_VERSION).toBe('0.22.0');
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([
      [1, 'pass'], [2, 'pass'], [3, 'pass'],
      [4, 'not-in-this-version'], [5, 'not-in-this-version'], [6, 'not-in-this-version'], [7, 'not-in-this-version'],
      [8, 'pass'], [9, 'pass'], [10, 'pass'], [11, 'pass'],
    ]);
    expect(r.ok).toBe(true);
    expect(r.checks[1]!.detail).toContain('4 outcomes, 3 silentChecks, 2 epochs');
  });

  it('GUARD: an open epoch is never passed as checked: the line says how many rulings and draws it could not redraw', () => {
    const c3 = check(x, 3);
    expect(c3.status).toBe('pass');
    expect(c3.pending).toBe(2);
    expect(c3.detail).toContain('1 closed epoch redrawn: 4 rulings, 2 draws');
    expect(c3.detail).toContain('NOT YET CHECKABLE: epoch 2 is open, its seed is not revealed: 2 rulings, 1 draw not checked');
    expect(formatReport(verify(x))).toContain('NOT YET CHECKABLE');
  });

  it('prints the counts of the events: silent checks apart from approvals, and no rate', () => {
    const text = formatReport(verify(x));
    expect(text).toContain(`counts as of ${x.exportedAt}`);
    // Third round (R1): this story's scored checks are in EPOCH 1, which is never vouched for: left out, as one number a kind.
    expect(text).toMatch(/counts {2}linkedin\/invite \w{8} {2}checked silently: 0 matched, 0 missed, 0 waiting for the epoch to close \(in no match, miss or rate\), 1 left out: epoch not vouched for/);
    expect(text).toMatch(/counts {2}linkedin\/dm \w{8} {2}checked silently: 0 matched, 0 missed.* 1 left out: epoch not vouched for.*no rate: no-noise-floor \(0 of 20 scored\)/);
    expect(text).toMatch(/approved when shown \(not checks, never a rate\): 2 shown, 1 same, 0 different/);
    expect(text).not.toMatch(/rate \d/);
  });

  it('--now moves the time the counts are read at: an open check becomes "not observed" 30 days after its draw', () => {
    const open = (now?: string) => verify(x, now ? { now } : {}).measures!.kinds.find((k) => k.kind === 'dm')!.silent;
    expect(open(at(9 * DAY))).toMatchObject({ open: 1, notObserved: 0 });
    // Read at the export's own time, 40 days in. (Check 3 fails such a file since 12/4: epoch 2 is overdue. The counts are still printed.)
    const late = export3(s.events(), { exportedAt: at(40 * DAY) });
    expect(verify(late).measures!.kinds.find((k) => k.kind === 'dm')!.silent).toMatchObject({ open: 0, notObserved: 1 });
    expect(check(late, 3)).toMatchObject({ status: 'fail', code: 'EPOCH_OVERDUE' });
    expect(verify(x, { now: 'yesterday' })).toMatchObject({ ok: false, problem: expect.stringContaining('--now') });
  });

  it('no clock is read: the same file gives the same report twice', () => {
    expect(JSON.stringify(verify(x))).toBe(JSON.stringify(verify(x)));
  });
});

describe('check 3: the draw can be redrawn', () => {
  it('GUARD (skip one due draw): a ruling the seed draws, shown on a card instead, fails at the ruling', () => {
    const { s, silentDm } = goodStory();
    const recs = s.recs.filter((r) => !(r.payload['rulingId'] === ridOf(silentDm) && (r.type === 'check.drawn' || r.type === 'outcome.observed')));
    payloadAt(recs, indexOf(recs, 'verdict.issued', silentDm), { verdict: 'card', reason: 'shadow', showsRuling: true });
    const events = chain(recs);
    const x = export3(events); // the ledger's folds agree with its events: only the redraw can tell
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    const seq = events.find((e) => e.type === 'ruling.recorded' && e.payload['rulingId'] === ridOf(silentDm))!.seq;
    expect(check(x, 3)).toMatchObject({ status: 'fail', seq, code: 'DRAW_MISSING' });
    expect(verify(x).ok).toBe(false);
  });

  it('GUARD (a draw the seed does not make): a check.drawn on a ruling the seed leaves alone fails at the draw', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY, { card: false });
    s.tick(7 * DAY);
    s.close();
    const recs = [...s.recs];
    const i = indexOf(recs, 'verdict.issued', n);
    recs.splice(i, 1, s.drawn(n, DM_REPLY, recs[i]!.at, 1), s.verdict(n, recs[i]!.at, { verdict: 'silent', reason: 'spot-check', showsRuling: false }));
    const events = chain(recs);
    const x = export3(events);
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    const draw = events.find((e) => e.type === 'check.drawn')!;
    expect(check(x, 3)).toMatchObject({ status: 'fail', seq: draw.seq, code: 'DRAW_NOT_BY_SEED', failures: [{ seqs: [draw.seq - 1] }] });
  });

  it('GUARD (a seed that does not match its hash): fails at the close, naming the opening', () => {
    const { s } = goodStory();
    const recs = [...s.recs];
    const i = recs.findIndex((r) => r.type === 'epoch.closed');
    payloadAt(recs, i, { seed: SEED_2 });
    const events = chain(recs);
    const x = { ...export3(s.events()), events };
    expect(check(x, 1).status).toBe('pass');
    const opened = events.find((e) => e.type === 'epoch.opened')!.seq;
    expect(check(x, 3)).toMatchObject({ status: 'fail', seq: events[i]!.seq, code: 'SEED_MISMATCH', failures: [{ code: 'SEED_MISMATCH', seqs: [opened] }, { code: 'FOLD_STOPPED' }] });
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: events[i]!.seq });
  });

  it('GUARD (a seed hash bound to the person and the epoch): the same seed under another epoch\'s number does not open epoch 1', () => {
    const { s } = goodStory();
    const recs = [...s.recs];
    payloadAt(recs, recs.findIndex((r) => r.type === 'epoch.opened'), { seedHash: seedHash(SEED_1, PERSON, 7) });
    expect(check({ ...export3(s.events()), events: chain(recs) }, 3)).toMatchObject({ status: 'fail', code: 'SEED_MISMATCH' });
  });

  it('GUARD (a seed reused across epochs): fails at the second close, naming the first', () => {
    // Epoch 1 commits epoch 2 to the same seed (another hash: it is bound to the epoch), so the openings pass.
    const s = new Story().open(SEED_1, 200, { next: SEED_1 });
    s.rule(s.pick(false), DM_REPLY);
    s.close().open(SEED_1, 200, { tick: 0 });
    s.rule(s.pick(false), DM_REPLY);
    const before = export3(s.events());
    expect(verify(before).ok).toBe(true); // not visible while epoch 2 is open
    s.close();
    const events = s.events();
    const x = { ...before, events };
    const closes = events.filter((e) => e.type === 'epoch.closed').map((e) => e.seq);
    expect(check(x, 3)).toMatchObject({ status: 'fail', seq: closes[1], code: 'SEED_REUSED', failures: [{ seqs: [closes[0]] }, { code: 'FOLD_STOPPED' }] });
  });

  it('GUARD: two epochs opened with one seed hash fail at the second opening', () => {
    const s = new Story().open(SEED_1).close().open(SEED_2, 200, { tick: 0 });
    const recs = [...s.recs];
    const opens = recs.map((r, i) => (r.type === 'epoch.opened' ? i : -1)).filter((i) => i >= 0);
    payloadAt(recs, opens[1]!, { seedHash: recs[opens[0]!]!.payload['seedHash'] });
    // 12/4 (V4): it is also not the hash epoch 1 committed epoch 2 to, and that is named first.
    const c = check({ ...export3(s.events()), events: chain(recs) }, 3);
    expect(c).toMatchObject({ status: 'fail', code: 'SEED_NOT_COMMITTED' });
    expect(c.failures!.map((f) => f.code)).toContain('SEED_HASH_REUSED');
  });

  it('a skipped draw in the OPEN epoch cannot be seen yet (it is counted as pending); the same log fails once the epoch closes', () => {
    const { s, openSilent } = goodStory();
    const skip = (recs: EventRecord[]) => {
      const out = recs.filter((r) => !(r.type === 'check.drawn' && r.payload['rulingId'] === ridOf(openSilent)));
      payloadAt(out, indexOf(out, 'verdict.issued', openSilent), { verdict: 'card', reason: 'shadow', showsRuling: true });
      return out;
    };
    const open = export3(chain(skip(s.recs)));
    expect(check(open, 3)).toMatchObject({ status: 'pass', pending: 2 });
    s.close();
    expect(check(export3(chain(skip(s.recs))), 3)).toMatchObject({ status: 'fail', code: 'DRAW_MISSING' });
    expect(check(export3(s.events()), 3)).toMatchObject({ status: 'pass', detail: expect.stringContaining('2 closed epochs redrawn') });
  });

  it('GUARD (eligibility is recomputed): a ruling the seed draws but that can never be silent has no draw, and passes', () => {
    const s = new Story().open(SEED_1);
    const late = s.pick(true);
    expect(s.rule(late, DM_REPLY, { lateMinutes: 25 * 60 }).silent).toBe(false); // posted 25 hours after its item
    const failed = s.pick(true);
    expect(s.rule(failed, DM_REPLY, { ruling: { edgeChecks: ['SPAN_NOT_IN_BODY'] } }).silent).toBe(false);
    const escalated = s.pick(true);
    expect(s.rule(escalated, DM_REPLY, { ruling: { answer: 'needs-you' } }).silent).toBe(false);
    const unscorable = s.pick(true);
    expect(s.rule(unscorable, INVITE_LEAVE).silent).toBe(false); // no outcome of an invite matches `leave`
    s.close();
    const r = verify(export3(s.events()));
    expect(r.ok).toBe(true);
    expect(r.checks.find((c) => c.id === 3)!.detail).toContain('4 rulings, 0 draws');
  });

  it('GUARD: a ruling that was held when recorded is not due a draw', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    s.rule(n, DM_REPLY);
    const recs = s.recs.filter((r) => r.type !== 'check.drawn');
    const i = indexOf(recs, 'ruling.recorded', n);
    recs.splice(i, 0, { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'hold.raised', at: recs[i - 1]!.at, idempotency_key: idem.hold(itemOf(n), 1),
      payload: { holdId: holdOf(n), itemId: itemOf(n), reason: 'trigger', raisedBy: SEAT }, content_hash: 'a'.repeat(64) as never });
    payloadAt(recs, indexOf(recs, 'verdict.issued', n), { verdict: 'held', reason: 'trigger', showsRuling: false });
    recs.push({ ...s.close().recs.at(-1)! });
    const r = verify(export3(chain(recs)));
    expect(r.checks.find((c) => c.id === 2)!.detail).not.toContain('cannot fold');
    expect(r.checks.find((c) => c.id === 3)).toMatchObject({ status: 'pass' });
  });

  it('GUARD: a draw on a ruling that can never be silent (posted late) fails at the draw, with the reason', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(true);
    s.rule(n, DM_REPLY, { lateMinutes: 25 * 60, card: false });
    s.close();
    const recs = [...s.recs];
    const i = indexOf(recs, 'verdict.issued', n);
    recs.splice(i, 1, s.drawn(n, DM_REPLY, recs[i]!.at, 1), s.verdict(n, recs[i]!.at, { verdict: 'silent', reason: 'spot-check', showsRuling: false }));
    const x = export3(chain(recs));
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'DRAW_NOT_ELIGIBLE', failures: [{ why: 'late' }] });
  });

  it('GUARD: a draw that does not follow its ruling.recorded directly fails', () => {
    const { s, silentDm, shownDm } = goodStory();
    const recs = [...s.recs];
    const i = indexOf(recs, 'check.drawn', silentDm);
    const [draw, verdict] = recs.splice(i, 2);
    const j = indexOf(recs, 'verdict.issued', shownDm) + 2; // after the next item's ruling, verdict and card
    // Dated as the event they now follow (12/4, V3: times never go back), so only their place is wrong.
    const when = recs[j - 1]!.at;
    recs.splice(j, 0, { ...draw!, at: when }, { ...verdict!, at: when });
    const x = export3(chain(recs));
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 3)).toMatchObject({ status: 'fail', code: 'DRAW_NOT_ADJACENT' });
  });

  describe('the outcome set comes from the manifest, which the export carries or --manifests gives', () => {
    const { s } = goodStory();
    const bare = export3(s.events(), { manifests: null });
    const file = JSON.stringify([MANIFEST]);

    it('GUARD: without the manifest the draws and outcomes are not passed: MANIFEST_MISSING, by seq', () => {
      const r = verify(bare);
      expect(r.ok).toBe(false);
      expect(r.checks.find((c) => c.id === 3)).toMatchObject({ status: 'fail', code: 'MANIFEST_MISSING' });
      expect(r.checks.find((c) => c.id === 8)).toMatchObject({ status: 'fail', code: 'MANIFEST_MISSING', failureCount: 4 });
    });

    it('--manifests supplies it', () => {
      expect(verify(bare, { manifestsText: file }).ok).toBe(true);
      expect(verify(bare, { manifestsText: JSON.stringify({ manifests: [MANIFEST] }) }).ok).toBe(true);
    });

    it('GUARD: a manifest counts only under its own hash: an edited one is not the manifest the items name', () => {
      const edited: PackManifest = { ...MANIFEST, kinds: MANIFEST.kinds.map((k) => (k.kind === 'invite'
        ? { ...k, outcomes: [{ outcome: 'accepted', bases: ['connections' as const], actions: ['accept', 'ignore'] }, { outcome: 'gone', bases: ['connections' as const], actions: ['ignore'] }] } : k)) };
      expect(manifestsByHash([edited]).has(s.recs.find((r) => r.type === 'item.observed')!.payload['manifestHash'] as string)).toBe(false);
      expect(verify(bare, { manifestsText: JSON.stringify([edited]) }).checks.find((c) => c.id === 8)).toMatchObject({ status: 'fail', code: 'MANIFEST_MISSING' });
      expect(check(export3(s.events(), { manifests: [edited] }), 8)).toMatchObject({ status: 'fail', code: 'MANIFEST_MISSING' });
    });

    it('a manifests file that is not one is refused, and a hostile key in it too', () => {
      expect(verify(bare, { manifestsText: '{' })).toMatchObject({ ok: false, checks: [], problem: expect.stringContaining('manifests file') });
      expect(verify(bare, { manifestsText: JSON.stringify([{ ...MANIFEST, extra: 1 }]) })).toMatchObject({ ok: false, checks: [] });
      expect(verify(bare, { manifestsText: '[{"__proto__": {}}]' })).toMatchObject({ ok: false, checks: [] });
    });

    it('a log with no draw by the seed and no outcome needs no manifest', () => {
      const t = new Story().open(SEED_1);
      t.rule(t.pick(false), DM_REPLY);
      t.close();
      expect(verify(export3(t.events(), { manifests: null })).ok).toBe(true);
    });
  });
});

describe('check 8: every outcome follows its ruling (I4)', () => {
  it('GUARD (an outcome moved before its ruling): fails at the outcome, by sequence', () => {
    const { s, shownInvite } = goodStory();
    const recs = [...s.recs];
    const [o] = recs.splice(indexOf(recs, 'outcome.observed', shownInvite), 1);
    const before = indexOf(recs, 'ruling.recorded', shownInvite);
    // Dated as the event it now follows (12/4, V3: a log's times never go back; check 1 fails one whose times do). Only the ORDER is wrong.
    const moved = { ...o!, at: recs[before - 1]!.at, payload: { ...o!.payload, observedAt: recs[before - 1]!.at } };
    recs.splice(before, 0, moved);
    const events = chain(recs);
    const x = { ...export3(s.events()), events };
    expect(check(x, 1).status).toBe('pass');
    const seq = events.find((e) => e.type === 'outcome.observed' && e.payload['rulingId'] === ridOf(shownInvite))!.seq;
    expect(check(x, 8)).toMatchObject({ status: 'fail', seq, code: 'OUTCOME_BEFORE_RULING' });
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq });
  });

  it('GUARD (by time, a SHOWN ruling): an observedAt at or before the ruling event\'s time fails check 8, though the folds recompute', () => {
    const { s, shownInvite } = goodStory();
    const recs = [...s.recs];
    const rulingAt = recs[indexOf(recs, 'ruling.recorded', shownInvite)]!.at;
    payloadAt(recs, indexOf(recs, 'outcome.observed', shownInvite), { observedAt: rulingAt });
    const events = chain(recs);
    const x = export3(events);
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]); // core's fold has no time for a shown ruling
    const seq = events.find((e) => e.type === 'outcome.observed' && e.payload['rulingId'] === ridOf(shownInvite))!.seq;
    const ruling = events.find((e) => e.type === 'ruling.recorded' && e.payload['rulingId'] === ridOf(shownInvite))!.seq;
    expect(check(x, 8)).toMatchObject({ status: 'fail', seq, code: 'OUTCOME_BEFORE_RULING', failures: [{ seqs: [ruling] }] });
  });

  it('GUARD (by time, a silent ruling): the same edit fails check 8 by its code', () => {
    const { s, silentDm } = goodStory();
    const recs = [...s.recs];
    payloadAt(recs, indexOf(recs, 'outcome.observed', silentDm), { observedAt: recs[indexOf(recs, 'ruling.recorded', silentDm)]!.at });
    expect(check({ ...export3(s.events()), events: chain(recs) }, 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_BEFORE_RULING' });
  });

  it('GUARD: an observedAt after the outcome event\'s own time plus the slack fails', () => {
    const { s, shownInvite } = goodStory();
    const recs = [...s.recs];
    const i = indexOf(recs, 'outcome.observed', shownInvite);
    payloadAt(recs, i, { observedAt: new Date(Date.parse(recs[i]!.at) + 6 * 60_000).toISOString().replace('.000Z', 'Z') });
    expect(check({ ...export3(s.events()), events: chain(recs) }, 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_IN_FUTURE' });
    payloadAt(recs, i, { observedAt: new Date(Date.parse(recs[i]!.at) + 4 * 60_000).toISOString().replace('.000Z', 'Z') });
    expect(check(export3(chain(recs)), 8).status).toBe('pass');
  });

  it('GUARD (outcomeActions changed): actions that are not the manifest\'s fail, though the folds recompute', () => {
    const { s, silentInvite } = goodStory();
    // The ledger says `accepted` matches `ignore` too: the silent mismatch becomes a match and asks nothing.
    const recs = s.recs.filter((r) => !(r.payload['rulingId'] === ridOf(silentInvite) && ['card.opened', 'check.reread', 'card.acted'].includes(r.type)));
    payloadAt(recs, indexOf(recs, 'outcome.observed', silentInvite), { outcomeActions: ['accept', 'ignore'] });
    const events = chain(recs);
    const x = export3(events);
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    expect(x.folds.silentChecks[ridOf(silentInvite)]!.result).toBe('match');
    const seq = events.find((e) => e.type === 'outcome.observed' && e.payload['rulingId'] === ridOf(silentInvite))!.seq;
    expect(check(x, 8)).toMatchObject({ status: 'fail', seq, code: 'OUTCOME_ACTIONS_NOT_MANIFEST' });
  });

  it('GUARD: emptied outcomeActions (so a check never scores) fail the same way; the manifest\'s order is not required', () => {
    const { s, shownInvite } = goodStory();
    const recs = [...s.recs];
    payloadAt(recs, indexOf(recs, 'outcome.observed', shownInvite), { outcomeActions: [] });
    expect(check(export3(chain(recs)), 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_ACTIONS_NOT_MANIFEST' });
    const t = new Story().open(SEED_1);
    const n = t.pick(false);
    t.rule(n, DM_SKIP);
    t.turn(); // the week turns (an epoch left open two Mondays on is overdue: 12/4, V1)
    t.tick(8 * DAY);
    t.outcome(n, 'no-reply', 'thread', ['archive', 'skip']);
    expect(verify(export3(t.events())).ok).toBe(true);
  });

  it('GUARD: an outcome or a basis the manifest does not declare for the kind fails', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, INVITE_ACCEPT);
    s.outcome(n, 'accepted', 'list', ['accept']);
    expect(check(export3(s.events()), 8)).toMatchObject({ status: 'fail', code: 'OUTCOME_NOT_IN_MANIFEST' });
  });

  it('GUARD: a no-reply before the RULING\'s own due time fails; at it, it passes (changed 12/3 after review: never the card\'s due date)', () => {
    // By either basis (12/3: a `no-reply` is read from the list, unconfirmed, or on the thread, confirming).
    for (const basis of ['thread', 'list']) {
      // A message is due 3 days after its ruling. Its card (opened a minute later, due in 14 days) says nothing about it.
      for (const [days, status] of [[2, 'fail'], [4, 'pass'], [13, 'pass']] as const) {
        const s = new Story().open(SEED_1);
        const n = s.pick(false);
        s.rule(n, DM_SKIP);
        s.tick(days * DAY);
        s.outcome(n, 'no-reply', basis, ['skip', 'archive']);
        const c = check(export3(s.events()), 8);
        expect(c.status, `${basis} ${days}`).toBe(status);
        if (status === 'fail') expect(c.code).toBe('OUTCOME_BEFORE_DUE');
      }
    }
  });

  it('GUARD: a draft class on a ruling that had no draft fails', () => {
    const s = new Story().open(SEED_1);
    const n = s.pick(false);
    s.rule(n, DM_REPLY); // hasDraft: false
    s.outcome(n, 'replied', 'thread', ['reply'], { draftClass: 'edited', distancePct: 30 });
    expect(check(export3(s.events()), 8)).toMatchObject({ status: 'fail', code: 'DRAFT_CLASS_NOT_ALLOWED' });
  });
});

describe('check 9: a silent ruling is on no card before its outcome', () => {
  it('GUARD: a card opened for a silent ruling fails at the card, naming the draw', () => {
    const { s, silentDm } = goodStory();
    const recs = [...s.recs];
    const i = indexOf(recs, 'outcome.observed', silentDm);
    const t = new Story();
    t.t = 5;
    recs.splice(i, 0, { ...t.card(silentDm, 'dm'), at: recs[i - 1]!.at });
    const events = chain(recs);
    const x = { ...export3(s.events()), events };
    expect(check(x, 1).status).toBe('pass');
    const draw = events.find((e) => e.type === 'check.drawn' && e.payload['rulingId'] === ridOf(silentDm))!.seq;
    expect(check(x, 9)).toMatchObject({ status: 'fail', seq: events[i]!.seq, code: 'SILENT_RULING_ON_CARD', failures: [{ seqs: [draw] }, { code: 'FOLD_STOPPED' }] });
  });

  it('GUARD: a one-tap card for a silent check that matched fails', () => {
    const { s, silentDm } = goodStory();
    const recs = [...s.recs];
    const i = indexOf(recs, 'outcome.observed', silentDm) + 1;
    const t = new Story();
    recs.splice(i, 0, { ...t.card(silentDm, 'dm', { ask: 'deliberate' }), at: recs[i - 1]!.at });
    expect(check({ ...export3(s.events()), events: chain(recs) }, 9)).toMatchObject({ status: 'fail', code: 'ONE_TAP_WITHOUT_MISMATCH' });
  });

  it('the one-tap card of a mismatch is counted and allowed', () => {
    const { s } = goodStory();
    expect(check(export3(s.events()), 9)).toMatchObject({ status: 'pass', detail: '3 silent rulings, 1 card event naming one' });
  });
});

/**
 * Eight shown invites the evidence said to ACCEPT and the person ignored (their own marks), then a ninth ruling of the
 * same pattern. That is the direction a card may flip (core's `ADAPT_PROMOTES`, the founder's option B: toward the
 * non-engaging action only). The LAST `contrary` of the eight are contrary; the others the person accepted.
 */
function adaptStory(o: { contrary?: number; ninth?: Record<string, unknown>; ninthRuling?: Record<string, unknown>; ninthItem?: Record<string, unknown>; markFirst?: boolean } = {}) {
  const s = new Story().open(SEED_1);
  const key = { patternKey: 'accept-n0-m1', evidenceAction: 'accept' };
  const evidence = { ...key, shownAction: 'accept', shapedBy: 'evidence' };
  const ns: number[] = [];
  for (let i = 0; i < 8; i++) {
    const n = s.pick(false);
    ns.push(n);
    s.rule(n, INVITE_ACCEPT, { verdict: evidence });
    const contrary = i >= 8 - (o.contrary ?? 8);
    if (contrary) s.acted(n, 'ignored', 'ignore', false);
    else {
      s.acted(n, 'accepted', 'accept', true);
      // A case decided twice: by the person's mark, then by the outcome a later sweep saw.
      if (o.markFirst && i === 0) s.outcome(n, 'accepted', 'connections', ['accept'], { patternKey: key.patternKey });
    }
  }
  const ninth = s.pick(false);
  s.rule(ninth, INVITE_ACCEPT, { verdict: { ...key, shownAction: 'ignore', shapedBy: 'choices', ...o.ninth }, ...(o.ninthRuling ? { ruling: o.ninthRuling } : {}), ...(o.ninthItem ? { item: o.ninthItem } : {}) });
  return { s, ns, ninth };
}

/** The other direction: eight invites the evidence said to IGNORE and the person accepted (outcomes), then a ninth. A card never flips toward accept. */
function towardAccept(ninth: Record<string, unknown>) {
  const s = new Story().open(SEED_1);
  const key = { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore' };
  for (let i = 0; i < 8; i++) {
    const n = s.pick(false);
    s.rule(n, INVITE_IGNORE, { verdict: { ...key, shownAction: 'ignore', shapedBy: 'evidence' } });
    s.outcome(n, 'accepted', 'connections', ['accept'], { patternKey: key.patternKey });
  }
  const n9 = s.pick(false);
  s.rule(n9, INVITE_IGNORE, { verdict: { ...key, ...ninth } });
  return { s, ninth: n9 };
}

describe('check 10: shapedBy recomputes from the log as each verdict saw it', () => {
  it('an adapted recommendation after 8 contrary cases verifies', () => {
    const { s } = adaptStory();
    const r = verify(export3(s.events()));
    expect(r.ok).toBe(true);
    const ten = r.checks.find((c) => c.id === 10)!;
    expect(ten.status).toBe('pass');
    // 12/5 (A2): the line also counts the items that state no pattern fact, and says what the check does not prove.
    expect(ten.detail).toBe(`9 verdicts with a pattern key; 0 switch events, and 0 adapted verdicts would show the evidence had the rulings made while adaptation was stopped counted as agreeing; of 9 listed, settled invitation or follower verdicts while adaptation was on, 0 state no mutual-connection fact and 0 state no sender bucket (each is in no window); 0 sender buckets on more than one item, and the one-per-sender rule leaves out 0 decided cases; 0 adapted verdicts would show the evidence had those facts been otherwise; 1 adapted verdict in all, each resting on its contrary cases coming from different sender buckets; up to 0 rulings of an adapted card's kind and action under another key, unlisted or not decided are in no window of its key, and 0 adapted verdicts would show the evidence had they counted as agreeing; ${PATTERN_FACT_LIMITS}`);
  });

  it('GUARD (shapedBy flipped to evidence): the window says choices; fails at the verdict', () => {
    const { s, ninth } = adaptStory({ ninth: { shownAction: 'accept', shapedBy: 'evidence' } });
    const events = s.events();
    const x = export3(events);
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    const seq = events.find((e) => e.type === 'verdict.issued' && e.payload['rulingId'] === ridOf(ninth))!.seq;
    expect(check(x, 10)).toMatchObject({ status: 'fail', seq, code: 'SHAPED_BY_DIFFERS', failures: [{ why: 'recomputed-choices' }] });
  });

  it('GUARD (shapedBy flipped to choices): 4 contrary cases of 8 do not adapt', () => {
    const { s } = adaptStory({ contrary: 4 });
    const x = export3(s.events());
    expect(statuses(x).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'SHAPED_BY_DIFFERS', failures: [{ why: 'recomputed-evidence' }] });
    expect(check(export3(adaptStory({ contrary: 5 }).s.events()), 10).status).toBe('pass');
  });

  it('GUARD (option B, the founder, 12/3): a card never flips toward accept: a verdict that says `choices` toward accept fails, whatever the window; said as the evidence it verifies', () => {
    const flipped = export3(towardAccept({ shownAction: 'accept', shapedBy: 'choices' }).s.events());
    expect(statuses(flipped).slice(0, 2)).toEqual([[1, 'pass'], [2, 'pass']]);
    expect(check(flipped, 10)).toMatchObject({ status: 'fail', code: 'SHAPED_BY_DIFFERS', failures: [{ why: 'recomputed-evidence' }] });
    expect(verify(export3(towardAccept({ shownAction: 'ignore', shapedBy: 'evidence' }).s.events())).ok).toBe(true);
  });

  it('GUARD (L1, review of 12/3): a pattern key on an item the ledger did not mark as listed fails', () => {
    const s = new Story().open(SEED_1);
    s.listed = false;
    const n = s.pick(false);
    s.rule(n, INVITE_ACCEPT, { verdict: { patternKey: 'accept-n0-m1', evidenceAction: 'accept', shownAction: 'accept', shapedBy: 'evidence' } });
    const x = export3(s.events());
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_UNLISTED' });
  });

  it('GUARD (L1): once a log has a keyed verdict, a later verdict that is due a key and has none fails; one that is not due a key does not', () => {
    const due = adaptStory();
    const missing = due.s.pick(false);
    due.s.rule(missing, INVITE_ACCEPT);
    const x = export3(due.s.events());
    expect(check(x, 2).status).toBe('pass');
    const seq = due.s.events().find((e) => e.type === 'verdict.issued' && e.payload['rulingId'] === ridOf(missing))!.seq;
    expect(check(x, 10)).toMatchObject({ status: 'fail', seq, code: 'PATTERN_KEY_MISSING' });
    // Not due: a ruling that does not settle; a kind that never adapts; an invite that states no `mutuals`.
    const notDue = adaptStory();
    notDue.s.rule(notDue.s.pick(false), INVITE_ACCEPT, { ruling: { answer: 'needs-you' }, verdict: { reason: 'answer' } });
    notDue.s.rule(notDue.s.pick(false), DM_REPLY);
    notDue.s.mutuals = null;
    notDue.s.rule(notDue.s.pick(false), INVITE_ACCEPT);
    expect(check(export3(notDue.s.events()), 10).status).toBe('pass');
    // Before the first keyed verdict nothing is due: a log from before adaptation was on.
    const before = new Story().open(SEED_1);
    before.rule(before.pick(false), INVITE_ACCEPT);
    before.rule(before.pick(false), INVITE_ACCEPT, { verdict: { patternKey: 'accept-n0-m1', evidenceAction: 'accept', shownAction: 'accept', shapedBy: 'evidence' } });
    expect(check(export3(before.events()), 10).status).toBe('pass');
  });

  it('GUARD (shownAction changed): another action than the one the window gives fails', () => {
    const { s } = adaptStory({ ninth: { shownAction: 'leave' } });
    const x = export3(s.events());
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'SHOWN_ACTION_DIFFERS' });
  });

  it('GUARD (an adapted guard): a failed validation, or a trigger hit, keeps the evidence whatever the window says', () => {
    const failed = export3(adaptStory({ ninthRuling: { edgeChecks: ['SPAN_NOT_IN_BODY'] } }).s.events());
    expect(check(failed, 2).status).toBe('pass');
    expect(check(failed, 10)).toMatchObject({ status: 'fail', code: 'GUARD_ADAPTED', failures: [{ why: 'validationFailed' }] });
    const trigger = export3(adaptStory({ ninthItem: { triggerHitCount: 2 } }).s.events());
    expect(check(trigger, 10)).toMatchObject({ status: 'fail', code: 'GUARD_ADAPTED', failures: [{ why: 'trigger' }] });
    // The same items with the evidence kept verify.
    const kept = export3(adaptStory({ ninthItem: { triggerHitCount: 2 }, ninth: { shownAction: 'accept', shapedBy: 'evidence' } }).s.events());
    expect(check(kept, 10).status).toBe('pass');
  });

  it('GUARD: an item that was ever held for an instruction is never adapted, released or not', () => {
    const { s, ninth } = adaptStory();
    const recs = [...s.recs];
    const i = indexOf(recs, 'ruling.recorded', ninth);
    const base = { person_id: PERSON, at: recs[i - 1]!.at };
    recs.splice(i, 0,
      { ...base, actor_kind: 'seat', actor_id: SEAT, type: 'hold.raised', idempotency_key: idem.hold(itemOf(ninth), 1),
        payload: { holdId: holdOf(ninth), itemId: itemOf(ninth), reason: 'instruction', raisedBy: SEAT }, content_hash: 'a'.repeat(64) as never },
      { ...base, actor_kind: 'person', actor_id: PERSON, type: 'hold.released', idempotency_key: idem.holdReleased(holdOf(ninth)),
        payload: { holdId: holdOf(ninth), itemId: itemOf(ninth), actHash: 'b'.repeat(64), assertionHash: 'c'.repeat(64) }, content_hash: null });
    const x = export3(chain(recs));
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'GUARD_ADAPTED', failures: [{ why: 'instruction' }] });
  });

  it('GUARD: a pattern key that is not the item\'s own (a note the card does not have) fails', () => {
    const { s } = adaptStory({ ninth: { patternKey: 'accept-n1-m1', shownAction: 'accept', shapedBy: 'evidence' } });
    const x = export3(s.events());
    expect(check(x, 2).status).toBe('pass');
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_NOT_ITEMS' });
  });

  it('GUARD (piece F): the key is the item\'s own, mutual line included: the other value of `mutuals`, and a key on an invite that states none, fail', () => {
    // The fixture's invites say `mutuals: yes` (`m1`). A verdict keyed `m0` is not this item's.
    const other = export3(adaptStory({ ninth: { patternKey: 'accept-n0-m0', shownAction: 'accept', shapedBy: 'evidence' } }).s.events());
    expect(check(other, 2).status).toBe('pass');
    expect(check(other, 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_NOT_ITEMS' });
    // An invite whose item event states no `mutuals` has no key at all.
    const s = new Story().open(SEED_1);
    s.mutuals = null;
    const n = s.pick(false);
    s.rule(n, INVITE_IGNORE, { verdict: { patternKey: 'ignore-n0-m0', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' } });
    expect(check(export3(s.events()), 10)).toMatchObject({ status: 'fail', code: 'PATTERN_KEY_NOT_ITEMS' });
    // Stated as `no`, the same verdict verifies; and the fact is the latest observation's, in the fold row.
    const t = new Story().open(SEED_1);
    t.mutuals = 'no';
    const m = t.pick(false);
    t.rule(m, INVITE_IGNORE, { verdict: { patternKey: 'ignore-n0-m0', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' } });
    const x = export3(t.events());
    expect(verify(x).ok).toBe(true);
    expect(foldAll(t.events()).items[itemOf(m)]!.patternFields).toEqual({ mutuals: 'no', sender: senderOf(m) });
  });

  it('GUARD (prefixes, not the final state): the cases each verdict saw are core\'s patternCasesAt, with a case decided by a mark and then by an outcome', () => {
    const { s } = adaptStory({ markFirst: true, contrary: 6 });
    // Outcomes that arrive after the ninth verdict must not reach back into its window.
    const late = s.pick(false);
    s.rule(late, INVITE_ACCEPT, { verdict: { patternKey: 'accept-n0-m1', evidenceAction: 'accept', shownAction: 'ignore', shapedBy: 'choices' } });
    const events = s.events();
    const w = walk(PERSON, events, { manifests: manifestsByHash([MANIFEST]), keepCases: true });
    expect(w.findings).toEqual([]);
    expect(w.casesAt!.size).toBe(10);
    for (const [seq, cases] of w.casesAt!) expect(cases, `seq ${seq}`).toEqual(patternCasesAt(events, seq));
    expect([...w.casesAt!.values()].at(-1)!.length).toBe(8);
    // The first case was decided by the mark at one seq and by the outcome at a later one.
    const sizes = [...w.casesAt!.values()].map((c) => c.length);
    expect(sizes).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 8]);
  });

  it('GUARD (M2, review of 12/3): a hold raised on an item takes its decided case out of every later window, with no card event to say so', () => {
    const { s, ns, ninth } = adaptStory();
    const recs = [...s.recs];
    const i = indexOf(recs, 'item.observed', ninth);
    recs.splice(i, 0, { person_id: PERSON, at: recs[i - 1]!.at, actor_kind: 'seat', actor_id: SEAT, type: 'hold.raised', idempotency_key: idem.hold(itemOf(ns[7]!), 1),
      payload: { holdId: holdOf(ns[7]!), itemId: itemOf(ns[7]!), reason: 'trigger', raisedBy: SEAT }, content_hash: 'a'.repeat(64) as never });
    const events = chain(recs);
    const x = export3(events);
    expect(check(x, 2).status).toBe('pass');
    // Seven decided cases are left: the ninth, which says `choices`, is no longer adapted.
    expect(check(x, 10)).toMatchObject({ status: 'fail', code: 'SHAPED_BY_DIFFERS', failures: [{ why: 'recomputed-evidence' }] });
    const w = walk(PERSON, events, { manifests: manifestsByHash([MANIFEST]), keepCases: true });
    for (const [seq, cases] of w.casesAt!) expect(cases, `seq ${seq}`).toEqual(patternCasesAt(events, seq));
    expect([...w.casesAt!.values()].at(-1)!.length).toBe(7);
  });

  it('GUARD: an abandoned epoch takes the outcomes of its silent checks out of the window (the event names none of them): the cases are still core\'s', () => {
    const key = { patternKey: 'accept-n0-m1', evidenceAction: 'accept' };
    const evidence = { ...key, shownAction: 'accept', shapedBy: 'evidence' };
    const s = new Story().open(SEED_1);
    // Three silent rulings the person accepted (decided by the outcome alone), five shown ones they ignored.
    for (let i = 0; i < 3; i++) {
      const n = s.pick(true);
      expect(s.rule(n, INVITE_ACCEPT, { verdict: evidence }).silent).toBe(true);
      s.outcome(n, 'accepted', 'connections', ['accept'], { patternKey: key.patternKey });
    }
    for (let i = 0; i < 5; i++) { const n = s.pick(false); s.rule(n, INVITE_ACCEPT, { verdict: evidence }); s.acted(n, 'ignored', 'ignore', false); }
    // Eight decided cases, five contrary: adapted.
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: { ...key, shownAction: 'ignore', shapedBy: 'choices' } });
    s.abandon();
    // The three silent checks are left out and their outcomes no longer score: five decided cases. Not adapted.
    s.rule(s.pick(false), INVITE_ACCEPT, { verdict: evidence });
    const events = s.events();
    const w = walk(PERSON, events, { manifests: manifestsByHash([MANIFEST]), keepCases: true });
    expect(w.findings.filter((f) => f.check === 10)).toEqual([]);
    for (const [seq, cases] of w.casesAt!) expect(cases, `seq ${seq}`).toEqual(patternCasesAt(events, seq));
    expect([...w.casesAt!.values()].slice(-2).map((c) => c.length)).toEqual([8, 5]);
  });

  it('GUARD (M5, the cap of a key): after 5,000 verdicts with one key the key no longer adapts; a `choices` under it fails', () => {
    const key = { patternKey: 'accept-n0-m1', evidenceAction: 'accept' };
    const build = (last: Record<string, unknown>) => {
      const s = new Story().open(SEED_1, 0);
      // 8 decided contrary cases (verdicts 1 to 8), then shown rulings the window flips: verdicts 9 to 5,001 (5,000 before the last).
      for (let i = 0; i < 8; i++) { const n = s.pick(false); s.rule(n, INVITE_ACCEPT, { verdict: { ...key, shownAction: 'accept', shapedBy: 'evidence' } }); s.acted(n, 'ignored', 'ignore', false); }
      for (let i = 8; i < 5001; i++) s.rule(s.pick(false), INVITE_ACCEPT, { verdict: { ...key, shownAction: 'ignore', shapedBy: 'choices' }, card: false });
      // Verdict 5,002 has 5,001 keyed verdicts before it.
      const n = s.pick(false);
      s.rule(n, INVITE_ACCEPT, { verdict: { ...key, ...last }, card: false });
      return { events: s.events(), n };
    };
    const ok = build({ shownAction: 'accept', shapedBy: 'evidence' });
    expect(walk(PERSON, ok.events, { manifests: manifestsByHash([MANIFEST]) }).findings).toEqual([]);
    const bad = build({ shownAction: 'ignore', shapedBy: 'choices' });
    const seq = bad.events.find((e) => e.type === 'verdict.issued' && e.payload['rulingId'] === ridOf(bad.n))!.seq;
    expect(walk(PERSON, bad.events, { manifests: manifestsByHash([MANIFEST]) }).findings).toMatchObject([{ check: 10, code: 'SHAPED_BY_DIFFERS', seq, why: 'recomputed-evidence' }]);
  }, 180_000); // 12/14: 75 s under the parallel gate; the slowness itself is a follow-up

  it('one pass: 3,000 pattern verdicts walk in a few seconds', () => {
    const s = new Story().open(SEED_1, 0);
    for (let i = 0; i < 3000; i++) {
      const n = s.pick(false);
      s.rule(n, INVITE_IGNORE, { verdict: { patternKey: 'ignore-n0-m1', evidenceAction: 'ignore', shownAction: 'ignore', shapedBy: 'evidence' }, card: false });
      if (i % 3 === 0) s.outcome(n, 'gone', 'connections', ['ignore'], { patternKey: 'ignore-n0-m1' });
    }
    const events = s.events();
    const t0 = performance.now();
    const w = walk(PERSON, events, { manifests: manifestsByHash([MANIFEST]) });
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(w).toMatchObject({ findings: [], patternVerdicts: 3000, stoppedAt: null });
  });
});

describe('counts recompute (check 2), and no rate without its conditions (R2)', () => {
  const { s } = goodStory();
  const events = s.events();
  // The time the counts are stated at: a day after the story's last event (never before it: 12/4, V12).
  const now = at(9 * DAY);

  it('the counts an export states are core\'s measures of its events', () => {
    const x = export3(events, { measures: statedMeasures(events, now), exportedAt: now });
    expect(verify(x).ok).toBe(true);
    expect(check(x, 2).detail).toContain('the stated counts recompute');
  });

  it('GUARD: a stated count that differs fails check 2 (a miss stated as a match; an approval added to the checks)', () => {
    const good = statedMeasures(events, now);
    const edit = (f: (k: any) => void) => {
      const m = structuredClone(good) as any;
      f(m.kinds);
      return check(export3(events, { measures: m, exportedAt: now }), 2);
    };
    expect(edit((ks) => { const k = ks.find((x: any) => x.kind === 'invite'); k.silent.misses = 0; k.silent.matches = 1; })).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
    expect(edit((ks) => { ks.find((x: any) => x.kind === 'dm').silent.matches += 1; })).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
    expect(edit((ks) => { ks.pop(); })).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
    expect(edit((ks) => { ks.push({ ...ks[0], kind: 'comment' }); })).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
    expect(edit((ks) => { ks.find((x: any) => x.kind === 'dm').silent.open = 0; })).toMatchObject({ status: 'fail', code: 'MEASURES_DIFFER' });
  });

  /** n silent `dm` rulings that all matched. */
  const matched = (n: number) => {
    // Third round (R1): drawn in epoch 2 (`warm`): epoch 1's checks are in no rate.
    const t = new Story().warm().open(SEED_1);
    for (let i = 0; i < n; i++) {
      const k = t.pick(true);
      t.rule(k, DM_REPLY);
      t.outcome(k, 'replied', 'thread', ['reply']);
    }
    // The week turns (12/4, V1): a check is a match or a miss only once its epoch has closed.
    t.turn();
    return t.events();
  };

  it('GUARD (a rate at 19 checks): a stated rate fails check 2; core\'s checkRate decides', () => {
    const ev19 = matched(19);
    const m = statedMeasures(ev19, now);
    expect(m.kinds[0]!.silent.matches).toBe(19);
    const rate = statedRate(m.kinds[0]!.tupleHash, 20, 20, 16, 20);
    expect(verify(export3(ev19, { measures: m, exportedAt: now })).ok).toBe(true);
    const c = check(export3(ev19, { measures: { ...m, rates: [rate] }, exportedAt: now }), 2);
    expect(c).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED' });
    const floor = { items: 20, agreeAB: 16, agreementPct: 80 };
    expect(statedRateProblem(rateCounts(m.kinds[0]!.silent as never), floor, rate)).toEqual({ code: 'RATE_NOT_ALLOWED', reason: 'too-few-checks' });
    const m20 = statedMeasures(matched(20), now);
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), floor, rate)).toBeNull();
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), floor, { ...rate, ratePct: 99 })).toEqual({ code: 'RATE_DIFFERS' });
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), { items: 19, agreeAB: 15, agreementPct: 1500 / 19 }, rate)).toEqual({ code: 'RATE_NOT_ALLOWED', reason: 'no-noise-floor' });
    // D1 (12/5): 20 of 20 against a floor of 19 of 20 is 5 points, inside the margin: a file that calls it "above the floor" is refused; one that says what core says passes.
    const close = { items: 20, agreeAB: 19, agreementPct: 95 };
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), close, statedRate(rate.tupleHash, 20, 20, 19, 20))).toBeNull();
    expect(statedRate(rate.tupleHash, 20, 20, 19, 20).standing).toBe('not-distinguishable');
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), close, statedRate(rate.tupleHash, 20, 20, 19, 20, { standing: 'above-floor' }))).toEqual({ code: 'RATE_DIFFERS' });
    // The counts a file states beside its percentages must be the counts.
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), floor, { ...rate, scored: 40 })).toEqual({ code: 'RATE_DIFFERS' });
    expect(statedRateProblem(rateCounts(m20.kinds[0]!.silent as never), floor, { ...rate, floorItems: 40 })).toEqual({ code: 'RATE_DIFFERS' });
  });

  it('GUARD (no noise floor in this version): a rate at 20 checks is refused too, since no log can hold a replay.run report', () => {
    const ev20 = matched(20);
    const m = statedMeasures(ev20, now);
    const rate = statedRate(m.kinds[0]!.tupleHash, 20, 20, 16, 20);
    expect(check(export3(ev20, { measures: { ...m, rates: [rate] }, exportedAt: now }), 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED', detail: expect.stringContaining('no-noise-floor (20 scored checks)') });
    expect(check(export3(ev20, { measures: { ...m, rates: [{ ...rate, kind: 'invite' }] }, exportedAt: now }), 2)).toMatchObject({ status: 'fail', code: 'RATE_NOT_ALLOWED' });
    expect(formatReport(verify(export3(ev20)))).toContain('no rate: no-noise-floor (20 of 20 scored)');
  });

  it('a replay.run event with no payload is still refused, now as a bad payload (its report is checked in t4-p5i.test.ts)', () => {
    const recs: EventRecord[] = [...s.recs, { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'replay.run', at: at(9 * DAY), idempotency_key: 'replay:1', payload: {}, content_hash: null }];
    const x = { ...export3(events), events: chain(recs), exportedAt: at(10 * DAY) };
    expect(check(x, 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('BAD_PAYLOAD') });
    expect(check(x, 11)).toMatchObject({ status: 'fail', code: 'REPLAY_KIND_NOT_ALLOWED' });
  });
});

describe('formats: 1 and 2 as before, 3 read, a newer one refused by name', () => {
  it('formats 1 and 2 verify with the lines they had; check 3 now runs and has nothing to redraw; 8 to 10 are added', () => {
    for (const x of [exportFile(), exportFileV1(), exportFile(chained(recordsT3()))]) {
      const r = verify(x);
      expect(r.ok).toBe(true);
      expect(r.measures).toBeUndefined();
      expect(r.checks.map((c) => [c.id, c.status])).toEqual([
        [1, 'pass'], [2, 'pass'], [3, 'pass'],
        [4, 'not-in-this-version'], [5, 'not-in-this-version'], [6, 'not-in-this-version'], [7, 'not-in-this-version'],
        [8, 'pass'], [9, 'pass'], [10, 'pass'], [11, 'pass'],
      ]);
      expect(r.checks[2]!.detail).toBe('no epoch in this log: nothing to redraw');
      expect(formatReport(r)).not.toContain('counts');
    }
    // The line check 2 printed for a format-2 export is unchanged: it names the eight tables it always did.
    expect(check(exportFile(chained(recordsT3())), 2).detail).toBe('1 seats, 1 decisionTypes, 2 items, 2 rulings, 2 verdicts, 1 holds, 1 cards, 1 checks');
  });

  it('GUARD: a format newer than this verifier is refused by name', () => {
    const { s } = goodStory();
    const r = verify({ ...export3(s.events()), formatVersion: 6 });
    expect(r).toMatchObject({ ok: false, checks: [], problem: 'a newer export (format 6): this verifier reads formats 1, 2, 3, 4, 5. Update the verifier' });
    // Format 4 (a log with a keyed-hash marker) is format 3 under another number: the same file reads to the same report.
    const { exportedAt: _a, ...three } = verify(export3(s.events())) as unknown as Record<string, unknown>;
    const { exportedAt: _b, ...four } = verify({ ...export3(s.events()), formatVersion: 4 }) as unknown as Record<string, unknown>;
    expect(four).toEqual(three);
    expect((four as { ok: boolean }).ok).toBe(true);
  });

  it('GUARD: format 3 requires its three tables, and takes no field it does not know', () => {
    const { s } = goodStory();
    const x = export3(s.events());
    for (const table of ['outcomes', 'silentChecks', 'epochs'] as const) {
      const { [table]: _t, ...folds } = x.folds;
      expect(verify({ ...x, folds })).toMatchObject({ ok: false, checks: [] });
    }
    expect(verify({ ...x, seeds: {} })).toMatchObject({ ok: false, checks: [] });
    expect(verify({ ...x, measures: { now: x.exportedAt, kinds: [], extra: 1 } })).toMatchObject({ ok: false, checks: [] });
  });

  it('GUARD: a format-2 file cannot hold P5 events: it has no place for their rows, so check 2 fails', () => {
    const { s } = goodStory();
    const events = s.events();
    const { outcomes: _o, silentChecks: _s, epochs: _e, replays: _r, receipts: _w, restores: _x, killSwitches: _k, ...folds } = foldAll(events);
    const r = verify({ ...exportFile(), exportedAt: export3(events).exportedAt, events, folds });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', detail: expect.stringContaining('missing from the export') });
  });

  it('GUARD: a changed row in a P5 table fails check 2 at the row\'s seq', () => {
    const { s, silentInvite } = goodStory();
    const x = export3(s.events());
    const row = x.folds.silentChecks[ridOf(silentInvite)]!;
    x.folds.silentChecks[ridOf(silentInvite)] = { ...row, result: 'match' };
    expect(check(x, 2)).toMatchObject({ status: 'fail', seq: row.lastSeq, detail: expect.stringContaining('silentChecks.') });
  });
});

describe('failure lines name the check, the seq and a code, and nothing from a payload', () => {
  it('a failing report holds no id, hash or seed of the file beyond the person id', () => {
    const { s, silentDm } = goodStory();
    const recs = s.recs.filter((r) => !(r.payload['rulingId'] === ridOf(silentDm) && (r.type === 'check.drawn' || r.type === 'outcome.observed')));
    payloadAt(recs, indexOf(recs, 'verdict.issued', silentDm), { verdict: 'card', reason: 'shadow', showsRuling: true });
    const r = verify(export3(chain(recs)));
    const text = formatReport(r);
    expect(text).toMatch(/check 3 {2}draws recompute from revealed seeds\s+FAIL at seq \d+ {2}\(DRAW_MISSING at seq \d+: /);
    for (const secret of [ridOf(silentDm), itemOf(silentDm), SEED_1, cardOf(silentDm), SEAT]) {
      expect(text).not.toContain(secret);
      expect(JSON.stringify(r.checks)).not.toContain(secret);
    }
  });

  it('many failures are counted, and the first ten listed', () => {
    const s = new Story().open(SEED_1);
    const ns = Array.from({ length: 12 }, () => { const n = s.pick(true); s.rule(n, DM_REPLY); return n; });
    s.close();
    const recs = s.recs.filter((r) => r.type !== 'check.drawn').map((r) => (r.type === 'verdict.issued' ? { ...r, payload: { ...r.payload, verdict: 'card', reason: 'shadow', showsRuling: true } } : r));
    const c = check(export3(chain(recs)), 3);
    expect(c).toMatchObject({ status: 'fail', code: 'DRAW_MISSING', failureCount: ns.length });
    expect(c.failures).toHaveLength(10);
    // Each named ruling is one the seed draws.
    expect(ns.every((n) => isDrawn(drawU(SEED_1, ridOf(n)), 200))).toBe(true);
  });
});

describe('the command line (T4 P5)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bantuo-verify-p5-'));
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  const write = (name: string, x: unknown) => { const f = join(dir, name); writeFileSync(f, JSON.stringify(x)); return f; };
  const run = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8' });
  const { s } = goodStory();
  const bare = write('bare.json', export3(s.events(), { manifests: null }));

  it('--manifests and --now are read; without the manifest the run fails', () => {
    expect(run(bare).status).toBe(1);
    // The real command (no test setup): the story's manifest is made up, so it is not on the verifier's list and the
    // run is PARTIAL (12/4, V5): exit 3, or 0 with --allow-partial. The report says PARTIAL either way.
    const args = [bare, '--manifests', write('m.json', [MANIFEST]), '--now', at(9 * DAY)];
    expect(run(...args).status).toBe(3);
    const ok = run(...args, '--allow-partial');
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('result: PARTIAL');
    expect(ok.stdout).not.toContain('every implemented check passes');
    expect(ok.stdout).toContain(`counts as of ${at(9 * DAY)}`);
    expect(ok.stdout).toMatch(/check 10 {2}adapted recommendations recompute\s+pass/);
  });

  it('exits 2 on a flag without its value, an unknown flag, and a manifests file that cannot be read', () => {
    expect(run(bare, '--now').status).toBe(2);
    expect(run(bare, '--later').status).toBe(2);
    expect(run(bare, '--manifests', join(dir, 'nope.json')).status).toBe(2);
  });
});
