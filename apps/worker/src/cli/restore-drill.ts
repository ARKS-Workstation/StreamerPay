import { restoreDrill } from '../backup';
import { backupSettings } from './backup-env';

/**
 * `pnpm db:restore-drill [--keep]`: restores the latest dump into a scratch database on the server
 * at BACKUP_DATABASE_URL and compares every table's row count with the dump's manifest. Exits 1 on
 * any difference. The scratch database is dropped unless --keep.
 */
const settings = backupSettings();
const result = await restoreDrill({
  adminUrl: settings.databaseUrl,
  storage: settings.storage,
  keep: process.argv.includes('--keep'),
  ...(settings.pgBin ? { pgBin: settings.pgBin } : {}),
  ...(settings.ca ? { ca: settings.ca } : {}),
});
console.info(
  `Restored ${result.dumpKey} (dumped ${result.createdAt}) into ${result.database}: ` +
    `${result.tables} tables compared, ${result.mismatches.length} different.`,
);
for (const m of result.mismatches) {
  console.error(`  ${m.schema}.${m.table}: expected ${m.expected}, found ${m.found ?? 'no table'}`);
}
console.info(result.ok ? 'Drill passed.' : 'Drill FAILED.');
process.exitCode = result.ok ? 0 : 1;
