import { expect, test } from '@playwright/test';

import { moneyPitch } from '../storefront/pitch';
import { expectNoAxeViolations } from './support/axe';
import { newInviter } from './support/creator';
import { e2eState, withAdmin } from './support/db';

/**
 * `/join` (plan 11.2, T31, design 7.3) in a browser, on the real server and database: the pitch in
 * three short lines and the two platform buttons; a link scanner that opens the link, follows
 * every link on the page, or GETs the start URL records nothing; a person's press is recorded
 * once and goes on, by way of our own `/join/go` page, to the platform's sign-in start with the
 * token and the invite's code, from a direct visit or after the header's link alike. Engagement
 * itself waits for the completed sign-in (`twitch-sign-in.e2e.ts`), and so does the referral
 * (`referral.e2e.ts`).
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const link = (name: 'scanner' | 'clicker') => e2eState().joinLinks[name];

/** The lead's presses and engagement, and its status. */
async function engagement(leadId: string) {
  return withAdmin(async (sql) => {
    const events = await sql<{ event: string }[]>`
      SELECT event FROM funnel_events
      WHERE subject_id = ${leadId} AND event IN ('lead.join_clicked', 'lead.engaged')
      ORDER BY occurred_at
    `;
    const [lead] = await sql<{ status: string }[]>`SELECT status FROM leads WHERE id = ${leadId}`;
    return { events: events.map((e) => e.event), status: lead?.status };
  });
}

test('shows the pitch in three short lines and the two platform buttons', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/join');
  const [first, ...rest] = moneyPitch().split(/(?<=\.)\s+/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(first ?? '');
  await expect(page.locator('main section p')).toHaveText(rest);
  expect(rest).toHaveLength(2);
  const twitch = page.getByRole('button', { name: 'Sign in with Twitch' });
  const google = page.getByRole('button', { name: 'Sign in with Google' });
  await expect(twitch).toHaveAttribute('type', 'submit');
  await expect(google).toHaveAttribute('type', 'submit');
  // The YouTube caption sits above the Google button, not inside it.
  const caption = page.getByText('For YouTube creators', { exact: true });
  expect((await caption.boundingBox())?.y ?? 0).toBeLessThan((await google.boundingBox())?.y ?? 0);
  const form = page.locator('main form');
  await expect(form).toHaveAttribute('method', 'post');
  await expect(form).toHaveAttribute('action', '/join/start');
  await expect(form.locator('input[type=hidden]')).toHaveCount(0);
  // A plain /join is for anyone; the header's "For streamers" leads here.
  await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
  await expect(
    page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'For streamers' }),
  ).toHaveAttribute('href', '/join');
});

test('a link scanner that opens the link and follows its links records nothing', async ({
  page,
  request,
}) => {
  const { leadId, token } = link('scanner');
  const { code } = await newInviter();
  const url = `/join?t=${encodeURIComponent(token)}&ref=${code}`;
  // As a mail provider's scanner: fetch the link, and every link on the page.
  const response = await request.get(url);
  expect(response.status()).toBe(200);
  const hrefs = [...(await response.text()).matchAll(/href="(\/[^"#]*)"/g)].map((m) => m[1] ?? '');
  expect(hrefs.length).toBeGreaterThan(3);
  for (const href of new Set(hrefs)) await request.get(href);
  await request.head(url);
  // The start URL answers only a press (POST); a GET of it starts nothing.
  expect((await request.get(`/join/start?t=${encodeURIComponent(token)}`)).status()).toBe(405);
  // As a scanner that renders the page in a browser.
  await page.goto(url);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
  await expect(page.locator('meta[name="referrer"]')).toHaveAttribute('content', 'same-origin');
  await page.waitForTimeout(500);
  expect(await engagement(leadId)).toEqual({ events: [], status: 'in_sequence' });
});

test('a press is recorded once and goes on to the platform’s sign-in with its token and code', async ({
  page,
}) => {
  const { leadId, token } = link('clicker');
  const { code } = await newInviter();
  await page.setViewportSize(DESKTOP);
  await page.goto(`/join?t=${encodeURIComponent(token)}&ref=${code}`);
  const form = page.locator('main form');
  await expect(form.locator('input[name="t"]')).toHaveValue(token);
  await expect(form.locator('input[name="ref"]')).toHaveValue(code);
  const start = page.waitForRequest(/\/auth\/twitch\?/);
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  // Through /join/go, whose refresh starts the sign-in, on to Twitch's consent page: no form
  // policy stands between it and the platform's own hosts.
  const started = new URL((await start).url());
  await page.waitForURL(`${e2eState().twitchOrigin}/oauth2/authorize?**`);
  expect(started.searchParams.get('t')).toBe(token);
  expect(started.searchParams.get('ref')).toBe(code);
  // The press, not yet engagement (a completed sign-in, 11.7): the sequence goes on.
  expect(await engagement(leadId)).toEqual({
    events: ['lead.join_clicked'],
    status: 'in_sequence',
  });
  // Back returns to /join, not to the hand-over page (which would only send them on again).
  await page.goBack();
  await expect(page).toHaveURL(/\/join\?t=/);
  // Pressed again: still one.
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await page.waitForURL(`${e2eState().twitchOrigin}/oauth2/authorize?**`);
  expect((await engagement(leadId)).events).toEqual(['lead.join_clicked']);
});

test('on a slow connection the hand-over leaves at once, so Back still returns to /join', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/join');
  // Every script file now takes 5 seconds: the page's load (and so the meta refresh) waits for
  // them. Stylesheets are already loaded from /join, as on a phone.
  await page.route(/\/_next\/static\/.*\.js(\?|$)/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    await route.continue();
  });
  const pressed = Date.now();
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await page.waitForURL(`${e2eState().twitchOrigin}/oauth2/authorize?**`, { waitUntil: 'commit' });
  // Well before any script file could load: the inline script moved on, replacing /join/go.
  expect(Date.now() - pressed).toBeLessThan(4000);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.goBack();
  await expect(page).toHaveURL(/\/join$/);
});

test('reached through the header’s link, a press still starts the sign-in', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await page.goto('/');
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'For streamers' })
    .click();
  await expect(page).toHaveURL(/\/join$/);
  await page.getByRole('button', { name: 'Sign in with Google' }).click();
  await page.waitForURL(`${e2eState().googleOrigin}/o/oauth2/v2/auth?**`);
});

test('the hand-over page names the platform, links on, and sends a bad one back', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  // It would leave at once: read the page as served to somebody who pressed the button.
  const served = await page.request.get('/join/go?provider=twitch&ref=maya', {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  const html = await served.text();
  // The hand-over script carries this response's nonce, so the CSP lets it run.
  const nonce = /'nonce-([^']+)'/.exec(served.headers()['content-security-policy'] ?? '')?.[1];
  expect(html).toContain(`<script nonce="${nonce}">location.replace("/auth/twitch?ref=MAYA")`);
  expect(html).toContain('<meta http-equiv="refresh" content="0;url=/auth/twitch?ref=MAYA"');
  expect(html).toContain('Taking you to Twitch');
  expect(html).toContain('href="/auth/twitch?ref=MAYA"');
  expect(html).toMatch(/<meta name="robots" content="noindex, nofollow"/);
  await page.goto('/join/go?provider=myspace');
  await expect(page).toHaveURL(/\/join$/);
});

test('refuses a press posted from another site', async ({ request }) => {
  const { leadId, token } = link('scanner');
  const response = await request.post('/join/start', {
    headers: { origin: 'https://elsewhere.example' },
    form: { provider: 'twitch', t: token },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(403);
  expect((await engagement(leadId)).events).toEqual([]);
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of Object.entries({ desktop: DESKTOP, phone: PHONE })) {
    test(`has no accessibility violations (axe, ${theme}, ${size})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport });
      await context.addCookies([
        { name: 'sp_theme', value: theme, domain: 'localhost', path: '/' },
      ]);
      const page = await context.newPage();
      await page.goto('/join');
      await expectNoAxeViolations(page);
      await context.close();
    });
  }
}
