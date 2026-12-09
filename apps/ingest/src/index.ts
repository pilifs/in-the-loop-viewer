/**
 * viewer-ingest: the write side.
 *
 *   GET  /ingest/high-water      signed; where the collector resumes from
 *   POST /ingest/records         signed; one NDJSON records segment (≤ 512 KB), applied in seq order
 *   POST /ingest/live            signed; one NDJSON batch of live events
 *   POST /admin/<tenant>/logs    bearer ADMIN_TOKEN; {"paused": bool, "purge"?: bool}: the kill switch
 *   POST /admin/<tenant>/reproject   bearer ADMIN_TOKEN; re-run the projection from the raw stream
 *   GET  /admin/<tenant>/status  bearer ADMIN_TOKEN
 */
import type { HighWater, IngestReply } from '@loop/contract';
import { verify } from './auth.ts';
import { liveStub, recordsStub, type Env } from './env.ts';

export { FactoryRecords } from './records.ts';
export { FactoryLive } from './live.ts';
export { ProjectionWorkflow } from './projection.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

async function highWater(env: Env, tenant: string): Promise<HighWater> {
  return recordsStub(env, tenant).highWater(tenant);
}

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0;
  for (let i = 0; i < ea.length; i++) d |= ea[i]! ^ eb[i]!;
  return d === 0;
}

async function admin(request: Request, env: Env, tenant: string, action: string): Promise<Response> {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_TOKEN || !timingSafeEqual(token, env.ADMIN_TOKEN)) return json({ ok: false, error: 'unauthorized' }, 401);
  if (action === 'logs' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { paused?: boolean; purge?: boolean };
    if (typeof body.paused !== 'boolean') return json({ ok: false, error: 'send {"paused": true|false}' }, 400);
    return json({ ok: true, ...(await liveStub(env, tenant).setLogsPaused(body.paused, !!body.purge)) });
  }
  if (action === 'reproject' && request.method === 'POST') return json({ ok: true, instance: await recordsStub(env, tenant).reproject() });
  if (action === 'status' && request.method === 'GET') {
    const [records, live] = await Promise.all([recordsStub(env, tenant).state(), liveStub(env, tenant).view()]);
    return json({ ok: true, records, live: { asOf: live.asOf, liveSeq: live.liveSeq, logsPaused: live.logsPaused, watched: live.watched, sessions: Object.keys(live.sessions).length } });
  }
  return json({ ok: false, error: 'not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const adminMatch = url.pathname.match(/^\/admin\/([a-z0-9-]+)\/([a-z-]+)$/);
    if (adminMatch) return admin(request, env, adminMatch[1]!, adminMatch[2]!);

    const route = `${request.method} ${url.pathname}`;
    if (!['GET /ingest/high-water', 'POST /ingest/records', 'POST /ingest/live'].includes(route)) return json({ ok: false, error: 'not found' }, 404);
    const v = await verify(request, env);
    if (!v.ok) return json({ ok: false, error: v.error }, v.status);

    if (route === 'GET /ingest/high-water') return json(await highWater(env, v.tenant));
    const { status, reply } =
      route === 'POST /ingest/records' ? await recordsStub(env, v.tenant).accept(v.tenant, v.body) : await liveStub(env, v.tenant).accept(v.tenant, v.body);
    const full: IngestReply = { ...reply, highWater: await highWater(env, v.tenant) };
    return json(full, status);
  },
} satisfies ExportedHandler<Env>;
