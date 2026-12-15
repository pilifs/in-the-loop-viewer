/**
 * Same-origin content-addressed route serving ONLY the tenant's public viewer v1 projection document.
 * Validated by content hash, tenant, and ViewerDocV1 schema so two open tabs on different snapshots
 * stay consistent without ever exposing non-viewer documents from R2.
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { isViewerDocV1 } from '@loop/contract/viewer';
import { snapshot } from '../../../lib/store.ts';

const HASH = /^[0-9a-f]{64}$/;

export const GET: APIRoute = async ({ params, locals, request }) => {
  const hash = params.hash ?? '';
  if (!HASH.test(hash)) return new Response('Not found', { status: 404 });
  const bucket = (env as unknown as { STATIC?: R2Bucket }).STATIC;
  if (!bucket) return new Response('Storage unavailable', { status: 503 });
  const obj = await bucket.get(`data/${locals.tenant}/docs/${hash}.json`);
  if (!obj) return new Response('Not found', { status: 404 });
  const raw = await obj.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Response('Not found', { status: 404 });
  }
  if (!isViewerDocV1(parsed, locals.tenant)) {
    return new Response('Not found', { status: 404 });
  }
  // A reader can have an old hash bookmarked. Refuse the whole document
  // if a detail or alias has since disappeared. Never redact bytes in place
  // under an existing content hash. This checks one memoized manifest only.
  const ids = Object.keys(parsed.regressionDetails);
  if (ids.length) {
    const current = await snapshot(locals.tenant);
    if (ids.some(id => !Object.hasOwn(current.documents, `regressions/${id}`))) {
      return new Response('Unavailable', { status: 410, headers: { 'cache-control': 'no-store' } });
    }
  }
  locals.tags = [`viewer:${hash.slice(0, 12)}`];
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': ids.length ? 'public, no-cache, must-revalidate' : 'public, max-age=31536000, immutable',
    etag: `"${hash}"`,
  };
  const inm = request.headers.get('if-none-match');
  if (inm && inm.split(',').some(tag => tag.trim().replace(/^W\//, '') === headers.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(raw, { headers });
};
