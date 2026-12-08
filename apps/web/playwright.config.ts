import { randomBytes } from 'node:crypto';

import { defineConfig } from '@playwright/test';

/**
 * UI checks (design 12.7) against the dev server, where the `/dev/design` gallery exists. The
 * server gets throwaway keys and a database URL it never connects to: the pages checked here need
 * neither.
 */
const port = 3100;
const key = () => `1:${randomBytes(32).toString('base64')}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  use: { baseURL: `http://localhost:${port}`, trace: 'off' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: `next dev -p ${port}`,
    url: `http://localhost:${port}/healthz`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      APP_ENV: 'development',
      DATABASE_URL: 'postgres://localhost:1/unused',
      IP_HASH_KEYS: key(),
      ACCOUNT_HASH_KEYS: key(),
      SEALING_KEYS: key(),
    },
  },
});
