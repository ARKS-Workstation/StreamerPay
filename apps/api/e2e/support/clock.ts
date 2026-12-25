import { expect, type Page } from '@playwright/test';

/**
 * Has a test move the page's time, so that nobody waits for it, while the api and the database are
 * the real ones and answer in their own time. The page's requests are counted, so that a step can end
 * when they are answered and what came is on the screen.
 */
export async function takeClock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    let open = 0;
    const counted = <T>(answer: Promise<T>): Promise<T> => {
      open += 1;
      return answer.finally(() => {
        open -= 1;
      });
    };
    const [ask, json] = [window.fetch.bind(window), Response.prototype.json];
    window.fetch = (...request) => counted(ask(...request));
    Response.prototype.json = function read() {
      return counted(json.call(this));
    };
    Object.defineProperty(window, 'openRequests', { get: () => open });
  });
  await page.clock.install();
}

/** Stops the page's time a second from now. From then on it passes only in `pass`. */
export async function stopClock(page: Page): Promise<void> {
  await page.clock.pauseAt(Date.now() + 1000);
  await settled(page);
}

async function settled(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { openRequests: number }).openRequests), {
      intervals: [2, 5, 10, 25, 50],
    })
    .toBe(0);
}

/** Lets time pass on the page, a second at a time, with everything answered in between. */
export async function pass(page: Page, seconds: number): Promise<void> {
  for (let i = 0; i < seconds; i += 1) {
    await page.clock.runFor(1000);
    await settled(page);
  }
}

/** Lets time pass until something is so, a tenth of a second at a time. Returns the seconds it took. */
export async function passUntil(
  page: Page,
  isSo: () => Promise<boolean>,
  most: number,
): Promise<number> {
  for (let tenths = 0; tenths <= most * 10; tenths += 1) {
    if (await isSo()) return tenths / 10;
    await page.clock.runFor(100);
    await settled(page);
  }
  throw new Error(`it was not so within ${most} seconds`);
}
