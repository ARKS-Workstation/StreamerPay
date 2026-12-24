import { randomBytes } from 'node:crypto';

import { defineConfig } from '@playwright/test';

import { CHANGES_GAMES } from './e2e/support/tags';

/**
 * UI checks (design 12.7) against the dev server, where the `/dev/...` previews exist. The server
 * (`scripts/e2e-server.ts`) runs on a throwaway, migrated database, with throwaway keys and
 * company details; CI's postgres service stands in for the throwaway cluster when DATABASE_URL is
 * set.
 *
 * The status-banner checks change a setting every layout reads, so they run as their own project
 * after the others, where the banner they show cannot land in another check's page. So do checks
 * that change a game (`games`): there are only three, and every store page shows them. Screenshots
 * (`visual`) run in a Chromium set up to draw the same pixels on any machine.
 */
// E2E_PORT lets several checkouts run their checks side by side, 100 apart (the stand-ins use
// port + 50 to + 54).
const port = Number(process.env.E2E_PORT ?? 3100);
const key = () => `1:${randomBytes(32).toString('base64')}`;
const shared = { browserName: 'chromium' } as const;
const changesGames = new RegExp(CHANGES_GAMES);

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  // `next dev` compiles a page or a route the first time a check asks for it, and a sign-up asks
  // for a dozen.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { baseURL: `http://localhost:${port}`, trace: 'off' },
  projects: [
    // After the screenshots, which see the seeded founder alone among the console's owners.
    {
      name: 'chromium',
      use: shared,
      testIgnore: ['**/banner.e2e.ts', '**/signups.e2e.ts', '**/visual.e2e.ts'],
      grepInvert: changesGames,
      dependencies: ['visual'],
    },
    // One at a time: two of them may change the same game.
    {
      name: 'games',
      use: shared,
      grep: changesGames,
      workers: 1,
      dependencies: ['chromium'],
    },
    // Screenshots rasterise the same on every machine: Skia's baseline CPU path (not one picked
    // for this CPU's instructions), no font hinting or subpixel positioning, greyscale text.
    {
      name: 'visual',
      testMatch: '**/visual.e2e.ts',
      use: {
        ...shared,
        launchOptions: {
          args: [
            '--disable-skia-runtime-opts',
            '--font-render-hinting=none',
            '--disable-font-subpixel-positioning',
            '--disable-lcd-text',
          ],
        },
      },
    },
    {
      name: 'banner',
      use: shared,
      testMatch: ['**/banner.e2e.ts', '**/signups.e2e.ts'],
      dependencies: ['games'],
    },
  ],
  webServer: {
    // One process (not the tsx CLI, which force-kills a child that is slow to answer a signal), so
    // SIGTERM reaches the script and it stops its database before it exits.
    command: 'node --import tsx scripts/e2e-server.ts',
    url: `http://localhost:${port}/healthz`,
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 20_000 },
    env: {
      PORT: String(port),
      APP_ENV: 'development',
      // WebAuthn checks the page's origin against it (console sign-in).
      PUBLIC_ORIGIN: `http://localhost:${port}`,
      E2E_PG_ADMIN_URL: process.env.DATABASE_URL ?? '',
      IP_HASH_KEYS: key(),
      ACCOUNT_HASH_KEYS: key(),
      SEALING_KEYS: key(),
      COMPANY_LEGAL_NAME: 'StreamerPay Games AB',
      COMPANY_POSTAL_ADDRESS: 'Exempelgatan 1, 111 22 Stockholm, Sweden',
      COMPANY_CONTACT_EMAIL: 'hello@streamerpay.example',
      // Not every fact, as before launch: the texts show a marked blank for the rest.
      COMPANY_COUNTRY: 'Sweden',
      // The lead import's mail check answers as the fixture CSV expects, without DNS.
      LEAD_MAIL_CHECK: 'fixture',
    },
  },
});
