import { randomInt } from 'node:crypto';

import { expect, test, type Browser, type Page } from '@playwright/test';
import { seedOrder } from '@sp/db/fixtures';

import { expectNoAxeViolations } from './support/axe';
import { signedIn, withAdmin } from './support/db';
import { askForCode, codeFor, emailField, onOwnNetwork, signInForm } from './support/email-code';
import { withBuilds } from './support/game';
import { press } from './support/press';
import { CHANGES_GAMES } from './support/tags';

/**
 * The library (plan 6.5, 14.1, design 7.2 Library item, 7.3): the games somebody has, their download
 * and their devices, on the real server and database. The bucket that a link leads to is stood in
 * for here.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const item = (page: Page, slug: string) => page.locator(`[data-library-item="${slug}"]`);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function newAccount(): Promise<{ id: string; email: string }> {
  const email = `library.${randomInt(1e9)}@example.com`;
  const [user] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `,
  );
  return { id: user?.id ?? '', email };
}

/** Somebody who has bought the horror game, signed in. */
async function owner(browser: Browser, options: Parameters<Browser['newContext']>[0] = {}) {
  const { id, email } = await newAccount();
  const { entitlementId } = await withAdmin((sql) => seedOrder(sql, { buyer: { userId: id } }));
  const context = await signedIn(browser, id, 'email_code', { viewport: DESKTOP, ...options });
  return { id, email, licence: entitlementId ?? '', context, page: await context.newPage() };
}

const addDevice = (licence: string, name: string) =>
  withAdmin(
    (sql) => sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name)
      SELECT id, user_id, game_id, gen_random_uuid(), 'windows', ${name}
      FROM entitlements WHERE id = ${licence}
    `,
  );

/** Answers for the bucket, and says which files were asked for. */
async function bucket(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.context().route('https://*.spaces.streamerpay.example/**', async (route) => {
    const url = new URL(route.request().url());
    asked.push(url.pathname);
    await route.fulfill({
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': url.searchParams.get('response-content-disposition') ?? 'attachment',
      },
      body: 'a build',
    });
  });
  return asked;
}

test.describe('with a build to download', { tag: CHANGES_GAMES }, () => {
  test('a buyer signs in to their library and downloads the game, by keyboard alone', async ({
    browser,
  }) => {
    const { id, email } = await newAccount();
    await withAdmin((sql) => seedOrder(sql, { buyer: { userId: id } }));
    const context = await browser.newContext({ viewport: DESKTOP });
    await onOwnNetwork(context);
    const page = await context.newPage();
    const asked = await bucket(page);
    await withBuilds('horror', async () => {
      // By the header, from a page whose own policy knows nothing of a bot check.
      await page.goto('/about');
      const link = page.getByRole('navigation', { name: 'Main' }).getByRole('link', {
        name: 'Library',
      });
      await link.press('Enter');
      await expect(heading(page)).toHaveText('Your library');
      await expect(emailField(page)).toBeVisible();
      await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible();
      await expectNoAxeViolations(page);
      await askForCode(page, email);
      await page.keyboard.type(await codeFor(email));

      await expect(item(page, 'horror')).toContainText('Horror game');
      await expect(page.locator('main')).toContainText(`You’re signed in as ${email}.`);
      await expect(item(page, 'horror')).toContainText('Version 1.0.2 · 2.1 GB');
      await expect(item(page, 'horror')).toContainText('Devices: 0 of 3');
      await expectNoAxeViolations(page);

      // The system can be chosen; the browser's own comes first.
      await page.getByRole('radio', { name: 'macOS' }).press('Space');
      await expect(item(page, 'horror')).toContainText('2.2 GB');
      const started = page.waitForEvent('download');
      await button(page, 'Download for macOS').press('Enter');
      const download = await started;
      expect(asked).toEqual([
        expect.stringMatching(/^\/builds\/horror\/macos\/\w{64}\/horror-1\.0\.2-macos\.zip$/),
      ]);
      expect(download.suggestedFilename()).toBe('horror-1.0.2-macos.zip');
      await expect(item(page, 'horror').getByRole('status')).toHaveText(
        'Your download is starting.',
      );
      await expect(page).toHaveURL(/\/library$/);
      expect(
        await withAdmin(
          (sql) => sql`
            SELECT 1 FROM downloads d JOIN entitlements e ON e.id = d.entitlement_id
            WHERE e.user_id = ${id}
          `,
        ),
      ).toHaveLength(1);
    });
    await context.close();
  });

  test('a link that has run out gives way to a fresh one, and a refusal says why', async ({
    browser,
  }) => {
    const { page, licence, context } = await owner(browser);
    await bucket(page);
    await withBuilds('horror', async () => {
      await page.clock.install();
      await page.goto('/library');
      await press(button(page, 'Download for Windows'));
      const status = item(page, 'horror').getByRole('status');
      await expect(status).toHaveText('Your download is starting.');
      await page.clock.fastForward(16 * 60_000);
      await expect(status).toHaveText(
        'That link has expired. If your download broke off, get a fresh one.',
      );
      await button(page, 'Get a fresh link').click();
      await expect(status).toHaveText('Your download is starting.');
      await expect(button(page, 'Download for Windows')).toBeVisible();

      // The payment went into dispute while the page was open.
      await withAdmin(
        (sql) => sql`UPDATE entitlements SET status = 'suspended' WHERE id = ${licence}`,
      );
      await button(page, 'Download for Windows').click();
      await expect(status).toHaveText('This copy is on hold. Reload the page to see why.');
      await page.route('**/library/downloads', (route) => route.abort());
      await button(page, 'Download for Windows').click();
      await expect(status).toHaveText(
        'That didn’t go through. Check your connection, then try again.',
      );
    });
    await context.close();
  });

  test('says before the download that it ends the right to withdraw', async ({ browser }) => {
    const { id } = await newAccount();
    const withdrawal = { consentedAt: new Date(), version: '0.1.0-draft' };
    await withAdmin((sql) => seedOrder(sql, { buyer: { userId: id }, withdrawal }));
    const context = await signedIn(browser, id, 'email_code', { viewport: PHONE });
    const page = await context.newPage();
    await bucket(page);
    await withBuilds('horror', async () => {
      await page.goto('/library');
      const note = page.getByText('Your right to withdraw ends when the download starts.');
      await expect(note).toBeVisible();
      await press(button(page, 'Download for Windows'));
      await expect(note).toHaveCount(0);
      await page.reload();
      await expect(button(page, 'Download for Windows')).toBeVisible();
      await expect(note).toHaveCount(0);
    });
    await context.close();
  });
});

test('a device is taken off with one confirm, and has to be activated again', async ({
  browser,
}) => {
  const { page, licence, context } = await owner(browser, { viewport: PHONE });
  await addDevice(licence, 'Office PC');
  await addDevice(licence, 'Living room');
  await page.goto('/library');
  await page.getByRole('link', { name: 'Devices: 2 of 3' }).click();
  await expect(heading(page)).toHaveText('Your devices');
  await expect(page.locator('#horror')).toContainText('2 of 3 places taken');
  await expectNoAxeViolations(page);

  await press(button(page, 'Remove Office PC'));
  const dialog = page.getByRole('dialog', { name: 'Remove Office PC?' });
  await expect(dialog).toContainText('It will need to activate again.');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('#horror').getByRole('status')).toHaveText('Office PC is removed.');
  await expect(page.locator('#horror')).toContainText('1 of 3 places taken');
  await expect(button(page, 'Remove Office PC')).toHaveCount(0);
  await expect(button(page, 'Remove Living room')).toBeVisible();
  expect(
    await withAdmin(
      (sql) => sql`
        SELECT device_name FROM devices WHERE entitlement_id = ${licence} AND removed_at IS NOT NULL
      `,
    ),
  ).toEqual([{ device_name: 'Office PC' }]);
  await context.close();
});

test('without a game there is a way to the store, and without a sign-in no devices', async ({
  browser,
}) => {
  const { id, email } = await newAccount();
  const context = await signedIn(browser, id, 'email_code', { viewport: PHONE });
  const page = await context.newPage();
  await page.goto('/library/devices');
  await expect(page).toHaveURL(/\/library$/);
  await expect(page.locator('main')).toContainText('No games yet.');
  await expect(page.getByRole('link', { name: 'Browse games' })).toHaveAttribute('href', '/#games');
  await expectNoAxeViolations(page);

  await press(button(page, 'Use another email'));
  await expect(signInForm(page)).toBeVisible();
  await expect(page.locator('main')).not.toContainText(email);
  await page.goto('/library/devices');
  await expect(page).toHaveURL(/\/library$/);
  await context.close();
});
