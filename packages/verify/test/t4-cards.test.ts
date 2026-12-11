import { describe, expect, it } from 'vitest';
import { idem, type EventRecord } from '@bantuo/core';
import { VERIFIER_VERSION, verifyText } from '../src/report.ts';
import { CARD, chained, exportFile, exportFileV1, PERSON, records, recordsT3, recordsWithHold } from './fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * T4 P4: a SHOWN card. Its verdict says the card shows the ruling (`showsRuling: true`, a
 * field every verdict has always had), so the card is marked done with no blind answer. No
 * payload and no fold row changed shape: an export made before T4 verifies as it did.
 */

const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt());

/** The T1 story with the second ruling's verdict shown, its card opened (not held) and marked with a manifest mark. */
function shownRecords(opts: { shows?: boolean; extra?: (ids: { cardId: string; itemId: string; rulingId: string }) => EventRecord[] } = {}): EventRecord[] {
  const base = records();
  const v = base.filter((r) => r.type === 'verdict.issued')[1]!;
  const rulingId = v.payload['rulingId'] as string;
  const itemId = base.find((r) => r.type === 'ruling.recorded' && r.payload['rulingId'] === rulingId)!.payload['itemId'] as string;
  const ids = { cardId: CARD, itemId };
  const plain = { person_id: PERSON, content_hash: null };
  const recs: EventRecord[] = [
    ...base.map((r) => (r === v ? { ...r, payload: { ...r.payload, showsRuling: opts.shows ?? true } } : r)),
    { ...plain, type: 'card.opened', actor_kind: 'plane', actor_id: 'plane:cards', at: '', idempotency_key: idem.cardOpened(itemId as never, 1),
      payload: { ...ids, n: 1, kind: 'invite', rulingId, held: false, holdId: null, dueAt: '2026-12-20T00:00:00.000Z' } },
    ...(opts.extra?.({ ...ids, rulingId }) ?? []),
    { ...plain, type: 'card.acted', actor_kind: 'person', actor_id: PERSON, at: '', idempotency_key: idem.cardActed(CARD),
      payload: { ...ids, rulingId, action: 'ignored', answerAction: 'ignore', proposed: true } },
  ];
  return recs.map((r, i) => ({ ...r, at: new Date(Date.UTC(2026, 11, 1, 9, 0, i)).toISOString() }));
}

describe('exports with shown cards (T4 P4)', () => {
  it('since 0.3.0 the verifier reads a card marked done with no blind answer when its verdict shows the ruling', () => {
    // By number, not by text: as text '0.10.0' sorts before '0.3.0'.
    const [major, minor] = VERIFIER_VERSION.split('.').map(Number) as [number, number];
    expect(major > 0 || minor >= 3).toBe(true);
    const x = exportFile(chained(shownRecords()));
    const r = verify(x);
    expect(r.ok).toBe(true);
    expect(Object.values(x.folds.cards)[0]).toMatchObject({ state: 'done', action: 'ignored' });
    expect(x.folds.checks).toEqual({});
  });

  it('GUARD: the same events with the verdict NOT showing the ruling fail check 2 at the mark (done before its blind answer)', () => {
    const good = exportFile(chained(shownRecords()));
    const x = { ...good, events: chained(shownRecords({ shows: false })) };
    const r = verify(x);
    expect(r.ok).toBe(false);
    const acted = x.events.find((e) => e.type === 'card.acted')!;
    expect(r.checks.find((c) => c.id === 1)!.status).toBe('pass');
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', seq: acted.seq });
  });

  it('GUARD: a blind answer recorded on a shown ruling fails check 2 at the answer', () => {
    const extra = (ids: { cardId: string; itemId: string; rulingId: string }): EventRecord[] => [{
      person_id: PERSON, content_hash: null, type: 'check.answered', actor_kind: 'person', actor_id: PERSON, at: '', idempotency_key: idem.checkAnswered(ids.rulingId as never),
      payload: { ...ids, answer: 'ignore', answerAction: 'ignore', outcome: 'match' },
    }];
    const x = { ...exportFile(chained(shownRecords())), events: chained(shownRecords({ extra })) };
    const r = verify(x);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 2)).toMatchObject({ status: 'fail', seq: x.events.find((e) => e.type === 'check.answered')!.seq });
  });

  it('showsRuling is under the chain: flipping it in a made export fails check 1', () => {
    const x = exportFile(chained(shownRecords()));
    const i = x.events.findIndex((e) => e.type === 'verdict.issued' && e.payload['showsRuling'] === true);
    x.events[i] = { ...x.events[i]!, payload: { ...x.events[i]!.payload, showsRuling: false } };
    expect(verify(x).checks.find((c) => c.id === 1)).toMatchObject({ status: 'fail', seq: x.events[i]!.seq });
  });
});

describe('exports made before T4 P4 still verify, unchanged', () => {
  it.each([
    ['format 2 (T3: a blind answer, then done)', () => exportFile(chained(recordsT3()))],
    ['format 2 (T1 story)', () => exportFile(chained(records()))],
    ['format 1 (T2)', () => exportFileV1(chained(recordsWithHold()))],
  ])('%s', (_, make) => {
    const x = make();
    for (const e of x.events) if (e.type === 'verdict.issued') expect(e.payload['showsRuling']).toBe(false);
    expect(verify(x).ok).toBe(true);
  });
});

describe('review of T4 P4, L6: which verifier reads which export', () => {
  it('GUARD: an export of a format newer than this verifier reads is refused as "a newer export", by its format number, before anything else', () => {
    const x = { ...exportFile(chained(shownRecords())), formatVersion: 6 };
    const r = verify(x);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain('a newer export (format 6): this verifier reads formats 1, 2, 3, 4, 5. Update the verifier');
    // An older or a nonsense format is not called newer.
    for (const formatVersion of [0, -1, 2.5, '4', null]) expect(JSON.stringify(verify({ ...x, formatVersion }))).not.toContain('a newer export');
    // Another file that happens to carry a formatVersion is not called an export at all.
    expect(JSON.stringify(verify({ format: 'something-else', formatVersion: 9 }))).not.toContain('a newer export');
  });

  it('the format is still 2: an export whose shown cards are only OPEN has no event an earlier verifier reads differently', () => {
    // What 0.2.0 reads differently is a shown card's `card.acted` (no blind answer before it)
    // and its `card.expired` (`checkDropped: false`). With neither, the events and the fold
    // rows are ones 0.2.0 already reads: `showsRuling` was always a field of the verdict.
    const open = shownRecords().filter((r) => r.type !== 'card.acted');
    const x = exportFile(chained(open));
    expect(x.formatVersion).toBe(2);
    expect(verify(x).ok).toBe(true);
    expect(Object.values(x.folds.cards)[0]).toMatchObject({ state: 'open' });
  });
});
