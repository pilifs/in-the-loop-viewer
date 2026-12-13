/**
 * Single-fetch warm browse store: loads the pinned snapshot's immutable BrowseDoc once per document
 * lifetime, validates tenant/schema, indexes changes for instant O(1) lookup and local filtering,
 * and respects data-saving preferences and hidden tabs.
 */
import type { BrowseChange, BrowseDoc } from '@loop/contract/browse';

export interface BrowseIndex {
  doc: BrowseDoc;
  byKey: Map<string, BrowseChange>;
  searchHay: Map<string, string>;
}

interface BrowseSingleton {
  cached: BrowseIndex | null;
  inflight: Promise<BrowseIndex | null> | null;
  failed: boolean;
  autoScheduled: boolean;
}

const KEY = Symbol.for('loop.browseStore');
const g = globalThis as Record<symbol, BrowseSingleton | undefined>;
const state: BrowseSingleton = (g[KEY] ??= {
  cached: null,
  inflight: null,
  failed: false,
  autoScheduled: false,
});

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

function isConstrained(): boolean {
  const nav = navigator as Navigator & { connection?: NetworkInformationLike };
  const conn = nav.connection;
  if (!conn) return false;
  if (conn.saveData) return true;
  return conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g';
}

export function browseUrl(): string | null {
  return document.documentElement.dataset.browseUrl || null;
}

export function getBrowseIndex(): BrowseIndex | null {
  return state.cached;
}

export function isBrowseUnavailable(): boolean {
  return state.failed;
}

function buildIndex(doc: BrowseDoc): BrowseIndex {
  const byKey = new Map<string, BrowseChange>();
  const searchHay = new Map<string, string>();
  for (const ch of doc.changes) {
    byKey.set(ch.key, ch);
    searchHay.set(
      ch.key,
      `${ch.name} ${ch.project} ${ch.owner ?? ''} ${ch.ref} ${ch.title}`.toLowerCase(),
    );
  }
  return { doc, byKey, searchHay };
}

/**
 * Start or join the single browse fetch for this document.
 * @param deliberate true when triggered by user intent (hover/focus/click); ignores saveData gate.
 */
export function warmBrowse(deliberate = false): Promise<BrowseIndex | null> {
  if (state.cached) return Promise.resolve(state.cached);
  if (state.inflight) return state.inflight;
  if (state.failed && !deliberate) return Promise.resolve(null);
  const url = browseUrl();
  const tenant = document.documentElement.dataset.tenant || '';
  if (!url) return Promise.resolve(null);
  if (!deliberate && (document.hidden || isConstrained())) return Promise.resolve(null);

  state.failed = false;
  const init: RequestInit & { priority?: 'low' | 'high' | 'auto' } = {
    headers: { accept: 'application/json' },
    priority: deliberate ? 'high' : 'low',
  };
  state.inflight = fetch(url, init)
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const parsed = (await res.json()) as Partial<BrowseDoc>;
      if (
        parsed.v !== 1 ||
        (tenant && parsed.tenant !== tenant) ||
        !Array.isArray(parsed.changes) ||
        !parsed.proofs ||
        !parsed.periods
      ) {
        throw new Error('Browse schema mismatch');
      }
      state.cached = buildIndex(parsed as BrowseDoc);
      return state.cached;
    })
    .catch(() => {
      state.failed = true;
      state.inflight = null;
      return null;
    });
  return state.inflight;
}

/** Schedule one background warm-up after the initial render opportunity. */
export function scheduleAutoWarm(): void {
  if (state.autoScheduled || state.cached || state.inflight || !browseUrl()) return;
  state.autoScheduled = true;
  if (document.hidden || isConstrained()) return;
  const trigger = () => {
    if (document.hidden || isConstrained()) return;
    void warmBrowse(false);
  };
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
      if (typeof w.requestIdleCallback === 'function') {
        w.requestIdleCallback(trigger, { timeout: 1200 });
      } else {
        window.setTimeout(trigger, 140);
      }
    });
  });
}
