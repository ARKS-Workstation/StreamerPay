import { NOTICE_KINDS, TERMS_RULES } from '@sp/domain';
import { sql } from 'drizzle-orm';
import { boolean, date, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { games } from './commerce';
import { messages } from './messages';
import { creators, users } from './people';

/**
 * Typed view of the tables created by migrations 0066_account_notices, 0069_terms_announcements and
 * 0203_account_news.
 */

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
  /** 0260: how that email went, once its record was deleted with the account. */
  emailedAt: at('emailed_at'),
  undelivered: boolean('undelivered').notNull().default(false),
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

/** 0203: what people with an account hear before it starts, in the words that everybody gets. */
export const accountNews = pgTable('account_news', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  about: text('about', { enum: ['privacy', 'transfer'] }).notNull(),
  /** The version of the Privacy Policy, or the game that moves to another company. */
  version: text('version').unique(),
  gameId: uuid('game_id').references(() => games.id),
  /** Nobody has to hear of it (policy 25.2), so it has no words. */
  smallFix: boolean('small_fix').notNull().default(false),
  startsOn: date('starts_on').notNull(),
  subject: text('subject'),
  body: text('body'),
  announcedBy: uuid('announced_by')
    .notNull()
    .references(() => users.id),
  announcedAt: at('announced_at').notNull(),
});

/** 0203: who has been told of it. */
export const accountNewsTold = pgTable(
  'account_news_told',
  {
    newsId: uuid('news_id')
      .notNull()
      .references(() => accountNews.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    toldAt: at('told_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.newsId, table.userId] })],
);
