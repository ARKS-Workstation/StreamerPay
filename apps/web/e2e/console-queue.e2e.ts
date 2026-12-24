import { randomUUID } from 'node:crypto';

import { expect, type Locator, type Page } from '@playwright/test';
import { decideQueueItem, issueConsoleInvite, openQueueItem, type QueueEvidence } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { openReplyItem, storeLeadReply } from './support/replies';
import { JOIN_LEADS } from './support/state';

/**
 * The founder queue in the console (plan 14.2, P36; design 7.2 Queue split view): a founder reads
 * what waits beside the open item, decides it from the keyboard alone and finds it in the audit
 * log; what strangers wrote stays text at any length; a phone shows the list or the item; a reply
 * is read as it was written and filed under another category; two founders at once have one winner;
 * and an empty queue says so. In one worker, in order: this file
 * alone opens items, so it knows what the queue holds.
 */
test.describe.configure({ mode: 'serial' });

const DESKTOP = { width: 1440, height: 1000 };
const PHONE = { width: 375, height: 812 };
/** The dev server may still have to compile the page that opens. */
const OPENS = { timeout: 30_000 };

let opened = 0;
/** Opens a refund review, each a minute after the last, so the list's order is known. */
function openRefund(
  game: string,
  evidence: Partial<QueueEvidence['review_refund']> = {},
): Promise<string> {
  opened += 1;
  return withAdmin(async (sql) => {
    const { id } = await openQueueItem(sql, {
      kind: 'review_refund',
      subject: `refund:${randomUUID()}`,
      evidence: {
        order_id: randomUUID(),
        game,
        amount_cents: 2699,
        paid_at: '2026-10-30T20:15:00Z',
        path: 'not_working',
        minutes_played: 12,
        earlier_refunds: 0,
        flagged: false,
        message: 'It crashes on the loading screen.',
        attached: [],
        ...evidence,
      },
      now: new Date(Date.parse('2026-11-01T09:00:00Z') + opened * 60_000),
    });
    return id;
  });
}

const clearQueue = () =>
  withAdmin((sql) => sql`DELETE FROM founder_queue_items WHERE status = 'open'`);

/** Presses Tab until `target` has the focus, as someone without a mouse would. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 60; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error('Tab never reached it');
}

const title = (game: string) => `${game}: the game doesn't work`;
const row = (page: Page, game: string) =>
  page.getByRole('navigation', { name: 'Items that wait' }).getByRole('link', { name: game });

test.beforeEach(clearQueue);
test.afterAll(clearQueue);

test('decides an item from the keyboard alone, and the audit log shows who and why', async ({
  page,
}) => {
  const first = await openRefund('First Night');
  const second = await openRefund('Second Night');
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/queue');
  await expect(page.getByText('2 items wait for a decision.')).toBeVisible();

  // The list beside the detail: with nothing picked, the first item is open.
  await expect(row(page, 'First Night')).toContainText(/Approve refund on Nov 4, 2026/);
  await expect(page.getByRole('heading', { level: 2, name: title('First Night') })).toBeVisible();
  await expect(
    page.getByText(/^If nobody decides by Nov 4, 2026.*, the rule does: Approve refund\.$/),
  ).toBeVisible();
  await expectNoAxeViolations(page);

  await tabTo(page, row(page, 'Second Night'));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`/console/queue/${second}`, OPENS);
  const heading = page.getByRole('heading', { level: 2, name: title('Second Night') });
  await expect(heading).toBeFocused();
  await expect(row(page, 'Second Night')).toHaveAttribute('aria-current', 'page');

  // The evidence folds and unfolds.
  await page.keyboard.press('Tab');
  const order = page.locator('details').first();
  await expect(order.locator('summary')).toBeFocused();
  await expect(order).toContainText('$26.99');
  await page.keyboard.press('Space');
  await expect(order.getByText('$26.99')).toBeHidden();
  await page.keyboard.press('Space');
  await expect(order.getByText('$26.99')).toBeVisible();

  // Declining says what happens, and needs a reason.
  await tabTo(page, page.getByRole('button', { name: 'Decline refund' }));
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: `Decline refund: ${title('Second Night')}` });
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await expectNoAxeViolations(page);
  await tabTo(page, dialog.getByRole('button', { name: 'Decline refund' }));
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await tabTo(page, dialog.getByLabel('Reason'));
  await page.keyboard.type('Nine hours played,');
  await page.keyboard.press('Enter');
  await page.keyboard.type('and it runs here.');
  await tabTo(page, dialog.getByRole('button', { name: 'Decline refund' }));
  await page.keyboard.press('Enter');

  // The next item opens, and the page says what was decided.
  await expect(page).toHaveURL(`/console/queue/${first}`, OPENS);
  await expect(page.getByRole('heading', { level: 2, name: title('First Night') })).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: 'Refund declined.' })).toBeVisible();
  await expect(page.getByText('1 item waits for a decision.')).toBeVisible();
  await expect(row(page, 'Second Night')).toHaveCount(0);

  await page.getByRole('link', { name: 'See that item' }).click();
  await expect(page).toHaveURL(`/console/queue/${second}`);
  await expect(page.getByText(/^Refund declined by owner@example\.test on /)).toBeVisible();
  await expect(page.getByText('Reason: Nine hours played, and it runs here.')).toBeVisible();
  await expect(page.locator('[data-queue-footer]')).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.getByRole('link', { name: 'See it in the audit log' }).click();
  await expect(page).toHaveURL(new RegExp(`/console/audit-log\\?q=${second}$`), OPENS);
  await expect(page.locator('main').getByText('founder_queue.decide').first()).toBeVisible();
  await expect(page.locator('main')).toContainText('Nine hours played, and it runs here.');

  // Among the decided ones too.
  await page.goto('/console/queue/decided');
  await expect(
    page.getByRole('link', { name: new RegExp(`${title('Second Night')}.*Refund declined by`) }),
  ).toBeVisible();
  await expectNoAxeViolations(page);
});

test('shows what strangers wrote as text, however long, on any screen', async ({ page }) => {
  const markup =
    '<img src=x onerror="window.pwned = 1"><script>window.pwned = 1</script>' +
    '<a href="javascript:window.pwned = 1">Approve refund</a>';
  const refund = await openRefund(`<b>Horror</b> \u202Eevil ${'W'.repeat(200)}`, {
    message: `${markup}\n${'x'.repeat(6_000)}\n${'مرحبا بالعالم '.repeat(200)}`,
    attached: [{ heading: `<i>${'L'.repeat(80)}</i>`, text: `${markup}\n`.repeat(40) }],
  });
  const flag = await withAdmin((sql) =>
    openQueueItem(sql, {
      kind: 'fraud_flag',
      subject: `code:${randomUUID()}`,
      evidence: {
        summary: `${markup} ${'S'.repeat(150)}`,
        facts: [
          { label: `<i>${'L'.repeat(50)}</i>`, value: { text: `${markup} ${'v'.repeat(1_500)}` } },
          { label: 'Card', value: { code: `0x${'f'.repeat(190)}` } },
          { label: 'Amount', value: { cents: -123_456_789 } },
          { label: 'Seen', value: { at: '2026-10-30T20:15:00Z' } },
        ],
      },
      now: new Date('2026-11-01T09:00:00Z'),
    }),
  );
  for (const viewport of [DESKTOP, PHONE, { width: 320, height: 640 }]) {
    await page.setViewportSize(viewport);
    for (const path of [
      '/console/queue',
      `/console/queue/${flag.id}`,
      `/console/queue/${refund}`,
    ]) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Queue');
      // The page's own content; `console.e2e.ts` checks whole pages, top bar included, at 375px.
      const past = await page
        .locator('main')
        .evaluate((main) => main.scrollWidth - document.documentElement.clientWidth);
      expect(past, `${path} at ${viewport.width}px`).toBeLessThanOrEqual(0);
      await expect(page.locator('main')).toContainText('<img src=x onerror="window.pwned = 1">');
      await expect(
        page.locator('main').locator('img, script, b, i, a[href^="javascript"]'),
      ).toHaveCount(0);
      await expectNoAxeViolations(page);
    }
    // What was written scrolls in its own block, from the keyboard, and the decisions stay put.
    const words = page.getByRole('region', { name: 'What the buyer wrote' });
    await tabTo(page, words);
    await page.keyboard.press('PageDown');
    await expect.poll(() => words.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: 'Approve refund' })).toBeInViewport();
  }
  expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
});

test('shows the list or the item on a phone, never both', async ({ page }) => {
  const id = await openRefund('Pocket Horror');
  await page.setViewportSize(PHONE);
  await page.goto('/console/queue');
  await expect(row(page, 'Pocket Horror')).toBeVisible();
  await expect(page.locator('article')).toBeHidden();
  await expectNoAxeViolations(page);

  await row(page, 'Pocket Horror').click();
  await expect(page).toHaveURL(`/console/queue/${id}`, OPENS);
  await expect(page.locator('article')).toBeVisible();
  await expect(row(page, 'Pocket Horror')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Approve refund' })).toBeInViewport();
  await page.getByRole('link', { name: 'All items' }).click();
  await expect(page).toHaveURL('/console/queue');
  await expect(row(page, 'Pocket Horror')).toBeVisible();
});

test('shows what a lead wrote, and files it under the category a founder picks', async ({
  page,
}) => {
  const replyId = await storeLeadReply({
    subject: 'Re: <i>Hi</i>',
    text: '<b>Count me in</b>\n\nWhen do the games come out?',
    classification: {
      summary: 'Wants to join, or only asks about the games.',
      channel_urls: [],
      question_topics: ['games'],
      category: 'interested',
      confidence: 'low',
      needs_human: false,
    },
  });
  const why = 'Claude is not sure about it';
  const id = await openReplyItem(
    replyId,
    { why, category: 'interested', topics: ['games'] },
    new Date('2026-11-02T09:00:00Z'),
  );
  // Read as the item is opened: the list, and the queue's own copy, know nothing of it.
  await page.setViewportSize(PHONE);
  await page.goto('/console/queue');
  await expect(row(page, why)).toBeVisible();
  await row(page, why).click();
  await expect(page).toHaveURL(`/console/queue/${id}`, OPENS);
  await expect(page.getByRole('heading', { level: 2, name: why })).toBeFocused();
  const sections = page.locator('main details');
  await expect(sections.first()).toContainText('<b>Count me in</b>');
  await expect(sections.nth(1)).toContainText(JOIN_LEADS.scanner);
  await expect(sections.nth(1)).toContainText('Re: <i>Hi</i>');
  await expect(sections.nth(2)).toContainText('Wants to join, or only asks about the games.');
  await expect(page.locator('main').locator('b, i')).toHaveCount(0);
  await expectNoAxeViolations(page);

  // What Claude made of it is there to correct, and every category says what follows from it.
  await page.getByRole('button', { name: 'Save category' }).click();
  const dialog = page.getByRole('dialog', { name: `Save category: ${why}` });
  const category = dialog.getByLabel('What they want');
  await expect(category).toHaveValue('interested');
  await expect(dialog).toContainText('A lead gets the email with the sign-in button');
  await category.selectOption({ label: 'Question' });
  await expect(dialog).toContainText('Nothing is sent: answer them from your own mailbox.');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Save category' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Sorted.' })).toBeVisible();
  const [stored] = await withAdmin(
    (sql) => sql`
      SELECT human_label, classification->>'category' AS category, settled_at
      FROM inbound_replies WHERE id = ${replyId}
    `,
  );
  // Kept beside what Claude said, and left for the worker to act on.
  expect(stored).toEqual({ human_label: 'question', category: 'interested', settled_at: null });

  await page.getByRole('link', { name: 'See that item' }).click();
  await expect(page.getByText(/^Sorted: Question by owner@example\.test on /)).toBeVisible();
  await expect(sections.first()).toContainText('<b>Count me in</b>');
});

test('two founders deciding at once: the second is told who was first', async ({ page }) => {
  const id = await openRefund('Shared Night');
  await page.setViewportSize(DESKTOP);
  await page.goto(`/console/queue/${id}`);
  await page.getByRole('button', { name: 'Decline refund' }).click();
  const dialog = page.getByRole('dialog', { name: /^Decline refund/ });
  await dialog.getByLabel('Reason').fill('Played for hours');

  const other = `other-owner-${process.pid}@example.test`;
  await withAdmin(async (sql) => {
    const { userId } = await issueConsoleInvite(sql, { email: other, now: new Date() });
    await decideQueueItem(sql, id, { founderId: userId, decision: 'approve', now: new Date() });
  });
  await dialog.getByRole('button', { name: 'Decline refund' }).click();
  await expect(
    dialog.getByText(`${other} decided this first. Close this to see it.`),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText(new RegExp(`^Refund approved by ${other} on `))).toBeVisible();
  await expect(page.getByRole('button', { name: 'Decline refund' })).toHaveCount(0);
});

test('says the queue is clear once the last item is decided', async ({ page }) => {
  await openRefund('Last Night');
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/queue');
  await page.getByRole('button', { name: 'Approve refund' }).click();
  // Approving needs no reason.
  const dialog = page.getByRole('dialog', { name: /^Approve refund/ });
  await expect(
    dialog.getByText(
      'The buyer gets $26.99 back on their card, and Last Night leaves their library.',
    ),
  ).toBeVisible();
  await expect(dialog.getByLabel('Reason (optional)')).toBeFocused();
  await dialog.getByRole('button', { name: 'Approve refund' }).click();
  await expect(page.getByText("Queue's clear.")).toBeVisible();
  await expect(page.getByText('Go play something.')).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Refund approved.' })).toBeVisible();
  await expect(page.locator('article')).toHaveCount(0);
  for (const viewport of [DESKTOP, PHONE]) {
    await page.setViewportSize(viewport);
    await expect(page.getByText("Queue's clear.")).toBeVisible();
    await expectNoAxeViolations(page);
  }
});

test('has no page for an item that does not exist', async ({ page }) => {
  for (const id of [randomUUID(), 'nope']) {
    expect((await page.goto(`/console/queue/${id}`))?.status()).toBe(404);
  }
});
