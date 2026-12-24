import { devices, expect, test, type Page } from '@playwright/test';
import { CODE_COOKIE_NAME } from '@sp/domain';

/**
 * What our pages keep in a visitor's browser (Cookie and Device Notice, R11 of
 * docs/legal/cookie-and-device-id-decision.md): the code of the streamer whose link they came by,
 * and nothing else.
 */

/** Everything a page can leave behind, by name. */
const kept = async (page: Page) => ({
  cookies: (await page.context().cookies()).map(({ name }) => name),
  stored: await page.evaluate(async () => [
    ...Object.keys(localStorage),
    ...Object.keys(sessionStorage),
    ...(await indexedDB.databases()).map(({ name }) => name),
    ...(await caches.keys()),
  ]),
});

/** Reads the page as a person would, down to its end. */
async function read(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.getByRole('contentinfo').scrollIntoViewIfNeeded();
  await page.waitForLoadState('networkidle');
}

test('a visitor’s browser keeps the streamer’s code, and nothing else', async ({ browser }) => {
  const context = await browser.newContext({ userAgent: devices['Desktop Chrome'].userAgent });
  const page = await context.newPage();
  for (const path of ['/', '/games/horror', '/games/cozy', '/games/szr', '/join', '/cookies']) {
    await read(page, path);
    expect(await kept(page), path).toEqual({ cookies: [], stored: [] });
  }
  for (const path of ['/c/maya', '/games/horror', '/']) {
    await read(page, path);
    expect(await kept(page), `${path} after a streamer’s link`).toEqual({
      cookies: [CODE_COOKIE_NAME],
      stored: [],
    });
  }
  // It goes when they close the browser.
  const [code] = await context.cookies();
  expect(code?.expires).toBe(-1);
  await context.close();
});
