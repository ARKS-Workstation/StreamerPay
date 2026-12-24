import { expect, test, type Page, type Route } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import {
  googlePerson,
  newChannel,
  onYouTube,
  signInWithGoogle,
  signInWithTwitch,
  twitchPerson,
} from './support/sign-up';

/**
 * The YouTube channel check (plan 9.1, T35, design 7.3, M1a.26) end to end, against the local
 * stand-ins for Google and the YouTube Data API: a creator signs in with Google, pastes their
 * channel's link, puts the code in its description, and is verified, with every answer the page
 * can give on the way. Someone who came from Twitch adds their YouTube channel the same way, now or
 * later from Settings.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 1000 };

/** Signs a new creator in with Google, which leaves them at the check. Returns their Google ID. */
async function signedIn(page: Page): Promise<string> {
  const who = googlePerson();
  await signInWithGoogle(page, who);
  await page.waitForURL((url) => url.pathname === '/join/channel');
  return who.sub;
}

const field = (page: Page) => page.getByLabel('Paste your channel link');
const find = async (page: Page, link: string) => {
  await field(page).fill(link);
  await page.getByRole('button', { name: 'Find my channel' }).click();
};
const heading = (page: Page) => page.getByRole('heading', { level: 1 });

test('proves a channel: link, code in the description, verified, and a code of their own', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const mine = newChannel({ title: 'Maya on Tuesdays' });
  await onYouTube(mine);
  const sub = await signedIn(page);
  await expect(heading(page)).toHaveText('Which YouTube channel is yours?');
  await expectNoAxeViolations(page);

  await find(page, `https://m.youtube.com/@${mine.handle}?si=abc`);
  await expect(heading(page)).toHaveText('Add this code to your channel');
  // A new step says so to a screen reader: the focus is on its heading.
  await expect(heading(page)).toBeFocused();
  await expect(page.getByText('Maya on Tuesdays', { exact: true })).toBeVisible();
  await expect(page.getByText(`@${mine.handle}`, { exact: true })).toBeVisible();
  // The picture comes from our own address; the browser never calls YouTube.
  const picture = page.locator('[data-avatar="image"] img');
  await expect(picture).toHaveAttribute('src', /^\/join\/channel\/avatar\?check=/);
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(96);
  const code = (await page.locator('[data-code-chip]').getAttribute('data-code-chip')) ?? '';
  expect(code).toMatch(/^SP-[A-Z2-9]{4}$/);
  await expectNoAxeViolations(page);

  // Not there yet: nothing is lost, and the page says to try again.
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'We don’t see it yet.' })).toHaveText(
    'We don’t see it yet. YouTube can take a minute to update. Try again.',
  );
  // Leaving and coming back finds the same code.
  await page.reload();
  await expect(page.locator('[data-code-chip]')).toHaveAttribute('data-code-chip', code);

  await onYouTube({ ...mine, description: `${mine.description}\n\n${code}` });
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(heading(page)).toHaveText('Channel verified');
  await expect(heading(page)).toBeFocused();
  await expect(page.getByText('You can remove the code now.')).toBeVisible();
  await expectNoAxeViolations(page);

  const row = await withAdmin(async (sql) => {
    const [found] = await sql`
      SELECT c.handle, ch.platform_channel_id, ch.verified_via, cc.code, cc.is_primary,
             (SELECT count(*)::int FROM channel_checks k WHERE k.creator_id = c.id) AS checks
      FROM oauth_identities i JOIN creators c ON c.user_id = i.user_id
      JOIN channels ch ON ch.creator_id = c.id JOIN creator_codes cc ON cc.creator_id = c.id
      WHERE i.provider_subject = ${sub}
    `;
    return found;
  });
  expect(row).toEqual({
    handle: mine.handle,
    platform_channel_id: mine.id,
    verified_via: 'description_code',
    code: mine.handle.toUpperCase(),
    is_primary: true,
    checks: 0,
  });

  // The check is over: its page goes on to the terms (`terms.e2e.ts`), and so does a reload of it.
  await page.getByRole('link', { name: 'Continue' }).click();
  await page.waitForURL((url) => url.pathname === '/join/terms');
  await page.goto('/join/channel');
  await page.waitForURL((url) => url.pathname === '/join/terms');
});

test('a creator from Twitch leaves it for later, then connects their channel in Settings', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const onPath = (path: string) => (url: URL) => url.pathname === path;
  const signOut = async () => {
    await page.goto('/dashboard/settings');
    await page.locator('main').getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.waitForURL(onPath('/'));
  };
  const twitch = twitchPerson();
  await signInWithTwitch(page, twitch);
  await page.waitForURL(onPath('/join/terms'));
  await page.getByRole('button', { name: 'I agree' }).click();
  await page.waitForURL(onPath('/dashboard'));

  // The same person with Google, by their address: asked for their channel the first time only.
  await signOut();
  const google = { ...googlePerson(), email: twitch.email };
  await signInWithGoogle(page, google);
  await page.waitForURL(onPath('/join/channel'));
  await expect(page.getByText('You can also do this later, in Settings.')).toBeVisible();
  await expect(page.getByText('Wrong account?')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.getByRole('link', { name: 'Not now' }).click();
  await page.waitForURL(onPath('/dashboard'));
  await signOut();
  await signInWithGoogle(page, google);
  await page.waitForURL(onPath('/dashboard'));

  const mine = newChannel({ title: 'Maya on Tuesdays' });
  await onYouTube(mine);
  await page.goto('/dashboard/settings');
  const channels = page.locator('[data-channels]').getByRole('listitem');
  await expect(channels).toHaveText([`Twitch: ${twitch.login}`]);
  await page.getByRole('link', { name: 'Connect your YouTube channel' }).click();
  await page.waitForURL(onPath('/join/channel'));
  await find(page, `youtube.com/@${mine.handle}`);
  const code = (await page.locator('[data-code-chip]').getAttribute('data-code-chip')) ?? '';
  await onYouTube({ ...mine, description: code });
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(heading(page)).toHaveText('Channel verified');
  await page.getByRole('link', { name: 'Continue' }).click();
  await page.waitForURL(onPath('/dashboard'));
  // The code they had is still theirs, and Settings has both channels.
  await expect(page.locator('main [data-code-chip]').first()).toHaveAttribute(
    'data-code-chip',
    twitch.login.toUpperCase(),
  );
  await page.goto('/dashboard/settings');
  await expect(channels).toHaveText([`Twitch: ${twitch.login}`, `YouTube: ${mine.title}`]);
  await expect(page.getByRole('link', { name: 'Connect your YouTube channel' })).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.goto('/join/channel');
  await page.waitForURL(onPath('/dashboard'));
});

test('a check started again in another tab gives this one its new code', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const mine = newChannel();
  await onYouTube(mine);
  await signedIn(page);
  await find(page, `youtube.com/@${mine.handle}`);
  const chip = (on: Page) => on.locator('[data-code-chip]');
  const old = (await chip(page).getAttribute('data-code-chip')) ?? '';

  const other = await page.context().newPage();
  await other.goto('/join/channel');
  await expect(chip(other)).toHaveAttribute('data-code-chip', old);
  await other.getByRole('button', { name: 'Not your channel?' }).click();
  await find(other, `youtube.com/@${mine.handle}`);
  await expect(heading(other)).toHaveText('Add this code to your channel');
  const now = (await chip(other).getAttribute('data-code-chip')) ?? '';
  expect(now).not.toBe(old);

  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Your code has changed.' })).toHaveText(
    'Your code has changed. Put this one in your description, then press Check now.',
  );
  await expect(chip(page)).toHaveAttribute('data-code-chip', now);
  await onYouTube({ ...mine, description: now });
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(heading(page)).toHaveText('Channel verified');
});

test('keeps what was typed and says what went wrong with a link', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await signedIn(page);
  const notFound = 'We couldn’t find that channel. Paste the link from your channel page.';
  await find(page, 'youtube.com/@nobody.by.this.name');
  await expect(page.locator('main form').getByText(notFound)).toBeVisible();
  await expect(field(page)).toHaveValue('youtube.com/@nobody.by.this.name');
  await expect(field(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page)).toBeFocused();
  await expectNoAxeViolations(page);
  // A link to something else entirely, and none at all. The words are the same as before, so wait
  // for this answer itself: a press while the button is still working does nothing.
  const answered = page.waitForResponse('**/join/channel/find');
  await find(page, 'https://twitch.tv/maya');
  await answered;
  await expect(page.getByRole('button', { name: 'Find my channel' })).not.toHaveAttribute(
    'aria-busy',
    'true',
  );
  await expect(page.locator('main form').getByText(notFound)).toBeVisible();
  await field(page).fill('');
  await field(page).press('Enter');
  await expect(
    page.locator('main form').getByText('Paste the link from your channel page.', { exact: true }),
  ).toBeVisible();
  // YouTube refusing (its daily quota) is our problem, not their link's.
  await find(page, 'youtube.com/@quota');
  await expect(
    page.locator('main form').getByText('We can’t reach YouTube right now. Try again in a minute.'),
  ).toBeVisible();
  // Nothing on the page is wider than the phone.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('“Not your channel?” goes back to the first step, on this device and the next visit', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  const theirs = newChannel();
  await onYouTube(theirs);
  await signedIn(page);
  await find(page, `@${theirs.handle}`);
  await page.getByRole('button', { name: 'Not your channel?' }).click();
  await expect(heading(page)).toHaveText('Which YouTube channel is yours?');
  await expect(field(page)).toHaveValue('');
  await page.reload();
  await expect(heading(page)).toHaveText('Which YouTube channel is yours?');
});

test('a channel someone else has proved is refused, with what to do', async ({ page, browser }) => {
  await page.setViewportSize(DESKTOP);
  const wanted = newChannel();
  await onYouTube(wanted);
  await signedIn(page);
  await find(page, `youtube.com/@${wanted.handle}`);
  const code = (await page.locator('[data-code-chip]').getAttribute('data-code-chip')) ?? '';
  await onYouTube({ ...wanted, description: code });
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(heading(page)).toHaveText('Channel verified');

  const other = await browser.newContext();
  const second = await other.newPage();
  await signedIn(second);
  await find(second, `youtube.com/@${wanted.handle}`);
  await expect(
    second
      .locator('main form')
      .getByText('That channel is already on another StreamerPay account.'),
  ).toBeVisible();
  await other.close();
});

test('too many tries, a lost connection and an ended sign-in each say so', async ({ page }) => {
  await page.setViewportSize(PHONE);
  const mine = newChannel();
  await onYouTube(mine);
  await signedIn(page);
  await find(page, `youtube.com/@${mine.handle}`);
  const check = page.getByRole('button', { name: 'Check now' });
  const says = (words: string) =>
    expect(page.getByRole('status').filter({ hasText: words })).toBeVisible();
  // One route for them all, answering in turn: taking a route off and putting the next one on
  // between two presses can let the second press through to the real server.
  const answers: ((route: Route) => Promise<void>)[] = [
    (route) =>
      route.fulfill({ status: 429, json: { status: 'rate_limited', retryAfterSeconds: 60 } }),
    (route) =>
      route.fulfill({ status: 429, json: { status: 'rate_limited', retryAfterSeconds: 1500 } }),
    (route) => route.abort(),
  ];
  await page.route('**/join/channel/check', (route) => {
    const answer = answers.shift();
    return answer ? answer(route) : route.continue();
  });
  await check.click();
  await says('Too many tries. Wait a minute, then try again.');
  await check.click();
  await says('Too many tries. Wait 25 minutes, then try again.');
  await check.click();
  await says('Can’t reach StreamerPay.');
  await expectNoAxeViolations(page);
  await page.context().clearCookies();
  await check.click();
  await page.waitForURL((url) => url.pathname === '/join');
});

test('a visitor is sent to /join, and the check’s addresses answer only a signed-in creator', async ({
  page,
}) => {
  await page.goto('/join/channel');
  await page.waitForURL((url) => url.pathname === '/join');
  const refused = await page.evaluate(async () => {
    const answers = await Promise.all(
      ['find', 'check', 'reset'].map((path) =>
        fetch(`/join/channel/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        }),
      ),
    );
    return [...answers, await fetch('/join/channel/avatar?check=x')].map((r) => r.status);
  });
  expect(refused).toEqual([401, 401, 401, 401]);
});
