import { expect, test, type Page, type APIRequestContext } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { settled } from './settled.ts';

const PAGES = ['/', '/live', '/proofs', '/proofs?source=open-source&outcome=refuted', '/proofs/projects', '/issues', '/issues/RC-06f827b619', '/factory', '/trends', '/queue', '/briefs', '/throughput', '/about'];

for (const path of PAGES) {
  test(`${path} renders, has one h1 or a named main, and passes axe`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.locator('main#main')).toBeVisible();
    if (path === '/briefs' || path === '/throughput') {
      // Run axe after the searchable snapshot has warmed, including in WebKit.
      await page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0);
    }
    // label-content-name-mismatch (WCAG 2.5.3, Label in Name) is experimental in axe, so name it.
    await settled(page);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'experimental']).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.length} × ${v.help}`)).toEqual([]);
  });
}

// 44 px targets (STRATEGY.md §3): every control, not links inside running text, which WCAG exempts.
const CONTROLS = 'header a, header button, .fab, main button, main summary, main .btn, main .chip, main [role=tab], main .seg a, main .tabs a, main .period a, .ftr a';
for (const path of ['/', '/live', '/proofs', '/issues', '/factory', '/queue', '/briefs', '/throughput']) {
  test(`${path}: every control is at least 44 px tall`, async ({ page }) => {
    await page.goto(path);
    const small = await page.$$eval(CONTROLS, (els) =>
      els
        .map((e) => ({ e, r: e.getBoundingClientRect(), cs: getComputedStyle(e) }))
        .filter((x) => x.r.width > 0 && x.r.height > 0 && x.cs.visibility !== 'hidden')
        .filter((x) => x.r.height < 43.5)
        .map((x) => `${x.e.tagName.toLowerCase()}.${[...x.e.classList].join('.')} "${(x.e.textContent ?? x.e.getAttribute('aria-label') ?? '').trim().replace(/\s+/g, ' ').slice(0, 24)}" ${Math.round(x.r.width)}×${Math.round(x.r.height)}`),
    );
    expect(small).toEqual([]);
  });
}

test('filters are canonical: parameter order and unknown parameters redirect', async ({ page }) => {
  const res = await page.goto('/proofs?outcome=refuted&utm_source=x&source=synthetic');
  expect(new URL(page.url()).search).toBe('?source=synthetic&outcome=refuted');
  expect(res?.status()).toBe(200);
});

test('the live chip ticks and the state document answers', async ({ page, request }) => {
  const state = await request.get('/live/state.json');
  expect(state.ok()).toBe(true);
  const doc = await state.json();
  expect(doc.v).toBe(1);
  await page.goto('/');
  await expect(page.locator('.chip-live [data-ago]')).toHaveText(/live|reconnecting|update|paused|snapshot/i);
});

test('an unknown issue is a 404 page', async ({ page }) => {
  const res = await page.goto('/issues/RC-0000000000');
  expect(res?.status()).toBe(404);
});

test('each page names a link-preview card that exists and is 1200×630', async ({ page, request }) => {
  for (const path of ['/', '/live', '/proofs', '/issues', '/factory']) {
    await page.goto(path);
    const src = await page.locator('meta[property="og:image"]').getAttribute('content');
    expect(src, path).toMatch(/\/og\/[0-9a-f]{32}\.png$/);
    const res = await request.get(src!);
    expect(res.headers()['content-type']).toBe('image/png');
    const png = await res.body();
    // IHDR: width and height, big-endian, at bytes 16 and 20.
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  }
});

test('brief search, filters and completed history work across direct and warm navigation', async ({ page }) => {
  await page.goto('/briefs');
  const search = page.getByRole('search');
  await search.locator('summary').click();
  const status = search.getByLabel('Status');
  expect(await status.evaluate((e) => e.getBoundingClientRect().width)).toBeGreaterThan(100);
  await status.selectOption('done');
  await search.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL(/\/briefs\?status=done$/);
  await expect(page.locator('.pf-list li').first()).toBeVisible();
  await page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length);
  await page.locator('.pf-title a').first().click();
  await expect(page.getByRole('heading', { name: 'Execution history' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Outcome and limits' })).toBeVisible();
  await settled(page);
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
  // Request the direct entry independently of the warm tab and its Navigation API.
  const direct = await page.request.get(page.url());
  expect(direct.status()).toBe(200);
  expect(await direct.text()).toContain('Execution history');
  await page.getByRole('link', { name: 'All briefs' }).click();
  await search.getByLabel('Search briefs').fill('definitely-no-matching-brief');
  await search.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('NoSuchBriefException.')).toBeVisible();
  await search.getByRole('link', { name: 'Reset' }).click();
  await page.getByRole('link', { name: 'Throughput', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Completions over time' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('historical findings have dated explanations on direct loads and warm navigation', async ({ page }) => {
  await page.goto('/issues');
  await page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0);
  // The local historical fixture predates explicit decisions. A recompiled
  // snapshot must preserve its routes without silently confirming any.
  const history = page.locator('.findings-section').filter({ hasText: 'Earlier findings and corrections' });
  await expect(history.locator('a.row')).toHaveCount(8);
  await expect(page.locator('.pg-issues')).not.toContainText('still broken');
  const record = '/issues/RC-06f827b619';
  const direct = await page.request.get(record);
  expect(direct.ok()).toBe(true);
  expect(await direct.text()).toContain('Listed on 9 December 2026');
  await history.locator(`a[href="${record}"]`).click();
  await expect(page.locator('.pg-issue')).toContainText('Listed on 9 December 2026');
  await expect(page.locator('.pg-issue .links')).toContainText('Recorded observations');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.locator('.pg-issue .back').click();
  await expect(history.locator('a.row')).toHaveCount(8);
  await expect(page.locator('.pg-issues .figures .n').first()).toHaveText('0');
});

const withdrawn = 'RC-06f827b619';

async function withdrawFinding(page: Page, request: APIRequestContext) {
  const init = await page.evaluate(() => ({ ...document.documentElement.dataset }));
  const doc = await (await request.get(init.viewerUrl!)).json();
  delete doc.regressionDetails[withdrawn];
  doc.regressions.sections.history = doc.regressions.sections.history.filter((row: {id:string}) => row.id !== withdrawn);
  const viewerHash = '6'.repeat(64);
  await page.route('**/viewer/v1/' + viewerHash + '.json', route => route.fulfill({ json: doc }));
  await page.route('**/live/state.json', route => route.fulfill({ json: {
    v: 1, tenant: init.tenant, epoch: init.epoch ?? null, asOf: null,
    servedAt: new Date().toISOString(), snapshotAt: new Date().toISOString(),
    liveSeq: 1, sections: {}, sessions: {}, streams: {}, counters: {queued:0}, logsPaused:false,
    now: {label:null,run:null,step:null,agents:0,idle:true}, generation: Number(init.generation) + 1,
    viewerHash, snapshot: 's1-' + viewerHash.slice(-16),
  } }));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
}

test('a withdrawn finding disappears on refresh while reading the original route', async ({ page, request }) => {
  await page.goto('/issues/' + withdrawn);
  await page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0);
  await withdrawFinding(page, request);
  await expect.poll(() => page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    return document.title;
  }), {intervals: [500], timeout: 10_000}).toBe('Finding unavailable');
  await expect(page.locator('.pg-issue')).toHaveCount(0);
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', 'Finding unavailable');
  await expect(page.locator('.snap-refresh [data-apply-snapshot]')).toHaveCount(0);
});


for (const path of ['/issues/' + withdrawn, '/issues']) {
  test(`withdrawal clears ${path} even if the screen bundle is delayed`, async ({ page, request }) => {
    // Skip background warmup to exercise the original server-rendered DOM.
    await page.addInitScript(() => Object.defineProperty(navigator, 'connection', {value:{saveData:true}}));
    await page.goto(path);
    const detail = page.locator('.pg-issue');
    const link = page.locator('main a[href="/issues/' + withdrawn + '"]');
    const target = path === '/issues' ? link : detail;
    await expect(target).toBeVisible();
    await page.waitForFunction(() => !!Reflect.get(globalThis, Symbol.for('loop.viewerNav')));
    await page.evaluate(() => {
      const nav = Reflect.get(globalThis, Symbol.for('loop.viewerNav'));
      nav.ensureScreens = () => new Promise(() => {});
    });
    await withdrawFinding(page, request);
    await expect(target).toHaveCount(0);
    if (path !== '/issues') await expect(page).toHaveTitle('Finding unavailable');
    await expect(page.locator('.snap-refresh [data-apply-snapshot]')).toHaveCount(0);
    expect(await page.evaluate(() => performance.getEntriesByName('viewer:ready').length)).toBe(0);
  });
}
