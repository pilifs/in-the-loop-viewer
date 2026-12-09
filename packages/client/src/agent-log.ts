/**
 * <agent-log session="…" last="N" first="M" min="K"> around a server-rendered log.
 *
 *  - Appends new events when the state document says the session moved on, from the closed range
 *    /live/log/<session>/<from>-<to> (immutable, so every viewer shares one cached copy).
 *  - Follows the end while the reader is at the bottom; scrolling up pauses following.
 *  - "Load earlier events" prepends older ranges, keeping the reading position.
 *  - ↑ ↓ step through inputs and replies; All / Input-Reply filters without a reload.
 */
import { store } from './store.ts';

const MAX_RANGE = 500;

class AgentLog extends HTMLElement {
  private off: (() => void) | null = null;
  private loading = false;
  private follow = true;
  private cursor = -1;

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
      const last = s.sessions[session];
      if (last && last > this.num('last')) void this.appendRange(session, last);
    });
  }

  disconnectedCallback() {
    this.off?.();
    this.removeEventListener('click', this.onClick);
    this.scroller?.removeEventListener('scroll', this.onScroll);
  }

  private toBottom() {
    const s = this.scroller;
    if (s) s.scrollTop = s.scrollHeight;
  }

  private onScroll = () => {
    const s = this.scroller!;
    const atBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 40;
    if (atBottom !== this.follow) this.setFollow(atBottom);
  };

  private setFollow(on: boolean) {
    this.follow = on;
    this.querySelector('[data-follow]')?.setAttribute('aria-pressed', String(on));
  }

  private async fetchRange(session: string, from: number, to: number): Promise<string | null> {
    const r = await fetch(`/live/log/${encodeURIComponent(session)}/${from}-${to}`);
    return r.ok ? r.text() : null;
  }

  private async appendRange(session: string, newLast: number) {
    if (this.loading) return;
    this.loading = true;
    try {
      let from = this.num('last') + 1;
      while (from <= newLast) {
        const to = Math.min(newLast, from + MAX_RANGE - 1);
        const html = await this.fetchRange(session, from, to);
        if (html === null) break;
        let rows = this.rows;
        if (!rows) {
          // The first events of a session: replace the empty-state note.
          this.scroller?.querySelector('.note.pad')?.remove();
          rows = document.createElement('div');
          rows.className = 'lg-rows';
          this.scroller?.prepend(rows);
        }
        rows.insertAdjacentHTML('beforeend', html);
        this.setAttribute('last', String(to));
        from = to + 1;
      }
      if (this.follow) this.toBottom();
    } finally {
      this.loading = false;
    }
  }

  private async earlier(button: HTMLButtonElement) {
    const session = this.getAttribute('session')!;
    const first = this.num('first');
    const min = this.num('min');
    if (first <= min) return button.remove();
    const from = Math.max(min, first - 200);
    button.disabled = true;
    const html = await this.fetchRange(session, from, first - 1);
    button.disabled = false;
    if (html === null || !this.rows) return;
    const s = this.scroller!;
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
    items[this.cursor]!.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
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
    if (show && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      const io = show.dataset.show === 'io';
      this.toggleAttribute('data-io', io);
      this.querySelectorAll<HTMLElement>('a[data-show]').forEach((a) => {
        if (a.dataset.show === show.dataset.show) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      });
      history.replaceState(null, '', show.href);
      if (this.follow) this.toBottom();
    }
  };
}

if (!customElements.get('agent-log')) customElements.define('agent-log', AgentLog);
