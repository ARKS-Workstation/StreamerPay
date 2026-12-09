import { randomInt } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';
import type { MockTwitchRecord } from './support/mock-twitch';

/**
 * Twitch sign-in (plan 9.1, 10.6, M1a.24) end to end, against the local stand-in for Twitch the
 * UI checks' server runs: from `/join`'s button through Twitch's consent and back, signed in,
 * with the user, identity, creator, channel and code made, the lead moved on, and the token
 * revoked and stored nowhere. Cancelling, a state from another browser and an account without an
 * email come back to `/join` saying what happened.
 */

const DESKTOP = { width: 1440, height: 1000 };

/** A Twitch account no other check signs in with. */
function account(email?: string) {
  const n = randomInt(1_000_000_000);
  const login = `e2e_streamer_${n}`;
  return { id: String(100_000 + n), login, email: email ?? `${login}@example.test` };
}

async function mockRecord(): Promise<MockTwitchRecord> {
  const response = await fetch(`${e2eState().twitchOrigin}/__mock/record`);
  return (await response.json()) as MockTwitchRecord;
}

/** From `/join` (with `query`) to Twitch's consent page. */
async function toConsent(page: Page, query = ''): Promise<void> {
  await page.setViewportSize(DESKTOP);
  await page.goto(`/join${query}`);
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await page.waitForURL(`${e2eState().twitchOrigin}/oauth2/authorize?**`);
  await expect(page.getByRole('heading', { name: 'Mock Twitch' })).toBeVisible();
}

async function consent(page: Page, who: { id: string; login: string; email: string }) {
  await page.getByLabel('Twitch ID').fill(who.id);
  await page.getByLabel('Login').fill(who.login);
  await page.getByLabel('Display name').fill(who.login.toUpperCase());
  await page.getByLabel('Email').fill(who.email);
  await page.getByRole('button', { name: 'Authorize' }).click();
}

/** Everything the sign-in left in the database for an account. */
async function madeFor(twitchId: string) {
  return withAdmin(async (sql) => {
    const [row] = await sql<
      {
        user_id: string;
        email: string;
        scopes: string[];
        creator_id: string;
        handle: string;
        verified_via: string;
        display_name: string;
        code: string;
        sessions: number;
        creators: number;
      }[]
    >`
      SELECT u.id AS user_id, u.email, i.scopes, c.id AS creator_id, c.handle,
             ch.verified_via, ch.display_name, cc.code,
             (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id) AS sessions,
             (SELECT count(*)::int FROM creators x WHERE x.user_id = u.id) AS creators
      FROM oauth_identities i
      JOIN users u ON u.id = i.user_id
      JOIN creators c ON c.user_id = u.id
      JOIN channels ch ON ch.creator_id = c.id AND ch.platform = 'twitch'
                      AND ch.platform_channel_id = i.provider_subject
      JOIN creator_codes cc ON cc.creator_id = c.id AND cc.is_primary
      WHERE i.provider = 'twitch' AND i.provider_subject = ${twitchId}
    `;
    return row ?? null;
  });
}

test('signs a new streamer in: account, channel and code made, token revoked and kept nowhere', async ({
  page,
}) => {
  const who = account();
  await toConsent(page);
  // Twitch is asked for one scope, with our sealed state.
  const authorize = new URL(page.url());
  expect(authorize.searchParams.get('scope')).toBe('user:read:email');
  expect(authorize.searchParams.get('state')).toMatch(/^\d+\.[A-Za-z0-9_-]{40,}$/);
  await consent(page, who);
  // Back on our site, signed in as a creator: the header offers the dashboard.
  await page.waitForURL((url) => url.pathname === '/');
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Dashboard' }),
  ).toBeVisible();
  const cookies = await page.context().cookies();
  expect(cookies.map((c) => c.name)).toContain('__Host-sp_session');
  expect(cookies.map((c) => c.name)).not.toContain('__Host-sp_sign_in');

  const made = await madeFor(who.id);
  expect(made).toMatchObject({
    email: who.email,
    scopes: ['user:read:email'],
    handle: who.login.slice(0, 20),
    verified_via: 'oauth',
    display_name: who.login.toUpperCase(),
    code: who.login.toUpperCase().slice(0, 20),
    sessions: 1,
    creators: 1,
  });

  // The token Twitch issued was revoked, and neither it nor the refresh token is anywhere in the
  // database: every column of every table, read as text (10.6).
  const issued = (await mockRecord()).tokens.filter((t) => t.userId === who.id);
  expect(issued).toHaveLength(1);
  expect(issued[0]?.revoked).toBe(true);
  const secrets = [issued[0]?.accessToken ?? '', issued[0]?.refreshToken ?? ''];
  const found = await withAdmin(async (sql) => {
    const tables = await sql<{ name: string }[]>`
      SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `;
    const hits: string[] = [];
    for (const { name } of tables) {
      const rows = await sql.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM ${name} t WHERE t::text LIKE '%' || $1 || '%' OR t::text LIKE '%' || $2 || '%'`,
        secrets,
      );
      if ((rows[0]?.n ?? 0) > 0) hits.push(name);
    }
    return hits;
  });
  expect(found).toEqual([]);
});

test('signing in again finds the same account, and E1’s button moves its lead to signed up', async ({
  page,
  browser,
}) => {
  const { leadId, token } = e2eState().joinLinks.signer;
  const who = account('signed.up@example.test');
  await toConsent(page, `?t=${encodeURIComponent(token)}`);
  await consent(page, who);
  await page.waitForURL((url) => url.pathname === '/');
  const first = await madeFor(who.id);
  const lead = await withAdmin(async (sql) => {
    const [row] = await sql<{ status: string; creator_id: string | null }[]>`
      SELECT status, creator_id FROM leads WHERE id = ${leadId}
    `;
    const events = await sql<{ event: string; source: string }[]>`
      SELECT event, source FROM funnel_events
      WHERE subject_id = ${leadId} AND event = 'lead.engaged'
    `;
    return { ...row, events };
  });
  expect(lead).toEqual({
    status: 'signed_up',
    creator_id: first?.creator_id,
    events: [{ event: 'lead.engaged', source: 'oauth_callback' }],
  });

  // Another browser, the same Twitch account: the same user, creator and code, a second session.
  const other = await browser.newContext();
  const again = await other.newPage();
  await toConsent(again);
  await consent(again, who);
  await again.waitForURL((url) => url.pathname === '/');
  expect(await madeFor(who.id)).toEqual({ ...first, sessions: (first?.sessions ?? 0) + 1 });
  await other.close();
});

test('cancelling at Twitch comes back to /join with the lead token kept, and nothing made', async ({
  page,
}) => {
  const { token } = e2eState().joinLinks.canceller;
  await toConsent(page, `?t=${encodeURIComponent(token)}&ref=maya`);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL((url) => url.pathname === '/join');
  const back = new URL(page.url());
  expect(back.searchParams.get('signin')).toBe('cancelled');
  expect(back.searchParams.get('t')).toBe(token);
  expect(back.searchParams.get('ref')).toBe('MAYA');
  await expect(page.getByRole('status')).toContainText('Twitch sign-in was cancelled');
  // The buttons carry the token on, so trying again keeps the lead's credit.
  await expect(page.locator('main form input[name="t"]')).toHaveValue(token);
  await expectNoAxeViolations(page);
});

test('a callback from another browser, or with a forged state, signs nobody in', async ({
  page,
  browser,
}) => {
  const who = account();
  await toConsent(page);
  // The consent page's link back, opened in a browser that did not start the sign-in.
  const state = new URL(page.url()).searchParams.get('state') ?? '';
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(
    `${e2eState().twitchOrigin}/oauth2/decide?decision=allow&id=${who.id}&login=${who.login}&email=${who.email}&state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent('http://localhost:3100/auth/twitch/callback')}`,
  );
  await stranger.waitForURL((url) => url.pathname === '/join');
  expect(new URL(stranger.url()).searchParams.get('signin')).toBe('expired');
  await expect(stranger.getByRole('status')).toContainText('started in another browser');
  expect(await madeFor(who.id)).toBeNull();
  // A made-up state, in the browser that has the cookie, is refused the same way.
  await page.goto(
    '/auth/twitch/callback?code=abc&state=1.forgedforgedforgedforgedforgedforgedforgedforged',
  );
  await page.waitForURL((url) => url.pathname === '/join');
  expect(new URL(page.url()).searchParams.get('signin')).toBe('expired');
  await stranger.context().close();
});

test('a Twitch account with no verified email is told how to fix it', async ({ page }) => {
  const who = account('');
  await toConsent(page);
  await consent(page, who);
  await page.waitForURL((url) => url.pathname === '/join');
  expect(new URL(page.url()).searchParams.get('signin')).toBe('no_email');
  await expect(page.getByRole('status')).toContainText('no verified email address');
  expect(await madeFor(who.id)).toBeNull();
  // The token was still revoked.
  const issued = (await mockRecord()).tokens.filter((t) => t.userId === who.id);
  expect(issued.map((t) => t.revoked)).toEqual([true]);
});
