import { expect, test } from '@playwright/test';
import type { ViewerDocV1 } from '@loop/contract/viewer';

/** A protected live page consumes the same generation swaps as a proof page.
 * Exercise both through local responses without altering the active fixture. */
test('pooled activity gives way to released proofs, late links and withdrawal on an unchanged source', async ({ page, request }) => {
  const state = await (await request.get('/live/state.json')).json();
  const doc: ViewerDocV1 = await (await request.get('/viewer/v1/' + state.viewerHash + '.json')).json();
  const row = doc.changes.find(c => c.href)!;
  const route = '/proofs/changes/' + row.key;
  const hash = '7'.repeat(64);
  const asOf = new Date().toISOString().slice(0, 16) + ':00Z';
  const publication = { v: 1 as const, occurredAt: '2026-12-10T03:00:00Z', publishedAt: '2026-12-12T01:30:00Z', gitAvailable: false };
  const delayed = structuredClone(doc);
  const released = delayed.changes.find(c => c.key === row.key)!;
  Object.assign(released, { publication, href: '', path: '' });
  delayed.recent.publications = [{ key: row.key, title: 'Synthetic released proof', publishedAt: publication.publishedAt }];
  const linked = structuredClone(delayed);
  Object.assign(linked.changes.find(c => c.key === row.key)!, { publication: {...publication, gitAvailable: true}, href: row.href });
  const withdrawn = structuredClone(doc);
  withdrawn.changes = withdrawn.changes.filter(c => c.key !== row.key);
  let stage = 0;
  const poll = async () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  // Emulate the protected SSR header for this scenario only, keeping the existing tenant/epoch.
  for (const path of ['/live', route]) {
    await page.route(path, async handler => {
      const original = await handler.fetch();
      const text = await original.text();
      await handler.fulfill({response: original, body: text.replace('<html ', '<html data-guarded="1" ')});
    });
  }
  const hashes = [state.viewerHash, hash, '8'.repeat(64), '9'.repeat(64)];
  for (const [i, value] of [delayed, linked, withdrawn].entries()) {
    await page.route('/viewer/v1/' + hashes[i + 1] + '.json', handler => handler.fulfill({json: value}));
  }
  await page.route('/live/state.json', handler => handler.fulfill({json: {
    ...state, guarded: true, asOf, streams: {}, sessions: {}, viewerHash: hashes[stage],
    snapshot: stage ? 's1-' + String(stage).repeat(16) : state.snapshot,
    generation: state.generation + stage,
    activity: stage ? undefined : {v: 1, phase: 'running', tool: 'proof', asOf},
    now: {idle: !!stage, agents: 0, label: null, run: null, step: null},
  }}));
  await page.goto('/live');
  await expect(page.getByRole('heading', {name:'Running proofs'})).toBeVisible();
  await expect(page.getByText('Synthetic released proof')).toHaveCount(0);
  stage = 1;
  await poll();
  await expect(page.getByText('Synthetic released proof')).toBeVisible();
  await page.goto(route);
  await expect(page.locator('[data-publication] time').first()).toHaveAttribute('datetime', publication.occurredAt);
  await expect(page.locator('[data-publication] time').last()).toHaveAttribute('datetime', publication.publishedAt);
  await expect(page.getByText('View evidence on GitHub')).toHaveCount(0);
  stage = 2;
  await poll();
  await expect(page.getByText('View evidence on GitHub').first()).toBeVisible();
  stage = 3;
  await poll();
  await expect(page.getByRole('heading', {name:'Proof unavailable'})).toBeVisible();
  await expect(page.getByText('View evidence on GitHub')).toHaveCount(0);
  await expect(page.locator('.snap-refresh')).toHaveCount(0);
});
