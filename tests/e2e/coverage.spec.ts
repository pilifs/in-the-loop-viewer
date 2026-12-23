import { expect, test } from '@playwright/test';
import type { ViewerDocV1 } from '@loop/contract/viewer';
import { RECORD_TYPES, type CoverageMap } from '@loop/contract/wire';

test('queue and usage recover through warm navigation and in-place updates', async ({ page, request }) => {
  await page.goto('/queue');
  await page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0);
  const init = await page.evaluate(() => {
    (window as Window & { warm?: boolean }).warm = true;
    return { ...document.documentElement.dataset };
  });
  const doc: ViewerDocV1 = await (await request.get(init.viewerUrl!)).json();
  const complete = Object.fromEntries(RECORD_TYPES.map((name) => [name, 'complete'])) as CoverageMap;
  const now = new Date().toISOString();
  doc.meta.asOf = now;
  doc.queue = {v:1,asOf:now,active:null,hold:null,kinds:[],startable:0,waiting:[]};
  doc.meta.coverage = {...complete,queue:'unavailable',session:'partial','usage-day':'partial'};
  doc.meta.usageSessions = {included:0,eligible:1};
  let generation = Number(init.generation);
  let version = {};
  await page.route('**/live/state.json', (route) => route.fulfill({json: {
    v:1,tenant:init.tenant,epoch:init.epoch ?? null,asOf:null,servedAt:now,snapshotAt:now,
    liveSeq:1,sections:{},sessions:{},streams:{},counters:{queued:0},logsPaused:false,
    now:{label:null,run:null,step:null,agents:0,idle:true},...version,
  }}));
  async function update() {
    const viewerHash = (++generation).toString(16).padStart(64, '0');
    const snapshot = 's1-' + viewerHash.slice(-16);
    const body = JSON.stringify(doc);
    await page.route('**/viewer/v1/' + viewerHash + '.json', (route) =>
      route.fulfill({status:200, contentType:'application/json', body}));
    version = {generation, viewerHash, snapshot};
    // The SSR version's initial poll may still be in flight during warm-up.
    await expect.poll(() => page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      return document.documentElement.dataset.snapshot;
    }), { intervals: [500], timeout: 10_000 }).toBe(snapshot);
  }
  const main = page.locator('main');
  await update();
  await expect(main).toContainText('queue isn’t in this snapshot');
  await expect(main).not.toContainText('run out of briefs');
  const goto = async (path: string) => {
    await page.evaluate((url) => (window as any).navigation.navigate(url).finished.then(() => undefined), path);
  };
  await goto('/factory');
  await expect(main).toContainText('0 of 1 sessions included');
  await expect(main).toContainText('Token and model figures aren’t in this snapshot');
  await goto('/queue');
  await expect(main).toContainText('queue isn’t in this snapshot');
  doc.meta.coverage = {...complete, queue:'partial', brief:'partial'};
  doc.queue.waiting = [{id:'pending-01', briefPending:true, order:1, title:null, state:'ready', why:null,
    entries:{startable:1,running:0,landing:0,total:1},runs:['pending-01']}];
  await update();
  await expect(main).toContainText('Part of the queue is missing');
  await expect(main).toContainText('Not published yet');
  await expect(main.locator('a[href="/briefs/pending-01"]')).toHaveCount(0);
  doc.meta.coverage = complete;
  doc.queue.waiting = [];
  doc.meta.usageSessions = {included:1,eligible:1};
  doc.summaries.all.modelCalls = 0;
  await update();
  await expect(main).toContainText('The agents have run out of briefs');
  await expect(main).not.toContainText('Last landed');
  await goto('/factory');
  await expect(main.locator('.tile').filter({hasText:'Model calls'}).locator('.v')).toHaveText('0');
  expect(await page.evaluate(() => (window as Window & {warm?:boolean}).warm)).toBe(true);
});
