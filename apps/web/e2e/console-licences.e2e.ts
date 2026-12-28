import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';
import { supportBuyer, writeAgain, type SupportBuyer } from './support/support';
import { NEEDS_QUEUE } from './support/tags';

/**
 * Ending a licence from somebody's page in the console (Game Licence 14, plan 14.2; design 7.2): a
 * founder reads what the player will read before it goes, what the player answers comes back with a way
 * to their page, and nothing is decided past a message that nobody has read.
 */

/** The dev server may still have to compile the page that opens. */
const OPENS = { timeout: 30_000 };

const openPerson = async (page: Page, { userId }: SupportBuyer) => {
  await page.goto(`/console/messages/people/${userId}`);
  const games = page.getByRole('region', { name: 'Games' });
  await expect(games).toBeVisible(OPENS);
  return games;
};

/** The conversation about somebody's licence: its number, and what was said in it last. */
const conversation = ({ userId }: SupportBuyer) =>
  withAdmin(async (sql) => {
    const [row] = await sql<
      { reference: string; recipient: string | null; signature: string | null; status: string }[]
    >`
      SELECT t.reference, m.recipient, s.signature, t.status
      FROM support_threads t JOIN support_messages s ON s.thread_id = t.id
      LEFT JOIN messages m ON m.support_message_id = s.id
      WHERE t.buyer_user_id = ${userId} AND t.topic = 'licence'
      ORDER BY s.created_at DESC, s.id DESC LIMIT 1
    `;
    return row ?? { reference: '', recipient: null, signature: null, status: '' };
  });

test(
  'a founder ends a licence step by step, and the player is heard before it is over',
  { tag: NEEDS_QUEUE },
  async ({ page }) => {
    const player = await supportBuyer(`licence.${process.pid}@example.test`);
    const games = await openPerson(page, player);
    await expect(games.getByRole('listitem')).toContainText('Horror game');
    await expect(games).toContainText('Active');
    await expect(games).toContainText(player.orderId);

    // An empty form says what is missing, on each field, and goes to the first.
    await press(games.getByRole('button', { name: 'End the licence' }));
    const dialog = page.getByRole('dialog', { name: 'End this licence?' });
    await expect(dialog).toContainText('have 14 days to put it right');
    await dialog.getByRole('button', { name: 'Send email' }).click();
    await expect(dialog).toContainText('Pick one.');
    await expect(dialog).toContainText('Write it down first.');
    const what = dialog.getByLabel('What they did');
    await expect(what).toBeFocused();

    // Only some breaches may be paused at once (14.4).
    const pause = dialog.getByRole('checkbox', { name: 'Pause the copy at once' });
    await what.selectOption({ label: 'They got around the licence check' });
    await expect(pause).toHaveCount(0);
    await what.selectOption({ label: 'They handed out copies, or shared the account' });
    await expect(pause).toBeVisible();

    // What the player will read, as it is typed: text, never markup.
    const reads = dialog.getByRole('region', { name: 'What they read' });
    await expect(reads).toContainText('We plan to end your licence for Horror game (#');
    await expect(reads).toContainText('What we think happened: …');
    const words = 'Your copy is on a file site.\n<img src=x onerror=alert(1)>';
    await dialog.getByLabel('What we think happened').fill(words);
    await dialog.getByLabel('Signed by').fill('Åsa');
    await expect(reads).toContainText('<img src=x onerror=alert(1)>');
    await expect(reads.locator('img')).toHaveCount(0);
    await expect(reads).toContainText('Åsa');
    await pause.check();
    await expect(reads).toContainText('We’ve paused your copy of Horror game (#');
    await expect(reads).toContainText('clause 14.4 of our Game Licence');
    await dialog.getByLabel('Reason').fill('Found on a file site');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Send email' }).click();
    await expect(dialog).toHaveCount(0, OPENS);
    await expect(
      games.getByRole('status').filter({ hasText: 'They have our email.' }),
    ).toBeVisible();
    await expect(games).toContainText('Paused by us', OPENS);
    await expect(games).toContainText('Until then they can put it right');
    // Nothing ends before its day, so there is no button for it.
    await expect(games.getByRole('button', { name: 'End it now' })).toHaveCount(0);
    const { reference, ...sent } = await conversation(player);
    expect(sent).toEqual({ recipient: player.email, signature: 'Åsa', status: 'answered' });
    await expectNoAxeViolations(page);

    // The player answers, while the founder has the dialog open.
    await games.getByRole('button', { name: 'Keep the licence' }).click();
    const keep = page.getByRole('dialog', { name: 'Keep this licence?' });
    await keep.getByLabel('Why').selectOption({ label: 'They put it right' });
    await keep.getByLabel('Reason').fill('The files are gone');
    // The name from the last email is there.
    await expect(keep.getByLabel('Signed by')).toHaveValue('Åsa');
    await writeAgain(reference, 'That was my brother, and he took it down.');
    await keep.getByRole('button', { name: 'Keep the licence' }).click();
    await expect(keep.getByRole('alert')).toContainText('They’ve written since you opened this.');
    await keep.getByRole('button', { name: 'Cancel' }).click();
    await expect(games).toContainText('They have answered: tell them what you decide by', OPENS);
    await expect(page.locator('[data-history="support"]')).toContainText('That was my brother');

    // It waits in the queue as well, with the case beside it and a way to this page.
    await page.goto('/console/queue');
    await page
      .getByRole('link', { name: 'Wrote again: About their licence, Horror game' })
      .first()
      .click();
    const item = page.locator('[data-queue-item]');
    await expect(item).toContainText('That was my brother, and he took it down.', OPENS);
    await expect(item).toContainText('within 14 days (Game Licence 14.3)');
    await expect(item).toContainText('14.1 (a)');
    // Only an answer, or no answer: the decision is on their page.
    await expect(item.getByRole('button', { name: /licence/i })).toHaveCount(0);
    await expectNoAxeViolations(page);
    await item.getByRole('link', { name: player.email }).click();
    await expect(games).toBeVisible(OPENS);

    await games.getByRole('button', { name: 'Keep the licence' }).click();
    await keep.getByLabel('Why').selectOption({ label: 'They put it right' });
    await keep.getByLabel('Anything to add').fill('Thank you for taking care of it.');
    const answer = keep.getByRole('region', { name: 'What they read' });
    await expect(answer).toContainText(`You keep your licence for Horror game (#${reference})`);
    await expect(answer).toContainText('Thank you for taking care of it.');
    await expect(answer).toContainText('It isn’t paused any more');
    await keep.getByLabel('Reason').fill('The files are gone');
    await keep.getByRole('button', { name: 'Keep the licence' }).click();
    await expect(keep).toHaveCount(0, OPENS);
    await expect(games).toContainText('Active', OPENS);
    await expect(games).toContainText('They kept the licence on');
    expect(await conversation(player)).toEqual({ reference, ...sent });

    // The queue has nothing more about it.
    const waiting = await withAdmin(
      (sql) => sql`
      SELECT 1 FROM founder_queue_items q JOIN support_threads t
        ON q.subject = 'support_thread:' || t.id
      WHERE t.reference = ${reference} AND q.status = 'open'
    `,
    );
    expect(waiting).toHaveLength(0);
  },
);

test('a player gives a licence up for good, from the keyboard and on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const player = await supportBuyer(`gives.up.${process.pid}@example.test`);
  const games = await openPerson(page, player);
  const button = games.getByRole('button', { name: 'Give it up for them' });
  await expect(async () => {
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 500 });
  }).toPass();
  const dialog = page.getByRole('dialog', { name: 'Give this licence up for good?' });
  await expect(dialog).toContainText('It is not a refund.');
  await expect(dialog.getByRole('region', { name: 'What they read' })).toContainText(
    'This isn’t a refund.',
  );
  await dialog.getByLabel('Signed by').fill('Åsa');
  await dialog.getByLabel('Reason').fill('Their email of today');
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0, OPENS);
  await expect(games).toContainText('Ended by us', OPENS);
  // The button that had the keyboard is gone, so what was done has it.
  await expect(games.getByRole('status')).toHaveText('The licence has ended, as they asked.');
  await expect(games.getByRole('button')).toHaveText(['Give it back']);
  await expectNoAxeViolations(page);
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(375);
});
