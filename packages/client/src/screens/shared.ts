/**
 * Shared pure HTML render helpers for SPA screens, matching Astro SSR components byte-for-byte
 * in structure, classes, ARIA attributes, and canonical hrefs.
 */
import type { BrowseChange, Period, PeriodWindow, QueueDoc, RecentDoc, TrendsDoc } from '@loop/contract';
import { BOARD_ORDER, boardRows, claimPath, PITCH, SQUARE } from '../claim-grid.ts';
import { PENDING_BRIEF } from './coverage.ts';
import { href } from '@loop/contract/canonical';
import {
  chart,
  compact,
  dayMonth,
  dayMonthYear,
  dayTime,
  escHtml,
  hhmm,
  inline,
  int,
  plural,
  weeksSince,
} from '@loop/contract/format';
import {
  GROUP_LABEL,
  OPTIONS,
  PANEL,
  VIEW_PATH,
  countLabel,
  current,
  type Chip,
  type FilterKey,
  type Filters,
  type View,
  type ViewerIndex,
} from '@loop/contract/viewer';

export type IconName =
  | 'logo'
  | 'share'
  | 'github'
  | 'menu'
  | 'close'
  | 'filter'
  | 'chevron'
  | 'up'
  | 'down'
  | 'copy'
  | 'pr'
  | 'book'
  | 'check'
  | 'jobs'
  | 'calls'
  | 'commits'
  | 'queue'
  | 'code';

const ICON_BODY: Record<IconName, string> = {
  logo: '<path d="M4 5h11a5 5 0 0 1 5 5v1M20 19H9a5 5 0 0 1-5-5v-1" stroke-width="2.5" /><path d="M1.5 2.5h5.5v5.5H1.5zM17 16h5.5v5.5H17zM9.5 9.5h5v5h-5z" stroke="none" fill="currentColor" />',
  share: '<path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7" /><path d="M12 3v12" /><path d="M8 7l4-4 4 4" />',
  github: '<circle cx="6" cy="5" r="2.2" /><circle cx="6" cy="19" r="2.2" /><circle cx="18" cy="6" r="2.2" /><path d="M6 7.5v9" /><path d="M18 8.5v1a4 4 0 0 1-4 4H8a2 2 0 0 0-2 2" />',
  menu: '<path d="M4 7h16M4 12h16M4 17h16" />',
  close: '<path d="M6 6l12 12M18 6L6 18" />',
  filter: '<path d="M4 6h16" /><path d="M7 12h10" /><path d="M10 18h4" />',
  chevron: '<path d="M9 6l6 6-6 6" />',
  up: '<path d="M6 15l6-6 6 6" />',
  down: '<path d="M6 9l6 6 6-6" />',
  copy: '<rect x="8" y="8" width="12" height="12" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" />',
  pr: '<circle cx="5" cy="5" r="2.3" /><circle cx="5" cy="19" r="2.3" /><circle cx="19" cy="19" r="2.3" /><path d="M5 8v8m14 0v-6a5 5 0 0 0-5-5h-2m3-3-3 3 3 3" />',
  book: '<rect x="4" y="3" width="16" height="18" rx="2" /><path d="M4 17h16M9 3v8l2.5-2 2.5 2V3" />',
  check: '<rect x="3" y="3" width="18" height="18" rx="2" /><path d="m7.5 12 3 3 6-6" />',
  jobs: '<path d="M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5" />',
  calls: '<path d="M2 12h5l3-9 4 18 3-9h5" />',
  commits: '<path d="M1 12h6m10 0h6" /><circle cx="12" cy="12" r="5" />',
  queue: '<path d="M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1" />',
  code: '<path d="m7 6-6 6 6 6m10-12 6 6-6 6m-3-15-4 18" />',
};

export function iconSvg(name: IconName, size = 20): string {
  const sw = name === 'menu' || name === 'close' ? 1.8 : 1.7;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_BODY[name]}</svg>`;
}

export function renderMixBar(o: Record<string, number>): string {
  const total = (o.established ?? 0) + (o.observed ?? 0) + (o.refuted ?? 0) + (o.open ?? 0);
  const w = (n: number | undefined) => (total ? `${(((n ?? 0) / total) * 100).toFixed(1)}%` : '0%');
  return `<span class="mix" aria-hidden="true"><span class="e" style="width:${w(o.established)}"></span><span class="b" style="width:${w(o.observed)}"></span><span class="r" style="width:${w(o.refuted)}"></span><span class="u" style="width:${w(o.open)}"></span></span>`;
}

const BOARD_OUTCOMES: Record<(typeof BOARD_ORDER)[number], { label: string; color: string }> = {
  established: { label: 'Established', color: 'var(--est)' },
  observed: { label: 'Observed', color: 'var(--obs)' },
  refuted: { label: 'Refuted', color: 'var(--ref)' },
  open: { label: 'Left open', color: 'var(--open)' },
};

/**
 * The claim board: one square for every claim in `all`, with those in `lit` (the chosen period) at
 * full strength. Two paths per outcome under one square-grid mask, never one element per claim.
 */
export function renderClaimBoardSvg(lit: Record<string, number>, all: Record<string, number> = lit): string {
  let start = 0;
  const groups = BOARD_ORDER.map((key) => {
    const count = Math.max(0, all[key] ?? 0);
    const group = { key, ...BOARD_OUTCOMES[key], start, count, lit: Math.min(count, Math.max(0, lit[key] ?? 0)) };
    start += count;
    return group;
  });
  const total = start;
  if (total <= 0) return '';
  const rows = boardRows(total);
  const cols = Math.ceil(total / rows);
  const width = cols * PITCH - (PITCH - SQUARE);
  const height = rows * PITCH - (PITCH - SQUARE);
  const litTotal = groups.reduce((sum, g) => sum + g.lit, 0);
  const summary = `${litTotal === total ? int(total) : `${int(litTotal)} of ${int(total)}`} claims grouped by outcome: ${groups.map((g) => `${int(g.lit)} ${g.label.toLowerCase()}`).join(', ')}. Each square represents one claim.`;

  return `<svg class="claim-matrix" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escHtml(summary)}" data-rows="${rows}" data-cols="${cols}" data-counts="${groups.map((g) => `${g.key}:${g.count}`).join(',')}">
    <defs>
      <pattern id="cm-pat" width="${PITCH}" height="${PITCH}" patternUnits="userSpaceOnUse">
        <rect width="${SQUARE}" height="${SQUARE}" rx="1" fill="#ffffff" />
      </pattern>
      <mask id="cm-mask">
        <rect width="${width}" height="${height}" fill="url(#cm-pat)" />
      </mask>
    </defs>
    <g mask="url(#cm-mask)">${groups
      .map(
        (g) => `<g data-mark="${g.key}" data-start="${g.start}" data-lit="${g.lit}" fill="${g.color}"><path class="cm-rest" d="${claimPath(g.start, g.count, rows)}" /><path class="cm-lit" d="${claimPath(g.start, g.lit, rows)}" /></g>`,
      )
      .join('')}</g>
  </svg>`;
}

export function renderProofSchematicSvg(caption?: string, compactMode = false): string {
  const cap =
    caption ||
    'One possible order (illustrative, not an execution trace). Either caller can go first; only one gets the pool.';
  return `<figure class="schematic-box${compactMode ? ' compact' : ''}">
    <div class="schematic-head"><span>One possible order</span><span>2 callers</span></div>
    <svg viewBox="0 0 460 208" role="img" aria-label="Illustrative schedule: Release A clears the pool reference to null and invokes the callback. Release B sees an empty reference and returns silently.">
      <g font-family="IBM Plex Mono, monospace" font-size="14" fill="#294c40">
        <text x="8" y="47">A</text>
        <text x="8" y="157">B</text>
        <path d="M31 42H423M31 152H353" stroke="#8eaba0" stroke-width="2" />
        <path d="M149 42v110M259 42v110" stroke="#72a895" stroke-dasharray="3 5" />
        <path d="M39 42H149L220 89H302L373 42H423" stroke="#087257" stroke-width="3" fill="none" />
        <rect x="178" y="77" width="164" height="31" rx="4" fill="#0b6951" />
        <text x="260" y="97" text-anchor="middle" fill="#fbfaf4">pool = null</text>
        <g stroke="#0c6d55" stroke-width="2" fill="#fbfaf4">
          <circle cx="40" cy="42" r="5" />
          <circle cx="149" cy="42" r="5" />
          <circle cx="40" cy="152" r="5" />
          <circle cx="259" cy="152" r="5" />
          <circle cx="353" cy="152" r="5" />
        </g>
        <circle cx="423" cy="42" r="11" fill="#0d6a51" />
        <path d="m418 42 4 4 6-8" stroke="#fbfaf4" stroke-width="2" fill="none" />
        <text x="24" y="24">release</text>
        <text x="122" y="24">clear</text>
        <text x="438" y="24" text-anchor="end">callback</text>
        <text x="24" y="180">release</text>
        <text x="259" y="180" text-anchor="middle">empty</text>
        <text x="353" y="180" text-anchor="middle">return</text>
      </g>
    </svg>
    <figcaption class="schematic-cap">${escHtml(cap)}</figcaption>
  </figure>`;
}

export function renderPeriodTabs(path: string, period: Period, w: PeriodWindow, started: string, trendsLink = false): string {
  const tabs: Array<[Period, string]> = [
    ['day', 'Day'],
    ['week', 'Week'],
    ['month', 'Month'],
    ['all', 'All time'],
  ];
  const label =
    period === 'all'
      ? `ALL TIME = SINCE ${dayMonthYear(started)} · ${plural(weeksSince(started, w.to), 'WEEK')}`
      : period === 'day'
        ? `DAY = ${dayMonthYear(w.to)} (UTC)`
        : `${period.toUpperCase()} = ${dayMonthYear(w.from)} – ${dayMonthYear(w.to)}`;
  return `<div class="tabs">
    <nav data-marker aria-label="Time range">${tabs.map(([p, l]) => `<a href="${escHtml(href(path, {}, { period: p }))}" data-t="${l}"${p === period ? ' aria-current="true"' : ''}>${l}</a>`).join('')}</nav>
    <span class="label">${escHtml(label.toUpperCase())}</span>
    ${trendsLink ? '<a class="phone-only trends-link" href="/trends">Trends</a>' : ''}
  </div>`;
}

export function renderLegend(totals: Record<string, number>, t: (k: string, f?: string) => string, activeOutcome: string | null = null): string {
  const items: Array<[string, string, string]> = [
    ['established', 'established', 'var(--est)'],
    ['observed', 'observed', 'var(--obs)'],
    ['refuted', 'refuted', 'var(--ref)'],
    ['open', 'left open', 'var(--open)'],
  ];
  return `<div class="legend">${items
    .map(
      ([k, l, color]) =>
        `<span${activeOutcome === k ? ' class="active"' : ''}><span class="swatch" style="--key:${color}" aria-hidden="true"></span><strong>${int(totals[k] ?? 0)}</strong> ${l} · ${escHtml(t(`verdicts.${k}.short`))}</span>`,
    )
    .join('')}</div>`;
}

export function renderEmpty(what: string, clear: string): string {
  return `<div class="empty"><h2>No ${escHtml(what)} match these filters</h2><p class="note">Try removing one, or start again from everything.</p><a class="btn" href="${escHtml(clear)}">Clear filters</a></div>`;
}

export function renderChangeSummary(r: BrowseChange): string {
  const paragraphs = r.summary?.split(/\n{2,}/) ?? [];
  const n = r.assessments.length;
  if (!paragraphs.length && !n) return '';
  const label = paragraphs.length ? 'What it changes' : `${n} more ${n === 1 ? 'assessment' : 'assessments'}`;
  return `<details class="sum">
    <summary>${escHtml(label)}<span class="sr-only">: ${escHtml(r.name)} ${escHtml(r.ref)}</span></summary>
    ${paragraphs.map((p) => `<p>${inline(p)}</p>`).join('')}
    ${n > 0 ? `${paragraphs.length > 0 ? '<span class="label">Assessed separately</span>' : ''}<ul>${r.assessments.map((a) => `<li>${inline(a)}</li>`).join('')}</ul>` : ''}
  </details>`;
}

export function renderJobsList(
  jobs: RecentDoc['jobs'],
  opts?: { source?: 'live' | 'snapshot'; asOf?: string | null },
): string {
  const header =
    opts?.source && opts.asOf
      ? `<p class="small muted jobs-source">${
          opts.source === 'live'
            ? `Live telemetry · as of <time datetime="${escHtml(opts.asOf)}">${hhmm(opts.asOf)}</time> UTC`
            : `Last known from snapshot · ${escHtml(dayMonth(opts.asOf))}, <time datetime="${escHtml(opts.asOf)}">${hhmm(opts.asOf)}</time> UTC`
        }</p>`
      : '';
  if (!jobs.length) return `${header}<p class="note">No jobs recorded in this window.</p>`;
  return `${header}<ul class="rows jobs">${jobs
    .map(
      (j) =>
        `<li data-row="${escHtml(j.id)}"><span class="what"><span class="k">${escHtml(j.kind)}</span> · ${escHtml(j.subject)}</span><span class="t">${escHtml(j.status)} · <time datetime="${escHtml(j.at ?? '')}">${hhmm(j.at)}</time></span></li>`,
    )
    .join('')}</ul>`;
}

export function renderQueueHead(active: QueueDoc['active'], running: Record<string, string>, briefs: Record<string, boolean>): string {
  if (!active) {
    return '<div class="empty"><h2>No family has the turn</h2><p class="note">The next family starts when the dispatcher hands it the turn.</p></div>';
  }
  const names = ['generate', 'setup', 'domain', 'land'] as const;
  const short: Record<string, string> = { generate: 'gen', setup: 'setup', domain: 'domain', land: 'land' };
  const word: Record<string, string> = { done: 'done', running: 'running now', next: 'next', waiting: 'waiting', skipped: 'skipped' };
  const stateOf = (m: (typeof active.members)[number], step: (typeof names)[number]) => {
    if (m.stands === 'archived') return m.steps[step];
    const live = m.run ? running[m.run] : undefined;
    if (m.stands === 'set-aside') return 'aside';
    if (live === step) return 'running';
    return m.steps[step];
  };
  return `<div class="qhead">
    <div class="qh-top">
      <span class="label">${escHtml(active.id)} · ${active.order}</span>
      ${!active.briefPending && briefs[active.id] ? `<a class="qh-title" href="/briefs/${escHtml(active.id)}">${escHtml(active.title ?? active.id)}</a>` : `<span class="qh-title">${escHtml(active.title ?? active.id)}</span>`}
      <span class="small">
        ${active.since ? `Since <time datetime="${escHtml(active.since)}">${dayTime(active.since)}</time>` : ''}
        ${active.members.length > 0 ? ` · ${int(active.members.length)} ${active.members.length === 1 ? 'case' : 'cases'}` : ''}
        ${active.agent ? ` · ${escHtml(active.agent)}` : ''}
        ${active.entries.running > 0 ? ` · ${active.entries.running} running` : ''}
      </span>
    </div>
    <table class="members">
      <caption class="sr-only">Cases in this family and their steps</caption>
      <thead><tr><th scope="col"><span class="sr-only">Slot</span></th><th scope="col">Case</th>${names.map((n) => `<th scope="col" class="st">${short[n]}</th>`).join('')}</tr></thead>
      <tbody>${active.members
        .map(
          (m) =>
            `<tr data-row="${escHtml(m.run ?? m.slot)}"><td class="slot">${escHtml(m.slot)}</td><th scope="row" class="mname">${m.url ? `<a href="${escHtml(m.url)}">${escHtml(m.label)}</a>` : escHtml(m.label)}${m.briefPending ? `<span class="small block">${PENDING_BRIEF}</span>` : ''}</th>${names
              .map((n) => {
                const s = stateOf(m, n);
                const wText = s === 'aside' ? 'set aside' : (word[s] ?? s);
                return `<td class="st"><span class="cell ${s}" title="${n}: ${wText}"><span class="sr-only">${wText}</span></span></td>`;
              })
              .join('')}</tr>`,
        )
        .join('')}</tbody>
    </table>
    <div class="qlegend small" aria-hidden="true">
      <span><span class="cell done"></span>done</span><span><span class="cell running"></span>running now</span><span><span class="cell waiting"></span>waiting</span><span><span class="cell aside"></span>set aside</span>
    </div>
    <div class="qlinks">
      ${active.briefPending ? `<span>${PENDING_BRIEF}</span>` : briefs[active.id] ? `<a href="/briefs/${escHtml(active.id)}">Read the brief</a>` : ''}
      <a href="/live?tab=family">See the family on Live</a>
    </div>
  </div>`;
}

export function renderTrendCharts(trends: TrendsDoc, keys = ['commits', 'modelCalls', 'tokensIn', 'tokensOut'], large = false): string {
  const fmtFor = (k: string) => (k === 'commits' || k === 'modelCalls' ? int : (v: number) => compact(v));
  const totalFor = (k: string, v: number) => (k === 'commits' ? int(v) : compact(v));
  const charts = trends.series
    .filter((s) => keys.includes(s.key))
    .map((s) => ({ s, m: chart(s.name, s.daily, trends.from, fmtFor(s.key)) }));
  return `<div class="charts${large ? ' large' : ''}">${charts
    .map(
      ({ s, m }) => `<figure class="chart" id="${escHtml(s.key)}">
        <div class="hd"><figcaption class="nm">${escHtml(s.name)}</figcaption><span class="tot">${escHtml(totalFor(s.key, s.total))}</span></div>
        <span class="small">${escHtml(totalFor(s.key, s.last7))} in the last 7 days</span>
        <div class="plot">
          <svg viewBox="0 0 260 64" preserveAspectRatio="none" role="img" aria-label="${escHtml(m.aria)}">
            <path d="M0 62.5 H260" stroke="#CFD6CA" stroke-width="1" vector-effect="non-scaling-stroke" />
            <path d="${m.bars}" stroke="#87B6A4" stroke-width="3.5" vector-effect="non-scaling-stroke" />
            <path d="${m.line}" fill="none" stroke="#096853" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
          </svg>
          <span class="pk" style="left:${m.peakLeft}" data-shift="${m.peakShift}" aria-hidden="true">${escHtml(m.peakLabel)}</span>
        </div>
        ${large ? `<div class="axis" aria-hidden="true"><span>${escHtml(dayMonth(trends.from))}</span><span>${escHtml(dayMonth(trends.to))}</span></div>` : ''}
      </figure>`,
    )
    .join('')}</div>`;
}

export function renderProofsHeader(opts: {
  idx: ViewerIndex;
  view: View;
  url: URL;
  f: Filters;
  counts: { proofs: number; projects: number; issues: number };
  chipList: Chip[];
  shown: number;
  label: string;
  title: string;
  intro: string;
  sorts?: Array<{ key: string; label: string }>;
}): string {
  const { idx, view, url, f, counts, chipList, shown, label, title, intro, sorts } = opts;
  const all = idx.doc.proofs.all;
  const issueProjects = all.issues.projects;
  const issueWhere =
    issueProjects.length === 0
      ? 'none yet'
      : issueProjects.length === 1
        ? `all in ${issueProjects[0]}`
        : `in ${issueProjects.slice(0, -1).join(', ')} and ${issueProjects.at(-1)}`;
  const cur = current(url);
  delete cur.show;
  delete cur.sort;
  // Each count keeps the width of its unfiltered total, so filtering never nudges the tabs.
  const tabs: Array<[View, string, number, number]> = [
    ['proofs', 'All changes', counts.proofs, all.changes],
    ['projects', 'Projects', counts.projects, all.projects.all],
    ['issues', '<span class="desk-only">Confirmed findings</span><span class="phone-only">Findings</span>', counts.issues, all.issues.all],
  ];
  const n = chipList.length;
  const sort = url.searchParams.get('sort') ?? 'reviewed';
  const prCount = all.pullRequests ?? all.mergedPrs;
  const prProjects = all.projects.pullRequests ?? all.projects.openSource;
  const allClaimSum =
    (all.outcomes.established ?? 0) + (all.outcomes.observed ?? 0) + (all.outcomes.refuted ?? 0) + (all.outcomes.open ?? 0);

  const path = VIEW_PATH[view];
  const fpCur = current(url);
  delete fpCur.show;
  const optHref = (k: FilterKey, v: string) => href(path, fpCur, { [k]: f[k] === v ? null : v });
  const projects = idx.doc.projectLabels;

  const filterPanelHtml = `<filter-count view="${view}" base="${path}" q="${escHtml(url.search)}">
    <div id="filters" class="fpanel" popover role="dialog" aria-label="Filters">
      <div class="fp-head"><b>Filters</b><button type="button" class="fp-x" popovertarget="filters" popovertargetaction="hide" aria-label="Close filters">×</button></div>
      ${PANEL[view]
        .map((k) => {
          const inner =
            k === 'project'
              ? `<input type="search" class="proj-search" aria-label="Search projects" placeholder="Search ${projects.length} projects" />
                 <div class="opts proj-list">${projects
                   .map(
                     (p) =>
                       `<a class="opt" data-k="project" data-v="${escHtml(p.key)}" data-name="${escHtml(`${p.name} ${p.owner ?? ''}`.toLowerCase())}" href="${escHtml(optHref('project', p.key))}"${f.project === p.key ? ' aria-current="true"' : ''}>${escHtml(p.name)}</a>`,
                   )
                   .join('')}</div>`
              : `<div class="opts">${OPTIONS[k]
                  .map(
                    ([v, l]) =>
                      `<a class="opt" data-k="${k}" data-v="${v}" href="${escHtml(optHref(k, v))}"${f[k] === v ? ' aria-current="true"' : ''}>${escHtml(l)}</a>`,
                  )
                  .join('')}</div>`;
          return `<div class="fg" data-part="${k}" role="group" aria-label="${escHtml(GROUP_LABEL[k])}">
            <span class="label">${escHtml(GROUP_LABEL[k])}</span>
            ${inner}
            ${k === 'source' ? `<span class="small">${escHtml(idx.t('proofs.synthetic-note'))}</span>` : ''}
            ${k === 'source' && view === 'projects' ? `<span class="small">${escHtml(idx.t('projects.pick-note'))}</span>` : ''}
          </div>`;
        })
        .join('')}
      <div class="fp-foot">
        <a class="fp-clear" href="${path}">Clear all</a>
        <a class="btn solid fp-show" href="${escHtml(href(path, fpCur))}">Show <span data-count>${escHtml(countLabel(view, shown))}</span></a>
      </div>
    </div>
  </filter-count>`;

  const figuresHtml =
    view === 'issues'
      ? `<div class="figures">
          <div><span class="n accent">${int(all.issues.all)}</span><span class="w">${!idx.doc.regressions.sections ? 'historical labels' : all.issues.all === 1 ? 'confirmed defect' : 'confirmed defects'}</span><span class="label">${escHtml(issueWhere)}</span></div>
          <div><span class="n">${int(prCount)}</span><span class="w">pull requests checked</span><span class="label">across ${int(prProjects)} Java projects</span></div>
          <div><span class="n">${int(all.changes)}</span><span class="w">changes reviewed</span><span class="label">open source and synthetic</span></div>
        </div>`
      : `<div class="figures">
          <div><span class="n">${int(all.changes)}</span><span class="w">changes reviewed</span><span class="label">${int(all.withClaims)} with claims · ${int(all.withoutClaims)} with none</span></div>
          <div><span class="n accent">${int(all.outcomes.established ?? 0)}</span><span class="w">claims established</span><span class="label">out of ${int(allClaimSum)} examined</span></div>
          <div><span class="n">${int(prCount)}</span><span class="w">pull requests</span><span class="label">across ${int(prProjects)} Java projects (${int(all.projects.all)} total)</span></div>
        </div>`;

  return `<div class="ph-head">
    <span class="kicker-accent kicker">${escHtml(label)}<span class="desk-only">${view === 'issues' ? ` · ${escHtml(idx.doc.meta.tenant.name.toUpperCase())}` : ''} · ALL TIME</span> · SINCE ${escHtml(dayMonthYear(idx.doc.meta.started).toUpperCase())}</span>
    <h1 class="title big">${escHtml(title)}</h1>
    <p class="lead tight">${escHtml(intro)}</p>
    ${figuresHtml}
    <div class="toolbar">
      <nav class="seg" data-marker aria-label="Proof views">${tabs
        .map(
          ([v, l, k, total]) =>
            `<a href="${escHtml(href(VIEW_PATH[v], cur))}"${v === view ? ' aria-current="page"' : ''}>${l}<span class="k" style="min-width:${int(total).length + 2}ch">(${int(k)})</span></a>`,
        )
        .join('')}</nav>
      <div class="tools-r">
        ${sorts ? `<div class="sorts" data-marker role="group" aria-label="Sort"><span class="small">Sort</span>${sorts.map((s) => `<a href="${escHtml(href(VIEW_PATH[view], cur, { sort: s.key }))}"${s.key === sort ? ' aria-current="true"' : ''} data-t="${escHtml(s.label)}">${escHtml(s.label)}</a>`).join('')}</div>` : ''}
        ${
          // The tab already shows the count, so the filters can take the label's place without adding a line.
          n > 0
            ? `<div class="chips" role="group" aria-label="Filters applied"><span class="small">Filtered by</span><div class="chip-list">${chipList.map((ch) => `<a class="chip ${ch.state}" href="${escHtml(ch.href)}" aria-label="${escHtml(`Remove filter ${ch.label}`)}"${ch.state === 'unused' ? ' title="Kept from another view; it does not apply to this table"' : ch.state === 'highlighted' ? ' title="Kept from another view; its row is highlighted"' : ''}><span class="t">${escHtml(ch.label)}</span><span aria-hidden="true" class="x">×</span></a>`).join('')}<a class="small clear" href="${path}">Clear all</a></div></div>`
            : `<span class="label count">${escHtml(countLabel(view, shown))}${view === 'proofs' ? ' · NEWEST FIRST' : ''}</span>`
        }
        <button class="filters-btn${n > 0 ? ' on' : ''}" popovertarget="filters" aria-haspopup="dialog">
          ${iconSvg('filter', 16)}Filters${n > 0 ? `<span class="badge">${n}</span><span class="sr-only"> applied</span>` : ''}
        </button>
      </div>
      ${filterPanelHtml}
    </div>
  </div>`;
}
