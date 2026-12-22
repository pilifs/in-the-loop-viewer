import type { Page } from '@playwright/test';

/** Wait for movement to finish, so a check sees the page a reader ends up with. Looping animations don't count. */
export async function settled(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity),
  );
}
