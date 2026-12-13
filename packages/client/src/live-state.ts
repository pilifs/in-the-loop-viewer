/**
 * <live-state poll="3000" asof="ISO" snapasof="ISO" fresh="unknown" defer="true">…chip…</live-state>
 *
 * Polls /live/state.json (paused while hidden, with backoff on errors) and publishes updates to the
 * shared store. Avoids firing a competing fetch before first paint when `defer` is set, keeps honest
 * snapshot wording when live state is unknown or paused, and notifies when a newer snapshot arrives.
 */
import { freshness, type Freshness, type LiveStateDoc } from '@loop/contract/live';
import { store } from './store.ts';

const MAX_BACKOFF = 120_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function rel(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function shortDayTime(iso: string): { day: string; time: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { day: '', time: '' };
  const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  const time = `, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
  return { day, time };
}

class LiveState extends HTMLElement {
  private timer = 0;
  private ticker = 0;
  private failures = 0;
  private asOf: string | null = null;
  private snapAsOf: string | null = null;
  private fresh: Freshness = 'unknown';
  private abort: AbortController | null = null;
  private initialSnapshot: string | null = null;
  private refreshOffered = false;

  connectedCallback() {
    this.asOf = this.getAttribute('asof') || null;
    this.snapAsOf = this.getAttribute('snapasof') || null;
    this.fresh = (this.getAttribute('fresh') as Freshness) || 'unknown';
    this.initialSnapshot = document.documentElement.dataset.snapshot || null;
    document.addEventListener('visibilitychange', this.onVisibility);
    addEventListener('pagehide', this.stop);
    addEventListener('pageshow', this.onShow);
    this.tick();
    this.ticker = window.setInterval(this.tick, 1000);
    if (!document.hidden) {
      const defer = this.hasAttribute('defer');
      const initialDelay = defer ? 650 : 120;
      this.schedule(initialDelay);
    }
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
    this.schedule(150);
  };

  private onVisibility = () => {
    if (document.hidden) clearTimeout(this.timer);
    else this.schedule(150);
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
      if (this.initialSnapshot && s.snapshot && s.snapshot !== this.initialSnapshot && !this.refreshOffered) {
        this.refreshOffered = true;
        this.announceNewSnapshot();
      }
      this.schedule(document.hidden ? null : this.interval);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      this.failures += 1;
      this.schedule(Math.min(MAX_BACKOFF, this.interval * 2 ** this.failures));
    }
  };

  private announceNewSnapshot() {
    const status = document.getElementById('live-status');
    if (status) status.textContent = 'A newer factory snapshot is available. Reload to view updated figures.';
    if (document.querySelector('.snap-refresh')) return;
    const bar = document.createElement('div');
    bar.className = 'toast snap-refresh';
    bar.setAttribute('role', 'status');
    bar.innerHTML = 'Newer snapshot available · <button type="button" style="background:none;border:0;color:inherit;text-decoration:underline;cursor:pointer;font-weight:600">Refresh</button>';
    bar.querySelector('button')?.addEventListener('click', () => location.reload());
    document.body.appendChild(bar);
  }

  /** Update the chip text and freshness attribute; announce only state transitions. */
  private tick = () => {
    const f: Freshness = this.asOf ? freshness(this.asOf, Date.now()) : this.fresh;
    const text = this.querySelector<HTMLElement>('[data-ago]');
    const refIso = this.asOf ?? this.snapAsOf;
    if (text && this.asOf) {
      const age = Date.now() - Date.parse(this.asOf);
      if (f === 'live') {
        text.textContent = `Live · ${rel(age)}`;
      } else if (f === 'reconnecting') {
        text.textContent = 'Reconnecting…';
      } else {
        const dt = shortDayTime(this.asOf);
        text.innerHTML = `Paused${dt.day ? ` · ${dt.day}<span class="wide">${dt.time}</span>` : ''}`;
      }
    }
    if (refIso) {
      const t = new Date(refIso);
      if (!Number.isNaN(t.getTime())) {
        const hm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
        document.querySelectorAll('[data-asof-hhmm]').forEach((el) => (el.textContent = hm));
        const ago = rel(Date.now() - t.getTime());
        document.querySelectorAll('[data-asof-ago]').forEach((el) => (el.textContent = ago));
      }
    }
    if (f !== this.fresh) {
      const prev = this.fresh;
      this.fresh = f;
      document.documentElement.dataset.fresh = f;
      this.setAttribute('fresh', f);
      const chip = this.querySelector<HTMLElement>('.chip-live');
      if (chip) chip.dataset.fresh = f;
      const status = document.getElementById('live-status');
      if (status && prev !== 'unknown') {
        status.textContent =
          f === 'reconnecting'
            ? 'Reconnecting to the factory…'
            : f === 'paused'
              ? 'Live updates are paused.'
              : f === 'live'
                ? 'Live updates resumed.'
                : '';
      }
    }
  };
}

if (!customElements.get('live-state')) customElements.define('live-state', LiveState);
