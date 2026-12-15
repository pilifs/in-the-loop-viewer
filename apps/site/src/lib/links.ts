/** Links to the public data files (the static host), or through the site when running locally. */
import { env } from 'cloudflare:workers';
import type { MetaDoc, SnapshotDoc } from '@loop/contract';

export function dataUrl(meta: MetaDoc, snap: SnapshotDoc, name: string, guarded = false): string | null {
  const hash = snap.documents[name];
  if (!hash) return null;
  const e = env as unknown as { ENVIRONMENT?: string; STATIC_ORIGIN?: string };
  const base = guarded || e.ENVIRONMENT === 'local' ? '/data/' : e.STATIC_ORIGIN ? `${e.STATIC_ORIGIN.replace(/\/$/, '')}/data/` : meta.tenant.links.data;
  return `${base}${meta.tenant.id}/docs/${hash}.json`;
}
