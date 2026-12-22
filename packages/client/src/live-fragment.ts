/**
 * <live-fragment section="now" hash="abc…">server-rendered HTML</live-fragment>
 *
 * When the live state names a new hash for this section, fetch the immutable fragment at
 * /f/<section>/<hash> and change what differs, so rows that stay keep focus and new ones stand out.
 * Aborts stale fetches cleanly on disconnect or newer hash arrival.
 */
import { store } from './store.ts';
import { updateInPlace } from './update-in-place.ts';

class LiveFragment extends HTMLElement {
  private off: (() => void) | null = null;
  private loading = '';
  private abort: AbortController | null = null;

  connectedCallback() {
    this.off = store.subscribe((s) => {
      if (navigator.onLine === false) return;
      const section = this.getAttribute('section') as keyof typeof s.sections;
      const next = s.sections[section];
      if (next && next !== this.getAttribute('hash') && next !== this.loading) void this.load(section, next);
    });
  }

  disconnectedCallback() {
    this.off?.();
    this.off = null;
    this.abort?.abort();
    this.abort = null;
    this.loading = '';
  }

  private async load(section: string, hash: string) {
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    this.loading = hash;
    try {
      const r = await fetch(`/f/${section}/${hash}`, { signal: ac.signal });
      if (!r.ok || ac.signal.aborted || !this.isConnected) return;
      const html = await r.text();
      if (ac.signal.aborted || !this.isConnected || this.loading !== hash) return;
      const served = new URL(r.url).pathname.split('/').pop() || hash;
      updateInPlace(this, html, { news: true });
      this.setAttribute('hash', served);
    } catch {
      // Ignore abort or offline failures; last rendered snapshot content remains visible.
    } finally {
      if (this.loading === hash) this.loading = '';
      if (this.abort === ac) this.abort = null;
    }
  }
}

if (!customElements.get('live-fragment')) customElements.define('live-fragment', LiveFragment);
