/**
 * Tenant-level epoch registry, explicit epoch activation/rollback, and tenant-wide withdrawal
 * persistence (preserved across epoch switches and historical snapshots).
 */
import { isHex32, serialize, type Pointer } from '@loop/contract';
import type { Env } from './env.ts';

const JSON_META = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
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
  /** Only an available representation at a strictly newer observation may supersede a pending one. */
  restrictions: Record<string, { epoch: string; through: number; at: string }>;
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

export async function readEpochRegistry(env: Pick<Env, 'RAW' | 'ALLOWED_EPOCHS' | 'STATIC'>, tenant: string): Promise<EpochRegistry> {
  const [obj, pointer] = await Promise.all([
    env.RAW.get(epochRegistryKey(tenant)),
    env.STATIC.get('data/' + tenant + '/latest.json'),
  ]);
  const current = await pointer?.json<Pointer>();
  const active = current?.epoch && isHex32(current.epoch) ? current.epoch : null;
  const fromEnv = envAllowedEpochs(env, tenant);
  if (!obj) {
    return {
      v: 1,
      tenant,
      active,
      allowed: [...new Set(fromEnv)].sort(),
      updatedAt: new Date().toISOString(),
    };
  }
  const stored = (await obj.json()) as Partial<EpochRegistry>;
  const allowed = [...new Set([...(stored.allowed ?? []), ...fromEnv])].filter(isHex32).sort();
  return {
    v: 1,
    tenant,
    active,
    allowed,
    updatedAt: stored.updatedAt ?? new Date().toISOString(),
  };
}

export async function isEpochAllowed(env: Pick<Env, 'RAW' | 'ALLOWED_EPOCHS' | 'STATIC'>, tenant: string, epoch: string): Promise<boolean> {
  if (!isHex32(epoch)) return false;
  const reg = await readEpochRegistry(env, tenant);
  return reg.allowed.includes(epoch);
}

export async function readWithdrawals(env: Pick<Env, 'RAW'>, tenant: string): Promise<TenantWithdrawals> {
  return parseWithdrawals(await env.RAW.get(withdrawalsKey(tenant)), tenant);
}

async function parseWithdrawals(obj: R2ObjectBody | null, tenant: string): Promise<TenantWithdrawals> {
  if (!obj) {
    return {
      v: 1,
      tenant,
      sessions: {},
      restrictions: {},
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
    restrictions: parsed.restrictions ?? {},
    liveLogsPaused: Boolean(parsed.liveLogsPaused),
    liveResumeCutoff: parsed.liveResumeCutoff ?? null,
    updatedAt: parsed.updatedAt ?? new Date(0).toISOString(),
  };
}

// A live pause and a session withdrawal may come from separate DOs at the same time.
async function changeWithdrawalPolicy(
  env: Pick<Env, 'RAW'>, tenant: string, update: (current: TenantWithdrawals) => void,
): Promise<TenantWithdrawals> {
  const key = withdrawalsKey(tenant);
  for (let i = 0; i < 8; i++) {
    const prior = await env.RAW.get(key);
    const current = await parseWithdrawals(prior, tenant);
    update(current);
    current.updatedAt = new Date().toISOString();
    if (await env.RAW.put(key, serialize(current), {
      ...JSON_META, onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: '*' },
    })) return current;
  }
  throw new Error('withdrawal policy changed repeatedly, retry');
}

export function recordTraceWithdrawal(
  env: Pick<Env, 'RAW'>, tenant: string, session: string, reason = 'withdrawn',
): Promise<TenantWithdrawals> {
  return changeWithdrawalPolicy(env, tenant, current => {
    current.sessions = { ...current.sessions, [session]: { at: new Date().toISOString(), reason } };
  });
}

export function recordLivePausePolicy(
  env: Pick<Env, 'RAW'>, tenant: string, paused: boolean, resumeCutoff: string | null,
): Promise<TenantWithdrawals> {
  return changeWithdrawalPolicy(env, tenant, current => {
    current.liveLogsPaused = paused;
    if (resumeCutoff && (!current.liveResumeCutoff || resumeCutoff > current.liveResumeCutoff)) {
      current.liveResumeCutoff = resumeCutoff;
    }
  });
}

export async function restrictTraceLinks(
  env: Pick<Env, 'RAW'>, tenant: string, epoch: string, through: number, at: string,
  unavailable: string[], withdrawn: string[],
) {
  if (!(unavailable.length || withdrawn.length)) return;
  await changeWithdrawalPolicy(env, tenant, current => {
    for (const id of withdrawn) {
      if (!Object.hasOwn(current.sessions, id)) {
        Object.defineProperty(current.sessions, id, {
          value: { at, reason: 'withheld by factory' }, enumerable: true,
        });
      }
    }
    for (const id of unavailable) {
      const prev = Object.hasOwn(current.restrictions, id) ? current.restrictions[id] : null;
      if (prev && (prev.epoch === epoch ? prev.through >= through : prev.at > at)) continue;
      Object.defineProperty(current.restrictions, id, { value: { at, epoch, through }, enumerable: true });
    }
  });
}
