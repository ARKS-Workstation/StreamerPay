import { randomBytes } from 'node:crypto';

const key = () => `1:${randomBytes(32).toString('base64')}`;

/**
 * Our address as a text written on the live site has it, such as a notice in a creator's dashboard:
 * a host of ours here too, so that its links work, and the same whatever port this server is on.
 */
export const OUR_SITE = 'https://streamerpay.example';

/**
 * What `scripts/e2e-server.ts` runs the app with on `port`: throwaway keys and company details, on
 * the database server `DATABASE_URL` names (CI's postgres service) or a throwaway one.
 */
export const serverEnvironment = (port: number): Record<string, string> => ({
  PORT: String(port),
  APP_ENV: 'development',
  // WebAuthn checks the page's origin against it (console sign-in).
  PUBLIC_ORIGIN: `http://localhost:${port}`,
  OUR_HOSTS: new URL(OUR_SITE).host,
  E2E_PG_ADMIN_URL: process.env.DATABASE_URL ?? '',
  IP_HASH_KEYS: key(),
  ACCOUNT_HASH_KEYS: key(),
  SEALING_KEYS: key(),
  COMPANY_LEGAL_NAME: 'StreamerPay Games AB',
  COMPANY_POSTAL_ADDRESS: 'Exempelgatan 1, 111 22 Stockholm, Sweden',
  COMPANY_CONTACT_EMAIL: 'hello@streamerpay.example',
  // Not every fact, as before launch: the texts show a marked blank for the rest.
  COMPANY_COUNTRY: 'Sweden',
  // Signing a link to a build asks nobody. There is no such bucket: the checks answer for it.
  SPACES_ENDPOINT: 'https://spaces.streamerpay.example',
  BUILDS_BUCKET: 'builds',
  BUILDS_ACCESS_KEY_ID: randomBytes(10).toString('hex'),
  BUILDS_SECRET_KEY: randomBytes(20).toString('hex'),
  // The lead import's mail check answers as the fixture CSV expects, without DNS.
  LEAD_MAIL_CHECK: 'fixture',
  // No check asks the Claude API, whatever this machine's own environment holds.
  ANTHROPIC_API_KEY: '',
});
