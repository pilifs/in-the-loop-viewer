/** One renderer for server entry, navigation and snapshot replacement. All dates are UTC. */
import { publicationHistory } from './publication.ts';
import type { BriefExecution, BriefHistory, MetaDoc, PortfolioDoc } from '@loop/contract';
import { href, params } from '@loop/contract/canonical';
import { dayMonthYear, escHtml as h, hhmm, int } from '@loop/contract/format';
import type { ViewerIndex, ViewerRoute } from '@loop/contract/viewer';
import { PENDING_BRIEF, queueAvailability } from './coverage.ts';
import { NO_BRIEFS_LIST, quoted, waysOut } from './empty.ts';
import { elapsed, optedIn, preparationLabel, preparationTiming, withdrawnWork } from './preparation.ts';
export { elapsed } from './preparation.ts';
import type { ScreenResult } from './types.ts';

const missing = '—';
const units = (n: number, what: string) => `${int(n)} ${what}${n === 1 ? '' : 's'}`;
const label = (s?: string | null) => (s ? h(s.replace(/[-_]/g, ' ')) : missing);
const stamp = (s?: string | null) => (s ? `<time datetime="${h(s)}">${dayMonthYear(s)} · ${hhmm(s)}</time>` : missing);
const money = (n: number | null) =>
  n == null
    ? missing
    : n.toLocaleString('en-US', {
        style: 'currency',
        currency: 'USD',
        maximumFractionDigits: 3,
      });

function span(ms: number | null | undefined) {
  if (ms == null) return missing;
  if (ms === 0) return '0 s';
  if (ms < 1000) return '&lt;1 s';
  if (ms < 60_000) return Math.floor(ms / 1_000) + ' s';
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + ' h ' + (minutes % 60) + ' m';
}

function legTime(e: BriefExecution) {
  const wall = e.timeSource === 'unknown' ? null : elapsed(e.started, e.ended);
  const wait = e.waitingMs;
  if (wall == null || wait == null || wait > wall) return { wall, wait: null, active: null };
  return { wall, wait, active: wall - wait };
}

function utcDate(at: string | null) {
  return at && Number.isFinite(Date.parse(at)) ? new Date(at).toISOString().slice(0, 10) : null;
}
const completed = (r: BriefHistory) => r.status === 'done';
const final = (r: BriefHistory) => completed(r) || r.status === 'archived' || r.status === 'removed';
const entryUrl = (name: string) => '/briefs/' + encodeURIComponent(name);
const canRoute = (name: string) => /^[a-z0-9][a-z0-9-]{0,120}$/.test(name);

function badge(r: BriefHistory, meta: MetaDoc) {
  const health = queueAvailability(meta);
  const expires = !final(r) && health.current && health.until ? ` data-queue-until="${health.until}"` : '';
  const status = !final(r) && health.notice ? health.notice : label(r.status);
  return `<span class="pf-badge${completed(r) ? ' closed' : ''}"${expires}>${status}</span>`;
}

function table(caption: string, headings: string[], rows: string[][]) {
  if (!rows.length) return '<p class="note">No observations recorded.</p>';
  return `<div class="pf-scroll" tabindex="0" role="region" aria-label="${h(caption)}"><table class="pf-table">
    <caption class="sr-only">${h(caption)}</caption>
    <thead><tr>${headings.map((s) => `<th scope="col">${h(s)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([head, ...rest]) => `<tr><th scope="row">${head}</th>${rest.map((v) => `<td>${v}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div>`;
}

const facets = ['project', 'workflow', 'model', 'status', 'outcome', 'early'] as const;
function values(r: BriefHistory, field: (typeof facets)[number]) {
  if (field === 'model') return r.models;
  if (field === 'early') {
    const state = r.lifecycle?.preparations?.at(-1)?.state;
    return [optedIn(r) ? 'yes' : 'no', ...(state ? [state] : [])];
  }
  const v = field === 'workflow' || field === 'status' ? r[field] : r.lifecycle?.[field];
  return v ? [v] : [];
}

/** Spaces and dashes count alike, so "jackson core" finds pr-jackson-core-1693. */
const plain = (s: string) => s.toLowerCase().replace(/[-_\s]+/g, ' ').trim();
const wordsOf = (url: URL) => plain(url.searchParams.get('q') ?? '').split(' ').filter(Boolean);

/** Escapes text and marks what the search matched in it. A single letter counts only at the start of a word, or a row would be mostly marks. */
function marker(words: string[]): (text: string) => string {
  if (!words.length) return h;
  const longestFirst = [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const match = new RegExp(longestFirst.join('|'), 'gi');
  return (text) => {
    let html = '';
    let at = 0;
    for (const { 0: found, index } of text.matchAll(match)) {
      if (found.length === 1 && /[\p{L}\p{N}]/u.test(text[index - 1] ?? '')) continue;
      html += `${h(text.slice(at, index))}<mark>${h(found)}</mark>`;
      at = index + found.length;
    }
    return html + h(text.slice(at));
  };
}

/** Every word of the search has to appear somewhere in the brief, in any order. */
export function filterPortfolio(entries: BriefHistory[], url: URL) {
  const p = url.searchParams;
  const search = wordsOf(url);
  const from = p.get('from'),
    to = p.get('to');
  return entries.filter((r) => {
    const about = plain([r.name, r.title, r.family, r.lifecycle?.project, ...r.models, ...r.jobs.map((j) => j.id)].join('\n'));
    if (!search.every((word) => about.includes(word))) return false;
    const day = utcDate(url.pathname === '/throughput' ? r.ended : r.added);
    if ((from && (!day || day < from)) || (to && (!day || day > to))) return false;
    return facets.every((key) => {
      const selected = p.get(key);
      return (
        !selected ||
        (selected === 'unknown'
          ? !values(r, key).length || values(r, key).includes('unknown')
          : values(r, key).includes(selected))
      );
    });
  });
}

function form(entries: BriefHistory[], url: URL) {
  const p = url.searchParams;
  const options = facets
    .map((field) => {
      const labels = new Set(entries.flatMap((r) => values(r, field)));
      const chosen = p.get(field);
      if (chosen) labels.add(chosen);
      if (field !== 'early') labels.add('unknown');
      return `<label>${field === 'early' ? 'Early setup' : field}<select name="${field}"><option value="">All</option>${[
        ...labels,
      ]
        .sort()
        .map((v) => `<option value="${h(v)}"${chosen === v ? ' selected' : ''}>${h(v)}</option>`)
        .join('')}</select></label>`;
    })
    .join('');
  const selected = [...facets, 'from', 'to'].filter((key) => p.get(key)).length;
  const dateLabel = url.pathname === '/throughput' ? 'Ended' : 'Admitted';
  return `<brief-search><form action="${h(url.pathname)}" method="get" role="search" class="pf-filter">
    <label class="pf-find">Search briefs<input name="q" type="search" maxlength="150" autocomplete="off" enterkeyhint="search" placeholder="Title, name or job ID" value="${h(p.get('q'))}"></label>
    <details${selected ? ' open' : ''}><summary>Filters${selected ? ' · ' + selected : ''}</summary>
      <div class="pf-facets">${options}
        <label>${dateLabel} from<input name="from" type="date" value="${h(p.get('from'))}"></label>
        <label>${dateLabel} to<input name="to" type="date" value="${h(p.get('to'))}"></label>
      </div>
    </details>
    <button class="btn" type="submit">Apply</button><a href="${h(url.pathname)}">Reset</a></form></brief-search>`;
}

/** Nothing matches: says what was asked for, and offers to drop the search or the filters where that would bring briefs back. */
function noBriefs(headline: string, entries: BriefHistory[], url: URL): string {
  const asked = params(url);
  const text = (url.searchParams.get('q') ?? '').trim();
  const { q: _, show: __, ...filters } = asked;
  const filtered = Object.keys(filters).length > 0;
  if (!text && !filtered) return '<h2>No briefs yet</h2>';
  const without = (keys: string[]) => {
    const to = href(url.pathname, asked, Object.fromEntries([...keys, 'show'].map((k) => [k, null])));
    return { to, n: filterPortfolio(entries, new URL(to, url)).length };
  };
  const search = without(['q']);
  const rest = without(Object.keys(filters));
  const facts = text
    ? `No briefs match ${quoted(text)}. ${filtered && rest.n ? `${units(rest.n, 'brief')} ${rest.n === 1 ? 'matches' : 'match'} without your filters.` : 'Try a project, a PR number or a model.'}`
    : 'No briefs match these filters.';
  return `<h2>${headline}</h2><p>${facts}</p>${waysOut([
    ...(filtered && rest.n ? [['Drop filters', rest.to] as [string, string]] : []),
    ...(text && search.n ? [['Clear search', search.to] as [string, string]] : []),
    ...(!rest.n && !search.n ? [['Start again', url.pathname] as [string, string]] : []),
  ])}`;
}

function catalogue(filtered: BriefHistory[], entries: BriefHistory[], url: URL, meta: MetaDoc) {
  const show = url.searchParams.get('show');
  const limit = show === 'all' ? filtered.length : Math.max(20, Number(show) || 20);
  const health = queueAvailability(meta);
  const words = wordsOf(url);
  const lit = marker(words);
  const items = filtered.slice(0, limit).map((r) => {
    const lc = r.lifecycle;
    // A job ID isn't normally listed, so one that was searched for is shown.
    const listed = plain([r.name, r.title, lc?.project, ...r.models].join(' '));
    const unseen = words.filter((w) => !listed.includes(w));
    const job = unseen.length ? r.jobs.find((j) => unseen.some((w) => plain(j.id).includes(w))) : undefined;
    const detail = [job && `job ${lit(job.id)}`, lc?.project && lit(lc.project), r.workflow && h(r.workflow), ...r.models.map(lit)].filter(Boolean).join(' · ');
    const about = [r.title !== r.name && `<span class="pf-id">${lit(r.name)}</span>`, !r.document && PENDING_BRIEF].filter(Boolean).join(' · ');
    const latest = lc?.preparations?.at(-1);
    const active =
      latest?.draining || (latest && ['reserved', 'running', 'waiting', 'ready', 'stopped', 'blocked'].includes(latest.state));
    const until = active && health.current && health.until ? ` data-queue-until="${health.until}"` : '';
    const early =
      latest || optedIn(r)
        ? `<p class="pf-early"${until}>Early setup · ${active && !health.current ? 'see recorded history' : latest?.draining ? 'stopping' : h(preparationLabel(latest?.state))}</p>`
        : '';
    const name = `<span class="t">${lit(r.title)}</span>`;
    const title = canRoute(r.name) ? `<a href="${entryUrl(r.name)}">${name}</a>` : name;
    // Every row has the same lines, blank or not, so that the text stays level when the list changes.
    return `<li data-row="${h(r.name)}"><div class="pf-row">
      <div class="pf-date">${r.added ? dayMonthYear(r.added) : 'Date unknown'}<br> ${hhmm(r.added)}</div>
      <div class="pf-title"><h2>${title}</h2>
        <div class="pf-sub">${about}</div>
        <div class="pf-sub">${detail}</div>
      </div>
      <div>${badge(r, meta)}<p class="small">${lc?.outcome ? label(lc.outcome) : 'Outcome unknown'}</p>${early}</div>
      <div class="pf-duration">${span(elapsed(r.added, r.ended))}</div>
    </div></li>`;
  });
  return `<div class="pf-colheads"><span>Admitted</span><span>Brief · project and models</span><span>Status · outcome</span><span>Elapsed</span></div>
    <ol class="pf-list" data-ledger>${items.join('') || `<li class="pf-none"><div class="pf-row"><div class="pf-title thrown">${noBriefs('NoSuchBriefException.', entries, url)}</div></div></li>`}</ol>
    ${limit < filtered.length ? `<a class="link-row" href="${h(href('/briefs', params(url), { show: 'all' }))}">Show all ${int(filtered.length)} entries ›</a>` : ''}`;
}

function sum(xs: number[]) {
  return xs.length ? xs.reduce((n, x) => n + x, 0) : null;
}
function median(xs: number[]) {
  if (!xs.length) return null;
  xs.sort((x, y) => x - y);
  return (xs[Math.floor(xs.length / 2)]! + xs[Math.floor((xs.length - 1) / 2)]!) / 2;
}
const known = (v: number | null | undefined): v is number => v != null && Number.isFinite(v);
function grouped<T>(xs: T[], group: (x: T) => string) {
  const groups = new Map<string, T[]>();
  for (const x of xs) {
    const key = group(x);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(x);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

/** Never treat missing leg cost, time or pauses as zero. Show a sample size for every subtotal. */
export function throughput(rows: BriefHistory[]) {
  const done = rows.filter(completed);
  const legs = rows.flatMap((r) => r.lifecycle?.executions ?? []);
  const completedTimes = done.map((r) => elapsed(r.added, r.ended)).filter(known);
  const interventions = rows.map((r) => r.lifecycle?.watcherInterventions).filter(known);
  const setup = rows.map((r) => r.lifecycle?.executions.filter((e) => e.phase === 'setup') ?? []).filter((es) => es.length > 0);
  const repeats = setup.filter((es) => es.length > 1);
  const days = grouped(
    done.filter((r) => utcDate(r.ended)),
    (r) => utcDate(r.ended)!,
  );
  const phases = grouped(legs, (e) => e.phase).map(([phase, es]) => {
    const timings = es.map(legTime);
    const active = timings.map((t) => t.active).filter(known);
    const waits = timings.map((t) => t.wait).filter(known);
    const wall = timings.map((t) => t.wall).filter(known);
    return [
      h(phase),
      int(es.length),
      int(wall.length),
      span(median(wall)),
      int(active.length),
      span(sum(waits)),
      span(sum(active)),
    ];
  });
  const groups = grouped(rows, (r) => r.workflow ?? 'unknown').map(([name, rs]) => {
    const finished = rs.filter(completed);
    const times = finished.map((r) => elapsed(r.added, r.ended)).filter(known);
    const outcomes = grouped(rs, (r) => r.lifecycle?.outcome ?? 'unknown')
      .map(([outcome, matches]) => `${label(outcome)} × ${int(matches.length)}`)
      .join(' · ');
    return [h(name), int(rs.length), int(finished.length), span(median(times)), int(times.length), outcomes];
  });
  const models = grouped(
    legs.filter((e) => e.model && e.settingsSource === 'recorded'),
    (e) => e.model!,
  ).map(([name, es]) => {
    const costs = es
      .filter((e) => e.costSource === 'turns')
      .map((e) => e.usd)
      .filter(known);
    const statuses = grouped(es, (e) => e.status)
      .map(([k, xs]) => `${label(k)} × ${xs.length}`)
      .join(' · ');
    return [h(name), int(es.length), statuses, int(costs.length), money(sum(costs)), money(median(costs))];
  });
  const max = Math.max(1, ...days.map(([, rs]) => rs.length));
  return `<div class="pf-stats">
    <div><b data-n="${done.length}" data-ms="320">${int(done.length)}</b><div>Completed</div><span>${int(done.filter((r) => !r.ended).length)} without a recorded end</span></div>
    <div><b>${span(median(completedTimes))}</b><div>Median elapsed</div><span>${units(completedTimes.length, 'dated completion')}</span></div>
    <div><b>${setup.length ? int(repeats.length) : missing}</b><div>Repeated setup</div><span>Multiple legs in ${repeats.length} of ${setup.length} observed setups</span></div>
    <div><b>${sum(interventions) ?? missing}</b><div>Watcher interventions</div><span>${units(interventions.length, 'brief')} with counts</span></div>
  </div>
  ${preparationSummary(rows)}
  <section><h2>Completions over time</h2>
    <p>UTC end dates. Days without dated completions are omitted.</p>
    ${days.length ? `<ol class="pf-bars" data-ledger tabindex="0" aria-label="Daily completions">${days.map(([day, rs]) => `<li data-row="${day}"><div><time>${dayMonthYear(day)}</time><meter min="0" max="${max}" value="${rs.length}" aria-label="Completions"></meter><strong data-n="${rs.length}" data-ms="320">${int(rs.length)}</strong></div></li>`).join('')}</ol>` : '<p>No dated completions.</p>'}
  </section>
  <section><h2>Stage timing</h2><p>Each execution leg counts once. Elapsed includes pauses. The split covers only legs with both timestamps and a measured wait. Concurrent legs can overlap.</p>
    ${table('Stage timing', ['Phase', 'Legs', 'Timed', 'Median elapsed', 'Split known', 'Waiting', 'Outside waits'], phases)}</section>
  <section><h2>Workflow outcomes</h2><p>Elapsed runs from admission to recorded completion. Job status alone cannot establish a proof outcome.</p>
    ${table('Workflow outcomes', ['Workflow', 'Entries', 'Done', 'Median elapsed', 'Timed', 'Recorded outcomes'], groups)}</section>
  <section><h2>Model use</h2><p>Observed models only. Cost covers execution legs with attributable turn costs in USD. A partial bill is excluded.</p>
    ${table('Observed model use', ['Model', 'Legs', 'Execution status', 'Priced', 'Total', 'Median per priced leg'], models)}</section>`;
}

export function renderPortfolio(url: URL, meta: MetaDoc, portfolio?: PortfolioDoc) {
  const mode = url.pathname === '/throughput';
  const entries = portfolio?.entries ?? [];
  const filtered = filterPortfolio(entries, url);
  const count = filtered.filter((r) => r.lifecycle?.history === 'complete').length;
  const q = queueAvailability(meta);
  // Shown with figures that roll, and said once with plain ones.
  const summary = (figure: (n: number) => string) =>
    `${figure(filtered.length)} ${q.partial ? 'observed ' : ''}${filtered.length === 1 ? 'entry' : 'entries'} · ${figure(count)} with complete execution history · times in UTC`;
  const nav = `<nav class="pf-nav" data-marker aria-label="Brief views">
    <a href="${h(href('/briefs', params(url), { show: null }))}"${mode ? '' : ' aria-current="page"'}>Catalogue</a>
    <a href="${h(href('/throughput', params(url), { show: null }))}"${mode ? ' aria-current="page"' : ''}>Throughput</a>
    <a href="/queue">Current queue</a></nav>`;
  return `<div class="pf">
    ${nav}
    <div class="pf-top"><h1>${mode ? 'Factory throughput' : 'Briefs'}</h1><span class="label">Snapshot · ${stamp(meta.asOf)} UTC</span></div>
    <p class="lead">${mode ? 'Where the factory spent time, by stage and by model.' : 'Follow an admitted brief from its first queue entry through execution and landing.'}</p>
    ${
      !portfolio || q.unavailable
        ? NO_BRIEFS_LIST
        : `
      ${form(entries, url)}
      <p class="pf-count"><span aria-hidden="true">${summary((n) => `<span data-n="${n}" data-ms="320">${int(n)}</span>`)}</span><span class="sr-only" role="status">${summary(int)}</span></p>
      ${q.notice ? `<p class="note">${q.notice}. Showing the recorded history as of ${stamp(meta.asOf)}.</p>` : ''}
      ${!mode ? catalogue(filtered, entries, url, meta) : filtered.length ? throughput(filtered) : `<div class="empty">${noBriefs('Nothing to clock.', entries, url)}</div>`}
    `
    }
  </div>`;
}

export function renderPortfolioScreen(
  route: Extract<ViewerRoute, { kind: 'catalogue' | 'throughput' }>,
  idx: ViewerIndex,
): ScreenResult {
  const title = route.kind === 'catalogue' ? 'Briefs' : 'Factory throughput';
  return {
    html: renderPortfolio(route.url, idx.doc.meta, idx.doc.portfolio),
    section: 'briefs',
    title,
    fullTitle: `${title} · ${idx.doc.meta.tenant.name}`,
    description: title,
    canonical: route.canonical,
    ogKey: 'factory',
  };
}

/** History is timestamped separately from the current queue. Never infer the
 * result of a job, landing, or review from the state of its parent. */
export function renderHistory(r: BriefHistory, meta: MetaDoc): string {
  const lc = r.lifecycle;
  const executions = lc?.executions ?? [];
  const stages = lc?.stages.length ? lc.stages : r.progress.map((step) => ({ step, at: null, source: 'queue' }));
  const named = (count: number) => (count ? int(count) : missing);
  const usd = executions
    .filter((e) => e.costSource === 'turns')
    .map((e) => e.usd)
    .filter(known);
  const byPhase = grouped(executions, (e) => e.phase);
  const repeated = byPhase
    .filter(([, es]) => es.length > 1)
    .map(([phase, es]) => {
      const runs = new Set(es.map((e) => e.run)).size;
      return `${h(phase)} · ${es.length} legs across ${runs} ${runs === 1 ? 'run' : 'runs'}`;
    });
  return `<article class="pf pf-record" aria-label="Brief history">
    <div class="pf-top"><h2>Execution history</h2>${badge(r, meta)}</div>
    <p>${h(lc?.project ?? 'Project unknown')} · ${h(r.workflow ?? 'Workflow unknown')} · ${label(lc?.history ?? 'unknown')} history · observed ${stamp(meta.asOf)} UTC</p>
    <div class="pf-stats">
      <div><b>${span(elapsed(r.added, r.ended))}</b>Elapsed<span>Admission to end</span></div>
      <div><b>${money(sum(usd))}</b>Recorded spend<span>${executions.length ? usd.length + ' of ' + executions.length + ' legs fully priced' : 'No leg evidence'}</span></div>
      <div><b>${named(r.sessions)}</b>Associated sessions<span>From public work records</span></div>
      <div><b>${named(r.jobs.length)}</b>Linked jobs<span>From public job records</span></div>
    </div>
    <section><h2>Timeline</h2>
      <p>Submitted ${stamp(lc?.submitted)} · admitted ${stamp(r.added)}${lc?.admission ? ' (' + label(lc.admission) + ')' : ''} · ended ${stamp(r.ended)}</p>
      ${publicationHistory(r.publication)}
      ${
        stages.length
          ? `<ol class="pf-stages">${stages
              .map(
                (e) =>
                  `<li><time>${e.at ? h(dayTimeText(e.at)) : 'Time unknown'}</time><b>${label(e.step)}</b><span>${label(e.source)}</span></li>`,
              )
              .join('')}</ol>`
          : '<p>No phase observations recorded.</p>'
      }
      ${repeated.length ? `<p>Repeated activity · ${repeated.join(' · ')}</p>` : ''}
      <p>Review · ${label(lc?.review ?? 'unknown')} &nbsp; Watcher interventions · ${lc?.watcherInterventions ?? missing}</p>
    </section>
    ${preparationDetails(r)}
    <section><h2>Settings and agents</h2>
      ${r.sessionsByPhase.length ? `<p>Sessions per phase · ${r.sessionsByPhase.map(({ phase, count }) => label(phase) + ' × ' + int(count)).join(' · ')}. A session can work across phases.</p>` : ''}
      <div class="pf-pair"><div><h3>Configured settings</h3>
        ${table(
          'Configured settings',
          ['Setting', 'Value'],
          r.planned.map((p) => [h(p.setting), h(p.value)]),
        )}
      </div><div><h3>Recorded executions</h3>
        ${table(
          'Execution settings',
          ['Phase', 'Leg', 'Client and model', 'Effort', 'Source'],
          executions.map((e) => [
            label(e.phase),
            String(e.leg ?? missing),
            [e.client, e.model].filter(Boolean).map(h).join(' · ') || missing,
            h(e.effort ?? missing),
            label(e.settingsSource),
          ]),
        )}
      </div></div><p>Configuration reflects the public settings in this snapshot. Only recorded settings identify the model used on a leg.</p>
    </section>
    <section><h2>Legs and waits</h2>
      ${table(
        'Legs and waits',
        ['Run', 'Leg', 'Status', 'Start', 'End', 'Elapsed', 'Waiting', 'Cost · USD', 'Clock', 'Jobs'],
        executions.map((e) => {
          const timing = legTime(e);
          return [
            h(e.run),
            String(e.leg ?? missing),
            label(e.status),
            stamp(e.started),
            stamp(e.ended),
            span(timing.wall),
            timing.wait !== null ? span(timing.wait) : e.waiting ? 'Observed' : missing,
            money(e.usd) + (e.costSource === 'partial' ? ' (partial)' : ''),
            label(e.timeSource),
            e.jobs.map(h).join(', ') || missing,
          ];
        }),
      )}
    </section>
    <section><h2>Jobs and landings</h2>
      <h3>Job results</h3>
      ${table(
        'Linked jobs',
        ['Job', 'Kind', 'Execution status', 'Fulfillment'],
        r.jobs.map((j) => [h(j.id), label(j.kind), label(j.status), label(j.fulfillment)]),
      )}
      <h3>Landing attempts</h3>
      ${table(
        'Landing attempts',
        ['Run', 'Stage', 'Observed', 'Outcome'],
        r.landings.map((l) => [h(l.run), label(l.step), stamp(l.at), label(l.outcome)]),
      )}
    </section>
    <section><h2>Outcome and limits</h2>
      <p>Recorded outcome · ${label(lc?.outcome ?? 'unknown')}. A completed run or a passed job alone establishes no proof.</p>
      ${
        r.relatedChanges.length
          ? `<h3>Assessments for changes named in this brief</h3>
      <p>These counts cover published assessments for the exact pull requests in the brief. The assessments can come from other runs.</p>
      ${table(
        'Related assessments',
        ['Change', 'Published claim outcomes'],
        r.relatedChanges.map((c) => [
          `<a href="/proofs/changes/${encodeURIComponent(c.key)}">${h(c.label)}</a>`,
          Object.entries(c.outcomes)
            .filter(([, n]) => n > 0)
            .map(([name, n]) => label(name) + ' × ' + int(n))
            .join(' · ') || 'No assessed claims',
        ]),
      )}`
          : ''
      }
      <p>Missing measurements are shown as ${missing}. Time spent waiting is reported only when measured.
        ${lc?.history !== 'complete' ? 'Earlier or incomplete history can omit legs, jobs and costs.' : ''}
        No change or proof is attributed without a confirmed association.</p>
    </section>
  </article>`;
}

function dayTimeText(iso: string): string {
  return `${dayMonthYear(iso)} · ${hhmm(iso)}`;
}

export function pendingBrief(r: BriefHistory, meta: MetaDoc): string {
  return `<div class="pg-brief"><a class="back" href="/briefs">‹ All briefs</a>
    <h1 class="title big">${h(r.title)}</h1><p class="note">This brief hasn’t been published yet. Its history is below.</p></div>${renderHistory(r, meta)}`;
}

function preparationSummary(rows: BriefHistory[]) {
  const attempts = rows.flatMap((r) => r.lifecycle?.preparations ?? []);
  const enabled = rows.filter(optedIn).length;
  const attempted = rows.filter((row) => row.lifecycle?.preparations?.length).length;
  if (!enabled && !attempts.length) return '';
  const used = attempts.filter((p) => p.state === 'consumed');
  const timed = used.map(preparationTiming);
  const before = timed.map((t) => t.before).filter(known);
  const remaining = timed.map((t) => t.remaining).filter(known);
  const handoff = timed.map((t) => t.handoff).filter(known);
  const unused = withdrawnWork(rows);
  const billed = unused.map((e) => e.usd).filter(known);
  const elapsedLegs = unused.map((e) => e.duration).filter(known);
  const count = (state: string) => attempts.filter((p) => p.state === state).length;
  return `<section class="pf-ahead" id="early-setup"><h2>Early setup</h2>
    <p>${units(attempts.length, 'attempt')} across ${units(attempted, 'brief')} · ${int(used.length)} consumed · ${int(count('blocked'))} blocked · ${int(count('stale'))} invalidated · ${int(count('cancelled'))} cancelled</p>
    <p>Enabled for ${units(enabled, 'brief')} in this snapshot. Earlier attempts still count after a brief opts out.</p>
    <div class="pf-stats">
      <div><b>${span(sum(before))}</b>Before the turn<span>${units(before.length, 'timed setup')}</span></div>
      <div><b>${span(median(remaining))}</b>Median wait for readiness<span>${remaining.length ? int(remaining.filter((v) => v > 0).length) + ' of ' + int(remaining.length) + ' required a wait' : 'No measured waits'}</span></div>
      <div><b>${span(median(handoff))}</b>Median handoff delay<span>${units(handoff.length, 'measured handoff')}</span></div>
      <div><b>${money(sum(billed))}</b>Unused attempt costs<span>${units(billed.length, 'priced leg')} · ${span(sum(elapsedLegs))} across ${units(elapsedLegs.length, 'timed leg')}</span></div>
    </div>
    <p>Only setups used by a brief count toward timing. We split reservation to readiness at the start of the brief’s turn.
    Handoff measures how long it took to use the inputs once the brief had both its turn and a ready setup.</p>
    <p>Unused costs cover fully priced legs of cancelled or invalidated attempts. These figures cannot establish time saved or delays to other briefs.</p>
  </section>`;
}

function preparationDetails(row: BriefHistory) {
  const attempts = row.lifecycle?.preparations ?? [];
  if (!attempts.length && !optedIn(row)) return '';
  const items = attempts.map((p) => {
    const t = preparationTiming(p);
    const fields = [
      ['Reserved', p.started],
      ['Ready', p.readyAt],
      ['Turn', p.foregroundAt],
      ['Consumed', p.consumedAt],
      ['Blocked', p.blockedAt],
      ['Invalidated', p.invalidatedAt],
      ['Cancelled', p.cancelledAt],
    ].flatMap(([title, at]) => (at ? [`<div><dt>${title}</dt><dd>${stamp(at)}</dd></div>`] : []));
    if (p.readyAt || p.foregroundAt || p.consumedAt) {
      fields.push(
        `<div><dt>Before turn</dt><dd>${span(t.before)}</dd></div>`,
        `<div><dt>Remaining wait</dt><dd>${span(t.remaining)}</dd></div>`,
        `<div><dt>Handoff</dt><dd>${span(t.handoff)}</dd></div>`,
      );
    }
    return `<li><h3>${h(p.run ?? 'Run unknown')} <span class="pf-badge">${h(preparationLabel(p.state))}${p.draining ? ' · stopping' : ''}</span></h3>
      ${fields.length ? `<dl>${fields.join('')}</dl>` : '<p>No timing recorded.</p>'}</li>`;
  });
  return `<section id="early-setup"><h2>Early setup</h2>
    <p>${optedIn(row) ? 'Enabled' : 'Disabled'} for this brief · ${units(attempts.length, 'recorded attempt')}. The turn begins when the brief reaches the front of the queue.</p>
    ${
      items.length
        ? `<ol class="pf-attempts">${items.join('')}</ol>
    <p>Preparation starts at reservation. Any wait after the turn ends at readiness. Handoff ends when the brief uses the inputs.
    See the setup legs below for costs.</p>`
        : ''
    }
  </section>`;
}
