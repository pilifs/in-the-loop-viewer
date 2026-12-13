/**
 * The site's edge layer, in front of every route:
 *  1. resolve the tenant (hostname today, a path prefix later);
 *  2. canonicalize the query string with a 308 (the Snippet does the same before the Worker runs);
 *  3. after rendering, turn the route's cache policy into Cache-Control and Cache-Tag;
 *  4. security headers, and noindex outside production.
 */
import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import { canonicalRedirect } from './lib/canonical.ts';
import { cacheControl, POLICIES } from './lib/cache.ts';
import { resolveTenant } from './lib/tenant.ts';

const SECURITY: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'cross-origin-opener-policy': 'same-origin',
};
/** Directives a hashed <meta> policy cannot carry: appended to Astro's CSP header. */
const CSP_EXTRA = "frame-ancestors 'none'";

export const onRequest = defineMiddleware(async (ctx, next) => {
  const t0 = performance.now();
  ctx.locals.timings = [];
  const url = new URL(ctx.request.url);
  const e = env as unknown as { ENVIRONMENT?: string; INGEST?: Fetcher };
  if (e.ENVIRONMENT === 'local' && e.INGEST && /^\/(ingest|admin)\//.test(url.pathname)) return e.INGEST.fetch(ctx.request);
  ctx.locals.tenant = resolveTenant(url);

  if (ctx.request.method === 'GET' || ctx.request.method === 'HEAD') {
    const to = canonicalRedirect(url);
    if (to) {
      return new Response(null, {
        status: 308,
        headers: { location: to, 'cache-control': cacheControl(POLICIES.immutable).replace(', immutable', '') },
      });
    }
  }

  const response = await next();
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY)) if (!headers.has(k)) headers.set(k, v);
  const csp = headers.get('content-security-policy');
  const extra = e.ENVIRONMENT === 'local' ? CSP_EXTRA : `${CSP_EXTRA}; upgrade-insecure-requests`;
  headers.set('content-security-policy', csp ? `${csp.replace(/;\s*$/, '')}; ${extra}` : extra);
  if ((env as unknown as { INDEXABLE?: string }).INDEXABLE !== 'true') headers.set('x-robots-tag', 'noindex');

  const policy = response.status >= 400 && response.status !== 404 ? POLICIES.none : (ctx.locals.cache ?? POLICIES.none);
  if (!headers.has('cache-control')) headers.set('cache-control', cacheControl(response.status === 404 ? POLICIES.page : policy));
  const tags = [`t:${ctx.locals.tenant}`, ...(ctx.locals.tags ?? [])];
  headers.set('cache-tag', tags.join(','));
  // Public pages carry no cookies, so the URL is the whole cache key.
  headers.delete('set-cookie');
  const spans = [...(ctx.locals.timings ?? []), { name: 'total', dur: performance.now() - t0 }];
  headers.set(
    'server-timing',
    spans.map((s) => `${s.name};dur=${s.dur.toFixed(1)}${s.desc ? `;desc="${s.desc}"` : ''}`).join(', '),
  );
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
});
