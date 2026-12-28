import { readFile } from 'node:fs/promises';

import { expect, test, type Page } from '@playwright/test';
import { openQueueItem, placeHold } from '@sp/db';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf } from './support/creator';
import { withAdmin } from './support/db';
import { newOwner } from './support/owner';
import {
  approve,
  draftBatch,
  handOver,
  payee,
  takeFile,
  takeSaleBack,
  withoutPayouts,
} from './support/payouts';
import { press } from './support/press';
import { sideways } from './support/sideways';
import { NEEDS_QUEUE } from './support/tags';

/**
 * A payout batch from its draft to the last transfer (plan 7.2, 7.3; design 7.2, 8.2), by a founder
 * who confirms with a real passkey. The worker's part, making the bank file, is done by the check.
 */

const DESKTOP = { width: 1280, height: 1000 };
const PHONE = { width: 375, height: 812 };

// One batch a month, of the whole company: one after the other.
test.describe.configure({ mode: 'serial' });
test.beforeEach(withoutPayouts);
test.afterAll(withoutPayouts);

const said = (page: Page) => page.getByRole('main').getByRole('status');
const month = (now: Date) => now.toISOString().slice(0, 7);
const step = (page: Page) => page.locator('[aria-current="step"]');
const table = (page: Page, name: RegExp | string) => page.getByRole('table', { name });
const button = (page: Page, name: string) =>
  page.getByRole('main').getByRole('button', { name, exact: true });
const fact = (page: Page, label: string) =>
  page
    .getByRole('list', { name: 'The batch in short' })
    .getByRole('listitem')
    .filter({ hasText: label });

/** A draft that pays three streamers, one of whom somebody should look into first. */
async function threeToPay(now: Date) {
  return withAdmin(async (sql) => {
    const people = [
      await payee(sql, now, { cents: 2000n, name: 'Noa Berg' }),
      await payee(sql, now, { cents: 1000n, name: 'Kim Aho', country: 'FI' }),
      await payee(sql, now, { cents: 1500n, name: 'Sam Tan' }),
    ] as const;
    await openQueueItem(sql, {
      kind: 'fraud_flag',
      subject: `creator:${people[2].creatorId}`,
      evidence: { summary: 'Three buyers from one address', facts: [] },
      now,
    });
    const batch = await draftBatch(sql, now);
    const [noa = '', kim = '', sam = ''] = people.map(
      ({ creatorId }) => batch.payouts.find((one) => one.creatorId === creatorId)?.handle,
    );
    return { batch, people, handles: { noa, kim, sam } };
  });
}

/** What this founder confirmed with their passkey, in order. */
const confirmedBy = (owner: string) =>
  withAdmin(async (sql) =>
    (
      await sql<{ what: string }[]>`
          SELECT after->>'for' AS what FROM audit_log
          WHERE action = 'console.passkey.confirm' AND actor = (
            SELECT 'founder:' || id FROM users WHERE email = ${owner}
          ) ORDER BY id
        `
    ).map(({ what }) => what),
  );

test(
  'a founder approves a draft and takes its bank file along',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const now = new Date();
    const name = month(now);
    const { batch, handles } = await threeToPay(now);
    const { noa, sam } = handles;

    const context = await browser.newContext({
      viewport: DESKTOP,
      locale: 'en-US',
      timezoneId: 'UTC',
      acceptDownloads: true,
    });
    const page = await context.newPage();
    const owner = await newOwner(page);
    await page.goto('/console/payouts');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Payouts');
    await expect(step(page)).toContainText('Draft');
    await expect(fact(page, 'Total')).toContainText('$135.00');
    await expect(fact(page, 'Largest')).toContainText(noa);
    await expect(fact(page, 'First payouts')).toContainText('3');
    // What to look into first, then the largest.
    const rows = table(page, /^Payouts of /).getByRole('row');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText(sam);
    await expect(rows.nth(1)).toContainText('1 open item in the queue');
    await expect(rows.nth(2)).toContainText(`${noa}Noa Berg, Sweden`);
    await expect(rows.nth(3)).toContainText('Kim Aho, Finland');
    await expectNoAxeViolations(page);

    // Nothing happens by a key alone: the dialog says what will, and starts on Cancel.
    await press(button(page, 'Approve 3 transfers'));
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(`Approve batch ${name}?`);
    await expect(dialog).toContainText('3 transfers, $135.00 in all');
    await expect(dialog).toContainText('1 of them has something to look into first.');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expectNoAxeViolations(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(button(page, 'Approve 3 transfers')).toBeFocused();

    await button(page, 'Approve 3 transfers').click();
    await dialog.getByRole('button', { name: 'Approve' }).click();
    await expect(step(page)).toContainText('Approved');
    await expect(page.getByRole('main')).toContainText('The bank file is being made.');
    await expect(page.getByRole('main')).toContainText(`Approved by ${owner}.`);

    // The worker makes the file, and the open page shows it by itself.
    await withAdmin((sql) => handOver(sql, batch.id, new Date()));
    await expect(step(page)).toContainText('Exported');
    await button(page, 'Download the bank file').click();
    await expect(dialog).toContainText('the names and bank details of 3 streamers');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      dialog.getByRole('button', { name: 'Download' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe(`streamerpay-payouts-${name}.csv`);
    const file = await readFile(await download.path(), 'utf8');
    for (const line of ['Noa Berg', '60.00', 'Kim Aho', '30.00', 'Sam Tan', '45.00'])
      expect(file).toContain(line);
    // It is gone here, and the page says to every founder who has it, and what another would do.
    await expect(button(page, 'Download the bank file')).toHaveCount(0);
    await expect(said(page)).toHaveText('The bank file is among your downloads.');
    await expect(page.getByRole('main')).toContainText(`${owner} downloaded its bank file on `);
    await button(page, 'Make the bank file again').click();
    await expect(dialog).toContainText(`${owner} downloaded the last one on `);
    await expect(dialog).toContainText('If it did, everybody in it is paid twice.');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(await confirmedBy(owner)).toEqual(['payout_batch.approve', 'payout_batch.download']);
    await context.close();
  },
);

test(
  'the transfers are marked as paid, but for one that comes back, and that one once it turns out',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const now = new Date();
    const name = month(now);
    const { batch, people, handles } = await threeToPay(now);
    const [large, small, asked] = people;
    const { noa, kim } = handles;
    await withAdmin(async (sql) => {
      await approve(sql, batch, now);
      await handOver(sql, batch.id, now);
      await takeFile(sql, batch.id, now);
    });
    const context = await browser.newContext({ viewport: DESKTOP, locale: 'en-US' });
    const page = await context.newPage();
    const owner = await newOwner(page);
    await page.goto('/console/payouts');
    await expect(step(page)).toContainText('Exported');
    const rows = table(page, /^Payouts of /).getByRole('row');
    await expect(rows).toHaveCount(4);
    const dialog = page.getByRole('dialog');

    // One comes back. They read why, and the money waits for the next batch. Whether it came back or was
    // never sent is for the founder to say: neither is picked for them.
    await press(button(page, `Failed for ${kim}`));
    await expect(dialog.getByRole('radio', { checked: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Mark failed' }).click();
    await expect(dialog.getByRole('group', { name: 'What happened' })).toHaveAccessibleDescription(
      /Say which it was\./,
    );
    const back = dialog.getByRole('radio', { name: 'The bank sent it back' });
    await expect(back).toBeFocused();
    await back.check();
    await dialog.getByRole('button', { name: 'Mark failed' }).click();
    await expect(dialog.getByLabel('Why')).toHaveAccessibleDescription(/Say why\. They read it\./);
    await expect(dialog.getByLabel('Why')).toBeFocused();
    // Their bank quotes the account. We keep those nowhere.
    await dialog.getByLabel('Why').fill('Account SE45 5000 0000 0583 9825 7466 is closed.');
    await dialog.getByRole('button', { name: 'Mark failed' }).click();
    await expect(dialog.getByLabel('Why')).toHaveAccessibleDescription(/Leave out account numbers/);
    await dialog.getByLabel('Why').fill('The bank has closed this account.');
    await dialog.getByLabel(/What our bank charged us/).fill('12,50');
    await dialog.getByRole('button', { name: 'Mark failed' }).click();
    await expect(dialog.getByLabel(/What our bank charged us/)).toHaveAccessibleDescription(
      /Write the amount like 12\.50/,
    );
    await expectNoAxeViolations(page);
    await dialog.getByLabel(/What our bank charged us/).fill('12.50');
    await dialog.getByRole('button', { name: 'Mark failed' }).click();
    await expect(dialog).toHaveCount(0);
    const failed = table(page, 'Failed transfers');
    await expect(failed).toContainText('The bank has closed this account.');
    await expect(failed).toContainText('Sent back');
    await expect(rows).toHaveCount(3);

    // One by one, or all that are left, each with the bank's reference and the passkey.
    await button(page, `Mark paid for ${noa}`).click();
    await expect(dialog).toContainText('Mark $60.00 to Noa Berg, Sweden paid.');
    await dialog.getByRole('button', { name: 'Mark paid' }).click();
    await expect(dialog.getByLabel('Bank reference')).toHaveAccessibleDescription(
      /Type the bank’s reference\./,
    );
    await dialog.getByLabel('Bank reference').fill('SP-0030');
    await dialog.getByRole('button', { name: 'Mark paid' }).click();
    await expect(rows.filter({ hasText: noa })).toContainText('SP-0030');
    await button(page, 'Mark 1 transfer paid').click();
    await expect(dialog).toContainText(`Mark batch ${name} paid: 1 transfer, $45.00.`);
    await dialog.getByLabel('Bank reference').fill('SP-0031');
    await dialog.getByRole('button', { name: 'Mark paid' }).click();
    await expect(step(page)).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Where the batch is' })).toContainText('Paid');
    // The buttons are gone with the work. What was done stands there, and has the keyboard.
    await expect(said(page)).toHaveText('Marked 1 transfer as paid.');
    await expect(said(page)).toBeFocused();
    await expect(fact(page, 'Paid')).toContainText('$105.00');
    await expect(fact(page, 'Failed')).toContainText('$30.00');
    await expectNoAxeViolations(page);

    const mails = await withAdmin(
      (sql) => sql<{ id: string }[]>`
      SELECT creator_id AS id FROM messages WHERE template_id = 'payout.paid'
        AND creator_id = ANY(${people.map(({ creatorId }) => creatorId)})
    `,
    );
    expect(mails.map(({ id }) => id).sort()).toEqual([large.creatorId, asked.creatorId].sort());
    expect(await confirmedBy(owner)).toEqual([
      ...['payout.failed', 'payout_batch.paid', 'payout_batch.paid'],
    ]);

    // It was the wrong row: this one is on our bank's statement, and nobody pays it a second time.
    await press(button(page, `It arrived for ${kim}`));
    await expect(dialog).toContainText('$30.00 leaves their balance again');
    await dialog.getByRole('button', { name: 'Mark paid' }).click();
    await expect(dialog.getByLabel('Bank reference')).toBeFocused();
    await dialog.getByLabel('Bank reference').fill('SP-0029');
    await dialog.getByLabel('Reason').fill('It is on our statement.');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Mark paid' }).click();
    await expect(said(page)).toHaveText(`Marked ${kim}’s payout as paid.`);
    await expect(rows.filter({ hasText: kim })).toContainText('SP-0029');
    await expect(failed).toHaveCount(0);
    await expect(fact(page, 'Paid')).toContainText('$135.00');
    expect((await confirmedBy(owner)).at(-1)).toBe('payout.arrived');
    await context.close();

    // The streamer whose transfer came back reads the bank's words on their dashboard, and what was wrong.
    const dashboard = await dashboardOf(browser, small, { viewport: PHONE });
    await dashboard.goto('/dashboard/notices');
    // It was their first one, so the milestone comes as well, and leaves by itself.
    const milestone = dashboard.locator('[data-milestone-card]');
    await expect(milestone).toContainText('Payout sent.');
    await expect(milestone).toHaveCount(0, { timeout: 15_000 });
    await expect(dashboard.getByRole('main')).toContainText('The bank has closed this account.');
    await expect(dashboard.getByRole('main')).toContainText('payout did arrive');
    await expectNoAxeViolations(dashboard);
    await dashboard.context().close();
  },
);

test(
  'nothing is approved that the founder did not look at',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const now = new Date();
    const [held, batch] = await withAdmin(async (sql) => {
      await payee(sql, now, { cents: 1000n });
      const other = await payee(sql, now, { cents: 2000n });
      return [other, await draftBatch(sql, now)] as const;
    });
    const page = await (await browser.newContext({ viewport: DESKTOP })).newPage();
    await newOwner(page);
    await page.goto('/console/payouts');
    await press(button(page, 'Refresh the draft'));
    await expect(said(page)).toContainText('Nothing has changed since it was drafted.');

    await button(page, 'Approve 2 transfers').click();
    await withAdmin((sql) =>
      sql.begin((tx) =>
        placeHold(
          tx,
          { creatorId: held.creatorId },
          { reason: 'fraud_review', actor: 'system:test', now: new Date() },
        ),
      ),
    );
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Approve' }).click();
    await expect(dialog.getByRole('alert')).toContainText('so nothing was approved');
    // The open dialog has the new figures, so they can be approved right there.
    await expect(dialog).toContainText('1 transfer, $30.00 in all');
    await dialog.getByRole('button', { name: 'Approve' }).click();
    await expect(step(page)).toContainText('Approved');
    await expect(fact(page, 'Total')).toContainText('$30.00');
    expect(batch.payouts).toHaveLength(2);
    await page.context().close();
  },
);

test(
  'somebody is taken out before our bank hears of them, and never after another founder went there',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const now = new Date();
    const [batch, out, stays] = await withAdmin(async (sql) => {
      const people = [await payee(sql, now, { cents: 2000n }), await payee(sql, now)] as const;
      const { id, payouts } = await draftBatch(sql, now);
      const handle = (of: string) =>
        payouts.find(({ creatorId }) => creatorId === of)?.handle ?? '';
      return [id, handle(people[0].creatorId), handle(people[1].creatorId)] as const;
    });
    const page = await (await browser.newContext({ viewport: DESKTOP })).newPage();
    await newOwner(page);
    await page.goto('/console/payouts');
    await press(button(page, 'Approve 2 transfers'));
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Approve' }).click();
    await expect(step(page)).toContainText('Approved');
    await withAdmin((sql) => handOver(sql, batch, new Date()));
    await expect(button(page, 'Download the bank file')).toBeVisible();
    // Nobody has the file yet, so nothing in it can have been paid or have come back.
    await expect(button(page, 'Mark 2 transfers paid')).toHaveCount(0);

    await button(page, `Take out ${out}`).click();
    await expect(dialog).toContainText('The others go on without them.');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await dialog.getByLabel('Why').fill('We are looking into one of your sales.');
    await expectNoAxeViolations(page);
    await dialog.getByRole('button', { name: 'Take out' }).click();
    await expect(said(page)).toHaveText(`Took ${out} out of the batch.`);
    await expect(table(page, 'Failed transfers')).toContainText('Taken out');
    await expect(page.getByRole('main')).toContainText('The bank file is being made.');
    await withAdmin((sql) => handOver(sql, batch, new Date()));
    await expect(button(page, 'Download the bank file')).toBeVisible();

    // This page stays open while another founder takes the file to the bank.
    await button(page, `Take out ${stays}`).click();
    await withAdmin((sql) => takeFile(sql, batch, new Date()));
    await dialog.getByLabel('Why').fill('One more look at this one.');
    await dialog.getByRole('button', { name: 'Take out' }).click();
    await expect(dialog.getByRole('alert')).toContainText('so nothing was marked');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('main')).toContainText('downloaded its bank file on ');
    await expect(button(page, 'Mark 1 transfer paid')).toBeVisible();
    await button(page, `Failed for ${stays}`).click();
    await dialog.getByRole('radio', { name: 'It was not sent' }).check();
    await expect(dialog).toContainText('Make sure that our bank did not make it');
    await page.context().close();
  },
);

test(
  'a batch that would pay for sales which a founder took back says so, and goes on without them',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const now = new Date();
    const { batch, people, handles } = await threeToPay(now);
    const [noa, kim] = people;
    await withAdmin(async (sql) => {
      await approve(sql, batch, now);
      await takeSaleBack(sql, noa, now);
      await expect(handOver(sql, batch.id, now)).rejects.toThrow('took back sales of');
    });
    const page = await (await browser.newContext({ viewport: DESKTOP })).newPage();
    await newOwner(page);
    await page.goto('/console/payouts');
    const main = page.getByRole('main');
    await expect(main).toContainText(
      `A founder took back sales of ${handles.noa} that this batch still pays. Take them out of the batch: a later one pays what is left.`,
    );
    // It comes first, with the button that it names beside it.
    const rows = table(page, /^Payouts of /).getByRole('row');
    await expect(rows.nth(1)).toContainText(handles.noa);
    await expect(rows.nth(1)).toContainText('Take out: a founder took back sales in it since');
    await expectNoAxeViolations(page);
    const dialog = page.getByRole('dialog');
    const takeOut = async (handle: string) => {
      await button(page, `Take out ${handle}`).click();
      await dialog.getByLabel('Why').fill('One of your sales was no real sale.');
      await dialog.getByRole('button', { name: 'Take out' }).click();
      await expect(said(page)).toHaveText(`Took ${handle} out of the batch.`);
      await expect(main).toContainText('The bank file is being made.');
      await withAdmin((sql) => handOver(sql, batch.id, new Date()));
      await expect(button(page, 'Download the bank file')).toBeVisible();
    };
    await takeOut(handles.noa);

    // And one that is found while the file waits.
    await withAdmin((sql) => takeSaleBack(sql, kim, new Date()));
    await button(page, 'Download the bank file').click();
    await dialog.getByRole('button', { name: 'Download' }).click();
    await expect(dialog.getByRole('alert')).toContainText(
      `A founder took back sales of ${handles.kim}, and the file would still pay them. Take them out of the batch.`,
    );
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await takeOut(handles.kim);
    await expect(rows).toHaveCount(2);
    await expect(fact(page, 'Failed')).toContainText('2 transfers');
    await page.context().close();
  },
);

test(
  'fits a phone in both themes, and says when there is nobody to pay',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const now = new Date();
    await withAdmin((sql) => draftBatch(sql, now));
    const page = await (await browser.newContext({ viewport: PHONE })).newPage();
    await newOwner(page);
    await page.goto('/console/payouts');
    await expect(page.getByRole('main')).toContainText('Nobody to pay');
    await expect(page.getByRole('button', { name: /Approve/ })).toHaveCount(0);
    await expectNoAxeViolations(page);

    // Somebody's bank details were checked only after the batch was drafted.
    await withAdmin((sql) =>
      payee(sql, now, { cents: 2000n, name: 'Maximiliane Wolkenstein-Trostburg' }),
    );
    await press(button(page, 'Refresh the draft'));
    await expect(said(page)).toContainText('The draft changed.');
    await expect(button(page, 'Approve 1 transfer')).toBeVisible();
    for (const theme of ['dark', 'light'] as const) {
      await page
        .context()
        .addCookies([{ name: 'sp_theme', value: theme, domain: 'localhost', path: '/' }]);
      await page.goto('/console/payouts');
      for (const width of [PHONE.width, 320]) {
        await page.setViewportSize({ ...PHONE, width });
        expect(await sideways(page), `${theme} at ${width}px`).toEqual([]);
      }
      await expectNoAxeViolations(page);
    }
    expect((await page.goto('/console/payouts/2019-01'))?.status()).toBe(404);
    await page.context().close();
  },
);
