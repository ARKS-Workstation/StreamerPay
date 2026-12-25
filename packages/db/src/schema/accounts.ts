import { ANNOUNCED_CLOSINGS, CASE_OUTCOMES, REVIEW_WAITS, SUSPENSION_REASONS } from '@sp/domain';
import { sql } from 'drizzle-orm';
import { boolean, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { accountNotices } from './notices';
import { creators, users } from './people';

/** Typed views of the tables created by migrations/0103_account_cases.sql. */

const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);
const creatorId = () =>
  uuid('creator_id')
    .notNull()
    .references(() => creators.id);

/** A problem with a creator's account: a warning, a suspension and its review, a closing. */
export const accountCases = pgTable('account_cases', {
  id: id(),
  creatorId: creatorId(),
  openedAt: at('opened_at').notNull(),
  problem: text('problem'),
  warningId: uuid('warning_id').references(() => accountNotices.id),
  suspendedAt: at('suspended_at'),
  suspendedBy: uuid('suspended_by').references(() => users.id),
  suspendedFor: text('suspended_for', { enum: SUSPENSION_REASONS }),
  facts: text('facts'),
  /** They were told only that there are details we keep back. */
  factsWithheld: boolean('facts_withheld').notNull().default(false),
  waitingFor: text('waiting_for', { enum: REVIEW_WAITS }),
  toldAt: at('told_at'),
  /** The review confirmed the problem, and the payouts go on. */
  reviewedAt: at('reviewed_at'),
  finding: text('finding'),
  closingFor: text('closing_for', { enum: ANNOUNCED_CLOSINGS }),
  closingId: uuid('closing_id').references(() => accountNotices.id),
  lookedAt: at('looked_at').notNull(),
  endedAt: at('ended_at'),
  outcome: text('outcome', { enum: CASE_OUTCOMES }),
});

/** What a founder wrote down about a creator. */
export const creatorNotes = pgTable('creator_notes', {
  id: id(),
  creatorId: creatorId(),
  body: text('body').notNull(),
  writtenBy: uuid('written_by')
    .notNull()
    .references(() => users.id),
  writtenAt: at('written_at').notNull(),
});
