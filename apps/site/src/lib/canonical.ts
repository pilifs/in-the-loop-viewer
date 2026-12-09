/**
 * Canonical query strings (STRATEGY.md §4.3): fixed parameter order, unknown parameters and default
 * values dropped, a 308 otherwise. Equal filters then share one cache entry, and the URL is both the
 * cache key and the shareable link. A Snippet issues the same redirect before the Worker runs
 * (deploy/snippets/canonical.js imports these rules); the middleware repeats the check.
 */

type Rule = { values?: readonly string[]; pattern?: RegExp; default?: string };
type RouteRules = Record<string, Rule>;

const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
const FILTERS: RouteRules = {
  source: { values: ['open-source', 'synthetic'] },
  project: { pattern: SLUG },
  outcome: { values: ['refuted', 'formal', 'tests-missed', 'issues'] },
  kind: { values: ['new', 'pre-existing'] },
  verified: { values: ['7d', '30d'] },
};
const PERIOD: Rule = { values: ['day', 'week', 'month', 'all'], default: 'all' };
const SHOW: Rule = { pattern: /^(?:[1-9]\d{0,3}|all)$/, default: '20' };

/** Route pattern → allowed parameters, in canonical order. */
export const RULES: Array<{ match: RegExp; params: RouteRules }> = [
  { match: /^\/$/, params: { period: PERIOD } },
  { match: /^\/factory$/, params: { period: PERIOD } },
  { match: /^\/proofs$/, params: { ...FILTERS, show: SHOW } },
  { match: /^\/proofs\/projects$/, params: { ...FILTERS, sort: { values: ['reviewed', 'issues', 'az'], default: 'reviewed' }, show: SHOW } },
  { match: /^\/issues$/, params: { ...FILTERS, show: SHOW } },
  { match: /^\/count\/(?:proofs|projects|issues)\.json$/, params: FILTERS },
  {
    match: /^\/live$/,
    params: {
      agent: { pattern: /^[a-z0-9][a-z0-9-]{0,40}$/ },
      tab: { values: ['log', 'family', 'settings'], default: 'log' },
      show: { values: ['all', 'io'], default: 'all' },
    },
  },
];

/** The canonical search string for a path ("" or "?a=b&c=d"), or null when the path takes no query. */
export function canonicalSearch(pathname: string, search: URLSearchParams): string {
  const rule = RULES.find((r) => r.match.test(pathname));
  if (!rule) return '';
  const out = new URLSearchParams();
  for (const [name, r] of Object.entries(rule.params)) {
    const value = search.get(name);
    if (value === null || value === '') continue;
    if (r.values && !r.values.includes(value)) continue;
    if (r.pattern && !r.pattern.test(value)) continue;
    if (r.default !== undefined && value === r.default) continue;
    out.set(name, value);
  }
  const s = out.toString();
  return s ? `?${s}` : '';
}

/** Where to redirect, or null when the URL is already canonical. */
export function canonicalRedirect(url: URL): string | null {
  // Paths: no trailing slash (except "/"), lower-case route words.
  let path = url.pathname;
  if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '');
  const search = canonicalSearch(path, url.searchParams);
  if (path === url.pathname && search === url.search) return null;
  return `${path}${search}`;
}

/** Read a page's parameters after canonicalization. */
export function params(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of url.searchParams) out[k] = v;
  return out;
}

/** Build a canonical href for a route with some parameters set (null or "" removes one). */
export function href(pathname: string, current: Record<string, string>, change: Record<string, string | null> = {}): string {
  const next = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...current, ...change })) if (v !== null && v !== undefined && v !== '') next.set(k, v);
  return `${pathname}${canonicalSearch(pathname, next)}`;
}
