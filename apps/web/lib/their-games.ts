import { giveFreeCopies } from '@sp/db';
import type postgres from 'postgres';

import { requestLogger } from './log';

/**
 * Our games for a creator who has just agreed to the terms (plan 4.1), so that they can play right
 * away. Nothing here may stop or stall a sign-up: it waits two seconds for a lock at most, and a
 * failure is only logged. The worker gives the copies within minutes then.
 */
export async function giveTheirGames(
  sql: postgres.Sql,
  headers: Headers,
  userId: string,
  now = new Date(),
): Promise<void> {
  const log = requestLogger(headers);
  try {
    const given = await sql.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout = '2s'`;
      return giveFreeCopies(tx, now, userId);
    });
    log.info({ event: 'free_copies.given', ...given }, 'free copies given at sign-up');
  } catch (error) {
    log.error({ event: 'free_copies.failed', err: error }, 'free copies wait for the worker');
  }
}
