/**
 * Unified single-fetch data store for the pinned snapshot's public projection.
 *  - Prefers ViewerDocV1 (/viewer/v1/<hash>.json) so one single fetch powers every SPA screen,
 *    drawer, tooltip, and local filter count without ever fetching both viewer and browse.
 *  - Falls back cleanly to legacy BrowseDoc (/browse/<hash>.json) on older snapshots that predate
 *    ViewerDocV1.
 *  - Keyed by tenant + snapshot + document hash; retries after transient failure, rearms missed
 *    background warmups when a hidden tab becomes visible, and respects saveData / 2g.
 */
import type { BrowseChange, BrowseDoc, BrowseProofsRollup, BrowseSummary, Period } from '@loop/contract/browse';
import { buildViewerIndex, isViewerDocV1, type ViewerDocV1, type ViewerIndex } from '@loop/contract/viewer';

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
  return `${d.tenant || ''}:${d.snapshot || ''}:${d.viewerHash || d.viewerUrl || d.browseUrl || ''}`;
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
  if (!targetUrl) return Promise.resolve(null);
  if (!deliberate && (document.hidden || isConstrainedNetwork())) return Promise.resolve(null);

  state.failed = false;
  const init: RequestInit & { priority?: 'low' | 'high' | 'auto' } = {
    headers: { accept: 'application/json' },
    priority: deliberate ? 'high' : 'low',
  };
  const keyAtStart = state.cacheKey;
  state.inflight = fetch(targetUrl, init)
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = await res.json();
      if (state.cacheKey !== keyAtStart) return null;
      if (vUrl) {
        if (!isViewerDocV1(parsed, tenant || undefined)) throw new Error('Viewer schema mismatch');
        state.viewer = buildViewerIndex(parsed as ViewerDocV1);
        state.browse = viewerToBrowseIndex(state.viewer);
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
