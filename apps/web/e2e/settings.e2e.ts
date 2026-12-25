import { expect, test, type Browser, type Page } from '@playwright/test';
import { formatDate } from '@sp/ui/format';

import { creatorTermsVersion } from '../lib/creator-terms';
import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, goLive, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';

/**
 * Dashboard Settings (plan 9.4, T32; design 7.3, 8.1): each setting changes at once, is stored,
 * and is still so after a reload; the pause shows its day; and Home has the locked invite card.
 */

const DESKTOP = { width: 1440, height: 1000 };
const SETTINGS = '/dashboard/settings';

const open = async (
  browser: Browser,
  options: Parameters<typeof dashboardOf>[2] = {},
): Promise<{ page: Page; creator: E2eCreator }> => {
  const creator = await newCreator();
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP, ...options });
  await page.goto(SETTINGS);
  return { page, creator };
};
const theSwitch = (page: Page, name: string) => page.getByRole('switch', { name, exact: true });
const choice = (page: Page, group: string, name: string) =>
  page.getByRole('group', { name: group }).getByRole('radio', { name });
/** The toasts on screen now, not those fading out. */
const toast = (page: Page) => page.locator('.sp-toast[data-state="open"]');
const html = (page: Page, attribute: string) => page.locator('html').getAttribute(attribute);
const pausedUntil = (creator: E2eCreator) =>
  withAdmin(async (sql) => {
    const [row] = await sql<{ until: Date | null }[]>`
      SELECT paused_until AS until FROM creators WHERE id = ${creator.creatorId}
    `;
    return row?.until ?? null;
  });
const mailChoices = (creator: E2eCreator) =>
  withAdmin(async (sql) => {
    const [row] = await sql<Record<string, boolean | null>[]>`
      SELECT lead_mail, nudges, recaps FROM email_preferences
      WHERE email_normalized = ${creator.email}
    `;
    return row ? { ...row } : null;
  });

test('pausing emails stores the day, shows it, and one more press ends it', async ({ browser }) => {
  const { page, creator } = await open(browser, {
    locale: 'en-US',
    timezoneId: 'Europe/Stockholm',
  });
  await page.reload();
  const before = Date.now();
  await page.getByRole('button', { name: 'Pause emails for 30 days' }).click();
  await expect(page.getByRole('button', { name: 'Start emails again' })).toBeVisible();
  const until = await pausedUntil(creator);
  expect((until?.getTime() ?? 0) - before).toBeGreaterThanOrEqual(30 * 86_400_000);
  expect((until?.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(30 * 86_400_000);

  // The day is the one in their own time zone.
  const day = formatDate(until ?? new Date(0), {
    locale: 'en-US',
    timeZone: 'Europe/Stockholm',
  });
  const said = page.getByRole('status').filter({ hasText: `Paused until ${day}.` });
  await expect(said).toBeVisible();
  await expectNoAxeViolations(page);
  await page.reload();
  await expect(said).toBeVisible();

  await page.getByRole('button', { name: 'Start emails again' }).click();
  await expect(page.getByRole('button', { name: 'Pause emails for 30 days' })).toBeVisible();
  await expect(said).toHaveCount(0);
  expect(await pausedUntil(creator)).toBeNull();
  await page.context().close();
});

test('each kind of email has a switch, and one that cannot be saved goes back', async ({
  browser,
}) => {
  const { page, creator } = await open(browser);
  for (const name of ['Tips', 'Recaps', 'News and invitations']) {
    await expect(theSwitch(page, name)).toBeChecked();
  }
  await expect(page.getByText(`We write to ${creator.email}.`)).toBeVisible();
  await theSwitch(page, 'Tips').click();
  await expect(theSwitch(page, 'Tips')).not.toBeChecked();
  await expect
    .poll(() => mailChoices(creator))
    .toEqual({ lead_mail: null, nudges: false, recaps: null });
  await page.reload();
  await expect(theSwitch(page, 'Tips')).not.toBeChecked();
  await expect(theSwitch(page, 'Recaps')).toBeChecked();

  await page.route('**/dashboard/settings/save', (route) => route.abort());
  await theSwitch(page, 'Recaps').click();
  await expect(toast(page)).toContainText('We didn’t save that.');
  await expect(theSwitch(page, 'Recaps')).toBeChecked();
  await page.unroute('**/dashboard/settings/save');
  // While one press is being saved, only the last of those that follow is saved after it.
  const sent: boolean[] = [];
  let answer = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('**/dashboard/settings/save', async (route) => {
    sent.push((route.request().postDataJSON() as { on: boolean }).on);
    await held;
    await route.continue();
  });
  for (let press = 0; press < 4; press += 1) await theSwitch(page, 'Recaps').click();
  answer();
  await expect.poll(async () => (await mailChoices(creator))?.recaps).toBe(true);
  expect(sent).toEqual([false, true]);
  await expect(theSwitch(page, 'Recaps')).toBeChecked();
  await page.reload();
  await expect(theSwitch(page, 'Recaps')).toBeChecked();
  await page.context().close();
});

test('an address that our emails do not reach says why, and has nothing to switch', async ({
  browser,
}) => {
  const said = {
    bounce: [
      'Our emails to ADDRESS bounced.',
      'Give us another address',
      '/dashboard/settings/email',
    ],
    complaint: [
      'An email from us to ADDRESS was marked as spam.',
      'Give us another address',
      '/dashboard/settings/email',
    ],
    manual: ['Email to ADDRESS is stopped.', 'Contact us to start again', '/contact'],
  };
  for (const [reason, [line = '', link = '', href = '']] of Object.entries(said)) {
    const creator = await newCreator();
    await withAdmin(async (sql) => {
      await sql`
        INSERT INTO suppressions (email_normalized, reason, source)
        VALUES (${creator.email}, ${reason}, 'settings check')
      `;
    });
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.goto(SETTINGS);
    const emails = page.getByRole('region', { name: 'Emails' });
    await expect(emails).toContainText(
      `${line.replace('ADDRESS', creator.email)} We send nothing to it, receipts included.`,
    );
    await expect(emails.getByRole('link', { name: link })).toHaveAttribute('href', href);
    await expect(emails.getByRole('switch')).toHaveCount(0);
    await expect(emails.getByRole('button')).toHaveCount(0);
    await expectNoAxeViolations(page);
    await page.context().close();
  }
});

test('theme and motion change the page at once and are kept in their cookies', async ({
  browser,
}) => {
  const { page } = await open(browser);
  const cookie = async (name: string) =>
    (await page.context().cookies()).find((c) => c.name === name)?.value;
  expect([await html(page, 'data-theme'), await html(page, 'data-motion')]).toEqual([
    'dark',
    'system',
  ]);
  await choice(page, 'Theme', 'Light').check({ force: true });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => cookie('sp_theme')).toBe('light');
  // While the page cross-fades to its new colours, a press lands on the fade.
  await page.waitForFunction(() => !document.activeViewTransition);
  await choice(page, 'Motion', 'Reduce').check({ force: true });
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduce');
  await expect.poll(() => cookie('sp_motion')).toBe('reduce');
  await expect(page.getByText('Saved in a cookie for 1 year.')).toBeVisible();
  await expectNoAxeViolations(page);
  await page.reload();
  await expect(choice(page, 'Theme', 'Light')).toBeChecked();
  await expect(choice(page, 'Motion', 'Reduce')).toBeChecked();
  expect(await html(page, 'data-theme')).toBe('light');

  // By the arrow keys, and back when it cannot be saved.
  await page.route('**/settings/theme', (route) => route.abort());
  await choice(page, 'Theme', 'Light').focus();
  await page.keyboard.press('ArrowRight');
  await expect(toast(page)).toContainText('We didn’t save that.');
  await expect(choice(page, 'Theme', 'Light')).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await cookie('sp_theme')).toBe('light');
  await page.context().close();
});

test('streamer-safe mode can be turned off here without holding anything, live or not', async ({
  browser,
}) => {
  const { page, creator } = await open(browser);
  const safe = theSwitch(page, 'Streamer-safe mode');
  const line = page.locator('[data-streamer-safe-line]');
  await safe.click();
  await expect(line).toBeVisible();
  await expect(page.getByText(`We write to ${creator.email}.`)).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'Your email hidden' })).toBeVisible();
  await safe.click();
  await expect(line).toHaveCount(0);
  await expect(page.getByText(`We write to ${creator.email}.`)).toBeVisible();

  // Live since this page was opened: only the server knows. It asks instead.
  await safe.click();
  await expect(line).toBeVisible();
  await goLive(creator);
  await safe.click();
  const dialog = page.getByRole('dialog', { name: 'You’re live. Show your amounts?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Keep them hidden' })).toBeFocused();
  await expectNoAxeViolations(page);
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(line).toBeVisible();
  await expect(safe).toBeChecked();
  await expect(safe).toBeFocused();

  await page.keyboard.press('Space');
  await dialog.getByRole('button', { name: 'Show amounts' }).click();
  await expect(line).toHaveCount(0);
  await expect(safe).not.toBeChecked();

  await expect(theSwitch(page, 'Turn it on when I go live')).toBeChecked();
  await page.context().close();
});

test('the terms say which version they agreed to and when', async ({ browser }) => {
  const { page, creator } = await open(browser);
  const terms = page.getByRole('region', { name: 'Terms' });
  const today = formatDate(new Date(), { locale: 'en-US', timeZone: 'UTC' });
  await expect(terms.locator('[data-agreed-terms]')).toHaveText(
    `You agreed to the Creator Terms, version ${creatorTermsVersion()}, on ${today}.`,
  );
  await expect(terms.getByRole('link', { name: 'Read the new version' })).toHaveCount(0);
  // The terms have changed since: the way to the new ones is here too.
  await withAdmin(async (sql) => {
    await sql`ALTER TABLE terms_acceptances DISABLE TRIGGER USER`;
    await sql`UPDATE terms_acceptances SET version = '0.0.1' WHERE user_id = ${creator.userId}`;
    await sql`ALTER TABLE terms_acceptances ENABLE TRIGGER USER`;
  });
  await page.reload();
  await terms.getByRole('link', { name: 'Read the new version' }).click();
  await page.waitForURL((url) => url.pathname === '/join/terms');
  await page.context().close();
});

test('on a phone every control is big enough for a finger, and nothing scrolls sideways', async ({
  browser,
}) => {
  const { page } = await open(browser, {
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  });
  const heights = await page.evaluate(() => {
    const main = document.querySelector('main');
    const targets = main?.querySelectorAll('button:not([role="switch"]), a[class], label') ?? [];
    return [...targets].map((target) => ({
      text: (target.textContent ?? '').trim(),
      height: target.getBoundingClientRect().height,
    }));
  });
  expect(heights.length).toBeGreaterThan(10);
  expect(heights.filter(({ height }) => height < 44)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  // The whole line of a switch works, its label included.
  await page.getByText('Tips', { exact: true }).tap();
  await expect(theSwitch(page, 'Tips')).not.toBeChecked();
  await page.context().close();
});

test('Home shows the invite card, locked, with how it unlocks', async ({ browser }) => {
  const { page } = await open(browser);
  await page.goto('/dashboard');
  const card = page.getByRole('region', { name: 'Invite a streamer' });
  await expect(card).toContainText('Go live with your own link once to unlock invites.');
  await expect(card.getByRole('button')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.context().close();
});
