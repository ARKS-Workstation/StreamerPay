import { expect, test, type Page } from '@playwright/test';
import { normalizeEmail } from '@sp/domain';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';
import { UNSUBSCRIBE_ADDRESSES, type UnsubscribeAddress } from './support/state';

/**
 * The unsubscribe and email-preference pages (plan 3.7, 11.2; design 7.3) in a browser, on the
 * real server and database: opening a link changes nothing, the button unsubscribes, the
 * preferences save, the one-click POST works without an origin, and axe finds nothing on each
 * page.
 */

const token = (name: UnsubscribeAddress) => e2eState().unsubscribeTokens[name];

/** What the database holds for an address: its suppression and switches. */
async function stored(name: UnsubscribeAddress) {
  const email = normalizeEmail(UNSUBSCRIBE_ADDRESSES[name]);
  return withAdmin(async (sql) => {
    const [suppression] = await sql<{ reason: string }[]>`
      SELECT reason FROM suppressions WHERE email_normalized = ${email}
    `;
    const [prefs] = await sql<{ lead_mail: boolean; nudges: boolean; recaps: boolean }[]>`
      SELECT lead_mail, nudges, recaps FROM email_preferences WHERE email_normalized = ${email}
    `;
    return { suppression: suppression?.reason ?? null, prefs: prefs ?? null };
  });
}

/** A server kept from an earlier local run remembers; start each check from nothing. */
async function reset(name: UnsubscribeAddress): Promise<void> {
  const email = normalizeEmail(UNSUBSCRIBE_ADDRESSES[name]);
  await withAdmin(async (sql) => {
    await sql`DELETE FROM suppressions WHERE email_normalized = ${email}`;
    await sql`DELETE FROM email_preferences WHERE email_normalized = ${email}`;
  });
}

const switchNamed = (page: Page, name: string) => page.getByRole('switch', { name });

test('opening the link changes nothing; the button unsubscribes and the preferences save', async ({
  page,
}) => {
  await reset('button');
  const t = token('button');

  // A link scanner following both links: nothing changes.
  await page.goto(`/unsubscribe/one-click?t=${t}`);
  await expect(page).toHaveURL(`/unsubscribe?t=${t}`);
  await page.goto(`/unsubscribe?t=${t}`);
  expect(await stored('button')).toEqual({ suppression: null, prefs: null });

  await expect(page.getByRole('heading', { level: 1, name: 'Unsubscribe' })).toBeVisible();
  await expect(page.getByText('Stop lead and launch mail, nudges and recaps to')).toContainText(
    'b•••@example.test',
  );
  await expectNoAxeViolations(page);

  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(page).toHaveURL(`/unsubscribe/preferences?t=${t}`);
  await expect(page.getByRole('heading', { level: 1, name: 'You’re unsubscribed.' })).toBeVisible();
  await expect(page.getByText('Receipts and payout notices still arrive.')).toBeVisible();
  for (const name of ['Lead and launch mail', 'Nudges', 'Recaps']) {
    await expect(switchNamed(page, name)).not.toBeChecked();
  }
  expect(await stored('button')).toEqual({
    suppression: 'unsubscribe',
    prefs: { lead_mail: false, nudges: false, recaps: false },
  });
  await expectNoAxeViolations(page);

  await switchNamed(page, 'Recaps').click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(`/unsubscribe/preferences?t=${t}&saved=1`);
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Email preferences' })).toBeVisible();
  await expect(switchNamed(page, 'Recaps')).toBeChecked();
  await expect(switchNamed(page, 'Nudges')).not.toBeChecked();
  expect(await stored('button')).toEqual({
    suppression: 'unsubscribe',
    prefs: { lead_mail: false, nudges: false, recaps: true },
  });
  await expectNoAxeViolations(page);

  // The unsubscribe page now goes straight to the preferences.
  await page.goto(`/unsubscribe?t=${t}`);
  await expect(page).toHaveURL(`/unsubscribe/preferences?t=${t}`);
});

test("takes the mail provider's one-click POST without an origin; the page's own posts still need ours", async ({
  request,
}) => {
  await reset('oneClick');
  const t = token('oneClick');
  const response = await request.post(`/unsubscribe/one-click?t=${t}`, {
    multipart: { 'List-Unsubscribe': 'One-Click' },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(200);
  expect(await stored('oneClick')).toEqual({
    suppression: 'unsubscribe',
    prefs: { lead_mail: false, nudges: false, recaps: false },
  });

  const refused = await request.post('/unsubscribe/confirm', {
    form: { t: token('visitor') },
    headers: { origin: 'https://evil.example' },
    maxRedirects: 0,
  });
  expect(refused.status()).toBe(403);
  expect(await stored('visitor')).toEqual({ suppression: null, prefs: null });

  const forged = await request.post(`/unsubscribe/one-click?t=1.${'A'.repeat(60)}`, {
    maxRedirects: 0,
  });
  expect(forged.status()).toBe(404);
});

test('an address stopped by a bounce has no switches, only the way to us', async ({ page }) => {
  await page.goto(`/unsubscribe/preferences?t=${token('bounced')}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Email to this address is stopped.' }),
  ).toBeVisible();
  await expect(page.getByRole('switch')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Contact us' })).toHaveAttribute('href', '/contact');
  await expectNoAxeViolations(page);
});

test('a link that is not ours says so, on both pages', async ({ page }) => {
  for (const path of ['/unsubscribe?t=1.not-a-real-token', '/unsubscribe/preferences']) {
    await page.goto(path);
    await expect(
      page.getByRole('heading', { level: 1, name: 'This link doesn’t work.' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Unsubscribe' })).toHaveCount(0);
  }
  await expectNoAxeViolations(page);
});
