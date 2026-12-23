/** The loader shared by the three Proofs views (snapshot-only, parallel reads). */
import { doc, snapshot } from './store.ts';
import { chromeFromSnapshot, measure } from './page.ts';
import { chips, filterIssues, filterProjects, filterReviews, readFilters, viewCounts, type FilterData, type View } from './filters.ts';
import type { TimingSpan } from '../env.d.ts';

export async function loadProofs(tenant: string, view: View, url: URL, timings?: TimingSpan[]) {
  const snap = await measure(timings, 'snap', () => snapshot(tenant));
  const [c, all, reviews, projects, regressions] = await measure(timings, 'docs', () =>
    Promise.all([
      chromeFromSnapshot(tenant, snap),
      doc(tenant, 'proofs', 'proofs/all', snap),
      doc(tenant, 'reviews', 'reviews', snap),
      doc(tenant, 'projects', 'projects', snap),
      doc(tenant, 'regressions', 'regressions', snap),
    ]),
  );
  const f = readFilters(url);
  const data: FilterData = { meta: c.meta, changes: reviews.rows, projects: projects.rows, regressions };
  const names = new Map(reviews.projects.map((p) => [p.key, p.name]));
  const projectName = (k: string) => names.get(k) ?? k;
  const show = url.searchParams.get('show');
  const limit = show === 'all' ? Infinity : Math.max(20, Number(show) || 20);
  return {
    c,
    all,
    reviews,
    projects,
    regressions,
    data,
    f,
    limit,
    rows: {
      proofs: filterReviews(reviews.rows, f, c.meta),
      projects: filterProjects(projects.rows, f, reviews.rows, c.meta),
      issues: filterIssues(regressions.rows, f, c.meta),
    },
    counts: viewCounts(f, data),
    chips: chips(view, url, f, projectName),
    projectName,
  };
}

export type ProofsData = Awaited<ReturnType<typeof loadProofs>>;
