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
  sha256Hex,
  utf8ByteCompare,
  type Envelope,
  type RawState,
} from '@loop/contract';
import type { Card } from '@loop/compiler/cards';
import { projectSnapshot } from '@loop/compiler/project';
import { renderMissingCards } from './cards.ts';
import { recordsStub, publicationStub, type Env, type ProjectionParams } from './env.ts';
import { forEachBounded, jsonBytes, putImmutable, storeCandidate } from './candidate.ts';
import type { Publication } from './selection.ts';
import type { CheckpointMeta, ProjectionBoundary } from './records.ts';
import { tenantForSchema } from './tenants.ts';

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
  if (tenant !== boundary.tenant || epoch !== boundary.epoch || schemaId !== boundary.schema || boundary.upTo !== upTo) {
    throw new Error('workflow is not at the requested tenant, epoch, schema and complete boundary');
  }
  const t = tenantForSchema(tenant, schemaId);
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
  let cursor = startAfterSeq;
  for (const s of boundary.segments) {
    if (s.to <= startAfterSeq) continue;
    const obj = await env.RAW.get(s.key);
    if (!obj) throw new Error(`segment ${s.key} is missing`);
    const raw = await obj.text();
    if (await sha256Hex(raw) !== s.sha256) throw new Error('stored records segment digest mismatch');
    const events = parseNdjson(raw) as Envelope[];
    if (s.from !== cursor + 1 || s.to > effectiveUpTo || events.length !== s.to - cursor
      || events.some((event, i) => event.seq !== s.from + i)) throw new Error('noncontiguous projection input');
    cursor = s.to;
    applyEvents(state, events);
    if (events.length) last = events[events.length - 1]!;
  }

  if (cursor !== effectiveUpTo) throw new Error('incomplete projection input');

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

  // Compare bytes even for reused objects: a surviving name or HEAD is insufficient.
  let written = 0;
  await forEachBounded([...result.blobs], async ([hash, doc]) => {
    if (await putImmutable(env.STATIC, 'data/' + tenant + '/docs/' + hash + '.json', jsonBytes(doc))) written++;
  });
  await storeCandidate(env, result.snapshot, result.records.traceIndex, boundary.segments.at(-1)?.batchId);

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
    await env.RAW.put(cpKey, cp.text, { httpMetadata: { contentType: 'application/json' }, sha256: cp.sha256 });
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

export async function switchPointersWithReadback(env: Env, params: Publication) {
  const { moved, activeMoved, pointer } = await publicationStub(env, params.tenant).publish(params);
  return { moved, activeMoved, pointer };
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
      activation: params.activation,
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
          activation: params.activation,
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
