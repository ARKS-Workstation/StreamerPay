import { randomInt } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';
import { holdNotice, suspensionNotice, termsNotice } from '@sp/emails';
import { formatDate } from '@sp/ui/format';

import { askedLink, sentLink, stopMail, tell } from './support/account-news';
import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { e2eState, withAdmin } from './support/db';
import { OUR_SITE as origin } from './support/server-env';
import { throughTwitch } from './support/sign-up';

/**
 * What we have to tell a creator (Creator Terms 26.6, 34.6, 34.8): a notice stands above every
 * page of the dashboard until they have read it, and somebody whom our emails no longer reach
 * gives us another address.
 */

const DESKTOP = { width: 1440, height: 1000 };
const NOTICES = '/dashboard/notices';
const NEW_ADDRESS = '/dashboard/settings/email';
const since = new Date('2027-03-03T10:00:00Z');
const HOLD = holdNotice({ reason: 'bank_change', since, origin });
const TERMS = termsNotice({
  startsOn: new Date('2027-05-01T00:00:00Z'),
  whatIsNew: 'You can now give us a new email address yourself.',
  why: 'It used to take a message to us.',
  sooner: null,
  origin,
});
const SUSPENDED = suspensionNotice({
  reason: 'not_fixed',
  facts: null,
  since,
  origin,
});

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const banner = (page: Page, text: string | RegExp) =>
  page.getByRole('status').or(page.getByRole('alert')).filter({ hasText: text });
/** When each notice was shown and read, the newest first. */
const seen = (creator: E2eCreator) =>
  withAdmin(
    (sql) => sql<{ shown: boolean; read: boolean }[]>`
      SELECT shown_at IS NOT NULL AS shown, read_at IS NOT NULL AS read
      FROM account_notices WHERE creator_id = ${creator.creatorId} ORDER BY created_at DESC
    `,
  );
const addressOf = (creator: E2eCreator) =>
  withAdmin(async (sql) => {
    const [row] = await sql<{ email: string }[]>`
      SELECT email FROM users WHERE id = ${creator.userId}
    `;
    return row?.email;
  });

test('a notice stands above every page until they have read it', async ({ browser }) => {
  const creator = await newCreator();
  await tell(creator.creatorId, HOLD);
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard');
  const news = banner(page, `${HOLD.subject}.`);
  await expect(news).toBeVisible();
  await expect(news).toHaveAttribute('data-level', 'warning');
  await expect(news.getByRole('button')).toHaveCount(0);
  await expectNoAxeViolations(page);
  // It was on their screen: a time that the notice gives can count from then.
  await expect.poll(() => seen(creator)).toEqual([{ shown: true, read: false }]);

  await page.goto('/dashboard/money');
  await news.getByRole('link', { name: 'Read more' }).click();
  await expect(heading(page)).toHaveText('Notices');
  const notice = page.getByRole('article', { name: HOLD.subject });
  await expect(notice).toContainText('A hold is not a penalty.');
  await expect(notice).toContainText(formatDate(new Date(), { locale: 'en-US', timeZone: 'UTC' }));
  await expect(notice).not.toContainText('didn’t reach you');
  await expect(news).toHaveCount(0);
  await expectNoAxeViolations(page);
  await expect.poll(() => seen(creator)).toEqual([{ shown: true, read: true }]);

  // Gone from every page, and still there to read again, from Settings.
  await page.getByRole('link', { name: 'Home', exact: true }).first().click();
  await page.waitForURL((url) => url.pathname === '/dashboard');
  await expect(news).toHaveCount(0);
  await page.goto('/dashboard/settings');
  await page.getByRole('link', { name: 'Read your notices' }).click();
  await expect(notice).toBeVisible();
  await page.context().close();
});

test('several notices are one line, as grave as the gravest', async ({ browser }) => {
  const creator = await newCreator();
  await tell(creator.creatorId, SUSPENDED, new Date(Date.now() - 2_000));
  await tell(creator.creatorId, TERMS, new Date(Date.now() - 1_000));
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard/tools');
  const news = banner(page, 'You have 2 new notices from us.');
  await expect(news).toBeVisible();
  await expect(news).toHaveAttribute('data-level', 'danger');
  await news.getByRole('link', { name: 'Read more' }).click();
  // The newest first, each with our own links to click on.
  await expect(page.getByRole('article').getByRole('heading')).toHaveText([
    TERMS.subject,
    SUSPENDED.subject,
  ]);
  await expect(page.getByRole('article').first().getByRole('link')).toHaveAttribute(
    'href',
    `${origin}/terms/creator`,
  );
  await expect.poll(async () => (await seen(creator)).every(({ read }) => read)).toBe(true);
  await page.context().close();
});

test('on stream it says only that there is one, and nothing counts as read', async ({
  browser,
}) => {
  const creator = await newCreator();
  await tell(creator.creatorId, SUSPENDED);
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  const press = async () => {
    await page.goto('/dashboard/settings');
    const saved = page.waitForResponse('**/dashboard/settings/save');
    await page.getByRole('switch', { name: 'Streamer-safe mode' }).click();
    expect((await saved).status()).toBe(204);
  };
  await press();
  const quiet = banner(page, 'You have a new notice from us.');
  await expect(quiet).toBeVisible();
  await expect(quiet).toHaveAttribute('data-level', 'info');
  await expect(page.getByText(SUSPENDED.subject)).toHaveCount(0);

  // The server does not even send it.
  const fetched = page.waitForResponse((response) => response.url().endsWith(NOTICES));
  await page.goto(NOTICES);
  expect(await (await fetched).text()).not.toContain(SUSPENDED.subject);
  await expect(page.getByRole('heading', { name: 'Your notices are hidden' })).toBeVisible();
  await expectNoAxeViolations(page);
  expect(await seen(creator)).toEqual([{ shown: true, read: false }]);

  await press();
  await expect(banner(page, `${SUSPENDED.subject}.`)).toBeVisible();
  await page.goto(NOTICES);
  await expect(page.getByRole('article', { name: SUSPENDED.subject })).toBeVisible();
  await expect.poll(() => seen(creator)).toEqual([{ shown: true, read: true }]);
  await page.context().close();
});

test('a notice whose email did not arrive says from when its time counts', async ({ browser }) => {
  const creator = await newCreator();
  await tell(creator.creatorId, HOLD);
  await withAdmin(async (sql) => {
    await sql`
      UPDATE messages SET cancelled_at = now(), cancel_reason = 'bounce'
      WHERE creator_id = ${creator.creatorId}
    `;
  });
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto(NOTICES);
  const today = formatDate(new Date(), { locale: 'en-US', timeZone: 'UTC' });
  await expect(page.getByRole('article', { name: HOLD.subject })).toContainText(
    `Our email with this didn’t reach you, so any time it gives you starts on ${today}.`,
  );
  await page.context().close();
});

test('a creator with no notices is told what will be here', async ({ browser }) => {
  const page = await dashboardOf(browser, await newCreator(), { viewport: DESKTOP });
  await page.goto(NOTICES);
  await expect(page.getByRole('heading', { name: 'No notices' })).toBeVisible();
  await expectNoAxeViolations(page);
  await page.goto('/dashboard/settings');
  await expect(page.getByRole('link', { name: 'Read your notices' })).toHaveCount(0);
  await page.context().close();
});

test('somebody whom our emails do not reach gives us another address', async ({ browser }) => {
  const creator = await newCreator();
  await stopMail(creator.email, 'bounce');
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await page.goto('/dashboard');
  const news = banner(page, 'Our emails to you bounced, so we’ve stopped them.');
  await expect(news).toBeVisible();
  await news.getByRole('link', { name: 'Give us another address' }).click();
  await page.waitForURL((url) => url.pathname === NEW_ADDRESS);
  await expect(heading(page)).toHaveText('Give us another address');
  await expect(news).toHaveCount(0);
  await expect(page.getByText(`Our emails to ${creator.email} bounced`)).toBeVisible();
  await expectNoAxeViolations(page);

  // By keyboard: an address that is none says so and keeps the focus; a good one gets the link.
  const field = page.getByRole('textbox', { name: 'New email' });
  await field.fill('maya');
  await page.keyboard.press('Enter');
  await expect(field).toHaveAccessibleDescription(
    'Check the address. It should look like you@example.com.',
  );
  await expect(field).toBeFocused();
  await expectNoAxeViolations(page);
  await field.fill(creator.email);
  await page.keyboard.press('Enter');
  await expect(field).toHaveAccessibleDescription(
    'That’s the address that doesn’t work. Give us another one.',
  );
  const email = `works.${randomInt(1e9)}@example.com`;
  await field.fill(email);
  await page.keyboard.press('Enter');
  const sent = page.getByText('We sent a link to that address.');
  await expect(sent).toBeFocused();
  await expectNoAxeViolations(page);
  await page.getByRole('button', { name: 'Use a different address' }).click();
  await expect(field).toBeFocused();
  expect(await addressOf(creator)).toBe(creator.email);

  // Opening the link asks; the button changes it.
  const link = (await sentLink(email)) ?? '';
  await page.goto(link);
  await expect(heading(page)).toHaveText('Use this address?');
  await expect(page.getByText(email)).toBeVisible();
  await expectNoAxeViolations(page);
  expect(await addressOf(creator)).toBe(creator.email);
  await page.getByRole('button', { name: 'Use this address' }).click();
  await expect(heading(page)).toHaveText('Your new address is set.');
  await expectNoAxeViolations(page);
  expect(await addressOf(creator)).toBe(email);

  await page.getByRole('link', { name: 'Open your dashboard' }).click();
  await page.waitForURL((url) => url.pathname === '/dashboard');
  await expect(news).toHaveCount(0);
  await page.goto('/dashboard/settings');
  await expect(page.getByText(`We write to ${email}.`)).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Tips' })).toBeVisible();
  // With nothing stopped, there is nothing to change.
  await page.goto(NEW_ADDRESS);
  await page.waitForURL((url) => url.pathname === '/dashboard/settings');
  await page.context().close();
});

test('an older sign-in is asked for once more, and leads back to the form', async ({ browser }) => {
  const creator = await newCreator();
  await stopMail(creator.email, 'complaint');
  const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
  await withAdmin(async (sql) => {
    await sql`
      UPDATE sessions SET created_at = created_at - interval '20 minutes'
      WHERE user_id = ${creator.userId}
    `;
  });
  await page.goto('/dashboard');
  await banner(page, 'An email from us was marked as spam, so we’ve stopped them all.')
    .getByRole('link', { name: 'Give us another address' })
    .click();
  await expect(page.getByText('First, sign in again')).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expectNoAxeViolations(page);
  const [channel] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      SELECT platform_channel_id AS id FROM channels WHERE creator_id = ${creator.creatorId}
    `,
  );
  await throughTwitch(page, {
    id: channel?.id ?? '',
    login: creator.handle,
    email: creator.email,
  });
  await page.waitForURL((url) => url.pathname === NEW_ADDRESS);
  await expect(page.getByRole('textbox', { name: 'New email' })).toBeVisible();

  // Cancelled at the platform, they are back here as well, and it says so.
  await withAdmin(async (sql) => {
    await sql`
      UPDATE sessions SET created_at = created_at - interval '20 minutes'
      WHERE user_id = ${creator.userId}
    `;
  });
  await page.reload();
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await page.waitForURL(`${e2eState().twitchOrigin}/oauth2/authorize?**`);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL((url) => url.pathname === NEW_ADDRESS);
  await expect(banner(page, /Twitch sign-in was cancelled/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible();
  await page.context().close();
});

test('a link that cannot change anything says why and what to do', async ({ browser, page }) => {
  const creator = await newCreator();
  await stopMail(creator.email, 'bounce');
  const other = await newCreator();
  const fresh = () => `works.${randomInt(1e9)}@example.com`;
  const theirs = await dashboardOf(browser, creator, { viewport: DESKTOP });
  const states: [string, string, string][] = [
    [await askedLink(creator.creatorId, fresh(), 25), 'This link has expired.', 'Send a new link'],
    [
      await askedLink(creator.creatorId, other.email),
      'Another account has that address.',
      'Use a different address',
    ],
    [
      await askedLink(other.creatorId, fresh()),
      'This link is for another account.',
      'Sign in to that account',
    ],
    [`${NEW_ADDRESS}?t=1.cut-short`, 'This link doesn’t work.', 'Go to Settings'],
  ];
  for (const [link, title, action] of states) {
    await theirs.goto(link);
    await expect(heading(theirs)).toHaveText(title);
    await expect(theirs.locator('main').getByRole('link', { name: action })).toBeVisible();
    await expect(theirs.locator('main').getByRole('button')).toHaveCount(0);
    await expectNoAxeViolations(theirs);
  }

  // Opened in another browser, it asks who they are and shows no address.
  const email = fresh();
  await page.goto(await askedLink(creator.creatorId, email));
  await expect(heading(page)).toHaveText('Sign in to finish');
  await expect(page.getByText(email)).toHaveCount(0);
  await theirs.context().close();
});
