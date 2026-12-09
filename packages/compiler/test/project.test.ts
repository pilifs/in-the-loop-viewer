/**
 * The compiler over the committed raw stream (raw/in-the-loop, snapshot 0). The golden file pins the
 * headline figures; after a deliberate re-pull or compiler change, refresh it with
 *   UPDATE_GOLDEN=1 npx vitest run packages/compiler
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { applyEvents, parseNdjson, type Envelope, type MetaDoc, type ProofsDoc, type StreamManifest, type SummaryDoc, type TenantManifest } from '@loop/contract';
import adapter from '@loop/adapter-in-the-loop';
import { projectSnapshot, type ProjectionResult } from '../src/project.ts';
import { PlaceholderError } from '../src/index.ts';

const root = join(import.meta.dirname, '../../..');
const rawDir = join(root, 'raw/in-the-loop');
const golden = join(import.meta.dirname, 'golden.json');
const tenant = JSON.parse(readFileSync(join(root, 'tenants/in-the-loop/tenant.json'), 'utf8')) as TenantManifest;

function load() {
  const manifest = JSON.parse(readFileSync(join(rawDir, 'manifest.json'), 'utf8')) as StreamManifest;
  const state = new Map<string, Map<string, unknown>>();
  for (const seg of manifest.segments.filter((s) => s.lane === 'records')) applyEvents(state, parseNdjson(readFileSync(join(rawDir, seg.path), 'utf8')) as Envelope[]);
  return { manifest, state };
}

let result: ProjectionResult;
let input: ReturnType<typeof load>;

beforeAll(async () => {
  input = load();
  result = await projectSnapshot({ state: input.state, tenant, adapter, source: { seq: input.manifest.highWater.records, sha: input.manifest.source.sha, at: input.manifest.source.at } });
});

const docOf = <T>(name: string) => result.blobs.get(result.snapshot.documents[name]!) as T;

describe('projection', () => {
  it('is deterministic: the same input gives the same snapshot id', async () => {
    const again = await projectSnapshot({ state: input.state, tenant, adapter, source: { seq: input.manifest.highWater.records, sha: input.manifest.source.sha, at: input.manifest.source.at } });
    expect(again.snapshot.id).toBe(result.snapshot.id);
    expect(again.snapshot.documents).toEqual(result.snapshot.documents);
  });

  it('writes every view document', () => {
    const names = Object.keys(result.snapshot.documents);
    for (const n of ['meta', 'copy', 'summary/all', 'summary/day', 'proofs/all', 'reviews', 'projects', 'regressions', 'trends', 'queue', 'prompts', 'highlights', 'recent']) expect(names).toContain(n);
  });

  it('keeps the counts consistent across documents', () => {
    const proofs = docOf<ProofsDoc>('proofs/all');
    const reviews = docOf<{ rows: unknown[] }>('reviews');
    const meta = docOf<MetaDoc>('meta');
    expect(reviews.rows.length).toBe(proofs.changes);
    expect(proofs.openSource + proofs.synthetic).toBe(proofs.changes);
    expect(meta.nav.issues).toBe(proofs.issues.all);
    const sum = docOf<SummaryDoc>('summary/all');
    const trends = docOf<{ series: Array<{ key: string; total: number }> }>('trends');
    expect(trends.series.find((s) => s.key === 'commits')!.total).toBe(sum.commits);
  });

  it('fails a strict (release) compile while placeholders remain', async () => {
    const meta = docOf<MetaDoc>('meta');
    if (!meta.placeholders.length) return;
    await expect(projectSnapshot({ state: input.state, tenant, adapter, source: { seq: 1, sha: null, at: input.manifest.source.at }, options: { strict: true } })).rejects.toBeInstanceOf(PlaceholderError);
  });

  it('matches the golden figures', () => {
    const sum = docOf<SummaryDoc>('summary/all');
    const proofs = docOf<ProofsDoc>('proofs/all');
    const figures = {
      snapshot: result.snapshot.id,
      documents: Object.keys(result.snapshot.documents).length,
      tokensIn: sum.tokensIn,
      tokensOut: sum.tokensOut,
      commits: sum.commits,
      modelCalls: sum.modelCalls,
      changes: proofs.changes,
      mergedPrs: proofs.mergedPrs,
      projects: proofs.projects,
      outcomes: proofs.outcomes,
      issues: proofs.issues,
    };
    if (process.env.UPDATE_GOLDEN || !existsSync(golden)) writeFileSync(golden, `${JSON.stringify(figures, null, 2)}\n`);
    expect(figures).toEqual(JSON.parse(readFileSync(golden, 'utf8')));
  });
});
