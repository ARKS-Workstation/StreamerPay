import { dumpDatabase } from '../backup';
import { backupSettings } from './backup-env';

/** `pnpm db:dump`: the weekly dump, now (BACKUP_DATABASE_URL to the backups target). */
const manifest = await dumpDatabase(backupSettings());
console.info(
  `Dumped ${manifest.tables.length} tables (${manifest.bytes} bytes) to ${manifest.dumpKey}.`,
);
