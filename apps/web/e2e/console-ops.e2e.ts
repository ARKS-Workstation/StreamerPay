import { expect, test, type Page } from '@playwright/test';
import { termSettings } from '@sp/config';
import { issueConsoleInvite } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { asFounder, withAdmin } from './support/db';
import { press } from './support/press';

/**
 * The console's kill switches, settings and audit log (plan 3.8, 14.2; design 7.2): a founder
 * signs in with a passkey, pauses a switch with a reason and finds its audit row and diff; the
 * Settings table shows every agreed term with its config key; axe on each page.
 */

const DESKTOP = { width: 1280, height: 900 };

/** Signs a new owner in for real: an invite, a virtual passkey, registration. */
async function signIn(page: Page): Promise<string> {
  const email = `ops-${process.pid}-${test.info().workerIndex}-${test.info().repeatEachIndex}@example.test`;
  const link = await withAdmin((sql) => issueConsoleInvite(sql, { email, now: new Date() }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.goto(`/console/register#${link.token}`);
  await press(page.getByRole('button', { name: 'Create passkey' }));
  await expect(page).toHaveURL(/\/console\/account\?add$/);
  return email;
}

test('signs in, pauses a switch with a reason, and finds its audit row and diff', async ({
  browser,
}) => {
  const page = await (await browser.newContext({ viewport: DESKTOP })).newPage();
  const email = await signIn(page);

  await page.goto('/console/switches');
  const row = page.locator('[data-switch="agent_nudges"]');
  await expect(row.getByText('Running')).toBeVisible();
  await row.getByRole('switch', { name: 'Agent nudges' }).click();
  const dialog = page.getByRole('dialog', { name: 'Pause agent nudges?' });
  await expect(dialog).toContainText('No agent nudge goes to any streamer until it resumes.');
  // The switch moves only once the change is saved (behind the modal, out of the a11y tree).
  await expect(row.locator('[role="switch"]')).toHaveAttribute('aria-checked', 'true');
  await dialog.getByRole('button', { name: 'Pause' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await expectNoAxeViolations(page);
  await dialog.getByLabel('Reason').fill('Nudge copy needs a fix before the next send');
  await dialog.getByRole('button', { name: 'Pause' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByText('Paused')).toBeVisible();
  await expect(row.getByRole('switch', { name: 'Agent nudges' })).not.toBeChecked();
  await expect(row).toContainText(`by ${email}`);

  await page.goto('/console/audit-log?q=agent_nudges');
  const entry = page
    .getByRole('row')
    .filter({ hasText: 'Nudge copy needs a fix before the next send' })
    .first();
  await expect(entry).toContainText(email);
  await expect(entry).toContainText('runtime_switch.change');
  await expect(entry).toContainText('runtime_switch:agent_nudges');
  await entry.focus();
  await page.keyboard.press('Enter');
  const diff = page.locator('[data-audit-diff]');
  await expect(
    diff.locator('[data-kind="removed"]').filter({ hasText: '"isOn": true' }),
  ).toHaveText(/^− /);
  await expect(diff.locator('[data-kind="added"]').filter({ hasText: '"isOn": false' })).toHaveText(
    /^\+ /,
  );
  await expectNoAxeViolations(page);

  // Put it back, as a founder would.
  await page.goto('/console/switches');
  await row.getByRole('switch', { name: 'Agent nudges' }).click();
  const resume = page.getByRole('dialog', { name: 'Resume agent nudges?' });
  await resume.getByLabel('Reason').fill('Copy fixed');
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(row.getByText('Running')).toBeVisible();
  await page.context().close();
});

test('a change whose answer is lost says so, and its dialog still closes', async ({ browser }) => {
  const page = await (await asFounder(browser, { viewport: DESKTOP })).newPage();
  await page.goto('/console/switches');
  await page.route('**/console/api/switches/**', (route) => route.abort());
  await page.locator('[data-switch="overlay_alerts"]').getByRole('switch').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason').fill('Checking what a lost connection says');
  await dialog.getByRole('button', { name: /^(Pause|Resume) overlay alerts$/ }).click();
  await expect(
    dialog.getByText('We couldn’t reach StreamerPay. Reload to see whether it changed.'),
  ).toBeVisible();
  await expect(dialog.getByLabel('Reason')).toHaveValue('Checking what a lost connection says');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await page.context().close();
});

test('shows every agreed term read-only, with its config key', async ({ browser }) => {
  const context = await asFounder(browser, { viewport: DESKTOP });
  const page = await context.newPage();
  await page.goto('/console/settings');
  const table = page.getByRole('table', { name: 'Agreed terms' });
  const key = (name: string) =>
    table.getByRole('row').filter({ has: page.getByRole('cell', { name, exact: true }) });
  await expect(table.locator('tbody tr')).toHaveCount(termSettings().length);
  await expect(key('code_discount_bps')).toContainText('10%');
  await expect(key('creator_bps')).toContainText('30%');
  await expect(key('boost_creator_bps')).toContainText('50%');
  await expect(key('game.cozy.list_price_cents')).toContainText('$9.99 (placeholder)');
  await expect(key('game.horror.list_price_cents')).toContainText('$29.99');
  await expect(key('payout_min_cents')).toContainText('$50.00');
  await expect(key('first_payout_min_cents')).toContainText('$25.00');
  // Nothing on the page edits them.
  await expect(page.locator('main').getByRole('textbox')).toHaveCount(0);
  await expect(page.locator('main').getByRole('button')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await context.close();
});

test('has no accessibility violations on the switches and the audit log (axe, phone)', async ({
  browser,
}) => {
  const context = await asFounder(browser, { viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  for (const path of ['/console/switches', '/console/settings', '/console/audit-log']) {
    await page.goto(path);
    await expectNoAxeViolations(page);
  }
  await context.close();
});
