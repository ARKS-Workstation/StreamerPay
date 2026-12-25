import { randomInt, randomUUID } from 'node:crypto';

import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { asFounder, withAdmin } from './support/db';
import { disputed, type DisputeToSeed } from './support/disputes';
import { sideways } from './support/sideways';

/** Disputed payments in the console (plan 6.7, 14.2): what became of each, and what a founder has to do. */

const DAY = 86_400_000;
const DESKTOP = { width: 1280, height: 1000 };
const PHONE = { width: 375, height: 812 };

const ago = (days: number) => new Date(Date.now() - days * DAY);

/** One whose sales tax nobody else's has, which its row is found by. */
async function one(wanted: Partial<DisputeToSeed>) {
  const taxCents = BigInt(randomInt(1000, 1_000_000));
  const id = await withAdmin((sql) =>
    disputed(sql, {
      ...{ status: 'under_review', paidAt: ago(20), openedAt: ago(2), changedAt: ago(2) },
      ...{ answerBy: ago(-5), used: true, answered: { stage: 'dispute', at: ago(2) } },
      ...wanted,
      order: { taxCents, ...wanted.order },
    }),
  );
  const total = 2999n + taxCents;
  const whole = (total / 100n).toString().replace(/\B(?=(\d{3})+$)/g, ',');
  return { id, amount: `$${whole}.${(total % 100n).toString().padStart(2, '0')}` };
}
const row = (page: Page, amount: string) => page.getByRole('row').filter({ hasText: amount });

test('a founder sees what is with the bank, and the evidence that it reads', async ({
  browser,
}) => {
  const { id, amount } = await one({
    reason: 'unrecognized',
    counterFeeCents: 1500n,
    feeCents: 3500n,
  });
  const context = await asFounder(browser, { viewport: DESKTOP });
  const page = await context.newPage();
  await page.goto('/console/disputes');
  const mine = row(page, amount);
  await expect(mine).toContainText('They do not recognize the payment');
  await expect(mine).toContainText('With the bank');
  await expect(mine).toContainText('Evidence: the game was used');
  await expectNoAxeViolations(page);

  // The whole row opens from the keyboard, as in every table of the console.
  await mine.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`/console/disputes/${id}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Dispute of ${amount}`);
  await expect(page.getByText('nobody earns on the sale')).toBeVisible();
  await expect(page.getByText(/Activated on a computer with Windows/)).toBeVisible();
  const fees = page.getByRole('region', { name: 'What Stripe takes for it' });
  await expect(fees).toContainText('For the dispute$20.00');
  await expect(fees).toContainText('For our answer$15.00');
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
  await expectNoAxeViolations(page);

  await page.getByRole('link', { name: 'Disputes', exact: true }).last().click();
  await expect(page).toHaveURL('/console/disputes');
  await context.close();
});

test('one that Stripe did not take says what to do, and until when', async ({ browser }) => {
  const { amount } = await one({
    ...{ status: 'needs_response', changedAt: new Date() },
    answered: { stage: 'dispute', at: ago(0), refusal: 'charge_disputed' },
  });
  const context = await asFounder(browser, { viewport: DESKTOP });
  const page = await context.newPage();
  await page.goto('/console/disputes');
  await expect(row(page, amount)).toContainText('Answer it at Stripe');
  await row(page, amount).getByRole('link').click();
  await expect(
    page.getByText(/^Stripe did not take our answer\. Answer it in Stripe’s dashboard until /),
  ).toBeVisible();
  await expect(page.getByText(/Stripe did not take it \(charge_disputed\)/)).toBeVisible();
  await expectNoAxeViolations(page);
  await context.close();
});

test('decided ones are behind their filter, the latest first', async ({ browser }) => {
  const earlier = await one({ status: 'won', changedAt: ago(-0.5) });
  const later = await one({ status: 'lost', used: false, changedAt: ago(-1) });
  const context = await asFounder(browser, { viewport: DESKTOP });
  const page = await context.newPage();
  await page.goto('/console/disputes');
  await expect(row(page, later.amount)).toHaveCount(0);
  await page
    .getByRole('list', { name: 'Status' })
    .getByRole('link', { name: /^Decided/ })
    .click();
  await expect(row(page, later.amount)).toContainText('Accepted: never activated');
  await expect(row(page, earlier.amount)).toContainText('Won');
  const amounts = await page.getByRole('row').allInnerTexts();
  const place = (amount: string) => amounts.findIndex((text) => text.includes(amount));
  expect(place(later.amount)).toBeLessThan(place(earlier.amount));
  await expectNoAxeViolations(page);
  await context.close();
});

test('fits a phone, and knows no other dispute', async ({ browser }) => {
  const { id } = await one({});
  const context = await asFounder(browser, { viewport: PHONE });
  const page = await context.newPage();
  await page.goto('/console/disputes');
  expect(await sideways(page)).toEqual([]);
  await page.goto(`/console/disputes/${id}`);
  expect(await sideways(page)).toEqual([]);
  await expectNoAxeViolations(page);
  const missing = await page.goto(`/console/disputes/${randomUUID()}`);
  expect(missing?.status()).toBe(404);
  await context.close();
});
