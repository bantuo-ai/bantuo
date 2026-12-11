import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { idem, witnessItemEntry, type ChainedEvent, type Hex256, type ReceiptsFile } from '@bantuo/core';
import { exitCode, formatReport, VERIFIER_VERSION, verifyText, type Report } from '../src/report.ts';
import { contentHashLines, contentHashReport, countItemEntries, countObservations, UNKEYED_MEANS, UNKEYED_MEANS_IN_FILE } from '../src/keyed.ts';
import { readLog, unkeyedUnderReceipt, WITNESS_PARTIAL_MEANING } from '../src/witness.ts';
import { exportFile, exportFileV1 } from './fixture.ts';
import { at, DAY, DM_REPLY, DM_SKIP, export3, goodStory, itemKeyOf, itemOf, PERSON, SEAT, SEED_1, Story } from './p5-fixture.ts';
import { forgedAtWrite, nonceOf, SEAT_B, sentOf, UNKEYED, wItemOf, Witnessed } from './f7-fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * The keyed content hash, the verifier's part (0.13.0): the COUNT of keyed and unkeyed
 * observations (informational), and the one finding, on check 7: an observation that a
 * request with a receipt wrote without the marker (`UNKEYED_UNDER_RECEIPT`, PARTIAL). Every
 * log and file is built with core's own functions; every id, hash and time is made up. Every
 * test marked GUARD was run with its guard taken out on purpose and seen to fail (the table
 * is in the PR).
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const verify = (events: ChainedEvent[], file?: ReceiptsFile | null, over: Record<string, unknown> = {}): Report =>
  verifyText(JSON.stringify({ ...export3(events), ...over }), file == null ? neverGotReceipt() : { receiptsText: JSON.stringify(file) });
const c7 = (r: Report) => r.checks.find((c) => c.id === 7)!;
const codes = (r: Report) => (c7(r).partials ?? []).map((p) => p.code);
const lines = (r: Report) => formatReport(r).split('\n').filter((l) => l.startsWith('Content hashes'));
const NAMED = 'UNKEYED_UNDER_RECEIPT';

/** A log across the boundary: one item from before witnessing (no marker, no receipt), then a witnessed week of marked items. */
function boundary() {
  const s = new Story().warm().open(SEED_1);
  s.rule(s.pick(false), DM_SKIP);
  const w = new Witnessed(s);
  w.hello();
  w.rule(w.pick(false), DM_SKIP);
  w.rule(w.pick(false), DM_SKIP);
  return w;
}

describe('the number on the first line (0.13.0 with this piece; 0.14.0 since the last part of piece 5 of the edge as witness)', () => {
  it('the version is on the first line of every report: one that verified, one that could not be read', () => {
    expect(VERIFIER_VERSION).toBe('0.19.0');
    expect(formatReport(verifyText(JSON.stringify(exportFile()))).split('\n')[0]).toBe(`bantuo-verify 0.19.0  person ${PERSON}`);
    expect(formatReport(verifyText('{')).split('\n')[0]).toBe('bantuo-verify 0.19.0');
  });
});

describe('the count: how many observations are keyed by the edge, and how many are not', () => {
  it('GUARD: a log with no marked observation and no receipt prints nothing new and its JSON has no new key (formats 1, 2 and 3)', () => {
    const { s } = goodStory();
    for (const file of [exportFileV1(), exportFile(), export3(s.events())]) {
      const r = verifyText(JSON.stringify(file), neverGotReceipt());
      expect(r.ok).toBe(true);
      expect(Object.hasOwn(r, 'contentHashes')).toBe(false);
      expect(formatReport(r)).not.toContain('Content hashes');
      expect(JSON.stringify(r)).not.toContain('eyed');
    }
    expect(Object.keys(verifyText(JSON.stringify(export3(s.events()))))).toEqual(['verifier', 'personId', 'ok', 'partial', 'checks', 'manifests', 'measures']);
    expect(contentHashReport(s.events())).toBeNull();
  });

  it('GUARD: across the boundary: the marked and the unmarked are counted, with the day of the last unmarked one and the plain sentence; under the stable key `contentHashes`, the report\'s last', () => {
    const w = boundary();
    const r = verify(w.events(), w.file());
    expect(r.contentHashes).toEqual({ observations: { keyed: 2, unkeyed: 1, lastUnkeyed: '2026-12-07' }, receiptsFile: { keyed: 2, unkeyed: 0 } });
    expect(Object.keys(r).at(-1)).toBe('contentHashes');
    expect(lines(r)).toEqual([
      'Content hashes: 2 observations are keyed by your edge. 1 is not (the last on 2026-12-07): for that one, someone who can guess an item\'s text can confirm from this log that it arrived and how it was ruled.',
      'Content hashes in your receipts file (what your edge sent; the log may hold an older observation of the same item): 2 items your edge sent are keyed. None is left unkeyed.',
    ]);
    // The count stands just before the report's last line.
    const text = formatReport(r).trimEnd().split('\n');
    expect(text.at(-1)).toBe('result: every implemented check passes');
    expect(text.at(-2)).toMatch(/^Content hashes in your receipts file \(what your edge sent; /);
    // Without the file: the log's line alone, and no `receiptsFile` key.
    const alone = verify(w.events());
    expect(alone.contentHashes).toEqual({ observations: { keyed: 2, unkeyed: 1, lastUnkeyed: '2026-12-07' } });
    expect(lines(alone).length).toBe(1);
  });

  it('GUARD: informational: an unkeyed observation from before witnessing changes no status and no exit code (the log passes whole, exit 0)', () => {
    const w = boundary();
    const r = verify(w.events(), w.file());
    expect(r.contentHashes!.observations.unkeyed).toBe(1);
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false) }).toEqual({ ok: true, partial: false, exit: 0 });
    expect(r.checks.filter((c) => c.status === 'fail' || c.status === 'partial')).toEqual([]);
  });

  it('GUARD: a marker alone prints it (no receipt in the log), in a format-4 file and in a format-3 one alike; nothing else of the report moves', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(false), DM_SKIP);
    const plain = verify(s.events());
    s.rule(s.pick(false), DM_SKIP, { item: { contentKeyed: true } });
    const four = verify(s.events(), null, { formatVersion: 4 });
    const three = verify(s.events());
    expect(plain.contentHashes).toBeUndefined();
    expect(four.contentHashes).toEqual({ observations: { keyed: 1, unkeyed: 1, lastUnkeyed: '2026-12-07' } });
    expect(three).toEqual(four);
    expect({ ok: four.ok, c7: c7(four) }).toEqual({ ok: true, c7: { id: 7, name: 'receipts and events match', status: 'not-in-this-version' } });
  });

  it('GUARD: a receipt alone prints it (no marker anywhere): "No observation is keyed"', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(false), DM_SKIP);
    const w = new Witnessed(s);
    w.hello();
    const r = verify(w.events(), w.file());
    expect(r.ok).toBe(true);
    expect(lines(r)).toEqual([
      `Content hashes: No observation is keyed by your edge. 1 is not (the last on 2026-12-07): for that one, ${UNKEYED_MEANS}.`,
      'Content hashes in your receipts file (what your edge sent; the log may hold an older observation of the same item): Your receipts file records no item.',
    ]);
  });

  it('GUARD: the day is the LAST unkeyed observation\'s (the event\'s own time), whatever stands after it', () => {
    const s = new Story().warm().open(SEED_1);
    s.rule(s.pick(false), DM_SKIP);
    s.tick(2 * DAY);
    s.rule(s.pick(false), DM_SKIP);
    s.tick(DAY);
    s.rule(s.pick(false), DM_SKIP, { item: { contentKeyed: true } });
    expect(verify(s.events()).contentHashes).toEqual({ observations: { keyed: 1, unkeyed: 2, lastUnkeyed: '2026-12-09' } });
    expect(countObservations(s.events())).toEqual({ keyed: 1, unkeyed: 2, lastUnkeyed: '2026-12-09' });
  });

  it('GUARD: only `item.observed` is counted, and only exactly `true` is a marker', () => {
    const ev = (type: string, payload: Record<string, unknown>) => ({ type, at: '2026-12-08T10:00:00Z', payload });
    expect(countObservations([
      ev('item.observed', { contentKeyed: true }), ev('item.observed', {}), ev('item.observed', { contentKeyed: 'true' }), ev('item.observed', { contentKeyed: 1 }),
      ev('item.duplicate', { contentKeyed: true }), ev('ruling.recorded', {}),
    ])).toEqual({ keyed: 1, unkeyed: 3, lastUnkeyed: '2026-12-08' });
  });

  it('GUARD: the receipts file: one item is counted once however many requests carried it, and the day is that of the last request that carried an unkeyed one (the edge\'s clock)', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    const a = w.pick(false);
    const first = w.item(a, 'dm', { payload: UNKEYED });
    w.item(w.pick(false), 'dm');
    w.s.tick(2 * DAY);
    // The same unkeyed item in a request sent again two days on: one item, and the later day.
    w.ghost('/v1/items', structuredClone(first.entries));
    const file = w.file();
    expect(countItemEntries(file)).toEqual({ keyed: 1, unkeyed: 1, lastUnkeyed: '2026-12-09' });
    const r = verify(w.events(), file);
    expect(r.contentHashes!.receiptsFile).toEqual({ keyed: 1, unkeyed: 1, lastUnkeyed: '2026-12-09' });
    expect(lines(r)[1]).toBe(`Content hashes in your receipts file (what your edge sent; the log may hold an older observation of the same item): 1 item your edge sent is keyed. 1 is not (the last sent on 2026-12-09): for that one, ${UNKEYED_MEANS_IN_FILE}.`);
  });

  it('GUARD: a receipts file that does not follow its own chain is counted for nothing (as check 7 uses nothing of it)', () => {
    const w = boundary();
    const file = structuredClone(w.file());
    (file.rows[1] as { sentAt: string }).sentAt = at(999);
    const r = verify(w.events(), file);
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_FILE_DAMAGED' });
    expect(r.contentHashes).toEqual({ observations: { keyed: 2, unkeyed: 1, lastUnkeyed: '2026-12-07' } });
    expect(lines(r).length).toBe(1);
  });

  it('the sentences: one, many, none, and all unkeyed', () => {
    const line = (keyed: number, unkeyed: number) => contentHashLines({ observations: { keyed, unkeyed, ...(unkeyed > 0 ? { lastUnkeyed: '2026-12-09' } : {}) } })[0];
    expect(line(412, 96)).toBe('Content hashes: 412 observations are keyed by your edge. 96 are not (the last on 2026-12-09): for those, someone who can guess an item\'s text can confirm from this log that it arrived and how it was ruled.');
    expect(line(1, 1)).toBe(`Content hashes: 1 observation is keyed by your edge. 1 is not (the last on 2026-12-09): for that one, ${UNKEYED_MEANS}.`);
    expect(line(3, 0)).toBe('Content hashes: 3 observations are keyed by your edge. None is left unkeyed.');
    expect(line(0, 2)).toBe(`Content hashes: No observation is keyed by your edge. 2 are not (the last on 2026-12-09): for those, ${UNKEYED_MEANS}.`);
    expect(line(0, 0)).toBe('Content hashes: There is no observation.');
  });
});

describe('check 7: an observation that a request with a receipt wrote without the marker is named (UNKEYED_UNDER_RECEIPT, PARTIAL)', () => {
  /** A witnessed week in which the edge sent one item without the marker and the ledger wrote it (the gate was off, or gone around). */
  function unmarkedUnderReceipt() {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    w.item(w.pick(false), 'dm');
    const n = w.pick(false);
    w.item(n, 'dm', { payload: UNKEYED });
    w.hello();
    const seq = w.events().find((e) => e.type === 'item.observed' && e.payload['itemId'] === wItemOf(n))!.seq;
    return { w, n, seq };
  }

  it('GUARD: with the file, every step of 7a to 7f holding: PARTIAL with its own code, at the observation\'s seq, exit 3 (0 with --allow-partial), and the line says what it means', () => {
    const { w, seq } = unmarkedUnderReceipt();
    const r = verify(w.events(), w.file());
    expect(c7(r)).toMatchObject({ status: 'partial', code: NAMED, seq, partials: [{ code: NAMED, seq, count: 1 }], witness: { counts: { entriesMatched: 2 } } });
    expect(c7(r).witness!.failures).toBeUndefined();
    expect({ ok: r.ok, partial: r.partial, exit: exitCode(r, false), allowed: exitCode(r, true) }).toEqual({ ok: false, partial: true, exit: 3, allowed: 0 });
    expect(formatReport(r)).toContain(`    - UNKEYED_UNDER_RECEIPT at seq ${seq} (1 observation): ${WITNESS_PARTIAL_MEANING.UNKEYED_UNDER_RECEIPT}\n`);
    expect(formatReport(r).trimEnd().split('\n').at(-1)).toBe('result: PARTIAL: no check failed, but check 7 cannot stand behind everything it looked at (see its line). This is not a pass');
    expect(r.contentHashes!.observations).toEqual({ keyed: 1, unkeyed: 1, lastUnkeyed: '2026-12-07' });
  });

  it('GUARD: without a file, from the log alone: named beside RECEIPTS_NOT_CHECKED, on the one line', () => {
    const { w, seq } = unmarkedUnderReceipt();
    const r = verify(w.events());
    expect(c7(r)).toMatchObject({ status: 'partial', code: 'RECEIPTS_NOT_CHECKED' });
    expect(c7(r).partials).toEqual([{ code: 'RECEIPTS_NOT_CHECKED', seq: w.events().find((e) => e.type === 'receipt.issued')!.seq, count: 4 }, { code: NAMED, seq, count: 1 }]);
    expect(c7(r).detail).toMatch(new RegExp(`^RECEIPTS_NOT_CHECKED: .*receipts\\.json\\. ALSO UNKEYED_UNDER_RECEIPT at seq ${seq} \\(1 observation\\): a request that was given a receipt wrote an observation that does not say`));
    expect(c7(r).detail).not.toContain('\n');
  });

  it('GUARD: with a file that does not follow its own chain, the log alone still names it', () => {
    const { w, seq } = unmarkedUnderReceipt();
    const file = structuredClone(w.file());
    (file.rows[1] as { sentAt: string }).sentAt = at(999);
    const r = verify(w.events(), file);
    expect(codes(r)).toEqual(['RECEIPTS_FILE_DAMAGED', NAMED]);
    expect(c7(r).detail).toContain(`. ALSO UNKEYED_UNDER_RECEIPT at seq ${seq} (1 observation): `);
  });

  it('GUARD: beside a FAILURE it is still said (the check fails; the line is "ALSO NOT VOUCHED FOR")', () => {
    const { w, n } = unmarkedUnderReceipt();
    const f = forgedAtWrite(PERSON, w.events(), w.file(), (recs) => { recs.find((x) => x.type === 'item.observed' && x.payload['itemId'] !== wItemOf(n))!.payload['spanCount'] = 2; });
    const r = verifyText(JSON.stringify({ ...export3(w.events()), events: f.events }), { receiptsText: JSON.stringify(f.file) });
    expect(c7(r)).toMatchObject({ status: 'fail', code: 'SENT_DIFFERS' });
    expect(codes(r)).toEqual([NAMED]);
    expect(c7(r).detail).toContain('ALSO NOT VOUCHED FOR: UNKEYED_UNDER_RECEIPT at seq ');
  });

  it('GUARD: NOT named: the unkeyed observations from BEFORE witnessing (before the log\'s first receipt, no nonce), though a receipt of their seat stands after them. With the file the log passes', () => {
    const w = boundary();
    expect(unkeyedUnderReceipt(readLog(w.events()))).toEqual([]);
    expect(codes(verify(w.events()))).toEqual(['RECEIPTS_NOT_CHECKED']);
    const r = verify(w.events(), w.file());
    expect(c7(r)).toMatchObject({ status: 'pass', witness: { counts: { seatEventsBeforeWitness: 2 } } });
    expect(c7(r).partials).toBeUndefined();
  });

  it('GUARD: NOT named: a marked observation, anywhere (an honest witnessed log has no such reason)', () => {
    const w = boundary();
    const log = readLog(w.events());
    expect(log.seatEvents.filter((e) => e.type === 'item.observed' && e.payload['contentKeyed'] === true).length).toBe(2);
    expect(unkeyedUnderReceipt(log, new Set(log.seatEvents.map((e) => e.idx))).map((e) => e.payload['contentKeyed'])).toEqual([undefined]);
  });

  it('GUARD: a NEW item written unmarked by the log\'s very first witnessed request stands BEFORE the first receipt: its nonce says a witnessed request wrote it, so it is named without a file too', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    const n = w.pick(false);
    w.item(n, 'dm', { payload: UNKEYED });
    const events = w.events();
    const obs = events.find((e) => e.type === 'item.observed')!;
    expect(obs.seq).toBeLessThan(events.find((e) => e.type === 'receipt.issued')!.seq);
    expect(obs.payload['nonce']).toBe(nonceOf(n));
    expect(codes(verify(events))).toEqual(['RECEIPTS_NOT_CHECKED', NAMED]);
    expect(codes(verify(events, w.file()))).toEqual([NAMED]);
  });

  it('GUARD: named only when a receipt of ITS OWN seat stands after it: an unmarked seat event after the seat\'s newest receipt, with another seat\'s receipt after it, is not under a receipt as far as the log shows', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    const n = w.pick(false);
    const payload = w.itemPayload(n, 'dm', null, UNKEYED);
    w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: w.s.tick(), idempotency_key: itemKeyOf(n), payload, content_hash: h('cipher') });
    w.createSeat(SEAT_B);
    const other = new Witnessed(w.s, { seat: SEAT_B, base: 500 });
    other.hello();
    const log = readLog(w.events());
    expect(log.seatEvents.filter((e) => e.type === 'item.observed').map((e) => [e.seatId, e.payload['contentKeyed']])).toEqual([[SEAT, undefined]]);
    expect(unkeyedUnderReceipt(log)).toEqual([]);
    // The same event once its own seat is given a receipt after it: named.
    w.hello();
    expect(unkeyedUnderReceipt(readLog(w.events())).map((e) => e.payload['itemId'])).toEqual([wItemOf(n)]);
  });

  it('GUARD: a CHANGED item (no nonce) written unmarked AFTER the log\'s first receipt is named from the log alone, with no receipts file: every seat request from the first receipt on is a witnessed one', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    const k = w.pick(false);
    w.item(k, 'dm');
    let seq = 0;
    w.request('/v1/items', (after) => {
      const receivedAt = w.s.tick();
      const first = w.events().find((e) => e.type === 'item.observed')!.payload;
      const payload = { itemId: wItemOf(k), channel: 'linkedin', kind: 'dm', contentHash: h('the changed content'), receivedAt, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1,
        seatId: SEAT, manifestHash: first['manifestHash'], manifestListed: true, ...(after !== null ? { after } : {}) };
      w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: receivedAt, idempotency_key: idem.itemChanged(wItemOf(k) as never, 2), payload, content_hash: h('changed cipher') });
      seq = w.s.recs.length;
      return { entries: [witnessItemEntry(sentOf(payload), nonceOf(k), after)], acks: [{ ack: 'recorded', status: 'changed', itemId: wItemOf(k), observation: 2 }] };
    });
    const events = w.events();
    const obs = events[seq - 1]!;
    expect([obs.type, Object.hasOwn(obs.payload, 'nonce'), Object.hasOwn(obs.payload, 'contentKeyed')]).toEqual(['item.observed', false, false]);
    expect(obs.seq).toBeGreaterThan(events.find((e) => e.type === 'receipt.issued')!.seq);
    expect(unkeyedUnderReceipt(readLog(events)).map((e) => e.seq)).toEqual([seq]);
    const r = verify(events);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(c7(r).partials).toEqual([{ code: 'RECEIPTS_NOT_CHECKED', seq: events.find((e) => e.type === 'receipt.issued')!.seq, count: 3 }, { code: NAMED, seq, count: 1 }]);
  });

  it('GUARD (what the file adds): a CHANGED item written unmarked by the log\'s very first witnessed request has no nonce and stands before the first receipt. The log alone cannot tell it from an observation of before witnessing; the file can: its entry\'s digest matched it', () => {
    const s = new Story().warm().open(SEED_1);
    const k = s.pick(false);
    s.rule(k, DM_SKIP);
    const w = new Witnessed(s);
    const nonce = h('the nonce the edge fixed for the changed item');
    let seq = 0;
    w.request('/v1/items', (after) => {
      const receivedAt = w.s.tick();
      const payload = { itemId: itemOf(k), channel: 'linkedin', kind: 'dm', contentHash: h('the changed content'), receivedAt, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1,
        seatId: SEAT, manifestHash: s.events().find((e) => e.type === 'item.observed')!.payload['manifestHash'], manifestListed: true };
      w.s.push({ person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'item.observed', at: receivedAt, idempotency_key: idem.itemChanged(itemOf(k) as never, 2), payload, content_hash: h('changed cipher') });
      seq = w.s.recs.length;
      return { entries: [witnessItemEntry(sentOf(payload), nonce, after)], acks: [{ ack: 'recorded', status: 'changed', itemId: itemOf(k), observation: 2 }] };
    });
    const events = w.events();
    expect(events[seq - 1]).toMatchObject({ seq, type: 'item.observed' });
    expect(Object.hasOwn(events[seq - 1]!.payload, 'nonce')).toBe(false);
    // The log alone: not named (said in the README as the one case it cannot tell).
    expect(unkeyedUnderReceipt(readLog(events))).toEqual([]);
    expect(codes(verify(events))).toEqual(['RECEIPTS_NOT_CHECKED']);
    // With the file: 7e matched the entry to the event, so a request of the record wrote it.
    const r = verify(events, w.file());
    expect(c7(r).witness).toMatchObject({ counts: { entriesMatched: 1 } });
    expect(c7(r).witness!.failures).toBeUndefined();
    expect(c7(r).partials).toEqual([{ code: NAMED, seq, count: 1 }]);
  });

  it('counted once each, in order: three unmarked observations under receipts are one reason, at the first one\'s seq', () => {
    const w = new Witnessed(new Story().warm().open(SEED_1));
    w.hello();
    const ns = [w.pick(false), w.pick(false), w.pick(false)];
    for (const n of ns) w.item(n, 'dm', { payload: UNKEYED });
    const first = w.events().find((e) => e.type === 'item.observed')!.seq;
    const r = verify(w.events(), w.file());
    expect(c7(r).partials).toEqual([{ code: NAMED, seq: first, count: 3 }]);
    expect(formatReport(r)).toContain(`UNKEYED_UNDER_RECEIPT at seq ${first} (3 observations): `);
    expect(r.contentHashes).toEqual({ observations: { keyed: 0, unkeyed: 3, lastUnkeyed: '2026-12-07' }, receiptsFile: { keyed: 0, unkeyed: 3, lastUnkeyed: '2026-12-07' } });
  });

  it('a silent draw on an unkeyed observation under a receipt changes nothing else: the rate, the draw and the other checks read as for a marked one', () => {
    const run = (payload?: Record<string, unknown>) => {
      const w = new Witnessed(new Story().warm().open(SEED_1));
      w.hello();
      const n = w.pick(true);
      w.item(n, 'dm', payload ? { payload } : {});
      w.ruling(n, DM_REPLY);
      return verify(w.events(), w.file());
    };
    const marked = run();
    const unmarked = run(UNKEYED);
    expect(marked.ok).toBe(true);
    expect(unmarked.checks.filter((c) => c.id !== 7).map((c) => [c.id, c.status, c.code])).toEqual(marked.checks.filter((c) => c.id !== 7).map((c) => [c.id, c.status, c.code]));
    expect(codes(unmarked)).toEqual([NAMED]);
  });
});
