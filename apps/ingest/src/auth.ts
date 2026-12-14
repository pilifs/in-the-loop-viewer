/**
 * Signed requests: HMAC-SHA256 over tenant, timestamp, method, path and the exact raw body bytes'
 * sha256, with the tenant's ingest key. Requests outside a 5-minute window are refused, so a
 * captured request cannot be replayed later. On v2 routes, epoch, lane, batchId and segment range
 * are bound inside the signed path, and x-loop-destination is checked against this environment.
 */
import {
  SIGNATURE_HEADER, SIGNATURE_WINDOW_MS, TENANT_HEADER, TIMESTAMP_HEADER,
  hmacHex, sha256Hex, signingString, timingSafeEqualHex,
} from '@loop/contract';
import { destinationOf, type Env } from './env.ts';

export const DESTINATION_HEADER = 'x-loop-destination';
export const SCHEMA_HEADER = 'x-loop-schema';
export const SEGMENT_SHA256_HEADER = 'x-loop-segment-sha256';
export const SEGMENT_TYPE_HEADER = 'x-loop-segment-type';

export type Verified =
  | { ok: true; tenant: string; body: string; rawBytes: Uint8Array; bodySha256: string }
  | { ok: false; status: number; error: string };

const MAX_BODY = 4 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false });

export async function verify(
  request: Request,
  env: Env,
  now = Date.now(),
  opts: { requireDestination?: boolean } = {},
): Promise<Verified> {
  const tenant = request.headers.get(TENANT_HEADER) ?? '';
  const ts = request.headers.get(TIMESTAMP_HEADER) ?? '';
  const sig = request.headers.get(SIGNATURE_HEADER) ?? '';
  if (!tenant || !ts || !sig) return { ok: false, status: 401, error: 'unsigned request' };

  let keys: Record<string, string>;
  try {
    keys = JSON.parse(env.INGEST_KEYS || '{}');
  } catch {
    return { ok: false, status: 500, error: 'INGEST_KEYS is not JSON' };
  }
  const key = keys[tenant];
  if (!key) return { ok: false, status: 401, error: 'unknown tenant' };

  const t = Date.parse(ts);
  if (Number.isNaN(t) || Math.abs(now - t) > SIGNATURE_WINDOW_MS) {
    return { ok: false, status: 401, error: 'timestamp outside the window' };
  }

  const dest = request.headers.get(DESTINATION_HEADER);
  const configuredDest = destinationOf(env);
  if (opts.requireDestination) {
    if (!dest || dest !== configuredDest) {
      return { ok: false, status: 403, error: `destination mismatch: expected ${configuredDest}` };
    }
  } else if (dest && dest !== configuredDest) {
    return { ok: false, status: 403, error: `destination mismatch: expected ${configuredDest}` };
  }

  const len = Number(request.headers.get('content-length') ?? 0);
  if (len > MAX_BODY) return { ok: false, status: 413, error: 'segment too large' };

  const rawBytes = request.method === 'GET' ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());
  if (rawBytes.length > MAX_BODY) return { ok: false, status: 413, error: 'segment too large' };

  const bodySha256 = await sha256Hex(rawBytes);
  const path = new URL(request.url).pathname;
  const expected = await hmacHex(key, signingString(tenant, ts, request.method, path, bodySha256));
  if (!timingSafeEqualHex(expected, sig)) return { ok: false, status: 401, error: 'bad signature' };

  return { ok: true, tenant, body: decoder.decode(rawBytes), rawBytes, bodySha256 };
}

/** The collector's side, shared so both ends sign the same way. */
export async function sign(
  key: string,
  tenant: string,
  method: string,
  path: string,
  body: string | Uint8Array,
  at = new Date(),
  extra: Record<string, string> = {},
): Promise<Record<string, string>> {
  const ts = at.toISOString();
  const sha = await sha256Hex(body);
  return {
    [TENANT_HEADER]: tenant,
    [TIMESTAMP_HEADER]: ts,
    [SIGNATURE_HEADER]: await hmacHex(key, signingString(tenant, ts, method, path, sha)),
    ...extra,
  };
}
