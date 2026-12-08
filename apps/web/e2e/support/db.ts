import { readFileSync } from 'node:fs';

import type { Browser, BrowserContext } from '@playwright/test';
import type { SessionMethod } from '@sp/config';
import { createSessionStore, setStatusBanner, type StatusBanner } from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import postgres from 'postgres';

import { e2eStatePath, type E2eState } from './state';

export const E2E_PORT = 3100;

/** The state the UI checks' server wrote (`scripts/e2e-server.ts`). */
export function e2eState(): E2eState {
  return JSON.parse(readFileSync(e2eStatePath(E2E_PORT), 'utf8')) as E2eState;
}

/** Runs `body` with a superuser connection to the server's database. */
export async function withAdmin<T>(body: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(e2eState().adminUrl, { max: 1, onnotice: () => undefined });
  try {
    return await body(sql);
  } finally {
    await sql.end();
  }
}

/** Shows the status banner (null hides it) as the seeded founder would, audited (plan 3.8). */
export async function setBanner(banner: StatusBanner | null): Promise<void> {
  await withAdmin(async (sql) => {
    await setStatusBanner(sql, banner, {
      founderId: e2eState().founderUserId,
      reason: banner ? 'UI check: show the banner' : 'UI check: hide the banner',
    });
  });
}

/**
 * A browser context signed in as `userId`, as the sign-in flows would leave it (plan 3.4 Auth).
 * The session cookie is `__Host-` prefixed, which a browser takes only from a Set-Cookie over a
 * secure origin, so the context sends it on every request itself.
 */
export async function signedIn(
  browser: Browser,
  userId: string,
  method: SessionMethod,
): Promise<BrowserContext> {
  const issued = await withAdmin((sql) => createSessionStore(sql).signIn({ userId, method }));
  return browser.newContext({
    extraHTTPHeaders: { cookie: `${SESSION_COOKIE_NAME}=${issued.token}` },
  });
}
