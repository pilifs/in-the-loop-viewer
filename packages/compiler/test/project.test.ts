/**
 * The compiler over the committed raw stream (raw/in-the-loop, snapshot 0). The golden file pins the
 * headline figures; after a deliberate re-pull or compiler change, refresh it with
 *   UPDATE_GOLDEN=1 npx vitest run packages/compiler
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { applyEvents, parseNdjson, STREAM_SCHEMAS, StreamValidator, type Envelope, type MetaDoc, type ProofsDoc, type StreamManifest, type SummaryDoc, type TenantManifest } from '@loop/contract';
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

  it('is insertion-order independent: reversing every Map in December 9 state changes zero document hashes', async () => {
    const reversed = new Map<string, Map<string, unknown>>();
    for (const [type, items] of [...input.state.entries()].reverse()) {
      reversed.set(type, new Map([...items.entries()].reverse()));
    }
    const revResult = await projectSnapshot({
      state: reversed,
      tenant,
      adapter,
      source: { seq: input.manifest.highWater.records, sha: input.manifest.source.sha, at: input.manifest.source.at },
    });
    const differ = Object.keys(result.snapshot.documents).filter(
      (n) => revResult.snapshot.documents[n] !== result.snapshot.documents[n],
    );
    expect(differ).toEqual([]);
    expect(revResult.snapshot.id).toBe(result.snapshot.id);
  });

  it('needs no dev-only field: stripping them, as production ingest does, gives the same snapshot', async () => {
    const validator = new StreamValidator(STREAM_SCHEMAS['in-the-loop@1']!);
    const stripped = new Map<string, Map<string, unknown>>();
    for (const seg of input.manifest.segments.filter((s) => s.lane === 'records')) {
      applyEvents(stripped, (parseNdjson(readFileSync(join(rawDir, seg.path), 'utf8')) as Envelope[]).map((e) => validator.strip(e)));
    }
    const session = [...stripped.get('session')!.values()][0] as Record<string, unknown>;
    expect(session).not.toHaveProperty('prompts');
    for (const [type, items] of stripped) for (const [key, data] of items) expect(validator.check({ v: 1, stream: 'in-the-loop', seq: 1, type, key, at: input.manifest.source.at, source: { sha: input.manifest.source.sha }, data })).toEqual([]);
    const prod = await projectSnapshot({ state: stripped, tenant, adapter, source: { seq: input.manifest.highWater.records, sha: input.manifest.source.sha, at: input.manifest.source.at } });
    const differ = Object.keys(result.snapshot.documents).filter((n) => prod.snapshot.documents[n] !== result.snapshot.documents[n]);
    expect(differ).toEqual([]);
    expect(prod.snapshot.id).toBe(result.snapshot.id);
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

  it('rejects drafts and still requires complete copy when a draft flag is cleared', async () => {
    const copy = new Map<string, unknown>([['cards.kicker', { page: 'cards', slot: 'kicker', format: 'text', text: 'Fine wording', origin: 'stand-in', draft: true }]]);
    const state = new Map([...input.state].filter(([type]) => type !== 'site-copy'));
    state.set('site-copy', copy);
    const run = (s: typeof state) => projectSnapshot({ state: s, tenant, adapter, source: { seq: 1, sha: null, at: input.manifest.source.at }, options: { strict: true } });
    const err = await run(state).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlaceholderError);
    expect((err as PlaceholderError).drafts).toEqual(['cards.kicker']);
    expect((err as PlaceholderError).placeholders).toEqual([]);
    state.set('site-copy', new Map([['cards.kicker', { page: 'cards', slot: 'kicker', format: 'text', text: 'Fine wording', origin: 'stand-in' }]]));
    await expect(run(state)).rejects.toThrow(/Missing required copy/);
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
