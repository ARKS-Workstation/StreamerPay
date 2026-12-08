import { expect, test, type Browser, type Page } from '@playwright/test';
import { colors, games, themeColors } from '@sp/ui/tokens';

/**
 * Themes and game accents (design 3, 12.3) and the `/dev/design` gallery (12.7). Most checks run
 * with JavaScript off, to prove the right theme is in the first render and needs no script.
 */

const rgb = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgb(${r}, ${g}, ${b})`;
};

async function open(
  browser: Browser,
  options: { theme?: string; colorScheme?: 'light' | 'dark'; javaScript?: boolean } = {},
): Promise<Page> {
  const context = await browser.newContext({
    javaScriptEnabled: options.javaScript ?? false,
    colorScheme: options.colorScheme ?? 'dark',
  });
  if (options.theme) {
    await context.addCookies([
      { name: 'sp_theme', value: options.theme, domain: 'localhost', path: '/' },
    ]);
  }
  const page = await context.newPage();
  await page.goto('/dev/design');
  return page;
}

const pageBackground = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

test('renders dark by default, in the first response', async ({ browser, request }) => {
  const page = await open(browser);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await pageBackground(page)).toBe(rgb(themeColors('dark').bg));
  const html = await (await request.get('/dev/design')).text();
  expect(html).toMatch(/<html lang="en" data-theme="dark"[ >]/);
});

test('reads the light setting from its cookie on the server, with no script', async ({
  browser,
}) => {
  // The OS asks for dark; the setting wins.
  const page = await open(browser, { theme: 'light', colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await pageBackground(page)).toBe(rgb(themeColors('light').bg));
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).color)).toBe(
    rgb(themeColors('light').text),
  );
});

for (const scheme of ['light', 'dark'] as const) {
  test(`follows the OS when set to system (${scheme}), with no script`, async ({ browser }) => {
    const page = await open(browser, { theme: 'system', colorScheme: scheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');
    expect(await pageBackground(page)).toBe(rgb(themeColors(scheme).bg));
    // A game accent outside the gallery's fixed panels follows the OS too.
    const accent = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.dataset.game = 'horror';
      document.body.append(probe);
      return getComputedStyle(probe).getPropertyValue('--sp-game').trim();
    });
    expect(accent.toUpperCase()).toBe(games.horror[scheme]);
  });
}

test('falls back to dark for a cookie it does not know', async ({ browser }) => {
  const page = await open(browser, { theme: 'neon', colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('shows every colour token and game accent in both themes', async ({ browser }) => {
  const page = await open(browser);
  const swatches = await page.locator('[data-hex]').evaluateAll((elements) =>
    elements.map((el) => ({
      theme: el.closest('[data-theme]:not(html)')?.getAttribute('data-theme') ?? '',
      token: el.getAttribute('data-token') ?? '',
      hex: el.getAttribute('data-hex') ?? '',
      painted: getComputedStyle(el).backgroundColor,
    })),
  );
  const expected = (Object.keys(colors).length + Object.keys(games).length) * 2;
  expect(swatches).toHaveLength(expected);
  for (const theme of ['dark', 'light'] as const) {
    const shown = swatches.filter((s) => s.theme === theme);
    expect(shown.map((s) => s.token).sort()).toEqual(
      [...Object.keys(colors), ...Object.keys(games).map((slug) => `game:${slug}`)].sort(),
    );
    for (const swatch of shown) {
      const tokenHex = swatch.token.startsWith('game:')
        ? games[swatch.token.slice(5) as keyof typeof games][theme]
        : themeColors(theme)[swatch.token as keyof ReturnType<typeof themeColors>];
      // The label comes from tokens.ts and the paint from tokens.css: they agree.
      expect({ ...swatch, painted: swatch.painted }).toEqual({
        ...swatch,
        hex: tokenHex,
        painted: rgb(tokenHex),
      });
    }
  }
});

test('stores the setting from the gallery form and comes back to it', async ({ browser }) => {
  const page = await open(browser, { javaScript: true });
  for (const [label, theme] of [
    ['Light', 'light'],
    ['System', 'system'],
    ['Dark', 'dark'],
  ] as const) {
    const form = page.locator('form[action="/settings/theme"]');
    await form.getByRole('button', { name: label }).click();
    await page.waitForURL('**/dev/design');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(form.getByRole('button', { name: label })).toHaveAttribute('aria-pressed', 'true');
    const cookie = (await page.context().cookies()).find((c) => c.name === 'sp_theme');
    expect(cookie?.value).toBe(theme);
  }
});
