import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit is used to create migration files (`pnpm --filter @sp/db migration:new <name>`),
 * which are then written by hand as plain, reviewed SQL. They are applied by src/migrate.ts,
 * which runs each one as the owner role sp_migrator (docs/db.md).
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
});
