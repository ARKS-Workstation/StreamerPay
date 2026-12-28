import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import type { EventsAnswer, Layout, TicketAnswer } from '@sp/overlay';

import { expect, test } from './support/live-api';

/**
 * How the overlay looks on a stream (design 8.3): over a bright and a dark game, on a 1080p and a 720p
 * source, with what is usual and with the longest there can be. The game is painted behind the page
 * here. In OBS the page is transparent, and the game is another source under it.
 */
const GAMES = {
  bright: [
    'repeating-linear-gradient(100deg, rgb(255 255 255 / 0.5) 0 40px, transparent 40px 130px)',
    'linear-gradient(180deg, #bfe6ff 0%, #fff7d6 45%, #ffd23f 60%, #7ed957 61%, #e8ffd8 100%)',
  ].join(','),
  dark: [
    'radial-gradient(circle at 70% 30%, #5a1f1f 0%, transparent 30%)',
    'repeating-linear-gradient(85deg, rgb(0 0 0 / 0.5) 0 25px, transparent 25px 90px)',
    'linear-gradient(180deg, #0b1020 0%, #1c2b2a 50%, #050505 100%)',
  ].join(','),
} as const;
const SIZES = { '1080p': [1920, 1080], '720p': [1280, 720] } as const;

interface State {
  layout: Layout;
  news: EventsAnswer;
}

const STATES: Record<string, State> = {
  sale: {
    layout: { alert: 'top_center', counter: 'top_right', calm: false, version: 1 },
    news: {
      ...{ cursor: 'c12', code: 'MAYA', layout: 1 },
      alerts: [{ kind: 'sale', game: 'Horror game', count: 1, test: false }],
      counter: { kind: 'stream', value: 12 },
    },
  },
  // 30 letters in the game's name, 20 in the code, and more sales than anybody will have.
  longest: {
    layout: { alert: 'bottom_left', counter: 'bottom_right', calm: false, version: 1 },
    news: {
      ...{ cursor: 'c12', code: 'THE_LONGEST_CODE_027', layout: 1 },
      alerts: [{ kind: 'sale', game: 'The Cozy Mountain Winter Tales', count: 1204, test: true }],
      counter: { kind: 'all_time', value: 1_234_567 },
    },
  },
  launch: {
    layout: { alert: 'top_left', counter: 'top_center', calm: true, version: 1 },
    news: {
      ...{ cursor: 'c12', code: 'MAYA', layout: 1 },
      alerts: [{ kind: 'signup', game: 'Horror game', count: 1, test: false }],
      counter: { kind: 'signups', value: 128 },
    },
  },
};

/** Opens the page with answers that never change, and stops its clock once they are on the screen. */
async function stand(page: Page, url: string, { layout, news }: State): Promise<void> {
  const ticket: TicketAnswer = { ticket: 'spot_1.look', renew_after: 900, layout };
  await page.route('**/o/ticket', (route) => route.fulfill({ json: ticket }));
  await page.route('**/o/events*', (route) => route.fulfill({ json: news }));
  await page.clock.install();
  await page.goto(url);
  await expect(page.locator('.alert')).toBeVisible();
  await page.clock.pauseAt(Date.now() + 2000);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().map(({ finished }) => finished));
  });
}

for (const [name, state] of Object.entries(STATES)) {
  test(name, async ({ api, page }) => {
    await stand(page, `${api.origin}/o#spo_look`, state);
    for (const [size, [width, height]] of Object.entries(SIZES)) {
      await page.setViewportSize({ width, height });
      const scale = height / 1080;

      // Where design 8.3 allows it: 48px from the edges, and nothing over the middle of the game.
      for (const [part, [wide, high]] of Object.entries({
        '.alert': [600, 140],
        '.counter': [280, 112],
      } as const)) {
        const box = await page.locator(part).boundingBox();
        if (!box) throw new Error(`${part} is not there`);
        const [left, top] = [box.x / scale, box.y / scale];
        const [right, bottom] = [1920 - left - box.width / scale, 1080 - top - box.height / scale];
        expect(box.width / scale, `${part} ${size}`).toBeLessThanOrEqual(wide + 1);
        expect(box.height / scale, `${part} ${size}`).toBeLessThanOrEqual(high + 1);
        expect(Math.min(top, bottom)).toBeCloseTo(48, 0);
        const at = state.layout[part === '.alert' ? 'alert' : 'counter'];
        if (at.endsWith('center')) expect(left).toBeCloseTo(right, 0);
        else expect(at.endsWith('left') ? left : right).toBeCloseTo(48, 0);
        // The middle 60% runs from 216 to 864 down the picture.
        expect(top + box.height / scale <= 216 || top >= 864, `${part} ${size}`).toBe(true);
      }
      // Every word is there, and nothing is cut off at the side.
      const cut = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('.line, .with, .label, .value')]
          .filter(
            (el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 2,
          )
          .map((el) => `${el.className}: ${el.textContent}`),
      );
      expect(cut).toEqual([]);

      for (const [game, painted] of Object.entries(GAMES)) {
        await page.evaluate((picture) => {
          document.body.style.background = picture;
          document.body.style.height = '100vh';
        }, painted);
        await expect(page).toHaveScreenshot(`${name}-${size}-${game}.png`);
      }
    }
    // Axe waits by the page's own clock, which goes on a little for it. That is the clock of every
    // page in the browser context, and a step of it fails when one of them is being closed. So axe
    // stays in this page: it opens another one only to put frames together, and here are none.
    let analysed = false;
    const analysing = new AxeBuilder({ page })
      .setLegacyMode()
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
      .finally(() => (analysed = true));
    while (!analysed) await page.clock.runFor(5);
    const { violations } = await analysing;
    expect(violations.map(({ id }) => id)).toEqual([]);
    // The alert was there all the while: it leaves by the same clock.
    await expect(page.locator('.alert')).toBeVisible();
  });
}

test('is transparent wherever it has nothing to say', async ({ api, page }) => {
  await page.goto(`${api.origin}/o#spo_look`);
  const picture = await page.screenshot({ omitBackground: true });
  // A PNG of one transparent colour is a few kilobytes at most.
  expect(picture.byteLength).toBeLessThan(20_000);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});
