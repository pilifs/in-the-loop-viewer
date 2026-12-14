/// <reference path="../src/env.d.ts" />
import { expect, it, vi } from 'vitest';
import { GET } from '../src/pages/live/trace/[session].ts';

const resolveTrace = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/store.ts', () => ({activeEpoch: async () => 'a'.repeat(32)}));
vi.mock('../src/lib/live.ts', () => ({liveStub: () => ({resolveTrace})}));

it('rechecks a bookmarked trace after withdrawal even on a warm route', async () => {
  const publicUrl = 'https://example.org/trace.gz';
  resolveTrace.mockResolvedValueOnce({archiveState:'available',publicUrl})
    .mockResolvedValueOnce({archiveState:'withheld',publicUrl:null});
  const open = () => GET({
    params: {session:'sample'}, url:new URL('https://example.org/live/trace/sample?go=1'),
    locals:{tenant:'in-the-loop'},
  } as unknown as Parameters<typeof GET>[0]);
  const first = await open();
  expect(first.status).toBe(302);
  expect(first.headers.get('location')).toBe(publicUrl);
  expect(first.headers.get('cache-control')).toBe('no-store');
  const second = await open();
  expect(second.status).toBe(410);
  expect(second.headers.get('cache-control')).toBe('no-store');
  expect(second.headers.has('location')).toBe(false);
  expect(await second.text()).not.toContain(publicUrl);
  expect(resolveTrace).toHaveBeenCalledTimes(2);
});
