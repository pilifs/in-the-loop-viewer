import { describe, expect, it } from 'vitest';
import type { IssueRow, MetaDoc, ReviewRow } from '@loop/contract';
import { filterGroups, listLabel, type FilterData, type Filters, type View } from '@loop/contract/viewer';
import { canonicalPath, href } from '../src/lib/canonical.ts';
import { filterReviews } from '../src/lib/filters.ts';

const meta = { periods: { day: { from: '2026-12-09' }, week: { from: '2026-12-03' }, month: { from: '2026-11-10' }, all: { from: '2026-10-24' } } } as unknown as MetaDoc;
const row = (over: Partial<ReviewRow>): ReviewRow => ({ key: 'x', id: 'x', src: 'os', isPr: true, project: 'jackson-core', name: 'jackson-core', owner: 'fasterxml', ref: '#1', title: '', summary: null, assessments: [], path: '', href: '', date: '2026-12-05', outcomes: { established: 0, observed: 1, refuted: 0, open: 0 }, issues: 0, missed: false, ...over });

describe('proofs filters', () => {
  const rows = [row({ id: 'a' }), row({ id: 'b', src: 'syn', project: 'box-office', outcomes: { established: 2, observed: 0, refuted: 1, open: 0 } }), row({ id: 'c', date: '2026-11-01', issues: 2 })];
  it('filters by source, project, outcome and verified window', () => {
    expect(filterReviews(rows, { source: 'synthetic' }, meta).map((r) => r.id)).toEqual(['b']);
    expect(filterReviews(rows, { project: 'jackson-core' }, meta).map((r) => r.id)).toEqual(['a', 'c']);
    expect(filterReviews(rows, { outcome: 'formal' }, meta).map((r) => r.id)).toEqual(['b']);
    expect(filterReviews(rows, { outcome: 'issues' }, meta).map((r) => r.id)).toEqual(['c']);
    expect(filterReviews(rows, { verified: '7d' }, meta).map((r) => r.id)).toEqual(['a', 'b']);
  });
  it('carries to another list only the filters that narrow it', () => {
    const from = { source: 'synthetic', project: 'box-office', outcome: 'refuted', verified: '7d' };
    expect(href('/proofs/projects', from)).toBe('/proofs/projects?source=synthetic&verified=7d');
    expect(href('/issues', from)).toBe('/issues?project=box-office&verified=7d');
    expect(canonicalPath(new URL('https://x/issues?outcome=issues&kind=new'))).toBe('/issues?kind=new');
  });
});

describe('filter panel', () => {
  const finding = (over: Partial<IssueRow>) => ({ id: 'x', project: 'jackson-core', name: 'jackson-core', kind: 'new', confirmedAt: '2026-12-05', decisionAt: null, ...over }) as IssueRow;
  const data = (over: Partial<FilterData> = {}): FilterData => ({
    meta,
    changes: [
      row({}),
      row({ issues: 2 }),
      row({ project: 'guava', name: 'guava', date: '2026-11-01' }),
      row({ src: 'syn', isPr: false, project: 'shop', name: 'shop', outcomes: { established: 1, observed: 0, refuted: 1, open: 0 } }),
    ],
    projects: [],
    regressions: { rows: [finding({}), finding({ kind: 'pre-existing' })] },
    ...over,
  });
  const offer = (view: View, f: Filters, d = data()) =>
    Object.fromEntries(filterGroups(view, f, d).map((g) => [g.key, g.options.map((o) => `${o.label} ${o.count}${o.chosen ? ' *' : ''}`)]));

  it('counts what each option gives beside the other choices, and leaves out dead ends', () => {
    expect(offer('proofs', {})).toEqual({
      source: ['Pull requests 3', 'All open source 3', 'Synthetic 1'],
      outcome: ['Established 1', 'Observed 3', 'Refuted 1', 'Confirmed findings 1'], // nothing is left open, or missed by tests
      verified: ['Last 7 days 3', 'Last 30 days 3'], // nor checked in the last day
      project: ['jackson-core 2', 'guava 1', 'shop 1'],
    });
  });

  it('keeps an option ruled out by another choice in place, and a group\'s own choice out of its counts', () => {
    const o = offer('proofs', { outcome: 'issues' });
    expect(o.source).toEqual(['Pull requests 1', 'All open source 1', 'Synthetic 0']);
    expect(o.project).toEqual(['jackson-core 1', 'guava 0', 'shop 0']);
    expect(o.outcome).toEqual(['Established 1', 'Observed 3', 'Refuted 1', 'Confirmed findings 1 *']);
  });

  it('leaves out groups that cannot narrow the list', () => {
    expect(offer('issues', {})).toEqual({ kind: ['Newly introduced 1', 'Pre-existing 1'] }); // one project, all in the same week
    expect(offer('issues', {}, data({ regressions: { rows: [] } }))).toEqual({});
  });

  it('counts every finding the page lists, and sets the confirmed ones apart', () => {
    const d = data({ regressions: { rows: [], sections: { internal: [], question: [], legacy: [], history: [finding({}), finding({ project: 'logback', name: 'logback' })] } } });
    expect(offer('issues', {}, d).project).toEqual(['jackson-core 1', 'logback 1']);
    expect(listLabel('issues', {}, d)).toBe('0 confirmed · 2 listed');
  });
});
