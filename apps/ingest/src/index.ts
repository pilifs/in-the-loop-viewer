/**
 * viewer-ingest: the write side.
 *
 * V2 internal signed routes (lane-isolated, epoch & destination bound):
 *   GET  /ingest/v2/<epoch>/<lane>/high-water[?batchId=<64hex>]
 *   POST /ingest/v2/<epoch>/<lane>/<batchId>/segments/<from>-<to>
 *   POST /ingest/v2/<epoch>/<lane>/<batchId>/commit
 *
 * Legacy v1 routes (preserved for local snapshot 0 fixture):
 *   GET  /ingest/high-water
 *   POST /ingest/records
 *   POST /ingest/live
 *
 * Admin routes (bearer ADMIN_TOKEN, never exposed to site):
 *   GET/POST /admin/<tenant>/epoch
 *   POST     /admin/<tenant>/logs
 *   POST     /admin/<tenant>/reproject
 *   POST     /admin/<tenant>/withdraw-trace
 *   GET      /admin/<tenant>/status
 */
import { isHex32, isHex64, type HighWater, type IngestReply, type Lane } from '@loop/contract';
import { SCHEMA_HEADER, SEGMENT_SHA256_HEADER, SEGMENT_TYPE_HEADER, verify } from './auth.ts';
import type { ReleaseBoundary } from './candidate.ts';
import { liveStub, recordsStub, publicationStub, type Env } from './env.ts';
import {
  readEpochRegistry,
  readWithdrawals,
  recordTraceWithdrawal,
} from './epochs.ts';

export { FactoryRecords } from './records.ts';
export { FactoryLive } from './live.ts';
export { ProjectionWorkflow } from './projection.ts';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let d = 0;
  for (let i = 0; i < ea.length; i++) d |= ea[i]! ^ eb[i]!;
  return d === 0;
}

async function legacyHighWater(env: Env, tenant: string): Promise<HighWater> {
  const [recRes, liveRes] = await Promise.allSettled([
    recordsStub(env, tenant).laneHighWater(),
    liveStub(env, tenant).received(),
  ]);
  const rec = recRes.status === 'fulfilled' ? recRes.value : { received: 0, published: 0, snapshot: null };
  const live = liveRes.status === 'fulfilled' ? liveRes.value : 0;
  return { v: 1, tenant, records: { received: rec.received, published: rec.published, snapshot: rec.snapshot }, live: { received: live } };
}

async function admin(request: Request, env: Env, tenant: string, action: string): Promise<Response> {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_TOKEN || !timingSafeEqual(token, env.ADMIN_TOKEN)) return json({ ok: false, error: 'unauthorized' }, 401);

  const url = new URL(request.url);
  const queryEpoch = url.searchParams.get('epoch');

  if (action === 'epoch' && request.method === 'GET') {
    const registry = await publicationStub(env, tenant).reconcileSelection(tenant);
    return json({ ok: true, registry });
  }
  if (action === 'epoch' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      action?: 'register' | 'activate' | 'rollback';
      epoch?: string;
      allow?: boolean;
      activate?: boolean;
      release?: ReleaseBoundary;
    };
    if (!body.epoch || !isHex32(body.epoch)) {
      return json({ ok: false, error: 'send {"epoch": "<32hex>", "action"?: "register"|"activate"|"rollback", "allow"?: true, "activate"?: bool}' }, 400);
    }
    const wantActivate = body.action === 'activate' || body.action === 'rollback' || Boolean(body.activate);
    try {
      const res = await publicationStub(env, tenant).registerEpoch({
        tenant, epoch: body.epoch,
        allow: body.allow ?? true,
        activate: wantActivate,
        release: body.release,
      });
      return json({ ok: true, ...res });
    } catch (err) {
      return json({ ok: false, error: (err as Error).message }, 409);
    }
  }
  if (action === 'withdraw-trace' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { session?: string; reason?: string };
    if (!body.session || typeof body.session !== 'string') return json({ ok: false, error: 'send {"session": "<id>"}' }, 400);
    const withdrawals = await recordTraceWithdrawal(env, tenant, body.session, body.reason ?? 'withdrawn');
    return json({ ok: true, withdrawals });
  }
  if (action === 'logs' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      action?: 'pause' | 'purge' | 'resume';
      paused?: boolean;
      purge?: boolean;
      epoch?: string;
    };
    let paused: boolean | undefined = body.paused;
    let purge = Boolean(body.purge);
    if (body.action === 'pause') paused = true;
    else if (body.action === 'resume') paused = false;
    else if (body.action === 'purge') {
      paused = body.paused ?? true;
      purge = true;
    }
    if (typeof paused !== 'boolean') {
      return json({ ok: false, error: 'send {"action": "pause"|"purge"|"resume"} or {"paused": true|false, "purge"?: bool}' }, 400);
    }
    const reg = await readEpochRegistry(env, tenant);
    const targetEpoch = body.epoch ?? queryEpoch ?? reg.active;
    if (targetEpoch !== null && !isHex32(targetEpoch)) return json({ ok: false, error: 'invalid live epoch' }, 400);
    try {
      const res = await liveStub(env, tenant).controlLogs(tenant, targetEpoch, paused, purge);
      return json({ ok: true, epoch: targetEpoch, ...res });
    } catch (error) {
      return json({ ok: false, error: (error as Error).message }, 409);
    }
  }
  if (action === 'reproject' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { epoch?: string };
    const reg = await readEpochRegistry(env, tenant);
    const targetEpoch = body.epoch ?? queryEpoch ?? reg.active;
    return json({ ok: true, epoch: targetEpoch, instance: await recordsStub(env, tenant, targetEpoch).reproject() });
  }
  if (action === 'status' && request.method === 'GET') {
    const reg = await readEpochRegistry(env, tenant);
    const targetEpoch = queryEpoch ?? reg.active;
    const [recRes, liveRes, withdrawals] = await Promise.all([
      recordsStub(env, tenant, targetEpoch).state().catch((e) => ({ error: String(e) })),
      liveStub(env, tenant, targetEpoch).view().catch((e) => ({ error: String(e) })),
      readWithdrawals(env, tenant),
    ]);
    const liveSummary =
      'error' in liveRes
        ? liveRes
        : {
            asOf: liveRes.asOf,
            liveSeq: liveRes.liveSeq,
            logsPaused: liveRes.logsPaused,
            resumeCutoff: liveRes.resumeCutoff ?? null,
            watched: liveRes.watched,
            sessions: Object.keys(liveRes.sessions).length,
          };
    return json({
      ok: true,
      epoch: targetEpoch,
      registry: reg,
      withdrawals: { sessions: Object.keys(withdrawals.sessions).length, liveLogsPaused: withdrawals.liveLogsPaused, liveResumeCutoff: withdrawals.liveResumeCutoff },
      records: recRes,
      live: liveSummary,
    });
  }
  return json({ ok: false, error: 'not found' }, 404);
}

const V2_HW_RE = /^\/ingest\/v2\/([0-9a-f]{32})\/(records|live)\/high-water$/;
const V2_SEG_RE = /^\/ingest\/v2\/([0-9a-f]{32})\/(records|live)\/([0-9a-f]{64})\/segments\/(\d+)-(\d+)$/;
const V2_COMMIT_RE = /^\/ingest\/v2\/([0-9a-f]{32})\/(records|live)\/([0-9a-f]{64})\/commit$/;

async function handleV2(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith('/ingest/v2/')) return null;

  const hwMatch = request.method === 'GET' ? V2_HW_RE.exec(url.pathname) : null;
  const segMatch = request.method === 'POST' ? V2_SEG_RE.exec(url.pathname) : null;
  const commitMatch = request.method === 'POST' ? V2_COMMIT_RE.exec(url.pathname) : null;

  const match = hwMatch ?? segMatch ?? commitMatch;
  if (!match) return json({ ok: false, error: 'not found' }, 404);

  const v = await verify(request, env, Date.now(), { requireDestination: true });
  if (!v.ok) return json({ ok: false, error: v.error }, v.status);

  const epoch = match[1]!;
  const lane = match[2] as Lane;

  // Refuse unknown epochs before accepting any data!
  const reg = await readEpochRegistry(env, v.tenant);
  const guarded = reg.guardedEpoch === epoch;
  if (!reg.allowed.includes(epoch) || (reg.guardedEpoch && !guarded) ||
      (env.PUBLICATION_GUARD_EPOCH && (!guarded || epoch !== env.PUBLICATION_GUARD_EPOCH))) {
    return json({ ok: false, error: `unknown epoch ${epoch}: register epoch explicitly before ingesting` }, 403);
  }

  if (guarded && !env.PUBLICATION_GUARD_EPOCH && lane === 'records' && !hwMatch) {
    return json({ ok: false, error: 'protected detail publication paused' }, 409);
  }
  if (hwMatch) {
    const batchId = url.searchParams.get('batchId');
    if (batchId && !isHex64(batchId)) return json({ ok: false, error: 'invalid batchId query parameter' }, 400);
    const hw =
      lane === 'records'
        ? await recordsStub(env, v.tenant, epoch).highWaterV2(v.tenant, epoch, batchId)
        : await liveStub(env, v.tenant, epoch).highWaterV2(v.tenant, epoch, batchId);
    return json(hw, 200);
  }

  if (segMatch) {
    const batchId = segMatch[3]!;
    const from = Number(segMatch[4]!);
    const to = Number(segMatch[5]!);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || from > to) {
      return json({ ok: false, error: 'invalid segment range' }, 400);
    }
    const declaredSchema = request.headers.get(SCHEMA_HEADER);
    const expectedSha256 = request.headers.get(SEGMENT_SHA256_HEADER);
    const expectedType = request.headers.get(SEGMENT_TYPE_HEADER);
    const res =
      lane === 'records'
        ? await recordsStub(env, v.tenant, epoch).stageSegmentV2({
            tenant: v.tenant,
            epoch,
            batchId,
            from,
            to,
            rawBytes: v.rawBytes,
            declaredSchema,
            expectedSha256,
            expectedType,
          })
        : await liveStub(env, v.tenant, epoch).stageSegmentV2({
            guarded,
            tenant: v.tenant,
            epoch,
            batchId,
            from,
            to,
            rawBytes: v.rawBytes,
            declaredSchema,
            expectedSha256,
            expectedType,
          });
    return json(res.reply, res.status);
  }

  if (commitMatch) {
    const batchId = commitMatch[3]!;
    const res =
      lane === 'records'
        ? await recordsStub(env, v.tenant, epoch).commitBatchV2({
            tenant: v.tenant,
            epoch,
            batchId,
            manifestBytes: v.rawBytes,
          })
        : await liveStub(env, v.tenant, epoch).commitBatchV2({
            guarded,
            tenant: v.tenant,
            epoch,
            batchId,
            manifestBytes: v.rawBytes,
          });
    return json(res.reply, res.status);
  }

  return json({ ok: false, error: 'not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const adminMatch = url.pathname.match(/^\/admin\/([a-z0-9-]+)\/([a-z-]+)$/);
    if (adminMatch) return admin(request, env, adminMatch[1]!, adminMatch[2]!);

    const v2Response = await handleV2(request, env, url);
    if (v2Response) return v2Response;

    // Legacy v1 endpoints (preserved for local snapshot 0 fixture; POST paths have zero cross-DO calls).
    const route = `${request.method} ${url.pathname}`;
    if (!['GET /ingest/high-water', 'POST /ingest/records', 'POST /ingest/live'].includes(route)) {
      return json({ ok: false, error: 'not found' }, 404);
    }
    const v = await verify(request, env);
    if (!v.ok) return json({ ok: false, error: v.error }, v.status);

    if (env.PUBLICATION_GUARD_EPOCH || (await readEpochRegistry(env, v.tenant)).guardedEpoch) {
      return json({ ok: false, error: 'legacy fixture unavailable for protected streams' }, 403);
    }
    if (route === 'GET /ingest/high-water') return json(await legacyHighWater(env, v.tenant));

    if (route === 'POST /ingest/records') {
      const { status, reply, recordsHighWater } = await recordsStub(env, v.tenant).accept(v.tenant, v.body);
      const full: IngestReply = {
        ...reply,
        highWater: {
          v: 1,
          tenant: v.tenant,
          records: { received: recordsHighWater.received, published: recordsHighWater.published, snapshot: recordsHighWater.snapshot },
          live: { received: 0 },
        },
      };
      return json(full, status);
    }

    const { status, reply, liveHighWater } = await liveStub(env, v.tenant).accept(v.tenant, v.body);
    const full: IngestReply = {
      ...reply,
      highWater: {
        v: 1,
        tenant: v.tenant,
        records: { received: 0, published: 0, snapshot: null },
        live: { received: liveHighWater.received },
      },
    };
    return json(full, status);
  },
} satisfies ExportedHandler<Env>;
