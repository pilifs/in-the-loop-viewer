import { describe, expect, it } from 'vitest';
import { claimOutcome, exampleClaims, testsMissed, changeClaims } from '../src/verdicts.ts';
import type { RawChange, RawClaim, RawExample } from '../src/raw.ts';

const claim = (fix: { kind?: string | null; conclusion?: string | null }, role: string | null = 'Intent', parent?: typeof fix): RawClaim =>
  ({ id: 'q1', role, statement: 's', sides: { fix: { kind: fix.kind ?? null, conclusion: fix.conclusion ?? null }, ...(parent ? { parent: { kind: parent.kind ?? null, conclusion: parent.conclusion ?? null } } : {}) } }) as RawClaim;
const example = (over: Partial<RawExample>): RawExample =>
  ({ id: '001', path: 'p', title: 't', summary: '', origin: 'real-world', system: null, changeKind: null, verdict: null, verdictLabel: null, expectedVerdict: null, existingTestsPassed: null, addedAt: null, ...over }) as RawExample;

describe('the verdict rule', () => {
  it('judges the fix side', () => {
    expect(claimOutcome(claim({ conclusion: 'established' }))).toBe('established');
    expect(claimOutcome(claim({ conclusion: 'matched on every replayed input' }))).toBe('observed');
    expect(claimOutcome(claim({ conclusion: 'refuted by original JVM' }))).toBe('refuted');
    expect(claimOutcome(claim({ kind: 'qualified counterexample', conclusion: 'open' }))).toBe('refuted');
    expect(claimOutcome(claim({ conclusion: 'inconclusive' }))).toBe('open');
  });

  it('counts a matched remaining defect as refuted', () => {
    expect(claimOutcome(claim({ conclusion: 'matched' }, 'Remaining defect'))).toBe('refuted');
  });

  it('reads constructed examples from their verdict', () => {
    expect(exampleClaims(example({ origin: 'constructed', verdict: 'violation' })).map((c) => c.outcome)).toEqual(['refuted']);
    expect(exampleClaims(example({ origin: 'constructed', verdict: 'verified' })).map((c) => c.outcome)).toEqual(['established']);
  });

  it('reads real-world verdict labels', () => {
    expect(exampleClaims(example({ verdictLabel: '2/3 merged predictions matched' })).map((c) => c.outcome)).toEqual(['observed', 'observed', 'open']);
    expect(exampleClaims(example({ verdictLabel: '✓ ✓ ✗ ⚠' })).map((c) => c.outcome)).toEqual(['established', 'established', 'refuted', 'open']);
    expect(exampleClaims(example({ verdictLabel: 'not run' }))).toEqual([]);
  });

  it('marks tests missed only for a refuted change whose tests passed', () => {
    const change = { reviews: [], examples: [example({ origin: 'constructed', verdict: 'violation', existingTestsPassed: true })] } as unknown as RawChange;
    expect(testsMissed(change, changeClaims(change))).toBe(true);
    const passing = { reviews: [], examples: [example({ origin: 'constructed', verdict: 'verified', existingTestsPassed: true })] } as unknown as RawChange;
    expect(testsMissed(passing, changeClaims(passing))).toBe(false);
  });
});
