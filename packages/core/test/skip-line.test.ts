import { describe, expect, it } from 'vitest';
import { EVENTS, vocabularyVersionOf } from '../src/events.ts';
import { foldAll, FoldError, SEAT_EVENT_SCOPE } from '../src/folds/index.ts';
import { idem } from '../src/idempotency.ts';
import { lintPayloadSchema } from '../src/payload-lint.ts';
import { EventRejected, validateEvent, type EventRecord } from '../src/record.ts';
import { ReceiptsEntry, WITNESS_ROUTES, witnessSkipsDigest } from '../src/receipts.ts';
import {
  SKIP_CODES, SKIP_COUNT_MAX, SKIP_SECTIONS, SKIPS_AT_MAX_AGE_MS, skipCodeOf, skipSectionOf, SkipsPost, SkipsPostUnwitnessed, SkipsReport, skipsReportOf, skipsTimeRefusal,
} from '../src/skips.ts';
import { PERSON, SEAT } from './fixtures.ts';
import { at, chain, head } from './p5-fixtures.ts';

// The queue skip line (cutover piece B1, 12/10): `skips.reported`, its wire report, its one form, its fold rule and its
// journal digest. Every id here is made up. Each GUARD fails when the rule it names is taken out.

const RUN = '5a5b5c5d-1e2f-4a3b-8c4d-5e6f7a8b9c01';
const RUN_2 = '5a5b5c5d-1e2f-4a3b-8c4d-5e6f7a8b9c02';
const report = (over: Record<string, unknown> = {}) => ({
  runId: RUN, at: at(30), read: ['invitations', 'notifications', 'messaging'], notRead: [], skips: [{ section: 'notifications', code: 'item_no_link', count: 1 }, { section: 'messaging', code: 'item_shape', count: 2 }], ...over,
});
const event = (over: Record<string, unknown> = {}, more: Partial<EventRecord> = {}, t = at(31)): EventRecord => {
  const pl = { ...report(), seatId: SEAT, ...over };
  return { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT, type: 'skips.reported', at: t, idempotency_key: idem.skips(String(pl.runId)), payload: pl, content_hash: null, ...more };
};
const fold = (recs: EventRecord[]) => foldAll(chain(recs));
const none = { planned: [], read: [], itemSkipped: [], undetermined: [], duplicateRef: [], sectionsDropped: [] };

describe('skips.reported: the one name vocabulary version 5 adds', () => {
  it('is a seat event under the hello\'s scope, with no content, and its payload lints clean (no free string)', () => {
    expect(EVENTS['skips.reported']).toMatchObject({ group: 'sweeps', actors: ['seat'], content: 'none' });
    expect(SEAT_EVENT_SCOPE['skips.reported']).toBe('items:write');
    expect(lintPayloadSchema(EVENTS['skips.reported'].payload!)).toEqual([]);
  });

  it('GUARD: a log that holds one is version 5, whatever else it holds; a log without one keeps its version', () => {
    expect(vocabularyVersionOf(['item.observed', 'skips.reported'])).toBe(5);
    expect(vocabularyVersionOf(['skips.reported', 'receipt.issued', 'adapt.started', 'epoch.abandoned'])).toBe(5);
    expect(vocabularyVersionOf(['receipt.issued', 'skips.reported'])).toBe(5);
    // The order of the types does not lower it, and a later older name does not lower an earlier newer one.
    expect(vocabularyVersionOf(['receipt.issued', 'adapt.started'])).toBe(4);
    expect(vocabularyVersionOf(['adapt.started', 'receipt.issued', 'epoch.abandoned'])).toBe(4);
    expect(vocabularyVersionOf(['epoch.abandoned', 'adapt.started'])).toBe(3);
    expect(vocabularyVersionOf(['item.observed'])).toBe(1);
  });

  it('GUARD: the event refuses a content part', () => {
    expect(() => validateEvent({ ...event(), content_hash: 'ab'.repeat(32) as never })).toThrow(EventRejected);
  });

  it('GUARD: the event refuses any key, section, code or count outside its closed lists', () => {
    expect(() => validateEvent(event())).not.toThrow();
    expect(() => validateEvent(event({ note: 'hello' }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ read: ['messaging', 'thread-search:abc'] }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ skips: [{ section: 'messaging', code: 'item_shape', count: 1, ref: 'x' }] }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ skips: [{ section: 'messaging', code: 'Somebody Real', count: 1 }] }))).toThrow(EventRejected);
    // A lowercase word that looks like a code but is not one of them (a segment the payload lint would take): refused.
    expect(() => validateEvent(event({ skips: [{ section: 'messaging', code: 'jane_doe', count: 1 }] }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ read: ['jane_doe'], skips: [] }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ skips: [{ section: 'messaging', code: 'item_shape', count: 0 }] }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ skips: [{ section: 'messaging', code: 'item_shape', count: SKIP_COUNT_MAX + 1 }] }))).toThrow(EventRejected);
    expect(() => validateEvent(event({ at: '2026-12-07T09:30:00.5Z' }))).toThrow(EventRejected);
  });

  it('GUARD: one form only: read in section order without repeats, skips in (section, code) order without repeats, every skip\'s section read', () => {
    const bad = [
      { read: ['messaging', 'invitations'], skips: [] },
      { read: ['messaging', 'messaging'], skips: [] },
      { skips: [{ section: 'messaging', code: 'item_shape', count: 2 }, { section: 'notifications', code: 'item_no_link', count: 1 }] },
      { skips: [{ section: 'messaging', code: 'item_shape', count: 1 }, { section: 'messaging', code: 'item_shape', count: 1 }] },
      { skips: [{ section: 'messaging', code: 'item_no_link', count: 1 }, { section: 'messaging', code: 'item_shape', count: 1 }] },
      { read: ['invitations'], skips: [{ section: 'messaging', code: 'item_shape', count: 1 }] },
      // 12/10: notRead in order, without repeats, and never a section that was read.
      { notRead: ['messaging', 'invitations'], read: [], skips: [] },
      { notRead: ['messaging', 'messaging'], read: [], skips: [] },
      { notRead: ['messaging'], read: ['messaging'], skips: [] },
    ];
    for (const b of bad) {
      expect(() => validateEvent(event(b)), JSON.stringify(b)).toThrow(EventRejected);
      expect(SkipsReport.safeParse(report(b)).success, JSON.stringify(b)).toBe(false);
    }
    // Zero skips is a report: "none skipped" is said.
    expect(() => validateEvent(event({ skips: [] }))).not.toThrow();
    expect(() => validateEvent(event({ read: [], skips: [] }))).not.toThrow();
    expect(() => validateEvent(event({ read: ['invitations'], notRead: ['notifications', 'messaging'], skips: [] }))).not.toThrow();
    // Each new code is taken (12/10).
    expect(() => validateEvent(event({ read: ['messaging'], skips: [
      { section: 'messaging', code: 'section_unread', count: 1 }, { section: 'messaging', code: 'speaker_unknown', count: 2 }, { section: 'messaging', code: 'duplicate_ref', count: 1 },
    ] }))).not.toThrow();
    // The field is required: a report that leaves it out is not the one form.
    const { notRead: _n, ...noNotRead } = event().payload as Record<string, unknown>;
    expect(() => validateEvent({ ...event(), payload: noNotRead })).toThrow(EventRejected);
  });
});

describe('L2 (polish): a section is unread once', () => {
  it('GUARD: `section_unread` with any count but 1 is refused by the event, the wire report and the verifier\'s fold', () => {
    const one = { read: ['notifications'], skips: [{ section: 'notifications', code: 'section_unread', count: 1 }] };
    expect(() => validateEvent(event(one))).not.toThrow();
    expect(SkipsReport.safeParse(report(one)).success).toBe(true);
    for (const count of [2, 999, SKIP_COUNT_MAX]) {
      const bad = { read: ['notifications'], skips: [{ section: 'notifications', code: 'section_unread', count }] };
      expect(() => validateEvent(event(bad)), String(count)).toThrow(EventRejected);
      expect(SkipsReport.safeParse(report(bad)).success, String(count)).toBe(false);
      expect(() => fold([...head(), event(bad)]), String(count)).toThrow();
    }
    // Other codes keep their counts.
    expect(() => validateEvent(event({ read: ['messaging'], skips: [{ section: 'messaging', code: 'speaker_unknown', count: 999 }] }))).not.toThrow();
  });
});

describe('the wire report', () => {
  it('GUARD: strict; the seat names no seat (the ledger writes it), and witness is an unknown key on a ledger without receipts', () => {
    expect(SkipsPost.safeParse({ skips: report() }).success).toBe(true);
    expect(SkipsPost.safeParse({ skips: { ...report(), seatId: SEAT } }).success).toBe(false);
    expect(SkipsPost.safeParse({ skips: report(), extra: 1 }).success).toBe(false);
    const witness = { post: RUN_2, after: null, edgeAt: at(30) };
    expect(SkipsPost.safeParse({ skips: report(), witness }).success).toBe(true);
    expect(SkipsPostUnwitnessed.safeParse({ skips: report(), witness }).success).toBe(false);
  });

  it('skipsTimeRefusal: five minutes ahead at most, thirty days behind at most', () => {
    const now = '2026-12-10T10:00:00Z';
    expect(skipsTimeRefusal('2026-12-10T10:05:00Z', now)).toBeNull();
    expect(skipsTimeRefusal('2026-12-10T10:05:01Z', now)).toBe('SKIPS_IN_FUTURE');
    expect(skipsTimeRefusal(new Date(Date.parse(now) - SKIPS_AT_MAX_AGE_MS).toISOString(), now)).toBeNull();
    expect(skipsTimeRefusal(new Date(Date.parse(now) - SKIPS_AT_MAX_AGE_MS - 1000).toISOString(), now)).toBe('SKIPS_TOO_OLD');
    expect(skipsTimeRefusal('not a time', now)).toBe('SKIPS_IN_FUTURE');
  });
});

describe('skipsReportOf: what the edge sends, made from its sweep record', () => {
  it('GUARD: a thread page is `thread`, never its id (which holds an item ref); an unknown page or code is `other`', () => {
    expect(skipSectionOf('thread-search:4f00aa11bb22')).toBe('thread');
    expect(skipSectionOf('messaging')).toBe('messaging');
    expect(skipSectionOf('some-pack-page')).toBe('other');
    // A pack cannot claim the two catch-all words as page ids.
    expect(skipSectionOf('thread')).toBe('other');
    expect(skipCodeOf('item_no_link')).toBe('item_no_link');
    // GUARD (12/10): a pack's skip code cannot claim the edge's own three codes, or `other`.
    expect(skipCodeOf('speaker_unknown')).toBe('other');
    expect(skipCodeOf('duplicate_ref')).toBe('other');
    expect(skipCodeOf('section_unread')).toBe('other');
    expect(skipCodeOf('other')).toBe('other');
    const r = skipsReportOf(RUN, at(30), { planned: ['invitations', 'notifications', 'messaging'], read: ['messaging', 'thread-search:4f00aa11bb22', 'invitations'], itemSkipped: [
      { page: 'thread-search:4f00aa11bb22', code: 'item_shape', count: 1 },
      { page: 'messaging', code: 'item_shape', count: 2 },
      { page: 'messaging', code: 'item_shape', count: 3 },
      { page: 'weird', code: 'made_up', count: 4 },
      { page: 'notifications', code: 'item_no_link', count: 0 },
    ], undetermined: [], duplicateRef: [], sectionsDropped: [] });
    expect(JSON.stringify(r)).not.toContain('4f00aa11bb22');
    expect(JSON.stringify(r)).not.toContain('weird');
    expect(r).toEqual({
      runId: RUN, at: at(30), read: ['invitations', 'messaging', 'thread', 'other'], notRead: ['notifications'],
      skips: [{ section: 'messaging', code: 'item_shape', count: 5 }, { section: 'thread', code: 'item_shape', count: 1 }, { section: 'other', code: 'other', count: 4 }],
    });
    expect(SkipsReport.safeParse(r).success).toBe(true);
  });

  it('GUARD: a count over the cap is capped; nothing read and nothing skipped is the empty report', () => {
    const r = skipsReportOf(RUN, at(30), { ...none, read: ['messaging'], itemSkipped: [{ page: 'messaging', code: 'item_shape', count: SKIP_COUNT_MAX + 50 }] });
    expect(r.skips).toEqual([{ section: 'messaging', code: 'item_shape', count: SKIP_COUNT_MAX }]);
    expect(SkipsReport.safeParse(r).success).toBe(true);
    expect(skipsReportOf(RUN, at(30), none)).toEqual({ runId: RUN, at: at(30), read: [], notRead: [], skips: [] });
  });

  it('GUARD (12/10): a section dropped whole is `section_unread` 1, once per page, and the section counts as read', () => {
    const r = skipsReportOf(RUN, at(30), { ...none, planned: ['messaging'], read: ['messaging'], sectionsDropped: ['messaging', 'messaging'] });
    expect(r).toEqual({ runId: RUN, at: at(30), read: ['messaging'], notRead: [], skips: [{ section: 'messaging', code: 'section_unread', count: 1 }] });
  });

  it('GUARD (12/10): rows with an unknown speaker are `speaker_unknown`; any other undetermined code is `other`', () => {
    const r = skipsReportOf(RUN, at(30), { ...none, read: ['messaging'], undetermined: [{ page: 'messaging', code: 'speaker_unknown', count: 2 }, { page: 'messaging', code: 'item_shape', count: 1 }] });
    expect(r.skips).toEqual([{ section: 'messaging', code: 'speaker_unknown', count: 2 }, { section: 'messaging', code: 'other', count: 1 }]);
  });

  it('GUARD (12/10): duplicates dropped are `duplicate_ref`, with their count', () => {
    const r = skipsReportOf(RUN, at(30), { ...none, read: ['messaging'], duplicateRef: [{ page: 'messaging', count: 3 }] });
    expect(r.skips).toEqual([{ section: 'messaging', code: 'duplicate_ref', count: 3 }]);
  });

  it('GUARD (12/10): a planned section the sweep did not reach is `notRead`; one it read, or did not plan, is not', () => {
    const r = skipsReportOf(RUN, at(30), { ...none, planned: ['invitations', 'notifications', 'messaging'], read: ['invitations'] });
    expect([r.read, r.notRead]).toEqual([['invitations'], ['notifications', 'messaging']]);
    expect(skipsReportOf(RUN, at(30), { ...none, planned: ['invitations'], read: ['invitations'] }).notRead).toEqual([]);
    expect(SkipsReport.safeParse(r).success).toBe(true);
  });

  it('GUARD (F1): two dropped pages of one section give `section_unread` 1, and the report is still in the one form', () => {
    for (const dropped of [['thread-search:a1', 'thread-search:b2'], ['pack-page-one', 'pack-page-two'], ['messaging', 'messaging']]) {
      const r = skipsReportOf(RUN, at(30), { ...none, read: dropped, sectionsDropped: dropped });
      expect(r.skips.filter((x) => x.code === 'section_unread').map((x) => x.count), JSON.stringify(dropped)).toEqual([1]);
      expect(SkipsReport.safeParse(r).success, JSON.stringify(dropped)).toBe(true);
    }
    // A dropped page is reported under its section, never by its id, and the section counts as read.
    const r = skipsReportOf(RUN, at(30), { ...none, sectionsDropped: ['thread-search:a1', 'notifications'] });
    expect(r).toEqual({ runId: RUN, at: at(30), read: ['notifications', 'thread'], notRead: [], skips: [{ section: 'notifications', code: 'section_unread', count: 1 }, { section: 'thread', code: 'section_unread', count: 1 }] });
  });

  it('GUARD (F1, property): every output of skipsReportOf, over many sweep records, is a valid SkipsReport', () => {
    // A small seeded generator (no dependency): pages from the real sections, thread pages, unknown pack pages and the
    // catch-all words; codes from the lists and outside them; counts from 0 to past the cap; repeats on purpose.
    let seed = 12_11;
    const rnd = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    const pages = [...SKIP_SECTIONS, 'thread-search:a1', 'thread-search:b2', 'pack-page-one', 'pack-page-two', 'thread', 'other'];
    const codes = [...SKIP_CODES, 'speaker_unknown', 'made_up', 'item_zzz'];
    const pick = <T>(xs: readonly T[]) => xs[rnd(xs.length)]!;
    const list = <T>(make: () => T) => Array.from({ length: rnd(7) }, make);
    const count = () => pick([0, 1, 2, 3, 999, SKIP_COUNT_MAX, SKIP_COUNT_MAX + 1, 5000]);
    for (let i = 0; i < 2000; i++) {
      const r = skipsReportOf(RUN, at(30), {
        planned: list(() => pick(pages)), read: list(() => pick(pages)),
        itemSkipped: list(() => ({ page: pick(pages), code: pick(codes), count: count() })),
        undetermined: list(() => ({ page: pick(pages), code: pick(codes), count: count() })),
        duplicateRef: list(() => ({ page: pick(pages), count: count() })),
        sectionsDropped: list(() => pick(pages)),
      });
      const ok = SkipsReport.safeParse(r);
      expect(ok.success, `case ${i}: ${JSON.stringify(r)}`).toBe(true);
    }
  });

  it('any mix of sections and codes gives a report in the one form', () => {
    for (let n = 0; n < 200; n++) {
      const pick = <T>(xs: readonly T[]) => xs[(n * 7 + xs.length * 13 + n * n) % xs.length]!;
      const rows = Array.from({ length: n % 9 }, (_, i) => ({ page: pick([...SKIP_SECTIONS, 'thread-search:x', 'zzz']), code: pick([...SKIP_CODES, 'nope']), count: (i % 3) + 1 }));
      expect(SkipsReport.safeParse(skipsReportOf(RUN, at(30), {
        planned: [pick(SKIP_SECTIONS), 'messaging'], read: [pick(SKIP_SECTIONS)], itemSkipped: rows, undetermined: rows.slice(0, 2),
        duplicateRef: rows.slice(1, 3), sectionsDropped: rows.slice(0, n % 3).map((x) => x.page),
      })).success).toBe(true);
    }
  });
});

describe('the fold', () => {
  it('folds a report and keeps no row of it: the state is the state without it', () => {
    const base = fold([...head()]);
    const withIt = fold([...head(), event(), event({ runId: RUN_2, skips: [] }, {}, at(32))]);
    expect(withIt).toEqual(base);
  });

  it('GUARD: refuses a report written by another seat than it names, under another key, dated ahead of its event, or older than 30 days', () => {
    const OTHER = 'aaaaaaaa-0000-4000-8000-000000000001';
    expect(() => fold([...head(), event({ seatId: OTHER })])).toThrow(FoldError);
    expect(() => fold([...head(), event({}, { idempotency_key: idem.skips(RUN_2) })])).toThrow(FoldError);
    expect(() => fold([...head(), event({}, { idempotency_key: idem.replay(RUN) })])).toThrow(FoldError);
    expect(() => fold([...head(), event({ at: at(40) }, {}, at(31))])).toThrow(/SKIPS_IN_FUTURE/);
    expect(() => fold([...head(), event({ at: at(30) }, {}, at(30 + 31 * 24 * 60))])).toThrow(/SKIPS_TOO_OLD/);
  });
});

describe('the journal', () => {
  it('`/v1/skips` is a witnessed route, and a skips entry parses', () => {
    expect(WITNESS_ROUTES).toContain('/v1/skips');
    expect(ReceiptsEntry.safeParse({ type: 'skips', digest: witnessSkipsDigest(report() as never), runId: RUN }).success).toBe(true);
    expect(ReceiptsEntry.safeParse({ type: 'skips', digest: witnessSkipsDigest(report() as never), runId: RUN, count: 3 }).success).toBe(false);
  });

  it('GUARD: the digest covers the run, the time, the sections read and every skip; not the seat (the ledger writes it)', () => {
    const d = witnessSkipsDigest(report() as never);
    expect(witnessSkipsDigest({ ...report(), seatId: SEAT } as never)).toBe(d);
    for (const over of [{ runId: RUN_2 }, { at: at(29) }, { notRead: ['connections'] }, { read: ['invitations', 'notifications', 'messaging', 'connections'] },
      { skips: [{ section: 'notifications', code: 'item_no_link', count: 1 }, { section: 'messaging', code: 'item_shape', count: 3 }] },
      { skips: [{ section: 'notifications', code: 'item_no_link', count: 1 }] }]) {
      expect(witnessSkipsDigest(report(over) as never), JSON.stringify(over)).not.toBe(d);
    }
  });
});
