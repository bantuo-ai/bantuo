import { createHash } from 'node:crypto';
import {
  actionOf, drawU, eligible, idem, isDrawn, itemIdOf2, JOURNAL_GENESIS, journalAckLink, journalLink, journalSentPart, kindOutcomeSpec, noReplyDueOf, RECEIPTS_FORMAT, RECEIPTS_VERSION,
  ReceiptsFile, genesisHash, link, rulingId, WITNESS_HELLO_ROUTE, witnessHoldDigest, witnessItemDigest, witnessItemEntry, witnessOutcomeDigest, witnessReplayDigest, witnessRulingDigest,
  type ChainedEvent, type EventRecord, type Hex256, type ReceiptsAck, type ReceiptsEntry, type ReceiptsRow, type WitnessRoute,
} from '@bantuo/core';
import { at, contentOf, DAY, DUE_DAYS, itemKeyOf, MANIFEST, MANIFEST_HASH, PERSON, SEAT, Story, TH } from './p5-fixture.ts';

/**
 * A WITNESSED log and the record its edge would hold, for the verifier's tests of check 7,
 * built from core alone: every digest, id and link is made by core's own function (the ones
 * the edge and the ledger call), never pasted. `Witnessed` writes the log the way a ledger
 * that issues receipts does (each seat request ends with one `receipt.issued`; a new item's
 * id is made from the edge's nonce; an observation names the receipt it was sent after) and
 * keeps, beside it, the journal an honest edge writes for the same requests. A test then
 * breaks one side and expects the named finding. Every value is made up.
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const personEv = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;

/** The nonce the edge made for item n, the id it gives, and the id of the ruling on its first observation. */
export const nonceOf = (n: number) => h(`edge nonce ${n}`);
export const wItemOf = (n: number) => itemIdOf2(PERSON, nonceOf(n));
export const wRidOf = (n: number) => rulingId(wItemOf(n), 1, contentOf(n), TH);
export const postOf = (n: number) => `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const wCardOf = (n: number, k = 1) => `c${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const SEAT_B = '6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c';

/** A row before it has its place and its links: what a test edits. */
type Strip<T> = T extends unknown ? Omit<T, 'n' | 'link' | 'ackLink'> : never;
export type Draft = Strip<ReceiptsRow>;
export type PostDraft = Extract<Draft, { kind: 'post' }>;

/**
 * The file an edge exports for these rows: numbered, linked and headed by core's own
 * functions, and parsed by core's schema (so a fixture that is not a real file throws here).
 */
export function receiptsFile(drafts: readonly Draft[], over: Partial<Pick<ReceiptsFile, 'personId'>> = {}): ReceiptsFile {
  let prev: string = JOURNAL_GENESIS;
  const rows = drafts.map((d, i) => {
    const { answer, ...sent } = d;
    const row = { ...sent, n: i + 1 } as Record<string, unknown>;
    const link = journalLink(prev, journalSentPart(row));
    prev = link;
    return { ...row, link, answer, ackLink: null as string | null };
  });
  let prevAck: string = JOURNAL_GENESIS;
  for (const r of rows.filter((x) => x.answer !== null).sort((a, b) => a.answer!.n - b.answer!.n)) {
    r.ackLink = journalAckLink(prevAck, r.link, r.answer!);
    prevAck = r.ackLink;
  }
  const seats = [...new Set(drafts.flatMap((d) => (d.kind === 'post' ? [d.seatId, d.answer?.seatId ?? null] : [])).filter((s): s is string => s !== null))];
  // The file's own word, exactly when its last row is the person's `retired` row (as the edge's export writes it).
  const retired = drafts.at(-1)?.kind === 'retired' ? { retired: true as const } : {};
  return ReceiptsFile.parse({ format: RECEIPTS_FORMAT, version: RECEIPTS_VERSION, personId: PERSON, ...over, seats, head: prev, ackHead: prevAck, ...retired, rows });
}

type Over = Record<string, unknown>;
/** For `Witnessed.item`'s `payload`: the observation without the marker that its content hash is keyed. */
export const UNKEYED: Over = { contentKeyed: undefined };

/** The digest object an edge sent for an observation, as far as its clear payload tells: what core's `witnessItemEntry` takes. */
export const sentOf = (payload: Record<string, unknown>): Parameters<typeof witnessItemEntry>[0] =>
  ({ ...payload, triggerHits: new Array(payload['triggerHitCount'] as number).fill('x'), spans: new Array(payload['spanCount'] as number).fill({}) }) as never;

export class Witnessed {
  /** The log's own story: epochs, time, and whatever a test writes with no witness (before the first receipt). */
  s: Story;
  rows: Draft[] = [];
  /** The newest receipt the edge holds: what its next request names. */
  newest: string | null = null;
  seat: string = SEAT;
  /** Counters a test may set when it cuts the record (a lost journal, a rolled-back one). */
  posts: number;
  answers = 0;
  order = 0;
  private n: number;
  private types = new Set<string>();
  private observedAt = new Map<number, string>();

  /** `base`: where this edge's post ids and item numbers start, so two edges on one log never share one. */
  constructor(s: Story = new Story(), o: { seat?: string; base?: number } = {}) {
    this.s = s;
    this.seat = o.seat ?? SEAT;
    this.posts = o.base ?? 0;
    this.n = 1000 + (o.base ?? 0);
  }

  /** Another seat of the person, created by the ledger now (a new sign-in, or another install). */
  createSeat(seatId: string): this {
    this.s.push({ ...plane, type: 'seat.created', actor_id: 'plane:exchange', at: at(this.s.t), idempotency_key: idem.seatCreated(`jti-${seatId.slice(0, 8)}`),
      payload: { seatId, scopes: ['items:write', 'rulings:write', 'holds:write', 'outcomes:write'], expiresAt: '2028-06-01T09:00:00Z' } });
    return this;
  }

  events(): ChainedEvent[] { return this.s.events(); }
  file(): ReceiptsFile { return receiptsFile(this.rows); }
  private seatEv() { return { person_id: PERSON, actor_kind: 'seat', actor_id: this.seat } as const; }

  /**
   * One request of the seat: `write` appends its events (it is told the receipt the request
   * names), then the ledger's `receipt.issued`, then the edge's row and its answer.
   * `lost`: the request landed and the edge never saw the answer (the row stays open and the
   * edge's newest receipt does not move).
   */
  request(
    route: WitnessRoute, write: (after: string | null) => { entries: ReceiptsEntry[]; acks: ReceiptsAck[] } = () => ({ entries: [], acks: [] }),
    o: { lost?: boolean; receipt?: Over; answer?: Over } = {},
  ): PostDraft {
    const post = postOf(++this.posts);
    const sentAfter = this.newest;
    const sentAt = at(this.s.t);
    const { entries, acks } = write(sentAfter);
    this.s.push({ ...plane, type: 'receipt.issued', actor_id: 'plane:receipts', at: at(this.s.t), idempotency_key: idem.receiptIssued(this.seat, post), payload: { seatId: this.seat, post, nonce: h(`ledger nonce ${post}`), ...o.receipt } });
    const receipt = this.events().at(-1)!.hash;
    const row: PostDraft = {
      kind: 'post', dv: 1, seatId: this.seat, route, post, sentAfter, sentAt, entries,
      answer: o.lost === true ? null : { n: ++this.answers, at: at(this.s.t), status: 200, receipt, order: ++this.order, code: null, seatId: this.seat, ...(route === WITNESS_HELLO_ROUTE ? { personId: PERSON } : {}), acks, ...o.answer },
    };
    if (o.lost !== true) this.newest = receipt;
    this.rows.push(row);
    return row;
  }

  /**
   * A request that never reached the ledger's log: the edge's row is there, and the log holds nothing for it. `answer`: how
   * the row ended (null: still open; or an answer with no receipt: refused whole, or closed by the edge).
   */
  ghost(route: WitnessRoute, entries: ReceiptsEntry[], answer: Over | null = null): PostDraft {
    const row: PostDraft = {
      kind: 'post', dv: 1, seatId: this.seat, route, post: postOf(++this.posts), sentAfter: this.newest, sentAt: at(this.s.t), entries,
      answer: answer === null ? null : { n: ++this.answers, at: at(this.s.t), status: null, receipt: null, order: null, code: null, seatId: this.seat, acks: [], ...answer } as PostDraft['answer'],
    };
    this.rows.push(row);
    return row;
  }

  /**
   * GAP-193(e): one read of the sweep plan, as the edge journals it before anything else in a sweep: what the plan said of
   * the kill switch for linkedin, and the newest receipt the edge holds.
   */
  planRead(saw: 'running' | 'stopped' | 'unreadable', channel = 'linkedin'): Draft {
    const row = { kind: 'plan', at: at(this.s.t), channel, saw, lastReceipt: this.newest, answer: null } as Draft;
    this.rows.push(row);
    return row;
  }

  /** The hello: a request that writes only its receipt. An honest edge sends one first in every sweep. */
  hello(o: { lost?: boolean; receipt?: Over; answer?: Over } = {}): PostDraft { return this.request(WITNESS_HELLO_ROUTE, undefined, o); }

  /** The next unused item number whose ruling the open epoch's seed draws (or does not). */
  pick(drawn: boolean): number {
    for (;;) {
      const n = ++this.n;
      if (isDrawn(drawU(this.s.seed, wRidOf(n)), this.s.rate) === drawn) return n;
    }
  }

  /**
   * The clear payload of item n's first observation, as a witnessing ledger writes it. It says
   * `contentKeyed`: a ledger that issues receipts writes no observation without the marker (it
   * refuses the request whole). `UNKEYED` in `over` leaves the marker out: the observation such
   * a ledger must never have written.
   */
  itemPayload(n: number, kind: string, after: string | null, over: Over = {}): Record<string, unknown> {
    const receivedAt = at(this.s.t);
    const payload: Record<string, unknown> = {
      itemId: wItemOf(n), channel: 'linkedin', kind, contentHash: contentOf(n), receivedAt, firstOfKind: false, personWritten: false, triggerHitCount: 0, spanCount: 1,
      seatId: this.seat, manifestHash: MANIFEST_HASH, ...(this.s.listed ? { manifestListed: true } : {}), ...this.s.facts(n, kind), nonce: nonceOf(n), ...(after !== null ? { after } : {}),
      contentKeyed: true, ...over,
    };
    if (payload['contentKeyed'] === undefined) delete payload['contentKeyed'];
    return payload;
  }

  /**
   * An items post with one new item. `eventHasNoAfter`: the ledger writes no `after` on the
   * event though the edge sent one (what it does when the receipt is another seat's, or one a
   * restore lost); the entry keeps the `after` the edge sent.
   */
  item(n: number, kind: string, o: { payload?: Over; lost?: boolean; eventHasNoAfter?: boolean; receipt?: Over; answer?: Over } = {}): PostDraft {
    return this.request('/v1/items', (after) => {
      this.s.tick();
      const payload = this.itemPayload(n, kind, o.eventHasNoAfter === true ? null : after, o.payload);
      this.observedAt.set(n, payload['receivedAt'] as string);
      this.s.push({ ...this.seatEv(), type: 'item.observed', at: payload['receivedAt'] as string, idempotency_key: itemKeyOf(n), payload, content_hash: h(`item cipher ${n}`) });
      return {
        // The entry as an edge makes it: core's own function, from the digest object it sends (here: the clear payload, with
        // lists of the lengths the payload counts).
        entries: [witnessItemEntry(sentOf(payload), nonceOf(n), after)],
        acks: [{ ack: 'recorded', status: 'new', itemId: wItemOf(n), observation: 1 }],
      };
    }, o);
  }

  /** A rulings post with one ruling on item n, as an honest ledger answers it: silent exactly when eligible and drawn. */
  ruling(n: number, decisionType: string, o: { ruling?: Over; verdict?: Over; card?: boolean; lost?: boolean } = {}): { row: PostDraft; silent: boolean } {
    const kind = decisionType.split('.')[1]!;
    let silent = false;
    const row = this.request('/v1/rulings', () => {
      // One `type.created` per decision type in the log, whoever wrote the first ruling of it.
      if (!this.types.has(decisionType) && !this.s.recs.some((x) => x.type === 'type.created' && x.payload['decisionType'] === decisionType)) {
        this.types.add(decisionType);
        this.s.push({ ...plane, type: 'type.created', actor_id: 'plane:rulings', at: at(this.s.t), idempotency_key: `type:${decisionType}`, payload: { decisionType, state: 'shadow' } });
      }
      const rulingAt = this.s.tick();
      const payload = { rulingId: wRidOf(n), itemId: wItemOf(n), observation: 1, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9,
        contentHash: contentOf(n), tupleHash: TH, edgeChecks: [] as string[], hasDraft: false, seatId: this.seat, ...o.ruling };
      this.s.push({ ...this.seatEv(), type: 'ruling.recorded', at: rulingAt, idempotency_key: idem.ruling(wItemOf(n), 1, contentOf(n), TH), payload, content_hash: h(`ruling cipher ${n}`) });
      silent = this.s.epoch > 0 && isDrawn(drawU(this.s.seed, wRidOf(n)), this.s.rate) && eligible({
        answer: payload.answer, action: actionOf(decisionType), edgeChecks: payload.edgeChecks.length, held: false, inView: false, killSwitch: this.s.killSwitch, planted: false,
        observedAt: this.observedAt.get(n)!, rulingAt, listed: this.s.listed, anchored: true, outcomes: kindOutcomeSpec(MANIFEST, kind),
      }).eligible;
      const verdict = (over: Over): EventRecord => ({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: rulingAt, idempotency_key: idem.verdict(wRidOf(n) as never),
        payload: { rulingId: wRidOf(n), verdict: 'card', reason: 'shadow', showsRuling: true, ...over } });
      if (silent) {
        this.s.push({ ...plane, type: 'check.drawn', actor_id: 'plane:sampler', at: rulingAt, idempotency_key: idem.checkDrawn(wRidOf(n)),
          payload: { rulingId: wRidOf(n), itemId: wItemOf(n), decisionType, epoch: this.s.epoch, reasons: ['silent'], dueAt: noReplyDueOf(rulingAt, DUE_DAYS[kind]!)! } });
        this.s.push(verdict({ verdict: 'silent', reason: 'spot-check', showsRuling: false, ...o.verdict }));
      } else {
        this.s.push(verdict(o.verdict ?? {}));
        if (o.card !== false) this.card(n, kind);
      }
      return {
        entries: [{ type: 'ruling', digest: witnessRulingDigest(payload), itemId: wItemOf(n), observation: 1, rulingId: wRidOf(n), contentHash: contentOf(n), tupleHash: TH, decisionType, answer: payload.answer, edgeChecks: payload.edgeChecks }],
        acks: [{ ack: 'recorded', status: 'recorded', rulingId: wRidOf(n) }],
      };
    }, o);
    return { row, silent };
  }

  /** Item n sent and ruled: two requests, as a sweep makes them. */
  rule(n: number, decisionType: string, o: { item?: Over; ruling?: Over } = {}): { silent: boolean } {
    this.item(n, decisionType.split('.')[1]!, { ...(o.item ? { payload: o.item } : {}) });
    return this.ruling(n, decisionType, { ...(o.ruling ? { ruling: o.ruling } : {}) });
  }

  card(n: number, kind: string, over: Over = {}, k = 1): EventRecord {
    return this.s.push({ ...plane, type: 'card.opened', actor_id: 'plane:cards', at: this.s.tick(), idempotency_key: idem.cardOpened(wItemOf(n), k),
      payload: { cardId: wCardOf(n, k), itemId: wItemOf(n), n: k, kind, rulingId: wRidOf(n), held: false, holdId: null, dueAt: at(this.s.t + 14 * DAY), ...over } });
  }

  reread(n: number, pick: string, k = 1): EventRecord {
    return this.s.push({ ...personEv, type: 'check.reread', at: this.s.tick(), idempotency_key: idem.checkReread(wRidOf(n)), payload: { cardId: wCardOf(n, k), itemId: wItemOf(n), rulingId: wRidOf(n), pick } });
  }

  /** An outcomes post with one outcome of item n's ruling. */
  outcome(n: number, outcome: string, basis: string, outcomeActions: string[], over: Over = {}, o: { lost?: boolean } = {}): PostDraft {
    return this.request('/v1/outcomes', () => {
      const observedAt = this.s.tick();
      const payload = { itemId: wItemOf(n), rulingId: wRidOf(n), outcome, basis, outcomeActions, observedAt, seatId: this.seat, ...over } as Record<string, unknown>;
      this.s.push({ ...this.seatEv(), type: 'outcome.observed', at: observedAt, idempotency_key: idem.outcome(wRidOf(n), outcome, basis), content_hash: null, payload });
      const digest = witnessOutcomeDigest(payload as never);
      return {
        entries: [{ type: 'outcome', digest, itemId: wItemOf(n), rulingId: wRidOf(n), outcome: payload['outcome'] as string, basis: payload['basis'] as string, observedAt: payload['observedAt'] as string,
          ...(payload['draftClass'] !== undefined ? { draftClass: payload['draftClass'] as string } : {}), ...(payload['distancePct'] !== undefined ? { distancePct: payload['distancePct'] as number } : {}) }],
        acks: [{ ack: 'recorded', status: 'recorded' }],
      };
    }, o);
  }

  /** A holds post with one hold on item n. */
  hold(n: number, reason: 'instruction' | 'trigger' = 'trigger'): PostDraft {
    return this.request('/v1/holds', () => {
      const payload = { holdId: `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`, itemId: wItemOf(n), reason, raisedBy: this.seat };
      this.s.push({ ...this.seatEv(), type: 'hold.raised', at: this.s.tick(), idempotency_key: idem.hold(wItemOf(n), 1), payload, content_hash: h(`hold cipher ${n}`) });
      return { entries: [{ type: 'hold', digest: witnessHoldDigest(payload), itemId: wItemOf(n), reason }], acks: [{ ack: 'recorded', status: 'raised' }] };
    });
  }

  /** A replays post: a baseline replay's report of counts (14 of 20) for `dm` under the story's tuple, dated a day after the story stands. */
  replay(k = 1, over: Over = {}): PostDraft {
    return this.request('/v1/replays', () => {
      this.s.tick(DAY);
      const runId = `9a9b9c9d-1e2f-4a3b-8c4d-${String(k).padStart(12, '0')}`;
      const payload = { runId, channel: 'linkedin', kind: 'dm', manifestHash: MANIFEST_HASH, tupleHash: TH, items: 20, agreeAB: 14, agreePersonA: 12, agreePersonB: 13, personReplied: 15,
        started: 20, incomplete: 0, flagged: 0, oneSided: 0, at: at(this.s.t), seatId: this.seat, ...over } as Record<string, unknown>;
      this.s.push({ ...this.seatEv(), type: 'replay.run', at: this.s.tick(), idempotency_key: idem.replay(runId), payload, content_hash: null });
      return { entries: [{ type: 'replay', digest: witnessReplayDigest(payload as never), runId }], acks: [{ ack: 'recorded', status: 'recorded' }] };
    });
  }
}

/** A record a forger may edit. */
export type Rec = { -readonly [K in keyof EventRecord]: EventRecord[K] };
/** An event as the record it was appended as (no `seq`, no hashes). */
export const recordOf = (e: ChainedEvent): Rec => ({
  person_id: e.person_id, type: e.type, actor_kind: e.actor_kind, actor_id: e.actor_id, at: e.at, idempotency_key: e.idempotency_key, payload: structuredClone(e.payload), content_hash: e.content_hash,
});

/**
 * A log written again by a party able to hash it: `change` edits the records (in place, or
 * by returning another list), and every hash after a change follows. A receipt IS a hash, so
 * every receipt after a change is another receipt: `moved` says which became which. An
 * `item.observed` names the receipt it was sent after and a `receipt.issued` may name one
 * the log lost; a ledger that wants its log to fold renames those too, so this does.
 */
export function relinked(personId: string, events: readonly ChainedEvent[], change: (recs: Rec[]) => Rec[] | void): { events: ChainedEvent[]; moved: Map<string, string> } {
  const was = new WeakMap<Rec, string>();
  const recs = events.map((e) => { const r = recordOf(e); was.set(r, e.hash); return r; });
  const out = change(recs) ?? recs;
  const moved = new Map<string, string>();
  let prev: string = genesisHash(personId);
  const chained = out.map((r, i) => {
    for (const k of ['after', 'unknownAfter']) {
      const named = r.payload[k];
      if (typeof named === 'string' && moved.has(named)) r.payload[k] = moved.get(named)!;
    }
    const e = link(prev as Hex256, r, i + 1);
    prev = e.hash;
    const old = was.get(r);
    if (old !== undefined && r.type === 'receipt.issued') moved.set(old, e.hash);
    return e;
  });
  return { events: chained, moved };
}

/**
 * FORGED LATER: the ledger changes its log after the edge was given its receipts. The
 * edge's file is what it was, so every receipt after the change is missing from the log.
 */
export function forgedLater(personId: string, events: readonly ChainedEvent[], change: (recs: Rec[]) => Rec[] | void): ChainedEvent[] {
  return relinked(personId, events, change).events;
}

/**
 * FORGED AT WRITE TIME: the ledger wrote these events INSTEAD of the honest ones and gave
 * the edge its receipts over them. So the edge holds the receipts of the forged log, beside
 * what it really sent: its file is the honest file with each receipt renamed to the one the
 * forged log gives that request, and each item's digest made again over the same sent facts
 * and the renamed `after` (the edge computes it from the receipt it holds). Nothing else of
 * the file changes: what the edge SENT is what the honest log holds.
 */
export function forgedAtWrite(personId: string, events: readonly ChainedEvent[], file: ReceiptsFile, change: (recs: Rec[]) => Rec[] | void): { events: ChainedEvent[]; file: ReceiptsFile } {
  const { events: forged, moved } = relinked(personId, events, change);
  const now = (hash: string | null) => (hash === null ? null : moved.get(hash) ?? hash);
  const observed = events.filter((e) => e.type === 'item.observed');
  const drafts: Draft[] = file.rows.map((row): Draft => {
    if (row.kind === 'gap') { const { n: _n, link: _l, ackLink: _k, ...rest } = row; return { ...rest, lastReceipt: now(rest.lastReceipt) }; }
    if (row.kind === 'restore') { const { n: _n, link: _l, ackLink: _k, ...rest } = row; return { ...rest, lost: now(rest.lost), lastHeld: now(rest.lastHeld) }; }
    if (row.kind === 'retired' || row.kind === 'earlier-record' || row.kind === 'plan') { const { n: _n, link: _l, ackLink: _k, ...rest } = row; return { ...rest, lastReceipt: now(rest.lastReceipt) }; }
    const { n: _n, link: _l, ackLink: _k, ...rest } = row;
    return {
      ...rest, sentAfter: now(rest.sentAfter), answer: rest.answer === null ? null : { ...rest.answer, receipt: now(rest.answer.receipt) },
      entries: rest.entries.map((e) => {
        if (e.type !== 'item' || e.after === null || !moved.has(e.after)) return e;
        const sent = observed.find((o) => witnessItemDigest(o.payload as never, e.nonce, e.after) === e.digest);
        return sent ? witnessItemEntry(sentOf(sent.payload), e.nonce, now(e.after)) : { ...e, after: now(e.after) };
      }),
    };
  });
  return { events: forged, file: receiptsFile(drafts, { personId: file.personId }) };
}

/** The rows of a file as drafts a test can edit and link again (`receiptsFile`). */
export function draftsOf(file: ReceiptsFile): Draft[] {
  return file.rows.map((row): Draft => { const { n: _n, link: _l, ackLink: _k, ...rest } = row; return structuredClone(rest); });
}
