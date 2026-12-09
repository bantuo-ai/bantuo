import { describe, expect, it } from 'vitest';
import { genesisHash, link } from '../src/chain.ts';
import { vocabularyVersionOf } from '../src/events.ts';
import { foldAll, rulingIsShown } from '../src/folds/index.ts';
import { idem } from '../src/idempotency.ts';
import type { ChainedEvent, EventRecord } from '../src/record.ts';
import { canonicalize } from '../src/canonical.ts';
import {
  CAPS, kindCardSpec, kindQueueSpec, manifestDecisionTypes, manifestHash, PackKind, PackManifest, PackMark,
} from '../src/wire.ts';
import { CARD, ITEM, MANIFEST, MANIFEST_HASH, PERSON, RULING, story, t3Story } from './fixtures.ts';

/**
 * T4 P4 in core: the manifest's card shape and marks (0.3.0), and the shown card in the
 * folds. A shown card is recorded by the verdict (`showsRuling: true`), a field every
 * verdict has always carried, so no payload changed shape.
 */

function chain(recs: EventRecord[]): ChainedEvent[] {
  let prev = genesisHash(PERSON);
  return recs.map((r, i) => { const ev = link(prev, r, i + 1); prev = ev.hash; return ev; });
}

const KIND = {
  kind: 'dm', actions: [{ action: 'reply', class: 'never' }, { action: 'skip', class: 'never' }],
  answers: [{ answer: 'reply', action: 'reply' }, { answer: 'need-more' }], dueDays: 3,
  card: 'draft', marks: [{ mark: 'replied', label: 'I replied', action: 'reply' }, { mark: 'other', label: 'Something else' }],
};
const withKind = (k: unknown): unknown => ({ id: 'pack-x', version: '0.3.0', channel: 'linkedin', extractorVersion: '0.1.0', kinds: [k] });

describe('the manifest: a kind\'s card shape and marks', () => {
  it('a kind may declare `card` and `marks`; a mark may name one of the kind\'s actions, or none', () => {
    const m = PackManifest.parse(withKind(KIND));
    expect(kindCardSpec(m, 'dm')).toEqual({ card: 'draft', marks: [{ mark: 'replied', label: 'I replied', action: 'reply' }, { mark: 'other', label: 'Something else' }] });
    expect(kindCardSpec(m, 'invite')).toBeNull();
    expect(PackKind.safeParse({ ...KIND, card: 'recommendation' }).success).toBe(true);
  });

  it.each([
    ['a card shape without marks', { ...KIND, marks: undefined }],
    ['marks without a card shape', { ...KIND, card: undefined }],
    ['an unknown shape', { ...KIND, card: 'blind' }],
    ['a mark naming an action the kind does not list', { ...KIND, marks: [{ mark: 'liked', label: 'Liked', action: 'like' }] }],
    ['a mark listed twice', { ...KIND, marks: [KIND.marks[0], KIND.marks[0]] }],
    ['no marks at all', { ...KIND, marks: [] }],
    [`more than ${CAPS.marksPerKind} marks`, { ...KIND, marks: Array.from({ length: CAPS.marksPerKind + 1 }, (_, i) => ({ mark: `m${i}`, label: `M ${i}` })) }],
    ['an unknown field on a mark', { ...KIND, marks: [{ mark: 'replied', label: 'I replied', href: 'https://x.example' }] }],
  ])('refuses %s', (_, k) => {
    expect(PackKind.safeParse(JSON.parse(JSON.stringify(k))).success).toBe(false);
  });

  it.each([
    ['empty', ''], ['over the cap', 'x'.repeat(CAPS.markLabel + 1)], ['a bidi override', 'I \u202Ereplied'], ['a zero-width space', 'I\u200Breplied'],
    ['a newline', 'I\nreplied'], ['a leading space', ' I replied'], ['two spaces', 'I  replied'], ['an invisible filler', 'I\u3164replied'],
  ])('a mark label is one line of plain display text: %s is refused', (_, label) => {
    expect(PackMark.safeParse({ mark: 'replied', label }).success).toBe(false);
  });

  it('a manifest that declares neither is exactly what it was: the same parse, the same hash, no card spec (so its cards stay blind)', () => {
    const parsed = PackManifest.parse(MANIFEST);
    expect(canonicalize(parsed)).toBe(canonicalize(MANIFEST));
    expect(manifestHash(parsed)).toBe(MANIFEST_HASH);
    for (const k of MANIFEST.kinds) expect(kindCardSpec(parsed, k.kind)).toBeNull();
  });

  it('adding a card shape and marks changes the hash and nothing else: decision types, answers and due period are the same', () => {
    const { card: _c, marks: _m, ...old } = KIND;
    const before = PackManifest.parse(withKind(old));
    const after = PackManifest.parse(withKind(KIND));
    expect(manifestHash(after)).not.toBe(manifestHash(before));
    expect(manifestDecisionTypes(after)).toEqual(manifestDecisionTypes(before));
    expect(kindQueueSpec(after, 'dm')).toEqual(kindQueueSpec(before, 'dm'));
  });
});

// A shown story: the T1 story with its verdict showing the ruling, then the card, opened not held.
const shown = (showsRuling = true): EventRecord[] => story().slice(0, 5).map((r) => (r.type === 'verdict.issued' ? { ...r, payload: { ...r.payload, showsRuling } } : r));
const base = { person_id: PERSON, content_hash: null } as const;
const ids = { cardId: CARD, itemId: ITEM };
const opened: EventRecord = { ...base, type: 'card.opened', actor_kind: 'plane', actor_id: 'plane:cards', at: '2026-12-02T09:00:00Z',
  idempotency_key: idem.cardOpened(ITEM, 1), payload: { ...ids, n: 1, kind: 'invite', rulingId: RULING, held: false, holdId: null, dueAt: '2026-12-16T09:00:00Z' } };
const acted = (over: Record<string, unknown> = {}): EventRecord => ({ ...base, type: 'card.acted', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:13:00Z',
  idempotency_key: idem.cardActed(CARD), payload: { ...ids, rulingId: RULING, action: 'ignored', answerAction: 'ignore', proposed: true, ...over } });
const answered: EventRecord = { ...base, type: 'check.answered', actor_kind: 'person', actor_id: PERSON, at: '2026-12-02T09:11:00Z',
  idempotency_key: idem.checkAnswered(RULING), payload: { ...ids, rulingId: RULING, answer: 'ignore', answerAction: 'ignore', outcome: 'match' } };
const expired = (checkDropped: boolean): EventRecord => ({ ...base, type: 'card.expired', actor_kind: 'plane', actor_id: 'plane:cards', at: '2026-12-16T09:00:00Z',
  idempotency_key: idem.cardExpired(CARD), payload: { ...ids, rulingId: RULING, checkDropped } });

describe('the shown card in the folds: recorded by the verdict\'s showsRuling', () => {
  it('no fold row gained a field (an earlier export compares byte for byte), and its log is still a version-1 log', () => {
    expect(vocabularyVersionOf([...shown(), opened, acted()].map((r) => r.type))).toBe(1);
    const s = foldAll(chain([...shown(), opened, acted()]));
    expect(Object.keys(s.cards[CARD]!).sort()).toEqual(Object.keys(foldAll(chain(t3Story())).cards[CARD]!).sort());
    expect(Object.keys(s.verdicts[RULING]!).sort()).toEqual(['lastSeq', 'reason', 'rulingId', 'showsRuling', 'verdict']);
  });

  it('a shown card is marked done with no blind answer: the mark and its action are recorded, and no check exists', () => {
    const s = foldAll(chain([...shown(), opened, acted()]));
    expect(rulingIsShown(s, RULING)).toBe(true);
    expect(s.cards[CARD]).toMatchObject({ state: 'done', action: 'ignored' });
    expect(s.checks).toEqual({});
  });

  it('a mark that names no action is recorded with none, and `proposed` is then null', () => {
    expect(foldAll(chain([...shown(), opened, acted({ action: 'connected', answerAction: null, proposed: null })])).cards[CARD]!.action).toBe('connected');
    expect(() => foldAll(chain([...shown(), opened, acted({ action: 'connected', answerAction: null, proposed: true })]))).toThrow(/proposed/);
  });

  it('`proposed` is still recomputed: a mark other than the ruling\'s action is recorded as not proposed, and asks nothing', () => {
    expect(() => foldAll(chain([...shown(), opened, acted({ action: 'accepted', answerAction: 'accept', proposed: false })]))).not.toThrow();
    expect(() => foldAll(chain([...shown(), opened, acted({ action: 'accepted', answerAction: 'accept', proposed: true })]))).toThrow(/proposed/);
  });

  it('GUARD: a card whose verdict does NOT show its ruling still needs its blind answer first (T3, unchanged)', () => {
    expect(() => foldAll(chain([...shown(false), opened, acted()]))).toThrow(/before its blind answer/);
    expect(() => foldAll(chain([...shown(false), opened, answered, acted()]))).not.toThrow();
  });

  it('GUARD: a shown ruling takes no blind answer (a choice made with it in view is not a check)', () => {
    expect(() => foldAll(chain([...shown(), opened, answered]))).toThrow(/takes no blind answer/);
  });

  it('GUARD: a shown card\'s expiry drops no check; a blind card\'s still does', () => {
    expect(() => foldAll(chain([...shown(), opened, expired(false)]))).not.toThrow();
    expect(() => foldAll(chain([...shown(), opened, expired(true)]))).toThrow(/checkDropped/);
    expect(() => foldAll(chain([...shown(false), opened, expired(true)]))).not.toThrow();
    expect(() => foldAll(chain([...shown(false), opened, expired(false)]))).toThrow(/checkDropped/);
  });

  it('GUARD: a held verdict can never show its ruling', () => {
    const recs = story().slice(0, 5).map((r) => (r.type === 'verdict.issued' ? { ...r, payload: { ...r.payload, verdict: 'held', reason: 'hold', showsRuling: true } } : r));
    expect(() => foldAll(chain(recs))).toThrow(/held verdict cannot show/);
  });

  it('a shown card is never acted on while held', () => {
    const hold = story()[5]!;
    const held: EventRecord = { ...base, type: 'card.updated', actor_kind: 'plane', actor_id: 'plane:cards', at: '2026-12-02T09:00:01Z',
      idempotency_key: idem.cardUpdated(CARD, 1), payload: { ...ids, rulingId: RULING, held: true, holdId: hold.payload['holdId'], reason: 'held' } };
    expect(() => foldAll(chain([...shown(), opened, hold, held, acted()]))).toThrow(/is held/);
  });

  it('every log written before T4 folds as it did: the T3 story is unchanged', () => {
    const s = foldAll(chain(t3Story()));
    expect(rulingIsShown(s, RULING)).toBe(false);
    expect(s.checks[RULING]).toMatchObject({ outcome: 'mismatch', pick: 'one-off' });
  });
});
