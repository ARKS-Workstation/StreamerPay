import { randomUUID } from 'node:crypto';

import { expect, test, type Browser, type Page, type Route } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { newCreator } from './support/creator';
import { signedIn, withAdmin } from './support/db';
import { codeField, giveCopy, startGame, typeCode } from './support/game';
import { googlePerson, throughGoogle, throughTwitch, twitchPerson } from './support/sign-up';

/**
 * `/activate` (plan 8.2, design 7.2, 7.3, M3a.11) end to end: a person signs in, types the code from
 * their game's screen, sees which device is asking, and approves it or not, with every answer the
 * page can give on the way.
 */

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
/** A new step says so to a screen reader: the focus is on its heading. */
async function onStep(page: Page, title: string): Promise<void> {
  await expect(heading(page)).toHaveText(title);
  await expect(heading(page)).toBeFocused();
}
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();

/** Someone with an account and nothing else, such as a reviewer. */
async function newPerson(): Promise<{ userId: string; email: string }> {
  const email = `${randomUUID()}@example.test`;
  const [user] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `,
  );
  return { userId: user?.id ?? '', email };
}

/** `/activate`, open for someone who is signed in. */
async function opened(
  browser: Browser,
  userId: string,
  options: Parameters<typeof signedIn>[3] = {},
): Promise<Page> {
  const context = await signedIn(browser, userId, 'twitch', { viewport: DESKTOP, ...options });
  const page = await context.newPage();
  await page.goto('/activate');
  await expect(codeField(page)).toBeFocused();
  return page;
}

test('a creator signs in, types the code and approves their device', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const maya = await newCreator();
  await giveCopy(maya.userId);
  const [channel] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      SELECT platform_channel_id AS id FROM channels WHERE creator_id = ${maya.creatorId}
    `,
  );
  const game = await startGame('Maya’s PC');
  const addresses: string[] = [];
  page.on('request', (request) => addresses.push(request.url()));

  await page.goto('/activate');
  await expect(heading(page)).toHaveText('Activate your game');
  await expect(codeField(page)).toHaveCount(0);
  await expectNoAxeViolations(page);
  await throughTwitch(page, { id: channel?.id ?? '', login: maya.handle, email: maya.email });
  await page.waitForURL((url) => url.pathname === '/activate');

  // The field is ready, as large as the design has it (mono-xl), and writes the code as the game
  // does.
  await expect(codeField(page)).toBeFocused();
  await expect(codeField(page)).toHaveCSS('font-size', '32px');
  await expectNoAxeViolations(page);
  await typeCode(page, game.code.toLowerCase().slice(0, 7));
  await expect(codeField(page)).toHaveValue(`${game.code.slice(0, 4)}-${game.code.slice(4, 7)}`);
  await typeCode(page, game.code.toLowerCase().slice(7));

  await onStep(page, 'Is this you?');
  const facts = page.getByRole('term');
  await expect(facts).toHaveText(['Game', 'Platform', 'Device']);
  await expect(page.getByRole('definition')).toHaveText(['Horror game', 'Windows', 'Maya’s PC']);
  await expectNoAxeViolations(page);
  expect(await game.hears()).toBe('pending');

  await press(page, 'Approve this device');
  await onStep(page, 'Approved');
  await expect(
    page.getByText('Head back to your game, it’ll pick this up in a few seconds.'),
  ).toBeVisible();
  await expectNoAxeViolations(page);
  expect(await game.hears()).toBe('approved');
  // The code was in no address: not in a log, nor in the browser's history.
  expect(addresses.filter((url) => url.toUpperCase().includes(game.code.slice(4)))).toEqual([]);
});

test('takes a pasted code, and turns down a device that is not theirs', async ({ browser }) => {
  const maya = await newCreator();
  await giveCopy(maya.userId);
  const page = await opened(browser, maya.userId, {
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const game = await startGame('Someone else’s PC');
  await page.evaluate(
    (text) => navigator.clipboard.writeText(text),
    ` ${game.code.slice(0, 4)}-${game.code.slice(4)}\n`,
  );
  await page.keyboard.press('ControlOrMeta+v');
  await onStep(page, 'Is this you?');
  await press(page, 'That’s not me');
  await onStep(page, 'Turned down');
  await expectNoAxeViolations(page);
  expect(await game.hears()).toBe('denied');

  await press(page, 'Type another code');
  await expect(codeField(page)).toBeFocused();
  await expect(codeField(page)).toHaveValue('');
  await page.context().close();
});

test('a wrong code shakes and stays, and an expired one goes', async ({ browser }) => {
  const maya = await newCreator();
  await giveCopy(maya.userId);
  const page = await opened(browser, maya.userId, { viewport: PHONE });
  await expect(codeField(page)).toHaveCSS('font-size', '28px');
  const error = page.locator('main form').getByText(/^That code/);
  await typeCode(page, 'WDJBMJH7');
  await expect(error).toHaveText(
    'That code didn’t match. Check the code on your game screen and try again.',
  );
  await expect(codeField(page)).toHaveValue('WDJB-MJH7');
  await expect(codeField(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(codeField(page)).toHaveClass(/sp-shake/);
  await expect(page.getByRole('alert').filter({ hasText: 'That code didn’t match.' })).toHaveCount(
    1,
  );
  await expectNoAxeViolations(page);

  // The field has the keyboard, and the next code replaces the wrong one.
  await expect(codeField(page)).toBeFocused();
  const old = await startGame('Laptop', { now: new Date(Date.now() - 16 * 60_000) });
  await typeCode(page, old.code);
  await expect(error).toHaveText('That code expired. Your game will show a new one.');
  await expect(codeField(page)).toHaveValue('');
  await expect(codeField(page)).toBeFocused();
  // Nothing on the page is wider than the phone.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.context().close();
});

test('at the device limit, removes one by keyboard and takes its place', async ({ browser }) => {
  const maya = await newCreator();
  const long = 'DESKTOP-WITH-A-NAME-AS-LONG-AS-A-DEVICE-MAY-CHOOSE-FOR-ITSELF';
  await giveCopy(maya.userId, {
    devices: ['Living room', long, 'Old laptop'],
    lastSeen: new Date('2025-09-03T12:00:00Z'),
  });
  const page = await opened(browser, maya.userId, { viewport: PHONE, locale: 'en-US' });
  const game = await startGame('New PC');
  await typeCode(page, game.code);
  await onStep(page, 'Is this you?');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Approve this device' })).toBeFocused();
  await page.keyboard.press('Enter');

  await onStep(page, 'You’re on 3 devices already');
  await expect(page.getByText('Remove one, and New PC takes its place.')).toBeVisible();
  const rows = page.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(2)).toContainText('Old laptop');
  await expect(rows.nth(2)).toContainText('Windows · last online Sep 1, 2025');
  await expectNoAxeViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  expect(await game.hears()).toBe('pending');

  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Remove Old laptop' })).toBeFocused();
  await page.keyboard.press('Enter');
  const confirm = page.getByRole('dialog', { name: 'Remove Old laptop?' });
  await expect(confirm).toContainText('It will need to activate again. New PC takes its place.');
  await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expectNoAxeViolations(page);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');

  await onStep(page, 'Approved');
  await expect(confirm).toHaveCount(0);
  expect(await game.hears()).toBe('approved');
  const devices = await withAdmin(
    (sql) => sql<{ device_name: string }[]>`
      SELECT device_name FROM devices WHERE user_id = ${maya.userId} AND removed_at IS NULL
      ORDER BY device_name
    `,
  );
  expect(devices.map((device) => device.device_name)).toEqual([long, 'Living room', 'New PC']);
  await page.context().close();
});

test('without a copy, leads to the account that has one, whoever it is', async ({ browser }) => {
  const reviewer = await newPerson();
  await giveCopy(reviewer.userId, { kind: 'review' });
  const nobody = await newPerson();
  const page = await opened(browser, nobody.userId);
  const game = await startGame('Office PC');
  await typeCode(page, game.code);
  await press(page, 'Approve this device');
  await onStep(page, 'This account doesn’t have Horror game');
  await expectNoAxeViolations(page);
  expect(await game.hears()).toBe('pending');

  await press(page, 'Use another account');
  await onStep(page, 'Use another account');
  await throughGoogle(page, { sub: googlePerson().sub, email: reviewer.email });
  await page.waitForURL((url) => url.pathname === '/activate');
  await typeCode(page, game.code);
  await press(page, 'Approve this device');
  await onStep(page, 'Approved');
  expect(await game.hears()).toBe('approved');
  await page.context().close();
});

test('leads on in a sign-up that is not finished, and says when a copy is on hold', async ({
  browser,
}) => {
  const halfway = await newPerson();
  await withAdmin(
    (sql) => sql`
      INSERT INTO creators (user_id, handle)
      VALUES (${halfway.userId}, ${`half_${randomUUID().slice(0, 8)}`})
    `,
  );
  const page = await opened(browser, halfway.userId);
  await typeCode(page, (await startGame('PC')).code);
  await press(page, 'Approve this device');
  await onStep(page, 'This account doesn’t have Horror game');
  await page.getByRole('link', { name: 'Finish signing up' }).click();
  await page.waitForURL((url) => url.pathname === '/join/channel');
  await page.context().close();

  const disputed = await newPerson();
  await giveCopy(disputed.userId, { kind: 'review' });
  await withAdmin(
    (sql) => sql`UPDATE entitlements SET status = 'suspended' WHERE user_id = ${disputed.userId}`,
  );
  const other = await opened(browser, disputed.userId);
  await typeCode(other, (await startGame('PC')).code);
  await press(other, 'Approve this device');
  await onStep(other, 'Your copy is on hold');
  await expect(other.getByRole('link', { name: 'Go to your library' })).toHaveAttribute(
    'href',
    '/library',
  );
  await expectNoAxeViolations(other);
  await other.context().close();
});

test('gives nobody an account: a stranger hears it and can choose another', async ({ page }) => {
  await page.goto('/activate');
  const stranger = twitchPerson();
  await throughTwitch(page, stranger);
  await page.waitForURL((url) => url.pathname === '/activate');
  await expect(
    page.getByText(
      'No StreamerPay account uses this Twitch account. Sign in with the one that has your game.',
    ),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in with Google' })).toBeVisible();
  await expectNoAxeViolations(page);
  const made = await withAdmin(
    (sql) => sql`SELECT 1 FROM users WHERE email_normalized = ${stranger.email}`,
  );
  expect(made).toHaveLength(0);
});

test('too many tries, a lost connection and an ended sign-in each say so', async ({ browser }) => {
  const maya = await newCreator();
  await giveCopy(maya.userId);
  const page = await opened(browser, maya.userId, { viewport: PHONE });
  const says = (words: string) =>
    expect(page.getByRole('alert').filter({ hasText: words }).first()).toBeAttached();
  // One route for them all, answering in turn (see channel-check.e2e.ts).
  const answers: ((route: Route) => Promise<void>)[] = [
    (route) =>
      route.fulfill({ status: 429, json: { status: 'rate_limited', retryAfterSeconds: 60 } }),
    (route) =>
      route.fulfill({ status: 429, json: { status: 'rate_limited', retryAfterSeconds: 840 } }),
    (route) => route.abort(),
  ];
  await page.route('**/activate/find', (route) => {
    const answer = answers.shift();
    return answer ? answer(route) : route.continue();
  });
  const game = await startGame('PC');
  await typeCode(page, game.code);
  await says('Too many tries. Wait a minute, then try again.');
  // The code is still there: "Continue" sends it again.
  await press(page, 'Continue');
  await says('Too many tries. Wait 14 minutes, then try again.');
  await press(page, 'Continue');
  await says('Can’t reach StreamerPay. Check your connection, then try again.');
  await press(page, 'Continue');
  await onStep(page, 'Is this you?');

  await page.route('**/activate/approve', (route) => route.abort());
  await press(page, 'Approve this device');
  await says('Can’t reach StreamerPay.');
  await expect(heading(page)).toHaveText('Is this you?');
  await expectNoAxeViolations(page);
  await page.unroute('**/activate/approve');
  await page.context().clearCookies();
  await press(page, 'Approve this device');
  await expect(page.getByRole('button', { name: 'Sign in with Twitch' })).toBeVisible();
  expect(await game.hears()).toBe('pending');
  await page.context().close();
});

test('with reduced motion, says the same and moves nothing', async ({ browser }) => {
  const maya = await newCreator();
  await giveCopy(maya.userId);
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    const page = await opened(browser, maya.userId, { reducedMotion });
    // Each animation that starts, if it moves or scales what it plays on.
    await page.evaluate(() => {
      const moved: string[] = [];
      Object.assign(window, { moved });
      document.addEventListener('animationstart', ({ target, animationName }) => {
        for (const animation of (target as Element).getAnimations()) {
          const now = animation.currentTime;
          for (const part of [0, 0.25, 0.75]) {
            animation.currentTime = part * Number(animation.effect?.getTiming().duration);
            const { transform } = getComputedStyle(target as Element);
            if (!['none', 'matrix(1, 0, 0, 1, 0, 0)'].includes(transform)) {
              moved.push(animationName);
            }
          }
          animation.currentTime = now;
        }
      });
    });
    const moved = () =>
      page.evaluate(() => [...new Set((window as unknown as { moved: string[] }).moved)]);
    await typeCode(page, 'WDJBMJH7');
    await expect(codeField(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(codeField(page)).toBeFocused();
    if (reducedMotion === 'no-preference') await expect.poll(moved).toEqual(['sp-shake']);
    await typeCode(page, (await startGame('PC')).code);
    await press(page, 'Approve this device');
    await onStep(page, 'Approved');
    if (reducedMotion === 'reduce') expect(await moved()).toEqual([]);
    else await expect.poll(moved).toEqual(['sp-shake', 'sp-check-in']);
    await page.context().close();
  }
});

test('sent before the page’s scripts run, a code is in no address and breaks nothing', async ({
  browser,
}) => {
  const maya = await newCreator();
  const context = await signedIn(browser, maya.userId, 'twitch', {
    viewport: PHONE,
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  await page.goto('/activate');
  await codeField(page).fill('WDJB-MJHT');
  const sent = page.waitForResponse((response) => response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Continue' }).click();
  expect((await sent).status()).toBe(200);
  // The page as it was, to type the code again.
  await expect(heading(page)).toHaveText('Activate your game');
  await expect(codeField(page)).toHaveValue('');
  expect(page.url()).toMatch(/\/activate$/);
  await context.close();
});

test('its requests answer only someone signed in, from our own page', async ({ page }) => {
  await page.goto('/activate');
  const refused = await page.evaluate(() =>
    Promise.all(
      ['find', 'approve', 'deny', 'remove'].map(async (path) => {
        const response = await fetch(`/activate/${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        return response.status;
      }),
    ),
  );
  expect(refused).toEqual([401, 401, 401, 401]);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
});
