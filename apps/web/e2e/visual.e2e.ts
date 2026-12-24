import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { E2E_PORT } from './support/db';
import { emptyQueue, openPage, PAGES, preparePages } from './support/pages';

/**
 * Screenshot baselines (UI check 2, docs/PROGRESS.md): every page built so far, at 375px and
 * 1440px wide, in the dark and the light theme, compared with the committed images in
 * `visual.e2e.ts-snapshots/`. The Next.js development overlay is hidden (`support/screenshot.css`).
 * After an intended change, refresh the baselines with
 * `pnpm --filter @sp/web test:ui --project=visual --update-snapshots` and review the images.
 */

// In this order, in one worker, after one invite made up front: the console's owners list (and
// so the account page) is the same on every run.
test.describe.configure({ mode: 'serial' });
test.beforeAll(preparePages);

/** Each checkout serves the site on a port of its own (`E2E_PORT`); the images all show CI's. */
const showOnePort = (page: Page) =>
  page.evaluate((ours) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? '';
      if (text.includes(ours)) node.nodeValue = text.replaceAll(ours, 'localhost:3100');
    }
  }, `localhost:${E2E_PORT}`);

for (const theme of ['dark', 'light'] as const) {
  for (const width of [375, 1440] as const) {
    for (const state of PAGES) {
      test(`${state.name} at ${width}px, ${theme}`, async ({ browser }) => {
        const page = await openPage(browser, state, { width, theme });
        await showOnePort(page);
        const file = `${state.name}-${width}-${theme}.png`;
        const compared = {
          animations: 'disabled',
          caret: 'hide',
          stylePath: join(import.meta.dirname, 'support', 'screenshot.css'),
          ...(state.mask ? { mask: [page.locator(state.mask)] } : {}),
          maxDiffPixelRatio: 0.002,
        } as const;
        if (state.only) await expect(page.locator(state.only)).toHaveScreenshot(file, compared);
        else
          await expect(page).toHaveScreenshot(file, { ...compared, fullPage: !state.firstScreen });
        if (state.queue) await emptyQueue();
        await page.context().close();
      });
    }
  }
}
