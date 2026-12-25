import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';
import { addReleases, removeReleases, type MadeRelease } from './support/releases';

/**
 * The console's releases (plan 8.4, 14.2): what players of each channel have, the builds that
 * `release-cli` registered, and publishing one: a new build, a required one, or an older one again.
 * Every release here was signed with a key that the server made up for this run.
 */

// One after another: the page lists every release there is.
test.describe.configure({ mode: 'default' });

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };

test.beforeEach(async ({ page }) => {
  await removeReleases();
  await page.setViewportSize(DESKTOP);
});
test.afterAll(removeReleases);

const cozy = (version: string, manifestSeq: number, more: Partial<MadeRelease> = {}) => ({
  game: 'cozy' as const,
  version,
  manifestSeq,
  ...more,
});
/** Two builds that players had, the second of them now. */
const players = [
  cozy('1.0.0', 1, { sha256: 'aa'.repeat(32), published: '2025-09-02' }),
  cozy('1.1.0', 2, { sha256: 'bb'.repeat(32), published: '2025-09-09' }),
];

const live = (page: Page) => page.getByRole('table', { name: 'What players have' });
const registered = (page: Page) => page.getByRole('table', { name: 'Registered releases' });
/** The row of a release, by its number. */
const row = (page: Page, number: number) =>
  registered(page)
    .getByRole('row')
    .filter({ hasText: new RegExp(`Number ${number},`) });

test('says where builds come from before there is one', async ({ page }) => {
  await page.goto('/console');
  await page.getByRole('navigation').getByRole('link', { name: 'Releases' }).click();
  // The first visit has the page compiled, which can take longer than a check waits.
  await page.waitForURL('**/console/releases');
  await expect(page.getByRole('heading', { name: 'Releases', level: 1 })).toBeVisible();
  await expect(page.getByText('No releases yet.')).toBeVisible();
  await expect(live(page)).toHaveCount(0);
  await expectNoAxeViolations(page);
  await page.getByRole('link', { name: 'Open Account' }).click();
  await page.waitForURL('**/console/account');
  await expect(page.getByRole('heading', { name: 'Account', level: 1 })).toBeVisible();
});

test('publishes a build once a founder says why', async ({ page }) => {
  await addReleases([...players, cozy('1.2.0', 3, { notes: 'New: a bakery on the pier.' })]);
  await page.goto('/console/releases');
  await expect(live(page).getByRole('row')).toHaveCount(2);
  await expect(live(page)).toContainText('1.1.0');
  const publish = page.getByRole('button', {
    name: 'Publish Cozy platformer 1.2.0 for Windows, stable',
  });
  await press(publish);
  const dialog = page.getByRole('dialog', { name: 'Publish Cozy platformer 1.2.0?' });
  await expect(dialog).toContainText(
    'Everyone who has Cozy platformer on Windows is offered this build in place of 1.1.0.',
  );
  await expect(dialog).toContainText('New: a bakery on the pier.');
  await expect(dialog.getByRole('definition').filter({ hasText: 'Mar 19, 2035' })).toBeVisible();
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await expectNoAxeViolations(page);

  // Cancel and Esc change nothing, and nothing happens without a reason.
  await dialog.getByRole('button', { name: 'Publish 1.2.0' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(publish).toBeFocused();
  await expect(live(page)).toContainText('1.1.0');

  await page.keyboard.press('Enter');
  await dialog.getByLabel('Reason').fill('The bakery is ready');
  // The first request to a route has it compiled, too.
  const answer = page.waitForResponse(/\/publish$/, { timeout: 0 });
  await dialog.getByRole('button', { name: 'Publish 1.2.0' }).click();
  expect((await answer).status()).toBe(200);
  await expect(dialog).toHaveCount(0);
  await expect(row(page, 3)).toContainText('Live');
  await expect(row(page, 2)).toContainText('Replaced');
  await expect(live(page)).toContainText('1.2.0');
  await expect(publish).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: /is published\.$/ })).toHaveText(
    'Cozy platformer 1.2.0 is published.',
  );
  // The button that was pressed is gone, so the keyboard is on its row.
  await expect(row(page, 3)).toBeFocused();
  await expectNoAxeViolations(page);

  await page.goto('/console/audit-log?q=release.publish');
  await expect(
    page.getByRole('row').filter({ hasText: 'The bakery is ready' }).first(),
  ).toContainText('release:');
});

test('makes a build required, and goes back, each in words of its own', async ({ page }) => {
  await addReleases([
    ...players,
    cozy('1.1.0', 3, { sha256: 'bb'.repeat(32), required: true }),
    cozy('1.0.0', 4, { sha256: 'aa'.repeat(32) }),
  ]);
  await page.goto('/console/releases');
  await expect(live(page).getByText('Required')).toHaveCount(0);
  await press(row(page, 3).getByRole('button'));
  const requiring = page.getByRole('dialog', { name: 'Make Cozy platformer 1.1.0 required?' });
  await expect(requiring).toContainText(
    'It is required: whoever has another version must download it before they play on.',
  );
  await requiring.getByLabel('Reason').fill('The older one loses saves');
  await requiring.getByRole('button', { name: 'Make it required' }).click();
  await expect(requiring).toHaveCount(0);
  await expect(live(page).getByText('Required')).toBeVisible();

  await row(page, 4).getByRole('button').click();
  const back = page.getByRole('dialog', { name: 'Go back to Cozy platformer 1.0.0?' });
  await expect(back).toContainText('is asked to go back to this build from 1.1.0.');
  await expect(back).toContainText(
    'It is not required, as 1.1.0 is now: whoever has 1.0.0 or a later version can play on with it.',
  );
  await back.getByLabel('Reason').fill('It crashes at the start');
  await back.getByRole('button', { name: 'Go back to 1.0.0' }).click();
  await expect(back).toHaveCount(0);
  await expect(live(page)).toContainText('1.0.0');
  await expect(live(page).getByText('Required')).toHaveCount(0);
});

test('says why a release cannot go out', async ({ page }) => {
  await addReleases([
    ...players,
    cozy('1.2.0', 3, { expiresAt: new Date('2025-10-01T12:00:00Z') }),
    cozy('1.2.0', 4, { signedBy: 'former' }),
    cozy('1.2.0', 5, { file: 'missing' }),
    cozy('1.2.0', 6, { file: 'different' }),
    cozy('1.1.0+2', 7, { sha256: 'cc'.repeat(32) }),
    cozy('1.2.0', 8, { file: 'unchecked' }),
    cozy('1.2.0', 9),
  ]);
  await page.goto('/console/releases');
  for (const [number, why] of [
    [3, 'Its manifest has expired. Sign it again.'],
    [4, 'It was signed with a former key.'],
    [5, 'Its file is not in the bucket.'],
    [6, 'The bucket has another file than the one that was signed.'],
    [7, 'Players have another build with this version.'],
    [8, 'Its file is being checked.'],
  ] as const) {
    await expect(row(page, number)).toContainText(why);
    await expect(row(page, number).getByRole('button')).toHaveCount(0);
  }
  await expectNoAxeViolations(page);

  // Another founder publishes a release while this one is asked about.
  await press(row(page, 9).getByRole('button'));
  const dialog = page.getByRole('dialog', { name: 'Publish Cozy platformer 1.2.0?' });
  await dialog.getByLabel('Reason').fill('Ready');
  await withAdmin(
    (sql) => sql`
      UPDATE releases SET hash_verified_at = now(), published_at = now()
      WHERE manifest_seq = 8
    `,
  );
  await dialog.getByRole('button', { name: 'Publish 1.2.0' }).click();
  await expect(dialog).toContainText('Players got another release while this page was open.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(row(page, 8)).toContainText('Live');
  for (const number of [3, 4, 5, 6, 7]) {
    await expect(row(page, number)).toContainText('Players have a later one.');
  }
  await row(page, 9).getByRole('button').click();
  const again = page.getByRole('dialog', { name: 'Renew Cozy platformer 1.2.0?' });
  await again.getByLabel('Reason').fill('Ready');
  await again.getByRole('button', { name: 'Renew it' }).click();
  await expect(row(page, 9)).toContainText('Live');
});

test('offers a release as soon as its file is checked', async ({ page }) => {
  await addReleases([cozy('1.0.0', 1, { file: 'unchecked' })]);
  await page.clock.install();
  await page.goto('/console/releases');
  await expect(row(page, 1)).toContainText('Its file is being checked.');
  await withAdmin((sql) => sql`UPDATE releases SET hash_verified_at = now()`);
  await page.clock.fastForward(15_000);
  await row(page, 1).getByRole('button').click();
  await expect(page.getByRole('dialog')).toContainText('gets this build, the first one there.');
});

test('gives the commands for what the release key has to sign', async ({ page }) => {
  await addReleases([
    ...players,
    cozy('1.1.0', 3, {
      sha256: 'bb'.repeat(32),
      expiresAt: new Date(Date.now() + 10 * 86_400_000),
      published: '2025-09-16',
    }),
    {
      game: 'szr',
      platform: 'macos',
      channel: 'playtest',
      version: '0.4.0',
      manifestSeq: 1,
      required: true,
      published: '2025-09-02',
    },
  ]);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/console/releases');
  const rows = live(page).getByRole('row');
  await expect(rows.filter({ hasText: 'Cozy platformer' })).toContainText('Ends soon');
  await expect(rows.filter({ hasText: 'SZR racing' })).not.toContainText('Ends soon');

  const change = page.getByRole('button', { name: 'Change Cozy platformer for Windows, stable' });
  await press(change);
  const dialog = page.getByRole('dialog', { name: 'Change Cozy platformer for Windows, stable' });
  const command = async () => {
    await dialog.getByRole('button', { name: 'Copy the command' }).click();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const what = dialog.getByLabel('What should happen');
  // Its last day is near, so that comes first.
  await expect(what.locator('option:checked')).toHaveText('Give 1.1.0 another year');
  const key = /--key release-[0-9a-f]{12}\.private\.pem$/;
  const target = '--game cozy --platform windows --channel stable';
  expect(await command()).toMatch(key);
  expect(await command()).toContain(`pnpm release-cli renew ${target} --version 1.1.0 --key`);
  await what.selectOption('Have everyone update to 1.1.0');
  expect(await command()).toContain(
    `pnpm release-cli renew ${target} --version 1.1.0 --required --key`,
  );
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await what.selectOption('Go back to 1.0.0');
  expect(await command()).toContain(`pnpm release-cli rollback ${target} --to 1.0.0 --key`);
  await dialog.getByRole('checkbox', { name: 'Required' }).check();
  expect(await command()).toContain(`${target} --to 1.0.0 --required --key`);
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(change).toBeFocused();

  // One that is required already cannot be made so again.
  await page.getByRole('button', { name: 'Change SZR racing for macOS, playtest' }).click();
  await expect(page.getByLabel('What should happen').locator('option')).toHaveText([
    'Give 0.4.0 another year',
  ]);
});

test('fits a phone, and works from the keyboard', async ({ page }) => {
  await addReleases([...players, cozy('1.2.0', 3)]);
  await page.setViewportSize(PHONE);
  await page.goto('/console/releases');
  await expectNoAxeViolations(page);
  const publish = page.getByRole('button', { name: /^Publish Cozy platformer 1\.2\.0/ });
  await press(publish);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(publish).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await expectNoAxeViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  // The notes come before the reason, and the keyboard reaches them.
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('group', { name: 'What players read' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(publish).toBeFocused();
});

test('goes back through a long list', async ({ page }) => {
  await addReleases(
    Array.from({ length: 52 }, (_, i) => cozy(`1.0.${i}`, i + 1, { file: 'missing' })),
  );
  await page.goto('/console/releases');
  await expect(registered(page).getByRole('row')).toHaveCount(51);
  await expect(page.getByRole('link', { name: 'Newest' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Older releases' }).click();
  await expect(registered(page).getByRole('row')).toHaveCount(3);
  await expect(row(page, 1)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Older releases' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Newest' }).click();
  await expect(row(page, 52)).toBeVisible();
});
