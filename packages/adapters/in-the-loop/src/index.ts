/**
 * in-the-loop's adapter: raw stream → factory records v1. An anti-corruption layer: it never reads
 * in-the-loop's files, only the published stream, and it is the only code that knows its terms
 * (briefs, families, cases, reviews, examples, review candidates).
 */
import {
  isHex40, utf8ByteCompare,
  type ActivityRecord, type ArchiveState, type ChangeRecord, type CopyBlock, type CoverageMap, type DocumentRecord,
  type FactoryRecords, type FindingRecord, type GroupRecord, type JobRecord, type LandingRecord, type LiveStateRecord,
  type LogEventRecord, type ProjectRef, type QueueRecord, type RawState, type RunRecord, type SessionRecord,
  type StepRecord, type StepState, type TenantAdapter, type TenantManifest, type TraceLocation, type UsageRecord,
} from '@loop/contract';
import type {
  RawBrief, RawCase, RawChange, RawCommitDay, RawFamily, RawIssue, RawJob, RawLanding, RawLiveState, RawLogEvent, RawQueue, RawSession,
  RawSiteCopy, RawTraceArchive, RawUsageDay,
} from './raw.ts';
import { changeClaims, OUTCOMES, testsMissed } from './verdicts.ts';

export const ADAPTER = { name: 'in-the-loop', version: '2.2.0' } as const;

function all<T>(raw: RawState, type: string): T[] {
  const m = raw.get(type);
  if (!m) return [];
  return [...m.entries()].sort(([a], [b]) => utf8ByteCompare(a, b)).map(([, v]) => v as T);
}
function one<T>(raw: RawState, type: string): T | undefined {
  return all<T>(raw, type)[0];
}

export function pinnedLinks(t: TenantManifest, sha: string | null): TenantManifest['links'] {
  if (!sha || !isHex40(sha)) return t.links;
  const repo = t.repository.url.replace(/\/$/, '');
  return {
    blobBase: `${repo}/blob/${sha}/`,
    treeBase: `${repo}/tree/${sha}/`,
    traces: `${repo}/tree/${sha}/llm-dlc/traces`,
    data: t.links.data,
  };
}

// ---- projects and references -------------------------------------------------------------------------

/** Mock projects behind synthetic changes: the subject system, or the small fixtures without one. */
const SMALL_FIXTURES = 'Small fixtures';
const SYNTHETIC_SYSTEMS = new Set(['Box Office', 'Quorum', 'Crosscut', 'Mica', 'Shop', 'Deliveries']);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function projectOf(c: RawChange): ProjectRef {
  if (c.origin === 'constructed') {
    const name = c.system && SYNTHETIC_SYSTEMS.has(c.system) ? c.system : SMALL_FIXTURES;
    return { id: `synthetic/${slug(name)}`, name, owner: null, url: null };
  }
  if (c.upstream) {
    return {
      id: `github.com/${c.upstream.org.toLowerCase()}/${c.upstream.repo.toLowerCase()}`,
      name: c.upstream.repo,
      owner: c.upstream.org,
      url: c.upstream.repository,
    };
  }
  const name = c.system ?? 'Unknown project';
  return { id: `other/${slug(name)}`, name, owner: null, url: null };
}

function refOf(c: RawChange): ChangeRecord['ref'] {
  if (c.upstream?.kind === 'pull-request') return { label: `#${c.upstream.number}`, number: c.upstream.number, url: c.upstream.url };
  if (c.upstream?.kind === 'commit') return { label: `@${(c.upstream.commit ?? '').slice(0, 7)}`, number: null, url: c.upstream.url };
  const ex = c.examples[0];
  const n = ex ? Number(ex.id) : NaN;
  return { label: ex ? `#${ex.id.replace(/^0+(?=\d)/, '')}` : c.id, number: Number.isFinite(n) ? n : null, url: null };
}

/** The folder a reader opens for a change's evidence. */
function recordPath(c: RawChange): string {
  if (c.reviews.length && c.upstream?.number) {
    const first = c.reviews[0]!.path.split('/');
    // verification/projects/<org>/<repo>/<pr>/<pair>
    return first.slice(0, 5).join('/');
  }
  return c.examples[0]?.path ?? c.reviews[0]?.path ?? '';
}

// ---- runs ------------------------------------------------------------------------------------------

const STEPS = ['generate', 'setup', 'domain', 'land'] as const;

function effectiveSettings(c: RawCase, q: RawQueue | undefined): Record<string, string> {
  const base = (c.kind && q?.kinds[c.kind]?.settings) || {};
  const effective = { ...base, ...c.settings };
  // Preparation is an explicit choice per brief, never a kind default.
  if (!Object.hasOwn(c.settings, 'earlySetup')) delete effective.earlySetup;
  return effective;
}

/** The agent for each step, from the run's settings in in-the-loop's names. */
export function stepAgents(s: Record<string, string>): Record<'generate' | 'setup' | 'domain', StepRecord['agent']> {
  const v = (k: string) => (s[k] && s[k] !== 'none' ? s[k]! : null);
  return {
    generate: v('generate') ? { client: v('generateClient'), model: v('generate'), effort: v('generateEffort') } : null,
    setup: v('setup') ? { client: v('setupClient') ?? 'claude', model: v('setup'), effort: v('setupEffort') } : null,
    domain: { client: v('client'), model: v('model'), effort: v('effort') },
  };
}

function stepStates(c: RawCase, settings: Record<string, string>): StepRecord[] {
  const done = new Set(c.done);
  const agents = stepAgents(settings);
  const skippedGenerate = settings.generate === 'none' || (!c.runs.generate && !done.has('generate-land') && !done.has('generate-start'));
  const skippedSetup = settings.setup === 'none' && !done.has('setup-land');
  const finished = c.state === 'done';
  const state: Record<(typeof STEPS)[number], StepState> = {
    generate: skippedGenerate ? 'skipped' : done.has('generate-land') || finished ? 'done' : c.state === 'generate' ? 'running' : 'waiting',
    setup: skippedSetup ? 'skipped' : done.has('setup-land') || finished ? 'done' : c.state === 'setup' ? 'running' : 'waiting',
    domain: done.has('domain-land') || finished ? 'done' : c.state === 'domain' || done.has('domain-start') ? 'running' : 'waiting',
    land: done.has('domain-land') || finished ? 'done' : c.state === 'land' ? 'running' : 'waiting',
  };
  if (c.state === 'archived') {
    return STEPS.map((name) => ({
      name, state: state[name] === 'done' || state[name] === 'skipped' ? state[name] : 'archived',
      agent: name === 'land' ? null : agents[name],
    }));
  }
  // The first waiting step after the last done one is next, when nothing runs.
  if (c.state !== 'done' && c.state !== 'removed' && !STEPS.some((s) => state[s] === 'running')) {
    const nxt = STEPS.find((s) => state[s] === 'waiting');
    if (nxt) state[nxt] = 'next';
  }
  return STEPS.map((name) => ({ name, state: state[name], agent: name === 'land' ? null : agents[name] }));
}

function runOf(c: RawCase, q: RawQueue | undefined, briefs: Map<string, RawBrief>): RunRecord {
  const settings = effectiveSettings(c, q);
  const named = briefs.get(c.name);
  const brief = c.brief && named?.path !== c.brief ? undefined : named;
  const setAside = c.state === 'archived' ? null : c.deadLetter ? 'set aside after a failed step' : c.flagged && c.state !== 'done' ? c.flagged : null;
  const state: RunRecord['state'] =
    c.state === 'archived' ? 'archived' : setAside ? 'set-aside' : c.state === 'done' ? 'done' : c.state === 'removed' ? 'removed' : c.state === 'queued' ? 'queued' : 'running';
  return {
    id: c.name,
    kind: c.kind,
    title: brief?.title ?? c.name,
    group: c.family,
    state,
    steps: stepStates(c, settings),
    progress: c.done,
    runNames: Object.values(c.runs),
    observedState: c.state,
    ...(c.lifecycle ? { lifecycle: c.lifecycle } : {}),
    added: c.added,
    ended: c.ended,
    member: c.member ? { parent: c.member.parent, position: c.member.position } : null,
    document: brief?.name ?? null,
    ...(c.brief && !brief ? { briefPending: true } : {}),
    settings,
    setAside,
  };
}

// ---- the adapter -------------------------------------------------------------------------------------

function toRecords(
  raw: RawState,
  ctx: { tenant: TenantManifest; source: { sha: string | null; seq: number; at: string }; coverage?: CoverageMap },
): FactoryRecords {
  const t = ctx.tenant;
  const links = pinnedLinks(t, ctx.source.sha);
  const copy: Record<string, CopyBlock> = {};
  for (const c of all<RawSiteCopy>(raw, 'site-copy')) {
    if (Object.hasOwn(copy, `${c.page}.${c.slot}`)) throw new Error('Duplicate copy slot');
    copy[`${c.page}.${c.slot}`] = { format: c.format, text: c.text, origin: c.origin, ...(c.draft ? { draft: true as const } : {}) };
  }

  const archive = one<RawTraceArchive>(raw, 'trace-archive');
  const traceIndex: Record<string, TraceLocation> = {};
  const sessions: SessionRecord[] = all<RawSession>(raw, 'session').map((s) => {
    const archiveState: ArchiveState = s.archiveState ?? 'unknown';
    const verifiedPublicUrl = archiveState === 'available' && typeof s.publicUrl === 'string' && s.publicUrl ? s.publicUrl : null;
    if (s.archiveState !== undefined || s.publicUrl !== undefined) {
      traceIndex[s.id] = { archiveState, publicUrl: verifiedPublicUrl };
    }
    return {
      id: s.id,
      title: s.title,
      client: s.client,
      models: s.models,
      efforts: s.efforts,
      started: s.started,
      ended: s.ended,
      status: s.ended && s.status !== 'open' && s.status !== 'running' ? 'ended' : s.status === 'open' || s.status === 'running' ? 'running' : 'unknown',
      usage: { apiCalls: s.apiCalls, toolCalls: s.toolCalls, input: s.tokens.input, output: s.tokens.output, cacheRead: s.tokens.cacheRead, cacheWrite: s.tokens.cacheWrite },
      peakContextTokens: s.peakContextTokens,
      commits: s.commits,
      forkOf: s.queue?.parent ?? null,
      work: (s.queue?.worked ?? []).map((w) => ({ run: w.entry, step: w.phase, started: w.started })),
      ...(s.archiveState !== undefined ? { archiveState } : {}),
      // Never construct archive URLs or embed publicUrl into immutable public documents.
      log: s.log ? { lines: s.log.lines, gzipBytes: s.log.gzipBytes, url: null } : null,
    };
  });

  const usage: UsageRecord[] = all<RawUsageDay>(raw, 'usage-day').map((u) => ({
    day: u.date,
    model: u.model,
    effort: u.effort,
    apiCalls: u.apiCalls,
    toolCalls: u.toolCalls,
    input: u.tokens.input,
    output: u.tokens.output,
    cacheRead: u.tokens.cacheRead,
    cacheWrite: u.tokens.cacheWrite,
    exact: u.exact,
  }));
  const activity: ActivityRecord[] = all<RawCommitDay>(raw, 'commit-day').map((d) => ({ day: d.date, commits: d.commits, tracedCommits: d.traced }));

  // Findings first: a change counts its confirmed findings.
  const issues = all<RawIssue>(raw, 'issue');
  const findings: FindingRecord[] = issues.map((i) => findingOf(i, copy));
  const confirmedByChange = new Map<string, number>();
  for (const f of findings) if (f.status === 'confirmed' && f.change) confirmedByChange.set(f.change, (confirmedByChange.get(f.change) ?? 0) + 1);

  const changes: ChangeRecord[] = all<RawChange>(raw, 'change').map((c) => {
    const claims = changeClaims(c);
    const outcomes = Object.fromEntries(OUTCOMES.map((o) => [o, claims.filter((x) => x.outcome === o).length]));
    const path = recordPath(c);
    return {
      id: c.id,
      source: c.origin === 'constructed' ? 'synthetic' : 'open-source',
      isPr: c.origin === 'open-source' && c.upstream?.kind === 'pull-request',
      project: projectOf(c),
      ref: refOf(c),
      title: c.title,
      ...summaryOf(c),
      path,
      url: `${links.treeBase}${path}`,
      verifiedAt: c.verifiedAt,
      outcomes,
      claims: claims.map((x) => ({
        id: x.id,
        role: x.role,
        statement: x.statement,
        outcome: x.outcome,
        ...(x.revisions ? { revisions: x.revisions } : {}),
        ...(x.fromTitle ? { fromTitle: true as const } : {}),
      })),
      findings: confirmedByChange.get(c.id) ?? 0,
      testsMissed: testsMissed(c, claims),
    };
  });
  // Give each finding the project of its change.
  const changeById = new Map(changes.map((c) => [c.id, c]));
  for (const f of findings) {
    const c = f.change ? changeById.get(f.change) : undefined;
    if (c) f.project = c.project;
  }

  const q = one<RawQueue>(raw, 'queue');
  const cases = all<RawCase>(raw, 'case');
  const briefs = new Map(all<RawBrief>(raw, 'brief').map((b) => [b.name, b]));
  // A previous snapshot's row for the same name may survive an incomplete inventory.
  // A changed path invalidates it for both direct navigation and derived views.
  for (const c of cases) {
    if (c.brief && briefs.get(c.name)?.path !== c.brief) briefs.delete(c.name);
  }
  const runs = cases.map((c) => runOf(c, q, briefs));
  const groups: GroupRecord[] = all<RawFamily>(raw, 'family').map((f) => groupOf(f, briefs, runs));
  const queue: QueueRecord = q
    ? {
        ...(q.earlySetup ? { earlySetup: {
          maxEarlySetups: q.earlySetup.maxEarlySetups,
          maxPreparedAhead: q.earlySetup.maxPreparedAhead,
          paused: q.earlySetup.paused,
        }} : {}),
        limits: {
          perStep: Object.fromEntries((['generate', 'setup', 'domain'] as const).filter((k) => q.assembly[k] !== null).map((k) => [k, q.assembly[k]!])),
          sessions: q.assembly.sessions,
          cpus: q.assembly.cpus,
          memoryGiB: q.assembly.memoryGiB,
          sessionCPUs: q.assembly.sessionCPUs,
          sessionGiB: q.assembly.sessionGiB,
          autoLand: q.assembly.autoLand,
          mode: q.assembly.mode,
        },
        hold: q.hold,
        turn: { group: q.turn.family, since: q.turn.since, why: q.turn.why },
        landings: { n: q.landings.n, at: q.landings.at, run: q.landings.run },
        kinds: q.kinds,
      }
    : {
        limits: { perStep: {}, sessions: null, cpus: null, memoryGiB: null, sessionCPUs: null, sessionGiB: null, autoLand: false, mode: null },
        hold: null,
        turn: { group: null, since: null, why: null },
        landings: { n: 0, at: null, run: null },
        kinds: {},
      };

  const documents: DocumentRecord[] = [...briefs.values()].map((b) => {
    const [kind, date] = splitByline(b.byline);
    return {
      id: b.name,
      title: b.title,
      kind,
      date,
      byline: b.byline,
      lead: b.lead,
      sections: b.sections,
      words: b.words,
      url: `${links.blobBase}${b.path}`,
      cohort: b.cohort.map((r) => ({ position: r.case, label: r.prLabel, url: r.prUrl, title: r.title })),
    };
  });

  const jobs: JobRecord[] = all<RawJob>(raw, 'job').map(jobOf);
  const landings: LandingRecord[] = all<RawLanding>(raw, 'landing').map((l) => ({ run: l.run, at: l.closed ?? l.opened, outcome: l.outcome, step: l.stage }));

  return {
    v: 1,
    tenant: t.id,
    adapter: { ...ADAPTER },
    source: ctx.source,
    ...(ctx.coverage ? { coverage: ctx.coverage } : {}),
    ...(Object.keys(traceIndex).length ? { traceIndex } : {}),
    copy,
    sessions,
    usage,
    activity,
    changes,
    findings,
    runs,
    groups,
    queue,
    documents,
    jobs,
    landings,
    archive: { sessions: archive?.sessions ?? 0, gzipBytes: archive?.latestGzipBytes ?? 0, url: links.traces },
  };
}

function findingOf(i: RawIssue, copy: Record<string, CopyBlock>): FindingRecord {
  const kind: FindingRecord['kind'] = i.classification === 'left-in-place' ? 'pre-existing' : 'new';
  let status: FindingRecord['status'];
  if (i.publicStatus !== undefined) {
    // v2: only current, non-stale register entries count as confirmed.
    if (i.publicStatus === 'registered' && i.current === true) status = 'confirmed';
    else if (i.publicStatus === 'stale' || i.publicStatus === 'not-observed') status = 'dismissed';
    else if (i.publicStatus === 'registered') status = 'dismissed';
    else if (i.publicStatus === 'classified') {
      status = i.classification === 'regression' || i.classification === 'left-in-place' ? 'candidate' : 'dismissed';
    } else {
      status = 'candidate';
    }
  } else {
    status = i.classification === 'regression' || i.classification === 'left-in-place' ? 'confirmed' : i.classification ? 'dismissed' : 'candidate';
  }
  const authored = copy[`issues.${i.id}.title`]?.text;
  const project: ProjectRef = i.pr
    ? { id: `github.com/${i.pr.org.toLowerCase()}/${i.pr.repo.toLowerCase()}`, name: i.pr.repo, owner: i.pr.org, url: `https://github.com/${i.pr.org}/${i.pr.repo}` }
    : { id: 'unknown', name: 'Unknown project', owner: null, url: null };
  return {
    id: i.id,
    change: i.change,
    project,
    ref: i.pr ? { label: `#${i.pr.number}`, number: i.pr.number, url: i.pr.url } : { label: '', number: null, url: null },
    kind,
    status,
    section: i.section || null,
    title: authored ?? titleFrom(i.statement),
    statement: i.statement,
    before: i.observed.parent,
    after: i.observed.fix,
    confirmedAt: i.classifiedAt,
    why: i.why,
    links: { review: i.links.review, evidence: i.links.evidence, change: i.change, session: i.classifiedBySession },
  };
}

/**
 * What a change does: its examples' summaries, as paragraphs. Its reviews' summaries are titles of
 * separate assessments; they are listed when they say more than the change's own title.
 */
function summaryOf(c: RawChange): Pick<ChangeRecord, 'summary' | 'assessments'> {
  const paragraphs = c.examples.map((e) => e.summary.trim()).filter(Boolean);
  const seen = new Set([c.title.trim().toLowerCase()]);
  const assessments: string[] = [];
  for (const r of c.reviews) {
    const s = r.summary.trim();
    if (s && !seen.has(s.toLowerCase())) assessments.push(s);
    seen.add(s.toLowerCase());
  }
  return { summary: paragraphs.length ? paragraphs.join('\n\n') : null, assessments };
}

/** A title from a candidate's statement until someone writes one: its first sentence, kept short. */
export function titleFrom(statement: string): string {
  const first = statement.split(/(?<=[.!?])\s+/)[0] ?? statement;
  const t = first.replace(/\.$/, '');
  return t.length > 110 ? `${t.slice(0, 107).replace(/\s+\S*$/, '')}…` : t;
}

function groupOf(f: RawFamily, briefs: Map<string, RawBrief>, runs: RunRecord[]): GroupRecord {
  const parentBrief = briefs.get(f.name) ?? [...briefs.values()].find((b) => b.name === `${f.name}-brief`);
  return {
    id: f.name,
    order: f.order,
    state: f.state,
    since: f.since,
    why: f.why,
    runs: f.entries,
    rounds: f.rounds.map((r) => ({
      round: r.round,
      members: r.members.map((m) => {
        const slotLabel = m.position.split('-')[0]!.toUpperCase();
        const row = parentBrief?.cohort.find((c) => c.case.toUpperCase() === slotLabel);
        const run = m.entry ? runs.find((x) => x.id === m.entry || x.id === `${m.entry}-brief`) : undefined;
        return { slot: slotLabel, position: m.position, run: run?.id ?? m.entry, label: row ? shortPr(row.prLabel) : (m.entry ?? m.position) };
      }),
    })),
  };
}

/** "Apache Commons Pool #452" → "Commons Pool #452" (the designs drop the foundation's name). */
function shortPr(label: string): string {
  return label.replace(/^(Apache|Eclipse)\s+/, '');
}

function splitByline(byline: string | null): [string | null, string | null] {
  if (!byline) return [null, null];
  const parts = byline.split('·').map((s) => s.trim());
  const date = parts.find((p) => /\d{1,2} \w+ \d{4}/.test(p)) ?? null;
  const kind = parts.find((p) => p !== date) ?? null;
  let iso: string | null = null;
  if (date) {
    const d = new Date(`${date} UTC`);
    iso = Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  return [kind, iso];
}

function jobOf(j: RawJob): JobRecord {
  const rawStatus = j.status ?? j.executionStatus ?? null;
  const status: JobRecord['status'] =
    rawStatus === 'passed' ? 'passed' : rawStatus === 'failed' || rawStatus === 'error' ? 'failed' : rawStatus === 'running' ? 'running' : rawStatus ? 'other' : 'queued';
  return {
    id: j.id,
    title: j.title,
    kind: jobKind(j),
    subject: jobSubject(j),
    submittedAt: j.submittedAt,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    status,
    ...(j.executionStatus !== undefined ? { executionStatus: j.executionStatus } : {}),
    ...(j.fulfillmentStatus !== undefined ? { fulfillmentStatus: j.fulfillmentStatus } : {}),
    ...(j.conclusion !== undefined ? { conclusion: j.conclusion } : {}),
    ...(j.derived !== undefined ? { derived: j.derived } : {}),
    session: j.session,
    run: j.run,
  };
}

/** One word for a job: proof, build, test, setup, check. */
function jobKind(j: RawJob): string {
  const t = `${j.purpose ?? ''} ${j.capabilities.join(' ')} ${j.title}`.toLowerCase();
  if (/\bsetup\b/.test(t)) return 'setup';
  if (/\bproof|prove|jbmc|lean|kernel/.test(t)) return 'proof';
  if (/\bbuild\b/.test(t)) return 'build';
  if (/\btest|replay|rerun/.test(t)) return 'test';
  return 'check';
}

function jobSubject(j: RawJob): string {
  const pr = j.title.match(/([A-Za-z][\w.-]+)\s*#(\d+)/);
  if (pr) return `${pr[1]!.toLowerCase()} #${pr[2]}`;
  const ex = j.title.match(/example\s+(\d+)/i);
  if (ex) return `ex ${ex[1]}`;
  return j.title.length > 40 ? `${j.title.slice(0, 38).replace(/\s+\S*$/, '')}…` : j.title;
}

function toLive(type: string, data: unknown): { state?: LiveStateRecord; event?: LogEventRecord } | null {
  if (type === 'live-state') {
    const s = data as RawLiveState;
    return {
      state: {
        asOf: s.asOf,
        hold: s.hold,
        turn: { group: s.turn.family, since: s.turn.since },
        agents: s.running.map((r) => ({
          ...(r.streamId ? { streamId: r.streamId } : {}),
          step: r.phase,
          run: r.entry,
          session: r.session,
          client: r.client,
          model: r.model,
          effort: r.effort,
          since: r.since,
          headless: r.headless,
        })),
        queued: s.queued,
        queuedGroups: s.queuedFamilies,
        lastLanding: s.lastLanding,
        recentJobs: s.recentJobs,
      },
    };
  }
  if (type === 'log-event') {
    const e = data as RawLogEvent;
    return {
      event: {
        ...(e.streamId ? { streamId: e.streamId } : {}),
        session: e.session,
        seq: e.seq,
        at: e.at,
        kind: e.kind,
        who: e.who,
        text: e.text,
        tool: e.tool,
        arg: e.arg,
        step: e.step,
        headless: e.headless,
      },
    };
  }
  return null;
}

export const adapter: TenantAdapter = { name: ADAPTER.name, version: ADAPTER.version, toRecords, toLive };
export default adapter;
