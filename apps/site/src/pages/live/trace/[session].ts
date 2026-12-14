/**
 * GET /live/trace/<session>: on-demand trace archive resolution.
 * Never cached (Cache-Control: no-store). Resolves verified, non-withdrawn trace URLs from the
 * private trace index and tenant withdrawal registry via FactoryLive, so historical snapshots can
 * never bypass a trace withdrawal and URLs are never baked into immutable public documents.
 */
import type { APIRoute } from 'astro';
import { activeEpoch } from '../../../lib/store.ts';
import { liveStub } from '../../../lib/live.ts';
import { POLICIES } from '../../../lib/cache.ts';

const SESSION_RE = /^[A-Za-z0-9_.:-]{4,128}$/;

export const GET: APIRoute = async ({ params, url, locals }) => {
  locals.cache = POLICIES.none;
  locals.tags = ['live', 'trace'];
  const session = params.session ?? '';
  if (!SESSION_RE.test(session)) {
    return new Response(JSON.stringify({ error: 'invalid session id' }), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const epoch = await activeEpoch(locals.tenant);
  const stub = liveStub(locals.tenant, epoch);
  if (!stub || typeof stub.resolveTrace !== 'function') {
    return new Response(JSON.stringify({ session, archiveState: 'unknown', publicUrl: null }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const resolved = await stub.resolveTrace(locals.tenant, epoch, session);
  if (url.searchParams.get('go') === '1' && resolved.archiveState === 'available' && resolved.publicUrl) {
    return new Response(null, {
      status: 302,
      headers: { location: resolved.publicUrl, 'cache-control': 'no-store' },
    });
  }
  const status = resolved.archiveState === 'withheld' ? 410 : 200;
  return new Response(JSON.stringify({ session, ...resolved }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
};
