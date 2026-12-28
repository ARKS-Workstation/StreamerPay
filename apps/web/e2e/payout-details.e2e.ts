import { expect, test, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { dashboardOf, newCreator, type E2eCreator } from './support/creator';
import { withAdmin } from './support/db';
import {
  clearPayee,
  detailsLink,
  detailsOf,
  givesDetails,
  holdPayee,
  sellFor,
} from './support/payout-details';
import { press } from './support/press';
import { OUR_ADDRESS } from './support/server-env';
import { sideways } from './support/sideways';
import { throughTwitch } from './support/sign-up';
import { NEEDS_QUEUE } from './support/tags';

/**
 * Where a streamer says which bank account they are paid to (plan 7.4, P10; design 7.3; Creator Terms
 * 16): the first details and a change, each with the link in our email, an older sign-in, streamer-safe
 * mode.
 */

const DESKTOP = { width: 1280, height: 1000 };
const PHONE = { width: 375, height: 812 };
const PAGE = '/dashboard/settings/payout-details';

const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const field = (page: Page, name: string) => page.getByRole('textbox', { name });
const save = (page: Page) => page.getByRole('button', { name: 'Save payout details' });
/** The part of Settings. */
const part = (page: Page) => page.getByRole('region', { name: 'Payout details' });
/** Opens the link in our newest email to them, and presses the button behind it. */
const useLink = async (page: Page, creator: E2eCreator) => {
  await page.goto((await detailsLink(creator)) ?? '');
  await expect(heading(page)).toHaveText('Use this account?');
  await press(page.getByRole('button', { name: 'Use this account' }));
};
/** Where the page holds a text, seen or not, for whoever looks into it; null when it does not. */
const found = async (page: Page, text: string): Promise<string | null> => {
  // Our own address in the footer names a country as well.
  const html = (await page.content()).replaceAll(OUR_ADDRESS, '');
  const at = html.indexOf(text);
  return at === -1 ? null : html.slice(Math.max(0, at - 160), at + 80);
};

const signedInLongAgo = (creator: E2eCreator) =>
  withAdmin(async (sql) => {
    await sql`
      UPDATE sessions SET created_at = created_at - interval '20 minutes'
      WHERE user_id = ${creator.userId}
    `;
  });

test(
  'the first bank details: asked for after a sale, checked field by field, and in Settings',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const creator = await newCreator();
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    // Before there is anything to pay out, nobody asks (T27).
    await page.goto('/dashboard/settings');
    await expect(heading(page)).toHaveText('Settings');
    await expect(part(page)).toHaveCount(0);
    await page.goto(PAGE);
    await expect(page).toHaveURL(/\/dashboard\/settings$/);

    await sellFor(creator);
    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText('We pay you by bank transfer');
    await expect(page.locator('[data-closing="no_account"]')).toContainText(
      'You have money waiting',
    );
    await expectNoAxeViolations(page);
    await part(page).getByRole('link', { name: 'Add bank details' }).click();
    await expect(heading(page)).toHaveText('Add your bank details');

    // Nothing is filled in: each field that is there says so, and the first has the keyboard.
    await press(save(page));
    await expect(field(page, 'Legal name')).toBeFocused();
    await expect(field(page, 'Legal name')).toHaveAccessibleDescription(
      'Enter the name that the account is in.',
    );
    const country = page.getByRole('combobox', { name: 'Country' });
    await expect(country).toHaveAccessibleDescription('Choose a country.');
    await expectNoAxeViolations(page);

    // The account's fields are those of the country, and one we may not pay to has none.
    await field(page, 'Legal name').fill('Maya Lind');
    await country.selectOption({ label: 'Iran' });
    await expect(country).toHaveAccessibleDescription('We can’t send payouts to this country yet.');
    await expect(field(page, 'IBAN')).toHaveCount(0);
    await country.selectOption({ label: 'United States' });
    await expect(field(page, 'Routing number')).toBeVisible();
    await country.selectOption({ label: 'Australia' });
    await field(page, 'SWIFT code (BIC)').fill('COBADEFF');
    await field(page, 'Account number').focus();
    await expect(field(page, 'SWIFT code (BIC)')).toHaveAccessibleDescription(
      'Accounts in Germany are given in another way: choose “An IBAN”.',
    );
    await country.selectOption({ label: 'Sweden' });
    // Checked as they leave it, and right again as soon as it is put right.
    await field(page, 'IBAN').fill('SE45 5000 0000 0583 9825 7467');
    await field(page, 'Legal name').focus();
    await expect(field(page, 'IBAN')).toHaveAccessibleDescription(
      'That isn’t an IBAN. Check it against your bank’s app.',
    );
    await expectNoAxeViolations(page);
    await field(page, 'IBAN').fill('se45 5000 0000 0583 9825 7466');
    await expect(field(page, 'IBAN')).toHaveAccessibleDescription(
      'In your bank’s app or on a statement.',
    );
    await save(page).click();
    await expect(
      page.getByText('Saved. We sent a link to your email address. Open it in this browser'),
    ).toBeFocused();
    await expectNoAxeViolations(page);

    await page.getByRole('main').getByRole('link', { name: 'Go to Settings' }).click();
    // Enough to know their own account by. The whole name is nowhere, not even behind the sign-in.
    await expect(part(page)).toContainText('M••• L•••');
    await expect(part(page)).toContainText('•••• 7466');
    await expect(part(page)).toContainText('Open the link in our email, and we use this account');
    await expect(part(page)).not.toContainText('Changing bank details holds');
    await expect(page.locator('[data-closing="unconfirmed"]')).toContainText(
      'Open the link in our email first.',
    );
    await expectNoAxeViolations(page);
    for (const text of ['0583', 'Maya Lind', 'Sweden']) expect(await found(page, text)).toBeNull();

    await page.goto((await detailsLink(creator)) ?? '');
    await expect(page.locator('[data-details-shown]')).toHaveText(
      'AccountMaya Lind, Sweden, •••• 7466',
    );
    await expect(page.getByRole('main')).not.toContainText('your next one waits');
    await expectNoAxeViolations(page);
    await useLink(page, creator);
    await expect(heading(page)).toHaveText('Your bank details are set.');
    await expect(page.getByRole('main')).not.toContainText('We hold the next one');
    await expectNoAxeViolations(page);

    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText('We check every new payee before we pay them.');
    await expect(page.locator('[data-closing]')).toHaveCount(0);
    await clearPayee(creator);
    await page.reload();
    await expect(part(page)).toContainText('•••• 7466');
    await expect(part(page)).not.toContainText('We check every new payee');
    await page.context().close();
  },
);

test(
  'a change counts once the link in our email is opened, and holds the next payout',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const creator = await newCreator();
    await sellFor(creator);
    await detailsOf(creator);
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText(
      'Changing bank details holds your next payout for 7 days.',
    );
    await part(page).getByRole('link', { name: 'Change bank details' }).click();
    await expect(heading(page)).toHaveText('Change your bank details');
    await expect(page.getByRole('main')).toContainText('Your payouts go to •••• 7466 now.');
    await expect(page.getByRole('main')).toContainText('yours goes out with the next ones.');
    // The country is there already. Who they are is not, and nobody sees more of the account than its end.
    await expect(page.getByRole('combobox', { name: 'Country' })).toHaveValue('SE');
    await expect(field(page, 'Legal name')).toHaveValue('');
    await expect(field(page, 'IBAN')).toHaveValue('');
    // Typed as soon as the fields are there, which can be before the page's scripts have run.
    await field(page, 'Legal name').fill('Maya Lind');
    await field(page, 'IBAN').fill('DE89 3704 0044 0532 0130 00');
    await press(save(page));
    await expect(page.getByText('We sent a link to your email address.')).toBeFocused();

    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText('•••• 7466');
    await expect(part(page)).toContainText('asked us to pay to •••• 3000 instead.');
    await expectNoAxeViolations(page);

    await page.goto((await detailsLink(creator)) ?? '');
    await expect(heading(page)).toHaveText('Use this account?');
    // Whose account it is, beside the one that counts now: that is how a thief's gives itself away.
    await expect(page.locator('[data-details-shown]')).toHaveText(
      'NewMaya Lind, Sweden, •••• 3000NowM••• L•••, Sweden, •••• 7466',
    );
    await expect(page.locator('[data-same-account="false"]')).toBeVisible();
    await expect(page.getByRole('main')).toContainText('If you didn’t enter these details, don’t');
    await expectNoAxeViolations(page);
    await press(page.getByRole('button', { name: 'Use this account' }));
    await expect(heading(page)).toHaveText('Your new bank details are set.');
    await expect(page.getByRole('button', { name: 'Use this account' })).toHaveCount(0);
    await expectNoAxeViolations(page);
    // They hear of it above every page, so somebody else cannot do it unseen.
    await expect(page.getByText('Your next payout is on hold.')).toBeVisible();

    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText('•••• 3000');
    await expect(part(page)).toContainText('These details are new, so we don’t pay to them before');
    await expect(part(page)).toContainText('We prepare the first payouts after that on');
    await expect(part(page)).not.toContainText('instead');
    await page.context().close();
  },
);

test(
  'an older sign-in is asked for once more, and leads back to the form',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const creator = await newCreator();
    await sellFor(creator);
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.clock.install();
    await signedInLongAgo(creator);
    await page.goto(PAGE);
    await expect(page.getByText('First, sign in again')).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0);
    await expectNoAxeViolations(page);
    const [channel] = await withAdmin(
      (sql) => sql<{ id: string }[]>`
      SELECT platform_channel_id AS id FROM channels WHERE creator_id = ${creator.creatorId}
    `,
    );
    await throughTwitch(page, {
      ...{ id: channel?.id ?? '', login: creator.handle, email: creator.email },
    });
    await page.waitForURL((url) => url.pathname === PAGE);
    await expect(field(page, 'Legal name')).toBeVisible();

    // It gets old while they look for their IBAN. The dashboard asks for its pages again every minute,
    // and what they typed stays.
    await field(page, 'Legal name').fill('Maya Lind');
    await page.getByRole('combobox', { name: 'Country' }).selectOption({ label: 'Sweden' });
    await signedInLongAgo(creator);
    await Promise.all([
      page.waitForResponse((response) => response.url().includes('_rsc=')),
      page.clock.fastForward(61_000),
    ]);
    await expect(page.getByText('First, sign in again')).toHaveCount(0);
    await expect(field(page, 'Legal name')).toHaveValue('Maya Lind');
    await field(page, 'IBAN').fill('SE45 5000 0000 0583 9825 7466');
    await press(save(page));
    // Nothing is saved, and the way to the sign-in is there.
    const again = page.getByRole('alert').filter({ hasText: 'a while since you signed in' });
    await expect(again).toBeVisible();
    await expect(field(page, 'IBAN')).toHaveValue('SE45 5000 0000 0583 9825 7466');
    await expectNoAxeViolations(page);
    await again.getByRole('link', { name: 'Sign in again' }).click();
    await expect(page.getByText('First, sign in again')).toBeVisible();
    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText('Add bank details');
    await page.context().close();
  },
);

test(
  'says why their payouts are on hold, and what is missing before they close the account',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const creator = await newCreator();
    await sellFor(creator);
    await detailsOf(creator);
    await holdPayee(creator);
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.goto('/dashboard/settings');
    await expect(part(page)).toContainText('Your payouts are on hold. Our notice says why');
    await expect(part(page)).not.toContainText('We check every new payee');
    await expectNoAxeViolations(page);

    // Money waits, and the last payout would go to the account that they are about to leave.
    await givesDetails(creator, 'DE89 3704 0044 0532 0130 00');
    await page.reload();
    await expect(page.locator('[data-closing="link_waits"]')).toContainText(
      'Open the link in our email first.',
    );
    await withAdmin(
      (sql) => sql`
      UPDATE payout_profiles SET needs_update_at = now() WHERE creator_id = ${creator.creatorId}
    `,
    );
    await page.reload();
    // The new ones are there already: only their link is missing.
    const closing = page.locator('[data-closing="returned"]');
    await expect(closing).toContainText(
      'Open the link in our email first, or we can’t pay it out.',
    );
    // What the bank said, and that we hold their payouts.
    await expect(part(page)).toContainText('We couldn’t pay to this account.');
    await expect(part(page)).toContainText('Your payouts are on hold.');
    await withAdmin(
      (sql) => sql`DELETE FROM payout_detail_changes WHERE creator_id = ${creator.creatorId}`,
    );
    await page.reload();
    await expect(closing).toContainText('we couldn’t pay to the account we have');
    await expectNoAxeViolations(page);
    await page.context().close();
  },
);

test(
  'streamer-safe mode takes all of it off the screen, and out of the page',
  { tag: NEEDS_QUEUE },
  async ({ browser }) => {
    const creator = await newCreator();
    await sellFor(creator);
    await detailsOf(creator);
    const page = await dashboardOf(browser, creator, { viewport: DESKTOP });
    await page.goto(PAGE);
    await field(page, 'Legal name').fill('Maya Lind');
    const turn = () =>
      Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/dashboard/settings/save')),
        press(page.getByRole('button', { name: 'Streamer-safe' })),
      ]);
    await turn();
    await expect(field(page, 'Legal name')).toHaveCount(0);
    await expect(page.getByText('Maya Lind')).toHaveCount(0);
    await expect(page.getByText('•••• 7466')).toHaveCount(0);
    // Turned off again, what they had typed is still there.
    await turn();
    await expect(field(page, 'Legal name')).toHaveValue('Maya Lind');
    await turn();
    await expect(field(page, 'Legal name')).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('main')).toContainText('Streamer-safe mode hides them.');
    expect(await found(page, '7466')).toBeNull();
    expect(await found(page, 'Maya Lind')).toBeNull();
    await expectNoAxeViolations(page);
    await page.goto('/dashboard/settings');
    await expect(heading(page)).toHaveText('Settings');
    await expect(part(page)).toHaveCount(0);
    expect(await found(page, 'Maya Lind')).toBeNull();
    await page.context().close();
  },
);

test(
  'fits a phone, and a link that leads nowhere says why',
  { tag: NEEDS_QUEUE },
  async ({ browser, page: visitor }) => {
    const [creator, other] = [await newCreator(), await newCreator()];
    for (const one of [creator, other]) {
      await sellFor(one);
      await detailsOf(one);
    }
    const page = await dashboardOf(browser, creator, { viewport: PHONE });
    await page.goto(PAGE);
    await expect(field(page, 'IBAN')).toBeVisible();
    for (const width of [PHONE.width, 320]) {
      await page.setViewportSize({ ...PHONE, width });
      expect(await sideways(page), `${width}px`).toEqual([]);
    }
    await page.setViewportSize(PHONE);

    await givesDetails(creator, 'DE89 3704 0044 0532 0130 00');
    const first = (await detailsLink(creator)) ?? '';
    await givesDetails(creator, 'NL91 ABNA 0417 1643 00');
    await givesDetails(other, 'DE89 3704 0044 0532 0130 00');
    const states: [string, string, string][] = [
      [first, 'This link has been replaced.', 'Go to Settings'],
      [
        (await detailsLink(other)) ?? '',
        ...(['This link is for another account.', 'Sign in to that account'] as const),
      ],
      [`${PAGE}?t=1.cut-short`, 'This link doesn’t work.', 'Go to Settings'],
    ];
    for (const [link, title, action] of states) {
      await page.goto(link);
      await expect(heading(page)).toHaveText(title);
      await expect(page.locator('main').getByRole('link', { name: action })).toBeVisible();
      await expect(page.locator('main').getByRole('button')).toHaveCount(0);
      await expectNoAxeViolations(page);
    }
    // Used, and changed again since: it does not say any longer that this account counts.
    await page.goto((await detailsLink(creator)) ?? '');
    await expect(page.locator('[data-details-shown]')).toContainText('•••• 4300');
    await press(page.getByRole('button', { name: 'Use this account' }));
    await expect(heading(page)).toHaveText('Your new bank details are set.');
    const used = page.url();
    await givesDetails(creator, 'DE89 3704 0044 0532 0130 00');
    await useLink(page, creator);
    await expect(heading(page)).toHaveText('Your new bank details are set.');
    await page.goto(used);
    await expect(heading(page)).toHaveText('You have changed your bank details since.');
    expect(await found(page, '4300')).toBeNull();
    // The bank sent a payout to them back: the link that made them count does not say that all is well.
    await withAdmin(
      (sql) => sql`
      UPDATE payout_profiles SET needs_update_at = now()
      WHERE creator_id = ${creator.creatorId} AND version = 3
    `,
    );
    await page.goto((await detailsLink(creator)) ?? '');
    await expect(heading(page)).toHaveText('We couldn’t pay to this account.');
    await expectNoAxeViolations(page);

    // In another browser it asks who they are, and says nothing of the account.
    await visitor.goto((await detailsLink(creator)) ?? '');
    await expect(heading(visitor)).toHaveText('Sign in to finish');
    expect(await found(visitor, '4300')).toBeNull();
    await page.context().close();
  },
);
