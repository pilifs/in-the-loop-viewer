/**
 * The projection Workflow: raw stream (R2) → verified folded checkpoint + suffix replay → adapter →
 * compiler → content-addressed documents, link-preview cards, snapshot, and conditional pointer
 * switch with pointer readback verification.
 *
 * Guarantees:
 *  - Targets ONLY complete committed batch boundaries (never partial staging).
 *  - Persists verified folded checkpoints at complete boundaries; loads the latest compatible
 *    checkpoint and replays only the suffix, falling back to cold replay on integrity failure.
 *  - Uses prior snapshot document hashes + targeted HEAD instead of unbounded bucket listings.
 *  - Uses frozen manifest SHA and observation timestamp (never Date.now()).
 *  - Writes all documents, verified link preview cards, and snapshot BEFORE conditionally switching
 *    epoch & active pointers (including first creation via etagDoesNotMatch: '*').
 *  - Checks publication generation on equal-sequence compiler reruns and verifies pointer readback
 *    before calling markPublished (rejecting superseded workflow callbacks).
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import {
  applyEvents,
  canonicalJson,
  parseNdjson,
  serialize,
  sha256Hex,
  utf8ByteCompare,
  type Envelope,
  type Pointer,
  type RawState,
  type SnapshotDoc,
} from '@loop/contract';
import type { Card } from '@loop/compiler/cards';
import { projectSnapshot } from '@loop/compiler/project';
import { renderMissingCards } from './cards.ts';
import { recordsStub, type Env, type ProjectionParams } from './env.ts';
import { epochPointerKey, publicTraceIndexKey, readEpochRegistry } from './epochs.ts';
import type { CheckpointMeta, ProjectionBoundary } from './records.ts';
import { tenant as tenantEntryV1, tenantForSchema } from './tenants.ts';

const JSON_META = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
const POINTER_META = { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'public, max-age=5' } };

export interface FoldedCheckpoint {
  v: 1;
  tenant: string;
  epoch: string | null;
  schema: string;
  adapter: { name: string; version: string };
  seq: number;
  stateSha256: string;
  entries: Array<[string, Array<[string, unknown]>]>;
}

export function checkpointKey(tenant: string, epoch: string | null | undefined, seq: number): string {
  return epoch ? `raw/${tenant}/epochs/${epoch}/checkpoints/${seq}.json` : `raw/${tenant}/checkpoints/${seq}.json`;
}

/** Serialize folded RawState into a deterministic, integrity-hashed checkpoint document. */
export async function buildFoldedCheckpoint(params: {
  tenant: string;
  epoch: string | null;
  schema: string;
  adapter: { name: string; version: string };
  seq: number;
  state: RawState;
}): Promise<{ checkpoint: FoldedCheckpoint; text: string; sha256: string }> {
  const entries: FoldedCheckpoint['entries'] = [...params.state.entries()]
    .sort(([a], [b]) => utf8ByteCompare(a, b))
    .map(([type, items]) => [type, [...items.entries()].sort(([a], [b]) => utf8ByteCompare(a, b))]);
  const stateSha256 = await sha256Hex(canonicalJson(entries));
  const checkpoint: FoldedCheckpoint = {
    v: 1,
    tenant: params.tenant,
    epoch: params.epoch,
    schema: params.schema,
    adapter: params.adapter,
    seq: params.seq,
    stateSha256,
    entries,
  };
  const text = `${canonicalJson(checkpoint)}\n`;
  const sha256 = await sha256Hex(text);
  return { checkpoint, text, sha256 };
}

/** Load and cryptographically verify a folded checkpoint from R2; returns null if incompatible or corrupt. */
export async function loadVerifiedCheckpoint(
  bucket: R2Bucket,
  meta: CheckpointMeta | null,
  expected: { tenant: string; epoch: string | null; schema: string; adapterVersion: string; maxSeq: number },
): Promise<{ seq: number; state: RawState } | null> {
  if (!meta) return null;
  if (meta.seq > expected.maxSeq || meta.schema !== expected.schema || meta.adapterVersion !== expected.adapterVersion) {
    return null;
  }
  const obj = await bucket.get(meta.key);
  if (!obj) return null;
  const text = await obj.text();
  if ((await sha256Hex(text)) !== meta.sha256) return null;
  try {
    const parsed = JSON.parse(text) as Partial<FoldedCheckpoint>;
    if (
      parsed.v !== 1 ||
      parsed.tenant !== expected.tenant ||
      (parsed.epoch ?? null) !== expected.epoch ||
      parsed.schema !== expected.schema ||
      parsed.adapter?.version !== expected.adapterVersion ||
      parsed.seq !== meta.seq ||
      !Array.isArray(parsed.entries)
    ) {
      return null;
    }
    const recomputed = await sha256Hex(canonicalJson(parsed.entries));
    if (recomputed !== parsed.stateSha256) return null;
    const state: RawState = new Map();
    for (const [type, rows] of parsed.entries) {
      state.set(type, new Map(rows));
    }
    return { seq: parsed.seq, state };
  } catch {
    return null;
  }
}

export interface ProjectionStepHooks {
  renderCards?: (bucket: R2Bucket, cards: Array<{ hash: string; card: Card }>) => Promise<number>;
  getBoundary?: (tenant: string, epoch: string | null, upTo: number) => Promise<ProjectionBoundary>;
  saveCheckpoint?: (tenant: string, epoch: string | null, meta: CheckpointMeta) => Promise<void>;
  markPublished?: (
    tenant: string,
    epoch: string | null,
    seq: number,
    snapshot: string,
    opts: { generation: number; runId?: string; verifiedPointer: boolean },
  ) => Promise<{ accepted: boolean; reason?: string }>;
  markFailed?: (tenant: string, epoch: string | null, error: string, opts: { runId?: string; generation: number }) => Promise<unknown>;
}

/**
 * Pure step helpers shared by ProjectionWorkflow and isolated integration tests.
 */
export async function executeProjectionBuild(
  env: Env,
  params: ProjectionParams,
  hooks: ProjectionStepHooks = {},
): Promise<{
  upTo: number;
  snapshot: string;
  documents: number;
  written: number;
  reusedFromCheckpointSeq: number;
  timings: { recordsMs: number; compileMs: number; hashMs: number };
  cards: Array<{ hash: string; card: Card }>;
  sourceAt: string;
}> {
  const { tenant, upTo } = params;
  const epoch = params.epoch ?? null;
  const generation = params.generation ?? 1;

  const boundary = hooks.getBoundary
    ? await hooks.getBoundary(tenant, epoch, upTo)
    : await recordsStub(env, tenant, epoch).projectionBoundary(upTo);

  const schemaId = params.schema ?? boundary.schema ?? (epoch ? 'in-the-loop@2' : 'in-the-loop@1');
  const t = tenantForSchema(tenant, schemaId) ?? tenantEntryV1(tenant);
  if (!t) throw new Error(`unknown tenant ${tenant} for schema ${schemaId}`);

  const effectiveUpTo = boundary.upTo;
  if (effectiveUpTo <= 0 || boundary.segments.length === 0) {
    throw new Error(`no complete committed boundary up to ${upTo}`);
  }

  // Load latest compatible verified checkpoint (falls back to cold replay if absent or corrupt).
  const loadedCp = await loadVerifiedCheckpoint(env.RAW, boundary.checkpoint, {
    tenant,
    epoch,
    schema: t.schema,
    adapterVersion: t.adapter.version,
    maxSeq: effectiveUpTo,
  });
  const state: RawState = loadedCp ? loadedCp.state : new Map();
  const startAfterSeq = loadedCp ? loadedCp.seq : 0;

  let last: Envelope | null = null;
  for (const s of boundary.segments) {
    if (s.to <= startAfterSeq) continue;
    const obj = await env.RAW.get(s.key);
    if (!obj) throw new Error(`segment ${s.key} is missing`);
    const events = (parseNdjson(await obj.text()) as Envelope[]).filter((e) => e.seq > startAfterSeq && e.seq <= effectiveUpTo);
    applyEvents(state, events);
    if (events.length) last = events[events.length - 1]!;
  }

  // Always prefer frozen manifest SHA and observation time; never fall back to Date.now() if manifest/event time exists!
  const sourceSha = boundary.source.sha ?? last?.source.sha ?? null;
  const sourceAt = boundary.source.at ?? last?.at;
  if (!sourceAt) throw new Error(`missing frozen source observation timestamp for ${tenant}@${effectiveUpTo}`);

  const result = await projectSnapshot({
    state,
    tenant: t.manifest,
    adapter: t.adapter,
    source: { seq: effectiveUpTo, sha: sourceSha, at: sourceAt },
    epoch,
    generation,
    coverage: boundary.coverage ?? undefined,
    options: { strict: env.STRICT_COPY === 'true' },
  });

  // Avoid unbounded STATIC.list(): seed known document hashes from prior snapshot + targeted HEAD checks.
  const known = new Set<string>();
  if (boundary.previousSnapshot) {
    const prevObj = await env.STATIC.get(`data/${tenant}/snapshots/${boundary.previousSnapshot}.json`);
    if (prevObj) {
      try {
        const prevSnap = (await prevObj.json()) as SnapshotDoc;
        for (const h of Object.values(prevSnap.documents ?? {})) known.add(h);
      } catch {
        // Ignore malformed prior snapshot; HEAD check handles misses cleanly.
      }
    }
  }

  const prefix = `data/${tenant}/docs/`;
  let written = 0;
  for (const [hash, doc] of result.blobs) {
    if (known.has(hash)) continue;
    const docKey = `${prefix}${hash}.json`;
    if (await env.STATIC.head(docKey)) continue;
    await env.STATIC.put(docKey, serialize(doc), JSON_META);
    written += 1;
  }

  // Write immutable snapshot descriptor BEFORE pointer switch.
  await env.STATIC.put(`data/${tenant}/snapshots/${result.snapshot.id}.json`, serialize(result.snapshot), JSON_META);

  // Store private on-demand trace URL index in private RAW (never in immutable public documents).
  if (result.records.traceIndex) {
    await env.RAW.put(publicTraceIndexKey(tenant, epoch), `${canonicalJson(result.records.traceIndex)}\n`, JSON_META);
  }

  // Persist verified folded checkpoint at this complete boundary.
  if (effectiveUpTo > startAfterSeq) {
    const cp = await buildFoldedCheckpoint({
      tenant,
      epoch,
      schema: t.schema,
      adapter: { name: t.adapter.name, version: t.adapter.version },
      seq: effectiveUpTo,
      state,
    });
    const cpKey = checkpointKey(tenant, epoch, effectiveUpTo);
    await env.RAW.put(cpKey, cp.text, { ...JSON_META, sha256: cp.sha256 });
    if (!(await env.RAW.head(cpKey))) {
      throw new Error(`checkpoint write verification failed for ${cpKey}`);
    }
    const meta: CheckpointMeta = {
      seq: effectiveUpTo,
      key: cpKey,
      sha256: cp.sha256,
      adapterVersion: t.adapter.version,
      schema: t.schema,
    };
    if (hooks.saveCheckpoint) await hooks.saveCheckpoint(tenant, epoch, meta);
    else await recordsStub(env, tenant, epoch).saveCheckpointMeta(meta);
  }

  return {
    upTo: effectiveUpTo,
    snapshot: result.snapshot.id,
    documents: result.blobs.size,
    written,
    reusedFromCheckpointSeq: startAfterSeq,
    timings: result.timings,
    cards: result.cards,
    sourceAt,
  };
}

export async function verifyAndRenderCards(
  bucket: R2Bucket,
  cards: Array<{ hash: string; card: Card }>,
  renderFn: (bucket: R2Bucket, cards: Array<{ hash: string; card: Card }>) => Promise<number> = renderMissingCards,
): Promise<{ rendered: number }> {
  const rendered = await renderFn(bucket, cards);
  // Verify EVERY required link preview card exists before allowing pointer switch!
  for (const { hash } of cards) {
    const key = `og/${hash}.png`;
    if (!(await bucket.head(key))) {
      throw new Error(`missing required link preview card ${key}; aborting pointer switch`);
    }
  }
  return { rendered };
}

async function conditionalPointerSwitch(
  bucket: R2Bucket,
  key: string,
  next: Pointer,
  opts: { allowEpochChange?: boolean } = {},
): Promise<{ moved: boolean; readback: Pointer }> {
  const cur = await bucket.get(key);
  const prev = cur ? ((await cur.json()) as Pointer) : null;

  if (prev) {
    const sameEpoch = (prev.epoch ?? null) === (next.epoch ?? null);
    if (sameEpoch) {
      const prevGen = prev.generation ?? 0;
      const nextGen = next.generation ?? 0;
      if (prev.seq > next.seq) return { moved: false, readback: prev };
      if (prev.seq === next.seq && prevGen > nextGen) return { moved: false, readback: prev };
      if (prev.seq === next.seq && prevGen === nextGen && prev.snapshot === next.snapshot) {
        return { moved: false, readback: prev };
      }
    } else if (!opts.allowEpochChange) {
      return { moved: false, readback: prev };
    }
  }

  const put = await bucket.put(key, serialize(next), {
    ...POINTER_META,
    onlyIf: cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: '*' },
  });
  if (put === null) {
    throw new Error(`conditional pointer put failed on ${key} (concurrent update); retrying`);
  }

  // Read back the resulting pointer to verify durability before advancing `published`!
  const verifyObj = await bucket.get(key);
  if (!verifyObj) throw new Error(`pointer readback failed: ${key} missing after put`);
  const readback = (await verifyObj.json()) as Pointer;
  if (readback.snapshot !== next.snapshot || readback.seq < next.seq || (readback.generation ?? 0) < (next.generation ?? 0)) {
    throw new Error(`pointer readback mismatch on ${key}: expected ${next.snapshot}@${next.seq}/g${next.generation ?? 0}, got ${readback.snapshot}@${readback.seq}/g${readback.generation ?? 0}`);
  }
  return { moved: true, readback };
}

export async function switchPointersWithReadback(
  env: Env,
  params: { tenant: string; epoch: string | null; upTo: number; generation: number; snapshot: string; sourceAt: string },
): Promise<{ moved: boolean; activeMoved: boolean; pointer: Pointer }> {
  const { tenant, epoch, upTo, generation, snapshot, sourceAt } = params;
  // Verify snapshot exists in STATIC before switching any pointer.
  if (!(await env.STATIC.head(`data/${tenant}/snapshots/${snapshot}.json`))) {
    throw new Error(`snapshot data/${tenant}/snapshots/${snapshot}.json missing; refusing pointer switch`);
  }

  const nextPointer: Pointer = {
    v: 1,
    tenant,
    ...(epoch ? { epoch } : {}),
    generation,
    snapshot,
    seq: upTo,
    at: sourceAt,
  };

  let epochMoved = false;
  let verifiedPtr = nextPointer;
  if (epoch) {
    const res = await conditionalPointerSwitch(env.STATIC, epochPointerKey(tenant, epoch), nextPointer);
    epochMoved = res.moved;
    verifiedPtr = res.readback;
  }

  // Only update top-level data/<tenant>/latest.json if this epoch is explicitly active (or legacy v1 when no active epoch is configured).
  const reg = await readEpochRegistry(env, tenant);
  const shouldUpdateActive = epoch ? reg.active === epoch : reg.active === null;
  let activeMoved = false;
  if (shouldUpdateActive) {
    const res = await conditionalPointerSwitch(env.STATIC, `data/${tenant}/latest.json`, nextPointer, {
      allowEpochChange: Boolean(epoch && reg.active === epoch),
    });
    activeMoved = res.moved;
    verifiedPtr = res.readback;
  }

  return { moved: epochMoved || activeMoved, activeMoved, pointer: verifiedPtr };
}

/** Run the full projection pipeline outside a Cloudflare Workflow (used directly by integration tests). */
export async function runProjectionPipeline(env: Env, params: ProjectionParams, hooks: ProjectionStepHooks = {}) {
  const tenant = params.tenant;
  const epoch = params.epoch ?? null;
  const generation = params.generation ?? 1;
  try {
    const built = await executeProjectionBuild(env, params, hooks);
    await verifyAndRenderCards(env.STATIC, built.cards, hooks.renderCards);
    const switched = await switchPointersWithReadback(env, {
      tenant,
      epoch,
      upTo: built.upTo,
      generation,
      snapshot: built.snapshot,
      sourceAt: built.sourceAt,
    });
    const cb = hooks.markPublished
      ? await hooks.markPublished(tenant, epoch, built.upTo, built.snapshot, {
          generation,
          runId: params.runId,
          verifiedPointer: true,
        })
      : await recordsStub(env, tenant, epoch).markPublished(built.upTo, built.snapshot, {
          generation,
          runId: params.runId,
          verifiedPointer: true,
        });
    return { ...built, moved: switched.moved, activeMoved: switched.activeMoved, callback: cb };
  } catch (e) {
    const msg = String((e as Error)?.stack ?? e);
    if (hooks.markFailed) await hooks.markFailed(tenant, epoch, msg, { runId: params.runId, generation });
    else await recordsStub(env, tenant, epoch).markFailed(msg, { runId: params.runId, generation });
    throw e;
  }
}

export class ProjectionWorkflow extends WorkflowEntrypoint<Env, ProjectionParams> {
  async run(event: WorkflowEvent<ProjectionParams>, step: WorkflowStep) {
    const params = event.payload;
    const { tenant } = params;
    const epoch = params.epoch ?? null;
    const generation = params.generation ?? 1;
    try {
      const built = await step.do(
        'project and write documents',
        { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '10 minutes' },
        async () => executeProjectionBuild(this.env, params),
      );

      // Before the pointer moves, so no page names an image that is not there yet.
      await step.do(
        'render and verify link previews',
        { retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '5 minutes' },
        async () => verifyAndRenderCards(this.env.STATIC, built.cards),
      );

      const switched = await step.do('move the pointer forward and verify readback', async () =>
        switchPointersWithReadback(this.env, {
          tenant,
          epoch,
          upTo: built.upTo,
          generation,
          snapshot: built.snapshot,
          sourceAt: built.sourceAt,
        }),
      );

      const callback = await step.do('report back', async () => {
        const res = await recordsStub(this.env, tenant, epoch).markPublished(built.upTo, built.snapshot, {
          generation,
          runId: params.runId,
          verifiedPointer: true,
        });
        return { accepted: res.accepted, ...(res.reason ? { reason: res.reason } : {}) };
      });

      return { ...built, moved: switched.moved, activeMoved: switched.activeMoved, callback };
    } catch (e) {
      await step.do('report failure', async () => {
        await recordsStub(this.env, tenant, epoch).markFailed(String((e as Error)?.stack ?? e), {
          runId: params.runId,
          generation,
        });
      });
      throw e;
    }
  }
}
