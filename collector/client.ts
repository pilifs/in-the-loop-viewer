/**
 * The signed ingest client, shared by the collector (legacy v1 & ready-dir v2) and the dev live replayer.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  hmacHex,
  sha256Hex,
  signingString,
  SIGNATURE_HEADER,
  TENANT_HEADER,
  TIMESTAMP_HEADER,
  type HighWater,
  type Lane,
  type V2CommitReply,
  type V2HighWater,
  type V2SegmentReply,
} from '../packages/contract/src/index.ts';

export const DESTINATION_HEADER = 'x-loop-destination';
export const SCHEMA_HEADER = 'x-loop-schema';
export const SEGMENT_SHA256_HEADER = 'x-loop-segment-sha256';
export const SEGMENT_TYPE_HEADER = 'x-loop-segment-type';

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** LOOP_INGEST_KEY, or the tenant's key from a .dev.vars file with INGEST_KEYS. */
export function readKey(tenant: string, keyFile?: string): string {
  if (process.env.LOOP_INGEST_KEY) return process.env.LOOP_INGEST_KEY;
  if (keyFile && existsSync(keyFile)) {
    const line = readFileSync(keyFile, 'utf8').split('\n').find((l) => l.startsWith('INGEST_KEYS='));
    const keys = line ? (JSON.parse(line.slice('INGEST_KEYS='.length)) as Record<string, string>) : {};
    if (keys[tenant]) return keys[tenant]!;
  }
  throw new Error('no ingest key: set LOOP_INGEST_KEY or pass --key-file');
}

export class TransientError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'TransientError';
    this.status = status;
  }
}

export interface IngestClientOptions {
  fetchImpl?: typeof fetch;
  /** Maximum retry attempts for transient failures before throwing TransientError (default Infinity). */
  maxRetries?: number;
  /** Base backoff delay in ms (default 1000). */
  baseBackoffMs?: number;
  /** Maximum backoff delay in ms (default 60_000). */
  maxBackoffMs?: number;
}

export class IngestClient {
  readonly endpoint: string;
  readonly tenant: string;
  private readonly key: string;
  private readonly log: (...a: unknown[]) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(
    endpoint: string,
    tenant: string,
    key: string,
    log: (...a: unknown[]) => void = () => {},
    opts: IngestClientOptions = {},
  ) {
    this.endpoint = endpoint.replace(/\/$/, '');
    this.tenant = tenant;
    this.key = key;
    this.log = log;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRetries = opts.maxRetries ?? Infinity;
    this.baseBackoffMs = opts.baseBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 60_000;
  }

  /**
   * A signed call. Network errors, 5xx and 429 retry with exponential backoff and jitter
   * up to maxRetries (forever by default, or until signal aborts).
   */
  async call<T>(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    body: string | Uint8Array = '',
    extra: Record<string, string> = {},
    opts: { contentType?: string; signal?: AbortSignal } = {},
  ): Promise<{ status: number; data: T }> {
    const qIdx = pathWithQuery.indexOf('?');
    const signPath = qIdx >= 0 ? pathWithQuery.slice(0, qIdx) : pathWithQuery;
    const bodySha = await sha256Hex(body);

    for (let attempt = 0; ; attempt++) {
      if (opts.signal?.aborted) throw new TransientError('aborted');
      const ts = new Date().toISOString();
      const headers: Record<string, string> = {
        [TENANT_HEADER]: this.tenant,
        [TIMESTAMP_HEADER]: ts,
        [SIGNATURE_HEADER]: await hmacHex(this.key, signingString(this.tenant, ts, method, signPath, bodySha)),
        ...extra,
      };
      if (method === 'POST' && !headers['content-type']) {
        headers['content-type'] = opts.contentType ?? 'application/x-ndjson';
      }
      try {
        const reqBody =
          method === 'POST'
            ? typeof body === 'string'
              ? body
              : (body as unknown as BodyInit)
            : undefined;
        const r = await this.fetchImpl(this.endpoint + pathWithQuery, {
          method,
          headers,
          body: reqBody,
          signal: opts.signal,
        });
        if (r.status >= 500 || r.status === 429) {
          throw new TransientError(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`, r.status);
        }
        return { status: r.status, data: (await r.json()) as T };
      } catch (e) {
        if (opts.signal?.aborted) throw new TransientError('aborted');
        if (attempt >= this.maxRetries) {
          throw e instanceof TransientError ? e : new TransientError((e as Error).message);
        }
        const wait = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() / 2);
        this.log(`${method} ${signPath} failed (${(e as Error).message}); retrying in ${Math.max(1, Math.round(wait / 1000))} s`);
        await sleep(wait, opts.signal);
      }
    }
  }

  /** Legacy v1 high-water mark. */
  async highWater(signal?: AbortSignal): Promise<HighWater> {
    const r = await this.call<HighWater & { error?: string }>('GET', '/ingest/high-water', '', {}, { signal });
    if (r.status !== 200) throw new Error(`high-water: HTTP ${r.status} ${r.data.error ?? ''}`);
    return r.data;
  }

  /** V2 lane-isolated high-water mark (+ optional exact receipt lookup by batchId). */
  async v2HighWater(
    epoch: string,
    lane: Lane,
    destination: string,
    batchId?: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; data: V2HighWater & { error?: string } }> {
    const qs = batchId ? `?batchId=${encodeURIComponent(batchId)}` : '';
    return this.call<V2HighWater & { error?: string }>(
      'GET',
      `/ingest/v2/${epoch}/${lane}/high-water${qs}`,
      '',
      { [DESTINATION_HEADER]: destination },
      { signal },
    );
  }

  /** V2 immutable segment upload bound by epoch, lane, batchId, and range. */
  async v2StageSegment(params: {
    epoch: string;
    lane: Lane;
    batchId: string;
    from: number;
    to: number;
    rawBytes: Uint8Array;
    destination: string;
    schema: string;
    sha256: string;
    type: string;
    signal?: AbortSignal;
  }): Promise<{ status: number; data: V2SegmentReply & { error?: string } }> {
    return this.call<V2SegmentReply & { error?: string }>(
      'POST',
      `/ingest/v2/${params.epoch}/${params.lane}/${params.batchId}/segments/${params.from}-${params.to}`,
      params.rawBytes,
      {
        [DESTINATION_HEADER]: params.destination,
        [SCHEMA_HEADER]: params.schema,
        [SEGMENT_SHA256_HEADER]: params.sha256,
        [SEGMENT_TYPE_HEADER]: params.type,
      },
      { contentType: 'application/x-ndjson', signal: params.signal },
    );
  }

  /** V2 atomic batch commit with exact original manifest.json bytes. */
  async v2CommitBatch(params: {
    epoch: string;
    lane: Lane;
    batchId: string;
    manifestBytes: Uint8Array;
    destination: string;
    signal?: AbortSignal;
  }): Promise<{ status: number; data: V2CommitReply & { error?: string } }> {
    return this.call<V2CommitReply & { error?: string }>(
      'POST',
      `/ingest/v2/${params.epoch}/${params.lane}/${params.batchId}/commit`,
      params.manifestBytes,
      { [DESTINATION_HEADER]: params.destination },
      { contentType: 'application/json; charset=utf-8', signal: params.signal },
    );
  }
}
