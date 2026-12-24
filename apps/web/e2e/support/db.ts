import { readFileSync } from 'node:fs';

import type { Browser, BrowserContext, BrowserContextOptions } from '@playwright/test';
import type { SessionMethod } from '@sp/config';
import { createSessionStore, setStatusBanner, type StatusBanner } from '@sp/db';
import { SESSION_COOKIE_NAME } from '@sp/domain';
import postgres from 'postgres';

import { e2eStatePath, type E2eState } from './state';

export const E2E_PORT = Number(process.env.E2E_PORT ?? 3100);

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

/** The tables in which any of `secrets` appears, in any column read as text (plan 10.6). */
export async function tablesHolding(secrets: readonly string[]): Promise<string[]> {
  if (secrets.length === 0 || secrets.some((s) => s.length < 8)) throw new Error('no secrets');
  return withAdmin(async (sql) => {
    const tables = await sql<{ name: string }[]>`
      SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `;
    const hits: string[] = [];
    for (const { name } of tables) {
      const [row] = await sql.unsafe<{ found: boolean }[]>(
        `SELECT EXISTS (
           SELECT 1 FROM ${name} t, unnest($1::text[]) s WHERE position(s IN t::text) > 0
         ) AS found`,
        [[...secrets]],
      );
      if (row?.found) hits.push(name);
    }
    return hits;
  });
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
 * A browser context signed in as `userId`, as the sign-in flows would leave it (plan 3.4 Auth),
 * with any `cookies` the page needs beside the session. The session cookie is `__Host-` and
 * Secure: it goes in through an https URL for localhost, which Chrome then sends to
 * http://localhost as to any secure origin.
 */
export async function signedIn(
  browser: Browser,
  userId: string,
  method: SessionMethod,
  options: BrowserContextOptions & { cookies?: Record<string, string> } = {},
): Promise<BrowserContext> {
  const issued = await withAdmin((sql) => createSessionStore(sql).signIn({ userId, method }));
  const { cookies = {}, ...contextOptions } = options;
  const context = await browser.newContext(contextOptions);
  await context.addCookies([
    {
      name: SESSION_COOKIE_NAME,
      value: issued.token,
      url: `https://localhost:${E2E_PORT}`,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
    ...Object.entries(cookies).map(([name, value]) => ({
      name,
      value,
      domain: 'localhost',
      path: '/',
    })),
  ]);
  return context;
}

/** A context signed in as the seeded founder with a passkey session (the console's own kind). */
export function asFounder(
  browser: Browser,
  options: BrowserContextOptions & { cookies?: Record<string, string> } = {},
): Promise<BrowserContext> {
  return signedIn(browser, e2eState().founderUserId, 'passkey', options);
}
