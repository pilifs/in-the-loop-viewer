import { describe, expect, it } from 'vitest';
import { sign, verify } from '../src/auth.ts';
import type { Env } from '../src/env.ts';

const env = { INGEST_KEYS: JSON.stringify({ 'in-the-loop': 'k' }) } as unknown as Env;
const req = (headers: Record<string, string>, body = 'x\n', path = '/ingest/records') =>
  new Request(`https://ingest.example${path}`, { method: 'POST', headers, body });

describe('signed ingest', () => {
  it('accepts a correctly signed request', async () => {
    const h = await sign('k', 'in-the-loop', 'POST', '/ingest/records', 'x\n');
    const v = await verify(req(h), env);
    expect(v).toMatchObject({ ok: true, tenant: 'in-the-loop', body: 'x\n' });
  });
  it('refuses a changed body, path, key or tenant', async () => {
    const h = await sign('k', 'in-the-loop', 'POST', '/ingest/records', 'x\n');
    expect((await verify(req(h, 'y\n'), env)).ok).toBe(false);
    expect((await verify(req(h, 'x\n', '/ingest/live'), env)).ok).toBe(false);
    expect((await verify(req(await sign('other', 'in-the-loop', 'POST', '/ingest/records', 'x\n')), env)).ok).toBe(false);
    expect((await verify(req({ ...h, 'x-loop-tenant': 'someone-else' }), env)).ok).toBe(false);
  });
  it('refuses requests outside the time window', async () => {
    const old = await sign('k', 'in-the-loop', 'POST', '/ingest/records', 'x\n', new Date(Date.now() - 10 * 60_000));
    expect(await verify(req(old), env)).toMatchObject({ ok: false, status: 401 });
  });
});
