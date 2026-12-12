/**
 * Writes a snapshot in the outbox format: segments per element, in a fixed order, then the manifest.
 * Shared by the pull (pull.ts) and the copy refresh (recopy.ts), so both write the same bytes for the
 * same elements.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson } from '../../packages/contract/src/identity.ts';
import { toNdjson, segmentName, type Envelope, type Lane, type SegmentRef, type StreamManifest } from '../../packages/contract/src/envelope.ts';
import { RAW_SCHEMA_VERSION, type RawElementTypes, type RawType } from '../../packages/adapters/in-the-loop/src/raw.ts';
import { StreamValidator } from '../../packages/contract/src/validate.ts';
import { STREAM_SCHEMAS } from '../../packages/contract/src/streams.ts';

export const STREAM = 'in-the-loop';
export type Origin = 'git' | 'disk' | 'viewer';
export type Elements = { [K in RawType]?: { lane: Lane; origin: Origin; items: Array<{ key: string; data: RawElementTypes[K] }> } };

export const ORDER: RawType[] = [
  'site-copy', 'trace-archive', 'commit-day', 'usage-day', 'session', 'change', 'issue', 'job', 'brief', 'queue', 'family', 'case', 'landing',
  'live-state', 'log-event',
];

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** The pull's own files, hashed: the manifest names the producer. */
export function producerSha(here: string): string {
  const files = readdirSync(here).filter((f) => f.endsWith('.ts') || f.endsWith('.json')).sort();
  return sha256(files.map((f) => `${f}\n${readFileSync(join(here, f), 'utf8')}`).join('\n'));
}

export interface SnapshotInput {
  root: string;
  out: string;
  elements: Elements;
  sha: string;
  /** `at` of elements read from git (the pinned commit's time) and of the rest (the pull's time). */
  commitAt: string;
  pulledAt: string;
  producer: string;
  notes: string[];
}

export function writeSnapshot(input: SnapshotInput): StreamManifest {
  const { root, out, elements, notes } = input;
  const validator = new StreamValidator(STREAM_SCHEMAS['in-the-loop@1']!);
  if (existsSync(join(out, 'segments'))) rmSync(join(out, 'segments'), { recursive: true });
  mkdirSync(out, { recursive: true });

  const seq: Record<Lane, number> = { records: 0, live: 0 };
  const segments: SegmentRef[] = [];
  const summaries: StreamManifest['elements'] = {};
  const origins: Record<string, Origin> = {};
  const CHUNK = 2000;
  const MAX_BYTES = 512 * 1024;
  for (const type of ORDER) {
    const el = elements[type];
    if (!el) continue;
    origins[type] = el.origin;
    summaries[type] = {
      lane: el.lane,
      count: el.items.length,
      tombstones: 0,
      sha256: sha256(canonicalJson(el.items.map((i) => [i.key, i.data]))),
    };
    // Segments hold at most CHUNK events and about MAX_BYTES, so each fits one ingest request.
    const chunks: Array<Array<(typeof el.items)[number]>> = [];
    let cur: Array<(typeof el.items)[number]> = [];
    let size = 0;
    for (const it of el.items) {
      const n = JSON.stringify(it.data).length + 200;
      if (cur.length && (cur.length >= CHUNK || size + n > MAX_BYTES)) {
        chunks.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(it);
      size += n;
    }
    if (cur.length) chunks.push(cur);
    for (const chunk of chunks) {
      const from = seq[el.lane] + 1;
      const events: Envelope[] = chunk.map((it) => ({
        v: 1,
        stream: STREAM,
        seq: ++seq[el.lane],
        type,
        key: it.key,
        at: el.origin === 'git' ? input.commitAt : input.pulledAt,
        source: { sha: input.sha },
        data: it.data,
      }));
      const text = toNdjson(events);
      // The ingest refuses a segment that fails the schema: catch it here, before anything is written.
      const report = validator.checkSegment(text);
      if (!report.ok) throw new Error(`${type} ${from}-${seq[el.lane]} fails the schema:\n  ${report.problems.join('\n  ')}`);
      const path = `segments/${el.lane}/${type}/${segmentName(from, seq[el.lane])}`;
      mkdirSync(dirname(join(out, path)), { recursive: true });
      writeFileSync(join(out, path), text);
      segments.push({ path, lane: el.lane, type, from, to: seq[el.lane], count: chunk.length, bytes: Buffer.byteLength(text), sha256: sha256(text) });
    }
  }

  // The schema ships with the data.
  const schemaSrc = join(root, 'packages/contract/schemas/streams/in-the-loop/v1');
  if (existsSync(schemaSrc)) {
    rmSync(join(out, 'schema'), { recursive: true, force: true });
    cpSync(schemaSrc, join(out, 'schema'), { recursive: true });
  } else notes.push('schema folder missing: write packages/contract/schemas/streams/in-the-loop/v1 first');

  const reproducible = ORDER.filter((t) => origins[t] === 'git' || origins[t] === 'viewer').map((t) => [t, summaries[t]?.sha256]);
  const diskNote = `elements read from disk at pull time (not reproducible from the SHA): ${ORDER.filter((t) => origins[t] === 'disk').join(', ')}`;
  if (!notes.includes(diskNote)) notes.push(diskNote);

  const manifest: StreamManifest & { origins: Record<string, Origin> } = {
    v: 1,
    stream: STREAM,
    schema: { version: RAW_SCHEMA_VERSION, path: 'schema/' },
    kind: 'snapshot',
    source: { sha: input.sha, at: input.pulledAt, producer: { name: 'tools/ad-hoc-pull', sha256: input.producer } },
    highWater: { records: seq.records, live: seq.live },
    elements: summaries,
    origins,
    recordsSha256: sha256(canonicalJson(reproducible)),
    segments,
    notes,
  };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
