import type postgres from 'postgres';

/**
 * The audit log (plan 3.8, 14.2): who did what to which entity, the values before and after, and
 * why. Append-only (0005); every console action and owner script writes one row in the
 * transaction that made the change.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

export interface AuditEntry {
  /** 'founder:<user id>' or 'system:<job or script>'. */
  actor: string;
  /** Lowercase, dotted: 'runtime_switch.change'. */
  action: string;
  /** '<kind>:<id>': 'runtime_switch:lead_waves'. */
  entity: string;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

const json = (sql: Sql, value: unknown) =>
  value === undefined || value === null ? null : sql.json(value as postgres.JSONValue);

/** Appends an audit row in the caller's transaction, stamped `now`. */
export async function writeAudit(sql: Sql, entry: AuditEntry, now: Date): Promise<void> {
  await sql`
    INSERT INTO audit_log (actor, action, entity, before, after, reason, at)
    VALUES (${entry.actor}, ${entry.action}, ${entry.entity}, ${json(sql, entry.before)},
            ${json(sql, entry.after)}, ${entry.reason ?? null}, ${now})
  `;
}

/** What an audited change reports: the entity's values before and after, and its own result. */
export interface AuditedChange<T> {
  before: unknown;
  after: unknown;
  result: T;
  /** The time to stamp the row with, if the change chose one after taking its locks. */
  at?: Date;
  /** The change found nothing to do and changed nothing: no audit row is written. */
  unchanged?: boolean;
}

/**
 * Runs `change` in a transaction and writes its audit row in the same one: both are committed, or
 * neither is. A change that throws leaves no row; an audit row that cannot be written undoes the
 * change. The row is stamped `now` (or the `at` the change returns, chosen after its locks), and a
 * change that reports `unchanged` writes no row.
 */
export async function withAudit<T>(
  sql: postgres.Sql,
  entry: Omit<AuditEntry, 'before' | 'after'> & { now?: Date },
  change: (tx: postgres.TransactionSql, now: Date) => Promise<AuditedChange<T>>,
): Promise<T> {
  const now = entry.now ?? new Date();
  return sql.begin(async (tx) => {
    const { before, after, result, at, unchanged } = await change(tx, now);
    if (unchanged) return result;
    await writeAudit(
      tx,
      {
        actor: entry.actor,
        action: entry.action,
        entity: entry.entity,
        before,
        after,
        reason: entry.reason ?? null,
      },
      at ?? now,
    );
    return result;
  }) as Promise<T>;
}
