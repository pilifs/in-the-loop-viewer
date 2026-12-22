/**
 * End-to-end integration test suite for the v2 viewer ingestion, projection, live terminal,
 * withdrawal, and rollback pipeline:
 *   - Runs the REAL apps/ingest Worker fetch handler, FactoryRecords DO, FactoryLive DO,
 *     runProjectionPipeline, and collector/src/ready.ts against an in-memory conditional R2
 *     and Node's built-in SQLite (node:sqlite DatabaseSync) + real disk outbox & receipts.
 *   - Exercises ALL acceptance criteria and failure scenarios from Brief B, plus latency
 *     measurements and a complete rollback drill preserving prior withdrawals.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Stub Workers-only WASM/bin card module before importing apps/ingest.
vi.mock('../../apps/ingest/src/cards.ts', () => ({
  renderMissingCards: async (bucket: { head(k: string): Promise<unknown>; put(k: string, v: Uint8Array, o?: unknown): Promise<unknown> }, cards: Array<{ hash: string }>) => {
    let written = 0;
    for (const c of cards) {
      const key = `og/${c.hash}.png`;
      if (await bucket.head(key)) continue;
      // Minimal valid 1200x630 PNG header stub for fast pipeline tests (real PNG rendering tested in tools/test/cards.test.ts).
      await bucket.put(key, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
        httpMetadata: { contentType: 'image/png', cacheControl: 'public, max-age=31536000, immutable' },
      });
      written += 1;
    }
    return written;
  },
}));

import {
  BATCH_FORMAT,
  RECEIPT_FORMAT,
  RECORD_TYPES,
  canonicalJson,
  parseSegmentRelPath,
  type BatchManifest,
  type BatchReceipt,
  type CoverageMap,
  type Pointer,
} from '../../packages/contract/src/index.ts';
import worker, { FactoryLive, FactoryRecords } from '../../apps/ingest/src/index.ts';
import { runProjectionPipeline, type ProjectionStepHooks } from '../../apps/ingest/src/projection.ts';
import { doName, type Env, type ProjectionParams } from '../../apps/ingest/src/env.ts';
import { drainReadyLane, PermanentLaneError, runReadyCollector, type ReadyCollectorOptions } from '../../collector/src/ready.ts';
import { IngestClient } from '../../collector/client.ts';
import { sign } from '../../apps/ingest/src/auth.ts';
import editorial from '../../packages/compiler/src/copy-policy.json' with { type: 'json' };

// ---- Test harness: real node:sqlite SqlStorage + conditional R2 + DO namespace ---------------------

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

function createSqlStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    transactionSync<T>(fn: () => T) {
      db.exec('BEGIN');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      if (/^SELECT\b/i.test(trimmed)) {
        const rows = db.prepare(query).all(...(bindings as never[])) as T[];
        return {
          toArray: () => rows,
          one: () => rows[0]!,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      }
      db.prepare(query).run(...(bindings as never[]));
      return {
        toArray: () => [] as T[],
        one: () => undefined as unknown as T,
        [Symbol.iterator]: () => [][Symbol.iterator](),
      };
    },
  };
}

class MemoryR2 {
  objects = new Map<string, { bytes: Uint8Array; etag: string; httpMetadata?: Record<string, string> }>();
  private ver = 0;

  async head(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.bytes.length, etag: o.etag, httpMetadata: o.httpMetadata };
  }

  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    const copy = new Uint8Array(o.bytes);
    return {
      key,
      size: copy.length,
      etag: o.etag,
      httpMetadata: o.httpMetadata,
      text: async () => new TextDecoder().decode(copy),
      json: async <T = unknown>() => JSON.parse(new TextDecoder().decode(copy)) as T,
      arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
    };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | Uint8Array,
    opts?: { httpMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } },
  ) {
    const existing = this.objects.get(key);
    if (opts?.onlyIf?.etagDoesNotMatch === '*' && existing) return null;
    if (opts?.onlyIf?.etagMatches !== undefined && (!existing || existing.etag !== opts.onlyIf.etagMatches)) return null;
    const bytes =
      typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof Uint8Array
          ? new Uint8Array(value)
          : new Uint8Array(value);
    const etag = `e-${++this.ver}-${sha256(bytes).slice(0, 12)}`;
    this.objects.set(key, { bytes, etag, httpMetadata: opts?.httpMetadata });
    return { key, size: bytes.length, etag };
  }

  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }

  async list(opts?: { prefix?: string; cursor?: string; limit?: number }) {
    const prefix = opts?.prefix ?? '';
    const matched = [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, o]) => ({ key, size: o.bytes.length, etag: o.etag }));
    return { objects: matched, truncated: false, cursor: undefined };
  }
}

interface TestCluster {
  env: Env;
  raw: MemoryR2;
  staticBucket: MemoryR2;
  recordsDos: Map<string, { instance: FactoryRecords; getAlarm: () => number | null }>;
  liveDos: Map<string, { instance: FactoryLive; getAlarm: () => number | null }>;
  createdWorkflows: Array<{ id: string; params: ProjectionParams }>;
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  admin: (path: string, init?: RequestInit) => Promise<Response>;
  runPendingProjection: (hooks?: ProjectionStepHooks) => Promise<Awaited<ReturnType<typeof runProjectionPipeline>> | null>;
}

function createCluster(opts: {
  destination?: string;
  devFields?: 'keep' | 'strip';
  strictCopy?: boolean;
  allowPartialCoverage?: boolean;
  liveRetentionMs?: number;
  autoRunWorkflow?: boolean;
} = {}): TestCluster {
  const raw = new MemoryR2();
  const staticBucket = new MemoryR2();
  const recordsDos = new Map<string, { instance: FactoryRecords; getAlarm: () => number | null }>();
  const liveDos = new Map<string, { instance: FactoryLive; getAlarm: () => number | null }>();
  const createdWorkflows: Array<{ id: string; params: ProjectionParams }> = [];
  let pendingRuns: Array<{ id: string; params: ProjectionParams }> = [];

  const makeCtx = () => {
    let alarm: number | null = null;
    const sql = createSqlStorage();
    return {
      getAlarm: () => alarm,
      ctx: {
        storage: {
          sql,
          transactionSync: sql.transactionSync,
          getAlarm: async () => alarm,
          setAlarm: async (t: number) => {
            alarm = t;
          },
          deleteAlarm: async () => {
            alarm = null;
          },
        },
        waitUntil: (_p: Promise<unknown>) => {},
      } as unknown as DurableObjectState,
    };
  };

  const env = {
    ENVIRONMENT: opts.destination ?? 'local',
    DESTINATION: opts.destination ?? 'local',
    STRICT_COPY: opts.strictCopy ? 'true' : 'false',
    DEV_FIELDS: opts.devFields ?? 'keep',
    ...(opts.allowPartialCoverage ? { ALLOW_PARTIAL_COVERAGE: 'true' } : {}),
    LIVE_RETENTION_MS: String(opts.liveRetentionMs ?? 86_400_000),
    INGEST_KEYS: JSON.stringify({ 'in-the-loop': 'test-ingest-secret' }),
    ADMIN_TOKEN: 'test-admin-secret',
    RAW: raw as unknown as R2Bucket,
    STATIC: staticBucket as unknown as R2Bucket,
    FACTORY_RECORDS: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = String(id);
        let entry = recordsDos.get(name);
        if (!entry) {
          const { ctx, getAlarm } = makeCtx();
          entry = { instance: new FactoryRecords(ctx, env), getAlarm };
          recordsDos.set(name, entry);
        }
        return entry.instance as unknown as DurableObjectStub<FactoryRecords>;
      },
    } as unknown as DurableObjectNamespace<FactoryRecords>,
    FACTORY_LIVE: {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = String(id);
        let entry = liveDos.get(name);
        if (!entry) {
          const { ctx, getAlarm } = makeCtx();
          entry = { instance: new FactoryLive(ctx, env), getAlarm };
          liveDos.set(name, entry);
        }
        return entry.instance as unknown as DurableObjectStub<FactoryLive>;
      },
    } as unknown as DurableObjectNamespace<FactoryLive>,
    PROJECTION: {
      create: async (arg: { id: string; params: ProjectionParams }) => {
        createdWorkflows.push(arg);
        pendingRuns.push(arg);
        return { id: arg.id };
      },
    } as unknown as Workflow<ProjectionParams>,
  } as Env;

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(typeof input === 'string' ? input : input.toString(), init);
    return worker.fetch(req, env);
  };

  const admin = (path: string, init: RequestInit = {}) =>
    fetchImpl(`https://ingest.local${path}`, {
      ...init,
      headers: {
        authorization: 'Bearer test-admin-secret',
        'content-type': 'application/json',
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  const runPendingProjection = async (hooks?: ProjectionStepHooks) => {
    const next = pendingRuns.shift();
    if (!next) return null;
    return runProjectionPipeline(env, next.params, hooks);
  };

  return { env, raw, staticBucket, recordsDos, liveDos, createdWorkflows, fetch: fetchImpl, admin, runPendingProjection };
}

// ---- Fixture builder: v2 outbox ready batches (exact 13-type shared interop + custom batches) ------

const pad9 = (n: number) => String(n).padStart(9, '0');
const ALL_COMPLETE: CoverageMap = Object.fromEntries(RECORD_TYPES.map((t) => [t, 'complete'])) as CoverageMap;

function receiptPath(outboxRoot: string, epoch: string, dest: string, lane: 'records' | 'live', batchId: string): string {
  return join(outboxRoot, epoch, 'receipts', dest, lane, `${batchId}.json`);
}

function readReceipt(outboxRoot: string, epoch: string, dest: string, lane: 'records' | 'live', batchId: string): BatchReceipt | null {
  const p = receiptPath(outboxRoot, epoch, dest, lane, batchId);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as BatchReceipt;
}

function makeCollectorOpts(
  outboxRoot: string,
  epoch: string,
  destination: string,
  fetchImpl: typeof fetch,
  extra: Partial<ReadyCollectorOptions> = {},
): ReadyCollectorOptions {
  return {
    outboxRoot,
    epoch,
    destination,
    tenant: 'in-the-loop',
    client: new IngestClient('https://ingest.local', 'in-the-loop', 'test-ingest-secret', () => {}, {
      fetchImpl,
      maxRetries: 0,
      baseBackoffMs: 5,
    }),
    log: () => {},
    ...extra,
  };
}

function writeReadyBatch(
  outboxRoot: string,
  spec: {
    epoch: string;
    dirEpoch?: string;
    lane: 'records' | 'live';
    kind: 'snapshot' | 'changes' | 'live';
    previous: string | null;
    sha: string | null;
    at: string;
    coverage: CoverageMap | null;
    segments: Array<{
      type: string;
      from: number;
      to: number;
      lines: Array<Record<string, unknown>>;
    }>;
  },
): { batchId: string; batchDir: string; manifest: BatchManifest; manifestBytes: Buffer } {
  const segEntries: BatchManifest['segments'] = [];
  const segFiles: Array<{ rel: string; bytes: Buffer }> = [];

  for (const seg of spec.segments) {
    const rel = `segments/${spec.lane}/${seg.type}/${pad9(seg.from)}-${pad9(seg.to)}.ndjson`;
    const parsed = parseSegmentRelPath(rel);
    if (!parsed.ok) throw new Error(parsed.error);
    const body = seg.lines.map((l) => canonicalJson(l)).join('\n') + '\n';
    const bytes = Buffer.from(body, 'utf8');
    segEntries.push({
      path: rel,
      from: seg.from,
      to: seg.to,
      count: seg.lines.length,
      bytes: bytes.length,
      sha256: sha256(bytes),
    });
    segFiles.push({ rel, bytes });
  }

  const from = segEntries[0]!.from;
  const to = segEntries[segEntries.length - 1]!.to;
  const manifest: BatchManifest = {
    format: BATCH_FORMAT,
    stream: 'in-the-loop',
    schema: 'in-the-loop@2',
    epoch: spec.epoch,
    lane: spec.lane,
    kind: spec.kind,
    source: { sha: spec.sha, at: spec.at },
    coverage: spec.coverage,
    previous: spec.previous,
    from,
    to,
    segments: segEntries,
  };
  const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`, 'utf8');
  const batchId = sha256(manifestBytes);
  const batchDir = join(outboxRoot, spec.dirEpoch ?? spec.epoch, 'ready', spec.lane, batchId);
  for (const f of segFiles) {
    const abs = join(batchDir, f.rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, f.bytes);
  }
  writeFileSync(join(batchDir, 'manifest.json'), manifestBytes);
  return { batchId, batchDir, manifest, manifestBytes };
}

function buildSharedRecords(
  at: string,
  opts: { sessionUrl?: string | null; withDevOnly?: boolean } = {},
): Array<{ type: string; key: string; data: Record<string, unknown> }> {
  return [
    {
      type: 'brief',
      key: 'demo-brief',
      data: {
        name: 'demo-brief',
        path: 'llm-dlc/loops/demo-brief.md',
        title: 'Demo brief',
        byline: 'Implementation brief · 9 December 2026',
        lead: ['A brief verifying demo changes.'],
        sections: [{ level: 2, heading: 'Scope', words: 42 }],
        words: 120,
        cohort: [{ case: 'T1', prUrl: 'https://github.com/acme/demo/pull/1', prLabel: 'Acme Demo #1', title: 'Fix edge case' }],
      },
    },
    {
      type: 'case',
      key: 'demo-case',
      data: {
        name: 'demo-case',
        kind: 'pull-requests',
        state: 'domain',
        done: ['setup-land'],
        runs: { domain: 'demo-case' },
        settings: { model: 'claude-sonnet-4-6', effort: 'high' },
        added: at,
        ended: null,
        family: 'demo-family',
        member: { parent: 'demo-family', position: 't1-demo' },
        brief: 'llm-dlc/loops/demo-brief.md',
        deadLetter: false,
        flagged: null,
      },
    },
    {
      type: 'change',
      key: 'pr:github.com/acme/demo#1',
      data: {
        id: 'pr:github.com/acme/demo#1',
        origin: 'open-source',
        upstream: {
          url: 'https://github.com/acme/demo/pull/1',
          repository: 'https://github.com/acme/demo',
          org: 'acme',
          repo: 'demo',
          kind: 'pull-request',
          number: 1,
          commit: null,
        },
        system: null,
        title: 'Fix edge case in Demo',
        verifiedAt: at,
        reviews: [
          {
            path: 'verification/projects/acme/demo/1/aaaa-bbbb',
            summary: 'Checks edge case',
            revisions: { parent: 'aaaa', fix: 'bbbb' },
            claims: [
              {
                id: 'c1',
                role: 'Intent',
                statement: 'Handles null cleanly.',
                sides: {
                  parent: { kind: 'finite original JVM', conclusion: 'unexpected difference' },
                  fix: { kind: 'formal proof', conclusion: 'established' },
                },
              },
            ],
          },
        ],
        examples: [],
      },
    },
    {
      type: 'commit-day',
      key: '2026-12-09',
      data: { date: '2026-12-09', commits: 2, traced: 1 },
    },
    {
      type: 'family',
      key: 'demo-family',
      data: {
        name: 'demo-family',
        order: 1,
        state: 'active',
        since: at,
        why: 'Has the turn',
        entries: ['demo-case'],
        rounds: [{ round: '1', members: [{ position: 't1-demo', entry: 'demo-case' }] }],
      },
    },
    {
      type: 'issue',
      key: 'RC-0123456789',
      data: {
        id: 'RC-0123456789',
        pr: { url: 'https://github.com/acme/demo/pull/1', org: 'acme', repo: 'demo', number: 1 },
        change: 'pr:github.com/acme/demo#1',
        section: 'Confirmed in VF-065',
        statement: 'Null input throws unexpected NPE.',
        observed: { parent: { rev: 'aaaa', value: 'returns empty' }, fix: { rev: 'bbbb', value: 'throws NPE' } },
        links: { review: 'verification/projects/acme/demo/1/aaaa-bbbb/review.json', evidence: null },
        classification: 'regression',
        classifiedAt: '2026-12-09',
        why: 'Confirmed on real JVM.',
        register: {},
        classifiedBySession: 'sess-1',
        current: true,
        publicStatus: 'registered',
      },
    },
    {
      type: 'job',
      key: 'job-1',
      data: {
        id: 'job-1',
        title: 'Verify Demo #1',
        purpose: 'proof',
        capabilities: ['jbmc'],
        submittedAt: at,
        session: 'sess-1',
        run: 'demo-case',
        status: 'running',
        startedAt: at,
        finishedAt: null,
        executionStatus: 'running',
        fulfillmentStatus: 'pending',
        conclusion: null,
        derived: false,
      },
    },
    {
      type: 'landing',
      key: 'demo-case#att-1',
      data: { run: 'demo-case', stage: 'domain', opened: at, closed: at, outcome: 'landed' },
    },
    {
      type: 'queue',
      key: 'queue',
      data: {
        assembly: {
          mode: 'pipeline',
          generate: 1,
          setup: 1,
          domain: 2,
          sessions: 4,
          cpus: 16,
          memoryGiB: 64,
          sessionCPUs: 4,
          sessionGiB: 16,
          autoLand: true,
        },
        hold: null,
        turn: { family: 'demo-family', since: at, why: 'Active' },
        landings: { n: 1, at, run: 'demo-case' },
        kinds: { 'pull-requests': { for: 'Verify merged pull requests.', settings: { model: 'claude-sonnet-4-6' } } },
      },
    },
    {
      type: 'session',
      key: 'sess-1',
      data: {
        id: 'sess-1',
        title: 'Demo proving session',
        client: 'claude',
        models: ['claude-sonnet-4-6'],
        efforts: ['high'],
        started: at,
        ended: at,
        status: 'ended',
        apiCalls: 10,
        toolCalls: 25,
        ...(opts.withDevOnly ? { prompts: 7, toolErrors: 2, compactions: 1 } : {}),
        commits: 1,
        peakContextTokens: 50000,
        tokens: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 300 },
        time: {},
        log: { lines: 100, gzipBytes: 2048 },
        archiveState: opts.sessionUrl ? 'available' : 'pending',
        publicUrl: opts.sessionUrl ?? null,
        queue: { parent: null, worked: [{ entry: 'demo-case', phase: 'domain', started: at }] },
      },
    },
    {
      type: 'site-copy',
      key: 'demo.retired',
      data: {
        page: 'demo',
        slot: 'retired',
        format: 'text',
        text: 'This slot will be deleted in changes batch.',
        origin: 'llm-dlc/site/copy.json',
      },
    },
    {
      type: 'trace-archive',
      key: 'archive',
      data: { sessions: 1, latestGzipBytes: 2048, publicBase: 'https://traces.example.test/' },
    },
    {
      type: 'usage-day',
      key: '2026-12-09|claude-sonnet-4-6|high',
      data: {
        date: '2026-12-09',
        model: 'claude-sonnet-4-6',
        effort: 'high',
        apiCalls: 10,
        toolCalls: 25,
        tokens: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 300 },
        exact: true,
      },
    },
  ];
}

function build13TypeSnapshotSegments(sha: string, at: string, opts: { withDevOnly?: boolean; sessionUrl?: string | null } = {}) {
  const rows = buildSharedRecords(at, { sessionUrl: opts.sessionUrl, withDevOnly: opts.withDevOnly });
  return rows.map((item, idx) => ({
    type: item.type,
    from: idx + 1,
    to: idx + 1,
    lines: [
      {
        at,
        data: item.data,
        key: item.key,
        seq: idx + 1,
        source: { sha },
        stream: 'in-the-loop',
        type: item.type,
        v: 1,
      },
    ],
  }));
}

function strictSegments(sha: string, at: string) {
  const segments = build13TypeSnapshotSegments(sha, at, { withDevOnly: true });
  const copy = segments.find(segment => segment.type === 'site-copy')!;
  const brief = segments[0]!.lines[0]!;
  brief.key = 'demo-case';
  brief.data.name = 'demo-case';
  copy.lines = Object.entries(editorial.required).sort(([a], [b]) => a < b ? -1 : 1).map(([key, format], index) => {
    const [page, ...slot] = key.split('.');
    const text = key === 'home.featured'
      ? JSON.stringify({ ...Object.fromEntries(editorial.featuredFields.map(f => [f, 'Demo'])), changeId: 'pr:github.com/acme/demo#1' })
      : key === 'prompts.list' ? JSON.stringify([{ title: 'Demo', text: 'A demo prompt' }]) : 'Demo';
    return { ...copy.lines[0]!, key, seq: copy.from + index, data: {
      page, slot: slot.join('.'), text, format, origin: 'llm-dlc/site/copy.json',
    } };
  });
  copy.to += copy.lines.length - 1;
  for (const segment of segments.filter(s => s.from > copy.from)) {
    segment.from = segment.to = segment.lines[0]!.seq += copy.lines.length - 1;
  }
  return segments;
}

async function activate(cluster: TestCluster, epoch: string, release?: unknown) {
  const res = await cluster.admin('/admin/in-the-loop/epoch', {
    method: 'POST', body: JSON.stringify({ action: 'activate', epoch, release }),
  });
  expect(res.status, await res.text()).toBe(200);
}

function liveStateLine(
  seq: number,
  at: string,
  running: Array<{
    streamId: string;
    entry: string;
    phase: string;
    session: string | null;
    client?: string;
    model?: string;
    effort?: string;
    since?: string;
    headless?: boolean;
  }>,
  recentJobs: string[] = [],
) {
  return {
    at,
    data: {
      asOf: at,
      hold: null,
      turn: running.length ? { family: 'demo-family', since: at } : { family: null, since: null },
      running: running.map((r) => ({
        streamId: r.streamId,
        entry: r.entry,
        phase: r.phase,
        session: r.session,
        client: r.client ?? 'claude',
        model: r.model ?? 'claude-sonnet-4-6',
        effort: r.effort ?? 'high',
        since: r.since ?? at,
        headless: r.headless ?? false,
      })),
      queued: 0,
      queuedFamilies: 0,
      lastLanding: { at: null, run: null, n: 0 },
      recentJobs,
    },
    key: 'live',
    seq,
    source: { sha: null },
    stream: 'in-the-loop',
    type: 'live-state',
    v: 1,
  };
}

function logEventLine(params: {
  seq: number;
  streamId: string;
  session: string;
  displaySeq: number;
  at: string;
  kind: 'tool' | 'reply' | 'input' | 'error';
  text?: string;
  tool?: string | null;
  step?: string | null;
}) {
  return {
    at: params.at,
    data: {
      streamId: params.streamId,
      session: params.session,
      seq: params.displaySeq,
      at: params.at,
      kind: params.kind,
      who: 'agent',
      text: params.text ?? '',
      tool: params.tool ?? null,
      arg: null,
      step: params.step ?? 'domain',
      headless: false,
    },
    key: `${params.streamId}#${params.displaySeq}`,
    seq: params.seq,
    source: { sha: null },
    stream: 'in-the-loop',
    type: 'log-event',
    v: 1,
  };
}

const tempDirs: string[] = [];
function makeOutbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'viewer-v2-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v2 ingestion, projection, live terminal, and rollback pipeline', () => {
  it('runs the shared 13-type interop replay, lost-ack receipt recovery, partial hold, and checkpoint vs cold parity', async () => {
    const cluster = createCluster({ destination: 'local' });
    const outbox = makeOutbox();
    const epoch = '11111111111111111111111111111111';
    const sha = '1111111111111111111111111111111111111111';
    const at = '2026-12-09T13:27:31.237Z';
    const streamId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    // Register inactive epoch 1
    const regRes = await cluster.admin('/admin/in-the-loop/epoch', {
      method: 'POST',
      body: JSON.stringify({ action: 'register', epoch }),
    });
    expect(regRes.status).toBe(200);

    // 1. Write 13-type snapshot batch (1..13) — note seq 4 is the exact 222-byte interop vector!
    const snapSegs = build13TypeSnapshotSegments(sha, at);
    const seq4Bytes = Buffer.from(`${canonicalJson(snapSegs[3]!.lines[0]!)}\n`, 'utf8');
    expect(seq4Bytes.length).toBe(222);
    expect(sha256(seq4Bytes)).toBe('5506dd795ff5d592b0c5eb0236399be8a8f3fae476a95fd2fc43c72b87640874');

    const b1 = writeReadyBatch(outbox, {
      epoch,
      lane: 'records',
      kind: 'snapshot',
      previous: null,
      sha,
      at,
      coverage: ALL_COMPLETE,
      segments: snapSegs,
    });

    // Parallel live batch: live-state at 1, tool event (arg: null, display seq 1) at 2
    const liveAt = new Date().toISOString();
    const lb1 = writeReadyBatch(outbox, {
      epoch,
      lane: 'live',
      kind: 'live',
      previous: null,
      sha: null,
      at: liveAt,
      coverage: null,
      segments: [
        { type: 'live-state', from: 1, to: 1, lines: [liveStateLine(1, liveAt, [{ streamId, entry: 'demo-case', phase: 'domain', session: 'sess-1' }], ['job-1'])] },
        { type: 'log-event', from: 2, to: 2, lines: [logEventLine({ seq: 2, streamId, session: 'sess-1', displaySeq: 1, at: liveAt, kind: 'tool', tool: 'bash' })] },
      ],
    });

    const collectorOpts = makeCollectorOpts(outbox, epoch, 'local', cluster.fetch);

    // Drain both lanes via real ready-directory collector
    const r1 = await drainReadyLane(collectorOpts, 'records');
    expect(r1.committed).toBe(1);
    const l1 = await drainReadyLane(collectorOpts, 'live');
    expect(l1.committed).toBe(1);

    // Verify receipts written atomically
    const recReceipt1 = readReceipt(outbox, epoch, 'local', 'records', b1.batchId);
    expect(recReceipt1).toMatchObject({ format: RECEIPT_FORMAT, batchId: b1.batchId, through: 13, status: 'complete' });
    const liveReceipt1 = readReceipt(outbox, epoch, 'local', 'live', lb1.batchId);
    expect(liveReceipt1).toMatchObject({ format: RECEIPT_FORMAT, batchId: lb1.batchId, through: 2, status: 'accepted' });

    // Trigger records projection via DO alarm (simulating debounce elapsed)
    const recDo = cluster.recordsDos.get(doName('in-the-loop', epoch))!.instance;
    await recDo.alarm();
    const proj1 = await cluster.runPendingProjection();
    expect(proj1).not.toBeNull();
    expect(proj1!.upTo).toBe(13);
    expect(await cluster.staticBucket.head('data/in-the-loop/latest.json')).toBeNull();
    await activate(cluster, epoch);
    const ptr1 = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    expect(ptr1.seq).toBe(13);
    expect(ptr1.epoch).toBe(epoch);
    expect(ptr1.generation).toBe(1);

    // 2. Partial ingestion: stage seq 14 (job-1 -> passed) and hold final segment 15 past debounce!
    const baseJob = buildSharedRecords(at).find((r) => r.type === 'job')!.data;
    const seg14Line = canonicalJson({
      at,
      data: { ...baseJob, status: 'passed', finishedAt: at, executionStatus: 'passed', fulfillmentStatus: 'fulfilled', conclusion: 'passed' },
      key: 'job-1',
      seq: 14,
      source: { sha },
      stream: 'in-the-loop',
      type: 'job',
      v: 1,
    }) + '\n';
    const seg15Line = canonicalJson({
      at,
      deleted: true,
      key: 'demo.retired',
      seq: 15,
      source: { sha },
      stream: 'in-the-loop',
      type: 'site-copy',
      v: 1,
    }) + '\n';
    const b2 = writeReadyBatch(outbox, {
      epoch,
      lane: 'records',
      kind: 'changes',
      previous: b1.batchId,
      sha,
      at,
      coverage: ALL_COMPLETE,
      segments: [
        { type: 'job', from: 14, to: 14, lines: [JSON.parse(seg14Line)] },
        { type: 'site-copy', from: 15, to: 15, lines: [JSON.parse(seg15Line)] },
      ],
    });

    // Manually stage ONLY segment 14 (withholding segment 15 and commit) past debounce!
    const seg14Path = `/ingest/v2/${epoch}/records/${b2.batchId}/segments/14-14`;
    const seg14Headers = await sign('test-ingest-secret', 'in-the-loop', 'POST', seg14Path, seg14Line, new Date(), {
      'x-loop-destination': 'local',
      'x-loop-schema': 'in-the-loop@2',
      'x-loop-segment-sha256': sha256(seg14Line),
      'x-loop-segment-type': 'job',
    });
    const stage14 = await cluster.fetch(`https://ingest.local${seg14Path}`, { method: 'POST', headers: seg14Headers, body: seg14Line });
    expect(stage14.status).toBe(200);

    // Fire alarm past debounce: complete MUST stay 13 and 14 MUST stay invisible!
    await recDo.alarm();
    const stateWhileHeld = await recDo.state();
    expect(stateWhileHeld.complete).toBe(13);
    expect(stateWhileHeld.published).toBe(13);
    const ptrWhileHeld = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    expect(ptrWhileHeld.snapshot).toBe(ptr1.snapshot);

    // 3. Lose the commit acknowledgement on first collector attempt, then restart collector to recover exact receipt!
    let droppedCommitOnce = false;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const res = await cluster.fetch(input, init);
      if (url.endsWith('/commit') && !droppedCommitOnce) {
        droppedCommitOnce = true;
        throw new Error('simulated network drop after server commit');
      }
      return res;
    };
    await expect(drainReadyLane(makeCollectorOpts(outbox, epoch, 'local', flakyFetch), 'records')).rejects.toThrow();
    // Receipt is NOT on disk yet after lost ack
    expect(readReceipt(outbox, epoch, 'local', 'records', b2.batchId)).toBeNull();

    // Restart collector: high-water?batchId=... recovers exact receipt without changing state!
    const recovered = await drainReadyLane(collectorOpts, 'records');
    expect(recovered.recoveredReceipts).toBe(1);
    const recReceipt2 = readReceipt(outbox, epoch, 'local', 'records', b2.batchId);
    expect(recReceipt2).toMatchObject({ format: RECEIPT_FORMAT, batchId: b2.batchId, through: 15, status: 'complete' });

    // Repeat identical delivery (remove receipt and re-run collector): idempotent, counts & hashes unchanged!
    rmSync(receiptPath(outbox, epoch, 'local', 'records', b2.batchId));
    const repeat = await drainReadyLane(collectorOpts, 'records');
    expect(repeat.recoveredReceipts).toBe(1);
    expect(readReceipt(outbox, epoch, 'local', 'records', b2.batchId)?.acceptedAt).toBe(recReceipt2!.acceptedAt);

    // 4. Project batch 2 using folded checkpoint (at 13) + suffix replay (14..15), then compare against cold replay!
    await recDo.alarm();
    const projFromCkpt = await cluster.runPendingProjection();
    expect(projFromCkpt).not.toBeNull();
    expect(projFromCkpt!.upTo).toBe(15);
    expect(projFromCkpt!.reusedFromCheckpointSeq).toBe(13);

    // Confirm 12 remaining record keys (demo.retired deleted at 15) and job-1 updated to passed at 14!
    const ptr2 = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    expect(ptr2.seq).toBe(15);
    const snap2 = await (await cluster.staticBucket.get(`data/in-the-loop/snapshots/${ptr2.snapshot}.json`))!.json<{ documents: Record<string, string> }>();
    const recentDoc = await (await cluster.staticBucket.get(`data/in-the-loop/docs/${snap2.documents.recent!}.json`))!.json<{ jobs: Array<{ id: string; status: string }> }>();
    expect(recentDoc.jobs.find((j) => j.id === 'job-1')?.status).toBe('passed');
    const copyDoc = await (await cluster.staticBucket.get(`data/in-the-loop/docs/${snap2.documents.copy!}.json`))!.json<{ blocks: Record<string, unknown> }>();
    expect(copyDoc.blocks['demo.retired']).toBeUndefined();

    // Cold replay parity: delete checkpoint from RAW and re-run projection from scratch
    const ckptKeys = (await cluster.raw.list({ prefix: `raw/in-the-loop/epochs/${epoch}/checkpoints/` })).objects.map((o) => o.key);
    expect(ckptKeys.length).toBeGreaterThan(0);
    await cluster.raw.delete(ckptKeys);
    const cold = await runProjectionPipeline(cluster.env, {
      tenant: 'in-the-loop',
      epoch,
      upTo: 15,
      schema: 'in-the-loop@2',
      generation: 99,
      activation: ptr1.generation,
      runId: 'cold-parity-check',
    }, { markPublished: async () => ({ accepted: true }) });
    expect(cold.reusedFromCheckpointSeq).toBe(0);
    expect(cold.snapshot).toBe(projFromCkpt!.snapshot);
    expect(cold.documents).toBe(projFromCkpt!.documents);
  });

  it('enforces all failure modes: unknown epoch, destination mismatch, 409 conflict, internal gap, missing card, failed workflow retry, stale callback, and independent lanes', async () => {
    const cluster = createCluster({ destination: 'dev' });
    const outbox = makeOutbox();
    const epoch = '22222222222222222222222222222222';
    const unknownEpoch = '99999999999999999999999999999999';
    const sha = '2222222222222222222222222222222222222222';
    const at = '2026-12-10T10:00:00.000Z';

    // 1. Unknown epoch -> 403
    const unkPath = `/ingest/v2/${unknownEpoch}/records/high-water`;
    const unkHeaders = await sign('test-ingest-secret', 'in-the-loop', 'GET', unkPath, '', new Date(), { 'x-loop-destination': 'dev' });
    expect((await cluster.fetch(`https://ingest.local${unkPath}`, { method: 'GET', headers: unkHeaders })).status).toBe(403);

    // Register inactive epoch
    await cluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ action: 'register', epoch }) });

    // 2. Destination mismatch -> 403
    const hwPath = `/ingest/v2/${epoch}/records/high-water`;
    const badDestHeaders = await sign('test-ingest-secret', 'in-the-loop', 'GET', hwPath, '', new Date(), { 'x-loop-destination': 'production' });
    expect((await cluster.fetch(`https://ingest.local${hwPath}`, { method: 'GET', headers: badDestHeaders })).status).toBe(403);

    // Publish valid batch 1 (1..13)
    const b1 = writeReadyBatch(outbox, {
      epoch,
      lane: 'records',
      kind: 'snapshot',
      previous: null,
      sha,
      at,
      coverage: ALL_COMPLETE,
      segments: build13TypeSnapshotSegments(sha, at),
    });
    const collectorOpts = makeCollectorOpts(outbox, epoch, 'dev', cluster.fetch);
    await drainReadyLane(collectorOpts, 'records');
    const recDo = cluster.recordsDos.get(doName('in-the-loop', epoch))!.instance;
    await recDo.alarm();

    // 3. Missing link preview card -> pointer does NOT move!
    await expect(
      cluster.runPendingProjection({
        renderCards: async () => 0, // intentionally skip writing cards
      }),
    ).rejects.toThrow(/missing required link preview card/i);
    expect(await cluster.staticBucket.get('data/in-the-loop/latest.json')).toBeNull();

    // 4. Failed workflow with NO new events -> retry alarm scheduled & succeeds on retry!
    const recEntry = cluster.recordsDos.get(doName('in-the-loop', epoch))!;
    expect(recEntry.getAlarm()).not.toBeNull();
    await recDo.alarm(); // schedules fresh workflow without any new events arriving
    const retried = await cluster.runPendingProjection();
    expect(retried).not.toBeNull();
    await activate(cluster, epoch);
    const ptr = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    expect(ptr.snapshot).toBe(retried!.snapshot);

    // 5. Stale / superseded workflow callback is rejected!
    const staleCb = await recDo.markPublished(13, ptr.snapshot, { generation: 1, runId: 'stale-run-id', verifiedPointer: true });
    expect(staleCb.accepted).toBe(false);

    // 6. Conflicting resend (same range 1..1, different bytes) -> 409 Conflict!
    const baseBrief = buildSharedRecords(at).find((r) => r.type === 'brief')!.data;
    const badSegBody = canonicalJson({ at, data: { ...baseBrief, title: 'TAMPERED' }, key: 'demo-brief', seq: 1, source: { sha }, stream: 'in-the-loop', type: 'brief', v: 1 }) + '\n';
    const seg1Path = `/ingest/v2/${epoch}/records/${b1.batchId}/segments/1-1`;
    const conflictHeaders = await sign('test-ingest-secret', 'in-the-loop', 'POST', seg1Path, badSegBody, new Date(), {
      'x-loop-destination': 'dev',
      'x-loop-schema': 'in-the-loop@2',
      'x-loop-segment-sha256': sha256(badSegBody),
      'x-loop-segment-type': 'brief',
    });
    const conflictRes = await cluster.fetch(`https://ingest.local${seg1Path}`, { method: 'POST', headers: conflictHeaders, body: badSegBody });
    expect(conflictRes.status).toBe(409);

    // 7. Internal sequence gap (14, 16 skipping 15) -> 422 rejected + bounded diagnostic written!
    const gapBody =
      canonicalJson({ at, data: { commits: 1, date: '2026-12-10', traced: 0 }, key: '2026-12-10', seq: 14, source: { sha }, stream: 'in-the-loop', type: 'commit-day', v: 1 }) + '\n' +
      canonicalJson({ at, data: { commits: 1, date: '2026-12-11', traced: 0 }, key: '2026-12-11', seq: 16, source: { sha }, stream: 'in-the-loop', type: 'commit-day', v: 1 }) + '\n';
    const fakeBatch = 'a'.repeat(64);
    const gapPath = `/ingest/v2/${epoch}/records/${fakeBatch}/segments/14-16`;
    const gapHeaders = await sign('test-ingest-secret', 'in-the-loop', 'POST', gapPath, gapBody, new Date(), {
      'x-loop-destination': 'dev',
      'x-loop-schema': 'in-the-loop@2',
      'x-loop-segment-sha256': sha256(gapBody),
      'x-loop-segment-type': 'commit-day',
    });
    const gapRes = await cluster.fetch(`https://ingest.local${gapPath}`, { method: 'POST', headers: gapHeaders, body: gapBody });
    expect(gapRes.status).toBe(422);
    const diagList = await cluster.raw.list({ prefix: `diagnostics/in-the-loop/epochs/${epoch}/` });
    expect(diagList.objects.length).toBeGreaterThan(0);

    // 8. Independent lanes during failure: poison records lane (wrong epoch in manifest) while live lane succeeds!
    const poisonBatch = writeReadyBatch(outbox, {
      epoch: unknownEpoch, // cross-epoch manifest placed inside active epoch's ready/records!
      dirEpoch: epoch,
      lane: 'records',
      kind: 'changes',
      previous: b1.batchId,
      sha,
      at,
      coverage: ALL_COMPLETE,
      segments: [{ type: 'commit-day', from: 14, to: 14, lines: [{ at, data: { commits: 1, date: '2026-12-10', traced: 0 }, key: '2026-12-10', seq: 14, source: { sha }, stream: 'in-the-loop', type: 'commit-day', v: 1 }] }],
    });
    const liveAt = new Date().toISOString();
    const lb = writeReadyBatch(outbox, {
      epoch,
      lane: 'live',
      kind: 'live',
      previous: null,
      sha: null,
      at: liveAt,
      coverage: null,
      segments: [
        {
          type: 'live-state',
          from: 1,
          to: 1,
          lines: [liveStateLine(1, liveAt, [])],
        },
      ],
    });
    const ac = new AbortController();
    const laneErrors: Array<{ lane: string; permanent: boolean }> = [];
    const runPromise = runReadyCollector({
      ...collectorOpts,
      recordsRescanMs: 50,
      liveRescanMs: 50,
      signal: ac.signal,
      onLaneError: (lane, _err, permanent) => {
        laneErrors.push({ lane, permanent });
      },
    });
    // Wait until live receipt lands even though records lane stopped permanently!
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !existsSync(receiptPath(outbox, epoch, 'dev', 'live', lb.batchId))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    ac.abort();
    const settled = await runPromise;
    expect(settled.find((s) => s.lane === 'records')?.stoppedByError).toBeInstanceOf(PermanentLaneError);
    expect(settled.find((s) => s.lane === 'live')?.stoppedByError).toBeUndefined();
    expect(readReceipt(outbox, epoch, 'dev', 'live', lb.batchId)).not.toBeNull();
    expect(readReceipt(outbox, epoch, 'dev', 'records', poisonBatch.batchId)).toBeNull();
    // Old good snapshot preserved intact
    expect((await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>()).snapshot).toBe(ptr.snapshot);
  });

  it('strips dev-only fields in production mode while preserving transport retry identity and snapshot parity', async () => {
    const prodCluster = createCluster({ destination: 'production', devFields: 'strip', strictCopy: true });
    const devCluster = createCluster({ destination: 'dev', devFields: 'keep', strictCopy: true });
    const outbox = makeOutbox();
    const epoch = '33333333333333333333333333333333';
    const sha = '3333333333333333333333333333333333333333';
    const at = '2026-12-11T12:00:00.000Z';

    await prodCluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ action: 'register', epoch }) });
    await devCluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ action: 'register', epoch }) });

    const b1 = writeReadyBatch(outbox, {
      epoch,
      lane: 'records',
      kind: 'snapshot',
      previous: null,
      sha,
      at,
      coverage: ALL_COMPLETE,
      segments: strictSegments(sha, at),
    });

    await drainReadyLane(makeCollectorOpts(outbox, epoch, 'production', prodCluster.fetch), 'records');
    await drainReadyLane(makeCollectorOpts(outbox, epoch, 'dev', devCluster.fetch), 'records');

    // Stored session segment (seq 10) in production RAW must NOT contain x-dev-only fields ("prompts", "toolErrors", "compactions")!
    const prodSessionObj = [...prodCluster.raw.objects.entries()].find(([k]) => k.includes('000000010-000000010'));
    expect(prodSessionObj).toBeDefined();
    const prodSessionText = new TextDecoder().decode(prodSessionObj![1].bytes);
    expect(prodSessionText).not.toContain('"prompts"');
    expect(prodSessionText).not.toContain('"toolErrors"');
    expect(prodSessionText).not.toContain('"compactions"');
    const devSessionObj = [...devCluster.raw.objects.entries()].find(([k]) => k.includes('000000010-000000010'));
    expect(new TextDecoder().decode(devSessionObj![1].bytes)).toContain('"prompts":7');

    // Retrying the exact original transport bytes against production succeeds idempotently (matches transportSha256)!
    rmSync(receiptPath(outbox, epoch, 'production', 'records', b1.batchId));
    const retryRes = await drainReadyLane(makeCollectorOpts(outbox, epoch, 'production', prodCluster.fetch), 'records');
    expect(retryRes.recoveredReceipts).toBe(1);

    // Projected snapshot in stripped production matches unstripped dev identically!
    await prodCluster.recordsDos.get(doName('in-the-loop', epoch))!.instance.alarm();
    await devCluster.recordsDos.get(doName('in-the-loop', epoch))!.instance.alarm();
    const prodProj = await prodCluster.runPendingProjection();
    const devProj = await devCluster.runPendingProjection();
    expect(prodProj!.snapshot).toBe(devProj!.snapshot);
    const release = { epoch, sourceSha: sha, through: b1.manifest.to, batchId: b1.batchId, snapshot: prodProj!.snapshot };
    for (const evidence of [undefined, { ...release, through: 1 }, { ...release, batchId: 'e'.repeat(64) }]) {
      const rejected = await prodCluster.admin('/admin/in-the-loop/epoch', {
        method: 'POST', body: JSON.stringify({ action: 'activate', epoch, release: evidence }),
      });
      expect(rejected.status).toBe(409);
      expect(await prodCluster.staticBucket.head('data/in-the-loop/latest.json')).toBeNull();
    }
    await activate(prodCluster, epoch, release);
  });

  it('handles live terminal: simultaneous same-phase agents, session reuse, pause/cutoff/purge, 24h retention, and rollback preserving prior withdrawals', async () => {
    const cluster = createCluster({ destination: 'local', liveRetentionMs: 24 * 60 * 60_000 });
    const outbox1 = makeOutbox();
    const outbox2 = makeOutbox();
    const epoch1 = '44444444444444444444444444444444';
    const epoch2 = '55555555555555555555555555555555';
    const sha1 = '4444444444444444444444444444444444444444';
    const sha2 = '5555555555555555555555555555555555555555';
    const at1 = '2026-12-12T08:00:00.000Z';
    const at2 = '2026-12-13T08:00:00.000Z';

    // Publish Epoch 1 (with verified available trace URL for sess-1)
    await cluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ action: 'register', epoch: epoch1 }) });
    writeReadyBatch(outbox1, {
      epoch: epoch1,
      lane: 'records',
      kind: 'snapshot',
      previous: null,
      sha: sha1,
      at: at1,
      coverage: ALL_COMPLETE,
      segments: build13TypeSnapshotSegments(sha1, at1, { sessionUrl: 'https://github.com/acme/traces/blob/main/sess-1.zip' }),
    });
    await drainReadyLane(makeCollectorOpts(outbox1, epoch1, 'local', cluster.fetch), 'records');
    await cluster.recordsDos.get(doName('in-the-loop', epoch1))!.instance.alarm();
    const projE1 = await cluster.runPendingProjection();
    await activate(cluster, epoch1);
    const firstPtr = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    expect(firstPtr.epoch).toBe(epoch1);
    expect(firstPtr.snapshot).toBe(projE1!.snapshot);
    expect(firstPtr.generation).toBe(1);

    // Live terminal on Epoch 1: two simultaneous agents in phase "domain" + reused session across two streamIds!
    const sA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const tNow = Date.now();
    const tIso = new Date(tNow).toISOString();
    const tOld = new Date(tNow - 48 * 60 * 60_000).toISOString(); // 48h ago (beyond 24h retention!)
    const sExpired = 'cccccccccccccccccccccccccccccccc';

    writeReadyBatch(outbox1, {
      epoch: epoch1,
      lane: 'live',
      kind: 'live',
      previous: null,
      sha: null,
      at: tIso,
      coverage: null,
      segments: [
        {
          type: 'live-state',
          from: 1,
          to: 1,
          lines: [
            liveStateLine(1, tIso, [
              { streamId: sA, entry: 'run-alpha', phase: 'domain', session: 'sess-shared' },
              { streamId: sB, entry: 'run-beta', phase: 'domain', session: 'sess-shared' },
            ]),
          ],
        },
        {
          type: 'log-event',
          from: 2,
          to: 4,
          lines: [
            logEventLine({ seq: 2, streamId: sA, session: 'sess-shared', displaySeq: 1, at: tIso, kind: 'reply', text: 'stream A line 1' }),
            logEventLine({ seq: 3, streamId: sB, session: 'sess-shared', displaySeq: 1, at: tIso, kind: 'reply', text: 'stream B line 1' }),
            logEventLine({ seq: 4, streamId: sExpired, session: 'sess-old', displaySeq: 1, at: tOld, kind: 'reply', text: 'expired 48h ago' }),
          ],
        },
      ],
    });
    await drainReadyLane(makeCollectorOpts(outbox1, epoch1, 'local', cluster.fetch), 'live');

    const liveDo1 = cluster.liveDos.get(doName('in-the-loop', epoch1))!.instance;
    const view1 = await liveDo1.view({ viewer: true });
    expect(view1.sessions[sA]?.entry).toBe('run-alpha');
    expect(view1.sessions[sB]?.entry).toBe('run-beta');
    expect(view1.sessions[sA]?.session).toBe('sess-shared');
    expect(view1.sessions[sB]?.session).toBe('sess-shared');
    // 48h expired stream event was not retained beyond 24h retention!
    expect(view1.sessions[sExpired]).toBeUndefined();

    // Verify available trace URL resolves on demand BEFORE withdrawal (and is NOT embedded in public SessionDoc!)
    const traceBefore = await liveDo1.resolveTrace('in-the-loop', epoch1, 'sess-1');
    expect(traceBefore).toEqual({ archiveState: 'available', publicUrl: 'https://github.com/acme/traces/blob/main/sess-1.zip' });

    // Pause live logs, purge sealed + short tails, then resume with cutoff & verify delayed pre-cutoff text is rejected!
    const pauseRes = await cluster.admin(`/admin/in-the-loop/logs?epoch=${epoch1}`, { method: 'POST', body: JSON.stringify({ action: 'purge' }) });
    expect(pauseRes.status).toBe(200);
    const rangeWhilePaused = await liveDo1.logRange(sA, 1, 10);
    expect(rangeWhilePaused.paused).toBe(true);
    expect(rangeWhilePaused.events).toEqual([]);

    const resumeRes = await cluster.admin(`/admin/in-the-loop/logs?epoch=${epoch1}`, { method: 'POST', body: JSON.stringify({ action: 'resume' }) });
    const resumeBody = (await resumeRes.json()) as { resumeCutoff: string };
    expect(resumeBody.resumeCutoff).toBeTruthy();

    // Send delayed event from BEFORE resumeCutoff + fresh event from AFTER resumeCutoff
    const preCutoffAt = new Date(Date.parse(resumeBody.resumeCutoff) - 5000).toISOString();
    const postCutoffAt = new Date(Date.parse(resumeBody.resumeCutoff) + 5000).toISOString();
    writeReadyBatch(outbox1, {
      epoch: epoch1,
      lane: 'live',
      kind: 'live',
      previous: null,
      sha: null,
      at: postCutoffAt,
      coverage: null,
      segments: [
        {
          type: 'log-event',
          from: 5,
          to: 6,
          lines: [
            logEventLine({ seq: 5, streamId: sA, session: 'sess-shared', displaySeq: 2, at: preCutoffAt, kind: 'reply', text: 'delayed pre-cutoff' }),
            logEventLine({ seq: 6, streamId: sA, session: 'sess-shared', displaySeq: 3, at: postCutoffAt, kind: 'reply', text: 'fresh post-cutoff' }),
          ],
        },
      ],
    });
    await drainReadyLane(makeCollectorOpts(outbox1, epoch1, 'local', cluster.fetch), 'live');
    const afterResume = await liveDo1.logRange(sA, 1, 10);
    expect(afterResume.paused).toBe(false);
    expect(afterResume.events.map((e) => e.text)).toEqual(['fresh post-cutoff']);

    // Publish then activate Epoch 2
    await cluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ action: 'register', epoch: epoch2 }) });
    writeReadyBatch(outbox2, {
      epoch: epoch2,
      lane: 'records',
      kind: 'snapshot',
      previous: null,
      sha: sha2,
      at: at2,
      coverage: ALL_COMPLETE,
      segments: build13TypeSnapshotSegments(sha2, at2, { sessionUrl: 'https://github.com/acme/traces/blob/main/sess-1.zip' }),
    });
    await drainReadyLane(makeCollectorOpts(outbox2, epoch2, 'local', cluster.fetch), 'records');
    await cluster.recordsDos.get(doName('in-the-loop', epoch2))!.instance.alarm();
    const projE2 = await cluster.runPendingProjection();
    await activate(cluster, epoch2);
    expect(projE2!.snapshot).not.toBe(projE1!.snapshot);

    // Record a trace withdrawal AND pause live logs while on Epoch 2!
    await cluster.admin('/admin/in-the-loop/withdraw-trace', {
      method: 'POST',
      body: JSON.stringify({ session: 'sess-1', reason: 'rollback drill withdrawal' }),
    });
    await cluster.admin(`/admin/in-the-loop/logs?epoch=${epoch2}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'pause' }),
    });

    // ROLLBACK DRILL: switch back to prior verified Epoch 1!
    const rbRes = await cluster.admin('/admin/in-the-loop/epoch', {
      method: 'POST',
      body: JSON.stringify({ action: 'rollback', epoch: epoch1 }),
    });
    expect(rbRes.status).toBe(200);
    const finalPtr = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    expect(finalPtr.epoch).toBe(epoch1);
    expect(finalPtr.snapshot).toBe(firstPtr.snapshot);
    expect(finalPtr.generation).toBeGreaterThan(firstPtr.generation!);

    // Verify prior withdrawals AND live log pause REMAIN enforced after rollback to Epoch 1!
    const traceAfterRollback = await liveDo1.resolveTrace('in-the-loop', epoch1, 'sess-1');
    expect(traceAfterRollback).toEqual({ archiveState: 'withheld', publicUrl: null });
    const viewAfterRollback = await liveDo1.view();
    expect(viewAfterRollback.logsPaused).toBe(true);
    const rangeAfterRollback = await liveDo1.logRange(sA, 1, 10);
    expect(rangeAfterRollback.paused).toBe(true);
    expect(rangeAfterRollback.events).toEqual([]);

    console.log(
      `[rollback-drill] first_pointer=${firstPtr.snapshot} (epoch=${firstPtr.epoch}, gen=${firstPtr.generation}) -> epoch2=${projE2!.snapshot} -> final_pointer=${finalPtr.snapshot} (epoch=${finalPtr.epoch}, gen=${finalPtr.generation}) | withdrawals_preserved=true`,
    );
  });

  it('meets latency budgets for first activity after idle (<10s), watched live activity (p95 <8s), and checkpoint to dashboard (<30s)', async () => {
    const cluster = createCluster({ destination: 'local' });
    const outbox = makeOutbox();
    const epoch = '66666666666666666666666666666666';
    const sha = '6666666666666666666666666666666666666666';
    const at = '2026-12-14T06:00:00.000Z';
    const streamId = 'dddddddddddddddddddddddddddddddd';

    await cluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ action: 'register', epoch }) });
    const collectorOpts = makeCollectorOpts(outbox, epoch, 'local', cluster.fetch);

    // 1. First activity after idle
    const tIdle0 = performance.now();
    const nowIso = new Date().toISOString();
    writeReadyBatch(outbox, {
      epoch,
      lane: 'live',
      kind: 'live',
      previous: null,
      sha: null,
      at: nowIso,
      coverage: null,
      segments: [
        { type: 'live-state', from: 1, to: 1, lines: [liveStateLine(1, nowIso, [{ streamId, entry: 'run-1', phase: 'domain', session: 'sess-lat' }])] },
        { type: 'log-event', from: 2, to: 2, lines: [logEventLine({ seq: 2, streamId, session: 'sess-lat', displaySeq: 1, at: nowIso, kind: 'tool', tool: 'bash' })] },
      ],
    });
    await drainReadyLane(collectorOpts, 'live');
    const liveDo = cluster.liveDos.get(doName('in-the-loop', epoch))!.instance;
    const firstRange = await liveDo.logRange(streamId, 1, 10);
    const firstActivityMs = performance.now() - tIdle0;
    expect(firstRange.events.length).toBe(1);
    expect(firstActivityMs).toBeLessThan(10_000);

    // 2. Watched structured live activity (20 batches, compute p95)
    const liveLatencies: number[] = [];
    for (let i = 0; i < 20; i++) {
      const seq = 3 + i;
      const dSeq = 2 + i;
      const ts = new Date().toISOString();
      const t0 = performance.now();
      writeReadyBatch(outbox, {
        epoch,
        lane: 'live',
        kind: 'live',
        previous: null,
        sha: null,
        at: ts,
        coverage: null,
        segments: [
          { type: 'log-event', from: seq, to: seq, lines: [logEventLine({ seq, streamId, session: 'sess-lat', displaySeq: dSeq, at: ts, kind: 'tool', tool: 'read' })] },
        ],
      });
      await drainReadyLane(collectorOpts, 'live');
      const r = await liveDo.logRange(streamId, dSeq, dSeq);
      expect(r.events.length).toBe(1);
      liveLatencies.push(performance.now() - t0);
    }
    liveLatencies.sort((a, b) => a - b);
    const p95LiveMs = liveLatencies[Math.min(liveLatencies.length - 1, Math.ceil(liveLatencies.length * 0.95) - 1)]!;
    expect(p95LiveMs).toBeLessThan(8_000);

    // 3. Eligible checkpoint to active dashboard pointer
    const tCkpt0 = performance.now();
    writeReadyBatch(outbox, {
      epoch,
      lane: 'records',
      kind: 'snapshot',
      previous: null,
      sha,
      at,
      coverage: ALL_COMPLETE,
      segments: build13TypeSnapshotSegments(sha, at),
    });
    await drainReadyLane(collectorOpts, 'records');
    await cluster.recordsDos.get(doName('in-the-loop', epoch))!.instance.alarm();
    const proj = await cluster.runPendingProjection();
    await activate(cluster, epoch);
    const activePtr = await (await cluster.staticBucket.get('data/in-the-loop/latest.json'))!.json<Pointer>();
    const checkpointToDashboardMs = performance.now() - tCkpt0;
    expect(activePtr.snapshot).toBe(proj!.snapshot);
    expect(checkpointToDashboardMs).toBeLessThan(30_000);

    console.log(
      `[latency] first_activity_after_idle=${firstActivityMs.toFixed(1)}ms (<10000ms) | watched_live_p95=${p95LiveMs.toFixed(1)}ms (<8000ms) | checkpoint_to_dashboard=${checkpointToDashboardMs.toFixed(1)}ms (<30000ms) | pointer=${activePtr.snapshot}`,
    );
  });
});

describe('live ingest recovery boundaries', () => {
  const tenant = 'in-the-loop';
  const epoch = '7'.repeat(32);
  const prior = '8'.repeat(32);
  const streamId = 'a'.repeat(32);
  const session = 'shared-session';
  const instance = (c: TestCluster, id: string) =>
    c.env.FACTORY_LIVE.get(c.env.FACTORY_LIVE.idFromName(doName(tenant, id))) as unknown as FactoryLive;
  function batch(outbox: string, id: string, at: string, first = 1) {
    return writeReadyBatch(outbox, {
      epoch: id, lane: 'live', kind: 'live', previous: null, sha: null, at, coverage: null,
      segments: [
        { type: 'live-state', from: first, to: first, lines: [
          liveStateLine(first, at, [{ streamId, entry: 'live-fixture', phase: 'domain', session }]),
        ] },
        { type: 'log-event', from: first + 1, to: first + 2, lines: [
          logEventLine({ seq: first + 1, streamId, session, displaySeq: 1, at, kind: 'reply', text: 'one' }),
          logEventLine({ seq: first + 2, streamId, session, displaySeq: 507, at, kind: 'reply', text: 'two' }),
        ] },
      ],
    });
  }
  async function stage(live: FactoryLive, b: ReturnType<typeof batch>) {
    for (const seg of b.manifest.segments) {
      const res = await live.stageSegmentV2({
        tenant, epoch: b.manifest.epoch, batchId: b.batchId, from: seg.from, to: seg.to,
        rawBytes: readFileSync(join(b.batchDir, seg.path)), expectedSha256: seg.sha256,
      });
      expect(res.status, JSON.stringify(res.reply.problems)).toBe(200);
    }
  }

  it('preflights the second object, rolls back an interrupted receipt and recovers cleanup on restart', async () => {
    const cluster = createCluster();
    cluster.env.ALLOWED_EPOCHS = epoch;
    const live = instance(cluster, epoch);
    const b = batch(makeOutbox(), epoch, new Date().toISOString());
    const commit = { tenant, epoch, batchId: b.batchId, manifestBytes: b.manifestBytes };
    await stage(live, b);
    const second = [...cluster.raw.objects.keys()].find(k => k.endsWith('000000002-000000003.ndjson'))!;
    const saved = cluster.raw.objects.get(second)!;
    expect(saved).toBeDefined();
    const assertInvisible = async () => {
      expect(live.highWaterV2(tenant, epoch, b.batchId)).toMatchObject({ complete: 0, receipt: null, liveSeq: 0 });
      expect(await live.view()).toMatchObject({ sessions: {}, state: null });
      expect((await live.logRange(streamId, 1, 507)).events).toHaveLength(0);
    };
    cluster.raw.objects.delete(second);
    expect((await live.commitBatchV2(commit)).status).toBe(409);
    await assertInvisible();
    expect(live.highWaterV2(tenant, epoch).acceptedRanges).toHaveLength(1);
    await stage(live, b);
    cluster.raw.objects.set(second, { ...saved, bytes: Uint8Array.from(saved.bytes, x => x ^ 1) });
    expect((await live.commitBatchV2(commit)).status).toBe(409);
    await assertInvisible();
    await stage(live, b);
    const ctx = (live as unknown as { ctx: DurableObjectState }).ctx;
    ctx.storage.sql.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON live_batches BEGIN SELECT RAISE(ABORT,'simulated failure'); END");
    await expect(live.commitBatchV2(commit)).rejects.toThrow('simulated failure');
    await assertInvisible();
    ctx.storage.sql.exec('DROP TRIGGER fail_receipt');
    vi.spyOn(cluster.raw, 'delete').mockRejectedValueOnce(new Error('temporary delete failure'));
    const { reply } = await live.commitBatchV2(commit);
    expect(reply.receipt?.through).toBe(3);
    expect(cluster.raw.objects.has(second)).toBe(true);
    const restarted = new FactoryLive(ctx, cluster.env);
    expect((await restarted.commitBatchV2(commit)).reply).toMatchObject({ duplicate: true, receipt: reply.receipt });
    expect(restarted.highWaterV2(tenant, epoch).liveSeq).toBe(1);
    await restarted.alarm();
    expect(cluster.raw.objects.has(second)).toBe(false);
    expect((await restarted.logRange(streamId, 1, 507)).events.map(e => e.seq)).toEqual([1, 507]);
    expect((await restarted.logRange(session, 1, 507)).events).toHaveLength(0);
    expect(await restarted.logRange(streamId, 2, 251)).toMatchObject({
      events: [], firstSeq: 1, lastSeq: 507, nextSeq: 507, previousSeq: 1, dropped: 505,
    });
  });

  it('purges staged, interrupted and sealed objects on all epochs, and fails closed on deletion failure', async () => {
    const cluster = createCluster();
    cluster.env.ALLOWED_EPOCHS = [prior, epoch].join(',');
    const administer = (action: string) => cluster.admin('/admin/in-the-loop/logs?epoch=' + epoch, {
      method: 'POST', body: JSON.stringify({ action }),
    });
    const old = instance(cluster, prior);
    const at = new Date(Date.now() - 1000).toISOString();
    const outbox = makeOutbox();
    batch(outbox, prior, at);
    await drainReadyLane(makeCollectorOpts(outbox, prior, 'local', cluster.fetch), 'live');
    await old.alarm();
    await stage(old, batch(outbox, prior, at, 4));
    const orphan = 'raw/' + tenant + '/epochs/' + prior + '/staged/live/abandoned';
    await cluster.raw.put(orphan, 'orphan');
    const active = instance(cluster, epoch);
    const b = batch(outbox, epoch, at);
    const started = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const put = cluster.raw.put.bind(cluster.raw);
    vi.spyOn(cluster.raw, 'put').mockImplementation(async (key, value, opts) => {
      if (key.includes('/staged/live/') && key.endsWith('000000002-000000003.ndjson')) {
        started.resolve();
        await unblock.promise;
      }
      return put(key, value, opts);
    });
    const inflight = stage(active, b);
    await started.promise;
    vi.spyOn(cluster.raw, 'delete').mockRejectedValueOnce(new Error('delete failed'));
    const purge = administer('purge');
    unblock.resolve();
    await inflight;
    expect((await purge).status).toBe(409);
    expect((await old.view()).logsPaused).toBe(true);
    expect((await administer('resume')).status).toBe(409);
    expect((await administer('purge')).status).toBe(200);
    expect([...cluster.raw.objects.keys()].filter(k => k.includes('/staged/live/') || k.startsWith('live/'))).toEqual([]);
    expect(active.highWaterV2(tenant, epoch).acceptedRanges).toEqual([]);
    expect((await administer('resume')).status).toBe(200);
    // A delayed retry can acknowledge the transport without restoring historical text.
    await stage(active, b);
    expect((await active.commitBatchV2({ tenant, epoch, batchId: b.batchId, manifestBytes: b.manifestBytes })).status).toBe(200);
    for (const worker of [active, old]) {
      expect((await worker.logRange(streamId, 1, 507)).events).toEqual([]);
      expect((await worker.view()).sessions[streamId]?.lastSeq).toBe(0);
    }
  });

  it.each(['live', 'records'] as const)('halts a restored %s destination behind a local receipt even after reclamation', async lane => {
    const c = createCluster();
    c.env.ALLOWED_EPOCHS = epoch;
    const outbox = makeOutbox();
    const at = new Date().toISOString();
    const sha = '9'.repeat(40);
    const b = lane === 'live' ? batch(outbox, epoch, at) : writeReadyBatch(outbox, {
      epoch, lane, kind: 'snapshot', coverage: ALL_COMPLETE, previous: null, sha, at,
      segments: build13TypeSnapshotSegments(sha, at),
    });
    await drainReadyLane(makeCollectorOpts(outbox, epoch, 'local', c.fetch), lane);
    const receipt = readReceipt(outbox, epoch, 'local', lane, b.batchId);
    expect(receipt).toBeTruthy();
    const restored = createCluster();
    restored.env.ALLOWED_EPOCHS = epoch;
    for (const gc of [false, true]) {
      if (gc) rmSync(b.batchDir, { recursive: true });
      await expect(drainReadyLane(makeCollectorOpts(outbox, epoch, 'local', restored.fetch), lane))
        .rejects.toThrow(/destination behind/);
      expect(readReceipt(outbox, epoch, 'local', lane, b.batchId)).toEqual(receipt);
      // Restart against even a healthy endpoint cannot silently clear the recovery hold.
      await expect(drainReadyLane(makeCollectorOpts(outbox, epoch, 'local', c.fetch), lane))
        .rejects.toThrow(/destination behind/);
      expect(restored.raw.objects.size).toBe(0);
    }
  });
});

describe('verified publication boundaries', () => {
  const tenant = 'in-the-loop';
  const a = 'a'.repeat(32), b = 'b'.repeat(32);
  const at = '2026-12-09T13:27:31.237Z', sha = '8'.repeat(40);
  const link = 'https://example.test/permitted';
  const latest = 'data/in-the-loop/latest.json';
  const marker = 'data/in-the-loop/active-epoch.json';
  const registry = 'raw/in-the-loop/epochs.json';
  const select = (cluster: TestCluster, epoch: string, action: object) =>
    cluster.admin('/admin/in-the-loop/epoch', { method: 'POST', body: JSON.stringify({ epoch, ...action }) });
  async function ptr(cluster: TestCluster) {
    return (await cluster.staticBucket.get(latest))!.json<Pointer>();
  }

  async function stage(cluster: TestCluster, epoch: string, coverage = ALL_COMPLETE) {
    const outbox = makeOutbox();
    expect((await select(cluster, epoch, { action: 'register' })).status).toBe(200);
    const batch = writeReadyBatch(outbox, {
      epoch, lane: 'records', kind: 'snapshot', previous: null, sha, at, coverage,
      segments: cluster.env.STRICT_COPY === 'true'
        ? strictSegments(sha, at)
        : build13TypeSnapshotSegments(sha, at, { sessionUrl: link }),
    });
    const opts = makeCollectorOpts(outbox, epoch, cluster.env.DESTINATION ?? 'local', cluster.fetch);
    await drainReadyLane(opts, 'records');
    const records = cluster.recordsDos.get(doName(tenant, epoch))!.instance;
    await records.alarm();
    return { records, opts, outbox, batch };
  }

  it('binds a protected epoch to its release and continues pooled updates while detail output is paused', async () => {
    const cluster = createCluster({ devFields: 'strip' });
    await stage(cluster, a);
    await cluster.runPendingProjection();
    await activate(cluster, a);
    cluster.env.PUBLICATION_GUARD_EPOCH = a;
    expect((await select(cluster, a, { action: 'register' })).status).toBe(409);
    cluster.env.PUBLICATION_GUARD_EPOCH = b;
    const { outbox, opts, batch } = await stage(cluster, b);
    const built = (await cluster.runPendingProjection())!;
    const release = { epoch: b, sourceSha: sha, through: 13, snapshot: built.snapshot, batchId: batch.batchId };
    expect((await select(cluster, b, { action: 'activate' })).status).toBe(409);
    await activate(cluster, b, release);
    const protectedPointer = await ptr(cluster);
    expect(protectedPointer).toMatchObject({ epoch: b, guarded: true });
    delete cluster.env.PUBLICATION_GUARD_EPOCH;
    expect((await select(cluster, a, { action: 'rollback' })).status).toBe(409);
    expect((await select(cluster, b, { action: 'activate', release })).status).toBe(409);
    expect(await ptr(cluster)).toEqual(protectedPointer);

    const minute = '2026-12-09T13:27:00.000Z';
    const asOf = minute.replace('.000Z', 'Z');
    const send = async (seq: number, data: object) => {
      const line = liveStateLine(seq, minute, []);
      writeReadyBatch(outbox, {
        epoch: b, lane: 'live', kind: 'live', previous: null, sha: null, at: minute, coverage: null,
        segments: [{ type: 'live-state', from: seq, to: seq, lines: [{...line, data: {...line.data, asOf, ...data}}] }],
      });
      await drainReadyLane(opts, 'live');
    };
    const activity = { v: 1, phase: 'checking', tool: 'mixed', asOf };
    await send(1, { activity });
    const live = cluster.liveDos.get(doName(tenant, b))!.instance;
    expect((await live.view()).state?.activity).toEqual(activity);
    await send(2, {});
    expect((await live.view()).state?.activity).toBeUndefined();
    await expect(send(3, { recentJobs: ['private-job'] })).rejects.toThrow();
    expect((await live.view()).state?.recentJobs).toEqual([]);
    expect((await live.view()).sessions).toEqual({});
    expect((await ptr(cluster)).snapshot).toEqual(built.snapshot);
    const row = buildSharedRecords(at).find(r => r.type === 'job')!;
    writeReadyBatch(outbox, { epoch: b, lane: 'records', kind: 'changes', previous: batch.batchId, sha, at, coverage: ALL_COMPLETE,
      segments: [{type: 'job', from: 14, to: 14, lines: [
        {v: 1, stream: tenant, seq: 14, at, source: {sha}, type: row.type, key: row.key, data: row.data}]}] });
    await expect(drainReadyLane(opts, 'records')).rejects.toThrow();
    expect((await ptr(cluster)).snapshot).toEqual(built.snapshot);
  });

  it('refuses empty, corrupt, mismatched and incomplete selections without updating any mirrors', async () => {
    const cluster = createCluster();
    const { staticBucket: bucket, raw } = cluster;
    const controls = [{ action: 'activate' }, { action: 'register', activate: true }, { action: 'rollback' }];
    for (const command of controls) {
      expect((await select(cluster, a, command)).status).toBe(409);
      expect(await raw.head(registry)).toBeNull();
      expect(await bucket.head(marker)).toBeNull();
      expect(await bucket.head(latest)).toBeNull();
    }
    await stage(cluster, a);
    const built = (await cluster.runPendingProjection())!;
    const descriptor = 'data/in-the-loop/snapshots/' + built.snapshot + '.json';
    const docs = (await (await bucket.get(descriptor))!.json<{ documents: Record<string, string> }>()).documents;
    const doc = 'data/in-the-loop/docs/' + docs.meta + '.json';
    const card = 'og/' + built.cards[0]!.hash + '.png';
    const epochKey = 'data/in-the-loop/epochs/' + a + '/latest.json';
    const before = await raw.head(registry);
    const pointer = await (await bucket.get(epochKey))!.json<Pointer>();
    for (const [key, value] of [
      [doc, '{}'], [card, null], [descriptor, '{}'], [epochKey, JSON.stringify({ ...pointer, epoch: b })],
      [epochKey, JSON.stringify({ ...pointer, tenant: 'other' })],
    ] as const) {
      const original = bucket.objects.get(key)!;
      if (value === null) await bucket.delete(key);
      else await bucket.put(key, value);
      for (const command of controls) {
        expect((await select(cluster, a, command)).status).toBe(409);
        expect(await raw.head(registry)).toEqual(before);
        expect(await bucket.head(marker)).toBeNull();
        expect(await bucket.head(latest)).toBeNull();
      }
      bucket.objects.set(key, original);
    }
    await activate(cluster, a);
    const prior = await ptr(cluster);
    await stage(cluster, b, { ...ALL_COMPLETE, queue: 'partial' });
    await expect(cluster.runPendingProjection()).rejects.toThrow(/coverage/);
    expect((await select(cluster, b, { action: 'activate' })).status).toBe(409);
    expect(await ptr(cluster)).toEqual(prior);
  });

  it('holds identical descriptor bytes through rebuilds, orders active generations and fences obsolete work', async () => {
    const cluster = createCluster();
    const { staticBucket: bucket } = cluster;
    const first = await stage(cluster, a);
    const one = (await cluster.runPendingProjection())!;
    await activate(cluster, a);
    const before = await ptr(cluster);
    const descriptor = 'data/in-the-loop/snapshots/' + one.snapshot + '.json';
    const saved = (await bucket.get(descriptor))!;
    const second = await stage(cluster, b);
    const two = (await cluster.runPendingProjection())!;
    expect(two.snapshot).not.toBe(one.snapshot);
    await first.records.reproject();
    // Finish the first workflow only after the second has taken the turn.
    await activate(cluster, b);
    const secondSelection = await ptr(cluster);
    await expect(cluster.runPendingProjection()).rejects.toThrow(/superseded by a new activation/);
    const inactive = await bucket.get('data/in-the-loop/epochs/' + a + '/latest.json');
    expect(await inactive!.json()).toMatchObject({ snapshot: one.snapshot, generation: 1 });
    expect(await ptr(cluster)).toEqual(secondSelection);
    expect((await bucket.head(descriptor))!.etag).toBe(saved.etag);
    expect(await (await bucket.get(descriptor))!.text()).toBe(await saved.text());

    const row = buildSharedRecords(at).find(r => r.type === 'job')!;
    writeReadyBatch(second.outbox, { epoch: b, lane: 'records', kind: 'changes',
      previous: second.batch.batchId, sha, at, coverage: ALL_COMPLETE, segments: [{
        type: 'job', from: 14, to: 14, lines: [{ v: 1, stream: tenant, seq: 14, at, source: { sha },
          type: row.type, key: row.key, data: { ...row.data, status: 'passed' } }],
      }],
    });
    await drainReadyLane(second.opts, 'records');
    await second.records.alarm();
    await cluster.runPendingProjection();
    const updated = await ptr(cluster);
    await second.records.reproject();
    const pending = cluster.createdWorkflows.at(-1)!.params;
    await cluster.runPendingProjection();
    const rebuilt = await ptr(cluster);
    expect(rebuilt.snapshot).toBe(updated.snapshot);
    expect((await select(cluster, a, { action: 'rollback' })).status).toBe(200);
    const rollback = await ptr(cluster);
    expect(rollback.snapshot).toBe(one.snapshot);
    expect([before, secondSelection, updated, rebuilt, rollback].map(p => p.generation)).toEqual([1, 2, 3, 4, 5]);
    expect(await (await bucket.get(marker))!.json()).toMatchObject({ epoch: a, generation: 5 });
    expect(await (await cluster.raw.get(registry))!.json()).toMatchObject({ active: a });

    await activate(cluster, b);
    const current = await ptr(cluster);
    await expect(runProjectionPipeline(cluster.env, pending)).rejects.toThrow(/superseded/);
    expect(await ptr(cluster)).toEqual(current);
    await bucket.put(descriptor, '{}');
    await first.records.reproject();
    await expect(cluster.runPendingProjection()).rejects.toThrow(/immutable object conflict/);
    expect(await (await bucket.get(descriptor))!.text()).toBe('{}');
    expect(await ptr(cluster)).toEqual(current);
  });

  it('repairs interrupted mirrors from the pointer and keeps trace resolution on the selected snapshot', async () => {
    const cluster = createCluster();
    const { staticBucket: bucket } = cluster;
    const first = await stage(cluster, a);
    await cluster.runPendingProjection();
    const actualPut = bucket.put.bind(bucket);
    const makeFailure = (failedKey: string) => vi.spyOn(bucket, 'put').mockImplementation(async (key, value, opts) => {
      if (key === failedKey) throw new Error('interruption');
      return actualPut(key, value, opts);
    });
    const interrupted = makeFailure(marker);
    expect((await select(cluster, a, { action: 'activate' })).status).toBe(409);
    interrupted.mockRestore();
    const active = await ptr(cluster);
    expect(await bucket.head(marker)).toBeNull();
    await cluster.admin('/admin/in-the-loop/epoch');
    expect(await (await bucket.get(marker))!.json()).toMatchObject({ epoch: a });
    expect(await (await cluster.raw.get(registry))!.json()).toMatchObject({ active: a });
    const live = cluster.env.FACTORY_LIVE.get(cluster.env.FACTORY_LIVE.idFromName(doName(tenant, a)));
    const trace = () => live.resolveTrace(tenant, a, 'sess-1');
    expect((await trace()).publicUrl).toBe(link);
    const nextUrl = link + '-next';
    const row = buildSharedRecords(at, { sessionUrl: nextUrl }).find(r => r.type === 'session')!;
    const batch = writeReadyBatch(first.outbox, {
      epoch: a, lane: 'records', kind: 'changes', previous: first.batch.batchId, sha, at, coverage: ALL_COMPLETE,
      segments: [{ type: 'session', from: 14, to: 14, lines: [
        { v: 1, stream: tenant, seq: 14, at, source: { sha }, ...row },
      ] }],
    });
    await drainReadyLane(first.opts, 'records');
    await first.records.alarm();
    const denied = makeFailure(latest);
    await expect(cluster.runPendingProjection()).rejects.toThrow(/interruption/);
    denied.mockRestore();
    expect(await ptr(cluster)).toEqual(active);
    expect((await trace()).publicUrl).toBe(link);
    await first.records.alarm();
    await cluster.runPendingProjection();
    expect((await trace()).publicUrl).toBe(nextUrl);

    // The next restriction must take effect even while projection is still waiting.
    writeReadyBatch(first.outbox, {
      epoch: a, lane: 'records', kind: 'changes', previous: batch.batchId, sha, at, coverage: ALL_COMPLETE,
      segments: [{ type: 'session', from: 15, to: 15, lines: [
        { v: 1, stream: tenant, seq: 15, at, source: { sha }, type: row.type, key: row.key, deleted: true },
      ] }],
    });
    await drainReadyLane(first.opts, 'records');
    expect((await trace()).publicUrl).toBeNull();
  });

  it('allows partial coverage only in local when ALLOW_PARTIAL_COVERAGE=true and keeps dev/production fail-closed', async () => {
    const partial = { ...ALL_COMPLETE, session: 'partial' as const, 'usage-day': 'partial' as const };
    const localOptIn = createCluster({ destination: 'local', allowPartialCoverage: true });
    await stage(localOptIn, a, partial);
    const built = (await localOptIn.runPendingProjection())!;
    expect(built.snapshot).toMatch(/^s1-[0-9a-f]{16}$/);
    await activate(localOptIn, a);
    expect((await ptr(localOptIn))?.epoch).toBe(a);

    for (const destination of ['dev', 'production'] as const) {
      const guarded = createCluster({
        destination,
        allowPartialCoverage: true,
        ...(destination === 'production' ? { strictCopy: true, devFields: 'strip' as const } : {}),
      });
      await stage(guarded, b, partial);
      await expect(guarded.runPendingProjection()).rejects.toThrow(/coverage/);
      expect((await select(guarded, b, { action: 'activate' })).status).toBe(409);
    }
  });
});
