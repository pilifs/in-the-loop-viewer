/**
 * What every page needs: the tenant's meta and copy, and the live status for the header chip and
 * the menu. Each route's loader calls this, then loads its own documents.
 */
import type { CopyDoc, Freshness, MetaDoc, SnapshotDoc } from '@loop/contract';
import { doc, snapshot } from './store.ts';
import { liveModels, type LiveModels } from './live.ts';

export interface Chrome {
  tenant: string;
  snap: SnapshotDoc;
  meta: MetaDoc;
  copy: CopyDoc['blocks'];
  live: LiveModels;
  fresh: Freshness;
  t: (key: string, fallback?: string) => string;
}

export async function chrome(tenant: string): Promise<Chrome> {
  const snap = await snapshot(tenant);
  const [meta, copy, live] = await Promise.all([
    doc(tenant, 'meta', 'meta', snap),
    doc(tenant, 'copy', 'copy', snap),
    liveModels(tenant),
  ]);
  return {
    tenant,
    snap,
    meta,
    copy: copy.blocks,
    live,
    fresh: live.freshness,
    t: (key, fallback = '') => copy.blocks[key]?.text ?? fallback,
  };
}

/** A copy slot that still holds its bracketed placeholder ([Your paragraph…]). */
export function isPlaceholder(text: string): boolean {
  return /^\[[^\]]+\]$/.test(text.trim());
}

export type Section = 'home' | 'live' | 'issues' | 'proofs' | 'factory' | 'trends' | 'queue' | 'about' | 'briefs';
