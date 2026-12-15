/**
 * Same-origin immutable route serving ONLY the tenant's public browse projection document.
 * Validated by content hash and schema shape so two open tabs on different snapshots stay consistent
 * without ever exposing non-browse documents from R2.
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { snapshot } from '../../lib/store.ts';
import { POLICIES } from '../../lib/cache.ts';

const HASH = /^[0-9a-f]{64}$/;

export const GET: APIRoute = async ({ params, locals }) => {
  const hash = params.hash ?? '';
  if (!HASH.test(hash)) return new Response('Not found', { status: 404 });
  if (locals.guarded && (await snapshot(locals.tenant, locals.guarded.snapshot)).documents.browse !== hash) {
    return new Response('Unavailable', { status: 410, headers: { 'cache-control': 'no-store' } });
  }
  const bucket = (env as unknown as { STATIC?: R2Bucket }).STATIC;
  if (!bucket) return new Response('Storage unavailable', { status: 503 });
  const obj = await bucket.get(`data/${locals.tenant}/docs/${hash}.json`);
  if (!obj) return new Response('Not found', { status: 404 });
  const raw = await obj.text();
  let parsed: { v?: number; tenant?: string; changes?: unknown; proofs?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  if (parsed.v !== 1 || parsed.tenant !== locals.tenant || !Array.isArray(parsed.changes) || !parsed.proofs) {
    return new Response('Not found', { status: 404 });
  }
  locals.cache = POLICIES.immutable;
  locals.tags = [`browse:${hash.slice(0, 12)}`];
  return new Response(raw, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': locals.guarded ? 'no-store' : 'public, max-age=31536000, immutable',
    },
  });
};
