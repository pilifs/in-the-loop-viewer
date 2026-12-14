/**
 * Local development: project a raw stream folder in-process, with no Cloudflare round trip, and write
 * the result as a local document store in .data/<tenant>/:
 *   docs/<sha256>.json        every document, content-addressed
 *   snapshots/<id>.json       name → hash
 *   latest.json               the pointer
 *   live/state.json           the live-state sample, and live/log/<session>.ndjson the log samples
 *
 *   node tools/project-local.ts [--raw raw/in-the-loop] [--tenant in-the-loop] [--strict]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEvents, parseNdjson, serialize, type Envelope, type StreamManifest, type TenantManifest } from '../packages/contract/src/index.ts';
import { projectSnapshot } from '../packages/compiler/src/project.ts';
import adapter from '../packages/adapters/in-the-loop/src/index.ts';
import { renderCard } from '../packages/compiler/src/cards.ts';
import { nodeCardRenderer } from './card-renderer.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n: string, f: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : f;
};
const tenantId = arg('tenant', 'in-the-loop');
const rawDir = resolve(root, arg('raw', `raw/${tenantId}`));
const outDir = resolve(root, '.data', tenantId);
const tenant = JSON.parse(readFileSync(join(root, 'tenants', tenantId, 'tenant.json'), 'utf8')) as TenantManifest;
const manifest = JSON.parse(readFileSync(join(rawDir, 'manifest.json'), 'utf8')) as StreamManifest;

const records = new Map<string, Map<string, unknown>>();
const live: Envelope[] = [];
for (const seg of manifest.segments) {
  const events = parseNdjson(readFileSync(join(rawDir, seg.path), 'utf8')) as Envelope[];
  if (seg.lane === 'records') applyEvents(records, events);
  else live.push(...events);
}

const t0 = Date.now();
const result = await projectSnapshot({
  state: records,
  tenant,
  adapter,
  source: { seq: manifest.highWater.records, sha: manifest.source.sha, at: manifest.source.at },
  options: { strict: process.argv.includes('--strict') },
});
mkdirSync(join(outDir, 'docs'), { recursive: true });
mkdirSync(join(outDir, 'snapshots'), { recursive: true });
let written = 0;
let bytes = 0;
for (const [hash, doc] of result.blobs) {
  const p = join(outDir, 'docs', `${hash}.json`);
  const text = serialize(doc);
  bytes += text.length;
  if (!existsSync(p)) {
    writeFileSync(p, text);
    written += 1;
  }
}
writeFileSync(join(outDir, 'snapshots', `${result.snapshot.id}.json`), serialize(result.snapshot));
writeFileSync(join(outDir, 'latest.json'), serialize({ v: 1, tenant: tenantId, snapshot: result.snapshot.id, seq: manifest.highWater.records, at: new Date().toISOString(), generation: 1 }));
writeFileSync(join(outDir, 'records.json'), serialize(result.records));

// Link previews: render each card not rendered yet (og/<hash>.png), as the Workflow does.
mkdirSync(join(outDir, 'og'), { recursive: true });
let cards = 0;
const tc = Date.now();
for (const { hash, card } of result.cards) {
  const p = join(outDir, 'og', `${hash}.png`);
  if (existsSync(p) || process.argv.includes('--no-cards')) continue;
  writeFileSync(p, await renderCard(card, await nodeCardRenderer()));
  cards += 1;
}
if (cards) console.log(`link previews: ${cards} of ${result.cards.length} rendered (${Date.now() - tc} ms)`);

// Live samples, for the dev replayer and for local pages before the live lane runs.
mkdirSync(join(outDir, 'live', 'log'), { recursive: true });
const state = live.filter((e) => e.type === 'live-state').at(-1);
if (state) writeFileSync(join(outDir, 'live', 'state.json'), serialize(state.data));
const bySession = new Map<string, unknown[]>();
for (const e of live.filter((x) => x.type === 'log-event')) {
  const d = e.data as { session: string };
  (bySession.get(d.session) ?? bySession.set(d.session, []).get(d.session)!).push(d);
}
for (const [s, events] of bySession) writeFileSync(join(outDir, 'live', 'log', `${s}.ndjson`), events.map((x) => JSON.stringify(x)).join('\n') + '\n');

console.log(`snapshot ${result.snapshot.id}: ${Object.keys(result.snapshot.documents).length} documents, ${result.blobs.size} unique, ${written} new, ${(bytes / 1e6).toFixed(2)} MB`);
console.log(`timings: records ${result.timings.recordsMs} ms, compile ${result.timings.compileMs} ms, hash ${result.timings.hashMs} ms (total ${Date.now() - t0} ms)`);
const meta = result.blobs.get(result.snapshot.documents.meta!) as { placeholders: string[]; drafts: string[] };
if (meta.placeholders.length) console.log(`placeholders in copy: ${meta.placeholders.length} (a release compile fails until they are written)`);
if (meta.drafts.length) console.log(`drafts in copy: ${meta.drafts.join(', ')} (a release compile fails until each is approved)`);
void statSync;
void readdirSync;
