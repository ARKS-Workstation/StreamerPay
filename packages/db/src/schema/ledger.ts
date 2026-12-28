import { sql } from 'drizzle-orm';
import {
  bigint,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { orders } from './commerce';
import { creators } from './people';

/** Typed views of the append-only tables created by migrations/0003_ledger.sql and 0190, and of 0220. */

const at = (name: string) => timestamp(name, { withTimezone: true });

export const LEDGER_GROUP_KINDS = [
  'sale',
  'boost',
  'refund',
  'refund_failed',
  'dispute_withdrawn',
  'dispute_reinstated',
  'void',
  'cost',
  'reattribution',
  'correction',
] as const;

export const LEDGER_ACCOUNT_TYPES = ['creator', 'publisher', 'platform', 'company_cost'] as const;

export const LEDGER_LINES = [
  'commission',
  'referral',
  'platform_share',
  'publisher_share',
  'boost',
  'reversal',
  'referral_reversal',
  'referrer_absorbed',
  'unreturned_fee',
  'dispute_fee',
  'dispute_fee_returned',
  'void_transfer',
  'bank_return_fee',
] as const;

/**
 * Why money is held (Creator Terms 27.2). The dashboard says the reason in words, so a new one gets
 * words there, and its place in `hold_events_reason_check`.
 */
export const HOLD_REASONS = [
  // One order.
  'radar_elevated',
  'partial_refund',
  'partial_dispute',
  'refund_pending',
  'stolen_card',
  // The sales in question, or a streamer's payouts.
  'fraud_review',
  // A streamer's payouts.
  'dispute_rate',
  'bank_change',
  'sanctions_match',
  'details_check',
  'tax_information',
  'suspension',
] as const;

export type HoldReason = (typeof HOLD_REASONS)[number];

/** Not a hold: a founder lets a first payout go without 3 different buyers (Creator Terms 14.7). */
export const BUYERS_BY_HAND = 'first_payout_buyers';

export const ledgerEntryGroups = pgTable('ledger_entry_groups', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  idempotencyKey: text('idempotency_key').notNull(),
  kind: text('kind', { enum: LEDGER_GROUP_KINDS }).notNull(),
  orderId: uuid('order_id').references(() => orders.id),
  createdAt: at('created_at').notNull().defaultNow(),
  /** The top-level transaction that posted the group; set by a trigger (0004_ledger_checks). */
  createdXact: bigint('created_xact', { mode: 'bigint' })
    .notNull()
    .default(sql`pg_current_xact_id()::text::bigint`),
});

export const ledgerEntries = pgTable('ledger_entries', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  entryGroupId: uuid('entry_group_id')
    .notNull()
    .references(() => ledgerEntryGroups.id),
  position: smallint('position').notNull(),
  orderId: uuid('order_id').references(() => orders.id),
  accountType: text('account_type', { enum: LEDGER_ACCOUNT_TYPES }).notNull(),
  accountId: uuid('account_id'),
  line: text('line', { enum: LEDGER_LINES }).notNull(),
  amountCents: bigint('amount_cents', { mode: 'bigint' }).notNull(),
  reversesEntryId: uuid('reverses_entry_id'),
  sourceEntryId: uuid('source_entry_id'),
  availableAt: at('available_at').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const creatorBoosts = pgTable(
  'creator_boosts',
  {
    creatorId: uuid('creator_id')
      .notNull()
      .references(() => creators.id),
    slot: smallint('slot').notNull(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    entryGroupId: uuid('entry_group_id')
      .notNull()
      .references(() => ledgerEntryGroups.id),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.creatorId, table.slot] })],
);

export const holdEvents = pgTable('hold_events', {
  id: uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`),
  ledgerEntryId: uuid('ledger_entry_id').references(() => ledgerEntries.id),
  creatorId: uuid('creator_id').references(() => creators.id),
  orderId: uuid('order_id').references(() => orders.id),
  action: text('action', { enum: ['place', 'release'] }).notNull(),
  reason: text('reason', { enum: [...HOLD_REASONS, BUYERS_BY_HAND] }).notNull(),
  actor: text('actor').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** The last run of the checks of the money, one row for each kind of run (0220_ledger_checks). */
export const ledgerCheckRuns = pgTable('ledger_check_runs', {
  run: text('run', { enum: ['changed', 'all'] }).primaryKey(),
  /** By the database's clock. */
  beganAt: at('began_at').notNull(),
  finishedAt: at('finished_at').notNull(),
  orders: integer('orders').notNull(),
  faults: integer('faults').notNull(),
});
