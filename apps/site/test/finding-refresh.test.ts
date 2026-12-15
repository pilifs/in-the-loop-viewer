/// <reference path="../src/env.d.ts" />
import { expect, it, vi } from 'vitest';
import { GET } from '../src/pages/viewer/v1/[hash].json.ts';

const {get, snapshot} = vi.hoisted(() => ({get:vi.fn(), snapshot:vi.fn()}));
vi.mock('cloudflare:workers', () => ({env: {STATIC: {get}}}));
vi.mock('../src/lib/store.ts', () => ({ snapshot }));

it('rechecks historical viewer documents before returning either the original bytes or a cache hit', async () => {
  const id = 'RC-06f827b619';
  const hash = 'b'.repeat(64);
  const doc = {
    v:1, schema:'viewer-v1', tenant:'in-the-loop', meta:{},copy:{},home:{},summaries:{},proofs:{},changes:[],projects:[],
    projectLabels:[],regressions:{},regressionDetails:{[id]:{title:'Published earlier'}},trends:{},queue:{},recent:{},briefs:{},
  };
  get.mockResolvedValue({text: async () => JSON.stringify(doc)});
  const read = async (etag = '') => GET({
    params:{hash}, locals:{tenant:doc.tenant},
    request: new Request('https://example.org', {headers:{'if-none-match':etag}}),
  } as unknown as Parameters<typeof GET>[0]);
  snapshot.mockResolvedValue({documents:{['regressions/'+id]:'current'}});
  const initial = await read();
  expect(await initial.text()).toBe(JSON.stringify(doc));
  expect(initial.headers.get('cache-control')).toContain('must-revalidate');
  const etag = initial.headers.get('etag')!;
  expect((await read(etag)).status).toBe(304);
  expect((await read(`W/${etag}`)).status).toBe(304);
  snapshot.mockResolvedValue({documents:{}});
  for (const cached of ['', etag, `W/${etag}`]) {
    const suppressed = await read(cached);
    expect(suppressed.status).toBe(410);
    expect(await suppressed.text()).not.toContain('Published earlier');
  }
  get.mockResolvedValue({text: async () => JSON.stringify({...doc,regressionDetails:{}})});
  expect((await read()).headers.get('cache-control')).toContain('immutable');
  expect(snapshot).toHaveBeenCalledTimes(6);
});
