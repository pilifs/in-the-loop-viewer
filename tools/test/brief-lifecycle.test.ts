import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  STREAM_SCHEMAS,
  StreamValidator,
  WIRE_SCHEMA_V2,
  WIRE_STREAM,
  canonicalPath,
  type BriefExecution,
  type BriefLifecycle,
  type MetaDoc,
  type PortfolioDoc,
  type Preparation,
  type QueueDoc,
  type RawState,
  type TenantManifest,
} from '../../packages/contract/src/index.ts';
import adapter from '../../packages/adapters/in-the-loop/src/index.ts';
import { compile } from '../../packages/compiler/src/index.ts';
import { preparationTiming, withdrawnWork } from '../../packages/client/src/screens/preparation.ts';
import { renderQueueContents } from '../../packages/client/src/screens/queue-brief.ts';
import {
  elapsed,
  filterPortfolio,
  renderHistory,
  renderPortfolio,
  throughput,
} from '../../packages/client/src/screens/portfolio.ts';

const tenant = JSON.parse(
  readFileSync(new URL('../../tenants/in-the-loop/tenant.json', import.meta.url), 'utf8'),
) as TenantManifest;
const at = '2026-12-14T23:59:00.000Z';
const ended = '2026-12-14T20:02:00-04:00';
const source = { seq: 1, sha: 'a'.repeat(40), at };
const entry = {
  name: 'demo',
  kind: 'proof',
  state: 'done',
  done: ['setup-start'],
  runs: { setup: 'demo-setup' },
  settings: { setup: 'plan', effort: 'high' },
  added: at,
  ended,
  family: 'demo',
  member: null,
  brief: 'briefs/accepted/demo.md',
  deadLetter: false,
  flagged: null,
};
const leg: BriefExecution = {
  phase: 'setup',
  run: 'demo-setup',
  leg: 1,
  started: at,
  ended,
  status: 'finished',
  timeSource: 'watch',
  client: 'codex',
  model: 'observed',
  effort: 'high',
  settingsSource: 'recorded',
  jobs: ['job-a', 'absent'],
  waiting: null,
  waitingMs: 3000,
  usd: 0.75,
  costSource: 'turns',
};
const history: BriefLifecycle = {
  v: 1,
  submitted: at,
  admission: 'auto',
  project: 'example/project',
  workflow: 'proof',
  outcome: 'done',
  review: 'waived',
  watcherInterventions: 0,
  history: 'partial',
  stages: [
    { step: 'submitted', at, source: 'queue' },
    { step: 'setup-start', at: null, source: 'queue' },
  ],
  executions: [leg, { ...leg, leg: 2, status: 'waiting', waitingMs: null, waiting: true, usd: 2.25, costSource: 'partial' }],
};
const prep: Preparation = {
  run: leg.run,
  state: 'consumed',
  started: at,
  readyAt: ended,
  foregroundAt: '2026-12-15T00:01:00Z',
  consumedAt: '2026-12-15T00:03:00Z',
  blockedAt: null,
  invalidatedAt: null,
  cancelledAt: null,
};
const url = (path: string) => new URL(path, 'https://viewer.invalid');

function fixture() {
  const job = {
    id: 'job-a',
    title: 'Setup',
    capabilities: [],
    run: 'demo-setup',
    session: null,
    status: 'passed',
    fulfillmentStatus: 'unfulfilled',
    conclusion: 'private-summary',
  };
  const state: RawState = new Map();
  state.set(
    'case',
    new Map<string, unknown>([
      [
        'demo',
        { ...entry, lifecycle: history, settings: { ...entry.settings, session: 'private-binding', prompt: 'private-note' } },
      ],
      ['legacy', { ...entry, name: 'legacy', runs: {}, state: 'archived' }],
    ]),
  );
  state.set(
    'job',
    new Map([
      ['job-a', job],
      ['job-b', { ...job, id: 'job-b', run: 'unrelated' }],
    ]),
  );
  state.set('landing', new Map([['demo-setup#one', { run: 'demo-setup', stage: 'setup', closed: ended, outcome: 'landed' }]]));
  state.set(
    'session',
    new Map([
      [
        'private-id',
        {
          id: 'private-id',
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          models: [],
          efforts: [],
          queue: { worked: ['setup', 'setup', 'domain', 'final', 'final'].map((phase) => ({ entry: 'demo', phase, started: at })) },
        },
      ],
    ]),
  );
  const records = adapter.toRecords(state, { tenant, source });
  const docs = compile(records, tenant);
  return { portfolio: docs.get('portfolio') as PortfolioDoc, meta: docs.get('meta') as MetaDoc, docs };
}

describe('public brief history', () => {
  it('keeps old v2 rows readable and rejects private fields or invalid leg evidence', () => {
    const validator = new StreamValidator(STREAM_SCHEMAS[WIRE_SCHEMA_V2]!);
    const check = (fields: object) =>
      validator.check(
        {
          v: 1,
          stream: WIRE_STREAM,
          seq: 1,
          at,
          source: { sha: source.sha },
          type: 'case',
          key: 'demo',
          data: { ...entry, ...fields },
        },
        { forbidDevOnly: true },
      );
    expect(check({})).toEqual([]);
    expect(check({
      state: 'final',
      done: ['domain-start', 'review-start', 'final-start'],
      runs: { domain: 'demo', review: 'demo-review', final: 'demo-final' },
      lifecycle: { ...history, executions: [{ ...leg, phase: 'final', run: 'demo-final' }] },
    })).toEqual([]);
    expect(check({ lifecycle: history, settings: { setupClient: 'codex' } })).toEqual([]);
    expect(check({ lifecycle: { ...history, preparations: [prep] }, settings: { earlySetup: 'yes' } })).toEqual([]);
    expect(check({ lifecycle: history, settings: { earlySetup: 'private' } })).not.toEqual([]);
    expect(check({ lifecycle: history, settings: { session: 'private' } })).toContain(
      'case lifecycle contains a nonpublic setting',
    );
    for (const bad of [
      { prompt: 'private' },
      { preparations: [{ ...prep, reason: 'private' }] },
      { preparations: [{ ...prep, state: 'private' }] },
      { session: 'binding' },
      { attachments: [] },
      { project: '/local/path' },
      { v: 2 },
      { executions: [{ ...leg, waitingMs: -1 }] },
      { executions: [{ ...leg, note: 'private' }] },
    ]) {
      expect(check({ lifecycle: { ...history, ...bad } }).length).toBeGreaterThan(0);
    }
  });

  it('projects the same public history for the standalone and warm pages', () => {
    const { portfolio, meta, docs } = fixture();
    const [row, legacy] = portfolio.entries;
    expect(row).toMatchObject({
      name: 'demo',
      models: ['observed', 'plan'],
      document: false,
      jobs: [{ id: 'job-a', fulfillment: 'unfulfilled' }],
      landings: [{ outcome: 'landed' }],
    });
    expect(row?.sessions).toBe(1);
    expect(row?.sessionsByPhase).toEqual([
      { phase: 'domain', count: 1 },
      { phase: 'final', count: 1 },
      { phase: 'setup', count: 1 },
    ]);
    expect(JSON.stringify(portfolio)).not.toMatch(/private-|absent|job-b/);
    expect(JSON.stringify(docs.get('cases/demo'))).not.toMatch(/private-(note|binding|summary)/);
    expect(JSON.stringify(docs.get('viewer'))).not.toMatch(/private-(note|binding|summary)/);
    expect(legacy).toMatchObject({ status: 'archived', lifecycle: null, jobs: [], landings: [] });
    expect(renderHistory(row!, meta)).toContain('2 legs across 1 run');
    expect(renderHistory(row!, meta)).toContain('final × 1');
    expect(renderHistory(row!, meta)).toContain('$2.25 (partial)');
    expect(renderPortfolio(url('/briefs'), meta, portfolio)).toContain('Not published yet');
    expect(renderPortfolio(url('/briefs'), meta)).toContain('briefs list isn’t in this snapshot');
  });

  it('shows the return to the domain agent while it is active, even for the family with the turn', () => {
    const state: RawState = new Map();
    const current = {
      ...entry,
      state: 'final',
      ended: null,
      done: ['domain-start', 'review-start', 'final-start'],
      runs: { domain: 'demo', review: 'demo-review', final: 'demo-final' },
    };
    const brief = { name: 'demo', path: entry.brief, title: 'Demo', byline: null, lead: [], sections: [], words: 1, cohort: [] };
    const family = { name: 'demo', order: 1, state: 'active', since: at, why: null, entries: ['demo'], rounds: [] };
    state.set('brief', new Map([['demo', brief]]));
    state.set('family', new Map([['demo', family]]));
    state.set('queue', new Map([['queue', { assembly: {}, turn: { family: 'demo', since: at }, kinds: {}, landings: { n: 0 } }]]));
    state.set('case', new Map([['demo', current]]));
    const project = () => compile(adapter.toRecords(state, { tenant, source }), tenant);
    const docs = project();
    expect(docs.get('briefs/demo')).toMatchObject({ status: { label: 'Final review', since: null } });
    expect(docs.get('viewer')).toMatchObject({ briefs: { demo: { status: { label: 'Final review' } } } });
    expect(docs.get('portfolio')).toMatchObject({ entries: [{ status: 'final' }] });

    const landed = { ...current, done: [...current.done, 'domain-land'] };
    state.get('case')!.set('demo', landed);
    expect(project().get('briefs/demo')).toMatchObject({ status: { label: 'Has the turn' } });
    state.get('case')!.set('demo', { ...landed, state: 'done', ended });
    expect(project().get('briefs/demo')).toMatchObject({ status: { label: 'Done' } });
  });

  it('matches the loop scope on jobs, keeps landing names exact and omits ambiguous or absent ownership', () => {
    const state: RawState = new Map();
    const scope = 'single-demo-setup';
    const job = { id: 'job-a', title: 'Setup', capabilities: [], run: scope, status: 'passed' };
    state.set('case', new Map([['demo', { ...entry, lifecycle: history }]]));
    state.set(
      'job',
      new Map([
        ['job-a', job],
        ['job-b', { ...job, id: 'job-b', run: 'single-demo' }], // an entry name alone is insufficient
      ]),
    );
    state.set('landing', new Map([[scope + '#one', { run: scope, stage: 'setup', closed: ended, outcome: 'landed' }]]));
    const rows = () => (compile(adapter.toRecords(state, { tenant, source }), tenant).get('portfolio') as PortfolioDoc).entries;
    const [demo] = rows();
    expect(demo?.jobs.map((j) => j.id)).toEqual(['job-a']);
    expect(demo?.lifecycle?.executions[0]?.jobs).toEqual(['job-a']);
    expect(demo?.landings).toEqual([]);

    // Another entry's literal run name matches the first one's loop scope.
    state.get('case')!.set('other', { ...entry, name: 'other', runs: { setup: scope } });
    const both = rows();
    expect(both.flatMap((r) => r.jobs)).toEqual([]);
    expect(both.flatMap((r) => r.landings.map(() => r.name))).toEqual(['other']);
  });

  it('links assessments by exact published PR URL and keeps them separate from this run’s outcome', () => {
    const state: RawState = new Map();
    const url = 'https://github.com/acme/demo/pull/1';
    state.set('case', new Map([['demo', { ...entry, lifecycle: history }]]));
    state.set(
      'brief',
      new Map([
        [
          'demo',
          {
            name: 'demo',
            title: 'Demo',
            path: entry.brief,
            byline: '',
            sections: [],
            lead: [],
            words: 5,
            cohort: [{ case: 'T1', prLabel: 'demo #1', prUrl: url, title: 'Feature' }],
          },
        ],
      ]),
    );
    state.set(
      'change',
      new Map(
        [1, 10].map((n) => [
          String(n),
          {
            id: 'pr:github.com/acme/demo#' + n,
            origin: 'open-source',
            title: 'Feature',
            upstream: { url: url.slice(0, -1) + n, org: 'acme', repo: 'demo', number: n, kind: 'pull-request' },
            examples: [],
            reviews: [],
            verifiedAt: at,
          },
        ]),
      ),
    );
    const docs = compile(adapter.toRecords(state, { tenant, source }), tenant);
    const row = (docs.get('portfolio') as PortfolioDoc).entries[0]!;
    expect(row.relatedChanges.map((c) => c.label)).toEqual(['demo #1']);
    expect(renderHistory(row, docs.get('meta') as MetaDoc)).toContain('No assessed claims');
  });

  it('filters admissions and completions on their own UTC dates, keeping unknowns searchable', () => {
    const {
      portfolio: { entries },
    } = fixture();
    const names = (path: string) => filterPortfolio(entries, url(path)).map((r) => r.name);
    expect(
      names('/briefs?q=JOB-A&project=example%2Fproject&workflow=proof&model=observed&status=done&outcome=done&to=2026-12-14'),
    ).toEqual(['demo']);
    expect(names('/briefs?from=2026-12-15')).toEqual([]);
    expect(names('/throughput?from=2026-12-15&model=plan&status=done')).toEqual(['demo']);
    expect(names('/briefs?project=unknown')).toEqual(['legacy']);
    expect(canonicalPath(url('/briefs?secret=none&status=done&q=job'))).toBe('/briefs?q=job&status=done');
  });

  it('splits only evidenced waits, excludes partial bills and preserves measured zero', () => {
    const {
      portfolio: { entries },
    } = fixture();
    const report = throughput(entries);
    expect(report).toContain('15 Dec 2026');
    expect(report).toContain('<b>1</b><div>Repeated setup</div>');
    expect(report).toContain('<b>0</b><div>Watcher interventions</div>');
    expect(report).toContain('<td>1</td><td>3 s</td><td>2 min</td>');
    expect(report).toContain('$0.75');
    expect(report).not.toContain('$2.25');
    expect(elapsed(ended, at)).toBeNull();
    expect(elapsed(null, at)).toBeNull();
    expect(elapsed(at, at)).toBe(0);
  });
});

describe('preparing a brief while it waits', () => {
  it('shows the early run independently of the active family and never inherits a kind opt-in', () => {
    const state: RawState = new Map();
    const latest = { ...prep, state: 'ready', foregroundAt: null, consumedAt: null, reason: 'private' };
    const early = {
      ...entry,
      state: 'queued',
      runs: {},
      done: [],
      ended: null,
      settings: { earlySetup: 'yes' },
      lifecycle: { ...history, preparations: [latest], outcome: null, executions: [leg] },
    };
    state.set(
      'case',
      new Map<string, unknown>([
        ['demo', early],
        ['other', { ...entry, state: 'domain', name: 'other', family: 'other', runs: {} }],
      ]),
    );
    state.set(
      'family',
      new Map(
        ['other', 'demo'].map((name, i) => [
          name,
          {
            name,
            order: i + 1,
            state: i ? 'ready' : 'active',
            since: at,
            why: null,
            entries: [name],
            rounds: [],
          },
        ]),
      ),
    );
    state.set(
      'queue',
      new Map([
        [
          'queue',
          {
            earlySetup: { maxEarlySetups: 1, maxPreparedAhead: 2, paused: true, note: 'private' },
            assembly: {},
            turn: { family: 'other', since: at },
            landings: { n: 0 },
            kinds: { proof: { for: 'Proof', settings: { earlySetup: 'yes' } } },
          },
        ],
      ]),
    );
    const docs = compile(adapter.toRecords(state, { tenant, source }), tenant);
    const queue = docs.get('queue') as QueueDoc;
    const meta = docs.get('meta') as MetaDoc;
    const portfolio = docs.get('portfolio') as PortfolioDoc;
    expect(queue.active?.id).toBe('other');
    expect(queue.waiting[0]?.entries).toMatchObject({ startable: 1, running: 0 });
    expect(queue.preparing).toEqual([{ name: 'demo', title: 'demo', state: 'ready' }]);
    expect(JSON.stringify([portfolio, queue])).not.toContain('private');
    expect(renderQueueContents(queue, meta, '', () => false)).toContain('New early setups paused');
    expect(renderPortfolio(url('/briefs?early=ready'), meta, portfolio)).toContain('Early setup · ready');
    expect(filterPortfolio(portfolio.entries, url('/briefs?early=yes')).map((r) => r.status)).toEqual(['queued']);
  });

  it('separates time before the turn, remaining wait and handoff, including zero and missing clocks', () => {
    expect(preparationTiming(prep)).toEqual({ before: 120_000, remaining: 60_000, handoff: 60_000 });
    expect(preparationTiming({ ...prep, foregroundAt: prep.consumedAt })).toEqual({ before: 180_000, remaining: 0, handoff: 0 });
    for (const partial of [
      { foregroundAt: null },
      { foregroundAt: '2026-12-14T23:58:00.000Z' },
      { started: null },
      { readyAt: null },
      { consumedAt: at },
    ]) {
      expect(preparationTiming({ ...prep, ...partial })).toEqual({ before: null, remaining: null, handoff: null });
    }
  });

  it('reports only attributable spend on invalidated or cancelled work', () => {
    const { portfolio, meta } = fixture();
    const stale: Preparation = { ...prep, state: 'stale', run: 'abandoned', invalidatedAt: ended, consumedAt: null };
    const unnamed: Preparation = { ...stale, run: null };
    const row = {
      ...portfolio.entries[0]!,
      lifecycle: {
        ...history,
        preparations: [stale, prep],
        executions: [
          { ...leg, run: 'abandoned', usd: 0.5 },
          { ...leg, run: 'abandoned', leg: 2, usd: 8, costSource: 'partial' as const },
          leg,
        ],
      },
    };
    expect(throughput([row])).toContain('2 attempts across 1 brief · 1 consumed · 0 blocked · 1 invalidated');
    expect(throughput([row])).toContain('Enabled for 0 briefs');
    const stopping = { ...row, lifecycle: { ...row.lifecycle, preparations: [{ ...stale, draining: true }] } };
    expect(withdrawnWork([stopping])).toEqual([]);
    const missingRun = {
      ...row,
      lifecycle: { ...row.lifecycle, preparations: [unnamed], executions: [{ ...leg, run: null as unknown as string, usd: 9 }] },
    };
    expect(withdrawnWork([missingRun])).toEqual([]);
    expect(withdrawnWork([row]).map((e) => e.usd)).toEqual([0.5, null]);
    expect(withdrawnWork([row, row])).toEqual([]);
    expect(throughput([row])).toContain('$0.50</b>Unused attempt costs');
    expect(renderHistory(row, meta)).toContain('Invalidated');
    expect(renderHistory(row, meta)).toContain('Before turn');
  });
});
