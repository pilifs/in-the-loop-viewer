/**
 * <live-fragment section="now" hash="abc…">server-rendered HTML</live-fragment>
 *
 * When the state document names a new hash for this section, fetch the immutable fragment at
 * /f/<section>/<hash> and swap it in, with a same-document view transition where supported. The
 * client holds no templates: every fragment is rendered by the server.
 */
import { store, swap } from './store.ts';

class LiveFragment extends HTMLElement {
  private off: (() => void) | null = null;
  private loading = '';

  connectedCallback() {
    this.off = store.subscribe((s) => {
      const section = this.getAttribute('section') as keyof typeof s.sections;
      const next = s.sections[section];
      if (next && next !== this.getAttribute('hash') && next !== this.loading) void this.load(section, next);
    });
  }

  disconnectedCallback() {
    this.off?.();
  }

  private async load(section: string, hash: string) {
    this.loading = hash;
    try {
      const r = await fetch(`/f/${section}/${hash}`);
      if (!r.ok) return;
      const html = await r.text();
      if (this.loading !== hash) return;
      // A stale hash redirects to the current one: keep the hash actually rendered.
      const served = new URL(r.url).pathname.split('/').pop() || hash;
      swap(() => {
        this.innerHTML = html;
        this.setAttribute('hash', served);
      });
    } finally {
      if (this.loading === hash) this.loading = '';
    }
  }
}

if (!customElements.get('live-fragment')) customElements.define('live-fragment', LiveFragment);
