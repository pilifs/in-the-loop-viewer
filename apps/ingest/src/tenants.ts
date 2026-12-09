/**
 * The tenants this ingest accepts: manifest, adapter and stream schema. Adding a factory is a manifest,
 * an adapter package and a line here; nothing else in the pipeline names a tenant.
 */
import { STREAM_SCHEMAS, StreamValidator, type TenantAdapter, type TenantManifest } from '@loop/contract';
import inTheLoop from '@loop/adapter-in-the-loop';
import inTheLoopManifest from '../../../tenants/in-the-loop/tenant.json' with { type: 'json' };

export interface TenantEntry {
  manifest: TenantManifest;
  adapter: TenantAdapter;
  validator: StreamValidator;
}

const entries: Record<string, () => TenantEntry> = {
  'in-the-loop': () => ({
    manifest: inTheLoopManifest as unknown as TenantManifest,
    adapter: inTheLoop,
    validator: new StreamValidator(STREAM_SCHEMAS['in-the-loop@1']!),
  }),
};

const cache = new Map<string, TenantEntry>();

export function tenant(id: string): TenantEntry | null {
  if (!(id in entries)) return null;
  let t = cache.get(id);
  if (!t) cache.set(id, (t = entries[id]!()));
  return t;
}
