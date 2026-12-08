import {
  databaseCaCert,
  loadEnvironment,
  publicOrigin,
  serviceEnvironmentSchema,
} from '@sp/config';
import postgres from 'postgres';
import { z } from 'zod';

import { consoleRegistrationUrl, issueConsoleInvite } from '../console';
import { postgresSsl } from '../tls';

/**
 * `pnpm console:invite <email>`: makes the account a founder (creating it if needed) and prints a
 * one-time link to register its first passkey (plan 3.4 Auth, 3.9). The application cannot add
 * founders, so an owner runs this with the privileged connection the migrations use
 * (DATABASE_URL), and PUBLIC_ORIGIN naming the site the link is for. The link works once, within
 * a day, and the invite is written to the audit log.
 */
const email = process.argv[2];
if (!email || process.argv.length > 3) {
  console.error('Usage: pnpm console:invite <email>');
  process.exit(2);
}

const env = loadEnvironment(
  serviceEnvironmentSchema.extend({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_CA_CERT: databaseCaCert,
  }),
);
const sql = postgres(env.DATABASE_URL, {
  max: 1,
  ssl: postgresSsl(env.DATABASE_CA_CERT),
  onnotice: () => undefined,
});
try {
  const invite = await issueConsoleInvite(sql, { email, now: new Date() });
  const account = invite.newAccount
    ? `Created the account ${invite.email}`
    : `Found the existing account ${invite.email}` +
      (invite.typedEmail === invite.email ? '' : ` (it matches ${invite.typedEmail})`);
  console.info(
    [
      `${account}; ${invite.founderAdded ? 'it is now a founder' : 'it already was a founder'}.`,
      'Send this link to them privately. It works once, until',
      `${invite.expiresAt.toISOString()}:`,
      '',
      consoleRegistrationUrl(publicOrigin(env), invite.token),
    ].join('\n'),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The invite failed.');
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
