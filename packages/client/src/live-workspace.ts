/**
 * <live-workspace> reactive coordinator for /live:
 *  - Transitions smoothly from idle → active workspace when the first run starts (even before a
 *    snapshot case document exists!).
 *  - Updates the agent roster and recent streams in place as agents start/end, supporting multiple
 *    simultaneous agents in the same phase and session reuse across distinct streamIds.
 *  - Preserves an explicitly selected ended stream (?agent=…) without knocking the reader off it
 *    and without tearing down the mounted <agent-log>.
 */
import { href } from '@loop/contract/canonical';
import { dayTime, escHtml, int } from '@loop/contract/format';
import type { LiveStateDoc, LiveStreamSummary } from '@loop/contract/live';
import { getViewerIndex } from './browse-store.ts';
import { fadeIn } from './motion.ts';
import { liveStatusLine, queueAvailability, runTitle } from './screens/coverage.ts';
import { briefTitle, idleHead, isStale, logNote, logTail, NO_AGENTS, runState, sessionsWithoutLogs } from './screens/empty.ts';
import { activityHeader, activityPanel } from './screens/publication.ts';
import { store } from './store.ts';
import { updateInPlace } from './update-in-place.ts';

function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** The same words are left alone, so that nothing in them starts over. */
function change(el: HTMLElement, html: string): void {
  const next = document.createElement('template');
  next.innerHTML = html;
  if (el.textContent !== next.content.textContent) el.innerHTML = html;
}

/** These lists refresh every few seconds: rows keep their focus, and only new ones draw the eye. */
const LIVE = { news: true, quiet: true };

class LiveWorkspace extends HTMLElement {
  private off: (() => void) | null = null;

  private offAdoption: (() => void) | null = null;
  /** Time alone can turn "running" into "was running". */
  private onFresh = () => {
    if (store.state) this.sync(store.state);
  };
  private panelKey = '';

  connectedCallback() {
    this.offAdoption = store.onSnapshotAdopted(() => {
      if (store.state) this.sync(store.state);
    });
    this.off = store.subscribe((s) => this.sync(s));
    store.addEventListener('fresh', this.onFresh);
  }

  disconnectedCallback() {
    this.offAdoption?.();
    this.off?.();
    this.off = null;
    store.removeEventListener('fresh', this.onFresh);
  }

  private sync(s: LiveStateDoc) {
    if (!this.isConnected) return;
    const streams = Object.values(s.streams ?? {});
    const running = streams.filter((x) => x.running);
    const ended = streams
      .filter((x) => !x.running)
      .sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? '') || a.streamId.localeCompare(b.streamId));

    let mode = this.dataset.mode || 'idle';
    const explicit = this.dataset.explicit === '1';
    const selectedStream = this.dataset.selected || '';

    const current = getViewerIndex();
    const guarded = Boolean(s.guarded || document.documentElement.dataset.guarded === '1');
    const selected = !guarded || store.activeVersion?.snapshot === s.snapshot;
    const publications = selected ? current?.doc.recent.publications : undefined;
    if (guarded || s.activity || (s.now.idle && !explicit && publications?.length && this.dataset.tab === 'log')) {
      // While the matching document warms, update only the pooled heading.
      // The server's published links are already valid for this snapshot.
      if (mode === 'activity' && selected && !current) {
        const header = this.querySelector<HTMLElement>('[data-activity-header]');
        if (header) {
          updateInPlace(header, activityHeader(s.activity));
          return;
        }
      }
      const key = JSON.stringify([s.activity, publications]);
      if (key !== this.panelKey || mode !== 'activity') {
        const html = activityPanel(s.activity, publications);
        if (mode === 'activity') updateInPlace(this, html, { news: true });
        else this.mount(html);
        this.dataset.mode = 'activity';
        this.dataset.selected = '';
        this.dataset.explicit = '0';
        this.panelKey = key;
      }
      return;
    }
    if (mode === 'activity') {
      mode = 'idle';
      this.mountIdleView(s);
    }

    // Idle → first run transition without reload (even before a case document exists).
    if (mode === 'idle' && running.length > 0 && !explicit) {
      const primary = running.find((r) => !r.headless) ?? running[0]!;
      this.mountActiveWorkspace(s, primary, running, ended);
      return;
    }

    // Stale cached SSR shell → live idle transition (only when user has not explicitly selected ?agent= and no streams remain).
    if (mode === 'workspace' && !explicit && s.now.idle && running.length === 0 && streams.length === 0 && (this.dataset.tab || 'log') === 'log') {
      this.mountIdleView(s);
      return;
    }

    if (mode === 'idle') {
      this.updateIdleStatus(s, ended);
      return;
    }

    // When following "now" (no explicit ?agent= selection) and the previously mounted stream is no longer
    // running while a new active stream has started, seamlessly follow the new active stream!
    if (!explicit && running.length > 0 && !running.some((r) => r.streamId === selectedStream || r.streamId.startsWith(selectedStream))) {
      const primary = running.find((r) => !r.headless) ?? running[0]!;
      this.mountActiveWorkspace(s, primary, running, ended);
      return;
    }

    // Active workspace: update status, case title, and roster in place while preserving <agent-log>.
    const statusEl = this.querySelector<HTMLElement>('[data-live-status]');
    if (statusEl) {
      change(statusEl, this.status(s, running.length > 0));
    }

    // The live label and the snapshot's title word the same run differently, so only a new run changes it.
    const caseTitleEl = this.querySelector<HTMLElement>('[data-case-title]');
    const run = s.now.run ?? '';
    if (caseTitleEl && run && caseTitleEl.dataset.run !== run) {
      caseTitleEl.dataset.run = run;
      caseTitleEl.textContent = runTitle(s.now, getViewerIndex()?.doc.queue.active);
      fadeIn(caseTitleEl);
    }

    this.updateRoster(s, running, ended, selectedStream);

    // If workspace opened with no stream yet (e.g. direct /live visit before first poll) and a running stream appears, bind it.
    if (!explicit && !selectedStream && running.length > 0) {
      const primary = running.find((r) => !r.headless) ?? running[0]!;
      this.dataset.selected = primary.streamId;
      const log = this.querySelector('agent-log');
      if (log && !log.getAttribute('stream')) {
        log.setAttribute('stream', primary.streamId);
        if (primary.session) log.setAttribute('session', primary.session);
        // Re-trigger connectedCallback cleanly via DOM clone/replace ONLY when empty.
        const parent = log.parentElement;
        if (parent) {
          const next = log.cloneNode(true) as HTMLElement;
          parent.replaceChild(next, log);
        }
      }
    }
  }

  private status(s: LiveStateDoc, running: boolean): string {
    return liveStatusLine({ offline: navigator.onLine === false, running, asOf: s.asOf });
  }

  private idleHead(s: LiveStateDoc, next = this.querySelector<HTMLElement>('.idle')?.dataset.next) {
    const snapAsOf = s.snapshotAt ?? document.documentElement.dataset.snapshotAt ?? null;
    return idleHead({ asOf: s.asOf, snapAsOf, offline: navigator.onLine === false, next });
  }

  private updateIdleStatus(s: LiveStateDoc, ended: LiveStreamSummary[]) {
    const { status, title, lead } = this.idleHead(s);
    for (const [selector, html] of [['[data-live-status]', status], ['.idle h1', title], ['.idle .lead', lead]] as const) {
      const el = this.querySelector<HTMLElement>(selector);
      if (el) change(el, html);
    }
    const recentHost = this.querySelector<HTMLElement>('[data-recent-streams]');
    if (recentHost && ended.length > 0) {
      const listHtml = ended
        .slice(0, 8)
        .map((l) => {
          const ev = l.lastSeq >= l.firstSeq && l.firstSeq > 0 ? l.lastSeq - l.firstSeq + 1 : 0;
          return `<a class="link-row" href="${escHtml(href('/live', {}, { agent: l.streamId.slice(0, 12) }))}" data-row="${escHtml(l.streamId)}">
            <span>
              <b class="mono">${escHtml(l.streamId.slice(0, 8))}</b>
              <span class="label block">${l.phase ? `${escHtml(l.phase)} step · ` : ''}${l.entry ? `${escHtml(l.entry)} · ` : ''}${l.lastAt ? `last event ${escHtml(dayTime(l.lastAt))} UTC · ` : ''}${int(ev)} events${l.dropped > 0 ? ` · ${int(l.dropped)} dropped` : ''}</span>
            </span>
            <span class="ar">Read log ›</span>
          </a>`;
        })
        .join('');
      updateInPlace(recentHost, `<div class="sec-h"><h2>Most recent logs</h2><a href="/live?tab=family">Family view</a></div>${listHtml}<p class="note">Logs stay readable after a session ends while retained.</p>`, LIVE);
    }
  }

  private renderAgentLinks(
    run: string | null,
    running: LiveStreamSummary[],
    ended: LiveStreamSummary[],
    selectedStream: string,
    tab: string,
    ioOnly: boolean,
    stale: boolean,
  ): { agentsHtml: string; recentHtml: string } {
    const baseParams: Record<string, string> = {};
    if (tab !== 'log') baseParams.tab = tab;
    if (ioOnly) baseParams.show = 'io';

    const stepCounts = new Map<string, number>();
    for (const r of running) {
      const b = `${r.phase ?? 'agent'}:${r.headless ? 'h' : 'm'}`;
      stepCounts.set(b, (stepCounts.get(b) ?? 0) + 1);
    }
    const stepOrd = new Map<string, number>();

    const rosterItems: Array<{ stream: LiveStreamSummary; label: string; meta: string }> = running.map((r) => {
      const step = r.phase ?? 'agent';
      const b = `${step}:${r.headless ? 'h' : 'm'}`;
      const ord = (stepOrd.get(b) ?? 0) + 1;
      stepOrd.set(b, ord);
      const dup = (stepCounts.get(b) ?? 0) > 1;
      const base = r.headless ? `${cap(step)} (headless)` : cap(step);
      const label = dup ? `${base} #${ord}` : base;
      const meta = [r.entry !== run && r.entry, r.client, r.model?.replace(/^claude-/, ''), r.effort, dup ? r.streamId.slice(0, 8) : null]
        .filter(Boolean)
        .join(' · ');
      return { stream: r, label, meta };
    });

    // Keep explicitly selected ended stream visible in the primary roster even when another agent runs.
    if (selectedStream && !running.some((r) => r.streamId === selectedStream || r.streamId.startsWith(selectedStream))) {
      const selEnded = ended.find((e) => e.streamId === selectedStream || e.streamId.startsWith(selectedStream));
      if (selEnded) {
        rosterItems.push({
          stream: selEnded,
          label: selEnded.phase ? `${cap(selEnded.phase)} (ended)` : `Stream ${selEnded.streamId.slice(0, 8)}`,
          meta: [selEnded.entry, selEnded.session ? `sess ${selEnded.session.slice(0, 8)}` : null].filter(Boolean).join(' · '),
        });
      }
    }

    const agentsHtml = rosterItems
      .map(({ stream, label, meta }) => {
        const key = stream.streamId.slice(0, 12);
        const cur = selectedStream === stream.streamId || selectedStream === key;
        return `<a href="${escHtml(href('/live', baseParams, { agent: key }))}"${cur ? ' aria-current="true"' : ''} data-stream-id="${escHtml(stream.streamId)}" data-row="${escHtml(stream.streamId)}">
          <span class="an">${escHtml(label)}${runState(stream.running, stale, ['running', 'done'])}</span>
          <span class="am">${escHtml(meta)}</span>
        </a>`;
      })
      .join('');

    const allRecent = [...running, ...ended].slice(0, 12);
    const recentHtml = allRecent
      .map((l) => {
        const key = l.streamId.slice(0, 12);
        const cur = selectedStream === l.streamId || selectedStream === key;
        const ev = l.lastSeq >= l.firstSeq && l.firstSeq > 0 ? l.lastSeq - l.firstSeq + 1 : 0;
        return `<a href="${escHtml(href('/live', {}, { agent: key }))}"${cur ? ' aria-current="true"' : ''} data-stream-id="${escHtml(l.streamId)}" data-row="${escHtml(l.streamId)}">
          <span class="an mono">${escHtml(key.slice(0, 8))}${runState(l.running, stale, ['live', 'ended'])}</span>
          <span class="am">${l.phase ? `${escHtml(l.phase)} · ` : ''}${l.session ? `sess ${escHtml(l.session.slice(0, 8))} · ` : ''}${l.lastAt ? `${escHtml(dayTime(l.lastAt))} · ` : ''}${int(ev)} events${l.dropped > 0 ? ` · ${int(l.dropped)} dropped` : ''}</span>
        </a>`;
      })
      .join('');

    return { agentsHtml: agentsHtml || NO_AGENTS, recentHtml };
  }

  private updateRoster(
    s: LiveStateDoc,
    running: LiveStreamSummary[],
    ended: LiveStreamSummary[],
    selectedStream: string,
  ) {
    const tab = this.dataset.tab || 'log';
    const ioOnly = this.dataset.show === 'io';
    const { agentsHtml, recentHtml } = this.renderAgentLinks(s.now.run, running, ended, selectedStream, tab, ioOnly, isStale(s.asOf));
    const caseLabel = this.querySelector<HTMLElement>('[data-live-case] > .label');
    if (caseLabel && running.length > 0) {
      if (isStale(s.asOf)) change(caseLabel, 'Last known run');
      else if (caseLabel.textContent === 'Last known run') change(caseLabel, 'Active run');
    }

    const agentsNav = this.querySelector<HTMLElement>('[data-agents-nav]');
    if (agentsNav) updateInPlace(agentsNav, agentsHtml, LIVE);

    const recentNav = this.querySelector<HTMLElement>('[data-recent-logs-nav]');
    if (recentNav && recentHtml) {
      updateInPlace(recentNav, recentHtml, LIVE);
      recentNav.closest<HTMLElement>('[data-recent-logs-section]')!.hidden = false;
    }
  }

  /** Another kind of view altogether. */
  private mount(html: string) {
    this.innerHTML = html;
    for (const el of this.children) fadeIn(el);
  }

  private mountIdleView(s: LiveStateDoc) {
    this.dataset.mode = 'idle';
    this.dataset.selected = '';
    const doc = getViewerIndex()?.doc;
    const next = doc && queueAvailability(doc.meta).current && doc.queue.waiting[0] ? briefTitle(doc.queue.waiting[0]) : undefined;
    const { status, title, lead } = this.idleHead(s, next);
    this.mount(`<div class="idle"${next ? ` data-next="${escHtml(next)}"` : ''}>
      <span class="label" data-live-status>${status}</span>
      <h1 class="title big">${title}</h1>
      <p class="lead">${lead}</p>
      <section class="sec" data-recent-streams>${sessionsWithoutLogs(doc?.recent.sessions ?? [])}</section>
    </div>`);
  }

  private mountActiveWorkspace(
    s: LiveStateDoc,
    primary: LiveStreamSummary,
    running: LiveStreamSummary[],
    ended: LiveStreamSummary[],
  ) {
    const tab = this.dataset.tab || 'log';
    const ioOnly = this.dataset.show === 'io';
    this.dataset.mode = 'workspace';
    this.dataset.selected = primary.streamId;

    const { agentsHtml, recentHtml } = this.renderAgentLinks(s.now.run, running, ended, primary.streamId, tab, ioOnly, isStale(s.asOf));
    const title = primary.phase ? `${cap(primary.phase)} agent` : `Stream ${primary.streamId.slice(0, 8)}`;

    this.mount(`<div class="live-grid live-part">
      <aside class="side">
        <div class="hd"><h1 class="lv">Live</h1><span class="small" data-live-status>${this.status(s, true)}</span></div>
        <section class="case" data-live-case>
          <span class="label">${isStale(s.asOf) ? 'Last known run' : 'Active run'}</span>
          <span class="case-t" data-case-title data-run="${escHtml(s.now.run ?? '')}">${escHtml(runTitle(s.now, getViewerIndex()?.doc.queue.active) ?? primary.entry ?? 'Active run')}</span>
        </section>
        <section data-agents-section>
          <div class="row"><span class="label">Agents</span></div>
          <nav class="agents" aria-label="Agents" data-agents-nav>${agentsHtml}</nav>
        </section>
        <section data-stream-facts>
          <span class="label">This stream</span>
          <dl class="facts small-facts">
            ${primary.entry ? `<div><dt>Case</dt><dd class="mono">${escHtml(primary.entry)}</dd></div>` : ''}
            <div><dt>Stream</dt><dd class="mono">${escHtml(primary.streamId.slice(0, 12))}</dd></div>
            ${primary.session ? `<div><dt>Session</dt><dd class="mono">${escHtml(primary.session.slice(0, 8))}</dd></div>` : ''}
          </dl>
        </section>
        <section data-recent-logs-section>
          <div class="row"><span class="label">Recent logs</span></div>
          <nav class="agents" aria-label="Recent logs" data-recent-logs-nav>${recentHtml}</nav>
        </section>
      </aside>
      <section class="main">
        <nav class="vtabs" data-marker aria-label="Case views">
          <a href="/live" data-t="Log" aria-current="page">Log</a>
          <a href="/live?tab=family" data-t="Family">Family</a>
          <a href="/live?tab=settings" data-t="Settings">Settings</a>
        </nav>
        <agent-log
          class="log"
          data-part="log ${escHtml(primary.streamId)}"
          stream="${escHtml(primary.streamId)}"
          session="${escHtml(primary.session ?? '')}"
          last="0"
          first="0"
          min="${primary.firstSeq}"
          target="${primary.lastSeq}"
          dropped="${primary.dropped}"
          resume-cutoff="${escHtml(s.resumeCutoff ?? '')}"
          ${s.logsPaused ? 'paused="1"' : ''}
          ${ioOnly ? 'data-io' : ''}
        >
          <div class="log-head">
            <div class="lh-l">
              <span class="lh-t">${escHtml(title)}</span>
              <div class="seg sm" role="group" aria-label="Show">
                <a href="/live"${!ioOnly ? ' aria-current="true"' : ''} data-show="all">All</a>
                <a href="/live?show=io"${ioOnly ? ' aria-current="true"' : ''} data-show="io">Input / Reply</a>
              </div>
              ${primary.headless ? '<span class="tag">HEADLESS</span>' : ''}
            </div>
            <div class="lh-r">
              <span class="small nav-count" aria-live="polite"></span>
              <button type="button" class="nb" data-nav="up" aria-label="Previous input or reply">↑</button>
              <button type="button" class="nb" data-nav="down" aria-label="Next input or reply">↓</button>
            </div>
          </div>
          <div class="log-scroll" role="log" aria-label="Agent log" tabindex="0">
            <p class="note pad" data-log-note>${logNote({ paused: s.logsPaused, chosen: true, stream: primary, stale: isStale(s.asOf) })}</p>
            <div class="tail"><span></span><span class="tl" data-tail-label>${logTail({ running: true, lastAt: primary.lastAt, stale: isStale(s.asOf) })}</span></div>
          </div>
          <footer class="log-foot">
            <button type="button" class="follow" aria-pressed="true" data-follow><span class="dot on"></span>Follow new events</button>
            <span class="label">Times in UTC · logs fetched uncached · redacted before publishing</span>
          </footer>
        </agent-log>
      </section>
    </div>`);
  }
}

if (!customElements.get('live-workspace')) customElements.define('live-workspace', LiveWorkspace);
