import { sql } from 'drizzle-orm';
import {
  bigint,
  date,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { bytea } from './columns.js';
import { ledgerEntries } from './ledger.js';
import { creators, users } from './people.js';

/** Typed views of the payout tables created by migrations/0011_payouts_game.sql. */

const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);

export const payoutProfiles = pgTable('payout_profiles', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  version: integer('version').notNull(),
  /** Encrypted by the application (AES-256-GCM); the key lives outside the database. */
  bankDetailsEncrypted: bytea('bank_details_encrypted').notNull(),
  keyVersion: smallint('key_version').notNull(),
  accountHmac: text('account_hmac').notNull(),
  hmacKeyVersion: smallint('hmac_key_version').notNull(),
  payoutName: text('payout_name').notNull(),
  country: text('country').notNull(),
  sanctionsCheckedAt: at('sanctions_checked_at'),
  verifiedAt: at('verified_at'),
  needsUpdateAt: at('needs_update_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const payoutBatches = pgTable('payout_batches', {
  id: id(),
  period: date('period', { mode: 'string' }).notNull(),
  status: text('status', { enum: ['draft', 'approved', 'exported', 'closed'] })
    .notNull()
    .default('draft'),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: at('approved_at'),
  fileSha256: text('file_sha256'),
  exportedAt: at('exported_at'),
  closedAt: at('closed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const payouts = pgTable('payouts', {
  id: id(),
  batchId: uuid('batch_id')
    .notNull()
    .references(() => payoutBatches.id),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  payoutProfileId: uuid('payout_profile_id')
    .notNull()
    .references(() => payoutProfiles.id),
  amountCents: bigint('amount_cents', { mode: 'bigint' }).notNull(),
  status: text('status', { enum: ['included', 'exported', 'paid', 'failed'] })
    .notNull()
    .default('included'),
  bankReference: text('bank_reference'),
  failureReason: text('failure_reason'),
  paidAt: at('paid_at'),
  failedAt: at('failed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const payoutItems = pgTable('payout_items', {
  id: id(),
  payoutId: uuid('payout_id')
    .notNull()
    .references(() => payouts.id),
  ledgerEntryId: uuid('ledger_entry_id')
    .notNull()
    .references(() => ledgerEntries.id),
  releasedAt: at('released_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});
