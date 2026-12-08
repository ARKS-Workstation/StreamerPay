import { expect } from '@playwright/test';
import { setSwitch } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';

/**
 * Waves on the console's Leads page (plan 11.2, P21, 14.2): a founder schedules a wave of the
 * leads waiting, pauses it with a reason and resumes it; the page says when the kill switch holds
 * every wave. Each run takes the start the page offers, a week after the latest wave, so a server
 * kept between local runs changes nothing.
 */

const DESKTOP = { width: 1440, height: 1000 };

async function addLeads(count: number): Promise<void> {
  const tag = `${process.pid}_${test.info().workerIndex}_${Date.now()}`;
  await withAdmin(async (sql) => {
    for (let i = 0; i < count; i += 1) {
      const email = `wave.e2e.${tag}.${i}@example.com`;
      await sql`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, form_date)
        VALUES (${email}, ${email}, '01900000-0000-7000-8000-0000000000e1', true, '2026-11-12')
      `;
    }
  });
}

test('schedules a wave of the leads waiting, pauses it with a reason and resumes it', async ({
  page,
}) => {
  await addLeads(3);
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads');
  await expect(page.getByRole('heading', { level: 1, name: 'Leads' })).toBeVisible();
  const waiting = Number(await page.locator('[data-waiting]').getAttribute('data-waiting'));
  expect(waiting).toBeGreaterThanOrEqual(3);
  await expectNoAxeViolations(page);

  // Schedule: the start offered is the earliest allowed, and fewer than 100 waiting go together.
  await page.getByRole('button', { name: 'Schedule a wave' }).click();
  const dialog = page.getByRole('dialog', { name: 'Schedule a wave' });
  await expect(dialog.getByLabel('Leads')).toHaveValue(String(Math.min(waiting, 100)));
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Schedule' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await dialog.getByLabel('Reason').fill('UI check: a small wave');
  await dialog.getByRole('button', { name: 'Schedule' }).click();
  await expect(dialog).toBeHidden();

  // The newest wave is the first row: scheduled, with the leads it took.
  const row = page.locator('tbody tr').first();
  await expect(row.getByText('Scheduled')).toBeVisible();
  await expect(row.getByRole('cell').nth(1)).toHaveText(String(Math.min(waiting, 300)));
  await expect(page.locator('[data-waiting]')).toHaveAttribute(
    'data-waiting',
    String(waiting - Math.min(waiting, 300)),
  );

  // Pause it with a reason: the state and the note say who and why.
  await row.getByRole('button', { name: 'Pause' }).click();
  const pause = page.getByRole('dialog', { name: 'Pause this wave?' });
  await pause.getByLabel('Reason').fill('UI check: hold it');
  await pause.getByRole('button', { name: 'Pause' }).click();
  await expect(pause).toBeHidden();
  await expect(row.getByText('Paused', { exact: true })).toBeVisible();
  await expect(row.getByText(/: UI check: hold it$/)).toBeVisible();
  await expectNoAxeViolations(page);

  // Resume it.
  await row.getByRole('button', { name: 'Resume' }).click();
  const resume = page.getByRole('dialog', { name: 'Resume this wave?' });
  await resume.getByLabel('Reason').fill('UI check: go on');
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(resume).toBeHidden();
  await expect(row.getByText('Scheduled')).toBeVisible();

  // Each change is in the audit log.
  const actions = await withAdmin(
    (sql) => sql<{ action: string }[]>`
      SELECT action FROM audit_log WHERE reason LIKE 'UI check: %' AND entity LIKE 'lead_wave:%'
      ORDER BY at DESC, id DESC LIMIT 3
    `,
  );
  expect(actions.map((a) => a.action)).toEqual([
    'lead_wave.resume',
    'lead_wave.pause',
    'lead_wave.schedule',
  ]);
});

test('says when the kill switch holds every wave', async ({ page }) => {
  const founderId = e2eState().founderUserId;
  await withAdmin((sql) =>
    setSwitch(sql, 'lead_waves', false, { founderId, reason: 'UI check: hold all waves' }),
  );
  try {
    await page.setViewportSize(DESKTOP);
    await page.goto('/console/leads');
    const banner = page.getByRole('status').filter({ hasText: 'Lead waves are paused' });
    await expect(banner).toContainText('nothing goes out until it is back on');
    await expect(banner.getByRole('link', { name: 'Kill switches' })).toHaveAttribute(
      'href',
      '/console/switches',
    );
    await expectNoAxeViolations(page);
  } finally {
    await withAdmin((sql) =>
      setSwitch(sql, 'lead_waves', true, { founderId, reason: 'UI check: waves back on' }),
    );
  }
});
