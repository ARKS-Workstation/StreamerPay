import { NOTICE_KINDS } from '@sp/domain';
import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { messages } from './messages';
import { creators } from './people';

/** Typed view of the table created by migrations/0066_account_notices.sql. */

const at = (name: string) => timestamp(name, { withTimezone: true });

/** What we told a creator about our terms or their account, as it was emailed. */
export const accountNotices = pgTable('account_notices', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  kind: text('kind', { enum: NOTICE_KINDS }).notNull(),
  key: text('key').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
  /** When their dashboard first showed it, and when they opened it there. */
  shownAt: at('shown_at'),
  readAt: at('read_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});
