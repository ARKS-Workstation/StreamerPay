import { sql } from 'drizzle-orm';
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** Typed view of the audit log created by migrations/0005_referrals_audit.sql. Insert-only. */
export const auditLog = pgTable('audit_log', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  /** 'system:<job>' or 'founder:<user id>'. */
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  /** '<table or kind>:<id>'. */
  entity: text('entity').notNull(),
  before: jsonb('before'),
  after: jsonb('after'),
  reason: text('reason'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});
