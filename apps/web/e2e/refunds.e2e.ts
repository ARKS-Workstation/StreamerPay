import { randomInt } from 'node:crypto';

import { expect, test, type Browser, type Page } from '@playwright/test';
import { seedOrder, type OrderToSeed } from '@sp/db/fixtures';

import { expectNoAxeViolations } from './support/axe';
import { signedIn, withAdmin } from './support/db';
import { press } from './support/press';
import { activated } from './support/refunds';

/**
 * Asking for a refund in the library (plan 6.6, design 7.2 Refund flow, Refund Policy 5 to 11), on
 * the real server and database. Stripe's stand-in knows none of these payments, so an approved refund
 * waits for the worker here; that the money moves is proven in `refunds.test.ts`.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const horror = (page: Page) => page.locator('[data-library-item="horror"]');
const dialog = (page: Page) => page.getByRole('dialog');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const answer = (page: Page) => dialog(page).locator('[data-refund-answer]');
const askForOne = (page: Page) => horror(page).getByRole('button', { name: 'Request refund' });

/** Somebody who bought the horror game, in their library. */
async function buyer(
  browser: Browser,
  order: OrderToSeed = {},
  options: Parameters<Browser['newContext']>[0] = {},
) {
  const email = `refund.${randomInt(1e9)}@example.com`;
  const { buyerUserId, orderId, entitlementId } = await withAdmin((sql) =>
    seedOrder(sql, { buyer: { email }, ...order }),
  );
  const context = await signedIn(browser, buyerUserId, 'email_code', {
    viewport: DESKTOP,
    timezoneId: 'Europe/Stockholm',
    cookies: { tz: 'Europe/Stockholm' },
    ...options,
  });
  const page = await context.newPage();
  await page.goto('/library');
  const requests = () =>
    withAdmin(
      (sql) => sql<{ path: string; status: string }[]>`
        SELECT path, status FROM refunds WHERE order_id = ${orderId} ORDER BY created_at, id
      `,
    );
  return { userId: buyerUserId, orderId, licence: entitlementId ?? '', context, page, requests };
}

/** They play online for the last ten minutes, and `refused` more by a clock that was wrong. */
const playsNow = (licence: string, install: string, refused = 0) =>
  withAdmin(async (sql) => {
    await sql`UPDATE devices SET last_seen = now() WHERE install_id = ${install}`;
    await sql`
      INSERT INTO play_sessions (session_id, entitlement_id, install_id, version, platform, covered,
                                 started_at, ended_at, refused_minutes)
      SELECT gen_random_uuid(), ${licence}, ${install}, '1.0.0', 'windows',
             int4multirange(int4range(minute - 10, minute)), now() - interval '10 minutes', now(),
             ${refused}
      FROM (SELECT floor(extract(epoch FROM now()) / 60)::int AS minute) AS clock
    `;
  });

test('a buyer gets all of it back, by keyboard alone', async ({ browser }) => {
  const { orderId, context, page, requests } = await buyer(browser, { taxCents: 240n });
  await expect(horror(page)).toContainText(
    /Full refund until .+ if you’ve played for less than 2 hours\./,
  );
  await press(askForOne(page));
  await expect(answer(page)).toContainText(
    'This order qualifies. You get all of the $32.39 back on the card you paid with.',
  );
  await expect(answer(page)).toContainText(
    'Horror game then leaves your library and stops working on your computers.',
  );
  await expect(answer(page)).toContainText(`Order ${orderId}`);
  // The answer is where the keyboard is, so it is read, and the buttons come next.
  await expect(answer(page)).toBeFocused();
  await expectNoAxeViolations(page);
  expect(await requests()).toEqual([{ path: 'self_serve', status: 'requested' }]);

  await page.keyboard.press('Tab');
  await expect(button(page, 'Keep the game')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Refund $32.39')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(answer(page)).toContainText(
    'Refund approved. The money is on its way back to your card; banks take 5 to 10 days. The game is removed from your library.',
  );
  await expect(answer(page)).toBeFocused();
  await expectNoAxeViolations(page);
  expect(await requests()).toEqual([{ path: 'self_serve', status: 'pending' }]);

  // Behind it the library has changed, and its words take the keyboard where the button was.
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(horror(page)).toHaveAttribute('data-state', 'refunded');
  await expect(horror(page)).toContainText(/Refunded on /);
  await expect(askForOne(page)).toHaveCount(0);
  await expect(horror(page).locator('[data-refund]')).toBeFocused();
  await expectNoAxeViolations(page);
  await context.close();
});

test('a game that never told us its playtime is opened once, and then it goes on', async ({
  browser,
}) => {
  const { licence, context, page, requests } = await buyer(browser, {
    at: new Date(Date.now() - 6 * 86_400_000),
  });
  const install = await activated(licence, 'Office PC');
  await press(askForOne(page));
  await expect(answer(page)).toContainText(
    'Open the game online once on Office PC so we can see your playtime, then try again.',
  );
  await expect(answer(page)).toContainText('What you play for this doesn’t count.');
  await expectNoAxeViolations(page);
  await button(page, 'Try again').click();
  await expect(answer(page)).toContainText('We looked again, and there’s nothing new yet.');
  expect(await requests()).toEqual([{ path: 'self_serve', status: 'requested' }]);

  // They open it there for ten minutes.
  await playsNow(licence, install);
  await button(page, 'Try again').click();
  await expect(answer(page)).toContainText('This order qualifies.');
  // Not now: nothing has moved, and the library says that it waits.
  await button(page, 'Keep the game').click();
  await expect(horror(page)).toContainText(
    /You asked for a refund on .+ You can go on with it until/,
  );
  await expect(askForOne(page)).toBeFocused();
  expect(await requests()).toEqual([{ path: 'self_serve', status: 'requested' }]);
  await context.close();
});

test('play by a clock that was wrong goes to a person, and its buyer reads why', async ({
  browser,
}) => {
  const { licence, context, page, requests } = await buyer(browser, {
    at: new Date(Date.now() - 6 * 86_400_000),
  });
  await playsNow(licence, await activated(licence, 'Office PC'), 600);
  await press(askForOne(page));
  await expect(answer(page)).toContainText(
    'We couldn’t count all of your playtime, so a person will look at this. We’ll email you when it’s decided.',
  );
  await expectNoAxeViolations(page);
  await button(page, 'Done').click();
  await expect(horror(page)).toContainText(
    'We couldn’t count all of your playtime, so a person will look at your refund request.',
  );
  await expect(askForOne(page)).toHaveCount(0);
  expect(await requests()).toEqual([{ path: 'review', status: 'requested' }]);
  await context.close();
});

test('past the window, two ways lead to a person, and nothing typed is lost', async ({
  browser,
}) => {
  const { userId, orderId, context, page, requests } = await buyer(
    browser,
    { at: new Date(Date.now() - 30 * 86_400_000) },
    { viewport: PHONE, hasTouch: true, isMobile: true },
  );
  await expect(horror(page)).toContainText(
    'The 14 days for a refund are over. If the game doesn’t work, you can still ask.',
  );
  await press(askForOne(page));
  await expect(answer(page)).toContainText(
    'This order is past the 14-day window or over 2 hours of play. If the game doesn’t work, or you have a legal right to a refund, tell us here.',
  );
  await expectNoAxeViolations(page);
  expect(await requests()).toEqual([]);

  await button(page, 'Legal rights').click();
  await expect(dialog(page)).toHaveAccessibleName('Legal rights');
  await button(page, 'Back').click();
  await button(page, 'The game doesn’t work').click();
  const field = page.getByRole('textbox', { name: 'What goes wrong?' });
  await expect(field).toBeFocused();
  const box = page.getByRole('checkbox', { name: 'Attach crash logs and system details' });
  await expect(box).toBeChecked();
  await dialog(page).getByRole('button', { name: 'Request refund' }).click();
  await expect(field).toHaveAccessibleDescription(/Tell us what happened first\./);
  await expect(field).toBeFocused();
  await expectNoAxeViolations(page);

  // Signed out in another tab meanwhile.
  await field.fill('It stops on the loading screen.');
  await box.uncheck();
  await withAdmin(
    (sql) =>
      sql`UPDATE sessions SET revoked_at = now() WHERE user_id = ${userId} AND revoked_at IS NULL`,
  );
  await dialog(page).getByRole('button', { name: 'Request refund' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText(
    'You’re signed out. Nothing was sent. Sign in in a new tab, then come back and try again.',
  );
  await expect(field).toHaveValue('It stops on the loading screen.');
  await expect(box).not.toBeChecked();
  await expectNoAxeViolations(page);
  // They sign in again in a new tab.
  const again = await signedIn(browser, userId, 'email_code');
  await context.addCookies(await again.cookies());
  await again.close();
  // No connection either.
  await page.route('**/library/refunds/tell', (route) => route.abort());
  await dialog(page).getByRole('button', { name: 'Request refund' }).click();
  await expect(dialog(page).getByRole('alert')).toContainText('We got no answer.');
  await page.unroute('**/library/refunds/tell');

  await dialog(page).getByRole('button', { name: 'Request refund' }).click();
  await expect(answer(page)).toContainText(
    'Request received. We’ll email you when it’s decided, usually within 3 days. You can keep playing in the meantime.',
  );
  await button(page, 'Done').click();
  await expect(horror(page)).toContainText(/Refund requested on .+ We’ll email you/);
  await expect(horror(page)).toHaveAttribute('data-state', 'ready');
  await expect(askForOne(page)).toHaveCount(0);
  expect(await requests()).toEqual([{ path: 'review', status: 'requested' }]);
  const [item] = await withAdmin(
    (sql) => sql`
      SELECT evidence FROM founder_queue_items WHERE evidence->>'order_id' = ${orderId}
    `,
  );
  expect(item?.evidence).toMatchObject({
    ...{ path: 'not_working', message: 'It stops on the loading screen.', with_details: false },
  });
  await context.close();
});

test('an answer that never came can be asked for again, and a closed dialog starts anew', async ({
  browser,
}) => {
  const { context, page } = await buyer(browser);
  await page.route('**/library/refunds', (route) => route.abort());
  await press(askForOne(page));
  await expect(dialog(page).getByRole('alert')).toContainText(
    'We got no answer. Check your connection, then try again. Nothing is ever refunded twice.',
  );
  await expectNoAxeViolations(page);
  await page.unroute('**/library/refunds');
  await button(page, 'Try again').click();
  await expect(answer(page)).toContainText('This order qualifies.');

  // Closed while it asks: the late answer belongs to nobody.
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);
  await expect(askForOne(page)).toBeFocused();
  let letGo: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (letGo = resolve));
  let first = true;
  await page.route('**/library/refunds', async (route) => {
    if (!first) return route.continue();
    first = false;
    await held;
    await route.fulfill({ json: { answer: 'no_order' } });
  });
  await askForOne(page).click();
  await expect(dialog(page)).toContainText('Checking your order…');
  await page.keyboard.press('Escape');
  await askForOne(page).click();
  letGo();
  await expect(answer(page)).toContainText('This order qualifies.');
  await expect(answer(page)).not.toContainText('We can’t find this order');
  await context.close();
});
