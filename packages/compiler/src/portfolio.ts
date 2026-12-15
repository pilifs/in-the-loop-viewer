import {
  isPublicSetting,
  type BriefHistory,
  type BriefLifecycle,
  type FactoryRecords,
  type PortfolioDoc,
  type RunRecord,
} from '@loop/contract';

/** Public observations only. The same session or leg can span several runs. Never
 * assign its entire lifetime or bill to any one brief. */
function publishedHistory(lc: BriefLifecycle, jobs: Set<string>): BriefLifecycle {
  const { submitted, admission, project, workflow, outcome, review, history, watcherInterventions } = lc;
  return {
    v: 1,
    submitted,
    admission,
    project,
    workflow,
    outcome,
    review,
    history,
    watcherInterventions,
    preparations: lc.preparations?.map((p) => ({
      state: p.state,
      run: p.run,
      started: p.started,
      readyAt: p.readyAt,
      foregroundAt: p.foregroundAt,
      consumedAt: p.consumedAt,
      blockedAt: p.blockedAt,
      invalidatedAt: p.invalidatedAt,
      cancelledAt: p.cancelledAt,
      draining: p.draining,
    })),
    stages: lc.stages.map(({ at, step, source }) => ({ at, step, source })),
    executions: lc.executions.map((e) => ({
      phase: e.phase,
      run: e.run,
      leg: e.leg,
      started: e.started,
      ended: e.ended,
      status: e.status,
      model: e.model,
      client: e.client,
      effort: e.effort,
      settingsSource: e.settingsSource,
      timeSource: e.timeSource,
      waiting: e.waiting,
      waitingMs: e.waitingMs,
      jobs: e.jobs.filter((id) => jobs.has(id)),
      usd: e.costSource === 'unknown' ? null : e.usd,
      costSource: e.costSource,
    })),
  };
}

function add<T>(store: Map<string, T[]>, id: string, row: T) {
  if (!store.has(id)) store.set(id, []);
  store.get(id)!.push(row);
}

function observed(run: RunRecord) {
  if (run.state !== 'running') return run.state;
  const state = run.observedState;
  return state && /^[a-z][a-z0-9-]{0,60}$/.test(state) ? state : 'unknown';
}

export function buildPortfolio(r: FactoryRecords, changeKeys: Map<string, string>): PortfolioDoc {
  // Public cohort URLs establish which changes the brief discusses. They do
  // not establish which execution produced an assessment of that change.
  const documents = new Map(r.documents.map((d) => [d.id, d]));
  const byUrl = new Map<string, BriefHistory['relatedChanges']>();
  for (const c of r.coverage?.change === 'unavailable' ? [] : r.changes) {
    const key = changeKeys.get(c.id);
    if (!key || !c.isPr || !c.ref.url) continue;
    add(byUrl, c.ref.url, { key, label: c.project.name + ' ' + c.ref.label, outcomes: c.outcomes });
  }

  // A reused run key cannot establish a job or landing association.
  const owners = new Map<string, string | null>();
  const jobOwners = new Map<string, string | null>();
  for (const run of r.runs) {
    const names = new Set([...(run.runNames ?? []), ...(run.lifecycle?.executions.map((e) => e.run) ?? [])]);
    for (const name of names) owners.set(name, owners.has(name) ? null : run.id);
    for (const id of new Set(run.lifecycle?.executions.flatMap((e) => e.jobs))) {
      jobOwners.set(id, jobOwners.has(id) ? null : run.id);
    }
  }

  // Job submissions carry either the named run or its systemd loop scope.
  // A literal run can itself start with "single-". If the two interpretations
  // disagree, neither may claim the job. Landings always use exact run names.
  const jobRunOwner = (name: string) => {
    const exact = owners.get(name);
    if (!name.startsWith('single-')) return exact;
    const scoped = owners.get(name.slice('single-'.length));
    if (exact === undefined) return scoped;
    return scoped === undefined || scoped === exact ? exact : null;
  };

  // Index each public input once. An explicit conflicting run association takes
  // precedence over a leg's job list, even if the target is absent.
  const jobsByEntry = new Map<string, BriefHistory['jobs']>();
  for (const job of r.coverage?.job === 'unavailable' ? [] : r.jobs) {
    const owner = job.run ? jobRunOwner(job.run) : jobOwners.get(job.id);
    if (!owner) continue;
    const execution = job.executionStatus ?? job.status;
    const status =
      /^(?:passed|failed|error|running|cancelled|canceled|skipped|blocked|waiting)$/.test(execution) ||
      job.executionStatus === 'queued'
        ? execution
        : 'unknown';
    const fulfillment = job.fulfillmentStatus;
    add(jobsByEntry, owner, {
      id: job.id,
      kind: job.kind,
      status,
      fulfillment: fulfillment && ['fulfilled', 'unfulfilled', 'undetermined'].includes(fulfillment) ? fulfillment : null,
    });
  }
  const landingsByEntry = new Map<string, BriefHistory['landings']>();
  for (const { run, step, outcome, at } of r.coverage?.landing === 'unavailable' ? [] : r.landings) {
    const owner = owners.get(run);
    if (owner) add(landingsByEntry, owner, { run, step, outcome, at });
  }
  const sessions = new Map<string, number>();
  const phases = new Map<string, Map<string, number>>();
  for (const session of r.coverage?.session === 'unavailable' ? [] : r.sessions) {
    const assignments = new Map<string, Set<string>>();
    for (const { run, step } of session.work) {
      if (!assignments.has(run)) assignments.set(run, new Set());
      if (['generate', 'setup', 'domain', 'review', 'final'].includes(step)) assignments.get(run)!.add(step);
    }
    for (const [name, steps] of assignments) {
      sessions.set(name, (sessions.get(name) ?? 0) + 1);
      if (!phases.has(name)) phases.set(name, new Map());
      const counts = phases.get(name)!;
      for (const step of steps) counts.set(step, (counts.get(step) ?? 0) + 1);
    }
  }
  const entries = r.runs.map((run): BriefHistory => {
    const lc = run.lifecycle;
    const doc = run.document && !run.briefPending ? documents.get(run.document) : undefined;
    const urls = new Set(doc?.cohort.map((c) => c.url));
    const relatedChanges = [...urls]
      .flatMap((url) => (url ? (byUrl.get(url) ?? []) : []))
      .sort((a, b) => a.key.localeCompare(b.key));
    const jobs = (jobsByEntry.get(run.id) ?? []).sort((a, b) => a.id.localeCompare(b.id));
    const sessionsByPhase = [...(phases.get(run.id) ?? [])]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([phase, count]) => ({ phase, count }));
    const planned = Object.entries(run.settings)
      .filter(([k, v]) => isPublicSetting(k, v))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([setting, value]) => ({ setting, value: String(value) }));
    const models = new Set(
      planned
        .filter(
          (p) =>
            /^(?:model|generate|setup|review|(?:domain|generate|setup|review)\.model)$/.test(p.setting) && p.value !== 'none',
        )
        .map((p) => p.value),
    );
    for (const leg of lc?.executions ?? []) if (leg.model) models.add(leg.model);
    return {
      name: run.id,
      ...(run.publication && { publication: run.publication }),
      title: run.title,
      status: observed(run),
      family: run.group,
      document: !!run.document && !run.briefPending,
      added: run.added,
      ended: run.ended,
      workflow: lc?.workflow ?? run.kind,
      planned,
      models: [...models].sort(),
      progress: run.progress.filter((p) => /^[a-z][a-z0-9-]{0,60}$/.test(p)),
      sessions: sessions.get(run.id) ?? 0,
      sessionsByPhase,
      lifecycle: lc ? publishedHistory(lc, new Set(jobs.map((j) => j.id))) : null,
      jobs,
      relatedChanges,
      landings: (landingsByEntry.get(run.id) ?? []).sort(
        (a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.run.localeCompare(b.run),
      ),
    };
  });
  entries.sort((a, b) => (b.added ?? '').localeCompare(a.added ?? '') || a.name.localeCompare(b.name));
  return { v: 1, entries };
}
