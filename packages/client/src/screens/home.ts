import { queueAvailability, usageCoverage } from './coverage.ts';
import { quietBoard } from './empty.ts';
/**
 * Home screen renderer (/, /?period=day|week|month) from ViewerIndex.
 * Exact parity with apps/site/src/pages/index.astro for all four period windows.
 */
import { periodToVerified, totalClaims, type Period } from '@loop/contract/browse';
import { href } from '@loop/contract/canonical';
import { compact, dayMonth, dayMonthYear, escHtml, hhmm, int, pct } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { iconSvg, renderClaimBoardSvg, renderMixBar, renderProofSchematicSvg } from './shared.ts';
import type { ScreenResult } from './types.ts';

export function renderHomeScreen(route: Extract<ViewerRoute, { kind: 'home' }>, idx: ViewerIndex): ScreenResult {
  const { period } = route;
  const doc = idx.doc;
  const meta = doc.meta;
  const health = queueAvailability(meta);
  const usage = usageCoverage(meta);
  const until = health.current && health.until ? ` data-queue-until="${health.until}"` : '';
  const sum = doc.summaries[period];
  const proofs = doc.proofs[period];
  const home = doc.home;
  const trends = doc.trends;
  const queue = doc.queue;
  const t = idx.t;

  const verifiedParam = periodToVerified(period);
  const baseQuery: Record<string, string> = verifiedParam ? { verified: verifiedParam } : {};
  const claimTotal = totalClaims(proofs.outcomes);
  const inPeriod = period === 'all' ? '' : ` from this ${period}`;
  const prCount = proofs.pullRequests ?? proofs.mergedPrs;
  const prProjects = proofs.projects.pullRequests ?? proofs.projects.openSource;

  const outcomeItems = [
    {
      key: 'established',
      filter: 'formal',
      label: 'Established',
      count: proofs.outcomes.established ?? 0,
      color: 'var(--est)',
      desc: t('verdicts.established', 'The claim holds for every input within its stated bounds.'),
      url: href('/proofs', baseQuery, { outcome: 'formal' }),
    },
    {
      key: 'observed',
      filter: 'observed',
      label: 'Observed',
      count: proofs.outcomes.observed ?? 0,
      color: 'var(--obs)',
      desc: t('verdicts.observed', 'What the original JVM did on recorded inputs. Other inputs may behave differently.'),
      url: href('/proofs', baseQuery, { outcome: 'observed' }),
    },
    {
      key: 'refuted',
      filter: 'refuted',
      label: 'Refuted',
      count: proofs.outcomes.refuted ?? 0,
      color: 'var(--ref)',
      desc: t('verdicts.refuted', 'A concrete input contradicted the claim. A refutation can reflect intentional behaviour.'),
      url: href('/proofs', baseQuery, { outcome: 'refuted' }),
    },
    {
      key: 'open',
      filter: 'open',
      label: 'Left open',
      count: proofs.outcomes.open ?? 0,
      color: 'var(--open)',
      desc: t('verdicts.open', 'The checker could not decide the claim; it never counts as a pass.'),
      url: href('/proofs', baseQuery, { outcome: 'open' }),
    },
  ] as const;

  const periodTabs: Array<[Period, string]> = [
    ['day', 'Day'],
    ['week', 'Week'],
    ['month', 'Month'],
    ['all', 'All time'],
  ];
  const rangeLabel =
    period === 'all'
      ? `${dayMonth(meta.started)} – ${dayMonthYear(sum.window.to)}`
      : period === 'day'
        ? `${dayMonthYear(sum.window.to)} (UTC)`
        : `${dayMonth(sum.window.from)} – ${dayMonthYear(sum.window.to)}`;

  const commits7 = trends.series.find((s) => s.key === 'commits')?.last7 ?? 0;
  const featured = home.featured;
  const featuredHref = featured ? `/proofs/changes/${featured.changeKey}` : '/proofs?outcome=formal';
  const featuredLines = featured ? featured.headline.split('\n').map(escHtml).join('<br />') : '';
  const claimsHref = href('/proofs', baseQuery, { claims: 'any' });
  const changesHref = href('/proofs', baseQuery);
  const prsHref = href('/proofs', baseQuery, { source: 'pull-requests' });
  const projectsHref = href('/proofs/projects', baseQuery, { source: 'pull-requests' });
  const jobsHref = period === 'all' ? '/factory#jobs' : `/factory?period=${period}#jobs`;
  const modelsHref = period === 'all' ? '/factory#models' : `/factory?period=${period}#models`;

  // The same elements for every period: only text and attributes differ, so nothing can move.
  const boardHtml = `<a class="plot-link tile-interactive"${
    claimTotal > 0
      ? ` href="${escHtml(claimsHref)}" data-explore="claims" data-period="${period}" data-peek="true"
          data-hint-title="${escHtml(`${int(claimTotal)} claims examined`)}"
          data-hint-body="${escHtml(`Across ${int(proofs.withClaims)} claim-bearing changes (${int(proofs.withoutClaims)} further records have no claims yet). Each ${inPeriod ? 'lit ' : ''}square represents one claim${inPeriod}.`)}"
          data-peek-cta="${escHtml(`Browse ${int(proofs.withClaims)} changes`)}"`
      : ''
  }>
          <span class="plot-top">
            <span class="plot-figure"><span class="plot-label">Claims examined</span><b class="plot-num" data-n="${claimTotal}">${int(claimTotal)}</b></span>
            <span class="label">${inPeriod ? `Lit = this ${period}` : '1 square = 1 claim'}</span>
          </span>
          ${renderClaimBoardSvg(proofs.outcomes, doc.proofs.all.outcomes)}
        </a>
        <p class="plot-note note"${claimTotal > 0 ? ' hidden' : ''}>${claimTotal > 0 ? '' : quietBoard(period, sum, proofs.changes, home.recent[0]?.date)}</p>`;
  // A zero leads nowhere, so it isn't a link. What it is for stays, so the board can still light it up.
  const tile = (count: number, attrs: string) => (count > 0 ? ` ${attrs}` : '');

  const featuredHtml = featured
    ? `<article class="featured-card" aria-labelledby="featured-heading">
        <div class="fc-top">
          <span class="kicker-accent fc-kicker">${iconSvg('pr', 14)}<span>Featured proof · ${escHtml(featured.name)} ${escHtml(featured.ref)}</span></span>
          <span class="label fc-exc"${period === 'all' ? ' data-quiet' : ''}>All time</span>
        </div>
        <h2 id="featured-heading" class="fc-title"><a href="${escHtml(featuredHref)}" data-explore-change="${escHtml(featured.changeKey)}" data-title="${escHtml(featured.question)}">${featuredLines}</a></h2>
        <p class="fc-summary">${escHtml(featured.lead ?? featured.summary)}</p>
        <div class="fc-foot">
          <a class="btn solid fc-cta" href="${escHtml(featuredHref)}" data-explore-change="${escHtml(featured.changeKey)}" data-title="${escHtml(featured.question)}">Read the proof</a>
          <span class="label fc-scope">${int(featured.outcomes.established ?? 0)} established of ${int(featured.totalClaims)} claims</span>
        </div>
        ${featured.diagramKind === 'two-releases' ? `<a class="fc-diagram-link" href="${escHtml(featuredHref)}" data-explore-change="${escHtml(featured.changeKey)}" data-title="${escHtml(featured.question)}">${renderProofSchematicSvg(featured.diagramCaption, true)}</a>` : ''}
      </article>`
    : '';

  const html = `<div class="pg-home home" data-home-period="${period}">
    <div class="editorial-bar">
      <span class="kicker-accent">From the Java proof factory</span>
      <div class="period-bar">
        <span class="label range-dates">${escHtml(rangeLabel)}</span>
        <nav class="period-links" data-marker aria-label="Time range">${periodTabs
          .map(([p, label]) => `<a href="${escHtml(href('/', {}, { period: p }))}" data-t="${label}"${p === period ? ' aria-current="true"' : ''}>${label}</a>`)
          .join('')}</nav>
      </div>
    </div>

    <header class="masthead">
      <h1 class="title">The Java proof factory</h1>
      <p class="subtitle">${escHtml(t('home.intro', 'AI agents build a verifier, then check how Java changes affect callers.'))}</p>
    </header>

    <section class="hero-board" aria-label="Proof board and featured proof">
      <div class="board-panel">
        ${boardHtml}
        <div class="outcome-grid">${outcomeItems
          .map(
            (o) => `<a class="out-tile tile-interactive" style="--key:${o.color}" data-outcome-key="${o.key}" data-outcome-filter="${o.filter}"${tile(o.count, `href="${escHtml(o.url)}"
              data-explore="outcome" data-period="${period}" data-peek="true"
              data-hint-title="${escHtml(`${int(o.count)} ${o.key === 'open' ? 'claims left open' : `${o.label.toLowerCase()} claims`}`)}"
              data-hint-body="${escHtml(o.desc)}"
              data-peek-cta="${escHtml(`Explore ${o.label.toLowerCase()} claims`)}"`)}>
              <span class="out-name"><span class="swatch" aria-hidden="true"></span><span>${o.label}</span></span>
              <b class="out-num" data-n="${o.count}">${int(o.count)}</b>
            </a>`,
          )
          .join('')}</div>
      </div>
      ${featuredHtml}
    </section>

    <section class="metric-strip" aria-label="Snapshot metrics">
      <a class="m-tile tile-interactive"${tile(proofs.changes, `href="${escHtml(changesHref)}" data-explore="changes" data-period="${period}" data-peek="true"
        data-hint-title="${escHtml(`${int(proofs.changes)} changes reviewed`)}"
        data-hint-body="${escHtml(`Includes ${int(proofs.openSource)} open-source changes and ${int(proofs.synthetic)} synthetic examples (${int(proofs.withoutClaims)} records have no claims yet).`)}"
        data-peek-cta="${escHtml(`Browse ${int(proofs.changes)} changes`)}"`)}>
        <span class="m-label">${iconSvg('check', 16)}<span>Changes reviewed</span></span>
        <b class="m-num" data-n="${proofs.changes}">${int(proofs.changes)}</b>
        <small>Open source + synthetic</small>
      </a>

      <a class="m-tile tile-interactive"${tile(prCount, `href="${escHtml(prsHref)}" data-explore="pulls" data-period="${period}" data-peek="true"
        data-hint-title="${escHtml(`${int(prCount)} pull requests`)}"
        data-hint-body="${escHtml(`Open-source Java pull requests spanning ${int(prProjects)} projects. Each pull request can include multiple assessments.`)}"
        data-peek-cta="${escHtml(`Browse ${int(prCount)} pull requests`)}"`)}>
        <span class="m-label">${iconSvg('pr', 16)}<span>Pull requests</span></span>
        <b class="m-num" data-n="${prCount}">${int(prCount)}</b>
        <small>Open source</small>
      </a>

      <a class="m-tile tile-interactive"${tile(prProjects, `href="${escHtml(projectsHref)}" data-explore="projects" data-period="${period}" data-peek="true"
        data-hint-title="${escHtml(`${int(prProjects)} Java projects`)}"
        data-hint-body="${escHtml(`Open-source Java projects represented in these ${int(prCount)} pull requests (${int(proofs.projects.all)} projects in the full catalogue).`)}"
        data-peek-cta="${escHtml(`Browse ${int(prProjects)} projects`)}"`)}>
        <span class="m-label">${iconSvg('book', 16)}<span>Java projects</span></span>
        <b class="m-num" data-n="${prProjects}">${int(prProjects)}</b>
        <small>With pull requests</small>
      </a>

      <a class="m-tile tile-interactive"${tile(sum.jobs, `href="${escHtml(jobsHref)}" data-peek="true"
        data-hint-title="${escHtml(`${int(sum.jobs)} factory jobs`)}"
        data-hint-body="Builds, proof explorations, and replay checks executed by the factory."
        data-peek-cta="See factory jobs"`)}>
        <span class="m-label">${iconSvg('jobs', 16)}<span>Factory jobs</span></span>
        <b class="m-num" data-n="${sum.jobs}">${int(sum.jobs)}</b>
        <small>${period === 'all' ? 'All recorded jobs' : `In this ${period}`}</small>
      </a>
    </section>

    <section class="lower-pair">
      <div class="lower-col">
        <div class="sec-h"><h2 id="h-recent">Recent changes</h2><a href="/proofs">All proofs</a></div>
        <ol class="recent-list">${home.recent
          .map(
            (r) => `<li>
              <a class="recent-row" href="/proofs/changes/${escHtml(r.key)}" data-explore-change="${escHtml(r.key)}">
                <span class="rr-left">
                  <span class="rr-head"><strong>${escHtml(r.name)} <span class="rr-ref">${escHtml(r.ref)}</span></strong>${r.date ? `<span class="rr-date">${escHtml(dayMonth(r.date))}</span>` : ''}</span>
                  <span class="rr-title">${escHtml(r.title)}</span>
                </span>
                <span class="rr-right">
                  <span class="rr-claims">${int(r.claims)} ${r.claims === 1 ? 'claim' : 'claims'}</span>
                  <span class="rr-bar">${renderMixBar(r.outcomes)}</span>
                </span>
              </a>
            </li>`,
          )
          .join('')}</ol>
      </div>

      <div class="lower-col">
        <div class="sec-h"><h2 id="h-factory">Inside the factory</h2><a href="/factory">Explore factory</a></div>
        <div class="factory-grid">
          <a class="f-tile tile-interactive" href="/trends#commits" data-peek="true"
            data-hint-title="${escHtml(`${int(sum.commits)} commits`)}"
            data-hint-body="${escHtml(`The factory recorded ${int(commits7)} commits in the seven days ending with this snapshot.`)}"
            data-peek-cta="View commit trends">
            <span class="m-label">${iconSvg('commits', 15)}<span>Commits</span></span>
            <b class="f-num" data-n="${sum.commits}">${int(sum.commits)}</b>
            <small>${int(commits7)} in the last week</small>
          </a>
          ${usage.notice ? `<p class="note">${escHtml(usage.notice)}</p>` : ''}
          ${usage.measured ? `<a class="f-tile tile-interactive" href="${escHtml(modelsHref)}" data-peek="true"
            data-hint-title="${escHtml(`${int(sum.modelCalls)} model calls`)}"
            data-hint-body="Agents use models to build the verifier, plan checks, and interpret evidence."
            data-peek-cta="Explore model usage">
            <span class="m-label">${iconSvg('calls', 15)}<span>Model calls</span></span>
            <b class="f-num" data-n="${sum.modelCalls}" data-fmt="compact">${escHtml(compact(sum.modelCalls))}</b>
            <small>Across ${sum.byModel.length} models</small>
          </a>
          <a class="f-tile tile-interactive" href="${period === 'all' ? '/factory' : `/factory?period=${period}`}" data-peek="true"
            data-hint-title="${escHtml(`${compact(sum.tokensIn)} input tokens`)}"
            data-hint-body="${escHtml(`Generated ${compact(sum.tokensOut)} output tokens with a ${pct(sum.cacheHitRatio)} input cache hit rate.`)}"
            data-peek-cta="Explore token usage">
            <span class="m-label">${iconSvg('code', 15)}<span>Input tokens</span></span>
            <b class="f-num" data-n="${sum.tokensIn}" data-fmt="compact">${escHtml(compact(sum.tokensIn))}</b>
            <small>${pct(sum.cacheHitRatio)} cache hits</small>
          </a>` : ''}
          ${health.current ? `<a class="f-tile tile-interactive" href="/queue"${until} data-peek="true"
            data-hint-title="${escHtml(`${int(queue.startable)} briefs queued`)}"
            data-hint-body="${escHtml(`Recorded in snapshot on ${dayMonthYear(queue.asOf)} at ${hhmm(queue.asOf)} UTC.`)}"
            data-peek-cta="Open queue">
            <span class="m-label">${iconSvg('queue', 15)}<span>Queued briefs</span></span>
            <b class="f-num">${int(queue.startable)}</b>
            <small>At snapshot (${escHtml(dayMonth(queue.asOf))})</small>
          </a>` : `<a class="f-tile" href="/queue">${health.notice}</a>`}
        </div>

        <a class="live-strip" href="/live">
          <span class="ls-left">
            <span class="label ls-kicker"><span class="dot" aria-hidden="true"></span><span>Factory activity · ${escHtml(dayMonth(meta.asOf))}, ${hhmm(meta.asOf)} UTC</span></span>
            <span class="ls-title"${until}>${escHtml(health.notice || (queue.active ? (queue.active.title ?? queue.active.id).replace(/^\d+\s·\s/, '') : 'Idle between briefs'))}</span>
          </span>
          <span class="ls-go">View live ›</span>
        </a>
      </div>
    </section>
  </div>`;

  const site = meta.tenant.name;
  return {
    html,
    section: 'home',
    title: 'Overview',
    fullTitle: `${site} · The Java proof factory`,
    description: t('home.intro', meta.tenant.tagline),
    canonical: route.canonical,
    ogKey: 'home',
  };
}
