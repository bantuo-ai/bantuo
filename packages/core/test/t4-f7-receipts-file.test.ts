import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalize } from '../src/canonical.ts';
import {
  DIGEST_VERSION, JOURNAL_GENESIS, journalAckLink, journalLink, journalSentPart, RECEIPTS_FORMAT, RECEIPTS_VERSION, ReceiptsFile, receiptsChainBreak, WITNESS_ROUTES,
  witnessHoldDigest, witnessItemDigest, witnessOutcomeDigest, witnessReplayDigest, witnessRulingDigest, witnessRulingFacts, type ReceiptsAnswer,
} from '../src/receipts.ts';
import { itemPatternFields, tupleHash } from '../src/wire.ts';

/**
 * The edge as witness, piece 3: the receipts file (the edge's journal as the verifier takes
 * it) and the digests the edge and the verifier both make. Every id and hash is made up.
 * Every test marked GUARD was run with its guard taken out on purpose and seen to fail.
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex');
const SEAT = '0a0b0c0d-0e0f-4a0b-8c0d-0e0f0a0b0c0d';
const PERSON = '1a1b1c1d-1e1f-4a1b-8c1d-1e1f1a1b1c1d';
const ITEM = '2a2b2c2d-2e2f-4a2b-8c2d-2e2f2a2b2c2d';
const AT = '2026-12-05T10:00:00Z';

/** A file of five rows, chained as the edge chains them. The third row's answer came LAST (an old request answered late). */
function file(): ReceiptsFile {
  const rows: Array<Record<string, any>> = [];
  let prev: string = JOURNAL_GENESIS;
  const add = (sent: Record<string, unknown>) => {
    const body = { n: rows.length + 1, ...sent };
    const link = journalLink(prev, body);
    rows.push({ ...body, link, answer: null, ackLink: null });
    prev = link;
  };
  let prevAck: string = JOURNAL_GENESIS;
  let answers = 0;
  const answer = (rowN: number, a: Omit<ReceiptsAnswer, 'n'>) => {
    const row = rows[rowN - 1]!;
    row['answer'] = { n: ++answers, ...a };
    row['ackLink'] = journalAckLink(prevAck, row['link'], row['answer']);
    prevAck = row['ackLink'];
  };
  const item = { type: 'item', digest: h('d'), nonce: h('n'), contentHash: h('c'), manifestHash: h('m'), receivedAt: '2026-12-05T09:59:00.000Z', after: h('r1') };
  add({ kind: 'post', dv: DIGEST_VERSION, seatId: null, route: '/v1/receipts', post: '3a3b3c3d-3e3f-4a3b-8c3d-3e3f3a3b3c3d', sentAfter: null, sentAt: AT, entries: [] });
  answer(1, { at: AT, status: 200, receipt: h('r1'), order: 1, code: null, seatId: SEAT, personId: PERSON, acks: [] });
  add({ kind: 'post', dv: DIGEST_VERSION, seatId: SEAT, route: '/v1/items', post: '4a4b4c4d-4e4f-4a4b-8c4d-4e4f4a4b4c4d', sentAfter: h('r1'), sentAt: AT, entries: [item] });
  add({ kind: 'post', dv: DIGEST_VERSION, seatId: SEAT, route: '/v1/holds', post: '6a6b6c6d-6e6f-4a6b-8c6d-6e6f6a6b6c6d', sentAfter: h('r1'), sentAt: AT, entries: [{ type: 'hold', digest: h('hd'), itemId: ITEM, reason: 'trigger' }] });
  answer(2, { at: AT, status: 200, receipt: h('r2'), order: 2, code: null, seatId: SEAT, acks: [{ ack: 'recorded', status: 'new', itemId: ITEM, observation: 1 }] });
  add({ kind: 'gap', at: AT, lastReceipt: h('r2') });
  add({ kind: 'post', dv: DIGEST_VERSION, seatId: SEAT, route: '/v1/rulings', post: '5a5b5c5d-5e5f-4a5b-8c5d-5e5f5a5b5c5d', sentAfter: h('r2'), sentAt: AT, entries: [{ type: 'ruling', digest: h('rd'), itemId: ITEM, observation: 1, rulingId: h('rid'), contentHash: h('c'), tupleHash: h('t'), decisionType: 'linkedin.invite.ignore', answer: 'settle', edgeChecks: [] }] });
  // The hold's answer, late: the ledger had taken it, and says so when the same post id comes again.
  answer(3, { at: AT, status: 409, receipt: h('r3'), order: null, code: 'WITNESS_POST_REUSED', seatId: SEAT, resent: true, lastSentAt: AT, acks: [{ ack: 'landed' }] });
  return ReceiptsFile.parse({ format: RECEIPTS_FORMAT, version: RECEIPTS_VERSION, personId: PERSON, seats: [SEAT], head: prev, ackHead: prevAck, rows });
}

describe('the receipts file', () => {
  it('parses, and its chains hold', () => {
    const f = file();
    expect(f.rows.map((r) => r.kind)).toEqual(['post', 'post', 'post', 'gap', 'post']);
    expect(receiptsChainBreak(f)).toBeNull();
    expect(WITNESS_ROUTES).toEqual(['/v1/receipts', '/v1/items', '/v1/rulings', '/v1/holds', '/v1/outcomes', '/v1/replays', '/v1/skips', '/v1/redrafts']);
    // A restore row (the edge's own note) and a gap that says the journal itself was lost.
    const more = JSON.parse(JSON.stringify(f)) as Record<string, any>;
    more['rows'] = [{ n: 1, kind: 'gap', at: AT, lastReceipt: null, journalLost: true, link: h('x'), answer: null, ackLink: null }, { n: 2, kind: 'restore', at: AT, seen: 4, lost: h('r2'), lastHeld: null, lostReceipts: 3, link: h('y'), answer: null, ackLink: null }];
    expect(ReceiptsFile.safeParse(more).success).toBe(true);
    // The ledger's words about a receipt, each only as `true`.
    const said = JSON.parse(JSON.stringify(f)) as Record<string, any>;
    Object.assign(said['rows'][0]['answer'], { unknownAfter: true, restoredSince: true, replayed: true });
    expect(ReceiptsFile.safeParse(said).success).toBe(true);
    said['rows'][0]['answer']['restoredSince'] = false;
    expect(ReceiptsFile.safeParse(said).success).toBe(false);
  });

  it('GUARD: strict everywhere: no key the schema does not name, so no text can ride in the file', () => {
    const base = JSON.parse(JSON.stringify(file())) as Record<string, any>;
    const bad = (edit: (f: Record<string, any>) => void) => { const f = JSON.parse(JSON.stringify(base)) as Record<string, any>; edit(f); return ReceiptsFile.safeParse(f).success; };
    expect(ReceiptsFile.safeParse(base).success).toBe(true);
    expect(bad((f) => { f['note'] = 'x'; })).toBe(false);
    expect(bad((f) => { f['rows'][0]['body'] = 'x'; })).toBe(false);
    expect(bad((f) => { f['rows'][1]['entries'][0]['externalRef'] = 'x'; })).toBe(false);
    expect(bad((f) => { f['rows'][1]['entries'][0]['patternFields'] = { sender: 'ab' }; })).toBe(false);
    expect(bad((f) => { f['rows'][1]['answer']['acks'][0]['text'] = 'x'; })).toBe(false);
    expect(bad((f) => { f['rows'][4]['entries'][0]['reason'] = 'x'; })).toBe(false);
    // A code is a closed word and a status a short one: neither can be a sentence.
    expect(bad((f) => { f['rows'][1]['answer']['code'] = 'see you at noon'; })).toBe(false);
    expect(bad((f) => { f['rows'][1]['answer']['acks'][0]['status'] = 'See you at noon'; })).toBe(false);
    expect(bad((f) => { f['rows'][1]['route'] = '/v1/packs'; })).toBe(false);
    expect(bad((f) => { f['version'] = 2; })).toBe(false);
  });

  it('GUARD: every post row says which version of the digests it holds, inside its link; an item entry has its manifest and time in the clear', () => {
    const f = file();
    const row = f.rows[1]!;
    if (row.kind !== 'post') throw new Error('not a post');
    expect(row.dv).toBe(DIGEST_VERSION);
    const e = row.entries[0]!;
    expect(e).toMatchObject({ type: 'item', manifestHash: h('m'), receivedAt: '2026-12-05T09:59:00.000Z' });
    const raw = JSON.parse(JSON.stringify(f)) as Record<string, any>;
    const bad = (edit: (x: Record<string, any>) => void) => { const x = JSON.parse(JSON.stringify(raw)) as Record<string, any>; edit(x); return ReceiptsFile.safeParse(x).success; };
    expect(bad((x) => { delete x['rows'][1]['dv']; })).toBe(false);
    expect(bad((x) => { x['rows'][1]['dv'] = 2; })).toBe(false);
    expect(bad((x) => { delete x['rows'][1]['entries'][0]['manifestHash']; })).toBe(false);
    expect(bad((x) => { delete x['rows'][1]['entries'][0]['receivedAt']; })).toBe(false);
    // In the link: another version is another row.
    expect(journalLink(JOURNAL_GENESIS, { ...journalSentPart(row), dv: 2 })).not.toBe(journalLink(JOURNAL_GENESIS, journalSentPart(row)));
  });

  it('GUARD: the chains show a changed, removed, reordered or cut row; a changed answer; an answer set back to null; and a dropped tail', () => {
    const edit = (fn: (f: ReceiptsFile) => void) => { const f = ReceiptsFile.parse(JSON.parse(JSON.stringify(file()))); fn(f); return receiptsChainBreak(f); };
    expect(edit((f) => { const r = f.rows[1]!; if (r.kind === 'post') r.sentAfter = null; })).toEqual({ n: 2, why: 'link' });
    expect(edit((f) => { const r = f.rows[1]!; if (r.kind === 'post') r.entries[0]!.digest = h('other'); })).toEqual({ n: 2, why: 'link' });
    expect(edit((f) => { const r = f.rows[1]!; if (r.kind === 'post') r.answer!.receipt = h('other'); })).toEqual({ n: 2, why: 'ackLink' });
    expect(edit((f) => { const r = f.rows[3]!; if (r.kind === 'gap') r.lastReceipt = null; })).toEqual({ n: 4, why: 'link' });
    expect(edit((f) => { f.rows.splice(3, 1); })).toEqual({ n: 5, why: 'number' });
    expect(edit((f) => { [f.rows[0], f.rows[1]] = [f.rows[1]!, f.rows[0]!]; })).toMatchObject({ why: 'number' });
    // A row that follows a changed one fails too, even with its own link remade: the link is over the one before.
    expect(edit((f) => { const r = f.rows[0]!; if (r.kind === 'post') { r.sentAt = '2026-12-05T11:00:00Z'; r.link = journalLink(JOURNAL_GENESIS, journalSentPart(r)); } })).toEqual({ n: 2, why: 'link' });
    // An answer set back to null, with its ackLink (as if the request had never been answered): the answers no longer count 1, 2, 3.
    expect(edit((f) => { const r = f.rows[0]!; if (r.kind === 'post') { r.answer = null; r.ackLink = null; } })).toEqual({ n: 2, why: 'answers' });
    // The LAST answer set back to null: nothing follows it, and the file's own `ackHead` still names it.
    expect(edit((f) => { const r = f.rows[2]!; if (r.kind === 'post') { r.answer = null; r.ackLink = null; } })).toMatchObject({ why: 'ackHead' });
    // Half of it: the answer nulled and the link left, or the other way.
    expect(edit((f) => { const r = f.rows[0]!; if (r.kind === 'post') r.answer = null; })).toEqual({ n: 1, why: 'ackLink' });
    // A dropped tail: the file's `head` names a row that is not there. (With `head` remade too, the answer chain still shows it here: the cut row held no answer, so only the edge's own kept head and count would; see the edge.)
    expect(edit((f) => { f.rows.pop(); })).toEqual({ n: 4, why: 'head' });
    expect(edit((f) => { f.rows.splice(2); f.head = f.rows[1]!.link; })).toMatchObject({ why: 'ackHead' });
    // An answer whose place among the answers was changed.
    expect(edit((f) => { const r = f.rows[1]!; if (r.kind === 'post') r.answer!.n = 3; })).toMatchObject({ why: 'answers' });
  });

  it('the links are what the header says: SHA-256 over the previous link, a line feed and the canonical JSON; an answer\'s over the previous ANSWER\'s link, the row\'s link and the answer', () => {
    const f = file();
    const r = f.rows[1]!;
    const { link, answer, ackLink, ...sent } = r;
    expect(journalSentPart(r)).toEqual(sent);
    expect(link).toBe(createHash('sha256').update(`${f.rows[0]!.link}\n${canonicalize(sent)}`).digest('hex'));
    // Row 2's answer came second: it follows row 1's.
    expect(ackLink).toBe(createHash('sha256').update(`${f.rows[0]!.ackLink}\n${link}\n${canonicalize(answer)}`).digest('hex'));
    // Row 3's answer came third (late), after row 2's, though row 5 was written in between.
    expect(f.rows[2]!.ackLink).toBe(journalAckLink(ackLink!, f.rows[2]!.link, f.rows[2]!.answer!));
    expect(f.ackHead).toBe(f.rows[2]!.ackLink);
  });
});

describe('piece 6b: the file may say when it was written (`exportedAt`)', () => {
  it('GUARD: the key is optional (a file from an older edge has none and still reads), it is a timestamp or the file is refused, and it is under neither chain: the same rows with two times are one journal', () => {
    const plain = file();
    expect(Object.hasOwn(ReceiptsFile.parse(plain), 'exportedAt')).toBe(false);
    const a = ReceiptsFile.parse({ ...plain, exportedAt: '2027-01-19T08:00:00Z' });
    const b = ReceiptsFile.parse({ ...plain, exportedAt: '2027-03-01T08:00:00Z' });
    expect([a.exportedAt, b.exportedAt]).toEqual(['2027-01-19T08:00:00Z', '2027-03-01T08:00:00Z']);
    expect([receiptsChainBreak(a), receiptsChainBreak(b)]).toEqual([null, null]);
    expect([a.head, a.ackHead]).toEqual([b.head, b.ackHead]);
    for (const bad of ['yesterday', '2027-01-19', 1_800_000_000, null, '']) expect(ReceiptsFile.safeParse({ ...plain, exportedAt: bad }).success, String(bad)).toBe(false);
    // Strict as ever: a key beside it that the schema does not name is still a refusal.
    expect(ReceiptsFile.safeParse({ ...plain, exportedAt: '2027-01-19T08:00:00Z', writtenBy: 'x' }).success).toBe(false);
  });
});

describe('piece 6, fix round 2: the `earlier-record` row', () => {
  it('GUARD: a journal may hold the person\'s word that its data folder was started on a sign-in that had an earlier record: a row like any other, anywhere, inside the chain, and strict', () => {
    const base = file();
    const first = base.rows[0]!;
    const row = { n: base.rows.length + 1, kind: 'earlier-record' as const, at: AT, lastReceipt: null };
    const link = journalLink(base.head, row);
    const withRow = ReceiptsFile.parse({ ...base, head: link, rows: [...base.rows, { ...row, link, answer: null, ackLink: null }] });
    expect(withRow.rows.at(-1)).toMatchObject({ kind: 'earlier-record', lastReceipt: null });
    expect(receiptsChainBreak(withRow)).toBeNull();
    // Inside the chain: taken out, or changed, the file does not come to its head.
    expect(receiptsChainBreak({ ...withRow, rows: withRow.rows.slice(0, -1) })).toMatchObject({ why: 'head' });
    expect(receiptsChainBreak({ ...withRow, rows: [...base.rows, { ...withRow.rows.at(-1)!, at: '2026-12-05T10:00:01Z' }] } as ReceiptsFile)).toMatchObject({ why: 'link' });
    // Strict: no other key, and no answer.
    expect(ReceiptsFile.safeParse({ ...withRow, rows: [...base.rows, { ...withRow.rows.at(-1)!, journalLost: true }] }).success).toBe(false);
    expect(ReceiptsFile.safeParse({ ...withRow, rows: [...base.rows, { ...withRow.rows.at(-1)!, answer: (first as { answer: unknown }).answer }] }).success).toBe(false);
  });
});

describe('the digests', () => {
  const item = {
    channel: 'linkedin' as const, kind: 'invite', contentHash: h('c'), receivedAt: '2026-12-05T10:00:00.000Z', firstOfKind: true, personWritten: false,
    manifestHash: h('m'), triggerHitCount: 1, spanCount: 2, patternFields: { mutuals: 'yes', sender: 'ab' },
  };

  it('GUARD: an item\'s digest moves with every clear field the ledger writes, with the nonce and with the receipt; null and absent `after` are one', () => {
    const base = witnessItemDigest(item, h('n'), h('r'));
    const fields: Array<[string, unknown]> = [['channel', 'email'], ['kind', 'follower'], ['contentHash', h('c2')], ['receivedAt', '2026-12-05T10:00:01.000Z'], ['firstOfKind', false], ['personWritten', true], ['manifestHash', h('m2')], ['triggerHitCount', 0], ['spanCount', 3]];
    for (const [k, v] of fields) expect(witnessItemDigest({ ...item, [k]: v } as never, h('n'), h('r')), k).not.toBe(base);
    expect(witnessItemDigest({ ...item, patternFields: { mutuals: 'no', sender: 'ab' } }, h('n'), h('r'))).not.toBe(base);
    expect(witnessItemDigest({ ...item, patternFields: { mutuals: 'yes', sender: 'cd' } }, h('n'), h('r'))).not.toBe(base);
    expect(witnessItemDigest(item, h('n2'), h('r'))).not.toBe(base);
    expect(witnessItemDigest(item, h('n'), h('r2'))).not.toBe(base);
    expect(witnessItemDigest(item, h('n'), null)).not.toBe(base);
  });

  it('GUARD: the pattern facts in an item\'s digest are core\'s itemPatternFields of it: a fact the ledger would not write does not count', () => {
    // A kind that does not adapt: the ledger writes no facts for it, so the digest is the digest without them.
    const dm = { ...item, kind: 'dm' };
    expect(itemPatternFields(dm)).toEqual({});
    expect(witnessItemDigest(dm, h('n'), null)).toBe(witnessItemDigest({ ...dm, patternFields: undefined }, h('n'), null));
    // A follower has no mutual line: only its sender counts.
    const follower = { ...item, kind: 'follower' };
    expect(witnessItemDigest(follower, h('n'), null)).toBe(witnessItemDigest({ ...follower, patternFields: { sender: 'ab' } }, h('n'), null));
    // A malformed sender is dropped by the same filter.
    expect(witnessItemDigest({ ...item, patternFields: { mutuals: 'yes', sender: 'a person' } }, h('n'), null)).toBe(witnessItemDigest({ ...item, patternFields: { mutuals: 'yes' } }, h('n'), null));
    // And it is exactly the hash of the payload fields.
    expect(witnessItemDigest(item, h('n'), h('r'))).toBe(createHash('sha256').update(canonicalize({
      channel: item.channel, kind: item.kind, contentHash: item.contentHash, receivedAt: item.receivedAt, firstOfKind: true, personWritten: false, triggerHitCount: 1, spanCount: 2,
      manifestHash: item.manifestHash, patternFields: { mutuals: 'yes', sender: 'ab' }, nonce: h('n'), after: h('r'),
    })).digest('hex'));
  });

  it('GUARD: a ruling\'s facts are made as the ledger makes ruling.recorded, and its digest holds none of its content', () => {
    const tuple = { rules: [], model: 'claude-sonnet-5-5', promptHash: h('p'), extractorVersion: '0.1.0', harness: 'claude-code' as const };
    const span = { text: 'made-up words', start: 0, end: 13 };
    const r = { contentHash: h('c'), decisionType: 'linkedin.invite.ignore' as never, answer: 'settle' as const, wouldBe: 'ignore', basis: { kind: 'quote' as const, span }, reason: 'a made-up reason', confidence: 0.8, tuple, edgeChecks: [] };
    const facts = witnessRulingFacts(r);
    expect(facts).toEqual({ decisionType: 'linkedin.invite.ignore', answer: 'settle', basisKind: 'quote', confidence: 0.8, edgeChecks: [], hasDraft: false, contentHash: h('c'), tupleHash: tupleHash(tuple) });
    const d = witnessRulingDigest({ rulingId: h('rid'), ...facts });
    // The reason and the span are content: another reason, another span, the same digest.
    expect(witnessRulingDigest({ rulingId: h('rid'), ...witnessRulingFacts({ ...r, reason: 'another', basis: { kind: 'quote', span: { ...span, text: 'other made-up' } } }) })).toBe(d);
    for (const over of [{ answer: 'needs-you' as const }, { confidence: 0.7 }, { basis: null }, { edgeChecks: ['SPAN_NOT_IN_BODY'] as never }, { draft: 'a made-up draft' }]) {
      expect(witnessRulingDigest({ rulingId: h('rid'), ...witnessRulingFacts({ ...r, ...over }) })).not.toBe(d);
    }
    expect(witnessRulingDigest({ rulingId: h('rid2'), ...facts })).not.toBe(d);
    expect(witnessRulingDigest({ rulingId: null, ...facts })).not.toBe(d);
    // The draft flags as the ledger writes them: a note only when there is one, the count of unsourced marks only when marks were sent.
    const drafted = witnessRulingFacts({ ...r, draft: 'ab cd', draftMarks: [{ start: 0, end: 2, source: { kind: 'none' } }], contextNote: { stands: 'x', wants: 'y' } } as never);
    expect(drafted).toMatchObject({ hasDraft: true, hasContextNote: true, unsourcedMarks: 1 });
  });

  it('an outcome\'s, a hold\'s and a replay\'s digest move with each field they are made from', () => {
    const o = { rulingId: h('rid'), outcome: 'replied', basis: 'thread' as const, observedAt: AT, draftClass: 'edited' as const, distancePct: 40 };
    const od = witnessOutcomeDigest(o);
    for (const over of [{ rulingId: h('x') }, { outcome: 'no-reply' }, { basis: 'list' as const }, { observedAt: '2026-12-05T10:00:01Z' }, { draftClass: 'rewritten' as const }, { distancePct: 41 }]) expect(witnessOutcomeDigest({ ...o, ...over })).not.toBe(od);
    expect(witnessHoldDigest({ itemId: ITEM, reason: 'instruction' })).not.toBe(witnessHoldDigest({ itemId: ITEM, reason: 'trigger' }));
    const rp = { runId: ITEM, channel: 'linkedin' as const, kind: 'dm', manifestHash: h('m'), tupleHash: h('t'), items: 20, agreeAB: 14, started: 20, incomplete: 0, flagged: 0, oneSided: 0, agreePersonA: 12, agreePersonB: 13, personReplied: 15, at: AT };
    const rd = witnessReplayDigest(rp);
    for (const k of ['items', 'agreeAB', 'started', 'incomplete', 'flagged', 'oneSided', 'agreePersonA', 'agreePersonB', 'personReplied'] as const) expect(witnessReplayDigest({ ...rp, [k]: rp[k] + 1 }), k).not.toBe(rd);
    expect(witnessReplayDigest({ ...rp, tupleHash: h('t2') })).not.toBe(rd);
  });
});
