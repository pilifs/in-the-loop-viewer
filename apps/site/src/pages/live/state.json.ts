/**
 * GET /live/state.json: the one mutable live response. Small, cached 2 s at the edge, so FactoryLive
 * sees at most one request per colo every 2 s however many people watch. It names the current hash
 * of every live section; a page fetches a fragment only when a hash moves.
 */
import type { APIRoute } from 'astro';
import { liveModels, liveView, stateDoc } from '../../lib/live.ts';
import { POLICIES } from '../../lib/cache.ts';

export const GET: APIRoute = async ({ locals }) => {
  const view = await liveView(locals.tenant, { viewer: true });
  const m = await liveModels(locals.tenant, view);
  const body = await stateDoc(locals.tenant, m);
  locals.cache = POLICIES.state;
  locals.tags = ['live'];
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json; charset=utf-8' } });
};
