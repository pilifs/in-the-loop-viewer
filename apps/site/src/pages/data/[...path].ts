/**
 * Local development stand-in for the static host's /data/ (in production the static host serves the
 * same R2 keys directly, and the site never sees these requests).
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { POLICIES } from '../../lib/cache.ts';

export const GET: APIRoute = async ({ params, locals }) => {
  const e = env as unknown as { ENVIRONMENT?: string; STATIC: R2Bucket };
  const path = params.path ?? '';
  if (e.ENVIRONMENT !== 'local' || !/^[a-z0-9-]+\/(docs\/[0-9a-f]{64}|snapshots\/s1-[0-9a-f]{16}|latest)\.json$/.test(path)) return new Response('Not found', { status: 404 });
  const obj = await e.STATIC.get(`data/${path}`);
  if (!obj) return new Response('Not found', { status: 404 });
  locals.cache = path.endsWith('latest.json') ? POLICIES.state : POLICIES.immutable;
  return new Response(obj.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' } });
};
