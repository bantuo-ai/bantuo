import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { shownThreadReason, THREAD_REFUSAL_REASONS } from '../src/linkedin/index.ts';

// 12/13: the edge's summary prints a thread refusal's reason only when it is one of the
// parser's fixed sentences (or a role template with a known ARIA role). These tests keep the
// allowlist equal to the parser's literals, and show that a reason holding page content is
// never passed.

const SRC = readFileSync(fileURLToPath(new URL('../src/linkedin/layouts/thread-pane-2026-12s.ts', import.meta.url)), 'utf8');

/** The reason literals the parser gives, read from its source the way they are written (`no(code, '...')`, `reason: '...'`, `return '...'`). */
function parserReasonLiterals(): string[] {
  const parser = SRC.slice(0, SRC.indexOf('export const THREAD_REFUSAL_REASONS')) + SRC.slice(SRC.indexOf('export function shownThreadReason'));
  const out = new Set<string>();
  for (const line of parser.split('\n')) {
    if (!/\bno\(|reason: '|return '|\? '/.test(line)) continue;
    for (const m of line.matchAll(/'((?:[^'\\]|\\.)*)'/g)) if (m[1]!.includes(' ')) out.add(m[1]!.replace(/\\'/g, '\''));
  }
  return [...out];
}

describe('the thread refusal reasons the edge may print', () => {
  it('the allowlist is exactly the parser\'s fixed reason sentences (no drift either way)', () => {
    const lits = parserReasonLiterals();
    expect(lits.length).toBeGreaterThan(40);
    expect(new Set(lits)).toEqual(new Set(THREAD_REFUSAL_REASONS));
    // And the parser's only interpolated reason is the list's role template. (12/13: a message tolerates parts of any
    // role, so `a message with a <role> part` is no longer given; the allowlist still passes it for older run records.)
    expect([...SRC.matchAll(/`([^`]*\$\{[^`]*)`/g)].map((m) => m[1]).filter((t) => /^an? /.test(t!))).toEqual(['a ${k.role} element in the message list']);
  });

  it('passes every fixed sentence and a role template with a known role', () => {
    for (const r of THREAD_REFUSAL_REASONS) expect(shownThreadReason(r)).toBe(r);
    expect(shownThreadReason('a message with a table part')).toBe('a message with a table part');
    expect(shownThreadReason('a heading element in the message list')).toBe('a heading element in the message list');
  });

  it('withholds a reason that holds page content: a name, an address, message text, an unknown role', () => {
    for (const bad of [
      'a message from Ada Madeup-Example was not found',
      'https://www.linkedin.com/in/madeup-ada-t1/',
      'a message\'s text was not found in the pane\'s part of the page text: Sharing the outline',
      'a message with a Ada Madeup part',
      'a message with a https://x.example/ part',
      'a message with a xyzzy part',
      'a ada element in the message list',
      ' a message with no speaker link',
      'a message with no speaker link\n',
      '',
    ]) expect(shownThreadReason(bad)).toBeNull();
    expect(shownThreadReason(undefined)).toBeNull();
    expect(shownThreadReason(7)).toBeNull();
  });
});
