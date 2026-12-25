import { BALANCE_SUBJECTS } from '@sp/domain';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

import { bytea } from './columns';
import { creatorCodes, users } from './people';

/** Typed views of the tables created by migrations/0002_commerce.sql. Money is bigint cents. */

const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);
const cents = (name: string) => bigint(name, { mode: 'bigint' });

export const publishers = pgTable('publishers', {
  id: id(),
  name: text('name').notNull(),
  isGroup: boolean('is_group').notNull().default(false),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const games = pgTable('games', {
  id: id(),
  slug: text('slug').notNull(),
  title: text('title').notNull(),
  listPriceCents: cents('list_price_cents').notNull(),
  refundWindowDays: integer('refund_window_days').notNull(),
  refundMaxPlayMinutes: integer('refund_max_play_minutes').notNull(),
  publisherId: uuid('publisher_id')
    .notNull()
    .references(() => publishers.id),
  igdbId: bigint('igdb_id', { mode: 'number' }),
  twitchCategoryId: text('twitch_category_id'),
  /** What it is called in stream titles, for finding its streams (0052). */
  streamNames: text('stream_names')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  /** What the game itself calls its last chapter, which ends a series of it (0151). */
  lastChapter: text('last_chapter'),
  status: text('status', { enum: ['announced', 'playtest', 'on_sale', 'retired'] })
    .notNull()
    .default('announced'),
  /** When its playtest ends, or ended (0072). */
  playtestEndsAt: at('playtest_ends_at'),
  /** Since when we tell people of that playtest, by a founder's word (0078). */
  playtestToldAt: at('playtest_told_at'),
  /** When its notify-me list closed: as it went on sale, or left the store (0101). */
  notifyClosedAt: at('notify_closed_at'),
  /** When a founder put it on sale, and over how many hours its launch emails are spread (0194). */
  launchedAt: at('launched_at'),
  launchMailHours: smallint('launch_mail_hours'),
  /** Where it runs (T6): `windows`, and `mac` for the Unity and Godot games. */
  platforms: text('platforms', { enum: ['windows', 'mac'] })
    .array()
    .notNull()
    .default(sql`ARRAY['windows']::text[]`),
  /** The page's own words (design 7.3): one line, genre tags, feature lines and the studio credit. */
  pitch: text('pitch').notNull().default(''),
  genres: text('genres')
    .array()
    .notNull()
    .default(sql`'{}'`),
  features: text('features')
    .array()
    .notNull()
    .default(sql`'{}'`),
  /** What the content notice names; a horror game always has one (plan 14.1). */
  contentDescriptors: text('content_descriptors')
    .array()
    .notNull()
    .default(sql`'{}'`),
  credit: text('credit').notNull().default('Made and sold by one small studio.'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** What a computer needs to run a game; a null field is still to come from its team. */
export const gameRequirements = pgTable(
  'game_requirements',
  {
    gameId: uuid('game_id')
      .notNull()
      .references(() => games.id),
    platform: text('platform', { enum: ['windows', 'mac'] }).notNull(),
    level: text('level', { enum: ['minimum', 'recommended'] }).notNull(),
    os: text('os').notNull(),
    processor: text('processor'),
    memory: text('memory'),
    graphics: text('graphics'),
    storage: text('storage'),
  },
  (table) => [primaryKey({ columns: [table.gameId, table.platform, table.level] })],
);

/** A game's pictures and trailer, by their key in the public `assets` bucket (plan 3.1). */
export const gameMedia = pgTable('game_media', {
  id: id(),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  kind: text('kind', { enum: ['key_art', 'capsule', 'screenshot', 'trailer'] }).notNull(),
  position: smallint('position').notNull().default(1),
  file: text('file').notNull(),
  alt: text('alt').notNull(),
  poster: text('poster'),
  captions: text('captions'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const ORDER_STATUSES = [
  'created',
  'paid',
  'partially_refunded',
  'refunded',
  'disputed',
  'dispute_lost',
  'expired',
  'failed',
] as const;

/**
 * By what an order was seen to be the streamer's own purchase (plan 13, Creator Terms 8.2 and 8.3):
 * the same account, a card they pay with, a device or an address that opened their dashboard, or
 * their payout name on the payment. Or a founder found it out.
 */
export const ATTRIBUTION_REASONS = [
  'account',
  'card',
  'device',
  'ip',
  'payout_name',
  'founder',
] as const;

/** What a founder found an order to be that earns nobody a commission (Creator Terms 8.6). */
export const FRAUD_KINDS = ['stolen_card', 'software', 'paid_buyer'] as const;

/** Whose sale a paid order is (plan 6.2). Only a founder finds one to be fraud (0121). */
export const ATTRIBUTIONS = ['credited', 'self_purchase', 'fraud', 'no_code', 'free_copy'] as const;

export const orders = pgTable('orders', {
  id: id(),
  buyerUserId: uuid('buyer_user_id')
    .notNull()
    .references(() => users.id),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  creatorCodeId: uuid('creator_code_id').references(() => creatorCodes.id),
  codeSource: text('code_source', { enum: ['link', 'typed', 'none'] })
    .notNull()
    .default('none'),
  trackingTag: text('tracking_tag'),
  status: text('status', { enum: ORDER_STATUSES }).notNull().default('created'),
  checkoutAttempt: integer('checkout_attempt').notNull().default(1),
  listPriceCents: cents('list_price_cents').notNull(),
  discountCents: cents('discount_cents').notNull().default(0n),
  priceCents: cents('price_cents').notNull(),
  taxCents: cents('tax_cents'),
  totalCents: cents('total_cents'),
  /** What the tax was based on; the state only where one decides it (0110). */
  taxCountry: text('tax_country'),
  taxState: text('tax_state'),
  feeCents: cents('fee_cents'),
  nCents: cents('n_cents'),
  feeExchangeRate: numeric('fee_exchange_rate', { precision: 20, scale: 10 }),
  stripeCheckoutSessionId: text('stripe_checkout_session_id'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  stripeChargeId: text('stripe_charge_id'),
  stripeBalanceTransactionId: text('stripe_balance_transaction_id'),
  radarRiskLevel: text('radar_risk_level', {
    enum: ['normal', 'elevated', 'highest', 'not_assessed', 'unknown'],
  }),
  cardFingerprint: text('card_fingerprint'),
  ipHmac: text('ip_hmac'),
  ipKeyVersion: smallint('ip_key_version'),
  /** The same address under the other keys we still had, for matching earlier sightings (0110). */
  ipHmacEarlier: text('ip_hmac_earlier')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  ipCountry: text('ip_country'),
  /** `deviceHash` of the device's ID, never the ID. */
  deviceId: text('device_id'),
  withdrawalConsentAt: at('withdrawal_consent_at'),
  attribution: text('attribution', { enum: ATTRIBUTIONS }),
  /**
   * Why it earns its streamer nothing: the signs of an own purchase, which they are not shown (0112),
   * or what kind of fraud it was (0121).
   */
  attributionReasons: text('attribution_reasons', {
    enum: [...ATTRIBUTION_REASONS, ...FRAUD_KINDS],
  }).array(),
  /** Whether its streamer was live, or just before, on one whose code was typed in (0122). */
  streamerLive: boolean('streamer_live'),
  snapshot: jsonb('snapshot').notNull(),
  /** How often Stripe's news were applied to it (0110). */
  syncSeq: integer('sync_seq').notNull().default(0),
  /** The order that was paid first, on one that was paid beside it: its money goes back (0111). */
  duplicateOf: uuid('duplicate_of').references((): AnyPgColumn => orders.id),
  /** When a card network first said that the card was probably stolen (0114). */
  fraudWarnedAt: at('fraud_warned_at'),
  /** When it was decided that all of its money goes back, so that the game can be bought again (0256). */
  givenBackAt: at('given_back_at'),
  /** Since when the ledger lacks something that we know of the order's money (0115). */
  unsettledSince: at('unsettled_since'),
  /** When a streamer's sale cleared, and was looked at for the launch boost (0118). */
  clearedAt: at('cleared_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  paidAt: at('paid_at'),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

/** What founders decided about whose sale an order is; the newest one counts (0121). */
export const orderCorrections = pgTable('order_corrections', {
  id: id(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id),
  attribution: text('attribution', { enum: ['credited', 'self_purchase', 'fraud'] }).notNull(),
  was: text('was', { enum: ATTRIBUTIONS }).notNull(),
  wasReasons: text('was_reasons').array(),
  reason: text('reason').notNull(),
  confirmedBy: uuid('confirmed_by')
    .notNull()
    .references(() => users.id),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** Money for a game that its buyer had already paid for: no sale, and on its way back (0115). */
export const secondPayments = pgTable('second_payments', {
  paymentIntentId: text('payment_intent_id').primaryKey(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id),
  chargeId: text('charge_id').notNull(),
  totalCents: cents('total_cents').notNull(),
  taxCents: cents('tax_cents').notNull(),
  feeCents: cents('fee_cents'),
  paidAt: at('paid_at').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const entitlements = pgTable('entitlements', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  kind: text('kind', { enum: ['purchase', 'creator', 'playtest', 'review'] }).notNull(),
  orderId: uuid('order_id').references(() => orders.id),
  status: text('status', { enum: ['active', 'suspended', 'revoked'] })
    .notNull()
    .default('active'),
  createdAt: at('created_at').notNull().defaultNow(),
  revokedAt: at('revoked_at'),
  /** 0202: a founder paused it or ended it, and it stays so whatever becomes of its order. */
  stopped: text('stopped', { enum: ['paused', 'ended'] }),
  /** 0210: minutes played in the sessions that are deleted by now. */
  earlierMinutes: integer('earlier_minutes').notNull().default(0),
});

export const refunds = pgTable('refunds', {
  id: id(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id),
  /** The payment it gives back, when that is not the one that the sale is of (0114, 0115). */
  secondPaymentId: text('second_payment_id').references(() => secondPayments.paymentIntentId),
  stripeRefundId: text('stripe_refund_id'),
  amountCents: cents('amount_cents').notNull(),
  taxCents: cents('tax_cents'),
  path: text('path', {
    enum: ['self_serve', 'review', 'auto_approved', 'automatic', 'external'],
  }).notNull(),
  status: text('status', {
    enum: ['requested', 'pending', 'succeeded', 'failed', 'canceled', 'declined'],
  })
    .notNull()
    .default('requested'),
  /** It was decided, and never sent: the bank had the money by then, or it had gone another way (0240). */
  calledOff: boolean('called_off').notNull().default(false),
  /** How often Stripe has answered that it did not take it (0240). */
  tries: smallint('tries').notNull().default(0),
  reason: text('reason'),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

export const disputes = pgTable('disputes', {
  id: id(),
  orderId: uuid('order_id')
    .notNull()
    .references(() => orders.id),
  /** The payment it is about, when that is not the one that the sale is of (0117). */
  secondPaymentId: text('second_payment_id').references(() => secondPayments.paymentIntentId),
  stripeDisputeId: text('stripe_dispute_id').notNull(),
  status: text('status').notNull(),
  amountCents: cents('amount_cents').notNull(),
  /** What of the payment the bank has at this moment, mostly all that is disputed, or nothing (0117). */
  takenCents: cents('taken_cents').notNull().default(0n),
  /** All that Stripe took for it, and what it gave back of that. */
  feeCents: cents('fee_cents'),
  feeReturnedCents: cents('fee_returned_cents').notNull().default(0n),
  /** Of that, what it took for our answer (0120). */
  counterFeeCents: cents('counter_fee_cents').notNull().default(0n),
  /** Why, in Stripe's word, and until when it takes an answer (0117). */
  reason: text('reason'),
  answerBy: at('answer_by'),
  evidenceSubmittedAt: at('evidence_submitted_at'),
  outcome: text('outcome', { enum: ['won', 'lost'] }),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

/** What we answered a bank: once while it only asked, and once when it took the money (0120). */
export const disputeAnswers = pgTable(
  'dispute_answers',
  {
    disputeId: uuid('dispute_id')
      .notNull()
      .references(() => disputes.id),
    stage: text('stage', { enum: ['inquiry', 'dispute'] }).notNull(),
    answer: text('answer', { enum: ['evidence', 'accept'] }).notNull(),
    why: text('why', { enum: ['refunded', 'owed', 'used', 'unused', 'asked'] }).notNull(),
    evidence: jsonb('evidence'),
    decidedAt: at('decided_at').notNull(),
    sentAt: at('sent_at'),
    refusal: text('refusal'),
  },
  (table) => [primaryKey({ columns: [table.disputeId, table.stage] })],
);

export const stripeEvents = pgTable('stripe_events', {
  eventId: text('event_id').primaryKey(),
  type: text('type').notNull(),
  payload: jsonb('payload').notNull(),
  receivedAt: at('received_at').notNull().defaultNow(),
  processedAt: at('processed_at'),
});

export const apiIdempotency = pgTable(
  'api_idempotency',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code'),
    createdAt: at('created_at').notNull().defaultNow(),
    /** The answer, sealed with SEALING_KEYS: it can hold a licence or refresh token (plan 8.3). */
    responseSealed: bytea('response_sealed'),
    keyVersion: smallint('key_version'),
  },
  (table) => [primaryKey({ columns: [table.scope, table.key] })],
);

/** Every movement on our balance at Stripe (migrations/0211_stripe_balance.sql). */
export const stripeBalanceTransactions = pgTable('stripe_balance_transactions', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  reportingCategory: text('reporting_category').notNull(),
  subject: text('subject', { enum: BALANCE_SUBJECTS }).notNull(),
  sourceId: text('source_id'),
  /** Of the three amounts, which are in its smallest unit. */
  currency: text('currency').notNull(),
  exchangeRate: numeric('exchange_rate'),
  amount: bigint('amount', { mode: 'bigint' }).notNull(),
  fee: bigint('fee', { mode: 'bigint' }).notNull(),
  net: bigint('net', { mode: 'bigint' }).notNull(),
  cents: cents('cents'),
  cardFeeCents: cents('card_fee_cents'),
  /** At Stripe. */
  createdAt: at('created_at').notNull(),
  storedAt: at('stored_at').notNull().defaultNow(),
});

/** How far that was read: one row (0211). */
export const stripeBalanceReads = pgTable('stripe_balance_reads', {
  id: boolean('id').primaryKey().default(true),
  readTo: at('read_to').notNull(),
  finishedAt: at('finished_at').notNull(),
});
