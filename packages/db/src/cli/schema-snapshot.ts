import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTestDatabase, startThrowawayCluster } from '@sp/testing';

import { migrate } from '../migrate.js';
import { schemaSnapshot } from '../schema-snapshot.js';

/**
 * Regenerates packages/db/schema-snapshot.json: migrates a fresh database (in the server at
 * DATABASE_URL, or a throwaway cluster) and writes what the migrations created. Run it after
 * changing a migration, and review the diff: `pnpm --filter @sp/db schema:snapshot`.
 */
export const SNAPSHOT_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'schema-snapshot.json',
);

async function main(): Promise<void> {
  const cluster = process.env.DATABASE_URL ? undefined : await startThrowawayCluster();
  const db = await createTestDatabase(process.env.DATABASE_URL ?? cluster?.adminUrl);
  try {
    await migrate(db.url);
    const snapshot = await schemaSnapshot(db.sql);
    await writeFile(SNAPSHOT_FILE, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.info(`Wrote ${SNAPSHOT_FILE}`);
  } finally {
    await db.drop();
    await cluster?.stop();
  }
}

await main();
