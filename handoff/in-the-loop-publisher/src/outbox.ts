/**
 * The outbox: immutable NDJSON segments plus a manifest, in a local folder outside both repositories.
 * The publisher writes it and knows nothing else; the viewer's collector reads it and nothing else.
 *
 *   <outbox>/segments/<lane>/<type>/<from>-<to>.ndjson   immutable, never rewritten
 *   <outbox>/schema/                                     the stream schema, shipped with the data
 *   <outbox>/manifest.json                               every segment so far, high-water marks, hashes
 *   <outbox>/state.json                                  the publisher's own memory: last hash per key
 *
 * Events are full-state upserts under a stable key, or tombstones when a key goes away, so consumers are
 * idempotent. A snapshot is every element; a change run writes only what differs from the last run.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORDER, type Elements, type Origin } from './elements.ts';
import { canonicalJson, segmentName, sha256, toNdjson, type Envelope, type Lane, type SegmentRef } from './vendor/stream.ts';
import { RAW_SCHEMA_VERSION } from './vendor/raw.ts';

const STREAM = 'in-the-loop';
const CHUNK = 2000;
const MAX_BYTES = 512 * 1024;
const here = dirname(fileURLToPath(import.meta.url));

export interface OutboxState {
  v: 1;
  stream: string;
  highWater: Record<Lane, number>;
  sha: string | null;
  /** type → key → sha256 of the last published data. */
  hashes: Record<string, Record<string, string>>;
}

export interface Manifest {
  v: 1;
  stream: string;
  schema: { version: number; path: string };
  kind: 'snapshot' | 'change';
  source: { sha: string | null; at: string; producer: { name: string; sha256: string } };
  highWater: Record<Lane, number>;
  elements: Record<string, { lane: Lane; count: number; tombstones: number; sha256: string }>;
  origins: Record<string, Origin>;
  /** Hash over the elements read from git (and the stand-in copy): equal at equal SHAs. */
  recordsSha256: string;
  segments: SegmentRef[];
  notes: string[];
}

export class Outbox {
  readonly dir: string;
  state: OutboxState;
  private manifest: Manifest | null;

  constructor(dir: string) {
    this.dir = dir;
    const s = join(dir, 'state.json');
    this.state = existsSync(s) ? JSON.parse(readFileSync(s, 'utf8')) : { v: 1, stream: STREAM, highWater: { records: 0, live: 0 }, sha: null, hashes: {} };
    const m = join(dir, 'manifest.json');
    this.manifest = existsSync(m) ? JSON.parse(readFileSync(m, 'utf8')) : null;
  }

  /**
   * Write one run. In 'snapshot' every item is written; in 'change' only items whose data changed.
   * Keys that disappeared are written as tombstones in both. Returns the new segments.
   */
  write(elements: Elements, run: { kind: 'snapshot' | 'change'; sha: string | null; commitAt: string; now: string; notes: string[]; lanes?: Lane[] }): SegmentRef[] {
    mkdirSync(this.dir, { recursive: true });
    const lanes = run.lanes ?? ['records', 'live'];
    const seq = { ...this.state.highWater };
    const written: SegmentRef[] = [];
    const summaries: Manifest['elements'] = {};
    const origins: Record<string, Origin> = {};

    for (const type of ORDER) {
      const el = elements[type];
      if (!el || !lanes.includes(el.lane)) continue;
      origins[type] = el.origin;
      const prev = this.state.hashes[type] ?? {};
      const next: Record<string, string> = {};
      const events: Array<Omit<Envelope, 'seq'>> = [];
      const at = el.origin === 'git' ? run.commitAt : run.now;
      for (const it of el.items) {
        const h = sha256(canonicalJson(it.data));
        next[it.key] = h;
        if (run.kind === 'snapshot' || prev[it.key] !== h) events.push({ v: 1, stream: STREAM, type, key: it.key, at, source: { sha: run.sha }, data: it.data });
      }
      // The live lane's log events accumulate; only records elements are whole states that can lose keys.
      let tombstones = 0;
      if (el.lane === 'records') {
        for (const key of Object.keys(prev)) {
          if (key in next) continue;
          events.push({ v: 1, stream: STREAM, type, key, at: run.now, source: { sha: run.sha }, deleted: true });
          tombstones += 1;
        }
      }
      this.state.hashes[type] = el.lane === 'records' ? next : { ...prev, ...next };
      summaries[type] = { lane: el.lane, count: el.items.length, tombstones, sha256: sha256(canonicalJson(el.items.map((i) => [i.key, i.data]))) };

      // Chunk exactly as snapshot 0 was chunked: at most 2,000 events and about 512 KB per segment.
      let cur: typeof events = [];
      let size = 0;
      const flush = () => {
        if (!cur.length) return;
        const from = seq[el.lane] + 1;
        const withSeq = cur.map((e) => ({ ...e, seq: ++seq[el.lane] })).map(({ v, stream, seq: s, type: t, key, at: a, source, data, deleted }) => ({ v, stream, seq: s, type: t, key, at: a, source, ...(deleted ? { deleted } : { data }) }));
        const text = toNdjson(withSeq);
        const path = `segments/${el.lane}/${type}/${segmentName(from, seq[el.lane])}`;
        mkdirSync(dirname(join(this.dir, path)), { recursive: true });
        // Write then rename, so a collector never reads half a segment.
        writeFileSync(join(this.dir, `${path}.tmp`), text);
        renameSync(join(this.dir, `${path}.tmp`), join(this.dir, path));
        written.push({ path, lane: el.lane, type, from, to: seq[el.lane], count: cur.length, bytes: Buffer.byteLength(text), sha256: sha256(text) });
        cur = [];
        size = 0;
      };
      for (const e of events) {
        const n = JSON.stringify(e.data ?? null).length + 200;
        if (cur.length && (cur.length >= CHUNK || size + n > MAX_BYTES)) flush();
        cur.push(e);
        size += n;
      }
      flush();
    }

    this.state.highWater = seq;
    if (lanes.includes('records')) this.state.sha = run.sha;
    const reproducible = ORDER.filter((t) => origins[t] === 'git' || origins[t] === 'viewer').map((t) => [t, summaries[t]?.sha256]);
    const manifest: Manifest = {
      v: 1,
      stream: STREAM,
      schema: { version: RAW_SCHEMA_VERSION, path: 'schema/' },
      kind: run.kind,
      source: { sha: run.sha, at: run.now, producer: { name: 'in-the-loop publisher', sha256: producerHash() } },
      highWater: seq,
      elements: { ...(this.manifest?.elements ?? {}), ...summaries },
      origins: { ...(this.manifest?.origins ?? {}), ...origins },
      recordsSha256: lanes.includes('records') ? sha256(canonicalJson(reproducible)) : (this.manifest?.recordsSha256 ?? ''),
      segments: [...(this.manifest?.segments ?? []), ...written],
      notes: run.notes,
    };
    this.manifest = manifest;
    if (!existsSync(join(this.dir, 'schema'))) cpSync(join(here, '..', 'schema'), join(this.dir, 'schema'), { recursive: true });
    writeFileSync(join(this.dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(this.dir, 'state.json'), `${JSON.stringify(this.state)}\n`);
    return written;
  }
}

function producerHash(): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (f.endsWith('.ts') || f.endsWith('.json')) files.push(`${p.slice(here.length)}\n${readFileSync(p, 'utf8')}`);
      else if (!f.includes('.')) walk(p);
    }
  };
  walk(here);
  return sha256(files.join('\n'));
}
