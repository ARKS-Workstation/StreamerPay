import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';

/**
 * The console's creators (plan 14.2; Creator Terms 3.7, 4.8, 4.10, 27 and 30): a founder finds
 * somebody, suspends them for a reason that they read, gives them time to fix something, writes
 * notes, and helps whoever cannot get at their account. Every step is in the audit log.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const DAY_MS = 24 * 60 * 60 * 1000;

const open = async (page: Page, { creatorId, handle }: E2eCreator) => {
  await page.goto(`/console/creators/${creatorId}`);
  await expect(page.getByRole('heading', { name: handle, level: 1 })).toBeVisible();
};
const button = (page: Page, name: string) =>
  page.getByRole('main').getByRole('button', { name, exact: true });
const status = (page: Page) => page.locator('[data-creator] [data-status-chip]').first();
const theCase = (page: Page) => page.locator('[data-case]').first();
/** What the open dialog says that they will read. */
const preview = (page: Page) => page.getByRole('dialog').locator('[data-notice]');

test('finds a creator by their address, filters the list, and opens a page from the keyboard', async ({
  page,
}) => {
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/creators');
  await expect(page.getByRole('table', { name: 'Creators' })).toBeVisible();
  await expectNoAxeViolations(page);

  const field = page.getByLabel('Find a creator');
  await field.fill(creator.email);
  await press(page.getByRole('button', { name: 'Find', exact: true }));
  const found = page.getByRole('table', { name: 'Creators found' });
  await expect(found.locator('tr[data-row]')).toHaveCount(1);
  await expect(found).toContainText(creator.code);
  await expect(page.getByRole('status').filter({ hasText: '1 creator matches' })).toBeVisible();
  // No address in a link, or in the browser's history.
  expect(page.url()).not.toContain('example.test');
  await found.locator('tr[data-row]').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/console/creators/${creator.creatorId}$`));
  await expect(page.getByRole('heading', { name: creator.handle, level: 1 })).toBeVisible();

  await page.getByRole('link', { name: 'Creators', exact: true }).last().click();
  const filter = page.getByRole('list', { name: 'Status' });
  await filter.getByRole('link', { name: /^Suspended/ }).click();
  await expect(page).toHaveURL(/\/console\/creators\?status=suspended$/);
  await expect(filter.getByRole('link', { name: /^Suspended/ })).toHaveAttribute(
    'aria-current',
    'true',
  );
  const list = page.getByRole('table', { name: 'Creators' });
  await expect(list.getByRole('row').filter({ hasText: '@sam' })).toContainText('Suspended');
  await expect(list.locator('[data-status-chip="Open"]')).toHaveCount(0);
  await page
    .getByRole('list', { name: 'Tier' })
    .getByRole('link', { name: /^Limited/ })
    .click();
  await expect(page).toHaveURL(/status=suspended&tier=limited$/);
  await expect(page.getByText('No creator matches')).toHaveCount(0);
});

test('suspends a creator, who reads why, and ends it: both are in the audit log', async ({
  page,
  browser,
}) => {
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  await open(page, creator);
  await expect(status(page)).toHaveText('Open');

  await press(button(page, 'Suspend the account'));
  const dialog = page.getByRole('dialog', { name: `Suspend @${creator.handle}` });
  await expect(dialog).toContainText('Their code stops working at checkout');
  await expect(preview(page)).toHaveCount(0);
  // Nothing goes before it is said why, and what it is based on.
  await dialog.getByRole('button', { name: 'Suspend the account' }).click();
  const why = dialog.getByLabel('Why');
  await expect(why).toBeFocused();
  await expect(why).toHaveAccessibleDescription(/Pick one/);
  await why.selectOption('Fraud or another serious case');
  await expect(preview(page)).toContainText('Your account is suspended');
  await expect(preview(page)).toContainText('…');
  await dialog.getByLabel('What it is based on').fill('Twelve orders came from one card.');
  await expect(preview(page)).toContainText('Twelve orders came from one card.');
  await dialog.getByLabel('Keep the details back').check();
  await expect(preview(page)).not.toContainText('Twelve orders');
  await expect(preview(page)).toContainText('There are details we can’t tell you');
  await dialog.getByLabel('Keep the details back').uncheck();
  await expectNoAxeViolations(page);
  const shown = await preview(page).innerText();
  await dialog.getByRole('button', { name: 'Suspend the account' }).click();
  await expect(dialog).toHaveCount(0);

  await expect(status(page)).toHaveText('Suspended');
  await expect(
    page.getByRole('status').filter({ hasText: 'The account is suspended.' }),
  ).toBeVisible();
  await expect(theCase(page)).toHaveAttribute('data-case', 'review');
  const due = new Date(Date.now() + 30 * DAY_MS).toLocaleDateString('en-US', {
    ...{ day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' },
  });
  await expect(theCase(page)).toContainText(`We finish the review by ${due}`);
  await expect(theCase(page)).toContainText('Twelve orders came from one card.');
  await expect(page.getByText('On hold: the account is suspended')).toBeVisible();
  await expect(button(page, 'Suspend the account')).toHaveCount(0);
  await expectNoAxeViolations(page);

  // They read what the dialog showed, word for word.
  const dashboard = await dashboardOf(browser, creator);
  await dashboard.goto('/dashboard/notices');
  for (const line of shown.split('\n').filter((text) => text.trim() !== '')) {
    await expect(dashboard.getByRole('main')).toContainText(line);
  }
  await dashboard.context().close();

  // The end of it: the button goes with the case, and what was done has the keyboard.
  await button(page, 'End the suspension').click();
  await page.getByRole('dialog').getByLabel('Why').selectOption('They did nothing wrong');
  await expect(preview(page)).toContainText('Your account works again');
  await page.getByRole('dialog').getByRole('button', { name: 'End the suspension' }).click();
  await expect(status(page)).toHaveText('Open');
  await expect(theCase(page)).toHaveAttribute('data-case', 'ended');
  await expect(page.getByText('The suspension is over.', { exact: true })).toBeFocused();

  await page.getByRole('link', { name: 'audit log of this account' }).click();
  const log = page.getByRole('row').filter({ hasText: `creator:${creator.creatorId}` });
  await expect(log).toHaveCount(2);
  await expect(log.first()).toContainText('creator.reinstate');
  await expect(log.last()).toContainText('creator.suspend');
});

test('asks for something to be fixed, and suspends only once the days are over', async ({
  page,
}) => {
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  await open(page, creator);
  await press(button(page, 'Ask them to fix something'));
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Ask them to fix something' }).click();
  const words = dialog.getByLabel('What is wrong, and how to fix it');
  await expect(words).toBeFocused();
  await expect(words).toHaveAccessibleDescription(/Write it down first/);
  await words.fill('Your videos don’t say “ad”.\n\nPut it in their titles.');
  await expect(preview(page)).toContainText('Put it in their titles.');
  await dialog.getByRole('button', { name: 'Ask them to fix something' }).click();
  await expect(theCase(page)).toHaveAttribute('data-case', 'fix');
  await expect(theCase(page)).toContainText('Our notice hasn’t reached them yet.');
  await expect(theCase(page).getByRole('button')).toHaveText(['Mark as fixed', 'Take it back']);

  // Our email went, and their days are over since.
  await withAdmin(
    (sql) => sql`
      UPDATE messages SET sent_at = now() - interval '16 days' WHERE creator_id = ${creator.creatorId}
    `,
  );
  await page.reload();
  await expect(theCase(page)).toHaveAttribute('data-case', 'fix_over');
  await press(theCase(page).getByRole('button', { name: 'Suspend the account' }));
  await expect(preview(page)).toContainText('is still there, or came back');
  await page.keyboard.press('Escape');
  await expect(theCase(page).getByRole('button', { name: 'Suspend the account' })).toBeFocused();

  await theCase(page).getByRole('button', { name: 'Mark as fixed' }).click();
  await expect(preview(page)).toContainText('Thanks for fixing what we asked you to fix.');
  await page.getByRole('dialog').getByRole('button', { name: 'Mark as fixed' }).click();
  await expect(theCase(page)).toHaveAttribute('data-case', 'ended');
  await expect(theCase(page).getByRole('button')).toHaveCount(0);
  await expect(theCase(page).getByText('It is settled: they fixed it.')).toBeFocused();
  const notices = page.getByRole('region', { name: 'What we told them about their account' });
  await expect(notices.getByRole('listitem')).toHaveCount(2);
  await notices.getByText('What it says').last().click();
  await expect(notices).toContainText('Put it in their titles.');
});

test('keeps notes, pauses emails, and says when somebody else was faster', async ({ page }) => {
  const creator = await newCreator();
  await page.setViewportSize(DESKTOP);
  await open(page, creator);
  const notes = page.getByRole('region', { name: 'Notes' });
  await press(notes.getByRole('button', { name: 'Add note' }));
  await expect(notes.getByLabel('New note')).toHaveAccessibleDescription(/Write the note first/);
  await notes.getByLabel('New note').fill('Met them at the fair.\nThey want a review copy.');
  await notes.getByRole('button', { name: 'Add note' }).click();
  await expect(notes.locator('[data-note]')).toContainText('They want a review copy.');
  await expect(notes.locator('[data-note]')).toContainText('owner@example.test');
  await expect(notes.getByLabel('New note')).toHaveValue('');
  await notes.getByRole('button', { name: /^Delete the note/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete note' }).click();
  await expect(notes.locator('[data-note]')).toHaveCount(0);
  await expect(notes.getByText('The note is deleted.')).toBeFocused();

  await button(page, 'Pause emails for 30 days').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Pause emails for 30 days' }).click();
  await expect(dialog.getByLabel('Reason')).toHaveAccessibleDescription(/Say why/);
  await dialog.getByLabel('Reason').fill('They asked in a reply');
  await dialog.getByRole('button', { name: 'Pause emails for 30 days' }).click();
  await expect(button(page, 'Start emails again')).toBeVisible();
  await expect(page.getByText('They paused tips, recaps and playtest invitations')).toBeVisible();

  // Another founder suspends them while this page is open.
  await withAdmin(
    (sql) => sql`UPDATE creators SET status = 'suspended' WHERE id = ${creator.creatorId}`,
  );
  await button(page, 'Ask them to fix something').click();
  await dialog.getByLabel('What is wrong, and how to fix it').fill('Something.');
  await dialog.getByRole('button', { name: 'Ask them to fix something' }).click();
  await expect(dialog.getByRole('alert')).toContainText('The account is suspended already.');
});

test('helps somebody who lost their sign-in, or has two accounts', async ({ page }) => {
  const [creator, second] = [await newCreator(), await newCreator()];
  await page.setViewportSize(DESKTOP);
  await open(page, creator);
  await press(button(page, 'Change how they sign in'));
  const dialog = page.getByRole('dialog');
  const address = dialog.getByLabel('New email address');
  await dialog.getByLabel('Reason').fill('They showed us the channel');
  await address.fill(second.email);
  await expect(preview(page)).toContainText('It now has the email address you gave us');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Change it' }).click();
  await expect(address).toBeFocused();
  await expect(address).toHaveAccessibleDescription(/Another account has this address/);
  await address.fill(`new.${creator.email}`);
  await dialog.getByRole('button', { name: 'Change it' }).click();
  await expect(page.getByRole('link', { name: `new.${creator.email}` })).toBeVisible();

  await button(page, 'Close their second account').click();
  await dialog.getByLabel('Page of the account that closes').fill(`/c/${second.handle}?s=panel`);
  await expect(preview(page)).toHaveCount(2);
  await expect(preview(page).first()).toContainText(`@${second.handle}`);
  await dialog.getByLabel('Reason').fill('Both wrote to us');
  await dialog.getByRole('button', { name: 'Close their second account' }).click();
  await expect(page.getByText('The second account is closed.')).toBeVisible();
  await page.goto(`/console/creators/${second.creatorId}`);
  await expect(status(page)).toHaveText('Closed');
  await expect(page.getByText('They closed it, or asked us to')).toBeVisible();
  await expect(page.getByText('nothing is left to change here')).toBeVisible();
  await expect(button(page, 'Change how they sign in')).toHaveCount(0);
  await expectNoAxeViolations(page);
});

test('fits a phone, in both themes, and gives the keyboard back', async ({ page }) => {
  const creator = await newCreator();
  await page.setViewportSize(PHONE);
  for (const theme of ['dark', 'light']) {
    await page
      .context()
      .addCookies([{ name: 'sp_theme', value: theme, domain: 'localhost', path: '/' }]);
    for (const path of ['/console/creators', `/console/creators/${creator.creatorId}`]) {
      await page.goto(path);
      await expectNoAxeViolations(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        PHONE.width,
      );
    }
  }
  const opener = button(page, 'Close it because they asked');
  await press(opener);
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByLabel('Reason')).toBeFocused();
  await expectNoAxeViolations(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(opener).toBeFocused();
});
