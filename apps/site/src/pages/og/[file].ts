/**
 * Guarded link previews are available only by active manifest. The legacy fixture is local only.
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { doc, snapshot } from '../../lib/store.ts';
import { POLICIES } from '../../lib/cache.ts';

export const GET: APIRoute = async ({ params, locals }) => {
  const e = env as unknown as { ENVIRONMENT?: string; STATIC: R2Bucket };
  const file = params.file ?? '';
  if ((!locals.guarded && e.ENVIRONMENT !== 'local') || !/^[0-9a-f]{32}\.png$/.test(file)) return new Response('Not found', { status: 404 });
  if (locals.guarded) {
    const current = await snapshot(locals.tenant, locals.guarded.snapshot);
    const og = await doc(locals.tenant, 'og', 'og', current);
    if (!Object.values(og.cards).some(card => file === card.hash + '.png')) {
      return new Response('Unavailable', { status: 410, headers: { 'cache-control': 'no-store' } });
    }
  }
  const obj = await e.STATIC.get(`og/${file}`);
  if (!obj) return new Response('Not found', { status: 404 });
  locals.cache = POLICIES.immutable;
  return new Response(obj.body, { headers: { 'content-type': 'image/png' } });
};
