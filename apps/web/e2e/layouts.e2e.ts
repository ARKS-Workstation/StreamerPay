import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { asFounder, e2eState, signedIn } from './support/db';
import { founderTest } from './support/fixtures';
import { taken } from './support/press';

/**
 * UI checks for the layouts (design 5.2, 7.3) on their development previews: keyboard-only
 * navigation through each at desktop and phone widths, the skip link, the focus ring, the menus,
 * the signed-in header, the visitors' theme select, the 404 and 500 pages, and axe.
 */

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 375, height: 812 };

/** What has focus, as a person would name it. */
function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return 'body';
    const read = el.cloneNode(true) as HTMLElement;
    for (const unread of read.querySelectorAll('[aria-hidden="true"]')) unread.remove();
    const name = el.getAttribute('aria-label') ?? read.textContent.trim();
    return `${el.tagName.toLowerCase()}:${name}`;
  });
}

/** Presses Tab `count` times, returning what has focus after each press. */
async function tabThrough(page: Page, count: number): Promise<string[]> {
  const seen: string[] = [];
  for (let i = 0; i < count; i += 1) {
    await page.keyboard.press('Tab');
    seen.push(await focused(page));
  }
  return seen;
}

/** The focused element draws the design 7.1 ring: bg then focus colour, two rings. */
async function expectFocusRing(page: Page): Promise<void> {
  const shadow = await page.evaluate(
    () => getComputedStyle(document.activeElement as Element).boxShadow,
  );
  expect(shadow).toMatch(/0px 0px 0px 2px, .*0px 0px 0px 4px$/);
}

/** Tab once from the top: the skip link shows; Enter jumps past the header to the page. */
async function expectSkipLink(page: Page): Promise<void> {
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await expectFocusRing(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('main#main')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#preview-link')).toBeFocused();
}

test.describe('public layout', () => {
  test('goes from the skip link through the header, the page and the footer by keyboard', async ({
    page,
  }) => {
    await page.setViewportSize(DESKTOP);
    await page.goto('/dev/public');
    await expectSkipLink(page);

    await page.goto('/dev/public');
    expect(await tabThrough(page, 13)).toEqual([
      'a:Skip to content',
      'a:StreamerPay home',
      'a:Games',
      'a:For streamers',
      'a:Help',
      'a:Library',
      'a:A link in the page',
      'a:Help',
      'a:Terms',
      'a:Privacy',
      'a:Disclosure guidelines',
      'a:About',
      'a:Contact',
    ]);
    await expectFocusRing(page);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('combobox', { name: 'Theme' })).toBeFocused();
    await expectFocusRing(page);
  });

  test('is 64px tall with a 1px line, and the footer carries the company and links', async ({
    page,
  }) => {
    await page.setViewportSize(DESKTOP);
    await page.goto('/dev/public');
    const header = page.locator('[data-layout="public"] > header');
    expect((await header.boundingBox())?.height).toBe(65);
    await expect(header).toHaveCSS('border-bottom-width', '1px');
    const footer = page.getByRole('contentinfo');
    await expect(footer).toContainText('StreamerPay Games AB · Exempelgatan 1, 111 22 Stockholm');
    await expect(footer.getByRole('link', { name: 'Disclosure guidelines' })).toHaveAttribute(
      'href',
      '/disclosure',
    );
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveCount(1);
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveCount(1);
  });

  test('moves the links into a menu below md, opened and closed by keyboard', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.goto('/dev/public');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeHidden();
    expect(await tabThrough(page, 3)).toEqual([
      'a:Skip to content',
      'a:StreamerPay home',
      'button:Menu',
    ]);
    const button = page.getByRole('button', { name: 'Menu' });
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Enter');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    const menu = page.getByRole('navigation', { name: 'Menu' });
    await expect(menu).toBeVisible();
    expect(await tabThrough(page, 3)).toEqual(['a:Games', 'a:For streamers', 'a:Help']);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    // A click outside closes it too.
    await button.click();
    await expect(menu).toBeVisible();
    await page.mouse.click(PHONE.width / 2, PHONE.height - 8);
    await expect(menu).toBeHidden();
  });

  test('says Dashboard to a signed-in creator and keeps the theme select for visitors', async ({
    browser,
  }) => {
    const visitor = await browser.newPage();
    await visitor.goto('/dev/public');
    await expect(visitor.getByRole('link', { name: 'For streamers' })).toHaveAttribute(
      'href',
      '/join',
    );
    await expect(visitor.getByRole('combobox', { name: 'Theme' })).toBeVisible();
    await visitor.close();

    const context = await signedIn(browser, e2eState().creatorUserId, 'twitch');
    const page = await context.newPage();
    await page.goto('/dev/public');
    const header = page.getByRole('navigation', { name: 'Main' });
    await expect(header.getByRole('link', { name: 'Dashboard' })).toHaveAttribute(
      'href',
      '/dashboard',
    );
    await expect(header.getByRole('link', { name: 'For streamers' })).toHaveCount(0);
    // Signed-in people set the theme in Settings.
    await expect(page.getByRole('combobox', { name: 'Theme' })).toHaveCount(0);
    await context.close();
  });

  test('stores the theme chosen in the footer and comes back to the page', async ({ page }) => {
    await page.goto('/dev/public');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.getByRole('combobox', { name: 'Theme' }).selectOption('light');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page).toHaveURL(/\/dev\/public$/);
    await expect(page.getByRole('combobox', { name: 'Theme' })).toHaveValue('light');
  });

  for (const theme of ['dark', 'light'] as const) {
    for (const [size, viewport] of Object.entries({ desktop: DESKTOP, phone: PHONE })) {
      test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ browser }) => {
        const context = await browser.newContext({ viewport });
        await context.addCookies([
          { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
        ]);
        const page = await context.newPage();
        await page.goto('/dev/public');
        await expectNoAxeViolations(page);
        if (size === 'phone') {
          await page.getByRole('button', { name: 'Menu' }).click();
          await expectNoAxeViolations(page);
        }
        await context.close();
      });
    }
  }
});

test.describe('dashboard layout', () => {
  test('goes through the sidebar to the page by keyboard from lg up', async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await page.goto('/dashboard/dev');
    await expectSkipLink(page);

    await page.goto('/dashboard/dev');
    expect(await tabThrough(page, 13)).toEqual([
      'a:Skip to content',
      'a:StreamerPay dashboard',
      'a:Home',
      'a:Money',
      'a:Content',
      'a:Tools',
      'a:Invite',
      'a:Settings',
      'a:Help',
      'button:Sign out',
      'button:Keyboard shortcuts',
      'button:Streamer-safe',
      'a:A link in the page',
    ]);
    const sidebar = page.locator('[data-layout="dashboard"] aside');
    expect((await sidebar.boundingBox())?.width).toBe(240);
  });

  test('has a top bar with a menu and a bottom tab bar below lg', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.goto('/dashboard/dev');
    await expect(page.locator('[data-layout="dashboard"] aside')).toBeHidden();
    expect(await tabThrough(page, 9)).toEqual([
      'a:Skip to content',
      'a:StreamerPay dashboard',
      'button:Streamer-safe',
      'button:Menu',
      'a:A link in the page',
      'a:Home',
      'a:Money',
      'a:Content',
      'a:Tools',
    ]);
    const tabs = page.locator('[data-layout="dashboard"] > nav');
    const box = await tabs.boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBe(PHONE.height);
    await page.getByRole('button', { name: 'Menu' }).focus();
    await page.keyboard.press('Enter');
    expect(await tabThrough(page, 4)).toEqual([
      'a:Invite',
      'a:Settings',
      'a:Help',
      'button:Sign out',
    ]);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Menu' })).toBeFocused();
  });

  for (const [size, viewport] of Object.entries({ desktop: DESKTOP, phone: PHONE })) {
    test(`has no accessibility violations (axe, ${size})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto('/dashboard/dev');
      await expectNoAxeViolations(page);
    });
  }
});

founderTest.describe('console layout', () => {
  founderTest(
    'shows the environment strip, then goes through the sidebar by keyboard',
    async ({ page }) => {
      await page.setViewportSize(DESKTOP);
      await page.goto('/console/dev');
      const strip = page.locator('[data-environment-strip]');
      await expect(strip).toHaveText('DEVELOPMENT');
      expect((await strip.boundingBox())?.height).toBe(24);
      await expectSkipLink(page);

      await page.goto('/console/dev');
      expect(await tabThrough(page, 22)).toEqual([
        'a:Skip to content',
        'a:StreamerPay console',
        'button:Search',
        'button:Keyboard shortcuts',
        'a:owner@example.test',
        'button:Sign out',
        'a:Queue',
        'a:Leads',
        'a:Creators',
        'a:Releases',
        'a:Games',
        'a:Disputes',
        'a:Payouts',
        'a:Reconciliation',
        'a:Messages',
        'a:Metrics',
        'a:Kill switches',
        'a:Settings',
        'a:Audit log',
        // The seeded founder has no passkey, so every page asks for one (plan 3.9).
        'a:Add a passkey',
        'button:Dismiss',
        'a:A link in the page',
      ]);
      expect((await page.locator('[data-layout="console"] aside').boundingBox())?.width).toBe(220);
      // Dialogs, menus and tooltips appear at once here (design 6.3).
      await expect(page.locator('[data-animated="false"]').first()).toBeAttached();
    },
  );

  founderTest('moves the sections into the top bar menu below lg', async ({ page }) => {
    await page.setViewportSize(PHONE);
    await page.goto('/console/dev');
    expect(await tabThrough(page, 6)).toEqual([
      'a:Skip to content',
      'a:StreamerPay console',
      'button:Search',
      // An icon on a phone, so its name says what it opens as well as who is signed in.
      'a:Account, owner@example.test',
      'button:Sign out',
      'button:Sections',
    ]);
    await taken(page.getByRole('button', { name: 'Sections' }));
    await page.keyboard.press('Enter');
    await expect(page.getByRole('navigation', { name: 'Sections' })).toBeVisible();
    await page.keyboard.press('Tab');
    expect(await focused(page)).toBe('a:Queue');
  });

  founderTest('has no accessibility violations (axe)', async ({ page }) => {
    await page.setViewportSize(DESKTOP);
    await page.goto('/console/dev');
    await expectNoAxeViolations(page);
  });
});

test('has no link in the public or the dashboard layout that leads nowhere', async ({ page }) => {
  test.slow();
  const links = new Set<string>();
  for (const path of ['/dev/public', '/dashboard/dev']) {
    await page.goto(path);
    const found = await page
      .locator('header a, footer a, nav a')
      .evaluateAll((all) => all.map((a) => (a as HTMLAnchorElement).pathname));
    found.forEach((href) => links.add(href));
  }
  expect([...links]).toEqual(expect.arrayContaining(['/', '/join', '/help', '/dashboard/tools']));
  for (const href of links) {
    expect((await page.request.get(href)).status(), href).toBe(200);
  }
});

test.describe('system pages', () => {
  test('answers an unknown URL with the 404 page in the public layout', async ({ page }) => {
    const response = await page.goto('/no-such-page');
    expect(response?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      'This page respawned somewhere else.',
    );
    await expect(page.getByText('Or it never existed.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Browse games' })).toHaveAttribute('href', '/');
    await expect(page.getByRole('link', { name: 'Get help' }).last()).toHaveAttribute(
      'href',
      '/help',
    );
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(page.getByRole('contentinfo')).toBeVisible();
    await expectNoAxeViolations(page);
  });

  for (const path of ['/dev/public', '/dashboard/dev', '/console/dev']) {
    test(`shows the 500 page inside the layout when ${path} fails, with Retry`, async ({
      browser,
    }) => {
      const context = path.startsWith('/console')
        ? await asFounder(browser, { viewport: DESKTOP })
        : await browser.newContext({ viewport: DESKTOP });
      const page = await context.newPage();
      await page.goto(`${path}?fail`);
      const state = page.locator('[data-system-state="500"]');
      await expect(state.getByRole('heading', { level: 1 })).toHaveText(
        'Something broke on our side.',
      );
      await expect(state).toContainText('Nothing was charged.');
      await expect(state.getByRole('button', { name: 'Retry' })).toBeVisible();
      // The layout around it stays: its skip link and its navigation.
      await expect(page.getByRole('link', { name: 'Skip to content' })).toBeAttached();
      await expect(page.locator('[data-layout]')).toBeAttached();
      await context.close();
    });
  }
});
