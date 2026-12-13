/**
 * Proofs filters, shared by its three views (All, Projects, Issues).
 * Uses @loop/contract's shared predicates so Home, Proofs, Projects, server counts and the
 * warmed browser explorer always agree on every count and subset.
 */
import {
  aggregateProjectsFromChanges,
  filterChanges,
  verifiedSince,
  type IssueRow,
  type MetaDoc,
  type ProjectRow,
  type ReviewRow,
} from '@loop/contract';
import { href } from './canonical.ts';

export type View = 'proofs' | 'projects' | 'issues';
export type FilterKey = 'source' | 'project' | 'outcome' | 'claims' | 'kind' | 'verified';
export type Filters = Partial<Record<FilterKey, string>>;

export const VIEW_PATH: Record<View, string> = { proofs: '/proofs', projects: '/proofs/projects', issues: '/issues' };
export const FILTER_KEYS: FilterKey[] = ['source', 'project', 'outcome', 'claims', 'kind', 'verified'];
export const APPLY: Record<View, FilterKey[]> = {
  proofs: ['source', 'project', 'outcome', 'claims', 'verified'],
  projects: ['source', 'claims', 'verified'],
  issues: ['project', 'kind', 'verified'],
};
/** Filter groups each view's panel offers. */
export const PANEL: Record<View, FilterKey[]> = {
  proofs: ['source', 'project', 'outcome', 'verified'],
  projects: ['source', 'verified'],
  issues: ['project', 'kind', 'verified'],
};

export const OPTIONS: Record<Exclude<FilterKey, 'project'>, Array<[string, string]>> = {
  source: [
    ['pull-requests', 'Pull requests'],
    ['open-source', 'All open source'],
    ['synthetic', 'Synthetic'],
  ],
  outcome: [
    ['formal', 'Established'],
    ['observed', 'Observed'],
    ['refuted', 'Refuted'],
    ['open', 'Left open'],
    ['tests-missed', 'Existing tests missed it'],
    ['issues', 'Confirmed findings'],
  ],
  claims: [['any', 'With claims']],
  kind: [
    ['new', 'Newly introduced'],
    ['pre-existing', 'Pre-existing'],
  ],
  verified: [
    ['1d', 'Last day (UTC)'],
    ['7d', 'Last 7 days'],
    ['30d', 'Last 30 days'],
  ],
};
export const GROUP_LABEL: Record<FilterKey, string> = {
  source: 'Source',
  project: 'Project',
  outcome: 'Outcome',
  claims: 'Claims',
  kind: 'Kind of finding',
  verified: 'Checked',
};

export function readFilters(url: URL): Filters {
  const f: Filters = {};
  for (const k of FILTER_KEYS) {
    const v = url.searchParams.get(k);
    if (v) f[k] = v;
  }
  return f;
}

/** The current filters plus any other page parameters, as a flat record for href(). */
export function current(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) out[k] = v;
  return out;
}

export function filterReviews(rows: ReviewRow[], f: Filters, meta: MetaDoc): ReviewRow[] {
  return filterChanges(rows, f, meta.periods);
}

/**
 * Filter projects, recomputing per-project aggregates dynamically from matching review rows whenever
 * a subset filter (pull-requests, verified window, claims=any) is active.
 */
export function filterProjects(rows: ProjectRow[], f: Filters, reviews?: ReviewRow[], meta?: MetaDoc): ProjectRow[] {
  if (reviews && meta && (f.source === 'pull-requests' || f.verified || f.claims)) {
    const subset = filterChanges(reviews, { source: f.source, verified: f.verified, claims: f.claims }, meta.periods);
    const hrefMap = new Map(rows.map((p) => [p.key, p.href]));
    return aggregateProjectsFromChanges(subset, hrefMap);
  }
  return rows.filter((r) => !f.source || r.src === (f.source === 'synthetic' ? 'syn' : 'os'));
}

export function filterIssues(rows: IssueRow[], f: Filters, meta: MetaDoc): IssueRow[] {
  const from = verifiedSince(meta.periods, f.verified);
  return rows.filter((r) => {
    if (f.project && r.project !== f.project) return false;
    if (f.kind && r.kind !== f.kind) return false;
    if (from && (!r.confirmedAt || r.confirmedAt < from)) return false;
    return true;
  });
}

export interface Chip {
  label: string;
  /** The URL with this filter removed. */
  href: string;
  state: 'used' | 'unused' | 'highlighted';
}

export function chips(view: View, url: URL, f: Filters, projectName: (key: string) => string): Chip[] {
  const cur = current(url);
  delete cur.show;
  return FILTER_KEYS.filter((k) => f[k]).map((k) => {
    const v = f[k]!;
    const base = k === 'project' ? `Project: ${projectName(v)}` : (OPTIONS[k].find(([x]) => x === v)?.[1] ?? v);
    const state: Chip['state'] = view === 'projects' && k === 'project' ? 'highlighted' : APPLY[view].includes(k) ? 'used' : 'unused';
    return {
      label: base + (state === 'highlighted' ? ' · highlighted below' : state === 'unused' ? ' · not used here' : ''),
      href: href(VIEW_PATH[view], cur, { [k]: null }),
      state,
    };
  });
}

/** Row counts each view tab would show with these filters. */
export function viewCounts(f: Filters, meta: MetaDoc, reviews: ReviewRow[], projects: ProjectRow[], issues: IssueRow[]) {
  return {
    proofs: filterReviews(reviews, f, meta).length,
    projects: filterProjects(projects, f, reviews, meta).length,
    issues: filterIssues(issues, f, meta).length,
  };
}

export function countLabel(view: View, n: number): string {
  const noun = view === 'proofs' ? ['change', 'changes'] : view === 'projects' ? ['project', 'projects'] : ['finding', 'findings'];
  return `${n.toLocaleString('en-US')} ${n === 1 ? noun[0] : noun[1]}`;
}
