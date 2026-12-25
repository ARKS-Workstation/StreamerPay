import { devices, expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { addStream, addVideo } from './support/content';
import { dashboardOf, newCreator } from './support/creator';
import { E2E_PORT, withAdmin } from './support/db';
import { sideways } from './support/sideways';
import { E2E_IP_HEADER } from './support/state';

/** The cards for missing links on Home (plan 10.4, design 7.2). */

const DESKTOP = { width: 1440, height: 1000 };
const ORIGIN = `http://localhost:${E2E_PORT}`;
/** No visit is counted for a browser that says it is headless. */
const { userAgent } = devices['Desktop Chrome'];

const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/**
 * An open page asks for itself again every minute, on the page's own clock. One at a time, and the
 * check after it waits for the answer: a card that is fixed stays for three seconds, so a second
 * minute would hide it.
 */
const aMinute = (page: Page) => page.clock.runFor(61_000);

test('a video without its link has the text to paste at the top of Home, until it is fixed', async ({
  browser,
}) => {
  const creator = await newCreator();
  const { creatorId, code } = creator;
  const [video, other] = [code.slice(-10).padStart(11, 'v'), code.slice(-10).padStart(11, 'w')];
  await withAdmin(async (sql) => {
    await addVideo(sql, { creatorId, id: video, title: 'Night one', link: 'missing' });
    await addVideo(sql, { creatorId, id: other, title: 'Night two', link: 'missing', hoursAgo: 2 });
  });
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.clock.install();
  await page.goto('/dashboard');
  // The newest first, and both of them before everything else on the page.
  const headings = page.getByRole('main').getByRole('heading');
  await expect(headings.nth(0)).toHaveText('Home');
  await expect(headings.nth(1)).toHaveText('Your link is missing on “Night two”');
  await expect(headings.nth(2)).toHaveText('Your link is missing on “Night one”');
  await expect(headings.nth(3)).toHaveText('Your code');

  const card = page.locator(`[data-fix-link="${video}"]`);
  await expect(card).toHaveAttribute('data-state', 'open');
  await expect(card).toContainText('Paste this at the top of its description:');
  await expect(card).toContainText('We’ll re-check automatically.');
  await card.getByRole('button', { name: 'Copy Text for “Night one”' }).click();
  expect(await copied(page)).toBe(
    `Get an email when Horror game is out, and use code ${code}. I earn a commission when you buy with my code.\n` +
      `${ORIGIN}/games/horror?code=${code}&s=${video}`,
  );
  await expectNoAxeViolations(page);

  // They edit the description, and YouTube tells us.
  await withAdmin(
    (sql) => sql`UPDATE videos SET links_due_at = now() WHERE platform_video_id = ${video}`,
  );
  await aMinute(page);
  await expect(card).toHaveAttribute('data-state', 'checking');
  await expect(card).toContainText('Checking your description…');
  await expectNoAxeViolations(page);

  // The link is there. The card says so in its place, and goes.
  await withAdmin(
    (sql) => sql`
      UPDATE videos SET link_status = 'fixed', link_status_at = now(),
                        links_due_at = now() + interval '28 days'
      WHERE platform_video_id = ${video}
    `,
  );
  await aMinute(page);
  await expect(card).toHaveAttribute('data-state', 'fixed');
  await expect(card).toHaveText('Fixed. You’re getting credit for this one. “Night one”');
  await expect(page.locator('[data-fix-link]')).toHaveCount(2);
  await page.clock.runFor(3_100);
  await expect(card).toHaveCount(0);
  const left = page.locator('[data-fix-link]');
  await expect(left).toHaveAttribute('data-fix-link', other);

  // Nothing of it is left for the next time they open the page.
  await page.reload();
  await expect(left).toHaveAttribute('data-fix-link', other);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 812 });
    expect(await sideways(page), `at ${width}px`).toEqual([]);
  }
  await page.context().close();
});

test('a stream nobody came from has one, until a viewer opens the link', async ({ browser }) => {
  const creator = await newCreator();
  const { creatorId, code } = creator;
  const stream = code.replace(/\D/g, '').padStart(12, '9');
  const video = code.slice(-10).padStart(11, 'x');
  await withAdmin((sql) =>
    addStream(sql, { creatorId, id: stream, title: 'Lights off', link: 'missing' }),
  );
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP, userAgent });
  await page.clock.install();
  await page.goto('/dashboard');
  const card = page.locator(`[data-fix-link="${stream}"]`);
  await expect(card.getByRole('heading')).toHaveText('Your link is missing on “Lights off”');
  await expect(card).toContainText('Nobody has come through your link since that stream started.');
  await card.getByRole('button', { name: 'Copy Text for “Lights off”' }).click();
  const link = (await copied(page)).split('\n').at(-1) ?? '';
  expect(link).toBe(`${ORIGIN}/games/horror?code=${code}&s=${stream}`);
  await expectNoAxeViolations(page);

  /** The visits that are on record for the stream's link. */
  const visits = () =>
    withAdmin(
      (sql) => sql<{ viewer: boolean }[]>`
        SELECT from_viewer AS viewer FROM visits WHERE tracking_tag = ${stream}
      `,
    ).then((rows) => rows.map(({ viewer }) => viewer));
  // They try it themselves, which shows nothing: the page has been asked for since, for it has the
  // card of a video that came in after that.
  const own = await page.context().newPage();
  await own.goto(link);
  await expect.poll(visits).toEqual([false]);
  await own.close();
  await withAdmin((sql) =>
    addVideo(sql, { creatorId, id: video, title: 'Night one', link: 'missing' }),
  );
  await aMinute(page);
  await expect(page.locator(`[data-fix-link="${video}"]`)).toBeVisible();
  await expect(card).toHaveAttribute('data-state', 'open');

  const viewer = await browser.newContext({
    userAgent,
    extraHTTPHeaders: { [E2E_IP_HEADER]: '203.0.113.33' },
  });
  await (await viewer.newPage()).goto(link);
  await expect.poll(visits).toEqual([false, true]);
  await aMinute(page);
  await expect(card).toHaveAttribute('data-state', 'fixed');
  await page.clock.runFor(3_100);
  await expect(card).toHaveCount(0);
  await viewer.close();
  await page.context().close();
});
