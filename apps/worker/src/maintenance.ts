import {
  forgetSignInCodes,
  pruneChannelChecks,
  pruneDeviceCodes,
  pruneIdempotency,
  pruneProviderEvents,
  pruneRateLimitHits,
  pruneRefreshTokens,
  pruneSessions,
  pruneWebauthnChallenges,
} from '@sp/db';
import type postgres from 'postgres';

import { defineJob } from './jobs';

/** Deletes rate-limit windows older than a day (plan 3.10), at 17 minutes past each hour. */
export const rateLimitPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'rate-limit-prune',
    cron: '17 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const deleted = await pruneRateLimitHits(sql);
      context.log.info({ deleted }, 'pruned rate-limit windows');
    },
  });

/**
 * Deletes sessions 30 days after they ended, and console WebAuthn challenges a day after they
 * expired (plan 3.4 Auth), daily at 03:43 UTC.
 */
export const sessionPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'session-prune',
    cron: '43 3 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, context) => {
      const deleted = await pruneSessions(sql);
      const challenges = await pruneWebauthnChallenges(sql);
      context.log.info({ deleted, challenges }, 'pruned ended sessions and old challenges');
    },
  });

/** Deletes YouTube channel checks that ended unproved (plan 9.1, 10.2), daily at 03:58 UTC. */
export const channelCheckPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'channel-check-prune',
    cron: '58 3 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, context) => {
      const deleted = await pruneChannelChecks(sql);
      context.log.info({ deleted }, 'pruned ended channel checks');
    },
  });

/** Deletes processed webhook events after 90 days (they hold email addresses), daily at 04:13 UTC. */
export const providerEventPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'provider-event-prune',
    cron: '13 4 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, context) => {
      const deleted = await pruneProviderEvents(sql);
      context.log.info({ deleted }, 'pruned processed webhook events');
    },
  });

/**
 * Deletes answers the game API kept for repeated requests once they are a day old (plan 4.2, 8.1),
 * at 37 minutes past each hour.
 */
export const idempotencyPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'idempotency-prune',
    cron: '37 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const deleted = await pruneIdempotency(sql);
      context.log.info({ deleted }, 'pruned answers kept for repeated requests');
    },
  });

/**
 * Deletes activation codes a day after they expired (plan 8.2), at 57 minutes past each hour. Until
 * then a game or a person who comes back late still hears what became of theirs.
 */
export const deviceCodePruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'device-code-prune',
    cron: '57 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const deleted = await pruneDeviceCodes(sql);
      context.log.info({ deleted }, 'pruned expired activation codes');
    },
  });

/** Deletes refresh tokens once they have expired (plan 8.3), daily at 04:33 UTC. */
export const refreshTokenPruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'refresh-token-prune',
    cron: '33 4 * * *',
    retryLimit: 2,
    retryDelaySeconds: 300,
    handler: async (_payload, context) => {
      const deleted = await pruneRefreshTokens(sql);
      context.log.info({ deleted }, 'pruned expired refresh tokens');
    },
  });

/**
 * Deletes sign-in codes, and the emails they came in, before they are a day old (Privacy Policy
 * 8.1), at 47 minutes past each hour.
 */
export const signInCodePruneJob = (sql: postgres.Sql) =>
  defineJob<Record<string, never>>({
    name: 'sign-in-code-prune',
    cron: '47 * * * *',
    retryLimit: 2,
    retryDelaySeconds: 60,
    handler: async (_payload, context) => {
      const deleted = await forgetSignInCodes(sql);
      context.log.info({ deleted }, 'pruned sign-in codes');
    },
  });
