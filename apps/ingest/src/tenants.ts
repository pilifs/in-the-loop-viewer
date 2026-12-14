/**
 * The tenants this ingest accepts: manifest, adapter and versioned stream schemas.
 * Routes by tenant AND explicit schema version (e.g. "in-the-loop@1" for legacy local fixtures,
 * "in-the-loop@2" for continuous v2 ingestion), rejecting mismatched versions before accepting data.
 */
import { STREAM_SCHEMAS, StreamValidator, type TenantAdapter, type TenantManifest } from '@loop/contract';
import inTheLoop from '@loop/adapter-in-the-loop';
import inTheLoopManifest from '../../../tenants/in-the-loop/tenant.json' with { type: 'json' };

export interface TenantEntry {
  id: string;
  manifest: TenantManifest;
  adapter: TenantAdapter;
  schema: string;
  version: number;
  validator: StreamValidator;
}

interface TenantDefinition {
  manifest: TenantManifest;
  adapter: TenantAdapter;
  defaultV1Schema: string;
  defaultV2Schema: string;
  schemas: Record<string, string>;
}

const definitions: Record<string, TenantDefinition> = {
  'in-the-loop': {
    manifest: inTheLoopManifest as unknown as TenantManifest,
    adapter: inTheLoop,
    defaultV1Schema: 'in-the-loop@1',
    defaultV2Schema: 'in-the-loop@2',
    schemas: {
      'in-the-loop@1': 'in-the-loop@1',
      'in-the-loop@2': 'in-the-loop@2',
    },
  },
};

const cache = new Map<string, TenantEntry>();

/**
 * Resolve a tenant entry for a specific schema version.
 * Rejects unknown tenants or unsupported/mismatched schema versions by returning null.
 */
export function tenantForSchema(id: string, schemaId: string): TenantEntry | null {
  const def = definitions[id];
  if (!def) return null;
  const resolved = def.schemas[schemaId];
  if (!resolved) return null;
  const schema = STREAM_SCHEMAS[resolved];
  if (!schema || schema.stream !== id) return null;
  const key = `${id}::${resolved}`;
  let entry = cache.get(key);
  if (!entry) {
    entry = {
      id,
      manifest: def.manifest,
      adapter: def.adapter,
      schema: schema.schema,
      version: schema.version,
      validator: new StreamValidator(schema),
    };
    cache.set(key, entry);
  }
  return entry;
}

/** Legacy v1 lookup (preserves snapshot 0 local fixture ingestion). */
export function tenant(id: string): TenantEntry | null {
  const def = definitions[id];
  if (!def) return null;
  return tenantForSchema(id, def.defaultV1Schema);
}

/** Default v2 lookup for continuous pipeline endpoints. */
export function tenantV2(id: string, declaredSchema?: string): TenantEntry | null {
  const def = definitions[id];
  if (!def) return null;
  const want = declaredSchema ?? def.defaultV2Schema;
  if (want !== def.defaultV2Schema) return null;
  return tenantForSchema(id, want);
}
