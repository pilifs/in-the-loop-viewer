import { queueAvailability, usageCoverage } from './coverage.ts';
import { NO_USAGE, noModelCalls } from './empty.ts';
/**
 * Factory screen renderer (/factory, /factory?period=day|week|month, #jobs, #models)
 * rendered synchronously from ViewerIndex with exact SSR parity.
 */
import type { FeaturedProof } from '@loop/contract/browse';
import { bytes, compact, dayMonth, escHtml, int, isPlaceholder, model, pct, tokens } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { iconSvg, renderJobsList, renderPeriodTabs } from './shared.ts';
import type { ScreenRenderContext, ScreenResult } from './types.ts';

function renderStationGlyph(idx: number): string {
  const cubes =
    idx === 2
      ? Array.from({ length: 9 }, (_, i) => {
          const x = 138 + ((i % 3) - Math.floor(i / 3)) * 19;
          const y = 39 + ((i % 3) + Math.floor(i / 3)) * 9.5;
          return `<path d="M${x} ${y}l16 8v16l-16 8-16-8V${y + 8}z" fill="#d7e7de" stroke="#096853" stroke-width="1" />
            <path d="M${x} ${y}l16 8-16 8-16-8z" fill="${i === 4 ? '#096853' : '#b7d4c6'}" stroke="#08765a" stroke-width="1" />
            <path d="M${x} ${y + 16}v16" stroke="#096853" stroke-width="1" />`;
        }).join('')
      : '';
  const body =
    idx === 0
      ? `<path d="M73 62v9l65 32 65-32v-9l-65 32z" fill="#c7dcd1" stroke="#096853" stroke-width="1.2" />
         <path d="M138 30l65 32-65 32-65-32z" fill="#ebf1e7" stroke="#096853" stroke-width="1.4" />
         <g stroke="#08765a" stroke-width="2.2" fill="none">
           <path d="m105 57 40 20m-14-27 19 10-16 8" />
           <ellipse cx="105" cy="57" rx="6" ry="3.3" fill="#fbfaf4" />
           <ellipse cx="131" cy="50" rx="6" ry="3.3" fill="#fbfaf4" />
           <ellipse cx="145" cy="77" rx="6" ry="3.3" fill="#fbfaf4" />
         </g>`
      : idx === 1
        ? `<path d="M73 73v9l65 32 65-32v-9l-65 32z" fill="#d5e4da" stroke="#53655f" stroke-width="1" />
           <path d="M138 41l65 32-65 32-65-32z" fill="#eaf0e6" stroke="#53655f" stroke-width="1" />
           <path d="M73 59v9l65 32 65-32v-9l-65 32z" fill="#c4dbd0" stroke="#096853" stroke-width="1.1" />
           <path d="M138 27l65 32-65 32-65-32z" fill="#eff5eb" stroke="#096853" stroke-width="1.1" />
           <path d="M73 45v9l65 32 65-32v-9l-65 32z" fill="#b4d3c5" stroke="#08765a" stroke-width="1.3" />
           <path d="M138 13l65 32-65 32-65-32z" fill="#fbfaf4" stroke="#08765a" stroke-width="1.4" />
           <path d="m106 46 30-15m-19 20 38-19m-27 25 38-19m-27 25 21-10" fill="none" stroke="#096853" stroke-width="2" />`
        : idx === 2
          ? `<path d="M73 73v9l65 32 65-32v-9l-65 32z" fill="#c7dcd1" stroke="#096853" stroke-width="1.1" />
             <path d="M138 41l65 32-65 32-65-32z" fill="#ebf1e7" stroke="#096853" stroke-width="1.2" />${cubes}`
          : `<path d="M73 71v9l65 32 65-32v-9l-65 32z" fill="#d0e2d8" stroke="#53655f" stroke-width="1" />
             <path d="M138 39l65 32-65 32-65-32z" fill="#ebf1e7" stroke="#53655f" stroke-width="1" />
             <path d="M73 53v9l65 32 65-32v-9l-65 32z" fill="#b4d3c5" stroke="#08765a" stroke-width="1.3" />
             <path d="M138 21l65 32-65 32-65-32z" fill="#fbfaf4" stroke="#08765a" stroke-width="1.4" />
             <ellipse cx="138" cy="53" rx="34" ry="17" fill="#096853" />
             <path d="m120 53 12 7 24-13" stroke="#fbfaf4" fill="none" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round" />`;
  return `<svg viewBox="0 0 276 126" class="glyph" aria-hidden="true">
    <path d="M${idx === 0 ? 36 : 0} 79H${idx === 3 ? 240 : 276}" stroke="#72a895" stroke-width="1.3" stroke-dasharray="4 4" />
    <circle cx="${idx === 0 ? 36 : 232}" cy="79" r="3.4" fill="#096853" />
    <path d="M138 55l65 32-65 32-65-32z" fill="#e0eae0" stroke="#9db6a8" stroke-width="1" />
    <g class="moving">${body}</g>
  </svg>`;
}

function renderFactoryStations(featured: FeaturedProof): string {
  const steps = featured.steps.length
    ? featured.steps
    : [
        { phase: 'Input', title: 'Pull request', detail: `${featured.name} ${featured.ref}`, body: 'The factory compares behaviour on the parent and changed revisions.' },
        { phase: 'Specify', title: 'Claim', detail: 'Caller contract', body: 'Agents state what the change must keep true for callers.' },
        { phase: 'Verify', title: 'Exploration', detail: `${featured.totalClaims} claims assessed`, body: 'The verifier checks bounded caller schedules and replays counterexamples on a real JVM.' },
        { phase: 'Evidence', title: 'Result', detail: `${featured.outcomes.established ?? 0} established`, body: 'Every verdict links back to its revision pair and evidence record.' },
      ];
  const proofHref = `/proofs/changes/${featured.changeKey}`;
  return `<section class="stations-wrap" aria-labelledby="h-walkthrough">
    <div class="stations-head">
      <div class="sh-left">
        <span class="kicker-accent sh-pr">${iconSvg('pr', 15)} Example assessment · ${escHtml(featured.name)} ${escHtml(featured.ref)}</span>
        <h2 id="h-walkthrough">${escHtml(featured.question)}</h2>
      </div>
      <a class="sh-link" href="${escHtml(proofHref)}">Read the proof ›</a>
    </div>
    <ol class="stations">${steps
      .slice(0, 4)
      .map(
        (s, idx) => `<li class="station">
          <a class="station-card" href="${escHtml(proofHref)}" data-explore-step="${idx}" data-explore-change="${escHtml(featured.changeKey)}">
            ${renderStationGlyph(idx)}
            <span class="label st-phase">${escHtml(s.phase)}</span>
            <h3>${escHtml(s.title)}</h3>
            <p class="st-detail">${escHtml(s.detail)}</p>
            <p class="st-body">${escHtml(s.body)}</p>
          </a>
        </li>`,
      )
      .join('')}</ol>
    <p class="stations-foot small">Walkthrough of one recorded assessment (${escHtml(featured.name)} ${escHtml(featured.ref)}), separate from live queue status. <a href="/live">See live activity ›</a></p>
  </section>`;
}

export function renderFactoryScreen(
  route: Extract<ViewerRoute, { kind: 'factory' }>,
  idx: ViewerIndex,
  ctx: ScreenRenderContext,
): ScreenResult {
  const { period } = route;
  const doc = idx.doc;
  const meta = doc.meta;
  const health = queueAvailability(meta);
  const usage = usageCoverage(meta);
  const until = health.current && health.until ? ` data-queue-until="${health.until}"` : '';
  const sum = doc.summaries[period];
  const proofsAll = doc.proofs.all;
  const trends = doc.trends;
  const queue = doc.queue;
  const recent = doc.recent;
  const t = idx.t;

  const maxIn = Math.max(1, ...sum.byModel.map((m) => m.tokensIn));
  const calls = usage.notice ? undefined : trends.series.find((s) => s.key === 'modelCalls');
  const families = (queue.active ? 1 : 0) + queue.waiting.length;
  const enc = encodeURIComponent;
  const rules = [
    ['Families', t('factory.rules.families')],
    ['Dispatcher', t('factory.rules.dispatcher')],
    ['Agents at once', t('factory.rules.agents')],
    ['Machine', t('factory.rules.machine')],
  ].filter(([, v]) => v);
  const sumHash = ctx.summaryHashes[period];
  const figureHref = sumHash ? `${ctx.dataBase}${meta.tenant.id}/docs/${sumHash}.json` : null;
  const prCount = proofsAll.pullRequests ?? proofsAll.mergedPrs;
  const intro = t('factory.intro');

  const html = `<div class="pg-factory">
    <span class="kicker-accent page-kicker">Inside the proof factory</span>
    <h1 class="title page-h">Inside the proof factory</h1>
    <p class="lead${isPlaceholder(intro) ? ' placeholder' : ''}">${escHtml(intro)}</p>
    ${doc.home.featured ? renderFactoryStations(doc.home.featured) : ''}
    <div class="period-wrap">${renderPeriodTabs('/factory', period, sum.window, meta.started)}</div>

    ${usage.notice ? `<p class="note">${escHtml(usage.notice)} · ${escHtml(meta.asOf)}</p>` : ''}
    <div class="tiles six">
      <div class="tile"><span class="k">Jobs</span><span class="v">${int(sum.jobs)}</span></div>
      <div class="tile"><span class="k">Model calls</span><span class="v">${usage.measured ? escHtml(compact(sum.modelCalls)) : '—'}</span></div>
      <div class="tile"><span class="k">Commits</span><span class="v">${int(sum.commits)}</span><span class="s">${int(sum.tracedCommits)} traced to a session</span></div>
      <div class="tile"><span class="k">Tokens in</span><span class="v">${usage.measured ? escHtml(compact(sum.tokensIn)) : '—'}</span>${usage.measured ? `<span class="s">${pct(sum.cacheHitRatio)} cache hits</span>` : ''}</div>
      <div class="tile"><span class="k">Tokens out</span><span class="v">${usage.measured ? escHtml(compact(sum.tokensOut)) : '—'}</span></div>
      <div class="tile"><span class="k">Trace log size</span><span class="v">${escHtml(bytes(sum.traceLogBytes))}</span><span class="s">zipped</span></div>
    </div>

    <div class="cols">
      <section class="sec" id="models" aria-labelledby="h-models">
        ${usage.measured ? `<div class="sec-h"><h2 id="h-models">Tokens by model</h2>${sum.byModel.length ? `<span class="small">${sum.byModel.length} models · in · out</span>` : ''}</div>
        ${sum.byModel.length ? `<table class="models">
          <caption class="sr-only">Tokens in and out by model</caption>
          <thead class="sr-only"><tr><th>Model</th><th>Share of tokens in</th><th>Tokens in</th><th>Tokens out</th></tr></thead>
          <tbody>${sum.byModel
            .map(
              (m) => `<tr data-row="${escHtml(m.model)}">
                <th scope="row" class="n">${escHtml(model(m.model))}</th>
                <td class="bar"><span class="meter"><span style="transform:scaleX(${(m.tokensIn / maxIn).toFixed(3)})"></span></span></td>
                <td class="num">${escHtml(compact(m.tokensIn))}</td>
                <td class="num muted">${escHtml(tokens(m.tokensOut))}</td>
              </tr>`,
            )
            .join('')}</tbody>
        </table>` : noModelCalls(period, sum.window)}
        ${sum.apportionedTokensIn > 0 && sum.tokensIn > 0 ? `<p class="small muted est">Estimated in part: a session that ran more than one model reports one total, so ${pct(sum.apportionedTokensIn / sum.tokensIn)} of tokens in are split between models by their share of model calls.</p>` : ''}` : `<div class="sec-h"><h2 id="h-models">Tokens by model</h2></div><p class="note">${NO_USAGE}.</p>`}
      </section>

      <section class="sec" aria-labelledby="h-around">
        <div class="sec-h"><h2 id="h-around">Around the factory</h2></div>
        <ul>
          <li><a class="link-row" href="/live"><span><b>Live activity</b> <span class="muted"${until}>${escHtml(health.notice || (queue.active ? (queue.active.title ?? queue.active.id).replace(/^\d+\s·\s/, '') : 'View live status'))}</span></span><span class="ar">›</span></a></li>
          <li><a class="link-row" href="/throughput"><span><b>Throughput</b> <span class="muted">Brief completions, timing and cost</span></span><span class="ar">›</span></a></li>
          <li><a class="link-row" href="/queue"><span><b>Queue</b> <span class="muted"${until}>${health.notice || `${int(queue.startable)} briefs queued · ${families} families`}</span></span><span class="ar">›</span></a></li>
          ${calls ? `<li><a class="link-row" href="/trends#modelCalls"><span><b>Trends</b> <span class="muted">Peak ${int(calls.peak.value)} model calls on ${escHtml(dayMonth(calls.peak.day))}</span></span><span class="ar">›</span></a></li>` : ''}
          <li><a class="link-row" href="/proofs?source=pull-requests"><span><b>Proofs</b> <span class="muted">${int(prCount)} pull requests checked</span></span><span class="ar">›</span></a></li>
        </ul>
        <h3 class="small jobs-h" id="jobs">Recent jobs</h3>
        <live-fragment section="jobs" hash="">${renderJobsList(recent.jobs.slice(0, 5), { source: 'snapshot', asOf: meta.asOf })}</live-fragment>
      </section>
    </div>

    <section class="sec" aria-labelledby="h-analyze">
      <div class="sec-h"><h2 id="h-analyze">Analyze with your agent</h2><span class="label">${doc.prompts.length} prompts</span></div>
      <p class="note analyze">${escHtml(t('factory.analyze'))}</p>
      <copy-button>
        <ul class="prompts" aria-label="Prompts">${doc.prompts
          .map(
            (p, i) => `<li class="prompt">
              <b>${escHtml(p.title)}</b>
              <p id="prompt-${i}">${escHtml(p.text)}</p>
              <div class="p-actions">
                <button type="button" class="btn" data-copy-from="prompt-${i}"><span data-label>Copy prompt</span></button>
                <span class="small">Open in <a href="https://claude.ai/new?q=${enc(p.text)}" rel="noopener">Claude</a> · <a href="https://chatgpt.com/?q=${enc(p.text)}" rel="noopener">ChatGPT</a> · <a href="https://gemini.google.com/app?q=${enc(p.text)}" rel="noopener">Gemini</a></span>
              </div>
            </li>`,
          )
          .join('')}</ul>
      </copy-button>
    </section>

    <div class="cols">
      <section class="sec" aria-labelledby="h-data">
        <div class="sec-h"><h2 id="h-data">Data and logs</h2></div>
        <ul>
          <li><a class="link-row" href="${escHtml(meta.tenant.links.traces)}"><span><b>Trace logs</b> <span class="muted">redacted archive · ${escHtml(bytes(sum.traceLogBytes))} zipped · on GitHub</span></span><span class="ar">GitHub ›</span></a></li>
          ${figureHref ? `<li><a class="link-row" href="${escHtml(figureHref)}"><span><b>Factory figures</b> <span class="muted">the summary and trend documents this page reads</span></span><span class="ar">JSON ›</span></a></li>` : ''}
        </ul>
      </section>
      <section class="sec" aria-labelledby="h-runs">
        <div class="sec-h"><h2 id="h-runs">How it runs</h2></div>
        <dl class="facts">${rules.map(([k, v]) => `<div><dt>${escHtml(k)}</dt><dd class="rule-v">${escHtml(v)}</dd></div>`).join('')}</dl>
        <a class="small settings" href="/live?tab=settings">Each case’s own settings are on Live ›</a>
      </section>
    </div>
  </div>`;

  return {
    html,
    section: 'factory',
    title: 'Factory',
    fullTitle: `Factory · ${meta.tenant.name}`,
    description: t('factory.analyze'),
    canonical: route.canonical,
    ogKey: 'factory',
  };
}
