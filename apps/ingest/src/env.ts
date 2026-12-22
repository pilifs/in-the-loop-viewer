import type { FactoryLive } from './live.ts';
import type { FactoryRecords } from './records.ts';

export interface ProjectionParams {
  tenant: string;
  /** Optional 32-hex stream epoch (undefined/null for legacy v1 fixture). */
  epoch?: string | null;
  /** Target complete sequence boundary. */
  upTo: number;
  /** Monotonic publication generation for equal-sequence compiler reruns. */
  generation?: number;
  /** Active pointer fence captured at dispatch, including across A → B → A. */
  activation?: number;
  /** Unique workflow run identifier so FactoryRecords can reject superseded callbacks. */
  runId?: string;
  /** Schema version used to produce the raw stream (e.g. "in-the-loop@2" or "in-the-loop@1"). */
  schema?: string;
}

export interface Env {
  STATIC: R2Bucket;
  RAW: R2Bucket;
  FACTORY_RECORDS: DurableObjectNamespace<FactoryRecords>;
  FACTORY_LIVE: DurableObjectNamespace<FactoryLive>;
  PROJECTION: Workflow<ProjectionParams>;
  /** JSON: tenant → ingest key. */
  INGEST_KEYS: string;
  ADMIN_TOKEN: string;
  ENVIRONMENT: string;
  /** Configured destination slug for v2 receipts (defaults to ENVIRONMENT or "local"). */
  DESTINATION?: string;
  /** Allowed epochs: JSON map {"in-the-loop":["<32hex>"]} or comma-separated 32-hex list. */
  ALLOWED_EPOCHS?: string;
  /** Explicit reader-first rollout, scoped to one new isolated stream. */
  PUBLICATION_GUARD_EPOCH?: string;
  /** Live log retention duration in milliseconds (defaults to 24 hours). */
  LIVE_RETENTION_MS?: string;
  STRICT_COPY: string;
  /** "strip" (production): drop dev-only raw fields at ingest. Anything else keeps them. */
  DEV_FIELDS: string;
  /** Local-only opt-in ("true"): accept valid partial coverage when ENVIRONMENT === "local". Ignored in dev/production. */
  ALLOW_PARTIAL_COVERAGE?: string;
}

export function destinationOf(env: Pick<Env, 'DESTINATION' | 'ENVIRONMENT'>): string {
  return (env.DESTINATION || env.ENVIRONMENT || 'local').toLowerCase();
}

export function doName(tenant: string, epoch?: string | null): string {
  return epoch ? `${tenant}:e:${epoch}` : tenant;
}

export const recordsStub = (env: Env, tenant: string, epoch?: string | null) =>
  env.FACTORY_RECORDS.get(env.FACTORY_RECORDS.idFromName(doName(tenant, epoch)));

/** Isolated from both the records ledger and per-epoch projection workflows. */
export const publicationStub = (env: Env, tenant: string) =>
  env.FACTORY_RECORDS.get(env.FACTORY_RECORDS.idFromName(`${tenant}:publication`));

export const liveStub = (env: Env, tenant: string, epoch?: string | null) =>
  env.FACTORY_LIVE.get(env.FACTORY_LIVE.idFromName(doName(tenant, epoch)));
