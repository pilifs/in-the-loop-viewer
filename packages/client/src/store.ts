/**
 * A tiny store for the live channel: one state document, shared by every element on the page.
 * Elements subscribe; live-state publishes. No framework, no signals library.
 */
import type { LiveStateDoc } from '@loop/contract/live';

type Listener = (s: LiveStateDoc) => void;

class LiveStore extends EventTarget {
  state: LiveStateDoc | null = null;
  set(s: LiveStateDoc) {
    this.state = s;
    this.dispatchEvent(new CustomEvent('state', { detail: s }));
  }
  subscribe(fn: Listener): () => void {
    const h = (e: Event) => fn((e as CustomEvent<LiveStateDoc>).detail);
    this.addEventListener('state', h);
    if (this.state) fn(this.state);
    return () => this.removeEventListener('state', h);
  }
}

const KEY = '__loopLiveStore';
export const store: LiveStore = ((globalThis as any)[KEY] ??= new LiveStore());

export function reducedMotion(): boolean {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Swap content with a same-document view transition where supported. */
export function swap(update: () => void): void {
  const d = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (d.startViewTransition && !reducedMotion()) d.startViewTransition(update);
  else update();
}
