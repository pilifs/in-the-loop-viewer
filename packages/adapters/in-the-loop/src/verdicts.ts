/**
 * The verdict rule: how in-the-loop's published facts become its four outcome words. A published rule
 * applied to published facts (STRATEGY.md §4.5), kept here so it is versioned with the adapter.
 *
 * Canvas note n6 and the data plan: formal proof → established; matched runs → observed; violations,
 * matched Remaining defects, unexpected differences and JVM refutations → refuted; open → left open.
 *
 * A review claim is judged on its fix side (the merged revision, or the submitted one for an open
 * pull request), because the outcome is a statement about the change as it landed. The parent side is
 * where the bug is expected to reproduce, which is not a finding about the change.
 */
import type { RawChange, RawClaim, RawClaimSide, RawExample } from './raw.ts';

export type Outcome = 'established' | 'observed' | 'refuted' | 'open';
export const OUTCOMES: Outcome[] = ['established', 'observed', 'refuted', 'open'];

const REFUTED = new Set(['unexpected difference', 'refuted', 'refuted by original JVM', 'violation']);
const MATCHED = new Set(['matched', 'matched on every replayed input', 'observed only']);
const ESTABLISHED = new Set(['established']);

export function claimOutcome(claim: RawClaim): Outcome {
  // Never promote a parent-only observation to evidence for the fix.
  const side: RawClaimSide | undefined = claim.sides.fix;
  if (!side) return 'open';
  const conclusion = (side.conclusion ?? '').trim();
  const kind = (side.kind ?? '').trim();
  if (REFUTED.has(conclusion) || kind === 'qualified counterexample') return 'refuted';
  const defect = (claim.role ?? '').toLowerCase() === 'remaining defect';
  if (defect && MATCHED.has(conclusion)) return 'refuted';
  if (ESTABLISHED.has(conclusion)) return 'established';
  if (MATCHED.has(conclusion)) return 'observed';
  return 'open';
}

export interface DerivedClaim {
  id: string;
  role: string | null;
  statement: string;
  outcome: Outcome;
  revisions?: { parent: string | null; fix: string | null };
  fromTitle?: true;
}

/**
 * The claims of a change. When reviews exist, the newest review's statement of each claim id wins (a
 * reassessment re-registers its claims). Without reviews, the examples' verdicts stand in.
 */
export function changeClaims(change: RawChange): DerivedClaim[] {
  if (change.reviews.length) {
    const byId = new Map<string, DerivedClaim>();
    for (const review of change.reviews) {
      // reviews are oldest first, so a second assessment overwrites earlier verdicts for the same claim id
      // without inflating totals even if it evaluated a newer revision pair.
      const hasRev = !!(review.revisions.parent || review.revisions.fix);
      const revisions = hasRev ? { parent: review.revisions.parent, fix: review.revisions.fix } : undefined;
      for (const c of review.claims) {
        const key = c.id;
        byId.set(key, { id: c.id, role: c.role, statement: c.statement, outcome: claimOutcome(c), ...(revisions ? { revisions } : {}) });
      }
    }
    return [...byId.values()];
  }
  return change.examples.flatMap(exampleClaims);
}

/**
 * An example's outcomes. A constructed example has one claim: its verdict. An older real-world example
 * states its outcomes in its verdict label: "3/3 merged predictions matched" (observations), or
 * ✓ / ✗ / ⚠ marks (established, refuted, left open). A catalog entry that never ran has none.
 */
export function exampleClaims(ex: RawExample): DerivedClaim[] {
  const one = (outcome: Outcome, n = 1): DerivedClaim[] =>
    Array.from({ length: n }, (_, i) => ({ id: `${ex.id}.${outcome}.${i + 1}`, role: null, statement: ex.title, outcome, fromTitle: true as const }));
  if (ex.origin === 'constructed') {
    if (ex.verdict === 'violation') return one('refuted');
    if (ex.verdict === 'verified') return one('established');
    return one('open');
  }
  const label = ex.verdictLabel ?? '';
  if (/^not run/i.test(label)) return [];
  const m = label.match(/(\d+)\s*\/\s*(\d+)[^;]*?predictions? matched/i);
  if (m) {
    const matched = Number(m[1]);
    const total = Number(m[2]);
    return [...one('observed', matched), ...one('open', Math.max(0, total - matched))];
  }
  const est = (label.match(/✓/g) ?? []).length;
  const ref = (label.match(/✗/g) ?? []).length;
  const open = (label.match(/⚠/g) ?? []).length;
  if (est + ref + open === 0) return ex.verdict ? one(ex.verdict === 'violation' ? 'refuted' : ex.verdict === 'verified' ? 'established' : 'open') : one('open');
  return [...one('established', est), ...one('refuted', ref), ...one('open', open)];
}

/** Tests missed it: the project's own tests passed on a change a claim refuted. */
export function testsMissed(change: RawChange, claims: DerivedClaim[]): boolean {
  const refuted = claims.some((c) => c.outcome === 'refuted');
  return refuted && change.examples.some((x) => x.existingTestsPassed === true);
}
