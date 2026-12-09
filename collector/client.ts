/**
 * The signed ingest client, shared by the collector and the dev live replayer.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  hmacHex, sha256Hex, signingString, SIGNATURE_HEADER, TENANT_HEADER, TIMESTAMP_HEADER,
  type HighWater,
} from '../packages/contract/src/index.ts';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

export class IngestClient {
  readonly endpoint: string;
  readonly tenant: string;
  private readonly key: string;
  private readonly log: (...a: unknown[]) => void;

  constructor(endpoint: string, tenant: string, key: string, log: (...a: unknown[]) => void = () => {}) {
    this.endpoint = endpoint;
    this.tenant = tenant;
    this.key = key;
    this.log = log;
  }

  /** A signed call. Network errors, 5xx and 429 retry with exponential backoff and jitter, forever. */
  async call<T>(method: 'GET' | 'POST', path: string, body = '', extra: Record<string, string> = {}): Promise<{ status: number; data: T }> {
    for (let attempt = 0; ; attempt++) {
      const ts = new Date().toISOString();
      const headers: Record<string, string> = {
        [TENANT_HEADER]: this.tenant,
        [TIMESTAMP_HEADER]: ts,
        [SIGNATURE_HEADER]: await hmacHex(this.key, signingString(this.tenant, ts, method, path, await sha256Hex(body))),
        ...extra,
      };
      if (method === 'POST') headers['content-type'] = 'application/x-ndjson';
      try {
        const r = await fetch(this.endpoint + path, { method, headers, body: method === 'POST' ? body : undefined });
        if (r.status >= 500 || r.status === 429) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
        return { status: r.status, data: (await r.json()) as T };
      } catch (e) {
        const wait = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() / 2);
        this.log(`${method} ${path} failed (${(e as Error).message}); retrying in ${Math.round(wait / 1000)} s`);
        await sleep(wait);
      }
    }
  }

  async highWater(): Promise<HighWater> {
    const r = await this.call<HighWater & { error?: string }>('GET', '/ingest/high-water');
    if (r.status !== 200) throw new Error(`high-water: HTTP ${r.status} ${r.data.error ?? ''}`);
    return r.data;
  }
}
