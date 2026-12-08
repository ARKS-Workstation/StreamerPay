/**
 * @sp/db: plain SQL migrations (applied as sp_migrator), the roles that enforce who may change
 * what (plan 4.2), and Drizzle table definitions for typed queries.
 */
export {
  MIGRATIONS_DIR,
  loadMigrations,
  migrate,
  type MigrateResult,
  type Migration,
} from './migrate.js';
