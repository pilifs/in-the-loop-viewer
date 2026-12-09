/**
 * Edge freshness per route (STRATEGY.md §4.3). Freshness comes from short TTLs plus
 * stale-while-revalidate, not from purging. Public pages carry no cookies and nothing per user, so
 * the URL is the whole cache key. Cache tags name the tenant and the snapshot, for later tag purges.
 */
export interface CachePolicy {
  /** Seconds a shared cache may serve it fresh. */
  maxAge: number;
  /** Seconds it may serve it stale while revalidating. */
  swr: number;
  immutable?: boolean;
}

export const POLICIES = {
  page: { maxAge: 60, swr: 300 },
  live: { maxAge: 5, swr: 30 },
  queue: { maxAge: 15, swr: 60 },
  about: { maxAge: 86_400, swr: 86_400 },
  state: { maxAge: 2, swr: 0 },
  immutable: { maxAge: 31_536_000, swr: 0, immutable: true },
  none: { maxAge: 0, swr: 0 },
} satisfies Record<string, CachePolicy>;

export function cacheControl(p: CachePolicy): string {
  if (p.maxAge === 0) return 'no-store';
  if (p.immutable) return `public, max-age=${p.maxAge}, immutable`;
  // Browsers revalidate quickly; the shared cache (Workers Cache) holds it for maxAge + swr.
  return `public, max-age=0, s-maxage=${p.maxAge}${p.swr ? `, stale-while-revalidate=${p.swr}` : ''}`;
}
