/**
 * Public browse projection and shared filter/aggregation predicates.
 * Shared across compiler, server routes (apps/site), and browser client (packages/client)
 * so every surface applies one identical predicate for pull requests, outcomes, claims and periods.
 */
import type { Day, Iso, Publication } from './records.ts';
import type { Doc, Period, PeriodWindow, ProjectRow } from './views.ts';
export type { Period };

export const OUTCOME_KEYS = ['established', 'observed', 'refuted', 'open'] as const;
export type OutcomeKey = (typeof OUTCOME_KEYS)[number];

export interface BrowseClaim {
  id: string;
  role?: string;
  statement: string;
  outcome: OutcomeKey;
  revisions?: { parent: string | null; fix: string | null };
  fromTitle?: true;
}

export interface BrowseChange {
  publication?: Publication;
  /** Stable URL-safe route key for /proofs/changes/<key>, independent of sort position. */
  key: string;
  id: string;
  src: 'os' | 'syn';
  /** True when the upstream change is explicitly an open-source pull request. */
  isPr: boolean;
  project: string;
  name: string;
  owner: string | null;
  ref: string;
  title: string;
  summary: string | null;
  assessments: string[];
  /** Repo-relative path to evidence folder, when available. */
  path: string;
  href: string;
  date: Day | null;
  outcomes: Record<string, number>;
  issues: number;
  missed: boolean;
  claims: BrowseClaim[];
}

export interface FeaturedStep {
  phase: string;
  title: string;
  detail: string;
  body: string;
}

export interface FeaturedProof {
  changeKey: string;
  changeId: string;
  project: string;
  name: string;
  owner: string | null;
  ref: string;
  date: Day | null;
  headline: string;
  question: string;
  /** Compact one-sentence conclusion for the Home card (fits above the fold on 390px phones). */
  lead?: string;
  summary: string;
  scopeTitle: string;
  scopeBody: string;
  diagramCaption: string;
  diagramKind: 'two-releases' | 'none';
  steps: FeaturedStep[];
  outcomes: Record<string, number>;
  totalClaims: number;
  href: string;
}

export interface BrowseSummary {
  tokensIn: number;
  tokensOut: number;
  cacheHitRatio: number;
  modelCalls: number;
  commits: number;
  jobs: number;
  changesVerified: number;
}

export interface BrowseProofsRollup {
  changes: number;
  withClaims: number;
  withoutClaims: number;
  openSource: number;
  synthetic: number;
  pullRequests: number;
  projects: { all: number; openSource: number; pullRequests: number; synthetic: number };
  outcomes: Record<string, number>;
  issues: number;
}

/** Single immutable public browse document per tenant and snapshot. */
export interface BrowseDoc extends Doc {
  tenant: string;
  asOf: Iso;
  started: Day;
  sourceSha: string | null;
  repository: string;
  periods: Record<Period, PeriodWindow>;
  summaries: Record<Period, BrowseSummary>;
  proofs: Record<Period, BrowseProofsRollup>;
  trends: {
    from: Day;
    to: Day;
    commitsLast7: number;
    modelCallsLast7: number;
    tokensInLast7: number;
    tokensOutLast7: number;
  };
  queue: {
    queued: number;
    families: number;
    activeTitle: string | null;
    asOf: Iso;
  };
  featured: FeaturedProof | null;
  changes: BrowseChange[];
}

export interface HomeRecentItem {
  key: string;
  id: string;
  project: string;
  name: string;
  owner: string | null;
  ref: string;
  title: string;
  date: Day | null;
  outcomes: Record<string, number>;
  claims: number;
  issues: number;
  src: 'os' | 'syn';
  isPr: boolean;
}

/** Compact home selection document so Home SSR needs no 685-row review document. */
export interface HomeDoc extends Doc {
  featured: FeaturedProof | null;
  recent: HomeRecentItem[];
}

// ---- shared predicates & helpers ---------------------------------------------------------------------

export interface FilterCriteria {
  source?: string;
  project?: string;
  outcome?: string;
  claims?: string;
  verified?: string;
  q?: string;
}

export interface FilterableChange {
  src: 'os' | 'syn';
  isPr: boolean;
  project: string;
  name?: string;
  owner?: string | null;
  ref?: string;
  title?: string;
  date: Day | null;
  outcomes: Record<string, number>;
  issues: number;
  missed: boolean;
}

/** Map canonical URL outcome query value to the underlying claim outcome key. */
export function outcomeFilterToKey(value: string | undefined): OutcomeKey | null {
  if (value === 'formal' || value === 'established') return 'established';
  if (value === 'observed') return 'observed';
  if (value === 'refuted') return 'refuted';
  if (value === 'open') return 'open';
  return null;
}

export function outcomeKeyToFilter(key: OutcomeKey): string {
  return key === 'established' ? 'formal' : key;
}

export function periodToVerified(period: Period): '1d' | '7d' | '30d' | null {
  if (period === 'day') return '1d';
  if (period === 'week') return '7d';
  if (period === 'month') return '30d';
  return null;
}

export function verifiedSince(periods: Record<Period, PeriodWindow>, verified: string | undefined): Day | null {
  if (verified === '1d') return periods.day.from;
  if (verified === '7d') return periods.week.from;
  if (verified === '30d') return periods.month.from;
  return null;
}

export function totalClaims(outcomes: Record<string, number>): number {
  return (outcomes.established ?? 0) + (outcomes.observed ?? 0) + (outcomes.refuted ?? 0) + (outcomes.open ?? 0);
}

export function hasClaims(outcomes: Record<string, number>): boolean {
  return totalClaims(outcomes) > 0;
}

/** Deterministic URL-safe slug for a change ID, independent of sort order. */
export function slugChangeId(id: string): string {
  return id
    .replace(/^(pr|commit):github\.com\//, '')
    .replace(/^example:/, 'example-')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 110);
}

export function matchesChangeFilter(row: FilterableChange, f: FilterCriteria, periods: Record<Period, PeriodWindow>): boolean {
  if (f.source === 'pull-requests') {
    if (!row.isPr) return false;
  } else if (f.source === 'open-source') {
    if (row.src !== 'os') return false;
  } else if (f.source === 'synthetic') {
    if (row.src !== 'syn') return false;
  }
  if (f.project && row.project !== f.project) return false;
  if (f.claims === 'any' && !hasClaims(row.outcomes)) return false;

  const ok = outcomeFilterToKey(f.outcome);
  if (ok) {
    if (!(row.outcomes[ok] ?? 0)) return false;
  } else if (f.outcome === 'tests-missed') {
    if (!row.missed) return false;
  } else if (f.outcome === 'issues') {
    if (!row.issues) return false;
  }

  const from = verifiedSince(periods, f.verified);
  if (from && (!row.date || row.date < from)) return false;

  if (f.q) {
    const needle = f.q.trim().toLowerCase();
    if (needle) {
      const hay = `${row.name ?? ''} ${row.project} ${row.owner ?? ''} ${row.ref ?? ''} ${row.title ?? ''}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
  }
  return true;
}

export function filterChanges<T extends FilterableChange>(rows: T[], f: FilterCriteria, periods: Record<Period, PeriodWindow>): T[] {
  return rows.filter((r) => matchesChangeFilter(r, f, periods));
}

/** Exact count of claims matching the active outcome filter across the given rows. */
export function matchedClaimsCount(rows: Array<{ outcomes: Record<string, number> }>, outcomeFilter: string | undefined): number {
  const key = outcomeFilterToKey(outcomeFilter);
  let sum = 0;
  for (const r of rows) sum += key ? (r.outcomes[key] ?? 0) : totalClaims(r.outcomes);
  return sum;
}

/** Recompute per-project aggregates dynamically from a filtered subset of change rows. */
export function aggregateProjectsFromChanges(
  rows: Array<FilterableChange & { name: string; owner: string | null; href?: string }>,
  baseHrefByKey?: Map<string, string>,
): ProjectRow[] {
  const agg = new Map<string, ProjectRow>();
  for (const r of rows) {
    let p = agg.get(r.project);
    if (!p) {
      p = {
        key: r.project,
        src: r.src,
        name: r.name,
        owner: r.owner,
        href: baseHrefByKey?.get(r.project) ?? r.href ?? '',
        changes: 0,
        claims: 0,
        outcomes: { established: 0, observed: 0, refuted: 0, open: 0 },
        issues: 0,
        lastVerified: null,
      };
      agg.set(r.project, p);
    }
    p.changes += 1;
    p.claims += totalClaims(r.outcomes);
    for (const k of OUTCOME_KEYS) p.outcomes[k] = (p.outcomes[k] ?? 0) + (r.outcomes[k] ?? 0);
    p.issues += r.issues;
    if (r.date && (!p.lastVerified || r.date > p.lastVerified)) p.lastVerified = r.date;
  }
  return [...agg.values()].sort(
    (a, b) => (a.src === b.src ? 0 : a.src === 'os' ? -1 : 1) || b.changes - a.changes || b.claims - a.claims || a.name.localeCompare(b.name),
  );
}
