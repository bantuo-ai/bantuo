import { createHash } from 'node:crypto';
import { genesisHash, link } from '../src/chain.ts';
import type { Hex256 } from '../src/hash.ts';
import { idem } from '../src/idempotency.ts';
import { rulingId, type ItemId } from '../src/ids.ts';
import type { ChainedEvent, EventRecord } from '../src/record.ts';
import { seedHash } from '../src/sampler.ts';
import { tsMicros } from '../src/outcome.ts';
import { MANIFEST_HASH, PERSON, SEAT, TUPLE_HASH } from './fixtures.ts';

/**
 * Builders for T4 P5 logs: several items, each ruled once, some drawn (silent), some shown.
 * Every value is made up; nothing here is from a real page.
 */

const h = (s: string) => createHash('sha256').update(s).digest('hex') as Hex256;
export const SEED = h('epoch 1 seed');
export const SEED_2 = h('epoch 2 seed');
/** The seed each epoch has in these logs, unless a test gives another: epoch N opens committing to epoch N + 1's (12/4, V4). */
export const seedOf = (epoch: number) => h(`epoch ${epoch} seed`);

/** The records chained exactly in the order given, whatever their times. */
export function chainAsGiven(recs: readonly EventRecord[]): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return recs.map((r, i) => { const ev = link(prev, r, i + 1); prev = ev.hash; return ev; });
}

/**
 * The records in the order of their times, then chained (12/4, V3: a log's times never go
 * back, and `foldAll` refuses one whose times do). The builders below date each event by its
 * kind (an item and its ruling at minute 2, an outcome days later), and a test lists them
 * item by item, so the list is not in time order. The sort is stable: events of one time keep
 * the order the test gave them. A test about the order itself uses `chainAsGiven`.
 */
export function chain(recs: readonly EventRecord[]): ChainedEvent[] {
  const timed = recs.map((r, i) => ({ r, i, t: tsMicros(r.at) }));
  timed.sort((x, y) => x.t - y.t || x.i - y.i);
  return chainAsGiven(timed.map((x) => x.r));
}

/** The sender of item n (D4): a hash, one per item unless a test says otherwise. */
/** A sender bucket (one byte, 2 hex characters): item `n`'s own, so different items have different senders up to 256. */
export const senderOf = (n: number) => (((n % 256) + 256) % 256).toString(16).padStart(2, '0');
export const itemOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as ItemId;
export const cardOf = (n: number) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const holdOf = (n: number) => `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const contentOf = (n: number) => h(`content of item ${n}`);
export const ridOf = (n: number) => rulingId(itemOf(n), 1, contentOf(n), TUPLE_HASH);

const plane = { person_id: PERSON, actor_kind: 'plane', content_hash: null } as const;
const person = { person_id: PERSON, actor_kind: 'person', actor_id: PERSON, content_hash: null } as const;
const seat = { person_id: PERSON, actor_kind: 'seat', actor_id: SEAT } as const;

/** `2026-12-07T09:00:00Z` plus minutes: a Monday, so an epoch opens on its boundary. */
export const at = (minutes: number) => new Date(Date.parse('2026-12-07T09:00:00Z') + minutes * 60_000).toISOString().replace('.000Z', 'Z');
export const day = 24 * 60;

export const ev = {
  seat: (): EventRecord => ({ ...plane, type: 'seat.created', actor_id: 'plane:exchange', at: at(0), idempotency_key: idem.seatCreated('jti-p5'),
    payload: { seatId: SEAT, scopes: ['items:write', 'rulings:write', 'holds:write', 'outcomes:write'], expiresAt: '2027-06-01T09:00:00Z' } }),
  type: (decisionType: string): EventRecord => ({ ...plane, type: 'type.created', actor_id: 'plane:items', at: at(0), idempotency_key: `type:${decisionType}`,
    payload: { decisionType, state: 'shadow' } }),
  item: (n: number, kind: string, t = at(1)): EventRecord => ({ ...seat, type: 'item.observed', at: t, idempotency_key: idem.item('linkedin', h(`ref ${n}`)),
    payload: { itemId: itemOf(n), channel: 'linkedin', kind, contentHash: contentOf(n), receivedAt: t, firstOfKind: false, personWritten: false,
      triggerHitCount: 0, spanCount: 1, seatId: SEAT, manifestHash: MANIFEST_HASH,
      // As a ledger with the sampler on writes an item (12/5, G1: a ruling on an item that does not say its manifest is listed
      // turns its whole week into misses), and with a sender for the kinds that adapt (D4: one case per sender).
      manifestListed: true, ...(kind === 'invite' || kind === 'follower' ? { patternFields: { sender: senderOf(n) } } : {}) }, content_hash: h(`item cipher ${n}`) }),
  ruling: (n: number, decisionType: string, over: Record<string, unknown> = {}, t = at(2)): EventRecord => ({ ...seat, type: 'ruling.recorded', at: t,
    idempotency_key: idem.ruling(itemOf(n), 1, contentOf(n), TUPLE_HASH),
    payload: { rulingId: ridOf(n), itemId: itemOf(n), observation: 1, decisionType, answer: 'settle', basisKind: 'quote', confidence: 0.9,
      contentHash: contentOf(n), tupleHash: TUPLE_HASH, edgeChecks: [], hasDraft: false, seatId: SEAT, ...over }, content_hash: h(`ruling cipher ${n}`) }),
  epochOpened: (epoch = 1, seed = SEED, silentPerMille = 100, t = at(0), nextSeed = seedOf(epoch + 1)): EventRecord => ({ ...plane, type: 'epoch.opened', actor_id: 'plane:sampler', at: t,
    idempotency_key: idem.epochOpened(epoch), payload: { epoch, seedHash: seedHash(seed, PERSON, epoch), nextSeedHash: seedHash(nextSeed, PERSON, epoch + 1), silentPerMille } }),
  epochClosed: (epoch = 1, seed = SEED, t = at(7 * day)): EventRecord => ({ ...plane, type: 'epoch.closed', actor_id: 'plane:sampler', at: t,
    idempotency_key: idem.epochClosed(epoch), payload: { epoch, seed } }),
  drawn: (n: number, decisionType: string, over: Record<string, unknown> = {}, t = at(2)): EventRecord => ({ ...plane, type: 'check.drawn', actor_id: 'plane:sampler', at: t,
    idempotency_key: idem.checkDrawn(ridOf(n)), payload: { rulingId: ridOf(n), itemId: itemOf(n), decisionType, epoch: 1, reasons: ['silent'], dueAt: at(3 * day), ...over } }),
  verdict: (n: number, over: Record<string, unknown> = {}, t = at(2)): EventRecord => ({ ...plane, type: 'verdict.issued', actor_id: 'plane:verdicts', at: t,
    idempotency_key: idem.verdict(ridOf(n) as never), payload: { rulingId: ridOf(n), verdict: 'card', reason: 'shadow', showsRuling: true, ...over } }),
  silentVerdict: (n: number): EventRecord => ev.verdict(n, { verdict: 'silent', reason: 'spot-check', showsRuling: false }),
  outcome: (n: number, outcome: string, basis: string, outcomeActions: string[], observedAt: string, over: Record<string, unknown> = {}): EventRecord => ({
    ...seat, type: 'outcome.observed', at: observedAt, idempotency_key: idem.outcome(ridOf(n), outcome, basis), content_hash: null,
    payload: { itemId: itemOf(n), rulingId: ridOf(n), outcome, basis, outcomeActions, observedAt, seatId: SEAT, ...over } }),
  cardOpened: (n: number, kind: string, over: Record<string, unknown> = {}, t = at(3)): EventRecord => ({ ...plane, type: 'card.opened', actor_id: 'plane:cards', at: t,
    idempotency_key: idem.cardOpened(itemOf(n), 1),
    payload: { cardId: cardOf(n), itemId: itemOf(n), n: 1, kind, rulingId: ridOf(n), held: false, holdId: null, dueAt: at(20 * day), ...over } }),
  acted: (n: number, action: string, answerAction: string | null, proposed: boolean | null, t = at(60)): EventRecord => ({ ...person, type: 'card.acted', at: t,
    idempotency_key: idem.cardActed(cardOf(n)), payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), action, answerAction, proposed } }),
  reread: (n: number, pick: string, t = at(6 * day)): EventRecord => ({ ...person, type: 'check.reread', at: t, idempotency_key: idem.checkReread(ridOf(n)),
    payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), pick } }),
  expired: (n: number, checkDropped: boolean, t = at(21 * day)): EventRecord => ({ ...plane, type: 'card.expired', actor_id: 'plane:cards', at: t,
    idempotency_key: idem.cardExpired(cardOf(n)), payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), checkDropped } }),
  declined: (n: number, t = at(6 * day)): EventRecord => ({ ...person, type: 'card.declined', at: t, idempotency_key: idem.cardDeclined(cardOf(n)),
    payload: { cardId: cardOf(n), itemId: itemOf(n) } }),
  /** Vocabulary version 7 (cutover gap C6): the person asks for card n's draft again, from a note (content). */
  redraftAsk: (n: number, version = 1, t = at(10), request = version): EventRecord => ({ ...person, type: 'draft.redraft_requested', at: t, idempotency_key: idem.redraftRequested(cardOf(n), request),
    payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), version, request }, content_hash: h(`redraft note cipher ${n} ${request}`) }),
  /** The seat's answer: `drafted` with content, anything else without. */
  redrafted: (n: number, version = 1, result = 'drafted', t = at(20), over: Record<string, unknown> = {}, request = version): EventRecord => ({ ...seat, type: 'draft.redrafted', at: t,
    idempotency_key: idem.redrafted(cardOf(n), request), content_hash: result === 'drafted' ? h(`redraft cipher ${n} ${request}`) : null,
    payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), version, request, result, seatId: SEAT, ...over } }),
  /** Vocabulary version 7 (cutover gap C7): the plane records the person's `edit`-th saved edit of card n's draft. Text (content) unless `as-written`. */
  edited: (n: number, edit = 1, version = 1, draftClass = 'edited', distancePct = 20, t = at(15)): EventRecord => ({ ...plane, type: 'draft.edited', actor_id: 'plane:queue', at: t,
    idempotency_key: idem.draftEdited(cardOf(n), edit), content_hash: draftClass === 'as-written' ? null : h(`edit cipher ${n} ${edit}`),
    payload: { cardId: cardOf(n), itemId: itemOf(n), rulingId: ridOf(n), version, edit, source: 'card', draftClass, distancePct } }),
  hold: (n: number, t = at(30)): EventRecord => ({ ...seat, type: 'hold.raised', at: t, idempotency_key: idem.hold(itemOf(n), 1),
    payload: { holdId: holdOf(n), itemId: itemOf(n), reason: 'instruction', raisedBy: SEAT }, content_hash: h(`hold cipher ${n}`) }),
};

export const DM_REPLY = 'linkedin.dm.reply';
export const DM_SKIP = 'linkedin.dm.skip';
export const INVITE_ACCEPT = 'linkedin.invite.accept';
export const INVITE_IGNORE = 'linkedin.invite.ignore';
export const FOLLOWER_FOLLOW = 'linkedin.follower.follow';

/** The seat, every type, and epoch 1 open at 100 per mille. */
export const head = (): EventRecord[] => [
  ev.seat(), ...[DM_REPLY, DM_SKIP, INVITE_ACCEPT, INVITE_IGNORE, FOLLOWER_FOLLOW].map(ev.type), ev.epochOpened(),
];

/** Item n of a decision type, ruled and drawn: a silent ruling. */
export const silent = (n: number, decisionType: string): EventRecord[] => [
  ev.item(n, decisionType.split('.')[1]!), ev.ruling(n, decisionType), ev.drawn(n, decisionType), ev.silentVerdict(n),
];

/** Item n ruled and shown on its card (opened). */
export const shown = (n: number, decisionType: string, verdictOver: Record<string, unknown> = {}): EventRecord[] => [
  ev.item(n, decisionType.split('.')[1]!), ev.ruling(n, decisionType), ev.verdict(n, verdictOver), ev.cardOpened(n, decisionType.split('.')[1]!),
];

/**
 * The week turns (12/4, V1 and V4): epoch 1 closes with its seed and epoch 2 opens at once,
 * both at the start of the second week. A check drawn in epoch 1 counts as a match or a miss
 * only after this.
 */
export const weekTurn = (): EventRecord[] => [ev.epochClosed(), ev.epochOpened(2, SEED_2, 100, at(7 * day))];

/**
 * The same story one epoch later (12/4, third round, R1): epoch 1 is never vouched for (its
 * seed is self-committed), so a story whose checks should COUNT is told in epoch 2. Epoch 1
 * opens a week before the story (rate 100, like the fixtures' epochs) and closes where the
 * story's own epoch opened; every epoch number in the story moves up by one, with the seeds
 * `seedOf` gives. Times do not change.
 */
export function vouched(recs: readonly EventRecord[]): EventRecord[] {
  const out: EventRecord[] = [];
  let first = true;
  for (const r of recs) {
    const n = r.payload['epoch'];
    if (typeof n !== 'number') { out.push(r); continue; }
    if (r.type === 'epoch.opened') {
      if (first) { out.push(ev.epochOpened(1, seedOf(1), r.payload['silentPerMille'] as number, at(-7 * day)), ev.epochClosed(1, seedOf(1), r.at)); first = false; }
      out.push(ev.epochOpened(n + 1, seedOf(n + 1), r.payload['silentPerMille'] as number, r.at));
    } else if (r.type === 'epoch.closed') out.push(ev.epochClosed(n + 1, seedOf(n + 1), r.at));
    else out.push({ ...r, payload: { ...r.payload, epoch: n + 1 } });
  }
  return out;
}

export const REPLIED = ['reply'];
export const NO_REPLY = ['skip', 'archive'];
export const ACCEPTED = ['accept'];
export const GONE = ['ignore'];
