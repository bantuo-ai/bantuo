import { describe, expect, it } from 'vitest';
import { eligible, type EligibilityInput, type Ruling } from '@bantuo/core';
import type { RawItem } from '@bantuo/packs';
import { boundSelfRows, SELF_CARDS_MAX, selfRowOnSkipList, type SelfRowsCtx } from '../src/selfrows.ts';
import { senderUnverified, validateRuling } from '../src/rule.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSkipList } from '../src/draft.ts';

// 12/11 fix round of #12253 (founder decision "bounded"): "You:" rows are carded only for a conversation Bantuo has never
// seen, after the first sweep, at most SELF_CARDS_MAX a sweep; and no settle stands on an item whose sender the list
// cannot tell, so the silent sampler can never draw one. Hand-built items; every name is made up.

const self = (ref: string, seen: string[] = []): RawItem => ({
  kind: 'dm', externalRef: ref, body: `Madeup ${ref}\n\nMar 3\n\nYou: thanks`, party: { name: `Madeup ${ref}` }, deepLink: 'https://www.linkedin.com/messaging/',
  personWritten: true, fields: { unread: 'no', 'last-speaker': 'self' }, seenUnder: [`conv-${ref}`, ...seen],
});
const other = (ref: string): RawItem => ({ kind: 'dm', externalRef: ref, body: `Madeup ${ref}\n\nMar 3\n\nHello`, party: { name: `Madeup ${ref}` }, deepLink: 'https://www.linkedin.com/messaging/', personWritten: true, fields: { unread: 'no', 'last-speaker': 'other' } });
const ctx = (o: Partial<SelfRowsCtx> & { storedRefs?: string[]; seenRefs?: string[] } = {}): SelfRowsCtx => ({
  stored: (r) => (o.storedRefs ?? []).includes(r), seen: (r) => (o.seenRefs ?? []).includes(r), unchanged: o.unchanged ?? (() => false),
  baselineDone: o.baselineDone ?? true, cardedSoFar: o.cardedSoFar ?? 0, ...(o.consoleSkip ? { consoleSkip: o.consoleSkip } : {}),
});

describe('boundSelfRows: which "You:" rows become cards', () => {
  it('GUARD: a conversation already stored (its own ref, or any ref it may be stored under), or remembered by the first sweep, is known: no card', () => {
    const r = boundSelfRows([self('a'), self('b'), self('c'), self('d')], ctx({ storedRefs: ['conv-a', 'b'], seenRefs: ['conv-c'] }));
    expect(r.items.map((i) => i.externalRef)).toEqual(['d']);
    expect([r.carded, r.known, r.baseline, r.overCap]).toEqual([1, 3, 0, 0]);
    // A card made in an earlier sweep passes through while unchanged (a touch, no new card).
    const touch = boundSelfRows([self('b')], ctx({ storedRefs: ['b'], unchanged: () => true }));
    expect([touch.items.length, touch.carded, touch.known]).toEqual([1, 0, 0]);
  });

  it('GUARD: the first sweep cards none: it counts and remembers each "You:" row of a conversation never seen', () => {
    const r = boundSelfRows([other('x'), self('a'), self('b')], ctx({ baselineDone: false }));
    expect(r.items.map((i) => i.externalRef)).toEqual(['x']);
    expect([r.carded, r.baseline]).toEqual([0, 2]);
    expect(r.remember).toEqual(['a', 'b']);
    // Known ones are known, baseline or not.
    expect(boundSelfRows([self('a')], ctx({ baselineDone: false, storedRefs: ['conv-a'] })).known).toBe(1);
  });

  it('GUARD: at most SELF_CARDS_MAX a sweep, counted across reads; the rest are over the cap and stay unstored', () => {
    expect(SELF_CARDS_MAX).toBe(3);
    const r = boundSelfRows([self('a'), self('b'), self('c'), self('d'), self('e')], ctx());
    expect(r.items.map((i) => i.externalRef)).toEqual(['a', 'b', 'c']);
    expect([r.carded, r.overCap]).toEqual([3, 2]);
    const later = boundSelfRows([self('f'), self('g')], ctx({ cardedSoFar: 2 }));
    expect([later.carded, later.overCap]).toEqual([1, 1]);
  });

  it('every other item passes untouched and comes first; "You:" rows kept come after them', () => {
    const r = boundSelfRows([self('a'), other('x'), other('y')], ctx());
    expect(r.items.map((i) => i.externalRef)).toEqual(['x', 'y', 'a']);
  });
});

describe('SENDER_UNVERIFIED: no settle stands on a "You:" row or a same-name row, so the silent sampler can never draw one', () => {
  const settle = { contentHash: 'a'.repeat(64), decisionType: 'linkedin.dm.reply', answer: 'settle', wouldBe: 'reply', basis: { kind: 'quote', span: { text: 'thanks', start: 27, end: 33 } }, reason: 'r', confidence: 0.9, tuple: {}, edgeChecks: [] } as unknown as Omit<Ruling, 'itemId'>;
  const body = 'Madeup Person\n\nMar 3\n\nYou: thanks';

  it('GUARD: the page fields that mark it, code-read only', () => {
    expect(senderUnverified({ unread: 'no', 'last-speaker': 'self' })).toBe(true);
    expect(senderUnverified({ unread: 'no', 'last-speaker': 'other', 'same-name': 'yes' })).toBe(true);
    for (const f of [undefined, {}, { 'last-speaker': 'other' }, { 'last-speaker': 'unknown', unread: 'yes' }, { summary: 'last-speaker self' }]) expect(senderUnverified(f)).toBe(false);
  });

  it('GUARD: such a settle becomes null with SENDER_UNVERIFIED; any other answer, or any other item, is untouched; and core\'s `eligible` refuses it', () => {
    const v = validateRuling(settle, body, [], true);
    expect([v.answer, v.edgeChecks]).toEqual(['null', ['SENDER_UNVERIFIED']]);
    expect(validateRuling(settle, body, [], false)).toBe(settle);
    const needs = { ...settle, answer: 'needs-you', basis: null } as unknown as Omit<Ruling, 'itemId'>;
    expect(validateRuling(needs, body, [], true)).toBe(needs);
    // The sampler's rule (the plane's and the verifier's check 3): every other fact set to drawable, this ruling is not.
    const facts = { planted: false, held: false, inView: false, killSwitch: false, rulingAt: '2026-12-11T10:00:00Z', observedAt: '2026-12-11T09:00:00Z', anchored: true, listed: true, action: 'reply', outcomes: [{ outcome: 'replied', bases: ['thread'], actions: ['reply'] }] };
    const drawable = { ...facts, answer: 'settle', edgeChecks: 0 } as unknown as EligibilityInput;
    expect(eligible(drawable).eligible).toBe(true);
    expect(eligible({ ...facts, answer: v.answer, edgeChecks: v.edgeChecks.length } as unknown as EligibilityInput)).toEqual({ eligible: false, reason: 'answer' });
  });
});


describe('12/12: the cutover skip file, for "You:" rows', () => {
  const withProfile = (ref: string, profileUrl: string): RawItem => ({ ...self(ref), party: { name: `Madeup ${ref}`, profileUrl } });

  it('GUARD: a row the skip file names is counted (console), never carded, and REMEMBERED (fix round of #12280), before the baseline and the cap', () => {
    const skip = (it: RawItem) => it.externalRef === 'b';
    const r = boundSelfRows([self('a'), self('b'), self('c')], ctx({ consoleSkip: skip }));
    expect(r.items.map((i) => i.externalRef)).toEqual(['a', 'c']);
    expect([r.carded, r.console, r.remember]).toEqual([2, 1, ['b']]);
    const first = boundSelfRows([self('a'), self('b')], ctx({ baselineDone: false, consoleSkip: skip }));
    // Remembering it changes neither the baseline count nor the baseline's own rows.
    expect([first.baseline, first.console, first.remember]).toEqual([1, 1, ['a', 'b']]);
    // Nor the cap: a skipped row takes no slot of the 3, and the rows over the cap are still not remembered.
    const capped = boundSelfRows([self('a'), self('b'), self('c'), self('d'), self('e')], ctx({ consoleSkip: skip }));
    expect([capped.carded, capped.overCap, capped.console, capped.remember]).toEqual([3, 1, 1, ['b']]);
    expect(capped.items.map((i) => i.externalRef)).toEqual(['a', 'c', 'd']);
    // Once remembered, the person leaving the file changes nothing: the row is known.
    const after = boundSelfRows([self('b')], ctx({ seenRefs: ['b'] }));
    expect([after.carded, after.known, after.console]).toEqual([0, 1, 0]);
    // A known conversation stays known (no card either way).
    expect(boundSelfRows([self('b')], ctx({ storedRefs: ['conv-b'], consoleSkip: skip })).known).toBe(1);
    // No skip file: nothing changes.
    expect(boundSelfRows([self('a'), self('b')], ctx()).console).toBe(0);
  });

  it('GUARD: matched as the draft skip matches: by profile where the row has one, else by name, with its normalisation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bantuo-selfskip-'));
    try {
      const f = join(dir, 'skip.json');
      writeFileSync(f, JSON.stringify({ profiles: ['MADEUP-PROFILED-1P'], names: ['madeup   named (He/Him)'] }));
      const list = loadSkipList(f)!;
      const on = (it: RawItem) => selfRowOnSkipList(list, it);
      expect(on(withProfile('profiled', 'https://www.linkedin.com/in/madeup-profiled-1p/'))).toBe(true);
      expect(on({ ...self('x'), party: { name: 'Madeup Named' } })).toBe(true);
      expect(on({ ...self('x'), party: { name: 'Madeup Named Too' } })).toBe(false);
      expect(on(withProfile('other', 'https://www.linkedin.com/in/madeup-other-2q/'))).toBe(false);
      const r = boundSelfRows([withProfile('profiled', 'https://www.linkedin.com/in/madeup-profiled-1p/'), self('y')], ctx({ consoleSkip: on }));
      expect([r.carded, r.console]).toEqual([1, 1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
