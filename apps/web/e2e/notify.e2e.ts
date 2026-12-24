import { randomInt } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator } from './support/creator';
import { e2eState, tablesHolding, withAdmin } from './support/db';
import { linkFor, signupLink, type StoreGame } from './support/notify';
import { E2E_IP_HEADER } from './support/state';
import { CHANGES_GAMES } from './support/tags';

/**
 * The notify-me form and its confirmation page (plan 9.5, T36, T57, design 7.2) in a browser, on
 * the real server, database and job queue, with a stand-in for Cloudflare Turnstile
 * (`support/mock-turnstile.ts`). The email in between is the worker's (`apps/worker/src/notify.test.ts`).
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };

const form = (page: Page) => page.getByRole('form', { name: 'Notify me at launch' });
const field = (page: Page) => page.getByRole('textbox', { name: 'Email' });
const button = (page: Page) => page.getByRole('button', { name: 'Notify me at launch' });
const sent = (page: Page) => page.getByText('Check your inbox to confirm.');
const column = (page: Page) => page.locator('[data-notify-link]');

/** An address nobody else in the checks has. */
const somebody = (name: string) => `${name}.${randomInt(1e9)}@example.com`;

// Each visitor comes from a network of their own, so no check uses up another's limits. Only our
// server is told: with a header added to it, the trailer's request would fail its CORS check.
test.beforeEach(async ({ context }) => {
  const network = `198.51.${randomInt(256)}.${randomInt(256)}`;
  await context.route('**/notify', (route) =>
    route.continue({ headers: { ...route.request().headers(), [E2E_IP_HEADER]: network } }),
  );
});

/** What the lists hold for an address: its game, credit and state, the newest first. */
const signups = (email: string) =>
  withAdmin(
    (sql) => sql<
      {
        id: string;
        game: string;
        code: string | null;
        uncounted: string | null;
        version: number;
        confirmed: boolean;
        messages: number;
        jobs: number;
      }[]
    >`
      SELECT s.id, g.slug AS game, c.code, s.uncounted, s.consent_version AS version,
             s.confirmed_at IS NOT NULL AS confirmed,
             (SELECT count(*)::int FROM messages m WHERE m.notify_signup_id = s.id) AS messages,
             (SELECT count(*)::int FROM pgboss.job j JOIN messages m
                ON j.data->'payload'->>'messageId' = m.id::text
              WHERE m.notify_signup_id = s.id AND j.name = 'message-send') AS jobs
      FROM notify_signups s JOIN games g ON g.id = s.game_id
        LEFT JOIN creator_codes c ON c.id = s.creator_code_id
      WHERE s.email = ${email} ORDER BY s.id DESC
    `,
  );

/** Gives a game this status while `body` runs. */
async function during(status: string, slug: StoreGame, body: () => Promise<void>): Promise<void> {
  const set = (to: string) =>
    withAdmin((sql) => sql`UPDATE games SET status = ${to} WHERE slug = ${slug}`);
  await set(status);
  try {
    await body();
  } finally {
    await set('announced');
  }
}

/** What the page has asked Cloudflare's stand-in for, by path. */
function askedOfCloudflare(page: Page): string[] {
  const asked: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin === e2eState().turnstileOrigin) asked.push(url.pathname);
  });
  return asked;
}

test('a viewer who came by a streamer’s link signs up and confirms, by keyboard alone', async ({
  page,
}) => {
  const email = somebody('viewer');
  const asked = askedOfCloudflare(page);
  await page.setViewportSize(DESKTOP);
  await page.goto('/games/horror?code=MAYA&s=intro');
  await expect(form(page)).toContainText(
    'We’ll email you once, when Horror game launches. Unsubscribe any time.',
  );
  await expect(form(page).getByRole('link', { name: 'Privacy policy' })).toHaveAttribute(
    'href',
    '/privacy',
  );
  // The one primary button of the page, in the place of Buy.
  const primary = page.locator('main button[class*="primary"], main a[class*="primary"]');
  await expect(primary.filter({ visible: true })).toHaveText(['Notify me at launch']);
  // Nothing is asked of Cloudflare for somebody who only reads.
  await page.waitForLoadState();
  await page.waitForTimeout(500);
  expect(asked).toEqual([]);

  await page.getByRole('button', { name: 'Remove code' }).focus();
  await page.keyboard.press('Tab');
  await expect(field(page)).toBeFocused();
  await expect.poll(() => asked).toEqual(['/turnstile/v0/api.js', '/turnstile/v0/frame']);
  await page.keyboard.type(email);
  await page.keyboard.press('Enter');
  await expect(sent(page)).toBeFocused();
  await expect(page.locator('[data-notify="sent"]')).toContainText(
    `We sent a link to ${email}. It works for 24 hours.`,
  );
  await expect(form(page)).toHaveCount(0);

  // One sign-up, waiting, credited to the code in the link, and one email on its way.
  const [signup, ...others] = await signups(email);
  expect(others).toEqual([]);
  expect(signup).toMatchObject({
    game: 'horror',
    code: 'MAYA',
    uncounted: null,
    version: 1,
    confirmed: false,
    messages: 1,
    jobs: 1,
  });

  // Opening the link changes nothing, however often: a mail scanner opens links too.
  const link = await linkFor(signup?.id ?? '');
  for (let i = 0; i < 2; i += 1) {
    const response = await page.goto(link);
    expect(response?.status()).toBe(200);
    await expect(column(page)).toHaveAttribute('data-notify-link', 'waiting');
  }
  await page.request.get(link);
  expect((await signups(email))[0]?.confirmed).toBe(false);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Confirm your email');
  // By which address and for which game, without spelling the address out.
  await expect(column(page)).toContainText(/We’ll email v\S*@example\.com once, when Horror game/);
  await expect(column(page)).not.toContainText(email);

  await page.getByRole('button', { name: 'Confirm' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You’re on the list.');
  expect((await signups(email))[0]?.confirmed).toBe(true);
  // The link goes on saying so, and leads back to the game without counting another visit.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You’re on the list.');
  await expect(page.getByRole('link', { name: 'Back to the game' })).toHaveAttribute(
    'href',
    '/games/horror',
  );
});

test('says the same to an address that is on the list already', async ({ page }) => {
  const email = somebody('listed');
  const link = await signupLink(email, { game: 'cozy' });
  await page.goto(link);
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You’re on the list.');
  const answers: string[] = [];
  page.on('response', async (response) => {
    if (new URL(response.url()).pathname === '/notify') answers.push(await response.text());
  });
  for (const address of [email, somebody('stranger')]) {
    await page.goto('/games/cozy');
    await field(page).fill(address);
    await button(page).click();
    await expect(sent(page)).toBeVisible();
    await expect(page.locator('[data-notify="sent"]')).toContainText(
      `We sent a link to ${address}. It works for 24 hours.`,
    );
  }
  await expect.poll(() => answers).toEqual(['{"status":"sent"}', '{"status":"sent"}']);
});

test('“Use another address” starts again, with a new bot check', async ({ page }) => {
  const [first, second] = [somebody('first'), somebody('second')];
  const asked = askedOfCloudflare(page);
  await page.goto('/games/cozy');
  await field(page).fill(first);
  await button(page).click();
  await expect(sent(page)).toBeVisible();
  await page.getByRole('button', { name: 'Use another address' }).focus();
  await page.keyboard.press('Enter');
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue('');
  await page.keyboard.type(second);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-notify="sent"]')).toContainText(second);
  expect(await signups(second)).toHaveLength(1);
  // The script once; a challenge for each send.
  expect(asked).toEqual(['/turnstile/v0/api.js', '/turnstile/v0/frame', '/turnstile/v0/frame']);
});

test('a token that grew old while the page was open is made again', async ({ page }) => {
  const email = somebody('slow');
  const asked = askedOfCloudflare(page);
  await page.goto('/games/cozy');
  await field(page).fill(email);
  await expect.poll(() => asked.length).toBe(2);
  await page.waitForTimeout(300);
  await page.evaluate(() => window.dispatchEvent(new Event('mock-turnstile-expire')));
  await button(page).click();
  await expect(sent(page)).toBeVisible();
  expect(asked.filter((path) => path.endsWith('/frame'))).toHaveLength(2);
  expect(await signups(email)).toHaveLength(1);
});

test.describe('when it does not go through', () => {
  /** Answers the next sign-ups with this, as the server would. */
  const answer = (page: Page, status: number, body: object) =>
    page.route('**/notify', (route) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }),
    );
  const cloudflare = (path: string) => `${e2eState().turnstileOrigin}/turnstile/v0/${path}`;

  const CASES: readonly {
    name: string;
    arrange: (page: Page) => Promise<unknown>;
    email?: string;
    says: string;
  }[] = [
    {
      name: 'an address with a slip in it',
      arrange: async () => undefined,
      email: 'viewer.example.com',
      says: 'That doesn’t look like an email address. Check it and try again.',
    },
    {
      name: 'an address only our server sees is wrong',
      arrange: async () => undefined,
      email: 'viewer@example',
      says: 'That doesn’t look like an email address. Check it and try again.',
    },
    {
      name: 'too many tries',
      arrange: (page) => answer(page, 429, { status: 'rate_limited', retryAfterSeconds: 41 }),
      says: 'Too many tries. Wait a minute, then try again.',
    },
    {
      name: 'too many from one network in a day',
      arrange: (page) => answer(page, 429, { status: 'rate_limited', retryAfterSeconds: 30_000 }),
      says: 'Too many sign-ups from this network today. Try again tomorrow.',
    },
    {
      name: 'the bot check says no',
      arrange: (page) => answer(page, 200, { status: 'bot_check' }),
      says: 'Our bot check didn’t pass. Try again.',
    },
    {
      name: 'the script is blocked',
      arrange: (page) => page.route(cloudflare('api.js*'), (route) => route.abort()),
      says: 'We couldn’t run our bot check. If you block scripts, allow challenges.cloudflare.com, then try again.',
    },
    {
      name: 'the bot check cannot run',
      arrange: (page) =>
        page.route(cloudflare('frame*'), (route) => {
          const id = new URL(route.request().url()).searchParams.get('id');
          return route.fulfill({
            contentType: 'text/html',
            body: `<script>parent.postMessage({ id: '${id}', error: '300010' }, '*')</script>`,
          });
        }),
      says: 'We couldn’t run our bot check. If you block scripts, allow challenges.cloudflare.com, then try again.',
    },
    {
      name: 'our server cannot ask Cloudflare',
      arrange: (page) => answer(page, 200, { status: 'unavailable' }),
      says: 'Something broke on our side. Try again in a minute.',
    },
    {
      name: 'our server breaks',
      arrange: (page) =>
        page.route('**/notify', (route) => route.fulfill({ status: 500, body: '' })),
      says: 'Something broke on our side. Try again in a minute.',
    },
    {
      name: 'the game launched meanwhile',
      arrange: (page) => answer(page, 200, { status: 'stale' }),
      says: 'This page is out of date. Reload it to see what’s new.',
    },
    {
      name: 'there is no connection',
      arrange: (page) => page.route('**/notify', (route) => route.abort('internetdisconnected')),
      says: 'That didn’t go through. Check your connection, then try again.',
    },
  ];

  for (const { name, arrange, email = somebody('kept'), says } of CASES) {
    test(`${name}: says what happened, keeps what was typed, and takes another try`, async ({
      page,
    }) => {
      await arrange(page);
      await page.goto('/games/cozy');
      await field(page).fill(email);
      await button(page).focus();
      await page.keyboard.press('Enter');
      // Under the field and tied to it, in the danger colour, with the keyboard back in the field.
      await expect(field(page)).toHaveAttribute('aria-invalid', 'true');
      await expect(field(page)).toHaveAccessibleDescription(says);
      await expect(field(page)).toBeFocused();
      await expect(field(page)).toHaveValue(email);
      await expect(form(page).locator('xpath=..').getByRole('status')).toHaveText(says);
      // An error appears at once (6.3).
      const note = form(page).locator('#notify-email-note');
      expect(await note.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
      expect(await signups(email)).toEqual([]);

      // With the trouble over, the same form goes through.
      await page.unrouteAll();
      const right = somebody('second.try');
      await field(page).fill(right);
      await page.keyboard.press('Enter');
      await expect(sent(page)).toBeVisible();
      expect(await signups(right)).toHaveLength(1);
    });
  }
});

test('the button keeps its size and shows the loader while the form is sent, once', async ({
  page,
}) => {
  const email = somebody('patient');
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let posts = 0;
  await page.route('**/notify', async (route) => {
    posts += 1;
    await held;
    await route.continue();
  });
  await page.goto('/games/cozy');
  const before = await button(page).boundingBox();
  await field(page).fill(email);
  await page.keyboard.press('Enter');
  const busy = form(page).locator('button[type="submit"]');
  await expect(busy).toHaveAttribute('aria-busy', 'true');
  expect(await busy.boundingBox()).toEqual(before);
  // Pressing again meanwhile sends nothing twice.
  await page.keyboard.press('Enter');
  await busy.click();
  await expect.poll(() => posts).toBe(1);
  release();
  await expect(sent(page)).toBeVisible();
  expect(await signups(email)).toHaveLength(1);
});

test('a game opened from the home page plays its trailer and takes a sign-up', async ({ page }) => {
  // Both come from elsewhere, which only the page's own policy allows (proxy.ts).
  const refused: string[] = [];
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) refused.push(message.text());
  });
  const email = somebody('from.home');
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await page.locator('#games a[data-game="horror"]').click();
  await expect(page).toHaveURL(/\/games\/horror$/);
  await page.waitForLoadState();
  await page.getByRole('button', { name: 'Play trailer' }).click();
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(0);
  await field(page).fill(email);
  await page.keyboard.press('Enter');
  await expect(sent(page)).toBeVisible();
  expect((await signups(email))[0]).toMatchObject({ code: null, game: 'horror' });
  expect(refused).toEqual([]);
});

test('on a phone the bar leads back to the form', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/games/szr');
  await page.locator('#studio-title').scrollIntoViewIfNeeded();
  const bar = page.locator('[data-game-bar]');
  await expect(bar).toBeVisible();
  await bar.getByRole('link', { name: 'Notify me' }).click();
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toBeInViewport();
  await expect(form(page).getByText('Email', { exact: true })).toBeInViewport();
  await expect(bar).toBeHidden();
  // Signed up, it leads to what has taken the form's place.
  await page.keyboard.type(somebody('thumbs'));
  await page.keyboard.press('Enter');
  await expect(sent(page)).toBeVisible();
  await page.locator('#studio-title').scrollIntoViewIfNeeded();
  await bar.getByRole('link', { name: 'Notify me' }).click();
  await expect(sent(page)).toBeInViewport();
});

test('without scripts it says what it needs, and a form sent anyway comes back', async ({
  browser,
}) => {
  const email = somebody('no.script');
  const context = await browser.newContext({
    javaScriptEnabled: false,
    extraHTTPHeaders: { [E2E_IP_HEADER]: '198.51.100.250' },
  });
  const page = await context.newPage();
  await page.goto('/games/cozy?code=MAYA');
  // (Playwright's text search skips what is inside <noscript>.)
  const needs = page.locator('[data-notify] noscript p');
  await expect(needs).toBeVisible();
  await expect(needs).toHaveText(
    'Turn on JavaScript to sign up. The form needs it to tell you from a bot.',
  );
  await field(page).fill(email);
  await button(page).click();
  await expect(page).toHaveURL(/\/games\/cozy\?notify=again#notify-email$/);
  await expect(field(page)).toHaveAccessibleDescription(
    'That didn’t go through. Enter your email again.',
  );
  // The streamer's code is still the visitor's.
  await expect(page.locator('[data-creator-code="MAYA"]')).toBeVisible();
  expect(await signups(email)).toEqual([]);
  await context.close();
});

test('the mark over “Check your inbox” pops once; with motion reduced it only fades', async ({
  browser,
}) => {
  for (const reducedMotion of ['no-preference', 'reduce'] as const) {
    const context = await browser.newContext({
      reducedMotion,
      extraHTTPHeaders: { [E2E_IP_HEADER]: `198.51.100.${reducedMotion.length}` },
    });
    const page = await context.newPage();
    await page.goto('/games/cozy');
    await field(page).fill(somebody('mover'));
    await page.keyboard.press('Enter');
    await expect(sent(page)).toBeVisible();
    const moves = await page.locator('[data-notify="sent"] svg').evaluate((mark) => {
      const [animation] = mark.getAnimations();
      const frames = (animation?.effect as KeyframeEffect | undefined)?.getKeyframes() ?? [];
      const scale = Number(getComputedStyle(mark).getPropertyValue('--sp-check-scale'));
      return {
        name: getComputedStyle(mark).animationName,
        properties: [...new Set(frames.flatMap((frame) => Object.keys(frame)))]
          .filter((name) => !['offset', 'computedOffset', 'easing', 'composite'].includes(name))
          .sort(),
        scale,
      };
    });
    expect(moves.name).toBe('sp-check-in');
    expect(moves.scale).toBe(reducedMotion === 'reduce' ? 1 : 0.6);
    for (const property of moves.properties) expect(['opacity', 'transform']).toContain(property);
    await context.close();
  }
});

/** What a link that cannot be confirmed says, and the one way on from there. */
async function expectNoConfirm(
  page: Page,
  state: string,
  title: string,
  to: { name: string; href: string },
): Promise<void> {
  await expect(column(page)).toHaveAttribute('data-notify-link', state);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
  await expect(column(page).getByRole('link', { name: to.name })).toHaveAttribute('href', to.href);
  await expect(column(page).getByRole('button')).toHaveCount(0);
}

test('a link that is old or wrong says so and leads on', async ({ page }) => {
  await page.goto(await signupLink(somebody('late'), { hoursAgo: 25 }));
  await expectNoConfirm(page, 'expired', 'This link has expired.', {
    name: 'Sign up again',
    href: '/games/horror#notify-email',
  });
  await page.getByRole('link', { name: 'Sign up again' }).click();
  await expect(field(page)).toBeFocused();

  for (const bad of ['', '?t=', '?t=abc', `?t=${'A'.repeat(43)}`, '?t=a&t=b']) {
    const response = await page.goto(`/notify/confirm${bad}`);
    expect(response?.status(), bad).toBe(200);
    await expectNoConfirm(page, 'invalid', 'This link doesn’t work.', {
      name: 'See our games',
      href: '/#games',
    });
  }
});

test(
  'a link for a game that has moved on says so and leads on',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    const email = somebody('early');
    const link = await signupLink(email, { game: 'szr', code: 'MAYA' });
    await during('on_sale', 'szr', async () => {
      await page.goto(link);
      // As the launch email will lead: with the code of the streamer who brought them.
      await expectNoConfirm(page, 'launched', 'SZR racing is out now.', {
        name: 'Go to the game',
        href: '/games/szr?code=MAYA',
      });
      // Its page has no list any more, and its policy nothing to open for.
      const response = await page.goto('/games/szr');
      await expect(page.locator('[data-notify]')).toHaveCount(0);
      expect(response?.headers()['content-security-policy']).not.toContain(
        e2eState().turnstileOrigin,
      );
    });
    await during('retired', 'szr', async () => {
      await page.goto(link);
      await expectNoConfirm(page, 'closed', 'This game is no longer on sale.', {
        name: 'See our games',
        href: '/#games',
      });
    });
    expect((await signups(email))[0]?.confirmed).toBe(false);
  },
);

test('the confirmation page is for its reader alone', async ({ page }) => {
  const response = await page.goto(await signupLink(somebody('reader')));
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow');
  expect(response?.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin');
  // Another site cannot press the button for somebody.
  const pressed = await page.request.post('/notify/confirm/press', {
    form: { t: 'A'.repeat(43) },
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
  });
  expect(pressed.status()).toBe(403);
});

test('AT-39 Notify-me emails are never visible to streamers', async ({ page, browser }) => {
  const creator = await newCreator();
  const email = somebody('private.viewer');
  await page.goto(`/games/horror?code=${creator.code}`);
  await field(page).fill(email);
  await page.keyboard.press('Enter');
  await expect(sent(page)).toBeVisible();
  const [signup] = await signups(email);
  expect(signup?.code).toBe(creator.code);
  await page.goto(await linkFor(signup?.id ?? ''));
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You’re on the list.');

  // The address is where the lists and their mail are kept, and nowhere else.
  expect((await tablesHolding([email])).sort()).toEqual([
    'public.messages',
    'public.notify_signups',
  ]);
  // Nothing the streamer is shown has it, in the page or in what came with it.
  const dashboard = await dashboardOf(browser, creator);
  const bodies: string[] = [];
  dashboard.on('response', (response) => {
    void response.text().then(
      (text) => bodies.push(text),
      () => undefined,
    );
  });
  for (const path of ['/dashboard', `/games/horror?code=${creator.code}`]) {
    await dashboard.goto(path);
    await dashboard.waitForLoadState('networkidle');
    expect(await dashboard.content(), path).not.toContain(email.split('@')[0]);
  }
  expect(bodies.length).toBeGreaterThan(0);
  for (const body of bodies) expect(body).not.toContain(email.split('@')[0]);
  await dashboard.context().close();
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of Object.entries({
    desktop: DESKTOP,
    phone: PHONE,
    'smallest phone': { width: 320, height: 640 },
  })) {
    test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ page, context }) => {
      await context.addCookies([
        { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
      ]);
      await page.setViewportSize(viewport);
      const fits = async () => {
        await expectNoAxeViolations(page);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBe(0);
      };
      await page.goto('/games/cozy');
      await field(page).fill('nobody');
      await page.keyboard.press('Enter');
      await expect(field(page)).toHaveAttribute('aria-invalid', 'true');
      await fits();
      // The longest address there is room for wraps.
      const email = `${'a.very.long.name.'.repeat(3)}${randomInt(1e9)}@${'long-domain-name.'.repeat(4)}example.com`;
      await field(page).fill(email);
      await page.keyboard.press('Enter');
      await expect(sent(page)).toBeVisible();
      await fits();
      for (const link of [
        await signupLink(email),
        await signupLink(somebody('axe'), { hoursAgo: 30 }),
        '/notify/confirm',
      ]) {
        await page.goto(link);
        await expect(column(page)).toBeVisible();
        await fits();
      }
    });
  }
}
