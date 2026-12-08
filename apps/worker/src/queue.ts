import { pgConnection } from '@sp/db';
import { PgBoss } from 'pg-boss';

/**
 * The job queue on a direct database connection (plan 3.6: pg-boss needs LISTEN/NOTIFY and session
 * state, which a transaction-mode pool breaks). The schema comes from migration 0013, so pg-boss
 * neither creates nor migrates it. With the cluster's CA certificate, the server is verified against
 * it (plan 3.6, @sp/db tls).
 */
export function createBoss(
  databaseUrl: string,
  options: { max?: number; pgOptions?: string; ca?: string } = {},
): PgBoss {
  return new PgBoss({
    ...pgConnection(databaseUrl, options.ca),
    schema: 'pgboss',
    migrate: false,
    createSchema: false,
    application_name: 'streamerpay-worker',
    max: options.max ?? 4,
    ...(options.pgOptions ? { options: options.pgOptions } : {}),
  });
}

/** Lets running jobs finish, up to the timeout, before the process exits. */
export async function stopGracefully(boss: PgBoss, timeoutMs = 30_000): Promise<void> {
  await boss.stop({ graceful: true, timeout: timeoutMs });
}
