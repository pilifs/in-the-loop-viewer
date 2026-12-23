/**
 * Queue (/queue) and Brief (/briefs/<name>) SPA screens rendered synchronously from ViewerIndex.
 */
import { PENDING_BRIEF, queueAvailability } from './coverage.ts';
import { NO_LINE, QUEUE_EMPTY, when } from './empty.ts';
import { pendingBrief, renderHistory } from './portfolio.ts';
import { preparationLabel } from './preparation.ts';
import type { MemberRow, MetaDoc, QueueDoc, BriefHistory, ViewerBriefDoc } from '@loop/contract';
import { dayTime, escHtml, hhmm, int } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { renderQueueHead } from './shared.ts';
import type { ScreenResult } from './types.ts';

export function renderQueueScreen(route: Extract<ViewerRoute, { kind: 'queue' }>, idx: ViewerIndex): ScreenResult {
  return {
    html: renderQueueContents(idx.doc.queue, idx.doc.meta, idx.t('queue.intro'), (id) => idx.briefsByName.has(id)),
    section: 'queue',
    title: 'Queue',
    fullTitle: `Queue · ${idx.doc.meta.tenant.name}`,
    description: idx.t('queue.intro'),
    canonical: route.canonical,
    ogKey: 'home',
  };
}

/** Ahead-of-turn work never changes the order or the foreground family. */
function earlyQueue(queue: QueueDoc) {
  const limits = queue.earlySetup;
  const preparing = queue.preparing ?? [];
  if (!limits && !preparing.length) return '';
  const rows = preparing.map((entry) => {
    const title = /^[a-z0-9][a-z0-9-]{0,120}$/.test(entry.name)
      ? `<a href="/briefs/${encodeURIComponent(entry.name)}#early-setup">${escHtml(entry.title)}</a>`
      : escHtml(entry.title);
    return `<li><span class="pf-badge">${entry.draining ? 'stopping' : escHtml(preparationLabel(entry.state))}</span>${title}</li>`;
  });
  return `<section class="qsec q-early" aria-labelledby="h-early">
    <div class="sec-h"><h2 id="h-early">Early setup</h2><a href="/throughput#early-setup">View timings ›</a></div>
    <p class="note">Briefs keep their place while their inputs are prepared.
      ${limits ? `Limits · ${int(limits.maxEarlySetups)} at once · ${int(limits.maxPreparedAhead)} prepared ahead.` : ''}
      ${preparing.some((r) => r.draining) ? 'A stopping setup still holds a slot.' : ''}
      ${limits?.paused ? '<strong>New early setups paused.</strong>' : ''}</p>
    ${rows.length ? `<ul>${rows.join('')}</ul>` : '<p class="note">Nothing is being set up early.</p>'}
  </section>`;
}

/** Server entry and client navigation render exactly the same evidence. */
export function renderQueueContents(
  queue: QueueDoc, meta: MetaDoc, intro: string, hasBrief: (name: string) => boolean,
  running: Record<string, string> = {}, hash = '',
): string {
  const availability = queueAvailability(meta);
  const briefs: Record<string, boolean> = Object.create(null);
  for (const f of [queue.active, ...queue.waiting]) {
    if (f && !f.briefPending && hasBrief(f.id)) briefs[f.id] = true;
  }
  const families = (queue.active ? 1 : 0) + queue.waiting.length;
  const entries = (e: { startable: number; landing: number; running: number; total: number }) =>
    [e.running && `${e.running} running`, e.landing && `${e.landing} landing`, e.startable && `${e.startable} startable`]
      .filter(Boolean)
      .join(' · ') || `${e.total} in all`;
  const header = `<h1 class="title page-h">Queue</h1>
    <p class="lead">${escHtml(intro)}</p>
    <div class="pf-nav"><a href="/briefs">All briefs</a><a href="/throughput">Factory throughput</a></div>
    <span class="label">Observed <time datetime="${escHtml(queue.asOf)}">${escHtml(dayTime(queue.asOf))}</time> UTC</span>`;
  if (!availability.current) {
    const observed = !availability.unavailable && !availability.stale
      ? [queue.active, ...queue.waiting].flatMap((f) => f ? [
          `<li>${escHtml(f.title ?? f.id)}${f.briefPending ? ` · ${PENDING_BRIEF}` : ''}</li>`,
        ] : []).join('') : '';
    const [what, more] = availability.unavailable ? ['The queue isn’t in this snapshot', '']
      : availability.stale ? ['The queue is out of date', `Last update ${when(queue.asOf)} UTC.`]
      : ['Part of the queue is missing', 'This is what we can see.'];
    return `<div class="pg-queue">${header}<div class="empty"><h2>${what}</h2>${more ? `<p class="note">${more}</p>` : ''}</div>${observed
      ? `<ul data-queue-until="${availability.until}">${observed}</ul>` : ''}</div>`;
  }

  const mainContent =
    families === 0
      ? QUEUE_EMPTY
      : `<div class="qgrid">
          <section class="qsec live-part" aria-labelledby="h-turn">
            <h2 id="h-turn">Has the turn</h2>
            <live-fragment section="queue-head" hash="${escHtml(hash)}">${renderQueueHead(queue.active, running, briefs, queue.waiting[0])}</live-fragment>
          </section>
          <section class="qsec" aria-labelledby="h-wait">
            <div class="sec-h"><h2 id="h-wait">Waiting their turn</h2><span class="small">in order</span></div>
            ${
              queue.waiting.length === 0
                ? NO_LINE
                : `<ol class="waiting">
                    <li class="wh" aria-hidden="true"><span>#</span><span>Family</span><span>Entries</span><span>Why it waits</span><span></span></li>
                    ${queue.waiting
                      .map((f) => {
                        const inner = `<span class="o">${f.order}</span>
                          <span class="fam"><span class="id">${escHtml(f.id)}</span>${f.title ? `<span class="ft">${escHtml(f.title.replace(/^\d+\s·\s/, ''))}</span>` : ''}</span>
                          <span class="en">${f.briefPending ? PENDING_BRIEF : escHtml(entries(f.entries))}</span>
                          <span class="why">${escHtml(f.why ?? '')}</span>
                          <span class="ar" aria-hidden="true">${briefs[f.id] ? '›' : ''}</span>`;
                        return `<li>${briefs[f.id] ? `<a class="wrow" href="/briefs/${escHtml(f.id)}">${inner}</a>` : `<div class="wrow">${inner}</div>`}</li>`;
                      })
                      .join('')}
                  </ol>`
            }
          </section>
        </div>`;

  return `<div class="pg-queue">${header}
    <div${availability.until ? ` data-queue-until="${availability.until}"` : ''}>
    <span class="label">${families} ${families === 1 ? 'family' : 'families'} · ${int(queue.startable)} ${queue.startable === 1 ? 'brief' : 'briefs'} startable</span>
    ${queue.hold ? `<div class="banner"><b>The queue is on hold</b><span class="note">Since ${hhmm(queue.hold.since)} UTC: ${escHtml(queue.hold.reason)}</span></div>` : ''}
    ${mainContent}
    ${earlyQueue(queue)}
    ${
      queue.kinds.length > 0
        ? `<section class="kinds" aria-labelledby="h-kinds"><h2 id="h-kinds">Kinds of work</h2><dl>${queue.kinds.map((k) => `<div><dt>${escHtml(k.id)}</dt><dd>${escHtml(k.about)}</dd></div>`).join('')}</dl></section>`
        : ''
    }
    </div>
  </div>`;
}

function stepOf(m: MemberRow): { text: string; cls: string } {
  if (m.stands === 'archived') return { text: 'archived', cls: 'archived' };
  if (m.stands === 'done') return { text: 'done', cls: 'done' };
  if (m.stands === 'set-aside') return { text: 'set aside', cls: 'aside' };
  const cur = Object.entries(m.steps).find(([, s]) => s === 'running');
  if (cur) return { text: cur[0], cls: 'running' };
  const next = Object.entries(m.steps).find(([, s]) => s === 'next');
  if (next) return { text: `${next[0]} next`, cls: 'next' };
  return { text: 'waiting', cls: 'waiting' };
}

export function renderBriefScreen(route: Extract<ViewerRoute, { kind: 'brief' }>, idx: ViewerIndex): ScreenResult | null {
  const b = idx.briefsByName.get(route.name);
  const entry = idx.doc.portfolio?.entries.find((r) => r.name === route.name);
  if (!b && !entry) return null;
  const title = b?.title ?? entry!.title;
  return {
    html: b ? renderBriefContents(b, idx.doc.meta, entry) : pendingBrief(entry!, idx.doc.meta),
    section: 'briefs',
    title,
    fullTitle: `${title} · ${idx.doc.meta.tenant.name}`,
    description: b?.lead[0]?.slice(0, 200) ?? idx.doc.meta.tenant.tagline,
    canonical: route.canonical,
    ogKey: 'home',
  };
}

export function renderBriefContents(b: ViewerBriefDoc, meta: MetaDoc, record?: BriefHistory): string {
  const availability = queueAvailability(meta);
  const slotsT = b.cohort.filter((m) => /^T\d/.test(m.slot)).map((m) => m.slot);
  const slotsX = b.cohort.filter((m) => /^X\d/.test(m.slot)).map((m) => m.slot);

  return `<div class="pg-brief">
    <a class="back" href="/briefs">‹ All briefs</a>
    <span class="label">Brief · ${escHtml(b.name)}</span>
    <h1 class="title big">${escHtml(b.title)}</h1>
    ${b.byline ? `<p class="by">${escHtml(b.byline)}</p>` : ''}
    <div class="grid">
      <div class="main">
        ${availability.current || ['Archived', 'Done', 'Withdrawn'].includes(b.status.label) ? `<dl class="facts status"${availability.until && !['Archived', 'Done', 'Withdrawn'].includes(b.status.label) ? ` data-queue-until="${availability.until}"` : ''}>
          <div><dt>Status</dt><dd>${escHtml(b.status.label)}</dd></div>
          ${b.status.since ? `<div><dt>Since</dt><dd><time datetime="${escHtml(b.status.since)}">${escHtml(dayTime(b.status.since))}</time></dd></div>` : ''}
          ${b.status.total > 0 ? `<div><dt>Cases started</dt><dd>${b.status.started} of ${b.status.total}</dd></div>` : ''}
          ${b.status.agent ? `<div><dt>Configured domain agent</dt><dd class="mono">${escHtml(b.status.agent)}</dd></div>` : ''}
        </dl>` : `<p class="note">${availability.notice}</p>`}
        ${b.lead.map((p) => `<p class="body">${escHtml(p)}</p>`).join('')}
        ${b.sections.length > 0 ? `<section><h2 class="small sh">In the full brief</h2><ul class="toc">${b.sections.map((s) => `<li>${escHtml(s.heading)}</li>`).join('')}</ul></section>` : ''}
        <ul class="links">
          <li><a class="link-row" href="${escHtml(b.url)}"><span>Read the whole brief on GitHub · ${int(b.words)} words</span><span class="ar">›</span></a></li>
          ${record ? '<li><a class="link-row" href="#execution"><span>Timeline and agent settings</span><span class="ar">↓</span></a></li>' : ''}
          <li><a class="link-row" href="/live"><span>Watch it live</span><span class="ar">›</span></a></li>
        </ul>
      </div>
      ${
        b.cohort.length > 0
          ? `<section class="side" aria-labelledby="h-cohort">
              <div class="sec-h"><h2 id="h-cohort">The cohort</h2><span class="small">${b.cohort.length} ${b.cohort.length === 1 ? 'case' : 'cases'}</span></div>
              <ol class="cohort">${b.cohort
                .map((m) => {
                  const st = availability.current || m.stands === 'archived' ? stepOf(m) : {text: 'unknown', cls: 'waiting'};
                  return `<li><span class="slot">${escHtml(m.slot)}</span><span class="who">${m.url ? `<a href="${escHtml(m.url)}">${escHtml(m.label)}</a>` : escHtml(m.label)}${m.title ? `<span class="small">${escHtml(m.title)}</span>` : ''}</span><span class="st ${st.cls}"${availability.current && availability.until && m.stands !== 'archived' ? ` data-queue-until="${availability.until}"` : ''}>${escHtml(st.text)}</span></li>`;
                })
                .join('')}</ol>
              ${slotsT.length > 0 && slotsX.length > 0 ? `<p class="note">${escHtml(slotsT[0]!)}–${escHtml(slotsT.at(-1)!)} test transfer of the existing proof methods. ${escHtml(slotsX[0]!)}–${escHtml(slotsX.at(-1)!)} look for where the abstraction breaks down.</p>` : ''}
            </section>`
          : ''
      }
    </div>
  </div>${record ? `<div id="execution">${renderHistory(record,meta)}</div>` : '<p class="note">Execution history unavailable in this snapshot.</p>'}`;
}
