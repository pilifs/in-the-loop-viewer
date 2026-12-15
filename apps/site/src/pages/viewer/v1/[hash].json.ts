/**
 * Same-origin content-addressed route serving ONLY the tenant's public viewer v1 projection document.
 * Validated by content hash, tenant, and ViewerDocV1 schema so two open tabs on different snapshots
 * stay consistent without ever exposing non-viewer documents from R2.
 */
import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { contentHash, type RegressionDoc } from '@loop/contract';
import { isViewerDocV1, type ViewerDocV1 } from '@loop/contract/viewer';
import { snapshot } from '../../../lib/store.ts';

const HASH = /^[0-9a-f]{64}$/;

/** Compare historical display bytes without expiring an otherwise identical
 * finding merely because the factory pin in its evidence links advanced. */
function atPin(doc: ViewerDocV1, detail: RegressionDoc, pin: string | null): RegressionDoc {
  const prior = doc.meta.source?.sha;
  const repository = doc.meta.tenant?.repository;
  if (!repository || !prior || !pin || prior === pin || !detail.issue?.links) return detail;
  const base = repository.replace(/\/$/, '') + '/blob/';
  const old = base + prior + '/';
  const relink = (url: string) => url.startsWith(old) ? base + pin + '/' + url.slice(old.length) : url;
  const { issue } = detail;
  const { review, evidence } = issue.links;
  return {
    ...detail,
    issue: {
      ...issue,
      links: {...issue.links, review: review && relink(review), evidence: evidence && relink(evidence)},
      evidenceLinks: issue.evidenceLinks?.map(link => ({...link, href: relink(link.href)})),
    },
  };
}

export const GET: APIRoute = async ({ params, locals, request }) => {
  const hash = params.hash ?? '';
  if (!HASH.test(hash)) return new Response('Not found', { status: 404 });
  if (locals.guarded && (await snapshot(locals.tenant, locals.guarded.snapshot)).documents.viewer !== hash) {
    return new Response('Unavailable', { status: 410, headers: { 'cache-control': 'no-store' } });
  }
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
  // Only the current manifest authorizes findings. A withdrawn ID can
  // reappear with different content, without authorizing the original text.
  // Compare the compiler's per-detail hashes without fetching another viewer.
  const ids = Object.keys(parsed.regressionDetails);
  if (ids.length) {
    const current = await snapshot(locals.tenant, locals.guarded?.snapshot);
    for (const id of ids) {
      const authorized = current.documents[`regressions/${id}`];
      if (!authorized || (current.documents.viewer !== hash &&
        authorized !== await contentHash(atPin(parsed, parsed.regressionDetails[id]!, current.createdFrom?.sha)))) {
        return new Response('Unavailable', { status: 410, headers: { 'cache-control': 'no-store' } });
      }
    }
  }
  locals.tags = [`viewer:${hash.slice(0, 12)}`];
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': locals.guarded ? 'no-store' : ids.length ? 'public, no-cache, must-revalidate' : 'public, max-age=31536000, immutable',
    etag: `"${hash}"`,
  };
  const inm = request.headers.get('if-none-match');
  if (inm && inm.split(',').some(tag => tag.trim().replace(/^W\//, '') === headers.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(raw, { headers });
};
