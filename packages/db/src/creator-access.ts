import { canonicalEmail, normalizeEmail, PREFERENCE_CATEGORIES, type NoticeText } from '@sp/domain';
import type postgres from 'postgres';

import {
  AccountChangeError,
  changeAccount,
  founderActor,
  type AccountChange,
} from './account-change';
import { withAudit } from './audit';
import { closeForStreamer, holdStreamers, type HeldStreamer } from './closing';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { revokeUserSessions } from './sessions';
import { recipientState, savePreferencesWithin } from './suppressions';

/**
 * How somebody gets at their account, when it takes a founder (Creator Terms 3.8, 4.8, 4.10): they
 * lost the address or the platform account that they signed in with, somebody else is signed in, or
 * they have two accounts. The founder has made sure that it is theirs before any of this.
 */

/** Ends every session of an account, on every device. Says how many there were. */
export function signOutCreator(
  sql: postgres.Sql,
  change: Omit<AccountChange, 'requestId'>,
): Promise<number> {
  const { creatorId, now } = change;
  return changeAccount(sql, change, 'creator.sign_out', async (tx) => {
    const [owner] = await tx<{ userId: string }[]>`
      SELECT user_id AS "userId" FROM creators WHERE id = ${creatorId}
    `;
    if (!owner) throw new AccountChangeError('not_found');
    const ended = await revokeUserSessions(tx, owner.userId, now);
    return { before: null, after: { sessions: ended }, result: ended };
  });
}

/** Holds these accounts for a founder's change of who gets at them, in the order asked for. */
async function hold(
  tx: postgres.TransactionSql,
  creatorIds: readonly string[],
): Promise<HeldStreamer[]> {
  const held = await holdStreamers(tx, creatorIds);
  if (!held) throw new AccountChangeError('not_found');
  if (held.some(({ status }) => status === 'closed')) throw new AccountChangeError('closed');
  return held;
}

const UNIQUE_VIOLATION = '23505';

/**
 * Gives an account another address, with which its owner signs in from then on (4.8), and ends every
 * session; null keeps the one it has. `forget` also takes the Twitch and Google accounts off it that
 * they signed in with, when those are lost or somebody else has them: whoever signs in with one of
 * these is new to us.
 *
 * The notice goes to the address that the account has had until then, and stands on its dashboard.
 * Their choices about our emails go along, as when they change the address themselves.
 */
export async function changeSignIn(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: AccountChange & {
    email: string | null;
    forget: boolean;
    /** What has changed: the address, the accounts that open it, or both. */
    notice: (done: { address: boolean; forgotten: boolean }) => NoticeText;
  },
): Promise<void> {
  const { creatorId, founderId, reason = null, forget, notice, requestId, now } = change;
  const email = change.email === null ? null : canonicalEmail(change.email);
  const entry = {
    actor: founderActor(founderId),
    action: 'creator.sign_in_change',
    entity: `creator:${creatorId}`,
    reason,
    now,
  };
  try {
    await withAudit(sql, entry, async (tx) => {
      const [account] = await hold(tx, [creatorId]);
      if (!account) throw new AccountChangeError('not_found');
      const { userId, email: had } = account;
      const moves = email !== null && email !== had;
      const forgotten = forget
        ? await tx`DELETE FROM oauth_identities WHERE user_id = ${userId}`
        : { count: 0 };
      if (!moves && forgotten.count === 0) throw new AccountChangeError('no_change');
      const { id: told } = await tellCreator(tx, queue, {
        ...{ creatorId, requestId, now },
        notice: notice({ address: moves, forgotten: forgotten.count > 0 }),
        key: `sign_in:${now.getTime()}`,
      });
      if (moves) {
        const old = had === null ? null : await recipientState(tx, had, now);
        await tx`
          UPDATE users SET email = ${email}, email_normalized = ${normalizeEmail(email)}
          WHERE id = ${userId}
        `;
        const stopped = old?.suppression === 'complaint' || old?.suppression === 'manual';
        const off = PREFERENCE_CATEGORIES.filter(
          (category) => stopped || old?.preferences[category] === false,
        );
        if (off.length > 0) {
          const choices = Object.fromEntries(off.map((category) => [category, false]));
          await savePreferencesWithin(tx, email, choices, now);
        }
      }
      const ended = await revokeUserSessions(tx, userId, now);
      return {
        before: null,
        after: {
          address: moves ? 'changed' : 'kept',
          signInsRemoved: forgotten.count,
          sessions: ended,
          notice: told,
        },
        result: undefined,
      };
    });
  } catch (error) {
    // Somebody else has it: an account of its own, or a second one of theirs.
    if ((error as { code?: unknown }).code === UNIQUE_VIOLATION) {
      throw new AccountChangeError('address_taken');
    }
    throw error;
  }
}

/**
 * Whether an account has money and no bank details that it could be paid to. Its owner gives those on
 * its dashboard, which nobody can open any more once their sign-ins belong to another account.
 */
async function isStranded(tx: postgres.TransactionSql, creatorId: string): Promise<boolean> {
  const [row] = await tx<{ stranded: boolean }[]>`
    SELECT 0 < (
      SELECT coalesce(sum(e.amount_cents), 0) FROM ledger_entries e
      WHERE e.account_type = 'creator' AND e.account_id = ${creatorId} AND NOT EXISTS (
        SELECT FROM payout_items i JOIN payouts p ON p.id = i.payout_id
        WHERE i.ledger_entry_id = e.id AND i.released_at IS NULL AND p.status = 'paid'
      )
    ) AND NOT EXISTS (
      SELECT FROM payout_profiles d WHERE d.creator_id = ${creatorId} AND d.needs_update_at IS NULL
        AND NOT EXISTS (
          SELECT FROM payout_profiles n WHERE n.creator_id = d.creator_id AND n.version > d.version
        )
    ) AS stranded
  `;
  return row?.stranded ?? false;
}

/**
 * Closes somebody's second account, so that they go on with one (4.10): the one named `secondId`
 * closes as if they had asked, and the Twitch and Google accounts that opened it open the other from
 * then on, where the channel is proved again as they sign in. What both earned stays theirs: the
 * second one's money is paid out as any closed account's (30.5).
 */
export function closeSecondAccount(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  change: AccountChange & {
    secondId: string;
    /** What each account's address hears, by the names of their pages. */
    notices: (pages: { stays: string; closes: string }) => {
      stays: NoticeText;
      closes: NoticeText;
    };
  },
): Promise<void> {
  const { creatorId, secondId, founderId, reason = null, notices, requestId, now } = change;
  return withAudit(
    sql,
    {
      actor: founderActor(founderId),
      action: 'creator.second_account_close',
      entity: `creator:${creatorId}`,
      reason,
      now,
    },
    async (tx) => {
      if (creatorId === secondId) throw new AccountChangeError('no_change');
      const [first, second] = await hold(tx, [creatorId, secondId]);
      if (!first || !second) throw new AccountChangeError('not_found');
      if (await isStranded(tx, secondId)) throw new AccountChangeError('no_details');
      const { stays: goesOn, closes } = notices({ stays: first.handle, closes: second.handle });
      await closeForStreamer(tx, second, { cause: 'asked', now });
      await tx`
        UPDATE oauth_identities SET user_id = ${first.userId}
        WHERE user_id = (SELECT user_id FROM creators WHERE id = ${secondId})
      `;
      const common = { requestId, now };
      const { id: stays } = await tellCreator(tx, queue, {
        ...common,
        creatorId,
        notice: goesOn,
        key: `second_account:${secondId}`,
      });
      await tellCreator(tx, queue, {
        ...common,
        creatorId: secondId,
        notice: closes,
        key: `closed:${now.getTime()}`,
        to: second.email,
      });
      return { before: null, after: { closed: secondId, notice: stays }, result: undefined };
    },
  );
}
