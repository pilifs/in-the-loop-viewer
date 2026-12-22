import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { settled } from './settled.ts';

const STREAM_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const STREAM_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const STREAM_ENDED = 'cccccccccccccccccccccccccccccccc';

function baseLiveState(overrides: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  return {
    v: 1,
    tenant: 'in-the-loop',
    epoch: '11111111111111111111111111111111',
    generation: 1,
    asOf: now,
    snapshotAt: '2026-12-09T13:27:31.237Z',
    servedAt: now,
    snapshot: null,
    viewerHash: null,
    browseHash: null,
    liveSeq: 1,
    sections: {},
    sessions: {},
    streams: {},
    now: { label: null, run: null, step: null, agents: 0, idle: true },
    counters: { queued: 0 },
    liveJobs: null,
    logsPaused: false,
    resumeCutoff: null,
    ...overrides,
  };
}

function makeRowsHtml(entries: Array<{ seq: number; at: string; kind?: 'reply' | 'tool'; text: string }>) {
  return entries
    .map((e) =>
      e.kind === 'tool'
        ? `<div class="lg-tool" id="e${e.seq}" data-seq="${e.seq}" data-at="${e.at}"><time datetime="${e.at}">12:00</time><span class="tn">TOOL · bash</span><span class="ta"></span></div>`
        : `<div class="lg-msg reply" id="e${e.seq}" data-seq="${e.seq}" data-at="${e.at}" data-io=""><time datetime="${e.at}">12:00</time><span class="lb">REPLY</span><span class="tx">${e.text}</span></div>`,
    )
    .join('');
}

test('live text, log index, and trace endpoints send Cache-Control: no-store and HTML uses short TTL', async ({ request }) => {
  const logRes = await request.get(`/live/log/${STREAM_A}/1-10`);
  expect(logRes.headers()['cache-control']).toBe('no-store');

  const idxRes = await request.get(`/live/log/${STREAM_A}/index-10.json`);
  expect(idxRes.headers()['cache-control']).toBe('no-store');

  const traceRes = await request.get('/live/trace/sess-demo-1');
  expect(traceRes.headers()['cache-control']).toBe('no-store');

  const homeRes = await request.get('/');
  expect(homeRes.ok()).toBe(true);
  expect(homeRes.headers()['cache-control']).toContain('s-maxage=5');

  const liveRes = await request.get('/live');
  expect(liveRes.ok()).toBe(true);
  const liveHtml = await liveRes.text();
  // Cacheable shell must NOT inline raw log rows in SSR HTML
  expect(liveHtml).not.toContain('class="lg-msg');
});

test('idle -> first run (without case doc), simultaneous same-phase agents, session reuse, and ended stream selection', async ({ page }) => {
  let phase: 'idle' | 'active' = 'idle';
  const now = new Date().toISOString();

  await page.route('**/live/state.json', async (route) => {
    const doc =
      phase === 'idle'
        ? baseLiveState({ liveSeq: 1, now: { label: null, run: null, step: null, agents: 0, idle: true }, streams: {} })
        : baseLiveState({
            liveSeq: 2,
            now: { label: 'DOMAIN · RUN-BRAND-NEW', run: 'run-brand-new', step: 'domain', agents: 2, idle: false },
            sessions: { [STREAM_A]: 2, [STREAM_B]: 1, [STREAM_ENDED]: 2 },
            streams: {
              [STREAM_A]: {
                streamId: STREAM_A,
                session: 'sess-reused-01',
                entry: 'run-brand-new',
                phase: 'domain',
                running: true,
                headless: false,
                client: 'claude',
                model: 'claude-sonnet-4-6',
                effort: 'high',
                since: now,
                firstSeq: 1,
                lastSeq: 2,
                lastAt: now,
                endedAt: null,
                dropped: 0,
              },
              [STREAM_B]: {
                streamId: STREAM_B,
                session: 'sess-reused-01',
                entry: 'run-brand-new-2',
                phase: 'domain',
                running: true,
                headless: false,
                client: 'claude',
                model: 'claude-sonnet-4-6',
                effort: 'high',
                since: now,
                firstSeq: 1,
                lastSeq: 1,
                lastAt: now,
                endedAt: null,
                dropped: 0,
              },
              [STREAM_ENDED]: {
                streamId: STREAM_ENDED,
                session: 'sess-reused-01',
                entry: 'run-prior',
                phase: 'setup',
                running: false,
                headless: false,
                client: 'claude',
                model: 'claude-sonnet-4-6',
                effort: 'high',
                since: now,
                firstSeq: 1,
                lastSeq: 2,
                lastAt: now,
                endedAt: now,
                dropped: 0,
              },
            },
          });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(doc) });
  });

  await page.route(`**/live/log/${STREAM_A}/*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'cache-control': 'no-store',
        'x-loop-log-paused': '0',
        'x-loop-log-first': '1',
        'x-loop-log-last': '2',
        'x-loop-log-dropped': '0',
        'x-loop-resume-cutoff': '',
      },
      body: makeRowsHtml([
        { seq: 1, at: now, text: 'First live reply on brand new run' },
        { seq: 2, at: now, kind: 'tool', text: '' },
      ]),
    });
  });

  await page.route(`**/live/log/${STREAM_ENDED}/*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      headers: {
        'cache-control': 'no-store',
        'x-loop-log-paused': '0',
        'x-loop-log-first': '1',
        'x-loop-log-last': '2',
        'x-loop-log-dropped': '0',
        'x-loop-resume-cutoff': '',
      },
      body: makeRowsHtml([
        { seq: 1, at: now, text: 'Ended stream preserved line 1' },
        { seq: 2, at: now, text: 'Ended stream preserved line 2' },
      ]),
    });
  });

  await page.goto('/live');
  await expect(page.locator('.idle h1')).toContainText('between briefs');

  // Switch backend from idle -> first run (with 2 simultaneous same-phase agents & reused session!)
  phase = 'active';
  await expect(page.locator('[data-agents-nav] a')).toHaveCount(2, { timeout: 10_000 });
  await expect(page.locator('[data-agents-nav]')).toContainText('Domain #1');
  await expect(page.locator('[data-agents-nav]')).toContainText('Domain #2');
  // Separate Case, Stream, and Session facts shown cleanly
  await expect(page.locator('[data-stream-facts]')).toContainText('run-brand-new');
  await expect(page.locator('[data-stream-facts]')).toContainText(STREAM_A.slice(0, 12));
  await expect(page.locator('[data-stream-facts]')).toContainText('sess-reu');
  // Log rows stream in automatically via no-store endpoint
  await expect(page.locator('agent-log .lg-msg')).toContainText('First live reply on brand new run', { timeout: 8000 });

  // Select the ended stream explicitly: it must stay visible & load its rows even while active agents run
  const endedLink = page.locator(`[data-recent-logs-nav] a[data-stream-id="${STREAM_ENDED}"]`);
  await expect(endedLink).toBeVisible();
  await endedLink.click();
  await expect(page).toHaveURL(new RegExp(`agent=${STREAM_ENDED.slice(0, 12)}`));
  await expect(page.locator('agent-log .lg-msg').first()).toContainText('Ended stream preserved line 1', { timeout: 8000 });

  // Accessibility check on the active live workspace
  await settled(page);
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});

test('pause mid-stream, resume cutoff rejection, gap display, empty response guard, scroll preservation, and offline reconnect', async ({ page, context }) => {
  const now = new Date().toISOString();
  const cutoff = new Date(Date.now() + 60_000).toISOString();
  const preCutoff = new Date(Date.parse(cutoff) - 5000).toISOString();
  const postCutoff = new Date(Date.parse(cutoff) + 5000).toISOString();

  let stage: 'initial' | 'gap' | 'empty' | 'paused' | 'resumed' = 'initial';

  await page.route('**/live/state.json', async (route) => {
    const lastSeq = stage === 'initial' ? 25 : stage === 'gap' ? 28 : stage === 'empty' ? 30 : stage === 'paused' ? 30 : 32;
    const doc = baseLiveState({
      liveSeq: lastSeq,
      logsPaused: stage === 'paused',
      resumeCutoff: stage === 'resumed' ? cutoff : null,
      now: { label: 'DOMAIN · RUN-1', run: 'run-1', step: 'domain', agents: 1, idle: false },
      sessions: { [STREAM_A]: lastSeq },
      streams: {
        [STREAM_A]: {
          streamId: STREAM_A,
          session: 'sess-1',
          entry: 'run-1',
          phase: 'domain',
          running: true,
          headless: false,
          client: 'claude',
          model: 'claude-sonnet-4-6',
          effort: 'high',
          since: now,
          firstSeq: 1,
          lastSeq,
          lastAt: now,
          endedAt: null,
          dropped: 4,
        },
      },
    });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(doc) });
  });

  await page.route(`**/live/log/${STREAM_A}/*`, async (route) => {
    const url = route.request().url();
    const m = url.match(/\/(\d+)-(\d+)$/);
    const from = m ? Number(m[1]) : 1;

    if (stage === 'paused') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'x-loop-log-paused': '1', 'x-loop-log-first': '0', 'x-loop-log-last': '0', 'x-loop-log-dropped': '4', 'x-loop-resume-cutoff': '' },
        body: '',
      });
      return;
    }

    if (stage === 'initial' && from <= 25) {
      const rows = Array.from({ length: 25 }, (_, i) => ({
        seq: i + 1,
        at: now,
        text: `Initial log line ${i + 1} with enough content to create vertical scrollback inside the log pane`,
      }));
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'x-loop-log-paused': '0', 'x-loop-log-first': '1', 'x-loop-log-last': '25', 'x-loop-log-dropped': '4', 'x-loop-resume-cutoff': '' },
        body: makeRowsHtml(rows),
      });
      return;
    }

    if (stage === 'gap' && from === 26) {
      // Omit seq 26 to test cross-range gap detection (returns 27 & 28)
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'x-loop-log-paused': '0', 'x-loop-log-first': '1', 'x-loop-log-last': '28', 'x-loop-log-dropped': '4', 'x-loop-resume-cutoff': '' },
        body: makeRowsHtml([
          { seq: 27, at: now, text: 'After gap line 27' },
          { seq: 28, at: now, text: 'After gap line 28' },
        ]),
      });
      return;
    }

    if (stage === 'empty' && from === 29) {
      // Empty response must NEVER advance `last` beyond 28!
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'x-loop-log-paused': '0', 'x-loop-log-first': '1', 'x-loop-log-last': '28', 'x-loop-log-dropped': '4', 'x-loop-resume-cutoff': '' },
        body: '',
      });
      return;
    }

    if (stage === 'resumed') {
      // Return one delayed pre-cutoff row (must be rejected!) and one valid post-cutoff row!
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'x-loop-log-paused': '0', 'x-loop-log-first': '31', 'x-loop-log-last': '32', 'x-loop-log-dropped': '4', 'x-loop-resume-cutoff': cutoff },
        body: makeRowsHtml([
          { seq: 31, at: preCutoff, text: 'DELAYED PRE-CUTOFF SECRET' },
          { seq: 32, at: postCutoff, text: 'Fresh post-cutoff reply' },
        ]),
      });
      return;
    }

    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' }, body: '' });
  });

  await page.goto('/live');
  await expect(page.locator('agent-log .lg-msg')).toHaveCount(25, { timeout: 10_000 });
  // Dropped activity banner visible
  await expect(page.locator('[data-gap-banner]')).toContainText('4 activity events dropped');

  // Scroll up to turn Follow off and verify scrollTop is preserved when new rows arrive!
  const scroller = page.locator('agent-log .log-scroll');
  await scroller.evaluate((el) => {
    el.scrollTop = 20;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(page.locator('agent-log [data-follow]')).toHaveAttribute('aria-pressed', 'false');

  // Trigger gap stage (27..28, missing 26)
  stage = 'gap';
  await expect(page.locator('agent-log .lg-rows .lg-gap')).toContainText('1 event unavailable', { timeout: 10_000 });
  const scrollAfterAppend = await scroller.evaluate((el) => el.scrollTop);
  expect(scrollAfterAppend).toBeLessThan(80);
  await expect(page.locator('agent-log')).toHaveAttribute('last', '28');

  // Trigger empty stage: `last` must remain 28 (never advance past empty response!)
  stage = 'empty';
  await page.waitForTimeout(3600);
  await expect(page.locator('agent-log')).toHaveAttribute('last', '28');

  // Trigger pause mid-stream: visible rows cleared immediately, status stays live!
  stage = 'paused';
  await expect(page.locator('agent-log [data-log-note]')).toContainText('Publishing of agent logs is paused', { timeout: 10_000 });
  await expect(page.locator('agent-log .lg-msg')).toHaveCount(0);
  await expect(page.locator('.chip-live [data-ago]')).toContainText(/Live/i);

  // Resume with cutoff: delayed pre-cutoff row MUST be rejected; post-cutoff row renders!
  stage = 'resumed';
  await expect(page.locator('agent-log .lg-msg')).toContainText('Fresh post-cutoff reply', { timeout: 10_000 });
  await expect(page.locator('agent-log')).not.toContainText('DELAYED PRE-CUTOFF SECRET');

  // Offline / reconnect distinction
  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await expect(page.locator('.chip-live [data-ago]')).toContainText(/Offline/i, { timeout: 5000 });
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.chip-live [data-ago]')).toContainText(/Live/i, { timeout: 10_000 });
});

test('open-tab atomic snapshot refresh updates dashboards in place and defers proof replacement mid-scroll', async ({ page, request }) => {
  await page.goto('/');
  // Mark window so we prove zero full-page reloads occurred!
  await page.evaluate(() => {
    (window as unknown as { __stayAlive?: boolean }).__stayAlive = true;
  });

  // Wait for SPA viewer warmup (viewer:ready)
  await page.waitForFunction(() => performance.getEntriesByName('viewer:ready').length > 0, { timeout: 10_000 });

  const origViewerUrl = await page.evaluate(() => document.documentElement.dataset.viewerUrl || '');
  expect(origViewerUrl).toMatch(/^\/viewer\/v1\/[0-9a-f]{64}\.json$/);
  const origDoc = await (await request.get(origViewerUrl)).json();
  const origTotal =
    (origDoc.proofs.all.outcomes.established ?? 0) +
    (origDoc.proofs.all.outcomes.observed ?? 0) +
    (origDoc.proofs.all.outcomes.refuted ?? 0) +
    (origDoc.proofs.all.outcomes.open ?? 0);

  // Build v2 ViewerDocV1 (+10 established claims, new SHA & timestamp)
  const v2Hash = '2'.repeat(64);
  const v2Sha = 'abcdef1234567890abcdef1234567890abcdef12';
  const v2Doc = JSON.parse(JSON.stringify(origDoc));
  v2Doc.proofs.all.outcomes.established = (v2Doc.proofs.all.outcomes.established ?? 0) + 10;
  v2Doc.meta.asOf = '2026-12-14T12:34:00.000Z';
  v2Doc.meta.source.sha = v2Sha;

  // Build v3 ViewerDocV1 modifying the first change's first claim statement
  const v3Hash = '3'.repeat(64);
  const v3Doc = JSON.parse(JSON.stringify(v2Doc));
  const targetChange = v3Doc.changes.find((c: { claims: unknown[] }) => c.claims.length > 0)!;
  targetChange.claims[0].statement = 'UPDATED ASSESSMENT CLAIM STATEMENT FOR PROOF PAGE';
  v3Doc.meta.asOf = '2026-12-14T13:45:00.000Z';

  let currentSnap: 'v1' | 'v2' | 'v3' = 'v2';

  await page.route(`**/viewer/v1/${v2Hash}.json`, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(v2Doc) });
  });
  await page.route(`**/viewer/v1/${v3Hash}.json`, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(v3Doc) });
  });
  await page.route('**/live/state.json', async (route) => {
    const doc =
      currentSnap === 'v2'
        ? baseLiveState({
            generation: 2,
            snapshot: 's1-updatedsnapshot02',
            snapshotAt: v2Doc.meta.asOf,
            viewerHash: v2Hash,
          })
        : baseLiveState({
            generation: 3,
            snapshot: 's1-updatedsnapshot03',
            snapshotAt: v3Doc.meta.asOf,
            viewerHash: v3Hash,
          });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(doc) });
  });

  // Trigger an immediate poll by toggling visibilitychange (so we don't wait 30s on Home)
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });

  // Verify atomic swap on Home WITHOUT full reload!
  await expect(page.locator('html')).toHaveAttribute('data-snapshot', 's1-updatedsnapshot02', { timeout: 10_000 });
  await expect(page.locator('html')).toHaveAttribute('data-generation', '2');
  const expectedTotalStr = (origTotal + 10).toLocaleString('en-US');
  await expect(page.locator('.plot-num')).toHaveText(expectedTotalStr);
  await expect(page.locator('[data-snap-provenance] code')).toHaveText('abcdef1');
  expect(await page.evaluate(() => (window as unknown as { __stayAlive?: boolean }).__stayAlive)).toBe(true);

  // Navigate to the proof story page and scroll mid-page, then publish v3!
  await page.evaluate((key) => {
    const nav = (window as unknown as { navigation?: { navigate: (url: string) => void } }).navigation;
    nav?.navigate(`/proofs/changes/${key}`);
  }, targetChange.key);
  await expect(page).toHaveURL(new RegExp(`/proofs/changes/${targetChange.key}$`), { timeout: 10_000 });
  await page.evaluate(() => window.scrollTo(0, 260));

  currentSnap = 'v3';
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

  // Must NOT replace proof mid-scroll: offer accessible update banner instead!
  const applyBtn = page.locator('.snap-refresh [data-apply-snapshot]');
  await expect(applyBtn).toBeVisible({ timeout: 10_000 });
  const btnHeight = await applyBtn.evaluate((el) => el.getBoundingClientRect().height);
  expect(btnHeight).toBeGreaterThanOrEqual(43.5);
  await expect(page.locator('html')).toHaveAttribute('data-snapshot', 's1-updatedsnapshot02');
  await expect(page.locator('#main')).not.toContainText('UPDATED ASSESSMENT CLAIM STATEMENT FOR PROOF PAGE');

  // Click Apply update -> adopts v3 in place without reload!
  await applyBtn.click();
  await expect(page.locator('html')).toHaveAttribute('data-snapshot', 's1-updatedsnapshot03');
  await expect(page.locator('#main')).toContainText('UPDATED ASSESSMENT CLAIM STATEMENT FOR PROOF PAGE');
  expect(await page.evaluate(() => (window as unknown as { __stayAlive?: boolean }).__stayAlive)).toBe(true);
});

test('reconnect jumps over a lost response window and a later retention boundary', async ({ page, context }) => {
  const at = new Date().toISOString();
  let firstSeq = 1;
  let lastSeq = 1;
  const ranges: string[] = [];
  await page.route('**/live/state.json', route => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(baseLiveState({
      liveSeq: lastSeq, now: { label: 'Active', run: 'r', step: 'domain', agents: 1, idle: false },
      streams: { [STREAM_A]: {
        streamId: STREAM_A, session: 'shared', entry: 'r', phase: 'domain', running: true,
        headless: false, model: null, client: null, effort: null, firstSeq, lastSeq, lastAt: at,
        since: at, endedAt: null, dropped: 0,
      } },
    })),
  }));
  await page.route('**/live/log/' + STREAM_A + '/*', async route => {
    const range = new URL(route.request().url()).pathname.split('/').at(-1)!;
    ranges.push(range);
    const [from, to] = range.split('-').map(Number);
    const rows = [1, 507, 999].filter(n => n >= firstSeq && n <= lastSeq && n >= from! && n <= to!);
    await route.fulfill({
      status: 200, contentType: 'text/html',
      headers: {
        'x-loop-log-first': String(firstSeq), 'x-loop-log-last': String(lastSeq),
        'x-loop-log-next': range === '2-251' ? '507' : '0', 'cache-control': 'no-store',
      },
      body: makeRowsHtml(rows.map(seq => ({ seq, at, text: 'Row ' + seq }))),
    });
  });
  await page.goto('/live');
  const log = page.locator('agent-log');
  await expect(log).toHaveAttribute('last', '1', { timeout: 10000 });
  await context.setOffline(true);
  lastSeq = 507;
  await context.setOffline(false);
  await expect(log).toHaveAttribute('last', '507', { timeout: 10000 });
  await expect(log.locator('[data-gap-from="2"]')).toContainText('505 events unavailable');
  firstSeq = lastSeq = 999;
  await expect(log).toHaveAttribute('last', '999', { timeout: 10000 });
  await expect(log.locator('[data-gap-banner]')).toContainText('491 activity events dropped');
  expect(ranges.filter(r => r === '2-251')).toHaveLength(1);
  expect(ranges).toContain('507-507');
  expect(ranges).toContain('999-999');
  await expect(log.locator('[data-seq="999"]')).toHaveCount(1);
});
