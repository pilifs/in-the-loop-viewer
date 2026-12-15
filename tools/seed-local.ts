/**
 * Local development shortcut: copy a projected document store (.data/<tenant>/, from
 * tools/project-local.ts) into the persisted local R2 the dev server reads (.wrangler/state), using the
 * same keys the projection Workflow writes in production:
 *   data/<tenant>/latest.json, data/<tenant>/snapshots/<id>.json, data/<tenant>/docs/<hash>.json
 * The proper path is the collector → /ingest/records → Workflow; this skips it for a fast start.
 *
 *   node tools/seed-local.ts [--tenant in-the-loop]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';

type R2Bucket = {
  get(k: string): Promise<{ etag: string; json(): Promise<{ epoch?: string; guarded?: boolean }> } | null>;
  head(k: string): Promise<unknown>;
  put(k: string, v: unknown, o?: unknown): Promise<unknown>;
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--tenant');
const tenant = i >= 0 ? process.argv[i + 1]! : 'in-the-loop';
if (!/^[a-z0-9-]+$/.test(tenant)) throw new Error('invalid tenant');
const src = join(root, '.data', tenant);
if (!existsSync(join(src, 'latest.json'))) throw new Error(`run tools/project-local.ts first: ${src}/latest.json is missing`);

const fixture = JSON.parse(readFileSync(join(src, 'latest.json'), 'utf8'));
if (fixture.guarded || fixture.epoch) throw new Error('guarded snapshots require verified activation');

const proxy = await getPlatformProxy<{ STATIC: R2Bucket }>({
  configPath: join(root, 'tools/seed.wrangler.jsonc'),
  persist: { path: join(root, '.wrangler/state/v3') },
  remoteBindings: false,
});
const bucket = proxy.env.STATIC;
const latest = `data/${tenant}/latest.json`;
const current = await bucket.get(latest);
const prior = await current?.json();
if (prior?.guarded || prior?.epoch || process.env.PUBLICATION_GUARD_EPOCH) {
  await proxy.dispose();
  throw new Error('fixture seeding cannot replace an active epoch');
}
const json = { httpMetadata: { contentType: 'application/json; charset=utf-8' } };
let n = 0;
for (const f of readdirSync(join(src, 'docs'))) {
  const key = `data/${tenant}/docs/${f}`;
  if (await bucket.head(key)) continue;
  await bucket.put(key, readFileSync(join(src, 'docs', f)), json);
  n += 1;
}
// Link previews live beside the documents on the static host, content-addressed: og/<hash>.png.
if (existsSync(join(src, 'og'))) {
  for (const f of readdirSync(join(src, 'og'))) {
    if (await bucket.head(`og/${f}`)) continue;
    await bucket.put(`og/${f}`, readFileSync(join(src, 'og', f)), { httpMetadata: { contentType: 'image/png', cacheControl: 'public, max-age=31536000, immutable' } });
  }
}
for (const f of readdirSync(join(src, 'snapshots'))) await bucket.put(`data/${tenant}/snapshots/${f}`, readFileSync(join(src, 'snapshots', f)), json);
const seeded = await bucket.put(latest, readFileSync(join(src, 'latest.json')), {
  ...json, onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: '*' },
});
if (!seeded) {
  await proxy.dispose();
  throw new Error('the active pointer changed while seeding');
}
// Live samples, so pages have a live state before the ingest Worker runs.
if (existsSync(join(src, 'live/state.json'))) await bucket.put(`live-samples/${tenant}/state.json`, readFileSync(join(src, 'live/state.json')), json);
if (existsSync(join(src, 'live/log'))) {
  for (const f of readdirSync(join(src, 'live/log'))) await bucket.put(`live-samples/${tenant}/log/${f}`, readFileSync(join(src, 'live/log', f)));
}
await proxy.dispose();
console.log(`seeded local R2 loop-static: ${n} new documents, pointer → ${JSON.parse(readFileSync(join(src, 'latest.json'), 'utf8')).snapshot}`);
