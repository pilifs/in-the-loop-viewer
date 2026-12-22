import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end checks against a running site (local dev by default, or BASE_URL). The release gate runs
 * all three engines at 390 and 1280 px (STRATEGY.md §9.2).
 *
 * DEPRECATED for local use as of 22 December 2026, to be fixed later. The tests themselves are sound:
 * all 228 passed that day against a separate seeded copy. The setup around them is not:
 *  - It reuses whatever is running on port 4321, which can be another checkout.
 *  - It reads this checkout's local data, but the tests expect the sample data from `npm run seed`.
 *  - It needs the exact browser versions this Playwright asks for (`npx playwright install`).
 * To fix: its own port and data store, and always a fresh server. Until then, set BASE_URL to a seeded
 * copy of the code you mean to test. release.yml runs these tests too, so keep them.
 */
const baseURL = process.env.BASE_URL ?? 'http://localhost:4321';
const engines = (process.env.ENGINES ?? 'chromium,webkit,firefox').split(',');
const sizes = [
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  { name: 'desktop', viewport: { width: 1280, height: 900 } },
];
const base = { chromium: devices['Desktop Chrome'], webkit: devices['Desktop Safari'], firefox: devices['Desktop Firefox'] } as const;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL, trace: 'retain-on-failure' },
  // Without BASE_URL, test the local stack (seeded with `npm run seed`); reuse a dev server already up.
  webServer: process.env.BASE_URL ? undefined : { command: 'npm run dev', url: `${baseURL}/live/state.json`, reuseExistingServer: true, timeout: 120_000 },
  projects: engines.flatMap((e) =>
    sizes.map((s) => ({
      name: `${e}-${s.name}`,
      use: {
        ...base[e as keyof typeof base],
        viewport: s.viewport,
        ...(e !== 'firefox' && s.isMobile ? { isMobile: true, hasTouch: true } : {}),
        // Local runs can point at an already-installed Chromium instead of downloading Playwright's.
        ...(e === 'chromium' && process.env.CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.CHROMIUM_PATH } } : {}),
      },
    })),
  ),
});
