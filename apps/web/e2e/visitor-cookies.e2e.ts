import { randomInt } from 'node:crypto';

import { devices, expect, test, type Page } from '@playwright/test';
import { seedOrder } from '@sp/db/fixtures';
import { CODE_COOKIE_NAME, DEVICE_COOKIE_NAME, SESSION_COOKIE_NAME } from '@sp/domain';
import { TIME_ZONE_COOKIE } from '@sp/ui/format';

import { dashboardOf, newInviter } from './support/creator';
import { asFounder, signedIn, withAdmin } from './support/db';
import { firstSales } from './support/money';

/**
 * What our pages keep in somebody's browser (Cookie and Device Notice 3.1 and 4.1, R11 of
 * docs/legal/cookie-and-device-id-decision.md): of a visitor the code of the streamer whose link
 * they came by, and of whoever is signed in what the notice lists for them. `apps/web/legal.test.ts`
 * compares its table with the code.
 */

/** Everything a page can leave behind, by name. */
const kept = async (page: Page) => ({
  cookies: (await page.context().cookies()).map(({ name }) => name).sort(),
  stored: await page.evaluate(async () => [
    ...Object.keys(localStorage),
    ...Object.keys(sessionStorage),
    ...(await indexedDB.databases()).map(({ name }) => name),
    ...(await caches.keys()),
  ]),
});

/** Pages of the dashboard, with all that remembers something: what they saw, closed or chose. */
const DASHBOARD = [
  ...['/dashboard', '/dashboard/money', '/dashboard/content', '/dashboard/tools'],
  ...['/dashboard/invite', '/dashboard/notices', '/dashboard/settings'],
];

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

test('a creator’s browser keeps their sign-in, the device ID and the time zone, and nothing else', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const creator = await newInviter();
  await withAdmin((sql) => firstSales(sql, creator));
  const page = await dashboardOf(browser, creator, {
    userAgent: devices['Desktop Chrome'].userAgent,
  });
  for (const path of [...DASHBOARD, '/dashboard', '/dashboard/money']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await kept(page), path).toEqual({
      cookies: [DEVICE_COOKIE_NAME, SESSION_COOKIE_NAME, TIME_ZONE_COOKIE].sort(),
      stored: [],
    });
  }
  await page.context().close();
});

test('a buyer’s browser keeps their sign-in and the time zone, and nothing else', async ({
  browser,
}) => {
  const email = `cookies.${randomInt(1e9)}@example.com`;
  const { buyerUserId } = await withAdmin((sql) => seedOrder(sql, { buyer: { email } }));
  const context = await signedIn(browser, buyerUserId, 'email_code');
  const page = await context.newPage();
  for (const path of ['/library', '/library/devices', '/account', '/help/contact', '/']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await kept(page), path).toEqual({
      cookies: [SESSION_COOKIE_NAME, TIME_ZONE_COOKIE].sort(),
      stored: [],
    });
  }
  await context.close();
});

test('a founder’s browser keeps their sign-in and the time zone, and nothing else', async ({
  browser,
}) => {
  const context = await asFounder(browser);
  const page = await context.newPage();
  for (const path of ['/console/queue', '/console/messages', '/console/metrics']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await kept(page), path).toEqual({
      cookies: [SESSION_COOKIE_NAME, TIME_ZONE_COOKIE].sort(),
      stored: [],
    });
  }
  await context.close();
});
