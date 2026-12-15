/**
 * Public viewer projection v1 (`ViewerDocV1`), normalized indexes, shared route parser,
 * and shared Proofs/Projects/Issues filter & count logic.
 * Pure TypeScript — zero DOM or Worker imports.
 */
import {
  aggregateProjectsFromChanges,
  filterChanges,
  verifiedSince,
  type BrowseChange,
  type FeaturedProof,
  type HomeRecentItem,
} from './browse.ts';
import { canonicalPath, href } from './canonical.ts';
import {
  PERIODS,
  type BriefDoc,
  type CopyDoc,
  type Doc,
  type IssueRow,
  type MetaDoc,
  type Period,
  type ProjectRow,
  type PromptsDoc,
  type ProofsDoc,
  type QueueDoc,
  type RecentDoc,
  type RegressionDoc,
  type RegressionsDoc,
  type ReviewRow,
  type ReviewsDoc,
  type SummaryDoc,
  type TrendsDoc,
} from './views.ts';

export const VIEWER_SCHEMA = 'viewer-v1' as const;

export interface ViewerBriefDoc extends BriefDoc {
  hasCase: boolean;
}

/**
 * Single immutable public viewer document per tenant and snapshot, served at /viewer/v1/<hash>.json.
 * Allowlist of public display inputs — excludes raw streams, trace bodies, log ranges, internal
 * fields, unused case/session documents, and the outer snapshot ID.
 */
export interface ViewerDocV1 extends Doc {
  schema: typeof VIEWER_SCHEMA;
  tenant: string;
  meta: MetaDoc;
  copy: CopyDoc['blocks'];
  home: {
    featured: FeaturedProof | null;
    recent: HomeRecentItem[];
  };
  summaries: Record<Period, SummaryDoc>;
  proofs: Record<Period, ProofsDoc>;
  changes: BrowseChange[];
  projectLabels: ReviewsDoc['projects'];
  projects: ProjectRow[];
  regressions: RegressionsDoc;
  regressionDetails: Record<string, RegressionDoc>;
  trends: TrendsDoc;
  queue: QueueDoc;
  recent: RecentDoc;
  prompts: PromptsDoc['prompts'];
  briefs: Record<string, ViewerBriefDoc>;
  portfolio?: import('./portfolio.ts').PortfolioDoc;
}

export interface ViewerIndex {
  doc: ViewerDocV1;
  byKey: Map<string, BrowseChange>;
  searchHay: Map<string, string>;
  projectNames: Map<string, string>;
  projectHrefByKey: Map<string, string>;
  regressionsById: Map<string, RegressionDoc>;
  briefsByName: Map<string, ViewerBriefDoc>;
  t: (key: string, fallback?: string) => string;
}

export function isViewerDocV1(x: unknown, expectedTenant?: string): x is ViewerDocV1 {
  if (!x || typeof x !== 'object') return false;
  const p = x as Partial<ViewerDocV1>;
  if (p.v !== 1 || p.schema !== VIEWER_SCHEMA) return false;
  if (typeof p.tenant !== 'string' || !p.tenant) return false;
  if (expectedTenant && p.tenant !== expectedTenant) return false;
  if (!p.meta || !p.copy || !p.home || !p.summaries || !p.proofs) return false;
  if (!Array.isArray(p.changes) || !Array.isArray(p.projects) || !Array.isArray(p.projectLabels)) return false;
  if (!p.regressions || !p.regressionDetails || !p.trends || !p.queue || !p.recent || !p.briefs) return false;
  return true;
}

export function buildViewerIndex(doc: ViewerDocV1): ViewerIndex {
  const byKey = new Map<string, BrowseChange>();
  const searchHay = new Map<string, string>();
  for (const ch of doc.changes) {
    byKey.set(ch.key, ch);
    searchHay.set(ch.key, `${ch.name} ${ch.project} ${ch.owner ?? ''} ${ch.ref} ${ch.title}`.toLowerCase());
  }
  const projectNames = new Map<string, string>();
  for (const p of doc.projectLabels) projectNames.set(p.key, p.name);
  const projectHrefByKey = new Map<string, string>();
  for (const p of doc.projects) projectHrefByKey.set(p.key, p.href);
  const regressionsById = new Map<string, RegressionDoc>(Object.entries(doc.regressionDetails));
  const briefsByName = new Map<string, ViewerBriefDoc>(Object.entries(doc.briefs));
  const t = (key: string, fallback = '') => doc.copy[key]?.text ?? fallback;
  return { doc, byKey, searchHay, projectNames, projectHrefByKey, regressionsById, briefsByName, t };
}

// ---- shared Proofs / Projects / Issues filters ------------------------------------------------------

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
    ['tests-missed', 'Refuted claim with passing tests'],
    ['issues', 'Confirmed findings'],
  ],
  claims: [['any', 'With claims']],
  kind: [
    ['new', 'Newly introduced'],
    ['pre-existing', 'Pre-existing'],
    ['unknown', 'Unknown origin'],
    ['mixed', 'Mixed origin'],
    ['proposal-only', 'Proposal only'],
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

export function current(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) out[k] = v;
  return out;
}

export function filterReviews<T extends ReviewRow>(rows: T[], f: Filters, meta: Pick<MetaDoc, 'periods'>): T[] {
  return filterChanges(rows, f, meta.periods);
}

export function filterProjects(
  rows: ProjectRow[],
  f: Filters,
  reviews?: Array<ReviewRow>,
  meta?: Pick<MetaDoc, 'periods'>,
): ProjectRow[] {
  if (reviews && meta && (f.source === 'pull-requests' || f.verified || f.claims)) {
    const subset = filterChanges(reviews, { source: f.source, verified: f.verified, claims: f.claims }, meta.periods);
    const hrefMap = new Map(rows.map((p) => [p.key, p.href]));
    return aggregateProjectsFromChanges(subset, hrefMap);
  }
  return rows.filter((r) => !f.source || r.src === (f.source === 'synthetic' ? 'syn' : 'os'));
}

export function filterIssues(rows: IssueRow[], f: Filters, meta: Pick<MetaDoc, 'periods'>): IssueRow[] {
  const from = verifiedSince(meta.periods, f.verified);
  return rows.filter((r) => {
    if (f.project && r.project !== f.project) return false;
    if (f.kind && r.kind !== f.kind) return false;
    const at = r.confirmedAt ?? r.decisionAt;
    if (from && (!at || at < from)) return false;
    return true;
  });
}

export interface Chip {
  label: string;
  href: string;
  state: 'used' | 'unused' | 'highlighted';
}

export function chips(view: View, url: URL, f: Filters, projectName: (key: string) => string): Chip[] {
  const cur = current(url);
  delete cur.show;
  return FILTER_KEYS.filter((k) => f[k]).map((k) => {
    const v = f[k]!;
    const base = k === 'project' ? `Project: ${projectName(v)}` : (OPTIONS[k].find(([x]) => x === v)?.[1] ?? v);
    const state: Chip['state'] =
      view === 'projects' && k === 'project' ? 'highlighted' : APPLY[view].includes(k) ? 'used' : 'unused';
    return {
      label: base + (state === 'highlighted' ? ' · highlighted below' : state === 'unused' ? ' · not used here' : ''),
      href: href(VIEW_PATH[view], cur, { [k]: null }),
      state,
    };
  });
}

export function viewCounts(
  f: Filters,
  meta: Pick<MetaDoc, 'periods'>,
  reviews: ReviewRow[],
  projects: ProjectRow[],
  issues: IssueRow[],
) {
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

// ---- shared route parser ----------------------------------------------------------------------------

export type ViewerSection = 'home' | 'live' | 'issues' | 'proofs' | 'factory' | 'trends' | 'queue' | 'about' | 'briefs';

export type ViewerRoute =
  | { kind: 'home'; section: 'home'; period: Period; canonical: string; hash: string }
  | { kind: 'proofs'; section: 'proofs'; filters: Filters; limit: number; canonical: string; hash: string; url: URL }
  | { kind: 'projects'; section: 'proofs'; filters: Filters; sort: 'reviewed' | 'issues' | 'az'; limit: number; canonical: string; hash: string; url: URL }
  | { kind: 'issues'; section: 'issues'; filters: Filters; limit: number; canonical: string; hash: string; url: URL }
  | { kind: 'change'; section: 'proofs'; key: string; outcome?: string; canonical: string; hash: string }
  | { kind: 'issue'; section: 'issues'; id: string; canonical: string; hash: string }
  | { kind: 'factory'; section: 'factory'; period: Period; canonical: string; hash: string }
  | { kind: 'trends'; section: 'trends'; canonical: string; hash: string }
  | { kind: 'about'; section: 'about'; canonical: string; hash: string }
  | { kind: 'queue'; section: 'queue'; canonical: string; hash: string }
  | { kind: 'catalogue' | 'throughput'; section: 'briefs'; url: URL; canonical: string; hash: string }
  | { kind: 'brief'; section: 'briefs'; name: string; canonical: string; hash: string }
  | { kind: 'live'; section: 'live'; agent?: string; tab: 'log' | 'family' | 'settings'; show: 'all' | 'io'; canonical: string; hash: string; url: URL };

const RESERVED_PREFIX = /^\/(?:(?:_astro|browse|viewer|data|og|f|count|ingest|admin)\/|live\/(?:state\.json|log\/))/;

function parsePeriod(v: string | null): Period {
  return (PERIODS as readonly string[]).includes(v ?? '') ? (v as Period) : 'all';
}

function parseLimit(v: string | null): number {
  if (v === 'all') return Infinity;
  return Math.max(20, Number(v) || 20);
}

/**
 * Parse a URL into a recognized viewer route, applying canonical parameter normalization.
 * Returns null for reserved endpoints or unknown paths so those always fall back to SSR/server.
 */
export function parseViewerRoute(input: URL | string, origin = 'https://viewer.local'): ViewerRoute | null {
  const raw = typeof input === 'string' ? new URL(input, origin) : input;
  if (RESERVED_PREFIX.test(raw.pathname)) return null;
  const canon = canonicalPath(raw);
  const u = new URL(canon, raw.origin);
  const path = u.pathname;
  const hash = raw.hash || '';

  if (path === '/') {
    return { kind: 'home', section: 'home', period: parsePeriod(u.searchParams.get('period')), canonical: canon, hash };
  }
  if (path === '/factory') {
    return { kind: 'factory', section: 'factory', period: parsePeriod(u.searchParams.get('period')), canonical: canon, hash };
  }
  if (path === '/proofs') {
    return {
      kind: 'proofs',
      section: 'proofs',
      filters: readFilters(u),
      limit: parseLimit(u.searchParams.get('show')),
      canonical: canon,
      hash,
      url: u,
    };
  }
  if (path === '/proofs/projects') {
    const s = u.searchParams.get('sort');
    const sort: 'reviewed' | 'issues' | 'az' = s === 'issues' || s === 'az' ? s : 'reviewed';
    return {
      kind: 'projects',
      section: 'proofs',
      filters: readFilters(u),
      sort,
      limit: parseLimit(u.searchParams.get('show')),
      canonical: canon,
      hash,
      url: u,
    };
  }
  const chMatch = /^\/proofs\/changes\/([a-z0-9][a-z0-9-]{0,120})$/.exec(path);
  if (chMatch) {
    return {
      kind: 'change',
      section: 'proofs',
      key: chMatch[1]!,
      outcome: u.searchParams.get('outcome') || undefined,
      canonical: canon,
      hash,
    };
  }
  if (path === '/issues') {
    return {
      kind: 'issues',
      section: 'issues',
      filters: readFilters(u),
      limit: parseLimit(u.searchParams.get('show')),
      canonical: canon,
      hash,
      url: u,
    };
  }
  const issMatch = /^\/issues\/(RC-[0-9a-f]{6,20})$/i.exec(path);
  if (issMatch) {
    return { kind: 'issue', section: 'issues', id: issMatch[1]!, canonical: canon, hash };
  }
  if (path === '/trends') {
    return { kind: 'trends', section: 'trends', canonical: canon, hash };
  }
  if (path === '/about') {
    return { kind: 'about', section: 'about', canonical: canon, hash };
  }
  if (path === '/queue') {
    return { kind: 'queue', section: 'queue', canonical: canon, hash };
  }
  if (path === '/briefs' || path === '/throughput') {
    return { kind: path === '/briefs' ? 'catalogue' : 'throughput', section: 'briefs', url: u, canonical: canon, hash };
  }
  const brMatch = /^\/briefs\/([a-z0-9][a-z0-9-]{0,120})$/.exec(path);
  if (brMatch) {
    return { kind: 'brief', section: 'briefs', name: brMatch[1]!, canonical: canon, hash };
  }
  if (path === '/live') {
    const t = u.searchParams.get('tab');
    const tab: 'log' | 'family' | 'settings' = t === 'family' || t === 'settings' ? t : 'log';
    const show: 'all' | 'io' = u.searchParams.get('show') === 'io' ? 'io' : 'all';
    return {
      kind: 'live',
      section: 'live',
      agent: u.searchParams.get('agent') || undefined,
      tab,
      show,
      canonical: canon,
      hash,
      url: u,
    };
  }
  return null;
}

/** Check whether a parsed route's dynamic record ID exists in the pinned snapshot. */
export function routeExistsInIndex(route: ViewerRoute, idx: ViewerIndex): boolean {
  if (route.kind === 'change') return idx.byKey.has(route.key);
  if (route.kind === 'issue') return idx.regressionsById.has(route.id);
  if (route.kind === 'brief') return idx.briefsByName.has(route.name) || Boolean(idx.doc.portfolio?.entries.some((b) => b.name === route.name));
  return true;
}
