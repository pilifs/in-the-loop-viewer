/**
 * Serve figures through the selected manifest on a protected site. The legacy fixture is local only.
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { snapshot } from '../../lib/store.ts';
import { POLICIES } from '../../lib/cache.ts';

export const GET: APIRoute = async ({ params, locals }) => {
  const e = env as unknown as { ENVIRONMENT?: string; STATIC: R2Bucket };
  const path = params.path ?? '';
  if ((!locals.guarded && e.ENVIRONMENT !== 'local') || !/^[a-z0-9-]+\/(docs\/[0-9a-f]{64}|snapshots\/s1-[0-9a-f]{16}|latest)\.json$/.test(path)) return new Response('Not found', { status: 404 });
  if (locals.guarded) {
    const current = await snapshot(locals.tenant, locals.guarded.snapshot);
    if (!Object.values(current.documents).some(hash => path === `${locals.tenant}/docs/${hash}.json`)) {
      return new Response('Unavailable', { status: 410, headers: { 'cache-control': 'no-store' } });
    }
  }
  const obj = await e.STATIC.get(`data/${path}`);
  if (!obj) return new Response('Not found', { status: 404 });
  locals.cache = path.endsWith('latest.json') ? POLICIES.state : POLICIES.immutable;
  return new Response(obj.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' } });
};
