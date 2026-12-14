/**
 * Standalone Proof Story (/proofs/changes/<key>) and Issue Detail (/issues/<id>) screens
 * rendered synchronously from ViewerIndex with exact SSR parity.
 */
import { outcomeFilterToKey, totalClaims, type OutcomeKey } from '@loop/contract/browse';
import { href } from '@loop/contract/canonical';
import { dayMonthYear, escHtml, hhmm, inline, int, splitValue } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { iconSvg, renderProofSchematicSvg } from './shared.ts';
import type { ScreenResult } from './types.ts';

const shortRev = (rev: string | null) => (rev ? rev.slice(0, 7) : '—');

export function renderChangeStoryScreen(route: Extract<ViewerRoute, { kind: 'change' }>, idx: ViewerIndex): ScreenResult | null {
  const change = idx.byKey.get(route.key);
  if (!change) return null;
  const meta = idx.doc.meta;
  const t = idx.t;
  const isFeatured = idx.doc.home.featured?.changeKey === change.key;
  const featured = isFeatured ? idx.doc.home.featured : null;

  const activeOutcome = outcomeFilterToKey(route.outcome);
  const claimTotal = totalClaims(change.outcomes);
  const visibleClaims = activeOutcome ? change.claims.filter((cl) => cl.outcome === activeOutcome) : change.claims;
  const hasFallbackTitles = visibleClaims.some((cl) => cl.fromTitle);

  const outcomeMeta: Record<OutcomeKey, { label: string; filter: string; color: string; desc: string }> = {
    established: { label: 'Established', filter: 'formal', color: 'var(--est)', desc: t('verdicts.established', 'The claim holds for every input within its stated bounds.') },
    observed: { label: 'Observed', filter: 'observed', color: 'var(--obs)', desc: t('verdicts.observed', 'What the original JVM did on recorded inputs.') },
    refuted: { label: 'Refuted', filter: 'refuted', color: 'var(--ref)', desc: t('verdicts.refuted', 'A concrete input contradicted the claim.') },
    open: { label: 'Left open', filter: 'open', color: 'var(--open)', desc: t('verdicts.open', 'The checker could not decide the claim; never counts as a pass.') },
  };

  const headline = featured ? featured.headline : change.title;
  const headlineHtml = headline.split('\n').map(escHtml).join('<br />');
  const pageTitle = featured
    ? `${change.name} ${change.ref} · ${featured.headline.replace(/\n/g, ' ')}`
    : `${change.name} ${change.ref} · Proof record`;
  const pageDesc = featured ? featured.summary : change.title;
  const sha = meta.source.sha;
  const commitUrl = sha ? `${meta.tenant.repository.replace(/\/$/, '')}/commit/${sha}` : null;
  const changeUrl = `/proofs/changes/${change.key}`;

  const html = `<article class="pg-story story-page">
    <div class="editorial-bar">
      <div class="crumb-row">
        <a class="crumb-link" href="/proofs">‹ All proofs</a>
        <span class="sep" aria-hidden="true">/</span>
        <a class="crumb-link" href="${escHtml(href('/proofs', {}, { project: change.project }))}">${escHtml(change.name)}</a>
      </div>
      <span class="label">${escHtml(change.date ? dayMonthYear(change.date) : `Snapshot ${dayMonthYear(meta.asOf)}`)}</span>
    </div>

    <section class="story-hero${featured?.diagramKind === 'two-releases' ? ' with-diagram' : ''}">
      <div class="story-lead">
        <div class="story-kicker">
          ${iconSvg(change.isPr ? 'pr' : 'check', 15)}
          <span>${change.owner ? `${escHtml(change.owner)} / ` : ''}${escHtml(change.name)} ${escHtml(change.ref)}</span>
          ${change.src === 'syn' ? '<span class="syn-pill">Synthetic</span>' : ''}
        </div>
        <h1 class="story-h1${featured ? ' editorial' : ''}">${headlineHtml}</h1>
        ${
          featured
            ? `<p class="story-question">${escHtml(featured.question)}</p><p class="story-copy">${escHtml(featured.summary)}</p>`
            : change.summary
              ? `<div class="story-copy">${change.summary.split(/\n{2,}/).map((p) => `<p>${inline(p)}</p>`).join('')}</div>`
              : ''
        }
        <div class="story-actions">
          <a class="btn solid" href="${escHtml(change.href)}" target="_blank" rel="noopener">View evidence on GitHub</a>
          <a class="btn" href="${escHtml(href('/proofs', {}, { project: change.project }))}">All ${escHtml(change.name)} changes</a>
          ${change.issues > 0 ? `<a class="link-inline" href="${escHtml(href('/issues', {}, { project: change.project }))}">${int(change.issues)} confirmed ${change.issues === 1 ? 'finding' : 'findings'} ›</a>` : ''}
        </div>
      </div>
      ${featured?.diagramKind === 'two-releases' ? `<div class="story-diagram">${renderProofSchematicSvg(featured.diagramCaption)}</div>` : ''}
    </section>

    ${featured ? `<div class="scope-box" role="note"><b>${escHtml(featured.scopeTitle)}</b><p>${escHtml(featured.scopeBody)}</p></div>` : ''}

    <section class="sec" aria-labelledby="h-outcomes">
      <div class="sec-h">
        <h2 id="h-outcomes">${int(claimTotal)} ${claimTotal === 1 ? 'claim' : 'claims'} across this change</h2>
        ${activeOutcome ? `<a href="${escHtml(changeUrl)}">Show all ${int(claimTotal)} claims</a>` : ''}
      </div>
      <div class="outcome-strip">${(['established', 'observed', 'refuted', 'open'] as const)
        .map((k) => {
          const m = outcomeMeta[k];
          const count = change.outcomes[k] ?? 0;
          const isActive = activeOutcome === k;
          const target = isActive ? changeUrl : `${changeUrl}?outcome=${m.filter}`;
          return count > 0
            ? `<a class="oc-tile${isActive ? ' active' : ''}" href="${escHtml(target)}" style="--key:${m.color}"${isActive ? ' aria-current="true"' : ''}>
                <span class="oc-name"><span class="swatch" aria-hidden="true"></span>${m.label}</span>
                <b class="oc-num">${int(count)}</b>
                <small>${isActive ? 'Showing below · clear' : 'Filter claims'}</small>
              </a>`
            : `<div class="oc-tile zero" style="--key:${m.color}">
                <span class="oc-name"><span class="swatch" aria-hidden="true"></span>${m.label}</span>
                <b class="oc-num">0</b>
                <small>None on this change</small>
              </div>`;
        })
        .join('')}</div>
    </section>

    ${
      change.assessments.length > 0
        ? `<section class="sec" aria-labelledby="h-assessments">
            <div class="sec-h"><h2 id="h-assessments">Assessments included</h2><span class="label">${int(change.assessments.length)} ${change.assessments.length === 1 ? 'assessment' : 'assessments'}</span></div>
            <ul class="assess-list">${change.assessments.map((a) => `<li>${inline(a)}</li>`).join('')}</ul>
          </section>`
        : ''
    }

    ${
      featured && featured.steps.length > 0
        ? `<section class="sec" aria-labelledby="h-steps">
            <div class="sec-h"><h2 id="h-steps">How this assessment ran</h2><a href="/factory">Inside the factory ›</a></div>
            <ol class="walk-steps">${featured.steps
              .map(
                (s) =>
                  `<li><span class="label walk-phase">${escHtml(s.phase)}</span><h3>${escHtml(s.title)}</h3><span class="mono walk-detail">${escHtml(s.detail)}</span><p class="note">${escHtml(s.body)}</p></li>`,
              )
              .join('')}</ol>
          </section>`
        : ''
    }

    <section class="sec" aria-labelledby="h-claims">
      <div class="sec-h">
        <h2 id="h-claims">${
          activeOutcome
            ? `${int(visibleClaims.length)} ${activeOutcome === 'open' ? (visibleClaims.length === 1 ? 'claim left open' : 'claims left open') : `${outcomeMeta[activeOutcome].label.toLowerCase()} ${visibleClaims.length === 1 ? 'claim' : 'claims'}`}`
            : 'Claim statements'
        }</h2>
        ${activeOutcome ? `<a href="${escHtml(href('/proofs', {}, { outcome: outcomeMeta[activeOutcome].filter }))}">All ${outcomeMeta[activeOutcome].label.toLowerCase()} across board ›</a>` : ''}
      </div>
      ${activeOutcome ? `<p class="note">${escHtml(outcomeMeta[activeOutcome].desc)}</p>` : ''}
      ${hasFallbackTitles ? '<p class="note fallback-note">Note: for historical example records without separate per-claim prose, the example title stands in for each recorded verdict below.</p>' : ''}
      ${
        visibleClaims.length === 0
          ? '<p class="note">There are no matching claims for this change in the current snapshot.</p>'
          : `<ol class="claim-list">${visibleClaims
              .map((cl) => {
                const m = outcomeMeta[cl.outcome];
                return `<li class="claim-item">
                  <div class="ci-head">
                    <span class="ci-outcome" style="--key:${m.color}"><span class="swatch" aria-hidden="true"></span><strong>${m.label}</strong></span>
                    <span class="ci-id mono">${escHtml(cl.id)}</span>
                    ${cl.role ? `<span class="ci-pill">${escHtml(cl.role)}</span>` : ''}
                    ${cl.revisions && (cl.revisions.parent || cl.revisions.fix) ? `<span class="ci-rev mono">rev ${shortRev(cl.revisions.parent)}..${shortRev(cl.revisions.fix)}</span>` : ''}
                    ${cl.fromTitle ? '<span class="ci-pill muted-pill">Example title</span>' : ''}
                  </div>
                  <p class="ci-stmt">${escHtml(cl.statement)}</p>
                </li>`;
              })
              .join('')}</ol>`
      }
    </section>

    <aside class="provenance" aria-label="Snapshot provenance and navigation">
      <div class="prov-meta">
        <span class="label">Record provenance</span>
        <p class="note">Snapshot from ${escHtml(dayMonthYear(meta.asOf))} at ${hhmm(meta.asOf)} UTC${commitUrl ? ` · commit <a href="${escHtml(commitUrl)}"><code>${escHtml(sha!.slice(0, 7))}</code></a>` : ''}${change.path ? ` · path <code>${escHtml(change.path)}</code>` : ''}.</p>
      </div>
      <div class="prov-links">
        <a href="${escHtml(change.href)}" target="_blank" rel="noopener">View evidence on GitHub ›</a>
        <a href="${escHtml(href('/proofs', {}, { project: change.project }))}">More from ${escHtml(change.name)} ›</a>
        <a href="/proofs">Full proof board ›</a>
      </div>
    </aside>
  </article>`;

  return {
    html,
    section: 'proofs',
    title: pageTitle,
    fullTitle: `${pageTitle} · ${meta.tenant.name}`,
    description: pageDesc,
    canonical: route.canonical,
    ogKey: `changes/${change.key}`,
  };
}

export function renderIssueDetailScreen(route: Extract<ViewerRoute, { kind: 'issue' }>, idx: ViewerIndex): ScreenResult | null {
  const d = idx.regressionsById.get(route.id);
  if (!d) return null;
  const r = d.issue;
  const pre = r.kind === 'pre-existing';
  const b = splitValue(r.before);
  const a = splitValue(r.after);
  const lib = `${r.owner ? `${r.owner}/` : ''}${r.name}`;
  const sessionHref = r.links.session
    ? /^https?:\/\//.test(r.links.session)
      ? r.links.session
      : `/live?agent=${encodeURIComponent(r.links.session.slice(0, 8))}`
    : null;
  const evidence = [
    { label: 'Pull request on GitHub', href: r.links.pr ?? r.prUrl },
    { label: 'Review and claims', href: r.links.review },
    { label: 'Observations, SHA-256', href: r.links.evidence },
    { label: 'Session that found it', href: sessionHref },
  ].filter((x): x is { label: string; href: string } => Boolean(x.href));

  const html = `<article class="pg-issue issue">
    <a class="back" href="/issues">‹ All issues</a>
    <span class="label kicker">${pre ? 'ISSUE' : 'REGRESSION'} · ${escHtml(r.id.toUpperCase())}${pre ? '<span class="pre">PRE-EXISTING</span>' : ''}</span>
    <h1 class="title big">${escHtml(r.title)}</h1>
    <p class="by"><span class="mono">${escHtml(lib)} #${r.pr ?? ''}</span> · ${pre ? 'present before and after this merged pull request' : 'merged pull request'} · confirmed ${escHtml(dayMonthYear(r.confirmedAt))}</p>

    <div class="grid">
      <div class="main">
        ${r.note ? `<section><h2>${pre ? 'What’s wrong' : 'What changed'}</h2><p class="body">${escHtml(r.note)}</p></section>` : ''}
        <div class="ba-pair">
          ${
            pre
              ? `<div class="ba"><span class="label">Before and after the PR</span><b>${escHtml(b.short)}</b><span class="mono v">${escHtml(b.detail || r.before || '')}</span></div>`
              : `<div class="ba"><span class="label">Before the PR</span><b>${escHtml(b.short)}</b><span class="mono v">${escHtml(b.detail)}</span></div>
                 <div class="ba after"><span class="label">After the merge</span><b>${escHtml(a.short)}</b><span class="mono v">${escHtml(a.detail)}</span></div>`
          }
        </div>
        ${
          r.change
            ? `<section>
                <h2>The pull request</h2>
                <p class="body"><b>${escHtml(r.change.title)}</b></p>
                ${(r.change.summary?.split(/\n{2,}/) ?? []).map((p) => `<p class="body">${inline(p)}</p>`).join('')}
                ${r.change.assessments.length > 0 ? `<p class="body muted">Assessed separately:</p><ul class="assess">${r.change.assessments.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>` : ''}
              </section>`
            : ''
        }
        <section>
          <h2>How it was found</h2>
          <p class="body">The same caller ran on both pinned revisions, <code>${shortRev(r.beforeRev)}</code> and <code>${shortRev(r.afterRev)}</code>, on a real JVM.</p>
          <p class="body">${escHtml(r.statement)}</p>
          ${r.why ? `<p class="body muted">From the review: ${escHtml(r.why)}</p>` : ''}
        </section>
      </div>
      <aside class="side">
        <dl class="facts">
          <div><dt>Library</dt><dd>${escHtml(lib)}</dd></div>
          ${r.section ? `<div><dt>Filed under</dt><dd>${escHtml(r.section)}</dd></div>` : ''}
          <div><dt>Pull request</dt><dd>${r.prUrl ? `<a href="${escHtml(r.prUrl)}">#${r.pr ?? ''}, merged</a>` : `#${r.pr ?? ''}`}</dd></div>
          <div><dt>Revisions compared</dt><dd class="mono">${shortRev(r.beforeRev)} → ${shortRev(r.afterRev)}</dd></div>
          <div><dt>Confirmed</dt><dd>${escHtml(dayMonthYear(r.confirmedAt))}, ${pre ? 'as present before the change' : 'as a regression introduced by the change'}</dd></div>
        </dl>
        <h2 class="side-h">Evidence</h2>
        <ul class="links">${evidence.map((e) => `<li><a class="link-row" href="${escHtml(e.href)}"><span>${escHtml(e.label)}</span><span class="ar" aria-hidden="true">›</span></a></li>`).join('')}</ul>
      </aside>
    </div>

    ${
      d.related.length > 0
        ? `<section class="related"><h2>Also found in this pull request</h2><ul>${d.related
            .map(
              (x) =>
                `<li><a class="link-row" href="/issues/${escHtml(x.id)}"><span>${x.kind === 'pre-existing' ? '<span class="pre">PRE-EXISTING</span> ' : ''}${escHtml(x.title)}</span><span class="ar" aria-hidden="true">›</span></a></li>`,
            )
            .join('')}</ul></section>`
        : ''
    }
    <a class="live-link" href="/live">Found by the ${escHtml(idx.doc.meta.tenant.name)} factory · <span>see it live</span></a>
  </article>`;

  return {
    html,
    section: 'issues',
    title: r.title,
    fullTitle: `${r.title} · ${idx.doc.meta.tenant.name}`,
    description: `${lib} #${r.pr ?? ''}: ${r.title}`,
    canonical: route.canonical,
    ogKey: `issues/${r.id}`,
  };
}
