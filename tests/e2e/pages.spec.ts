import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const PAGES = ['/', '/live', '/proofs', '/proofs?source=open-source&outcome=refuted', '/proofs/projects', '/issues', '/issues/RC-06f827b619', '/factory', '/trends', '/queue', '/about'];

for (const path of PAGES) {
  test(`${path} renders, has one h1 or a named main, and passes axe`, async ({ page }) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    await expect(page.locator('main#main')).toBeVisible();
    // label-content-name-mismatch (WCAG 2.5.3, Label in Name) is experimental in axe, so name it.
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'experimental']).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.length} × ${v.help}`)).toEqual([]);
  });
}

// 44 px targets (STRATEGY.md §3): every control, not links inside running text, which WCAG exempts.
const CONTROLS = 'header a, header button, .fab, main button, main summary, main .btn, main .chip, main [role=tab], main .seg a, main .tabs a, main .period a, .ftr a';
for (const path of ['/', '/live', '/proofs', '/issues', '/factory', '/queue']) {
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
