import { CLOSING_REASONS } from '@sp/domain';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/** Typed views of the tables created by migrations/0001_people.sql. */

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);

export const users = pgTable('users', {
  id: id(),
  /** Null once the account was deleted and nothing of the person is kept (0101). */
  email: text('email'),
  emailNormalized: text('email_normalized'),
  createdAt: createdAt(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const sessions = pgTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  createdAt: createdAt(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
  absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  rotatedFrom: text('rotated_from'),
  method: text('method', { enum: ['email_code', 'twitch', 'google', 'passkey'] }).notNull(),
});

/** 0170: a buyer's sign-in code (plan 6.1 step 2). The code is not here, only a keyed hash of it. */
export const signInCodes = pgTable('sign_in_codes', {
  /** Made by the application: the code comes from it. */
  id: uuid('id').primaryKey(),
  /** Where it was sent. */
  email: text('email').notNull(),
  emailNormalized: text('email_normalized').notNull(),
  codeHash: text('code_hash').notNull(),
  wrongTries: smallint('wrong_tries').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
});

export const oauthIdentities = pgTable('oauth_identities', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  provider: text('provider', { enum: ['twitch', 'google'] }).notNull(),
  providerSubject: text('provider_subject').notNull(),
  scopes: text('scopes')
    .array()
    .notNull()
    .default(sql`'{}'`),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const termsAcceptances = pgTable('terms_acceptances', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  document: text('document', { enum: ['creator', 'buyer', 'privacy', 'eula'] }).notNull(),
  version: text('version').notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }).notNull().defaultNow(),
  // The licence (`entitlements`, whose file needs this one) and the install a player accepted the
  // game licence on; null for what a person agreed to on the website.
  entitlementId: uuid('entitlement_id'),
  installId: uuid('install_id'),
});

export const creators = pgTable('creators', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  handle: text('handle').notNull(),
  tier: text('tier', { enum: ['full', 'limited'] })
    .notNull()
    .default('limited'),
  status: text('status', { enum: ['active', 'paused', 'suspended', 'closed'] })
    .notNull()
    .default('active'),
  inviteUnlockedAt: timestamp('invite_unlocked_at', { withTimezone: true }),
  activatedAt: timestamp('activated_at', { withTimezone: true }),
  pausedUntil: timestamp('paused_until', { withTimezone: true }),
  firstPayoutAt: timestamp('first_payout_at', { withTimezone: true }),
  /** When we deleted their YouTube channel, since YouTube had told us nothing of it (0092). */
  youtubeDroppedAt: timestamp('youtube_dropped_at', { withTimezone: true }),
  createdAt: createdAt(),
});

/** When a creator's account was closed, and why (migrations/0101_forgetting.sql). */
export const creatorClosures = pgTable('creator_closures', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  closedAt: timestamp('closed_at', { withTimezone: true }).notNull(),
  cause: text('cause', { enum: ['unfinished', 'asked', ...CLOSING_REASONS] }).notNull(),
  /** When their totals and milestones were deleted, 24 months later. */
  countsDeletedAt: timestamp('counts_deleted_at', { withTimezone: true }),
  /** It was suspended when it was closed, and is again when its owner comes back. */
  suspended: boolean('suspended').notNull().default(false),
  /** When its owner came back to it, */
  reopenedAt: timestamp('reopened_at', { withTimezone: true }),
  /** and the account that it was on until then, with the terms they had agreed to. */
  closedUserId: uuid('closed_user_id').references(() => users.id),
  /** When a founder let its owner come back to an account that we closed (0103). */
  mayReturnAt: timestamp('may_return_at', { withTimezone: true }),
});

/** What a creator set about their own dashboard (0033); no row means the defaults. */
export const dashboardSettings = pgTable('dashboard_settings', {
  creatorId: uuid('creator_id')
    .primaryKey()
    .references(() => creators.id),
  shortcuts: boolean('shortcuts').notNull().default(true),
  streamerSafe: boolean('streamer_safe').notNull().default(false),
  streamerSafeAuto: boolean('streamer_safe_auto').notNull().default(true),
  /** 0106: the milestones whose card they have seen. */
  milestonesShown: text('milestones_shown').array().notNull().default([]),
  /** The zone their browser named last (0130; design 4.3). */
  timeZone: text('time_zone'),
  earlyBuilds: boolean('early_builds').notNull().default(false),
  liveNow: boolean('live_now').notNull().default(false),
  /** Whether a call with a founder may be offered to them (0150). */
  callOffer: boolean('call_offer').notNull().default(true),
  /** What they last saw of their money there (0250; `seen-money.ts`); null before that. */
  seenClearedCents: bigint('seen_cleared_cents', { mode: 'bigint' }),
  seenPendingCents: bigint('seen_pending_cents', { mode: 'bigint' }),
  seenReservedCents: bigint('seen_reserved_cents', { mode: 'bigint' }),
  seenBarCleared: integer('seen_bar_cleared'),
  seenBarTotal: integer('seen_bar_total'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const channels = pgTable('channels', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  platform: text('platform', { enum: ['twitch', 'youtube'] }).notNull(),
  platformChannelId: text('platform_channel_id').notNull(),
  displayName: text('display_name'),
  verifiedVia: text('verified_via', { enum: ['oauth', 'description_code'] }).notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
  avatarUrl: text('avatar_url'),
  /** Twitch only (migrations/0038_channel_login.sql). */
  login: text('login'),
  /** When its platform is next asked what tier it gives (0059); null once that is known. */
  tierDueAt: timestamp('tier_due_at', { withTimezone: true }).defaultNow(),
  tierWaitingSince: timestamp('tier_waiting_since', { withTimezone: true }),
  /** Followers on Twitch, subscribers on YouTube, and when it said so (0150). */
  followers: integer('followers'),
  followersAt: timestamp('followers_at', { withTimezone: true }),
});

/** The YouTube channel check (migrations/0031_channel_checks.sql). */
export const channelChecks = pgTable('channel_checks', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  platformChannelId: text('platform_channel_id').notNull(),
  name: text('name').notNull(),
  displayName: text('display_name').notNull(),
  avatarUrl: text('avatar_url'),
  code: text('code').notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const creatorCodes = pgTable('creator_codes', {
  id: id(),
  code: text('code').notNull(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  isPrimary: boolean('is_primary').notNull().default(false),
  createdAt: createdAt(),
  /** When a founder gave it to who has it now; null for its first owner. */
  ownedSince: timestamp('owned_since', { withTimezone: true }),
});

/** Typed views of the referral tables created by migrations/0005_referrals_audit.sql. */

export const referrals = pgTable('referrals', {
  referredCreatorId: uuid('referred_creator_id')
    .primaryKey()
    .references(() => creators.id),
  referrerCreatorId: uuid('referrer_creator_id')
    .notNull()
    .references(() => creators.id),
  capturedVia: text('captured_via', { enum: ['invite_link', 'correction'] }).notNull(),
  lockedAt: timestamp('locked_at', { withTimezone: true }).notNull().defaultNow(),
  correctedAt: timestamp('corrected_at', { withTimezone: true }),
  correctionReason: text('correction_reason'),
});

export const referralVoids = pgTable('referral_voids', {
  referredCreatorId: uuid('referred_creator_id')
    .primaryKey()
    .references(() => referrals.referredCreatorId),
  reason: text('reason').notNull(),
  confirmedBy: uuid('confirmed_by')
    .notNull()
    .references(() => users.id),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

/** What a recruit and who invited them can have in common, never the value itself (plan 12.3). */
export const REFERRAL_MATCHES = [
  'bank_account',
  'card',
  // In one country and with the same last digits: one account given in two ways, or two by chance.
  'bank_account_alike',
  'payout_name',
  'device',
  'ip',
] as const;

/** Whether the two are different people: append-only, the newest row of a pair counts (0190). */
export const referralChecks = pgTable('referral_checks', {
  id: id(),
  referredCreatorId: uuid('referred_creator_id')
    .notNull()
    .references(() => referrals.referredCreatorId),
  referrerCreatorId: uuid('referrer_creator_id')
    .notNull()
    .references(() => creators.id),
  result: text('result', { enum: ['passed', 'soft', 'hard'] }).notNull(),
  matches: text('matches', { enum: REFERRAL_MATCHES }).array().notNull().default([]),
  actor: text('actor').notNull(),
  createdAt: createdAt(),
});

/** Who may act as a founder in the definer functions (migrations/0007_definer_functions.sql). */
export const founders = pgTable('founders', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  /** 0105: whether single keys do something in the console for them. */
  shortcuts: boolean('shortcuts').notNull().default(true),
});

/** What founders took off streamers' own pages (migrations/0084_page_takedowns.sql). */
export const pageTakedowns = pgTable('page_takedowns', {
  id: id(),
  creatorId: uuid('creator_id')
    .notNull()
    .references(() => creators.id),
  part: text('part', { enum: ['page', 'picture', 'video'] }).notNull(),
  platformVideoId: text('platform_video_id'),
  reason: text('reason').notNull(),
  takenDownBy: uuid('taken_down_by')
    .notNull()
    .references(() => users.id),
  takenDownAt: timestamp('taken_down_at', { withTimezone: true }).notNull(),
  putBackBy: uuid('put_back_by').references(() => users.id),
  putBackAt: timestamp('put_back_at', { withTimezone: true }),
});
