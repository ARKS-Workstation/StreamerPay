import { NOTICE_KINDS, TERMS_RULES } from '@sp/domain';
import { sql } from 'drizzle-orm';
import { date, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { messages } from './messages';
import { creators, users } from './people';

/** Typed view of the tables created by migrations 0066_account_notices and 0069_terms_announcements. */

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

/** A new version of the Creator Terms that a founder announced, in the words that everybody got. */
export const termsAnnouncements = pgTable('terms_announcements', {
  version: text('version').primaryKey(),
  startsOn: date('starts_on').notNull(),
  rule: text('rule', { enum: TERMS_RULES }).notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  announcedBy: uuid('announced_by')
    .notNull()
    .references(() => users.id),
  announcedAt: at('announced_at').notNull(),
});
