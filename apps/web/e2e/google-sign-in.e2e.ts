import { randomInt } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { newInviter } from './support/creator';
import { e2eState, tablesHolding, withAdmin } from './support/db';
import type { MockGoogleRecord } from './support/mock-google';

/**
 * Google sign-in for YouTube creators (plan 9.1, 10.6, M1a.25) end to end, against the local
 * stand-in for Google the UI checks' server runs: from `/join`'s button through Google's consent
 * and back, signed in, with the user, identity and creator made and the lead moved on. Google
 * proves the person and not a channel, so there is no channel or code yet: the channel check comes
 * next (`channel-check.e2e.ts`), and the public handle says nothing of the address. No token is stored. Cancelling, a state from another
 * browser and an unverified address come back to `/join` saying what happened.
 */

const DESKTOP = { width: 1440, height: 1000 };

/** A Google account no other check signs in with. */
function account(email?: string) {
  const n = randomInt(1_000_000_000);
  return { sub: `1${String(n).padStart(20, '0')}`, email: email ?? `tuber.${n}@example.test` };
}

async function mockRecord(): Promise<MockGoogleRecord> {
  const response = await fetch(`${e2eState().googleOrigin}/__mock/record`);
  return (await response.json()) as MockGoogleRecord;
}

/** From `/join` (with `query`) to Google's consent page. */
async function toConsent(page: Page, query = ''): Promise<void> {
  await page.setViewportSize(DESKTOP);
  await page.goto(`/join${query}`);
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await page.waitForURL(`${e2eState().googleOrigin}/o/oauth2/v2/auth?**`);
  await expect(page.getByRole('heading', { name: 'Mock Google' })).toBeVisible();
}

async function consent(page: Page, who: { sub: string; email: string }, verified = true) {
  await page.getByLabel('Google ID').fill(who.sub);
  await page.getByLabel('Email').fill(who.email);
  await page.getByLabel('Verified').setChecked(verified);
  await page.getByRole('button', { name: 'Continue' }).click();
}

/** Everything the sign-in left in the database for an account. */
async function madeFor(sub: string) {
  return withAdmin(async (sql) => {
    const [row] = await sql<
      {
        user_id: string;
        email: string;
        scopes: string[];
        creator_id: string;
        handle: string;
        channels: number;
        codes: number;
        sessions: number;
      }[]
    >`
      SELECT u.id AS user_id, u.email, i.scopes, c.id AS creator_id, c.handle,
             (SELECT count(*)::int FROM channels ch WHERE ch.creator_id = c.id) AS channels,
             (SELECT count(*)::int FROM creator_codes cc WHERE cc.creator_id = c.id) AS codes,
             (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id) AS sessions
      FROM oauth_identities i
      JOIN users u ON u.id = i.user_id
      JOIN creators c ON c.user_id = u.id
      WHERE i.provider = 'google' AND i.provider_subject = ${sub}
    `;
    return row ?? null;
  });
}

test('signs a YouTube creator in: account made, no channel or code yet, no token kept', async ({
  page,
}) => {
  const who = account();
  await toConsent(page);
  const authorize = new URL(page.url());
  expect(authorize.searchParams.get('scope')).toBe('openid email profile');
  expect(authorize.searchParams.get('access_type')).toBeNull();
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorize.searchParams.get('state')).toMatch(/^\d+\.[A-Za-z0-9_-]{40,}$/);
  await consent(page, who);
  // The next step is showing which channel is theirs (M1a.26, `channel-check.e2e.ts`).
  await page.waitForURL((url) => url.pathname === '/join/channel');
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Dashboard' }),
  ).toBeVisible();
  const cookies = (await page.context().cookies()).map((c) => c.name);
  expect(cookies).toContain('__Host-sp_session');
  expect(cookies).not.toContain('__Host-sp_sign_in');

  const made = await madeFor(who.sub);
  expect(made).toMatchObject({
    email: who.email,
    scopes: [
      'openid',
      'https://www.googleapis.com/auth/userinfo.email',
      'https://www.googleapis.com/auth/userinfo.profile',
    ],
    channels: 0,
    codes: 0,
    sessions: 1,
  });
  expect(made?.handle).toMatch(/^y[0-9]{5}/);

  const issued = (await mockRecord()).tokens.filter((t) => t.subject === who.sub);
  expect(issued).toHaveLength(1);
  expect(await tablesHolding([issued[0]?.accessToken ?? '', issued[0]?.idToken ?? ''])).toEqual([]);
});

test('signing in again finds the same account, and E1’s button moves its lead to signed up', async ({
  page,
  browser,
}) => {
  const { leadId, token } = e2eState().joinLinks.tuber;
  const who = account('signed.up.tuber@example.test');
  await toConsent(page, `?t=${encodeURIComponent(token)}`);
  await consent(page, who);
  await page.waitForURL((url) => url.pathname === '/join/channel');
  const first = await madeFor(who.sub);
  const lead = await withAdmin(async (sql) => {
    const [row] = await sql<{ status: string; creator_id: string | null }[]>`
      SELECT status, creator_id FROM leads WHERE id = ${leadId}
    `;
    const events = await sql<{ source: string }[]>`
      SELECT source FROM funnel_events WHERE subject_id = ${leadId} AND event = 'lead.engaged'
    `;
    return { ...row, engaged: events.map((e) => e.source) };
  });
  expect(lead).toEqual({
    status: 'signed_up',
    creator_id: first?.creator_id,
    engaged: ['oauth_callback'],
  });

  const other = await browser.newContext();
  const again = await other.newPage();
  await toConsent(again);
  await consent(again, who);
  await again.waitForURL((url) => url.pathname === '/join/channel');
  expect(await madeFor(who.sub)).toEqual({ ...first, sessions: (first?.sessions ?? 0) + 1 });
  await other.close();
});

test('cancelling at Google comes back to /join, naming Google, with the invite kept', async ({
  page,
}) => {
  const { code } = await newInviter();
  await toConsent(page, `?ref=${code}`);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL((url) => url.pathname === '/join');
  const back = new URL(page.url());
  expect(Object.fromEntries(back.searchParams)).toEqual({
    signin: 'cancelled',
    with: 'google',
    ref: code,
  });
  await expect(page.getByRole('status')).toContainText('Google sign-in was cancelled');
  await expect(page.locator('main form input[name="ref"]')).toHaveValue(code);
  await expectNoAxeViolations(page);
});

test('a callback from another browser signs nobody in, and the code stays unused', async ({
  page,
  browser,
}) => {
  const who = account();
  await toConsent(page);
  const asked = new URL(page.url()).searchParams;
  const stranger = await (await browser.newContext()).newPage();
  const decide = new URLSearchParams({
    decision: 'allow',
    sub: who.sub,
    email: who.email,
    verified: 'yes',
    state: asked.get('state') ?? '',
    code_challenge: asked.get('code_challenge') ?? '',
    redirect_uri: asked.get('redirect_uri') ?? '',
  });
  await stranger.goto(`${e2eState().googleOrigin}/decide?${decide.toString()}`);
  await stranger.waitForURL((url) => url.pathname === '/join');
  expect(new URL(stranger.url()).searchParams.get('signin')).toBe('expired');
  expect(await madeFor(who.sub)).toBeNull();
  expect((await mockRecord()).tokens.filter((t) => t.subject === who.sub)).toEqual([]);
  await stranger.context().close();
});

test('a Google account with an unverified address is told how to fix it', async ({ page }) => {
  const who = account();
  await toConsent(page);
  await consent(page, who, false);
  await page.waitForURL((url) => url.pathname === '/join');
  expect(new URL(page.url()).searchParams.get('signin')).toBe('no_email');
  await expect(page.getByRole('status')).toContainText('Google account has no verified email');
  expect(await madeFor(who.sub)).toBeNull();
});
