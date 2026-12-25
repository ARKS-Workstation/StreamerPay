import { CONFIRM_LINK_SECONDS, NO_PAYOUT_COUNTRIES, NOTICE_DAYS } from '@sp/config';
import {
  accountCountry,
  accountMatches,
  bankAccountOf,
  hashAccount,
  openAccountEnding,
  sealAccountEnding,
  sealBankDetails,
  uuidv7,
  type BankDetails,
  type Keyring,
  type NoticeText,
  type PayeeScreener,
} from '@sp/domain';
import type postgres from 'postgres';

import { writeAudit } from './audit';
import { openQueueItem } from './founder-queue';
import { placeHold, releaseHold } from './holds';
import { queueMessage, type TransactionalQueue } from './messages';
import { tellCreator } from './notices';
import { recipientState } from './suppressions';

/**
 * Whose account a streamer is paid to (plan 7.4, P10; Creator Terms 16). They give it on their
 * dashboard once they have earned something. The first details count at once. A change counts when
 * they open the link that we email them, and then holds their next payout for 7 days, so somebody who
 * gets into the account cannot have the money sent elsewhere unseen. Until the link is opened the old
 * details stay in use.
 *
 * No version is ever changed, and no job but the one that writes the bank's file opens one.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The template of the email with the link. */
export const PAYOUT_DETAILS_TEMPLATE_ID = 'payout.details_confirm';

/** Who the 7 days are counted for: `hold_events.actor`. */
const ACTOR = 'system:payout-details';
const DAY_MS = 86_400_000;
/** New details so soon after a new address or sign-in are how a stolen account looks. */
const SUSPICIOUS_DAYS = 30;

export interface PayoutDetailsKeys {
  sealing: Keyring;
  accounts: Keyring;
}

interface Profile {
  id: string;
  version: number;
  name: string;
  country: string;
  hash: string;
  hashVersion: number;
  ending: Buffer;
  keyVersion: number;
  verifiedAt: Date | null;
  checkedAt: Date | null;
  returnedAt: Date | null;
}

const newestProfile = async (sql: Sql, creatorId: string): Promise<Profile | null> => {
  const [row] = await sql<Profile[]>`
    SELECT id, version, payout_name AS name, country, account_hmac AS hash,
      hmac_key_version AS "hashVersion", ending_encrypted AS ending, key_version AS "keyVersion",
      verified_at AS "verifiedAt", sanctions_checked_at AS "checkedAt",
      needs_update_at AS "returnedAt"
    FROM payout_profiles WHERE creator_id = ${creatorId} ORDER BY version DESC LIMIT 1
  `;
  return row ?? null;
};

/** Whether a streamer has earned anything yet: only then do we ask for bank details (T27, 16.1). */
const hasEarned = async (sql: Sql, creatorId: string): Promise<boolean> =>
  (
    await sql`
      SELECT 1 FROM ledger_entries WHERE account_type = 'creator' AND account_id = ${creatorId} LIMIT 1
    `
  ).length > 0;

/**
 * Has a new version's name checked (16.5). It can be paid once it is: at once when the list knows
 * nobody of that name, and otherwise when a founder has looked (`payee_check` in the queue).
 */
async function screen(
  tx: postgres.TransactionSql,
  screener: PayeeScreener,
  profile: { id: string; name: string; country: string },
  now: Date,
): Promise<'clear' | 'match' | 'by_hand'> {
  const screening = await screener.check(profile);
  if (screening.result === 'clear') {
    await tx`UPDATE payout_profiles SET sanctions_checked_at = ${now} WHERE id = ${profile.id}`;
  } else {
    await openQueueItem(tx, {
      kind: 'payee_check',
      subject: `payout_profile:${profile.id}`,
      evidence: { listed: screening.result === 'match' ? screening.listed : null },
      now,
    });
  }
  return screening.result;
}

export type SavedDetails =
  /** Their first: they count from now on. */
  | 'saved'
  /** A change, which counts once they open the link that is on its way. */
  | 'link_sent'
  | 'unchanged'
  /** Sanctions law forbids us to send money to where they live, or to where that account is. */
  | 'blocked_country'
  | 'blocked_account'
  /** Our emails do not reach them, so the link would not either. */
  | 'email_stopped'
  | 'nothing_earned';

/** Takes the details that a streamer typed, signed in a moment ago (the caller sees to that). */
export async function savePayoutDetails(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  { keys, screener }: { keys: PayoutDetailsKeys; screener: PayeeScreener },
  input: {
    creatorId: string;
    name: string;
    country: string;
    bank: BankDetails;
    requestId: string;
    now: Date;
  },
): Promise<SavedDetails> {
  const { creatorId, name, country, bank, requestId, now } = input;
  if (NO_PAYOUT_COUNTRIES.has(country)) return 'blocked_country';
  if (NO_PAYOUT_COUNTRIES.has(accountCountry(bank))) return 'blocked_account';
  return sql.begin(async (tx) => {
    const [creator] = await tx<{ email: string }[]>`
      SELECT u.email FROM creators c JOIN users u ON u.id = c.user_id
      WHERE c.id = ${creatorId} FOR UPDATE OF c
    `;
    if (!creator) throw new Error('no such creator');
    const current = await newestProfile(tx, creatorId);
    if (!current && !(await hasEarned(tx, creatorId))) return 'nothing_earned';
    const account = bankAccountOf(bank);
    if (
      current &&
      !current.returnedAt &&
      current.name === name &&
      current.country === country &&
      accountMatches(keys.accounts, account, {
        hash: current.hash,
        keyVersion: current.hashVersion,
      })
    ) {
      return 'unchanged';
    }

    const version = (current?.version ?? 0) + 1;
    const of = { creatorId, version };
    const sealed = sealBankDetails(keys.sealing, bank, of);
    const ending = sealAccountEnding(keys.sealing, bank, of);
    const hash = hashAccount(keys.accounts, account);
    const row = {
      creator_id: creatorId,
      version,
      bank_details_encrypted: sealed.ciphertext,
      ending_encrypted: ending.ciphertext,
      key_version: sealed.keyVersion,
      account_hmac: hash.hash,
      hmac_key_version: hash.keyVersion,
      payout_name: name,
      country,
      created_at: now,
    };
    if (!current) {
      const [added] = await tx<{ id: string }[]>`
        INSERT INTO payout_profiles ${tx({ ...row, verified_at: now })} RETURNING id
      `;
      const checked = await screen(tx, screener, { id: added?.id ?? '', name, country }, now);
      await writeAudit(
        tx,
        {
          actor: ACTOR,
          action: 'payout_profile.add',
          entity: `creator:${creatorId}`,
          before: null,
          after: { version, country, checked },
        },
        now,
      );
      return 'saved';
    }

    const { suppression } = await recipientState(tx, creator.email, now);
    if (suppression !== null && suppression !== 'unsubscribe') return 'email_stopped';
    const { id: messageId } = await queueMessage(tx, queue, {
      kind: 'confirm',
      recipient: creator.email,
      creatorId,
      templateId: PAYOUT_DETAILS_TEMPLATE_ID,
      idempotencyKey: `payout_details:${uuidv7()}`,
      requestId,
      now,
    });
    // One change waits at a time: the link of an earlier one leads nowhere from now on.
    await tx`DELETE FROM payout_detail_changes WHERE creator_id = ${creatorId}`;
    await tx`INSERT INTO payout_detail_changes ${tx({ ...row, message_id: messageId })}`;
    return 'link_sent';
  });
}

/** Where a link to new bank details stands. */
export type DetailsLinkState =
  /** It can be confirmed. */
  | 'waiting'
  | 'done'
  | 'expired'
  /** Other details were given since. */
  | 'replaced'
  /** They are signed in to another account than the one that asked. */
  | 'other_account';

export interface DetailsLink {
  state: DetailsLinkState;
  /** The end of the new account's number; null once we do not have it any more. */
  ending: string | null;
}

/** Where the link in the email `messageId` stands for the creator who opened it; null if it is none. */
export async function payoutDetailsLinkState(
  sql: Sql,
  sealing: Keyring,
  { messageId, creatorId, now }: { messageId: string; creatorId: string; now: Date },
): Promise<DetailsLink | null> {
  const [mail] = await sql<{ asker: string }[]>`
    SELECT creator_id AS asker FROM messages
    WHERE id = ${messageId} AND template_id = ${PAYOUT_DETAILS_TEMPLATE_ID}
  `;
  if (!mail) return null;
  if (mail.asker !== creatorId) return { state: 'other_account', ending: null };
  const [found] = await sql<
    { ending: Buffer; keyVersion: number; version: number; askedAt: Date; done: boolean }[]
  >`
    SELECT ending_encrypted AS ending, key_version AS "keyVersion", version, created_at AS "askedAt",
      false AS done
    FROM payout_detail_changes WHERE message_id = ${messageId}
    UNION ALL
    SELECT ending_encrypted, key_version, version, created_at, true
    FROM payout_profiles WHERE confirm_message_id = ${messageId}
  `;
  if (!found) return { state: 'replaced', ending: null };
  const { keyVersion, version, askedAt, done } = found;
  const over = now.getTime() - askedAt.getTime() >= CONFIRM_LINK_SECONDS * 1000;
  return {
    state: done ? 'done' : over ? 'expired' : 'waiting',
    ending: openAccountEnding(
      sealing,
      { ciphertext: found.ending, keyVersion },
      { creatorId, version },
    ),
  };
}

/**
 * Flags new bank details that come soon after the account got another address or another way to sign
 * in: a thief needs both, and the link goes to the address. The hold gives a founder 7 days to look.
 */
async function flagIfSuspicious(
  tx: postgres.TransactionSql,
  creatorId: string,
  now: Date,
): Promise<void> {
  const [changed] = await tx<{ at: Date; action: string }[]>`
    SELECT a.at, a.action FROM audit_log a JOIN creators c ON c.id = ${creatorId}
    WHERE a.at > ${new Date(now.getTime() - SUSPICIOUS_DAYS * DAY_MS)}
      AND ((a.action = 'user.email_change' AND a.entity = 'user:' || c.user_id)
        OR (a.action IN ('creator.sign_in_change', 'creator.second_account_close')
            AND a.entity = 'creator:' || c.id))
    ORDER BY a.at DESC LIMIT 1
  `;
  if (!changed) return;
  await openQueueItem(tx, {
    kind: 'fraud_flag',
    subject: `creator:${creatorId}`,
    evidence: {
      summary: `New bank details within ${SUSPICIOUS_DAYS} days of a new ${changed.action === 'user.email_change' ? 'address' : 'way to sign in'}`,
      facts: [{ label: 'Changed on', value: { at: changed.at.toISOString() } }],
    },
    now,
  });
}

/**
 * Makes the details count whose link their streamer opened, if that link still can: from now on
 * payouts go there, after a hold of 7 days that they are told of (16.6 (c), (d); 27.2).
 */
export async function confirmPayoutDetails(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  deps: {
    sealing: Keyring;
    screener: PayeeScreener;
    /** What tells them that their next payout waits, and what to do if this was not them. */
    notice: (since: Date) => NoticeText;
  },
  input: { messageId: string; creatorId: string; requestId: string; now: Date },
): Promise<DetailsLinkState | null> {
  const { messageId, creatorId, requestId, now } = input;
  return sql.begin(async (tx) => {
    await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
    // Read once the account is ours to change: of two presses, the second finds it done.
    const link = await payoutDetailsLinkState(tx, deps.sealing, input);
    if (link?.state !== 'waiting') return link?.state ?? null;
    const before = await newestProfile(tx, creatorId);
    const [added] = await tx<{ id: string; version: number; name: string; country: string }[]>`
      WITH change AS (DELETE FROM payout_detail_changes WHERE message_id = ${messageId} RETURNING *)
      INSERT INTO payout_profiles (creator_id, version, bank_details_encrypted, ending_encrypted,
        key_version, account_hmac, hmac_key_version, payout_name, country, verified_at,
        confirm_message_id, created_at)
      SELECT creator_id, version, bank_details_encrypted, ending_encrypted, key_version, account_hmac,
        hmac_key_version, payout_name, country, ${now}, message_id, created_at
      FROM change
      RETURNING id, version, payout_name AS name, country
    `;
    if (!added) throw new Error('the change went while its account was held');
    const checked = await screen(tx, deps.screener, added, now);
    await placeHold(tx, { creatorId }, { reason: 'bank_change', actor: ACTOR, now });
    await tellCreator(tx, queue, {
      creatorId,
      notice: deps.notice(now),
      key: `bank_change:${messageId}`,
      requestId,
      now,
    });
    await flagIfSuspicious(tx, creatorId, now);
    await writeAudit(
      tx,
      {
        actor: ACTOR,
        action: 'payout_profile.change',
        entity: `creator:${creatorId}`,
        before: before && { version: before.version, country: before.country },
        after: { version: added.version, country: added.country, checked, message: messageId },
        reason: 'They opened the link that we sent to their address',
      },
      now,
    );
    return 'done';
  });
}

/** What the dashboard shows of somebody's payout details (design 7.3). */
export interface PayoutDetails {
  /** Whether we ask for them: once they have earned something, or gave them before. */
  asked: boolean;
  current: {
    name: string;
    country: string;
    /** The end of the account number: `•••• 4821`. */
    ending: string;
    /**
     * `ready` to be paid to; `checking` while a founder looks at the name; `returned` once the bank
     * sent a payout back, until they give new ones; `blocked` while we may not send money to that
     * country.
     */
    state: 'ready' | 'checking' | 'returned' | 'blocked';
    /** Until when a change of them holds the next payout; null when it does not. */
    heldUntil: Date | null;
  } | null;
  /** A change that waits for the link to be opened. */
  waiting: { ending: string; until: Date } | null;
}

const changeHeldUntil = (verifiedAt: Date): Date =>
  new Date(verifiedAt.getTime() + NOTICE_DAYS.bankChange * DAY_MS);

export async function payoutDetails(
  sql: Sql,
  sealing: Keyring,
  creatorId: string,
  now: Date,
): Promise<PayoutDetails> {
  const [profile, [change], earned] = await Promise.all([
    newestProfile(sql, creatorId),
    sql<{ ending: Buffer; keyVersion: number; version: number; askedAt: Date }[]>`
      SELECT ending_encrypted AS ending, key_version AS "keyVersion", version, created_at AS "askedAt"
      FROM payout_detail_changes
      WHERE creator_id = ${creatorId}
        AND created_at > ${new Date(now.getTime() - CONFIRM_LINK_SECONDS * 1000)}
    `,
    hasEarned(sql, creatorId),
  ]);
  const endingOf = (sealed: { ending: Buffer; keyVersion: number; version: number }) =>
    openAccountEnding(
      sealing,
      { ciphertext: sealed.ending, keyVersion: sealed.keyVersion },
      { creatorId, version: sealed.version },
    );
  const heldUntil =
    profile?.verifiedAt && profile.version > 1 ? changeHeldUntil(profile.verifiedAt) : null;
  return {
    asked: earned || profile !== null,
    current: profile && {
      ...{ name: profile.name, country: profile.country, ending: endingOf(profile) },
      state: NO_PAYOUT_COUNTRIES.has(profile.country)
        ? 'blocked'
        : profile.returnedAt
          ? 'returned'
          : profile.checkedAt
            ? 'ready'
            : 'checking',
      heldUntil: heldUntil && heldUntil > now ? heldUntil : null,
    },
    waiting: change
      ? {
          ending: endingOf(change),
          until: new Date(change.askedAt.getTime() + CONFIRM_LINK_SECONDS * 1000),
        }
      : null,
  };
}

/**
 * Ends the hold of whoever's new bank details are 7 days old, and forgets changes whose link was not
 * opened in time. Run before a batch is drafted and often besides; true if anything was done.
 */
export async function settlePayoutDetails(sql: postgres.Sql, now: Date): Promise<boolean> {
  const { count: forgotten } = await sql`
    DELETE FROM payout_detail_changes
    WHERE created_at <= ${new Date(now.getTime() - CONFIRM_LINK_SECONDS * 1000)}
  `;
  const over = await sql<{ creatorId: string }[]>`
    SELECT h.creator_id AS "creatorId"
    FROM (
      SELECT DISTINCT ON (creator_id) creator_id, action FROM hold_events
      WHERE reason = 'bank_change' AND creator_id IS NOT NULL AND order_id IS NULL
      ORDER BY creator_id, created_at DESC, id DESC
    ) AS h
    WHERE h.action = 'place' AND NOT EXISTS (
      SELECT FROM payout_profiles p WHERE p.creator_id = h.creator_id
        AND p.verified_at > ${new Date(now.getTime() - NOTICE_DAYS.bankChange * DAY_MS)}
    )
  `;
  for (const { creatorId } of over) {
    await sql.begin(async (tx) => {
      await tx`SELECT 1 FROM creators WHERE id = ${creatorId} FOR UPDATE`;
      // Changed once more while this waited: then the days begin again.
      const profile = await newestProfile(tx, creatorId);
      if (profile?.verifiedAt && changeHeldUntil(profile.verifiedAt) > now) return;
      await releaseHold(tx, { creatorId }, { reason: 'bank_change', actor: ACTOR, now });
    });
  }
  return forgotten > 0 || over.length > 0;
}

/** Tells whoever is held for a sanctions match, once (27.3): a decision in the queue sends nothing. */
export async function tellHeldPayees(
  sql: postgres.Sql,
  queue: TransactionalQueue,
  input: { notice: (since: Date) => NoticeText; requestId: string; now: Date },
): Promise<number> {
  const { notice, requestId, now } = input;
  const holds = await sql<{ id: string; creatorId: string; since: Date }[]>`
    SELECT h.id, h.creator_id AS "creatorId", h.created_at AS since
    FROM (
      SELECT DISTINCT ON (creator_id) id, creator_id, action, created_at FROM hold_events
      WHERE reason = 'sanctions_match' AND creator_id IS NOT NULL AND order_id IS NULL
      ORDER BY creator_id, created_at DESC, id DESC
    ) AS h
    WHERE h.action = 'place' AND NOT EXISTS (
      SELECT FROM account_notices n WHERE n.creator_id = h.creator_id AND n.key = 'hold:' || h.id
    )
  `;
  let told = 0;
  for (const { id, creatorId, since } of holds) {
    const { told: new_ } = await sql.begin((tx) =>
      tellCreator(tx, queue, {
        ...{ creatorId, notice: notice(since), key: `hold:${id}`, requestId, now },
      }),
    );
    if (new_) told += 1;
  }
  return told;
}
