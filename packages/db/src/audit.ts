import { isUuid } from '@sp/domain';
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

/** An audit row as the console's viewer shows it (plan 14.2): who, what, which, why, the diff. */
export interface AuditRecord {
  id: string;
  at: Date;
  actor: string;
  /** The founder's address for a `founder:` actor, while the account exists. */
  actorEmail: string | null;
  action: string;
  entity: string;
  before: unknown;
  after: unknown;
  reason: string | null;
}

/**
 * The newest audit rows first (by their time, then ID), `limit` at a time; `before` (a row's ID)
 * pages back from that row, and `search` keeps rows whose action, entity or reason contains it. An ID
 * also finds the rows that name it before or after.
 */
export async function listAuditRecords(
  sql: postgres.Sql,
  options: { before?: string; limit?: number; search?: string } = {},
): Promise<AuditRecord[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const before = options.before && isUuid(options.before) ? options.before : null;
  const search = options.search?.trim() ?? '';
  const pattern = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const named = isUuid(search) ? `%${search.toLowerCase()}%` : null;
  const rows = await sql<
    {
      id: string;
      at: Date;
      actor: string;
      actor_email: string | null;
      action: string;
      entity: string;
      before: unknown;
      after: unknown;
      reason: string | null;
    }[]
  >`
    SELECT a.id, a.at, a.actor, u.email AS actor_email, a.action, a.entity, a.before, a.after,
           a.reason
    FROM audit_log a
    LEFT JOIN users u
      ON a.actor LIKE 'founder:%' AND u.id::text = substr(a.actor, 9) AND u.deleted_at IS NULL
    WHERE (${before}::uuid IS NULL
           OR (a.at, a.id) < (SELECT c.at, c.id FROM audit_log c WHERE c.id = ${before}::uuid))
      AND (${pattern}::text IS NULL
           OR a.action ILIKE ${pattern} OR a.entity ILIKE ${pattern} OR a.reason ILIKE ${pattern}
           OR a.before::text LIKE ${named} OR a.after::text LIKE ${named})
    ORDER BY a.at DESC, a.id DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    id: row.id,
    at: row.at,
    actor: row.actor,
    actorEmail: row.actor_email,
    action: row.action,
    entity: row.entity,
    before: row.before,
    after: row.after,
    reason: row.reason,
  }));
}
