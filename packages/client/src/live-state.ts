/**
 * <live-state poll="3000" asof="ISO" snapasof="ISO" fresh="unknown" defer="true">…chip…</live-state>
 *
 * Single visibility-aware polling owner for /live/state.json.
 *  - Switches seamlessly between 3 s (on Live) and 30 s (elsewhere) when SPA navigation updates
 *    store.setPollMode(), immediately rescheduling any pending timer.
 *  - Deduplicates in-flight reads, pauses while hidden or offline, backs off on errors, and
 *    resumes cleanly on visibilitychange / online / bfcache pageshow.
 *  - Distinguishes snapshot time, last live activity, and disconnection/offline states cleanly.
 *  - Fetches immutable ViewerDocV1 for newer (epoch, generation, snapshot) versions in the
 *    background with sequence guards, swapping atomically on dashboards or offering an in-place
 *    update banner when reading a proof mid-scroll. Preserves the last good version on failure.
 */
import { POLL_FAST_MS, POLL_SLOW_MS, freshness, type Freshness, type LiveStateDoc } from '@loop/contract/live';
import { fetchViewerForVersion } from './browse-store.ts';
import { reducedMotion, sameSnapshotVersion, store, versionKey, type PendingSnapshotUpdate, type SnapshotVersion } from './store.ts';
import { fadeIn, leave, MOTION, EASE } from './motion.ts';
import { expireQueueClaims } from './screens/coverage.ts';
import { announce } from './toast.ts';
import { viewerNav } from './viewer-nav.ts';

const MAX_BACKOFF = 120_000;
const isOnline = () => navigator.onLine !== false;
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
  private updateAbort: AbortController | null = null;
  private updateSeq = 0;
  private fetchingVersionKey = '';
  private inFlight = false;
  private offMode: (() => void) | null = null;
  private offOffered: (() => void) | null = null;
  private offAdopted: (() => void) | null = null;
  private fast = false;
  /** What the chip says, and which kind of status that is. */
  private said = '';
  private kind = '';

  connectedCallback() {
    this.asOf = this.getAttribute('asof') || null;
    this.snapAsOf = this.getAttribute('snapasof') || document.documentElement.dataset.snapshotAt || null;
    this.fresh = (this.getAttribute('fresh') as Freshness) || 'unknown';
    const initPoll = Number(this.getAttribute('poll')) || POLL_SLOW_MS;
    this.fast = initPoll <= POLL_FAST_MS;
    store.fastMode = this.fast;
    store.setFreshness(this.fresh, this.asOf);

    this.offMode = store.onPollMode((fast) => {
      this.fast = fast;
      this.setAttribute('poll', String(fast ? POLL_FAST_MS : POLL_SLOW_MS));
      if (!document.hidden && isOnline()) {
        this.schedule(fast ? 150 : this.interval);
      }
    });

    this.offOffered = store.onSnapshotOffered((update) => {
      if (update) this.renderUpdateBanner(update);
      else this.removeUpdateBanner();
    });

    this.offAdopted = store.onSnapshotAdopted((v) => {
      if (v.snapshotAt) {
        this.snapAsOf = v.snapshotAt;
        this.setAttribute('snapasof', v.snapshotAt);
      }
      this.removeUpdateBanner();
      this.tick();
      announce(`Updated to snapshot ${v.snapshot.slice(0, 12)}.`);
    });

    document.addEventListener('visibilitychange', this.onVisibility);
    addEventListener('pagehide', this.stop);
    addEventListener('pageshow', this.onShow);
    addEventListener('online', this.onOnline);
    addEventListener('offline', this.onOffline);

    this.tick();
    this.ticker = window.setInterval(this.tick, 1000);
    if (!document.hidden && isOnline()) {
      const defer = this.hasAttribute('defer');
      const initialDelay = defer ? 650 : 120;
      this.schedule(initialDelay);
    }
  }

  disconnectedCallback() {
    this.stop();
    this.offMode?.();
    this.offMode = null;
    this.offOffered?.();
    this.offOffered = null;
    this.offAdopted?.();
    this.offAdopted = null;
    document.removeEventListener('visibilitychange', this.onVisibility);
    removeEventListener('pagehide', this.stop);
    removeEventListener('pageshow', this.onShow);
    removeEventListener('online', this.onOnline);
    removeEventListener('offline', this.onOffline);
  }

  private get interval(): number {
    return this.fast || document.documentElement.dataset.guarded === '1' ? POLL_FAST_MS : POLL_SLOW_MS;
  }

  private stop = () => {
    clearTimeout(this.timer);
    clearInterval(this.ticker);
    this.abort?.abort();
    this.abort = null;
    this.updateAbort?.abort();
    this.updateAbort = null;
    this.fetchingVersionKey = '';
    this.inFlight = false;
    this.timer = 0;
    this.ticker = 0;
  };

  private onShow = (e: PageTransitionEvent) => {
    if (!e.persisted) return;
    // A restored DOM predates any withdrawals while the tab was away.
    if (document.documentElement.dataset.guarded === '1') {
      location.reload();
      return;
    }
    this.tick();
    if (!this.ticker) this.ticker = window.setInterval(this.tick, 1000);
    if (!document.hidden && isOnline()) this.schedule(150);
  };

  private onVisibility = () => {
    if (document.hidden) clearTimeout(this.timer);
    else if (isOnline()) this.schedule(150);
  };

  private onOnline = () => {
    this.failures = 0;
    if (!document.hidden) this.schedule(150);
  };

  private onOffline = () => {
    clearTimeout(this.timer);
    this.abort?.abort();
    this.inFlight = false;
    this.tick();
  };

  private schedule(ms: number | null) {
    clearTimeout(this.timer);
    this.timer = 0;
    if (ms === null) return;
    this.timer = window.setTimeout(this.poll, ms);
  }

  private poll = async () => {
    if (this.inFlight || document.hidden || !isOnline()) return;
    this.inFlight = true;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    try {
      const r = await fetch('/live/state.json', { signal: ac.signal, headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(String(r.status));
      const s = (await r.json()) as LiveStateDoc;
      if (ac.signal.aborted) return;
      const guarded = document.documentElement.dataset.guarded === '1';
      if (guarded && (!s.guarded || s.epoch !== store.activeVersion?.epoch ||
          s.generation < (store.activeVersion?.generation ?? 1))) throw new Error('stale protected version');
      if (s.guarded && !guarded) {
        location.reload();
        return;
      }
      this.failures = 0;
      this.asOf = s.asOf;
      if (s.snapshotAt) this.snapAsOf = s.snapshotAt;
      this.tick();
      store.set(s);
      this.handleSnapshotVersion(s);
      this.schedule(document.hidden || !isOnline() ? null : this.interval);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      this.failures += 1;
      this.tick();
      if (isOnline() && !document.hidden) {
        this.schedule(Math.min(MAX_BACKOFF, this.interval * 2 ** this.failures));
      }
    } finally {
      if (this.abort === ac) this.inFlight = false;
    }
  };

  private handleSnapshotVersion(s: LiveStateDoc) {
    if (!s.snapshot) return;
    const next: SnapshotVersion = {
      epoch: s.epoch ?? null,
      generation: s.generation ?? 1,
      snapshot: s.snapshot,
      snapshotAt: s.snapshotAt ?? null,
      viewerHash: s.viewerHash ?? null,
      browseHash: s.browseHash ?? null,
    };

    if (!store.activeVersion) {
      store.activeVersion = next;
      return;
    }
    if (sameSnapshotVersion(store.activeVersion, next)) return;
    if (store.pendingUpdate && sameSnapshotVersion(store.pendingUpdate.version, next)) return;

    store.stageSnapshot(next.snapshot);
    const vKey = versionKey(next);
    if (this.fetchingVersionKey === vKey) return;

    // Without a ViewerDocV1 hash or when SPA is explicitly off, offer a clean reload without losing scroll.
    const spaOff = document.documentElement.dataset.spa === '0';
    if (!next.viewerHash || spaOff) {
      if (s.guarded) location.reload();
      else this.renderReloadBanner();
      return;
    }

    this.fetchingVersionKey = vKey;
    const seq = ++this.updateSeq;
    this.updateAbort?.abort();
    const uac = new AbortController();
    this.updateAbort = uac;

    const screens = viewerNav.ensureScreens();
    const current = () => seq === this.updateSeq && !uac.signal.aborted && this.isConnected;
    void fetchViewerForVersion(s.tenant, next.viewerHash, uac.signal)
      .then(async (idx) => {
        if (!current()) return;
        if (!idx) {
          if (s.guarded) location.reload();
          return;
        }
        if (viewerNav.clearWithdrawals(next, idx)) return;
        if (await screens && current()) viewerNav.applySnapshotUpdate(next, idx, { force: s.guarded });
        else if (s.guarded && current()) location.reload();
      })
      .catch(() => {
        // Preserve the last good version on a transient failure and retry on the next poll.
      })
      .finally(() => {
        if (seq === this.updateSeq) this.fetchingVersionKey = '';
      });
  }

  private removeUpdateBanner() {
    const bar = document.querySelector<HTMLElement>('.snap-refresh:not([inert])');
    if (bar) leave(bar);
  }

  private renderUpdateBanner(update: PendingSnapshotUpdate) {
    announce('An updated assessment is available for this proof.');
    this.removeUpdateBanner();
    this.offer('Updated assessment available', '<button type="button" data-apply-snapshot>Apply update</button>', () => {
      if (store.pendingUpdate === update) viewerNav.applyPendingUpdate();
    });
  }

  private renderReloadBanner() {
    if (document.querySelector('.snap-refresh')) return;
    announce('A newer factory snapshot is available. Reload to view updated figures.');
    this.offer('Newer snapshot available', '<button type="button">Refresh</button>', (button) => {
      button.textContent = 'Refreshing…';
      location.reload();
    });
  }

  /** A message with one button, which stays until it is used or no longer applies. */
  private offer(text: string, button: string, choose: (button: HTMLButtonElement) => void) {
    const bar = document.createElement('div');
    bar.className = 'toast snap-refresh';
    bar.innerHTML = `<span>${text}</span>${button}`;
    const b = bar.querySelector('button')!;
    b.addEventListener('click', () => choose(b));
    document.body.append(bar);
  }

  /** Change the chip's words. A tick just changes them; a new kind of status moves the dot to its new place. */
  private say(kind: string, html: string) {
    const text = this.querySelector<HTMLElement>('[data-ago]');
    if (!text || html === this.said) return;
    const dot = kind !== this.kind && this.kind && !reducedMotion() ? this.querySelector('.dot') : null;
    const from = dot?.getBoundingClientRect().left ?? 0;
    text.innerHTML = this.said = html;
    this.kind = kind;
    if (!dot) return;
    const by = from - dot.getBoundingClientRect().left;
    if (by) dot.animate([{ transform: `translateX(${by}px)` }, { transform: 'none' }], { duration: MOTION.enter, easing: EASE });
    fadeIn(text);
  }

  /** Update the chip text and freshness attribute; clearly distinguish snapshot time, live activity, and disconnection. */
  private tick = () => {
    expireQueueClaims(document);
    const offline = !isOnline();
    const disconnected = offline || this.failures > 0;
    const f: Freshness = disconnected
      ? 'reconnecting'
      : this.asOf
        ? freshness(this.asOf, Date.now())
        : 'unknown';

    const dated = (word: string, iso: string | null) => {
      const { day, time } = iso ? shortDayTime(iso) : { day: '', time: '' };
      return `${word}${day ? ` · ${day}<span class="wide">${time}</span>` : ''}`;
    };
    if (offline) this.say('offline', dated('Offline', this.snapAsOf));
    else if (f === 'reconnecting') this.say('reconnecting', 'Reconnecting…');
    else if (this.asOf) {
      if (f === 'live') this.say('live', `Live · ${rel(Date.now() - Date.parse(this.asOf))}`);
      else this.say('paused', dated('Paused', this.asOf));
    } else if (this.snapAsOf) this.say('snapshot', dated('Snapshot', this.snapAsOf));
    else this.say('none', 'Status unavailable');

    if (this.asOf) {
      const t = new Date(this.asOf);
      if (!Number.isNaN(t.getTime())) {
        const hm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
        document.querySelectorAll('[data-asof-hhmm]').forEach((el) => (el.textContent = hm));
        const ago = rel(Date.now() - t.getTime());
        document.querySelectorAll('[data-asof-ago]').forEach((el) => (el.textContent = ago));
      }
    }
    if (this.snapAsOf) {
      const t = new Date(this.snapAsOf);
      if (!Number.isNaN(t.getTime())) {
        const hm = `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
        document.querySelectorAll('[data-snap-asof-hhmm]').forEach((el) => (el.textContent = hm));
      }
    }

    if (f !== this.fresh) {
      const prev = this.fresh;
      this.fresh = f;
      store.setFreshness(f, this.asOf);
      document.documentElement.dataset.fresh = f;
      this.setAttribute('fresh', f);
      const chip = this.querySelector<HTMLElement>('.chip-live');
      if (chip) chip.dataset.fresh = f;
      if (prev !== 'unknown') {
        announce(
          offline
            ? 'Offline. Showing cached snapshot.'
            : f === 'reconnecting'
              ? 'Reconnecting to the factory…'
              : f === 'paused'
                ? 'Live activity paused.'
                : f === 'live'
                  ? 'Live updates connected.'
                  : '',
        );
      }
    }
  };
}

if (!customElements.get('live-state')) customElements.define('live-state', LiveState);
