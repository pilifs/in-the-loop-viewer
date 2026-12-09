/**
 * <live-state poll="3000" asof="ISO" fresh="live">…chip…</live-state>
 *
 * Polls /live/state.json (every 3 s on Home and Live, 30 s elsewhere), paused while the page is
 * hidden, with backoff on errors. Ticks the relative time in the chip every second and applies the
 * stale rules: older than 2 minutes reconnects, older than 15 minutes pauses. Only state changes are
 * announced (role=status), never the ticking time. Publishes each state document to the store.
 */
import { freshness, type Freshness, type LiveStateDoc } from '@loop/contract/live';
import { store } from './store.ts';

const MAX_BACKOFF = 120_000;

function rel(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} S AGO`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} MIN AGO`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} H AGO` : `${Math.round(h / 24)} DAYS AGO`;
}

class LiveState extends HTMLElement {
  private timer = 0;
  private ticker = 0;
  private failures = 0;
  private asOf: string | null = null;
  private fresh: Freshness = 'unknown';
  private abort: AbortController | null = null;

  connectedCallback() {
    this.asOf = this.getAttribute('asof') || null;
    this.fresh = (this.getAttribute('fresh') as Freshness) || 'unknown';
    document.addEventListener('visibilitychange', this.onVisibility);
    addEventListener('pagehide', this.stop);
    addEventListener('pageshow', this.onShow);
    this.tick();
    this.ticker = window.setInterval(this.tick, 1000);
    this.schedule(document.hidden ? null : 0);
  }

  disconnectedCallback() {
    this.stop();
    document.removeEventListener('visibilitychange', this.onVisibility);
    removeEventListener('pagehide', this.stop);
    removeEventListener('pageshow', this.onShow);
  }

  private get interval(): number {
    return Number(this.getAttribute('poll')) || 30_000;
  }

  private stop = () => {
    clearTimeout(this.timer);
    clearInterval(this.ticker);
    this.abort?.abort();
    this.timer = 0;
    this.ticker = 0;
  };

  private onShow = (e: PageTransitionEvent) => {
    if (!e.persisted) return;
    this.ticker = window.setInterval(this.tick, 1000);
    this.schedule(0);
  };

  private onVisibility = () => {
    if (document.hidden) clearTimeout(this.timer);
    else this.schedule(0);
  };

  private schedule(ms: number | null) {
    clearTimeout(this.timer);
    if (ms === null) return;
    this.timer = window.setTimeout(this.poll, ms);
  }

  private poll = async () => {
    this.abort?.abort();
    this.abort = new AbortController();
    try {
      const r = await fetch('/live/state.json', { signal: this.abort.signal, headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(String(r.status));
      const s = (await r.json()) as LiveStateDoc;
      this.failures = 0;
      this.asOf = s.asOf;
      this.tick();
      store.set(s);
      this.schedule(document.hidden ? null : this.interval);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      this.failures += 1;
      this.schedule(Math.min(MAX_BACKOFF, this.interval * 2 ** this.failures));
    }
  };

  /** Update the chip text and the freshness attribute; announce only changes of state. */
  private tick = () => {
    const f = freshness(this.asOf, Date.now());
    const text = this.querySelector<HTMLElement>('[data-ago]');
    if (text && this.asOf) {
      const age = Date.now() - Date.parse(this.asOf);
      text.textContent = f === 'live' ? `LIVE · ${rel(age)}` : f === 'reconnecting' ? 'RECONNECTING…' : `LAST UPDATE ${rel(age)}`;
    }
    if (this.asOf) {
      const t = new Date(this.asOf);
      const hm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
      document.querySelectorAll('[data-asof-hhmm]').forEach((el) => (el.textContent = hm));
      const ago = rel(Date.now() - t.getTime()).toLowerCase();
      document.querySelectorAll('[data-asof-ago]').forEach((el) => (el.textContent = `about ${ago}`));
    }
    if (f !== this.fresh) {
      this.fresh = f;
      document.documentElement.dataset.fresh = f;
      this.setAttribute('fresh', f);
      const status = document.getElementById('live-status');
      if (status) status.textContent = f === 'reconnecting' ? 'Reconnecting to the factory…' : f === 'paused' ? 'Live updates are paused.' : f === 'live' ? 'Live updates resumed.' : '';
    }
  };
}

if (!customElements.get('live-state')) customElements.define('live-state', LiveState);
