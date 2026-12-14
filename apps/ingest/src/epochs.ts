/**
 * Tenant-level epoch registry, explicit epoch activation/rollback, and tenant-wide withdrawal
 * persistence (preserved across epoch switches and historical snapshots).
 */
import { isHex32, serialize, type Pointer } from '@loop/contract';
import type { Env } from './env.ts';

const JSON_META = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
const POINTER_META = { httpMetadata: { contentType: 'application/json; charset=utf-8', cacheControl: 'public, max-age=5' } };

export interface EpochRegistry {
  v: 1;
  tenant: string;
  active: string | null;
  allowed: string[];
  updatedAt: string;
}

export interface ActiveEpochDoc {
  v: 1;
  tenant: string;
  epoch: string | null;
  updatedAt: string;
}

export interface TenantWithdrawals {
  v: 1;
  tenant: string;
  /** Session IDs whose trace archive URLs have been withdrawn (historical snapshots cannot bypass). */
  sessions: Record<string, { at: string; reason: string }>;
  /** Tenant-wide live log pause and cutoff (preserved across epoch rollbacks). */
  liveLogsPaused: boolean;
  liveResumeCutoff: string | null;
  updatedAt: string;
}

export function epochRegistryKey(tenant: string): string {
  return `raw/${tenant}/epochs.json`;
}

export function activeEpochPublicKey(tenant: string): string {
  return `data/${tenant}/active-epoch.json`;
}

export function epochPointerKey(tenant: string, epoch: string): string {
  return `data/${tenant}/epochs/${epoch}/latest.json`;
}

export function withdrawalsKey(tenant: string): string {
  return `raw/${tenant}/withdrawals.json`;
}

export function publicTraceIndexKey(tenant: string, epoch?: string | null): string {
  return epoch ? `raw/${tenant}/epochs/${epoch}/trace-index.json` : `raw/${tenant}/trace-index.json`;
}

function envAllowedEpochs(env: Pick<Env, 'ALLOWED_EPOCHS'>, tenant: string): string[] {
  const raw = (env.ALLOWED_EPOCHS ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('{')) {
    try {
      const map = JSON.parse(raw) as Record<string, unknown>;
      const list = map[tenant];
      if (Array.isArray(list)) return list.filter(isHex32);
    } catch {
      return [];
    }
    return [];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(isHex32);
}

export async function readEpochRegistry(env: Pick<Env, 'RAW' | 'ALLOWED_EPOCHS'>, tenant: string): Promise<EpochRegistry> {
  const obj = await env.RAW.get(epochRegistryKey(tenant));
  const fromEnv = envAllowedEpochs(env, tenant);
  if (!obj) {
    return {
      v: 1,
      tenant,
      active: null,
      allowed: [...new Set(fromEnv)].sort(),
      updatedAt: new Date().toISOString(),
    };
  }
  const stored = (await obj.json()) as Partial<EpochRegistry>;
  const allowed = [...new Set([...(stored.allowed ?? []), ...fromEnv])].filter(isHex32).sort();
  return {
    v: 1,
    tenant,
    active: stored.active && isHex32(stored.active) ? stored.active : null,
    allowed,
    updatedAt: stored.updatedAt ?? new Date().toISOString(),
  };
}

export async function isEpochAllowed(env: Pick<Env, 'RAW' | 'ALLOWED_EPOCHS'>, tenant: string, epoch: string): Promise<boolean> {
  if (!isHex32(epoch)) return false;
  const reg = await readEpochRegistry(env, tenant);
  return reg.allowed.includes(epoch);
}

export async function registerEpoch(
  env: Pick<Env, 'RAW' | 'STATIC' | 'ALLOWED_EPOCHS'>,
  tenant: string,
  epoch: string,
  opts: { allow?: boolean; activate?: boolean; requireVerifiedPointer?: boolean } = {},
): Promise<{ registry: EpochRegistry; switchedPointer: Pointer | null }> {
  if (!isHex32(epoch)) throw new Error(`invalid epoch ${JSON.stringify(epoch)}`);
  const reg = await readEpochRegistry(env, tenant);
  const allow = opts.allow ?? true;
  if (allow && !reg.allowed.includes(epoch)) reg.allowed = [...reg.allowed, epoch].sort();
  const now = new Date().toISOString();

  let switchedPointer: Pointer | null = null;
  if (opts.activate) {
    if (!reg.allowed.includes(epoch)) {
      throw new Error(`epoch ${epoch} is not allowed`);
    }
    const epObj = await env.STATIC.get(epochPointerKey(tenant, epoch));
    if (opts.requireVerifiedPointer && !epObj) {
      throw new Error(`epoch ${epoch} has no verified published pointer for rollback`);
    }

    if (epObj) {
      const epPtr = (await epObj.json()) as Pointer;
      const snapObj = await env.STATIC.head(`data/${tenant}/snapshots/${epPtr.snapshot}.json`);
      if (!snapObj) throw new Error(`verified snapshot ${epPtr.snapshot} for epoch ${epoch} is missing`);
      const curObj = await env.STATIC.get(`data/${tenant}/latest.json`);
      const curPtr = curObj ? ((await curObj.json()) as Pointer) : null;
      const nextGen = Math.max(curPtr?.generation ?? 0, epPtr.generation ?? 0) + 1;
      const nextPtr: Pointer = {
        v: 1,
        tenant,
        epoch,
        generation: nextGen,
        snapshot: epPtr.snapshot,
        seq: epPtr.seq,
        at: epPtr.at,
      };
      const put = await env.STATIC.put(`data/${tenant}/latest.json`, serialize(nextPtr), {
        ...POINTER_META,
        onlyIf: curObj ? { etagMatches: curObj.etag } : { etagDoesNotMatch: '*' },
      });
      if (put === null) throw new Error('pointer changed concurrently during epoch switch; retry');
      // Verify pointer readback before finalizing activation/rollback.
      const readbackObj = await env.STATIC.get(`data/${tenant}/latest.json`);
      const readback = readbackObj ? ((await readbackObj.json()) as Pointer) : null;
      if (!readback || readback.snapshot !== nextPtr.snapshot || readback.generation !== nextPtr.generation || readback.epoch !== epoch) {
        throw new Error('pointer readback verification failed after epoch switch');
      }
      switchedPointer = readback;
    }

    reg.active = epoch;
    // Publish active-epoch marker for the site Worker.
    const activeDoc: ActiveEpochDoc = { v: 1, tenant, epoch, updatedAt: now };
    await env.STATIC.put(activeEpochPublicKey(tenant), serialize(activeDoc), POINTER_META);
  }

  reg.updatedAt = now;
  await env.RAW.put(epochRegistryKey(tenant), serialize(reg), JSON_META);
  return { registry: reg, switchedPointer };
}

export async function readWithdrawals(env: Pick<Env, 'RAW'>, tenant: string): Promise<TenantWithdrawals> {
  const obj = await env.RAW.get(withdrawalsKey(tenant));
  if (!obj) {
    return {
      v: 1,
      tenant,
      sessions: {},
      liveLogsPaused: false,
      liveResumeCutoff: null,
      updatedAt: new Date(0).toISOString(),
    };
  }
  const parsed = (await obj.json()) as Partial<TenantWithdrawals>;
  return {
    v: 1,
    tenant,
    sessions: parsed.sessions ?? {},
    liveLogsPaused: Boolean(parsed.liveLogsPaused),
    liveResumeCutoff: parsed.liveResumeCutoff ?? null,
    updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
  };
}

export async function recordTraceWithdrawal(
  env: Pick<Env, 'RAW'>,
  tenant: string,
  session: string,
  reason = 'withdrawn',
): Promise<TenantWithdrawals> {
  const cur = await readWithdrawals(env, tenant);
  const now = new Date().toISOString();
  cur.sessions[session] = { at: now, reason };
  cur.updatedAt = now;
  await env.RAW.put(withdrawalsKey(tenant), serialize(cur), JSON_META);
  return cur;
}

export async function recordLivePausePolicy(
  env: Pick<Env, 'RAW'>,
  tenant: string,
  paused: boolean,
  resumeCutoff: string | null,
): Promise<TenantWithdrawals> {
  const cur = await readWithdrawals(env, tenant);
  cur.liveLogsPaused = paused;
  if (resumeCutoff !== null) cur.liveResumeCutoff = resumeCutoff;
  cur.updatedAt = new Date().toISOString();
  await env.RAW.put(withdrawalsKey(tenant), serialize(cur), JSON_META);
  return cur;
}
