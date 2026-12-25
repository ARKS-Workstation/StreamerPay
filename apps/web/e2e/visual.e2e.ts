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

/**
 * The images that differ from the committed ones, and by how much. A failure ends this series, so a
 * difference is only noted, and the others are compared all the same; they fail the run at its end.
 */
const differ: string[] = [];
const note = (file: string, error: unknown) => {
  // eslint-disable-next-line no-control-regex
  const said = String(error).replace(/\u001b\[[0-9;]*m/g, '');
  differ.push(`${file}: ${/^.*(?:pixels|image).*$/m.exec(said)?.[0].trim() ?? said}`);
};
test.afterAll(() => {
  expect(differ, 'images that differ from the committed ones').toEqual([]);
});

/**
 * Each checkout serves the site on a port of its own (`E2E_PORT`); the images all show CI's.
 * React puts text back that it finds changed while it takes over the server's page, so this
 * waits for its mark on every element that shows the port.
 */
const showOnePort = (page: Page) =>
  page.waitForFunction((ours) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const shown: { text: Node; element: Element }[] = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const element = text.parentElement;
      if (element && element.tagName !== 'SCRIPT' && text.nodeValue?.includes(ours))
        shown.push({ text, element });
    }
    const taken = (element: Element) =>
      Object.keys(element).some((key) => key.startsWith('__reactFiber$'));
    if (!shown.every(({ element }) => taken(element))) return false;
    for (const { text } of shown)
      text.nodeValue = (text.nodeValue ?? '').replaceAll(ours, 'localhost:3100');
    return true;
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
        try {
          if (state.only) await expect(page.locator(state.only)).toHaveScreenshot(file, compared);
          else
            await expect(page).toHaveScreenshot(file, {
              ...compared,
              fullPage: !state.firstScreen,
            });
        } catch (error) {
          note(file, error);
        }
        if (state.queue) await emptyQueue();
        await page.context().close();
      });
    }
  }
}
