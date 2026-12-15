/**
 * The view-model compiler: factory records → the per-view documents of the data plan. Pure, no I/O, no
 * runtime APIs beyond WebCrypto (for hashing), so it runs in the projection Workflow, in tests under
 * Node, and in local development alike.
 */
import {
  contentHash, hasClaims, isHex40, PERIODS, slugChangeId, snapshotId, totalClaims, VIEWER_SCHEMA, VIEWS_VERSION,
  type BriefDoc, type BrowseChange, type BrowseClaim, type BrowseDoc, type BrowseProofsRollup, type BrowseSummary,
  type CaseDoc, type ChangeRecord, type CopyDoc, type FactoryRecords, type FeaturedProof, type FindingRecord, type GroupRecord,
  type HighlightsDoc, type HomeDoc, type IssueRow, type MemberRow, type MetaDoc, type OutcomeKey, type Period, type PeriodWindow,
  type ProjectRow, type ProjectsDoc, type ProofsDoc, type PromptsDoc, type QueueDoc, type QueueFamilyRow, type RecentDoc,
  type RegressionDoc, type RegressionsDoc, type ReviewRow, type ReviewsDoc, type RunRecord, type Series, type SessionDoc,
  type SnapshotDoc, type StepState, type SummaryDoc, type TenantManifest, type TrendsDoc, type ViewerBriefDoc, type ViewerDocV1,
} from '@loop/contract';

import { assertReleaseReady, placeholdersIn } from './editorial.ts';
export { placeholdersIn } from './editorial.ts';

import { buildPortfolio } from './portfolio.ts';

export const COMPILER = { version: '1.3.0' } as const;

function pinnedLinks(tenant: TenantManifest, sha: string | null): TenantManifest['links'] {
  if (!sha || !isHex40(sha)) return tenant.links;
  const repo = tenant.repository.url.replace(/\/$/, '');
  return {
    blobBase: `${repo}/blob/${sha}/`,
    treeBase: `${repo}/tree/${sha}/`,
    traces: `${repo}/tree/${sha}/llm-dlc/traces`,
    data: tenant.links.data,
  };
}

/** Copy that is not ready to publish: [bracketed placeholders] and slots still marked draft. */
export class PlaceholderError extends Error {
  readonly placeholders: string[];
  readonly drafts: string[];
  constructor(placeholders: string[], drafts: string[] = []) {
    const parts = [
      placeholders.length ? `${placeholders.length} bracketed placeholder(s): ${placeholders.slice(0, 5).join('; ')}` : '',
      drafts.length ? `${drafts.length} draft(s) to approve: ${drafts.slice(0, 5).join(', ')}` : '',
    ].filter(Boolean);
    super(`copy still holds ${parts.join('; and ')}`);
    this.placeholders = placeholders;
    this.drafts = drafts;
  }
}

export interface CompileOptions {
  /** Fail while a [bracketed placeholder] or a draft remains in the copy (release builds). */
  strict?: boolean;
}

const v = VIEWS_VERSION;
const DAY_MS = 86_400_000;

export const dayOf = (iso: string | null | undefined): string | null => (iso ? iso.slice(0, 10) : null);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const inWindow = (day: string | null, w: PeriodWindow) => w.period === 'all' || (day !== null && day >= w.from && day <= w.to);
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);

/** URL keys for projects: the repository or system name as a slug, unique across the tenant. */
export function projectKeys(changes: ChangeRecord[]): Map<string, string> {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const byName = new Map<string, Set<string>>();
  for (const c of changes) {
    const k = slug(c.project.name);
    (byName.get(k) ?? byName.set(k, new Set()).get(k)!).add(c.project.id);
  }
  const keys = new Map<string, string>();
  for (const c of changes) {
    const k = slug(c.project.name);
    keys.set(c.project.id, byName.get(k)!.size > 1 && c.project.owner ? `${slug(c.project.owner)}-${k}` : k);
  }
  return keys;
}

/** Deterministic URL-safe keys for changes, independent of sort order. */
export function changeKeys(changes: ChangeRecord[]): Map<string, string> {
  const sorted = [...changes].sort((a, b) => a.id.localeCompare(b.id));
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const c of sorted) {
    const base = slugChangeId(c.id) || 'change';
    let key = base;
    let n = 2;
    while (used.has(key)) {
      key = `${base}-${n}`;
      n += 1;
    }
    used.add(key);
    out.set(c.id, key);
  }
  return out;
}

/** Copy slots still marked draft. */
export function draftsIn(copy: FactoryRecords['copy']): string[] {
  return Object.entries(copy).filter(([, b]) => b.draft).map(([key]) => key).sort();
}

export function compile(r: FactoryRecords, tenant: TenantManifest, opts: CompileOptions = {}): Map<string, unknown> {
  const docs = new Map<string, unknown>();
  const placeholders = placeholdersIn(r.copy);
  const drafts = draftsIn(r.copy);
  if (opts.strict && (placeholders.length || drafts.length)) throw new PlaceholderError(placeholders, drafts);
  if (opts.strict) assertReleaseReady(r);

  const text = (key: string, fallback = '') => r.copy[key]?.text ?? fallback;
  const keys = projectKeys(r.changes);
  const keyOf = (projectId: string) => keys.get(projectId) ?? projectId.split('/').pop()!;
  const cKeys = changeKeys(r.changes);
  const changeKeyOf = (id: string) => cKeys.get(id) ?? slugChangeId(id);

  // ---- periods ----------------------------------------------------------------------------------
  const lastDay = [
    dayOf(r.source.at),
    ...r.activity.map((a) => a.day),
    ...r.usage.map((u) => u.day),
  ].filter((d): d is string => !!d).sort().at(-1)!;
  const started = tenant.started;
  const windows = {} as Record<Period, PeriodWindow>;
  for (const p of PERIODS) {
    const span = p === 'day' ? 1 : p === 'week' ? 7 : p === 'month' ? 30 : daysBetween(started, lastDay) + 1;
    windows[p] = { period: p, from: p === 'all' ? started : addDays(lastDay, -(span - 1)), to: lastDay, days: span };
  }

  const links = pinnedLinks(tenant, r.source.sha);
  const sortedCopy: FactoryRecords['copy'] = {};
  for (const k of Object.keys(r.copy).sort((a, b) => a.localeCompare(b))) sortedCopy[k] = r.copy[k]!;
  const confirmed = [...r.findings]
    .filter((f) => f.status === 'confirmed' && f.project.owner)
    .sort((a, b) => a.id.localeCompare(b.id));
  const queuedRuns = r.runs.filter((x) => x.state === 'queued');
  const pullRequests = r.changes.filter((c) => c.isPr);
  const tokensIn = (u: { input: number; cacheRead: number; cacheWrite: number }) => u.input + u.cacheRead + u.cacheWrite;

  // ---- meta, copy ---------------------------------------------------------------------------------
  const meta: MetaDoc = {
    v,
    tenant: {
      id: tenant.id,
      name: tenant.name,
      tagline: text('site.tagline'),
      repository: tenant.repository.url,
      links,
    },
    outcomes: tenant.outcomes,
    started,
    asOf: r.source.at,
    source: { sha: r.source.sha, seq: r.source.seq },
    periods: windows,
    nav: {
      issues: confirmed.length,
      mergedPrs: pullRequests.length,
      tokensIn: sum(r.usage, tokensIn),
      queued: queuedRuns.length,
    },
    placeholders,
    drafts,
    ...(r.coverage ? {
      coverage: r.coverage,
      usageSessions: {
        included: r.sessions.length,
        eligible: r.coverage['trace-archive'] === 'complete' && r.archive.sessions >= r.sessions.length
          ? r.archive.sessions : null,
      },
    } : {}),
  };
  docs.set('meta', meta);
  docs.set('copy', { v, blocks: sortedCopy } satisfies CopyDoc);

  // ---- summary/{period}, proofs/{period} -------------------------------------------------------------
  const browseSummaries = {} as Record<Period, BrowseSummary>;
  const browseProofs = {} as Record<Period, BrowseProofsRollup>;
  for (const p of PERIODS) {
    const w = windows[p];
    const usage = r.usage.filter((u) => inWindow(u.day, w));
    const act = r.activity.filter((a) => inWindow(a.day, w));
    const changes = r.changes.filter((c) => inWindow(dayOf(c.verifiedAt), w));
    const tin = sum(usage, tokensIn);
    const models = new Map<string, { tokensIn: number; tokensOut: number; apiCalls: number }>();
    for (const u of usage) {
      const m = models.get(u.model) ?? { tokensIn: 0, tokensOut: 0, apiCalls: 0 };
      m.tokensIn += tokensIn(u);
      m.tokensOut += u.output;
      m.apiCalls += u.apiCalls;
      models.set(u.model, m);
    }
    const summary: SummaryDoc = {
      v,
      window: w,
      tokensIn: tin,
      tokensOut: sum(usage, (u) => u.output),
      cacheHitRatio: tin ? sum(usage, (u) => u.cacheRead) / tin : 0,
      modelCalls: sum(usage, (u) => u.apiCalls),
      toolCalls: sum(usage, (u) => u.toolCalls),
      commits: sum(act, (a) => a.commits),
      tracedCommits: sum(act, (a) => a.tracedCommits),
      changesVerified: changes.length,
      jobs: r.jobs.filter((j) => inWindow(dayOf(j.submittedAt ?? j.finishedAt), w)).length,
      traceLogBytes: r.archive.gzipBytes,
      byModel: [...models.entries()]
        .map(([model, m]) => ({ model, ...m }))
        .filter((m) => m.model && m.model !== 'unknown' && (m.tokensIn > 0 || m.tokensOut > 0))
        .sort((a, b) => b.tokensIn - a.tokensIn || b.tokensOut - a.tokensOut || a.model.localeCompare(b.model)),
      apportionedTokensIn: sum(usage.filter((u) => !u.exact), tokensIn),
    };
    docs.set(`summary/${p}`, summary);
    browseSummaries[p] = {
      tokensIn: summary.tokensIn,
      tokensOut: summary.tokensOut,
      cacheHitRatio: summary.cacheHitRatio,
      modelCalls: summary.modelCalls,
      commits: summary.commits,
      jobs: summary.jobs,
      changesVerified: summary.changesVerified,
    };

    const os = changes.filter((c) => c.source === 'open-source');
    const prs = changes.filter((c) => c.isPr);
    const withClaims = changes.filter((c) => hasClaims(c.outcomes)).length;
    const found = confirmed.filter((f) => p === 'all' || inWindow(f.confirmedAt, w));
    const proofs: ProofsDoc = {
      v,
      window: w,
      changes: changes.length,
      withClaims,
      withoutClaims: changes.length - withClaims,
      openSource: os.length,
      synthetic: changes.length - os.length,
      mergedPrs: prs.length,
      pullRequests: prs.length,
      projects: {
        all: new Set(changes.map((c) => c.project.id)).size,
        openSource: new Set(os.map((c) => c.project.id)).size,
        pullRequests: new Set(prs.map((c) => c.project.id)).size,
        synthetic: new Set(changes.filter((c) => c.source === 'synthetic').map((c) => c.project.id)).size,
      },
      outcomes: Object.fromEntries(tenant.outcomes.map((o) => [o.key, sum(changes, (c) => c.outcomes[o.key] ?? 0)])),
      issues: { all: found.length, projects: [...new Set(found.map((f) => f.project.name))].sort((a, b) => a.localeCompare(b)) },
    };
    docs.set(`proofs/${p}`, proofs);
    browseProofs[p] = {
      changes: proofs.changes,
      withClaims: proofs.withClaims,
      withoutClaims: proofs.withoutClaims,
      openSource: proofs.openSource,
      synthetic: proofs.synthetic,
      pullRequests: proofs.pullRequests,
      projects: proofs.projects,
      outcomes: proofs.outcomes,
      issues: proofs.issues.all,
    };
  }

  // ---- reviews, projects -----------------------------------------------------------------------------
  const rows: ReviewRow[] = r.changes
    .map((c) => ({
      key: changeKeyOf(c.id),
      id: c.id,
      src: c.source === 'open-source' ? ('os' as const) : ('syn' as const),
      isPr: c.isPr,
      project: keyOf(c.project.id),
      name: c.project.name,
      owner: c.project.owner,
      ref: c.ref.label,
      title: c.title,
      summary: c.summary,
      assessments: c.assessments,
      path: c.path,
      href: c.url,
      date: dayOf(c.verifiedAt),
      outcomes: c.outcomes,
      issues: c.findings,
      missed: c.testsMissed,
    }))
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || b.ref.localeCompare(a.ref, 'en', { numeric: true }) || a.id.localeCompare(b.id));
  const projectAgg = new Map<string, ProjectRow>();
  for (const c of [...r.changes].sort((a, b) => a.id.localeCompare(b.id))) {
    const key = keyOf(c.project.id);
    let row = projectAgg.get(key);
    if (!row) {
      row = {
        key,
        src: c.source === 'open-source' ? 'os' : 'syn',
        name: c.project.name,
        owner: c.project.owner,
        href: c.source === 'open-source' && c.project.owner
          ? `${links.treeBase}verification/projects/${c.project.owner.toLowerCase()}/${c.project.name.toLowerCase()}`
          : `${links.treeBase}examples`,
        changes: 0,
        claims: 0,
        outcomes: Object.fromEntries(tenant.outcomes.map((o) => [o.key, 0])),
        issues: 0,
        lastVerified: null,
      };
      projectAgg.set(key, row);
    }
    row.changes += 1;
    row.claims += c.claims.length;
    for (const o of tenant.outcomes) row.outcomes[o.key] = (row.outcomes[o.key] ?? 0) + (c.outcomes[o.key] ?? 0);
    row.issues += c.findings;
    const d = dayOf(c.verifiedAt);
    if (d && (!row.lastVerified || d > row.lastVerified)) row.lastVerified = d;
  }
  const projectRows = [...projectAgg.values()].sort(
    (a, b) => (a.src === b.src ? 0 : a.src === 'os' ? -1 : 1) || b.changes - a.changes || b.claims - a.claims || a.name.localeCompare(b.name) || a.key.localeCompare(b.key),
  );
  docs.set('reviews', {
    v,
    rows,
    projects: projectRows.map((p) => ({ key: p.key, name: p.name, owner: p.owner, src: p.src, changes: p.changes })),
  } satisfies ReviewsDoc);
  docs.set('projects', { v, rows: projectRows } satisfies ProjectsDoc);

  // ---- regressions -----------------------------------------------------------------------------------
  const changeById = new Map(r.changes.map((c) => [c.id, c]));
  const changeOf = (id: string | null) => {
    const c = id ? changeById.get(id) : undefined;
    return c ? { title: c.title, summary: c.summary, assessments: c.assessments } : null;
  };
  const issueRow = (f: FindingRecord): IssueRow => ({
    id: f.id,
    kind: f.kind,
    project: keyOf(f.project.id),
    name: f.project.name,
    owner: f.project.owner,
    pr: f.ref.number,
    prUrl: f.ref.url,
    section: f.section,
    title: f.title,
    before: text(`issues.${f.id}.before`) || f.before?.value || null,
    after: text(`issues.${f.id}.after`) || f.after?.value || null,
    confirmedAt: f.confirmedAt,
  });
  const issueRows = confirmed
    .map(issueRow)
    .sort((a, b) => (b.confirmedAt ?? '').localeCompare(a.confirmedAt ?? '') || (a.kind === b.kind ? 0 : a.kind === 'new' ? -1 : 1) || a.id.localeCompare(b.id));
  docs.set('regressions', { v, rows: issueRows, candidates: r.findings.length } satisfies RegressionsDoc);
  for (const f of confirmed) {
    const doc: RegressionDoc = {
      v,
      issue: {
        ...issueRow(f),
        statement: f.statement,
        why: f.why,
        beforeRev: f.before?.rev ?? null,
        afterRev: f.after?.rev ?? null,
        note: r.copy[`issues.${f.id}.note`]?.text ?? null,
        change: changeOf(f.change),
        links: {
          pr: f.ref.url,
          review: f.links.review ? `${links.blobBase}${f.links.review}` : null,
          evidence: f.links.evidence ? `${links.blobBase}${f.links.evidence}` : null,
          change: f.links.change,
          session: f.links.session ? `${links.traces}/${f.links.session}` : null,
        },
      },
      related: confirmed
        .filter((o) => o.id !== f.id && o.change && o.change === f.change)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((o) => ({ id: o.id, kind: o.kind, title: o.title })),
    };
    docs.set(`regressions/${f.id}`, doc);
  }

  // ---- trends ------------------------------------------------------------------------------------------
  const nDays = daysBetween(started, lastDay) + 1;
  const daily = (pick: (day: string) => number) => Array.from({ length: nDays }, (_, i) => pick(addDays(started, i)));
  const usageByDay = new Map<string, { calls: number; tin: number; tout: number }>();
  for (const u of r.usage) {
    const d = usageByDay.get(u.day) ?? { calls: 0, tin: 0, tout: 0 };
    d.calls += u.apiCalls;
    d.tin += tokensIn(u);
    d.tout += u.output;
    usageByDay.set(u.day, d);
  }
  const actByDay = new Map(r.activity.map((a) => [a.day, a]));
  const mk = (key: Series['key'], name: string, values: number[]): Series => {
    const max = Math.max(0, ...values);
    const i = values.indexOf(max);
    return { key, name, daily: values, total: sum(values, (x) => x), last7: sum(values.slice(-7), (x) => x), peak: { value: max, day: addDays(started, Math.max(0, i)) } };
  };
  docs.set('trends', {
    v,
    from: started,
    to: lastDay,
    series: [
      mk('commits', 'Commits', daily((d) => actByDay.get(d)?.commits ?? 0)),
      mk('modelCalls', 'Model calls', daily((d) => usageByDay.get(d)?.calls ?? 0)),
      mk('tokensIn', 'Tokens in', daily((d) => usageByDay.get(d)?.tin ?? 0)),
      mk('tokensOut', 'Tokens out', daily((d) => usageByDay.get(d)?.tout ?? 0)),
    ],
  } satisfies TrendsDoc);

  // ---- queue, briefs, cases ------------------------------------------------------------------------
  const runById = new Map(r.runs.map((x) => [x.id, x]));
  const docById = new Map(r.documents.map((d) => [d.id, d]));
  const groupById = new Map(r.groups.map((g) => [g.id, g]));

  const membersOf = (g: GroupRecord): MemberRow[] => {
    const round = g.rounds.at(-1);
    const parentDoc = docFor(g.id);
    if (round) {
      return round.members.map((m) => {
        const run = m.run ? runById.get(m.run) ?? runById.get(`${m.run}-brief`) : undefined;
        const cohort = parentDoc?.cohort.find((c) => c.position.toUpperCase() === m.slot);
        return memberRow(m.slot, run, m.label ?? m.position, cohort?.title ?? null, cohort?.url ?? null);
      });
    }
    return g.runs
      .map((id) => runById.get(id))
      .filter((x): x is RunRecord => !!x && x.state !== 'removed')
      .map((run, i) => memberRow(String(i + 1), run, run.title, null, null));
  };
  const docFor = (runOrGroup: string) =>
    runById.get(runOrGroup)?.briefPending ? undefined : docById.get(runById.get(runOrGroup)?.document ?? '') ?? docById.get(runOrGroup) ?? docById.get(`${runOrGroup}-brief`);

  const familyRow = (g: GroupRecord): QueueFamilyRow => {
    const runs = g.runs.map((id) => runById.get(id)).filter((x): x is RunRecord => !!x);
    return {
      id: g.id,
      order: g.order,
      state: g.state,
      title: docFor(g.id)?.title ?? null,
      ...(runById.get(g.id)?.briefPending ? { briefPending: true } : {}),
      entries: {
        startable: runs.filter((x) => x.state === 'queued').length,
        landing: runs.filter((x) => x.steps.some((s) => s.name === 'land' && s.state === 'running')).length,
        running: runs.filter((x) => x.state === 'running').length,
        total: runs.length,
      },
      why: g.why,
      runs: g.runs,
    };
  };
  const activeGroup = r.queue.turn.group ? groupById.get(r.queue.turn.group) : undefined;
  const activeParent = activeGroup ? runById.get(activeGroup.id) : undefined;
  const domainAgent = (run: RunRecord | undefined) => {
    const a = run?.steps.find((s) => s.name === 'domain')?.agent;
    return a?.model ? [shortModel(a.model), a.effort].filter(Boolean).join(' · ') : null;
  };
  // Setup ahead of the turn does not change the active family, phase, or order.
  const turnOrder = new Map([...r.groups].sort((a, b) => a.order - b.order)
    .flatMap((group) => group.runs).map((name, index) => [name, index]));
  const preparing = r.runs.flatMap((run) => {
    const attempt = run.lifecycle?.preparations?.at(-1);
    const state = attempt?.state ?? null;
    if (run.state !== 'queued' && !attempt?.draining) return [];
    if (state === 'consumed' || (!state && run.settings.earlySetup !== 'yes')) return [];
    return [{ name: run.id, title: run.title, state, ...(attempt?.draining ? { draining: true } : {}) }];
  }).sort((a, b) => (turnOrder.get(a.name) ?? Infinity) - (turnOrder.get(b.name) ?? Infinity)
      || a.name.localeCompare(b.name));
  const queueDoc: QueueDoc = {
    v,
    ...(r.queue.earlySetup ? { earlySetup: r.queue.earlySetup } : {}),
    ...(preparing.length ? { preparing } : {}),
    asOf: r.source.at,
    hold: r.queue.hold,
    active: activeGroup
      ? {
          ...familyRow(activeGroup),
          since: r.queue.turn.since ?? activeGroup.since,
          document: docFor(activeGroup.id)?.id ?? null,
          round: activeGroup.rounds.at(-1)?.round ?? null,
          agent: domainAgent(activeParent),
          members: membersOf(activeGroup),
        }
      : null,
    waiting: r.groups
      .filter((g) => g.id !== activeGroup?.id && g.state !== 'done')
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .map(familyRow),
    startable: queuedRuns.length,
    kinds: Object.entries(r.queue.kinds)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, k]) => ({ id, about: firstSentence(k.for) }))
      .filter((k) => k.about),
  };
  docs.set('queue', queueDoc);
  const portfolio = buildPortfolio(r, cKeys);
  docs.set('portfolio', portfolio);

  const sortedRuns = [...r.runs].sort((a, b) => a.id.localeCompare(b.id));
  for (const d of [...r.documents].sort((a, b) => a.id.localeCompare(b.id))) {
    const run = sortedRuns.find((x) => x.document === d.id);
    const group = run?.group ? groupById.get(run.group) : groupById.get(d.id.replace(/-brief$/, ''));
    const members = group ? membersOf(group) : [];
    const cohort: MemberRow[] = d.cohort.length
      ? d.cohort.map((c) => {
          const m = members.find((x) => x.slot === c.position.toUpperCase());
          return m ? { ...m, label: shortPr(c.label), title: c.title, url: c.url } : memberRow(c.position, undefined, shortPr(c.label), c.title, c.url);
        })
      : [];
    const status =
      run?.state === 'archived' ? 'Archived'
      : run?.state === 'done' ? 'Done'
      : run?.state === 'removed' ? 'Withdrawn'
      : group && group.id === r.queue.turn.group ? 'Has the turn'
      : run?.state === 'running' ? 'Running'
      : run?.state === 'queued' ? 'Waiting its turn'
      : run?.state === 'set-aside' ? 'Set aside'
      : 'Not queued';
    const brief: BriefDoc = {
      v,
      name: d.id,
      title: d.title,
      byline: d.byline,
      lead: d.lead,
      sections: d.sections.filter((s) => s.level === 2).map((s) => ({ heading: s.heading, words: s.words })),
      words: d.words,
      url: d.url,
      status: {
        label: status,
        since: status === 'Has the turn' ? r.queue.turn.since : null,
        started: cohort.filter((m) => m.stands !== 'waiting').length,
        total: cohort.length,
        agent: domainAgent(run),
      },
      family: group?.id ?? run?.group ?? null,
      cohort,
    };
    docs.set(`briefs/${d.id}`, brief);
  }

  for (const run of r.runs) {
    if (run.state === 'removed') continue;
    const group = run.group ? groupById.get(run.group) : undefined;
    const parentRun = run.member ? runById.get(run.member.parent) : undefined;
    const parentGroup = run.member ? groupById.get(run.member.parent) ?? group : undefined;
    const members = parentGroup ? membersOf(parentGroup) : [];
    const sessionFor = (step: string) =>
      r.sessions
        .filter((s) => s.work.some((w) => w.run === run.id && w.step === step))
        .sort((a, b) => (b.started ?? '').localeCompare(a.started ?? '') || a.id.localeCompare(b.id))[0]?.id ?? null;
    const caseDoc: CaseDoc = {
      v,
      run: run.id,
      ...(run.briefPending ? { briefPending: true } : {}),
      title: run.title,
      kind: run.kind,
      workflow: run.member ? 'Proof Workflow, for one merged pull request' : run.kind === 'pull-requests' ? 'Proof Workflow' : 'Brief Workflow',
      family: run.group,
      slot: run.member ? run.member.position.split('-')[0]!.toUpperCase() : null,
      position: run.member?.position ?? null,
      roundSize: parentGroup?.rounds.at(-1)?.members.length ?? null,
      steps: run.steps.map((s) => ({ name: s.name, state: s.state })),
      progress: run.progress,
      agents: run.steps
        .filter((s) => s.agent && s.state !== 'skipped')
        .map((s) => ({ step: s.name, client: s.agent!.client, model: s.agent!.model, effort: s.agent!.effort, session: sessionFor(s.name) })),
      settings: caseSettings(run),
      factory: factoryRules(r, text),
      parent: parentGroup
        ? {
            run: parentGroup.id,
            title: docFor(parentGroup.id)?.title ?? parentRun?.title ?? parentGroup.id,
            since: parentGroup.since,
            summary: docFor(parentGroup.id)?.lead[0] ?? null,
            counts: {
              cases: members.length,
              inDomain: members.filter((m) => m.steps.domain === 'running').length,
              waiting: members.filter((m) => m.stands === 'waiting').length,
              setAside: members.filter((m) => m.stands === 'set-aside').length,
            },
            members,
          }
        : null,
    };
    docs.set(`cases/${run.id}`, caseDoc);
  }

  // ---- prompts, highlights ---------------------------------------------------------------------------
  let prompts: PromptsDoc['prompts'] = [];
  try {
    prompts = JSON.parse(text('prompts.list', '[]'));
  } catch {
    prompts = [];
  }
  docs.set('prompts', { v, prompts } satisfies PromptsDoc);

  const byProject = new Map<string, number>();
  for (const f of confirmed) byProject.set(f.project.name, (byProject.get(f.project.name) ?? 0) + 1);
  const top = [...byProject.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const osProjects = new Set(pullRequests.map((c) => c.project.id)).size;
  const slides: HighlightsDoc['slides'] = [];
  if (confirmed.length) {
    slides.push({ label: 'OPEN-SOURCE ISSUES FOUND · ALL TIME', num: confirmed.length, text: 'Confirmed in pull requests to major Java projects', href: '/issues', short: 'all issues' });
  }
  if (top) {
    const key = keyOf(confirmed.find((f) => f.project.name === top[0])!.project.id);
    slides.push({ label: `${top[0].toUpperCase()} · ISSUES FOUND`, num: top[1], text: `Confirmed in pull requests to ${top[0]}`, href: `/issues?project=${key}`, short: top[0] });
  }
  slides.push({ label: 'PULL REQUESTS · ALL TIME', num: pullRequests.length, text: `Pull requests checked in ${osProjects} open-source Java projects`, href: '/proofs/projects?source=pull-requests', short: 'pull requests' });
  docs.set('highlights', { v, slides } satisfies HighlightsDoc);

  // ---- featured proof, home, browse ------------------------------------------------------------------
  const featured = resolveFeaturedProof(rows, changeById, text);
  const recentForHome = rows
    .filter((row) => hasClaims(row.outcomes) && row.key !== featured?.changeKey && row.src === 'os')
    .slice(0, 5)
    .map((row) => ({
      key: row.key,
      id: row.id,
      project: row.project,
      name: row.name,
      owner: row.owner,
      ref: row.ref,
      title: row.title,
      date: row.date,
      outcomes: row.outcomes,
      claims: totalClaims(row.outcomes),
      issues: row.issues,
      src: row.src,
      isPr: row.isPr,
    }));
  docs.set('home', { v, featured, recent: recentForHome } satisfies HomeDoc);

  const trendsDoc = docs.get('trends') as TrendsDoc;
  const seriesLast7 = (k: Series['key']) => trendsDoc.series.find((s) => s.key === k)?.last7 ?? 0;
  const browseChanges: BrowseChange[] = rows.map((row) => {
    const rawChange = changeById.get(row.id);
    const claims: BrowseClaim[] = (rawChange?.claims ?? []).map((cl) => ({
      id: cl.id,
      ...(cl.role ? { role: cl.role } : {}),
      statement: cl.statement,
      outcome: (['established', 'observed', 'refuted', 'open'].includes(cl.outcome) ? cl.outcome : 'open') as OutcomeKey,
      ...(cl.revisions ? { revisions: cl.revisions } : {}),
      ...(cl.fromTitle ? { fromTitle: true as const } : {}),
    }));
    return {
      key: row.key,
      id: row.id,
      src: row.src,
      isPr: row.isPr,
      project: row.project,
      name: row.name,
      owner: row.owner,
      ref: row.ref,
      title: row.title,
      summary: row.summary,
      assessments: row.assessments,
      path: row.path,
      href: row.href,
      date: row.date,
      outcomes: row.outcomes,
      issues: row.issues,
      missed: row.missed,
      claims,
    };
  });
  const browseDoc: BrowseDoc = {
    v,
    tenant: tenant.id,
    asOf: r.source.at,
    started,
    sourceSha: r.source.sha,
    repository: tenant.repository.url,
    periods: windows,
    summaries: browseSummaries,
    proofs: browseProofs,
    trends: {
      from: trendsDoc.from,
      to: trendsDoc.to,
      commitsLast7: seriesLast7('commits'),
      modelCallsLast7: seriesLast7('modelCalls'),
      tokensInLast7: seriesLast7('tokensIn'),
      tokensOutLast7: seriesLast7('tokensOut'),
    },
    queue: {
      queued: queueDoc.startable,
      families: (queueDoc.active ? 1 : 0) + queueDoc.waiting.length,
      activeTitle: queueDoc.active?.title ?? queueDoc.active?.id ?? null,
      asOf: queueDoc.asOf,
    },
    featured,
    changes: browseChanges,
  };
  docs.set('browse', browseDoc);

  // ---- sessions, recent ------------------------------------------------------------------------------
  const recentCut = addDays(lastDay, -7);
  for (const s of r.sessions) {
    const recent = s.status === 'running' || (dayOf(s.ended) ?? '') >= recentCut;
    if (!recent || !s.work.length) continue;
    docs.set(`sessions/${s.id}`, {
      v,
      id: s.id,
      title: s.title,
      client: s.client,
      models: s.models,
      efforts: s.efforts,
      started: s.started,
      ended: s.ended,
      tokensIn: tokensIn(s.usage),
      tokensOut: s.usage.output,
      peakContextTokens: s.peakContextTokens,
      work: s.work,
      ...(s.archiveState !== undefined ? { archiveState: s.archiveState } : {}),
      // Never embed archive URLs into immutable public documents; resolved on demand via /live/trace/<id>.
      logUrl: null,
    } satisfies SessionDoc);
  }
  const ended = r.sessions
    .filter((s) => s.ended && s.work.length)
    .sort((a, b) => (b.ended ?? '').localeCompare(a.ended ?? '') || a.id.localeCompare(b.id))
    .slice(0, 5);
  const recentDoc: RecentDoc = {
    v,
    sessions: ended.map((s) => {
      const w = s.work.at(-1)!;
      return { id: s.id, run: w.run, step: w.step, label: runById.get(w.run)?.title ?? w.run, ended: s.ended };
    }),
    jobs: [...r.jobs]
      .sort(
        (a, b) =>
          (b.finishedAt ?? b.startedAt ?? b.submittedAt ?? '').localeCompare(a.finishedAt ?? a.startedAt ?? a.submittedAt ?? '') ||
          a.id.localeCompare(b.id),
      )
      .slice(0, 10)
      .map((j) => ({
        id: j.id,
        kind: j.kind,
        subject: j.subject,
        status: j.status,
        at: j.finishedAt ?? j.startedAt ?? j.submittedAt,
        ...(j.executionStatus !== undefined ? { executionStatus: j.executionStatus } : {}),
        ...(j.fulfillmentStatus !== undefined ? { fulfillmentStatus: j.fulfillmentStatus } : {}),
        // A producer can fall back to a free-text job summary here. The public
        // recent list needs only the execution and fulfillment statuses.
        ...(j.derived !== undefined ? { derived: j.derived } : {}),
      })),
  };
  docs.set('recent', recentDoc);

  // ---- viewer v1 (single public SPA projection; narrow allowlist, no snapshot ID embedded) -----------
  const viewerSummaries = {} as Record<Period, SummaryDoc>;
  const viewerProofs = {} as Record<Period, ProofsDoc>;
  for (const p of PERIODS) {
    viewerSummaries[p] = docs.get(`summary/${p}`) as SummaryDoc;
    viewerProofs[p] = docs.get(`proofs/${p}`) as ProofsDoc;
  }
  const regressionDetails: Record<string, RegressionDoc> = {};
  for (const f of confirmed) {
    const rd = docs.get(`regressions/${f.id}`) as RegressionDoc | undefined;
    if (rd) regressionDetails[f.id] = rd;
  }
  const viewerBriefs: Record<string, ViewerBriefDoc> = {};
  for (const d of [...r.documents].sort((a, b) => a.id.localeCompare(b.id))) {
    const bd = docs.get(`briefs/${d.id}`) as BriefDoc | undefined;
    if (bd) viewerBriefs[d.id] = { ...bd, hasCase: docs.has(`cases/${d.id}`) };
  }
  const viewerDoc: ViewerDocV1 = {
    v,
    schema: VIEWER_SCHEMA,
    tenant: tenant.id,
    meta,
    copy: (docs.get('copy') as CopyDoc).blocks,
    home: { featured, recent: recentForHome },
    summaries: viewerSummaries,
    proofs: viewerProofs,
    changes: browseChanges,
    projectLabels: (docs.get('reviews') as ReviewsDoc).projects,
    projects: projectRows,
    regressions: docs.get('regressions') as RegressionsDoc,
    regressionDetails,
    trends: trendsDoc,
    queue: queueDoc,
    recent: recentDoc,
    prompts,
    briefs: viewerBriefs,
    portfolio,
  };
  docs.set('viewer', viewerDoc);

  return docs;
}

function memberRow(slot: string, run: RunRecord | undefined, label: string, title: string | null, url: string | null): MemberRow {
  const st = (name: string): StepState => run?.steps.find((s) => s.name === name)?.state ?? 'waiting';
  const steps = { generate: st('generate'), setup: st('setup'), domain: st('domain'), land: st('land') };
  const stands: MemberRow['stands'] =
    run?.state === 'archived' ? 'archived'
    : run?.state === 'set-aside' ? 'set-aside'
    : run?.state === 'done' ? 'done'
    : Object.values(steps).some((s) => s === 'running') ? 'running'
    : 'waiting';
  return { slot, run: run?.id ?? null, label, title, url, steps, stands, ...(run?.briefPending ? { briefPending: true } : {}), note: run?.setAside ?? null };
}

function shortPr(label: string): string {
  return label.replace(/^(Apache|Eclipse)\s+/, '');
}

/** "claude-fable-5-2" → "fable-5-2": the designs drop the vendor prefix. */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, '');
}

function caseSettings(run: RunRecord): Array<{ label: string; value: string }> {
  const s = run.settings;
  const out: Array<{ label: string; value: string }> = [];
  const agent = (step: string) => {
    const a = run.steps.find((x) => x.name === step)?.agent;
    return a?.model ? [a.client, shortModel(a.model), a.effort].filter(Boolean).join(' · ') : null;
  };
  if (s.proofMode) out.push({ label: 'Proof mode', value: s.proofMode === 'as-briefed' ? 'As briefed' : s.proofMode });
  const gen = agent('generate');
  if (gen) out.push({ label: 'Brief writing', value: gen });
  const setup = agent('setup');
  if (setup) out.push({ label: 'Setup', value: setup });
  const dom = agent('domain');
  if (dom) out.push({ label: 'Domain', value: s.session === 'parent-fork' ? `${dom}, in a fork of the family’s proving session` : dom });
  if (s.openCases || s.forkLife) {
    out.push({ label: 'Proving session', value: [s.openCases ? `Keeps ${s.openCases} cases open at once` : null, s.forkLife ? `lasts as long as the ${s.forkLife}` : null].filter(Boolean).join(' and ') });
  }
  if (s.handover === 'compact' && s.handoverCompactAt) out.push({ label: 'Handover', value: `Before a step starts, a session past ${s.handoverCompactAt} tokens is compacted first` });
  if (s.memory) out.push({ label: 'Memory cap', value: `${s.memory} per run` });
  // Legacy settings may include executable prompts. They never belong in a public case.
  out.push({ label: 'Hold the queue after', value: s.hold === 'true' || s.holdAfter === 'true' ? 'Yes' : 'No' });
  return out;
}

function factoryRules(r: FactoryRecords, text: (k: string, f?: string) => string): Array<{ label: string; value: string }> {
  const l = r.queue.limits;
  const per = Object.entries(l.perStep).map(([k, n]) => `${k[0]!.toUpperCase()}${k.slice(1)} ${n}`).join(' · ');
  const rows: Array<{ label: string; value: string }> = [];
  rows.push({ label: 'Families', value: text('factory.rules.families', 'One family active at a time; at most one product brief runs') });
  if (per) rows.push({ label: 'Agents at once', value: `${per.replace(/ · (\w)/g, (_, c: string) => ` · ${c.toLowerCase()}`)}${l.sessions ? ` · ${l.sessions} sessions in all` : ''}` });
  rows.push({ label: 'Dispatcher', value: text('factory.rules.dispatcher', 'One serial dispatcher hands over every due step; each step starts in a session of its own') });
  if (l.mode) rows.push({ label: 'Landing', value: `${l.mode === 'pipeline' ? 'Pipeline assembly' : l.mode}, ${l.autoLand ? 'lands automatically' : 'lands by hand'}` });
  if (l.cpus) rows.push({ label: 'Machine', value: `${l.cpus} CPUs · ${l.memoryGiB} GB; each session ${l.sessionCPUs} CPUs · ${l.sessionGiB} GB` });
  return rows;
}

// ---- snapshots -------------------------------------------------------------------------------------

export interface BuiltSnapshot {
  snapshot: SnapshotDoc;
  /** Content hash → document. */
  blobs: Map<string, unknown>;
}

/** Hash every document and name the snapshot. Equal inputs give an equal id. */
export async function buildSnapshot(
  docs: Map<string, unknown>,
  ctx: {
    tenant: TenantManifest;
    tenantConfigSha256: string;
    adapter: { name: string; version: string };
    source: { seq: number; sha: string | null; at: string };
    epoch?: string | null;
    generation?: number;
  },
): Promise<BuiltSnapshot> {
  const documents: Record<string, string> = {};
  const blobs = new Map<string, unknown>();
  for (const [name, doc] of [...docs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const hash = await contentHash(doc);
    documents[name] = hash;
    blobs.set(hash, doc);
  }
  const id = await snapshotId({
    tenant: ctx.tenant.id,
    streamSeq: ctx.source.seq,
    sourceSha: ctx.source.sha,
    epoch: ctx.epoch,
    sourceAt: ctx.source.at,
    adapter: ctx.adapter,
    compiler: COMPILER,
    tenantConfigSha256: ctx.tenantConfigSha256,
    documents,
  });
  return {
    snapshot: {
      v: 1,
      id,
      tenant: ctx.tenant.id,
      ...(ctx.epoch ? { epoch: ctx.epoch } : {}),
      createdFrom: ctx.source,
      adapter: ctx.adapter,
      compiler: { ...COMPILER },
      documents,
    },
    blobs,
  };
}

/** The first sentence of a description: the factory's kind descriptions go on to settings history. */
function firstSentence(text: string): string {
  const t = text.trim();
  const m = /^(.+?[.!?])(\s|$)/s.exec(t);
  return (m ? m[1]! : t).trim();
}

interface FeaturedConfig {
  changeId: string;
  headline: string;
  question: string;
  lead?: string;
  summary: string;
  scopeTitle: string;
  scopeBody: string;
  diagramCaption?: string;
  diagramKind?: 'two-releases' | 'none';
  steps?: FeaturedProof['steps'];
}

/**
 * Resolve the featured proof by stable change ID from copy (`home.featured`), requiring actual
 * established claims. Falls back to the newest open-source change with an established claim and a
 * real title, never inferring a proof from an observation alone.
 */
function resolveFeaturedProof(
  rows: ReviewRow[],
  changeById: Map<string, ChangeRecord>,
  text: (key: string, fallback?: string) => string,
): FeaturedProof | null {
  let cfg: FeaturedConfig | null = null;
  const raw = text('home.featured');
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<FeaturedConfig>;
      if (parsed && typeof parsed.changeId === 'string') cfg = parsed as FeaturedConfig;
    } catch {
      cfg = null;
    }
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (cfg) {
    const match = byId.get(cfg.changeId);
    if (match && (match.outcomes.established ?? 0) > 0) {
      return {
        changeKey: match.key,
        changeId: match.id,
        project: match.project,
        name: match.name,
        owner: match.owner,
        ref: match.ref,
        date: match.date,
        headline: cfg.headline,
        question: cfg.question,
        ...(cfg.lead ? { lead: cfg.lead } : {}),
        summary: cfg.summary,
        scopeTitle: cfg.scopeTitle,
        scopeBody: cfg.scopeBody,
        diagramCaption: cfg.diagramCaption ?? '',
        diagramKind: cfg.diagramKind ?? 'none',
        steps: cfg.steps ?? [],
        outcomes: match.outcomes,
        totalClaims: totalClaims(match.outcomes),
        href: match.href,
      };
    }
  }
  const fallback =
    rows.find((r) => r.src === 'os' && (r.outcomes.established ?? 0) > 0 && r.title.trim().length > 0)
    ?? rows.find((r) => (r.outcomes.established ?? 0) > 0 && r.title.trim().length > 0);
  if (!fallback) return null;
  const rawChange = changeById.get(fallback.id);
  const estClaim = rawChange?.claims.find((c) => c.outcome === 'established');
  const est = fallback.outcomes.established ?? 0;
  const tot = totalClaims(fallback.outcomes);
  return {
    changeKey: fallback.key,
    changeId: fallback.id,
    project: fallback.project,
    name: fallback.name,
    owner: fallback.owner,
    ref: fallback.ref,
    date: fallback.date,
    headline: fallback.title,
    question: fallback.title,
    summary: estClaim?.statement ?? fallback.summary ?? fallback.title,
    scopeTitle: 'Scope of this result',
    scopeBody: `${est} established ${est === 1 ? 'claim' : 'claims'} out of ${tot} total ${tot === 1 ? 'claim' : 'claims'} assessed on this change.`,
    diagramCaption: '',
    diagramKind: 'none',
    steps: [],
    outcomes: fallback.outcomes,
    totalClaims: tot,
    href: fallback.href,
  };
}
