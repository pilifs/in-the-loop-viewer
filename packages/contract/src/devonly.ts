/**
 * Dev-only raw fields. A schema property tagged `"x-dev-only": true` is declared, validated and kept
 * in local and dev streams, but no view reads it. Production ingest strips it before storing an event,
 * so production's raw log holds only what a view needs (STRATEGY.md §4.6). The trace table fails if a
 * view reads a dev-only field: a page that worked in dev would break in production.
 *
 * A dev-only property is never required, so a stripped event still validates.
 */

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  additionalProperties?: Schema | boolean;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  'x-dev-only'?: boolean;
};

const variants = (s: Schema | undefined): Schema[] => (s ? (s.anyOf ?? s.oneOf ?? [s]) : []);

function childOf(s: Schema | undefined, k: string): Schema | undefined {
  for (const v of variants(s)) {
    if (v.properties?.[k]) return v.properties[k];
    if (typeof v.additionalProperties === 'object') return v.additionalProperties;
  }
  return undefined;
}

function itemsOf(s: Schema | undefined): Schema | undefined {
  for (const v of variants(s)) if (v.items) return v.items;
  return undefined;
}

/** A copy of data without its dev-only properties. Values the schema does not describe are kept. */
export function stripDevOnly<T>(data: T, schema: object): T {
  return strip(data, schema as Schema) as T;
}

function strip(v: unknown, s: Schema | undefined): unknown {
  if (!s || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const items = itemsOf(s);
    return items ? v.map((x) => strip(x, items)) : v;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    const c = childOf(s, k);
    if (c?.['x-dev-only']) continue;
    out[k] = strip(x, c);
  }
  return out;
}

/** Whether a schema tags any property dev-only (so stripping can change an event). */
export function hasDevOnly(schema: object): boolean {
  const seen = (s: Schema | undefined): boolean => {
    if (!s) return false;
    if (s['x-dev-only']) return true;
    for (const v of variants(s)) {
      if (v !== s && seen(v)) return true;
      for (const c of Object.values(v.properties ?? {})) if (seen(c)) return true;
      if (typeof v.additionalProperties === 'object' && seen(v.additionalProperties)) return true;
      if (v.items && seen(v.items)) return true;
    }
    return false;
  };
  return seen(schema as Schema);
}
