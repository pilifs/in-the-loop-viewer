/**
 * The trace table (STRATEGY.md §4.6): the raw schema's acceptance test. Nothing a view needs may be
 * missing from the stream, and nothing may be pulled that no view needs.
 *
 * It projects snapshot 0 with every raw value wrapped in a recording proxy, so it sees exactly which
 * raw fields the adapter and compiler read; then it walks the view documents, which marks the fields
 * carried into them whole. The same is done one layer down, for the records the compiler reads.
 *
 *   node tools/trace-table.ts [--raw raw/in-the-loop] [--out docs/trace-table.md] [--check]
 *
 * --check exits 1 when a declared raw field reaches no view and is not listed in ALLOWED_UNUSED.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEvents, parseNdjson, type Envelope, type FactoryRecords, type StreamManifest, type TenantManifest } from '../packages/contract/src/index.ts';
import { compile } from '../packages/compiler/src/index.ts';
import adapter from '../packages/adapters/in-the-loop/src/index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n: string, f: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : f;
};
const rawDir = resolve(root, arg('raw', 'raw/in-the-loop'));
const outFile = resolve(root, arg('out', 'docs/trace-table.md'));
const schemaDir = join(root, 'packages/contract/schemas/streams/in-the-loop/v1');
const tenant = JSON.parse(readFileSync(join(root, 'tenants/in-the-loop/tenant.json'), 'utf8')) as TenantManifest;
const manifest = JSON.parse(readFileSync(join(rawDir, 'manifest.json'), 'utf8')) as StreamManifest;

/**
 * Raw fields that reach no view on purpose, with the reason. Everything else that reaches no view is a
 * finding: drop it from the schema and the publisher, or use it.
 */
const ALLOWED_UNUSED: Record<string, string> = {};

// ---- schema: the declared leaves of each element ----------------------------------------------------
type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  additionalProperties?: Schema | boolean;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  description?: string;
};
const variants = (s: Schema | undefined): Schema[] => (s ? (s.anyOf ?? s.oneOf ?? [s]) : []);
const isObj = (s: Schema) => s.type === 'object' || !!s.properties || typeof s.additionalProperties === 'object';
const isArr = (s: Schema) => s.type === 'array' || !!s.items;

function leaves(s: Schema, path: string, out: Map<string, string>) {
  let leaf = true;
  for (const v of variants(s)) {
    if (isObj(v)) {
      for (const [k, sub] of Object.entries(v.properties ?? {})) {
        leaf = false;
        leaves(sub, `${path}.${k}`, out);
      }
      if (typeof v.additionalProperties === 'object') {
        leaf = false;
        leaves(v.additionalProperties, `${path}.*`, out);
      }
    } else if (isArr(v)) {
      leaf = false;
      leaves(v.items ?? {}, `${path}[]`, out);
    }
  }
  if (leaf) out.set(path, s.description ?? '');
}

/** The child schema for key k, and the normalized path segment. */
function child(s: Schema | undefined, k: string): { s: Schema | undefined; seg: string } {
  for (const v of variants(s)) {
    if (v.properties?.[k]) return { s: v.properties[k], seg: `.${k}` };
    if (typeof v.additionalProperties === 'object') return { s: v.additionalProperties, seg: '.*' };
  }
  return { s: undefined, seg: `.${k}` };
}
function itemOf(s: Schema | undefined): Schema | undefined {
  for (const v of variants(s)) if (isArr(v)) return v.items;
  return undefined;
}

// ---- recording proxies -------------------------------------------------------------------------------
type Mode = 'read' | 'carried';
let mode: Mode = 'read';
const RAW = { read: new Set<string>(), carried: new Set<string>(), undeclared: new Set<string>() };
const rawCache = new WeakMap<object, object>();
const recCache = new WeakMap<object, object>();

function trackRaw<T>(v: T, path: string, s: Schema | undefined): T {
  if (v === null || typeof v !== 'object') return v;
  const hit = rawCache.get(v as object);
  if (hit) return hit as T;
  const p = new Proxy(v as object, {
    get(t, k, r) {
      const x = Reflect.get(t, k, r);
      if (typeof k === 'symbol') return x;
      if (Array.isArray(t)) {
        if (!/^\d+$/.test(k)) return x;
        const cp = `${path}[]`;
        if (x === null || typeof x !== 'object') RAW[mode].add(cp);
        return trackRaw(x, cp, itemOf(s));
      }
      const c = child(s, k);
      // A declared field that this item happens to lack still counts as read; anything else that is
      // not an own key (methods, toJSON probes) is not a field.
      if (!Object.hasOwn(t, k) && !variants(s).some((v) => v.properties?.[k])) return x;
      const cp = `${path}${c.seg}`;
      RAW[mode].add(cp);
      if (!c.s) RAW.undeclared.add(cp);
      return trackRaw(x, cp, c.s);
    },
  });
  rawCache.set(v as object, p);
  return p as T;
}

/** Records have TypeScript types, not JSON schemas: keys that are not identifiers are map keys. */
const REC = { read: new Set<string>(), carried: new Set<string>(), all: new Set<string>() };
const MAPS = new Set(['records.copy', 'records.queue.kinds']);
const seg = (path: string, k: string) => `${path}.${MAPS.has(path) || !/^[a-z][A-Za-z0-9]*$/.test(k) ? '*' : k}`;
function trackRec<T>(v: T, path: string): T {
  if (v === null || typeof v !== 'object') return v;
  const hit = recCache.get(v as object);
  if (hit) return hit as T;
  const p = new Proxy(v as object, {
    get(t, k, r) {
      const x = Reflect.get(t, k, r);
      if (typeof k === 'symbol') return x;
      if (Array.isArray(t)) {
        if (!/^\d+$/.test(k)) return x;
        if (x === null || typeof x !== 'object') REC[mode].add(`${path}[]`);
        return trackRec(x, `${path}[]`);
      }
      if (!Object.hasOwn(t, k)) return x;
      const cp = seg(path, k);
      REC[mode].add(cp);
      return trackRec(x, cp);
    },
  });
  recCache.set(v as object, p);
  return p as T;
}
function recLeaves(v: unknown, path: string, out: Set<string>) {
  if (Array.isArray(v)) {
    if (!v.length) out.add(`${path}[]`);
    for (const x of v) recLeaves(x, `${path}[]`, out);
  } else if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (!keys.length) out.add(path);
    for (const k of keys) recLeaves((v as Record<string, unknown>)[k], seg(path, k), out);
  } else out.add(path);
}

/** Read every value once: what a document carries whole counts as carried into a view. */
function walk(v: unknown, seen = new Set<unknown>()) {
  if (!v || typeof v !== 'object' || seen.has(v)) return;
  seen.add(v);
  if (Array.isArray(v)) for (let i = 0; i < v.length; i++) walk(v[i], seen);
  else for (const k of Object.keys(v)) walk((v as Record<string, unknown>)[k], seen);
}

// ---- load snapshot 0 ---------------------------------------------------------------------------------
const schemas = new Map<string, Schema>();
const index = JSON.parse(readFileSync(join(schemaDir, 'index.json'), 'utf8')) as { elements: Record<string, { schema: string }> };
for (const [type, e] of Object.entries(index.elements)) schemas.set(type, JSON.parse(readFileSync(join(schemaDir, e.schema), 'utf8')));

const records = new Map<string, Map<string, unknown>>();
const live: Envelope[] = [];
for (const seg of manifest.segments) {
  const events = parseNdjson(readFileSync(join(rawDir, seg.path), 'utf8')) as Envelope[];
  if (seg.lane === 'records') applyEvents(records, events);
  else live.push(...events);
}
const source = { seq: manifest.highWater.records, sha: manifest.source.sha, at: manifest.source.at };

// Layer 1: raw → views, with the raw values tracked.
const tracked = new Map<string, Map<string, unknown>>();
for (const [type, items] of records) {
  const m = new Map<string, unknown>();
  for (const [k, data] of items) m.set(k, trackRaw(data, type, schemas.get(type)));
  tracked.set(type, m);
}
const recs = adapter.toRecords(tracked, { tenant, source });
const docs = compile(recs, tenant, { strict: false });
const liveOut: unknown[] = [];
for (const e of live) if (e.data !== undefined) liveOut.push(adapter.toLive(e.type, trackRaw(e.data, e.type, schemas.get(e.type))));
mode = 'carried';
walk([...docs.values()]);
walk(liveOut);
mode = 'read';

// Layer 2: records → views, with the records tracked (a plain projection, so raw reads don't mix in).
const plain = adapter.toRecords(records, { tenant, source }) as FactoryRecords;
recLeaves(plain, 'records', REC.all);
const docs2 = compile(trackRec(plain, 'records'), tenant, { strict: false });
mode = 'carried';
walk([...docs2.values()]);
mode = 'read';

// ---- report ------------------------------------------------------------------------------------------
const lines: string[] = [];
const out = (s = '') => lines.push(s);
const declared = new Map<string, Map<string, string>>();
for (const [type, s] of schemas) {
  if (type === 'envelope') continue;
  const m = new Map<string, string>();
  leaves(s, type, m);
  declared.set(type, m);
}
const status = (p: string, set: { read: Set<string>; carried: Set<string> }) => (set.read.has(p) ? 'read' : set.carried.has(p) ? 'carried' : '—');

const unused: string[] = [];
let total = 0;
for (const [type, m] of declared) for (const p of m.keys()) {
  total += 1;
  if (status(p, RAW) === '—' && !ALLOWED_UNUSED[p]) unused.push(p);
}

out('# Trace table: raw stream → views');
out();
out(`Generated by \`node tools/trace-table.ts\` from \`${relative(root, rawDir)}\` at ${manifest.source.sha?.slice(0, 12)} (schema v${manifest.schema.version}). Do not edit by hand.`);
out();
out('This is the raw schema\'s acceptance test (STRATEGY.md §4.6): nothing a view needs may be missing from the stream, and nothing may be pulled that no view needs. Snapshot 0 is projected with every raw value wrapped in a recording proxy.');
out();
out('- **read**: the adapter or the compiler reads the field to build a view (or the live log).');
out('- **carried**: not inspected, but carried whole into a view document.');
out('- **—**: declared in the schema, pulled, and never reaches a view.');
out();
out(`**${total} declared raw fields: ${total - unused.length} reach a view, ${unused.length} do not.**`);
if (RAW.undeclared.size) out(`\n**Read but not declared in the schema** (would fail validation if sent): ${[...RAW.undeclared].sort().map((p) => `\`${p}\``).join(', ')}`);
out();
out('## Raw fields that reach no view');
out();
if (!unused.length) out('None.');
else {
  out('Each is a finding: drop it from the schema and the publisher, or give it a view.');
  out();
  for (const p of unused) out(`- \`${p}\``);
}
out();
out('## Raw elements, field by field');
for (const [type, m] of declared) {
  out();
  out(`### ${type}`);
  out();
  out('| Field | Reaches a view |');
  out('|---|---|');
  for (const p of [...m.keys()].sort()) out(`| \`${p.slice(type.length) || '(value)'}\` | ${status(p, RAW)}${ALLOWED_UNUSED[p] ? ` (allowed: ${ALLOWED_UNUSED[p]})` : ''} |`);
}

out();
out('## Records → views');
out();
out('The same, one layer down: fields of the factory records (`packages/contract/src/records.ts`) the compiler reads or carries into a document. A record field marked — is produced by the adapter but used by no view.');
const groups = new Map<string, string[]>();
for (const p of REC.all) {
  const top = p.split(/[.[]/)[1] ?? p;
  if (!groups.has(top)) groups.set(top, []);
  groups.get(top)!.push(p);
}
const recUnused: string[] = [];
for (const [top, ps] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
  out();
  out(`### ${top}`);
  out();
  out('| Field | Reaches a view |');
  out('|---|---|');
  for (const p of ps.sort()) {
    const st = status(p, REC);
    if (st === '—') recUnused.push(p);
    out(`| \`${p.slice('records.'.length)}\` | ${st} |`);
  }
}

out();
out('## View documents');
out();
out('Every document one projection of snapshot 0 writes, by kind, with its top-level fields.');
out();
out('| Document | Count | Fields |');
out('|---|---|---|');
const kinds = new Map<string, { n: number; fields: Set<string> }>();
for (const [name, doc] of docs2) {
  const kind = name.includes('/') ? `${name.split('/')[0]}/…` : name;
  const k = kinds.get(kind) ?? { n: 0, fields: new Set<string>() };
  k.n += 1;
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) for (const f of Object.keys(doc)) k.fields.add(f);
  kinds.set(kind, k);
}
for (const [kind, k] of [...kinds].sort(([a], [b]) => a.localeCompare(b))) out(`| \`${kind}\` | ${k.n} | ${[...k.fields].join(', ')} |`);
out();

writeFileSync(outFile, `${lines.join('\n')}\n`);
console.log(`trace table: ${total} raw fields, ${unused.length} reach no view; ${REC.all.size} record fields, ${recUnused.length} reach no view → ${relative(root, outFile)}`);
if (RAW.undeclared.size) console.log(`  read but undeclared: ${[...RAW.undeclared].join(', ')}`);
if (process.argv.includes('--check') && unused.length) {
  console.error(`  unused raw fields:\n    ${unused.join('\n    ')}`);
  process.exit(1);
}
