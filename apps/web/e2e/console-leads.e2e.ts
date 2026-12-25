import { readFileSync } from 'node:fs';

import { expect } from '@playwright/test';
import { createLeadWave, setSwitch } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { e2eState, withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { storeLeadReply } from './support/replies';
import { REPLIES_READ } from './support/replies-read';

/**
 * The console's Leads page (plan 11.1, 11.2, P21, 14.2): a founder imports the form's CSV after
 * checking its columns and outcomes, and the channel links from old replies; schedules a wave of
 * the leads waiting, pauses it with a reason and resumes it; finds a lead and opens their page; the
 * Leads page says when the kill switch holds every wave. Each run takes the start the page offers,
 * a week after the latest wave, and tags the fixture's addresses, so a server kept between local
 * runs changes nothing.
 */

const DESKTOP = { width: 1440, height: 1000 };

// The import adds leads that the wave test counts as waiting: one at a time, in order.
test.describe.configure({ mode: 'default' });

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

/**
 * The lead import fixture (tools/leads-import/fixtures) with each address made this run's own:
 * the tag goes before the "@" or the "+", so the two Gmail spellings of one person still match.
 */
function taggedFixture(tag: string): string {
  const text = readFileSync(
    new URL('../../../tools/leads-import/fixtures/leads.csv', import.meta.url),
    'utf8',
  );
  return text.replace(/([A-Za-z0-9.]+)((?:\+[A-Za-z0-9]+)?@)/g, `$1${tag}$2`);
}

test('imports the form’s CSV: columns, outcomes with reasons, an audited import', async ({
  page,
}) => {
  const tag = `x${process.pid}${test.info().workerIndex}${Date.now()}`;
  // What the fixture expects already known: a creator, an unsubscribe and an earlier lead.
  await withAdmin(async (sql) => {
    const creator = `creatorstreams${tag}@example.com`;
    const [user] = await sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${creator}, ${creator}) RETURNING id
    `;
    await sql`INSERT INTO creators (user_id, handle) VALUES (${user?.id ?? ''}, ${`c_${tag.slice(-17)}`})`;
    await sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${`gone${tag}@example.com`}, 'complaint', 'e2e')
    `;
    const old = `oldlead${tag}@example.com`;
    await sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
      VALUES (${old}, ${old}, '01900000-0000-7000-8000-0000000000e2', true)
    `;
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads#import');
  const section = page.getByRole('region', { name: 'Import leads' });
  await section.getByLabel('The form’s CSV file').setInputFiles({
    name: 'leads.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(taggedFixture(tag)),
  });

  // The columns it found, and one tile per outcome.
  await expect(section.getByLabel('Email', { exact: true })).toHaveValue('Email Address');
  await expect(section.getByLabel('Name', { exact: true })).toHaveValue('Your name');
  const tile = (key: string) => section.locator(`[data-tile="${key}"] .t-mono-lg`);
  await expect(tile('new')).toHaveText('4');
  await expect(tile('duplicate')).toHaveText('3');
  await expect(tile('bad_domain')).toHaveText('1');
  await expect(tile('suppressed')).toHaveText('1');
  await expect(tile('no_address')).toHaveText('2');
  // Each row not imported says why.
  const rows = section.getByRole('table', { name: 'Rows not imported, or imported with a note' });
  await expect(
    rows.getByRole('row').filter({ hasText: `someone${tag}@nomail.example` }),
  ).toContainText('The domain takes no mail');
  await expect(rows.getByRole('row').filter({ hasText: `gone${tag}@example.com` })).toContainText(
    'Unsubscribed, bounced or complained before',
  );
  await expectNoAxeViolations(page);

  // A field the file does not hold: the preview reads it again, the counts stay.
  await section.getByLabel('Name', { exact: true }).selectOption({ label: 'Not in the file' });
  await expect(section.getByLabel('Name', { exact: true })).toHaveValue('');
  await expect(tile('new')).toHaveText('4');
  await section.getByLabel('Name', { exact: true }).selectOption('Your name');
  await expect(section.getByLabel('Name', { exact: true })).toHaveValue('Your name');
  // By keyboard: each arrow press checks the file again, and the select keeps focus throughout.
  // A column feeds one field: giving Notes the Channel column takes it from Channel URL.
  const notes = section.getByLabel('Notes', { exact: true });
  await notes.focus();
  await page.keyboard.press('ArrowUp');
  await expect(notes).toHaveValue('Channel');
  await expect(section.getByLabel('Channel URL', { exact: true })).toHaveValue('');
  await expect(tile('new')).toHaveText('4');
  await expect(notes).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(notes).toHaveValue('Comments');
  await expect(notes).toBeFocused();
  await section.getByLabel('Channel URL', { exact: true }).selectOption('Channel');
  await expect(notes).toHaveValue('Comments');
  await expect(section.getByLabel('Channel URL', { exact: true })).toHaveValue('Channel');
  // Arrowing past a column another field holds borrows it only while it is chosen.
  const name = section.getByLabel('Name', { exact: true });
  await name.focus();
  await page.keyboard.press('ArrowUp');
  await expect(name).toHaveValue('Timestamp');
  await expect(section.getByLabel('Form date', { exact: true })).toHaveValue('');
  await page.keyboard.press('ArrowDown');
  await expect(name).toHaveValue('Your name');
  await expect(section.getByLabel('Form date', { exact: true })).toHaveValue('Timestamp');
  await expect(tile('new')).toHaveText('4');
  await name.blur();

  // A new check that fails keeps the columns as chosen, with a way to check again.
  await page.route('**/console/api/leads/preview', (route) => route.abort());
  await section.getByLabel('Dates in the file').selectOption('mdy');
  const retry = section.getByRole('alert').filter({ hasText: 'That didn’t work. Try again.' });
  await expect(retry).toBeVisible();
  await expect(section.getByLabel('Name', { exact: true })).toHaveValue('Your name');
  const checkAgain = section.getByRole('button', { name: 'Check again' });
  // Failing again: the message is a new alert (announced again), and focus stays on the button.
  const first = await retry.elementHandle();
  await checkAgain.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => first?.evaluate((node) => node.isConnected)).toBe(false);
  await expect(retry).toBeVisible();
  await expect(checkAgain).toBeFocused();
  // Answered at last: the button goes with the problem, and focus is on the outcome it brought.
  await page.unroute('**/console/api/leads/preview');
  await page.keyboard.press('Enter');
  await expect(tile('new')).toHaveText('4');
  await expect(retry).toHaveCount(0);
  await expect(section.getByRole('list', { name: 'Outcomes' })).toBeFocused();
  // An answer that would come back the same is said without Check again; pressed Check again
  // getting one, focus goes to that message.
  await page.route('**/console/api/leads/preview', (route) => route.abort());
  await section.getByLabel('Dates in the file').selectOption('dmy');
  await expect(retry).toBeVisible();
  await page.unroute('**/console/api/leads/preview');
  await page.route('**/console/api/leads/preview', (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({
        error: { code: 'invalid_request', message: 'The request is malformed.' },
      }),
    }),
  );
  await checkAgain.focus();
  await page.keyboard.press('Enter');
  const malformed = section.getByRole('alert').filter({ hasText: 'The request is malformed.' });
  await expect(malformed).toBeFocused();
  await expect(section.getByRole('button', { name: 'Check again' })).toHaveCount(0);
  await page.unroute('**/console/api/leads/preview');
  await section.getByLabel('Dates in the file').selectOption('iso');
  await expect(tile('new')).toHaveText('4');

  // Nothing is written until the import.
  const count = () =>
    withAdmin(
      (sql) => sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM leads WHERE email_normalized LIKE ${`%${tag}%`}
      `,
    ).then(([row]) => row?.n ?? 0);
  expect(await count()).toBe(1);
  await section.getByRole('button', { name: 'Import 4 leads' }).click();
  await expect(section.getByRole('status')).toHaveText('Imported 4 leads from leads.csv.');
  expect(await count()).toBe(5);
  const [audit] = await withAdmin(
    (sql) => sql<{ actor: string; file: string }[]>`
      SELECT actor, after->>'file' AS file FROM audit_log
      WHERE action = 'lead.import' ORDER BY at DESC, id DESC LIMIT 1
    `,
  );
  expect(audit).toEqual({ actor: `founder:${e2eState().founderUserId}`, file: 'leads.csv' });

  // A file whose email column has another name: the founder chooses it.
  await section.getByLabel('The form’s CSV file').setInputFiles({
    name: 'contacts.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`Your name,Contact email\nBea,bea.${tag}@example.com\n`),
  });
  const email = section.getByLabel('Email', { exact: true });
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  // Said on the Email select, and announced.
  await expect(email).toHaveAccessibleDescription(/No column holds the email address/);
  await expect(section.getByRole('alert')).toHaveText(
    'No column holds the email address: choose the one that does.',
  );
  await expect(section.getByRole('button', { name: /^Import/ })).toHaveCount(0);
  await expectNoAxeViolations(page);
  await email.selectOption('Contact email');
  await expect(tile('new')).toHaveText('1');
  await expect(section.getByRole('button', { name: 'Import 1 lead' })).toBeVisible();

  // A file it cannot read says where: the line and the column.
  await section.getByLabel('The form’s CSV file').setInputFiles({
    name: 'broken.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Email,Your name\nbea@example.com,"Bea\n'),
  });
  await expect(section.getByRole('alert')).toHaveText(
    'Line 2, column 2: a quoted field never ends',
  );
  await expect(section.getByRole('button', { name: /^Import/ })).toHaveCount(0);

  // The list shows them, newest first, with their status; a status filters it.
  const list = page.getByRole('table', { name: 'Leads', exact: true });
  const maya = list.getByRole('row').filter({ hasText: `maya.plays${tag}@gmail.com` });
  await expect(maya).toContainText('Maya');
  await expect(maya).toContainText('Imported');
  await page
    .getByRole('list', { name: 'Lead status' })
    .getByRole('link', { name: /^Imported/ })
    .click();
  await expect(page).toHaveURL(/status=imported/);
  await expect(
    page.getByRole('list', { name: 'Lead status' }).getByRole('link', { name: /^Imported/ }),
  ).toHaveAttribute('aria-current', 'true');
  await expectNoAxeViolations(page);
});

test('imports the channel links from old replies: found, ticked, audited', async ({ page }) => {
  const tag = `r${process.pid}${test.info().workerIndex}${Date.now()}`;
  const mailbox = readFileSync(
    new URL('../../../tools/leads-import/fixtures/replies.mbox', import.meta.url),
    'utf8',
  ).replace(/([A-Za-z0-9.]+)@example\.com/g, `$1${tag}@example.com`);
  await withAdmin(async (sql) => {
    for (const name of ['maya.plays', 'bo', 'cy', 'ada', 'hal']) {
      const email = `${name}${tag}@example.com`;
      await sql`
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
        VALUES (${email}, ${email}, '01900000-0000-7000-8000-0000000000e3', true)
      `;
    }
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads#replies');
  const section = page.getByRole('region', { name: 'Import old replies' });
  const input = section.getByLabel('The mailbox export');
  const upload = (name: string, buffer: Buffer) =>
    input.setInputFiles({ name, mimeType: 'application/mbox', buffer });
  await upload('replies.mbox', Buffer.from(mailbox));

  const tile = (key: string) => section.locator(`[data-tile="${key}"] .t-mono-lg`);
  await expect(tile('link')).toHaveText('2');
  await expect(tile('stop')).toHaveText('1');
  await expect(tile('no_link')).toHaveText('2');
  await expect(tile('not_a_lead')).toHaveText('7');
  await expect(
    section.getByText('2 replies without a link were not read by Claude. Claude stopped answering'),
  ).toBeVisible();
  const found = section.getByRole('group', { name: 'Channel links' });
  const maya = found.getByRole('checkbox', { name: `maya.plays${tag}@example.com` });
  const bo = found.getByRole('checkbox', { name: `bo${tag}@example.com` });
  await expect(maya).toBeChecked();
  await expect(maya).toHaveAccessibleDescription('twitch.tv/maya_plays');
  await expect(found.getByRole('link', { name: 'youtube.com/@BoBuilds' })).toHaveAttribute(
    'href',
    'https://youtube.com/@BoBuilds',
  );
  await expect(section.getByRole('region', { name: 'Asked to stop' })).toContainText(
    `ada${tag}@example.com`,
  );
  await expect(section.getByRole('row').filter({ hasText: `hal${tag}@` })).toContainText(
    'No link found, and not read by Claude',
  );
  // Of people who are no leads of ours, only the number.
  await expect(section).not.toContainText('sam@shop.example');
  await expectNoAxeViolations(page);

  // By keyboard: one link less, then the import, whose line keeps the focus.
  await bo.focus();
  await page.keyboard.press('Space');
  await expect(bo).not.toBeChecked();
  const commit = section.getByRole('button', { name: 'Import 1 link and 1 request to stop' });
  await commit.focus();
  await page.keyboard.press('Enter');
  const status = section.getByRole('status');
  await expect(status).toHaveText('Imported 1 link and 1 request to stop from replies.mbox.');
  await expect(status).toBeFocused();
  await expect(section.getByRole('button', { name: /^Import/ })).toHaveCount(0);
  const leads = await withAdmin(
    (sql) => sql<{ name: string; url: string | null; status: string }[]>`
      SELECT split_part(email, ${tag}, 1) AS name, channel_url_hint AS url, status FROM leads
      WHERE email LIKE ${`%${tag}@example.com`} ORDER BY email
    `,
  );
  expect(leads).toEqual([
    { name: 'ada', url: null, status: 'unsubscribed' },
    { name: 'bo', url: null, status: 'imported' },
    { name: 'cy', url: null, status: 'imported' },
    { name: 'hal', url: null, status: 'imported' },
    { name: 'maya.plays', url: 'https://www.twitch.tv/maya_plays', status: 'imported' },
  ]);

  // What it cannot take, it says: too large without sending it, or no columns it knows.
  await upload('all-mail.mbox', Buffer.alloc(10_000_001, 'x'));
  await expect(section.getByRole('alert')).toContainText('That file is over 10 MB.');
  await upload('replies.csv', Buffer.from('Name,Address\nMaya,maya@example.com'));
  await expect(section.getByRole('alert')).toContainText('Name its columns From, Body');
  await expectNoAxeViolations(page);
});

test('leaves what Claude is not sure of to the founder, on a phone too', async ({ page }) => {
  await page.route('**/console/api/leads/replies', (route) =>
    route.fulfill({ json: REPLIES_READ }),
  );
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/console/leads#replies');
  const section = page.getByRole('region', { name: 'Import old replies' });
  await section.getByLabel('The mailbox export').setInputFiles({
    name: 'replies.mbox',
    mimeType: 'application/mbox',
    buffer: Buffer.from('x'),
  });
  const sure = section.getByRole('group', { name: 'Channel links' }).getByRole('checkbox');
  const unsure = section.getByRole('group', { name: 'Not sure' }).getByRole('checkbox');
  await expect(sure).toHaveCount(2);
  await expect(sure.last()).toHaveAccessibleDescription(
    'twitch.tv/cy_after_dark, from a name in their words',
  );
  await expect(unsure).not.toBeChecked();
  await expect(section.getByRole('button', { name: 'Import 2 links' })).toBeVisible();
  await unsure.check();
  await expect(section.getByRole('button', { name: 'Import 3 links' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expectNoAxeViolations(page);
  // With nothing ticked there is nothing to import, and the button says so.
  for (const box of [sure.first(), sure.last(), unsure]) await box.uncheck();
  await expect(section.getByRole('button', { name: 'Import links' })).toHaveAccessibleDescription(
    'Nothing to import from this file.',
  );
});

test('schedules a wave of the leads waiting, pauses, resumes and unschedules it', async ({
  page,
}) => {
  const tag = `${process.pid}_${test.info().workerIndex}_${Date.now()}`;
  await addLeads(3);
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads');
  await expect(page.getByRole('heading', { level: 1, name: 'Leads' })).toBeVisible();
  const waiting = Number(await page.locator('[data-waiting]').getAttribute('data-waiting'));
  expect(waiting).toBeGreaterThanOrEqual(3);
  const size = Math.min(waiting, 300);
  await expectNoAxeViolations(page);

  // Schedule: the start offered is the first free one, and fewer than 100 waiting go together.
  await page.getByRole('button', { name: 'Schedule a wave' }).click();
  const dialog = page.getByRole('dialog', { name: 'Schedule a wave' });
  const leads = dialog.getByLabel('Leads');
  await expect(leads).toHaveValue(String(Math.min(waiting, 100)));
  await expectNoAxeViolations(page);
  // Each problem shows on its own field, and focus moves to the first.
  await leads.fill('0');
  await dialog.getByRole('button', { name: 'Schedule' }).click();
  await expect(leads).toBeFocused();
  await expect(leads).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.getByLabel('Reason')).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await leads.fill(String(Math.min(waiting, 100)));
  await dialog.getByLabel('Reason').fill(`UI check: a small wave ${tag}`);
  await dialog.getByRole('button', { name: 'Schedule' }).click();
  await expect(dialog).toBeHidden();

  // The wave's own row: scheduled, with the leads it took.
  const [scheduled] = await withAdmin(
    (sql) => sql<{ entity: string }[]>`
      SELECT entity FROM audit_log WHERE reason = ${`UI check: a small wave ${tag}`}
    `,
  );
  const id = scheduled?.entity.replace('lead_wave:', '') ?? '';
  const row = page.locator(`tr[data-row="${id}"]`);
  await expect(row.getByText('Scheduled')).toBeVisible();
  await expect(row.getByRole('cell').nth(1)).toHaveText(String(size));
  await expect(page.locator('[data-waiting]')).toHaveAttribute(
    'data-waiting',
    String(waiting - size),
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

  // Resume it: it has not started, so it starts as planned.
  await row.getByRole('button', { name: 'Resume' }).click();
  const resume = page.getByRole('dialog', { name: 'Resume this wave?' });
  await expect(resume).toContainText('starts as planned');
  await resume.getByLabel('Reason').fill('UI check: go on');
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(resume).toBeHidden();
  await expect(row.getByText('Scheduled')).toBeVisible();

  // Unschedule it: its leads wait again, and it stays as a record.
  await row.getByRole('button', { name: 'Unschedule' }).click();
  const unschedule = page.getByRole('dialog', { name: 'Unschedule this wave?' });
  await expect(unschedule).toContainText('go back to waiting');
  await unschedule.getByLabel('Reason').fill('UI check: not this week');
  await unschedule.getByRole('button', { name: 'Unschedule' }).click();
  await expect(unschedule).toBeHidden();
  await expect(row.getByText('Unscheduled', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(page.locator('[data-waiting]')).toHaveAttribute('data-waiting', String(waiting));

  // Each change is in the audit log.
  const actions = await withAdmin(
    (sql) => sql<{ action: string }[]>`
      SELECT action FROM audit_log WHERE entity = ${`lead_wave:${id}`} ORDER BY at, id
    `,
  );
  expect(actions.map((a) => a.action)).toEqual([
    'lead_wave.schedule',
    'lead_wave.pause',
    'lead_wave.resume',
    'lead_wave.unschedule',
  ]);
});

test('pauses a wave whose emails have all gone, for as long as its leads may get E3', async ({
  page,
}) => {
  const email = `done.e2e.${process.pid}_${test.info().workerIndex}_${Date.now()}@example.com`;
  const at = (day: string) => new Date(`2025-10-${day}T15:00:00Z`);
  const { leadId, waveId } = await withAdmin(async (sql) => {
    const [lead] = await sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
      VALUES (${email}, ${email}, '01900000-0000-7000-8000-0000000000e3', true) RETURNING id
    `;
    const id = lead?.id ?? '';
    const wave = await sql.begin((tx) =>
      createLeadWave(tx, {
        ...{ startsAt: at('06'), leadIds: [id], createdBy: null, now: at('05') },
      }),
    );
    for (const [step, day] of [
      [1, '06'],
      [2, '10'],
    ] as const) {
      await sql`
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id,
                              idempotency_key, sent_at)
        VALUES (${email}, ${id}, 'sequence', ${step}, ${`lead.e${step}`}, ${`had:${step}:${id}`},
                ${at(day)})
      `;
    }
    await sql`UPDATE leads SET status = 'in_sequence' WHERE id = ${id}`;
    return { leadId: id, waveId: wave.id };
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads');
  const row = page.locator(`tr[data-row="${waveId}"]`);
  await expect(row.getByText('Done', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Pause' }).click();
  const pause = page.getByRole('dialog', { name: 'Pause this wave?' });
  await expect(pause).toContainText('get none about the next playtest or launch');
  await pause.getByLabel('Reason').fill('UI check: too many complaints');
  await pause.getByRole('button', { name: 'Pause' }).click();
  await expect(pause).toBeHidden();
  await expect(row.getByText('Paused', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Resume' }).click();
  const resume = page.getByRole('dialog', { name: 'Resume this wave?' });
  await resume.getByLabel('Reason').fill('UI check: go on');
  await resume.getByRole('button', { name: 'Resume' }).click();
  await expect(row.getByText('Done', { exact: true })).toBeVisible();

  // Once nobody in it can get E3, there is nothing to pause.
  await withAdmin((sql) => sql`UPDATE leads SET status = 'not_a_streamer' WHERE id = ${leadId}`);
  await page.reload();
  await expect(row.getByText('Done', { exact: true })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
});

test('stops emails to an address for somebody who asked, and says what happened', async ({
  page,
}) => {
  const email = `stop.e2e.${process.pid}_${test.info().workerIndex}_${Date.now()}@example.com`;
  await withAdmin(
    (sql) => sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status)
      VALUES (${email}, ${email}, '01900000-0000-7000-8000-0000000000e3', true, 'in_sequence')
    `,
  );
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads');
  const lead = page
    .getByRole('table', { name: 'Leads', exact: true })
    .getByRole('row')
    .filter({ hasText: email });
  await expect(lead).toContainText('In sequence');
  const section = page.getByRole('region', { name: 'Stop emails to an address' });
  const field = section.getByLabel('Email');
  const stop = section.getByRole('button', { name: 'Stop emails' });

  // What is no address is said on the field, which has the keyboard; nothing is asked yet.
  for (const wrong of ['', 'maya', 'Maya maya@example.com']) {
    await field.fill(wrong);
    await field.press('Enter');
    await expect(field).toHaveAccessibleDescription('Type one email address.');
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(field).toBeFocused();
  }
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // The dialog names the address and says what stops; it needs a reason without an address in it.
  await field.fill(` ${email} `);
  await stop.click();
  const dialog = page.getByRole('dialog', { name: 'Stop emails to this address?' });
  await expect(dialog).toContainText(`recaps to ${email}, and`);
  await expect(dialog).toContainText(
    'Receipts, payout notices and codes they ask for still arrive.',
  );
  await expectNoAxeViolations(page);
  const confirm = dialog.getByRole('button', { name: 'Stop emails' });
  await confirm.click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  const reason = dialog.getByLabel('Reason');
  await reason.fill(`${email} wrote to us`);
  await confirm.click();
  await expect(dialog.getByText('Leave the address out of the reason')).toBeVisible();
  await reason.fill('UI check: asked by reply');
  await confirm.click();
  await expect(dialog).toBeHidden();

  // It says what it did, and the list below shows it.
  const status = section.getByRole('status');
  await expect(status).toHaveText(
    `Stopped. ${email} gets no more invitations, news, tips or recaps.`,
  );
  await expect(field).toHaveValue('');
  await expect(lead).toContainText('Unsubscribed');
  await expectNoAxeViolations(page);
  const [stored] = await withAdmin(
    (sql) => sql`SELECT reason, source FROM suppressions WHERE email_normalized = ${email}`,
  );
  expect(stored).toEqual({
    reason: 'unsubscribe',
    source: `founder:${e2eState().founderUserId}`,
  });

  // Once more does no harm, and says so.
  await field.fill(email);
  await stop.click();
  await reason.fill('UI check: pressed again');
  await confirm.click();
  await expect(status).toHaveText(`${email} was stopped already. Nothing changed.`);
});

/** A lead of this run's own, with one email more on record than two pages of messages hold. */
async function leadWithLongHistory(email: string): Promise<string> {
  const id = await withAdmin(async (sql) => {
    const [lead] = await sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, name, channel_url_hint, import_batch_id, mx_ok)
      VALUES (${email}, ${email}, '<img src="x" onerror="window.hacked = true">',
              'https://www.twitch.tv/mia_plays', '01900000-0000-7000-8000-0000000000e4', true)
      RETURNING id
    `;
    const leadId = lead?.id ?? '';
    // Held back by a pause, 40 times: each is a message that did not go.
    await sql`
      INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, idempotency_key,
                            created_at, cancelled_at, cancel_reason)
      SELECT ${email}, ${leadId}, 'sequence', 1, 'lead.e1', 'sequence:' || ${leadId} || ':' || n,
             t.at, t.at, 'paused'
      FROM (SELECT n, timestamptz '2026-11-01 08:00Z' + n * interval '1 hour' AS at
            FROM generate_series(1, 40) n) t
    `;
    return leadId;
  });
  await storeLeadReply({
    lead: { id, email },
    at: new Date('2026-11-04T08:14:00Z'),
    subject: '</a><script>window.hacked = true</script>',
    text: `<b onclick="window.hacked = true">Stop?</b> https://www.twitch.tv/${'w'.repeat(700)}`,
    classification: {
      summary: 'Asks something.',
      channel_urls: [],
      question_topics: [],
      category: 'question',
      confidence: 'low',
      needs_human: true,
    },
  });
  return id;
}

test('finds a lead, shows all there was, and stops their emails from their page', async ({
  page,
}) => {
  const tag = `f${process.pid}${test.info().workerIndex}${Date.now()}`;
  const email = `mia.${tag}@example.com`;
  const id = await leadWithLongHistory(email);
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/leads');
  const section = page.getByRole('region', { name: 'Leads', exact: true });
  const field = section.getByLabel('Find a lead');
  const status = section.getByRole('status');
  const all = section.getByRole('table', { name: 'Leads', exact: true });
  await expect(all).toBeVisible();

  // An answer that is lost, then nobody, then the lead: what it finds takes the list's place.
  await page.route('**/console/api/leads/find', (route) => route.abort());
  await field.fill(tag);
  await field.press('Enter');
  await expect(field).toHaveAccessibleDescription(/We couldn’t reach StreamerPay\. Try again\./);
  await page.unroute('**/console/api/leads/find');
  await field.fill(`nobody ${tag}`);
  await field.press('Enter');
  await expect(status).toHaveText(`No lead matches “nobody ${tag}”.`);
  await expect(all).toHaveCount(0);
  await field.fill(tag);
  await field.press('Enter');
  await expect(status).toHaveText(`1 lead matches “${tag}”.`);
  const found = section.getByRole('table', { name: 'Leads found' });
  await expect(found.getByRole('link', { name: email })).toBeVisible();
  await expectNoAxeViolations(page);
  await section.getByRole('button', { name: 'Show all leads' }).click();
  await expect(all).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('');

  // By keyboard: Enter on the row opens the lead's page, whose address names nobody.
  await field.fill(tag);
  await field.press('Enter');
  await found.locator(`tr[data-row="${id}"]`).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/console/leads/${id}$`));
  await expect(page.getByRole('heading', { level: 1, name: email })).toBeVisible();
  await expect(page.locator('[data-next]')).toHaveText('It’s in no wave yet, so nothing goes out.');
  const channel = page.getByRole('link', { name: 'https://www.twitch.tv/mia_plays' });
  await expect(channel).toHaveAttribute('rel', 'noopener noreferrer');

  // What strangers wrote is text, however long; the newest is first, a page of 20 at a time.
  const messages = page.getByRole('region', { name: 'Messages' });
  const entries = messages.locator('[data-history]');
  await expect(entries).toHaveCount(20);
  await expect(entries.first()).toContainText('They wrote');
  await expect(entries.first()).toContainText('</a><script>window.hacked = true</script>');
  const words = entries.first().getByRole('group', { name: /^They wrote, / });
  await expect(words).toContainText('<b onclick="window.hacked = true">Stop?</b>');
  await expect(page.getByRole('main')).toContainText('<img src="x" onerror=');
  await expect(page.locator('main img, main script')).toHaveCount(0);
  await expect(entries.nth(1)).toContainText('The sequence was on hold, so it was put back.');
  await expectNoAxeViolations(page);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await page.setViewportSize(DESKTOP);
  await messages.getByRole('link', { name: 'Earlier messages' }).click();
  await expect(page).toHaveURL(/\?before=[0-9a-f-]{36}#messages$/);
  await expect(entries).toHaveCount(20);
  await expect(messages).not.toContainText('They wrote');
  await messages.getByRole('link', { name: 'Earlier messages' }).click();
  await expect(entries).toHaveCount(1);
  await expect(messages.getByRole('link', { name: 'Earlier messages' })).toHaveCount(0);
  await messages.getByRole('link', { name: 'Newest messages' }).click();
  await expect(entries.first()).toContainText('They wrote');

  // Their emails stop from here, too: what it did takes the place of the button, and the keyboard.
  const stop = page.getByRole('button', { name: 'Stop emails' });
  await stop.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Stop emails to this address?' });
  await expect(dialog).toContainText(`recaps to ${email}, and`);
  await dialog.getByLabel('Reason').fill('UI check: asked by reply');
  await dialog.getByRole('button', { name: 'Stop emails' }).click();
  await expect(dialog).toBeHidden();
  const said = page.getByText(`Stopped. ${email} gets no more invitations`);
  await expect(said).toBeFocused();
  await expect(stop).toHaveCount(0);
  await expect(page.locator('[data-next]')).toHaveText(
    'They unsubscribed, so the sequence has stopped.',
  );
  await expect(page.getByRole('main')).toContainText(
    'They unsubscribed. Only receipts, payout notices and codes they ask for still go.',
  );
  expect(await page.evaluate(() => 'hacked' in window)).toBe(false);

  // Nobody has this ID.
  const none = await page.goto('/console/leads/01900000-0000-7000-8000-000000000000');
  expect(none?.status()).toBe(404);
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
