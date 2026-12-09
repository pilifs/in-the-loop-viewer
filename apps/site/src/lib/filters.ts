/**
 * Proofs filters, shared by its three views (All, Projects, Issues). Filters live in the URL and carry
 * across views; each view applies its own subset, and shows the others as dashed "not used here" chips.
 * A project carried into Projects highlights its row instead of filtering.
 */
import type { IssueRow, MetaDoc, ProjectRow, ReviewRow } from '@loop/contract';
import { href } from './canonical.ts';

export type View = 'proofs' | 'projects' | 'issues';
export type FilterKey = 'source' | 'project' | 'outcome' | 'kind' | 'verified';
export type Filters = Partial<Record<FilterKey, string>>;

export const VIEW_PATH: Record<View, string> = { proofs: '/proofs', projects: '/proofs/projects', issues: '/issues' };
export const FILTER_KEYS: FilterKey[] = ['source', 'project', 'outcome', 'kind', 'verified'];
export const APPLY: Record<View, FilterKey[]> = {
  proofs: ['source', 'project', 'outcome', 'verified'],
  projects: ['source'],
  issues: ['project', 'kind', 'verified'],
};
/** Filter groups each view's panel offers. */
export const PANEL: Record<View, FilterKey[]> = {
  proofs: ['source', 'project', 'outcome', 'verified'],
  projects: ['source'],
  issues: ['project', 'kind', 'verified'],
};

export const OPTIONS: Record<Exclude<FilterKey, 'project'>, Array<[string, string]>> = {
  source: [['open-source', 'Open source'], ['synthetic', 'Synthetic']],
  outcome: [['refuted', 'Has refuted claims'], ['formal', 'Formally established'], ['tests-missed', 'Existing tests missed it'], ['issues', 'Has issues found']],
  kind: [['new', 'Newly introduced'], ['pre-existing', 'Pre-existing']],
  verified: [['7d', 'Last 7 days'], ['30d', 'Last 30 days']],
};
export const GROUP_LABEL: Record<FilterKey, string> = { source: 'Source', project: 'Project', outcome: 'Outcome', kind: 'Kind of issue', verified: 'Verified' };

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

function since(meta: MetaDoc, verified: string | undefined): string | null {
  if (verified === '7d') return meta.periods.week.from;
  if (verified === '30d') return meta.periods.month.from;
  return null;
}

export function filterReviews(rows: ReviewRow[], f: Filters, meta: MetaDoc): ReviewRow[] {
  const from = since(meta, f.verified);
  return rows.filter((r) => {
    if (f.source && r.src !== (f.source === 'synthetic' ? 'syn' : 'os')) return false;
    if (f.project && r.project !== f.project) return false;
    if (f.outcome === 'refuted' && !(r.outcomes.refuted ?? 0)) return false;
    if (f.outcome === 'formal' && !(r.outcomes.established ?? 0)) return false;
    if (f.outcome === 'tests-missed' && !r.missed) return false;
    if (f.outcome === 'issues' && !r.issues) return false;
    if (from && (!r.date || r.date < from)) return false;
    return true;
  });
}

export function filterProjects(rows: ProjectRow[], f: Filters): ProjectRow[] {
  return rows.filter((r) => !f.source || r.src === (f.source === 'synthetic' ? 'syn' : 'os'));
}

export function filterIssues(rows: IssueRow[], f: Filters, meta: MetaDoc): IssueRow[] {
  const from = since(meta, f.verified);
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
    projects: filterProjects(projects, f).length,
    issues: filterIssues(issues, f, meta).length,
  };
}

export function countLabel(view: View, n: number): string {
  const noun = view === 'proofs' ? ['change', 'changes'] : view === 'projects' ? ['project', 'projects'] : ['issue', 'issues'];
  return `${n.toLocaleString('en-US')} ${n === 1 ? noun[0] : noun[1]}`;
}
