import { createHash } from 'node:crypto';
import {
  actionOf, checkRate, drawU, eligible, epochMayCloseAt, foldAll, genesisHash, idem, isDrawn, itemIdOf, kindOutcomeSpec, link, manifestHash, markActionsOf, measures, noReplyDueOf,
  rulingId, seedHash, tupleHash, vocabularyVersionOf,
  type ChainedEvent, type EventRecord, type Hex256, type ItemId, type PackManifest,
} from '@bantuo/core';

/**
 * T4 P5 exports for the verifier's tests, built from core alone. `Story` writes a log the
 * way an honest ledger does: a ruling is drawn exactly when it is eligible and its epoch's
 * seed draws it (core's `eligible`, `drawU`, `isDrawn`). A test then breaks one thing and
 * chains the events again, so the hash chain holds and only the check under test can object.
 * Every value is made up.
 */

export const PERSON = '3d6f1a2b-4c5d-4e6f-8a7b-9c0d1e2f3a4b';
export const SEAT = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
export const SEED_1 = h('epoch 1 seed');
export const SEED_2 = h('epoch 2 seed');
/**
 * The seed an epoch commits the NEXT epoch to when it opens (12/4, V4): epoch 1 (`SEED_1`)
 * commits to `SEED_2`; any other seed commits to a seed made from it.
 */
export const nextSeedOf = (seed: string): Hex256 => (seed === SEED_1 ? SEED_2 : h(`the seed after ${seed}`));
export const TH = tupleHash({ rules: [], model: 'claude-sonnet-5-5', promptHash: h('prompt'), extractorVersion: '0.1.0', harness: 'claude-code' });

/** A manifest that declares outcomes (0.4.0), as spec 3.4 lists them. */
export const MANIFEST: PackManifest = {
  id: 'linkedin', version: '0.4.0', channel: 'linkedin', extractorVersion: '0.1.0',
  kinds: [
    { kind: 'dm', actions: [{ action: 'reply', class: 'under-name' }, { action: 'skip', class: 'private' }, { action: 'archive', class: 'private' }],
      answers: [{ answer: 'reply', action: 'reply' }, { answer: 'skip', action: 'skip' }, { answer: 'archive', action: 'archive' }, { answer: 'need-more' }], dueDays: 3,
      outcomes: [{ outcome: 'replied', bases: ['list', 'thread'], actions: ['reply'] }, { outcome: 'no-reply', bases: ['list', 'thread'], actions: ['skip', 'archive'] }] },
    { kind: 'invite', actions: [{ action: 'accept', class: 'under-name' }, { action: 'ignore', class: 'never' }, { action: 'leave', class: 'private' }],
      answers: [{ answer: 'accept', action: 'accept' }, { answer: 'ignore', action: 'ignore' }, { answer: 'leave', action: 'leave' }, { answer: 'need-more' }], dueDays: 14,
      outcomes: [{ outcome: 'accepted', bases: ['connections'], actions: ['accept'] }, { outcome: 'gone', bases: ['connections'], actions: ['ignore'] }] },
    { kind: 'follower', actions: [{ action: 'follow', class: 'under-name' }], outcomes: [{ outcome: 'connected', bases: ['connections'], actions: [] }] },
  ],
};
export const MANIFEST_HASH = manifestHash(MANIFEST);
/** Each kind's due days, as the manifest above declares them (a follower declares none). */
export const DUE_DAYS: Record<string, number> = { dm: 3, invite: 14 };

export const DM_REPLY = 'linkedin.dm.reply';
export const DM_SKIP = 'linkedin.dm.skip';
export const INVITE_ACCEPT = 'linkedin.invite.accept';
export const INVITE_IGNORE = 'linkedin.invite.ignore';
export const INVITE_LEAVE = 'linkedin.invite.leave';

/** The key of item n's first observation, and the item's id: derived from that key, as the ledger derives it (12/4, V10; core's `itemIdOf`). */
export const itemKeyOf = (n: number) => idem.item('linkedin', h(`ref ${n}`));
export const itemOf = (n: number) => itemIdOf(PERSON, itemKeyOf(n));
export const cardOf = (n: number, k = 1) => `c${k}000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const holdOf = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const contentOf = (n: number) => h(`content of item ${n}`);
/** The sender of item n (D4): a hash, one per item. */
/** A sender bucket (one byte, 2 hex characters): item `n`'s own, so different items have different senders up to 256. */
export const senderOf = (n: number) => (((n % 256) + 256) % 256).toString(16).padStart(2, '0');
export const ridOf = (n: number) => rulingId(itemOf(n), 1, contentOf(n), TH);

/** `2026-12-07T09:00:00Z` (a Monday) plus minutes, in whole seconds. */
export const at = (minutes: number) => new Date(Date.parse('2026-12-07T09:00:00Z') + minutes * 60_000).toISOString().replace('.000Z', 'Z');
export const DAY = 24 * 60;

const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const person = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;
const seat = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT } as const;

type Over = Record<string, unknown>;

export class Story {
  recs: EventRecord[] = [];
  /** Minutes since the story began. */
  t = 0;
  epoch = 0;
  seed = '';
  /** The seed the open epoch committed the next one to. */
  next = '';
  /** When the open epoch opened. */
  openedAt = at(0);
  rate = 0;
  /** The ledger marks the manifest as listed on every item (`manifestListed`): what a ledger with the sampler on writes. */
  listed = true;
  /** The `mutuals` fact the ledger writes on every invite (`patternFields`); null: none, as a ledger with adaptation off. */
  mutuals: 'yes' | 'no' | null = 'yes';
  /**
   * D4 (12/5): the sender the ledger writes on every invite and follower. `each`: one sender
   * per item (the default: eight items are eight senders); a hash: that sender for every
   * item from here on; null: none.
   */
  sender: 'each' | Hex256 | null = 'each';
  /** GAP-193(e): a kill switch covering linkedin is on (the story pushed a `killswitch.on`): an honest ledger draws nothing and gives row 3. */
  killSwitch = false;
  private n = 0;
  private types = new Set<string>();

  constructor() {
    this.push({ ...plane, type: 'seat.created', actor_id: 'plane:exchange', at: at(0), idempotency_key: idem.seatCreated('jti-p5'),
      payload: { seatId: SEAT, scopes: ['items:write', 'rulings:write', 'holds:write', 'outcomes:write'], expiresAt: '2028-06-01T09:00:00Z' } });
  }

  push(r: EventRecord): EventRecord {
    this.recs.push(r);
    return r;
  }

  tick(minutes = 1): string {
    this.t += minutes;
    return at(this.t);
  }

  /**
   * Open the next epoch with `seed`, committing the one after it to `next` (12/4, V4). An
   * honest ledger opens epoch N + 1 with the seed epoch N committed to: after `open(SEED_1)`
   * that is `SEED_2`; in general `this.next`. `tick`: the minutes before the event (0 right
   * after a close: a close and the next opening are adjacent and share a time).
   */
  open(seed: string, rate = 200, o: { next?: string; tick?: number } = {}): this {
    this.epoch++;
    this.seed = seed;
    this.next = o.next ?? nextSeedOf(seed);
    this.rate = rate;
    this.openedAt = at(this.t + (o.tick ?? 1));
    this.push({ ...plane, type: 'epoch.opened', actor_id: 'plane:sampler', at: this.tick(o.tick ?? 1), idempotency_key: idem.epochOpened(this.epoch),
      payload: { epoch: this.epoch, seedHash: seedHash(seed, PERSON, this.epoch), nextSeedHash: seedHash(this.next, PERSON, this.epoch + 1), silentPerMille: rate } });
    return this;
  }

  /**
   * A first week before the story (12/4, third round, R1). Epoch 1 is never vouched for (its
   * seed is self-committed), so a story whose checks should COUNT is told from epoch 2 on.
   * Call it first: epoch 1 opened a week before the story begins (before the seat was
   * created; the ledger writes it) and closes where the story stands, committing the next
   * epoch to `next`. The story's own `open(next)` then opens epoch 2, at the same rate.
   * Times in the story do not change.
   */
  warm(next: string = SEED_1, rate = 200): this {
    const seed = h('warm-up seed');
    this.recs.unshift({ ...plane, type: 'epoch.opened', actor_id: 'plane:sampler', at: at(-7 * DAY), idempotency_key: idem.epochOpened(1),
      payload: { epoch: 1, seedHash: seedHash(seed, PERSON, 1), nextSeedHash: seedHash(next, PERSON, 2), silentPerMille: rate } });
    this.push({ ...plane, type: 'epoch.closed', actor_id: 'plane:sampler', at: at(this.t), idempotency_key: idem.epochClosed(1), payload: { epoch: 1, seed } });
    this.epoch = 1;
    this.next = next;
    this.rate = rate;
    return this;
  }

  /** The week turns, as an honest ledger writes it: seven days on, the open epoch closes with its seed and the next opens with the seed it was committed to. */
  turn(rate = this.rate): this {
    this.tick(7 * DAY);
    return this.close().open(this.next, rate);
  }

  abandon(reason = 'operator-stop'): this {
    this.push({ ...plane, type: 'epoch.abandoned', actor_id: 'plane:sampler', at: this.tick(), idempotency_key: idem.epochAbandoned(this.epoch), payload: { epoch: this.epoch, reason } });
    return this;
  }

  /**
   * Close the open epoch with its seed. An epoch closes only in a later week than it opened
   * in (12/4, V4), so the story first moves on, a day at a time, to the first day an honest
   * ledger could close it; `early` closes it where the story stands (a ledger trying seeds).
   */
  close(seed = this.seed, o: { early?: boolean } = {}): this {
    if (!o.early) while (!epochMayCloseAt(this.openedAt, at(this.t + 1))) this.t += DAY;
    this.push({ ...plane, type: 'epoch.closed', actor_id: 'plane:sampler', at: this.tick(), idempotency_key: idem.epochClosed(this.epoch), payload: { epoch: this.epoch, seed } });
    return this;
  }

  /** The next unused item number whose ruling the open epoch's seed draws (or does not). */
  pick(drawn: boolean): number {
    for (;;) {
      const n = ++this.n;
      if (isDrawn(drawU(this.seed, ridOf(n)), this.rate) === drawn) return n;
    }
  }

  /**
   * Item n observed and ruled, as an honest ledger writes it: silent (a draw and a silent
   * verdict) exactly when the ruling is eligible and the seed draws it; otherwise a verdict
   * that shows the ruling, and its card.
   */
  rule(n: number, decisionType: string, o: { item?: Over; ruling?: Over; verdict?: Over; lateMinutes?: number; card?: boolean } = {}): { silent: boolean } {
    const kind = decisionType.split('.')[1]!;
    if (!this.types.has(decisionType)) {
      this.types.add(decisionType);
      this.push({ ...plane, type: 'type.created', actor_id: 'plane:rulings', at: at(this.t), idempotency_key: `type:${decisionType}`, payload: { decisionType, state: 'shadow' } });
    }
    const observedAt = this.tick();
    this.push({ ...seat, type: 'item.observed', at: observedAt, idempotency_key: itemKeyOf(n),
      payload: { itemId: itemOf(n), channel: 'linkedin', kind, contentHash: contentOf(n), receivedAt: observedAt, firstOfKind: false, personWritten: false,
        triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH, ...(this.listed ? { manifestListed: true } : {}),
        // Piece F: an invite's pattern fact, as a ledger with adaptation on writes it (the card has a mutual line: `m1`).
        ...this.facts(n, kind), ...o.item }, content_hash: h(`item cipher ${n}`) });
    const rulingAt = this.tick(o.lateMinutes ?? 1);
    const ruling = { rulingId: ridOf(n), itemId: itemOf(n), observation: 1, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9,
      contentHash: contentOf(n), tupleHash: TH, edgeChecks: [] as string[], hasDraft: false, seatId: SEAT, ...o.ruling };
    this.push({ ...seat, type: 'ruling.recorded', at: rulingAt, idempotency_key: idem.ruling(itemOf(n), 1, contentOf(n), TH), payload: ruling, content_hash: h(`ruling cipher ${n}`) });
    const silent = this.epoch > 0 && isDrawn(drawU(this.seed, ridOf(n)), this.rate) && eligible({
      answer: ruling.answer, action: actionOf(decisionType), edgeChecks: ruling.edgeChecks.length, held: false, inView: false, killSwitch: this.killSwitch, planted: false,
      observedAt, rulingAt, listed: this.listed, anchored: true, outcomes: kindOutcomeSpec(MANIFEST, kind),
    }).eligible;
    if (silent) {
      this.push(this.drawn(n, decisionType, rulingAt));
      this.push(this.verdict(n, rulingAt, { verdict: 'silent', reason: 'spot-check', showsRuling: false, ...o.verdict }));
    } else {
      this.push(this.verdict(n, rulingAt, o.verdict));
      if (o.card !== false) this.card(n, kind);
    }
    return { silent };
  }

  /** The item's `patternFields` as the ledger writes them: an invite's `mutuals` and, for the kinds that adapt, its sender. Nothing when there is neither. */
  facts(n: number, kind: string): { patternFields?: { mutuals?: 'yes' | 'no'; sender?: string } } {
    if (kind !== 'invite' && kind !== 'follower') return {};
    const f = {
      ...(kind === 'invite' && this.mutuals !== null ? { mutuals: this.mutuals } : {}),
      ...(this.sender === null ? {} : { sender: this.sender === 'each' ? senderOf(n) : this.sender }),
    };
    return Object.keys(f).length > 0 ? { patternFields: f } : {};
  }

  drawn(n: number, decisionType: string, t: string, epoch = this.epoch): EventRecord {
    return { ...plane, type: 'check.drawn', actor_id: 'plane:sampler', at: t, idempotency_key: idem.checkDrawn(ridOf(n)),
      // The ruling's own due time: the draw is dated as its ruling is (`t`), plus the kind's due days (core's `noReplyDueOf`).
      payload: { rulingId: ridOf(n), itemId: itemOf(n), decisionType, epoch, reasons: ['silent'], dueAt: noReplyDueOf(t, DUE_DAYS[decisionType.split('.')[1]!]!)! } };
  }

  verdict(n: number, t: string, over: Over = {}): EventRecord {
    return { ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t, idempotency_key: idem.verdict(ridOf(n) as never),
      payload: { rulingId: ridOf(n), verdict: 'card', reason: 'shadow', showsRuling: true, ...over } };
  }

  card(n: number, kind: string, over: Over = {}, k = 1): EventRecord {
    return this.push({ ...plane, type: 'card.opened', actor_id: 'plane:cards', at: this.tick(), idempotency_key: idem.cardOpened(itemOf(n), k),
      payload: { cardId: cardOf(n, k), itemId: itemOf(n), n: k, kind, rulingId: ridOf(n), held: false, holdId: null, dueAt: at(this.t + 14 * DAY), ...over } });
  }

  outcome(n: number, outcome: string, basis: string, outcomeActions: string[], over: Over = {}): EventRecord {
    const observedAt = this.tick();
    return this.push({ ...seat, type: 'outcome.observed', at: observedAt, idempotency_key: idem.outcome(ridOf(n), outcome, basis), content_hash: null,
      payload: { itemId: itemOf(n), rulingId: ridOf(n), outcome, basis, outcomeActions, observedAt, seatId: SEAT, ...over } });
  }

  acted(n: number, action: string, answerAction: string | null, proposed: boolean | null, k = 1): EventRecord {
    return this.push({ ...person, type: 'card.acted', at: this.tick(), idempotency_key: idem.cardActed(cardOf(n, k)),
      payload: { cardId: cardOf(n, k), itemId: itemOf(n), rulingId: ridOf(n), action, answerAction, proposed } });
  }

  reread(n: number, pick: string, k = 1): EventRecord {
    return this.push({ ...person, type: 'check.reread', at: this.tick(), idempotency_key: idem.checkReread(ridOf(n)),
      payload: { cardId: cardOf(n, k), itemId: itemOf(n), rulingId: ridOf(n), pick } });
  }

  events(): ChainedEvent[] {
    return chain(this.recs);
  }
}

export function chain(recs: readonly EventRecord[]): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return recs.map((r, i) => { const e = link(prev, r, i + 1); prev = e.hash; return e; });
}

export interface Export3Options {
  vocabularyVersion?: number;
  manifests?: PackManifest[] | null;
  exportedAt?: string;
  measures?: unknown;
}

const minuteAfter = (ts: string) => new Date(Date.parse(ts) + 60_000).toISOString().replace('.000Z', 'Z');

/** The fold tables as the ledger writes them in format 3: the replays table (piece I), and the receipts and restores tables (vocabulary version 4), each only when it holds a row. */
export function folds3(events: ChainedEvent[]) {
  const { replays, receipts, restores, killSwitches, ...rest } = foldAll(events);
  return {
    ...rest, ...(Object.keys(replays).length > 0 ? { replays } : {}), ...(Object.keys(killSwitches).length > 0 ? { killSwitches } : {}),
    ...(Object.keys(receipts).length > 0 ? { receipts } : {}), ...(Object.keys(restores).length > 0 ? { restores } : {}),
  };
}

/** A format-3 export of these events with the folds core computes, and (unless told not to) the manifest. */
export function export3(events: ChainedEvent[], o: Export3Options = {}) {
  return {
    format: 'bantuo-export', formatVersion: 3, vocabularyVersion: o.vocabularyVersion ?? vocabularyVersionOf(events.map((e) => e.type)), chainVersion: 1,
    // By default the export is made a minute after its last event (12/4, V12: never before it; V1: an epoch still open two Mondays on is overdue).
    personId: PERSON, genesis: genesisHash(PERSON), exportedAt: o.exportedAt ?? minuteAfter(events.at(-1)?.at ?? at(0)),
    events, folds: folds3(events),
    ...(o.manifests === null ? {} : { manifests: o.manifests ?? [MANIFEST] }),
    ...(o.measures !== undefined ? { measures: o.measures } : {}),
  };
}

/** The counts an honest ledger would state for these events at `now`. */
/**
 * A rate as a file states it (D1, 12/5): both percentages, the counts they are made of, and
 * the standing core gives them. `over` forges one field.
 */
export function statedRate(tupleHash: string, matches: number, scored: number, floorAgreeAB = 14, floorItems = 20, over: Record<string, unknown> = {}) {
  const noisePct = (100 * floorAgreeAB) / floorItems;
  // D2 (12/5): `drawn` (default: the scored checks, nothing left unscored) and `unscored` may be given in `over`; so may the floor's runs
  // and its largest run (default: one run, the floor itself); the rest follows from core.
  const drawn = typeof over['drawn'] === 'number' ? over['drawn'] : scored;
  const unscored = typeof over['unscored'] === 'number' ? over['unscored'] : 0;
  const floorRuns = typeof over['floorRuns'] === 'number' ? over['floorRuns'] : 1;
  const floorLargestRun = typeof over['floorLargestRun'] === 'number' ? over['floorLargestRun'] : floorItems;
  const r = checkRate({ matches, misses: scored - matches, drawn, unscored }, { items: floorItems, agreeAB: floorAgreeAB, agreementPct: noisePct, runs: floorRuns, largestRun: floorLargestRun });
  return {
    channel: 'linkedin', kind: 'dm', tupleHash, ratePct: (100 * matches) / scored, noisePct, matches, scored, floorAgreeAB, floorItems, floorRuns, floorLargestRun, standing: r.shown ? r.standing : 'above-floor',
    drawn, unscored, headline: r.shown ? r.headline : true, lowerBoundStanding: r.shown ? r.lowerBound.standing : 'above-floor', ...over,
  };
}

export function statedMeasures(events: ChainedEvent[], now: string) {
  return { now, kinds: measures(foldAll(events), { now, markActions: markActionsOf(events) }) };
}

/**
 * The story most tests start from. Epoch 1 (closed): a silent `dm` reply that matched, a
 * silent invite that did not (its one-tap card answered), a shown `dm` with a reply, a shown
 * invite. Epoch 2 (open): one silent and one shown ruling, which no one can redraw yet.
 */
export function goodStory(): { s: Story; silentDm: number; silentInvite: number; shownDm: number; shownInvite: number; openSilent: number; openShown: number } {
  const s = new Story().open(SEED_1);
  const silentDm = s.pick(true);
  s.rule(silentDm, DM_REPLY, { ruling: { hasDraft: true } });
  const shownDm = s.pick(false);
  s.rule(shownDm, DM_REPLY, { ruling: { hasDraft: true } });
  const silentInvite = s.pick(true);
  s.rule(silentInvite, INVITE_IGNORE);
  const shownInvite = s.pick(false);
  s.rule(shownInvite, INVITE_ACCEPT);
  s.outcome(silentDm, 'replied', 'thread', ['reply'], { draftClass: 'edited', distancePct: 12 });
  s.outcome(shownDm, 'replied', 'thread', ['reply'], { draftClass: 'as-written', distancePct: 0 });
  s.outcome(silentInvite, 'accepted', 'connections', ['accept']);
  s.card(silentInvite, 'invite', { ask: 'deliberate' });
  s.reread(silentInvite, 'rule-wrong');
  s.acted(silentInvite, 'accepted', 'accept', false);
  s.outcome(shownInvite, 'accepted', 'connections', ['accept']);
  s.tick(7 * DAY);
  // The week turns: a close and the next opening are adjacent and share a time.
  s.close().open(SEED_2, 200, { tick: 0 });
  const openSilent = s.pick(true);
  s.rule(openSilent, DM_SKIP);
  const openShown = s.pick(false);
  s.rule(openShown, DM_SKIP);
  return { s, silentDm, silentInvite, shownDm, shownInvite, openSilent, openShown };
}
