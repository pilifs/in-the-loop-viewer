/**
 * Shared live channel store: one state document, one polling-mode channel, active snapshot
 * version tracking (epoch + generation + snapshot), staged update offers, and cached freshness
 * shared by every element and SPA screen. No framework, no signals library.
 */
import type { Freshness, LiveStateDoc } from '@loop/contract/live';
import type { ViewerIndex } from '@loop/contract/viewer';

export interface SnapshotVersion {
  epoch: string | null;
  generation: number;
  snapshot: string;
  snapshotAt: string | null;
  viewerHash: string | null;
  browseHash: string | null;
}

export interface PendingSnapshotUpdate {
  version: SnapshotVersion;
  index: ViewerIndex;
}

export function sameSnapshotVersion(a: SnapshotVersion | null, b: SnapshotVersion | null): boolean {
  if (!a || !b) return false;
  return (a.epoch ?? '') === (b.epoch ?? '') && a.generation === b.generation && a.snapshot === b.snapshot;
}

export function versionKey(v: SnapshotVersion): string {
  return `${v.epoch ?? ''}:${v.generation}:${v.snapshot}:${v.viewerHash ?? ''}`;
}

export function readInitialSnapshotVersion(): SnapshotVersion | null {
  if (typeof document === 'undefined') return null;
  const d = document.documentElement.dataset;
  if (!d.snapshot) return null;
  return {
    epoch: d.epoch || null,
    generation: Number(d.generation) || 1,
    snapshot: d.snapshot,
    snapshotAt: d.snapshotAt || null,
    viewerHash: d.viewerHash || null,
    browseHash: d.browseUrl ? (d.browseUrl.match(/\/browse\/([0-9a-f]+)\.json$/)?.[1] ?? null) : null,
  };
}

type Listener = (s: LiveStateDoc) => void;
type ModeListener = (fast: boolean) => void;
type SnapshotListener = (nextSnapshot: string) => void;
type AdoptedListener = (v: SnapshotVersion) => void;
type OfferedListener = (u: PendingSnapshotUpdate | null) => void;

class LiveStore extends EventTarget {
  state: LiveStateDoc | null = null;
  fresh: Freshness = 'unknown';
  asOf: string | null = null;
  fastMode = false;
  stagedSnapshot: string | null = null;
  activeVersion: SnapshotVersion | null = readInitialSnapshotVersion();
  pendingUpdate: PendingSnapshotUpdate | null = null;

  set(s: LiveStateDoc) {
    this.state = s;
    this.asOf = s.asOf;
    this.dispatchEvent(new CustomEvent('state', { detail: s }));
  }

  setFreshness(f: Freshness, asOf: string | null) {
    this.fresh = f;
    if (asOf !== undefined) this.asOf = asOf;
    this.dispatchEvent(new CustomEvent('fresh', { detail: { fresh: f, asOf: this.asOf } }));
  }

  setPollMode(fast: boolean) {
    if (this.fastMode === fast) return;
    this.fastMode = fast;
    this.dispatchEvent(new CustomEvent('poll-mode', { detail: fast }));
  }

  stageSnapshot(snapshot: string) {
    if (this.stagedSnapshot === snapshot) return;
    this.stagedSnapshot = snapshot;
    this.dispatchEvent(new CustomEvent('snapshot', { detail: snapshot }));
  }

  setActiveVersion(v: SnapshotVersion) {
    this.activeVersion = v;
    this.stagedSnapshot = null;
    this.pendingUpdate = null;
    this.dispatchEvent(new CustomEvent('snapshot-adopted', { detail: v }));
    this.dispatchEvent(new CustomEvent('snapshot-offered', { detail: null }));
  }

  offerSnapshotUpdate(update: PendingSnapshotUpdate | null) {
    this.pendingUpdate = update;
    if (update) this.stagedSnapshot = update.version.snapshot;
    this.dispatchEvent(new CustomEvent('snapshot-offered', { detail: update }));
  }

  subscribe(fn: Listener): () => void {
    const h = (e: Event) => fn((e as CustomEvent<LiveStateDoc>).detail);
    this.addEventListener('state', h);
    if (this.state) fn(this.state);
    return () => this.removeEventListener('state', h);
  }

  onPollMode(fn: ModeListener): () => void {
    const h = (e: Event) => fn((e as CustomEvent<boolean>).detail);
    this.addEventListener('poll-mode', h);
    return () => this.removeEventListener('poll-mode', h);
  }

  onSnapshot(fn: SnapshotListener): () => void {
    const h = (e: Event) => fn((e as CustomEvent<string>).detail);
    this.addEventListener('snapshot', h);
    return () => this.removeEventListener('snapshot', h);
  }

  onSnapshotAdopted(fn: AdoptedListener): () => void {
    const h = (e: Event) => fn((e as CustomEvent<SnapshotVersion>).detail);
    this.addEventListener('snapshot-adopted', h);
    return () => this.removeEventListener('snapshot-adopted', h);
  }

  onSnapshotOffered(fn: OfferedListener): () => void {
    const h = (e: Event) => fn((e as CustomEvent<PendingSnapshotUpdate | null>).detail);
    this.addEventListener('snapshot-offered', h);
    return () => this.removeEventListener('snapshot-offered', h);
  }
}

const KEY = '__loopLiveStore';
export const store: LiveStore = ((globalThis as unknown as Record<string, LiveStore | undefined>)[KEY] ??= new LiveStore());

export function setLivePollingMode(fast: boolean): void {
  store.setPollMode(fast);
}

export function reducedMotion(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}
