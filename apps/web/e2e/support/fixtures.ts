import { test as base } from '@playwright/test';

import { asFounder } from './db';

/** Tests whose `page` belongs to the seeded founder, signed in with a passkey session. */
export const founderTest = base.extend({
  page: async ({ browser }, provide) => {
    const context = await asFounder(browser);
    const page = await context.newPage();
    await provide(page);
    await context.close();
  },
});
