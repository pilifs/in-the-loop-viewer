/** All pointer mutations pass through a single FactoryRecords instance named <tenant>:publication. */
import { isHex32, serialize, type Pointer } from '@loop/contract';
import { verifyCandidate, type ReleaseBoundary } from './candidate.ts';
import { recordsStub, type Env } from './env.ts';
import { activeEpochPublicKey, epochPointerKey, epochRegistryKey, readEpochRegistry, type EpochRegistry } from './epochs.ts';

const JSON_META = { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'no-store' } };
type Selected = Pointer & {
  /** Tenant generation on the last switch. Fences projections dispatched before A → B → A. */
  activation?: number;
  /** Kept separate from the strictly increasing tenant generation. */
  projectionGeneration?: number;
};

export interface EpochRequest {
  tenant: string;
  epoch: string;
  allow?: boolean;
  activate?: boolean;
  release?: ReleaseBoundary;
}
export interface Publication {
  tenant: string; epoch: string | null; upTo: number; snapshot: string;
  generation: number; sourceAt: string; activation?: number;
}

const latestKey = (tenant: string) => `data/${tenant}/latest.json`;
async function pointer(env: Env, key: string) {
  const obj = await env.STATIC.get(key);
  return { value: obj ? await obj.json<Selected>() : null, etag: obj?.etag };
}

export async function activationGeneration(env: Env, tenant: string): Promise<number> {
  return (await pointer(env, latestKey(tenant))).value?.activation ?? 0;
}

async function replace(env: Env, key: string, next: Selected, etag: string | undefined) {
  const write = await env.STATIC.put(key, serialize(next), {
    ...JSON_META,
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' },
  });
  if (!write) throw new Error('concurrent pointer change, retry');
  const readback = await pointer(env, key);
  if (readback.etag !== write.etag || serialize(readback.value) !== serialize(next)) {
    throw new Error(`pointer readback mismatch for ${key}`);
  }
}

/** Repairable mirrors only. Selection is authoritative as soon as latest.json commits. */
async function mirror(env: Env, tenant: string, reg: EpochRegistry, latest: Selected | null) {
  reg.active = latest?.epoch ?? null;
  if (reg.active && !reg.allowed.includes(reg.active)) reg.allowed = [...reg.allowed, reg.active].sort();
  const active = await env.STATIC.get(activeEpochPublicKey(tenant));
  const marker = await active?.json<{ epoch: string; generation: number }>();
  const previous = await (await env.RAW.get(epochRegistryKey(tenant)))?.json<EpochRegistry>();
  if (reg.active && (marker?.epoch !== reg.active || marker?.generation !== latest?.generation)) {
    await env.STATIC.put(activeEpochPublicKey(tenant), serialize({
      v: 1, tenant, epoch: reg.active, generation: latest?.generation, updatedAt: new Date().toISOString(),
    }), JSON_META);
  }
  if (previous?.guardedEpoch !== reg.guardedEpoch || previous?.active !== reg.active || serialize(previous?.allowed) !== serialize(reg.allowed)) {
    reg.updatedAt = new Date().toISOString();
    await env.RAW.put(epochRegistryKey(tenant), serialize(reg), JSON_META);
  }
  return reg;
}

export async function reconcileSelection(env: Env, tenant: string) {
  const current = await pointer(env, latestKey(tenant));
  return mirror(env, tenant, await readEpochRegistry(env, tenant), current.value);
}

/** Executed within the tenant serializer only. No registration side effect on refused activation. */
export async function registerEpoch(env: Env, req: EpochRequest) {
  const { tenant, epoch } = req;
  if (!isHex32(epoch)) throw new Error('invalid epoch');
  const reg = await readEpochRegistry(env, tenant);
  const configured = env.PUBLICATION_GUARD_EPOCH;
  if (reg.guardedEpoch && epoch !== reg.guardedEpoch) throw new Error('cannot switch a protected stream to another epoch');
  if (configured && configured !== epoch) throw new Error('unexpected publication guard epoch');
  if (configured && !reg.guardedEpoch) {
    // Start on an empty stream. An epoch that has already admitted data cannot
    // become trusted through a change of configuration or a replay.
    if (reg.allowed.includes(epoch) || reg.active === epoch || req.activate) throw new Error('register a fresh guarded epoch first');
    reg.guardedEpoch = epoch;
  }
  if (req.allow !== false && !reg.allowed.includes(epoch)) reg.allowed = [...reg.allowed, epoch].sort();
  const current = await pointer(env, latestKey(tenant));
  let switchedPointer: Selected | null = null;
  if (req.activate) {
    if (reg.guardedEpoch && (!configured || !req.release)) throw new Error('guarded activation needs exact release evidence');
    if (!reg.allowed.includes(epoch)) throw new Error('epoch not registered');
    const candidate = (await pointer(env, epochPointerKey(tenant, epoch))).value;
    if (!candidate) throw new Error('epoch has no verified candidate');
    if (reg.guardedEpoch && !candidate.guarded) throw new Error('unguarded projection cannot be selected');
    const evidence = await verifyCandidate(env, tenant, epoch, candidate, req);
    const accepted = await recordsStub(env, tenant, epoch).state();
    if (accepted.epoch !== epoch || accepted.tenant !== tenant || accepted.snapshot !== candidate.snapshot
      || accepted.complete !== candidate.seq || accepted.published !== candidate.seq
      || accepted.generation !== candidate.generation || accepted.lastBatchId !== evidence.batchId) {
      throw new Error('candidate is not the latest verified complete batch');
    }
    const prev = current.value;
    if (prev?.epoch === epoch && prev.snapshot === candidate.snapshot && prev.projectionGeneration === candidate.generation) {
      switchedPointer = prev;
    } else {
      const generation = (prev?.generation ?? 0) + 1;
      switchedPointer = { ...candidate, generation, activation: generation, projectionGeneration: candidate.generation };
      await replace(env, latestKey(tenant), switchedPointer, current.etag);
    }
  }
  await mirror(env, tenant, reg, switchedPointer ?? current.value);
  return { registry: reg, switchedPointer };
}

/** Stage an inactive epoch or advance the active pointer, never switch epochs from a Workflow. */
export async function publish(env: Env, req: Publication) {
  const { tenant, epoch, upTo, generation, snapshot, sourceAt } = req;
  const current = await pointer(env, latestKey(tenant));
  const active = (current.value?.epoch ?? null) === epoch;
  const next: Pointer = { v: 1, tenant, ...(epoch ? { epoch } : {}), generation, snapshot, seq: upTo, at: sourceAt };
  if (epoch && (req.activation ?? 0) !== (current.value?.activation ?? 0)) {
    throw new Error('workflow superseded by a new activation');
  }
  const reg = await readEpochRegistry(env, tenant);
  if (reg.guardedEpoch || env.PUBLICATION_GUARD_EPOCH) {
    if (!epoch || epoch !== reg.guardedEpoch || epoch !== env.PUBLICATION_GUARD_EPOCH) {
      throw new Error('protected publication paused or epoch mismatch');
    }
    next.guarded = true;
  }
  let moved = false;
  if (epoch) {
    if (!reg.allowed.includes(epoch)) throw new Error('unregistered epoch');
    const key = epochPointerKey(tenant, epoch);
    const local = await pointer(env, key);
    const prev = local.value;
    if (prev && (prev.seq > upTo || (prev.generation ?? 0) > generation
      || (prev.generation === generation && prev.snapshot !== snapshot))) {
      throw new Error('superseded epoch publication');
    }
    await verifyCandidate(env, tenant, epoch, next);
    if (!prev || prev.snapshot !== snapshot || prev.generation !== generation) {
      await replace(env, key, next, local.etag);
      moved = true;
    }
  } else {
    if (env.ENVIRONMENT !== 'local') throw new Error('legacy fixture publication is local only');
    if (!(await env.STATIC.head(`data/${tenant}/snapshots/${snapshot}.json`))) throw new Error('missing legacy snapshot');
  }
  let activeMoved = false;
  let selected = current.value;
  if (active) {
    const prev = current.value;
    if (prev && (prev.seq > upTo || (prev.projectionGeneration ?? 0) > generation)) throw new Error('stale active publication');
    if (!prev || prev.snapshot !== snapshot || prev.projectionGeneration !== generation) {
      selected = { ...next, generation: (prev?.generation ?? 0) + 1, projectionGeneration: generation, activation: prev?.activation ?? 0 };
      await replace(env, latestKey(tenant), selected, current.etag);
      activeMoved = true;
    }
    await mirror(env, tenant, reg, selected);
  }
  return { moved: moved || activeMoved, activeMoved, pointer: active && selected ? selected : next };
}
