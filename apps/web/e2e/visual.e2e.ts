import { join } from 'node:path';

import { expect, test } from '@playwright/test';

/**
 * Screenshot baselines (UI check 2, docs/PROGRESS.md): every page built so far, at 375px and
 * 1440px wide, in the dark and the light theme, compared with the committed images in
 * `visual.e2e.ts-snapshots/`. The component gallery covers every component in every state.
 * Motion is reduced and the clock's zone fixed, so nothing moves between runs; the Next.js
 * development overlay is hidden (`support/screenshot.css`). After an intended change, refresh the baselines with
 * `pnpm --filter @sp/web test:ui --project=visual --update-snapshots` and review the images.
 */

const PAGES = [
  { name: 'design', path: '/dev/design' },
  { name: 'public', path: '/dev/public' },
  { name: 'dashboard', path: '/dashboard/dev' },
  { name: 'console', path: '/console/dev' },
  { name: '404', path: '/no-such-page' },
] as const;

for (const theme of ['dark', 'light'] as const) {
  for (const width of [375, 1440] as const) {
    for (const { name, path } of PAGES) {
      test(`${name} at ${width}px, ${theme}`, async ({ browser }) => {
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          reducedMotion: 'reduce',
          timezoneId: 'UTC',
          locale: 'en-US',
        });
        await context.addCookies([
          { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
          { name: 'tz', value: 'UTC', domain: 'localhost', path: '/' },
        ]);
        const page = await context.newPage();
        await page.goto(path);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await expect(page).toHaveScreenshot(`${name}-${width}-${theme}.png`, {
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
          stylePath: join(import.meta.dirname, 'support', 'screenshot.css'),
          maxDiffPixelRatio: 0.002,
        });
        await context.close();
      });
    }
  }
}
