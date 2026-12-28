import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import { bytea, int4multirange } from './columns';
import { entitlements, games } from './commerce';
import { creators, users } from './people';

/** Typed views of the game tables of migrations/0011_payouts_game.sql, 0041, 0042, 0071 and 0074. */

const at = (name: string) => timestamp(name, { withTimezone: true });
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);

export const GAME_PLATFORMS = ['windows', 'macos'] as const;
export const RELEASE_CHANNELS = ['stable', 'playtest', 'early'] as const;
/** What a check of a stored build can find wrong: no file at all, or another one (plan 8.4). */
export const BUILD_FAILURES = ['missing', 'different'] as const;
/** What can be wrong later with a build that was the right one when it was checked. */
export const FILE_PROBLEMS = ['changed', ...BUILD_FAILURES] as const;

export const deviceCodes = pgTable('device_codes', {
  id: id(),
  userCode: text('user_code').notNull(),
  deviceCodeHash: text('device_code_hash').notNull(),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  installId: uuid('install_id').notNull(),
  platform: text('platform', { enum: GAME_PLATFORMS }).notNull(),
  deviceName: text('device_name').notNull(),
  status: text('status', { enum: ['pending', 'approved', 'denied', 'expired', 'consumed'] })
    .notNull()
    .default('pending'),
  expiresAt: at('expires_at').notNull(),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: at('approved_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  /** The licence it was approved under. */
  entitlementId: uuid('entitlement_id').references(() => entitlements.id),
  lastPolledAt: at('last_polled_at'),
});

export const devices = pgTable('devices', {
  id: id(),
  installId: uuid('install_id').notNull(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  platform: text('platform', { enum: GAME_PLATFORMS }).notNull(),
  firstSeen: at('first_seen').notNull().defaultNow(),
  lastSeen: at('last_seen').notNull().defaultNow(),
  /** The licence it counts against. */
  entitlementId: uuid('entitlement_id')
    .notNull()
    .references(() => entitlements.id),
  deviceName: text('device_name').notNull(),
  removedAt: at('removed_at'),
});

export const licenceTokens = pgTable('licence_tokens', {
  jti: uuid('jti').primaryKey(),
  kid: text('kid').notNull(),
  entitlementId: uuid('entitlement_id')
    .notNull()
    .references(() => entitlements.id),
  installId: uuid('install_id').notNull(),
  issuedAt: at('issued_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  revokedAt: at('revoked_at'),
});

export const refreshTokens = pgTable('refresh_tokens', {
  id: uuid('id').primaryKey(),
  /** SHA-256 in hex: the token itself is never stored. */
  tokenHash: text('token_hash').notNull(),
  deviceId: uuid('device_id')
    .notNull()
    .references(() => devices.id),
  issuedAt: at('issued_at').notNull(),
  expiresAt: at('expires_at').notNull(),
  usedAt: at('used_at'),
  supersededAt: at('superseded_at'),
  revokedAt: at('revoked_at'),
});

export const releases = pgTable('releases', {
  id: id(),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  platform: text('platform', { enum: GAME_PLATFORMS }).notNull(),
  channel: text('channel', { enum: RELEASE_CHANNELS }).notNull(),
  version: text('version').notNull(),
  manifestSeq: bigint('manifest_seq', { mode: 'bigint' }).notNull(),
  required: boolean('required').notNull(),
  minSupported: text('min_supported').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'bigint' }).notNull(),
  sha256: text('sha256').notNull(),
  hashVerifiedAt: at('hash_verified_at'),
  objectKey: text('object_key').notNull(),
  /** The exact signed manifest bytes. */
  manifest: bytea('manifest').notNull(),
  signature: bytea('signature').notNull(),
  keyId: text('key_id').notNull(),
  publishedAt: at('published_at'),
  createdAt: at('created_at').notNull().defaultNow(),
  hashCheckingAt: at('hash_checking_at'),
  hashFailure: text('hash_failure', { enum: BUILD_FAILURES }),
  hashFailedAt: at('hash_failed_at'),
  /** The bucket's mark for the file that was read last. */
  fileTag: text('file_tag'),
  fileWrittenAt: at('file_written_at'),
  /** The version that was found to be the right file, in a bucket that keeps versions. */
  fileVersion: text('file_version'),
  fileProblem: text('file_problem', { enum: FILE_PROBLEMS }),
  fileProblemAt: at('file_problem_at'),
});

export const downloads = pgTable('downloads', {
  id: id(),
  entitlementId: uuid('entitlement_id')
    .notNull()
    .references(() => entitlements.id),
  releaseId: uuid('release_id')
    .notNull()
    .references(() => releases.id),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const playSessions = pgTable('play_sessions', {
  sessionId: uuid('session_id').primaryKey(),
  entitlementId: uuid('entitlement_id')
    .notNull()
    .references(() => entitlements.id),
  installId: uuid('install_id').notNull(),
  version: text('version').notNull(),
  platform: text('platform', { enum: GAME_PLATFORMS }).notNull(),
  /** Minutes played, as minutes since the Unix epoch. */
  covered: int4multirange('covered').notNull().default('{}'),
  /** Minutes that a batch claimed before they had come. They never count for this session. */
  claimedAhead: int4multirange('claimed_ahead').notNull().default('{}'),
  /** What batches claimed of it besides, in minutes: outside the licence, or twice. */
  refusedMinutes: integer('refused_minutes').notNull().default(0),
  lastSeq: integer('last_seq').notNull().default(0),
  startedAt: at('started_at').notNull(),
  endedAt: at('ended_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const gameEvents = pgTable('game_events', {
  eventId: uuid('event_id').primaryKey(),
  entitlementId: uuid('entitlement_id')
    .notNull()
    .references(() => entitlements.id),
  type: text('type').notNull(),
  chapterId: text('chapter_id'),
  occurredAt: at('occurred_at').notNull(),
  receivedAt: at('received_at').notNull().defaultNow(),
});

/** Where the logs of forgotten crash reports are, until the worker has deleted them. */
export const forgottenCrashLogs = pgTable('forgotten_crash_logs', {
  objectKey: text('object_key').primaryKey(),
  forgottenAt: at('forgotten_at').notNull().defaultNow(),
});

export const crashReports = pgTable('crash_reports', {
  /** The game's own ID for the crash. */
  id: id(),
  gameId: uuid('game_id')
    .notNull()
    .references(() => games.id),
  installId: uuid('install_id').notNull(),
  version: text('version').notNull(),
  platform: text('platform', { enum: GAME_PLATFORMS }).notNull(),
  signatureHash: text('signature_hash').notNull(),
  logObjectKey: text('log_object_key'),
  createdAt: at('created_at').notNull().defaultNow(),
  occurredAt: at('occurred_at').notNull().defaultNow(),
});

/** Corners of the screen, for the badge (0077; design 8.4). */
export const BADGE_CORNERS = ['top_left', 'top_right', 'bottom_left', 'bottom_right'] as const;
export const BADGE_SIZES = ['S', 'M', 'L'] as const;

/** What a streamer set about their in-game badge (0077; plan 9.6). No row means the defaults. */
export const badgeSettings = pgTable('badge_settings', {
  creatorId: uuid('creator_id')
    .primaryKey()
    .references(() => creators.id),
  enabled: boolean('enabled').notNull().default(true),
  corner: text('corner', { enum: BADGE_CORNERS }),
  size: text('size', { enum: BADGE_SIZES }).notNull().default('M'),
  opacity: smallint('opacity').notNull().default(90),
  saleFlash: boolean('sale_flash').notNull().default(false),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

/** What a stream may learn of a sale (0077; plan 9.7, AT-37): never a price, country or buyer. */
export const saleEvents = pgTable(
  'sale_events',
  {
    creatorId: uuid('creator_id')
      .notNull()
      .references(() => creators.id),
    /** Given by a trigger, in the order in which the events are committed. */
    number: integer('number').notNull(),
    gameId: uuid('game_id')
      .notNull()
      .references(() => games.id),
    kind: text('kind', { enum: ['sale', 'notify_signup'] }).notNull(),
    isTest: boolean('is_test').notNull().default(false),
    createdAt: at('created_at').notNull().defaultNow(),
    /** Alerts were off for its code (0261): it is counted, and nothing shows it. */
    silent: boolean('silent').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.creatorId, t.number] })],
);
