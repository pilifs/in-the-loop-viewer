/// <reference path="../src/env.d.ts" />
import { expect, it, vi } from 'vitest';
import { contentHash } from '@loop/contract';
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
  snapshot.mockResolvedValue({documents:{viewer:hash,['regressions/'+id]:'current'}});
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


it('rejects earlier bytes of a republished ID but preserves an unchanged finding across source pins', async () => {
  const id = 'RC-06f827b619';
  const hash = 'a'.repeat(64);
  const repository = 'https://example.org/factory';
  const detail = (sha: string, title: string) => {
    const review = repository + '/blob/' + sha + '/review.json';
    return { v:1, issue:{id, title, links:{review, evidence:null}, evidenceLinks:[{label:'Review',href:review}]},related:[] };
  };
  const old = '1'.repeat(40);
  const now = '2'.repeat(40);
  const doc = {
    v:1, schema:'viewer-v1', tenant:'in-the-loop', meta:{tenant:{repository},source:{sha:old}},
    copy:{},home:{},summaries:{},proofs:{},changes:[],projects:[],projectLabels:[],regressions:{},
    regressionDetails:{[id]:detail(old,'Previous title')},trends:{},queue:{},recent:{},briefs:{},
  };
  get.mockResolvedValue({text: async () => JSON.stringify(doc)});
  const read = async (etag = '') => GET({
    params:{hash}, locals:{tenant:doc.tenant},
    request: new Request('https://example.org', {headers:{'if-none-match':etag}}),
  } as unknown as Parameters<typeof GET>[0]);
  const current = async (title: string) => snapshot.mockResolvedValue({
    createdFrom:{sha:now}, documents:{viewer:'b'.repeat(64), ['regressions/'+id]:await contentHash(detail(now,title))},
  });
  await current('Previous title');
  expect(await (await read()).json()).toEqual(doc);
  const etag = 'W/"' + hash + '"';
  expect((await read(etag)).status).toBe(304);
  await current('Reissued title');
  expect((await read()).status).toBe(410);
  expect((await read(etag)).status).toBe(410);
});

it('rejects historical data before reading bytes, including aliases without findings or matching ETags', async () => {
  const { GET: browse } = await import('../src/pages/browse/[hash].json.ts');
  const { GET: data } = await import('../src/pages/data/[...path].ts');
  const hash = '5'.repeat(64);
  get.mockClear();
  snapshot.mockResolvedValue({ documents: { viewer: 'current', browse: 'current' } });
  const read = {
    params: { hash, path: 'in-the-loop/docs/' + hash + '.json' },
    locals: { tenant: 'in-the-loop', guarded: { snapshot: 'selected' } },
    request: new Request('https://example.org', { headers: { 'if-none-match': '"' + hash + '"' } }),
  } as unknown as Parameters<typeof GET>[0];
  for (const route of [GET, browse, data]) {
    const response = await route(read);
    expect(response.status).toBe(410);
    expect(response.headers.get('cache-control')).toEqual('no-store');
  }
  expect(get).not.toHaveBeenCalled();
});
