/** The loader shared by the three Proofs views. */
import { doc } from './store.ts';
import { chrome } from './page.ts';
import { chips, filterIssues, filterProjects, filterReviews, readFilters, viewCounts, type View } from './filters.ts';

export async function loadProofs(tenant: string, view: View, url: URL) {
  const c = await chrome(tenant);
  const [all, reviews, projects, regressions] = await Promise.all([
    doc(tenant, 'proofs', 'proofs/all', c.snap),
    doc(tenant, 'reviews', 'reviews', c.snap),
    doc(tenant, 'projects', 'projects', c.snap),
    doc(tenant, 'regressions', 'regressions', c.snap),
  ]);
  const f = readFilters(url);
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
    f,
    limit,
    rows: {
      proofs: filterReviews(reviews.rows, f, c.meta),
      projects: filterProjects(projects.rows, f),
      issues: filterIssues(regressions.rows, f, c.meta),
    },
    counts: viewCounts(f, c.meta, reviews.rows, projects.rows, regressions.rows),
    chips: chips(view, url, f, projectName),
    projectName,
  };
}

export type ProofsData = Awaited<ReturnType<typeof loadProofs>>;
