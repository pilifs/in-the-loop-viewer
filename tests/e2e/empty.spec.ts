import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { settled } from './settled.ts';

/** Places with nothing to show: each says why in words a reader can use, and offers a way out that works. */
const ready = (page: Page) => page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0);
const accessible = async (page: Page) => {
  await settled(page);
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
};

test('an address nothing answers to is a refuted claim with three ways on', async ({ page }) => {
  expect((await page.goto('/no/such/page'))?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'This page exists.' })).toBeVisible();
  await expect(page.locator('.verdict')).toHaveText('Refuted');
  await accessible(page);
  await page.locator('main').getByRole('link', { name: 'Proofs' }).click();
  await expect(page).toHaveURL('/proofs');
});

test('filters that match nothing offer the one to drop, and dropping it brings back that many', async ({ page }) => {
  await page.goto('/proofs?outcome=formal&source=synthetic&verified=1d');
  await ready(page);
  await expect(page.getByRole('heading', { name: 'No changes match these 3 filters' })).toBeVisible();
  await accessible(page);
  const drop = page.locator('main .ways a').first();
  const [, n] = /to see ([\d,]+)$/.exec((await drop.textContent())!)!;
  await drop.click();
  await expect(page.locator('.seg [aria-current] .k')).toHaveText(`(${n})`);
});

test('a Briefs search that finds nothing keeps its words still, and clears in one step', async ({ page }) => {
  await page.goto('/briefs');
  await ready(page);
  const box = page.getByLabel('Search briefs');
  await box.fill('zzzz');
  const headline = page.getByText('NoSuchBriefException.');
  await expect(headline).toBeVisible();
  await settled(page);
  const before = await headline.boundingBox();
  await box.pressSequentially('zz');
  await expect(page.getByText('No briefs match “zzzzzz”.')).toBeVisible();
  expect(await headline.boundingBox()).toEqual(before);
  await page.getByRole('link', { name: 'Clear search' }).click();
  await expect(box).toHaveValue('');
  await expect(page.locator('main .pf-list > li')).toHaveCount(20);
});

test('zero tiles on the Overview lead nowhere, and work again in a fuller period', async ({ page }) => {
  await page.goto('/?period=day');
  await ready(page);
  const tiles = page.locator('.out-tile, .m-tile[data-explore], .plot-link');
  test.skip((await page.locator('.out-num').allTextContents()).some((n) => n !== '0'), 'this snapshot reviewed changes on its last day');
  await expect(page.locator('.out-tile[href]')).toHaveCount(0);
  await expect(page.locator('.plot-note')).toContainText(/No (changes reviewed|commits, jobs or reviews) on/);
  await page.locator('.out-tile').first().click();
  await expect(page.locator('#proof-dialog')).toBeHidden();
  await page.locator('.plot-note').getByRole('link', { name: 'Month' }).click();
  await expect(page.locator('.out-tile[href]')).not.toHaveCount(0);
  await expect(tiles.first()).toHaveAttribute('href', /.+/);
});

const now = () => new Date().toISOString();
const OLD = '2026-12-09T13:27:31.000Z';
const stream = (since: string) => ({ streamId: 'aaaabbbbccccdddd', session: 'sess-1', entry: 'pr-demo', phase: 'domain', running: true, headless: false,
  client: null, model: null, effort: null, since, firstSeq: 0, lastSeq: 0, lastAt: since, endedAt: null, dropped: 0 });
async function feed(page: Page, asOf: string | null, streams: ReturnType<typeof stream>[] = []) {
  const state = await (await page.request.get('/live/state.json')).json();
  await page.route('**/live/state.json', (route) => route.fulfill({ json: { ...state, asOf, activity: undefined, sections: {}, sessions: {}, logsPaused: false,
    streams: Object.fromEntries(streams.map((s) => [s.streamId, s])), now: { label: null, run: streams[0]?.entry ?? null, step: null, agents: streams.length, idle: !streams.length } } }));
}

test('Live never calls old news live', async ({ page }) => {
  await feed(page, OLD, [stream('2026-12-09T12:56:47.000Z')]);
  await page.goto('/live');
  await expect(page.locator('[data-tail-label]')).toHaveText('LAST SEEN WORKING 9 DEC, 12:56');
  await expect(page.locator('[data-live-status]')).toHaveText('Paused. Last update 9 Dec, 13:27 UTC');
  await expect(page.locator('[data-agents-nav]')).toContainText('was running');
  await expect(page.locator('.pg-live .dot.on').filter({ hasNot: page.locator('*') })).toHaveCount(1); // only Follow's own
  await accessible(page);
});

test('an agent that has written nothing is waited for; a session with no log is not', async ({ page }) => {
  await feed(page, now(), [stream(new Date(Date.now() - 190_000).toISOString())]);
  await page.goto('/live');
  await expect(page.locator('[data-log-note]')).toHaveText(/^\w+… 3 min\. Nothing from this agent yet\./);
  await page.goto('/live?agent=ffffeeee');
  await expect(page.locator('[data-log-note]')).toHaveText('There’s no log to show for this session.');
  await expect(page.locator('agent-log')).not.toContainText('Nothing from this agent');
});

test('Settings on Live shows the rules even when no case is running', async ({ page }) => {
  await feed(page, null);
  await page.goto('/live?tab=settings');
  await expect(page.locator('.settings .facts dd').first()).toBeVisible();
  await expect(page.locator('.settings')).not.toContainText('—');
});
