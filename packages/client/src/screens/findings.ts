/** HTML shared by the server route and in-app navigation. Input is plain text,
 * including the assessment rationale. No draft Markdown is accepted. */
import { publicationHistory } from './publication.ts';
import type { FindingKind, FindingSection, IssueRow, MetaDoc, RegressionDoc, RegressionsDoc } from '@loop/contract';
import { dayMonthYear, escHtml as esc, inline, int } from '@loop/contract/format';
import { filterIssues, type Filters } from '@loop/contract/viewer';

const headings: Record<FindingSection, string> = {
  confirmed: 'Confirmed external defects',
  internal: 'Internal contract mismatches',
  question: 'Questions for maintainers',
  legacy: 'Legacy classifications awaiting review',
  history: 'Earlier findings and corrections',
};

const origins: Record<FindingKind, string> = {
  'new': 'Introduced by the change', 'pre-existing': 'Pre-existing',
  'proposal-only': 'Proposal only', unknown: 'Origin unknown', mixed: 'Mixed origin',
};

function result(label: string, value: string | null) {
  return `<span class="ba"><span class="k phone-only label">${label}</span><span class="v">${esc(value ?? '—')}</span></span>`;
}

function findingRow(r: IssueRow): string {
  const same = r.before !== null && r.before === r.after;
  const witnesses = r.witnesses && r.witnesses > 1 ? ` · ${int(r.witnesses)} witnesses` : '';
  const origin = origins[r.kind] ?? esc(String(r.kind));
  return `<li data-row="${esc(r.id)}"><a href="/issues/${esc(r.id)}" class="row">
    <span class="pr">${esc(r.name)}${r.pr != null ? ` #${r.pr}` : ''}</span>
    <span class="what"><span class="t">${esc(r.title)}</span>
      <span class="sec">${origin}${witnesses}${r.status === 'history' && r.disposition ? ' · ' + esc(r.disposition) : ''}</span>
      ${r.scope ? `<span class="scope">${esc(r.scope)}</span>` : ''}
    </span>
    ${same ? `<span class="ba both"><span class="s">Both revisions</span><span class="v">${esc(r.before)}</span></span>`
      : result('Parent', r.before) + result('Compared revision', r.after)}
    <span class="when">${dayMonthYear(r.decisionAt ?? r.confirmedAt)}</span>
  </a></li>`;
}

function section(name: FindingSection, rows: IssueRow[]) {
  if (!rows.length) return '';
  return `<section class="findings-section" data-part="${name}"><h2>${headings[name]} <span>${int(rows.length)}</span></h2>
    <ul class="issues">
      <li class="head desk-only" aria-hidden="true"><span>Project and PR</span><span>Observation</span><span>Parent</span><span>Compared revision</span><span>Decision</span></li>
      ${rows.map(findingRow).join('')}
    </ul></section>`;
}

export function findingSections(d: RegressionsDoc, selected: IssueRow[], f: Filters, meta: MetaDoc) {
  const c = d.coverage;
  const stats = c ? `<details class="review-coverage">
    <summary>${int(c.reviewed)} of ${int(c.eligible)} eligible public candidates reviewed · ${int(c.confirmedWitnesses)} confirmed witnesses</summary>
    <p class="note">Across all public candidates, ${int(c.excluded)} fall outside the automatic review rule. ${int(c.blocked)} are blocked and ${int(c.unresolved)} have completed reviews with unresolved impact.</p>
    <p class="note">${int(c.breaches)} contract breaches · ${int(c.demonstrated)} demonstrated consequences · ${int(c.reported)} reports filed · ${int(c.repairs)} linked repairs · ${int(c.verifiedFixes)} reports with a verified repair</p>
  </details>` : '';
  if (!d.sections) return `<p class="note">Historical snapshot from ${dayMonthYear(meta.asOf)}. These earlier counts predate contract review.</p>${section('history', selected)}`;
  const others = (['internal', 'question', 'legacy', 'history'] as const)
    .map(k => section(k, filterIssues(d.sections![k], f, meta))).join('');
  const main = section('confirmed', selected);
  const empty = f.kind || f.project || f.verified
    ? '<p class="note">No confirmed external defects match these filters. <a href="/issues">Clear filters</a></p>'
    : '<p class="note">No external defect has been confirmed in this snapshot.</p>';
  return stats + (main || empty) + others;
}

function explain(a: NonNullable<RegressionDoc['issue']['assessment']>) {
  const polarity = {
    'matched-defect': 'Execution matched the predicted remaining defect.',
    contradicted: 'Execution contradicted the prediction.',
    other: 'The decision concerns a separate obligation.',
  }[a.polarity] ?? '';
  return `<section>
    <h2>Contract and scope</h2>
    <p class="body">${esc(a.obligation)}</p>
    <p class="body muted">${esc(a.scope)}</p>
    <p class="body"><b>Control</b> · ${esc(a.control)}</p>
  </section>
  <section>
    <h2>Recorded prediction</h2>
    <p class="body">${esc(a.role)} · ${polarity}</p>
    <p class="body">Parent expected <code>${esc(a.expected.parent ?? '—')}</code>. Comparison expected <code>${esc(a.expected.fix ?? '—')}</code>.</p>
  </section>
  ${a.checks.length ? `<section><h2>Checks by target</h2><ul class="assess">${a.checks.map(check =>
    `<li><b>${esc(check.target)}</b> · ${esc(check.result)}<br>${esc(check.detail)}</li>`).join('')}</ul></section>` : ''}
  ${a.history.length ? `<section><h2>Decision history</h2><ul class="assess">${a.history.map(h =>
    `<li>${esc(h.at)} · ${esc(h.summary)}</li>`).join('')}</ul></section>` : ''}`;
}

function fact(name: string, value?: string | null) {
  return value ? `<div><dt>${name}</dt><dd>${esc(value)}</dd></div>` : '';
}

export function findingDetail(doc: RegressionDoc, meta: MetaDoc) {
  const r = doc.issue;
  const a = r.assessment;
  const lib = `${r.owner ? r.owner + '/' : ''}${r.name}`;
  const date = r.decisionAt ?? r.confirmedAt;
  const prior = !r.status ? `Historical snapshot from ${dayMonthYear(meta.asOf)}. This earlier classification predates contract review.` : r.why;
  const label = { confirmed: 'Confirmed external defect', internal: 'Internal contract mismatch',
    question: 'Question for maintainers', legacy: 'Legacy classification', history: 'Review history' }[r.status ?? 'history'];
  const group = (a?.members ?? []).filter(id => id !== r.id);
  const links = r.evidenceLinks ?? [
    { label: 'Pull request', href: r.links.pr },
    { label: 'Review and claims', href: r.links.review },
  ];
  const evidence = links.filter(l => l.href && (/^https:\/\//.test(l.href) || /^\/live\/trace\/[A-Za-z0-9_.:%-]+\?go=1$/.test(l.href)));
  const before = r.before !== null ? `<div class="ba"><span class="label">Parent</span><span class="mono v">${esc(r.before)}</span></div>` : '';
  const after = r.after !== null ? `<div class="ba after"><span class="label">Compared revision</span><span class="mono v">${esc(r.after)}</span></div>` : '';
  const origin = origins[r.kind] ?? esc(String(r.kind));
  return `<article class="pg-issue issue">
    <a class="back" href="/issues">‹ All findings</a>
    <span class="label kicker">${label} · ${esc(r.id)}</span>
    <h1 class="title big">${esc(r.title)}</h1>
      ${publicationHistory(r.publication)}
    <p class="by"><span class="mono">${esc(lib)}${r.pr != null ? ` #${r.pr}` : ''}</span> · ${origin}${date ? ' · Decision ' + dayMonthYear(date) : ''}</p>
    <div class="grid">
      <div class="main">
        ${prior ? `<section><h2>What the review found</h2><p class="body">${esc(prior)}</p></section>` : ''}
        ${before || after ? `<div class="ba-pair">${before}${after}</div>` : ''}
        ${a ? explain(a) : ''}
        ${r.statement ? `<section><h2>Original claim</h2><p class="body">${esc(r.statement)}</p></section>` : ''}
        ${r.change ? `<section><h2>The pull request</h2><p class="body"><b>${esc(r.change.title)}</b></p>
          ${(r.change.summary?.split(/\n{2,}/) ?? []).map(p => `<p class="body">${inline(p)}</p>`).join('')}
          ${r.change.assessments.length ? `<ul class="assess">${r.change.assessments.map(x => `<li>${inline(x)}</li>`).join('')}</ul>` : ''}
        </section>` : ''}
      </div>
      <aside class="side">
        <dl class="facts">
          ${fact('Library', lib)}
          ${fact('Revisions', r.beforeRev || r.afterRev ? `${r.beforeRev?.slice(0, 7) ?? '—'} → ${r.afterRev?.slice(0, 7) ?? '—'}` : null)}
          ${fact('Decision', r.disposition)}${fact('Review', a?.review)}${fact('Interpretation', a?.interpretation)}
          ${fact('Surface', a?.surface)}${fact('External impact', a?.impact)}
          ${fact('Last tested', a?.lastTested ? dayMonthYear(a.lastTested) : null)}
          ${fact('Upstream', a?.upstream)}${fact('Filing decision', a?.choice)}
        </dl>
        ${group.length ? `<h2 class="side-h">Same report</h2>
          <ul class="links">${group.map(id =>
            `<li><a class="link-row" href="/issues/${esc(id)}"><span>${id === a?.primary ? 'Primary · ' : ''}${esc(id)}</span><span class="ar" aria-hidden="true">›</span></a></li>`).join('')}</ul>` : ''}
        ${evidence.length ? `<h2 class="side-h">Evidence</h2><ul class="links">${evidence.map(e =>
          `<li><a class="link-row" href="${esc(e.href)}"><span>${esc(e.label)}</span><span class="ar" aria-hidden="true">›</span></a></li>`).join('')}</ul>` : ''}
      </aside>
    </div>
    ${doc.related.length ? `<section class="related"><h2>Also reviewed in this pull request</h2><ul>${doc.related.map(x =>
      `<li><a class="link-row" href="/issues/${esc(x.id)}"><span>${esc(x.title)}</span><span class="ar" aria-hidden="true">›</span></a></li>`).join('')}</ul></section>` : ''}
    <a class="live-link" href="/live">Found by the ${esc(meta.tenant.name)} factory · <span>see it live</span></a>
  </article>`;
}
