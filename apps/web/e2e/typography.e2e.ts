import { expect, test } from '@playwright/test';
import { formatDate } from '@sp/ui/format';
import { typeScale } from '@sp/ui/tokens';

import { dashboardOf, newCreator } from './support/creator';

/** Fonts, the type scale and date formatting (design 4, 12.2). */

test('serves both families from our own domain, within four font files', async ({ page }) => {
  const requests: { url: string; type: string }[] = [];
  page.on('request', (request) =>
    requests.push({ url: request.url(), type: request.resourceType() }),
  );
  await page.goto('/dev/design');
  await page.evaluate(() => document.fonts.ready);

  const foreign = requests.filter((r) => new URL(r.url).hostname !== 'localhost');
  expect(foreign).toEqual([]);
  // The Next.js dev overlay loads its own font from /__nextjs_*; it is not in production builds.
  const fonts = requests.filter(
    (r) => r.type === 'font' && !new URL(r.url).pathname.startsWith('/__nextjs'),
  );
  expect(fonts.length).toBeGreaterThan(0);
  expect(fonts.length).toBeLessThanOrEqual(4);
  for (const font of fonts) expect(new URL(font.url).pathname).toMatch(/^\/_next\/static\/media\//);

  const faces = await page.evaluate(() =>
    [...document.styleSheets].flatMap((sheet) =>
      [...sheet.cssRules]
        .filter((rule): rule is CSSFontFaceRule => rule instanceof CSSFontFaceRule)
        .map((rule) => ({
          family: rule.style.getPropertyValue('font-family'),
          src: rule.style.getPropertyValue('src'),
          range: rule.style.getPropertyValue('unicode-range'),
          display: rule.style.getPropertyValue('font-display'),
        })),
    ),
  );
  for (const family of ['Familjen Grotesk', 'JetBrains Mono']) {
    // next/font also declares a metric-matched fallback (`local("Arial")`), which downloads nothing.
    const ofFamily = faces.filter(
      (face) => face.family.includes(family) && !face.src.startsWith('local('),
    );
    expect(ofFamily.length).toBeGreaterThan(0);
    for (const face of ofFamily) {
      // Relative to the stylesheet, so on this host: no absolute URL to anywhere else.
      expect(face.src).toMatch(/url\("?(\.\.\/media\/|\/_next\/static\/media\/)/);
      expect(face.src).not.toMatch(/:\/\//);
      expect(face.display).toBe('swap');
    }
    // latin-ext (Latin Extended-A, U+0100 on) is declared and served from here too.
    expect(ofFamily.some((face) => /U\+100-/i.test(face.range))).toBe(true);
  }

  const loaded = await page.evaluate(() =>
    [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family),
  );
  expect(loaded.some((family) => family.includes('Familjen Grotesk'))).toBe(true);
  expect(loaded.some((family) => family.includes('JetBrains Mono'))).toBe(true);
});

for (const [width, mobile] of [
  [1280, false],
  [375, true],
] as const) {
  test(`sets every type class as design 4.2 says (${mobile ? 'mobile' : 'desktop'})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/dev/design');
    for (const [name, t] of Object.entries(typeScale)) {
      const style = await page.locator(`[data-type="${name}"]`).evaluate((el) => {
        const s = getComputedStyle(el);
        return {
          size: s.fontSize,
          lineHeight: s.lineHeight,
          weight: s.fontWeight,
          tracking: s.letterSpacing,
          transform: s.textTransform,
          family: s.fontFamily,
        };
      });
      const size = mobile ? t.mobileSize : t.size;
      const tracking = t.tracking === 0 ? 'normal' : `${+(t.tracking * size).toFixed(4)}px`;
      expect({ name, ...style, family: undefined }).toEqual({
        name,
        size: `${size}px`,
        lineHeight: `${mobile ? t.mobileLineHeight : t.lineHeight}px`,
        weight: String(t.weight),
        tracking: style.tracking === '0px' && t.tracking === 0 ? '0px' : tracking,
        transform: 'uppercase' in t ? 'uppercase' : 'none',
        family: undefined,
      });
      expect(style.family).toContain(t.font === 'mono' ? 'JetBrains Mono' : 'Familjen Grotesk');
    }
  });
}

test('a text on a page keeps to the scale, and its links answer a pointer (design 4.3, 5.5, 7.1)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto('/help/refunds');
  const text = page.getByRole('article');
  const link = text.getByRole('link', { name: 'your library' }).first();
  await expect(link).toHaveCSS('text-decoration-thickness', '1px');
  await link.hover();
  await expect(link).toHaveCSS('text-decoration-thickness', '2px');
  // 700 is for display type alone, which a browser gives to `strong`.
  await expect(text.locator('strong').first()).toHaveCSS('font-weight', '600');
  // What opens in place has our own mark, not the browser's triangle.
  await expect(text.locator('summary')).toHaveCSS('list-style-type', 'none');

  await page.goto('/dev/design');
  await expect(page.locator('textarea').first()).toHaveCSS('line-height', '24px');
});

for (const [locale, timezoneId] of [
  ['en-GB', 'America/Los_Angeles'],
  ['en-US', 'UTC'],
] as const) {
  test(`writes the browser's zone to the tz cookie and dates follow it (${locale}, ${timezoneId})`, async ({
    browser,
  }) => {
    const page = await dashboardOf(browser, await newCreator(), { locale, timezoneId });
    const context = page.context();
    const zone = async () => (await context.cookies()).find((c) => c.name === 'tz')?.value;
    // The dashboard remembers it; a page anyone can open does not.
    await page.goto('/dev/design', { waitUntil: 'networkidle' });
    expect(await zone()).toBeUndefined();
    await page.goto('/dashboard');
    await expect.poll(zone).toBe(timezoneId);
    await page.goto('/dev/design');
    // 03:00 UTC on 12 Jan 2025 is still 11 Jan in Los Angeles.
    const expected = formatDate(new Date('2025-01-12T03:00:00Z'), { locale, timeZone: timezoneId });
    await expect(page.locator('[data-sample="date"]')).toHaveText(expected);
    expect(expected).toBe(locale === 'en-GB' ? '11 Jan 2025' : 'Jan 12, 2025');
    await context.close();
  });
}
