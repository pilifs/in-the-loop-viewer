import type { FactoryLive } from './live.ts';
import type { FactoryRecords } from './records.ts';

export interface ProjectionParams {
  tenant: string;
  upTo: number;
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
  STRICT_COPY: string;
  /** "strip" (production): drop dev-only raw fields at ingest. Anything else keeps them. */
  DEV_FIELDS: string;
}

export const recordsStub = (env: Env, tenant: string) => env.FACTORY_RECORDS.get(env.FACTORY_RECORDS.idFromName(tenant));
export const liveStub = (env: Env, tenant: string) => env.FACTORY_LIVE.get(env.FACTORY_LIVE.idFromName(tenant));
