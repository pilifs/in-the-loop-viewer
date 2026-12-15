/**
 * Build, deploy to Cloudflare dev (ingest Worker, R2 assets, optional isolated fixtures, site
 * Worker), and commit & push to git main in one repeatable command.
 *
 *   npm run deploy:dev [-- -m "Commit message"] [--project] [--recopy] [--site-only] [--no-data|--upload-fixtures] [--no-push] [--force-upload]
 *
 * Immutable hashed objects (_astro/*, data/<tenant>/docs/*, og/*, snapshots/*) are checked via HEAD
 * against STATIC_ORIGIN (including Content-Type verification) so unchanged files are skipped.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_BUCKET = 'loop-dev-static';
const STATIC_ORIGIN = 'https://pub-46967e4e796b42d7bacb5d9271ba980f.r2.dev';
const DEV_URL = 'https://viewer-site-dev.filips-4a1.workers.dev/';

const args = process.argv.slice(2);
const has = (flag: string) => args.includes(flag);
const argValue = (flag: string, short?: string): string | null => {
  for (const f of short ? [flag, short] : [flag]) {
    const i = args.indexOf(f);
    if (i >= 0 && args[i + 1]) return args[i + 1]!;
  }
  return null;
};

const tenant = argValue('--tenant') ?? 'in-the-loop';
const commitMessage = argValue('--message', '-m');
const doRecopy = has('--recopy');
const doProject = has('--project') || doRecopy;
const siteOnly = has('--site-only');
const fixtures = has('--upload-fixtures');
if (fixtures && process.env.PUBLICATION_GUARD_EPOCH) throw new Error('protected streams cannot upload development fixtures');
if (fixtures && has('--no-data')) throw new Error('choose one of --upload-fixtures and --no-data');
if (!/^[a-z0-9-]+$/.test(tenant)) throw new Error('invalid tenant');
const fixtureRoot = `fixtures/${tenant}`;
const noPush = has('--no-push');
const forceUpload = has('--force-upload');

function run(cmd: string, cmdArgs: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; quiet?: boolean } = {}) {
  execFileSync(cmd, cmdArgs, {
    cwd: opts.cwd ?? root,
    env: { ...process.env, ...opts.env },
    stdio: opts.quiet ? ['ignore', 'ignore', 'inherit'] : 'inherit',
  });
}

function capture(cmd: string, cmdArgs: string[], cwd = root): string {
  return execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8' }).trim();
}

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.woff2':
      return 'font/woff2';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.json':
      return 'application/json; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

async function isPresentWithMime(key: string, expectedCt: string): Promise<boolean> {
  if (forceUpload) return false;
  try {
    const res = await fetch(`${STATIC_ORIGIN}/${key}`, { method: 'HEAD' });
    if (!res.ok) return false;
    const actual = (res.headers.get('content-type') ?? '').toLowerCase();
    const wantType = expectedCt.split(';')[0]!.trim().toLowerCase();
    return actual.startsWith(wantType);
  } catch {
    return false;
  }
}

function putR2(key: string, filePath: string, contentType: string, cacheControl: string) {
  run(
    'npx',
    [
      'wrangler',
      'r2',
      'object',
      'put',
      `${STATIC_BUCKET}/${key}`,
      '--file',
      filePath,
      '--remote',
      '--content-type',
      contentType,
      '--cache-control',
      cacheControl,
    ],
    { quiet: true },
  );
}

async function uploadImmutableFiles(
  entries: Array<{ key: string; file: string; ct: string }>,
  concurrency = 16,
): Promise<{ uploaded: number; skipped: number }> {
  let uploaded = 0;
  let skipped = 0;
  const results = new Array<boolean>(entries.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < entries.length) {
      const idx = cursor++;
      const e = entries[idx]!;
      results[idx] = await isPresentWithMime(e.key, e.ct);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i]!;
    if (results[i]) {
      skipped += 1;
      continue;
    }
    putR2(item.key, item.file, item.ct, 'public, max-age=31536000, immutable');
    uploaded += 1;
    console.log(`  uploaded ${item.key} (${item.ct})`);
  }
  return { uploaded, skipped };
}

// 1. Project only on explicit request. Code deployments never touch the selected data.
const dataDir = join(root, '.data', tenant);
if (doRecopy) {
  console.log('→ Recopying stand-in copy into raw stream…');
  run('npm', ['run', 'recopy']);
}
if (doProject || (fixtures && !existsSync(join(dataDir, 'latest.json')))) {
  console.log('→ Projecting local snapshot…');
  run('npm', ['run', 'project']);
}

if (fixtures) {
  const input = JSON.parse(readFileSync(join(dataDir, 'latest.json'), 'utf8'));
  if (input.guarded || input.epoch) throw new Error('only legacy local fixtures are eligible for fixture upload');
}

// 2. Build @loop/site for Cloudflare dev
console.log('→ Building @loop/site for dev…');
run('npm', ['run', '-w', '@loop/site', 'build'], {
  env: {
    CLOUDFLARE_ENV: 'dev',
    STATIC_ORIGIN,
    LOOP_DEV_INGEST: '0',
  },
});

// 3. Deploy ingest Worker first (site binds to FactoryLive DO)
if (!siteOnly) {
  console.log('→ Deploying viewer-ingest-dev…');
  run('npx', ['wrangler', 'deploy', '--env', 'dev'], { cwd: join(root, 'apps/ingest') });
}

// 4. Upload _astro/* static assets with explicit MIME types
console.log('→ Syncing _astro/* assets to loop-dev-static…');
const astroDir = join(root, 'apps/site/dist/client/_astro');
const astroEntries = readdirSync(astroDir).map((name) => {
  const file = join(astroDir, name);
  return { key: `_astro/${name}`, file, ct: contentTypeFor(file) };
});
const astroStats = await uploadImmutableFiles(astroEntries);
console.log(`  _astro/*: ${astroStats.uploaded} uploaded, ${astroStats.skipped} unchanged`);

// 5. Upload projected snapshot docs, OG cards, snapshot manifest, and latest.json
let snapshotId: string | null = null;
if (fixtures) {
  const latestPath = join(dataDir, 'latest.json');
  const latest = JSON.parse(readFileSync(latestPath, 'utf8')) as { snapshot: string };
  snapshotId = latest.snapshot;
  const snapPath = join(dataDir, 'snapshots', `${snapshotId}.json`);
  const snap = JSON.parse(readFileSync(snapPath, 'utf8')) as { documents: Record<string, string> };

  console.log(`→ Syncing snapshot ${snapshotId} to loop-dev-static…`);
  const uniqueHashes = [...new Set(Object.values(snap.documents))];
  const docEntries = uniqueHashes.map((h) => ({
    key: `${fixtureRoot}/docs/${h}.json`,
    file: join(dataDir, 'docs', `${h}.json`),
    ct: 'application/json; charset=utf-8',
  }));
  const docStats = await uploadImmutableFiles(docEntries);
  console.log(`  docs: ${docStats.uploaded} uploaded, ${docStats.skipped} unchanged`);

  const ogDir = join(dataDir, 'og');
  if (existsSync(ogDir)) {
    const ogEntries = readdirSync(ogDir)
      .filter((f) => f.endsWith('.png'))
      .map((f) => ({ key: `${fixtureRoot}/og/${f}`, file: join(ogDir, f), ct: 'image/png' }));
    const ogStats = await uploadImmutableFiles(ogEntries);
    console.log(`  og cards: ${ogStats.uploaded} uploaded, ${ogStats.skipped} unchanged`);
  }

  const snapStats = await uploadImmutableFiles([
    { key: `${fixtureRoot}/snapshots/${snapshotId}.json`, file: snapPath, ct: 'application/json; charset=utf-8' },
  ]);
  if (snapStats.uploaded) console.log(`  snapshot manifest uploaded`);

  // Check remote latest.json before overwriting pointer
  let remoteSnap: string | null = null;
  if (!forceUpload) {
    try {
      const r = await fetch(`${STATIC_ORIGIN}/${fixtureRoot}/latest.json`);
      if (r.ok) remoteSnap = ((await r.json()) as { snapshot?: string }).snapshot ?? null;
    } catch {
      remoteSnap = null;
    }
  }
  if (forceUpload || remoteSnap !== snapshotId) {
    putR2(`${fixtureRoot}/latest.json`, latestPath, 'application/json; charset=utf-8', 'public, max-age=15');
    console.log(`  pointer updated → ${snapshotId}`);
  } else {
    console.log(`  pointer already at ${snapshotId}`);
  }
}

// 6. Deploy site Worker
console.log('→ Deploying viewer-site-dev…');
run('npx', ['wrangler', 'deploy', '--env', 'dev'], { cwd: join(root, 'apps/site') });

// 7. Commit (excluding planning-handoff/) and push to origin main
if (!noPush) {
  const branch = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') {
    throw new Error(`refusing to push: current branch is "${branch}", expected "main"`);
  }
  const status = capture('git', ['status', '--porcelain', '--', '.', ':!planning-handoff']);
  if (status) {
    console.log('→ Committing changes to main (excluding planning-handoff/)…');
    run('git', ['add', '-A', '--', '.', ':!planning-handoff']);
    const msg = commitMessage ?? `Deploy to dev${snapshotId ? ` (${snapshotId})` : ''}`;
    run('git', ['commit', '-m', msg]);
  } else {
    console.log('→ Working tree clean (excluding planning-handoff/); skipping commit');
  }
  console.log('→ Pushing main to origin…');
  run('git', ['push', 'origin', 'main']);
}

console.log(`\nDone: ${DEV_URL}${snapshotId ? ` (snapshot ${snapshotId})` : ''}`);
