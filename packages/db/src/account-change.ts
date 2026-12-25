import { isUuid } from '@sp/domain';
import type postgres from 'postgres';

import { withAudit, type AuditedChange } from './audit';

/**
 * What a founder changes about a streamer's account (plan 14.2 Creators; Creator Terms 27, 28 and
 * 30). Each change holds the streamer's row first, so two founders, or a founder and the streamer,
 * follow one another, and the second finds what the first left. Its audit row goes with it: with IDs
 * and what was decided, and never with an address or with what was written to the streamer, since the
 * log is kept for good.
 */

export interface AccountChange {
  creatorId: string;
  founderId: string;
  /** Why, in the founder's own words: for the log alone. */
  reason?: string | null;
  requestId: string;
  now: Date;
}

export type AccountProblem =
  /** No streamer has this ID. */
  | 'not_found'
  /** The account is closed. */
  | 'closed'
  | 'suspended_already'
  /** Somebody has done something about it since the founder looked. */
  | 'changed'
  /** The days that we promised are not over (27.5, 30.10). */
  | 'too_early'
  /** Nobody asked them to fix it before (27.5). */
  | 'not_warned'
  /** 180 days are over: only the law, an authority or an open dispute may keep a review open (27.12). */
  | 'too_late'
  | 'closing_already'
  /** A review is still open, and decides about their money. */
  | 'under_review'
  /** Another account has the address. */
  | 'address_taken'
  /** A founder holds their payouts for this already. */
  | 'held_already'
  /** The account that would close has money, and nobody could give its bank details any more. */
  | 'no_details'
  /** There is nothing to change. */
  | 'no_change';

/** A change that cannot be made; nothing was. */
export class AccountChangeError extends Error {
  constructor(readonly code: AccountProblem) {
    super(`the account cannot be changed: ${code}`);
    this.name = 'AccountChangeError';
  }
}

export type AccountStatus = 'active' | 'paused' | 'suspended' | 'closed';

/** The actor of a founder's change, for the log and for a hold. */
export const founderActor = (founderId: string) => `founder:${founderId}`;

/** Makes a founder's change of an account, with its row held and its audit row written. */
export async function changeAccount<T>(
  sql: postgres.Sql,
  { creatorId, founderId, reason = null, now }: Omit<AccountChange, 'requestId'>,
  action: string,
  change: (tx: postgres.TransactionSql, status: AccountStatus) => Promise<AuditedChange<T>>,
): Promise<T> {
  if (!isUuid(creatorId)) throw new AccountChangeError('not_found');
  return withAudit(
    sql,
    { actor: founderActor(founderId), action, entity: `creator:${creatorId}`, reason, now },
    async (tx) => {
      const [creator] = await tx<{ status: AccountStatus }[]>`
        SELECT status FROM creators WHERE id = ${creatorId} FOR UPDATE
      `;
      if (!creator) throw new AccountChangeError('not_found');
      return change(tx, creator.status);
    },
  );
}
