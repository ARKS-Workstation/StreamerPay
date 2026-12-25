import { defineConfig } from '@playwright/test';

/**
 * The stream overlay in a browser, as OBS opens it (plan 9.7, design 8.3). Every worker starts an
 * api and a database of its own (`e2e/support/live-api.ts`), so nothing waits for a dev server, and a
 * test may stop the api under an open overlay and start it again.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  workers: process.env.CI ? 2 : 1,
  use: { browserName: 'chromium', trace: 'off', viewport: { width: 1920, height: 1080 } },
  projects: [{ name: 'overlay' }],
});
