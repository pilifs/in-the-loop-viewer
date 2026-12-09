/**
 * The stream envelope and its helpers, vendored from the viewer's contract (packages/contract) so the
 * publisher depends on nothing outside in-the-loop. Keep in step with schema/envelope.schema.json.
 */
import { createHash } from 'node:crypto';

export type Lane = 'records' | 'live';

export interface Envelope<T = unknown> {
  v: 1;
  stream: string;
  seq: number;
  type: string;
  key: string;
  at: string;
  source: { sha: string | null };
  data?: T;
  deleted?: true;
}

export interface SegmentRef {
  path: string;
  lane: Lane;
  type: string;
  from: number;
  to: number;
  count: number;
  bytes: number;
  sha256: string;
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

export function segmentName(from: number, to: number): string {
  return `${String(from).padStart(9, '0')}-${String(to).padStart(9, '0')}.ndjson`;
}

export function toNdjson(items: readonly unknown[]): string {
  return items.map((x) => JSON.stringify(x)).join('\n') + (items.length ? '\n' : '');
}
