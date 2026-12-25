import { bigint, boolean, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { bytea } from './columns';

/** Typed views of the tables created by migrations/0017_console_passkeys.sql, 0070 and 0192. */

const at = (name: string) => timestamp(name, { withTimezone: true });

export const passkeyCredentials = pgTable('passkey_credentials', {
  id: text('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  publicKey: bytea('public_key').notNull(),
  signCount: bigint('sign_count', { mode: 'bigint' }).notNull(),
  transports: text('transports').array().notNull().default([]),
  deviceType: text('device_type', { enum: ['singleDevice', 'multiDevice'] }).notNull(),
  backedUp: boolean('backed_up').notNull(),
  name: text('name').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  lastUsedAt: at('last_used_at'),
  revokedAt: at('revoked_at'),
});

export const consoleRegistrationLinks = pgTable('console_registration_links', {
  tokenHash: text('token_hash').primaryKey(),
  userId: uuid('user_id').notNull(),
  kind: text('kind', { enum: ['invite', 'recovery'] }).notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  usedAt: at('used_at'),
});

export const webauthnChallenges = pgTable('webauthn_challenges', {
  challenge: text('challenge').primaryKey(),
  purpose: text('purpose', { enum: ['registration', 'authentication', 'confirmation'] }).notNull(),
  userId: uuid('user_id'),
  linkTokenHash: text('link_token_hash'),
  createdAt: at('created_at').notNull().defaultNow(),
  expiresAt: at('expires_at').notNull(),
  usedAt: at('used_at'),
  /** The one action that a confirmation is for. */
  action: text('action'),
});

/** What `release-cli` signs in with (plan 8.4). */
export const releaseTokens = pgTable('release_tokens', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  createdAt: at('created_at').notNull(),
  expiresAt: at('expires_at').notNull(),
  lastUsedAt: at('last_used_at'),
  endedAt: at('ended_at'),
});
