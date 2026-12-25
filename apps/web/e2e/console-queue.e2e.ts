import { randomUUID } from 'node:crypto';

import { expect, type Locator, type Page } from '@playwright/test';
import {
  decideQueueItem,
  issueConsoleInvite,
  openQueueItem,
  storeReply,
  type QueueEvidence,
} from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { signedIn, withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';
import { askDraft, endDraft, openReplyItem, sealing, storeLeadReply } from './support/replies';
import { JOIN_LEADS } from './support/state';
import { supportBuyer } from './support/support';

/**
 * The founder queue in the console (plan 14.2, P36; design 7.2 Queue split view): a founder reads
 * what waits beside the open item, decides it from the keyboard alone and finds it in the audit
 * log; what strangers wrote stays text at any length; a phone shows the list or the item; a reply
 * is read as it was written, filed under another category or answered, in an email that the founder
 * reads as it goes out and that nothing but their own press sends (plan 11.3, P22); two founders at
 * once have one winner; and an empty queue says so. In one worker, in order: this file alone opens
 * items, so it knows what the queue holds.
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

/** An email of the buyer's to a conversation, as the reply intake takes it in. */
const writeAgain = (reference: string, text: string) =>
  withAdmin(async (sql) => {
    const [buyer] = await sql<{ email: string }[]>`
      SELECT u.email FROM users u JOIN support_threads t ON t.buyer_user_id = u.id
      WHERE t.reference = ${reference}
    `;
    const words = { subject: `Re: (#${reference})`, text, whole: false, attachments: 0 };
    await storeReply(
      sql,
      { queue: { send: async () => null }, sealing: sealing() },
      {
        ...{ providerMessageId: `e2e:${randomUUID()}`, sender: buyer?.email ?? '' },
        ...{ senderCheck: 'pass', automatic: null, receivedAt: new Date() },
        words: { ...words, quotedFor: [] },
      },
      { requestId: 'e2e', now: new Date() },
    );
  });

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

  // Declining says what happens, and needs a reason. Leaving it gives the keyboard back.
  const decline = page
    .locator('[data-queue-footer]')
    .getByRole('button', { name: 'Decline refund' });
  await tabTo(page, decline);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: `Decline refund: ${title('Second Night')}` });
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(decline).toBeFocused();
  await page.keyboard.press('Enter');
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
    page
      .getByRole('link', { name: new RegExp(`${title('Second Night')}.*Refund declined by`) })
      .and(page.locator(`[href="/console/queue/${second}"]`)),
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
  await expect(sections.nth(1)).toContainText(JOIN_LEADS.writer);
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
  await expect(dialog).toContainText('It comes back to the queue within a minute with a draft');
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

/** A lead's question about what they earn, before the founders. */
async function openQuestion(
  text: string,
  stranger?: string,
): Promise<{ replyId: string; id: string }> {
  const replyId = await storeLeadReply({
    subject: 'Re: About the revenue',
    text,
    classification: {
      summary: 'Asks what they earn.',
      channel_urls: [],
      question_topics: ['earnings'],
      category: 'question',
      confidence: 'high',
      needs_human: false,
    },
    ...(stranger ? { stranger } : {}),
  });
  opened += 1;
  const id = await openReplyItem(
    replyId,
    { why: 'They ask a question', category: 'question', topics: ['earnings'] },
    new Date(Date.parse('2026-11-03T09:00:00Z') + opened * 60_000),
  );
  return { replyId, id };
}

const DRAFT = 'You get {{creator_share}} of each sale after sales tax and card fees.';
const answerField = (page: Page) => page.getByRole('textbox', { name: 'Answer', exact: true });
const sentFor = (replyId: string) =>
  withAdmin(
    (sql) => sql<{ recipient: string; signature: string; jobs: number }[]>`
      SELECT m.recipient, a.signature, (
        SELECT count(*)::int FROM pgboss.job j
        WHERE j.name = 'message-send' AND j.data->'payload'->>'messageId' = m.id::text
      ) AS jobs
      FROM reply_answers a JOIN messages m ON m.id = a.message_id WHERE a.reply_id = ${replyId}
    `,
  );

test('answers a question from the keyboard: from Claude’s draft, read as it goes out, sent once', async ({
  page,
}) => {
  const { replyId, id } = await openQuestion('How much do I get? And can you pay in crypto?');
  await askDraft(replyId);
  await endDraft(replyId, 'drafted', { text: DRAFT, missing: 'Asks to be paid in crypto.' });
  const other = await openRefund('Other Night');
  await page.setViewportSize(PHONE);
  await page.goto(`/console/queue/${id}`);

  const form = page.getByRole('form', { name: `Your answer to ${JOIN_LEADS.writer}` });
  await expect(form.getByLabel('Subject')).toHaveValue('Re: About the revenue');
  await expect(answerField(page)).toHaveValue(DRAFT);
  await expect(form.getByRole('status')).toContainText(
    'Claude’s draft comes from “How much do I earn?” in the answer bank.',
  );
  await expect(form.getByRole('status')).toContainText(
    'Not in the answer bank: Asks to be paid in crypto.',
  );
  await expectNoAxeViolations(page);

  // What cannot go out says so at its field, which takes the keyboard.
  await tabTo(page, answerField(page));
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' See evil.example.');
  await tabTo(page, form.getByLabel('Signed by'));
  await page.keyboard.type('Åsa');
  const send = page.getByRole('button', { name: 'Send answer' });
  await tabTo(page, send);
  await page.keyboard.press('Enter');
  await expect(answerField(page)).toBeFocused(OPENS);
  await expect(form.getByText('A link that isn’t ours, “evil.example”')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectNoAxeViolations(page);

  // A figure of the founder's own is asked about. The email stands there as it goes out.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(`${DRAFT} We pay by bank transfer, within 3 days.`);
  await tabTo(page, send);
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Send answer?' });
  await expect(dialog.getByRole('region', { name: 'The email' })).toContainText(
    'You get 30% of each sale after sales tax and card fees. We pay by bank transfer, within 3 days.',
  );
  await expect(dialog.getByRole('region', { name: 'The email' })).toContainText('Åsa');
  await expect(dialog).toContainText(JOIN_LEADS.writer);
  await expect(dialog).toContainText('A figure outside a slot, “3”');
  await expectNoAxeViolations(page);
  const confirm = dialog.getByRole('button', { name: 'Send answer' });
  await expect(confirm).toHaveAttribute('aria-disabled', 'true');
  await tabTo(page, confirm);
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  expect(await sentFor(replyId)).toEqual([]);

  // Leaving it sends nothing, and the words stay, also over another item.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(send).toBeFocused();
  await page.getByRole('link', { name: 'All items' }).click();
  await row(page, 'Other Night').click();
  await expect(page).toHaveURL(`/console/queue/${other}`, OPENS);
  await page.getByRole('link', { name: 'All items' }).click();
  await row(page, 'They ask a question').click();
  await expect(page).toHaveURL(`/console/queue/${id}`, OPENS);
  await expect(answerField(page)).toHaveValue(/within 3 days\.$/);
  await expect(form.getByLabel('Signed by')).toHaveValue('Åsa');
  expect(await sentFor(replyId)).toEqual([]);

  await tabTo(page, send);
  await page.keyboard.press('Enter');
  await tabTo(page, dialog.getByLabel('It’s right'));
  await page.keyboard.press('Space');
  await tabTo(page, confirm);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`/console/queue/${other}`, OPENS);
  await expect(page.getByRole('status').filter({ hasText: 'Answer sent.' })).toBeVisible();
  expect(await sentFor(replyId)).toEqual([
    { recipient: JOIN_LEADS.writer, signature: 'Åsa', jobs: 1 },
  ]);

  // The item keeps what went out, and nothing there can send it again.
  await page.getByRole('link', { name: 'See that item' }).click();
  await expect(page.locator('main details').filter({ hasText: 'What we answered' })).toContainText(
    'We pay by bank transfer, within 3 days.',
  );
  await expect(page.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
  await expectNoAxeViolations(page);
});

test('puts Claude’s draft in when it comes, and never over what a founder has typed', async ({
  page,
}) => {
  const untouched = await openQuestion('How much do I get?');
  const typedIn = await openQuestion('How much is it?');
  for (const { replyId } of [untouched, typedIn]) await askDraft(replyId);
  await page.setViewportSize(DESKTOP);
  const waits = page.getByText('Claude is writing a draft. It shows up here when it’s ready.');

  await page.goto(`/console/queue/${untouched.id}`);
  await expect(waits).toBeVisible();
  await expect(answerField(page)).toHaveValue('');
  await endDraft(untouched.replyId, 'drafted', { text: DRAFT });
  await expect(answerField(page)).toHaveValue(DRAFT, OPENS);
  await expect(waits).toHaveCount(0);

  await page.goto(`/console/queue/${typedIn.id}`);
  await expect(waits).toBeVisible();
  await answerField(page).fill('My own words');
  await endDraft(typedIn.replyId, 'drafted', { text: DRAFT });
  const take = page.getByRole('button', { name: 'Use Claude’s draft' });
  await expect(take).toBeVisible(OPENS);
  await expect(answerField(page)).toHaveValue('My own words');
  await take.click();
  await expect(answerField(page)).toHaveValue(DRAFT);
  await expect(take).toHaveCount(0);
});

test('has the questions that wait on the Messages page too, with how far a draft is', async ({
  page,
}) => {
  const { replyId, id } = await openQuestion('How much do I get?');
  await openRefund('Another Night');
  await page.goto('/console/messages');
  const waiting = page.getByRole('list', { name: 'Questions to answer' }).getByRole('listitem');
  await expect(waiting).toHaveCount(1);
  await expect(waiting).toContainText(JOIN_LEADS.writer);
  await expect(waiting).toContainText('No draft');
  await askDraft(replyId);
  await page.reload();
  await expect(waiting).toContainText('Claude is writing a draft');
  await endDraft(replyId, 'drafted', { text: DRAFT });
  await page.reload();
  await expect(waiting).toContainText('Draft ready');
  await waiting.getByRole('link').click();
  await expect(page).toHaveURL(`/console/queue/${id}`, OPENS);

  await clearQueue();
  await page.goto('/console/messages');
  await expect(page.getByText('Nobody is waiting for an answer.')).toBeVisible();
});

test('offers no answer to someone who left us no address', async ({ page }) => {
  const { id } = await openQuestion('<b>Do you buy ads?</b>', 'someone@stranger.example');
  await page.setViewportSize(PHONE);
  await page.goto(`/console/queue/${id}`);
  await expect(page.locator('[data-no-letter]')).toContainText('We don’t know this address');
  await expect(page.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
  await expect(page.getByRole('form')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save category' })).toBeVisible();
  await expectNoAxeViolations(page);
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

test('a buyer writes to support, a founder answers, and whatever comes after is read first', async ({
  page,
  browser,
}) => {
  // The buyer, on the site: with the form, and with nothing but the browser's own.
  const buyer = await supportBuyer(`support.${process.pid}@example.test`);
  const context = await signedIn(browser, buyer.userId, 'email_code', { viewport: PHONE });
  const theirs = await context.newPage();
  await theirs.goto('/help/contact/not-working');
  await theirs
    .getByRole('textbox', { name: 'What goes wrong?' })
    .fill('It stops at the menu.\n<img src=x onerror=alert(1)>');
  await press(theirs.getByRole('button', { name: 'Send' }));
  await expect(theirs.getByRole('heading', { level: 1 })).toHaveText('Sent. We’ll reply by email.');
  const reference = /#([0-9A-Z]{6})/.exec(await theirs.getByRole('main').innerText())?.[1] ?? '';
  expect(reference).not.toBe('');
  await context.close();

  // The founder: what they wrote as text, who it is, the order, and what went along.
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/queue');
  await row(page, 'The game doesn’t work, Horror game').click();
  const detail = page.locator('[data-queue-item]');
  await expect(detail.locator('details').first()).toContainText('<img src=x onerror=alert(1)>');
  await expect(detail.locator('img')).toHaveCount(0);
  await expect(detail).toContainText(buyer.orderId);
  await expect(detail).toContainText('Attic PC, Windows');
  await expect(detail.locator('details').filter({ hasText: 'Crash log 1 of 1' })).toContainText(
    'The game sent no log with it.',
  );
  await expectNoAxeViolations(page);
  const id = new URL(page.url()).pathname.split('/').at(-1) ?? '';

  // While they write an answer, the buyer writes again: nothing is sent past that.
  const answer = page.getByRole('textbox', { name: 'Answer' });
  await answer.fill('Please install the newest graphics driver.');
  await page.getByLabel('Signed by').fill('Åsa');
  await writeAgain(reference, 'And now the sound is gone too.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('main [role="alert"]')).toContainText(
    'They’ve written again since you opened this.',
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // The page has it now, and what the founder wrote is still there.
  await expect(detail).toContainText('And now the sound is gone too.', OPENS);
  await expect(answer).toHaveValue('Please install the newest graphics driver.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send answer?' });
  await expect(dialog).toContainText(buyer.email);
  await expect(dialog).toContainText(`The game doesn’t work (#${reference})`);
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Answer sent.' })).toBeVisible(OPENS);
  const [mail] = await withAdmin(
    (sql) => sql`
      SELECT m.recipient, s.signature, t.status, t.answered_by
      FROM messages m JOIN support_messages s ON s.id = m.support_message_id
      JOIN support_threads t ON t.id = s.thread_id WHERE s.queue_item_id = ${id}
    `,
  );
  expect(mail).toEqual({
    ...{ recipient: buyer.email, signature: 'Åsa', status: 'answered', answered_by: 'founder' },
  });
  await page.goto(`/console/queue/${id}`);
  await expect(page.locator('main details').filter({ hasText: 'What we answered' })).toContainText(
    'Please install the newest graphics driver.',
  );

  // The history of the person has both sides of it.
  await page.goto(`/console/messages/people/${buyer.userId}`);
  await expect(page.locator('[data-history="support"]')).toHaveCount(2);
  await expect(page.locator('[data-history="email"]')).toContainText('Our answer from support');
  await expectNoAxeViolations(page);
});

test('j and k move through the items, Enter opens one, and Esc goes back to it', async ({
  page,
}) => {
  await openRefund('First Night');
  const second = await openRefund('Second Night');
  const third = await openRefund('Third Night');
  await page.setViewportSize(DESKTOP);
  await page.goto('/console/queue');
  // The first is open beside the list already, so the next one is the second.
  await expect(async () => {
    await page.keyboard.press('j');
    await expect(row(page, 'Second Night')).toBeFocused({ timeout: 500 });
  }).toPass();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`/console/queue/${second}`, OPENS);
  const heading = page.getByRole('heading', { level: 2, name: title('Second Night') });
  await expect(heading).toBeFocused();
  await page.keyboard.press('j');
  await expect(row(page, 'Third Night')).toBeFocused();
  await page.keyboard.press('k');
  await page.keyboard.press('k');
  await page.keyboard.press('k');
  await expect(row(page, 'First Night')).toBeFocused();
  // Somewhere in the item: Esc leads back to its row.
  await heading.click();
  await page.keyboard.press('Escape');
  await expect(row(page, 'Second Night')).toBeFocused();
  await expect(page).toHaveURL(`/console/queue/${second}`);

  // On a narrow screen the item has taken the place of the list.
  await page.setViewportSize(PHONE);
  await expect(row(page, 'Second Night')).toBeHidden();
  await page.keyboard.press('j');
  await expect(page).toHaveURL(`/console/queue/${third}`, OPENS);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL('/console/queue', OPENS);
  await expect(row(page, 'Third Night')).toBeVisible();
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
