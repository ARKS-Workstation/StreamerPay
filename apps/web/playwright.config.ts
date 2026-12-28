import { defineConfig } from '@playwright/test';

import { serverEnvironment } from './e2e/support/server-env';
import { CHANGES_GAMES, NEEDS_QUEUE, TURNS_OFF } from './e2e/support/tags';

/**
 * UI checks (design 12.7) against the dev server, where the `/dev/...` previews exist. The server
 * (`scripts/e2e-server.ts`) runs on a throwaway, migrated database, with throwaway keys and
 * company details; CI's postgres service stands in for the throwaway cluster when DATABASE_URL is
 * set.
 *
 * The status-banner checks change a setting every layout reads, so they run as their own project
 * after the others, where the banner they show cannot land in another check's page. So do checks
 * that change a game (`games`): there are only three, and every store page shows them. With those run
 * the ones that need the founder queue to themselves. Screenshots (`visual`) run in a Chromium set up
 * to draw the same pixels on any machine.
 */
// E2E_PORT lets several checkouts run their checks side by side, 100 apart (the stand-ins use
// port + 50 to + 55).
const port = Number(process.env.E2E_PORT ?? 3100);
const shared = { browserName: 'chromium' } as const;
const oneAtATime = new RegExp(`${CHANGES_GAMES}|${NEEDS_QUEUE}|${TURNS_OFF}`);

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
      testIgnore: [
        '**/banner.e2e.ts',
        '**/checklist.e2e.ts',
        '**/signups.e2e.ts',
        '**/visual.e2e.ts',
      ],
      grepInvert: oneAtATime,
      dependencies: ['checklist'],
    },
    // One at a time: two of them may change the same game, or empty the same queue.
    {
      name: 'games',
      use: shared,
      grep: oneAtATime,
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
    // The accessibility checklist on the same pages in the same states, one after the other: they
    // share what `preparePages` makes, and the founder queue.
    {
      name: 'checklist',
      use: shared,
      testMatch: '**/checklist.e2e.ts',
      fullyParallel: false,
      dependencies: ['visual'],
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
    env: serverEnvironment(port),
  },
});
