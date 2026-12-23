/**
 * <agent-log stream="…" session="…" last="N" first="M" min="K" target="T" dropped="D" resume-cutoff="ISO">
 *
 * Hardened read-only live terminal stream viewer:
 *  - Fetches uncached (no-store) ranges from /live/log/<stream>/<from>-<to>.
 *  - Aborts obsolete range fetches on stream switch, pause, disconnect, or newer request.
 *  - Verifies returned headers and actual row sequence positions; NEVER advances `last` past an
 *    empty response.
 *  - Enforces log pause immediately (clears visible rows, aborts in-flight fetches, keeps status
 *    live) and rejects delayed text from before the active resume cutoff.
 *  - Shows activity gap notices when sequence jumps or dropped counts are reported.
 *  - Bounds DOM history and preserves exact reading scroll position when Follow is off.
 */
import { int } from '@loop/contract/format';
import type { LiveStateDoc, LiveStreamSummary } from '@loop/contract/live';
import './brew-wait.ts';
import { fadeIn, riseIn } from './motion.ts';
import { isStale, logNote, logTail, NO_INPUTS } from './screens/empty.ts';
import { store } from './store.ts';

const MAX_RANGE = 250;
const INITIAL_WINDOW = 80;
const MAX_DOM_ROWS_FOLLOW = 500;
const MAX_DOM_ROWS_PAUSED = 1200;

interface ParsedRange {
  paused: boolean;
  resumeCutoff: string | null;
  serverFirst: number;
  serverLast: number;
  nextSeq: number;
  previousSeq: number;
  dropped: number;
  html: string;
}

function rowBounds(el: Element): { first: number; last: number } | null {
  const s = Number(el.getAttribute('data-seq') || '0');
  if (!s) return null;
  const l = Number(el.getAttribute('data-last') || String(s)) || s;
  return { first: s, last: l };
}

class AgentLog extends HTMLElement {
  private off: (() => void) | null = null;
  private loading = false;
  private follow = true;
  private cursor = -1;
  private abort: AbortController | null = null;
  private fetchGen = 0;
  private pendingTarget = 0;
  private resumeCutoff: string | null = null;
  private paused = false;
  private epoch: string | null | undefined;
  /** What stands in for the rows, as last written here. */
  private noted = '';

  private get streamKey(): string {
    return this.getAttribute('stream') || this.getAttribute('session') || '';
  }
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
    this.resumeCutoff = this.getAttribute('resume-cutoff') || null;
    this.paused = this.hasAttribute('paused') && this.getAttribute('paused') !== '0';
    this.toBottom();
    this.addEventListener('click', this.onClick);
    this.scroller?.addEventListener('scroll', this.onScroll, { passive: true });
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);

    const dropped = this.num('dropped');
    if (dropped > 0 && !this.paused) this.updateGapBanner(dropped);

    const key = this.streamKey;
    if (!key) return;

    this.off = store.subscribe((s) => this.onState(s));

    // Kick off initial tail fetch immediately if SSR shell already knows events exist.
    const target = this.num('target');
    if (!this.paused && navigator.onLine !== false && target > 0 && this.num('last') === 0) {
      void this.loadInitialOrAppend(key, this.num('min') || 1, target);
    }
  }

  disconnectedCallback() {
    this.off?.();
    this.off = null;
    this.cancelInflight();
    this.removeEventListener('click', this.onClick);
    this.scroller?.removeEventListener('scroll', this.onScroll);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
  }

  private cancelInflight() {
    this.fetchGen += 1;
    this.abort?.abort();
    this.abort = null;
    this.loading = false;
    this.pendingTarget = 0;
  }

  private onOnline = () => {
    const s = store.state;
    if (s) this.onState(s);
  };

  private onOffline = () => {
    this.cancelInflight();
    this.updateTail(null, true);
    if (!this.paused) this.note({ offline: true });
  };

  private resolveStream(s: LiveStateDoc, key: string): LiveStreamSummary | null {
    if (s.streams?.[key]) return s.streams[key]!;
    if (s.epoch) return null;
    if (s.streams) {
      for (const info of Object.values(s.streams)) {
        if (info.streamId === key || info.streamId.startsWith(key) || info.session === key) return info;
      }
    }
    const seq = s.sessions[key];
    if (typeof seq === 'number') {
      return {
        streamId: key,
        session: this.getAttribute('session') || key,
        entry: s.now.run,
        phase: s.now.step,
        firstSeq: this.num('min') || 1,
        lastSeq: seq,
        lastAt: s.asOf,
        since: null,
        endedAt: null,
        dropped: 0,
        running: !s.now.idle,
        headless: false,
        model: null,
        effort: null,
        client: null,
      };
    }
    return null;
  }

  private onState(s: LiveStateDoc) {
    if (!this.isConnected) return;
    const key = this.streamKey;
    if (!key) return;

    if (this.epoch !== undefined && this.epoch !== s.epoch) {
      this.enterPausedState(); // never combine display positions across epochs
    }
    this.epoch = s.epoch;
    const info = this.resolveStream(s, key);
    const offline = navigator.onLine === false;
    this.updateTail(info, offline, isStale(s.asOf));

    // Enforce resume cutoff before processing any rows.
    const nextCutoff = s.resumeCutoff ?? null;
    if (nextCutoff && (!this.resumeCutoff || nextCutoff > this.resumeCutoff)) {
      this.cancelInflight();
      this.resumeCutoff = nextCutoff;
      this.setAttribute('resume-cutoff', nextCutoff);
      this.prunePreCutoffRows(nextCutoff);
    }

    // Pause enforcement: immediately abort fetches, clear visible rows, keep safe status running.
    if (s.logsPaused) {
      this.enterPausedState();
      return;
    }

    if (this.paused) {
      this.paused = false;
      this.removeAttribute('paused');
    }

    this.note({ offline, stream: info, stale: isStale(s.asOf), ended: info?.endedAt ?? this.getAttribute('ended') });
    if (!info) return;
    if (info.firstSeq > 0) {
      this.setAttribute('min', String(info.firstSeq));
      if (this.num('last') && this.num('last') + 1 < info.firstSeq) {
        this.updateGapBanner(Math.max(info.dropped, info.firstSeq - this.num('last') - 1));
      }
    }
    if (info.dropped > 0) {
      this.setAttribute('dropped', String(info.dropped));
      this.updateGapBanner(info.dropped);
    }

    if (navigator.onLine === false) return;
    const target = info.lastSeq;
    if (target > 0 && target > this.num('last')) {
      void this.loadInitialOrAppend(key, info.firstSeq || 1, target);
    }
  }

  private enterPausedState() {
    this.paused = true;
    this.setAttribute('paused', '1');
    this.cancelInflight();
    this.rows?.remove();
    this.noted = '';
    this.scroller?.querySelector('[data-earlier]')?.remove();
    this.scroller?.querySelector('[data-gap-banner]')?.remove();
    this.setAttribute('last', '0');
    this.setAttribute('first', '0');
    this.cursor = -1;
    const navCount = this.querySelector('.nav-count');
    if (navCount) navCount.textContent = '';

    this.note({ paused: true });
    this.checkInputs();
  }

  /** Say why there are no rows, for as long as there are none. */
  private note(why: Omit<Parameters<typeof logNote>[0], 'chosen'>) {
    if (this.rows || !this.scroller) return;
    const html = logNote({ ...why, chosen: true });
    if (html === this.noted) return;
    this.noted = html;
    let note = this.scroller.querySelector<HTMLElement>('[data-log-note]');
    if (!note) {
      note = document.createElement('p');
      note.className = 'note pad';
      note.setAttribute('data-log-note', '');
      this.scroller.prepend(note);
    }
    const before = note.textContent;
    note.innerHTML = html;
    if (before !== note.textContent) fadeIn(note);
  }

  /** "Input / Reply" can leave nothing of a log that is all tool calls. */
  private checkInputs() {
    const none = !this.io().length;
    this.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((b) => (b.disabled = none));
    const shown = this.querySelector('[data-no-inputs]');
    if (!none || !this.rows || !this.hasAttribute('data-io')) return shown?.remove();
    if (shown) return;
    const p = document.createElement('p');
    p.className = 'note pad';
    p.setAttribute('data-no-inputs', '');
    const all = this.querySelector<HTMLAnchorElement>('.seg a[data-show="all"]')!;
    p.innerHTML = `${NO_INPUTS} <button type="button" class="as-link">Show all events</button>`;
    p.querySelector('button')!.addEventListener('click', () => all.click());
    this.rows.after(p);
  }

  private prunePreCutoffRows(cutoff: string) {
    const rows = this.rows;
    if (!rows) return;
    for (const child of [...rows.children]) {
      const at = child.getAttribute('data-at');
      if (at && at < cutoff) {
        child.remove();
        continue;
      }
      if (child.classList.contains('lg-fold')) {
        for (const inner of [...child.querySelectorAll('.lg-tool')]) {
          const innerAt = inner.getAttribute('data-at');
          if (innerAt && innerAt < cutoff) inner.remove();
        }
        if (!child.querySelector('.lg-tool')) child.remove();
      }
    }
    const remaining = [...rows.children].map(rowBounds).filter((x): x is { first: number; last: number } => Boolean(x));
    if (remaining.length === 0) {
      rows.remove();
      this.noted = '';
      this.setAttribute('first', '0');
      this.setAttribute('last', '0');
    } else {
      this.setAttribute('first', String(remaining[0]!.first));
      this.setAttribute('last', String(remaining[remaining.length - 1]!.last));
    }
  }

  private updateTail(info: LiveStreamSummary | null, offline: boolean, stale = false) {
    const tail = this.querySelector<HTMLElement>('[data-tail-label]');
    if (tail) tail.innerHTML = logTail({ running: Boolean(info?.running), lastAt: info?.lastAt ?? null, offline, stale, missing: !info });
  }

  private updateGapBanner(dropped: number) {
    if (dropped <= 0 || !this.scroller) return;
    let banner = this.scroller.querySelector<HTMLElement>('[data-gap-banner]');
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'lg-gap';
      banner.setAttribute('role', 'note');
      banner.setAttribute('data-gap-banner', '');
      this.scroller.prepend(banner);
    }
    banner.innerHTML = `<span></span><span>··· ${int(dropped)} ${dropped === 1 ? 'activity event' : 'activity events'} dropped before retained log</span>`;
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

  private async fetchRange(stream: string, from: number, to: number, signal: AbortSignal): Promise<ParsedRange | null> {
    try {
      const r = await fetch(`/live/log/${encodeURIComponent(stream)}/${from}-${to}`, {
        signal,
        cache: 'no-store',
        headers: { accept: 'text/html' },
      });
      if (!r.ok) return null;
      const epoch = r.headers.get('x-loop-log-epoch');
      if (epoch && this.epoch && epoch !== this.epoch) return null;
      const nextSeq = Number(r.headers.get('x-loop-log-next'));
      const previousSeq = Number(r.headers.get('x-loop-log-previous'));
      const paused = r.headers.get('x-loop-log-paused') === '1';
      const resumeCutoff = r.headers.get('x-loop-resume-cutoff') || null;
      const serverFirst = Number(r.headers.get('x-loop-log-first') || '0') || 0;
      const serverLast = Number(r.headers.get('x-loop-log-last') || '0') || 0;
      const dropped = Number(r.headers.get('x-loop-log-dropped') || '0') || 0;
      const html = await r.text();
      return { paused, resumeCutoff, serverFirst, serverLast, dropped, html, nextSeq, previousSeq };
    } catch {
      return null;
    }
  }

  /**
   * Parse fetched HTML offline, reject delayed rows older than resumeCutoff, deduplicate sequences,
   * and extract the exact min/max sequence numbers present in the accepted elements.
   */
  private sanitizeRangeHtml(
    html: string,
    opts: { minExclusive?: number; maxExclusive?: number; cutoff: string | null },
  ): { fragment: DocumentFragment; minSeq: number; maxSeq: number; count: number } {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const frag = document.createDocumentFragment();
    let minSeq = Infinity;
    let maxSeq = 0;
    let count = 0;

    for (const node of [...tpl.content.children]) {
      // Pass through server-generated gap markers safely.
      if (node.classList.contains('lg-gap')) {
        frag.appendChild(node);
        continue;
      }
      if (opts.cutoff) {
        const at = node.getAttribute('data-at');
        if (at && at < opts.cutoff) continue;
        if (node.classList.contains('lg-fold')) {
          for (const inner of [...node.querySelectorAll('.lg-tool')]) {
            const innerAt = inner.getAttribute('data-at');
            if (innerAt && innerAt < opts.cutoff) inner.remove();
          }
          const remaining = [...node.querySelectorAll('.lg-tool')];
          if (remaining.length === 0) continue;
          const f = remaining[0]!.getAttribute('data-seq');
          const l = remaining[remaining.length - 1]!.getAttribute('data-seq');
          if (f) node.setAttribute('data-seq', f);
          if (l) node.setAttribute('data-last', l);
        }
      }
      const b = rowBounds(node);
      if (!b) continue;
      if (opts.minExclusive !== undefined && b.last <= opts.minExclusive) continue;
      if (opts.maxExclusive !== undefined && b.first >= opts.maxExclusive) continue;
      if (b.first < minSeq) minSeq = b.first;
      if (b.last > maxSeq) maxSeq = b.last;
      count += 1;
      frag.appendChild(node);
    }

    return { fragment: frag, minSeq: minSeq === Infinity ? 0 : minSeq, maxSeq, count };
  }

  private ensureRowsContainer(): HTMLElement | null {
    let rows = this.rows;
    if (rows) return rows;
    if (!this.scroller) return null;
    this.scroller.querySelector('[data-log-note]')?.remove();
    rows = document.createElement('div');
    rows.className = 'lg-rows';
    const tail = this.scroller.querySelector('.tail');
    if (tail) this.scroller.insertBefore(rows, tail);
    else this.scroller.appendChild(rows);
    return rows;
  }

  private ensureEarlierButton() {
    if (!this.scroller) return;
    const first = this.num('first');
    const min = this.num('min');
    const existing = this.scroller.querySelector<HTMLButtonElement>('[data-earlier]');
    if (first > min && min > 0) {
      if (!existing) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'earlier';
        btn.setAttribute('data-earlier', '');
        btn.textContent = 'Load earlier events';
        const rows = this.rows;
        if (rows) this.scroller.insertBefore(btn, rows);
        else this.scroller.prepend(btn);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  private trimDomHistory() {
    const rows = this.rows;
    const s = this.scroller;
    if (!rows || !s) return;
    const limit = this.follow ? MAX_DOM_ROWS_FOLLOW : MAX_DOM_ROWS_PAUSED;
    if (rows.children.length <= limit) return;
    const prevHeight = s.scrollHeight;
    const prevScroll = s.scrollTop;
    while (rows.children.length > limit) {
      rows.firstElementChild?.remove();
    }
    const firstRow = [...rows.children].map(rowBounds).find((x): x is { first: number; last: number } => Boolean(x));
    if (firstRow) this.setAttribute('first', String(firstRow.first));
    this.ensureEarlierButton();
    if (!this.follow) {
      const delta = prevHeight - s.scrollHeight;
      s.scrollTop = Math.max(0, prevScroll - delta);
    }
  }

  private async loadInitialOrAppend(stream: string, minSeq: number, newLast: number) {
    if (this.paused) return;
    if (this.loading) {
      this.pendingTarget = Math.max(this.pendingTarget, newLast);
      return;
    }
    this.loading = true;
    const gen = ++this.fetchGen;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;

    try {
      const currentLast = this.num('last');
      let from = Math.max(minSeq || 1, currentLast === 0 ? newLast - INITIAL_WINDOW + 1 : currentLast + 1);
      let target = newLast;

      while (from <= target) {
        if (gen !== this.fetchGen || ac.signal.aborted || !this.isConnected || this.streamKey !== stream || this.paused) break;
        const to = Math.min(target, from + MAX_RANGE - 1);
        const res = await this.fetchRange(stream, from, to, ac.signal);
        if (!res || gen !== this.fetchGen || ac.signal.aborted || !this.isConnected || this.streamKey !== stream) break;

        if (res.paused) {
          this.enterPausedState();
          break;
        }
        // Reject delayed text response generated before the active resume cutoff!
        if (this.resumeCutoff && (!res.resumeCutoff || res.resumeCutoff < this.resumeCutoff)) {
          break;
        }
        if (res.resumeCutoff && res.resumeCutoff !== this.resumeCutoff) {
          this.resumeCutoff = res.resumeCutoff;
          this.prunePreCutoffRows(res.resumeCutoff);
        }
        if (res.serverFirst > 0) this.setAttribute('min', String(res.serverFirst));
        if (res.dropped > 0) {
          this.setAttribute('dropped', String(res.dropped));
          this.updateGapBanner(res.dropped);
        }

        const prevLast = this.num('last');
        const parsed = this.sanitizeRangeHtml(res.html, {
          minExclusive: Math.max(from - 1, prevLast),
          maxExclusive: to + 1,
          cutoff: this.resumeCutoff,
        });

        // CRITICAL: Never advance `last` past an empty response!
        if (parsed.count === 0) {
          // Jump across a fully missing range only when the server supplies
          // a strictly later retained position. Keep last at the rendered row.
          const next = res.nextSeq || res.serverFirst;
          if (Number.isSafeInteger(next) && next > to && next <= target) {
            from = next;
            continue;
          }
          break;
        }

        const rows = this.ensureRowsContainer();
        if (!rows) break;

        // Cross-range gap detection when returned sequences jump past prevLast + 1.
        if (prevLast > 0 && parsed.minSeq > prevLast + 1) {
          const gap = document.createElement('div');
          gap.className = 'lg-gap';
          gap.setAttribute('role', 'note');
          gap.setAttribute('data-gap-from', String(prevLast + 1));
          gap.setAttribute('data-gap-to', String(parsed.minSeq - 1));
          const missing = parsed.minSeq - prevLast - 1;
          gap.innerHTML = `<span></span><span>··· ${int(missing)} ${missing === 1 ? 'event' : 'events'} unavailable (activity gap)</span>`;
          rows.appendChild(gap);
        }

        const prevScroll = this.scroller?.scrollTop ?? 0;
        const fresh = [...parsed.fragment.children];
        rows.appendChild(parsed.fragment);
        if (prevLast === 0) fadeIn(rows);
        else if (this.follow) riseIn(fresh.slice(-8)); // what is in view at the end of the log

        if (this.num('first') === 0 || parsed.minSeq < this.num('first')) {
          this.setAttribute('first', String(parsed.minSeq));
        }
        this.setAttribute('last', String(parsed.maxSeq));
        this.ensureEarlierButton();
        this.trimDomHistory();
        this.checkInputs();

        if (this.follow) {
          this.toBottom();
        } else if (this.scroller) {
          this.scroller.scrollTop = prevScroll;
        }

        from = parsed.maxSeq + 1;
        if (this.pendingTarget > target) {
          target = this.pendingTarget;
          this.pendingTarget = 0;
        }
      }
    } finally {
      if (gen === this.fetchGen) {
        this.loading = false;
        if (this.abort === ac) this.abort = null;
        if (this.pendingTarget > this.num('last') && !this.paused && this.isConnected) {
          const next = this.pendingTarget;
          this.pendingTarget = 0;
          void this.loadInitialOrAppend(stream, this.num('min') || 1, next);
        }
      }
    }
  }

  private async earlier(button: HTMLButtonElement) {
    const stream = this.streamKey;
    if (!stream || this.paused) return;
    const first = this.num('first');
    const min = this.num('min');
    if (first <= min || first <= 1) return button.remove();
    const to = Math.min(first - 1, Number(button.dataset.previous) || first - 1);
    const from = Math.max(min || 1, to - 199);
    const gen = ++this.fetchGen;
    this.abort?.abort();
    const ac = new AbortController();
    this.abort = ac;
    const label = button.textContent!;
    button.disabled = true;
    button.textContent = 'Loading earlier events…';
    const res = await this.fetchRange(stream, from, to, ac.signal);
    button.disabled = false;
    button.textContent = label;
    if (gen !== this.fetchGen || ac.signal.aborted || !this.isConnected || this.streamKey !== stream) return;
    if (!res) {
      button.textContent = "Couldn't load earlier events. Try again";
      return;
    }
    if (res.paused) {
      this.enterPausedState();
      return;
    }
    if (this.resumeCutoff && (!res.resumeCutoff || res.resumeCutoff < this.resumeCutoff)) return;

    if (res.resumeCutoff && res.resumeCutoff !== this.resumeCutoff) {
      this.prunePreCutoffRows(res.resumeCutoff);
      this.resumeCutoff = res.resumeCutoff;
    }
    const parsed = this.sanitizeRangeHtml(res.html, { maxExclusive: to + 1, minExclusive: from - 1, cutoff: this.resumeCutoff });
    if (parsed.count === 0) {
      if (res.previousSeq > 0 && res.previousSeq < from) {
        button.dataset.previous = String(res.previousSeq);
        button.textContent = 'Gap in retained log. Load earlier events';
      } else if (from <= (res.serverFirst || min)) button.remove();
      return;
    }
    const rows = this.ensureRowsContainer();
    const s = this.scroller;
    if (!rows || !s) return;
    delete button.dataset.previous;
    button.textContent = 'Load earlier events';
    const before = s.scrollHeight;
    rows.prepend(parsed.fragment);
    this.checkInputs();
    s.scrollTop += s.scrollHeight - before;
    this.setAttribute('first', String(parsed.minSeq));
    if (parsed.minSeq <= (res.serverFirst || min)) button.remove();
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
      if (this.follow) {
        this.toBottom();
        if (this.rows) fadeIn(this.rows);
      }
      return;
    }
    const show = t.closest<HTMLAnchorElement>('a[data-show]');
    if (show && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      const io = show.dataset.show === 'io';
      this.toggleAttribute('data-io', io);
      this.checkInputs();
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
      if (this.rows) fadeIn(this.rows);
    }
  };
}

if (!customElements.get('agent-log')) customElements.define('agent-log', AgentLog);
