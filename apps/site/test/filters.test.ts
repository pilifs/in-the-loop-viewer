import { describe, expect, it } from 'vitest';
import type { MetaDoc, ReviewRow } from '@loop/contract';
import { chips, filterReviews } from '../src/lib/filters.ts';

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
  it('marks filters another view does not use', () => {
    const url = new URL('https://x/proofs/projects?source=synthetic&project=box-office&outcome=refuted');
    const c = chips('projects', url, { source: 'synthetic', project: 'box-office', outcome: 'refuted' }, (k) => k);
    expect(c.map((x) => x.state)).toEqual(['used', 'highlighted', 'unused']);
    expect(c[2]!.label).toContain('not used here');
    expect(c[0]!.href).toBe('/proofs/projects?project=box-office&outcome=refuted');
  });
});
