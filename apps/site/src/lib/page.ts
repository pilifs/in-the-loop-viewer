/**
 * Page chrome loader: splits snapshot-only pages from live-tier pages so a slow or paused
 * FactoryLive RPC can never block Home, Proofs, Factory, Change or About pages.
 */
import { env } from 'cloudflare:workers';
import type { CopyDoc, Freshness, MetaDoc, OgDoc, SnapshotDoc } from '@loop/contract';
import { doc, maybeDoc, pointer, snapshot } from './store.ts';
import { liveModels, type LiveModels } from './live.ts';
import type { TimingSpan } from '../env.d.ts';

export interface Chrome {
  tenant: string;
  epoch: string | null;
  generation: number;
  snap: SnapshotDoc;
  meta: MetaDoc;
  copy: CopyDoc['blocks'];
  /** Present only on routes that explicitly load live state (/live, /queue). */
  live: LiveModels | null;
  fresh: Freshness;
  /** Live timestamp when loaded, otherwise snapshot as-of timestamp. */
  asOf: string | null;
  liveLabel: string | null;
  liveQueued: number;
  t: (key: string, fallback?: string) => string;
  /** Link-preview cards; null for a snapshot projected before cards existed. */
  og: OgDoc | null;
  /** Same-origin immutable URL for the public browse projection (null when disabled or unavailable). */
  browseUrl: string | null;
  /** Same-origin immutable URL for the public viewer v1 SPA projection (null when disabled or unavailable). */
  viewerUrl: string | null;
  /** Content hash of the viewer v1 projection document (used for client keying). */
  viewerHash: string | null;
  /** Reversible SPA rollout switch (enabled by default; disable with VIEWER_SPA=0). */
  spaEnabled: boolean;
}

export async function measure<T>(timings: TimingSpan[] | undefined, name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    timings?.push({ name, dur: performance.now() - t0 });
  }
}

export function warmDisabled(): boolean {
  const e = env as unknown as { BROWSE_WARM?: string };
  return e.BROWSE_WARM === '0' || e.BROWSE_WARM === 'false';
}

export function spaEnabledFor(snap: SnapshotDoc): boolean {
  const e = env as unknown as { VIEWER_SPA?: string };
  if (e.VIEWER_SPA === '0' || e.VIEWER_SPA === 'false') return false;
  if (warmDisabled()) return false;
  return Boolean(snap.documents.viewer);
}

export function browseUrlFor(snap: SnapshotDoc): string | null {
  if (warmDisabled()) return null;
  const hash = snap.documents.browse;
  return hash ? `/browse/${hash}.json` : null;
}

export function viewerInfoFor(snap: SnapshotDoc): { viewerUrl: string | null; viewerHash: string | null } {
  if (warmDisabled()) return { viewerUrl: null, viewerHash: null };
  const hash = snap.documents.viewer;
  return hash ? { viewerUrl: `/viewer/v1/${hash}.json`, viewerHash: hash } : { viewerUrl: null, viewerHash: null };
}

/** Build snapshot-only Chrome from an already-pinned snapshot (lets routes start doc reads in parallel). */
export async function chromeFromSnapshot(
  tenant: string,
  snap: SnapshotDoc,
  timings?: TimingSpan[],
  ptr?: { epoch?: string | null; generation?: number },
): Promise<Chrome> {
  const [meta, copy, og, resolvedPtr] = await measure(timings, 'chrome', () =>
    Promise.all([
      doc(tenant, 'meta', 'meta', snap),
      doc(tenant, 'copy', 'copy', snap),
      maybeDoc(tenant, 'og', 'og', snap),
      ptr ? Promise.resolve(ptr) : pointer(tenant).catch(() => null),
    ]),
  );
  return {
    tenant,
    epoch: resolvedPtr?.epoch ?? snap.epoch ?? null,
    generation: resolvedPtr?.generation ?? snap.generation ?? 1,
    snap,
    meta,
    copy: copy.blocks,
    live: null,
    fresh: 'unknown',
    asOf: meta.asOf,
    liveLabel: null,
    liveQueued: meta.nav.queued,
    t: (key, fallback = '') => copy.blocks[key]?.text ?? fallback,
    og,
    browseUrl: browseUrlFor(snap),
    ...viewerInfoFor(snap),
    spaEnabled: spaEnabledFor(snap),
  };
}

/** Snapshot-only page chrome: zero live RPC on the critical path. */
export async function chrome(tenant: string, timings?: TimingSpan[]): Promise<Chrome> {
  const ptr = await measure(timings, 'ptr', () => pointer(tenant));
  const snap = await measure(timings, 'snap', () => snapshot(tenant, ptr.snapshot));
  return chromeFromSnapshot(tenant, snap, timings, ptr);
}

/** Full live chrome for routes that need live Durable Object state on SSR (/live, /queue). */
export async function liveChrome(tenant: string, timings?: TimingSpan[]): Promise<Chrome & { live: LiveModels }> {
  const ptr = await measure(timings, 'ptr', () => pointer(tenant));
  const snap = await measure(timings, 'snap', () => snapshot(tenant, ptr.snapshot));
  const [base, live] = await Promise.all([
    chromeFromSnapshot(tenant, snap, timings, ptr),
    measure(timings, 'live', () => liveModels(tenant)),
  ]);
  return {
    ...base,
    live,
    fresh: live.freshness,
    asOf: live.asOf ?? base.meta.asOf,
    liveLabel: live.now.label,
    liveQueued: live.now.queued,
  };
}

/** A copy slot that still holds its bracketed placeholder ([Your paragraph…]). */
export function isPlaceholder(text: string): boolean {
  return /^\[[^\]]+\]$/.test(text.trim());
}

export type Section = 'home' | 'live' | 'issues' | 'proofs' | 'factory' | 'trends' | 'queue' | 'about' | 'briefs';
