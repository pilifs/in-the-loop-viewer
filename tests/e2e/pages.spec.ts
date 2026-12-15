import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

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
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
  // Request the direct entry independently of the warm tab and its Navigation API.
  const direct = await page.request.get(page.url());
  expect(direct.status()).toBe(200);
  expect(await direct.text()).toContain('Execution history');
  await page.getByRole('link', { name: 'All briefs' }).click();
  await search.getByLabel('Search briefs').fill('definitely-no-matching-brief');
  await search.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('No matching entries.')).toBeVisible();
  await search.getByRole('link', { name: 'Reset' }).click();
  await page.getByRole('link', { name: 'Throughput', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Completions over time' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
