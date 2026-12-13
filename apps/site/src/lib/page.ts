/**
 * Page chrome loader: splits snapshot-only pages from live-tier pages so a slow or paused
 * FactoryLive RPC can never block Home, Proofs, Factory, Change or About pages.
 */
import { env } from 'cloudflare:workers';
import type { CopyDoc, Freshness, MetaDoc, OgDoc, SnapshotDoc } from '@loop/contract';
import { doc, maybeDoc, snapshot } from './store.ts';
import { liveModels, type LiveModels } from './live.ts';
import type { TimingSpan } from '../env.d.ts';

export interface Chrome {
  tenant: string;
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
}

export async function measure<T>(timings: TimingSpan[] | undefined, name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    timings?.push({ name, dur: performance.now() - t0 });
  }
}

export function browseUrlFor(snap: SnapshotDoc): string | null {
  const e = env as unknown as { BROWSE_WARM?: string };
  if (e.BROWSE_WARM === '0' || e.BROWSE_WARM === 'false') return null;
  const hash = snap.documents.browse;
  return hash ? `/browse/${hash}.json` : null;
}

/** Build snapshot-only Chrome from an already-pinned snapshot (lets routes start doc reads in parallel). */
export async function chromeFromSnapshot(
  tenant: string,
  snap: SnapshotDoc,
  timings?: TimingSpan[],
): Promise<Chrome> {
  const [meta, copy, og] = await measure(timings, 'chrome', () =>
    Promise.all([
      doc(tenant, 'meta', 'meta', snap),
      doc(tenant, 'copy', 'copy', snap),
      maybeDoc(tenant, 'og', 'og', snap),
    ]),
  );
  return {
    tenant,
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
  };
}

/** Snapshot-only page chrome: zero live RPC on the critical path. */
export async function chrome(tenant: string, timings?: TimingSpan[]): Promise<Chrome> {
  const snap = await measure(timings, 'snap', () => snapshot(tenant));
  return chromeFromSnapshot(tenant, snap, timings);
}

/** Full live chrome for routes that need live Durable Object state on SSR (/live, /queue). */
export async function liveChrome(tenant: string, timings?: TimingSpan[]): Promise<Chrome & { live: LiveModels }> {
  const snap = await measure(timings, 'snap', () => snapshot(tenant));
  const [base, live] = await Promise.all([
    chromeFromSnapshot(tenant, snap, timings),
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
