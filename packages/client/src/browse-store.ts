/**
 * Unified single-fetch data store for the active snapshot's public projection.
 *  - Prefers ViewerDocV1 (/viewer/v1/<hash>.json) so one single fetch powers every SPA screen,
 *    drawer, tooltip, and local filter count without ever fetching both viewer and browse.
 *  - Falls back cleanly to legacy BrowseDoc (/browse/<hash>.json) on older snapshots that predate
 *    ViewerDocV1.
 *  - Keyed by tenant + epoch + generation + snapshot + document hash; supports background
 *    prefetching of a newer immutable version and atomic swap without breaking active views.
 */
import type { BrowseChange, BrowseDoc, BrowseProofsRollup, BrowseSummary, Period } from '@loop/contract/browse';
import { buildViewerIndex, isViewerDocV1, type ViewerDocV1, type ViewerIndex } from '@loop/contract/viewer';
import type { SnapshotVersion } from './store.ts';

export interface BrowseIndex {
  doc: BrowseDoc;
  byKey: Map<string, BrowseChange>;
  searchHay: Map<string, string>;
}

interface StoreSingleton {
  cacheKey: string;
  viewer: ViewerIndex | null;
  browse: BrowseIndex | null;
  inflight: Promise<ViewerIndex | BrowseIndex | null> | null;
  failed: boolean;
  visibilityArmed: boolean;
  /** Snapshot-keyed cache of recently fetched immutable ViewerIndexes (max 4). */
  byHash: Map<string, ViewerIndex>;
}

const KEY = Symbol.for('loop.viewerStore');
const g = globalThis as Record<symbol, StoreSingleton | undefined>;
const state: StoreSingleton = (g[KEY] ??= {
  cacheKey: '',
  viewer: null,
  browse: null,
  inflight: null,
  failed: false,
  visibilityArmed: false,
  byHash: new Map(),
});

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export function isConstrainedNetwork(): boolean {
  const nav = navigator as Navigator & { connection?: NetworkInformationLike };
  const conn = nav.connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  return conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g';
}

export function viewerUrl(): string | null {
  return document.documentElement.dataset.viewerUrl || null;
}

export function browseUrl(): string | null {
  return document.documentElement.dataset.browseUrl || null;
}

function currentCacheKey(): string {
  const d = document.documentElement.dataset;
  return `${d.tenant || ''}:${d.epoch || ''}:${d.generation || '1'}:${d.snapshot || ''}:${d.viewerHash || d.viewerUrl || d.browseUrl || ''}`;
}

function syncCacheKey() {
  const k = currentCacheKey();
  if (state.cacheKey && state.cacheKey !== k) {
    state.viewer = null;
    state.browse = null;
    state.inflight = null;
    state.failed = false;
  }
  state.cacheKey = k;
}

export function getViewerIndex(): ViewerIndex | null {
  syncCacheKey();
  return state.viewer;
}

export function getBrowseIndex(): BrowseIndex | null {
  syncCacheKey();
  if (state.browse) return state.browse;
  if (state.viewer) {
    state.browse = viewerToBrowseIndex(state.viewer);
    return state.browse;
  }
  return null;
}

export function isBrowseUnavailable(): boolean {
  syncCacheKey();
  return state.failed;
}

function buildBrowseIndex(doc: BrowseDoc): BrowseIndex {
  const byKey = new Map<string, BrowseChange>();
  const searchHay = new Map<string, string>();
  for (const ch of doc.changes) {
    byKey.set(ch.key, ch);
    searchHay.set(ch.key, `${ch.name} ${ch.project} ${ch.owner ?? ''} ${ch.ref} ${ch.title}`.toLowerCase());
  }
  return { doc, byKey, searchHay };
}

function viewerToBrowseIndex(v: ViewerIndex): BrowseIndex {
  const d = v.doc;
  const summaries = {} as Record<Period, BrowseSummary>;
  const proofs = {} as Record<Period, BrowseProofsRollup>;
  for (const p of ['day', 'week', 'month', 'all'] as const) {
    const s = d.summaries[p];
    summaries[p] = {
      tokensIn: s.tokensIn,
      tokensOut: s.tokensOut,
      cacheHitRatio: s.cacheHitRatio,
      modelCalls: s.modelCalls,
      commits: s.commits,
      jobs: s.jobs,
      changesVerified: s.changesVerified,
    };
    const pr = d.proofs[p];
    proofs[p] = {
      changes: pr.changes,
      withClaims: pr.withClaims,
      withoutClaims: pr.withoutClaims,
      openSource: pr.openSource,
      synthetic: pr.synthetic,
      pullRequests: pr.pullRequests ?? pr.mergedPrs,
      projects: pr.projects,
      outcomes: pr.outcomes,
      issues: pr.issues.all,
    };
  }
  const last7 = (k: string) => d.trends.series.find((s) => s.key === k)?.last7 ?? 0;
  const doc: BrowseDoc = {
    v: 1,
    tenant: d.tenant,
    asOf: d.meta.asOf,
    started: d.meta.started,
    sourceSha: d.meta.source.sha,
    repository: d.meta.tenant.repository,
    periods: d.meta.periods,
    summaries,
    proofs,
    trends: {
      from: d.trends.from,
      to: d.trends.to,
      commitsLast7: last7('commits'),
      modelCallsLast7: last7('modelCalls'),
      tokensInLast7: last7('tokensIn'),
      tokensOutLast7: last7('tokensOut'),
    },
    queue: {
      queued: d.queue.startable,
      families: (d.queue.active ? 1 : 0) + d.queue.waiting.length,
      activeTitle: d.queue.active?.title ?? d.queue.active?.id ?? null,
      asOf: d.queue.asOf,
    },
    featured: d.home.featured,
    changes: d.changes,
  };
  return { doc, byKey: v.byKey, searchHay: v.searchHay };
}

function memoViewer(tenant: string, hash: string, idx: ViewerIndex): void {
  const k = `${tenant}:${hash}`;
  state.byHash.delete(k);
  state.byHash.set(k, idx);
  if (state.byHash.size > 4) state.byHash.delete(state.byHash.keys().next().value!);
}

/**
 * Fetch an immutable ViewerDocV1 for a specific candidate snapshot without mutating the active
 * store. Returns null on network/schema error or abort so the caller preserves the last good state.
 */
export async function fetchViewerForVersion(
  tenant: string,
  viewerHash: string,
  signal?: AbortSignal,
): Promise<ViewerIndex | null> {
  if (!/^[0-9a-f]{64}$/.test(viewerHash)) return null;
  const memoKey = `${tenant}:${viewerHash}`;
  const cached = state.byHash.get(memoKey);
  if (cached && document.documentElement.dataset.guarded !== '1') return cached;
  try {
    const res = await fetch(`/viewer/v1/${viewerHash}.json`, {
      signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok || signal?.aborted) return null;
    const parsed = await res.json();
    if (signal?.aborted) return null;
    if (!isViewerDocV1(parsed, tenant || undefined)) return null;
    const idx = buildViewerIndex(parsed as ViewerDocV1);
    memoViewer(tenant, viewerHash, idx);
    return idx;
  } catch {
    return null;
  }
}

/**
 * Atomically switch the document dataset and in-memory viewer/browse stores to a prefetched version.
 * Everything updates together so no screen or tooltip ever mixes old and new snapshot data.
 */
export function adoptViewerVersion(version: SnapshotVersion, nextIndex: ViewerIndex): void {
  const d = document.documentElement.dataset;
  d.snapshot = version.snapshot;
  d.generation = String(version.generation);
  if (version.epoch) d.epoch = version.epoch;
  else delete d.epoch;
  if (version.snapshotAt) d.snapshotAt = version.snapshotAt;
  if (version.viewerHash) {
    d.viewerHash = version.viewerHash;
    d.viewerUrl = `/viewer/v1/${version.viewerHash}.json`;
    if (d.guarded === '1') state.byHash.clear();
    // An earlier cached snapshot must not resurrect a removed finding or alias.
    for (const [key, previous] of state.byHash) {
      for (const id of previous.regressionsById.keys()) {
        if (!nextIndex.regressionsById.has(id)) {
          state.byHash.delete(key);
          break;
        }
      }
    }
    memoViewer(d.tenant || '', version.viewerHash, nextIndex);
  }
  if (version.browseHash) {
    d.browseUrl = `/browse/${version.browseHash}.json`;
  }
  state.cacheKey = currentCacheKey();
  state.viewer = nextIndex;
  state.browse = viewerToBrowseIndex(nextIndex);
  state.inflight = null;
  state.failed = false;
}

/**
 * Start or join the single projection fetch for this document.
 * Prefers ViewerDocV1 when available; falls back to legacy BrowseDoc on older snapshots.
 */
export function warmViewer(deliberate = false): Promise<ViewerIndex | null> {
  syncCacheKey();
  if (state.viewer) return Promise.resolve(state.viewer);
  if (state.inflight) return state.inflight.then(() => state.viewer);
  if (state.failed && !deliberate) return Promise.resolve(null);

  const vUrl = viewerUrl();
  const bUrl = vUrl ? null : browseUrl();
  const targetUrl = vUrl ?? bUrl;
  const tenant = document.documentElement.dataset.tenant || '';
  const vHash = document.documentElement.dataset.viewerHash || '';
  if (!targetUrl) return Promise.resolve(null);
  if (document.documentElement.dataset.guarded !== '1' && vHash && state.byHash.has(`${tenant}:${vHash}`)) {
    state.viewer = state.byHash.get(`${tenant}:${vHash}`)!;
    state.browse = viewerToBrowseIndex(state.viewer);
    return Promise.resolve(state.viewer);
  }
  if (!deliberate && (document.hidden || isConstrainedNetwork())) return Promise.resolve(null);

  state.failed = false;
  const init: RequestInit & { priority?: 'low' | 'high' | 'auto' } = {
    headers: { accept: 'application/json' },
    priority: deliberate ? 'high' : 'low',
  };
  const keyAtStart = state.cacheKey;
  // A request with no answer at all is dropped, so that it can be made again. A slow download is left to finish.
  const stalled = new AbortController();
  const patience = setTimeout(() => stalled.abort(), deliberate ? 30_000 : 6_000);
  state.inflight = fetch(targetUrl, { ...init, signal: stalled.signal })
    .finally(() => clearTimeout(patience))
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = await res.json();
      if (state.cacheKey !== keyAtStart) return null;
      if (vUrl) {
        if (!isViewerDocV1(parsed, tenant || undefined)) throw new Error('Viewer schema mismatch');
        state.viewer = buildViewerIndex(parsed as ViewerDocV1);
        state.browse = viewerToBrowseIndex(state.viewer);
        if (vHash) memoViewer(tenant, vHash, state.viewer);
        return state.viewer;
      }
      const b = parsed as Partial<BrowseDoc>;
      if (b.v !== 1 || (tenant && b.tenant !== tenant) || !Array.isArray(b.changes) || !b.proofs || !b.periods) {
        throw new Error('Browse schema mismatch');
      }
      state.browse = buildBrowseIndex(b as BrowseDoc);
      return state.browse;
    })
    .catch(() => {
      if (state.cacheKey === keyAtStart) {
        state.failed = true;
        state.inflight = null;
      }
      return null;
    });
  return state.inflight.then(() => state.viewer);
}

/** Legacy compatibility entry point: shares the exact same single fetch as warmViewer(). */
export function warmBrowse(deliberate = false): Promise<BrowseIndex | null> {
  return warmViewer(deliberate).then(() => getBrowseIndex());
}

/** Rearm a missed background warmup when a hidden tab becomes visible. */
export function armVisibilityWarmup(onVisible: () => void): void {
  if (state.visibilityArmed) return;
  state.visibilityArmed = true;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.viewer && !state.browse && !isConstrainedNetwork()) {
      onVisible();
    }
  });
}

/** Legacy helper kept for pre-SPA entries; delegates to warmViewer after first paint. */
export function scheduleAutoWarm(): void {
  if (state.viewer || state.browse || state.inflight || (!viewerUrl() && !browseUrl())) return;
  if (document.hidden) {
    armVisibilityWarmup(() => void warmViewer(false));
    return;
  }
  if (isConstrainedNetwork()) return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (!document.hidden && !isConstrainedNetwork()) void warmViewer(false);
    });
  });
}
