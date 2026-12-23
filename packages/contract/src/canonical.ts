/**
 * Canonical query strings: fixed parameter order, unknown parameters and default values dropped,
 * a 308 otherwise. Shared between the edge Worker (apps/site) and the browser SPA (packages/client)
 * so SSR and client-side navigation apply identical URL normalization rules.
 */

export type Rule = { values?: readonly string[]; pattern?: RegExp; default?: string };
export type RouteRules = Record<string, Rule>;

const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;
export const FILTERS: RouteRules = {
  source: { values: ['open-source', 'pull-requests', 'synthetic'] },
  project: { pattern: SLUG },
  outcome: { values: ['formal', 'observed', 'refuted', 'open', 'tests-missed', 'issues'] },
  claims: { values: ['any'] },
  kind: { values: ['new', 'pre-existing', 'unknown', 'mixed', 'proposal-only'] },
  verified: { values: ['1d', '7d', '30d'] },
};
/** Each list takes only the filters that narrow it, so a link to another list drops the rest. */
const only = (...keys: string[]): RouteRules => Object.fromEntries(keys.map((k) => [k, FILTERS[k]!]));
const FACET: Rule = { pattern: /^[A-Za-z0-9][A-Za-z0-9_.+:/-]{0,159}$/ };
const UTC_DAY: Rule = { pattern: /^\d{4}-\d{2}-\d{2}$/ };
const PERIOD: Rule = { values: ['day', 'week', 'month', 'all'], default: 'all' };
const SHOW: Rule = { pattern: /^(?:[1-9]\d{0,3}|all)$/, default: '20' };

/** Route pattern → allowed parameters, in canonical order. */
export const RULES: Array<{ match: RegExp; params: RouteRules }> = [
  { match: /^\/$/, params: { period: PERIOD } },
  { match: /^\/factory$/, params: { period: PERIOD } },
  { match: /^\/(?:briefs|throughput)$/, params: {
    q: { pattern: /^[^\u0000-\u001f\u007f]{1,150}$/ },
    project: FACET, workflow: FACET, model: FACET, status: FACET,
    from: UTC_DAY, to: UTC_DAY, outcome: FACET,
    early: { values: ['yes', 'no', 'reserved', 'running', 'waiting', 'stopped', 'ready', 'blocked', 'stale', 'consumed', 'cancelled'] },
    show: SHOW,
  } },
  { match: /^\/proofs$/, params: { ...only('source', 'project', 'outcome', 'claims', 'verified'), show: SHOW } },
  { match: /^\/proofs\/projects$/, params: { ...only('source', 'claims', 'verified'), sort: { values: ['reviewed', 'issues', 'az'], default: 'reviewed' }, show: SHOW } },
  { match: /^\/proofs\/changes\/[a-z0-9][a-z0-9-]{0,120}$/, params: { outcome: { values: ['formal', 'observed', 'refuted', 'open'] } } },
  { match: /^\/issues$/, params: { ...only('project', 'kind', 'verified'), show: SHOW } },
  {
    match: /^\/live$/,
    params: {
      agent: { pattern: /^[a-z0-9][a-z0-9-]{0,40}$/ },
      tab: { values: ['log', 'family', 'settings'], default: 'log' },
      show: { values: ['all', 'io'], default: 'all' },
    },
  },
];

/** The canonical search string for a path ("" or "?a=b&c=d"). */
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

/** Normalize pathname (strip trailing slashes except "/") and canonicalize query string. */
export function canonicalPath(url: URL): string {
  let path = url.pathname;
  if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '');
  return `${path}${canonicalSearch(path, url.searchParams)}`;
}

/** Where to redirect, or null when the URL is already canonical. */
export function canonicalRedirect(url: URL): string | null {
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
