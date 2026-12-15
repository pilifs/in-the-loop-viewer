import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TenantManifest } from '@loop/contract';
import adapter from '../src/index.ts';
import { claimOutcome, exampleClaims, testsMissed, changeClaims } from '../src/verdicts.ts';
import type { RawChange, RawClaim, RawExample, RawIssue, RawJob, RawSession } from '../src/raw.ts';

const tenant = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../tenants/in-the-loop/tenant.json'), 'utf8')) as TenantManifest;

const claim = (fix: { kind?: string | null; conclusion?: string | null }, role: string | null = 'Intent', parent?: typeof fix): RawClaim =>
  ({ id: 'q1', role, statement: 's', sides: { fix: { kind: fix.kind ?? null, conclusion: fix.conclusion ?? null }, ...(parent ? { parent: { kind: parent.kind ?? null, conclusion: parent.conclusion ?? null } } : {}) } }) as RawClaim;
const example = (over: Partial<RawExample>): RawExample =>
  ({ id: '001', path: 'p', title: 't', summary: '', origin: 'real-world', system: null, changeKind: null, verdict: null, verdictLabel: null, expectedVerdict: null, existingTestsPassed: null, addedAt: null, ...over }) as RawExample;

describe('the verdict rule', () => {
  it('agrees with the Proof Workflow investigation triggers', () => {
    const rows: {claim: RawClaim; polarity: string}[] = JSON.parse(readFileSync(join(import.meta.dirname, 'triggers.json'), 'utf8'));
    for (const {claim, polarity} of rows) expect(claimOutcome(claim) === 'refuted').toBe(polarity !== 'other');
  });
  it('judges the fix side', () => {
    expect(claimOutcome(claim({ conclusion: 'established' }))).toBe('established');
    expect(claimOutcome(claim({ conclusion: 'matched on every replayed input' }))).toBe('observed');
    expect(claimOutcome(claim({ conclusion: 'refuted by original JVM' }))).toBe('refuted');
    expect(claimOutcome(claim({ kind: 'qualified counterexample', conclusion: 'open' }))).toBe('refuted');
    expect(claimOutcome(claim({ conclusion: 'inconclusive' }))).toBe('open');
  });

  it('never promotes a parent-only observation to evidence for the fix', () => {
    const parentOnly: RawClaim = {
      id: 'q-parent',
      role: 'Intent',
      statement: 'Only observed on parent',
      sides: { parent: { kind: 'formal proof', conclusion: 'established' } },
    };
    expect(claimOutcome(parentOnly)).toBe('open');
    const parentRefuted: RawClaim = {
      id: 'q-parent-ref',
      role: 'Remaining defect',
      statement: 'Bug reproduces on parent',
      sides: { parent: { kind: 'finite original JVM', conclusion: 'matched' } },
    };
    expect(claimOutcome(parentRefuted)).toBe('open');
  });

  it('does not inflate claim totals when a second assessment re-evaluates claims across revision pairs', () => {
    const ch = {
      id: 'pr:github.com/acme/demo#1',
      origin: 'open-source',
      upstream: null,
      system: null,
      title: 'Demo',
      verifiedAt: null,
      examples: [],
      reviews: [
        {
          path: 'verification/projects/acme/demo/1/rev1-rev2',
          summary: 'First assessment',
          revisions: { parent: 'rev1', fix: 'rev2' },
          claims: [
            claim({ conclusion: 'open' }),
            { id: 'q2', role: 'Intent', statement: 's2', sides: { fix: { kind: 'finite original JVM', conclusion: 'matched' } } },
          ],
        },
        {
          path: 'verification/projects/acme/demo/1/rev1-rev3/assessments/follow-up',
          summary: 'Second assessment',
          revisions: { parent: 'rev1', fix: 'rev3' },
          claims: [claim({ conclusion: 'established' })],
        },
      ],
    } as unknown as RawChange;
    const claims = changeClaims(ch);
    expect(claims.length).toBe(2);
    expect(claims.find((c) => c.id === 'q1')?.outcome).toBe('established');
    expect(claims.find((c) => c.id === 'q1')?.revisions).toEqual({ parent: 'rev1', fix: 'rev3' });
    expect(claims.find((c) => c.id === 'q2')?.outcome).toBe('observed');
  });

  it('counts a matched remaining defect as refuted', () => {
    expect(claimOutcome(claim({ conclusion: 'matched' }, 'Remaining defect'))).toBe('refuted');
  });

  it('reads constructed examples from their verdict', () => {
    expect(exampleClaims(example({ origin: 'constructed', verdict: 'violation' })).map((c) => c.outcome)).toEqual(['refuted']);
    expect(exampleClaims(example({ origin: 'constructed', verdict: 'verified' })).map((c) => c.outcome)).toEqual(['established']);
  });

  it('reads real-world verdict labels', () => {
    expect(exampleClaims(example({ verdictLabel: '2/3 merged predictions matched' })).map((c) => c.outcome)).toEqual(['observed', 'observed', 'open']);
    expect(exampleClaims(example({ verdictLabel: '✓ ✓ ✗ ⚠' })).map((c) => c.outcome)).toEqual(['established', 'established', 'refuted', 'open']);
    expect(exampleClaims(example({ verdictLabel: 'not run' }))).toEqual([]);
  });

  it('marks tests missed only for a refuted change whose tests passed', () => {
    const change = { reviews: [], examples: [example({ origin: 'constructed', verdict: 'violation', existingTestsPassed: true })] } as unknown as RawChange;
    expect(testsMissed(change, changeClaims(change))).toBe(true);
    const passing = { reviews: [], examples: [example({ origin: 'constructed', verdict: 'verified', existingTestsPassed: true })] } as unknown as RawChange;
    expect(testsMissed(passing, changeClaims(passing))).toBe(false);
  });
});

describe('v2 adapter semantics', () => {
  it('uses verified trace availability, removes constructed archive URLs, pins GitHub links to SHA, and follows issue publicStatus/current', () => {
    const sha = 'a'.repeat(40);
    const raw = new Map<string, Map<string, unknown>>();
    raw.set(
      'trace-archive',
      new Map([['archive', { sessions: 2, latestGzipBytes: 100, publicBase: 'https://should-never-construct.example/' }]]),
    );
    const availSess: RawSession = {
      id: 'sess-avail', title: 'Avail', client: 'claude', models: [], efforts: [], started: null, ended: null, status: 'ended',
      apiCalls: 1, toolCalls: 0, commits: 0, peakContextTokens: null,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, time: {},
      log: { lines: 10, gzipBytes: 50 }, archiveState: 'available', publicUrl: 'https://cdn.example/sess-avail.gz', queue: null,
    };
    const withheldSess: RawSession = {
      ...availSess, id: 'sess-withheld', archiveState: 'withheld', publicUrl: 'https://cdn.example/must-be-suppressed.gz',
    };
    raw.set('session', new Map([['sess-avail', availSess], ['sess-withheld', withheldSess]]));

    const makeIssue = (id: string, over: Partial<RawIssue>): RawIssue => ({
      id, pr: { url: 'https://github.com/acme/demo/pull/1', org: 'acme', repo: 'demo', number: 1 },
      change: null, section: 's', statement: 'stmt', observed: { parent: null, fix: null },
      links: { review: null, evidence: null }, classification: 'regression', classifiedAt: '2026-12-09',
      why: 'w', register: {}, classifiedBySession: null, current: true, publicStatus: 'registered', ...over,
    });
    raw.set(
      'issue',
      new Map([
        ['RC-0000000001', makeIssue('RC-0000000001', { current: true, publicStatus: 'registered' })],
        ['RC-0000000002', makeIssue('RC-0000000002', { current: false, publicStatus: 'registered' })],
        ['RC-0000000003', makeIssue('RC-0000000003', { current: true, publicStatus: 'stale' })],
        ['RC-0000000004', makeIssue('RC-0000000004', { current: true, publicStatus: 'classified' })],
      ]),
    );
    const job: RawJob = {
      id: 'j1', title: 'Check #1', purpose: 'proof', capabilities: ['jbmc'], submittedAt: null, session: null, run: null,
      status: 'passed', startedAt: null, finishedAt: null, executionStatus: 'passed', fulfillmentStatus: 'fulfilled', conclusion: 'passed', derived: true,
    };
    raw.set('job', new Map([['j1', job]]));

    const recs = adapter.toRecords(raw, { tenant, source: { sha, seq: 10, at: '2026-12-09T13:27:31.237Z' } });
    // Public records never embed archive URLs or construct publicBase URLs.
    expect(recs.sessions.find((s) => s.id === 'sess-avail')?.log?.url).toBeNull();
    expect(recs.sessions.find((s) => s.id === 'sess-avail')?.archiveState).toBe('available');
    expect(recs.sessions.find((s) => s.id === 'sess-withheld')?.archiveState).toBe('withheld');
    // Private trace index only exposes verified available URLs.
    expect(recs.traceIndex?.['sess-avail']).toEqual({ archiveState: 'available', publicUrl: 'https://cdn.example/sess-avail.gz' });
    expect(recs.traceIndex?.['sess-withheld']).toEqual({ archiveState: 'withheld', publicUrl: null });
    // Registration and a positive classification can only earn a legacy label.
    expect(recs.findings.filter((f) => f.status === 'legacy').map((f) => f.id)).toEqual(['RC-0000000001']);
    expect(recs.findings.filter((f) => f.status === 'confirmed')).toEqual([]);
    // GitHub archive link uses pinned SHA.
    expect(recs.archive.url).toBe(`https://github.com/pilifs/in-the-loop/tree/${sha}/llm-dlc/traces`);
    // Job facets preserved without inventing claims.
    expect(recs.jobs[0]).toMatchObject({ status: 'passed', executionStatus: 'passed', fulfillmentStatus: 'fulfilled', conclusion: 'passed', derived: true });
    expect(recs.changes).toEqual([]);
  });
});

describe('queue projection', () => {
  const source = { seq: 1, sha: '1'.repeat(40), at: '2026-12-14T12:00:00Z' };
  const entry = (name: string) => ({
    name, state: 'queued', kind: null, done: [], runs: {}, settings: {}, added: null,
    ended: null, family: null, member: null, brief: 'shared.md', deadLetter: false, flagged: null,
  });
  const doc = (name: string) => ({ name, path: 'shared.md', title: 'Title ' + name,
    byline: null, lead: [], sections: [], cohort: [], words: 0 });
  it('resolves by key before checking the exact path, preserving pending cases', () => {
    for (const names of [['a','b'], ['b','a']]) {
      const raw = new Map<string, Map<string, unknown>>();
      raw.set('case', new Map([...names, 'missing', 'stale'].map((n) => [n, entry(n)])));
      raw.set('brief', new Map([...names.map((n) => [n, doc(n)] as const), ['stale', { ...doc('stale'), path: 'old.md' }]]));
      const data = adapter.toRecords(raw, {tenant, source});
      expect(data.documents.map((d) => d.id)).toEqual(['a','b']);
      expect(data.runs.map((r) => r.document)).toEqual(['a', 'b', null, null]);
      expect(data.runs.map((r) => r.title)).toEqual(['Title a', 'Title b', 'missing', 'stale']);
      expect(data.runs.filter((r) => r.briefPending)).toHaveLength(2);
      expect(data.documents[0]!.url).toContain('/blob/' + source.sha + '/shared.md');
    }
  });

  it('keeps archived history out of all active steps and actionable counts', () => {
    const cases = Array.from({length: 14}, (_, i) => [String(i), {
      ...entry(String(i)), state: 'archived', done: ['domain-start'], flagged: i ? 'earlier stop' : null,
    }] as const);
    const data = adapter.toRecords(new Map([['case',new Map(cases)]]), {tenant, source});
    expect(data.runs).toHaveLength(14);
    for (const r of data.runs) {
      expect(r.state).toBe('archived');
      expect(r.setAside).toBeNull();
      expect(r.steps.every((s) => ['skipped','done','archived'].includes(s.state))).toBe(true);
    }
  });

  it('rejects duplicate slot identities before object conversion loses one', () => {
    const block = {page:'site', slot:'footer', text:'text', format:'text', origin:'stand-in'};
    const raw = new Map([['site-copy', new Map([['first',block],['second',block]])]]);
    expect(() => adapter.toRecords(raw, {tenant,source})).toThrow(/Duplicate copy/);
  });
});
