/**
 * The document store: reads the pointer, snapshots and content-addressed documents from R2.
 * Components never fetch; each route's loader calls this and passes typed view models down.
 *
 * Keys (the tenant appears in every key):
 *   data/<tenant>/latest.json             the pointer, read at most every few seconds per isolate
 *   data/<tenant>/snapshots/<id>.json     name → hash, immutable
 *   data/<tenant>/docs/<sha256>.json      one document, immutable, memoized by hash
 */
import { env } from 'cloudflare:workers';
import type { DocTypes, Period, Pointer, SnapshotDoc } from '@loop/contract';

const POINTER_TTL_MS = 2_000;
const MEMO_LIMIT = 400;

const pointers = new Map<string, { value: Pointer; at: number }>();
const snapshots = new Map<string, SnapshotDoc>();
const docs = new Map<string, unknown>(); // hash → doc, insertion-ordered for a simple LRU

export class NotFound extends Error {}

function bucket(): R2Bucket {
  const b = (env as unknown as { STATIC?: R2Bucket }).STATIC;
  if (!b) throw new Error('the STATIC R2 binding is missing');
  return b;
}

async function getJson<T>(key: string): Promise<T | null> {
  const obj = await bucket().get(key);
  if (!obj) return null;
  return (await obj.json()) as T;
}

export async function pointer(tenant: string): Promise<Pointer> {
  const hit = pointers.get(tenant);
  const required = (env as unknown as { PUBLICATION_GUARD_EPOCH?: string }).PUBLICATION_GUARD_EPOCH;
  if (hit && !required && !hit.value.guarded && Date.now() - hit.at < POINTER_TTL_MS) return hit.value;
  const value = await getJson<Pointer>(`data/${tenant}/latest.json`);
  if (!value) {
    if (hit?.value.guarded) throw new Error('protected snapshot is unavailable');
    throw new NotFound(`no published snapshot for ${tenant}`);
  }
  if ((required && (!value.guarded || required !== value.epoch)) ||
      (hit?.value.guarded && (!value.guarded || hit.value.epoch !== value.epoch ||
        (value.generation ?? 0) < (hit.value.generation ?? 0)))) {
    throw new Error('protected snapshot is unavailable');
  }
  pointers.set(tenant, { value, at: Date.now() });
  return value;
}

/** Currently active stream epoch for this tenant, or null for legacy v1/unscoped fixtures. */
export async function activeEpoch(tenant: string): Promise<string | null> {
  // A crash can leave the derived marker behind the authoritative pointer.
  try {
    const { epoch } = await pointer(tenant);
    return epoch && /^[0-9a-f]{32}$/.test(epoch) ? epoch : null;
  } catch (error) {
    if (error instanceof NotFound) return null;
    throw error;
  }
}

export async function snapshot(tenant: string, id?: string): Promise<SnapshotDoc> {
  const sid = id ?? (await pointer(tenant)).snapshot;
  const key = `${tenant}/${sid}`;
  const hit = snapshots.get(key);
  if (hit) return hit;
  const s = await getJson<SnapshotDoc>(`data/${tenant}/snapshots/${sid}.json`);
  if (!s) throw new NotFound(`snapshot ${sid} is missing`);
  snapshots.set(key, s);
  if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
  return s;
}

export async function docByHash<T>(tenant: string, hash: string): Promise<T> {
  const hit = docs.get(hash);
  if (hit !== undefined) {
    docs.delete(hash);
    docs.set(hash, hit);
    return hit as T;
  }
  const d = await getJson<T>(`data/${tenant}/docs/${hash}.json`);
  if (d === null) throw new NotFound(`document ${hash} is missing`);
  docs.set(hash, d);
  if (docs.size > MEMO_LIMIT) docs.delete(docs.keys().next().value!);
  return d;
}

type NameOf<K extends keyof DocTypes> = K extends 'summary' | 'proofs' ? `${K}/${Period}` : K extends 'regression' ? `regressions/${string}` : K extends 'brief' ? `briefs/${string}` : K extends 'case' ? `cases/${string}` : K extends 'session' ? `sessions/${string}` : K;

/** One document by name from the current snapshot (or a given one). */
export async function doc<K extends keyof DocTypes>(tenant: string, _kind: K, name: NameOf<K>, snap?: SnapshotDoc): Promise<DocTypes[K]> {
  const s = snap ?? (await snapshot(tenant));
  const hash = s.documents[name];
  if (!hash) throw new NotFound(`no document ${name} in snapshot ${s.id}`);
  return docByHash<DocTypes[K]>(tenant, hash);
}

/** A document that may not exist (a brief, a case, a session). */
export async function maybeDoc<K extends keyof DocTypes>(tenant: string, kind: K, name: NameOf<K>, snap?: SnapshotDoc): Promise<DocTypes[K] | null> {
  try {
    return await doc(tenant, kind, name, snap);
  } catch (e) {
    if (e instanceof NotFound) return null;
    throw e;
  }
}
