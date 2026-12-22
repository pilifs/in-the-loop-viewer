/**
 * Live screen renderer (/live, ?agent=, ?tab=log|family|settings, ?show=all|io).
 * Renders immediately from ViewerIndex + cached LiveStore state (never blocking on a network
 * fetch), scoped by streamId with separate case/session references, simultaneous same-phase
 * agents, preserved ended-stream selections, and <live-workspace> + <agent-log> live updates.
 */
import { href } from '@loop/contract/canonical';
import { dayTime, escHtml, hhmm, int } from '@loop/contract/format';
import type { LiveStreamSummary } from '@loop/contract/live';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { activityPanel } from './publication.ts';
import { store } from '../store.ts';
import { PENDING_BRIEF, queueAvailability, runTitle, usageCoverage } from './coverage.ts';
import { renderQueueHead } from './shared.ts';
import type { ScreenResult } from './types.ts';

function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export function renderLiveScreen(route: Extract<ViewerRoute, { kind: 'live' }>, idx: ViewerIndex): ScreenResult {
  const doc = idx.doc;
  const queue = doc.queue;
  const recent = doc.recent;
  const liveState = store.state;
  const isOffline = navigator.onLine === false;
  const asOf = liveState?.asOf ?? store.asOf ?? null;
  const snapAsOf = doc.meta.asOf;
  const idle = liveState ? liveState.now.idle : true;
  const tab = route.tab;
  const ioOnly = route.show === 'io';
  const params: Record<string, string> = {};
  if (route.agent) params.agent = route.agent;
  if (tab !== 'log') params.tab = tab;
  if (ioOnly) params.show = 'io';

  const health = queueAvailability(doc.meta);
  const usage = usageCoverage(doc.meta);
  const until = health.current && health.until ? ` data-queue-until="${health.until}"` : '';
  const nextFamily = health.current ? queue.waiting[0] ?? null : null;
  const families = (queue.active ? 1 : 0) + queue.waiting.length;
  const briefs: Record<string, boolean> = {};
  if (queue.active && idx.briefsByName.has(queue.active.id)) briefs[queue.active.id] = true;

  const streamList: LiveStreamSummary[] = Object.values(liveState?.streams ?? {});
  const runningStreams = streamList.filter((s) => s.running);
  const endedStreams = streamList
    .filter((s) => !s.running)
    .sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? '') || a.streamId.localeCompare(b.streamId));
  const recentSessions = recent.sessions;

  // Resolve selected stream by ?agent= (streamId prefix, step, or session prefix), else primary running stream.
  const want = route.agent ?? null;
  let selectedStream: LiveStreamSummary | null = null;
  if (want) {
    selectedStream =
      streamList.find((s) => s.streamId === want || s.streamId.startsWith(want)) ??
      streamList.find((s) => s.phase === want && s.running) ??
      streamList.find((s) => !liveState?.epoch && s.session && s.session.startsWith(want)) ??
      null;
  }
  if (!selectedStream && !want) {
    selectedStream = runningStreams.find((s) => !s.headless) ?? runningStreams[0] ?? null;
  }

  const fallbackSession = liveState?.epoch ? null :
    !selectedStream && want
      ? (recentSessions.find((s) => s.id.startsWith(want))?.id ?? want)
      : (!selectedStream ? recentSessions[0]?.id ?? null : null);

  const activeStreamId = selectedStream?.streamId ?? fallbackSession ?? '';
  const activeSessionId = selectedStream?.session ?? fallbackSession ?? '';
  const activeRun = selectedStream?.entry ?? liveState?.now.run ?? null;

  const caseTitle = liveState && runTitle(liveState.now, queue.active);

  const statusLine = isOffline
    ? `Offline · showing snapshot context from ${hhmm(snapAsOf)} UTC`
    : !liveState
      ? `Connecting · snapshot from ${hhmm(snapAsOf)} UTC`
      : idle
        ? asOf
          ? `Nothing running · last activity <span data-asof-hhmm>${hhmm(asOf)}</span> UTC`
          : `Live status unavailable · snapshot <span data-snap-asof-hhmm>${hhmm(snapAsOf)}</span> UTC`
        : asOf
          ? `Live · as of <span data-asof-hhmm>${hhmm(asOf)}</span> UTC`
          : 'Live · running';

  const showWorkspace = !idle || tab !== 'log' || Boolean(want);

  // Build disambiguated roster labels for simultaneous same-phase agents.
  const stepCounts = new Map<string, number>();
  for (const r of runningStreams) {
    const b = `${r.phase ?? 'agent'}:${r.headless ? 'h' : 'm'}`;
    stepCounts.set(b, (stepCounts.get(b) ?? 0) + 1);
  }
  const stepOrd = new Map<string, number>();
  const rosterEntries: Array<{ stream: LiveStreamSummary; label: string; meta: string }> = runningStreams.map((r) => {
    const step = r.phase ?? 'agent';
    const b = `${step}:${r.headless ? 'h' : 'm'}`;
    const ord = (stepOrd.get(b) ?? 0) + 1;
    stepOrd.set(b, ord);
    const dup = (stepCounts.get(b) ?? 0) > 1;
    const base = r.headless ? `${cap(step)} (headless)` : cap(step);
    const label = dup ? `${base} #${ord}` : base;
    const meta = [r.entry !== liveState?.now.run && r.entry, r.client, r.model?.replace(/^claude-/, ''), r.effort, dup ? r.streamId.slice(0, 8) : null]
      .filter(Boolean)
      .join(' · ');
    return { stream: r, label, meta };
  });
  if (selectedStream && !selectedStream.running) {
    rosterEntries.push({
      stream: selectedStream,
      label: selectedStream.phase ? `${cap(selectedStream.phase)} (ended)` : `Stream ${selectedStream.streamId.slice(0, 8)}`,
      meta: [selectedStream.entry, selectedStream.session ? `sess ${selectedStream.session.slice(0, 8)}` : null].filter(Boolean).join(' · '),
    });
  }

  const logHeading = selectedStream
    ? selectedStream.phase
      ? `${cap(selectedStream.phase)} agent${selectedStream.running ? '' : ' (ended)'}`
      : `Stream ${selectedStream.streamId.slice(0, 8)}`
    : activeStreamId
      ? `Stream ${activeStreamId.slice(0, 8)}`
      : 'Agent log';

  const guarded = Boolean(liveState?.guarded || (typeof document !== 'undefined' && document.documentElement.dataset.guarded === '1'));
  const pooled = Boolean(guarded || liveState?.activity || (idle && !want && tab === 'log' && recent.publications?.length));
  const html = pooled
    ? `<live-workspace class="pg-live" data-tab="${tab}" data-mode="activity">${activityPanel(liveState?.activity, recent.publications)}</live-workspace>`
    : !showWorkspace
    ? `<live-workspace class="pg-live" data-tab="${tab}" data-show="${ioOnly ? 'io' : 'all'}" data-selected="" data-explicit="0" data-mode="idle">
        <div class="idle">
          <span class="label" data-live-status>${statusLine}</span>
          <h1 class="title big">${asOf ? 'The factory is between briefs' : 'Live status unavailable'}</h1>
          ${asOf ? `<p class="lead">${escHtml(idx.t('live.idle'))}</p>` : ''}
          ${health.notice ? `<p class="note">${health.notice}</p>` : ''}
          ${
            nextFamily
              ? `<section class="sec"${until}>
                  <div class="sec-h"><h2>Up next</h2><a href="/queue">Queue</a></div>
                  <a class="link-row" href="${idx.briefsByName.has(nextFamily.id) ? `/briefs/${escHtml(nextFamily.id)}` : '/queue'}">
                    <span><b>${escHtml(nextFamily.title?.replace(/^\d+\s·\s/, '') ?? nextFamily.id)}</b><span class="label block">${nextFamily.briefPending ? PENDING_BRIEF : `Next family · ${escHtml(nextFamily.why ?? '')}`}</span></span>
                    <span class="ar">›</span>
                  </a>
                  <a class="link-row" href="/queue"><span>${int(queue.startable)} briefs queued in ${families} families</span><span class="ar">Queue ›</span></a>
                </section>`
              : ''
          }
          <section class="sec" data-recent-streams>
            <div class="sec-h"><h2>Most recent logs</h2><a href="/live?tab=family">Family view</a></div>
            ${
              endedStreams.length > 0
                ? endedStreams
                    .slice(0, 8)
                    .map((l) => {
                      const ev = l.lastSeq >= l.firstSeq && l.firstSeq > 0 ? l.lastSeq - l.firstSeq + 1 : 0;
                      return `<a class="link-row" href="${escHtml(href('/live', {}, { agent: l.streamId.slice(0, 12) }))}" data-row="${escHtml(l.streamId)}"><span><b class="mono">${escHtml(l.streamId.slice(0, 8))}</b><span class="label block">${l.phase ? `${escHtml(l.phase)} step · ` : ''}${l.entry ? `${escHtml(l.entry)} · ` : ''}${l.lastAt ? `last event ${escHtml(dayTime(l.lastAt))} UTC · ` : ''}${int(ev)} events${l.dropped > 0 ? ` · ${int(l.dropped)} dropped` : ''}</span></span><span class="ar">Read log ›</span></a>`;
                    })
                    .join('')
                : recentSessions.length > 0
                  ? recentSessions
                      .map(
                        (s) =>
                          `<a class="link-row" href="${escHtml(href('/live', {}, { agent: s.id.slice(0, 8) }))}"><span><b class="mono">${escHtml(s.id.slice(0, 8))}</b><span class="label block">${s.step ? `${escHtml(s.step)} step · ` : ''}${escHtml(s.label)}${s.ended ? ` · ended ${escHtml(dayTime(s.ended))} UTC` : ''}</span></span><span class="ar">Inspect ›</span></a>`,
                      )
                      .join('')
                  : '<p class="note">No logs are published yet.</p>'
            }
            <p class="note">Logs stay readable after a session ends while retained.</p>
          </section>
        </div>
      </live-workspace>`
    : `<live-workspace class="pg-live" data-tab="${tab}" data-show="${ioOnly ? 'io' : 'all'}" data-selected="${escHtml(activeStreamId)}" data-explicit="${want ? '1' : '0'}" data-mode="workspace">
        <div class="live-grid live-part">
          <aside class="side">
            <div class="hd"><h1 class="lv">Live</h1><span class="small" data-live-status>${statusLine}</span></div>
            <section class="case" data-live-case>
              <span class="label">${idle ? 'Recorded stream' : 'Active run'}</span>
              <span class="case-t" data-case-title data-run="${escHtml(liveState?.now.run ?? '')}">${escHtml(caseTitle ?? activeRun ?? queue.active?.title?.replace(/^\d+\s·\s/, '') ?? 'Between briefs')}</span>
              ${health.current && queue.active?.briefPending ? `<span class="small"${until}>${PENDING_BRIEF}</span>` : ''}
              ${health.current && queue.active && briefs[queue.active.id] ? `<span class="small"${until}>In the family <a href="/briefs/${escHtml(queue.active.id)}">${escHtml(queue.active.title ?? queue.active.id)}</a></span>` : ''}
            </section>
            <section data-agents-section>
              <div class="row"><span class="label">Agents</span></div>
              <nav class="agents" aria-label="Agents" data-agents-nav>${rosterEntries
                .map(({ stream, label, meta }) => {
                  const key = stream.streamId.slice(0, 12);
                  const cur = activeStreamId === stream.streamId;
                  return `<a href="${escHtml(href('/live', params, { agent: key, tab: tab === 'log' ? null : tab }))}"${cur ? ' aria-current="true"' : ''} data-stream-id="${escHtml(stream.streamId)}" data-row="${escHtml(stream.streamId)}">
                    <span class="an">${escHtml(label)}<span class="st"><span class="dot${stream.running ? ' on' : ''}"></span>${stream.running ? 'running' : 'done'}</span></span>
                    <span class="am">${escHtml(meta)}</span>
                  </a>`;
                })
                .join('')}</nav>
            </section>
            ${
              activeRun || activeStreamId || activeSessionId
                ? `<section data-stream-facts>
                    <span class="label">This stream</span>
                    <dl class="facts small-facts">
                      ${activeRun ? `<div><dt>Case</dt><dd class="mono">${escHtml(activeRun)}</dd></div>` : ''}
                      ${activeStreamId ? `<div><dt>Stream</dt><dd class="mono">${escHtml(activeStreamId.slice(0, 12))}</dd></div>` : ''}
                      ${activeSessionId && usage.notice ? `<div><dt>Usage</dt><dd class="mono">${escHtml(usage.notice)}</dd></div>` : ''}
                      ${activeSessionId ? `<div><dt>Session</dt><dd class="mono">${escHtml(activeSessionId.slice(0, 8))}</dd></div>` : ''}
                    </dl>
                  </section>`
                : ''
            }
            ${
              streamList.length > 0 || recentSessions.length > 0
                ? `<section data-recent-logs-section>
                    <div class="row"><span class="label">Recent logs</span></div>
                    <nav class="agents" aria-label="Recent logs" data-recent-logs-nav>${
                      streamList.length > 0
                        ? [...runningStreams, ...endedStreams]
                            .slice(0, 12)
                            .map((l) => {
                              const key = l.streamId.slice(0, 12);
                              const active = activeStreamId === l.streamId;
                              const ev = l.lastSeq >= l.firstSeq && l.firstSeq > 0 ? l.lastSeq - l.firstSeq + 1 : 0;
                              return `<a href="${escHtml(href('/live', {}, { agent: key }))}"${active ? ' aria-current="true"' : ''} data-stream-id="${escHtml(l.streamId)}" data-row="${escHtml(l.streamId)}">
                                <span class="an mono">${escHtml(key.slice(0, 8))}<span class="st"><span class="dot${l.running ? ' on' : ''}"></span>${l.running ? 'live' : 'ended'}</span></span>
                                <span class="am">${l.phase ? `${escHtml(l.phase)} · ` : ''}${l.session ? `sess ${escHtml(l.session.slice(0, 8))} · ` : ''}${l.lastAt ? `${escHtml(dayTime(l.lastAt))} · ` : ''}${int(ev)} events</span>
                              </a>`;
                            })
                            .join('')
                        : recentSessions
                            .map((s) => {
                              const key = s.id.slice(0, 8);
                              const active = activeSessionId === s.id;
                              return `<a href="${escHtml(href('/live', params, { agent: key, tab: tab === 'log' ? null : tab }))}"${active ? ' aria-current="true"' : ''}>
                                <span class="an mono">${escHtml(key)}</span>
                                <span class="am">${s.step ? `${escHtml(s.step)} · ` : ''}${escHtml(s.label)}</span>
                              </a>`;
                            })
                            .join('')
                    }</nav>
                  </section>`
                : ''
            }
          </aside>

          <section class="main">
            <nav class="vtabs" data-marker aria-label="Case views">${(['log', 'family', 'settings'] as const)
              .map(
                (t) =>
                  `<a href="${escHtml(href('/live', params, { tab: t }))}" data-t="${cap(t)}"${tab === t ? ' aria-current="page"' : ''}>${cap(t)}</a>`,
              )
              .join('')}</nav>

            ${
              tab === 'log'
                ? `<agent-log
                    class="log"
                    data-part="log ${escHtml(activeStreamId)}"
                    stream="${escHtml(activeStreamId)}"
                    session="${escHtml(activeSessionId)}"
                    last="0"
                    first="0"
                    min="${selectedStream?.firstSeq ?? 0}"
                    target="${selectedStream?.lastSeq ?? 0}"
                    dropped="${selectedStream?.dropped ?? 0}"
                    resume-cutoff="${escHtml(liveState?.resumeCutoff ?? '')}"
                    ${liveState?.logsPaused ? 'paused="1"' : ''}
                    ${ioOnly ? 'data-io' : ''}
                  >
                    <div class="log-head">
                      <div class="lh-l">
                        <span class="lh-t">${escHtml(logHeading)}</span>
                        <div class="seg sm" role="group" aria-label="Show">
                          <a href="${escHtml(href('/live', params, { show: null }))}"${!ioOnly ? ' aria-current="true"' : ''} data-show="all">All</a>
                          <a href="${escHtml(href('/live', params, { show: 'io' }))}"${ioOnly ? ' aria-current="true"' : ''} data-show="io">Input / Reply</a>
                        </div>
                        ${selectedStream?.headless ? '<span class="tag">HEADLESS</span>' : ''}
                      </div>
                      <div class="lh-r">
                        <span class="small nav-count" aria-live="polite"></span>
                        <button type="button" class="nb" data-nav="up" aria-label="Previous input or reply">↑</button>
                        <button type="button" class="nb" data-nav="down" aria-label="Next input or reply">↓</button>
                      </div>
                    </div>
                    <div class="log-scroll" role="log" aria-label="Agent log" tabindex="0">
                      <p class="note pad" data-log-note>${
                        isOffline
                          ? 'Offline: uncached log bodies require a network connection and will load automatically when you reconnect.'
                          : liveState?.logsPaused
                            ? 'Publishing of agent logs is paused. Status still updates.'
                            : !activeStreamId
                              ? 'No active session is running right now.'
                              : selectedStream && !selectedStream.lastSeq
                                ? 'No log events are published for this stream yet. They appear here as the agent works.'
                                : 'Loading uncached log events…'
                      }</p>
                      <div class="tail"><span></span><span class="tl" data-tail-label><span class="dot${selectedStream?.running && !isOffline ? ' on' : ''}"></span>${isOffline ? 'OFFLINE' : selectedStream?.running ? 'WORKING' : 'ENDED'}</span></div>
                    </div>
                    <footer class="log-foot">
                      <button type="button" class="follow" aria-pressed="true" data-follow><span class="dot on"></span>Follow new events</button>
                      <span class="label">Times in UTC · logs fetched uncached · redacted before publishing</span>
                    </footer>
                  </agent-log>`
                : ''
            }

            ${
              tab === 'family'
                ? health.current ? `<div${until}><live-fragment section="queue-head" hash="">${renderQueueHead(queue.active, {}, briefs)}</live-fragment></div>` : `<p class="note">${health.notice}</p>`
                : ''
            }

            ${
              tab === 'settings'
                ? `<div class="settings">
                    <p class="note">${escHtml(idx.t('factory.settings-intro'))}</p>
                    <h2 class="sh">Factory-wide</h2>
                    <dl class="facts">
                      ${idx.t('factory.rules.families') ? `<div><dt>Families</dt><dd>${escHtml(idx.t('factory.rules.families'))}</dd></div>` : ''}
                      ${idx.t('factory.rules.dispatcher') ? `<div><dt>Dispatcher</dt><dd>${escHtml(idx.t('factory.rules.dispatcher'))}</dd></div>` : ''}
                      ${idx.t('factory.rules.agents') ? `<div><dt>Agents at once</dt><dd>${escHtml(idx.t('factory.rules.agents'))}</dd></div>` : ''}
                      ${idx.t('factory.rules.machine') ? `<div><dt>Machine</dt><dd>${escHtml(idx.t('factory.rules.machine'))}</dd></div>` : ''}
                    </dl>
                  </div>`
                : ''
            }
          </section>
        </div>
      </live-workspace>`;

  return {
    html,
    section: 'live',
    title: 'Live',
    fullTitle: `Live · ${doc.meta.tenant.name}`,
    description: 'What the factory is working on now.',
    canonical: route.canonical,
    ogKey: 'live',
    fastPoll: true,
    fabAboveFooter: !pooled && showWorkspace && tab === 'log',
  };
}
