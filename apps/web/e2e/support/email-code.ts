import { randomInt } from 'node:crypto';

import type { BrowserContext, Page } from '@playwright/test';
import { parseKeyring, signInCode } from '@sp/domain';

import { e2eState, withAdmin } from './db';
import { taken } from './press';
import { E2E_IP_HEADER } from './state';

/** Signing in with an email address and the code it is sent (plan 6.1 step 2). */

/** Which step the form is at: `email`, `code` or `ended`. */
export const signInForm = (page: Page) => page.locator('[data-sign-in]');
export const emailField = (page: Page) => page.getByRole('textbox', { name: 'Email' });
export const emailCodeField = (page: Page) =>
  page.getByRole('textbox', { name: 'Code from your email' });

/** The code in the newest email to `email`, made from its row as the worker makes it. */
export async function codeFor(email: string): Promise<string> {
  const [row] = await withAdmin(
    (sql) => sql<{ id: string; codeHash: string }[]>`
      SELECT id, code_hash AS "codeHash" FROM sign_in_codes WHERE email = ${email}
      ORDER BY id DESC LIMIT 1
    `,
  );
  const keys = parseKeyring(e2eState().sealingKeys, { min: 32, max: 32 }, 'SEALING_KEYS');
  const code = row && signInCode(keys, row);
  if (!code) throw new Error(`no code went to ${email}`);
  return code;
}

/** Six digits that are not the code in the newest email to `email`. */
export const wrongCodeFor = async (email: string): Promise<string> =>
  (await codeFor(email)) === '000000' ? '111111' : '000000';

/** Gives a visitor a network of their own, so that no check uses up another's limits. */
export async function onOwnNetwork(context: BrowserContext): Promise<void> {
  const network = `198.18.${randomInt(256)}.${randomInt(256)}`;
  await context.route('**/sign-in/*', (route) =>
    route.continue({ headers: { ...route.request().headers(), [E2E_IP_HEADER]: network } }),
  );
}

/**
 * Asks for a code with the keyboard, as far as the field it goes in. Before React has the form, Enter
 * would send it without the bot check, and the page would ask for another press.
 */
export async function askForCode(page: Page, email: string): Promise<void> {
  await taken(emailField(page));
  await emailField(page).fill(email);
  await page.keyboard.press('Enter');
  await emailCodeField(page).waitFor();
}
