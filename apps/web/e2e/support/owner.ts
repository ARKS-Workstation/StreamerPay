import { randomInt } from 'node:crypto';

import { expect, type Page } from '@playwright/test';
import { issueConsoleInvite } from '@sp/db';

import { withAdmin } from './db';
import { press } from './press';

/**
 * Signs a new owner in for real: an invite, a virtual passkey, registration. Their passkey stays with
 * this page, so it also signs what they confirm later. Returns their address.
 */
export async function newOwner(page: Page): Promise<string> {
  const email = `owner.${randomInt(1e9)}@example.test`;
  const link = await withAdmin((sql) => issueConsoleInvite(sql, { email, now: new Date() }));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.goto(`/console/register#${link.token}`);
  await press(page.getByRole('button', { name: 'Create passkey' }));
  await expect(page).toHaveURL(/\/console\/account\?add$/);
  return email;
}
