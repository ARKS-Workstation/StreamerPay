import { randomUUID } from 'node:crypto';

import { expect, test, type Browser, type CDPSession, type Page } from '@playwright/test';
import { issueConsoleInvite } from '@sp/db';

import { PLANNED_SECTIONS } from '../chrome/console-sections';
import { CONSOLE_NAV } from '../chrome/nav';
import { expectNoAxeViolations } from './support/axe';
import { asFounder, E2E_PORT, e2eState, signedIn, withAdmin } from './support/db';
import { newOwner } from './support/owner';
import { press } from './support/press';

/**
 * The console's sign-in and shell (plan 3.4 Auth, 3.9, 14.2; design 7.2, 7.3), driven with
 * Chrome's virtual WebAuthn authenticator: an invite registers a passkey and signs in, the console
 * asks for a second one, sign-out and sign-in work, a used link is refused, only founders get in,
 * every section says when it arrives, and one owner's recovery link registers another's passkey.
 */

const DESKTOP = { width: 1280, height: 900 };

/** A platform authenticator with user verification, as a laptop's passkey would be. */
async function addAuthenticator(page: Page): Promise<{ cdp: CDPSession; id: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, id: authenticatorId };
}

let invited = 0;
/** A new owner, invited as `pnpm console:invite` would; returns their address and link token. */
async function invite(): Promise<{ email: string; token: string; userId: string }> {
  invited += 1;
  const email = `owner-${process.pid}-${invited}-${test.info().workerIndex}@example.test`;
  const link = await withAdmin((sql) => issueConsoleInvite(sql, { email, now: new Date() }));
  return { email, token: link.token, userId: link.userId };
}

async function auditActions(userId: string): Promise<string[]> {
  return withAdmin(async (sql) =>
    (
      await sql<{ action: string }[]>`
        SELECT action FROM audit_log WHERE actor = ${`founder:${userId}`} ORDER BY id
      `
    ).map((row) => row.action),
  );
}

async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: DESKTOP });
  return context.newPage();
}

test('registers through an invite, asks for a second passkey, signs out and back in', async ({
  browser,
}) => {
  const owner = await invite();
  const page = await newPage(browser);
  const first = await addAuthenticator(page);

  await page.goto(`/console/register#${owner.token}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set up a passkey');
  // The token is read once and taken out of the address bar.
  await expect(page).toHaveURL(/\/console\/register$/);
  await page.getByLabel('Passkey name').fill('Laptop');
  await press(page.getByRole('button', { name: 'Create passkey' }));

  // Signed in, with one passkey: the account page asks for another.
  await expect(page).toHaveURL(/\/console\/account\?add$/);
  await expect(page.getByRole('link', { name: owner.email })).toBeVisible();
  await expect(page.locator('[data-passkey-notice]')).toContainText('You have one passkey.');
  await expect(page.getByRole('table', { name: 'Your passkeys' })).toContainText('Laptop');
  await expect(page.getByLabel('Name for the new passkey (optional)')).toBeFocused();

  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/console\/sign-in$/);
  await page.goto('/console/queue');
  await expect(page).toHaveURL(/\/console\/sign-in$/);

  await press(page.getByRole('button', { name: 'Sign in with a passkey' }));
  await expect(page).toHaveURL(/\/console\/account\?add$/);

  // A second passkey, on another device, once the first has confirmed it.
  await page.route('**/console/api/passkeys/options', async (route) => {
    const { passkey } = route.request().postDataJSON() as { passkey?: unknown };
    const response = await route.fetch();
    if (passkey) {
      await first.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: first.id });
      await addAuthenticator(page);
    }
    await route.fulfill({ response });
  });
  await page.getByLabel('Name for the new passkey (optional)').fill('Security key');
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Passkey added.' })).toBeAttached();
  await expect(page.getByRole('table', { name: 'Your passkeys' })).toContainText('Security key');
  await expect(page.locator('[data-passkey-notice]')).toHaveCount(0);

  // With two passkeys, sign-in goes straight to the queue.
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/console\/sign-in$/);
  await press(page.getByRole('button', { name: 'Sign in with a passkey' }));
  await expect(page).toHaveURL(/\/console\/queue$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Queue');

  expect(await auditActions(owner.userId)).toEqual([
    'console.passkey.register',
    'console.sign_in',
    'console.passkey.confirm',
    'console.passkey.register',
    'console.sign_in',
  ]);
  await page.context().close();
});

test('refuses a link that was already used', async ({ browser }) => {
  const owner = await invite();
  const page = await newPage(browser);
  await addAuthenticator(page);
  await page.goto(`/console/register#${owner.token}`);
  await press(page.getByRole('button', { name: 'Create passkey' }));
  await expect(page).toHaveURL(/\/console\/account\?add$/);

  await page.goto(`/console/register#${owner.token}`);
  await press(page.getByRole('button', { name: 'Create passkey' }));
  await expect(page.locator('main').getByRole('alert')).toHaveText(
    'This link has expired or was already used. Ask another owner for a new one.',
  );
  await page.context().close();
});

test('says so when this device holds no passkey for the console', async ({ browser }) => {
  const page = await newPage(browser);
  await addAuthenticator(page);
  await page.goto('/console/sign-in');
  await press(page.getByRole('button', { name: 'Sign in with a passkey' }));
  await expect(page.locator('main').getByRole('alert')).toHaveText(
    'Sign-in didn’t finish. Try again.',
    {
      timeout: 30_000,
    },
  );
  await page.context().close();
});

test('lets only founders with a passkey session in', async ({ browser }) => {
  const visitor = await newPage(browser);
  for (const path of ['/console', '/console/queue', '/console/account', '/console/dev']) {
    await visitor.goto(path);
    await expect(visitor).toHaveURL(/\/console\/sign-in$/);
  }
  await visitor.context().close();

  // A creator signed in with Twitch is not a founder.
  const creator = await signedIn(browser, e2eState().creatorUserId, 'twitch');
  const page = await creator.newPage();
  await page.goto('/console/queue');
  await expect(page).toHaveURL(/\/console\/sign-in$/);
  await creator.close();

  // A founder signed in with something other than a passkey is not let in either.
  const emailOnly = await signedIn(browser, e2eState().founderUserId, 'email_code');
  const founderPage = await emailOnly.newPage();
  await founderPage.goto('/console/queue');
  await expect(founderPage).toHaveURL(/\/console\/sign-in$/);
  await emailOnly.close();

  const founder = await asFounder(browser);
  const inside = await founder.newPage();
  await inside.goto('/console');
  await expect(inside).toHaveURL(/\/console\/queue$/);
  // Signed in already: sign-in sends you in.
  await inside.goto('/console/sign-in');
  await expect(inside).toHaveURL(/\/console\/queue$/);
  await founder.close();
});

test('every sidebar section has its page, or says which task brings it', async ({ browser }) => {
  const context = await asFounder(browser, { viewport: DESKTOP });
  const page = await context.newPage();
  for (const item of CONSOLE_NAV) {
    await page.goto(item.href);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(item.label);
    if (item.href.replace('/console/', '') in PLANNED_SECTIONS) {
      await expect(page.locator('main')).toContainText(/Arrives in M\d/);
    } else {
      await expect(page.locator('main')).not.toContainText('Arrives in');
    }
    await expect(page.getByRole('link', { name: item.label })).toHaveAttribute(
      'aria-current',
      'page',
    );
  }
  const missing = await page.goto('/console/no-such-section');
  expect(missing?.status()).toBe(404);
  await expect(page.locator('[data-layout="console"]')).toBeAttached();
  await context.close();
});

test('gives another owner a recovery link that registers their new passkey', async ({
  browser,
}) => {
  const other = await invite();
  const context = await browser.newContext({
    viewport: DESKTOP,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  // Their own passkey confirms it: a session alone lets nobody in.
  await newOwner(page);
  await page.goto('/console/account');
  const row = page.getByRole('row').filter({ hasText: other.email });
  await row.getByRole('button', { name: 'Recovery link' }).click();
  const dialog = page.getByRole('dialog', { name: `Recovery link for ${other.email}` });
  await dialog.getByRole('button', { name: 'Make the link' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await expect(dialog.getByLabel('Reason')).toHaveAttribute('aria-invalid', 'true');
  await dialog.getByLabel('Reason').fill('Lost their laptop on the train');
  await dialog.getByRole('button', { name: 'Make the link' }).click();
  // Masked on screen; Copy gives the whole link.
  await expect(dialog.getByRole('group', { name: 'Recovery link' })).toContainText('••••••••');
  await dialog.getByRole('button', { name: 'Copy Recovery link' }).click();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  expect(url).toMatch(
    new RegExp(`^http://localhost:${E2E_PORT}/console/register#[A-Za-z0-9_-]{43}$`),
  );
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await context.close();

  // The other owner opens it on their new device.
  const theirs = await newPage(browser);
  await addAuthenticator(theirs);
  await theirs.goto(url);
  await press(theirs.getByRole('button', { name: 'Create passkey' }));
  await expect(theirs).toHaveURL(/\/console\/account\?add$/);
  await expect(theirs.getByRole('link', { name: other.email })).toBeVisible();
  await theirs.context().close();

  const issued = await withAdmin(
    (sql) => sql<{ action: string; reason: string | null }[]>`
      SELECT action, reason FROM audit_log
      WHERE action LIKE 'console.recovery%' AND entity = ${`founder:${other.userId}`}
    `,
  );
  expect(issued).toEqual([expect.objectContaining({ reason: 'Lost their laptop on the train' })]);
});

test('takes a lost passkey away and signs an owner out everywhere, each with a reason', async ({
  browser,
}) => {
  const page = await newPage(browser);
  const email = await newOwner(page);
  await page.goto('/console/account');
  const mine = page.getByRole('table', { name: 'Your passkeys' });
  // The only one stays: without it they would not get in again.
  await expect(mine).toContainText('Add another first');
  await expect(mine.getByRole('button')).toHaveCount(0);

  const other = await newPage(browser);
  const theirs = await newOwner(other);
  await page.reload();
  const row = page.getByRole('row').filter({ hasText: theirs });
  await row.getByRole('button', { name: `Sign out everywhere: ${theirs}` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Their passkeys keep working.');
  await expectNoAxeViolations(page);
  await dialog.getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
  await dialog.getByLabel('Reason').fill('Left it open in a café');
  await dialog.getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(dialog).toHaveCount(0);
  await other.goto('/console/account');
  await expect(other).toHaveURL(/\/console\/sign-in/);

  await row.getByRole('button', { name: /^Revoke a passkey/ }).click();
  await dialog.getByLabel('Reason').fill('Their laptop is gone');
  await dialog.getByRole('button', { name: 'Revoke the passkey' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByRole('button', { name: /^Revoke a passkey/ })).toHaveCount(0);
  await other.context().close();

  // Your own sessions end with it, this one too.
  await page
    .getByRole('row')
    .filter({ hasText: `${email} (you)` })
    .getByRole('button', { name: `Sign out everywhere: ${email}` })
    .click();
  await dialog.getByLabel('Reason').fill('To be safe');
  await dialog.getByRole('button', { name: 'Sign out everywhere' }).click();
  await expect(page).toHaveURL(/\/console\/sign-in/);
  await page.context().close();
  const audited = await withAdmin(
    (sql) => sql<{ reason: string }[]>`
      SELECT reason FROM audit_log
      WHERE action IN ('console.sessions.revoke_all', 'console.passkey.revoke')
        AND reason IN ('Left it open in a café', 'Their laptop is gone', 'To be safe')
      ORDER BY at
    `,
  );
  expect(audited.map(({ reason }) => reason)).toEqual([
    'Left it open in a café',
    'Their laptop is gone',
    'To be safe',
  ]);
});

test('makes a release token for release-cli, shows it once, and ends it', async ({ browser }) => {
  const { userId } = await invite();
  for (const viewport of [DESKTOP, { width: 375, height: 812 }]) {
    const context = await signedIn(browser, userId, 'passkey', {
      viewport,
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    await page.goto('/console/account');
    const section = page.getByRole('region', { name: 'Release token' });
    await expect(section).toContainText('You have none right now.');
    const make = section.getByRole('button', { name: 'Make a release token' });
    const dialog = page.getByRole('dialog', { name: 'Release token' });
    // With the keyboard alone, from the button and back to it.
    await expect(async () => {
      await make.focus();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible({ timeout: 1_000 });
    }).toPass();
    await expect(dialog.getByLabel('Reason')).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Make the token' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByText('Say why, for the audit log.')).toBeVisible();
    await dialog.getByLabel('Reason').fill('Horror 1.0.3 for Windows');
    await dialog.getByRole('button', { name: 'Make the token' }).click();

    // Masked, and not in the page at all until it is revealed; Copy gives the whole of it.
    await expect(dialog.getByRole('group', { name: 'Release token' })).toContainText('sprt_••••');
    await dialog.getByRole('button', { name: 'Copy Release token' }).click();
    const token = await page.evaluate(() => navigator.clipboard.readText());
    expect(token).toMatch(/^sprt_[A-Za-z0-9_-]{64}$/);
    expect(await page.content()).not.toContain(token.slice(5));
    await expectNoAxeViolations(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(section).toContainText(/Yours works until \d.*Not used yet\./);
    await expect(section.getByRole('button', { name: 'Make a new one' })).toBeFocused();

    const ask = () =>
      fetch(`http://localhost:${E2E_PORT}/console/api/releases?game=horror&platform=windows`, {
        headers: { authorization: `Bearer ${token}` },
      });
    const listing = await ask();
    expect(listing.status).toBe(200);
    expect(await listing.json()).toMatchObject({ releases: [] });
    await page.reload();
    await expect(section).toContainText(/Last used at \d/);
    await expectNoAxeViolations(page);
    expect(await page.content()).not.toContain('sprt_');

    await section.getByRole('button', { name: 'End it now' }).focus();
    await page.keyboard.press('Enter');
    await expect(section).toContainText('You have none right now.');
    // The button that was pressed is gone, so the keyboard is on the one that stays.
    await expect(make).toBeFocused();
    expect((await ask()).status).toBe(401);
    await context.close();
  }
  expect(await auditActions(userId)).toEqual([
    'release_token.make',
    'release_token.end',
    'release_token.make',
    'release_token.end',
  ]);
});

test('has no accessibility violations on sign-in, registration, account and a section (axe)', async ({
  browser,
}) => {
  for (const viewport of [DESKTOP, { width: 375, height: 812 }]) {
    const visitor = await browser.newContext({ viewport });
    const page = await visitor.newPage();
    await page.goto('/console/sign-in');
    await expectNoAxeViolations(page);
    await page.goto(`/console/register#${(await invite()).token}`);
    await expect(page.getByRole('button', { name: 'Create passkey' })).toBeVisible();
    await expectNoAxeViolations(page);
    await visitor.close();

    const founder = await asFounder(browser, { viewport });
    const inside = await founder.newPage();
    await inside.goto('/console/account');
    await expectNoAxeViolations(inside);
    await inside.goto('/console/leads');
    await expectNoAxeViolations(inside);
    await founder.close();
  }
});

test('no console page is wider than a phone', async ({ browser }) => {
  // Decided already, so it never waits in the queue that `console-queue.e2e.ts` counts.
  const item = await withAdmin(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO founder_queue_items (kind, subject, evidence, status, resolution, resolved_by,
                                       resolved_at)
      VALUES ('support', ${`support_thread:${randomUUID()}`},
              ${sql.json({ summary: 'W'.repeat(200) })}, 'resolved', 'close',
              ${e2eState().founderUserId}, now())
      RETURNING id
    `;
    return row?.id ?? '';
  });
  // A lead whose long name and address have no place to break.
  const lead = await withAdmin(async (sql) => {
    const email = `${'w'.repeat(40)}.${Date.now()}@${'w'.repeat(60)}.example.com`;
    const [row] = await sql<{ id: string }[]>`
      INSERT INTO leads (email, email_normalized, name, import_batch_id, mx_ok)
      VALUES (${email}, ${email}, ${'W'.repeat(200)}, '01900000-0000-7000-8000-0000000000e5', true)
      RETURNING id
    `;
    return row?.id ?? '';
  });
  const context = await asFounder(browser, { viewport: { width: 375, height: 812 } });
  const page = await context.newPage();
  const wide: Record<string, number> = {};
  const paths = [
    '/console/queue',
    `/console/queue/${item}`,
    '/console/queue/decided',
    '/console/leads',
    `/console/leads/${lead}`,
    '/console/messages',
    '/console/messages/answers',
    `/console/messages/people/${lead}`,
    '/console/messages/terms',
    '/console/dev/terms?state=ready',
    '/console/dev/terms?state=announced',
    '/console/messages/terms/privacy',
    '/console/dev/news?state=ready',
    '/console/messages/terms/transfer',
    '/console/metrics',
    '/console/switches',
    '/console/games',
    '/console/settings',
    '/console/audit-log',
    '/console/account',
  ];
  for (const path of paths) {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: /^Account, / })).toBeVisible();
    // The second is a page at 400% on a desktop screen (WCAG 1.4.10).
    for (const screen of [375, 320]) {
      await page.setViewportSize({ width: screen, height: 812 });
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      if (width > screen) wide[`${path} at ${screen}px`] = width;
    }
  }
  expect(wide).toEqual({});
  await context.close();
});
