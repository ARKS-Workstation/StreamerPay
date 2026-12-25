import { loadEnvironment, baseEnvironmentSchema } from '@sp/config';
import { postgresSsl } from '@sp/db';
import postgres from 'postgres';

import { closeListedAgain } from '../closed-accounts';
import { backupTarget } from './backup-env';

/**
 * `pnpm db:close-again`: after a backup was restored, closes every account that was closed since it
 * was taken, from the list beside the backups (docs/db.md, "Restoring a backup"). DATABASE_URL
 * is the restored database, with the worker's login. It can be run again.
 */
const { DATABASE_URL, DATABASE_CA_CERT } = loadEnvironment(baseEnvironmentSchema);
const sql = postgres(DATABASE_URL, {
  ...{ max: 1, ssl: postgresSsl(DATABASE_CA_CERT) },
  onnotice: () => undefined,
});
try {
  const { closed, already, unknown, founders } = await closeListedAgain(
    ...([sql, backupTarget(), new Date()] as const),
  );
  console.info(
    `Closed again: ${closed.length}. Closed in this database too: ${already.length}. ` +
      `Not in this database: ${unknown.length}.`,
  );
  for (const number of founders) {
    console.info(`Look at it yourself: /console/messages/people/${number}`);
  }
} finally {
  await sql.end({ timeout: 5 });
}
