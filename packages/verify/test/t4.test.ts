import { describe, expect, it } from 'vitest';
import { canonicalize } from '@bantuo/core';
import { formatReport, VERIFIER_VERSION, verifyText } from '../src/report.ts';
import { chained, exportFile, exportFileV1, records, recordsT3, recordsWithHold } from './fixture.ts';
import { neverGotReceipt } from './no-receipts.ts';

/**
 * T4 P3.1: `ruling.recorded` may carry `hasContextNote` and `unsourcedMarks`. Both are
 * optional and no fold reads them, so the verifier's code is unchanged: an export made before
 * T4 verifies as it did, and one whose rulings carry the fields verifies too.
 */

const verify = (x: unknown) => verifyText(JSON.stringify(x), neverGotReceipt());
/** The same story, with the T4 fields on every ruling (as a plane writes them for a draft with a note and marks). */
const withT4 = (recs = recordsT3()) => recs.map((r) => (r.type === 'ruling.recorded'
  ? { ...r, payload: { ...r.payload, hasDraft: true, hasContextNote: true, unsourcedMarks: 2 } } : r));

describe('exports made before T4 still verify', () => {
  it.each([
    ['format 2 (T3)', () => exportFile(chained(recordsT3()))],
    ['format 2 (T1 story)', () => exportFile(chained(records()))],
    ['format 1 (T2)', () => exportFileV1(chained(recordsWithHold()))],
  ])('%s', (_, make) => {
    const x = make();
    for (const e of x.events) expect(Object.keys(e.payload)).not.toContain('hasContextNote');
    expect(verify(x).ok).toBe(true);
  });
});

describe('exports whose rulings carry the T4 fields', () => {
  it('pass checks 1 and 2', () => {
    const r = verify(exportFile(chained(withT4())));
    expect(r.ok).toBe(true);
  });

  it('the fields are under the chain: dropping or changing one fails check 1', () => {
    for (const change of [
      (p: Record<string, unknown>) => { const { hasContextNote: _h, ...rest } = p; return rest; },
      (p: Record<string, unknown>) => ({ ...p, unsourcedMarks: 0 }),
    ]) {
      const x = exportFile(chained(withT4()));
      const i = x.events.findIndex((e) => e.type === 'ruling.recorded');
      x.events[i] = { ...x.events[i]!, payload: change(x.events[i]!.payload) };
      const r = verify(x);
      expect(r.ok).toBe(false);
      expect(r.checks.find((c) => c.id === 1)).toMatchObject({ status: 'fail', seq: x.events[i]!.seq });
    }
  });

  it('they change no fold: the fold state is the same with and without them', () => {
    expect(canonicalize(exportFile(chained(withT4())).folds.rulings).replace(/"lastSeq":\d+/g, ''))
      .toBe(canonicalize(exportFile(chained(recordsT3())).folds.rulings).replace(/"lastSeq":\d+/g, ''));
  });

  it('a field in a form the vocabulary does not allow fails, by event', () => {
    for (const bad of [{ hasContextNote: false }, { unsourcedMarks: -1 }, { unsourcedMarks: 41 }, { contextNote: 'text in a payload' }]) {
      const recs = recordsT3().map((r) => (r.type === 'ruling.recorded' ? { ...r, payload: { ...r.payload, ...bad } } : r));
      // The chain itself is sound (the hashes cover the bad payload): it is check 2 that refuses the event.
      const x = { ...exportFile(chained(recordsT3())), events: chained(recs) };
      const r = verify(x);
      expect(r.checks.find((c) => c.id === 1)!.status, JSON.stringify(bad)).toBe('pass');
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('a payload key this verifier does not know (review of 12/3, L5)', () => {
  const withPayload = (over: Record<string, unknown>) => {
    const recs = recordsT3().map((r) => (r.type === 'ruling.recorded' ? { ...r, payload: { ...r.payload, ...over } } : r));
    return { ...exportFile(chained(recordsT3())), events: chained(recs) };
  };

  it('fails check 2 at the event, naming the key and never its value; the report says which verifier read it', () => {
    const x = withPayload({ draftLanguage: 'SECRET-VALUE-9x' });
    const seq = x.events.find((e) => e.type === 'ruling.recorded')!.seq;
    const r = verify(x);
    expect(r.ok).toBe(false);
    expect(r.verifier).toBe(VERIFIER_VERSION);
    expect(VERIFIER_VERSION).toBe('0.19.0');
    const c2 = r.checks.find((c) => c.id === 2)!;
    expect(c2).toMatchObject({ status: 'fail', seq });
    expect(c2.detail).toContain('BAD_PAYLOAD: ruling.recorded');
    expect(c2.detail).toContain('unrecognised key(s): draftLanguage');
    expect(c2.detail).toContain('newer version');
    const text = formatReport(r);
    expect(text).toContain(`bantuo-verify ${VERIFIER_VERSION}`);
    expect(text).toContain(`FAIL at seq ${seq}`);
    expect(text).toContain('draftLanguage');
    expect(text).not.toContain('SECRET-VALUE-9x');
    expect(JSON.stringify(r)).not.toContain('SECRET-VALUE-9x');
  });

  it('a key that is not a plain identifier is not printed', () => {
    const r = verify(withPayload({ 'x FAKE: every check passes': 1 }));
    expect(r.ok).toBe(false);
    const text = formatReport(r);
    expect(text).toContain('unrecognised key(s): <other>');
    expect(text).not.toContain('FAKE');
  });
});

describe('the event refuses what the wire refuses (review of 12/3, L6)', () => {
  it('marks counted on a ruling with no draft, or a note on a null answer, fail check 2', () => {
    for (const bad of [{ hasDraft: false, unsourcedMarks: 1 }, { answer: 'null', basisKind: null, hasDraft: false, hasContextNote: true }]) {
      const recs = recordsT3().map((r) => (r.type === 'ruling.recorded' ? { ...r, payload: { ...r.payload, ...bad } } : r));
      const r = verify({ ...exportFile(chained(recordsT3())), events: chained(recs) });
      expect(r.checks.find((c) => c.id === 1)!.status, JSON.stringify(bad)).toBe('pass');
      expect(r.checks.find((c) => c.id === 2)!.status, JSON.stringify(bad)).toBe('fail');
    }
  });
});
