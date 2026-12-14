import { describe, expect, it } from 'vitest';
import { RECORD_TYPES, type CoverageMap, type FactoryRecords, type TenantManifest } from '@loop/contract';
import adapter from '@loop/adapter-in-the-loop';
import policy from '../src/copy-policy.json' with { type: 'json' };
import { assertReleaseReady, placeholdersIn } from '../src/editorial.ts';
import { compile, PlaceholderError } from '../src/index.ts';

const tenant = {id: 'example', repository: { url: 'https://example.org' }, links: {}} as TenantManifest;
const origin = 'llm-dlc/site/copy.json';
const ref = 'change-1';
const featured = { changeId: ref, headline: 'A', question: 'Q', summary: 'S', scopeTitle: 'Scope', scopeBody: 'Claim' };
const prompts = [{ title: 'Example', text: 'Inspect the results.' }];

function candidate() {
  const r = adapter.toRecords(new Map(), { tenant, source: { at: '2026-12-14T00:00:00Z', sha: '1'.repeat(40), seq: 1 } });
  r.coverage = Object.fromEntries(RECORD_TYPES.map((type) => [type, 'complete'])) as CoverageMap;
  r.copy = Object.fromEntries(Object.entries(policy.required).map(([key, format]) => [key, {
    format, origin,
    text: key === 'home.featured' ? JSON.stringify(featured) : key === 'prompts.list' ? JSON.stringify(prompts) : 'Test',
  }])) as FactoryRecords['copy'];
  r.changes.push({id: ref, outcomes: {established: 1}} as unknown as FactoryRecords['changes'][number]);
  return r;
}

describe('strict release content', () => {
  it('requires the whole slot inventory with current source and complete coverage', () => {
    expect(() => assertReleaseReady(candidate())).not.toThrow();
    for (const mutate of [
      (r: FactoryRecords) => { r.copy = {}; },
      (r: FactoryRecords) => { delete r.copy['site.footer']; },
      (r: FactoryRecords) => { r.copy['about.title']!.origin = 'stand-in'; },
      (r: FactoryRecords) => { r.copy['site.tagline']!.text = ' '; },
      (r: FactoryRecords) => { r.coverage!.queue = 'partial'; },
      (r: FactoryRecords) => { r.coverage!['site-copy'] = 'unavailable'; },
      (r: FactoryRecords) => { r.copy['prompts.list']!.text = '[{}]'; },
      (r: FactoryRecords) => { r.copy['home.featured']!.text = 'invalid'; },
      (r: FactoryRecords) => { r.changes = []; },
      (r: FactoryRecords) => { r.changes[0]!.outcomes.established = 0; },
      (r: FactoryRecords) => { r.copy['issues.RC-f422f19834.title'] = { text: 'T', origin, format: 'text' }; },
    ]) {
      const r = candidate();
      mutate(r);
      expect(() => assertReleaseReady(r)).toThrow();
    }
  });

  it('detects a placeholder inside JSON and protects draft fields', () => {
    const r = candidate();
    expect(placeholdersIn(r.copy)).toEqual([]);
    r.copy['prompts.list']!.text = JSON.stringify([{title:'Q',text:'Explain [the evidence]'}]);
    expect(() => compile(r, tenant, {strict: true})).toThrow(PlaceholderError);
    expect(placeholdersIn(r.copy)).toHaveLength(1);
    const draft = candidate();
    draft.copy['site.tagline']!.draft = true;
    expect(() => compile(draft, tenant, {strict: true})).toThrow(PlaceholderError);
  });
});
