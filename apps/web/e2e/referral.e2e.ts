import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { newCreator, newInviter, type E2eCreator } from './support/creator';
import { E2E_PORT, e2eState, signedIn, withAdmin } from './support/db';
import { googlePerson, throughGoogle, throughTwitch, twitchPerson } from './support/sign-up';

/**
 * An invite link (`/join?ref=CODE`, plan 12.1, T17, T49, design 7.3, Creator Terms 36.6 to 36.9) in
 * a browser, through the stand-ins for Twitch and Google. The page says who invited them and that
 * it costs them nothing, signing in from there confirms it, and the referral is written with the
 * new account. No cookie remembers any of it, a link that skips the page leads to it first, and
 * nothing about an invite ever stops a sign-up.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const onPath = (path: string) => (url: URL) => url.pathname === path;
const line = (page: Page) => page.locator('[data-referred]');
const carried = (page: Page) => page.locator('main form input[name="ref"]');
const says = ({ handle }: Pick<E2eCreator, 'handle'>) =>
  `Referred by ${handle}. Their share is paid by StreamerPay and doesn’t reduce your earnings.`;

/** Who invited the person behind a platform account, and whether that came with the account. */
const invitedBy = (subject: string) =>
  withAdmin(async (sql) => {
    const [row] = await sql<
      { inviter: string | null; via: string | null; atOnce: boolean | null }[]
    >`
      SELECT r.referrer_creator_id AS inviter, r.captured_via AS via,
             r.locked_at = c.created_at AS "atOnce"
      FROM oauth_identities i JOIN creators c ON c.user_id = i.user_id
      LEFT JOIN referrals r ON r.referred_creator_id = c.id
      WHERE i.provider_subject = ${subject}
    `;
    return row && { ...row };
  });
const written = ({ creatorId }: E2eCreator) => ({
  inviter: creatorId,
  via: 'invite_link',
  atOnce: true,
});
const NOBODY = { inviter: null, via: null, atOnce: null };

test('says who invited them, and signing up with Twitch from there records it, with no cookie', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const maya = await newInviter();
  const address = `/join?ref=${maya.code.toLowerCase()}`;
  const served = await page.request.get(address);
  expect(served.headersArray().filter(({ name }) => /^set-cookie$/i.test(name))).toEqual([]);

  await page.goto(address);
  await expect(line(page).locator('p').first()).toHaveText(says(maya));
  await expect(line(page)).toContainText('Sign in to confirm, or join without a referral.');
  // The form that confirms it is called by it, for somebody who hears the page.
  await expect(page.getByRole('form', { name: says(maya) }).getByRole('button')).toHaveCount(2);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
  expect(await page.context().cookies()).toEqual([]);

  const who = twitchPerson();
  await throughTwitch(page, who, async () => {
    // On the way: the cookie of every sign-in, which says nothing, and an address that is sealed.
    const cookies = await page.context().cookies();
    expect(cookies.map(({ name }) => name)).toEqual(['__Host-sp_sign_in']);
    for (const secret of [maya.code, maya.creatorId]) {
      expect(`${page.url()} ${cookies[0]?.value}`.toLowerCase()).not.toContain(
        secret.toLowerCase(),
      );
    }
  });
  await page.waitForURL(onPath('/join/terms'));
  expect(await invitedBy(who.id)).toEqual(written(maya));

  // Said once more where they agree, from when on it counts, and nowhere after that.
  await expect(line(page)).toHaveText(says(maya));
  await expectNoAxeViolations(page);
  await page.getByRole('button', { name: 'I agree' }).click();
  await page.waitForURL(onPath('/dashboard'));
  await expect(page.getByText(maya.handle)).toHaveCount(0);
});

test('signing up with Google records it too, and a wrong turn on the way keeps it', async ({
  page,
}) => {
  const maya = await newInviter();
  await page.goto(`/join?ref=${maya.code}`);
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await page.waitForURL(`${e2eState().googleOrigin}/**`);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL(onPath('/join'));
  await expect(page.getByRole('status')).toContainText('Google sign-in was cancelled');
  await expect(line(page)).toContainText(says(maya));
  const who = googlePerson();
  await throughGoogle(page, who);
  await page.waitForURL(onPath('/join/channel'));
  expect(await invitedBy(who.sub)).toEqual(written(maya));
});

test('“join without a referral” leaves it behind for good, and keeps the email’s token', async ({
  page,
}) => {
  const maya = await newInviter();
  const { token } = e2eState().joinLinks.canceller;
  const kept = `/join?t=${encodeURIComponent(token)}`;
  await page.goto(`${kept}&ref=${maya.code}`);
  const without = page.getByRole('link', { name: 'join without a referral' });
  await expect(without).toHaveAttribute('href', kept);

  await page.goto(`/join?ref=${maya.code}`);
  await without.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/join$/);
  await expect(line(page)).toHaveCount(0);
  await expect(carried(page)).toHaveCount(0);
  const who = twitchPerson();
  await throughTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  await expect(line(page)).toHaveCount(0);
  expect(await invitedBy(who.id)).toEqual(NOBODY);
});

test('a link that skips the page leads to it first, from another site and typed in', async ({
  page,
}) => {
  const maya = await newInviter();
  for (const path of [
    `/auth/twitch?ref=${maya.code}`,
    `/auth/google?ref=${maya.code}`,
    `/join/go?provider=twitch&ref=${maya.code}`,
  ]) {
    await page.route('https://elsewhere.example/', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<a href="http://localhost:${E2E_PORT}${path}">A free game</a>`,
      }),
    );
    await page.goto('https://elsewhere.example/');
    await page.getByRole('link', { name: 'A free game' }).click();
    for (const how of ['from another site', 'typed in']) {
      await page.waitForURL(onPath('/join'));
      expect(new URL(page.url()).search, `${path} ${how}`).toBe(`?ref=${maya.code}`);
      await expect(line(page)).toContainText(says(maya));
      expect(await page.context().cookies()).toEqual([]);
      await page.goto(path);
    }
  }
});

test('a creator who has an account cannot be referred, and signs in as ever', async ({
  page,
  browser,
}) => {
  const maya = await newInviter();
  const who = twitchPerson();
  await page.goto('/join');
  await throughTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  // Signed in, the page does not offer it.
  await page.goto(`/join?ref=${maya.code}`);
  await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible();
  await expect(line(page)).toHaveCount(0);
  await expect(carried(page)).toHaveCount(0);

  // In a browser that does not know them, it is offered and nothing is written.
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(`/join?ref=${maya.code}`);
  await expect(line(stranger)).toContainText(says(maya));
  await throughTwitch(stranger, who);
  await stranger.waitForURL(onPath('/join/terms'));
  await expect(line(stranger)).toHaveCount(0);
  expect(await invitedBy(who.id)).toEqual(NOBODY);
  await stranger.context().close();

  // Nor does their own link refer the inviter to themselves.
  const own = await signedIn(browser, maya.userId, 'twitch');
  const mine = await own.newPage();
  await mine.goto(`/join?ref=${maya.code}`);
  await expect(line(mine)).toHaveCount(0);
  await own.close();
});

test('a link that does not work says nothing, and stops nobody', async ({ page }) => {
  const locked = await newCreator();
  for (const code of ['NOBODY_HAS_THIS', locked.code]) {
    await page.goto(`/join?ref=${code}`);
    await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible();
    await expect(line(page)).toHaveCount(0);
    await expect(carried(page)).toHaveCount(0);
  }
  const who = twitchPerson();
  await throughTwitch(page, who);
  await page.waitForURL(onPath('/join/terms'));
  expect(await invitedBy(who.id)).toEqual(NOBODY);
});

for (const theme of ['dark', 'light'] as const) {
  test(`fits the longest name on the smallest phone, with no accessibility violations (axe, ${theme})`, async ({
    browser,
  }) => {
    // YouTube allows a hundred characters, with or without a space.
    const name = theme === 'dark' ? 'W'.repeat(100) : 'Maya And Her Friends Play '.repeat(4).trim();
    const maya = await newInviter();
    await withAdmin(
      (sql) => sql`UPDATE channels SET display_name = ${name} WHERE creator_id = ${maya.creatorId}`,
    );
    const context = await browser.newContext({ viewport: PHONE });
    await context.addCookies([{ name: 'sp_theme', value: theme, domain: 'localhost', path: '/' }]);
    const page = await context.newPage();
    await page.goto(`/join?ref=${maya.code}`);
    await expect(line(page)).toContainText(says({ handle: name }));
    for (const width of [PHONE.width, 320]) {
      await page.setViewportSize({ ...PHONE, width });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        `${width}px`,
      ).toBeLessThanOrEqual(0);
    }
    await expectNoAxeViolations(page);
    await context.close();
  });
}
