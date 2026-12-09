/**
 * Local development stand-in for the static host's /og/ (in production the static host serves the
 * link-preview cards straight from R2, and the site never sees these requests).
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { POLICIES } from '../../lib/cache.ts';

export const GET: APIRoute = async ({ params, locals }) => {
  const e = env as unknown as { ENVIRONMENT?: string; STATIC: R2Bucket };
  const file = params.file ?? '';
  if (e.ENVIRONMENT !== 'local' || !/^[0-9a-f]{32}\.png$/.test(file)) return new Response('Not found', { status: 404 });
  const obj = await e.STATIC.get(`og/${file}`);
  if (!obj) return new Response('Not found', { status: 404 });
  locals.cache = POLICIES.immutable;
  return new Response(obj.body, { headers: { 'content-type': 'image/png' } });
};
