import { randomUUID } from 'node:crypto';

import { expect, type Locator, type Page } from '@playwright/test';
import { bankAnswers } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';

/**
 * The console's answer bank (plan 11.3, P22): a founder reads what the model may draft an answer
 * from, with the figures filled in; approves it, rewords it, throws a draft away and writes a new
 * one, from the keyboard alone and without losing their place; and an answer that the check
 * refuses is not approved. Each check writes its own entries, so what else the bank holds, and a
 * server kept between local runs, change nothing.
 */

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
const PAGE = '/console/messages/answers';

/** A question of this check's own, in letters only: the check refuses figures. */
const ask = () =>
  `Is this ${randomUUID()
    .replace(/\d/g, (digit) => 'ghijklmnop'[Number(digit)] ?? '')
    .replaceAll('-', '')
    .slice(0, 12)}?`;

async function addDraft(question: string, answer: string): Promise<void> {
  await withAdmin(
    (sql) => sql`
      INSERT INTO answer_bank (topic, question, answer) VALUES ('company', ${question}, ${answer})
    `,
  );
}

const statusOf = async (question: string) =>
  (await withAdmin((sql) => bankAnswers(sql)))
    .filter((entry) => entry.question === question)
    .map(({ status, answer }) => [status, answer]);

const entry = (page: Page, question: string) =>
  page.locator('[data-answer]').filter({ has: page.getByRole('heading', { name: question }) });

/** Presses Tab until `target` has the focus, as someone without a mouse would. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 120; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Tab never reached it');
}

test('shows every answer with its figures, on any screen', async ({ page }) => {
  await addDraft(ask(), `<b>${'W'.repeat(300)}</b>\n\n{{pending_total}} waits for you.`);
  await page.goto('/console/messages');
  await page.getByRole('link', { name: 'Answer bank' }).click();
  await expect(page).toHaveURL(PAGE);
  await expect(page.getByRole('heading', { level: 1, name: 'Answer bank' })).toBeVisible();
  for (const viewport of [DESKTOP, PHONE, { width: 320, height: 640 }]) {
    await page.setViewportSize(viewport);
    const main = page.locator('main');
    await expect(main).toContainText('Joining is free.');
    // The terms fill the slots in; what depends on the person stays a slot.
    await expect(main).toContainText('Your code takes 10% off the price for your viewers');
    await expect(main).toContainText('{{pending_total}} waits for you.');
    await expect(main.locator('b')).toHaveCount(0);
    const past = await main.evaluate(
      (element) => element.scrollWidth - document.documentElement.clientWidth,
    );
    expect(past, `at ${viewport.width}px`).toBeLessThanOrEqual(0);
    await expectNoAxeViolations(page);
  }
  await page.getByText('Slots you can use').click();
  await expect(page.getByRole('rowheader', { name: '{{creator_share}}' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Depends on who asks' }).first()).toBeVisible();
  await expectNoAxeViolations(page);
});

test('approves, rewords and retires an answer from the keyboard, keeping its place', async ({
  page,
}) => {
  const question = ask();
  await addDraft(question, 'Yes. You get {{creator_share}} of each sale.');
  await page.setViewportSize(DESKTOP);
  await page.goto(PAGE);
  const mine = entry(page, question);
  await expect(mine).toContainText('You get 30% of each sale.');

  await tabTo(page, mine.getByRole('button', { name: `Approve: ${question}` }));
  await page.keyboard.press('Enter');
  const approving = page.getByRole('dialog', { name: 'Approve this answer?' });
  await expect(approving.getByLabel('Reason (optional)')).toBeFocused();
  await expect(approving).toContainText(question);
  await expectNoAxeViolations(page);
  // Leaving it changes nothing, and gives the keyboard back.
  await page.keyboard.press('Escape');
  await expect(approving).toHaveCount(0);
  await expect(mine.getByRole('button', { name: `Approve: ${question}` })).toBeFocused();
  expect(await statusOf(question)).toHaveLength(1);
  await page.keyboard.press('Enter');
  await tabTo(page, approving.getByRole('button', { name: 'Approve' }));
  await page.keyboard.press('Enter');
  await expect(mine.getByText('Approved', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: question })).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: /^Approved\.$/ })).toHaveCount(1);
  await expect(mine.getByText(/ by owner@example\.test$/)).toBeVisible();

  // New wording stands under it, and takes its place once it is approved itself.
  await tabTo(page, mine.getByRole('button', { name: `Reword: ${question}` }));
  await page.keyboard.press('Enter');
  const editor = page.getByRole('dialog', { name: 'New wording' });
  await expect(editor.getByLabel('Answer', { exact: true })).toHaveValue(
    'Yes. You get {{creator_share}} of each sale.',
  );
  await editor.getByLabel('Answer', { exact: true }).fill('Yes, {{creator_share}} of each sale.');
  await expectNoAxeViolations(page);
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(mine).toHaveCount(2);
  await expect(mine.nth(1)).toContainText('New wording for the answer above.');
  await expect(mine.nth(1).getByRole('heading')).toBeFocused();
  await expect(mine.getByRole('button', { name: `Reword: ${question}` })).toHaveCount(0);
  await expectNoAxeViolations(page);
  await mine
    .nth(1)
    .getByRole('button', { name: `Approve: ${question}` })
    .click();
  await expect(approving).toContainText('no longer from the wording it replaces');
  await approving.getByRole('button', { name: 'Approve' }).click();
  await expect(mine).toHaveCount(1);
  await expect(mine).toContainText('Yes, 30% of each sale.');
  expect((await statusOf(question)).sort()).toEqual([
    ['approved', 'Yes, {{creator_share}} of each sale.'],
    ['retired', 'Yes. You get {{creator_share}} of each sale.'],
  ]);

  // Once it is gone, the keyboard goes on from the entry beside it.
  await mine.getByRole('button', { name: `Retire: ${question}` }).click();
  const retiring = page.getByRole('dialog', { name: 'Retire this answer?' });
  await retiring.getByLabel('Reason (optional)').fill('Asked twice');
  await retiring.getByRole('button', { name: 'Retire' }).click();
  await expect(retiring).toHaveCount(0);
  await expect(mine).toHaveCount(0);
  await expect(page.locator('[data-answer] h3:focus')).toHaveCount(1);
  await page.getByText(/^Retired \(\d+\)$/).click();
  await expect(
    page
      .getByRole('list', { name: 'Retired answers' })
      .getByRole('heading', { name: question })
      .first(),
  ).toBeVisible();
  await expectNoAxeViolations(page);
  const audit = await withAdmin(
    (sql) => sql<{ action: string; reason: string | null }[]>`
      SELECT action, reason FROM audit_log WHERE after->>'question' = ${question} ORDER BY id
    `,
  );
  expect(audit).toEqual([
    { action: 'answer_bank.approve', reason: null },
    { action: 'answer_bank.new_draft', reason: null },
    { action: 'answer_bank.approve', reason: null },
    { action: 'answer_bank.retire', reason: 'Asked twice' },
  ]);
});

test('writes a new answer, and approves it once its figures are slots', async ({ page }) => {
  const question = ask();
  await page.setViewportSize(PHONE);
  await page.goto(PAGE);
  await page.getByRole('button', { name: 'New answer' }).click();
  const editor = page.getByRole('dialog', { name: 'New answer' });
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(editor.getByText('Write the question.')).toBeVisible();
  await expect(editor.getByText('Write the answer.')).toBeVisible();
  await expect(editor.getByLabel('Question')).toBeFocused();
  await expectNoAxeViolations(page);
  await editor.getByLabel('Topic').selectOption({ label: 'Who we are' });
  await editor.getByLabel('Question').fill(question);
  await editor.getByLabel('Answer', { exact: true }).fill('You get 30% at evil.example.');
  await editor.getByRole('button', { name: 'Save draft' }).click();

  const mine = entry(page, question);
  await expect(mine.getByRole('heading')).toBeFocused();
  await expect(mine).toContainText('A link that isn’t ours, “evil.example”');
  const approve = mine.getByRole('button', { name: `Approve: ${question}` });
  await expect(approve).toHaveAttribute('aria-disabled', 'true');
  await expect(mine).toContainText('Fix what the check found first.');
  await expectNoAxeViolations(page);

  await mine.getByRole('button', { name: `Edit: ${question}` }).click();
  const editing = page.getByRole('dialog', { name: 'Edit this draft' });
  await editing.getByLabel('Answer', { exact: true }).fill('You get {{creator_share}}.');
  await editing.getByRole('button', { name: 'Save draft' }).click();
  await expect(mine).toContainText('You get 30%.');
  await expect(approve).not.toHaveAttribute('aria-disabled', 'true');
  expect(await statusOf(question)).toEqual([['draft', 'You get {{creator_share}}.']]);

  // Another founder rewrites it meanwhile: it is not approved unread.
  await approve.click();
  await withAdmin(
    (sql) => sql`UPDATE answer_bank SET answer = 'You get it all.' WHERE question = ${question}`,
  );
  const approving = page.getByRole('dialog', { name: 'Approve this answer?' });
  await approving.getByRole('button', { name: 'Approve' }).click();
  await expect(approving).toContainText(
    'Someone changed this answer. Close this and read it again.',
  );
  await approving.getByRole('button', { name: 'Cancel' }).click();
  expect(await statusOf(question)).toEqual([['draft', 'You get it all.']]);

  await mine.getByRole('button', { name: `Discard: ${question}` }).click();
  const discarding = page.getByRole('dialog', { name: 'Discard this draft?' });
  await discarding.getByRole('button', { name: 'Discard' }).click();
  await expect(discarding).toHaveCount(0);
  await expect(mine).toHaveCount(0);
  expect(await statusOf(question)).toEqual([['retired', 'You get it all.']]);
});
