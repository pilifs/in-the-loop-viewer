/**
 * Dev-only raw fields. A schema property tagged `"x-dev-only": true` is declared, validated and kept
 * in local and dev streams, but no view reads it. Production ingest strips it before storing an event,
 * so production's raw log holds only what a view needs (STRATEGY.md §4.6). The trace table fails if a
 * view reads a dev-only field: a page that worked in dev would break in production.
 *
 * A dev-only property is never required, so a stripped event still validates.
 *
 * On strict schemas (additionalProperties: false) or when `{ dropUndeclared: true }` is passed,
 * undeclared properties are dropped rather than preserved, and map entries are recursively cleaned
 * against their declared additionalProperties schema.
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

export interface StripOptions {
  /** Drop properties not declared by `properties` or an object `additionalProperties` schema. */
  dropUndeclared?: boolean;
}

const variants = (s: Schema | undefined): Schema[] => (s ? (s.anyOf ?? s.oneOf ?? [s]) : []);

function objectVariants(s: Schema | undefined): Schema[] {
  return variants(s).filter((v) => v.type === 'object' || v.properties !== undefined || v.additionalProperties !== undefined);
}

function childOf(s: Schema | undefined, k: string): { schema?: Schema; allowed: boolean } {
  const objs = objectVariants(s);
  if (!objs.length) return { allowed: true };
  let allowsUnknown = false;
  for (const v of objs) {
    if (v.properties && Object.hasOwn(v.properties, k)) {
      return { schema: v.properties[k], allowed: true };
    }
    if (typeof v.additionalProperties === 'object' && v.additionalProperties !== null) {
      return { schema: v.additionalProperties, allowed: true };
    }
    if (v.additionalProperties !== false) {
      allowsUnknown = true;
    }
  }
  return { allowed: allowsUnknown };
}

function itemsOf(s: Schema | undefined): Schema | undefined {
  for (const v of variants(s)) if (v.items) return v.items;
  return undefined;
}

/**
 * A copy of data without its dev-only properties. On strict schemas (`additionalProperties: false`)
 * or when `opts.dropUndeclared` is true, undeclared properties are also dropped.
 */
export function stripDevOnly<T>(data: T, schema: object, opts: StripOptions = {}): T {
  return strip(data, schema as Schema, Boolean(opts.dropUndeclared)) as T;
}

function strip(v: unknown, s: Schema | undefined, dropUndeclared: boolean): unknown {
  if (!s || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const items = itemsOf(s);
    return items ? v.map((x) => strip(x, items, dropUndeclared)) : v;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    const c = childOf(s, k);
    if (c.schema?.['x-dev-only']) continue;
    if (!c.allowed || (dropUndeclared && !c.schema)) continue;
    out[k] = strip(x, c.schema, dropUndeclared);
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
