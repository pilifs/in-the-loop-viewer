/**
 * One projection run: raw state → factory records (through the tenant's adapter) → view documents →
 * a content-addressed snapshot. Runs the same in the Workflow, in tests and in local development.
 */
import { contentHash, type CoverageMap, type FactoryRecords, type RawState, type TenantAdapter, type TenantManifest } from '@loop/contract';
import { buildSnapshot, compile, type BuiltSnapshot, type CompileOptions } from './index.ts';
import { buildCards, CARDS_VERSION, type Card, type OgDoc } from './cards.ts';

export interface ProjectionInput {
  state: RawState;
  tenant: TenantManifest;
  adapter: TenantAdapter;
  source: { seq: number; sha: string | null; at: string };
  epoch?: string | null;
  generation?: number;
  coverage?: CoverageMap;
  options?: CompileOptions;
}

export interface ProjectionResult extends BuiltSnapshot {
  records: FactoryRecords;
  /** Link-preview cards by image hash: render each that og/<hash>.png does not hold yet. */
  cards: Array<{ hash: string; card: Card }>;
  timings: { recordsMs: number; compileMs: number; hashMs: number };
}

export async function projectSnapshot(input: ProjectionInput): Promise<ProjectionResult> {
  const t0 = Date.now();
  const records = input.adapter.toRecords(input.state, {
    tenant: input.tenant,
    source: input.source,
    ...(input.coverage ? { coverage: input.coverage } : {}),
  });
  const t1 = Date.now();
  const docs = compile(records, input.tenant, input.options);
  // The cards are named in the snapshot, so a page can link its image before it is fetched.
  const cards: ProjectionResult['cards'] = [];
  const og: OgDoc = { v: 1, cards: {} };
  for (const [key, card] of buildCards(docs)) {
    const hash = (await contentHash({ v: CARDS_VERSION, card })).slice(0, 32);
    og.cards[key] = { hash, alt: card.alt };
    cards.push({ hash, card });
  }
  docs.set('og', og);
  const t2 = Date.now();
  const built = await buildSnapshot(docs, {
    tenant: input.tenant,
    tenantConfigSha256: await contentHash(input.tenant),
    adapter: { name: input.adapter.name, version: input.adapter.version },
    source: input.source,
    epoch: input.epoch,
    generation: input.generation,
  });
  const t3 = Date.now();
  return { ...built, records, cards, timings: { recordsMs: t1 - t0, compileMs: t2 - t1, hashMs: t3 - t2 } };
}
