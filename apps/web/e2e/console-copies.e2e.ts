import { expect, type Page } from '@playwright/test';

import { expectNoAxeViolations } from './support/axe';
import { newCreator } from './support/creator';
import { e2eState, withAdmin } from './support/db';
import { founderTest as test } from './support/fixtures';
import { press } from './support/press';
import { addReleases, removeReleases } from './support/releases';
import { CHANGES_GAMES } from './support/tags';

/**
 * The console's free copies (plan 4.1, 9.2, T36, 14.2): a founder opens a game's playtest until a
 * date, has us tell people of it, moves that date and ends it, and gives review copies, each with a
 * reason.
 */

// One after another: they share the horror game. Other checks change the other two.
test.describe.configure({ mode: 'default' });

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1440, height: 900 };

test.beforeEach(async ({ page }) => {
  await withAdmin(async (sql) => {
    await sql`
      UPDATE entitlements SET status = 'revoked', revoked_at = now()
      WHERE kind = 'playtest' AND status <> 'revoked'
    `;
    await sql`
      UPDATE games SET status = 'announced', playtest_ends_at = NULL, playtest_told_at = NULL
      WHERE slug = 'horror'
    `;
  });
  await page.setViewportSize(DESKTOP);
});

const cardOf = (page: Page) => page.locator('[data-copies="horror"]');
/** What a founder would type into the `datetime-local` field. */
const inDays = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 16);

test('opens a playtest, moves its end and ends it, each with a reason', async ({ page }) => {
  const full = await newCreator();
  const limited = await newCreator();
  await withAdmin(
    (sql) => sql`
      UPDATE creators SET tier = CASE id WHEN ${full.creatorId} THEN 'full' ELSE 'limited' END
      WHERE id IN (${full.creatorId}, ${limited.creatorId})
    `,
  );
  const playtesters = () =>
    withAdmin(async (sql) => {
      const rows = await sql<{ user_id: string }[]>`
        SELECT e.user_id FROM entitlements e
        WHERE e.kind = 'playtest' AND e.status = 'active'
          AND e.user_id IN (${full.userId}, ${limited.userId})
      `;
      return rows.map((row) => row.user_id);
    });

  await page.goto('/console/games');
  await page.getByRole('link', { name: 'Playtests and free copies' }).click();
  await expect(page.getByRole('heading', { name: 'Free copies', level: 1 })).toBeVisible();
  const card = cardOf(page);
  await expect(card.getByText('Announced')).toBeVisible();
  await card.getByRole('button', { name: 'Open a playtest: Horror game' }).click();
  const opening = page.getByRole('dialog', { name: 'Open a playtest of Horror game?' });
  await expect(opening).toContainText(
    /creators? at full tier with a verified channel gets? a playtest copy now/,
  );
  await expectNoAxeViolations(page);
  const ends = opening.getByLabel('Ends');
  await expect(ends).toBeFocused();
  // Three weeks are offered. Without a reason nothing happens, and the past is no end.
  const offered = await ends.inputValue();
  expect(Date.parse(offered) - Date.now()).toBeGreaterThan(19 * 86_400_000);
  expect(Date.parse(offered) - Date.now()).toBeLessThan(23 * 86_400_000);
  await opening.getByRole('button', { name: 'Open the playtest' }).click();
  await expect(opening.getByText('Say why, for the audit log.')).toBeVisible();
  await expect(opening.getByLabel('Reason')).toBeFocused();
  await opening.getByLabel('Reason').fill('The build is ready');
  await ends.fill(inDays(-1));
  await page.keyboard.press('Enter');
  await expect(opening.getByText('That time has passed.')).toBeVisible();
  await expect(ends).toBeFocused();
  await expect(ends).toHaveAttribute('aria-invalid', 'true');
  await ends.fill(inDays(14));
  await page.keyboard.press('Enter');
  await expect(opening).toHaveCount(0);
  await expect(card.getByText('Playtest open')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Move the end: Horror game' })).toBeFocused();
  expect(await playtesters()).toEqual([full.userId]);
  await expectNoAxeViolations(page);

  const told = await card.locator('[data-when]').innerText();
  await card.getByRole('button', { name: 'Move the end: Horror game' }).click();
  const moving = page.getByRole('dialog', { name: 'Move the end of the playtest?' });
  await expect(moving).toContainText(`end ${told}.`);
  await moving.getByLabel('Reason').fill('Another week');
  await moving.getByRole('button', { name: 'Move the end' }).click();
  await expect(moving.getByText('It ends then already.')).toBeVisible();
  await moving.getByLabel('Ends').fill(inDays(21));
  await moving.getByRole('button', { name: 'Move the end' }).click();
  await expect(moving).toHaveCount(0);
  await expect(card.locator('[data-when]')).not.toHaveText(told);

  await card.getByRole('button', { name: 'End now: Horror game' }).click();
  const ending = page.getByRole('dialog', { name: 'End the playtest of Horror game?' });
  await expect(ending).toContainText('Creators keep their own copy of the game.');
  await ending.getByLabel('Reason').fill('It crashes at the start');
  await ending.getByRole('button', { name: 'End the playtest' }).click();
  await expect(ending).toHaveCount(0);
  await expect(card.getByText('Announced')).toBeVisible();
  await expect(card.getByText('Last playtest ended')).toBeVisible();
  expect(await playtesters()).toEqual([]);

  await page.goto('/console/audit-log?q=playtest');
  for (const reason of ['The build is ready', 'Another week', 'It crashes at the start']) {
    await expect(page.getByRole('row').filter({ hasText: reason }).first()).toContainText(
      'game:horror',
    );
  }
});

// On its own: it publishes a build, and the releases page lists every one there is.
test(
  'sends the invitations once there is a build and approved words, and says who was told',
  { tag: CHANGES_GAMES },
  async ({ page }) => {
    const { creatorId } = await newCreator();
    await withAdmin(async (sql) => {
      await sql`UPDATE creators SET tier = 'full' WHERE id = ${creatorId}`;
      await sql`
        UPDATE games SET status = 'playtest', playtest_ends_at = now() + interval '20 days'
        WHERE slug = 'horror'
      `;
      await sql`
        INSERT INTO entitlements (user_id, game_id, kind)
        SELECT c.user_id, g.id, 'playtest' FROM creators c, games g
        WHERE c.id = ${creatorId} AND g.slug = 'horror'
      `;
    });
    const card = cardOf(page);
    const send = card.getByRole('button', { name: 'Send the invitations: Horror game' });
    await page.goto('/console/games/copies');
    await expect(send).toHaveAttribute('aria-disabled', 'true');
    await expect(send).toHaveAccessibleDescription(
      'Publish a build to its playtest channel first, under Releases.',
    );
    await expectNoAxeViolations(page);
    await addReleases([
      {
        ...{ game: 'horror', channel: 'playtest', version: '0.9.0', manifestSeq: 1 },
        published: '2025-09-02',
      },
    ]);
    await page.reload();
    await expect(send).toHaveAccessibleDescription(
      'Approve the wording of the invitation first, under Messages.',
    );
    const [wording] = await withAdmin(
      (sql) => sql<{ id: string }[]>`
        INSERT INTO message_variants (step, slot, subject_template, preheader_template,
                                      body_template, signature, status, approved_by, approved_at)
        SELECT step, 3, subject_template, preheader_template, body_template, 'Ada', 'approved',
               ${e2eState().founderUserId}, now()
        FROM message_variants WHERE step = 'playtest_invite' LIMIT 1 RETURNING id
      `,
    );
    try {
      await page.reload();
      await press(send);
      const dialog = page.getByRole('dialog', {
        name: 'Tell people of the playtest of Horror game?',
      });
      await expect(dialog).toContainText(
        '1 creator with a playtest copy gets an invitation, which names its end:',
      );
      await expect(dialog).toContainText('Leads hear nothing until you approve a wording of E3.');
      await expectNoAxeViolations(page);
      await dialog.getByRole('button', { name: 'Send the invitations' }).click();
      await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
      await dialog.getByLabel('Reason').fill('The build is out');
      await dialog.getByRole('button', { name: 'Send the invitations' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(send).toHaveCount(0);
      await expect(card).toContainText('0 of 1');
      await expect(card.getByRole('status').last()).toHaveText(
        'The invitations to the playtest of Horror game are going out.',
      );
      // The button that was pressed is gone, so the keyboard is on the next one.
      const move = card.getByRole('button', { name: 'Move the end: Horror game' });
      await expect(move).toBeFocused();
      await move.click();
      const moving = page.getByRole('dialog', { name: 'Move the end of the playtest?' });
      await expect(moving).toContainText('Nobody has been told that day yet.');
      await page.keyboard.press('Escape');

      // As the worker leaves it once the invitation went.
      await withAdmin(async (sql) => {
        const [message] = await sql<{ id: string }[]>`
          INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key, sent_at)
          SELECT u.email, c.id, 'service', 'playtest.invite', 'test:' || c.id, now()
          FROM creators c JOIN users u ON u.id = c.user_id WHERE c.id = ${creatorId}
          RETURNING id
        `;
        await sql`
          INSERT INTO playtest_mails (message_id, game_id, entitlement_id, ends_at)
          SELECT ${message?.id ?? ''}, g.id, e.id, g.playtest_ends_at
          FROM games g JOIN entitlements e ON e.game_id = g.id AND e.kind = 'playtest'
          JOIN creators c ON c.user_id = e.user_id
          WHERE g.slug = 'horror' AND c.id = ${creatorId}
        `;
      });
      await page.reload();
      await expect(card).toContainText('1 of 1');
      await press(move);
      await expect(moving).toContainText(
        '1 creator who was told that day gets an email with the new one.',
      );
      await page.keyboard.press('Escape');
      await card.getByRole('button', { name: 'End now: Horror game' }).click();
      await expect(page.getByRole('dialog')).toContainText(
        '1 creator who was told that day gets an email about it.',
      );

      await page.goto('/console/audit-log?q=tell_playtest');
      await expect(page.getByRole('row').filter({ hasText: 'The build is out' })).toContainText(
        'game:horror',
      );
    } finally {
      await removeReleases();
      await withAdmin((sql) => sql`DELETE FROM message_variants WHERE id = ${wording?.id ?? ''}`);
    }
  },
);

test('gives a review copy, and takes it back unless someone uses it', async ({ page }) => {
  const [first, second] = [`critic.${Date.now()}@news.test`, `desk.${Date.now()}@news.test`];
  await page.goto('/console/games/copies');
  const table = page.getByRole('table', { name: 'Review copies' });
  const give = page.getByRole('button', { name: 'Give a review copy' });
  const dialog = page.getByRole('dialog', { name: 'Give a review copy' });
  await give.click();
  await expect(dialog.getByLabel('Email')).toBeFocused();
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Give the copy' }).click();
  await expect(dialog.getByText('Type their email address.')).toBeVisible();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await expect(dialog.getByLabel('Email')).toBeFocused();
  await dialog.getByLabel('Reason').fill('Launch review');
  await dialog.getByLabel('Email').fill('critic@news');
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('That is not an email address.')).toBeVisible();
  await dialog.getByLabel('Email').fill(first);
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('Game')).toBeFocused();
  await expect(dialog.getByLabel('Game').locator('option:checked')).toHaveText('Horror game');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('Reason')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(give).toBeFocused();
  const row = table.getByRole('row').filter({ hasText: first });
  await expect(row).toContainText('Horror game');
  await expect(row).toContainText('Launch review');
  await expect(row).toContainText('Not used yet');

  // One each.
  await give.click();
  await dialog.getByLabel('Email').fill(first);
  await dialog.getByLabel('Reason').fill('Again');
  await page.keyboard.press('Enter');
  await expect(dialog.getByText('They have a review copy of Horror game already.')).toBeVisible();
  await dialog.getByLabel('Email').fill(second);
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);

  await row.getByRole('button', { name: `Take back Horror game from ${first}` }).click();
  const taking = page.getByRole('dialog', { name: 'Take back this review copy?' });
  await expect(taking).toContainText(`${first} can no longer activate Horror game with it.`);
  await taking.getByLabel('Reason').fill('Wrong address');
  await taking.getByRole('button', { name: 'Take back' }).click();
  await expect(taking).toHaveCount(0);
  await expect(row).toContainText('Ended');
  await expect(row.getByRole('button')).toHaveCount(0);
  // A month later the account we made for it goes (M1b.47). The list still shows the copy.
  const [copy] = await withAdmin(
    (sql) => sql<{ id: string }[]>`
      WITH person AS (
        UPDATE users SET email = NULL, email_normalized = NULL, deleted_at = now()
        WHERE email = ${first} RETURNING id
      )
      SELECT e.id FROM entitlements e JOIN person ON person.id = e.user_id
    `,
  );
  await page.reload();
  const gone = table.locator(`tr[data-row="${copy?.id ?? ''}"]`);
  await expect(gone).toContainText('Account deleted');
  await expect(gone).toContainText('Ended');
  await expect(row).toHaveCount(0);

  // The other one is activated while this page is open: too late, and the page says why.
  await withAdmin(
    (sql) => sql`
      INSERT INTO devices (entitlement_id, user_id, game_id, install_id, platform, device_name)
      SELECT e.id, e.user_id, e.game_id, gen_random_uuid(), 'windows', 'PC'
      FROM entitlements e JOIN users u ON u.id = e.user_id WHERE u.email = ${second}
    `,
  );
  const used = table.getByRole('row').filter({ hasText: second });
  await used.getByRole('button').click();
  await taking.getByLabel('Reason').fill('Changed our mind');
  await taking.getByRole('button', { name: 'Take back' }).click();
  await expect(taking).toContainText('Someone has activated this copy');
  await taking.getByRole('button', { name: 'Cancel' }).click();
  await page.reload();
  await expect(used).toContainText('In use');
  await expect(used).toContainText('1 of 3 devices');
  await expect(used.getByRole('button')).toHaveCount(0);
  await expectNoAxeViolations(page);
});

test('fits a phone, and works from the keyboard', async ({ page }) => {
  await page.setViewportSize(PHONE);
  await page.goto('/console/games/copies');
  await expectNoAxeViolations(page);
  const open = cardOf(page).getByRole('button', { name: 'Open a playtest: Horror game' });
  await open.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Ends')).toBeFocused();
  await expectNoAxeViolations(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
});
