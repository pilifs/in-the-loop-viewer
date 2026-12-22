/** Immutable publication inputs and verification shared by ordinary updates, activation and rollback. */
import {
  canonicalJson, contentHash, isHex64, sha256Hex, snapshotId, validateCoverage,
  type MetaDoc, type OgDoc, type Pointer, type SnapshotDoc,
} from '@loop/contract';
import type { Env } from './env.ts';
import { tenantForSchema } from './tenants.ts';

export interface ReleaseBoundary {
  epoch: string;
  sourceSha: string;
  through: number;
  batchId: string;
  snapshot: string;
}

interface ProjectionEvidence extends ReleaseBoundary {
  tenant: string;
  descriptorSha256: string;
  tracesSha256: string;
  strict: boolean;
  stripped: boolean;
}

export function traceKey(tenant: string, snapshot: string): string {
  return `raw/${tenant}/snapshots/${snapshot}/trace-index.json`;
}

export function evidenceKey(tenant: string, snapshot: string): string {
  return `raw/${tenant}/snapshots/${snapshot}/projection.json`;
}

export function jsonBytes(value: unknown): string {
  return canonicalJson(value) + '\n';
}

/** No overwrite on a race, even if the caller thought the object was missing. */
export async function putImmutable(bucket: R2Bucket, key: string, bytes: string): Promise<boolean> {
  const previous = await bucket.get(key);
  if (!previous) {
    const put = await bucket.put(key, bytes, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (put !== null) return true;
  }
  const existing = previous ?? await bucket.get(key);
  if (!existing || await existing.text() !== bytes) throw new Error(`immutable object conflict at ${key}`);
  return false;
}

/** Limit outstanding R2 reads and retain only a handful of documents at once. */
export async function forEachBounded<T>(items: T[], visit: (item: T) => Promise<void>) {
  let next = 0;
  async function consume() {
    while (next < items.length) await visit(items[next++]!);
  }
  await Promise.all(Array.from({ length: Math.min(5, items.length) }, consume));
}

export async function storeCandidate(
  env: Env, doc: SnapshotDoc, traces: unknown, batchId: string | undefined,
): Promise<void> {
  const { tenant, epoch, id } = doc;
  const descriptor = jsonBytes(doc);
  const traceIndex = jsonBytes(traces ?? {});
  await putImmutable(env.STATIC, `data/${tenant}/snapshots/${id}.json`, descriptor);
  await putImmutable(env.RAW, traceKey(tenant, id), traceIndex);
  if (!epoch) return;
  const { sha, seq } = doc.createdFrom;
  if (!sha || !isHex64(batchId)) throw new Error('missing committed batch identity');
  const proof: ProjectionEvidence = {
    tenant, epoch, snapshot: id, through: seq, sourceSha: sha, batchId,
    descriptorSha256: await sha256Hex(descriptor),
    tracesSha256: await sha256Hex(traceIndex),
    strict: env.STRICT_COPY === 'true',
    stripped: env.DEV_FIELDS === 'strip',
  };
  await putImmutable(env.RAW, evidenceKey(tenant, id), jsonBytes(proof));
}

/** A release decision is bound to an exact terminal batch and the compiled result at that boundary. */
export async function verifyCandidate(env: Env, tenant: string, epoch: string, ptr: Pointer, activation?: { release?: ReleaseBoundary }) {
  if (ptr.v !== 1 || ptr.tenant !== tenant || ptr.epoch !== epoch || !/^s1-[0-9a-f]{16}$/.test(ptr.snapshot)
      || !Number.isSafeInteger(ptr.seq) || ptr.seq < 1 || !Number.isSafeInteger(ptr.generation) || ptr.generation! < 1) {
    throw new Error('invalid candidate pointer or tenant/epoch mismatch');
  }
  const [obj, proofObj, traces] = await Promise.all([
    env.STATIC.get(`data/${tenant}/snapshots/${ptr.snapshot}.json`),
    env.RAW.get(evidenceKey(tenant, ptr.snapshot)),
    env.RAW.get(traceKey(tenant, ptr.snapshot)),
  ]);
  if (!obj || !proofObj || !traces) throw new Error('missing candidate descriptor or private evidence');
  const text = await obj.text();
  const doc = JSON.parse(text) as SnapshotDoc;
  const proof = await proofObj.json<ProjectionEvidence>();
  const entry = tenantForSchema(tenant, 'in-the-loop@2');
  if (!entry || doc.v !== 1 || doc.tenant !== tenant || doc.epoch !== epoch || doc.id !== ptr.snapshot
    || doc.createdFrom.seq !== ptr.seq || doc.createdFrom.at !== ptr.at || !doc.createdFrom.sha
    || proof.tenant !== tenant || proof.epoch !== epoch || proof.snapshot !== ptr.snapshot || proof.through !== ptr.seq
    || proof.sourceSha !== doc.createdFrom.sha || !isHex64(proof.batchId)
    || proof.descriptorSha256 !== await sha256Hex(text) || proof.tracesSha256 !== await sha256Hex(await traces.arrayBuffer())
    || doc.id !== await snapshotId({ tenant, epoch, sourceSha: doc.createdFrom.sha, streamSeq: ptr.seq, sourceAt: ptr.at,
      adapter: doc.adapter, compiler: doc.compiler, tenantConfigSha256: await contentHash(entry.manifest), documents: doc.documents })) {
    throw new Error('candidate snapshot or evidence mismatch');
  }
  const production = env.ENVIRONMENT === 'production';
  if ((production && (proof.strict !== true || proof.stripped !== true)) || (env.STRICT_COPY === 'true' && proof.strict !== true)) {
    throw new Error('candidate requires a strict, stripped production projection');
  }
  if (activation?.release || (production && activation)) {
    const release = activation.release;
    if (!release || (['epoch', 'sourceSha', 'through', 'snapshot', 'batchId'] as const).some(k => release[k] !== proof[k])) {
      throw new Error('missing or mismatched release evidence');
    }
  }

  const prefix = `data/${tenant}/docs/`;
  const hashes = new Set(Object.values(doc.documents));
  if (!doc.documents.meta || !doc.documents.og || !doc.documents.copy) throw new Error('missing required documents');
  const selected = new Map<string, unknown>();
  await forEachBounded([...hashes], async hash => {
    if (!isHex64(hash)) throw new Error('invalid document reference');
    const raw = await env.STATIC.get(`${prefix}${hash}.json`);
    if (!raw) throw new Error(`missing document ${hash}`);
    const value = await raw.json();
    if (await contentHash(value) !== hash) throw new Error(`document hash mismatch ${hash}`);
    if (hash === doc.documents.meta || hash === doc.documents.og) selected.set(hash, value);
  });
  const meta = selected.get(doc.documents.meta) as MetaDoc;
  const allowPartialCoverage = env.ENVIRONMENT === 'local' && env.ALLOW_PARTIAL_COVERAGE === 'true';
  if (meta.tenant.id !== tenant || meta.asOf !== ptr.at || meta.source.seq !== ptr.seq || meta.source.sha !== proof.sourceSha
      || !meta.coverage || validateCoverage(meta.coverage).length
      || (!allowPartialCoverage && Object.values(meta.coverage).some(v => v !== 'complete'))) {
    throw new Error('candidate lacks complete approved coverage or matching source');
  }
  const og = selected.get(doc.documents.og) as OgDoc;
  const cards = [...new Set(Object.values(og.cards).map(card => card.hash))];
  if (!cards.length) throw new Error('missing required link preview cards');
  await forEachBounded(cards, async hash => {
    if (!/^[0-9a-f]{32}$/.test(hash) || !(await env.STATIC.head(`og/${hash}.png`))?.size) {
      throw new Error(`missing required link preview card ${hash}`);
    }
  });
  return proof;
}
