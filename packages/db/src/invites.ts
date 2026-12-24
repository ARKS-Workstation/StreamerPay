import type postgres from 'postgres';

import { creatorHasAgreed } from './terms';

/**
 * SQL that is true for a streamer (a row of `creators`, under that name) whose invite link works
 * (plan 12.2, T49, Creator Terms 36.3 to 36.6): it is unlocked, for good, by going live with their
 * own link, they have agreed to the terms, and their account is neither suspended nor closed.
 * Whatever offers an invite link, or takes one, asks this and nothing else.
 */
export const canInvite = (sql: postgres.Sql | postgres.TransactionSql) => sql`(
  creators.invite_unlocked_at IS NOT NULL AND creators.status IN ('active', 'paused')
  AND ${creatorHasAgreed(sql)}
)`;
