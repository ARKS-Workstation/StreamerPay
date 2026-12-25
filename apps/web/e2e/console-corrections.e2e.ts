import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, newInviter, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';

/**
 * What a founder puts right on a creator's page (plan 12.1, T48, P13, P33; Creator Terms 6.7, 6.8,
 * 36.10, 36.24): who invited them, that they invited themselves, and whose a code is. Each goes
 * through a dialog that says the change again, and what each of them will read.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

/** Somebody who joined yesterday, so that they can have invited whoever joins today. */
const earlier = async (): Promise<E2eCreator> => {
  const creator = await newInviter();
  await withAdmin(
    (sql) => sql`
      UPDATE creators SET created_at = now() - interval '1 day' WHERE id = ${creator.creatorId}
    `,
  );
  return creator;
};
const open = async (page: Page, { creatorId, handle }: E2eCreator) => {
  await page.goto(`/console/creators/${creatorId}`);
  await expect(page.getByRole('heading', { name: handle, level: 1 })).toBeVisible();
};
const button = (page: Page, name: string) =>
  page.getByRole('main').getByRole('button', { name, exact: true });
const dialogOf = (page: Page) => page.getByRole('dialog');
const restated = (page: Page) => dialogOf(page).locator('[data-restates]');
const preview = (page: Page) => dialogOf(page).locator('[data-notice]');
/** What a profile says beside `label`. */
const fact = (page: Page, label: string) =>
  page
    .locator('dt', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=following-sibling::dd[1]');

test('corrects who invited somebody, and says why it cannot', async ({ page }) => {
  const [kim, lea] = [await earlier(), await earlier()];
  const nour = await newCreator();
  const after = await newCreator();
  await page.setViewportSize(DESKTOP);
  await open(page, nour);
  await expect(fact(page, 'Invited by')).toHaveText('Nobody');

  await press(button(page, 'Correct who invited them'));
  const dialog = dialogOf(page);
  const who = dialog.getByLabel('Page of who invited them');
  const submit = dialog.getByRole('button', { name: 'Correct who invited them' });
  await expect(dialog).toContainText('We have nobody down.');
  await submit.click();
  await expect(who).toBeFocused();
  await expect(who).toHaveAccessibleDescription(/Type the address of their page/);
  await expect(dialog.getByLabel('Reason')).toHaveAccessibleDescription(/Say why/);
  await dialog.getByLabel('Reason').fill('The link that they used was broken');

  // Nobody has this page, and then somebody who joined later.
  await who.fill('nobody_has_this_page');
  await submit.click();
  await expect(who).toBeFocused();
  await expect(who).toHaveAccessibleDescription(/No creator has this page/);
  await who.fill(after.handle);
  await submit.click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'A referrer signs up before the streamer they refer.',
  );

  await who.fill(`/c/${kim.handle}`);
  await expect(restated(page)).toHaveText(`@${nour.handle} was invited by @${kim.handle}.`);
  await expect(preview(page)).toHaveCount(1);
  await expect(preview(page)).toContainText('5% of that sale after sales tax and card fees');
  await expectNoAxeViolations(page);
  await submit.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Who invited them is corrected.')).toBeVisible();
  await expect(fact(page, 'Invited by')).toContainText(kim.handle);
  await expect(fact(page, 'Invited by')).toContainText('A founder corrected it.');

  // It was somebody else after all: both of them hear of it.
  await button(page, 'Correct who invited them').click();
  await who.fill(lea.handle);
  await expect(restated(page)).toContainText(`, and not by @${kim.handle}.`);
  await expect(preview(page)).toHaveCount(2);
  await dialog.getByLabel('Reason').fill('Two links in one description');
  await submit.click();
  await expect(fact(page, 'Invited by')).toContainText(lea.handle);
  await page.getByRole('link', { name: 'audit log of this account' }).click();
  const log = page.getByRole('row').filter({ hasText: 'referral.correct' });
  await expect(log).toHaveCount(2);
  await expect(log.first()).toContainText('Two links in one description');
  await page.goto(`/console/creators/${kim.creatorId}`);
  await expect(fact(page, 'They invited')).toHaveText('Nobody yet');
  await expect(page.getByText('One streamer fewer counts as invited by you').first()).toBeVisible();
});

test('voids a referral between two accounts of one person, for good', async ({ page, browser }) => {
  const kim = await earlier();
  const nour = await newCreator();
  await page.setViewportSize(DESKTOP);
  await open(page, nour);
  await expect(button(page, 'Void the referral')).toHaveCount(0);
  await press(button(page, 'Correct who invited them'));
  const dialog = dialogOf(page);
  await dialog.getByLabel('Page of who invited them').fill(kim.handle);
  await dialog.getByLabel('Reason').fill('They told us');
  await dialog.getByRole('button', { name: 'Correct who invited them' }).click();

  await button(page, 'Void the referral').click();
  await expect(dialog).toHaveAccessibleName(`Are @${kim.handle} and @${nour.handle} one person?`);
  await expect(dialog).toContainText('give them 14 days to explain');
  await dialog.getByLabel('What shows it').selectOption('The same bank account');
  await expect(preview(page)).toContainText('Both accounts are paid to the same bank account.');
  await dialog.getByLabel('Reason').fill('One IBAN, and they said nothing to it');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Void the referral' }).click();
  await expect(fact(page, 'Invited by')).toContainText('Void: a founder found');
  await expect(button(page, 'Void the referral')).toHaveCount(0);
  await expect(button(page, 'Correct who invited them')).toHaveCount(0);
  await expect(page.getByText('The referral is void for good')).toBeVisible();
  await expect(page.getByText('The referral is void.', { exact: true })).toBeFocused();

  // The inviter reads the result, the reason, and how to object.
  const dashboard = await dashboardOf(browser, kim);
  await dashboard.goto('/dashboard/notices');
  const told = dashboard.getByRole('main');
  await expect(told).toContainText('Your referral share from one account has ended');
  await expect(told).toContainText('Both accounts are paid to the same bank account.');
  await expect(told).toContainText('If you disagree');
  await dashboard.context().close();
});

test('moves a code to the channel whose name it is, and gives a new one at once', async ({
  page,
  browser,
}) => {
  const [first, known] = [await newCreator(), await newCreator()];
  // They have their dashboard open all the while.
  const dashboard = await dashboardOf(browser, first);
  await dashboard.goto('/dashboard');
  await expect(dashboard.getByRole('main')).toContainText(first.code);
  await page.setViewportSize(DESKTOP);
  await open(page, first);
  await press(button(page, `Move ${first.code} to another creator`));
  const dialog = dialogOf(page);
  await dialog.getByLabel('Page of who gets it').fill(known.handle);
  await expect(restated(page)).toHaveText(
    `${first.code} goes from @${first.handle} to @${known.handle}.`,
  );
  await expect(preview(page).first()).toContainText('Your code is … now');
  await expect(preview(page).last()).toContainText(`${first.code} is your code now`);
  await dialog.getByLabel('Reason').fill('The channel of that name wrote to us');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: `Move ${first.code} to another creator` }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(`${first.code} has moved.`)).toBeVisible();
  await expect(fact(page, 'Code')).toHaveText(/^T\d{5}$/);
  const fresh = await fact(page, 'Code').innerText();
  await page.getByRole('link', { name: 'audit log of this account' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'code.reassign' })).toHaveCount(1);

  await dashboard.reload();
  await expect(dashboard.getByRole('main')).toContainText(fresh);
  await expect(dashboard.getByText(`Your code is ${fresh} now`)).toBeVisible();
  await dashboard.goto('/dashboard/notices');
  await expect(dashboard.getByRole('main')).toContainText(
    `Swap ${first.code} for ${fresh} wherever you share it`,
  );
  await dashboard.context().close();

  await open(page, known);
  await expect(fact(page, 'Code')).toHaveText(first.code);
  await expect(page.getByText(`${known.code}, from before`)).toBeVisible();
});

test('fits a phone, and works with the keyboard alone', async ({ page }) => {
  const creator = await newCreator();
  await page.setViewportSize(PHONE);
  await open(page, creator);
  const opener = button(page, `Move ${creator.code} to another creator`);
  await press(opener);
  await expect(dialogOf(page).getByLabel('Page of who gets it')).toBeFocused();
  await page.keyboard.type('somebody');
  await page.keyboard.press('Tab');
  await expect(dialogOf(page).getByLabel('Reason')).toBeFocused();
  await page.keyboard.type('It is their name');
  await expectNoAxeViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    PHONE.width,
  );
  await page.keyboard.press('Enter');
  await expect(dialogOf(page).getByLabel('Page of who gets it')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
});
