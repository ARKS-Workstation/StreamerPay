import { backupEnvironmentSchema, loadEnvironment, serviceEnvironmentSchema } from '@sp/config';
import { backupStorage, type ObjectStorage } from '@sp/integrations';

/** What the dump and drill commands need: a database URL, the backups target, the tools. */
export function backupSettings(): {
  databaseUrl: string;
  storage: ObjectStorage;
  pgBin?: string;
  ca?: string;
} {
  const env = loadEnvironment(serviceEnvironmentSchema.extend(backupEnvironmentSchema.shape));
  if (!env.BACKUP_DATABASE_URL) throw new Error('BACKUP_DATABASE_URL is not set');
  const storage = backupStorage(env);
  if (!storage) throw new Error('set BACKUPS_BUCKET (or LOCAL_STORAGE_DIR in development)');
  return {
    databaseUrl: env.BACKUP_DATABASE_URL,
    storage,
    ...(env.PG_BIN_DIR ? { pgBin: env.PG_BIN_DIR } : {}),
    ...(env.DATABASE_CA_CERT ? { ca: env.DATABASE_CA_CERT } : {}),
  };
}
