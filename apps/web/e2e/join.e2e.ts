import { expect, test } from '@playwright/test';

import { moneyPitch } from '../storefront/pitch';
import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';

/**
 * `/join` (plan 11.2, T31, design 7.3) in a browser, on the real server and database: the pitch in
 * three short lines and the two platform buttons; a link scanner that opens the link, follows
 * every link on the page, or GETs the start URL records nothing; a person's press is recorded
 * once and goes on, through the page's form policy, to the platform's sign-in host with the
 * token and the referral code. Engagement itself waits for the completed sign-in (M1a.24).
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
  const url = `/join?t=${encodeURIComponent(token)}&ref=maya`;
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
  // The press reaches the real /join/start, which records it and names the sign-in start. That
  // start comes with M1a.24 and sends the browser on to Twitch; here the answer does it at once.
  // A form may go there only because /join's policy names Twitch (form-action covers redirects).
  const starts: string[] = [];
  await page.route('**/join/start', async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    // The press carries our own origin, so the CSRF check passes on it alone.
    expect(route.request().headers()['origin']).toMatch(/^http:\/\/localhost:\d+$/);
    expect(response.status()).toBe(303);
    starts.push(response.headers()['location'] ?? '');
    await route.fulfill({
      status: 303,
      headers: { location: 'https://id.twitch.tv/oauth2/authorize?client_id=e2e' },
    });
  });
  // The browser asking Twitch is the proof; that page never loads here (a redirect's target
  // cannot be answered by the test), so the page is closed once it has asked.
  const reachedTwitch = page.waitForRequest((request) =>
    request.url().startsWith('https://id.twitch.tv/oauth2/authorize'),
  );
  await page.setViewportSize(DESKTOP);
  await page.goto(`/join?t=${encodeURIComponent(token)}&ref=maya`);
  const form = page.locator('main form');
  await expect(form.locator('input[name="t"]')).toHaveValue(token);
  await expect(form.locator('input[name="ref"]')).toHaveValue('MAYA');
  await page.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await reachedTwitch;
  const started = new URL(starts[0] ?? '', 'http://localhost');
  expect(started.pathname).toBe('/auth/twitch');
  expect(started.searchParams.get('t')).toBe(token);
  expect(started.searchParams.get('ref')).toBe('MAYA');
  // The press, not yet engagement (a completed sign-in, 11.7): the sequence goes on.
  expect(await engagement(leadId)).toEqual({
    events: ['lead.join_clicked'],
    status: 'in_sequence',
  });
  // Pressed again, on a new page: still one.
  const context = page.context();
  await page.close();
  const second = await context.newPage();
  await second.route('**/join/start', async (route) => {
    await route.fetch({ maxRedirects: 0 });
    await route.fulfill({ status: 303, headers: { location: 'https://id.twitch.tv/oauth2/x' } });
  });
  const again = second.waitForRequest((request) =>
    request.url().startsWith('https://id.twitch.tv/'),
  );
  await second.goto(`/join?t=${encodeURIComponent(token)}`);
  await second.getByRole('button', { name: 'Sign in with Twitch' }).click();
  await again;
  await second.close();
  expect((await engagement(leadId)).events).toEqual(['lead.join_clicked']);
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
