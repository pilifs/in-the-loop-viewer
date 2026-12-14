/**
 * Shared live channel store: one state document, one polling-mode channel, and cached freshness
 * shared by every element and SPA screen. No framework, no signals library.
 */
import type { Freshness, LiveStateDoc } from '@loop/contract/live';

type Listener = (s: LiveStateDoc) => void;
type ModeListener = (fast: boolean) => void;
type SnapshotListener = (nextSnapshot: string) => void;

class LiveStore extends EventTarget {
  state: LiveStateDoc | null = null;
  fresh: Freshness = 'unknown';
  asOf: string | null = null;
  fastMode = false;
  stagedSnapshot: string | null = null;

  set(s: LiveStateDoc) {
    this.state = s;
    this.asOf = s.asOf;
    this.dispatchEvent(new CustomEvent('state', { detail: s }));
  }

  setFreshness(f: Freshness, asOf: string | null) {
    this.fresh = f;
    if (asOf) this.asOf = asOf;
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
}

const KEY = '__loopLiveStore';
export const store: LiveStore = ((globalThis as unknown as Record<string, LiveStore | undefined>)[KEY] ??= new LiveStore());

export function setLivePollingMode(fast: boolean): void {
  store.setPollMode(fast);
}

export function reducedMotion(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}
