/**
 * Signed requests: HMAC-SHA256 over tenant, timestamp, method, path and the body's sha256, with the
 * tenant's ingest key. Requests outside a 5-minute window are refused, so a captured request cannot be
 * replayed later; a replay inside the window is harmless because segments are idempotent by seq.
 */
import {
  SIGNATURE_HEADER, SIGNATURE_WINDOW_MS, TENANT_HEADER, TIMESTAMP_HEADER,
  hmacHex, sha256Hex, signingString, timingSafeEqualHex,
} from '@loop/contract';
import type { Env } from './env.ts';

export type Verified = { ok: true; tenant: string; body: string } | { ok: false; status: number; error: string };

const MAX_BODY = 4 * 1024 * 1024;

export async function verify(request: Request, env: Env, now = Date.now()): Promise<Verified> {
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
  if (Number.isNaN(t) || Math.abs(now - t) > SIGNATURE_WINDOW_MS) return { ok: false, status: 401, error: 'timestamp outside the window' };
  const len = Number(request.headers.get('content-length') ?? 0);
  if (len > MAX_BODY) return { ok: false, status: 413, error: 'segment too large' };
  const body = request.method === 'GET' ? '' : await request.text();
  if (body.length > MAX_BODY) return { ok: false, status: 413, error: 'segment too large' };
  const path = new URL(request.url).pathname;
  const expected = await hmacHex(key, signingString(tenant, ts, request.method, path, await sha256Hex(body)));
  if (!timingSafeEqualHex(expected, sig)) return { ok: false, status: 401, error: 'bad signature' };
  return { ok: true, tenant, body };
}

/** The collector's side, shared so both ends sign the same way. */
export async function sign(key: string, tenant: string, method: string, path: string, body: string, at = new Date()): Promise<Record<string, string>> {
  const ts = at.toISOString();
  return {
    [TENANT_HEADER]: tenant,
    [TIMESTAMP_HEADER]: ts,
    [SIGNATURE_HEADER]: await hmacHex(key, signingString(tenant, ts, method, path, await sha256Hex(body))),
  };
}
