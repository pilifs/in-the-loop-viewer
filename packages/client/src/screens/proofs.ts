/**
 * Proofs All (/proofs), Proofs Projects (/proofs/projects), and Confirmed Findings (/issues)
 * SPA screens rendered synchronously from ViewerIndex with exact SSR parity.
 */
import { matchedClaimsCount, outcomeFilterToKey, totalClaims } from '@loop/contract/browse';
import { href } from '@loop/contract/canonical';
import { capital, dayMonth, dayMonthYear, escHtml, int, splitValue } from '@loop/contract/format';
import {
  chips,
  current,
  filterIssues,
  filterProjects,
  filterReviews,
  viewCounts,
  type ViewerIndex,
  type ViewerRoute,
} from '@loop/contract/viewer';
import { renderChangeSummary, renderEmpty, renderLegend, renderMixBar, renderProofsHeader } from './shared.ts';
import type { ScreenResult } from './types.ts';

function mixText(o: Record<string, number>, missed: boolean): string {
  const parts: string[] = [];
  if (o.established) parts.push(`${o.established} established`);
  if (o.observed) parts.push(`${o.observed} observed`);
  if (o.refuted) parts.push(`${o.refuted} refuted`);
  if (o.open) parts.push(`${o.open} left open`);
  return (parts.join(' · ') || 'No claims yet') + (missed ? ' · existing tests missed it' : '');
}

export function renderProofsAllScreen(route: Extract<ViewerRoute, { kind: 'proofs' }>, idx: ViewerIndex): ScreenResult {
  const doc = idx.doc;
  const f = route.filters;
  const list = filterReviews(doc.changes, f, doc.meta);
  const rows = list.slice(0, route.limit);
  const counts = viewCounts(f, doc.meta, doc.changes, doc.projects, doc.regressions.rows);
  const projectName = (k: string) => idx.projectNames.get(k) ?? k;
  const chipList = chips('proofs', route.url, f, projectName);

  const totals: Record<string, number> = { established: 0, observed: 0, refuted: 0, open: 0 };
  for (const r of list) for (const k of Object.keys(totals)) totals[k]! += r.outcomes[k] ?? 0;

  const activeOutcomeKey = outcomeFilterToKey(f.outcome);
  const activeOutcomeName =
    activeOutcomeKey === 'established'
      ? 'established'
      : activeOutcomeKey === 'observed'
        ? 'observed'
        : activeOutcomeKey === 'refuted'
          ? 'refuted'
          : activeOutcomeKey === 'open'
            ? 'left open'
            : null;
  const matchedTotal = matchedClaimsCount(list, f.outcome);
  const totalAllClaims = (totals.established ?? 0) + (totals.observed ?? 0) + (totals.refuted ?? 0) + (totals.open ?? 0);
  const zeroClaimRecords = doc.proofs.all.withoutClaims;

  const left = list.length - rows.length;
  const more = left > 0 ? href('/proofs', current(route.url), { show: String(rows.length + 20) }) + `#r${rows.length + 1}` : null;

  const matchBar = list.length
    ? `<div class="match-bar" role="status">${
        activeOutcomeKey
          ? `<p><strong>${int(matchedTotal)} ${activeOutcomeName === 'left open' ? (matchedTotal === 1 ? 'claim left open' : 'claims left open') : `${activeOutcomeName} ${matchedTotal === 1 ? 'claim' : 'claims'}`}</strong> across <strong>${int(list.length)} ${list.length === 1 ? 'change' : 'changes'}</strong> <span class="muted">(${int(totalAllClaims)} total claims across those ${list.length === 1 ? 'change' : 'changes'})</span></p>`
          : f.claims === 'any'
            ? `<p><strong>${int(totalAllClaims)} claims</strong> across <strong>${int(list.length)} changes</strong>${zeroClaimRecords > 0 ? ` <span class="muted">· ${int(zeroClaimRecords)} further records have no claims yet (<a href="/proofs">show all ${int(doc.proofs.all.changes)}</a>)</span>` : ''}</p>`
            : `<p><strong>${int(list.length)} ${list.length === 1 ? 'change' : 'changes'}</strong> · <strong>${int(totalAllClaims)} claims</strong></p>`
      }</div>`
    : '';

  const listHtml =
    list.length === 0
      ? renderEmpty('changes', '/proofs')
      : `<div class="proof-table" role="region" aria-label="Verified changes, newest first">
          <div class="pr-head desk-only" aria-hidden="true">
            <span>Project and change</span><span>What was checked</span><span>Claims</span>
            <span class="num">${activeOutcomeKey ? 'Matched' : 'Total'}</span><span class="num">Refuted</span><span class="num">Checked</span><span class="num">Evidence</span>
          </div>
          <ol class="proof-rows long-list">${rows
            .map((r, i) => {
              const allN = totalClaims(r.outcomes);
              const matchN = activeOutcomeKey ? (r.outcomes[activeOutcomeKey] ?? 0) : allN;
              const chHref = `/proofs/changes/${r.key}`;
              return `<li id="r${i + 1}" class="pr-row">
                <div class="pr-proj">
                  <a class="pr-title-link" href="${escHtml(chHref)}" data-explore-change="${escHtml(r.key)}"><b>${escHtml(r.name)} <span class="accent">${escHtml(r.ref)}</span></b></a>
                  <span class="sub">${escHtml(r.src === 'syn' ? 'synthetic' : (r.owner ?? ''))}${r.issues > 0 ? `<span class="iss-dot"> · ${r.issues} ${r.issues === 1 ? 'finding' : 'findings'}</span>` : ''}</span>
                </div>
                <div class="pr-what">
                  <a class="pr-what-link" href="${escHtml(chHref)}" data-explore-change="${escHtml(r.key)}"><span class="clamp">${escHtml(r.title)}</span></a>
                  ${renderChangeSummary(r)}
                </div>
                <div class="pr-mix">
                  ${renderMixBar(r.outcomes)}
                  <span class="small pr-mix-text">${activeOutcomeKey ? `${int(matchN)} matched · ` : ''}${escHtml(mixText(r.outcomes, r.missed))}</span>
                </div>
                <div class="num pr-stat desk-only"><strong${activeOutcomeKey ? ' class="matched"' : ''}>${int(matchN)}</strong>${activeOutcomeKey ? `<span class="sub-inline">/${int(allN)}</span>` : ''}</div>
                <div class="num pr-stat desk-only${(r.outcomes.refuted ?? 0) > 0 ? ' ref' : ''}">${r.outcomes.refuted ?? 0}</div>
                <div class="num pr-date muted">${r.date ? escHtml(dayMonth(r.date)) : '—'}</div>
                <div class="num pr-ev"><a class="ev-link" href="${escHtml(r.href)}" target="_blank" rel="noopener">GitHub</a></div>
              </li>`;
            })
            .join('')}</ol>
        </div>`;

  const html = `<div class="pg-proofs">
    ${renderProofsHeader({ idx, view: 'proofs', url: route.url, f, counts, chipList, shown: list.length, label: 'PROOFS', title: 'Proofs', intro: idx.t('proofs.intro') })}
    ${matchBar}
    ${renderLegend(totals, idx.t, activeOutcomeKey)}
    ${listHtml}
    ${more ? `<a class="btn more" href="${escHtml(more)}">Show ${Math.min(20, left)} more of ${int(left)}</a>` : ''}
    <p class="note foot-note">${escHtml(idx.t('proofs.footnote'))} <a href="/issues">See ${int(doc.proofs.all.issues.all)} confirmed findings ›</a></p>
  </div>`;

  return {
    html,
    section: 'proofs',
    title: 'Proofs',
    fullTitle: `Proofs · ${doc.meta.tenant.name}`,
    description: idx.t('proofs.intro'),
    canonical: route.canonical,
    ogKey: 'proofs',
  };
}

export function renderProofsProjectsScreen(route: Extract<ViewerRoute, { kind: 'projects' }>, idx: ViewerIndex): ScreenResult {
  const doc = idx.doc;
  const f = route.filters;
  const sort = route.sort;
  const rawList = filterProjects(doc.projects, f, doc.changes, doc.meta);
  const list = [...rawList].sort((a, b) =>
    sort === 'az'
      ? a.name.localeCompare(b.name)
      : sort === 'issues'
        ? b.issues - a.issues || b.changes - a.changes
        : b.changes - a.changes || a.name.localeCompare(b.name),
  );
  const pin = f.project ? list.findIndex((r) => r.key === f.project) : -1;
  if (pin > 0) list.unshift(...list.splice(pin, 1));
  const rows = list.slice(0, route.limit);

  const counts = viewCounts(f, doc.meta, doc.changes, doc.projects, doc.regressions.rows);
  const projectName = (k: string) => idx.projectNames.get(k) ?? k;
  const chipList = chips('projects', route.url, f, projectName);

  const totals: Record<string, number> = { established: 0, observed: 0, refuted: 0, open: 0 };
  for (const r of list) for (const k of Object.keys(totals)) totals[k]! += r.outcomes[k] ?? 0;

  const cur = current(route.url);
  const more = list.length > rows.length ? href('/proofs/projects', cur, { show: 'all' }) : null;
  const drillQuery: Record<string, string> = {};
  if (f.source) drillQuery.source = f.source;
  if (f.verified) drillQuery.verified = f.verified;
  if (f.claims) drillQuery.claims = f.claims;

  const tableHtml =
    list.length === 0
      ? renderEmpty('projects', '/proofs/projects')
      : `<div class="table-scroll">
          <table class="data projects">
            <caption class="sr-only">Projects with verified changes</caption>
            <thead><tr>
              <th scope="col">Project</th>
              <th scope="col" class="num">${f.source === 'pull-requests' ? 'Pull requests' : 'Changes'}</th>
              <th scope="col" class="num">Claims</th>
              <th scope="col">Mix</th>
              <th scope="col" class="num">Established</th>
              <th scope="col" class="num">Observed</th>
              <th scope="col" class="num">Refuted</th>
              <th scope="col" class="num">Left open</th>
              <th scope="col" class="num">Findings</th>
            </tr></thead>
            <tbody>${rows
              .map(
                (r) => `<tr${r.key === f.project ? ' class="hl"' : ''}>
                  <td><a class="pj" href="${escHtml(href('/proofs', drillQuery, { project: r.key }))}"><b>${escHtml(r.name)}</b><span class="sub">${escHtml(r.src === 'syn' ? 'synthetic' : (r.owner ?? ''))}</span><span class="sr-only">: see its changes in All</span></a></td>
                  <td class="num">${int(r.changes)}</td>
                  <td class="num">${int(r.claims)}</td>
                  <td>${renderMixBar(r.outcomes)}</td>
                  <td class="num est">${int(r.outcomes.established ?? 0)}</td>
                  <td class="num">${int(r.outcomes.observed ?? 0)}</td>
                  <td class="num${(r.outcomes.refuted ?? 0) > 0 ? ' ref' : ''}">${int(r.outcomes.refuted ?? 0)}</td>
                  <td class="num">${int(r.outcomes.open ?? 0)}</td>
                  <td class="num">${r.issues > 0 ? `<a class="iss" href="${escHtml(href('/issues', {}, { project: r.key }))}">${r.issues} ›</a>` : '<span class="none">—</span>'}</td>
                </tr>`,
              )
              .join('')}</tbody>
          </table>
        </div>`;

  const html = `<div class="pg-projects">
    ${renderProofsHeader({
      idx,
      view: 'projects',
      url: route.url,
      f,
      counts,
      chipList,
      shown: list.length,
      label: 'PROOFS',
      title: 'By project',
      intro: idx.t('projects.intro'),
      sorts: [
        { key: 'reviewed', label: 'Most changes' },
        { key: 'issues', label: 'Most findings' },
        { key: 'az', label: 'A–Z' },
      ],
    })}
    ${renderLegend(totals, idx.t)}
    ${tableHtml}
    ${more ? `<a class="btn more" href="${escHtml(more)}">Show all ${int(list.length)} projects</a>` : ''}
    <p class="note foot-note">${escHtml(idx.t('projects.footnote'))}</p>
  </div>`;

  return {
    html,
    section: 'proofs',
    title: 'Proofs by project',
    fullTitle: `Proofs by project · ${doc.meta.tenant.name}`,
    description: idx.t('projects.intro'),
    canonical: route.canonical,
    ogKey: 'proofs',
  };
}

export function renderIssuesScreen(route: Extract<ViewerRoute, { kind: 'issues' }>, idx: ViewerIndex): ScreenResult {
  const doc = idx.doc;
  const f = route.filters;
  const list = filterIssues(doc.regressions.rows, f, doc.meta);
  const counts = viewCounts(f, doc.meta, doc.changes, doc.projects, doc.regressions.rows);
  const projectName = (k: string) => idx.projectNames.get(k) ?? k;
  const chipList = chips('issues', route.url, f, projectName);

  const listHtml =
    list.length === 0
      ? renderEmpty('issues', '/issues')
      : `<ul class="issues">
          <li class="head desk-only" aria-hidden="true"><span>Project and PR</span><span>What changed</span><span>Before the PR</span><span>After the merge</span><span>Confirmed</span></li>
          ${list
            .map((r) => {
              const b = splitValue(r.before);
              const a = splitValue(r.after);
              const same = r.kind === 'pre-existing' || (r.before && r.before === r.after);
              return `<li><a href="/issues/${escHtml(r.id)}" class="row">
                <span class="pr">${escHtml(r.name)} #${r.pr ?? ''}</span>
                <span class="what"><span class="t">${escHtml(r.title)}</span>${r.kind === 'pre-existing' ? '<span class="pre">PRE-EXISTING</span>' : ''}${r.section ? `<span class="sec">${escHtml(r.section)}</span>` : ''}</span>
                ${
                  same
                    ? `<span class="ba both"><span class="s">Same before and after: ${escHtml(b.short)}</span><span class="v">${escHtml(b.detail || r.before || '')}</span></span>`
                    : `<span class="ba"><span class="k phone-only label">Before the PR</span><span class="s">${escHtml(capital(b.short))}</span><span class="v">${escHtml(b.detail)}</span></span>
                       <span class="ba after"><span class="k phone-only label">After the merge</span><span class="s">${escHtml(capital(a.short))}</span><span class="v">${escHtml(a.detail)}</span></span>`
                }
                <span class="when">${escHtml(dayMonthYear(r.confirmedAt))}</span>
              </a></li>`;
            })
            .join('')}
        </ul>`;

  const html = `<div class="pg-issues">
    ${renderProofsHeader({
      idx,
      view: 'issues',
      url: route.url,
      f,
      counts,
      chipList,
      shown: list.length,
      label: `CONFIRMED FINDINGS · ${doc.meta.tenant.name.toUpperCase()}`,
      title: 'Confirmed findings',
      intro: idx.t('issues.intro'),
    })}
    ${listHtml}
    <a class="live-link" href="/live">Found by the ${escHtml(doc.meta.tenant.name)} factory · <span>see it live</span></a>
  </div>`;

  return {
    html,
    section: 'issues',
    title: 'Open-source issues found',
    fullTitle: `Open-source issues found · ${doc.meta.tenant.name}`,
    description: idx.t('issues.intro'),
    canonical: route.canonical,
    ogKey: 'issues',
  };
}
