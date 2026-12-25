import { randomInt } from 'node:crypto';

import { expect, test, type Page, type Route } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, signedIn, withAdmin } from './support/db';
import {
  askForCode,
  codeFor,
  emailCodeField,
  emailField,
  onOwnNetwork,
  signInForm,
  wrongCodeFor,
} from './support/email-code';
import { codeField, giveCopy, startGame, typeCode, whileOnSale } from './support/game';
import { CHANGES_GAMES } from './support/tags';

/**
 * Signing in with an email address and the 6-digit code it is sent (plan 6.1 step 2, P5, design 7.2
 * Checkout steps): on `/activate`, and on the way to the payment. The real server, database and job
 * queue, with a stand-in for Cloudflare Turnstile. The email in between is the worker's
 * (`apps/worker/src/sign-in.test.ts`).
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const said = (page: Page) => signInForm(page).getByRole('status');

/** An address nobody else in the checks has. */
const somebody = (name: string) => `${name}.${randomInt(1e9)}@example.com`;

async function addAccount(email: string): Promise<string> {
  const [user] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `,
  );
  return user?.id ?? '';
}

const codesTo = (email: string) =>
  withAdmin(
    (sql) => sql<{ id: string; tries: number; used: boolean; jobs: number }[]>`
      SELECT c.id, c.wrong_tries AS tries, c.used_at IS NOT NULL AS used,
             (SELECT count(*)::int FROM pgboss.job j JOIN messages m
                ON j.data->'payload'->>'messageId' = m.id::text
              WHERE m.sign_in_code_id = c.id AND j.name = 'message-send') AS jobs
      FROM sign_in_codes c WHERE c.email = ${email} ORDER BY c.id
    `,
  );

/** What the page has asked Cloudflare's stand-in for, by path. */
function askedOfCloudflare(page: Page): string[] {
  const asked: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === e2eState().turnstileOrigin) asked.push(url.pathname);
  });
  return asked;
}

test.beforeEach(async ({ context }) => onOwnNetwork(context));

test('a player signs in with the code from their email and activates, by keyboard alone', async ({
  page,
}) => {
  const email = somebody('player');
  await giveCopy(await addAccount(email), { kind: 'review' });
  const asked = askedOfCloudflare(page);
  const addresses: string[] = [];
  page.on('request', (request) => addresses.push(request.url()));
  await page.setViewportSize(DESKTOP);
  await page.goto('/activate');
  await expect(heading(page)).toHaveText('Activate your game');
  await expect(emailField(page)).toHaveAccessibleDescription('The address you bought it with.');
  await expectNoAxeViolations(page);
  // The one primary button, and nothing asked of Cloudflare for somebody who only reads.
  const primary = page.locator('main button[class*="primary"]').filter({ visible: true });
  await expect(primary).toHaveText(['Send me a code']);
  await page.waitForLoadState();
  await page.waitForTimeout(500);
  expect(asked).toEqual([]);

  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(emailField(page)).toBeFocused();
  await expect.poll(() => asked).toEqual(['/turnstile/v0/api.js', '/turnstile/v0/frame']);
  await page.keyboard.type(email);
  await page.keyboard.press('Enter');
  await expect(heading(page)).toHaveText('Check your email');
  await expect(emailCodeField(page)).toBeFocused();
  await expect(signInForm(page)).toContainText(
    `We sent a 6-digit code to ${email}. It works for 10 minutes.`,
  );
  await expect(said(page)).toHaveText(
    `We sent a 6-digit code to ${email}. It works for 10 minutes.`,
  );
  // One field, as large as the design has it, that a phone fills in from the email.
  await expect(emailCodeField(page)).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(emailCodeField(page)).toHaveAttribute('inputmode', 'numeric');
  await expect(emailCodeField(page)).toHaveCSS('font-size', '32px');
  await expect(primary).toHaveText(['Continue']);
  await expectNoAxeViolations(page);
  expect(await codesTo(email)).toMatchObject([{ tries: 0, used: false, jobs: 1 }]);

  // The sixth digit sends it.
  const code = await codeFor(email);
  await page.keyboard.type(code);
  await expect(codeField(page)).toBeFocused();
  expect(new URL(page.url()).search).toBe('');
  const game = await startGame('Office PC');
  await typeCode(page, game.code);
  await expect(heading(page)).toHaveText('Is this you?');
  await button(page, 'Approve this device').press('Enter');
  await expect(heading(page)).toHaveText('Approved');
  expect(await game.hears()).toBe('approved');

  // Neither the email address nor the code was in the address of a page.
  expect(addresses.filter((url) => url.includes(email) || url.includes(`=${code}`))).toEqual([]);
  expect(await codesTo(email)).toMatchObject([{ tries: 0, used: true }]);
});

test('a reload asks for the same code again, and Back for the address', async ({ page }) => {
  const email = somebody('phone');
  await page.setViewportSize(PHONE);
  await page.goto('/activate');
  await askForCode(page, email);
  const [sent] = await codesTo(email);
  expect(new URL(page.url()).search).toBe(`?sent=${sent?.id}`);

  await page.goBack();
  await expect(heading(page)).toHaveText('Activate your game');
  await expect(emailField(page)).toBeFocused();
  await expect(emailField(page)).toHaveValue(email);
  await page.goForward();
  await expect(emailCodeField(page)).toBeFocused();
  await expect(signInForm(page)).toContainText(`We sent a 6-digit code to ${email}.`);

  // As a phone does with a page that was left for the mail app. Whoever opens the address may be
  // somebody else, so it no longer says whose code it is.
  const asked = askedOfCloudflare(page);
  await page.reload();
  await expect(emailCodeField(page)).toBeFocused();
  await expect(signInForm(page)).toContainText(
    'We sent a 6-digit code to your email. It works for 10 minutes.',
  );
  await expect(page.locator('body')).not.toContainText(email);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expect(emailCodeField(page)).toHaveCSS('font-size', '28px');
  await page.keyboard.type(await codeFor(email));
  await expect(codeField(page)).toBeFocused();
  expect(asked).toEqual([]);
  expect(await codesTo(email)).toMatchObject([{ used: true }]);
});

test('a wrong code shakes and says how many tries are left, and the last one ends it', async ({
  page,
}) => {
  const email = somebody('typo');
  await page.goto('/activate');
  await askForCode(page, email);
  const wrong = await wrongCodeFor(email);
  for (const left of ['4 tries', '3 tries', '2 tries', '1 try']) {
    await page.keyboard.type(wrong);
    await expect(emailCodeField(page)).toHaveAccessibleDescription(
      `That code didn’t match. ${left} left.`,
    );
    await expect(emailCodeField(page)).toHaveClass(/sp-shake/);
    // The wrong code is selected, so the next one takes its place.
    await expect(emailCodeField(page)).toBeFocused();
    await expect(said(page)).toHaveText('That code didn’t match.');
  }
  await expectNoAxeViolations(page);
  await page.keyboard.type(wrong);
  await expect(heading(page)).toHaveText('Get a new code');
  await expect(heading(page)).toBeFocused();
  await expect(signInForm(page)).toContainText('That code doesn’t work any more.');
  await expect(emailCodeField(page)).toHaveCount(0);
  await expectNoAxeViolations(page);

  // A new one goes to the same address, which is not asked for again.
  const before = page.url();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Send a new code')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(emailCodeField(page)).toBeFocused();
  await expect(signInForm(page)).toContainText(`We sent a new code to ${email}.`);
  expect(page.url()).not.toBe(before);
  expect(await codesTo(email)).toHaveLength(2);
  await page.keyboard.type(await codeFor(email));
  await expect(codeField(page)).toBeFocused();
});

test('sends a code again on request, or to another address', async ({ page }) => {
  const [first, second] = [somebody('first'), somebody('second')];
  await page.goto('/activate');
  await askForCode(page, first);
  await button(page, 'Send a new code').click();
  await expect(signInForm(page)).toContainText(`We sent a new code to ${first}.`);
  await expect(emailCodeField(page)).toBeFocused();
  expect(await codesTo(first)).toHaveLength(2);

  await button(page, 'Use another email').press('Enter');
  await expect(emailField(page)).toBeFocused();
  await expect(emailField(page)).toHaveValue(first);
  expect(new URL(page.url()).search).toBe('');
  await askForCode(page, second);
  await expect(signInForm(page)).toContainText(`We sent a 6-digit code to ${second}.`);
  await page.keyboard.type(await codeFor(second));
  await expect(codeField(page)).toBeFocused();
});

test('somebody signed in without the game changes to the account that has it', async ({
  browser,
}) => {
  const owner = somebody('owner');
  await giveCopy(await addAccount(owner), { kind: 'review' });
  const context = await signedIn(browser, await addAccount(somebody('other')), 'email_code');
  await onOwnNetwork(context);
  const page = await context.newPage();
  await page.goto('/activate');
  await typeCode(page, (await startGame('PC')).code);
  await button(page, 'Approve this device').click();
  await button(page, 'Use another account').click();
  await expect(heading(page)).toHaveText('Use another account');
  await expect(heading(page)).toBeFocused();
  await expect(button(page, 'Sign in with Twitch')).toBeVisible();
  await expectNoAxeViolations(page);
  await askForCode(page, owner);
  // A reload comes back to this step, and not to the one before it.
  await page.reload();
  await page.keyboard.type(await codeFor(owner));
  await expect(codeField(page)).toBeFocused();
  await typeCode(page, (await startGame('PC')).code);
  await button(page, 'Approve this device').click();
  await expect(heading(page)).toHaveText('Approved');
  await context.close();
});

test.describe('when it does not go through', () => {
  const answer =
    (status: number, body: object) =>
    (route: Route): Promise<void> =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const limited = (seconds: number) =>
    answer(429, { status: 'rate_limited', retryAfterSeconds: seconds });
  const lost = (route: Route): Promise<void> => route.abort('internetdisconnected');
  const cloudflare = (path: string) => `${e2eState().turnstileOrigin}/turnstile/v0/${path}`;

  test('asking for a code says what happened, keeps the address and takes another try', async ({
    page,
  }) => {
    const email = somebody('kept');
    await page.goto('/activate');
    const slip = 'That doesn’t look like an email address. Check it and try again.';
    const cases: [
      address: string,
      arrange: ((route: Route) => Promise<void>) | null,
      says: string,
    ][] = [
      ['nobody.example.com', null, slip],
      ['nobody@example', null, slip],
      [email, limited(60), 'Too many tries. Wait a minute, then try again.'],
      [email, limited(840), 'Too many tries. Wait 14 minutes, then try again.'],
      [email, answer(200, { status: 'bot_check' }), 'Our bot check didn’t pass. Try again.'],
      [
        email,
        answer(200, { status: 'unavailable' }),
        'Something broke on our side. Try again in a minute.',
      ],
      [email, answer(500, {}), 'Something broke on our side. Try again in a minute.'],
      [email, lost, 'That didn’t go through. Check your connection, then try again.'],
    ];
    for (const [address, arrange, says] of cases) {
      await page.unrouteAll({ behavior: 'wait' });
      if (arrange) await page.route('**/sign-in/email', arrange);
      await emailField(page).fill(address);
      await button(page, 'Send me a code').press('Enter');
      await expect(emailField(page)).toHaveAccessibleDescription(says);
      await expect(emailField(page)).toHaveAttribute('aria-invalid', 'true');
      await expect(emailField(page)).toBeFocused();
      await expect(emailField(page)).toHaveValue(address);
      await expect(said(page)).toHaveText(says);
    }
    expect(await codesTo(email)).toEqual([]);
    await page.unrouteAll({ behavior: 'wait' });
    await askForCode(page, email);
    expect(await codesTo(email)).toHaveLength(1);
  });

  test('without Cloudflare’s script, it says which one to allow', async ({ page }) => {
    await page.route(cloudflare('api.js*'), (route) => route.abort());
    await page.goto('/activate');
    await emailField(page).fill(somebody('blocker'));
    await page.keyboard.press('Enter');
    await expect(emailField(page)).toHaveAccessibleDescription(
      'We couldn’t run our bot check. If you block scripts, allow challenges.cloudflare.com, then try again.',
    );
  });

  test('typing a code says what happened and keeps it, and so does asking again', async ({
    page,
  }) => {
    const email = somebody('slow');
    await page.goto('/activate');
    await askForCode(page, email);
    const code = await codeFor(email);
    const unsent = 'That didn’t go through. Check your connection, then try again.';
    const cases: [arrange: (route: Route) => Promise<void>, says: string][] = [
      [limited(840), 'Too many tries. Wait 14 minutes, then try again.'],
      [lost, unsent],
      [answer(500, {}), 'Something broke on our side. Try again in a minute.'],
    ];
    // The sixth digit sends the code: that one is lost before the real answers are let through.
    await page.route('**/sign-in/code', lost);
    await page.keyboard.type(code);
    await expect(emailCodeField(page)).toHaveAccessibleDescription(unsent);
    for (const [arrange, says] of cases) {
      await page.unrouteAll({ behavior: 'wait' });
      await page.route('**/sign-in/code', arrange);
      await button(page, 'Continue').press('Enter');
      await expect(emailCodeField(page)).toHaveAccessibleDescription(says);
      await expect(emailCodeField(page)).toHaveValue(code);
    }
    await page.unrouteAll({ behavior: 'wait' });
    await page.route('**/sign-in/email', limited(600));
    await button(page, 'Send a new code').click();
    await expect(emailCodeField(page)).toHaveAccessibleDescription(
      'Too many tries. Wait 10 minutes, then try again.',
    );
    // An empty field, or half a code, is not sent.
    await emailCodeField(page).fill(code.slice(0, 4));
    await button(page, 'Continue').click();
    await expect(emailCodeField(page)).toHaveAccessibleDescription('Type all six digits.');
    await expect(emailCodeField(page)).toBeFocused();
    expect(await codesTo(email)).toMatchObject([{ tries: 0, used: false }]);
    await emailCodeField(page).fill(code);
    await expect(codeField(page)).toBeFocused();
  });

  test('a code we no longer have leads back to the address', async ({ page }) => {
    const email = somebody('yesterday');
    await page.goto('/activate');
    await askForCode(page, email);
    await page.reload();
    await expect(emailCodeField(page)).toBeFocused();
    await withAdmin((sql) => sql`DELETE FROM sign_in_codes WHERE email = ${email}`);
    await button(page, 'Send a new code').click();
    await expect(heading(page)).toHaveText('Activate your game');
    await expect(emailField(page)).toBeFocused();
    await expect(emailField(page)).toHaveAccessibleDescription(
      'That didn’t go through. Enter your email again.',
    );
    await askForCode(page, email);
  });
});

test('sent once, however often it is pressed, and the button keeps its size', async ({ page }) => {
  const email = somebody('impatient');
  await page.goto('/activate');
  let letGo: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  await page.route('**/sign-in/email', async (route) => {
    await held;
    await route.fallback();
  });
  // Its name changes while it is busy, so it is found by its form.
  const send = page.locator('form[action="/sign-in/email"] button');
  const size = await send.boundingBox();
  await emailField(page).fill(email);
  await page.keyboard.press('Enter');
  await expect(send).toHaveAttribute('aria-busy', 'true');
  expect(await send.boundingBox()).toEqual(size);
  await page.keyboard.press('Enter');
  await send.click({ force: true });
  letGo();
  await expect(emailCodeField(page)).toBeFocused();
  expect(await codesTo(email)).toHaveLength(1);
});

test('without the page’s script, says what it needs and takes the code all the same', async ({
  browser,
}) => {
  const email = somebody('plain');
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: PHONE });
  await onOwnNetwork(context);
  const page = await context.newPage();
  await page.goto('/activate');
  // (Playwright's text search skips what is inside <noscript>.)
  const needs = signInForm(page).locator('noscript p');
  await expect(needs).toBeVisible();
  await expect(needs).toHaveText(
    'Turn on JavaScript to sign in. The form needs it to tell you from a bot.',
  );
  // As on a slow phone, whose script comes later.
  await emailField(page).fill(email);
  await button(page, 'Send me a code').click();
  await page.waitForURL((url) => url.search === '?sent=again');
  await expect(emailField(page)).toHaveAccessibleDescription(
    'That didn’t go through. Enter your email again.',
  );
  expect(await codesTo(email)).toEqual([]);

  const other = await browser.newContext({ viewport: PHONE });
  await onOwnNetwork(other);
  const withScript = await other.newPage();
  await withScript.goto('/activate');
  await askForCode(withScript, email);
  await page.goto(withScript.url());
  await other.close();
  await emailCodeField(page).fill(await wrongCodeFor(email));
  await button(page, 'Continue').click();
  await page.waitForURL((url) => url.searchParams.get('wrong') === '1');
  await expect(emailCodeField(page)).toHaveAccessibleDescription('That code didn’t match.');
  await emailCodeField(page).fill(await codeFor(email));
  await button(page, 'Continue').click();
  await page.waitForURL((url) => url.pathname === '/activate' && url.search === '');
  await expect(codeField(page)).toBeVisible();
  await context.close();
});

test(
  'a new buyer signs in on the way to the payment, which makes their account',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    const email = somebody('buyer');
    await page.setViewportSize(DESKTOP);
    await whileOnSale('horror', async () => {
      await page.goto('/games/horror?code=MAYA&s=video-1');
      const opened = await page.goto('/checkout/horror');
      expect(opened?.headers()['content-security-policy']).toContain(e2eState().turnstileOrigin);
      await expect(page).toHaveTitle('Buy Horror game · StreamerPay');
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
      await expect(signInForm(page)).toContainText('Step 1 of 3');
      await expect(heading(page)).toHaveText('What’s your email?');
      const order = page.getByRole('complementary', { name: 'Your order' });
      await expect(order).toContainText('Horror game');
      await expect(order.locator('[data-price]')).toHaveText('$26.99');
      await expect(order.locator('[data-list-price]')).toContainText('$29.99');
      await expect(order).toContainText('Code MAYA · 10% off');
      await expectNoAxeViolations(page);

      await askForCode(page, email);
      await expect(signInForm(page)).toContainText('Step 2 of 3');
      await expectNoAxeViolations(page);
      const made = () =>
        withAdmin((sql) => sql`SELECT 1 FROM users WHERE email_normalized = ${email}`);
      expect(await made()).toHaveLength(0);
      const answered = page.waitForResponse(
        (response) =>
          response.request().isNavigationRequest() && response.url().endsWith('/checkout/horror'),
      );
      await page.keyboard.type(await codeFor(email));
      // The page has no form for the bot check any more, and neither does its policy.
      expect((await answered).headers()['content-security-policy']).not.toContain(
        e2eState().turnstileOrigin,
      );
      expect(await made()).toHaveLength(1);
      const last = page.locator('[data-checkout-step]');
      await expect(last).toContainText('Step 3 of 3');
      await expect(last).toContainText(`Nothing was charged. You’re signed in as ${email}.`);
      await expect(order).toContainText('Code MAYA · 10% off');
      await expectNoAxeViolations(page);

      // Not theirs, or not the one they want: they are signed out, and the code stays.
      await button(page, 'Use another email').press('Enter');
      await expect(signInForm(page)).toContainText('Step 1 of 3');
      await expect(order).toContainText('Code MAYA · 10% off');
      expect(await page.evaluate(() => document.cookie)).not.toContain('sp_session');
    });

    // What is not sold has no checkout.
    await page.goto('/checkout/horror');
    expect(new URL(page.url()).pathname).toBe('/games/horror');
    expect((await page.goto('/checkout/nope'))?.status()).toBe(404);
  },
);
