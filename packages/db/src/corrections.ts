import { isUuid, type NoticeText } from '@sp/domain';
import type postgres from 'postgres';

import { AccountChangeError, type AccountChange, type AccountStatus } from './account-change';
import { creatorChannels } from './channels';
import { issueCodeIn } from './codes';
import { settleQueueItems } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { caseSubject, holdInvitation, VOIDED_KEY } from './referral-cases';
import { referralCounts } from './referrals';
import { creatorHasAgreed } from './terms';

/**
 * What a founder puts right about who invited a streamer, and whose a code is (plan 12.1, T48, P13,
 * P33; Creator Terms 6.7, 6.8, 36.10, 36.24). Functions of the database make each change: they
 * refuse what the plan does not allow and write the audit row themselves (migration 0007). Here is
 * what goes with one, in the same transaction: the stage that a new inviter has reached, a new code
 * for whoever lost theirs, and what each of them reads.
 */

/** Why a correction cannot be made, as a sentence for the founder; nothing was changed. */
export class CorrectionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorrectionRefused';
  }
}

const CHECK_VIOLATION = '23514';

/**
 * Asks one of the functions for a change. What it refuses is said in its own words, without the
 * numbers that the plan gives its rules.
 */
export async function refusable(asked: Promise<unknown>): Promise<void> {
  try {
    await asked;
  } catch (error) {
    const { code, constraint_name: constraint, message = '' } = error as Record<string, string>;
    // A constraint of a table is a fault of ours, and never an answer.
    if (code !== CHECK_VIOLATION || constraint) throw error;
    const [first = '', ...rest] = message.replace(/ \([A-Z]\d+\)$/, '');
    throw new CorrectionRefused(`${first.toUpperCase()}${rest.join('')}.`);
  }
}

interface Held {
  status: AccountStatus;
  /** They have agreed to the Creator Terms: before that, nothing of theirs counts (1.7). */
  agreed: boolean;
}

/**
 * Holds these streamers until the transaction ends, in one order for everybody. A payment through a
 * code, or an activation, then sees either all of a correction or nothing of it.
 */
async function holdAll(
  tx: postgres.TransactionSql,
  ids: readonly string[],
): Promise<(id: string) => Held> {
  if (!ids.every(isUuid)) throw new AccountChangeError('not_found');
  const rows = await tx<(Held & { id: string })[]>`
    SELECT creators.id, creators.status, ${creatorHasAgreed(tx)} AS agreed
    FROM creators WHERE creators.id = ANY (${[...ids]}::uuid[]) ORDER BY id FOR NO KEY UPDATE
  `;
  const held = new Map(rows.map((row) => [row.id, row]));
  return (id) => {
    const one = held.get(id);
    if (!one) throw new AccountChangeError('not_found');
    return one;
  };
}

/** An account that works: whatever is told about it can say that it does. */
const works = ({ status, agreed }: Held): boolean =>
  agreed && (status === 'active' || status === 'paused');

/** Who invited a streamer, as we have it; null for nobody. */
async function inviterOf(tx: postgres.TransactionSql, creatorId: string): Promise<string | null> {
  const [referral] = await tx<{ id: string }[]>`
    SELECT referrer_creator_id AS id FROM referrals WHERE referred_creator_id = ${creatorId}
  `;
  return referral?.id ?? null;
}

/** A change about one streamer that needs a reason: the plan keeps it with what was changed. */
type Correction = AccountChange & { reason: string };

/**
 * Puts right who invited a streamer, or adds an inviter who is missing (T48, 36.10): only within 30
 * days of their sign-up and before their first credited sale, as `correct_referral` checks. The new
 * inviter's account has to be one that a referral counts for. `from` is whom the founder saw there;
 * if it is somebody else by now, nothing is changed.
 *
 * When the streamer is active already, their new inviter has reached that stage too (11.7, S8),
 * since then. What the former one had reached stays: the funnel is a record.
 */
export function correctReferral(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  correction: Correction & {
    from: string | null;
    to: string;
    /** What the new inviter reads, and what the former one does. */
    notices: { given: NoticeText; taken: NoticeText };
  },
): Promise<void> {
  const { creatorId, founderId, reason, from, to, notices, requestId, now } = correction;
  return sql.begin(async (tx) => {
    const held = await holdAll(tx, [creatorId, to, ...(from === null ? [] : [from])]);
    if (held(creatorId).status === 'closed') throw new AccountChangeError('closed');
    if ((await inviterOf(tx, creatorId)) !== from) throw new AccountChangeError('changed');
    const inviter = held(to);
    if (inviter.status === 'closed') {
      throw new CorrectionRefused('That account is closed, so it earns no referral share.');
    }
    if (!inviter.agreed) {
      throw new CorrectionRefused('Whoever has that page has not agreed to the terms yet.');
    }
    await refusable(tx`SELECT correct_referral(${creatorId}, ${to}, ${reason}, ${founderId})`);
    await tx`
      INSERT INTO funnel_events (subject_id, event, occurred_at, source)
      SELECT referrals.referrer_creator_id, 'referral.first_recruit_activated', c.activated_at,
             'console'
      FROM referrals JOIN creators c ON c.id = referrals.referred_creator_id
      WHERE c.id = ${creatorId} AND c.activated_at IS NOT NULL AND ${referralCounts(tx)}
      ON CONFLICT DO NOTHING
    `;
    const told = { key: `referral:${creatorId}:${now.getTime()}`, requestId, now };
    await tellCreator(tx, queue, { ...told, creatorId: to, notice: notices.given });
    if (from !== null && held(from).status !== 'closed') {
      await tellCreator(tx, queue, { ...told, creatorId: from, notice: notices.taken });
    }
  });
}

/**
 * Records that a streamer and whoever invited them are one person (P33, 36.24), for good: from then
 * on no sale of the one pays the other a referral share. `from` is the inviter, as the founder saw
 * them. They read the result and the reason, also once their account is closed. The shares that are
 * held already are moved within the hour (`followReferrals`), and a case about the two that waits in
 * the queue is decided with this.
 */
export function voidReferral(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  finding: Correction & { from: string; notice: NoticeText },
): Promise<void> {
  const { creatorId, founderId, reason, from, notice, requestId, now } = finding;
  return sql.begin(async (tx) => {
    await holdAll(tx, [creatorId, from]);
    await holdInvitation(tx, creatorId);
    if ((await inviterOf(tx, creatorId)) !== from) throw new AccountChangeError('changed');
    await refusable(tx`SELECT record_referral_void(${creatorId}, ${reason}, ${founderId})`);
    await settleQueueItems(tx, {
      ...{ kind: 'identity_check', subjects: [caseSubject(creatorId)], decision: 'void' },
      ...{ founderId, now },
    });
    const key = `${VOIDED_KEY}${creatorId}`;
    await tellCreator(tx, queue, { creatorId: from, notice, key, requestId, now });
  });
}

/**
 * Hands a code of this streamer to the one whose channel has that name (P13, 6.7), which
 * `reassign_code` allows only before the code has a credited sale. It becomes the code that the
 * other one shares; theirs from before keeps working (6.5). Whoever loses it gets a new one at that
 * moment, a neutral one, unless another of theirs is left, and reads why (6.8). A closed account
 * gets none: its owner is given one if they come back.
 */
export function moveCode(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  move: Correction & {
    /** As it was issued. */
    code: string;
    to: string;
    notices: {
      /** For who had it, by the code that they have now. */
      moved: (left: { code: string; isNew: boolean; works: boolean }) => NoticeText;
      received: NoticeText;
    };
  },
): Promise<void> {
  const { creatorId, founderId, reason, code, to, notices, requestId, now } = move;
  return sql.begin(async (tx) => {
    const held = await holdAll(tx, [creatorId, to]);
    const [owner, receiver] = [held(creatorId), held(to)];
    const [moving] = await tx<{ id: string }[]>`
      SELECT id FROM creator_codes WHERE creator_id = ${creatorId} AND code = ${code}
    `;
    if (!moving) throw new AccountChangeError('changed');
    if (receiver.status === 'closed') {
      throw new CorrectionRefused('The account with that page is closed.');
    }
    // Else nobody knows that the name is theirs.
    if ((await creatorChannels(tx, to)).length === 0) {
      throw new CorrectionRefused('Whoever has that page has not proved a channel yet.');
    }
    await refusable(tx`SELECT reassign_code(${moving.id}, ${to}, ${reason}, ${founderId})`);
    await tx`
      UPDATE creator_codes SET is_primary = false
      WHERE creator_id = ${to} AND is_primary AND id <> ${moving.id}
    `;
    await tx`UPDATE creator_codes SET is_primary = true WHERE id = ${moving.id}`;

    const told = { key: `code:${moving.id}:${now.getTime()}`, requestId, now };
    await tellCreator(tx, queue, { ...told, creatorId: to, notice: notices.received });
    if (owner.status === 'closed') return;
    const [channel] = await creatorChannels(tx, creatorId);
    const { code: theirs, issued } = await issueCodeIn(tx, {
      creatorId,
      channelName: channel?.displayName ?? '',
      platform: channel?.platform ?? 'twitch',
      now,
    });
    const left = { code: theirs, isNew: issued, works: works(owner) };
    await tellCreator(tx, queue, { ...told, creatorId, notice: notices.moved(left) });
  });
}
