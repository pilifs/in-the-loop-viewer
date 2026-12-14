/** Versioned contract shared with the factory reader. No access to the factory or network. */
import { validateCoverage, type FactoryRecords } from '@loop/contract';
import policy from './copy-policy.json' with { type: 'json' };

function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function fields(v: unknown, names: string[]): v is Record<string, unknown> {
  return object(v) && names.every((field) => nonempty(v[field]));
}

function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  return object(v) ? Object.values(v).flatMap(strings) : [];
}

export function placeholdersIn(copy: FactoryRecords['copy']): string[] {
  const out: string[] = [];
  for (const [key, block] of Object.entries(copy).sort(([a], [b]) => a.localeCompare(b))) {
    let parts = [block.text];
    if (block.format === 'json') {
      try { parts = strings(JSON.parse(block.text)); }
      catch { continue; } // Malformed JSON is independently refused by the release gate.
    }
    for (const part of parts) {
      for (const m of part.matchAll(/\[[^\]\n]{2,}\](?!\()/g)) out.push(`${key}: ${m[0].slice(0, 60)}`);
    }
  }
  return out;
}

/** Partial publication is disabled until the separate coverage channel is supported. */
export function assertReleaseReady(r: FactoryRecords): void {
  const slots: Record<string, string> = { ...policy.required, ...policy.optional };
  const missing = Object.keys(policy.required).filter((k) => !Object.hasOwn(r.copy, k));
  if (missing.length) throw new Error('Missing required copy slots: ' + missing.join(', '));
  for (const [key, block] of Object.entries(r.copy)) {
    if (!Object.hasOwn(slots, key) || block.format !== slots[key] || !nonempty(block.text) ||
        !policy.origins.includes(block.origin)) throw new Error('Invalid copy or origin for ' + key);
    if (key.startsWith('issues.RC-') && !r.findings.some((f) => f.id === key.split('.')[1])) {
      throw new Error('Unknown issue referenced by ' + key);
    }
    if (block.format !== 'json') continue;
    let value: unknown;
    try { value = JSON.parse(block.text); }
    catch { throw new Error('Invalid JSON for ' + key); }
    if (key === 'prompts.list' && (!Array.isArray(value) || !value.length ||
        !value.every((p) => fields(p, policy.promptFields)))) throw new Error('Invalid prompts.list');
    if (key === 'home.featured') {
      if (!fields(value, policy.featuredFields) || ('lead' in value && !nonempty(value.lead)) ||
          ('diagramCaption' in value && !nonempty(value.diagramCaption)) ||
          ('diagramKind' in value && !['two-releases', 'none'].includes(String(value.diagramKind))) ||
          ('steps' in value && (!Array.isArray(value.steps) || !value.steps.every((s) => fields(s, policy.stepFields))))) {
        throw new Error('Invalid home.featured');
      }
      if (!r.changes.some((c) => c.id === value.changeId && (c.outcomes.established ?? 0) > 0)) {
        throw new Error('home.featured requires a referenced change with established evidence');
      }
    }
  }
  if (!r.coverage || validateCoverage(r.coverage).length || Object.values(r.coverage).some((v) => v !== 'complete')) {
    throw new Error('Release requires complete coverage for every records scope');
  }
  if (r.runs.some((run) => run.briefPending)) throw new Error('Release has pending brief references');
}
