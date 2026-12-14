/**
 * Live screen renderer (/live, ?agent=, ?tab=log|family|settings, ?show=all|io).
 * Renders immediately from ViewerIndex + cached LiveStore state (never blocking on a network
 * fetch). Handles local agent/tab/display changes cleanly while letting <live-state>,
 * <live-fragment>, and <agent-log> pull live updates asynchronously when online.
 */
import { href } from '@loop/contract/canonical';
import { dayTime, escHtml, hhmm, int } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { store } from '../store.ts';
import { renderQueueHead } from './shared.ts';
import type { ScreenResult } from './types.ts';

export function renderLiveScreen(route: Extract<ViewerRoute, { kind: 'live' }>, idx: ViewerIndex): ScreenResult {
  const doc = idx.doc;
  const queue = doc.queue;
  const recent = doc.recent;
  const liveState = store.state;
  const isOffline = navigator.onLine === false;
  const asOf = liveState?.asOf ?? store.asOf ?? doc.meta.asOf;
  const idle = liveState ? liveState.now.idle : true;
  const tab = route.tab;
  const ioOnly = route.show === 'io';
  const params: Record<string, string> = {};
  if (route.agent) params.agent = route.agent;
  if (tab !== 'log') params.tab = tab;
  if (ioOnly) params.show = 'io';

  const nextFamily = queue.waiting[0] ?? null;
  const families = (queue.active ? 1 : 0) + queue.waiting.length;
  const briefs: Record<string, boolean> = {};
  if (queue.active && idx.briefsByName.has(queue.active.id)) briefs[queue.active.id] = true;

  const liveSessions = Object.entries(liveState?.sessions ?? {});
  const recentSessions = recent.sessions;

  // Build available session/agent list from cached live state or recent snapshot sessions.
  const selectedSession =
    (route.agent && liveSessions.find(([id]) => id.startsWith(route.agent!))?.[0]) ??
    (route.agent && recentSessions.find((s) => s.id.startsWith(route.agent!))?.id) ??
    liveSessions[0]?.[0] ??
    recentSessions[0]?.id ??
    null;

  const statusLine = isOffline
    ? `Offline · showing snapshot context from ${hhmm(asOf)} UTC`
    : !liveState
      ? `Reconnecting · last snapshot ${hhmm(asOf)} UTC`
      : idle
        ? `Nothing running · as of <span data-asof-hhmm>${hhmm(asOf)}</span> UTC`
        : `Live · as of <span data-asof-hhmm>${hhmm(asOf)}</span> UTC`;

  // When a specific tab (family/settings) or agent is requested, or when active, render the tabbed workspace.
  const showWorkspace = !idle || tab !== 'log' || Boolean(route.agent);

  const html = !showWorkspace
    ? `<div class="pg-live">
        <div class="idle">
          <span class="label">${statusLine}</span>
          <h1 class="title big">The factory is between briefs</h1>
          <p class="lead">${escHtml(idx.t('live.idle'))}</p>
          ${
            nextFamily
              ? `<section class="sec">
                  <div class="sec-h"><h2>Up next</h2><a href="/queue">Queue</a></div>
                  <a class="link-row" href="${idx.briefsByName.has(nextFamily.id) ? `/briefs/${escHtml(nextFamily.id)}` : '/queue'}">
                    <span><b>${escHtml(nextFamily.title?.replace(/^\d+\s·\s/, '') ?? nextFamily.id)}</b><span class="label block">Next family · ${escHtml(nextFamily.why ?? '')}</span></span>
                    <span class="ar">›</span>
                  </a>
                  <a class="link-row" href="/queue"><span>${int(queue.startable)} briefs queued in ${families} families</span><span class="ar">Queue ›</span></a>
                </section>`
              : ''
          }
          <section class="sec">
            <div class="sec-h"><h2>Most recent sessions</h2><a href="/live?tab=family">Family view</a></div>
            ${
              liveSessions.length > 0
                ? liveSessions
                    .slice(0, 6)
                    .map(
                      ([id, lastSeq]) =>
                        `<a class="link-row" href="${escHtml(href('/live', {}, { agent: id.slice(0, 8) }))}"><span><b class="mono">${escHtml(id.slice(0, 8))}</b><span class="label block">${int(lastSeq)} events recorded</span></span><span class="ar">Read log ›</span></a>`,
                    )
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
            <p class="note">Logs stay readable after a session ends. Live output updates automatically when connected.</p>
          </section>
        </div>
      </div>`
    : `<div class="pg-live">
        <div class="live-grid live-part">
          <aside class="side">
            <div class="hd"><h1 class="lv">Live</h1><span class="small">${statusLine}</span></div>
            <section class="case">
              <span class="label">${idle ? 'Last recorded family' : 'Active work'}</span>
              <span class="case-t">${escHtml(liveState?.now.label ?? queue.active?.title?.replace(/^\d+\s·\s/, '') ?? 'Between briefs')}</span>
              ${queue.active && briefs[queue.active.id] ? `<span class="small">In the family <a href="/briefs/${escHtml(queue.active.id)}">${escHtml(queue.active.title ?? queue.active.id)}</a></span>` : ''}
            </section>
            ${
              recentSessions.length > 0
                ? `<section>
                    <div class="row"><span class="label">Recent sessions</span></div>
                    <nav class="agents" aria-label="Recent logs">${recentSessions
                      .map((s) => {
                        const key = s.id.slice(0, 8);
                        const active = selectedSession === s.id;
                        return `<a href="${escHtml(href('/live', params, { agent: key, tab: tab === 'log' ? null : tab }))}"${active ? ' aria-current="true"' : ''}>
                          <span class="an mono">${escHtml(key)}</span>
                          <span class="am">${s.step ? `${escHtml(s.step)} · ` : ''}${escHtml(s.label)}</span>
                        </a>`;
                      })
                      .join('')}</nav>
                  </section>`
                : ''
            }
          </aside>

          <section class="main">
            <nav class="vtabs" aria-label="Case views">${(['log', 'family', 'settings'] as const)
              .map(
                (t) =>
                  `<a href="${escHtml(href('/live', params, { tab: t }))}"${tab === t ? ' aria-current="page"' : ''}>${t === 'log' ? 'Log' : t === 'family' ? 'Family' : 'Settings'}</a>`,
              )
              .join('')}</nav>

            ${
              tab === 'log'
                ? `<agent-log class="log" session="${escHtml(selectedSession ?? '')}" last="0" first="0" min="0"${ioOnly ? ' data-io' : ''}>
                    <div class="log-head">
                      <div class="lh-l">
                        <span class="lh-t">${selectedSession ? `Session ${escHtml(selectedSession.slice(0, 8))}` : 'Agent log'}</span>
                        <div class="seg sm" role="group" aria-label="Show">
                          <a href="${escHtml(href('/live', params, { show: null }))}"${!ioOnly ? ' aria-current="true"' : ''} data-show="all">All</a>
                          <a href="${escHtml(href('/live', params, { show: 'io' }))}"${ioOnly ? ' aria-current="true"' : ''} data-show="io">Input / Reply</a>
                        </div>
                      </div>
                      <div class="lh-r">
                        <span class="small nav-count" aria-live="polite"></span>
                        <button type="button" class="nb" data-nav="up" aria-label="Previous input or reply">↑</button>
                        <button type="button" class="nb" data-nav="down" aria-label="Next input or reply">↓</button>
                      </div>
                    </div>
                    <div class="log-scroll" role="log" aria-label="Agent log" tabindex="0">
                      <p class="note pad">${
                        isOffline
                          ? 'Offline: uncached log bodies require a network connection and will load automatically when you reconnect.'
                          : liveState?.logsPaused
                            ? 'Publishing of agent logs is paused. Status still updates.'
                            : selectedSession
                              ? 'Connecting for live log events. Cached status and family views remain available immediately.'
                              : 'No active session is running right now.'
                      }</p>
                      <div class="tail"><span></span><span class="tl"><span class="dot${!idle && !isOffline ? ' on' : ''}"></span>${isOffline ? 'OFFLINE' : idle ? 'BETWEEN BRIEFS' : 'WAITING FOR EVENTS'}</span></div>
                    </div>
                    <footer class="log-foot">
                      <button type="button" class="follow" aria-pressed="true" data-follow><span class="dot on"></span>Follow new events</button>
                      <span class="label">Times in UTC · logs redacted before publishing</span>
                    </footer>
                  </agent-log>`
                : ''
            }

            ${
              tab === 'family'
                ? `<live-fragment section="queue-head" hash="">${renderQueueHead(queue.active, {}, briefs)}</live-fragment>`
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
      </div>`;

  return {
    html,
    section: 'live',
    title: 'Live',
    fullTitle: `Live · ${doc.meta.tenant.name}`,
    description: 'What the factory is working on now.',
    canonical: route.canonical,
    ogKey: 'live',
    fastPoll: true,
    fabAboveFooter: showWorkspace && tab === 'log',
  };
}
