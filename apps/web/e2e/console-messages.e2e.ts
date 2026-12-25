import { expect, type Page } from '@playwright/test';
import { E1_DRAFT } from '@sp/emails';

import { creatorTermsVersion } from '../lib/creator-terms';
import { stopMail } from './support/account-news';
import { expectNoAxeViolations } from './support/axe';
import { newCreator } from './support/creator';
import { e2eState, withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';

/**
 * The console's Messages section (plan 14.2). The variant review (11.6, design 7.2): a founder
 * opens a draft, sees it as it goes out in four frames, reads the check and the slots, approves it
 * signed, edits a failing draft until it passes, meets the three-per-step cap and retires one. Then
 * the people: a founder finds one, reads what went between us, and lets our emails through again.
 * And new Creator Terms: they read the notice as every creator gets it before they announce it.
 * Each check uses names of its own, so a server kept between local runs changes nothing. The
 * questions that wait for an answer are in `console-queue.e2e.ts`, which has the queue to itself.
 */

const DESKTOP = { width: 1440, height: 1000 };
/** The dev server may still have to compile the page that opens. */
const OPENS = { timeout: 30_000 };
const unique = (name: string) => `${name}_${process.pid}_${test.info().workerIndex}`;
/** A step's name in letters only, for its subject: a digit there would fail the check. */
const lettersOf = (step: string) =>
  step.replace(/\d/g, (digit) => 'abcdefghij'[Number(digit)] ?? '').replaceAll('_', ' ');

async function addVariant(step: string, body: string, approved = false): Promise<string> {
  const founderId = e2eState().founderUserId;
  return withAdmin(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template,
                                    signature, status, approved_by, approved_at)
      VALUES (${step}, 1, ${`Subject for ${lettersOf(step)}`}, 'One more line.', ${body},
              ${approved ? 'Alex' : null}, 'draft', NULL, NULL)
      RETURNING id
    `;
    const id = row?.id ?? '';
    if (approved) {
      const [taken] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM message_variants WHERE step = ${step} AND status = 'approved'
      `;
      await sql`
        UPDATE message_variants SET slot = ${(taken?.n ?? 0) + 1}, status = 'approved',
               approved_by = ${founderId}, approved_at = now()
        WHERE id = ${id}
      `;
    }
    return id;
  });
}

const openReview = async (page: Page, id: string) => {
  await page.setViewportSize(DESKTOP);
  await page.goto(`/console/messages/${id}`);
};

test('shows a draft as a lead gets it and approves it, signed', async ({ page }) => {
  const step = unique('e2e_approve');
  const id = await addVariant(step, E1_DRAFT.body);
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/messages');
  await expect(page.getByRole('heading', { level: 2, name: 'E1, day 0' })).toBeVisible();
  await page.getByRole('link', { name: new RegExp(`Subject for ${lettersOf(step)}`) }).click();
  await expect(page).toHaveURL(`/console/messages/${id}`);

  // Four frames: 600px and 375px, light and dark; the email inside has the figures filled.
  const light = page.frameLocator('iframe[title="The email at 600px, light"]');
  await expect(light.getByText('about $7.62 a copy')).toBeVisible();
  await expect(light.getByRole('link', { name: 'Sign in with Twitch or YouTube' })).toBeVisible();
  await expect(
    page.frameLocator('iframe[title="The email at 375px, light"]').getByText('Nov 12, 2025'),
  ).toBeVisible();
  await page.getByRole('tab', { name: 'Dark' }).click();
  await expect(
    page.frameLocator('iframe[title="The email at 600px, dark"]').getByText('about $7.62 a copy'),
  ).toBeVisible();

  await expect(page.getByText('Every figure is a slot and every link is ours.')).toBeVisible();
  await expect(page.getByRole('rowheader', { name: '{{per_sale.horror}}' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '$7.62' })).toBeVisible();
  await expectNoAxeViolations(page);

  await page.getByRole('button', { name: 'Approve' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve this variant?' });
  await dialog.getByLabel('Signed by').fill('Åsa');
  await dialog.getByLabel('Reason').fill('First draft reads well');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Approve' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-variant-review="approved"]')).toBeVisible();
  await expect(page.getByText(/slot 1, signed Åsa/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);

  const audit = await withAdmin(
    (sql) => sql<{ reason: string }[]>`
    SELECT reason FROM audit_log WHERE action = 'message_variant.approve' AND entity = ${`message_variant:${id}`}
  `,
  );
  expect(audit.map((row) => row.reason)).toEqual(['First draft reads well']);
});

test('shows the email about a missing link as a streamer gets it (plan 10.4)', async ({ page }) => {
  const id = await withAdmin(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM message_variants WHERE step = 'missing_link_video' ORDER BY created_at LIMIT 1
    `;
    return row?.id ?? '';
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/messages');
  await expect(
    page.getByRole('heading', { level: 2, name: 'Missing link, after a stream' }),
  ).toBeVisible();
  const own = page.getByRole('region', { name: 'Missing link, on a video' });
  await own.getByRole('link', { name: 'Your link is missing on {{title}}' }).click();
  await expect(page).toHaveURL(`/console/messages/${id}`);

  for (const width of [600, 375]) {
    const email = page.frameLocator(`iframe[title="The email at ${width}px, light"]`);
    await expect(email.getByText('the description of “Horror, part 1: the first')).toBeVisible();
    await expect(email.getByText('Get Horror for less with code MAYA.')).toBeVisible();
    await expect(email.getByRole('link', { name: 'Open your dashboard' })).toBeVisible();
  }
  await expect(page.getByRole('rowheader', { name: '{{title}}' })).toBeVisible();
  await expect(page.getByText('The title is an example; each email has its own.')).toBeVisible();
  await expect(page.getByText('Every figure is a slot and every link is ours.')).toBeVisible();
  await expectNoAxeViolations(page);
});

test('blocks a draft the check fails, naming the text, until an edit fixes it', async ({
  page,
}) => {
  const id = await addVariant(unique('e2e_fix'), 'Earn 7 a copy.\n\nSecond paragraph.');
  await openReview(page, id);
  await expect(page.getByText('1 problem')).toBeVisible();
  await expect(page.getByText('Body: a figure outside a slot, “7”', { exact: true })).toBeVisible();
  await expect(
    page.getByText(/Fix what the check found first\. Body: a figure outside a slot/),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );

  await page.getByRole('button', { name: 'Edit draft' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit this draft' });
  await editor
    .getByLabel('Body')
    .fill(
      'Earn {{creator_share}} of each sale after sales tax and card fees.\n\nSecond paragraph.',
    );
  await editor.getByLabel('Reason').fill('Use the slot');
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByText('Every figure is a slot and every link is ours.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

test('caps a step at three approved, and retiring one lets the next in', async ({ page }) => {
  const step = unique('e2e_cap');
  const body = 'First paragraph.\n\nSecond paragraph.';
  const approved = [
    await addVariant(step, body, true),
    await addVariant(step, body, true),
    await addVariant(step, body, true),
  ];
  const waiting = await addVariant(step, body);
  await openReview(page, waiting);
  await expect(page.getByText('Retire one first: at most 3 approved per step.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );

  await openReview(page, approved[0] ?? '');
  await page.getByRole('button', { name: 'Retire' }).click();
  const confirm = page.getByRole('dialog', { name: 'Retire this variant?' });
  await confirm.getByLabel('Reason').fill('Weakest of the three');
  await confirm.getByRole('button', { name: 'Retire' }).click();
  await expect(page.locator('[data-variant-review="retired"]')).toBeVisible();

  await openReview(page, waiting);
  await expect(page.getByText('Retire one first: at most 3 approved per step.')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve' })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

test('copies an approved variant into a new draft of its step', async ({ page }) => {
  const step = unique('e2e_copy');
  const source = await addVariant(step, 'First paragraph.\n\nSecond paragraph.', true);
  await openReview(page, source);
  await page.getByRole('button', { name: 'Copy to a new draft' }).click();
  const editor = page.getByRole('dialog', { name: 'Copy to a new draft' });
  await editor.getByLabel('Subject').fill('A sharper subject');
  await editor.getByLabel('Reason').fill('Try a sharper subject');
  await editor.getByRole('button', { name: 'Save as a new draft' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'A sharper subject' })).toBeVisible();
  await expect(page.locator('[data-variant-review="draft"]')).toBeVisible();
  expect(page.url()).not.toContain(source);
});

test('finds a creator, shows what went between us, and lets our emails through again', async ({
  page,
}) => {
  const creator = await newCreator();
  await stopMail(creator.email, 'bounce');
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/messages');
  const search = page.getByLabel('Find a person');
  await search.fill(`@${creator.handle}`);
  await search.press('Enter');
  await expect(
    page.getByRole('status').filter({ hasText: `1 person matches “@${creator.handle}”.` }),
  ).toBeVisible();
  const row = page
    .getByRole('table', { name: 'People found' })
    .getByRole('row')
    .filter({ hasText: creator.email });
  await expect(row).toContainText('Creator');
  await expectNoAxeViolations(page);
  await row.focus();
  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(`/console/messages/people/${creator.creatorId}`, OPENS);
  await expect(
    page.getByRole('heading', { level: 1, name: `@${creator.handle}`, exact: true }),
  ).toBeVisible();
  const facts = page.locator('[data-person]');
  await expect(facts).toContainText('Nothing, not even receipts: an email to it bounced.');
  await expect(facts).toContainText('The account is open.');
  // There is nothing left to stop.
  await expect(page.getByRole('button', { name: 'Stop emails' })).toHaveCount(0);
  await expectNoAxeViolations(page);

  const unblock = page.getByRole('button', { name: 'Let emails through' });
  await unblock.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Let emails through again?' });
  await expect(dialog).toContainText(
    `Everything they had turned on goes to ${creator.email} again`,
  );
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  // An address would stay in the log for good.
  await page.keyboard.type(`${creator.email} works again`);
  await dialog.getByRole('button', { name: 'Let emails through' }).click();
  await expect(dialog.getByLabel('Reason')).toHaveAccessibleDescription(
    /^Leave the address out of the reason/,
  );
  await dialog.getByLabel('Reason').fill('They wrote from another address');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Let emails through' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(unblock).toHaveCount(0);
  const said = page.getByRole('status').filter({ hasText: `Emails go to ${creator.email} again.` });
  await expect(said).toBeFocused();
  await expect(facts).toContainText('Everything.');
  await expect(page.getByRole('button', { name: 'Stop emails' })).toBeVisible();
  const audit = await withAdmin(
    (sql) => sql<{ entity: string }[]>`
      SELECT entity FROM audit_log
      WHERE action = 'email.unblock' AND reason = 'They wrote from another address'
      ORDER BY at DESC, id DESC LIMIT 1
    `,
  );
  expect(audit[0]?.entity).toMatch(/^suppression:[0-9a-f-]{36}$/);
});

test('lets emails through to an address that nobody here has any more', async ({ page }) => {
  const address = `gone.${process.pid}.${Date.now()}@example.test`;
  await stopMail(address, 'complaint');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/console/messages');
  const search = page.getByLabel('Find a person');
  await search.fill(address);
  await search.press('Enter');
  await expect(
    page.getByRole('status').filter({ hasText: `Nobody here has ${address}.` }),
  ).toBeVisible();
  await expect(page.getByText(`${address} is still on our list.`)).toBeVisible();
  await expectNoAxeViolations(page);
  await page.getByRole('button', { name: 'Let emails through' }).click();
  const dialog = page.getByRole('dialog', { name: 'Let emails through again?' });
  await expect(dialog).toContainText('They stay unsubscribed');
  await dialog.getByLabel('Reason').fill('They want their receipts');
  await dialog.getByRole('button', { name: 'Let emails through' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: `Emails go to ${address} again.` }),
  ).toBeFocused();
  await expect(page.getByText('is still on our list')).toHaveCount(0);

  // Another search starts anew.
  await search.fill('nobody by this name');
  await search.press('Enter');
  await expect(page.getByText('Nobody matches “nobody by this name”.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear the search' }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
});

test('has no page for somebody who is not here', async ({ page }) => {
  for (const id of ['nobody', '01890a5d-ac96-774b-bcce-b302099a8057']) {
    const response = await page.goto(`/console/messages/people/${id}`);
    expect(response?.status()).toBe(404);
  }
});

test('says where the Creator Terms on the site stand', async ({ page }) => {
  await page.goto('/console/messages');
  await page.getByRole('link', { name: 'New Creator Terms' }).click();
  await expect(page).toHaveURL('/console/messages/terms', OPENS);
  await expect(page.locator('[data-stand]')).toContainText(`ersion ${creatorTermsVersion()}`);
  await expectNoAxeViolations(page);
});

test('announces new terms only once the notice has been read, exactly as it was', async ({
  page,
}) => {
  // The text on the site is a draft: this page is about one that is not, and these answers are what
  // the routes give for it (`terms-notice.test.ts`).
  const asked: Record<string, unknown>[] = [];
  const shown = {
    subject: 'Our Creator Terms change on Dec 1, 2026',
    body: `What’s new: <b>You</b> get 28% of each sale.\n\nWhy: ${'A long story. '.repeat(120)}`,
    ...{ creators: 41, doubts: ['The figure “28%”'], seen: 'just this one' },
  };
  await page.route('**/console/api/terms/check', async (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    await (asked.length === 1
      ? route.fulfill({
          status: 422,
          json: {
            error: {
              ...{ code: 'refused', message: 'It can’t go out like this.' },
              problems: [{ field: 'why', says: 'A link that isn’t ours, “evil.example”' }],
            },
          },
        })
      : route.fulfill({ json: shown }));
  });
  await page.route('**/console/api/terms/announce', async (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ json: { creators: 41 } });
  });
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/dev/terms?state=ready');
  const look = page.getByRole('button', { name: 'Look at the notice' });
  await look.click();
  // Nothing is chosen for the founder, and the first gap has the keyboard.
  const usual = page.getByRole('radio', { name: 'An ordinary change' });
  await expect(usual).toBeFocused();
  await expect(usual).not.toBeChecked();
  const kinds = page.getByRole('group', { name: 'What kind of change is it?' });
  await expect(kinds).toContainText('Say what kind of change it is.');
  // Its start day is too near for a lower rate.
  const lower = page.getByRole('radio', { name: 'It lowers a commission rate' });
  await expect(lower).toBeDisabled();
  await expect(lower).toHaveAccessibleDescription(/it could start on Jan 2, 2027 at the earliest/);
  await expectNoAxeViolations(page);

  await page.keyboard.press('Space');
  await expect(usual).toBeChecked();
  await page.getByLabel('What’s new').fill('You get 28% of each sale.');
  await page.getByLabel('Why').fill('See evil.example');
  await look.click();
  await expect(page.getByLabel('Why')).toHaveAccessibleDescription(/A link that isn’t ours/);
  await expect(page.getByLabel('Why')).toBeFocused();
  await page.getByLabel('Why').fill('A long story.');
  await look.click();

  const dialog = page.getByRole('dialog', { name: 'Announce the new Creator Terms?' });
  await expect(dialog).toContainText('41 creators get this by email and on their dashboard');
  // What is to be read comes first: the keyboard is not at the reason yet.
  await expect(dialog.getByLabel('Reason')).not.toBeFocused();
  const notice = dialog.getByRole('region', { name: 'The notice' });
  await expect(notice).toContainText('What’s new: <b>You</b> get 28% of each sale.');
  await expect(dialog.getByRole('listitem')).toHaveText(['The figure “28%”']);
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Announce' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await dialog.getByLabel('Reason').fill('The lawyer approved it');
  await dialog.getByRole('button', { name: 'Announce' }).click();
  await expect(dialog).toHaveCount(0);

  const typed = { rule: 'usual', whatIsNew: 'You get 28% of each sale.' };
  expect(asked).toEqual([
    { ...typed, why: 'See evil.example' },
    { ...typed, why: 'A long story.' },
    {
      ...{ ...typed, why: 'A long story.', seen: 'just this one' },
      reason: 'The lawyer approved it',
    },
  ]);
});

test('tells everybody who has a game that it moves, once the email has been read', async ({
  page,
}) => {
  const asked: Record<string, unknown>[] = [];
  await page.route('**/console/api/terms/transfer/*', async (route) => {
    const typed = route.request().postDataJSON() as Record<string, unknown>;
    asked.push(typed);
    if (typed['startsOn'] === '2026-12-02') {
      const problems = [
        { field: 'startsOn', says: 'Too soon: announced today, it can start later' },
      ];
      const error = { code: 'refused', message: 'It can’t go out like this.', problems };
      return route.fulfill({ status: 422, json: { error } });
    }
    const shown = {
      ...{ subject: 'Horror game moves to another company on Mar 1, 2099', people: 41, doubts: [] },
      ...{ body: 'Night Shift Games AB takes over <i>Horror game</i>.', seen: 'just this one' },
    };
    return route.fulfill({ json: shown });
  });
  await page.goto('/console/messages');
  await page.getByRole('link', { name: 'A game moves to another company' }).click();
  await expect(page).toHaveURL('/console/messages/terms/transfer', OPENS);
  const look = page.getByRole('button', { name: 'Look at the email' });
  const game = page.getByLabel('Game', { exact: true });
  await expect(async () => {
    await look.click();
    await expect(game).toBeFocused({ timeout: 500 });
  }).toPass();
  await expect(page.getByText('Say which company.')).toBeVisible();
  await expectNoAxeViolations(page);

  await game.selectOption({ label: 'Horror game' });
  await page.getByLabel('The company that takes it over').fill('Night Shift Games AB');
  const day = page.getByLabel('From this day');
  await day.fill('2026-12-02');
  await look.click();
  await expect(day).toBeFocused();
  await expect(day).toHaveAccessibleDescription(/Too soon/);
  await day.fill('2099-03-01');
  await look.click();
  const dialog = page.getByRole('dialog', { name: 'Tell everybody who has this game?' });
  await expect(dialog).toContainText('41 people get this by email');
  await expect(dialog.getByRole('region', { name: 'The email' })).toContainText(
    'takes over <i>Horror game</i>.',
  );
  await expectNoAxeViolations(page);
  await dialog.getByLabel('Reason').fill('Signed on Monday');
  await dialog.getByRole('button', { name: 'Announce' }).click();
  await expect(dialog).toHaveCount(0);
  const typed = { game: 'horror', company: 'Night Shift Games AB', words: '' };
  expect(asked).toEqual([
    { ...typed, startsOn: '2026-12-02' },
    { ...typed, startsOn: '2099-03-01' },
    { ...typed, startsOn: '2099-03-01', seen: 'just this one', reason: 'Signed on Monday' },
  ]);
});

test('says where the Privacy Policy on the site stands', async ({ page }) => {
  await page.goto('/console/messages');
  await page.getByRole('link', { name: 'New Privacy Policy' }).click();
  await expect(page).toHaveURL('/console/messages/terms/privacy', OPENS);
  await expect(page.locator('[data-stand="draft"]')).toContainText('is a draft');
  await expectNoAxeViolations(page);
});
