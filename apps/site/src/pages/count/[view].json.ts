/** GET /count/<view>.json?<filters>: how many rows a Proofs view would show, for the filter panel fallback. */
import type { APIRoute } from 'astro';
import { loadProofs } from '../../lib/proofs.ts';
import { countLabel, type View } from '../../lib/filters.ts';
import { POLICIES } from '../../lib/cache.ts';

export const GET: APIRoute = async ({ params, locals, url }) => {
  const view = params.view as View;
  if (!['proofs', 'projects', 'issues'].includes(view)) return new Response('Not found', { status: 404 });
  const d = await loadProofs(locals.tenant, view, url, locals.timings);
  const count = d.rows[view].length;
  locals.cache = POLICIES.page;
  locals.tags = [`s:${d.c.snap.id}`];
  return new Response(JSON.stringify({ count, label: countLabel(view, count) }), {
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
};
