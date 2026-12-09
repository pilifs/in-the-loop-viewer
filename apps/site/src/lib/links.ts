/** Links to the public data files (the static host), or through the site when running locally. */
import { env } from 'cloudflare:workers';
import type { MetaDoc, SnapshotDoc } from '@loop/contract';

export function dataUrl(meta: MetaDoc, snap: SnapshotDoc, name: string): string | null {
  const hash = snap.documents[name];
  if (!hash) return null;
  const local = (env as unknown as { ENVIRONMENT?: string }).ENVIRONMENT === 'local';
  const base = local ? '/data/' : meta.tenant.links.data;
  return `${base}${meta.tenant.id}/docs/${hash}.json`;
}
