import { devices, expect, test, type Browser } from '@playwright/test';
import { DEVICE_COOKIE_NAME } from '@sp/domain';

import { withAdmin } from './support/db';
import { E2E_IP_HEADER } from './support/state';

/**
 * The visit log (plan 9.3, 10.6) from a browser on the real server and database: what a person's
 * browser really sends when it opens, reloads and fetches ahead. The checks' own browser says it is
 * headless, which no visit is counted for, so these say they are the Chrome people have.
 */

const { userAgent } = devices['Desktop Chrome'];

/** Somebody's browser, at an address of its own. */
const visitor = (browser: Browser, address: string) =>
  browser.newContext({ userAgent, extraHTTPHeaders: { [E2E_IP_HEADER]: address } });

const visits = (tag: string) =>
  withAdmin(
    (sql) => sql<{ code: string; game: string | null; family: string; device: string | null }[]>`
      SELECT c.code, g.slug AS game, v.browser_family AS family, v.device_hash AS device
      FROM visits v JOIN creator_codes c ON c.id = v.code_id LEFT JOIN games g ON g.id = v.game_id
      WHERE v.tracking_tag = ${tag} ORDER BY v.id
    `,
  );

/** A tag of this run alone: the database outlives it. */
const newTag = (name: string) => `${name}-${Date.now().toString(36)}`;

test('a link opened in a browser is one visit, however often its page is shown', async ({
  browser,
}) => {
  const context = await visitor(browser, '203.0.113.21');
  const page = await context.newPage();
  const tag = newTag('video');
  const link = `/games/horror?code=MAYA&s=${tag}`;
  await page.goto(link);
  await expect
    .poll(() => visits(tag))
    .toEqual([{ code: 'MAYA', game: 'horror', family: 'chrome', device: null }]);

  await page.reload();
  const second = await context.newPage();
  await second.goto(link);
  await second.goto('/');
  await second.goBack();
  // Fetched ahead, as a browser does for a page someone may open next.
  await page.evaluate(
    (href) =>
      new Promise((resolve) => {
        const ahead = Object.assign(document.createElement('link'), { rel: 'prefetch', href });
        ahead.onload = ahead.onerror = resolve;
        document.head.append(ahead);
      }),
    link.replace('horror', 'cozy'),
  );
  // The next visit is written after all of those would have been.
  const next = newTag('next');
  await page.goto(`/games/szr?code=MAYA&s=${next}`);
  await expect.poll(() => visits(next)).toHaveLength(1);
  expect(await visits(tag)).toHaveLength(1);
  await context.close();

  // Somebody else.
  const other = await visitor(browser, '203.0.113.22');
  await (await other.newPage()).goto(link);
  await expect.poll(() => visits(tag)).toHaveLength(2);
  await other.close();
});

test('a streamer’s page and the game opened from it are one visit, to the page', async ({
  browser,
}) => {
  const context = await visitor(browser, '203.0.113.24');
  const page = await context.newPage();
  const tag = newTag('profile');
  await page.goto(`/c/maya?s=${tag}`);
  await expect
    .poll(() => visits(tag))
    .toEqual([{ code: 'MAYA', game: null, family: 'chrome', device: null }]);
  await page.locator('main a[data-game="horror"]').click();
  await expect(page).toHaveURL(new RegExp(`/games/horror\\?code=MAYA&s=${tag}$`));
  // The next visit is written after that one would have been.
  const next = newTag('next');
  await page.goto(`/games/szr?code=MAYA&s=${next}`);
  await expect.poll(() => visits(next)).toHaveLength(1);
  expect(await visits(tag)).toHaveLength(1);
  await context.close();
});

test('a link leaves the code and no device ID (M1a.44)', async ({ browser }) => {
  const context = await visitor(browser, '203.0.113.23');
  const page = await context.newPage();
  for (const path of ['/', '/games/horror', '/games/horror?code=MAYA']) await page.goto(path);
  const names = (await context.cookies()).map(({ name }) => name);
  expect(names).toContain('__Host-sp_code');
  expect(names).not.toContain(DEVICE_COOKIE_NAME);
  await context.close();
});
