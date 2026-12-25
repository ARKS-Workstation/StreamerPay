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

import { bytea } from './columns';
import { ledgerEntries } from './ledger';
import { creators, users } from './people';

/** Typed views of the payout tables created by migrations/0011_payouts_game.sql and 0192. */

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
  /** 0193: the end of the account number, sealed by itself for the dashboard to show. */
  endingEncrypted: bytea('ending_encrypted').notNull(),
  keyVersion: smallint('key_version').notNull(),
  accountHmac: text('account_hmac').notNull(),
  /** 0193: of all that was typed, and of the account's country and end alone. */
  detailsHmac: text('details_hmac').notNull(),
  accountEndHmac: text('account_end_hmac').notNull(),
  hmacKeyVersion: smallint('hmac_key_version').notNull(),
  payoutName: text('payout_name').notNull(),
  country: text('country').notNull(),
  sanctionsCheckedAt: at('sanctions_checked_at'),
  verifiedAt: at('verified_at'),
  needsUpdateAt: at('needs_update_at'),
  /** 0193: the email whose link made a change count, or that says that the first details are set. */
  messageId: uuid('message_id'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** 0193: new details that wait for their streamer to open the link in our email. */
export const payoutDetailChanges = pgTable('payout_detail_changes', {
  creatorId: uuid('creator_id')
    .primaryKey()
    .references(() => creators.id),
  messageId: uuid('message_id').notNull(),
  version: integer('version').notNull(),
  bankDetailsEncrypted: bytea('bank_details_encrypted').notNull(),
  endingEncrypted: bytea('ending_encrypted').notNull(),
  keyVersion: smallint('key_version').notNull(),
  accountHmac: text('account_hmac').notNull(),
  /** 0193: of all that was typed, and of the account's country and end alone. */
  detailsHmac: text('details_hmac').notNull(),
  accountEndHmac: text('account_end_hmac').notNull(),
  hmacKeyVersion: smallint('hmac_key_version').notNull(),
  payoutName: text('payout_name').notNull(),
  country: text('country').notNull(),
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
  /** Who pays the batch (plan 7.5): 'bank_file' is a founder with our own bank. */
  provider: text('provider'),
  /** What the provider knows it by. For a bank file, its key's version and keyed hash. */
  providerReference: text('provider_reference'),
  fileFormat: text('file_format'),
  /** Since when a founder waits for it to be handed over, or for its bank file once more. */
  exportAskedAt: at('export_asked_at'),
  exportError: text('export_error'),
  exportedAt: at('exported_at'),
  /** Who took a bank file of it along last. */
  fileTakenAt: at('file_taken_at'),
  fileTakenBy: uuid('file_taken_by').references(() => users.id),
  closedAt: at('closed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  /** It pays what had cleared by then. */
  cutoffAt: at('cutoff_at').notNull().defaultNow(),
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
  /** Who stopped it: the bank, or we. */
  failure: text('failure', { enum: ['returned', 'not_sent'] }),
  failureReason: text('failure_reason'),
  exportedAt: at('exported_at'),
  /** When its transfer last left our hands, in a bank file that a founder took along. */
  leftAt: at('left_at'),
  paidAt: at('paid_at'),
  failedAt: at('failed_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const payoutItems = pgTable('payout_items', {
  id: id(),
  payoutId: uuid('payout_id')
    .notNull()
    .references(() => payouts.id, { onDelete: 'cascade' }),
  ledgerEntryId: uuid('ledger_entry_id')
    .notNull()
    .references(() => ledgerEntries.id),
  releasedAt: at('released_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** A bank file on its way to a founder: sealed, and gone within the hour. */
export const payoutFiles = pgTable('payout_files', {
  batchId: uuid('batch_id')
    .primaryKey()
    .references(() => payoutBatches.id),
  format: text('format').notNull(),
  reference: text('reference').notNull(),
  /** How many transfers are in it: it is given out only while just as many are still to be made. */
  transfers: integer('transfers').notNull(),
  fileEncrypted: bytea('file_encrypted').notNull(),
  keyVersion: smallint('key_version').notNull(),
  madeAt: at('made_at').notNull(),
  expiresAt: at('expires_at').notNull(),
});
