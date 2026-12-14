/**
 * <agent-log session="…" last="N" first="M" min="K"> around a server- or client-rendered log.
 *
 *  - Appends new events when the state document says the session moved on, from the closed range
 *    /live/log/<session>/<from>-<to> (immutable).
 *  - Aborts obsolete range fetches on disconnect or route change; guards late arrivals by session.
 *  - Follows the end while the reader is at the bottom; scrolling up pauses following without
 *    resetting an active reader's scroll position.
 *  - "Load earlier events" prepends older ranges, keeping reading position.
 *  - ↑ ↓ step through inputs and replies; All / Input-Reply updates locally without a reload.
 */
import { store } from './store.ts';

const MAX_RANGE = 500;

class AgentLog extends HTMLElement {
  private off: (() => void) | null = null;
  private loading = false;
  private follow = true;
  private cursor = -1;
  private abort: AbortController | null = null;

  private get scroller() {
    return this.querySelector<HTMLElement>('.log-scroll');
  }
  private get rows() {
    return this.querySelector<HTMLElement>('.lg-rows');
  }
  private num(name: string): number {
    return Number(this.getAttribute(name)) || 0;
  }

  connectedCallback() {
    const session = this.getAttribute('session');
    this.toBottom();
    this.addEventListener('click', this.onClick);
    this.scroller?.addEventListener('scroll', this.onScroll, { passive: true });
    if (!session) return;
    this.off = store.subscribe((s) => {
      if (!this.isConnected || this.getAttribute('session') !== session || navigator.onLine === false) return;
      const last = s.sessions[session];
      if (last && last > this.num('last')) void this.appendRange(session, last);
    });
  }

  disconnectedCallback() {
    this.off?.();
    this.off = null;
    this.abort?.abort();
    this.abort = null;
    this.removeEventListener('click', this.onClick);
    this.scroller?.removeEventListener('scroll', this.onScroll);
  }

  private toBottom() {
    const s = this.scroller;
    if (s) s.scrollTop = s.scrollHeight;
  }

  private onScroll = () => {
    const s = this.scroller;
    if (!s) return;
    const atBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 40;
    if (atBottom !== this.follow) this.setFollow(atBottom);
  };

  private setFollow(on: boolean) {
    this.follow = on;
    this.querySelector('[data-follow]')?.setAttribute('aria-pressed', String(on));
  }

  private async fetchRange(session: string, from: number, to: number, signal: AbortSignal): Promise<string | null> {
    try {
      const r = await fetch(`/live/log/${encodeURIComponent(session)}/${from}-${to}`, { signal });
      return r.ok ? r.text() : null;
    } catch {
      return null;
    }
  }

  private async appendRange(session: string, newLast: number) {
    if (this.loading) return;
    this.loading = true;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    try {
      let from = this.num('last') + 1;
      while (from <= newLast) {
        if (ac.signal.aborted || !this.isConnected || this.getAttribute('session') !== session) break;
        const to = Math.min(newLast, from + MAX_RANGE - 1);
        const html = await this.fetchRange(session, from, to, ac.signal);
        if (html === null || ac.signal.aborted || !this.isConnected || this.getAttribute('session') !== session) break;
        let rows = this.rows;
        if (!rows) {
          this.scroller?.querySelector('.note.pad')?.remove();
          rows = document.createElement('div');
          rows.className = 'lg-rows';
          this.scroller?.prepend(rows);
        }
        rows.insertAdjacentHTML('beforeend', html);
        this.setAttribute('last', String(to));
        from = to + 1;
      }
      if (this.follow && !ac.signal.aborted) this.toBottom();
    } finally {
      this.loading = false;
      if (this.abort === ac) this.abort = null;
    }
  }

  private async earlier(button: HTMLButtonElement) {
    const session = this.getAttribute('session');
    if (!session) return;
    const first = this.num('first');
    const min = this.num('min');
    if (first <= min) return button.remove();
    const from = Math.max(min, first - 200);
    const ac = new AbortController();
    this.abort = ac;
    button.disabled = true;
    const html = await this.fetchRange(session, from, first - 1, ac.signal);
    button.disabled = false;
    if (html === null || !this.rows || ac.signal.aborted || !this.isConnected || this.getAttribute('session') !== session) return;
    const s = this.scroller;
    if (!s) return;
    const before = s.scrollHeight;
    this.rows.insertAdjacentHTML('afterbegin', html);
    s.scrollTop += s.scrollHeight - before;
    this.setAttribute('first', String(from));
    if (from <= min) button.remove();
  }

  private io(): HTMLElement[] {
    return [...this.querySelectorAll<HTMLElement>('.lg-msg[data-io]')];
  }

  private step(dir: 1 | -1) {
    const items = this.io();
    if (!items.length) return;
    this.cursor = this.cursor < 0 ? (dir < 0 ? items.length - 1 : 0) : Math.max(0, Math.min(items.length - 1, this.cursor + dir));
    items.forEach((el, i) => el.classList.toggle('hit', i === this.cursor));
    items[this.cursor]!.scrollIntoView({
      block: 'center',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
    this.setFollow(false);
    const count = this.querySelector('.nav-count');
    if (count) count.textContent = `${this.cursor + 1} of ${items.length}`;
  }

  private onClick = (e: MouseEvent) => {
    const t = e.target as Element;
    const nav = t.closest<HTMLElement>('[data-nav]');
    if (nav) return this.step(nav.dataset.nav === 'up' ? -1 : 1);
    const earlier = t.closest<HTMLButtonElement>('[data-earlier]');
    if (earlier) return void this.earlier(earlier);
    if (t.closest('[data-follow]')) {
      this.setFollow(!this.follow);
      if (this.follow) this.toBottom();
      return;
    }
    const show = t.closest<HTMLAnchorElement>('a[data-show]');
    if (show && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const io = show.dataset.show === 'io';
      this.toggleAttribute('data-io', io);
      this.querySelectorAll<HTMLElement>('a[data-show]').forEach((a) => {
        if (a.dataset.show === show.dataset.show) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      });
      const navApi = (window as unknown as { navigation?: { navigate: (url: string, opts?: Record<string, unknown>) => unknown } }).navigation;
      if (document.documentElement.dataset.spa === '1' && navApi) {
        navApi.navigate(show.href, { history: 'replace', info: { liveShowOnly: true } });
      } else {
        history.replaceState(null, '', show.href);
      }
      if (this.follow) this.toBottom();
    }
  };
}

if (!customElements.get('agent-log')) customElements.define('agent-log', AgentLog);
