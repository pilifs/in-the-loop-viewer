import { expect, test, type Page } from '@playwright/test';
import type { ViewerDocV1 } from '@loop/contract/viewer';
import { settled } from './settled.ts';

const LIST = '/proofs?outcome=refuted';
const ready = (page: Page) => page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0);
const path = (page: Page) => page.evaluate(() => location.pathname + location.search);

async function openRow(page: Page, n = 3) {
  await page.goto(LIST);
  await ready(page);
  await page.locator('.pr-title-link').nth(n).click();
  await expect(page.locator('#proof-dialog #ed-title')).toBeVisible();
  await settled(page);
  return (await page.locator('#ed-title').textContent())!;
}

test('a drawer leaves the address alone, and a refresh puts it back over the same page', async ({ page }) => {
  const title = await openRow(page);
  expect(await path(page)).toBe(LIST);
  const y = await page.evaluate(() => scrollY);
  await page.reload();
  await expect(page.locator('#ed-title')).toHaveText(title);
  expect(await path(page)).toBe(LIST);
  await expect(page.locator('main h1')).toHaveText('Proofs');
  expect(await page.evaluate(() => scrollY)).toBe(y);
  await page.goBack();
  await expect(page.locator('#proof-dialog')).not.toHaveAttribute('open');
  expect(await path(page)).toBe(LIST);
});

test('a drawer opens and closes over a list whose address names a row', async ({ page }) => {
  await page.goto(`${LIST}&show=40#r21`);
  await ready(page);
  await page.locator('.pr-title-link').nth(22).click();
  await expect(page.locator('#ed-title')).toBeVisible();
  const y = await page.evaluate(() => scrollY);
  expect(y).toBeGreaterThan(300);
  await page.keyboard.press('Escape');
  await expect(page.locator('#proof-dialog')).not.toHaveAttribute('open');
  await settled(page);
  expect(await page.evaluate(() => scrollY)).toBe(y);
});

test('"Show more" moves on to the new rows once, and a refresh stays where the reader is', async ({ page }) => {
  await page.goto(LIST);
  await ready(page);
  await page.locator('.btn.more').click();
  await expect(page.locator('#r21')).toBeFocused();
  await expect(page).toHaveURL(/show=40$/);
  await settled(page);
  await page.evaluate(() => scrollBy(0, 150));
  const y = await page.evaluate(() => scrollY);
  await page.reload();
  await ready(page);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(y);
});

test('Back leaves the page rather than stepping through its periods and filters', async ({ page }) => {
  await page.goto('/about');
  await ready(page);
  await page.goto('/factory');
  await ready(page);
  for (const period of ['Day', 'Week', 'Month']) await page.locator('main [data-marker] a', { hasText: period }).click();
  await expect(page).toHaveURL(/\/factory\?period=month$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/about$/);
});

test('filters change the list at once, count what they give, and never lead to nothing', async ({ page }) => {
  await page.goto('/proofs');
  await ready(page);
  await page.locator('.filters-btn').click();
  const option = (name: string) => page.locator('#filters .opt', { has: page.getByText(name, { exact: true }) });
  const says = (name: string) => option(name).locator('.n').textContent();
  const tab = page.locator('.seg [aria-current] .k');
  for (const name of ['Refuted', 'Synthetic', 'Quorum']) {
    const n = await says(name);
    await option(name).click();
    await expect(option(name)).toHaveAttribute('aria-current', 'true');
    await expect(tab).toHaveText(`(${n})`);
  }
  await expect(page).toHaveURL('/proofs?source=synthetic&project=quorum&outcome=refuted');
  await expect(page.locator('#filters')).toBeVisible();
  await expect(option('Observed')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await page.locator('.seg a', { hasText: 'Projects' }).click();
  await expect(page).toHaveURL('/proofs/projects?source=synthetic');
});

test('the Briefs search follows typing, and the box keeps its text, focus and place', async ({ page }) => {
  await page.goto('/');
  await page.goto('/briefs');
  await ready(page);
  const box = page.getByLabel('Search briefs');
  const count = page.locator('.pf-count [role=status]');
  const all = await count.textContent();
  const title = (await page.locator('.pf-title a').first().textContent())!;
  const words = title.split(/[^A-Za-z0-9]+/).filter((w) => w.length > 2).slice(0, 2).reverse();
  await box.evaluate((el) => scrollBy(0, el.getBoundingClientRect().top - 90));
  const top = () => box.evaluate((el) => Math.round(el.getBoundingClientRect().top));
  const place = await top();

  await box.pressSequentially(`${words.join(' ')} `, { delay: 40 });
  await expect(count).not.toHaveText(all!);
  await expect(page.locator('.pf-title a', { hasText: title }).first()).toBeVisible();
  await expect(box).toHaveValue(`${words.join(' ')} `); // the space is still there for the next word
  await expect(page.locator('.pf-title mark').first()).toHaveText(new RegExp(words.join('|'), 'i'));
  const heights = await page.locator('main .pf-list > li').evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().height)));
  expect(new Set(heights).size).toBe(1); // so lines and text stay level when the list changes
  await box.pressSequentially('no-such-brief');
  await expect(page.getByText('NoSuchBriefException.')).toBeVisible();
  await expect(box).toBeFocused();
  expect(await top()).toBe(place);
  await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(`${words.join(' ')} no-such-brief`);

  await box.fill('');
  await expect(count).toHaveText(all!);
  await expect(page).toHaveURL('/briefs');
  await page.goBack();
  await expect(page).toHaveURL('/'); // typing added no steps
});

test('typing in the Briefs search never loads a page, even when the data cannot', async ({ page }) => {
  await page.route('**/viewer/v1/*.json', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('/briefs');
  const box = page.getByLabel('Search briefs');
  await box.pressSequentially('no-such-brief', { delay: 120 });
  await expect(page.locator('.toast')).toContainText('Press Enter to search');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('no-such-brief');
  await expect(page).toHaveURL('/briefs');
  await box.press('Enter');
  await expect(page).toHaveURL('/briefs?q=no-such-brief');
  await expect(page.getByText('NoSuchBriefException.')).toBeVisible();
});

for (const guarded of [false, true]) {
  test(`a proof withdrawn while open in a drawer is cleared at once and stays cleared (${guarded ? 'protected' : 'open'} site)`, async ({ page, request }) => {
    const state = { ...(await (await request.get('/live/state.json')).json()), ...(guarded ? { guarded } : {}) };
    const doc: ViewerDocV1 = await (await request.get('/viewer/v1/' + state.viewerHash + '.json')).json();
    let withdrawn = false;
    await page.route('/live/state.json', (route) => route.fulfill({ json: withdrawn
      ? { ...state, viewerHash: '7'.repeat(64), snapshot: 's1-' + '7'.repeat(16), generation: state.generation + 1 }
      : state }));
    if (guarded) await page.route(LIST, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace('<html ', '<html data-guarded="1" ') });
    });
    const title = await openRow(page);
    const key = (await page.locator('#proof-dialog share-button').getAttribute('data-url'))!.split('/').pop();
    await page.route('/viewer/v1/*.json', (route) => route.fulfill({ json: { ...doc, changes: doc.changes.filter((c) => c.key !== key) } }));
    withdrawn = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.locator('#ed-title')).toHaveText('This proof is no longer in the latest snapshot');
    await expect(page.locator('body')).not.toContainText(title);
    expect(await path(page)).toBe(LIST);
    await page.reload();
    await expect(page.locator('#ed-title')).toHaveText('This proof is no longer in the latest snapshot');
  });
}
