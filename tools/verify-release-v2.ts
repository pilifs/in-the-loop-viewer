import { loadChain } from './release-chain.ts';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyEvents,
  parseNdjson,
  RECORD_TYPES,
  STREAM_SCHEMAS,
  StreamValidator,
  type CoverageMap,
  type Envelope,
  type RawState,
  type StreamManifest,
  type TenantManifest,
} from '../packages/contract/src/index.ts';
import { projectSnapshot } from '../packages/compiler/src/project.ts';
import adapter from '../packages/adapters/in-the-loop/src/index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name: string): string | null => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : null;
};

const sha256 = (buf: Buffer | Uint8Array | string) => createHash('sha256').update(buf).digest('hex');

const strict = true;
const strip = true;
const smoke = process.argv.includes('--smoke');
const selected = {
  epoch: arg('epoch') ?? process.env.RELEASE_V2_EPOCH ?? '',
  through: Number(arg('through') ?? process.env.RELEASE_V2_THROUGH),
  batchId: arg('batch-id') ?? process.env.RELEASE_V2_BATCH_ID ?? '',
  sourceSha: arg('source-sha') ?? process.env.RELEASE_V2_SOURCE_SHA ?? '',
};
const readyDirArg = arg('ready-dir') ?? (process.env.RELEASE_V2_READY_DIR || null);

if (!smoke && !readyDirArg) throw new Error('Release requires an explicit frozen records directory');
if (smoke && readyDirArg) throw new Error('Smoke fixture cannot replace a real release input');

// 1. Verify published v2 schema bundle digests & 222-byte interop vector.
const v2Dir = join(root, 'packages/contract/schemas/streams/in-the-loop/v2');
const digests = JSON.parse(readFileSync(join(v2Dir, 'digests.json'), 'utf8')) as {
  schema: string;
  bundleSha256: string;
  files: Record<string, { bytes: number; sha256: string }>;
};
if (digests.schema !== 'in-the-loop@2') throw new Error(`unexpected schema in digests.json: ${digests.schema}`);
for (const [rel, expected] of Object.entries(digests.files)) {
  const buf = readFileSync(join(v2Dir, rel));
  const actual = sha256(buf);
  if (actual !== expected.sha256 || buf.length !== expected.bytes) {
    throw new Error(`v2 bundle digest mismatch for ${rel}: ${actual} (${buf.length}B) !== ${expected.sha256} (${expected.bytes}B)`);
  }
}
const listing = Object.keys(digests.files).sort().map(k => digests.files[k]!.sha256 + '  ' + k + '\n').join('');
if (sha256(listing) !== digests.bundleSha256 || digests.bundleSha256 !==
    'de4fa49767aadfd7c97570052edbafcbfa2a2366c86f3248b1c8264708478e26') throw new Error('Unpinned schema bundle');
const vectorBytes = readFileSync(join(v2Dir, 'vectors/commit-day-interop.ndjson'));
const vectorSha = sha256(vectorBytes);
const EXPECTED_VECTOR_SHA = '5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874';
if (vectorBytes.length !== 222 || vectorSha !== EXPECTED_VECTOR_SHA) {
  throw new Error(`interop vector mismatch: ${vectorBytes.length} bytes, sha=${vectorSha}`);
}
console.log(`v2 contract bundle OK: ${Object.keys(digests.files).length} files, bundleSha256=${digests.bundleSha256}`);

// 2. Verify snapshot 0 historical fixture stays intact and strict mode enforces placeholder/draft rejection.
const tenant = JSON.parse(readFileSync(join(root, 'tenants/in-the-loop/tenant.json'), 'utf8')) as TenantManifest;
const snap0Dir = join(root, 'raw/in-the-loop');
const snap0Manifest = JSON.parse(readFileSync(join(snap0Dir, 'manifest.json'), 'utf8')) as StreamManifest;
const snap0State: RawState = new Map();
for (const seg of snap0Manifest.segments) {
  if (seg.lane !== 'records') continue;
  applyEvents(snap0State, parseNdjson(readFileSync(join(snap0Dir, seg.path), 'utf8')) as Envelope[]);
}
let snap0Rejected = false;
try {
  await projectSnapshot({
    state: snap0State,
    tenant,
    adapter,
    source: { seq: snap0Manifest.highWater.records, sha: snap0Manifest.source.sha, at: snap0Manifest.source.at },
    options: { strict: true },
  });
} catch (err) {
  const msg = String(err);
  if (!msg.includes('placeholder') && !msg.includes('draft')) throw err;
  snap0Rejected = true;
}
if (!snap0Rejected) throw new Error('expected strict compile on historical snapshot 0 to fail on placeholders/drafts');
console.log('snapshot 0 historical fixture strict guard OK (placeholders/drafts properly rejected)');

// 3. Build or load v2 production inputs with approved copy, strip dev-only fields, validate, and strict compile.
const v2Validator = new StreamValidator(STREAM_SCHEMAS['in-the-loop@2']!);

async function buildSmokeFixture(): Promise<{
  state: RawState;
  seq: number;
  sha: string;
  at: string;
  coverage: CoverageMap;
}> {
  // The historical fixture is never used for a release decision.
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const at = '2026-12-14T06:00:00.000Z';
  const state: RawState = new Map();

  // Upgrade every record from snapshot 0 to v2 schema shape, stripping dev-only fields through the real v2 validator!
  const standIn = JSON.parse(readFileSync(join(root, 'tools/ad-hoc-pull/stand-in-copy.json'), 'utf8')) as {
    copy: Array<{ page: string; slot: string; format: 'text' | 'markdown' | 'json'; text: string; draft?: boolean }>;
  };
  const sampleCopy = standIn.copy.filter(c => !c.slot.startsWith('RC-')).map((c) => ({
    key: c.page + '.' + c.slot,
    data: { page: c.page, slot: c.slot, format: c.format,
      text: c.draft || (c.format !== 'json' && c.text.includes('[')) ? 'Synthetic smoke test' : c.text,
      origin: 'llm-dlc/site/copy.json' },
  }));

  // Build valid v2 envelopes covering all 13 record types (real snapshot 0 changes/issues/sessions/jobs upgraded to v2 + approved copy).
  const byType = new Map<string, Array<{ key: string; data: unknown }>>();
  for (const t of RECORD_TYPES) byType.set(t, []);

  // Copy approved site-copy slots
  for (const c of sampleCopy) byType.get('site-copy')!.push(c);

  // Sample realistic v2 records from snapshot 0 (upgraded with mandatory v2 fields)
  for (const [key, val] of (snap0State.get('change') ?? new Map()).entries()) {
    if (byType.get('change')!.length < 25 || key === 'pr:github.com/fasterxml/jackson-core#1825')
      byType.get('change')!.push({ key, data: val });
  }
  for (const [key, val] of (snap0State.get('issue') ?? new Map()).entries()) {
    const v = val as Record<string, unknown>;
    byType.get('issue')!.push({
      key,
      data: {
        ...v,
        current: Boolean(v.confirmed),
        publicStatus: v.confirmed ? 'registered' : 'candidate',
      },
    });
  }
  for (const [key, val] of (snap0State.get('session') ?? new Map()).entries()) {
    const v = val as Record<string, unknown>;
    byType.get('session')!.push({
      key,
      data: {
        ...v,
        archiveState: 'pending',
        publicUrl: null,
      },
    });
    if (byType.get('session')!.length >= 20) break;
  }
  for (const [key, val] of (snap0State.get('job') ?? new Map()).entries()) {
    const v = val as Record<string, unknown>;
    byType.get('job')!.push({
      key,
      data: {
        ...v,
        executionStatus: typeof v.status === 'string' ? v.status : null,
        fulfillmentStatus: null,
        conclusion: null,
        derived: true,
      },
    });
    if (byType.get('job')!.length >= 20) break;
  }
  for (const passthrough of ['brief', 'family', 'case', 'commit-day', 'usage-day', 'landing', 'trace-archive', 'queue'] as const) {
    for (const [key, val] of (snap0State.get(passthrough) ?? new Map()).entries()) {
      byType.get(passthrough)!.push({ key, data: passthrough === 'case' ? { ...(val as object), brief: null } : val });
      if (byType.get(passthrough)!.length >= 15) break;
    }
  }

  let seq = 0;
  for (const type of [...RECORD_TYPES].sort()) {
    const rows = byType.get(type)!.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (rows.length === 0) throw new Error(`missing v2 sample rows for record type ${type}`);
    const segFrom = seq + 1;
    const lines: string[] = [];
    for (const row of rows) {
      seq += 1;
      lines.push(
        JSON.stringify({
          v: 1,
          stream: 'in-the-loop',
          seq,
          type,
          key: row.key,
          at,
          source: { sha },
          data: row.data,
        }),
      );
    }
    const rawBytes = new TextEncoder().encode(lines.join('\n') + '\n');
    const prepared = await v2Validator.prepareForStorage(rawBytes, {
      expectedLane: 'records',
      expectedFrom: segFrom,
      expectedTo: seq,
      expectedType: type,
      stripDevOnly: strip,
    });
    if (!prepared.ok) {
      throw new Error(`v2 production strip+validate failed for ${type}: ${prepared.problems.slice(0, 5).join('; ')}`);
    }
    applyEvents(state, parseNdjson(prepared.storedNdjson) as Envelope[]);
  }

  const coverage = Object.fromEntries(RECORD_TYPES.map((t) => [t, 'complete'])) as CoverageMap;
  return { state, seq, sha, at, coverage };
}

const candidate = readyDirArg ? await loadChain(readyDirArg, selected) : null;
const prod = candidate ?? await buildSmokeFixture();
const res = await projectSnapshot({
  state: prod.state,
  tenant,
  adapter,
  source: { seq: prod.seq, sha: prod.sha, at: prod.at },
  coverage: prod.coverage,
  epoch: candidate?.epoch,
  options: { strict },
});

// Verify insertion-order determinism on the production v2 projection.
const reversed: RawState = new Map();
for (const [t, m] of [...prod.state.entries()].reverse()) {
  reversed.set(t, new Map([...m.entries()].reverse()));
}
const resRev = await projectSnapshot({
  state: reversed,
  tenant,
  adapter,
  source: { seq: prod.seq, sha: prod.sha, at: prod.at },
  coverage: prod.coverage,
  epoch: candidate?.epoch,
  options: { strict },
});
if (res.snapshot.id !== resRev.snapshot.id) {
  throw new Error(`nondeterministic production v2 snapshot: ${res.snapshot.id} !== ${resRev.snapshot.id}`);
}

const meta = res.blobs.get(res.snapshot.documents.meta!) as {
  placeholders: string[];
  drafts: string[];
  tenant: { links: { blobBase: string } };
};
if (meta.placeholders.length !== 0 || meta.drafts.length !== 0) {
  throw new Error(`strict release gate failed: placeholders=${meta.placeholders.length}, drafts=${meta.drafts.length}`);
}
if (!meta.tenant.links.blobBase.includes(prod.sha)) {
  throw new Error(`expected SHA-pinned blobBase (${prod.sha}), got ${meta.tenant.links.blobBase}`);
}

if (candidate) {
  const release = { ...selected, snapshot: res.snapshot.id };
  const evidence = { release, schema: digests.schema, bundle: digests.bundleSha256, tenant: tenant.id,
    coverage: prod.coverage, inputDigest: candidate.inputDigest, compiler: res.snapshot.compiler,
    documents: res.snapshot.documents };
  if (arg('evidence')) writeFileSync(arg('evidence')!, JSON.stringify(evidence) + '\n', {flag:'wx',mode:0o600});
  console.log(JSON.stringify(release));
}
console.log(
  `v2 ${smoke ? 'synthetic smoke test' : 'strict release gate'} OK: snapshot=${res.snapshot.id}, docs=${Object.keys(res.snapshot.documents).length}, seq=${prod.seq}, strip=${strip}, placeholders=0, drafts=0, deterministic=true`,
);
