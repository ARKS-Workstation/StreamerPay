/**
 * Writes the founders' previews of the lead emails (M1a.15) to docs/emails: each draft rendered as
 * the email a lead gets, as a picture at 600px in the light and the dark theme and at 375px on a
 * phone. The HTML and plain-text parts beside them are kept current by the email tests. Run after
 * changing a draft: pnpm --filter @sp/web email-previews
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chromium } from '@playwright/test';
import { emailSamples, renderEmail, SAMPLE_ORIGIN } from '@sp/emails';

const root = join(import.meta.dirname, '..', '..', '..');
const out = join(root, 'docs', 'emails');
const fonts = join(import.meta.dirname, '..', 'public', 'email-fonts');

const browser = await chromium.launch();
try {
  for (const sample of emailSamples().filter((s) => s.name.startsWith('lead-'))) {
    const { html } = await renderEmail(sample.element);
    for (const [width, scheme] of [
      [600, 'light'],
      [600, 'dark'],
      [375, 'light'],
    ] as const) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        colorScheme: scheme,
        deviceScaleFactor: 2,
      });
      // The fonts the email asks for, from the copies the web app serves.
      await page.route(`${SAMPLE_ORIGIN}/email-fonts/*`, async (route) => {
        const file = new URL(route.request().url()).pathname.split('/').pop() ?? '';
        await route.fulfill({ body: await readFile(join(fonts, file)), contentType: 'font/ttf' });
      });
      await page.setContent(html, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const file = join(out, `${sample.name}-${width}-${scheme}.png`);
      await page.screenshot({ path: file, fullPage: true });
      console.info(`wrote ${file}`);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
