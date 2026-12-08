import { join } from 'node:path';

import { expect, test } from '@playwright/test';
import { issueConsoleInvite } from '@sp/db';

import { asFounder, withAdmin } from './support/db';

/**
 * Screenshot baselines (UI check 2, docs/PROGRESS.md): every page built so far, at 375px and
 * 1440px wide, in the dark and the light theme, compared with the committed images in
 * `visual.e2e.ts-snapshots/`. The component gallery covers every component in every state.
 * Motion is reduced and the clock's zone fixed, so nothing moves between runs; the Next.js
 * development overlay is hidden (`support/screenshot.css`). After an intended change, refresh the baselines with
 * `pnpm --filter @sp/web test:ui --project=visual --update-snapshots` and review the images.
 */

const PAGES: readonly {
  name: string;
  path: string;
  /** Signed in as the seeded founder (the console). */
  founder?: boolean;
  /** Arrives through a fresh invite link (registration). */
  invite?: boolean;
  /** Cells that hold today's date, hidden from the comparison. */
  mask?: string;
}[] = [
  { name: 'design', path: '/dev/design' },
  { name: 'public', path: '/dev/public' },
  { name: 'dashboard', path: '/dashboard/dev' },
  { name: 'console', path: '/console/dev', founder: true },
  { name: 'console-sign-in', path: '/console/sign-in' },
  { name: 'console-register', path: '/console/register', invite: true },
  { name: 'console-section', path: '/console/queue', founder: true },
  { name: 'console-account', path: '/console/account', founder: true, mask: 'td' },
  { name: '404', path: '/no-such-page' },
];

for (const theme of ['dark', 'light'] as const) {
  for (const width of [375, 1440] as const) {
    for (const { name, path, founder, invite, mask } of PAGES) {
      test(`${name} at ${width}px, ${theme}`, async ({ browser }) => {
        const options = {
          viewport: { width, height: 900 },
          reducedMotion: 'reduce' as const,
          timezoneId: 'UTC',
          locale: 'en-US',
        };
        const cookies = { sp_theme: theme, tz: 'UTC' };
        // The console is for a signed-in founder (the seeded one, who has no passkey yet).
        const context = founder
          ? await asFounder(browser, { ...options, cookies })
          : await browser.newContext(options);
        if (!founder) {
          await context.addCookies(
            Object.entries(cookies).map(([name, value]) => ({
              name,
              value,
              domain: 'localhost',
              path: '/',
            })),
          );
        }
        const page = await context.newPage();
        const token = invite
          ? (
              await withAdmin((sql) =>
                issueConsoleInvite(sql, {
                  email: `visual-${name}-${width}-${theme}@example.test`,
                  now: new Date(),
                }),
              )
            ).token
          : null;
        await page.goto(token ? `${path}#${token}` : path);
        if (invite)
          await expect(page.getByRole('button', { name: 'Create passkey' })).toBeVisible();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await expect(page).toHaveScreenshot(`${name}-${width}-${theme}.png`, {
          fullPage: true,
          animations: 'disabled',
          caret: 'hide',
          stylePath: join(import.meta.dirname, 'support', 'screenshot.css'),
          ...(mask ? { mask: [page.locator(mask)] } : {}),
          maxDiffPixelRatio: 0.002,
        });
        await context.close();
      });
    }
  }
}
