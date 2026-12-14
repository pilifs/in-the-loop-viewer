import { usageCoverage } from './coverage.ts';
/**
 * Trends (/trends) and About (/about) SPA screens rendered synchronously from ViewerIndex.
 */
import { compact, dayMonth, dayMonthYear, escHtml, int, isPlaceholder, markdown, readingMinutes } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { renderTrendCharts } from './shared.ts';
import type { ScreenResult } from './types.ts';

export function renderTrendsScreen(route: Extract<ViewerRoute, { kind: 'trends' }>, idx: ViewerIndex): ScreenResult {
  const usage = usageCoverage(idx.doc.meta);
  const trends = usage.notice
    ? { ...idx.doc.trends, series: idx.doc.trends.series.filter((s) => s.key === 'commits') }
    : idx.doc.trends;
  const intro = idx.t('trends.intro');
  const days =
    trends.series[0]?.daily.map((_, i) => new Date(Date.parse(`${trends.from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10)) ?? [];

  const html = `<div class="pg-trends">
    <h1 class="title page-h">Trends</h1>
    <p class="lead${isPlaceholder(intro) ? ' placeholder' : ''}">${escHtml(intro)}</p>
    ${usage.notice ? `<p class="note">${escHtml(usage.notice)}. Daily usage charts are hidden until coverage recovers.</p>` : ''}
    <span class="label">Daily since ${escHtml(dayMonthYear(trends.from))} · line = running total · bars = per day</span>
    ${renderTrendCharts(trends, ['commits', 'modelCalls', 'tokensIn', 'tokensOut'], true)}
    <details class="daily">
      <summary>The figures, day by day</summary>
      <div class="table-scroll">
        <table class="data">
          <caption class="sr-only">Daily figures</caption>
          <thead><tr><th scope="col">Day (UTC)</th>${trends.series.map((s) => `<th scope="col" class="num">${escHtml(s.name)}</th>`).join('')}</tr></thead>
          <tbody>${days
            .map(
              (d, i) =>
                `<tr><th scope="row">${escHtml(dayMonth(d))}</th>${trends.series
                  .map(
                    (s) =>
                      `<td class="num">${escHtml(s.key === 'commits' || s.key === 'modelCalls' ? int(s.daily[i] ?? 0) : compact(s.daily[i] ?? 0))}</td>`,
                  )
                  .join('')}</tr>`,
            )
            .join('')}</tbody>
        </table>
      </div>
    </details>
    <div class="next"><a href="/factory">The factory’s totals ›</a><a href="/queue">What’s queued next ›</a></div>
  </div>`;

  return {
    html,
    section: 'trends',
    title: 'Trends',
    fullTitle: `Trends · ${idx.doc.meta.tenant.name}`,
    description: 'Commits, model calls and tokens per day since the factory started.',
    canonical: route.canonical,
    ogKey: 'home',
  };
}

export function renderAboutScreen(route: Extract<ViewerRoute, { kind: 'about' }>, idx: ViewerIndex): ScreenResult {
  const meta = idx.doc.meta;
  const title = idx.t('about.title', 'About');
  const summary = idx.t('about.summary');
  const body = idx.t('about.body');
  const blocks = markdown(body);
  const next: Array<[string, string, string]> = [
    ['/issues', 'Open-source issues found', 'Confirmed issues in merged PRs, with evidence'],
    ['/live', 'Live', 'The brief in progress and its agents'],
    ['/proofs', 'Proofs', 'Every verified change and what came of it'],
    ['/factory', 'Factory', 'Tokens, models and how it runs'],
    ['/queue', 'Queue', 'What waits, in which order, and why'],
    ['/trends', 'Trends', 'Commits, model calls and tokens over time'],
    [`${meta.tenant.links.blobBase}ARCHITECTURE.md`, 'How a change is proven', 'ARCHITECTURE.md, step by step'],
    [meta.tenant.repository, 'The source', `${meta.tenant.repository.replace(/^https:\/\/github\.com\//, '')} on GitHub`],
  ];

  const html = `<article class="pg-about about">
    <h1>${escHtml(title)}</h1>
    <p class="summary${isPlaceholder(summary) ? ' placeholder' : ''}">${escHtml(summary)}</p>
    <div class="meta"><span>${escHtml(idx.t('about.byline'))}</span><span>·</span><span>${escHtml(idx.t('about.date'))}</span><span>·</span><span>${readingMinutes(body)} min read</span></div>
    ${blocks.map((b) => b.html).join('')}
    <h2>Where to go next</h2>
    <div class="next">${next
      .map(
        ([u, t, s]) =>
          `<a href="${escHtml(u)}"><span class="t"><b>${escHtml(t)}</b><span class="small">${escHtml(s)}</span></span><span class="ar" aria-hidden="true">›</span></a>`,
      )
      .join('')}</div>
  </article>`;

  return {
    html,
    section: 'about',
    title: 'About',
    fullTitle: `About · ${meta.tenant.name}`,
    description: isPlaceholder(summary) ? meta.tenant.tagline : summary,
    canonical: route.canonical,
    ogKey: 'home',
  };
}
